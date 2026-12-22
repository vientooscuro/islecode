//! Team API keys through the web session: the documented API can neither list nor create them. Never a revoke.

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

use crate::client::{CONNECT, encode};
use crate::session::connect_request;
use crate::transport::split_https_url;
use crate::{Error, Response, Result, Secret, Session};

const PATH: &str = "/iris/v1/apiKeys";
const LIST: &str = "API key list";
const CREATE: &str = "API key creation";
const MAX_PAGES: usize = 50;

/// A team API key, without its private part.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiKey {
    pub id: String,
    pub name: String,
    pub roles: Vec<String>,
    pub active: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyRole {
    Developer,
    AppManager,
}

impl KeyRole {
    fn name(self) -> &'static str {
        match self {
            KeyRole::Developer => "DEVELOPER",
            KeyRole::AppManager => "APP_MANAGER",
        }
    }
}

/// A key that was just created. Apple serves its private key only once.
#[derive(Debug)]
pub struct NewApiKey {
    pub id: String,
    pub issuer_id: String,
    /// The text of the `.p8` file.
    pub private_key: Secret,
}

#[derive(Deserialize)]
struct Page {
    data: Vec<Resource>,
    #[serde(default)]
    links: Links,
}

#[derive(Default, Deserialize)]
struct Links {
    next: Option<String>,
}

#[derive(Deserialize)]
struct Document {
    data: Resource,
}

#[derive(Deserialize)]
struct Resource {
    id: String,
    #[serde(default)]
    attributes: Attributes,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Attributes {
    nickname: Option<String>,
    roles: Option<Vec<String>>,
    is_active: Option<bool>,
    private_key: Option<Zeroizing<String>>,
}

impl Session {
    /// The API keys of the team, which has to be the selected one.
    pub fn api_keys(&mut self, team_id: i64) -> Result<Vec<ApiKey>> {
        self.confirm_team(team_id)?;
        let mut keys = Vec::new();
        let mut path = PATH.to_owned();
        for _ in 0..MAX_PAGES {
            let answer = self.client.send(LIST, connect_request("GET", &path))?;
            let page: Page = accepted(&answer, LIST)?.json(LIST)?;
            keys.extend(page.data.into_iter().map(|key| ApiKey {
                id: key.id,
                name: key.attributes.nickname.unwrap_or_default(),
                roles: key.attributes.roles.unwrap_or_default(),
                active: key.attributes.is_active.unwrap_or(true),
            }));
            let Some(next) = page.links.next else { return Ok(keys) };
            path = next
                .strip_prefix(CONNECT)
                .filter(|_| split_https_url(&next).is_some_and(|(_, path)| path == PATH))
                .ok_or(Error::ProtocolChanged { step: LIST, status: Some(answer.status) })?
                .to_owned();
        }
        Err(Error::ProtocolChanged { step: LIST, status: None })
    }

