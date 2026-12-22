//! The Apple accounts of the app. Each is an [`AppleAccount`] with a session and a Keychain item of its own, in a fixed
//! number of places: a sign-in takes the first free one, and a sign-out frees it.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use apple_id::portal::PortalTeam;
use apple_id::{Account, Secret};
use futures::channel::oneshot;

use super::{AppleAccount, Failure, State};

/// More than anybody signs with. Every start reads as many Keychain items.
#[cfg(not(test))]
const PLACES: usize = 10;
/// How long the teams answer a list without asking Apple again.
const TEAMS_LAST: Duration = Duration::from_secs(300);
/// The same while an account or the Keychain did not answer.
const FAILURE_LASTS: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct AppleAccounts(Arc<Inner>);

struct Inner {
    places: Vec<AppleAccount>,
    kept: Mutex<Option<(Vec<(String, bool)>, Instant, Teams)>>,
    waiting: Mutex<Vec<oneshot::Sender<Teams>>>,
    /// Held while one sign-in takes an Apple ID over from another place.
    settling: Mutex<()>,
}

/// The active teams by name, each once.
#[derive(Clone)]
pub struct Teams {
    pub teams: Vec<PortalTeam>,
    pub accounts: usize,
    /// Whether every account named its own.
    pub complete: bool,
}

/// A developer team with the account that is in it.
#[derive(Clone)]
pub struct Member {
    pub account: AppleAccount,
    pub apple_id: String,
    pub team: PortalTeam,
}

/// The teams of all accounts, and the first account that could not name its own.
pub struct Members {
    pub found: Vec<Member>,
    pub failure: Option<(String, Failure)>,
}

impl AppleAccounts {
    /// The app's accounts. A test gets its own, without a network or a Keychain.
    pub fn of_app() -> Self {
        #[cfg(test)]
        return AppleAccounts::new(vec![super::tests::nobody(), super::tests::nobody()]);
        #[cfg(not(test))]
        {
            static ACCOUNTS: std::sync::LazyLock<AppleAccounts> = std::sync::LazyLock::new(|| {
                let transport = apple_id::CurlTransport::new(|url| apple_id::Proxy { pac: exthost::request::resolve_proxy(url), authorization: exthost::request::proxy_authorization() });
                let transport: Arc<dyn apple_id::Transport> = Arc::new(transport);
                let passwords: Arc<dyn super::AppPasswords> = Arc::new(super::app_password::KeychainPasswords::new(config::product::credential_service("App-Specific Password")));
                let place = |index: usize| {
                    let item = if index == 0 { "session".into() } else { format!("session {}", index + 1) };
                    let vault = super::Keychain { service: config::product::credential_service("Apple Account"), item };
                    AppleAccount::new(transport.clone(), Box::new(vault), passwords.clone())
                };
                AppleAccounts::new((0..PLACES).map(place).collect())
            });
            ACCOUNTS.clone()
        }
    }

    pub fn new(places: Vec<AppleAccount>) -> Self {
        AppleAccounts(Arc::new(Inner { places, kept: Mutex::default(), waiting: Mutex::default(), settling: Mutex::default() }))
    }

    pub fn places(&self) -> &[AppleAccount] {
        &self.0.places
    }

