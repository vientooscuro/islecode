//! Archives, exported builds and the password for `altool`: what an export needs a profile for, and what is in the build
//! that goes to App Store Connect, read from the files themselves.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use apple_id::Secret;
use apple_id::portal::{Platform, ProfileKind};
use apple_id::upload::BuildPlatform;
use plist::Value as Plist;
use serde_json::{Map, Value};

use super::{Entitlements, Kit, MAX_TARGETS, Request, Target, inside, is_bundle_id, is_team, quoted};
use crate::apple_account::Vault;
use crate::xcode_settings::{Call, Tools};

/// CloudKit's environment is chosen at the export, not by the profile.
const ICLOUD_ENVIRONMENT: &str = "com.apple.developer.icloud-container-environment";
const NESTED: [&str; 4] = ["PlugIns", "Extensions", "Watch", "AppClips"];

/// An archive to export, with the request for its profiles.
#[derive(Debug)]
pub struct Export {
    pub request: Request,
    pub cloud_kit: bool,
}

fn dictionary(file: &Path) -> Option<plist::Dictionary> {
    plist::from_file::<_, Plist>(file).ok()?.into_dictionary()
}

fn text(values: &plist::Dictionary, name: &str) -> Option<String> {
    values.get(name)?.as_string().map(str::to_owned)
}

/// The folders whose archives a request may name: the workspace, and where Xcode keeps archives.
fn archive_folders(kit: &Kit, workspace: &[PathBuf]) -> Vec<PathBuf> {
    let custom = kit.tools.run(&Call::new("/usr/bin/defaults", ["read", "com.apple.dt.Xcode", "IDECustomDistributionArchivesLocation"])).ok();
    let custom = custom.map(|path| PathBuf::from(path.trim())).filter(|path| path.is_absolute());
    workspace.iter().cloned().chain([kit.home.join("Library/Developer/Xcode/Archives")]).chain(custom).collect()
}

impl Export {
    /// Reads the archive at `path` for a method of `xcodebuild -exportArchive`.
    pub fn read(kit: &Kit, path: &str, method: &str, workspace: &[PathBuf]) -> Result<Self, String> {
        let kind = match method {
            "app-store-connect" | "validation" => ProfileKind::AppStore,
            "release-testing" => ProfileKind::AdHoc,
            "debugging" => ProfileKind::Development,
            _ => return Err("The Apple Account cannot export with this method.".into()),
        };
        let archive = inside(Path::new(path), &archive_folders(kit, workspace)).filter(|path| path.extension().is_some_and(|extension| extension == "xcarchive"));
        let archive = archive.ok_or("The archive is neither in the workspace nor in Xcode's Archives folder.")?;
        let broken = || format!("The archive {} cannot be read.", quoted(&archive.file_name().unwrap_or_default().to_string_lossy()));
        let info = dictionary(&archive.join("Info.plist")).and_then(|info| info.get("ApplicationProperties")?.as_dictionary().cloned()).ok_or_else(broken)?;
        let products = archive.join("Products");
        let app = text(&info, "ApplicationPath").and_then(|path| inside(&products.join(path), std::slice::from_ref(&products))).ok_or_else(broken)?;
        let platform = match dictionary(&app.join("Info.plist")).and_then(|info| text(&info, "DTPlatformName")).as_deref() {
            Some("iphoneos" | "watchos" | "xros") => Platform::Ios,
            Some("appletvos") => Platform::TvOs,
            _ => return Err("The Apple Account exports apps for iOS, tvOS, watchOS and visionOS only.".into()),
        };
        let mut bundles = Vec::new();
        nested(&app, &mut bundles)?;
        let mut cloud_kit = false;
        let targets = bundles.into_iter().map(|bundle| {
            let id = dictionary(&bundle.join("Info.plist")).and_then(|info| text(&info, "CFBundleIdentifier")).filter(|id| is_bundle_id(id)).ok_or_else(broken)?;
            let mut entitlements = signed_entitlements(&*kit.tools, &bundle)?;
            cloud_kit |= entitlements.remove(ICLOUD_ENVIRONMENT).is_some();
            Ok(Target { bundle_id: id.clone(), setting: id, entitlements: Entitlements::Read(entitlements) })
        });
        let targets = targets.collect::<Result<_, String>>()?;
        let team = text(&info, "Team").filter(|team| is_team(team));
        Ok(Export { request: Request { kind, team, platform, device: None, targets }, cloud_kit })
    }
}

