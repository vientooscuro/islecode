//! Who is at the other end of a Unix socket.

use std::io::{Error, Result};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;

pub(super) fn own_uid() -> u32 {
    // SAFETY: takes nothing, cannot fail and touches no memory of ours.
    unsafe { libc::geteuid() }
}

#[cfg(target_os = "macos")]
fn peer_uid(stream: &UnixStream) -> Result<u32> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: the descriptor is open while `stream` is borrowed, and the call fills two locals of the types it asks for.
    match unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } {
        0 => Ok(uid),
        _ => Err(Error::last_os_error()),
    }
}

#[cfg(target_os = "linux")]
fn peer_uid(stream: &UnixStream) -> Result<u32> {
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let size = size_of::<libc::ucred>() as libc::socklen_t;
    let mut length = size;
    // SAFETY: the descriptor is open while `stream` is borrowed, and the kernel writes at most `length` bytes, the size
    // of the local `peer`.
    let status = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&raw mut peer).cast(), &mut length) };
    match status {
        0 if length == size => Ok(peer.uid),
        0 => Err(Error::other("the peer has no credentials")),
        _ => Err(Error::last_os_error()),
    }
}

/// Only the same user: root and every other one are strangers. A peer that cannot be read is one too.
fn is_own(peer: Result<u32>, own: u32) -> bool {
    peer.is_ok_and(|uid| uid == own)
}

pub(super) fn same_user(stream: &UnixStream) -> bool {
    is_own(peer_uid(stream), own_uid())
}

#[test]
fn only_the_same_user_is_let_in() {
    let (ours, _theirs) = UnixStream::pair().unwrap();
    assert_eq!(peer_uid(&ours).unwrap(), own_uid());
    assert!(same_user(&ours));
    assert!(!is_own(Ok(501), 502) && !is_own(Ok(0), 502) && !is_own(Err(Error::other("gone")), 502));
}
