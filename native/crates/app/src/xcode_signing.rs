//! Signing with the Apple Account of the app: the certificate, the provisioning profiles and the steps at Apple's
//! portal that a build or an export needs. What is installed is used first, and only what is missing is made, each after
//! a question of the workbench (`workbench/xcode_signing.rs`). Nothing here revokes, deletes or changes an object of a team.
//!
//! The requests come from extensions, so every value is checked here. Blocking, apart from the parsing.

pub mod distribution;
pub mod ipa;
pub mod keychain;
pub mod profile;
pub mod staging;
#[cfg(test)]
pub(crate) mod tests;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use apple_id::portal::{AppId, Capability, Certificate, CertificateKind, Device, InstalledProfile, Mismatch, NewProfile, Platform, PortalTeam, Profile, ProfileKind, SigningNeed, choose_profile};
use apple_id::{Error, Session};
use serde_json::{Map, Value, json};

use crate::apple_account::Failure;
use crate::xcode_settings::{Call, SystemTools, Tools};
use distribution::Progress;
use keychain::{Identity, Keys, SystemKeys, serial};

const MAX_TARGETS: usize = 64;

/// What signing works with, shared by the windows. The tests bring their own.
#[derive(Clone)]
pub struct Kit {
    pub tools: Arc<dyn Tools>,
    pub keys: Arc<dyn Keys>,
    pub home: PathBuf,
    pub progress: Arc<Progress>,
    pub pause: Arc<Mutex<Pause>>,
    busy: Arc<AtomicBool>,
}

impl Kit {
    pub fn new(tools: Arc<dyn Tools>, keys: Arc<dyn Keys>, home: PathBuf) -> Self {
        Kit { tools, keys, home, progress: Arc::default(), pause: Arc::default(), busy: Arc::default() }
    }

    pub fn of_app() -> Self {
        static KIT: std::sync::LazyLock<Kit> = std::sync::LazyLock::new(|| Kit::new(Arc::new(SystemTools), Arc::new(SystemKeys::default()), crate::home_dir().unwrap_or_default()));
        KIT.clone()
    }

    /// One request at a time, so that an extension cannot pile questions up. None while another one runs.
    pub fn begin(&self) -> Option<Busy> {
        (!self.busy.swap(true, Ordering::AcqRel)).then(|| Busy(self.busy.clone()))
    }
}

