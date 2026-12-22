use std::collections::VecDeque;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};

use apple_id::{Delivery, Request, Response, TransportError};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde_json::{Value, json};

use super::*;

pub(crate) const PASSWORD: &str = "correct horse";
const AUTH: &str = "https://idmsa.apple.com/appleauth/auth";
const CONNECT: &str = "https://appstoreconnect.apple.com";

/// Apple as a list of answers. After the last one the network is gone.
#[derive(Default)]
pub(crate) struct Apple {
    answers: Mutex<VecDeque<(String, Response)>>,
    sent: Mutex<Vec<String>>,
    /// Runs before the next answer, as something that happens meanwhile.
    pub(crate) meanwhile: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Apple {
    pub(crate) fn answer(&self, call: &str, status: u16, body: Value, headers: &[(&str, &str)]) {
        let headers = headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
        self.answers.lock().unwrap().push_back((call.to_owned(), Response { status, headers, body: body.to_string().into_bytes().into() }));
    }

    /// The start of a sign-in, up to the check of the password. The server's value is any number: no answer proves it.
    pub(crate) fn password_check(&self, status: u16, body: Value) {
        self.answer(&format!("HEAD {CONNECT}/logout"), 302, json!({}), &[("Location", "https://idmsa.apple.com/appleauth/signout?widgetKey=key1")]);
        self.answer(&format!("GET {AUTH}/signin?widgetKey=key1"), 200, json!({}), &[("X-Apple-HC-Bits", "4"), ("X-Apple-HC-Challenge", "4d74fb15")]);
        let start = json!({ "iteration": 1000, "salt": BASE64_STANDARD.encode([7; 16]), "b": BASE64_STANDARD.encode([5; 256]), "c": "c1", "protocol": "s2k" });
        self.answer(&format!("POST {AUTH}/signin/init"), 200, start, &[]);
        self.answer(&format!("POST {AUTH}/signin/complete?isRememberMeEnabled=false"), status, body, &[("scnt", "s1"), ("X-Apple-ID-Session-Id", "id1")]);
    }

    /// A sign-in that needs a code from a trusted device or one of two numbers.
    pub(crate) fn asks_for_code(&self) {
        self.password_check(409, json!({}));
        let phones = json!([{ "id": 1, "numberWithDialCode": "+49 •••• •••••85", "pushMode": "sms" }, { "id": 3, "numberWithDialCode": "+49 ••••• •••••80", "pushMode": "voice" }]);
        self.answer(&format!("GET {AUTH}"), 200, json!({ "trustedPhoneNumbers": phones, "securityCode": { "length": 6 } }), &[]);
    }

    pub(crate) fn code_check(&self, kind: &str, status: u16) {
        self.answer(&format!("POST {AUTH}/verify/{kind}/securitycode"), status, json!({}), &[]);
        if status < 300 {
            self.answer(&format!("GET {AUTH}/2sv/trust"), 204, json!({}), &[]);
        }
    }

    pub(crate) fn sends_code(&self, call: &str) {
        self.answer(&format!("PUT {AUTH}/verify/{call}"), 200, json!({}), &[]);
    }

    pub(crate) fn session(&self, roles: &[&str]) {
        let teams = json!([{ "providerId": 4321, "name": "Example Team" }, { "providerId": 99, "name": "Other Team" }]);
        let provider = json!({ "providerId": 4321, "publicProviderId": "12345678-1234-1234-1234-123456789012", "name": "Example Team" });
        let body = json!({ "user": { "fullName": "Dev Example", "emailAddress": "dev@example.com" }, "provider": provider, "availableProviders": teams, "roles": roles });
        self.answer(&format!("GET {CONNECT}/olympus/v1/session"), 200, body, &[("Set-Cookie", "itctx=renewed; Path=/; Secure")]);
    }

    pub(crate) fn session_refused(&self) {
        self.answer(&format!("GET {CONNECT}/olympus/v1/session"), 401, json!({}), &[]);
    }

    /// The calls since the last time; every answer must have been asked for.
    pub(crate) fn finish(&self) -> Vec<String> {
        assert!(self.answers.lock().unwrap().is_empty(), "answers were not asked for");
        std::mem::take(&mut self.sent.lock().unwrap())
    }
}

impl Transport for Apple {
    fn send(&self, request: &Request) -> Result<Response, TransportError> {
        if let Some(meanwhile) = self.meanwhile.lock().unwrap().take() {
            meanwhile();
        }
        let call = format!("{} {}", request.method, request.url);
        let everything = format!("{call} {:?} {}", request.headers, String::from_utf8_lossy(request.body.as_deref().map_or(&[][..], |body| body)));
        assert!(!everything.contains(PASSWORD), "the password leaves the process");
        let (expected, answer) = self.answers.lock().unwrap().pop_front().ok_or(TransportError::Unreachable)?;
        assert_eq!(call, expected);
        self.sent.lock().unwrap().push(call);
        Ok(answer)
    }