    /// The places with an account, and whether its session expired. Never waits.
    pub fn known(&self) -> impl Iterator<Item = (usize, Arc<Account>, bool)> + '_ {
        self.places().iter().enumerate().filter_map(|(index, place)| match place.state() {
            State::SignedIn(account) => Some((index, account, false)),
            State::Expired(account) => Some((index, account, true)),
            _ => None,
        })
    }

    /// The place of the account with this Apple ID, which a new sign-in can have moved.
    pub fn of(&self, apple_id: &str) -> Option<AppleAccount> {
        self.known().find(|(_, account, _)| account.email.eq_ignore_ascii_case(apple_id)).map(|(index, ..)| self.places()[index].clone())
    }

    /// The place of the next account.
    pub fn free(&self) -> Option<usize> {
        self.places().iter().position(|place| place.state() == State::SignedOut)
    }

    /// Where `apple_id` signs in: its own expired place, else `wanted`, unless another account or window has it by now.
    pub fn place_for(&self, apple_id: &str, wanted: usize) -> Result<usize, &'static str> {
        if let Some((index, _, expired)) = self.known().find(|(_, account, _)| account.email.eq_ignore_ascii_case(apple_id)) {
            return if expired { Ok(index) } else { Err("This Apple Account is signed in already.") };
        }
        match self.places()[wanted].state() {
            State::SignedOut | State::Unread => Ok(wanted),
            _ => self.free().ok_or("Sign out of another Apple Account first."),
        }
    }

    /// Reads the sessions from the Keychain, once. It stops at the first item that the Keychain keeps back, or a locked one
    /// would ask for its password again and again. Blocking.
    pub fn load(&self) -> Result<(), Failure> {
        self.places().iter().try_for_each(|place| place.load().map(drop))
    }

    /// [`AppleAccount::sign_in`] at a place. Blocking.
    pub fn sign_in(&self, index: usize, apple_id: &str, password: Secret) -> Result<(), Failure> {
        self.places()[index].sign_in(apple_id, password)?;
        self.settle(index);
        Ok(())
    }

    /// [`AppleAccount::submit_code`] at a place. Blocking.
    pub fn submit_code(&self, index: usize, code: &str) -> Result<(), Failure> {
        self.places()[index].submit_code(code)?;
        self.settle(index);
        Ok(())
    }

    /// [`AppleAccount::sign_out`] at a place. Blocking.
    pub fn sign_out(&self, index: usize) -> Result<(), Failure> {
        let others = self.places().iter().enumerate().any(|(other, place)| other != index && place.state() != State::SignedOut);
        self.places()[index].sign_out(!others)
    }

    /// An Apple ID can be typed in more than one way, so only Apple's answer tells that it is here twice. The new session
    /// stays.
    fn settle(&self, index: usize) {
        let _alone = self.0.settling.lock().unwrap_or_else(PoisonError::into_inner);
        let State::SignedIn(account) = self.places()[index].state() else { return };
        let twice: Vec<usize> = self.known().filter(|(other, known, _)| *other != index && known.email.eq_ignore_ascii_case(&account.email)).map(|(other, ..)| other).collect();
        twice.into_iter().for_each(|other| self.places()[other].give_up(&account.email));
    }

    /// Asks Apple for the developer teams of every account. Blocking.
    pub fn members(&self) -> Result<Members, Failure> {
        self.load()?;
        let known: Vec<_> = self.known().collect();
        if known.is_empty() {
            return Err(Failure::SignedOut);
        }
        let mut members = Members { found: Vec::new(), failure: None };
        for (index, account, _) in known {
            let place = &self.places()[index];
            match place.with_session(|session| Ok((session.account().email.clone(), session.portal_teams()?))) {
                Ok((apple_id, teams)) => members.found.extend(teams.into_iter().map(|team| Member { account: place.clone(), apple_id: apple_id.clone(), team })),
                Err(failure) => drop(members.failure.get_or_insert((account.email.clone(), failure))),
            }
        }
        Ok(members)
    }

    /// The active teams of all accounts. Any extension may ask in a loop, so one read serves all who wait for it.
    pub fn teams(&self, executor: &gpui::BackgroundExecutor) -> oneshot::Receiver<Teams> {
        let (reply, receiver) = oneshot::channel();
        let mut waiting = self.0.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        waiting.push(reply);
        if waiting.len() == 1 {
            let accounts = self.clone();
            executor
                .spawn(async move {
                    let teams = accounts.read_teams();
                    let waiting = std::mem::take(&mut *accounts.0.waiting.lock().unwrap_or_else(PoisonError::into_inner));
                    waiting.into_iter().for_each(|reply| drop(reply.send(teams.clone())));
                })
                .detach();
        }
        receiver
    }

    /// The accounts with whether each expired: what a kept answer belongs to.
    fn signature(&self) -> Vec<(String, bool)> {
        self.known().map(|(_, account, expired)| (account.email.clone(), expired)).collect()
    }

    /// A failure is kept too, or each look at the list would ask Apple and the Keychain again. Blocking.
    fn read_teams(&self) -> Teams {
        let kept = |of: &[(String, bool)]| {
            let kept = self.0.kept.lock().unwrap_or_else(PoisonError::into_inner);
            kept.as_ref().filter(|(known, read, teams)| known == of && read.elapsed() < if teams.complete { TEAMS_LAST } else { FAILURE_LASTS }).map(|(.., teams)| teams.clone())
        };
        if let Some(teams) = kept(&self.signature()) {
            return teams;
        }
        let loaded = self.load();
        let before = self.signature();
        if let Some(teams) = kept(&before) {
            return teams;
        }
        let (members, complete) = match loaded.and_then(|()| self.members()) {
            Ok(members) => (members.found, members.failure.is_none()),
            Err(failure) => (Vec::new(), failure == Failure::SignedOut),
        };
        let mut teams: Vec<PortalTeam> = members.into_iter().map(|member| member.team).filter(|team| team.active).collect();
        teams.sort_by(|a, b| (a.name.to_lowercase(), &a.id).cmp(&(b.name.to_lowercase(), &b.id)));
        teams.dedup_by(|a, b| a.id == b.id);
        let after = self.signature();
        let teams = Teams { teams, accounts: after.len(), complete };
        // Not when somebody came or went meanwhile. An account that turned out to be expired is still the same.
        if before.iter().map(|(email, _)| email).eq(after.iter().map(|(email, _)| email)) {
            *self.0.kept.lock().unwrap_or_else(PoisonError::into_inner) = Some((after, Instant::now(), teams.clone()));
        }
        teams
    }
}

impl Members {
    /// Who signs for the team `wanted`, or for the only active one. Ok(None) when no account is in the project's team. Of
    /// several accounts in one team the first with the rights of an Admin counts, else the first.
    pub fn choose(self, wanted: Option<&str>) -> Result<Option<Member>, String> {
        let Members { mut found, failure } = self;
        let several = failure.is_some() || found.iter().any(|member| member.apple_id != found[0].apple_id);
        let failure = failure.map(|(apple_id, failure)| if found.is_empty() { failure.to_string() } else { format!("{apple_id}: {failure}") });
        match wanted {
            Some(wanted) => found.retain(|member| member.team.id == wanted),
            None => {
                found.retain(|member| member.team.active);
                if found.iter().any(|member| member.team.id != found[0].team.id) {
                    return Err(format!("The project has no team, and the Apple {} several. Choose a team in Target Settings.", if several { "Accounts have" } else { "Account has" }));
                }
                // The account that did not answer may be in another team.
                if let Some(failure) = failure {
                    return Err(failure);
                }
                if found.is_empty() {
                    return Err("The signed-in Apple Account has no active team of the Apple Developer Program.".into());
                }
                return Ok(best(found));
            }
        }
        match (best(found), failure) {
            (None, Some(failure)) => Err(failure),
            (found, _) => Ok(found),
        }
    }
}

fn best(mut members: Vec<Member>) -> Option<Member> {
    let manages = |member: &Member| member.team.roles.iter().any(|role| ["ADMIN", "AGENT", "HOLDER"].iter().any(|word| role.contains(word)));
    let index = members.iter().position(manages).unwrap_or(0);
    (!members.is_empty()).then(|| members.swap_remove(index))
}