pub struct Busy(Arc<AtomicBool>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Text that came from an extension or a project, for a sentence of the app: in quotes, on one line, and short.
pub fn quoted(text: &str) -> String {
    quoted_up_to(text, 80)
}

/// What a tool printed, for a sentence of the app.
pub fn tool_words(text: &str) -> String {
    quoted_up_to(text, 300)
}

fn quoted_up_to(text: &str, length: usize) -> String {
    let plain = text.chars().filter(|character| !character.is_control() && !matches!(*character, '"' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'));
    let mut plain: String = plain.collect();
    if plain.chars().count() > length {
        plain = plain.chars().take(length - 1).chain(['…']).collect();
    }
    format!("\"{}\"", plain.trim())
}

#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub bundle_id: String,
    /// `PRODUCT_BUNDLE_IDENTIFIER`, by which the xcconfig finds the profile.
    pub setting: String,
    /// As the file has them, with build settings to fill in. Read once, so that a later change of the file counts for nothing.
    pub entitlements: Map<String, Value>,
}

/// What has to be signed. All targets of a request have one team and one platform.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub kind: ProfileKind,
    pub team: Option<String>,
    pub platform: Platform,
    /// The name and the UDID of the device to run on.
    pub device: Option<(String, String)>,
    pub targets: Vec<Target>,
    /// One of the targets is an App Clip, whose app ID belongs to the one of its app.
    pub app_clip: bool,
}

/// A target with its entitlements read.
#[derive(Debug)]
pub struct Need {
    pub bundle_id: String,
    pub setting: String,
    pub entitlements: Map<String, Value>,
}

/// How the build is signed.
#[derive(Clone, Debug, PartialEq)]
pub struct Signing {
    pub team: String,
    pub certificate: String,
    /// Each target's setting, bundle id and profile UUID.
    pub profiles: Vec<(String, String, String)>,
}

impl Signing {
    /// For the extension: nothing of it is secret.
    pub fn json(&self) -> Value {
        let targets: Vec<Value> = self.profiles.iter().map(|(setting, bundle_id, uuid)| json!({ "setting": setting, "bundleId": bundle_id, "uuid": uuid })).collect();
        json!({ "source": "account", "team": self.team, "certificate": self.certificate, "targets": targets })
    }
}

fn is_team(text: &str) -> bool {
    text.len() == 10 && text.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

pub(crate) fn is_bundle_id(text: &str) -> bool {
    (1..=155).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

/// 40 digits, or 8 and 16 since the A12. The UUID that CoreDevice gives a device is something else, and Apple would
/// register it as a device of its own.
fn is_udid(text: &str) -> bool {
    let digits = |text: &str, length| text.len() == length && text.bytes().all(|byte| byte.is_ascii_hexdigit());
    digits(text, 40) || text.split_once('-').is_some_and(|(chip, id)| digits(chip, 8) && digits(id, 16))
}

/// The real path of `path`, only below one of `folders`.
pub fn inside(path: &Path, folders: &[PathBuf]) -> Option<PathBuf> {
    let real = path.is_absolute().then(|| std::fs::canonicalize(path).ok())??;
    folders.iter().filter_map(|folder| std::fs::canonicalize(folder).ok()).any(|folder| real.starts_with(folder)).then_some(real)
}

impl Request {
    /// The request of a build for a device: `{ team, platform, device: { name, udid }, targets: [{ bundleId, setting,
    /// entitlements }] }`. `platform` is Xcode's `PLATFORM_NAME`. Reads the files: blocking.
    pub fn of_build(value: &Value, folders: &[PathBuf]) -> Result<Self, String> {
        let refuse = |what: &str| format!("The signing request has {what}.");
        let platform = match value["platform"].as_str() {
            Some("iphoneos" | "watchos" | "xros") => Platform::Ios,
            Some("appletvos") => Platform::TvOs,
            _ => return Err(refuse("no platform of a device")),
        };
        let team = value["team"].as_str().filter(|team| !team.is_empty());
        if team.is_some_and(|team| !is_team(team)) {
            return Err(refuse("a team that is no team ID"));
        }
        let device = match value["device"]["udid"].as_str() {
            Some(udid) if is_udid(udid) => Some((value["device"]["name"].as_str().unwrap_or_default().to_owned(), udid.to_owned())),
            Some(_) => return Err(refuse("a device without a usable identifier")),
            None => None,
        };
        let targets = value["targets"].as_array().filter(|targets| (1..=MAX_TARGETS).contains(&targets.len())).ok_or_else(|| refuse("no targets, or too many"))?;
        let targets = targets.iter().map(|target| {
            let id = |name: &str| target[name].as_str().filter(|id| is_bundle_id(id)).map(str::to_owned).ok_or_else(|| refuse("a target without a usable bundle ID"));
            let entitlements = match target["entitlements"].as_str() {
                Some(path) => profile::read_entitlements(&inside(Path::new(path), folders).ok_or_else(|| refuse("an entitlements file outside the workspace"))?)?,
                None => Map::new(),
            };
            Ok(Target { bundle_id: id("bundleId")?, setting: id("setting")?, entitlements })
        });
        let app_clip = value["targets"].as_array().is_some_and(|targets| targets.iter().any(|target| target["appClip"] == true));
        Ok(Request { app_clip, kind: ProfileKind::Development, team: team.map(str::to_owned), platform, device, targets: targets.collect::<Result<_, String>>()? })
    }

    pub fn certificate_kind(&self) -> CertificateKind {
        match self.kind {
            ProfileKind::Development => CertificateKind::Development,
            ProfileKind::AdHoc | ProfileKind::AppStore => CertificateKind::Distribution,
            ProfileKind::DeveloperId => CertificateKind::DeveloperId,
        }
    }

    pub fn needs(&self, team: &str) -> Result<Vec<Need>, String> {
        let read = |target: &Target| {
            let entitlements = profile::fill_entitlements(&target.entitlements, team, &target.bundle_id)?;
            Ok(Need { bundle_id: target.bundle_id.clone(), setting: target.setting.clone(), entitlements })
        };
        self.targets.iter().map(read).collect()
    }

    /// The profile for `need` that one of `certificates` signs, else each profile's reasons against it.
    pub fn choose<'a>(&self, profiles: &'a [InstalledProfile], team: &str, need: &Need, certificates: &[String]) -> Result<&'a InstalledProfile, Vec<Vec<Mismatch>>> {
        let device = self.device.as_ref().map(|(_, udid)| udid.as_str());
        choose_profile(profiles, &SigningNeed { kind: self.kind, platform: self.platform, team, bundle_id: &need.bundle_id, device, certificates, entitlements: &need.entitlements, now: now() })
    }

    /// One certificate has to sign the whole build, so all profiles have to hold the same.
    pub fn sign(&self, profiles: &[InstalledProfile], team: &str, needs: &[Need], identities: &[Identity]) -> Option<Signing> {
        identities.iter().find_map(|identity| {
            let certificates = std::slice::from_ref(&identity.fingerprint);
            let profiles = needs.iter().map(|need| Some((need.setting.clone(), need.bundle_id.clone(), self.choose(profiles, team, need, certificates).ok()?.uuid.clone())));
            Some(Signing { team: team.to_owned(), certificate: identity.fingerprint.clone(), profiles: profiles.collect::<Option<_>>()? })
        })
    }
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64)
}

