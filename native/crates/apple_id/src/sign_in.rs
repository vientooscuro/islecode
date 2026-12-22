use std::sync::Arc;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde::Deserialize;
use serde_json::{Value, json};
use time::OffsetDateTime;
use zeroize::Zeroizing;

use crate::client::{AUTH, CONNECT, Client, encode};
use crate::cookies::CookieJar;
use crate::session::Saved;
use crate::srp::{self, Protocol};
use crate::{Error, Request, Response, Result, SecondFactor, Secret, Session, Transport, hashcash};

/// Apple asks for thousands of PBKDF2 rounds. Fewer would make the proof cheap to attack, more would hang the app.
const ITERATIONS: std::ops::RangeInclusive<u32> = 1_000..=1_000_000;

const KEY: &str = "sign-in key";
const CHALLENGE: &str = "sign-in challenge";
const START: &str = "sign-in start";
const PASSWORD: &str = "password check";

/// Where a sign-in stands after the password.
#[derive(Debug)]
pub enum Progress {
    SignedIn(Session),
    NeedsCode(SecondFactor),
}

/// One sign-in form. No password check is repeated by itself: repeated attempts lock an account.
pub struct SignIn {
    client: Client,
}

impl SignIn {
    /// `previous` is a saved session, also an expired one: Apple then may trust this browser and ask for no code.
    pub fn new(transport: Arc<dyn Transport>, previous: Option<&Secret>) -> Self {
        let cookies = previous.and_then(Saved::parse).map_or_else(CookieJar::default, |saved| saved.cookies.trusted_browser());
        SignIn { client: Client::new(transport, cookies) }
    }

    /// The password stays in this process: Apple gets a proof of it.
    pub fn start(&mut self, apple_id: &str, password: Secret) -> Result<Progress> {
        self.start_with(apple_id, password, &mut || {
            let mut secret = Zeroizing::new([0; 32]);
            getrandom::fill(&mut secret[..]).expect("the OS random source is readable");
            secret
        })
    }

    fn start_with(&mut self, apple_id: &str, password: Secret, secret: &mut dyn FnMut() -> Zeroizing<[u8; 32]>) -> Result<Progress> {
        let account = apple_id.trim();
        if account.is_empty() || password.expose().is_empty() {
            return Err(Error::WrongPassword);
        }
        let key = self.service_key()?;
        let hashcash = self.hashcash(&key)?;
        let mut srp = srp::Client::new(&secret());
        let mut answer = self.init(&key, account, srp.public(), None)?;
        // Apple refuses the first start of some accounts and takes the next one, as its own page sends it: with a new key
        // and the headers of the refusal. No proof of the password has left yet, so this counts as no attempt.
        if is_repeat_asked(&answer) {
            srp = srp::Client::new(&secret());
            answer = self.init(&key, account, srp.public(), Some(&answer))?;
        }
        let start: Start = match answer.status {
            200..300 => answer.json(START)?,
            _ if is_repeat_asked(&answer) => return Err(Error::RepeatSignIn),
            _ => return Err(refusal(&answer, START)),
        };
        let proof = start.prove(&srp, account, &password).ok_or(Error::ProtocolChanged { step: START, status: None })?;
        drop(password);

        let body = json!({
            "accountName": account,
            "c": start.c,
            "m1": BASE64_STANDARD.encode(proof.m1),
            "m2": BASE64_STANDARD.encode(proof.m2),
            "rememberMe": false,
        });
        let request = widget_request("signin/complete?isRememberMeEnabled=false", &key, &body).header("X-Apple-HC", hashcash);
        let answer = self.client.send(PASSWORD, request)?;
        match answer.status {
            200..300 | 409 => {}
            412 => return Err(Error::TermsToAccept),
            401 => return Err(Error::WrongPassword),
            _ => return Err(refusal(&answer, PASSWORD)),
        }
        // No answer with a proof of Apple's own was seen, but one that is there must fit.
        if let Ok(ServerProof { m2: Some(m2) }) = serde_json::from_slice(&answer.body)
            && BASE64_STANDARD.decode(m2).ok().as_deref() != Some(&proof.m2)
        {
            return Err(Error::ProtocolChanged { step: PASSWORD, status: Some(answer.status) });
        }
        let client = Client::new(self.client.transport.clone(), std::mem::take(&mut self.client.cookies));
        if answer.status == 409 {
            SecondFactor::begin(client, account, key, &answer).map(Progress::NeedsCode)
        } else {
            Session::open(client, account).map(Progress::SignedIn)
        }
    }

