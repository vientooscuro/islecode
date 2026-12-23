//! The app's side of the socket: a thread that accepts, and one per client for the length of its one request. The
//! clients are other processes of the same user, some of them run by an agent, so each limit holds against a hostile
//! one: how many there are, how long a line is, and how long each side may take.

use std::io::{ErrorKind, Read, Result, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener as Listener, UnixStream as Stream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[cfg(windows)]
use exthost::pipe::{Listener, Stream};
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use serde_json::Value;

use super::{Ask, CLOSED, OFF, PROTOCOL, Reply, Request};

/// One line in either direction.
pub(super) const MAX_LINE: usize = 1024 * 1024;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub clients: usize,
    /// For the whole line of a client, not for each piece of it.
    pub idle: Duration,
    /// Over every limit inside of the app, whose own message says more.
    pub answer: Duration,
}

pub(crate) const LIMITS: Limits = Limits { clients: 8, idle: Duration::from_secs(10), answer: Duration::from_secs(120) };

pub(crate) struct Server {
    socket: PathBuf,
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

impl Server {
    /// Listens on a thread of its own, which first waits until the one `before` has let go of the socket.
    pub fn start(socket: PathBuf, limits: Limits, before: Option<JoinHandle<()>>) -> (Server, UnboundedReceiver<Ask>) {
        let (asks, receiver) = unbounded();
        let stop = Arc::new(AtomicBool::new(false));
        let thread = std::thread::Builder::new().name("mcp-server".into());
        let thread = thread.spawn({
            let (socket, stop) = (socket.clone(), stop.clone());
            move || {
                if let Some(before) = before {
                    let _ = before.join();
                }
                if let Err(error) = listen(&socket, &stop, limits, &asks) {
                    eprintln!("[mcp] listening on {}: {error}", socket.display());
                }
            }
        });
        (Server { socket, stop, thread: thread.expect("spawn the MCP thread") }, receiver)
    }