    fn send_part(&self, _: &Request, _: &mut (dyn Read + Send), _: u64, _: &AtomicBool) -> Result<Response, TransportError> {
        Err(TransportError::Unreachable)
    }
}

/// A Keychain in memory, whose clones are the same one.
#[derive(Clone, Default)]
pub(crate) struct Memory {
    pub(crate) saved: Arc<Mutex<Option<String>>>,
    pub(crate) broken: Arc<AtomicBool>,
    /// Runs before the next write.
    pub(crate) meanwhile: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
}

impl Memory {
    fn check(&self) -> Result<(), String> {
        if self.broken.load(Ordering::Relaxed) { Err("locked".into()) } else { Ok(()) }
    }

    /// The one of [`Self::with_session`] with another Apple ID.
    pub(crate) fn of(email: &str) -> Self {
        let memory = Memory::with_session(&["DEVELOPER"]);
        let saved = memory.saved.lock().unwrap().as_ref().unwrap().replace("dev@example.com", email);
        *memory.saved.lock().unwrap() = Some(saved);
        memory
    }

    /// A session of an earlier start of the app.
    pub(crate) fn with_session(roles: &[&str]) -> Self {
        let teams = json!([
            { "id": 4321, "name": "Example Team", "public_id": "12345678-1234-1234-1234-123456789012", "selected": true, "roles": roles },
            { "id": 99, "name": "Other Team", "public_id": null, "selected": false, "roles": [] },
        ]);
        let saved = json!({ "version": 1, "account": { "name": "Dev Example", "email": "dev@example.com", "teams": teams }, "cookies": [] });
        Memory { saved: Arc::new(Mutex::new(Some(saved.to_string()))), broken: Arc::default(), meanwhile: Arc::default() }
    }
}

/// App-specific passwords in memory, by Apple ID.
#[derive(Clone, Default)]
pub(crate) struct Passwords {
    pub(crate) saved: Arc<Mutex<std::collections::BTreeMap<String, String>>>,
    pub(crate) broken: Arc<AtomicBool>,
}

impl AppPasswords for Passwords {
    fn read(&self, apple_id: &str) -> Result<Option<Secret>, String> {
        Ok(self.saved.lock().unwrap().get(&apple_id.to_lowercase()).cloned().map(Secret::new))
    }

    fn write(&self, apple_id: &str, password: &Secret) -> Result<(), String> {
        self.saved.lock().unwrap().insert(apple_id.to_lowercase(), password.expose().to_owned());
        Ok(())
    }

    fn delete(&self, apple_id: &str) -> Result<(), String> {
        if self.broken.load(Ordering::Relaxed) {
            return Err("locked".into());
        }
        self.saved.lock().unwrap().remove(&apple_id.to_lowercase());
        Ok(())
    }

