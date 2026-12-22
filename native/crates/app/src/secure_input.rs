//! Secure event input, as NSSecureTextField turns it on: while a password input has the keyboard, no other process sees
//! the keys. It counts for the whole system, so a guard ends it in every case.

#[cfg(not(test))]
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn EnableSecureEventInput() -> i32;
    fn DisableSecureEventInput() -> i32;
}

/// On from its creation until it is dropped. The system also ends it with the process.
pub struct SecureInput(());

impl SecureInput {
    pub fn new() -> Self {
        switch(true);
        SecureInput(())
    }
}

impl Drop for SecureInput {
    fn drop(&mut self) {
        switch(false);
    }
}

/// The system counts the calls of a process: each guard makes one of each.
#[cfg(not(test))]
fn switch(on: bool) {
    // SAFETY: both functions take no argument, touch no memory of the caller and only change a count of the window
    // server's for this process.
    let _ = unsafe { if on { EnableSecureEventInput() } else { DisableSecureEventInput() } };
}

#[cfg(test)]
thread_local! {
    /// The guards alive: a test must not take the keyboard of the machine it runs on.
    pub static GUARDS: std::cell::Cell<i32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn switch(on: bool) {
    GUARDS.set(GUARDS.get() + if on { 1 } else { -1 });
}