    /// No new client from here on. The thread that is returned ends soon after.
    pub fn stop(self) -> JoinHandle<()> {
        self.stop.store(true, Ordering::Release);
        // Wakes the thread, which waits for a client. Not on this one, which may be the main thread.
        std::thread::spawn(move || drop(Stream::connect(&self.socket)));
        self.thread
    }
}

/// Counts a client for as long as it is served.
struct Served(Arc<AtomicUsize>);

impl Drop for Served {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn listen(socket: &Path, stop: &AtomicBool, limits: Limits, asks: &UnboundedSender<Ask>) -> Result<()> {
    #[cfg_attr(unix, expect(unused_mut, reason = "accept takes &mut on Windows"))]
    let mut listener = bind(socket)?;
    let count = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::Acquire) {
        #[cfg(unix)]
        let accepted = listener.accept().map(|(stream, _)| stream);
        #[cfg(windows)]
        let accepted = listener.accept(None);
        let Ok(stream) = accepted else {
            // Out of descriptors, for one: do not spin.
            std::thread::sleep(Duration::from_millis(100));
            continue;
        };
        if stop.load(Ordering::Acquire) {
            break;
        }
        #[cfg(unix)]
        if !super::peer::same_user(&stream) {
            continue;
        }
        let served = Served(count.clone());
        if count.fetch_add(1, Ordering::AcqRel) >= limits.clients {
            // One short write into an empty buffer.
            let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
            let _ = send(&stream, &Reply::failed("IsleCode answers other requests of agents. Try again in a moment.").to_json());
            continue;
        }
        let asks = asks.clone();
        let _ = std::thread::Builder::new().name("mcp-client".into()).spawn(move || {
            let _served = served;
            serve(&stream, &asks, limits);
        });
    }
    #[cfg(unix)]
    let _ = std::fs::remove_file(socket);
    Ok(())
}

#[cfg(windows)]
fn bind(socket: &Path) -> Result<Listener> {
    Listener::bind_for_current_user(socket)
}

#[cfg(unix)]
fn bind(socket: &Path) -> Result<Listener> {
    use std::os::unix::fs::PermissionsExt;
    if crate::launch::handle_too_long(socket) {
        return Err(std::io::Error::new(ErrorKind::InvalidInput, "the path is longer than a unix socket allows, try a shorter --user-data-dir"));
    }
    private_folder(socket.parent().ok_or(ErrorKind::InvalidInput)?)?;
    if Stream::connect(socket).is_ok() {
        return Err(ErrorKind::AddrInUse.into());
    }
    // Left behind by an app that ended without stopping it.
    let _ = std::fs::remove_file(socket);
    let listener = Listener::bind(socket)?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// The socket's folder, which nobody else can enter: that holds before the socket has its own mode.
#[cfg(unix)]
fn private_folder(folder: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match std::fs::DirBuilder::new().mode(0o700).create(folder) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    let found = std::fs::symlink_metadata(folder)?;
    if !found.is_dir() || found.uid() != super::peer::own_uid() {
        return Err(std::io::Error::new(ErrorKind::PermissionDenied, "the folder of the socket is not one of this user"));
    }
    if found.mode() & 0o077 != 0 {
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn serve(stream: &Stream, asks: &UnboundedSender<Ask>, limits: Limits) {
    let reply = match read_line(stream, Instant::now() + limits.idle) {
        Ok(line) => ask(&line, asks, limits.answer),
        Err(error) if error.kind() == ErrorKind::InvalidData => Reply::failed("The request is longer than 1 MiB."),
        // It said nothing in time or went away.
        Err(_) => return,
    };
    let _ = stream.set_write_timeout(Some(limits.idle));
    let _ = send(stream, &reply.to_json());
}

fn ask(line: &[u8], asks: &UnboundedSender<Ask>, limit: Duration) -> Reply {
    let Ok(mut message) = serde_json::from_slice::<Value>(line) else { return Reply::failed("IsleCode did not understand the request.") };
    if message["protocol"] != PROTOCOL {
        return Reply::failed("This agent started the command of another version of IsleCode. Restart the agent.");
    }
    let request = match message["tool"].as_str() {
        Some(tool) => Request::Call { tool: tool.to_owned(), arguments: message["arguments"].take() },
        None => Request::Tools,
    };
    let text = |key: &str| message[key].as_str().unwrap_or_default();
    let (reply, answer) = std::sync::mpsc::channel();
    if asks.unbounded_send(Ask { folder: PathBuf::from(text("folder")), client: text("client").to_owned(), request, reply }).is_err() {
        return Reply::failed(OFF);
    }
    match answer.recv_timeout(limit) {
        Ok(reply) => reply,
        Err(RecvTimeoutError::Timeout) => Reply::failed("IsleCode did not answer in time."),
        Err(RecvTimeoutError::Disconnected) => Reply::failed(CLOSED),
    }
}

/// The bytes up to a line feed that arrive before `until`. `InvalidData` when they are more than `MAX_LINE`.
pub(super) fn read_line(mut stream: &Stream, until: Instant) -> Result<Vec<u8>> {
    let mut line = Vec::new();
    let mut buffer = [0; 16 * 1024];
    loop {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        #[cfg(windows)]
        stream.set_read_timeout(Some(left))?;
        #[cfg(unix)]
        if stream.set_read_timeout(Some(left)).is_err() {
            // macOS refuses it once the other end has closed. What came before is still there, and nothing more will.
            stream.set_nonblocking(true)?;
        }
        let read = match stream.read(&mut buffer) {
            Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
            Ok(read) => &buffer[..read],
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        let end = read.iter().position(|byte| *byte == b'\n');
        line.extend_from_slice(&read[..end.unwrap_or(read.len())]);
        if line.len() > MAX_LINE {
            return Err(ErrorKind::InvalidData.into());
        }
        if end.is_some() {
            return Ok(line);
        }
    }
}

/// One line in one write, so that no reader sees a part of it for long.
pub(super) fn send(mut stream: &Stream, message: &Value) -> Result<()> {
    let mut line = message.to_string();
    line.push('\n');
    stream.write_all(line.as_bytes())
}
