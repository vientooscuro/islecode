//! The commands behind signing with the Apple Account, for the Xcode extension: `xcode_signing.rs` does the work on the
//! background, and each object that Apple is asked to make has its own question here.
//!
//! The app cannot tell which extension calls a command, so any may. Therefore a request is checked, one runs at a time,
//! the questions say only what the app read or checked itself, with foreign names in quotes, and Return answers Cancel.
//! No session, password or key goes back: only a certificate's hash, profile UUIDs and paths that the app chose.

use std::sync::Mutex;
use std::time::Instant;

use apple_id::{Error, Session};
use apple_id::portal::{AppId, Certificate, CertificateKind, Mismatch, PortalTeam, ProfileKind};
use futures::channel::oneshot;
use gpui::{AsyncWindowContext, Context, WeakEntity, Window};
use serde_json::{Value, json};

use super::Workbench;
use crate::apple_account::accounts::{AppleAccounts, Member};
use crate::apple_account::{AppleAccount, Failure};
use crate::commands::Outcome;
use crate::product::name_long;
use crate::xcode_settings::Developer;
use crate::xcode_signing::keychain::Identity;
use crate::xcode_signing::{self as signing, Busy, Kit, Need, Request, Signing, quoted};

mod distribution;
#[cfg(test)]
mod tests;

/// Answers `account` while any Apple Account is signed in, else `none`. Nothing is asked or changed.
const SOURCE: &str = "_rscode.xcode.signingSource";
/// Signs the targets of one build: see [`Request::of_build`]. Answers [`Signing::json`], `{ source: "xcode" }` when the
/// user goes on with Xcode's account, the same with `reason: "team"` when the account is not in the project's team,
/// `{ canceled: true }`, or `{ failed: true }`. The app itself shows why: the reason can name teams and what Apple said.
const PREPARE: &str = "_rscode.xcode.prepareSigning";

/// Answers `{ teams: [{ id, name, kind }], accounts, complete }`: the active developer teams of the signed-in accounts for the Team
/// list of a target, how many accounts there are, and whether each of them answered. No Apple ID is in it. An untrusted
/// workspace learns nothing.
const TEAMS: &str = "_rscode.xcode.teams";
/// Shows the page where accounts are added.
const ACCOUNTS: &str = "_rscode.xcode.openAccounts";

/// Why a request ended without a signature.
#[derive(Debug, PartialEq)]
pub(super) enum Stop {
    /// The user said no. Nothing is asked again.
    Canceled,
    Failed(String),
    /// No account is in the team of the project, which is no error: Xcode's account signs, and nothing is asked.
    OtherTeam,
}

impl From<String> for Stop {
    fn from(message: String) -> Self {
        Stop::Failed(message)
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        Stop::Failed(failure.to_string())
    }
}

/// One running request: its window, the accounts and what it signs with.
pub(super) struct Job {
    pub(super) workbench: WeakEntity<Workbench>,
    pub(super) kit: Kit,
    accounts: AppleAccounts,
    /// The account in the team, with its Apple ID. The questions are about this one, so no later call may use another.
    chosen: Mutex<Option<(AppleAccount, String)>>,
    /// The Xcode whose tools run.
    pub(super) developer: Developer,
    _busy: Busy,
}

