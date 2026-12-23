//! Named pipes, the IPC handles ipc.net.ts uses on Windows (`createRandomIPCHandle`, `createStaticIPCHandle`): the
//! extension host connection and the single instance pipe. The handles are overlapped, so one thread reads while
//! another writes; synchronous I/O on one pipe handle is serialized by Windows. A pipe can be for the current user alone.

use std::io::{Error, ErrorKind, Read, Result, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use windows_sys::Win32::Foundation::{ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, GENERIC_ALL, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAce, EqualSid, GetKernelObjectSecurity, GetLengthSid, GetSecurityDescriptorOwner, GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor,
    OWNER_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_FLAGS_AND_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, ReadFile, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, WriteFile};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, GetOverlappedResultEx, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeServerProcessId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{CreateEventW, GetCurrentProcess, INFINITE, OpenProcessToken};

/// libuv's pipe buffer size (uv_pipe_bind on Windows).
const BUFFER_SIZE: u32 = 65536;

pub struct Listener {
    name: Vec<u16>,
    access: Option<OnlyUser>,
    pending: OwnedHandle,
}

impl Listener {
    /// Fails when another process already listens on `name` (`FILE_FLAG_FIRST_PIPE_INSTANCE`), as Node's `listen` on a
    /// taken pipe fails with EADDRINUSE.
    pub fn bind(name: &Path) -> Result<Listener> {
        Self::bind_with(name, None)
    }

    /// `bind` of a pipe that no other user can open and that names this one as its owner, also in an elevated process.
    /// The default lets everyone read from it.
    pub fn bind_for_current_user(name: &Path) -> Result<Listener> {
        Self::bind_with(name, Some(OnlyUser::current()?))
    }

    fn bind_with(name: &Path, access: Option<OnlyUser>) -> Result<Listener> {
        let name = wide(name);
        let pending = create_instance(&name, FILE_FLAG_FIRST_PIPE_INSTANCE, access.as_ref())?;
        Ok(Listener { name, access, pending })
    }

    /// Waits for a client, then listens on a new instance for the next one.
    pub fn accept(&mut self, timeout: Option<Duration>) -> Result<Stream> {
        let handle = self.pending.as_raw_handle();
        // SAFETY: `handle` is the pending instance, open while `self` lives; `overlapped` stays valid until the operation ends (overlapped()).
        let connected = match overlapped(handle, timeout, |overlapped| unsafe { ConnectNamedPipe(handle, overlapped) }) {
            Ok(_) => Ok(()),
            // A client that connected before the call, or connected and closed: the stream reads its data or EOF.
            Err(error) if [ERROR_PIPE_CONNECTED, ERROR_NO_DATA].map(|code| Some(code as i32)).contains(&error.raw_os_error()) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = connected {
            if error.kind() != ErrorKind::TimedOut {
                self.pending = create_instance(&self.name, 0, self.access.as_ref())?;
            }
            return Err(error);
        }
        let next = create_instance(&self.name, 0, self.access.as_ref())?;
        Ok(Stream::new(std::mem::replace(&mut self.pending, next)))
    }
}

/// A pipe end; a read and a write wait at most their milliseconds, 0 for no limit, as `UnixStream::set_read_timeout`.
pub struct Stream(OwnedHandle, AtomicU64, AtomicU64);

fn milliseconds(timeout: Option<Duration>) -> u64 {
    timeout.map_or(0, |timeout| u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX).max(1))
}

fn limit(milliseconds: &AtomicU64) -> Option<Duration> {
    Some(milliseconds.load(Ordering::Relaxed)).filter(|milliseconds| *milliseconds > 0).map(Duration::from_millis)
}

impl Stream {
    /// `net.connect` to a pipe: waits while every instance is busy, fails when none listens.
    pub fn connect(name: &Path) -> Result<Stream> {
        let name = wide(name);
        loop {
            // SECURITY_IDENTIFICATION: the server learns who connects but cannot act as this process.
            let flags = FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION;
            // SAFETY: `name` is NUL-terminated UTF-16, alive for the call; the security and template arguments may be null.
            let handle = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, null(), OPEN_EXISTING, flags, null_mut()) };
            if handle != INVALID_HANDLE_VALUE {
                // SAFETY: a valid handle (checked above) that nothing else owns.
                return Ok(Stream::new(unsafe { OwnedHandle::from_raw_handle(handle) }));
            }
            let error = Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_PIPE_BUSY as i32) {
                return Err(error);
            }
            // SAFETY: `name` is NUL-terminated UTF-16, alive for the call.
            if unsafe { WaitNamedPipeW(name.as_ptr(), 5000) } == 0 {
                return Err(Error::last_os_error());
            }
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn pair() -> Result<(Stream, Stream)> {
        let name = random_ipc_handle();
        let mut listener = Listener::bind(Path::new(&name))?;
        let client = Stream::connect(Path::new(&name))?;
        Ok((listener.accept(None)?, client))
    }

    fn new(handle: OwnedHandle) -> Stream {
        Stream(handle, AtomicU64::new(0), AtomicU64::new(0))
    }

    pub fn try_clone(&self) -> Result<Stream> {
        self.0.try_clone().map(Stream::new)
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> Result<()> {
        self.1.store(milliseconds(timeout), Ordering::Relaxed);
        Ok(())
    }

    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> Result<()> {
        self.2.store(milliseconds(timeout), Ordering::Relaxed);
        Ok(())
    }

    /// The process that listens on the pipe this client connected to.
    pub fn server_process_id(&self) -> Result<u32> {
        let mut pid = 0;
        // SAFETY: the handle is open while `self` lives; `pid` is a local the call fills.
        if unsafe { GetNamedPipeServerProcessId(self.0.as_raw_handle(), &mut pid) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(pid)
    }

    /// Whether the pipe belongs to the user this process runs as. The name of a pipe is free for whoever takes it first,
    /// so a client asks before it sends anything. The owner tells more than the server's process id, which another
    /// process can get later, and only an administrator can name somebody else. An error is a no.
    pub fn is_served_by_current_user(&self) -> bool {
        User::current().and_then(|user| self.is_owned_by(&user)).unwrap_or(false)
    }

    fn is_owned_by(&self, user: &User) -> Result<bool> {
        let handle = self.0.as_raw_handle();
        let mut length = 0;
        // SAFETY: the handle is open while `self` lives; without a buffer the call only writes the length it needs into
        // a local.
        unsafe { GetKernelObjectSecurity(handle, OWNER_SECURITY_INFORMATION, null_mut(), 0, &mut length) };
        let mut descriptor = words(length as usize);
        let at = descriptor.as_mut_ptr().cast();
        // SAFETY: `at` points to at least `length` writable bytes, aligned for a security descriptor.
        if length == 0 || unsafe { GetKernelObjectSecurity(handle, OWNER_SECURITY_INFORMATION, at, length, &mut length) } == 0 {
            return Err(Error::last_os_error());
        }
        let (mut owner, mut defaulted) = (null_mut(), 0);
        // SAFETY: the call above filled `at` with a security descriptor; both results go into locals.
        if unsafe { GetSecurityDescriptorOwner(at, &mut owner, &mut defaulted) } == 0 || owner.is_null() {
            return Err(Error::new(ErrorKind::PermissionDenied, "the pipe has no owner"));
        }
        // SAFETY: `owner` is a SID in `descriptor` and the other one in `user`, both alive for the call.
        Ok(unsafe { EqualSid(owner, user.sid()) } != 0)
    }
}

/// ipc.net.ts `createRandomIPCHandle` on Windows.
pub fn random_ipc_handle() -> String {
    format!(r"\\.\pipe\vscode-ipc-{}-sock", crate::main_thread_storage::generate_uuid())
}

impl Read for &Stream {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        let handle = self.0.as_raw_handle();
        let length = u32::try_from(buf.len()).unwrap_or(u32::MAX);
        // SAFETY: `buf` is writable for `length` bytes and outlives the operation: overlapped() returns only once it ended.
        match overlapped(handle, limit(&self.1), |overlapped| unsafe { ReadFile(handle, buf.as_mut_ptr(), length, null_mut(), overlapped) }) {
            Ok(read) => Ok(read as usize),
            Err(error) if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(0),
            Err(error) => Err(error),
        }
    }
}

impl Write for &Stream {
    fn write(&mut self, buf: &[u8]) -> Result<usize> {
        let handle = self.0.as_raw_handle();
        let length = u32::try_from(buf.len()).unwrap_or(u32::MAX);
        // SAFETY: `buf` is readable for `length` bytes and outlives the operation: overlapped() returns only once it ended.
        overlapped(handle, limit(&self.2), |overlapped| unsafe { WriteFile(handle, buf.as_ptr(), length, null_mut(), overlapped) }).map(|written| written as usize)
    }

    fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        (&*self).read(buf)
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> Result<usize> {
        (&*self).write(buf)
    }

    fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

fn wide(name: &Path) -> Vec<u16> {
    name.as_os_str().encode_wide().chain([0]).collect()
}

/// A user of this computer: a `TOKEN_USER` with its SID behind it in the same memory.
struct User(Vec<u64>);

impl User {
    /// The one this process runs as.
    fn current() -> Result<User> {
        let mut token = null_mut();
        // SAFETY: the handle of this process is always valid; `token` is a local the call fills.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: an open handle (checked above) that nothing else owns.
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut length = 0;
        // SAFETY: without a buffer the call only writes the length it needs into a local.
        unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut length) };
        let mut user = words(length as usize);
        // SAFETY: `user` has at least `length` writable bytes, aligned for the pointer a TOKEN_USER starts with.
        if length == 0 || unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, user.as_mut_ptr().cast(), length, &mut length) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(User(user))
    }

    /// Valid while `self` lives.
    fn sid(&self) -> PSID {
        // SAFETY: whoever makes a `User` fills it with a TOKEN_USER. Its SID lies in the same heap memory, which stays in
        // place when `self` moves.
        unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }
}