    fn delete_all(&self) -> Result<(), String> {
        if self.broken.load(Ordering::Relaxed) {
            return Err("locked".into());
        }
        self.saved.lock().unwrap().clear();
        Ok(())
    }
}

impl Vault for Memory {
    fn read(&self) -> Result<Option<Secret>, String> {
        self.check()?;
        Ok(self.saved.lock().unwrap().clone().map(Secret::new))
    }

    fn write(&self, session: &Secret) -> Result<(), String> {
        if let Some(meanwhile) = self.meanwhile.lock().unwrap().take() {
            meanwhile();
        }
        self.check()?;
        *self.saved.lock().unwrap() = Some(session.expose().to_owned());
        Ok(())
    }

    fn delete(&self) -> Result<(), String> {
        self.check()?;
        *self.saved.lock().unwrap() = None;
        Ok(())
    }
}

pub(crate) fn nobody() -> AppleAccount {
    AppleAccount::new(Arc::new(Apple::default()), Box::new(Memory::default()), Arc::new(Passwords::default()))
}

pub(crate) fn account(memory: &Memory) -> (Arc<Apple>, AppleAccount) {
    let apple = Arc::new(Apple::default());
    (apple.clone(), AppleAccount::new(apple, Box::new(memory.clone()), Arc::new(Passwords::default())))
}

fn password() -> Secret {
    Secret::new(PASSWORD.to_owned())
}

fn name(state: &State) -> String {
    format!("{state:?}")
}

#[test]
fn a_sign_in_with_a_code_ends_in_the_keychain() {
    let memory = Memory::default();
    let (apple, account) = account(&memory);
    let mut changes = account.changes();
    assert_eq!(account.state(), State::Unread);
    apple.asks_for_code();
    account.sign_in("dev@example.com", password()).unwrap();
    let State::NeedsCode(request) = account.state() else { panic!("{:?}", account.state()) };
    assert_eq!((request.length, request.phones.len(), request.target), (6, 2, Some(CodeTarget::TrustedDevices)));

    let call = CodeTarget::Phone { id: 3, delivery: Delivery::Call };
    apple.sends_code("phone");
    account.send_code(call).unwrap();
    assert!(matches!(account.state(), State::NeedsCode(request) if request.target == Some(call)));
    apple.code_check("phone", 401);
    assert_eq!(account.submit_code("000000"), Err(Error::WrongCode.into()));
    assert_eq!(name(&account.state()), "NeedsCode(..)", "another code can be typed");
    assert!(memory.saved.lock().unwrap().is_none());
    apple.code_check("phone", 204);
    apple.session(&["ADMIN"]);
    account.submit_code("123456").unwrap();
    let State::SignedIn(signed_in) = account.state() else { panic!("{:?}", account.state()) };
    assert_eq!((signed_in.name.as_str(), signed_in.teams.len()), ("Dev Example", 2));
    assert!(memory.saved.lock().unwrap().as_ref().unwrap().contains("renewed"));
    assert!(changes.try_recv().is_ok());
    apple.finish();

    // The next start of the app, without a sign-in.
    let (_, next) = self::account(&memory);
    assert_eq!(next.load().unwrap(), State::SignedIn(signed_in));
}

#[test]
fn a_wrong_password_is_checked_once_and_the_form_goes_on() {
    let (apple, account) = account(&Memory::default());
    apple.password_check(401, json!({ "serviceErrors": [{ "code": "-20101" }] }));
    assert_eq!(account.sign_in("dev@example.com", password()), Err(Error::WrongPassword.into()));
    assert_eq!((account.state(), apple.finish().len()), (State::SignedOut, 4));
    apple.password_check(200, json!({}));
    apple.session(&[]);
    account.sign_in("dev@example.com", password()).unwrap();
    assert_eq!(name(&account.state()), "SignedIn(..)");
    assert_eq!(account.sign_in("dev@example.com", password()), Err(Failure::Busy), "signed in already");
    apple.finish();
}

/// The state is there while Apple is asked, and a canceled sign-in leaves nothing.
#[test]
fn a_cancel_counts_while_apple_is_asked() {
    let memory = Memory::default();
    let (apple, account) = account(&memory);
    apple.password_check(200, json!({}));
    apple.session(&[]);
    let other = account.clone();
    *apple.meanwhile.lock().unwrap() = Some(Box::new(move || {
        assert_eq!(other.state(), State::SigningIn);
        assert_eq!(other.sign_in("dev@example.com", password()), Err(Failure::Busy));
        other.cancel_sign_in();
        assert_eq!(other.state(), State::SignedOut);
    }));
    assert_eq!(account.sign_in("dev@example.com", password()), Err(Failure::Canceled));
    assert_eq!(account.state(), State::SignedOut);
    assert!(memory.saved.lock().unwrap().is_none());

    apple.asks_for_code();
    account.sign_in("dev@example.com", password()).unwrap();
    account.cancel_sign_in();
    assert_eq!((account.state(), account.submit_code("123456")), (State::SignedOut, Err(Failure::Canceled)));
    apple.finish();
}

#[test]
fn three_wrong_codes_end_the_sign_in() {
    let (apple, account) = account(&Memory::default());
    apple.asks_for_code();
    account.sign_in("dev@example.com", password()).unwrap();
    (0..3).for_each(|_| apple.code_check("trusteddevice", 401));
    let errors = [0; 3].map(|_| account.submit_code("000000").unwrap_err());
    assert_eq!(errors, [Error::WrongCode, Error::WrongCode, Error::TooManyWrongCodes].map(Failure::from));
    assert_eq!(account.state(), State::SignedOut);
}

#[test]
fn a_refused_session_expires_until_the_next_sign_in() {
    let memory = Memory::with_session(&["ADMIN"]);
    let (apple, account) = account(&memory);
    apple.session(&["DEVELOPER"]);
    account.with_session(|session| session.check()).unwrap();
    assert!(matches!(account.state(), State::SignedIn(account) if account.teams[0].roles == ["DEVELOPER"]), "the new account shows");
    assert!(memory.saved.lock().unwrap().as_ref().unwrap().contains("renewed"), "renewed cookies are kept");
    apple.session_refused();
    assert_eq!(account.with_session(|session| session.check()), Err(Error::SessionExpired.into()));
    assert!(matches!(account.state(), State::Expired(account) if account.name == "Dev Example"));
    assert_eq!(account.with_session(|_| -> apple_id::Result<()> { panic!("no call without a session") }), Err(Error::SessionExpired.into()));
    account.cancel_sign_in();
    apple.finish();

    apple.password_check(200, json!({}));
    apple.session(&["ADMIN"]);
    account.sign_in("dev@example.com", password()).unwrap();
    assert_eq!(name(&account.state()), "SignedIn(..)");
}

#[test]
fn calls_run_one_at_a_time() {
    let (_, account) = account(&Memory::with_session(&[]));
    let running = Arc::new(AtomicBool::new(false));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                account.with_session(|_| {
                    assert!(!running.swap(true, Ordering::SeqCst));
                    assert_eq!(name(&account.state()), "SignedIn(..)", "the state does not wait");
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    running.store(false, Ordering::SeqCst);
                    Ok(())
                })
            });
        }
    });
}