impl Workbench {
    pub(super) fn register_xcode_signing(&mut self, cx: &mut Context<Self>) {
        self.register_xcode_distribution(cx);
        self.commands.register(SOURCE, |workbench, _, _, cx| {
            let accounts = workbench.apple_accounts.clone();
            let (reply, receiver) = oneshot::channel();
            cx.background_executor()
                .spawn(async move {
                    // A Keychain that does not answer leaves the build to Xcode's account.
                    let _ = accounts.load();
                    let signed_in = accounts.known().next().is_some();
                    let _ = reply.send(Ok(json!(if signed_in { "account" } else { "none" })));
                })
                .detach();
            Outcome::Pending(receiver)
        });
        self.commands.register(TEAMS, |workbench, _, _, cx| {
            if !workbench.workspace_trust.is_trusted() {
                return Outcome::Ready(Ok(json!({ "teams": [], "accounts": 0, "complete": true })));
            }
            let listed = workbench.apple_accounts.teams(cx.background_executor());
            let (reply, receiver) = oneshot::channel();
            cx.background_executor()
                .spawn(async move {
                    let Ok(listed) = listed.await else { return };
                    let teams: Vec<Value> = listed.teams.iter().map(|team| json!({ "id": team.id, "name": team.name, "kind": team.kind })).collect();
                    let _ = reply.send(Ok(json!({ "teams": teams, "accounts": listed.accounts, "complete": listed.complete })));
                })
                .detach();
            Outcome::Pending(receiver)
        });
        self.commands.register(ACCOUNTS, |workbench, _, window, cx| {
            workbench.open_apple_accounts(window, cx);
            Outcome::done()
        });
        self.commands.register(PREPARE, |workbench, args, window, cx| {
            let (argument, folders) = (args.into_iter().next().unwrap_or(Value::Null), workbench.workspace_folders());
            workbench.run_signing_job(window, cx, async move |job, cx| {
                let request = cx.background_executor().spawn(async move { Request::of_build(&argument, &folders) }).await?;
                match job.sign(cx, &request).await {
                    Ok(signing) => Ok(signing.json()),
                    Err(stop) => job.go_on(cx, stop, "The Apple Account could not sign the build", "Xcode's own account can sign this build instead, if you are signed in there.").await,
                }
            })
        });
    }

    /// Runs `run` alone, in a trusted workspace. An error shows here, and the caller only learns that there was one.
    pub(super) fn run_signing_job(&mut self, window: &mut Window, cx: &mut Context<Self>, run: impl AsyncFnOnce(&Job, &mut AsyncWindowContext) -> Result<Value, String> + 'static) -> Outcome {
        let begun = if !self.workspace_trust.is_trusted() {
            Err("Signing needs a trusted workspace.")
        } else if !self.xcode_signing.pause.lock().unwrap().is_over(Instant::now()) {
            Err("You canceled a signing request a moment ago. Try again in a few seconds.")
        } else {
            self.xcode_signing.begin().ok_or("Another build is being signed. Answer its question first.")
        };
        let busy = match begun {
            Ok(busy) => busy,
            Err(message) => {
                self.notify_warning(message);
                cx.notify();
                return Outcome::Ready(Ok(failed()));
            }
        };
        self.xcode_signing.progress.reset();
        // Never the inherited variable: the tools get the identity and the password of the user.
        let developer = self.xcode_developer_dir.clone().map_or(Developer::Selected, Developer::Folder);
        let job = Job { workbench: cx.entity().downgrade(), kit: self.xcode_signing.clone(), accounts: self.apple_accounts.clone(), developer, chosen: Mutex::default(), _busy: busy };
        let (reply, receiver) = oneshot::channel();
        cx.spawn_in(window, async move |workbench, cx| {
            let answer = run(&job, cx).await;
            let no = answer.as_ref().is_ok_and(|answer| answer["canceled"] == true) && !job.kit.progress.is_stopped();
            job.kit.pause.lock().unwrap().answered(no, Instant::now());
            drop(job);
            let answer = answer.unwrap_or_else(|message| {
                let _ = workbench.update(cx, |workbench, cx| {
                    workbench.notify_error(message);
                    cx.notify();
                });
                failed()
            });
            let _ = reply.send(Ok(answer));
        })
        .detach();
        Outcome::Pending(receiver)
    }
}

fn failed() -> Value {
    json!({ "failed": true })
}