    /// The public key of App Store Connect's sign-in page, from the address its sign-out leads to. The request takes no
    /// cookies and the address is not followed: that would end a session.
    fn service_key(&self) -> Result<String> {
        let answer = self.client.send_without_cookies(Request::new("HEAD", format!("{CONNECT}/logout")))?;
        let key = answer.header("Location").and_then(|location| {
            let (_, query) = location.strip_prefix("https://idmsa.apple.com/")?.split_once('?')?;
            query.split(['&', '#']).find_map(|pair| pair.strip_prefix("widgetKey="))
        });
        key.filter(|key| (1..=128).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_alphanumeric()))
            .map(str::to_owned)
            .ok_or_else(|| answer.unexpected(KEY))
    }

    /// Without the proof of work Apple locks the account, so a missing challenge ends the sign-in before the password.
    fn hashcash(&mut self, key: &str) -> Result<String> {
        let request = Request::new("GET", format!("{AUTH}/signin?widgetKey={}", encode(key))).header("Accept", "application/json");
        let answer = self.client.send(CHALLENGE, request)?;
        let bits = answer.header("X-Apple-HC-Bits").and_then(|bits| bits.parse().ok());
        match (bits, answer.header("X-Apple-HC-Challenge")) {
            (Some(bits), Some(challenge)) if answer.is_success() => hashcash::mint(bits, challenge, OffsetDateTime::now_utc()),
            _ => None,
        }
        .ok_or_else(|| answer.unexpected(CHALLENGE))
    }

    fn init(&mut self, key: &str, account: &str, public: &[u8], refused: Option<&Response>) -> Result<Response> {
        let body = json!({ "a": BASE64_STANDARD.encode(public), "accountName": account, "protocols": ["s2k", "s2k_fo"] });
        let mut request = widget_request("signin/init", key, &body);
        for name in ["scnt", "X-Apple-ID-Session-Id"] {
            if let Some(value) = refused.and_then(|refused| refused.header(name)) {
                request = request.header(name, value);
            }
        }
        self.client.send(START, request)
    }
}

fn is_repeat_asked(answer: &Response) -> bool {
    answer.status == 400 && has_code(answer, "-900007")
}

#[derive(Deserialize)]
struct Start {
    iteration: u32,
    salt: String,
    b: String,
    c: Value,
    protocol: String,
}

impl Start {
    fn prove(&self, srp: &srp::Client, account: &str, password: &Secret) -> Option<srp::Proof> {
        let salt = BASE64_STANDARD.decode(&self.salt).ok().filter(|salt| (8..=256).contains(&salt.len()))?;
        let server = BASE64_STANDARD.decode(&self.b).ok()?;
        let protocol = Protocol::parse(&self.protocol).filter(|_| ITERATIONS.contains(&self.iteration))?;
        let key = protocol.derive_key(password.expose(), &salt, self.iteration);
        srp.proof(account, &key, &salt, &server)
    }
}

#[derive(Deserialize)]
struct ServerProof {
    #[serde(alias = "M2")]
    m2: Option<String>,
}

fn widget_request(path: &str, key: &str, body: &Value) -> Request {
    Request::new("POST", format!("{AUTH}/{path}"))
        .header("Accept", "application/json, text/javascript")
        .header("X-Requested-With", "XMLHttpRequest")
        .header("X-Apple-Widget-Key", key)
        .json(body)
}

