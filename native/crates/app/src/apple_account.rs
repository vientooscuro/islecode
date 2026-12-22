//! An Apple account of the app, shared by its windows: who is signed in, the App Store Connect session, and the
//! session's place in the login Keychain. The sign-in itself is the crate `apple_id`. [`accounts::AppleAccounts`] holds
//! the several ones.
//!
//! [`AppleAccount::state`] never waits. Every other call that says "blocking" asks Apple or the Keychain, one at a time:
//! run it on the background executor, or through [`AppleAccount::run`].

pub mod accounts;
pub mod app_password;
#[cfg(test)]
pub(crate) mod tests;

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use apple_id::{Account, CodeTarget, Error, Phone, Progress, SecondFactor, Secret, Session, SignIn, Transport};
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};

use self::app_password::AppPasswords;

#[derive(Clone, PartialEq)]
pub enum State {
    /// The Keychain was not read yet.
    Unread,
    SignedOut,
    SigningIn,
    NeedsCode(Arc<CodeRequest>),
    SignedIn(Arc<Account>),
    /// Apple refused the session: the account has to sign in again.
    Expired(Arc<Account>),
}

/// The state's name alone: a log must not name the user.
impl fmt::Debug for State {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            State::Unread => "Unread",
            State::SignedOut => "SignedOut",
            State::SigningIn => "SigningIn",
            State::NeedsCode(_) => "NeedsCode(..)",
            State::SignedIn(_) => "SignedIn(..)",
            State::Expired(_) => "Expired(..)",
        })
    }
}

/// The verification code Apple waits for.
#[derive(Debug, PartialEq)]
pub struct CodeRequest {
    pub length: usize,
    pub phones: Vec<Phone>,
    /// Where the code went; none when the user chooses a number first.
    pub target: Option<CodeTarget>,
}

impl CodeRequest {
    fn of(factor: &SecondFactor) -> State {
        State::NeedsCode(Arc::new(CodeRequest { length: factor.code_length(), phones: factor.phones().to_vec(), target: factor.target() }))
    }
}

/// Why a call failed. `Display` is a sentence for the user.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// Nobody is signed in.
    SignedOut,
    /// Another sign-in runs, or the account is signed in already.
    Busy,
    /// [`AppleAccount::cancel_sign_in`] came before the answer.
    Canceled,
    Apple(Error),
    Keychain(String),
    /// An app-specific password is still in the Keychain, and the account still signed in.
    Password(String),
    /// The Keychain did not give or take an app-specific password.
    AppPassword(String),
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Failure::SignedOut => f.write_str("No Apple Account is signed in."),
            Failure::Busy => f.write_str("A sign-in is already running."),
            Failure::Canceled => f.write_str("The sign-in was canceled."),
            Failure::Apple(error) => error.fmt(f),
            Failure::Keychain(message) => write!(f, "The Keychain refused the session: {message}"),
            Failure::Password(message) => write!(f, "You are still signed in, because the Keychain did not delete the app-specific password: {message}. Try again."),
            Failure::AppPassword(message) => write!(f, "The Keychain refused the app-specific password: {message}"),
        }
    }
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Failure::Apple(error)
    }
}