/// The identities macOS lets sign code now: not expired, not revoked, with Apple's intermediate certificates in place.
pub fn valid_identities(kit: &Kit) -> Result<Vec<Identity>, String> {
    let listed = kit.tools.run(&Call::new("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"])).map_err(|_| "The signing certificates of the Keychain cannot be listed.")?;
    let mut identities = kit.keys.identities()?;
    identities.retain(|identity| listed.contains(&identity.fingerprint));
    Ok(identities)
}

/// The team of the project, or the only active one of the account. Ok(None) when the account is not in the project's.
pub fn find_team(session: &mut Session, wanted: Option<&str>) -> apple_id::Result<Result<Option<PortalTeam>, String>> {
    let mut teams = session.portal_teams()?;
    if let Some(wanted) = wanted {
        return Ok(Ok(teams.into_iter().find(|team| team.id == wanted)));
    }
    teams.retain(|team| team.active);
    Ok(match teams.len() {
        1 => Ok(Some(teams.remove(0))),
        0 => Err("The signed-in Apple Account has no active team of the Apple Developer Program.".into()),
        _ => Err("The project has no team, and the Apple Account has several. Choose a team in Target Settings.".into()),
    })
}

/// A certificate of the team whose private key is on this Mac.
pub fn own_certificate(session: &mut Session, team: &str, kind: CertificateKind, identities: &[Identity]) -> apple_id::Result<Option<(Certificate, Identity)>> {
    if identities.is_empty() {
        return Ok(None);
    }
    let certificates = session.portal(team).certificates(kind)?;
    let usable = certificates.into_iter().filter(|certificate| certificate.issued && certificate.expires.is_none_or(|expires| expires > now()));
    Ok(usable.into_iter().find_map(|certificate| {
        let number = serial(&certificate.serial);
        let identity = identities.iter().find(|identity| !number.is_empty() && identity.serial == number)?.clone();
        Some((certificate, identity))
    }))
}

/// Whether Apple surely made nothing, so that a new key has no use.
pub fn made_nothing(failure: &Failure) -> bool {
    !matches!(failure, Failure::Apple(Error::Interrupted | Error::ServiceUnavailable { .. } | Error::ProtocolChanged { .. }))
}

/// The enabled devices a profile of the platform can hold.
pub fn usable_devices(devices: Vec<Device>, platform: Platform) -> Vec<Device> {
    let fits = |class: Option<&str>| match platform {
        Platform::TvOs => class == Some("tvOS"),
        Platform::MacOs => class == Some("mac"),
        Platform::Ios => !matches!(class, Some("tvOS" | "mac")),
    };
    devices.into_iter().filter(|device| device.enabled() && fits(device.class.as_deref())).collect()
}

/// What the portal has to do for an entitlement.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Grant {
    /// Nothing: every app ID has it, or signing sets it.
    Free,
    /// A capability that can be turned on.
    Toggle(Capability),
    /// The app ID needs one of the team's own objects, of this kind, assigned to it.
    Assign(&'static str),
    /// A capability whose id at the portal is not known here.
    Unknown,
}