    /// Creates a key for all apps of the team the user confirmed, which has to be the selected one, and downloads its
    /// private key. Neither request is repeated.
    pub fn create_api_key(&mut self, team_id: i64, name: &str, role: KeyRole) -> Result<NewApiKey> {
        // A key without its issuer signs nothing, so this comes before the creation.
        let issuer_id = self.confirm_team(team_id)?.public_id.clone().ok_or(Error::ProtocolChanged { step: CREATE, status: None })?;
        let attributes = json!({ "nickname": name, "roles": [role.name()], "allAppsVisible": true, "keyType": "PUBLIC_API" });
        let request = connect_request("POST", PATH).json(&json!({ "data": { "type": "apiKeys", "attributes": attributes } }));
        let lost = |key_id: Option<&str>| Error::KeyLost { key_id: key_id.map(str::to_owned) };
        let answer = self.client.send(CREATE, request).map_err(|error| if error == Error::Interrupted { lost(None) } else { error })?;
        if answer.status >= 500 {
            return Err(lost(None));
        }
        let created: Document = accepted(&answer, CREATE)?.json(CREATE).map_err(|_| lost(None))?;
        // The id becomes the name of the key's file.
        let id = Some(created.data.id).filter(|id| is_key_id(id)).ok_or_else(|| lost(None))?;

        let path = format!("{PATH}/{}?{}=privateKey", encode(&id), encode("fields[apiKeys]"));
        let answer = self.client.send(CREATE, connect_request("GET", &path)).map_err(|_| lost(Some(&id)))?;
        let private_key = answer.is_success().then(|| serde_json::from_slice::<Document>(&answer.body).ok()).flatten();
        let private_key = private_key.filter(|key| key.data.id == id).and_then(|key| pem(&key.data.attributes.private_key?));
        Ok(NewApiKey { private_key: private_key.ok_or_else(|| lost(Some(&id)))?, id, issuer_id })
    }
}

fn is_key_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn accepted<'a>(answer: &'a Response, step: &'static str) -> Result<&'a Response> {
    match answer.status {
        200..300 => Ok(answer),
        401 => Err(Error::SessionExpired),
        403 if answer.body.windows(19).any(|part| part == b"REQUIRED_AGREEMENTS") => Err(Error::TermsToAccept),
        403 => Err(Error::CannotManageKeys),
        _ => Err(answer.unexpected(step)),
    }
}

/// The PEM of a P-256 key: Apple sends it in base64, at times as a JSON string inside. Each buffer has its full size
/// from the start, as a growing one leaves copies behind. serde_json's scratch copy of an escaped string remains.
fn pem(value: &str) -> Option<Secret> {
    let value = value.trim();
    let mut text = if value.contains("PRIVATE KEY") {
        Zeroizing::new(value.to_owned())
    } else {
        let bytes = Zeroizing::new(BASE64_STANDARD.decode(value).ok()?);
        Zeroizing::new(std::str::from_utf8(&bytes).ok()?.to_owned())
    };
    if text.starts_with('"') {
        text = serde_json::from_str(&text).ok()?;
    }
    let text = text.trim();
    let body = text.strip_prefix("-----BEGIN PRIVATE KEY-----")?.strip_suffix("-----END PRIVATE KEY-----")?;
    let base64 = joined(body.split_ascii_whitespace(), body.len());
    let der = Zeroizing::new(BASE64_STANDARD.decode(base64.as_bytes()).ok()?);
    // The object id of the curve P-256.
    let p256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
    der.windows(p256.len()).any(|part| part == p256).then(|| Secret::from(joined([text, "\n"].into_iter(), text.len() + 1)))
}

/// `length` is at least the length of all parts.
fn joined<'a>(parts: impl Iterator<Item = &'a str>, length: usize) -> Zeroizing<String> {
    let mut text = Zeroizing::new(String::with_capacity(length));
    parts.for_each(|part| text.push_str(part));
    text
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::TransportError;
    use crate::test_support::{Script, body, olympus, other_team, session};

    const URL: &str = "https://appstoreconnect.apple.com/iris/v1/apiKeys";

    const TEAM: i64 = 4321;

    /// No key: the head of a PKCS#8 P-256 key and zeros.
    fn test_pem() -> String {
        let mut der = vec![0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08];
        der.extend([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);
        der.extend([0; 40]);
        format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----", BASE64_STANDARD.encode(der))
    }

    fn created() -> (&'static str, String, Response) {
        ("POST", URL.to_owned(), body(201, json!({ "data": { "type": "apiKeys", "id": "2X9R4HXF34", "attributes": { "canDownload": true } } })))
    }

    fn download(answer: Response) -> (&'static str, String, Response) {
        ("GET", format!("{URL}/2X9R4HXF34?fields%5BapiKeys%5D=privateKey"), answer)
    }

    fn key(id: &str, private_key: &str) -> Value {
        json!({ "data": { "type": "apiKeys", "id": id, "attributes": { "privateKey": private_key } } })
    }

    #[test]
    fn lists_every_page_and_follows_no_other_address() {
        let (script, mut session) = session();
        let page = |id: &str, next: Option<&str>| {
            body(200, json!({ "data": [{ "id": id, "attributes": { "nickname": "CI", "roles": ["DEVELOPER"], "isActive": false } }], "links": { "next": next } }))
        };
        script.push(olympus());
        script.push(("GET", URL.to_owned(), page("A", Some(&format!("{URL}?cursor=2")))));
        script.push(("GET", format!("{URL}?cursor=2"), page("B", None)));
        let keys = session.api_keys(TEAM).unwrap();
        assert_eq!(keys[0], ApiKey { id: "A".to_owned(), name: "CI".to_owned(), roles: vec!["DEVELOPER".to_owned()], active: false });
        assert_eq!(keys[1].id, "B");
        assert_eq!(script.finish()[1].header("X-CSRF-ITC"), Some("[asc-ui]"));

        for next in ["https://example.com/iris/v1/apiKeys", "https://appstoreconnect.apple.com/iris/v1/users", "https://appstoreconnect.apple.com@example.com/iris/v1/apiKeys"] {
            script.push(olympus());
            script.push(("GET", URL.to_owned(), page("A", Some(next))));
            assert_eq!(session.api_keys(TEAM).unwrap_err(), Error::ProtocolChanged { step: LIST, status: Some(200) });
            script.finish();
        }
    }

    #[test]
    fn creates_a_key_and_downloads_it_once() {
        let pem = test_pem();
        let quoted = BASE64_STANDARD.encode(json!(pem).to_string());
        for sent in [pem.clone(), BASE64_STANDARD.encode(&pem), quoted] {
            let (script, mut session) = session();
            script.push(olympus());
            script.push(created());
            script.push(download(body(200, key("2X9R4HXF34", &sent))));
            let key = session.create_api_key(TEAM, "RSCode", KeyRole::AppManager).unwrap();
            assert_eq!(key.private_key.expose(), format!("{pem}\n"));
            assert_eq!((key.id.as_str(), key.issuer_id.as_str()), ("2X9R4HXF34", "12345678-1234-1234-1234-123456789012"));
            assert!(!format!("{key:?}").contains("PRIVATE KEY"));
            let attributes = json!({ "nickname": "RSCode", "roles": ["APP_MANAGER"], "allAppsVisible": true, "keyType": "PUBLIC_API" });
            assert_eq!(script.finish()[1].json(), json!({ "data": { "type": "apiKeys", "attributes": attributes } }));
        }
    }

    #[test]
    fn a_key_without_its_private_part_is_lost_and_named() {
        let lost = Error::KeyLost { key_id: Some("2X9R4HXF34".to_owned()) };
        for answer in [body(404, json!({})), body(200, key("OTHER", &test_pem())), body(200, key("2X9R4HXF34", "bm8=")), body(200, json!({}))] {
            let (script, mut session) = session();
            script.push(olympus());
            script.push(created());
            script.push(download(answer));
            assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), lost);
            script.finish();
        }
        assert!(lost.to_string().contains("2X9R4HXF34"));
    }

    #[test]
    fn a_key_is_never_made_in_another_team_than_the_confirmed_one() {
        // The switch reached Apple, and the read after it did not.
        let (script, mut session) = session();
        script.push(("POST", format!("{CONNECT}/olympus/v1/session"), body(200, json!({}))));
        assert_eq!(session.select_team(99).unwrap_err(), Error::Offline);
        script.finish();
        assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::Offline);
        script.push(other_team());
        assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::UnknownTeam);
        assert_eq!(script.finish().len(), 1);

        // Two copies of one session, of which the other one switched.
        let saved = self::session().1.save();
        let restore = || {
            let script = Script::new(vec![]);
            (script.clone(), Session::restore(script, &saved).unwrap())
        };
        let ((first_script, mut first), (second_script, mut second)) = (restore(), restore());
        first_script.push(("POST", format!("{CONNECT}/olympus/v1/session"), body(200, json!({}))));
        first_script.push(other_team());
        first.select_team(99).unwrap();
        assert_eq!(second.team().unwrap().id, TEAM);
        second_script.push(other_team());
        assert_eq!(second.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::UnknownTeam);
        second_script.push(other_team());
        assert_eq!(second.api_keys(TEAM).unwrap_err(), Error::UnknownTeam);
        assert_eq!(second_script.finish().len(), 2);

        // For the confirmed team the issuer is the one Apple names now.
        second_script.push(other_team());
        second_script.push(created());
        second_script.push(download(body(200, key("2X9R4HXF34", &test_pem()))));
        assert_eq!(second.create_api_key(99, "RSCode", KeyRole::Developer).unwrap().issuer_id, "99999999-1234-1234-1234-123456789012");
    }

    #[test]
    fn a_key_id_that_is_no_file_name_is_not_repeated() {
        for id in ["../../evil", "", "A.p8", "A B", &"A".repeat(33)] {
            let (script, mut session) = session();
            script.push(olympus());
            script.push(("POST", URL.to_owned(), body(201, json!({ "data": { "id": id } }))));
            assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::KeyLost { key_id: None });
            assert_eq!(script.finish().len(), 2);
        }
    }

    #[test]
    fn the_buffers_of_a_private_key_never_grow() {
        let pem = test_pem();
        let key = super::pem(&pem).unwrap();
        assert_eq!(key.capacity(), key.expose().len());
        assert_eq!(joined(pem.split_ascii_whitespace(), pem.len()).capacity(), pem.len());
    }

    #[test]
    fn an_answer_that_did_not_arrive_may_have_made_a_key() {
        let (script, mut session) = session();
        script.push(olympus());
        script.fail(TransportError::Interrupted);
        assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::KeyLost { key_id: None });
        script.push(olympus());
        script.push(("POST", URL.to_owned(), body(502, json!({}))));
        assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::KeyLost { key_id: None });
        script.fail(TransportError::Unreachable);
        assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), Error::Offline);
    }

    #[test]
    fn names_a_refusal() {
        for (answer, expected) in [
            (body(401, json!({})), Error::SessionExpired),
            (body(403, json!({ "errors": [{ "code": "FORBIDDEN_ERROR" }] })), Error::CannotManageKeys),
            (body(403, json!({ "errors": [{ "code": "FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED" }] })), Error::TermsToAccept),
            (body(409, json!({})), Error::ProtocolChanged { step: CREATE, status: Some(409) }),
        ] {
            let (script, mut session) = session();
            script.push(olympus());
            script.push(("POST", URL.to_owned(), answer));
            assert_eq!(session.create_api_key(TEAM, "RSCode", KeyRole::Developer).unwrap_err(), expected);
            script.finish();
        }
    }
}