/// Whether Apple's `serviceErrors` name this code.
pub(crate) fn has_code(answer: &Response, code: &str) -> bool {
    #[derive(Deserialize)]
    struct Body {
        #[serde(default, rename = "serviceErrors", alias = "service_errors")]
        errors: Vec<ServiceError>,
    }
    #[derive(Deserialize)]
    struct ServiceError {
        #[serde(default)]
        code: String,
    }
    serde_json::from_slice::<Body>(&answer.body).is_ok_and(|body| body.errors.iter().any(|error| error.code == code))
}

pub(crate) fn refusal(answer: &Response, step: &'static str) -> Error {
    if has_code(answer, "-20209") {
        Error::AccountLocked
    } else if has_code(answer, "-20101") {
        Error::WrongPassword
    } else {
        answer.unexpected(step)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::srp::vectors::{ACCOUNT, PASSWORD, S2K, unhex};
    use crate::test_support::{KEY, Script, body, challenge, olympus, secret, service_key};

    fn start_answer(iteration: u32) -> Value {
        json!({
            "iteration": iteration,
            "salt": BASE64_STANDARD.encode(unhex(S2K.salt)),
            "b": BASE64_STANDARD.encode(unhex(S2K.server)),
            "c": "d-123",
            "protocol": S2K.protocol,
        })
    }

    fn script(complete: Response) -> Arc<Script> {
        Script::new(vec![
            service_key(),
            challenge(),
            ("POST", format!("{AUTH}/signin/init"), body(200, start_answer(S2K.iterations))),
            ("POST", format!("{AUTH}/signin/complete?isRememberMeEnabled=false"), complete),
        ])
    }

    fn sign_in(script: &Arc<Script>) -> Result<Progress> {
        SignIn::new(script.clone(), None).start_with(&format!(" {ACCOUNT} "), Secret::new(PASSWORD.to_owned()), &mut || Zeroizing::new(secret()))
    }

    fn error(result: Result<Progress>) -> Error {
        result.err().expect("a refused sign-in")
    }

    #[test]
    fn signs_in_with_the_proofs_of_the_vector() {
        let script = script(body(200, json!({})));
        script.push(olympus());
        let Progress::SignedIn(session) = sign_in(&script).unwrap() else { panic!("asked for a code") };
        assert_eq!(session.account().email, ACCOUNT);

        let requests = script.finish();
        assert!(requests[0].header("Cookie").is_none());
        let stamp = requests[3].header("X-Apple-HC").unwrap();
        assert!(stamp.starts_with("1:10:20") && stamp.contains(":4d74fb15eb23f465f1f6fcbf534e5877::"), "{stamp}");
        assert_eq!(requests[2].header("X-Apple-Widget-Key"), Some(KEY));
        assert_eq!(requests[3].header("Cookie"), Some("aasp=1"));
        let sent = requests[3].json();
        assert_eq!(sent["accountName"], ACCOUNT);
        assert_eq!(sent["c"], "d-123");
        assert_eq!(sent["m1"], BASE64_STANDARD.encode(unhex(S2K.m1)));
        assert_eq!(sent["m2"], BASE64_STANDARD.encode(unhex(S2K.m2)));
        for request in &requests {
            assert!(!request.everything().contains(PASSWORD));
        }
    }

    #[test]
    fn names_each_refusal_of_the_password() {
        let service_error = |code: &str| json!({ "serviceErrors": [{ "code": code, "message": PASSWORD }] });
        for (answer, expected) in [
            (body(401, service_error("-20101")), Error::WrongPassword),
            (body(403, service_error("-20209")), Error::AccountLocked),
            (body(403, json!({})), Error::ProtocolChanged { step: super::PASSWORD, status: Some(403) }),
            (body(412, json!({ "authType": "hsa2" })), Error::TermsToAccept),
            (body(429, json!({})), Error::RateLimited),
            (body(503, json!({})), Error::ServiceUnavailable { step: super::PASSWORD, status: 503 }),
            (body(302, json!({})), Error::ProtocolChanged { step: super::PASSWORD, status: Some(302) }),
            (body(200, json!({ "m2": "AAAA" })), Error::ProtocolChanged { step: super::PASSWORD, status: Some(200) }),
        ] {
            let script = script(answer);
            let error = error(sign_in(&script));
            assert_eq!(error, expected);
            assert!(!format!("{error} {error:?}").contains(PASSWORD));
            script.finish();
        }
    }

    #[test]
    fn a_strange_challenge_never_gets_a_proof() {
        let mut broken = vec![start_answer(1), start_answer(2_000_000), start_answer(1200), start_answer(1200), start_answer(1200)];
        broken[2]["protocol"] = "s2k_new".into();
        broken[3]["b"] = BASE64_STANDARD.encode([0; 256]).into();
        broken[4]["salt"] = "AA==".into();
        for start in broken {
            let script = Script::new(vec![service_key(), challenge(), ("POST", format!("{AUTH}/signin/init"), body(200, start))]);
            assert_eq!(error(sign_in(&script)), Error::ProtocolChanged { step: START, status: None });
            script.finish();
        }
    }

    #[test]
    fn a_missing_proof_of_work_stops_before_the_account_is_named() {
        let script = Script::new(vec![service_key(), ("GET", challenge().1, body(200, json!({})))]);
        assert_eq!(error(sign_in(&script)), Error::ProtocolChanged { step: CHALLENGE, status: Some(200) });
        script.finish();
    }

    #[test]
    fn a_refused_start_is_repeated_once_with_a_new_key() {
        let init = |answer| ("POST", format!("{AUTH}/signin/init"), answer);
        let refused = || body(400, json!({ "serviceErrors": [{ "code": "-900007" }] })).with("scnt", "s-1").with("X-Apple-ID-Session-Id", "id-1");
        let complete = body(401, json!({ "serviceErrors": [{ "code": "-20101" }] }));
        let script = Script::new(vec![
            service_key(),
            challenge(),
            init(refused()),
            init(body(200, start_answer(S2K.iterations))),
            ("POST", format!("{AUTH}/signin/complete?isRememberMeEnabled=false"), complete),
        ]);
        // The wrong password after it is not tried again.
        assert_eq!(error(SignIn::new(script.clone(), None).start(ACCOUNT, Secret::new("wrong".to_owned()))), Error::WrongPassword);
        let requests = script.finish();
        assert_eq!((requests[2].header("scnt"), requests[3].header("scnt")), (None, Some("s-1")));
        assert_eq!(requests[3].header("X-Apple-ID-Session-Id"), Some("id-1"));
        assert_ne!(requests[2].json()["a"], requests[3].json()["a"]);

        let script = Script::new(vec![service_key(), challenge(), init(refused()), init(refused())]);
        assert_eq!(error(sign_in(&script)), Error::RepeatSignIn);
        assert_eq!(script.finish().len(), 4);
    }

    #[test]
    fn offline_and_an_empty_form() {
        let script = Script::new(vec![]);
        assert_eq!(error(SignIn::new(script.clone(), None).start(" ", Secret::new("x".to_owned()))), Error::WrongPassword);
        script.fail(crate::TransportError::Unreachable);
        assert_eq!(error(sign_in(&script)), Error::Offline);
    }

    /// The three reads that need no account, against Apple. No sign-in starts.
    #[test]
    #[ignore = "asks Apple's servers"]
    fn apple_answers_the_reads_without_an_account() {
        let transport = Arc::new(crate::CurlTransport::new(|_| crate::Proxy::default()));
        let mut sign_in = SignIn::new(transport, None);
        let key = sign_in.service_key().unwrap();
        assert!(sign_in.hashcash(&key).unwrap().starts_with("1:"));
        let client = Client::new(sign_in.client.transport.clone(), CookieJar::default());
        assert_eq!(Session::open(client, "dev@example.com").unwrap_err(), Error::NoAppStoreConnectAccess);
    }
}