/// Where the session rests between two starts of the app.
pub trait Vault: Send + Sync {
    fn read(&self) -> Result<Option<Secret>, String>;
    fn write(&self, session: &Secret) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

/// The login Keychain. The service is not the one of the extensions' secrets (exthost `main_thread_secret_state.rs`), and
/// that API takes no service, so no extension can name this item.
struct Keychain {
    service: String,
    /// The item of one account: the first is the one that a version with a single account wrote.
    item: String,
}

/// errSecItemNotFound.
const ITEM_NOT_FOUND: i32 = -25300;

impl Vault for Keychain {
    fn read(&self) -> Result<Option<Secret>, String> {
        match security_framework::passwords::get_generic_password(&self.service, &self.item) {
            // The buffer becomes the secret, which wipes it.
            Ok(bytes) => Ok(String::from_utf8(bytes).map_err(|error| drop(zeroize::Zeroizing::new(error.into_bytes()))).ok().map(Secret::new)),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, session: &Secret) -> Result<(), String> {
        security_framework::passwords::set_generic_password(&self.service, &self.item, session.expose().as_bytes()).map_err(|error| error.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        match security_framework::passwords::delete_generic_password(&self.service, &self.item) {
            Err(error) if error.code() != ITEM_NOT_FOUND => Err(error.to_string()),
            _ => Ok(()),
        }
    }
}

#[derive(Clone)]
pub struct AppleAccount(Arc<Inner>);

struct Inner {
    transport: Arc<dyn Transport>,
    vault: Box<dyn Vault>,
    passwords: Arc<dyn AppPasswords>,
    /// Locked for a moment only.
    shared: Mutex<Shared>,
    /// Locked while Apple or the Keychain answers. Take it before `shared`, never after.
    work: Mutex<Work>,
}

struct Shared {
    state: State,
    /// The state a canceled or failed sign-in goes back to.
    resting: State,
    /// Rises with each sign-in and each cancel: the answer of an older one is dropped.
    attempt: u64,
    keychain_error: Option<String>,
    listeners: Vec<UnboundedSender<()>>,
}

#[derive(Default)]
struct Work {
    read: bool,
    session: Option<Session>,
    expired: bool,
    /// Kept between two presses of Sign In: a new one asks Apple for more than the password check.
    sign_in: Option<SignIn>,
    factor: Option<SecondFactor>,
}

impl AppleAccount {
    pub fn new(transport: Arc<dyn Transport>, vault: Box<dyn Vault>, passwords: Arc<dyn AppPasswords>) -> Self {
        let shared = Shared { state: State::Unread, resting: State::Unread, attempt: 0, keychain_error: None, listeners: Vec::new() };
        AppleAccount(Arc::new(Inner { transport, vault, passwords, shared: Mutex::new(shared), work: Mutex::default() }))
    }

    /// Fails unless this Apple ID is signed in now. Blocking.
    pub fn check_owner(&self, apple_id: &str) -> Result<(), Failure> {
        self.owned(apple_id, &mut self.work())
    }

    /// The app-specific password of the signed-in Apple ID. Blocking.
    pub fn app_password(&self, apple_id: &str) -> Result<Option<Secret>, Failure> {
        let mut work = self.work();
        self.owned(apple_id, &mut work)?;
        self.0.passwords.read(apple_id).map_err(Failure::AppPassword)
    }

    /// Keeps it until the sign-out. The lock is the one of the sign-in and the sign-out, so none of them can come between
    /// the check and the write, and nothing is written after a sign-out. Blocking.
    pub fn keep_app_password(&self, apple_id: &str, password: &Secret) -> Result<(), Failure> {
        let mut work = self.work();
        self.owned(apple_id, &mut work)?;
        self.0.passwords.write(apple_id, password).map_err(Failure::AppPassword)
    }

    /// Deletes it without signing out: Apple refused it. Blocking.
    pub fn forget_app_password(&self, apple_id: &str) -> Result<(), Failure> {
        let _work = self.work();
        self.0.passwords.delete(apple_id).map_err(Failure::AppPassword)
    }

    fn owned(&self, apple_id: &str, work: &mut Work) -> Result<(), Failure> {
        self.read(work)?;
        if work.expired {
            return Err(Error::SessionExpired.into());
        }
        let session = work.session.as_ref().ok_or(Failure::SignedOut)?;
        if session.account().email.eq_ignore_ascii_case(apple_id) { Ok(()) } else { Err(Error::OtherAccount.into()) }
    }

    /// For the parts of a build, which go to Apple's storage without the session.
    pub fn transport(&self) -> &dyn Transport {
        &*self.0.transport
    }

    pub fn state(&self) -> State {
        self.shared().state.clone()
    }

    /// Why the last session could not be kept: it ends with the app then.
    pub fn keychain_error(&self) -> Option<String> {
        self.shared().keychain_error.clone()
    }

    /// A message after each change of the state, for every window.
    pub fn changes(&self) -> UnboundedReceiver<()> {
        let (sender, receiver) = unbounded();
        self.shared().listeners.push(sender);
        receiver
    }

    /// Reads the session from the Keychain, once. Blocking.
    pub fn load(&self) -> Result<State, Failure> {
        self.read(&mut self.work())?;
        Ok(self.state())
    }

    /// Calls Apple with the session, one call at a time, and keeps the cookies Apple renewed. A session Apple refuses
    /// becomes [`State::Expired`], and every later call fails without asking until the next sign-in. Blocking.
    pub fn with_session<T>(&self, call: impl FnOnce(&mut Session) -> apple_id::Result<T>) -> Result<T, Failure> {
        let mut work = self.work();
        self.read(&mut work)?;
        if work.expired {
            return Err(Error::SessionExpired.into());
        }
        let session = work.session.as_mut().ok_or(Failure::SignedOut)?;
        let before = session.account().email.clone();
        let result = call(session);
        if !session.account().email.eq_ignore_ascii_case(&before) {
            // The Apple ID was renamed, and no sign-out would find the password of the old one.
            let _ = self.0.passwords.delete(&before);
        }
        work.expired = matches!(result, Err(Error::SessionExpired));
        self.keep(&work);
        Ok(result?)
    }

    /// [`Self::with_session`] on the background executor.
    pub fn run<T: Send + 'static>(&self, executor: &gpui::BackgroundExecutor, call: impl FnOnce(&mut Session) -> apple_id::Result<T> + Send + 'static) -> gpui::Task<Result<T, Failure>> {
        let account = self.clone();
        executor.spawn(async move { account.with_session(call) })
    }

    /// Checks the password, once: Apple locks an account after several wrong ones. The state then is signed in, or a
    /// code is needed. After a failure the same form can try again. Blocking.
    pub fn sign_in(&self, apple_id: &str, password: Secret) -> Result<(), Failure> {
        let attempt = {
            let mut shared = self.shared();
            if matches!(shared.state, State::SigningIn | State::NeedsCode(_) | State::SignedIn(_)) {
                return Err(Failure::Busy);
            }
            shared.attempt += 1;
            shared.publish(State::SigningIn);
            shared.attempt
        };
        let mut work = self.work();
        if let Err(failure) = self.read(&mut work) {
            self.rest(attempt);
            return Err(failure);
        }
        if work.session.is_some() && !work.expired {
            // The Keychain had an account.
            self.rest(attempt);
            return Err(Failure::Busy);
        }
        let previous = work.session.as_ref().map(Session::save);
        let sign_in = work.sign_in.get_or_insert_with(|| SignIn::new(self.0.transport.clone(), previous.as_ref()));
        let progress = sign_in.start(apple_id, password);
        if progress.is_ok() {
            work.sign_in = None;
        }
        match progress {
            Ok(Progress::SignedIn(session)) => self.signed_in(&mut work, session, attempt),
            Ok(Progress::NeedsCode(factor)) => {
                self.advance(attempt, CodeRequest::of(&factor))?;
                work.factor = Some(factor);
                Ok(())
            }
            Err(error) => {
                self.rest(attempt);
                Err(if self.is_current(attempt) { error.into() } else { Failure::Canceled })
            }
        }
    }

    /// Sends a new code. Blocking.
    pub fn send_code(&self, target: CodeTarget) -> Result<(), Failure> {
        self.with_factor(|factor| factor.send_code(target)).map(drop)
    }

    /// The state stays at the code after an error that another code or another press can mend. Blocking.
    pub fn submit_code(&self, code: &str) -> Result<(), Failure> {
        let attempt = self.shared().attempt;
        let (mut work, session) = self.with_factor(|factor| factor.submit(code))?;
        self.signed_in(&mut work, session, attempt)
    }

    fn with_factor<T>(&self, call: impl FnOnce(&mut SecondFactor) -> apple_id::Result<T>) -> Result<(MutexGuard<'_, Work>, T), Failure> {
        let attempt = self.shared().attempt;
        let mut work = self.work();
        if !self.is_current(attempt) {
            return Err(Failure::Canceled);
        }
        let factor = work.factor.as_mut().ok_or(Failure::Canceled)?;
        let result = call(factor);
        if !self.is_current(attempt) {
            work.factor = None;
            return Err(Failure::Canceled);
        }
        match result {
            Ok(value) => {
                let request = CodeRequest::of(factor);
                if let Err(canceled) = self.advance(attempt, request) {
                    work.factor = None;
                    return Err(canceled);
                }
                Ok((work, value))
            }
            Err(error) => {
                if ends_sign_in(&error) {
                    work.factor = None;
                    self.rest(attempt);
                }
                Err(error.into())
            }
        }
    }

    /// Ends a sign-in at once, also while Apple is asked. Never waits.
    pub fn cancel_sign_in(&self) {
        let mut shared = self.shared();
        if matches!(shared.state, State::SigningIn | State::NeedsCode(_)) {
            shared.attempt += 1;
            let resting = shared.resting.clone();
            shared.publish(resting);
        }
        drop(shared);
        // A running call drops what it has when it ends.
        if let Ok(mut work) = self.0.work.try_lock() {
            (work.sign_in, work.factor) = (None, None);
        }
    }

    /// Forgets the app-specific password and the session here, then ends the session at Apple. An error of Apple does not
    /// keep the account. One of the Keychain does, so that it shows and the next try deletes what is left. The `last`
    /// account takes the passwords of every Apple ID with it. Blocking.
    pub fn sign_out(&self, last: bool) -> Result<(), Failure> {
        self.cancel_sign_in();
        let mut work = self.work();
        // Only for the Apple ID: an item that cannot be read still goes.
        let _ = self.read(&mut work);
        // First, and whatever the session is worth.
        let deleted = match &work.session {
            _ if last => self.0.passwords.delete_all(),
            Some(session) => self.0.passwords.delete(&session.account().email),
            None => Ok(()),
        };
        deleted.map_err(Failure::Password)?;
        // Also a session that was never read goes.
        self.0.vault.delete().map_err(Failure::Keychain)?;
        let session = work.session.take().filter(|_| !work.expired);
        *work = Work { read: true, ..Work::default() };
        let mut shared = self.shared();
        (shared.resting, shared.keychain_error) = (State::SignedOut, None);
        shared.publish(State::SignedOut);
        drop(shared);
        session.map_or(Ok(()), |session| Ok(session.sign_out()?))
    }

    /// Forgets the session of `email` here, and leaves its password: another account took the Apple ID over. Blocking.
    fn give_up(&self, email: &str) {
        let mut work = self.work();
        if !work.session.as_ref().is_some_and(|session| session.account().email.eq_ignore_ascii_case(email)) || self.0.vault.delete().is_err() {
            return;
        }
        *work = Work { read: true, ..Work::default() };
        let mut shared = self.shared();
        (shared.resting, shared.keychain_error) = (State::SignedOut, None);
        shared.publish(State::SignedOut);
    }

    /// The state comes before the Keychain: from here on it is a sign-out that ends the session, not a cancel.
    fn signed_in(&self, work: &mut Work, session: Session, attempt: u64) -> Result<(), Failure> {
        self.advance(attempt, State::SignedIn(Arc::new(session.account().clone())))?;
        *work = Work { read: true, session: Some(session), ..Work::default() };
        self.keep(work);
        Ok(())
    }

    /// Moves the sign-in `attempt` on, unless it was canceled: one lock for the question and the answer.
    fn advance(&self, attempt: u64, state: State) -> Result<(), Failure> {
        let mut shared = self.shared();
        if shared.attempt != attempt {
            return Err(Failure::Canceled);
        }
        shared.publish(state);
        Ok(())
    }

    fn read(&self, work: &mut Work) -> Result<(), Failure> {
        if work.read {
            return Ok(());
        }
        let saved = self.0.vault.read().map_err(Failure::Keychain)?;
        work.read = true;
        work.session = saved.and_then(|saved| Session::restore(self.0.transport.clone(), &saved));
        let state = work.session.as_ref().map_or(State::SignedOut, |session| State::SignedIn(Arc::new(session.account().clone())));
        let mut shared = self.shared();
        shared.resting = state.clone();
        if shared.state == State::Unread {
            shared.publish(state);
        }
        Ok(())
    }

    /// Saves the session and publishes its account.
    fn keep(&self, work: &Work) {
        let Some(session) = &work.session else { return };
        let kept = self.0.vault.write(&session.save());
        let account = Arc::new(session.account().clone());
        let state = if work.expired { State::Expired(account) } else { State::SignedIn(account) };
        let mut shared = self.shared();
        shared.keychain_error = kept.err();
        shared.resting = state.clone();
        shared.publish(state);
    }

    /// The sign-in `attempt` ended without an account.
    fn rest(&self, attempt: u64) {
        let mut shared = self.shared();
        if shared.attempt == attempt {
            let resting = shared.resting.clone();
            shared.publish(resting);
        }
    }

    fn is_current(&self, attempt: u64) -> bool {
        self.shared().attempt == attempt
    }

    fn shared(&self) -> MutexGuard<'_, Shared> {
        self.0.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn work(&self) -> MutexGuard<'_, Work> {
        self.0.work.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Shared {
    fn publish(&mut self, state: State) {
        if self.state != state {
            self.state = state;
            self.listeners.retain(|listener| listener.unbounded_send(()).is_ok());
        }
    }
}

/// Whether no further code can help this sign-in.
fn ends_sign_in(error: &Error) -> bool {
    !matches!(
        error,
        Error::WrongCode | Error::TooManyCodesSent | Error::CodeNotSent | Error::RateLimited | Error::Offline | Error::Interrupted | Error::ServiceUnavailable { .. } | Error::ProtocolChanged { .. }
    )
}