/// A user and an access list with one entry, everything for that user. As words, for the alignment of an `ACL`.
struct OnlyUser {
    user: User,
    list: Vec<u64>,
}

impl OnlyUser {
    fn current() -> Result<OnlyUser> {
        let user = User::current()?;
        // SAFETY: a valid SID while `user` lives.
        let size = size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() + unsafe { GetLengthSid(user.sid()) } as usize;
        let mut list = words(size);
        let acl = list.as_mut_ptr().cast::<ACL>();
        let bytes = (list.len() * size_of::<u64>()) as u32;
        // SAFETY: `acl` points to `bytes` writable bytes of `list`, enough for the list and one entry with this SID,
        // which the second call copies.
        if unsafe { InitializeAcl(acl, bytes, ACL_REVISION) == 0 || AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, user.sid()) == 0 } {
            return Err(Error::last_os_error());
        }
        Ok(OnlyUser { user, list })
    }
}

/// Zeroed memory of at least `bytes`, aligned for a pointer.
fn words(bytes: usize) -> Vec<u64> {
    vec![0; bytes.div_ceil(size_of::<u64>())]
}

/// One pipe instance as libuv's server creates them (`uv_pipe_bind`, `pipe_alloc_accept`): duplex, byte mode, local
/// clients only.
fn create_instance(name: &[u16], flags: FILE_FLAGS_AND_ATTRIBUTES, access: Option<&OnlyUser>) -> Result<OwnedHandle> {
    let mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    // SAFETY: SECURITY_DESCRIPTOR is integers and pointers, valid when zeroed.
    let mut descriptor: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
    let at = (&raw mut descriptor).cast();
    if let Some(OnlyUser { user, list }) = access {
        // SECURITY_DESCRIPTOR_REVISION, whose windows-sys feature nothing else here needs.
        const REVISION: u32 = 1;
        // SAFETY: `at` is a local descriptor. `list` holds an initialized ACL and `user` a SID, and both outlive it.
        if unsafe { InitializeSecurityDescriptor(at, REVISION) == 0 || SetSecurityDescriptorOwner(at, user.sid(), 0) == 0 || SetSecurityDescriptorDacl(at, 1, list.as_ptr().cast(), 0) == 0 } {
            return Err(Error::last_os_error());
        }
    }
    let attributes = SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: at, bInheritHandle: 0 };
    let attributes = access.map_or(null(), |_| &raw const attributes);
    // SAFETY: `name` is NUL-terminated UTF-16 and `attributes` null or a local with its descriptor and list, all alive
    // for the call.
    let handle = unsafe { CreateNamedPipeW(name.as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | flags, mode, PIPE_UNLIMITED_INSTANCES, BUFFER_SIZE, BUFFER_SIZE, 0, attributes) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    // SAFETY: a valid handle (checked above) that nothing else owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// Starts one overlapped operation and waits for it, at most `timeout`; the bytes it moved.
fn overlapped(handle: HANDLE, timeout: Option<Duration>, start: impl FnOnce(*mut OVERLAPPED) -> i32) -> Result<u32> {
    // SAFETY: null arguments make an unnamed manual-reset event.
    let event = unsafe { CreateEventW(null(), 1, 0, null()) };
    if event.is_null() {
        return Err(Error::last_os_error());
    }
    // SAFETY: a non-null event handle (checked above) that nothing else owns.
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    // SAFETY: OVERLAPPED is integers and pointers, valid when zeroed.
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    overlapped.hEvent = event.as_raw_handle();
    if start(&mut overlapped) == 0 {
        let error = Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
            return Err(error);
        }
    }
    let milliseconds = timeout.map_or(INFINITE, |timeout| u32::try_from(timeout.as_millis()).unwrap_or(INFINITE - 1));
    let mut transferred = 0;
    // SAFETY: `overlapped` is the structure the operation started with; `transferred` is a local.
    if unsafe { GetOverlappedResultEx(handle, &overlapped, &mut transferred, milliseconds, 0) } != 0 {
        return Ok(transferred);
    }
    let error = Error::last_os_error();
    if error.raw_os_error() == Some(WAIT_TIMEOUT as i32) {
        // SAFETY: the OVERLAPPED lives on this stack: the cancelled operation must end before it goes.
        let finished = unsafe {
            CancelIoEx(handle, &overlapped);
            GetOverlappedResult(handle, &overlapped, &mut transferred, 1)
        };
        // It ended before the cancel reached it: its bytes count.
        if finished != 0 {
            return Ok(transferred);
        }
        return Err(Error::new(ErrorKind::TimedOut, "the pipe operation timed out"));
    }
    Err(error)
}