impl Job {
    /// Ok when the user pressed `action`, in a workspace that is still trusted.
    pub(super) async fn ask(&self, cx: &mut AsyncWindowContext, message: String, detail: String, action: &str) -> Result<(), Stop> {
        let answer = cx.update(|window, cx| crate::dialog::confirm_change(window, &message, &detail, action, cx)).map_err(|_| Stop::Canceled)?;
        let agreed = answer.await;
        let trusted = self.workbench.read_with(cx, |workbench, _| workbench.workspace_trust.is_trusted()).unwrap_or(false);
        if agreed && trusted { Ok(()) } else { Err(Stop::Canceled) }
    }

    /// Work on this Mac.
    pub(super) async fn local<T: Send + 'static>(&self, cx: &AsyncWindowContext, work: impl FnOnce(&Kit) -> Result<T, String> + Send + 'static) -> Result<T, Stop> {
        let kit = self.kit.clone();
        Ok(cx.background_executor().spawn(async move { work(&kit) }).await?)
    }

    /// A call to Apple.
    pub(super) async fn apple<T: Send + 'static>(&self, cx: &AsyncWindowContext, call: impl FnOnce(&mut Session) -> apple_id::Result<T> + Send + 'static) -> Result<T, Failure> {
        let (account, owner) = self.owner()?;
        let checked = move |session: &mut Session| if session.account().email == owner { call(session) } else { Err(Error::OtherAccount) };
        account.run(cx.background_executor(), checked).await
    }

    /// The account of this request. A call before [`Self::choose`] finds none.
    pub(super) fn account(&self) -> Result<AppleAccount, Stop> {
        Ok(self.owner()?.0)
    }

    /// The chosen account where it is now, with its Apple ID: after a session expired it can sign in at another place.
    fn owner(&self) -> Result<(AppleAccount, String), Failure> {
        let (account, owner) = self.chosen.lock().unwrap().clone().ok_or(Failure::SignedOut)?;
        Ok((self.accounts.of(&owner).unwrap_or(account), owner))
    }

    /// Finds the account that signs for the team `wanted`, or for the only one there is.
    async fn choose(&self, cx: &AsyncWindowContext, wanted: Option<String>) -> Result<PortalTeam, Stop> {
        let accounts = self.accounts.clone();
        let chosen = cx.background_executor().spawn(async move { accounts.members().map_err(|failure| failure.to_string())?.choose(wanted.as_deref()) }).await?;
        let Member { account, apple_id, team } = chosen.ok_or(Stop::OtherTeam)?;
        *self.chosen.lock().unwrap() = Some((account, apple_id));
        Ok(team)
    }

    /// The account that talks to App Store Connect about a build of `team`. A single one needs no question to Apple's
    /// portal, where not every member of App Store Connect has access.
    pub(super) async fn choose_for_upload(&self, cx: &AsyncWindowContext, team: &str) -> Result<(), Stop> {
        if self.chosen.lock().unwrap().is_some() {
            return Ok(());
        }
        let accounts = self.accounts.clone();
        let only = cx.background_executor().spawn(async move {
            accounts.load().map_err(|failure| failure.to_string())?;
            let mut known = accounts.known();
            let only = known.next().filter(|_| known.next().is_none());
            Ok::<_, String>(only.map(|(index, account, _)| (accounts.places()[index].clone(), account.email.clone())))
        });
        if let Some(only) = only.await? {
            *self.chosen.lock().unwrap() = Some(only);
            return Ok(());
        }
        match self.choose(cx, Some(team.to_owned())).await {
            Ok(_) => Ok(()),
            Err(Stop::OtherTeam) => Err(Stop::Failed(format!("No signed-in Apple Account is in the team {} of this build. Add one in Settings > Build, Execution, Debugging > Xcode > Apple Accounts.", quoted(team)))),
            Err(stop) => Err(stop),
        }
    }

    /// Signs with what is installed, or makes what is missing, one question for each object.
    pub(super) async fn sign(&self, cx: &mut AsyncWindowContext, request: &Request) -> Result<Signing, Stop> {
        let known = request.clone();
        let identities = self
            .local(cx, move |kit| {
                let identities = signing::valid_identities(kit)?;
                let Some(team) = &known.team else { return Ok((None, identities)) };
                let needs = known.needs(team)?;
                Ok((known.sign(&signing::profile::installed(&kit.home).0, team, &needs, &identities), identities))
            })
            .await?;
        // Everything is here: Apple is not asked.
        let identities = match identities {
            (Some(signing), _) => return Ok(signing),
            (None, identities) => identities,
        };
        let team = self.choose(cx, request.team.clone()).await?;
        if request.app_clip {
            return Err(Stop::Failed("App Clips cannot be signed with the Apple Account from here: the app ID of a clip belongs to the one of its app.".into()));
        }
        let (kind, id) = (request.certificate_kind(), team.id.clone());
        let found = self.apple(cx, move |session| signing::own_certificate(session, &id, kind, &identities)).await?;
        let (known, id, certificates) = (request.clone(), team.id.clone(), found.iter().map(|(_, identity)| identity.fingerprint.clone()).collect::<Vec<_>>());
        let (needs, missing, managed) = self
            .local(cx, move |kit| {
                let needs = known.needs(&id)?;
                let (installed, managed) = signing::profile::installed(&kit.home);
                let missing: Vec<usize> = (0..needs.len()).filter(|index| known.choose(&installed, &id, &needs[*index], &certificates).is_err()).collect();
                let managed = missing.iter().any(|index| known.choose(&managed, &id, &needs[*index], &certificates).is_ok());
                Ok((needs, missing, managed))
            })
            .await?;
        // What cannot be had is told before the first question.
        let mut wanted = Vec::new();
        for index in missing {
            let need = &needs[index];
            let (id, platform, bundle_id) = (team.id.clone(), request.platform, need.bundle_id.clone());
            let app_id = self.apple(cx, move |session| session.portal(&id).find_app_id(platform, &bundle_id)).await?;
            signing::check_entitlements(need, app_id.as_ref())?;
            wanted.push((need, app_id));
        }
        let (certificate, identity) = match found {
            Some(found) => found,
            None => self.new_certificate(cx, &team, kind).await?,
        };
        if !wanted.is_empty() {
            self.device(cx, &team, request).await?;
            self.profiles(cx, &team, request, &certificate, &identity, wanted, managed).await?;
        }
        let known = request.clone();
        let signed = self.local(cx, move |kit| Ok(known.sign(&signing::profile::installed(&kit.home).0, &team.id, &needs, &[identity]))).await?;
        signed.ok_or_else(|| Stop::Failed("The provisioning profiles do not fit the build together.".into()))
    }

    /// A new certificate of the team, with its key on this Mac.
    async fn new_certificate(&self, cx: &mut AsyncWindowContext, team: &PortalTeam, kind: CertificateKind) -> Result<(Certificate, Identity), Stop> {
        let name = match kind {
            CertificateKind::Development => "development",
            CertificateKind::Distribution => "distribution",
            CertificateKind::DeveloperId => "Developer ID",
        };
        let product = name_long();
        let detail = format!(
            "This Mac has no private key for a {name} certificate of the team {}.\n\n{product} makes a private key in your login Keychain and asks Apple for its certificate. The key cannot be exported. Everyone in the team can see the certificate, and Apple limits their number.\n\nAt the first signing macOS asks for your login password, so that codesign may use the key. \"Always Allow\" keeps it from asking again.",
            team_name(team)
        );
        self.ask(cx, format!("Create a private key and a {name} certificate?"), detail, "Create Certificate").await?;
        let label = format!("{product} {name}");
        let key = self.local(cx, move |kit| kit.keys.request(&label)).await?;
        let (id, csr) = (team.id.clone(), key.csr().to_owned());
        let certificate = match self.apple(cx, move |session| session.portal(&id).create_certificate(kind, &csr)).await {
            Ok(certificate) => certificate,
            Err(failure) => {
                if signing::made_nothing(&failure) {
                    cx.background_executor().spawn(async move { key.discard() }).await;
                }
                return Err(failure.into());
            }
        };
        if !certificate.issued {
            return Err(Stop::Failed("Apple took the request for the certificate, but an Admin of the team has to approve it first.".into()));
        }
        let (id, wanted) = (team.id.clone(), certificate.clone());
        let file = self.apple(cx, move |session| session.portal(&id).download_certificate(&wanted)).await?;
        let identity = self
            .local(cx, move |kit| {
                let identity = key.install(&file)?;
                if !signing::valid_identities(kit)?.contains(&identity) {
                    return Err("The certificate is in the Keychain, but macOS does not trust it yet: an intermediate certificate of Apple is missing. Open Xcode once, or install it from apple.com/certificateauthority.".into());
                }
                Ok(identity)
            })
            .await?;
        Ok((certificate, identity))
    }

    /// The device to run on, in the team.
    async fn device(&self, cx: &mut AsyncWindowContext, team: &PortalTeam, request: &Request) -> Result<(), Stop> {
        let Some((name, udid)) = request.device.clone() else { return Ok(()) };
        let (id, platform) = (team.id.clone(), request.platform);
        let devices = self.apple(cx, move |session| session.portal(&id).devices(platform)).await?;
        if let Some(device) = devices.iter().find(|device| device.udid.eq_ignore_ascii_case(&udid)) {
            return match device.enabled() {
                true => Ok(()),
                false => Err(Stop::Failed(format!("The device {} is disabled in the team {}. The Account Holder, an Admin or an App Manager can enable it at developer.apple.com.", quoted(&device.name), team_name(team)))),
            };
        }
        let detail = format!(
            "A development profile for this device needs it in the team {}.\n\nDevice: {}\nIdentifier: {udid}\n\nThe device takes one of the team's places until the membership year ends, also after somebody removes it.",
            team_name(team),
            quoted(&name)
        );
        self.ask(cx, "Register this device with Apple?".into(), detail, "Register Device").await?;
        let id = team.id.clone();
        let device = self.apple(cx, move |session| session.portal(&id).register_device(platform, quoted(&name).trim_matches('"'), &udid)).await?;
        if device.enabled() { Ok(()) } else { Err(Stop::Failed("Apple registered the device, but it is not enabled yet.".into())) }
    }

    /// Finds or makes a profile for each target, with its app id. `managed` says that Xcode has one of its own that fits.
    async fn profiles(&self, cx: &mut AsyncWindowContext, team: &PortalTeam, request: &Request, certificate: &Certificate, identity: &Identity, wanted: Vec<(&Need, Option<AppId>)>, managed: bool) -> Result<(), Stop> {
        let mut missing = Vec::new();
        for (need, app_id) in wanted {
            let (id, known, bundle_id) = (team.id.clone(), request.clone(), need.bundle_id.clone());
            let earlier = self.apple(cx, move |session| signing::earlier_profiles(session, &id, &known, &bundle_id)).await?;
            let mut fitting = None;
            for file in earlier {
                let Some(profile) = signing::profile::decode(&file) else { continue };
                match request.choose(&[profile], &team.id, need, std::slice::from_ref(&identity.fingerprint)) {
                    Ok(_) => {
                        fitting = Some(file);
                        break;
                    }
                    // Another profile of the same app ID would lack the same.
                    Err(reasons) => {
                        let reasons = reasons.concat();
                        if signing::lacks_only_entitlements(&reasons) {
                            return Err(Stop::Failed(signing::unfit(need, &reasons)));
                        }
                    }
                }
            }
            match fitting {
                Some(file) => self.install(cx, request, file).await?,
                None => missing.push((need, app_id)),
            }
        }
        let mut app_ids: Vec<(&Need, AppId)> = Vec::new();
        for (need, app_id) in missing {
            let app_id = match app_id {
                Some(app_id) => app_id,
                None => self.new_app_id(cx, team, request, need).await?,
            };
            app_ids.push((need, app_id));
        }
        if app_ids.is_empty() {
            return Ok(());
        }
        let devices = match request.kind {
            ProfileKind::Development | ProfileKind::AdHoc => {
                let (id, platform) = (team.id.clone(), request.platform);
                let devices = signing::usable_devices(self.apple(cx, move |session| session.portal(&id).devices(platform)).await?, platform);
                if devices.is_empty() {
                    return Err(Stop::Failed(format!("The team {} has no registered device, and Apple makes no such profile without one. Build for a connected device to register it.", team_name(team))));
                }
                devices
            }
            ProfileKind::AppStore | ProfileKind::DeveloperId => Vec::new(),
        };
        let list: Vec<&str> = app_ids.iter().map(|(need, _)| need.bundle_id.as_str()).collect();
        let what = if list.len() == 1 { "a provisioning profile".to_owned() } else { format!("{} provisioning profiles", list.len()) };
        let with = if devices.is_empty() { String::new() } else { format!(" They hold all {} devices of the team that fit.", devices.len()) };
        let detail = format!("For these bundle IDs in the team {}:\n{}\n\nEveryone in the team can see the profiles.{with}{}", team_name(team), list.join("\n"), if managed { " The profile that Xcode manages is installed, but a build may name it only when Xcode signs." } else { "" });
        self.ask(cx, format!("Create {what}?"), detail, "Create").await?;
        for (need, app_id) in app_ids {
            let (id, known, certificate, devices) = (team.id.clone(), request.clone(), certificate.clone(), devices.clone());
            let file = self.apple(cx, move |session| signing::new_profile(session, &id, &known, &app_id, &certificate, &devices)).await?;
            let profile = signing::profile::decode(&file).ok_or_else(|| "Apple sent a provisioning profile that cannot be read.".to_owned())?;
            if let Err(reasons) = request.choose(&[profile], &team.id, need, std::slice::from_ref(&identity.fingerprint)) {
                let reasons: Vec<Mismatch> = reasons.into_iter().flatten().collect();
                return Err(Stop::Failed(signing::unfit(need, &reasons)));
            }
            self.install(cx, request, file).await?;
        }
        Ok(())
    }

    async fn install(&self, cx: &AsyncWindowContext, request: &Request, file: Vec<u8>) -> Result<(), Stop> {
        let platform = request.platform;
        self.local(cx, move |kit| signing::install(&kit.home, &file, platform).map(drop)).await
    }

    async fn new_app_id(&self, cx: &mut AsyncWindowContext, team: &PortalTeam, request: &Request, need: &Need) -> Result<AppId, Stop> {
        let platform = request.platform;
        let capabilities = signing::capabilities(&need.entitlements);
        let names: Vec<String> = capabilities.iter().map(|(name, _)| quoted(name)).collect();
        let with = if names.is_empty() { String::new() } else { format!("\n\nIt gets the capabilities of the target's entitlements:\n{}", names.join("\n")) };
        let detail = format!("The team {} has no app ID for the bundle ID {}. A bundle ID belongs to one team only, and one that an uploaded app used cannot be given up.{with}", team_name(team), need.bundle_id);
        self.ask(cx, "Register an app ID with Apple?".into(), detail, "Register App ID").await?;
        let capabilities: Vec<_> = capabilities.into_iter().map(|(_, capability)| capability).collect();
        let (id, bundle_id) = (team.id.clone(), need.bundle_id.clone());
        Ok(self
            .apple(cx, move |session| {
                let mut portal = session.portal(&id);
                let app_id = portal.create_app_id(platform, &bundle_id, &bundle_id)?;
                capabilities.into_iter().try_for_each(|capability| portal.enable_capability(&app_id, capability))?;
                Ok(app_id.app_id().clone())
            })
            .await?)
    }
}

fn team_name(team: &PortalTeam) -> String {
    format!("{} ({})", quoted(&team.name), quoted(&team.id).trim_matches('"'))
}
