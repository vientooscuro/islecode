//! The Xcode pages of the settings, apart from their drawing: what they read from Xcode's own tools and the exact calls
//! their controls make. Blocking: run the loads and the calls on the background executor only.

pub mod accounts;
pub mod components;
pub mod locations;
#[cfg(test)]
pub(crate) mod tests;

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::Duration;

use futures::channel::mpsc::{UnboundedReceiver, unbounded};
use futures::future::AbortHandle;
use serde_json::Value;

const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const QUERY_TIMEOUT: Duration = Duration::from_secs(120);
const CANCEL_POLL: Duration = Duration::from_millis(100);

/// The Xcode a tool works for.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Developer {
    /// The app's `DEVELOPER_DIR`, else the choice of xcode-select.
    #[default]
    Inherited,
    /// The choice of xcode-select, which `DEVELOPER_DIR` hides even from `xcode-select -p`.
    Selected,
    Folder(String),
}

/// One call of a tool. Arguments never pass through a shell.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Call {
    pub program: &'static str,
    pub args: Vec<String>,
    pub developer: Developer,
    pub input: String,
    /// The call waits for a person or changes something: no time limit.
    pub unlimited: bool,
}

impl Call {
    pub fn new<S: Into<String>>(program: &'static str, args: impl IntoIterator<Item = S>) -> Self {
        Call { program, args: args.into_iter().map(Into::into).collect(), ..Call::default() }
    }

    pub fn developer(self, developer: Developer) -> Self {
        Call { developer, ..self }
    }

    pub fn unlimited(self) -> Self {
        Call { unlimited: true, ..self }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(self.program);
        command.args(&self.args).env("LC_ALL", "en_US.UTF-8");
        match &self.developer {
            Developer::Inherited => {}
            Developer::Selected => drop(command.env_remove("DEVELOPER_DIR")),
            Developer::Folder(folder) => drop(command.env("DEVELOPER_DIR", folder)),
        }
        command
    }
}

/// What a followed call says, `Done` last.
#[derive(Debug)]
pub enum Event {
    Line(String),
    Done(Result<(), String>),
}

/// The tools of the system, which the tests replace.
pub trait Tools: Send + Sync {
    /// The standard output, or what the tool printed when it failed.
    fn run(&self, call: &Call) -> Result<String, String>;
    /// [`Self::run`] until `cancel`, which ends the tool with its children.
    fn run_until(&self, call: &Call, _cancel: AbortHandle) -> Result<String, String> {
        self.run(call)
    }
    /// Starts a long call, which `cancel` ends.
    fn follow(&self, call: Call, cancel: AbortHandle) -> UnboundedReceiver<Event>;
    /// The installed Xcodes.
    fn applications(&self) -> Vec<PathBuf>;
}

pub struct SystemTools;

impl Tools for SystemTools {
    fn run(&self, call: &Call) -> Result<String, String> {
        let name = call.program.rsplit('/').next().unwrap_or_default();
        let timeout = (!call.unlimited).then_some(QUERY_TIMEOUT);
        let output = crate::git_command::run_to_end(call.command(), name, call.input.clone().into_bytes(), timeout, OUTPUT_LIMIT);
        output.map(|(output, _)| String::from_utf8_lossy(&output).into_owned()).map_err(|error| error.message)
    }

    fn run_until(&self, call: &Call, cancel: AbortHandle) -> Result<String, String> {
        let name = call.program.rsplit('/').next().unwrap_or_default();
        let timeout = (!call.unlimited).then_some(QUERY_TIMEOUT);
        let output = crate::git_command::run_to_end_cancellable(call.command(), name, call.input.clone().into_bytes(), timeout, OUTPUT_LIMIT, Some(cancel));
        output.map(|(output, _)| String::from_utf8_lossy(&output).into_owned()).map_err(|error| error.message)
    }

    fn follow(&self, call: Call, cancel: AbortHandle) -> UnboundedReceiver<Event> {
        let (sender, receiver) = unbounded();
        std::thread::spawn(move || {
            let result = follow_lines(call.command(), &cancel, |line| drop(sender.unbounded_send(Event::Line(line.to_owned()))));
            let _ = sender.unbounded_send(Event::Done(result));
        });
        receiver
    }

    fn applications(&self) -> Vec<PathBuf> {
        let home = crate::home_dir().map(|home| home.join("Applications"));
        let folders = [Some(PathBuf::from("/Applications")), home].into_iter().flatten();
        let mut found: Vec<PathBuf> = folders.filter_map(|folder| std::fs::read_dir(folder).ok()).flatten().flatten().map(|entry| entry.path()).filter(|path| is_xcode(path)).collect();
        found.sort();
        found
    }
}

