//! Archives and exported builds: what an export needs a profile for, and what is in the build that goes to App Store
//! Connect, read from the private copies themselves.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use apple_id::Secret;
use apple_id::portal::{Platform, ProfileKind};
use apple_id::upload::BuildPlatform;
use futures::future::AbortHandle;
use plist::Value as Plist;
use serde_json::{Map, Value, json};

use super::staging::{Sealed, Staging};
use super::{Kit, MAX_TARGETS, Request, Signing, Target, inside, ipa, is_bundle_id, is_team, tool_words};
use crate::xcode_settings::{Call, Developer, Event, Tools};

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

/// The archive a request names, at its real path.
pub fn find_archive(kit: &Kit, path: &str, workspace: &[PathBuf]) -> Result<PathBuf, String> {
    let archive = inside(Path::new(path), &archive_folders(kit, workspace)).filter(|path| path.extension().is_some_and(|extension| extension == "xcarchive"));
    archive.ok_or_else(|| "The archive is neither in the workspace nor in Xcode's Archives folder.".into())
}

impl Export {
    /// Reads an archive, the private copy, for a method of `xcodebuild -exportArchive`.
    pub fn read(kit: &Kit, archive: &Path, method: &str) -> Result<Self, String> {
        let kind = match method {
            "app-store-connect" | "validation" => ProfileKind::AppStore,
            "release-testing" => ProfileKind::AdHoc,
            "debugging" => ProfileKind::Development,
            _ => return Err("The Apple Account cannot export with this method.".into()),
        };
        let broken = || "The archive cannot be read.".to_owned();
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
        let app_clip = bundles.iter().any(|bundle| bundle.parent().is_some_and(|folder| folder.ends_with("AppClips")));
        let mut cloud_kit = false;
        let targets = bundles.into_iter().map(|bundle| {
            let id = dictionary(&bundle.join("Info.plist")).and_then(|info| text(&info, "CFBundleIdentifier")).filter(|id| is_bundle_id(id)).ok_or_else(broken)?;
            let mut entitlements = signed_entitlements(&*kit.tools, &bundle)?;
            cloud_kit |= entitlements.remove(ICLOUD_ENVIRONMENT).is_some();
            Ok(Target { bundle_id: id.clone(), setting: id, entitlements })
        });
        let targets = targets.collect::<Result<_, String>>()?;
        let team = text(&info, "Team").filter(|team| is_team(team));
        Ok(Export { request: Request { app_clip, kind, team, platform, device: None, targets }, cloud_kit })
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
    let printed = tools.run(&Call::new("/usr/bin/codesign", ["-d".into(), "--entitlements".into(), "-".into(), "--xml".into(), bundle.to_string_lossy().into_owned()])).map_err(|_| "The signature of the archive cannot be read.")?;
    if printed.trim().is_empty() {
        return Ok(Map::new());
    }
    let value = plist::from_bytes::<Plist>(printed.as_bytes()).map_err(|_| "The entitlements in the archive cannot be read.")?;
    super::profile::json(&value).as_object().cloned().ok_or_else(|| "The entitlements in the archive cannot be read.".into())
}

/// The options of `xcodebuild -exportArchive`, always into a file. Uploading is a step of its own, after its question.
pub fn export_options(method: &str, signing: &Signing, cloud_kit: bool) -> Vec<u8> {
    let mut options = plist::Dictionary::new();
    // Validation reads the build of an upload.
    let method = if method == "validation" { "app-store-connect" } else { method };
    for (name, value) in [("method", method), ("destination", "export"), ("signingStyle", "manual"), ("teamID", &signing.team), ("signingCertificate", &signing.certificate)] {
        options.insert(name.into(), value.into());
    }
    if cloud_kit {
        // Xcode asks for it when it does not sign by itself.
        options.insert("iCloudContainerEnvironment".into(), if method == "debugging" { "Development" } else { "Production" }.into());
    }
    let profiles: plist::Dictionary = signing.profiles.iter().map(|(_, bundle_id, uuid)| (bundle_id.clone(), Plist::from(uuid.as_str()))).collect();
    options.insert("provisioningProfiles".into(), profiles.into());
    let mut file = Vec::new();
    Plist::from(options).to_writer_xml(&mut file).expect("a property list in memory");
    file
}

/// An exported build, as its own Info.plist describes it. The question, the upload and altool all go by this one value.
#[derive(Debug)]
pub struct Build {
    pub sealed: Sealed,
    pub name: String,
    pub bundle_id: String,
    pub version: String,
    pub build: String,
    pub platform: BuildPlatform,
}

/// The one `.ipa` in the folder of an export.
pub fn exported_build(folder: &Path) -> Result<Build, String> {
    let entries = std::fs::read_dir(folder).map_err(|error| error.to_string())?.flatten();
    let files: Vec<PathBuf> = entries.map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|extension| extension == "ipa")).collect();
    let [file] = files.as_slice() else { return Err("The export has no single .ipa file.".into()) };
    let sealed = Sealed::open(file.clone())?;
    let info = plist::from_bytes::<Plist>(&ipa::info_plist(&sealed.file)?).ok().and_then(Plist::into_dictionary).ok_or("The app in the export cannot be read.")?;
    let number = |name: &str| text(&info, name).filter(|value| (1..=32).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')).ok_or_else(|| format!("The app has no usable {name}."));
    Ok(Build {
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
        sealed,
    })
}