#[cfg(test)]
mod user_tests {
    use super::*;
    use windows_sys::Win32::Security::{CreateWellKnownSid, WinLocalSystemSid};

    /// The system account, which owns no pipe of a test.
    fn system() -> User {
        const LONGEST_SID: u32 = 68;
        let mut user = words(size_of::<TOKEN_USER>() + LONGEST_SID as usize);
        let at = user.as_mut_ptr().cast::<TOKEN_USER>();
        let mut length = LONGEST_SID;
        // SAFETY: the memory after the TOKEN_USER holds the longest SID there is, and `user` is zeroed, which a
        // TOKEN_USER may be.
        unsafe {
            let sid = at.add(1).cast();
            assert_ne!(CreateWellKnownSid(WinLocalSystemSid, null_mut(), sid, &mut length), 0);
            (*at).User.Sid = sid;
        }
        User(user)
    }

    #[test]
    fn a_pipe_for_the_current_user_lets_that_user_in() {
        let name = random_ipc_handle();
        let mut listener = Listener::bind_for_current_user(Path::new(&name)).unwrap();
        for _ in 0..2 {
            let mut client = Stream::connect(Path::new(&name)).unwrap();
            let mut server = listener.accept(None).unwrap();
            client.write_all(b"hi").unwrap();
            let mut read = [0; 2];
            server.read_exact(&mut read).unwrap();
            assert_eq!(&read, b"hi");
        }
    }

    #[test]
    fn a_client_knows_whose_pipe_it_is() {
        let name = random_ipc_handle();
        let _listener = Listener::bind_for_current_user(Path::new(&name)).unwrap();
        let client = Stream::connect(Path::new(&name)).unwrap();
        assert!(client.is_served_by_current_user());
        assert!(!client.is_owned_by(&system()).unwrap(), "a pipe of somebody else");
    }
}