/// Runs `command` to its end, or until `cancel`, with each line of its output: a progress line ends with a carriage
/// return.
fn follow_lines(mut command: Command, cancel: &AbortHandle, mut line: impl FnMut(&str)) -> Result<(), String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, so that Cancel reaches the tool's children.
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let (mut child, _job) = exthost::BackgroundJob::spawn_leaf(&mut command).map_err(|error| error.to_string())?;
    let (sender, output) = channel::<Vec<u8>>();
    let pipes: [Box<dyn Read + Send>; 2] = [Box::new(child.stdout.take().expect("piped")), Box::new(child.stderr.take().expect("piped"))];
    for mut pipe in pipes {
        let sender = sender.clone();
        std::thread::spawn(move || {
            let mut chunk = [0; 4096];
            while let Ok(read @ 1..) = pipe.read(&mut chunk) {
                if sender.send(chunk[..read].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    drop(sender);
    let (mut pending, mut last) = (Vec::new(), String::new());
    let mut take = |bytes: &[u8]| {
        let text = String::from_utf8_lossy(bytes);
        if !text.trim().is_empty() {
            last = text.trim().to_owned();
            line(&last);
        }
    };
    loop {
        if cancel.is_aborted() {
            crate::git_command::stop_process_group(&mut child);
            return Err("Canceled.".into());
        }
        match output.recv_timeout(CANCEL_POLL) {
            Ok(chunk) => {
                pending.extend(chunk);
                while let Some(end) = pending.iter().position(|byte| matches!(byte, b'\r' | b'\n')) {
                    take(&pending[..end]);
                    pending.drain(..=end);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    take(&pending);
    let status = child.wait().map_err(|error| error.to_string())?;
    match status.success() {
        true => Ok(()),
        false if last.is_empty() => Err(status.to_string()),
        false => Err(last),
    }
}

/// Why a page has nothing to show.
#[derive(Clone, Debug, PartialEq)]
pub enum Problem {
    NoXcode,
    Failed(String),
}

impl From<String> for Problem {
    fn from(message: String) -> Self {
        Problem::Failed(message)
    }
}

/// An installed Xcode.
#[derive(Clone, Debug, PartialEq)]
pub struct Xcode {
    pub app: PathBuf,
    pub version: String,
    pub build: String,
}

impl Xcode {
    pub fn read(tools: &dyn Tools, app: &Path) -> Result<Xcode, String> {
        let file = app.join("Contents/version.plist");
        let info = json(&tools.run(&Call::new("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", &file.to_string_lossy()]))?)?;
        let field = |key: &str| info[key].as_str().unwrap_or_default().to_owned();
        Ok(Xcode { app: app.to_path_buf(), version: field("CFBundleShortVersionString"), build: field("ProductBuildVersion") })
    }

    pub fn title(&self) -> String {
        format!("Xcode {} ({})", self.version, self.build)
    }

    pub fn developer_dir(&self) -> String {
        self.app.join("Contents/Developer").to_string_lossy().into_owned()
    }
}

fn is_xcode(app: &Path) -> bool {
    app.extension().is_some_and(|extension| extension == "app") && app.join("Contents/Developer/usr/bin/xcodebuild").is_file()
}

/// The application a developer folder is in; the Command Line Tools have none.
pub fn application_of(developer_dir: &str) -> Option<PathBuf> {
    developer_dir.trim_end_matches('/').strip_suffix("/Contents/Developer").map(PathBuf::from)
}

pub fn selected_developer_dir(tools: &dyn Tools, developer: Developer) -> Result<String, String> {
    Ok(tools.run(&Call::new("/usr/bin/xcode-select", ["-p"]).developer(developer))?.trim().to_owned())
}

pub fn reveal(path: &Path) -> Call {
    Call::new("/usr/bin/open", ["-R".to_owned(), path.to_string_lossy().into_owned()])
}

pub fn open_app(app: &Path) -> Call {
    Call::new("/usr/bin/open", ["-a".to_owned(), app.to_string_lossy().into_owned()])
}

/// The line of a tool's output that says what failed: xcodebuild also logs and prints its usage.
pub fn error_line(message: &str) -> &str {
    let mut lines = message.lines().map(str::trim).filter(|line| !line.is_empty());
    lines.clone().find(|line| line.contains("error:")).or_else(|| lines.next()).unwrap_or_default()
}

fn json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|error| format!("Unexpected output: {error}"))
}