pub fn grant(name: &str, value: &Value) -> Grant {
    if *value == Value::Bool(false) || value.as_array().is_some_and(Vec::is_empty) {
        return Grant::Free;
    }
    match name {
        "com.apple.security.application-groups" => Grant::Assign("app group"),
        "com.apple.developer.icloud-container-identifiers" | "com.apple.developer.ubiquity-container-identifiers" => Grant::Assign("iCloud container"),
        "com.apple.developer.in-app-payments" => Grant::Assign("merchant ID"),
        // A new app ID is made with Game Center.
        "com.apple.developer.team-identifier" | "com.apple.developer.game-center" => Grant::Free,
        name => match Capability::for_entitlement(name) {
            Some(capability) => Grant::Toggle(capability),
            None if name.starts_with("com.apple.developer.") => Grant::Unknown,
            None => Grant::Free,
        },
    }
}

/// What a person has to do at the developer site for these entitlements.
fn by_hand<'a>(entitlements: impl Iterator<Item = (&'a String, &'a Value)>) -> String {
    let (mut turn_on, mut assign) = (Vec::new(), Vec::new());
    for (name, value) in entitlements {
        match grant(name, value) {
            Grant::Assign(kind) => assign.push(match value {
                Value::Array(items) => format!("the {kind} {}", items.iter().filter_map(Value::as_str).take(5).map(quoted).collect::<Vec<_>>().join(", ")),
                _ => format!("its {kind}"),
            }),
            _ => turn_on.push(quoted(name)),
        }
    }
    let mut steps = Vec::new();
    if !turn_on.is_empty() {
        steps.push(format!("turn on the capabilities for {}", turn_on.join(", ")));
    }
    if !assign.is_empty() {
        steps.push(format!("assign {}", assign.join(" and ")));
    }
    steps.join(", and ")
}

const WHO: &str = "The Account Holder, an Admin or an App Manager can do it under Certificates, Identifiers & Profiles at developer.apple.com, or Xcode's own account can sign the build.";

/// Whether an app ID, that exists or would be made, can get the entitlements. Asked before Apple is asked to make anything:
/// a profile without them would be of no use, and the next build would make another.
pub fn check_entitlements(need: &Need, app_id: Option<&AppId>) -> Result<(), String> {
    let missing = need.entitlements.iter().filter(|(name, value)| match (grant(name, value), app_id) {
        (Grant::Toggle(capability), Some(app_id)) => app_id.allows(capability) == Some(false),
        // Only its profile tells what an app ID that exists has of these.
        (_, Some(_)) | (Grant::Free | Grant::Toggle(_), None) => false,
        (Grant::Assign(_) | Grant::Unknown, None) => true,
    });
    let steps = by_hand(missing);
    match (steps.is_empty(), app_id) {
        (true, _) => Ok(()),
        (false, Some(_)) => Err(format!("The app ID {} lacks what the target needs: {steps}. An app ID that exists is not changed from here. {WHO}", need.bundle_id)),
        (false, None) => Err(format!("There is no app ID {} yet, and one made from here would lack what the target needs. Register it, then {steps}. {WHO}", need.bundle_id)),
    }
}

/// The capabilities to turn on for a new app id, with their entitlements.
pub fn capabilities(entitlements: &Map<String, Value>) -> Vec<(&str, Capability)> {
    entitlements.iter().filter_map(|(name, value)| if let Grant::Toggle(capability) = grant(name, value) { Some((name.as_str(), capability)) } else { None }).collect()
}

fn kind_name(kind: ProfileKind) -> &'static str {
    match kind {
        ProfileKind::Development => "Development",
        ProfileKind::AdHoc => "Ad Hoc",
        ProfileKind::AppStore => "App Store",
        ProfileKind::DeveloperId => "Developer ID",
    }
}

fn profile_name(kind: ProfileKind, bundle_id: &str) -> String {
    format!("{} {} {bundle_id} ", crate::product::name_long(), kind_name(kind))
}

