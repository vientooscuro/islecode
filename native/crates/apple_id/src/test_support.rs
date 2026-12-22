//! A transport that plays a script: each request must be the next one of it.

use std::collections::VecDeque;
use std::io::Read;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::client::{AUTH, CONNECT, Client};
use crate::cookies::CookieJar;
use crate::srp::vectors::{S2K, unhex};
use crate::{Request, Response, Session, Transport, TransportError};

pub(crate) const KEY: &str = "e0b80c3bf78523bfe80974d320935bfa";

type Step = (&'static str, String, Response);

#[derive(Default)]
pub(crate) struct Script {
    steps: Mutex<VecDeque<Result<Step, TransportError>>>,
    sent: Mutex<Vec<Sent>>,
}

pub(crate) struct Sent {
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Sent {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(header, _)| header == name).map(|(_, value)| value.as_str())
    }

    pub(crate) fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    pub(crate) fn headers(&self) -> &[(String, String)] {
        &self.headers
    }

    pub(crate) fn text(&self) -> &str {
        std::str::from_utf8(&self.body).unwrap()
    }

    pub(crate) fn everything(&self) -> String {
        format!("{} {:?} {}", self.url, self.headers, String::from_utf8_lossy(&self.body))
    }
}

impl Script {
    pub(crate) fn new(steps: Vec<Step>) -> Arc<Self> {
        Arc::new(Script { steps: Mutex::new(steps.into_iter().map(Ok).collect()), sent: Mutex::default() })
    }

    pub(crate) fn push(&self, step: Step) {
        self.steps.lock().unwrap().push_back(Ok(step));
    }

    pub(crate) fn fail(&self, error: TransportError) {
        self.steps.lock().unwrap().push_back(Err(error));
    }

    /// The requests since the last call. The whole script must have run.
    pub(crate) fn finish(&self) -> Vec<Sent> {
        assert!(self.steps.lock().unwrap().is_empty(), "requests of the script were not sent");
        std::mem::take(&mut self.sent.lock().unwrap())
    }
}

/// After the last step the network is gone.
impl Transport for Script {
    fn send(&self, request: &Request) -> Result<Response, TransportError> {
        let (method, url, response) = self.steps.lock().unwrap().pop_front().unwrap_or(Err(TransportError::Unreachable))?;
        assert_eq!((request.method, request.url.as_str()), (method, url.as_str()));
        let body = request.body.as_ref().map(|body| body.to_vec()).unwrap_or_default();
        self.sent.lock().unwrap().push(Sent { url, headers: request.headers.clone(), body });
        Ok(response)
    }

    fn send_part(&self, request: &Request, body: &mut (dyn Read + Send), length: u64, _: &AtomicBool) -> Result<Response, TransportError> {
        let mut part = Vec::new();
        body.read_to_end(&mut part).unwrap();
        assert_eq!(part.len() as u64, length);
        self.send(&Request { method: request.method, url: request.url.clone(), headers: request.headers.clone(), body: Some(part.into()) })
    }
}

impl Response {
    pub(crate) fn with(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }
}

pub(crate) fn body(status: u16, body: Value) -> Response {
    Response { status, headers: Vec::new(), body: Zeroizing::new(body.to_string().into_bytes()) }
}

pub(crate) fn secret() -> [u8; 32] {
    unhex(S2K.secret).try_into().unwrap()
}

pub(crate) fn service_key() -> Step {
    let location = format!("https://idmsa.apple.com/appleauth/signout?widgetKey={KEY}&asop=destroy-session&asoc=/&rv=3");
    ("HEAD", format!("{CONNECT}/logout"), body(302, json!({})).with("location", &location))
}

pub(crate) fn challenge() -> Step {
    let answer = body(200, json!({}))
        .with("X-Apple-HC-Bits", "10")
        .with("X-Apple-HC-Challenge", "4d74fb15eb23f465f1f6fcbf534e5877")
        .with("Set-Cookie", "aasp=1; Domain=idmsa.apple.com; Path=/; Secure; HttpOnly");
    ("GET", format!("{AUTH}/signin?widgetKey={KEY}"), answer)
}

/// The shape of spaceship/spec/tunes/fixtures/olympus_session.json, with the user App Store Connect adds.
pub(crate) fn olympus() -> Step {
    let answer = json!({
        "user": { "fullName": "Dev Example", "emailAddress": "dev@example.com" },
        "provider": { "providerId": 4321, "publicProviderId": "12345678-1234-1234-1234-123456789012", "name": "Example" },
        "availableProviders": [{ "providerId": 4321, "name": "Example" }, { "providerId": 99, "name": "Other" }],
        "roles": ["ADMIN"],
    });
    ("GET", format!("{CONNECT}/olympus/v1/session"), body(200, answer).with("Set-Cookie", "itctx=secret-cookie; Path=/; Secure"))
}

/// The session of [`olympus`] after a switch to its other team.
pub(crate) fn other_team() -> Step {
    let providers = json!([{ "providerId": 4321, "name": "Example" }, { "providerId": 99, "name": "Other" }]);
    let answer = json!({ "provider": { "providerId": 99, "publicProviderId": "99999999-1234-1234-1234-123456789012", "name": "Other" }, "availableProviders": providers });
    ("GET", format!("{CONNECT}/olympus/v1/session"), body(200, answer))
}

/// A signed-in session, with an empty script.
pub(crate) fn session() -> (Arc<Script>, Session) {
    let script = Script::new(vec![olympus()]);
    let session = Session::open(Client::new(script.clone(), CookieJar::default()), "dev@example.com").unwrap();
    script.finish();
    (script, session)
}
