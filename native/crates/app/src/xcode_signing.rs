//! Signing with the Apple Account of the app: the certificate, the provisioning profiles and the steps at Apple's
//! portal that a build or an export needs. What is installed is used first, and only what is missing is made, each after
//! a question of the workbench (`workbench/xcode_signing.rs`). Nothing here revokes, deletes or changes an object of a team.
//!
//! The requests come from extensions, so every value is checked here. Blocking, apart from the parsing.

pub mod distribution;
pub mod keychain;
pub mod profile;
#[cfg(test)]
pub(crate) mod tests;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use apple_id::portal::{AppId, Capability, Certificate, CertificateKind, Device, InstalledProfile, Mismatch, NewProfile, Platform, PortalTeam, Profile, ProfileKind, SigningNeed, choose_profile};
use apple_id::{Error, Session, Transport};
use serde_json::{Map, Value, json};

use crate::apple_account::{Failure, Vault};
use crate::xcode_settings::{Call, SystemTools, Tools};
use distribution::{PasswordVault, UploadProgress};
use keychain::{Identity, Keys, SystemKeys, serial};

const MAX_TARGETS: usize = 64;

/// What signing works with, shared by the windows. The tests bring their own.
#[derive(Clone)]
pub struct Kit {
    pub tools: Arc<dyn Tools>,
    pub keys: Arc<dyn Keys>,
    pub home: PathBuf,
    /// The app-specific password for `altool`.
    pub password: Arc<dyn Vault>,
    /// For the parts of a build, which go to Apple's storage without the session.
    pub transport: Arc<dyn Transport>,
    pub upload: Arc<UploadProgress>,
    exports: Arc<Mutex<Vec<PathBuf>>>,
    busy: Arc<AtomicBool>,
}

impl Kit {
    pub fn new(tools: Arc<dyn Tools>, keys: Arc<dyn Keys>, home: PathBuf, password: Arc<dyn Vault>, transport: Arc<dyn Transport>) -> Self {
        Kit { tools, keys, home, password, transport, upload: Arc::default(), exports: Arc::default(), busy: Arc::default() }
    }

    pub fn of_app() -> Self {
        static KIT: std::sync::LazyLock<Kit> = std::sync::LazyLock::new(|| {
            let transport = apple_id::CurlTransport::new(|url| apple_id::Proxy { pac: exthost::request::resolve_proxy(url), authorization: exthost::request::proxy_authorization() });
            Kit::new(Arc::new(SystemTools), Arc::new(SystemKeys::default()), crate::home_dir().unwrap_or_default(), Arc::new(PasswordVault), Arc::new(transport))
        });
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
    let plain = text.chars().filter(|character| !character.is_control() && !matches!(*character, '"' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'));
    let mut plain: String = plain.collect();
    if plain.chars().count() > 80 {
        plain = plain.chars().take(79).chain(['…']).collect();
    }
    format!("\"{}\"", plain.trim())
}

#[derive(Clone, Debug, PartialEq)]
pub enum Entitlements {
    /// A file with build settings to fill in, or none.
    File(Option<PathBuf>),
    Read(Map<String, Value>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub bundle_id: String,
    /// `PRODUCT_BUNDLE_IDENTIFIER`, by which the xcconfig finds the profile.
    pub setting: String,
    pub entitlements: Entitlements,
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
    /// entitlements }] }`. `platform` is Xcode's `PLATFORM_NAME`.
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
            let file = match target["entitlements"].as_str() {
                Some(path) => Some(inside(Path::new(path), folders).ok_or_else(|| refuse("an entitlements file outside the workspace"))?),
                None => None,
            };
            Ok(Target { bundle_id: id("bundleId")?, setting: id("setting")?, entitlements: Entitlements::File(file) })
        });
        Ok(Request { kind: ProfileKind::Development, team: team.map(str::to_owned), platform, device, targets: targets.collect::<Result<_, String>>()? })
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
            let entitlements = match &target.entitlements {
                Entitlements::File(Some(file)) => profile::entitlements(file, team, &target.bundle_id)?,
                Entitlements::File(None) => Map::new(),
                Entitlements::Read(entitlements) => entitlements.clone(),
            };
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
    let listed = kit.tools.run(&Call::new("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]))?;
    let mut identities = kit.keys.identities()?;
    identities.retain(|identity| listed.contains(&identity.fingerprint));
    Ok(identities)
}

/// The team of the project, or the only active one of the account.
pub fn find_team(session: &mut Session, wanted: Option<&str>) -> apple_id::Result<Result<PortalTeam, String>> {
    let mut teams = session.portal_teams()?;
    if let Some(wanted) = wanted {
        let found = teams.into_iter().find(|team| team.id == wanted);
        return Ok(found.ok_or_else(|| format!("The signed-in Apple Account is not in the team {wanted} of the project.")));
    }
    teams.retain(|team| team.active);
    Ok(match teams.len() {
        1 => Ok(teams.remove(0)),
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

/// The capabilities to turn on for a new app id, with their entitlements.
pub fn capabilities(entitlements: &Map<String, Value>) -> Vec<(&str, Capability)> {
    entitlements.iter().filter(|(_, value)| **value != Value::Bool(false)).filter_map(|(name, _)| Some((name.as_str(), Capability::for_entitlement(name)?))).collect()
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
    let mut profiles: Vec<Profile> = portal.profiles(request.platform)?.into_iter().filter(|profile| profile.active && profile.kind == Some(request.kind) && profile.name.starts_with(&name)).collect();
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
    let write = || {
        std::fs::create_dir_all(&folder)?;
        std::io::Write::write_all(&mut std::fs::File::create_new(folder.join(format!("{}.{extension}", profile.uuid)))?, file)
    };
    match write() {
        Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => Err(format!("The provisioning profile cannot be installed: {error}")),
        _ => Ok(profile),
    }
}

/// Why a profile that Apple just made does not fit after all.
pub fn unfit(bundle_id: &str, reasons: &[Mismatch]) -> String {
    let missing: Vec<String> = reasons.iter().filter_map(|reason| if let Mismatch::Entitlement(name) = reason { Some(quoted(name)) } else { None }).collect();
    if missing.is_empty() {
        return format!("Apple's provisioning profile for {bundle_id} does not fit the build.");
    }
    format!("The app ID {bundle_id} does not allow {}. An app ID that exists is not changed from here: the Account Holder, an Admin or an App Manager can turn the capability on at developer.apple.com.", missing.join(", "))
}