/// The newest profiles that an earlier build made here or on another Mac, downloaded.
pub fn earlier_profiles(session: &mut Session, team: &str, request: &Request, bundle_id: &str) -> apple_id::Result<Vec<Vec<u8>>> {
    let name = profile_name(request.kind, bundle_id);
    let mut portal = session.portal(team);
    let mut profiles: Vec<Profile> = portal.profiles(request.platform)?.into_iter().filter(|profile| profile.active && !profile.managed_by_xcode && profile.kind == Some(request.kind) && profile.name.starts_with(&name)).collect();
    profiles.sort_by_key(|profile| std::cmp::Reverse(profile.expires));
    profiles.iter().take(3).map(|profile| portal.download_profile(profile)).collect()
}

/// Makes a profile and downloads it.
pub fn new_profile(session: &mut Session, team: &str, request: &Request, app_id: &AppId, certificate: &Certificate, devices: &[Device]) -> apple_id::Result<Vec<u8>> {
    let name = format!("{}{:x}", profile_name(request.kind, &app_id.bundle_id), now());
    let mut portal = session.portal(team);
    let profile = portal.create_profile(&NewProfile { name: &name, kind: request.kind, platform: request.platform, app_id, certificates: std::slice::from_ref(certificate), devices })?;
    portal.download_profile(&profile)
}

/// Puts a profile where Xcode looks for it. One with the same UUID is the same profile.
pub fn install(home: &Path, file: &[u8], platform: Platform) -> Result<InstalledProfile, String> {
    let profile = profile::decode(file).ok_or("Apple sent a provisioning profile that cannot be read.")?;
    // The UUID becomes a file name.
    if profile.uuid.len() != 36 || !profile.uuid.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-') {
        return Err("Apple sent a provisioning profile without a proper UUID.".into());
    }
    let [folder, _] = profile::folders(home);
    let extension = if platform == Platform::MacOs { "provisionprofile" } else { "mobileprovision" };
    let path = folder.join(format!("{}.{extension}", profile.uuid));
    let write = || {
        std::fs::create_dir_all(&folder)?;
        std::io::Write::write_all(&mut std::fs::File::create_new(&path)?, file)
    };
    match write() {
        Ok(()) => Ok(profile),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && std::fs::read(&path).is_ok_and(|known| known == file) => Ok(profile),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(format!("Another file has the name of the provisioning profile {}. Delete it, then build again.", profile.uuid)),
        Err(error) => Err(format!("The provisioning profile cannot be installed: {error}")),
    }
}

/// Whether nothing but the entitlements keeps a profile from fitting, so that another one like it would not fit either.
pub fn lacks_only_entitlements(reasons: &[Mismatch]) -> bool {
    !reasons.is_empty() && reasons.iter().all(|reason| matches!(reason, Mismatch::Entitlement(_)))
}

/// Why a profile that Apple made does not fit after all.
pub fn unfit(need: &Need, reasons: &[Mismatch]) -> String {
    let lacks = |name: &String| reasons.contains(&Mismatch::Entitlement(name.clone()));
    let steps = by_hand(need.entitlements.iter().filter(|(name, _)| lacks(name)));
    if steps.is_empty() {
        return format!("Apple's provisioning profile for {} does not fit the build.", need.bundle_id);
    }
    format!("Apple's provisioning profile for {} lacks what the target needs: {steps}. {WHO}", need.bundle_id)
}

/// How long requests rest after the user said no, so that an extension cannot wear them down. The app cannot tell the
/// user's own next try from the extension's, so the rest is short.
#[derive(Default)]
pub struct Pause {
    until: Option<Instant>,
    noes: u32,
}

const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_secs(8);
/// After this time without a request a no is forgotten.
const FORGET: Duration = Duration::from_secs(60);

impl Pause {
    pub fn is_over(&mut self, now: Instant) -> bool {
        if self.until.is_some_and(|until| now >= until + FORGET) {
            *self = Pause::default();
        }
        self.until.is_none_or(|until| now >= until)
    }

    pub fn answered(&mut self, no: bool, now: Instant) {
        if no {
            self.until = Some(now + (FIRST_PAUSE * 2u32.pow(self.noes.min(3))).min(LONGEST_PAUSE));
            self.noes += 1;
        } else {
            *self = Pause::default();
        }
    }
}