/// Moves an export to where the user keeps them, beside the earlier ones.
pub fn keep_export(kit: &Kit, export: &Path, archive: &str, method: &str) -> Result<PathBuf, String> {
    let failed = |error: std::io::Error| format!("The export cannot be kept: {error}");
    let root = kit.home.join("Library/Application Support").join(crate::product::name_long()).join("Xcode Exports");
    std::fs::create_dir_all(&root).map_err(failed)?;
    let name: String = archive.chars().map(|character| if character.is_alphanumeric() || matches!(character, ' ' | '-' | '_') { character } else { '_' }).take(80).collect();
    for number in 1..1000 {
        let folder = root.join(if number == 1 { format!("{name} {method}") } else { format!("{name} {method} {number}") });
        // The new empty folder is ours, and a rename takes its place.
        match std::fs::create_dir(&folder) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            made => made.map_err(failed)?,
        }
        std::fs::rename(export, &folder).map_err(failed)?;
        return Ok(folder);
    }
    Err("There are too many exports of this archive.".into())
}

/// How far the running request is, and its Cancel.
#[derive(Default)]
pub struct Progress {
    pub sent: AtomicU64,
    pub total: AtomicU64,
    pub cancel: AtomicBool,
    /// The tool that runs, xcodebuild or altool.
    tool: Mutex<Option<AbortHandle>>,
    /// What xcodebuild printed, for the output channel, without the path of the private folder.
    lines: Mutex<Vec<String>>,
}

const MAX_LINES: usize = 10_000;

impl Progress {
    pub fn reset(&self) {
        self.sent.store(0, Ordering::Relaxed);
        self.total.store(0, Ordering::Relaxed);
        self.cancel.store(false, Ordering::Relaxed);
        self.lines.lock().unwrap().clear();
    }

    pub fn stop(&self) {
        self.cancel.store(true, Ordering::Relaxed);
        if let Some(tool) = self.tool.lock().unwrap().take() {
            tool.abort();
        }
    }

    /// A handle for the tool that starts now, which [`Self::stop`] aborts.
    pub fn cancels(&self) -> AbortHandle {
        let (abort, _) = AbortHandle::new_pair();
        *self.tool.lock().unwrap() = Some(abort.clone());
        // The Cancel may have come just before.
        if self.is_stopped() {
            abort.abort();
        }
        abort
    }

