use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::client::{CONNECT, Client};
use crate::cookies::CookieJar;
use crate::transport::split_https_url;
use crate::{Error, Request, Result, Secret, Transport};

const SESSION: &str = "session";
const SWITCH: &str = "team switch";
const SIGN_OUT: &str = "sign-out";

/// Who is signed in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub name: String,
    pub email: String,
    pub teams: Vec<Team>,
}

/// A team of App Store Connect, which calls it a provider.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Team {
    pub id: i64,
    pub name: String,
    /// The issuer id of the team's API keys.
    pub public_id: Option<String>,
    pub selected: bool,
    /// The member's roles, as `ADMIN`. App Store Connect names them for the selected team only.
    pub roles: Vec<String>,
}

/// The App Store Connect web session of one Apple Account.
pub struct Session {
    pub(crate) client: Client,
    account: Account,
}

/// What the Keychain keeps.
#[derive(Serialize, Deserialize)]
pub(crate) struct Saved {
    version: u32,
    account: Account,
    pub(crate) cookies: CookieJar,
}

impl Saved {
    pub(crate) fn parse(saved: &Secret) -> Option<Self> {
        serde_json::from_str::<Saved>(saved.expose()).ok().filter(|saved| saved.version == 1)
    }
}

/// A writer that only counts.
struct Length(usize);