/// The app and the apps and extensions inside it. A link in the archive is not followed.
fn nested(bundle: &Path, found: &mut Vec<PathBuf>) -> Result<(), String> {
    if found.len() == MAX_TARGETS {
        return Err("The archive has too many extensions.".into());
    }
    found.push(bundle.to_owned());
    for folder in NESTED {
        let entries = std::fs::read_dir(bundle.join(folder)).into_iter().flatten().flatten();
        let mut inner: Vec<PathBuf> = entries.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir())).map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|extension| extension == "app" || extension == "appex")).collect();
        inner.sort();
        inner.iter().try_for_each(|path| nested(path, found))?;
    }
    Ok(())
}

fn signed_entitlements(tools: &dyn Tools, bundle: &Path) -> Result<Map<String, Value>, String> {
    let printed = tools.run(&Call::new("/usr/bin/codesign", ["-d".into(), "--entitlements".into(), "-".into(), "--xml".into(), bundle.to_string_lossy().into_owned()]))?;
    if printed.trim().is_empty() {
        return Ok(Map::new());
    }
    let value = plist::from_bytes::<Plist>(printed.as_bytes()).map_err(|_| "The entitlements in the archive cannot be read.")?;
    super::profile::json(&value).as_object().cloned().ok_or_else(|| "The entitlements in the archive cannot be read.".into())
}

/// A new folder for one exported build, which only the user can read. An upload takes a build from such a folder only.
pub fn new_export_folder(kit: &Kit) -> Result<PathBuf, String> {
    let name = getrandom::u64().map_err(|error| error.to_string())?;
    let folder = std::env::temp_dir().join(format!("rscode-xcode-export-{name:016x}"));
    std::os::unix::fs::DirBuilderExt::mode(&mut std::fs::DirBuilder::new(), 0o700).create(&folder).map_err(|error| error.to_string())?;
    let folder = std::fs::canonicalize(folder).map_err(|error| error.to_string())?;
    kit.exports.lock().unwrap().push(folder.clone());
    Ok(folder)
}

/// Whether [`new_export_folder`] made the folder.
pub fn is_export_folder(kit: &Kit, folder: &Path) -> bool {
    kit.exports.lock().unwrap().iter().any(|known| known == folder)
}

pub fn remove_export_folder(kit: &Kit, folder: &Path) {
    let mut exports = kit.exports.lock().unwrap();
    if let Some(index) = exports.iter().position(|known| known == folder) {
        exports.remove(index);
        let _ = std::fs::remove_dir_all(folder);
    }
}

/// An exported build, as its own Info.plist describes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Build {
    pub file: PathBuf,
    pub name: String,
    pub bundle_id: String,
    pub version: String,
    pub build: String,
    pub platform: BuildPlatform,
}

/// The one `.ipa` in a folder of [`new_export_folder`].
pub fn exported_build(kit: &Kit, folder: &Path) -> Result<Build, String> {
    let entries = std::fs::read_dir(folder).map_err(|error| error.to_string())?.flatten();
    let files: Vec<PathBuf> = entries.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file())).map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|extension| extension == "ipa")).collect();
    let [file] = files.as_slice() else { return Err("The export has no single .ipa file.".into()) };
    let path = file.to_string_lossy().into_owned();
    let listed = kit.tools.run(&Call::new("/usr/bin/unzip", ["-Z1", &path]))?;
    // `Payload/App.app/Info.plist`, and not the one of a watch app inside.
    let info = listed.lines().find(|name| matches!(name.split('/').collect::<Vec<_>>()[..], ["Payload", app, "Info.plist"] if app.ends_with(".app"))).ok_or("The export has no app.")?;
    let pattern: String = info.chars().flat_map(|character| matches!(character, '[' | ']' | '*' | '?' | '\\').then_some('\\').into_iter().chain([character])).collect();
    let target = folder.join("info");
    kit.tools.run(&Call::new("/usr/bin/unzip", ["-o", "-j", "-qq", &path, &pattern, "-d", &target.to_string_lossy()]))?;
    let info = dictionary(&target.join("Info.plist"));
    let _ = std::fs::remove_dir_all(&target);
    let info = info.ok_or("The app in the export cannot be read.")?;
    let number = |name: &str| text(&info, name).filter(|value| (1..=32).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')).ok_or_else(|| format!("The app has no usable {name}."));
    Ok(Build {
        file: file.clone(),
        name: text(&info, "CFBundleDisplayName").or_else(|| text(&info, "CFBundleName")).unwrap_or_default(),
        bundle_id: text(&info, "CFBundleIdentifier").filter(|id| is_bundle_id(id)).ok_or("The app has no usable bundle ID.")?,
        version: number("CFBundleShortVersionString")?,
        build: number("CFBundleVersion")?,
        platform: match text(&info, "DTPlatformName").as_deref() {
            Some("iphoneos") => BuildPlatform::Ios,
            Some("appletvos") => BuildPlatform::TvOs,
            Some("xros") => BuildPlatform::VisionOs,
            _ => return Err("The platform of the app is not known.".into()),
        },
    })
}