#[test]
fn a_sign_out_forgets_the_account_also_offline() {
    let memory = Memory::with_session(&[]);
    let (_, account) = account(&memory);
    account.load().unwrap();
    memory.broken.store(true, Ordering::Relaxed);
    assert_eq!(account.sign_out(true), Err(Failure::Keychain("locked".into())));
    assert_eq!(name(&account.state()), "SignedIn(..)", "a session that stays in the Keychain is not signed out");
    memory.broken.store(false, Ordering::Relaxed);
    assert_eq!(account.sign_out(true), Err(Error::Offline.into()));
    assert_eq!((account.state(), memory.saved.lock().unwrap().is_none()), (State::SignedOut, true));
    assert_eq!(account.with_session(|session| session.check()), Err(Failure::SignedOut));
}

#[test]
fn a_keychain_that_refuses_is_named() {
    let memory = Memory::default();
    memory.broken.store(true, Ordering::Relaxed);
    let (apple, account) = account(&memory);
    assert_eq!(account.load(), Err(Failure::Keychain("locked".into())));
    assert_eq!(account.state(), State::Unread, "the next call tries again");
    memory.broken.store(false, Ordering::Relaxed);
    account.load().unwrap();
    memory.broken.store(true, Ordering::Relaxed);
    apple.password_check(200, json!({}));
    apple.session(&[]);
    account.sign_in("dev@example.com", password()).unwrap();
    assert_eq!((name(&account.state()), account.keychain_error()), ("SignedIn(..)".into(), Some("locked".into())));
}