impl std::io::Write for Length {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Olympus {
    #[serde(default)]
    user: User,
    provider: Option<Provider>,
    #[serde(default)]
    available_providers: Vec<Provider>,
    #[serde(default)]
    roles: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct User {
    full_name: Option<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    email_address: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Provider {
    provider_id: i64,
    #[serde(default)]
    name: String,
    public_provider_id: Option<String>,
}

impl Session {
    /// The session right after a sign-in. Apple refuses it when the account has no team.
    pub(crate) fn open(client: Client, apple_id: &str) -> Result<Self> {
        let mut session = Session { client, account: Account { name: String::new(), email: apple_id.to_owned(), teams: Vec::new() } };
        session.check().map_err(|error| if error == Error::SessionExpired { Error::NoAppStoreConnectAccess } else { error })?;
        Ok(session)
    }

    /// A session from [`Self::save`], without asking Apple: [`Self::check`] tells whether it still counts.
    pub fn restore(transport: Arc<dyn Transport>, saved: &Secret) -> Option<Self> {
        let saved = Saved::parse(saved)?;
        Some(Session { client: Client::new(transport, saved.cookies), account: saved.account })
    }

    /// The session for the Keychain. Apple renews its cookies, so save it again after each call.
    pub fn save(&self) -> Secret {
        let saved = Saved { version: 1, account: self.account.clone(), cookies: self.client.cookies.clone() };
        // Measured first: a growing buffer leaves copies of the cookies behind.
        let mut length = Length(0);
        serde_json::to_writer(&mut length, &saved).expect("a session is JSON");
        let mut text = Vec::with_capacity(length.0);
        serde_json::to_writer(&mut text, &saved).expect("a session is JSON");
        Secret::new(String::from_utf8(text).expect("JSON is UTF-8"))
    }

    pub fn account(&self) -> &Account {
        &self.account
    }

    pub fn team(&self) -> Option<&Team> {
        self.account.teams.iter().find(|team| team.selected)
    }

    /// Asks Apple whether the session still counts, and reads the account again.
    pub fn check(&mut self) -> Result<()> {
        let answer = self.client.send(SESSION, connect_request("GET", "/olympus/v1/session"))?;
        match answer.status {
            200..300 => {}
            401 => return Err(Error::SessionExpired),
            403 => return Err(Error::NoAppStoreConnectAccess),
            _ => return Err(answer.unexpected(SESSION)),
        }
        let olympus: Olympus = answer.json(SESSION)?;
        let selected = olympus.provider.ok_or(Error::NoAppStoreConnectAccess)?;
        let selected_id = selected.provider_id;
        let mut teams = olympus.available_providers;
        match teams.iter_mut().find(|team| team.provider_id == selected_id) {
            Some(team) => team.public_provider_id = selected.public_provider_id.or(team.public_provider_id.take()),
            None => teams.insert(0, selected),
        }
        let user = olympus.user;
        let name = user.full_name.filter(|name| !name.is_empty());
        let names = || [user.first_name, user.last_name].into_iter().flatten().collect::<Vec<_>>().join(" ");
        self.account.name = name.unwrap_or_else(names);
        if let Some(email) = user.email_address.filter(|email| !email.is_empty()) {
            self.account.email = email;
        }
        self.account.teams = teams
            .into_iter()
            .map(|team| {
                let selected = team.provider_id == selected_id;
                let roles = if selected { olympus.roles.clone() } else { Vec::new() };
                Team { id: team.provider_id, name: team.name, public_id: team.public_provider_id, selected, roles }
            })
            .collect();
        Ok(())
    }

    pub fn select_team(&mut self, id: i64) -> Result<()> {
        if !self.account.teams.iter().any(|team| team.id == id) {
            return Err(Error::UnknownTeam);
        }
        // Apple may switch without an answer arriving, so until the next read no team counts as selected.
        self.account.teams.iter_mut().for_each(|team| team.selected = false);
        let request = connect_request("POST", "/olympus/v1/session").json(&json!({ "provider": { "providerId": id } }));
        let answer = self.client.send(SWITCH, request)?;
        match answer.status {
            200..300 => {}
            401 => return Err(Error::SessionExpired),
            403 => return Err(Error::UnknownTeam),
            _ => return Err(answer.unexpected(SWITCH)),
        }
        self.check()?;
        if self.team().is_none_or(|team| team.id != id) {
            return Err(Error::ProtocolChanged { step: SWITCH, status: Some(answer.status) });
        }
        Ok(())
    }

    /// Asks Apple which team is selected, since another copy of this session may have switched it, and goes on only with
    /// the one the user confirmed.
    pub(crate) fn confirm_team(&mut self, id: i64) -> Result<&Team> {
        self.check()?;
        self.team().filter(|team| team.id == id).ok_or(Error::UnknownTeam)
    }

    /// Ends the session at Apple, as App Store Connect's Sign Out does. It is forgotten here in any case.
    pub fn sign_out(mut self) -> Result<()> {
        let answer = self.client.send(SIGN_OUT, Request::new("GET", format!("{CONNECT}/logout")))?;
        let location = answer.header("Location").filter(|location| {
            split_https_url(location).is_some_and(|(host, path)| host == "idmsa.apple.com" && path == "/appleauth/signout")
        });
        let location = location.ok_or_else(|| answer.unexpected(SIGN_OUT))?.to_owned();
        let answer = self.client.send(SIGN_OUT, Request::new("GET", location))?;
        if answer.status < 400 { Ok(()) } else { Err(answer.unexpected(SIGN_OUT)) }
    }
}

/// The headers of App Store Connect's own pages.
pub(crate) fn connect_request(method: &'static str, path: &str) -> Request {
    Request::new(method, format!("{CONNECT}{path}"))
        .header("Accept", "application/json")
        .header("Origin", CONNECT)
        .header("Referer", format!("{CONNECT}/"))
        .header("X-Requested-With", if path.starts_with("/olympus/") { "olympus-ui" } else { "XMLHttpRequest" })
        .header("X-CSRF-ITC", "[asc-ui]")
}

/// Nothing of the account: a log must not name the user.
impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Session(..)")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SignIn;
    use crate::test_support::{Script, body, olympus, session};

    const URL: &str = "https://appstoreconnect.apple.com/olympus/v1/session";

    #[test]
    fn reads_the_account_and_its_teams() {
        let (_, session) = session();
        let account = session.account();
        assert_eq!((account.name.as_str(), account.email.as_str()), ("Dev Example", "dev@example.com"));
        assert_eq!(account.teams.len(), 2);
        let team = session.team().unwrap();
        assert_eq!((team.id, team.name.as_str(), team.public_id.as_deref()), (4321, "Example", Some("12345678-1234-1234-1234-123456789012")));
        assert_eq!(team.roles, ["ADMIN"]);
        assert!(account.teams[1].roles.is_empty());
    }

    #[test]
    fn switches_the_team_and_reads_it_back() {
        let (script, mut session) = session();
        assert_eq!(session.select_team(1).unwrap_err(), Error::UnknownTeam);
        script.push(("POST", URL.to_owned(), body(200, json!({}))));
        script.push(("GET", URL.to_owned(), body(200, json!({ "provider": { "providerId": 99, "name": "Other" } }))));
        session.select_team(99).unwrap();
        assert_eq!(session.team().unwrap().id, 99);
        assert_eq!(script.finish()[0].json(), json!({ "provider": { "providerId": 99 } }));

        let (script, mut session) = self::session();
        script.push(("POST", URL.to_owned(), body(200, json!({}))));
        script.push(olympus());
        assert_eq!(session.select_team(99).unwrap_err(), Error::ProtocolChanged { step: SWITCH, status: Some(200) });
    }

    #[test]
    fn a_switch_without_an_answer_selects_no_team() {
        let (script, mut session) = session();
        script.push(("POST", URL.to_owned(), body(200, json!({}))));
        assert_eq!(session.select_team(99).unwrap_err(), Error::Offline);
        assert_eq!(session.team(), None);
        script.fail(crate::TransportError::Interrupted);
        assert_eq!(session.select_team(4321).unwrap_err(), Error::Interrupted);
        assert_eq!(session.team(), None);
    }

    #[test]
    fn names_a_refused_session() {
        for (answer, expected) in [
            (body(401, json!("Unauthenticated")), Error::SessionExpired),
            (body(403, json!({})), Error::NoAppStoreConnectAccess),
            (body(200, json!({ "user": {} })), Error::NoAppStoreConnectAccess),
            (body(200, json!([])), Error::ProtocolChanged { step: SESSION, status: Some(200) }),
            (body(302, json!({})).with("Location", "https://example.com/"), Error::ProtocolChanged { step: SESSION, status: Some(302) }),
        ] {
            let (script, mut session) = session();
            script.push(("GET", URL.to_owned(), answer));
            assert_eq!(session.check().unwrap_err(), expected);
            script.finish();
        }
        let script = Script::new(vec![("GET", URL.to_owned(), body(401, json!({})))]);
        let opened = Session::open(Client::new(script, CookieJar::default()), "dev@example.com");
        assert_eq!(opened.unwrap_err(), Error::NoAppStoreConnectAccess);
    }

    #[test]
    fn a_saved_session_comes_back_and_only_its_trust_goes_into_a_new_sign_in() {
        let (_, mut first) = session();
        first.client.cookies.store("idmsa.apple.com", "/", "DES1=\"a==\"; Domain=idmsa.apple.com; Path=/", 0);
        let saved = first.save();
        let script = Script::new(vec![olympus()]);
        let mut restored = Session::restore(script.clone(), &saved).unwrap();
        assert_eq!(restored.account(), first.account());
        restored.check().unwrap();
        assert_eq!(script.finish()[0].header("Cookie"), Some("itctx=secret-cookie"));

        let script = Script::new(vec![crate::test_support::service_key(), crate::test_support::challenge()]);
        let _ = SignIn::new(script.clone(), Some(&saved)).start("dev@example.com", Secret::new("x".to_owned()));
        assert_eq!(script.finish()[1].header("Cookie"), Some("DES1=\"a==\""));
        assert!(Session::restore(script, &Secret::new("{}".to_owned())).is_none());
    }

    #[test]
    fn signs_out_at_apple_and_follows_no_other_address() {
        let logout = |location: &str| ("GET", format!("{CONNECT}/logout"), body(302, json!({})).with("Location", location));
        let address = "https://idmsa.apple.com/appleauth/signout?widgetKey=1&asop=destroy-session";
        let (script, session) = session();
        script.push(logout(address));
        script.push(("GET", address.to_owned(), body(302, json!({}))));
        session.sign_out().unwrap();
        script.finish();

        for foreign in ["https://example.com/appleauth/signout", "http://idmsa.apple.com/appleauth/signout", "https://idmsa.apple.com.example.com/appleauth/signout"] {
            let (script, session) = self::session();
            script.push(logout(foreign));
            assert_eq!(session.sign_out().unwrap_err(), Error::ProtocolChanged { step: SIGN_OUT, status: Some(302) });
            script.finish();
        }
    }

    #[test]
    fn a_saved_session_is_written_once() {
        let saved = session().1.save();
        assert_eq!(saved.capacity(), saved.expose().len());
    }

    #[test]
    fn a_session_prints_nobody_and_no_cookie() {
        let (_, session) = session();
        assert!(session.save().expose().contains("secret-cookie"));
        let printed = format!("{session:?} {:?} {:?}", session.save(), crate::Progress::SignedIn(self::session().1));
        for private in ["secret-cookie", "Dev Example", "dev@example.com", "Other", "ADMIN"] {
            assert!(!printed.contains(private), "{printed}");
        }
    }
}