/// How far the running upload is, for the extension's progress, and its Cancel.
#[derive(Default)]
pub struct UploadProgress {
    pub sent: AtomicU64,
    pub total: AtomicU64,
    pub cancel: AtomicBool,
}

impl UploadProgress {
    pub fn reset(&self) {
        self.sent.store(0, Ordering::Relaxed);
        self.total.store(0, Ordering::Relaxed);
        self.cancel.store(false, Ordering::Relaxed);
    }
}

/// `altool` with the Apple ID. The password goes to its standard input, which it reads when `-p` is missing.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Altool {
    Validate,
    Upload,
}

pub fn altool(action: Altool, file: &Path, apple_id: &str, provider: Option<&str>, password: &Secret) -> Call {
    let action = if action == Altool::Validate { "--validate-app" } else { "--upload-package" };
    let mut args = vec!["altool".to_owned(), action.into(), file.to_string_lossy().into_owned(), "--username".into(), apple_id.into()];
    if let Some(provider) = provider {
        args.extend(["--provider-public-id".into(), provider.into()]);
    }
    let mut call = Call::new("/usr/bin/xcrun", args).unlimited();
    call.input = format!("{}\n", password.expose());
    call
}

/// `abcd-efgh-ijkl-mnop`, as account.apple.com shows an app-specific password. Another shape is the account's own
/// password, which must not go to a tool.
pub fn is_app_specific(password: &str) -> bool {
    let parts: Vec<&str> = password.split('-').collect();
    parts.len() == 4 && parts.iter().all(|part| part.len() == 4 && part.bytes().all(|byte| byte.is_ascii_lowercase()))
}

/// The app-specific password beside the Apple ID it belongs to.
pub fn saved_password(vault: &dyn Vault, apple_id: &str) -> Option<Secret> {
    let saved = vault.read().ok()??;
    let (owner, password) = saved.expose().split_once('\n')?;
    owner.eq_ignore_ascii_case(apple_id).then(|| Secret::new(password.to_owned()))
}

pub fn save_password(vault: &dyn Vault, apple_id: &str, password: &Secret) -> Result<(), String> {
    vault.write(&Secret::new(format!("{apple_id}\n{}", password.expose())))
}

/// The login Keychain, under a service of its own: `apple_account.rs` keeps the session under another, and the secrets
/// of extensions have a third that they cannot leave.
pub struct PasswordVault;

const ITEM_NOT_FOUND: i32 = -25300;
const KEYCHAIN_ACCOUNT: &str = "altool";

fn service() -> String {
    config::product::credential_service("App-Specific Password")
}

impl Vault for PasswordVault {
    fn read(&self) -> Result<Option<Secret>, String> {
        match security_framework::passwords::get_generic_password(&service(), KEYCHAIN_ACCOUNT) {
            Ok(bytes) => Ok(String::from_utf8(bytes).map_err(|error| drop(zeroize::Zeroizing::new(error.into_bytes()))).ok().map(Secret::new)),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, password: &Secret) -> Result<(), String> {
        security_framework::passwords::set_generic_password(&service(), KEYCHAIN_ACCOUNT, password.expose().as_bytes()).map_err(|error| error.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        match security_framework::passwords::delete_generic_password(&service(), KEYCHAIN_ACCOUNT) {
            Err(error) if error.code() != ITEM_NOT_FOUND => Err(error.to_string()),
            _ => Ok(()),
        }
    }
}