/// An item of the test's own, removed with it.
#[test]
fn the_keychain_keeps_and_forgets_a_session() {
    let keychain = Keychain { service: format!("RSCode Test Apple Account {}", std::process::id()), item: "session".into() };
    assert!(keychain.read().unwrap().is_none());
    keychain.write(&Secret::new("first".into())).unwrap();
    keychain.write(&Secret::new("second".into())).unwrap();
    let read = keychain.read();
    keychain.delete().unwrap();
    assert_eq!(read.unwrap().unwrap().expose(), "second");
    assert!(keychain.read().unwrap().is_none());
    keychain.delete().unwrap();
}

/// Once a cancel took back the state, no late answer brings it on again; once somebody is signed in, no cancel does.
#[test]
fn a_cancel_and_an_answer_never_both_win() {
    let memory = Memory::default();
    let (apple, account) = account(&memory);
    apple.password_check(200, json!({}));
    apple.session(&[]);
    let other = account.clone();
    // The answer is there and the session on its way to the Keychain.
    *memory.meanwhile.lock().unwrap() = Some(Box::new(move || {
        other.cancel_sign_in();
        assert_eq!(name(&other.state()), "SignedIn(..)", "a cancel that comes too late takes nothing back");
    }));
    assert_eq!((account.sign_in("dev@example.com", password()), name(&account.state())), (Ok(()), "SignedIn(..)".into()));

    let (_, account) = self::account(&Memory::default());
    account.shared().publish(State::SigningIn);
    let attempt = account.shared().attempt;
    account.cancel_sign_in();
    let state = account.state();
    assert_eq!((account.advance(attempt, State::SigningIn), account.state()), (Err(Failure::Canceled), state));
}