    pub fn is_stopped(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn line(&self, line: String) {
        let mut lines = self.lines.lock().unwrap();
        if lines.len() < MAX_LINES {
            lines.push(line);
        }
    }

    pub fn json(&self, from: usize) -> Value {
        let lines = self.lines.lock().unwrap();
        json!({ "sent": self.sent.load(Ordering::Relaxed), "total": self.total.load(Ordering::Relaxed), "lines": lines.get(from..).unwrap_or_default() })
    }
}

/// The private copy of an archive. On one disk it is a clone, which takes no room.
pub fn copy_archive(kit: &Kit, archive: &Path, staging: &Staging) -> Result<PathBuf, String> {
    let copy = staging.path().join("App.xcarchive");
    let args = ["-cRP", &archive.to_string_lossy(), &copy.to_string_lossy()];
    kit.tools.run(&Call::new("/bin/cp", args).unlimited()).map_err(|_| "The archive cannot be copied. The disk may be full, or a file of it cannot be read.")?;
    if is_real_folder(&copy) { Ok(copy) } else { Err("The archive is no folder.".into()) }
}

fn is_real_folder(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

/// Exports the copy with `options`, and gives the folder with the result.
pub async fn export(kit: &Kit, staging: &Staging, copy: &Path, options: &[u8], developer: Developer) -> Result<PathBuf, String> {
    let (folder, file) = (staging.path().join("export"), staging.path().join("ExportOptions.plist"));
    std::fs::write(&file, options).map_err(|error| error.to_string())?;
    let args = ["-exportArchive".into(), "-archivePath".into(), copy.to_string_lossy(), "-exportPath".into(), folder.to_string_lossy(), "-exportOptionsPlist".into(), file.to_string_lossy()];
    let call = Call::new("/usr/bin/xcodebuild", args.map(|arg: std::borrow::Cow<str>| arg.into_owned())).developer(developer).unlimited();
    let abort = kit.progress.cancels();
    let mut events = kit.tools.follow(call, abort);
    let private = staging.path().to_string_lossy().into_owned();
    let mut problem = None;
    while let Some(event) = futures::StreamExt::next(&mut events).await {
        match event {
            Event::Line(line) => {
                let line = line.replace(&private, "…");
                if problem.is_none() && line.contains("error:") {
                    problem = Some(line.clone());
                }
                kit.progress.line(line);
            }
            Event::Done(Ok(())) => return Ok(folder),
            Event::Done(Err(last)) => return Err(format!("The export failed. xcodebuild says {}", tool_words(&problem.unwrap_or_else(|| last.replace(&private, "…"))))),
        }
    }
    Err("The export ended without a result.".into())
}

/// `altool` with the Apple ID. The password goes to its standard input, which it reads when `-p` is missing.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Altool {
    Validate,
    Upload,
}

pub fn altool(action: Altool, file: &Path, apple_id: &str, provider: Option<&str>, password: &Secret, developer: Developer) -> Call {
    let action = if action == Altool::Validate { "--validate-app" } else { "--upload-package" };
    let mut args = vec!["altool".to_owned(), action.into(), file.to_string_lossy().into_owned(), "--username".into(), apple_id.into()];
    if let Some(provider) = provider {
        args.extend(["--provider-public-id".into(), provider.into()]);
    }
    let mut call = Call::new("/usr/bin/xcrun", args).developer(developer).unlimited();
    call.input = format!("{}\n", password.expose());
    call
}

/// `abcd-efgh-ijkl-mnop`, as account.apple.com shows an app-specific password. Another shape is the account's own
/// password, which must not go to a tool.
pub fn is_app_specific(password: &str) -> bool {
    let parts: Vec<&str> = password.split('-').collect();
    parts.len() == 4 && parts.iter().all(|part| part.len() == 4 && part.bytes().all(|byte| byte.is_ascii_lowercase()))
}