/// Without a window, before the state was read, for an expired session, and when Apple does not answer.
#[test]
fn sign_out_always_deletes_the_app_specific_passwords() {
    for expired in [false, true] {
        let passwords = Passwords::default();
        for owner in ["dev@example.com", "other@example.com"] {
            passwords.write(owner, &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
        }
        let account = AppleAccount::new(Arc::new(Apple::default()), Box::new(Memory::with_session(&[])), Arc::new(passwords.clone()));
        if expired {
            let _ = account.with_session(|_| Err::<(), _>(Error::SessionExpired));
        }
        let _ = account.sign_out(true);
        assert_eq!((account.state(), passwords.saved.lock().unwrap().len()), (State::SignedOut, 0), "expired: {expired}");
    }
}

#[test]
fn a_password_that_stays_in_the_keychain_keeps_the_account_and_is_told() {
    let passwords = Passwords::default();
    passwords.broken.store(true, Ordering::Relaxed);
    let account = AppleAccount::new(Arc::new(Apple::default()), Box::new(Memory::with_session(&[])), Arc::new(passwords.clone()));
    account.load().unwrap();
    let failure = account.sign_out(true).unwrap_err();
    assert!(failure.to_string().contains("still signed in") && failure.to_string().contains("locked"));
    assert!(matches!(account.state(), State::SignedIn(_)));
    passwords.broken.store(false, Ordering::Relaxed);
    let _ = account.sign_out(true);
    assert_eq!(account.state(), State::SignedOut);
}

#[test]
fn a_password_belongs_to_one_apple_id() {
    let passwords = Passwords::default();
    passwords.write("Dev@example.com", &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
    assert!(passwords.read("dev@example.com").unwrap().is_some() && passwords.read("other@example.com").unwrap().is_none());
}

#[test]
fn only_the_signed_in_apple_id_keeps_and_reads_a_password() {
    let passwords = Passwords::default();
    let account = AppleAccount::new(Arc::new(Apple::default()), Box::new(Memory::with_session(&[])), Arc::new(passwords.clone()));
    let password = Secret::new("abcd-efgh-ijkl-mnop".into());
    account.keep_app_password("Dev@example.com", &password).unwrap();
    assert!(account.app_password("dev@example.com").unwrap().is_some());
    assert_eq!(account.keep_app_password("other@example.com", &password), Err(Failure::Apple(Error::OtherAccount)));
    let _ = account.sign_out(true);
    assert_eq!(account.keep_app_password("dev@example.com", &password), Err(Failure::SignedOut));
    assert_eq!((account.check_owner("dev@example.com"), passwords.saved.lock().unwrap().len()), (Err(Failure::SignedOut), 0));
}

fn several(memories: &[Memory]) -> (Vec<Arc<Apple>>, Passwords, accounts::AppleAccounts) {
    let passwords = Passwords::default();
    let apples: Vec<Arc<Apple>> = memories.iter().map(|_| Arc::default()).collect();
    let places = memories.iter().zip(&apples).map(|(memory, apple)| AppleAccount::new(apple.clone(), Box::new(memory.clone()), Arc::new(passwords.clone())));
    let accounts = accounts::AppleAccounts::new(places.collect());
    (apples, passwords, accounts)
}

fn emails(accounts: &accounts::AppleAccounts) -> Vec<(usize, String)> {
    accounts.known().map(|(index, account, _)| (index, account.email.clone())).collect()
}

#[test]
fn a_second_account_joins_and_each_signs_out_alone() {
    let memories = [Memory::of("other@example.com"), Memory::default(), Memory::default()];
    let (apples, passwords, accounts) = several(&memories);
    assert_eq!(accounts.free(), None, "no place is free before the Keychain was read");
    accounts.load().unwrap();
    assert_eq!((accounts.free(), accounts.place_for("OTHER@example.com", 1), accounts.place_for("dev@example.com", 1)), (Some(1), Err("This Apple Account is signed in already."), Ok(1)));
    apples[1].password_check(200, json!({}));
    apples[1].session(&["ADMIN"]);
    accounts.sign_in(1, "dev@example.com", password()).unwrap();
    assert_eq!(emails(&accounts), [(0, "other@example.com".into()), (1, "dev@example.com".into())]);
    assert!(memories.each_ref().map(|memory| memory.saved.lock().unwrap().is_some()) == [true, true, false]);

    for apple_id in ["dev@example.com", "other@example.com"] {
        passwords.write(apple_id, &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
    }
    let _ = accounts.sign_out(1);
    assert_eq!((emails(&accounts), passwords.saved.lock().unwrap().keys().cloned().collect::<Vec<_>>()), (vec![(0, "other@example.com".into())], vec!["other@example.com".to_owned()]));
    // One that an earlier Apple ID of the account left goes with the last.
    passwords.write("old@example.com", &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
    let _ = accounts.sign_out(0);
    assert_eq!((emails(&accounts).len(), passwords.saved.lock().unwrap().len(), accounts.free()), (0, 0, Some(0)));
}

/// Typed as an alias, so only Apple's answer names the Apple ID.
#[test]
fn the_same_apple_id_twice_leaves_the_new_session() {
    let memories = [Memory::with_session(&[]), Memory::default()];
    let (apples, passwords, accounts) = several(&memories);
    accounts.load().unwrap();
    passwords.write("dev@example.com", &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
    apples[1].password_check(200, json!({}));
    apples[1].session(&[]);
    accounts.sign_in(1, "alias@example.com", password()).unwrap();
    assert_eq!((emails(&accounts), memories[0].saved.lock().unwrap().is_none()), (vec![(1, "dev@example.com".into())], true));
    assert_eq!(passwords.saved.lock().unwrap().len(), 1, "the password still belongs to a signed-in Apple ID");
}

#[test]
fn an_expired_account_keeps_its_place_from_another_apple_id() {
    let (_, _, accounts) = several(&[Memory::with_session(&[]), Memory::of("other@example.com"), Memory::default()]);
    accounts.load().unwrap();
    let _ = accounts.places()[0].with_session(|_| Err::<(), _>(Error::SessionExpired));
    assert_eq!(accounts.place_for("dev@example.com", 2), Ok(0), "signs in again where it was");
    assert_eq!(accounts.place_for("third@example.com", 0), Ok(2));
}

#[test]
fn a_locked_keychain_is_asked_once_for_all_accounts() {
    let memories = [Memory::with_session(&[]), Memory::of("other@example.com")];
    memories[0].broken.store(true, Ordering::Relaxed);
    let (_, _, accounts) = several(&memories);
    assert_eq!((accounts.load(), emails(&accounts).len()), (Err(Failure::Keychain("locked".into())), 0));
    memories[0].broken.store(false, Ordering::Relaxed);
    accounts.load().unwrap();
    assert_eq!(emails(&accounts).len(), 2);
}

#[test]
fn the_team_decides_which_account_signs() {
    let member = |apple_id: &str, id: &str, role: &str, active: bool| accounts::Member { account: nobody(), apple_id: apple_id.into(), team: apple_id::portal::PortalTeam { id: id.into(), name: id.into(), kind: String::new(), active, roles: vec![role.into()], rights: Vec::new() } };
    let choose = |found: &[accounts::Member], failure: Option<(String, Failure)>, wanted: Option<&str>| accounts::Members { found: found.to_vec(), failure }.choose(wanted).map(|member| member.map(|member| member.apple_id));
    let both = [member("a", "ONE", "MEMBER", true), member("b", "TWO", "MEMBER", true), member("c", "TWO", "ADMIN", true), member("d", "OLD", "ADMIN", false)];
    let expired = || Some(("e".to_owned(), Failure::from(Error::SessionExpired)));
    assert_eq!(choose(&both, None, Some("ONE")), Ok(Some("a".into())));
    assert_eq!(choose(&both, expired(), Some("TWO")), Ok(Some("c".into())), "an Admin can make what is missing");
    assert_eq!(choose(&both, None, Some("SIX")), Ok(None));
    assert_eq!(choose(&both, expired(), Some("SIX")), Err("e: The session expired. Sign in again.".into()), "it may be in that team");
    assert!(choose(&both, None, None).unwrap_err().contains("Apple Accounts have several"));
    assert_eq!(choose(&both[1..], None, None), Ok(Some("c".into())), "two accounts in one team are no choice of a team");
    assert!(choose(&both[..1], expired(), None).unwrap_err().starts_with("e: "));
    assert!(choose(&both[3..], None, None).unwrap_err().contains("no active team"));
}

#[test]
fn a_renamed_apple_id_leaves_no_password() {
    let memories = [Memory::of("old@example.com")];
    let (apples, passwords, accounts) = several(&memories);
    accounts.load().unwrap();
    accounts.places()[0].keep_app_password("old@example.com", &Secret::new("abcd-efgh-ijkl-mnop".into())).unwrap();
    apples[0].session(&[]);
    accounts.places()[0].with_session(|session| session.check()).unwrap();
    assert_eq!((emails(&accounts), passwords.saved.lock().unwrap().len()), (vec![(0, "dev@example.com".into())], 0));
}
