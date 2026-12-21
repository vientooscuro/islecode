use super::*;
use crate::zip::write_stored;

struct Fixture {
    root: PathBuf,
    extensions: UserExtensions,
    permission: Arc<()>,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("extension-management-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let extensions = UserExtensions::new(root.join("extensions"), "1.147.0");
        Fixture { root, extensions, permission: Arc::new(()) }
    }

    fn permit(&self) -> Weak<()> {
        Arc::downgrade(&self.permission)
    }

    fn vsix(&self, version: &str, engine: &str) -> PathBuf {
        let manifest = json!({ "name": "Sample", "publisher": "Port", "version": version, "engines": { "vscode": engine }, "main": "./main.js" }).to_string();
        let file = self.root.join(format!("sample-{version}.vsix"));
        let archive = write_stored(&[("extension.vsixmanifest", b"<xml/>"), ("extension/package.json", manifest.as_bytes()), ("extension/main.js", b"exports.activate = () => {};")]);
        std::fs::write(&file, archive).unwrap();
        file
    }

    fn profile_ids(&self) -> Vec<(String, String)> {
        let entries: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(self.extensions.folder.join("extensions.json")).unwrap()).unwrap();
        entries.iter().map(|entry| (entry_id(entry).to_owned(), entry["relativeLocation"].as_str().unwrap().to_owned())).collect()
    }
}

fn verified_vsix(path: &Path) -> VerifiedVsix {
    VerifiedVsix(std::fs::read(path).unwrap())
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn installs_a_vsix_into_the_profile() {
    let fixture = Fixture::new("install");
    let installed = fixture.extensions.install_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    assert_eq!(installed.id, "Port.Sample");
    assert_eq!(installed.location, fixture.extensions.folder.join("port.sample-1.0.0"));
    assert!(installed.location.join("main.js").is_file());
    assert_eq!(installed.description["isBuiltin"], json!(false));
    assert_eq!(fixture.profile_ids(), [("port.sample".to_owned(), "port.sample-1.0.0".to_owned())]);
    let metadata = &fixture.extensions.profile().unwrap()[0]["metadata"];
    assert_eq!(metadata["source"], json!("vsix"));
    let scanned = fixture.extensions.scan().unwrap();
    assert_eq!(scanned.iter().map(|extension| extension.id.as_str()).collect::<Vec<_>>(), ["Port.Sample"]);
}

#[test]
fn installs_another_editors_extension_folder_without_its_metadata() {
    let fixture = Fixture::new("folder");
    let folder = fixture.root.join("vscode/port.sample-1.0.0-darwin-arm64");
    std::fs::create_dir_all(folder.join("out")).unwrap();
    let manifest = json!({ "name": "Sample", "publisher": "Port", "version": "1.0.0", "engines": { "vscode": "^1.80.0" }, "__metadata": { "id": "marketplace-uuid", "source": "gallery" } });
    std::fs::write(folder.join("package.json"), manifest.to_string()).unwrap();
    std::fs::write(folder.join("out/main.js"), "exports.activate = () => {};").unwrap();
    let installed = fixture.extensions.install_folder(&folder).unwrap();
    assert_eq!(installed.location, fixture.extensions.folder.join("port.sample-1.0.0"));
    assert!(installed.location.join("out/main.js").is_file());
    assert_eq!(installed.description["uuid"], Value::Null);
    assert_eq!(fixture.profile_ids(), [("port.sample".to_owned(), "port.sample-1.0.0".to_owned())]);
    assert!(folder.join("package.json").is_file(), "the source folder stays");
}

#[test]
fn keeps_double_spaces_in_manifest_strings() {
    let fixture = Fixture::new("spaces");
    let manifest = json!({ "name": "sample", "publisher": "port", "version": "1.0.0", "engines": { "vscode": "^1.80.0" }, "description": "a  b" }).to_string();
    let vsix = fixture.root.join("spaces.vsix");
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.as_bytes())])).unwrap();
    let installed = fixture.extensions.install_vsix(&vsix).unwrap();
    let written = std::fs::read_to_string(installed.location.join("package.json")).unwrap();
    assert!(written.starts_with("{\n\t\""));
    assert_eq!(serde_json::from_str::<Value>(&written).unwrap()["description"], json!("a  b"));
}

#[test]
fn refuses_an_incompatible_engine() {
    let fixture = Fixture::new("engine");
    let Err(error) = fixture.extensions.install_vsix(&fixture.vsix("1.0.0", "^1.200.0")) else { panic!("installed") };
    assert_eq!(error.to_string(), format!("Unable to install extension 'port.sample' as it is not compatible with {} '1.147.0'.", crate::product_name()));
    assert!(!fixture.extensions.folder.join("port.sample-1.0.0").exists());
}

#[test]
fn refuses_a_folder_name_outside_the_folder() {
    let fixture = Fixture::new("escape");
    let victim = fixture.root.join("victim");
    std::fs::create_dir_all(&victim).unwrap();
    std::fs::create_dir_all(fixture.extensions.folder.join("port.sample-1")).unwrap();
    let manifest = json!({ "name": "sample", "publisher": "port", "version": "1/../../victim", "engines": { "vscode": "^1.80.0" } }).to_string();
    let vsix = fixture.root.join("escape.vsix");
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.as_bytes())])).unwrap();
    let Err(error) = fixture.extensions.install_vsix(&vsix) else { panic!("installed") };
    assert_eq!(error.to_string(), "VSIX invalid: 'port.sample-1/../../victim' is not a valid extension folder name.");
    assert!(victim.exists());
}

#[test]
fn an_update_marks_the_old_version_for_removal() {
    let fixture = Fixture::new("update");
    fixture.extensions.install_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    fixture.extensions.install_vsix(&fixture.vsix("1.1.0", "^1.80.0")).unwrap();
    assert_eq!(fixture.profile_ids(), [("port.sample".to_owned(), "port.sample-1.1.0".to_owned())]);
    assert_eq!(fixture.extensions.removed().unwrap(), json!({ "port.sample-1.0.0": true }).as_object().unwrap().clone());
    fixture.extensions.clean_up().unwrap();
    assert!(!fixture.extensions.folder.join("port.sample-1.0.0").exists());
    assert!(fixture.extensions.removed().unwrap().is_empty());
}

#[test]
fn install_language_server_only_adds_the_selected_extension_once() {
    let fixture = Fixture::new("language-server");
    let gallery = GalleryExtension {
        id: "port.sample".into(), version: "1.0.0".into(), uuid: "gallery-id".into(), target_platform: "universal",
        dependencies: vec!["Port.Support".into(), "port.tools".into()], extension_pack: vec!["port.optional".into()], ..GalleryExtension::default()
    };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let mut manifest = vsix_manifest(&vsix).unwrap();
    manifest["extensionDependencies"] = json!(["Port.Tools", "port.support"]);
    manifest["extensionPack"] = json!(["port.optional"]);
    manifest["__metadata"] = json!({ "isBuiltin": true, "isApplicationScoped": true });
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.to_string().as_bytes()), ("extension/main.js", b"verified")])).unwrap();
    let verified = verified_vsix(&vsix);
    std::fs::write(&vsix, b"replaced after verification").unwrap();
    let installed = fixture.extensions.install_language_server(verified, &gallery, &fixture.permit()).unwrap();
    assert_eq!(installed.description["uuid"], "gallery-id");
    assert_eq!(installed.description["isBuiltin"], false);
    assert_eq!(installed.description["isApplicationScoped"], false);
    assert_eq!(fixture.profile_ids(), [(gallery.id.clone(), extension_key(&gallery))]);
    let update = GalleryExtension { version: "2.0.0".into(), ..gallery.clone() };
    manifest["version"] = json!(update.version);
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.to_string().as_bytes())])).unwrap();
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &update, &fixture.permit()).is_err());
    assert!(!fixture.extensions.folder.join(extension_key(&update)).exists());
    assert_eq!(fixture.profile_ids(), [(gallery.id.clone(), extension_key(&gallery))]);
    assert_eq!(std::fs::read_to_string(installed.location.join("main.js")).unwrap(), "verified");
}

#[test]
fn install_language_server_stops_when_permission_is_revoked_during_extraction() {
    let fixture = Fixture::new("language-server-cancel");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let (archive, manifest) = parse_vsix(verified_vsix(&vsix).0).unwrap();
    let permission = Arc::new(());
    let permit = Arc::downgrade(&permission);
    let result = fixture.extensions.install(&manifest, InstallSource::LanguageServer(&gallery, &permit), |temp| {
        archive.extract("extension", temp)?;
        drop(permission);
        Ok(())
    });
    assert!(result.is_err());
    assert!(!fixture.extensions.folder.join(extension_key(&gallery)).exists());
    assert!(fixture.extensions.profile().unwrap().is_empty());
    assert!(std::fs::read_dir(&fixture.extensions.folder).unwrap().all(|entry| !entry.unwrap().path().is_dir()));
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &permit).is_err());
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_ok());
}

#[test]
fn install_language_server_requires_running_dependencies() {
    let fixture = Fixture::new("language-server-dependency");
    let mut window = WindowExtensions {
        user: fixture.extensions.clone_for_profile(), running: Vec::new(), builtins: Vec::new(),
        proposed_api: crate::proposed_api::ProposedApi::unbuilt(),
    };
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), dependencies: vec!["port.base".into()], ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let mut manifest = vsix_manifest(&vsix).unwrap();
    manifest["extensionDependencies"] = json!(["port.base"]);
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.to_string().as_bytes())])).unwrap();
    window.builtins.push(ScannedExtension { id: "Port.Base".into(), location: fixture.root.clone(), description: Arc::new(json!({})) });
    assert!(window.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert!(fixture.extensions.profile().unwrap().is_empty());
    window.running = window.builtins.clone();
    assert!(window.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_ok());
}

#[test]
fn install_language_server_rechecks_profiles_after_extraction() {
    for (name, metadata) in [("current", json!({})), ("default-scoped", json!({"isApplicationScoped": true})), ("default-builtin", json!({"isBuiltin": true}))] {
        let fixture = Fixture::new(&format!("language-server-{name}"));
        let user = UserExtensions { extensions_file: fixture.root.join("profile/extensions.json"), ..fixture.extensions.clone_for_profile() };
        let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), ..GalleryExtension::default() };
        let (archive, manifest) = read_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
        let profile = if name == "current" { &user } else { &fixture.extensions };
        let entry = profile_entry("Port.Sample", "2.0.0", &user.folder.join("port.sample-2.0.0"), metadata);
        let result = user.install(&manifest, InstallSource::LanguageServer(&gallery, &fixture.permit()), |temp| {
            archive.extract("extension", temp)?;
            profile.write_profile(&profile.extensions_file, std::slice::from_ref(&entry))
        });
        assert!(result.is_err(), "{name}");
        assert_eq!(profile.profile().unwrap(), [entry]);
        assert!(!user.folder.join(extension_key(&gallery)).exists());
    }
}

#[test]
fn install_language_server_uses_a_fresh_copy_for_another_profile() {
    for default_first in [true, false] {
        let fixture = Fixture::new("language-server-profiles");
        let home = fixture.root.join("User/profiles");
        let default = UserExtensions { profiles_home: Some(home.clone()), ..fixture.extensions.clone_for_profile() };
        let other = UserExtensions { extensions_file: home.join("p1/extensions.json"), ..default.clone_for_profile() };
        let (first, second) = if default_first { (&default, &other) } else { (&other, &default) };
        let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), target_platform: "universal", ..GalleryExtension::default() };
        let vsix = fixture.vsix("1.0.0", "^1.80.0");
        let original = first.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).unwrap();
        std::fs::write(original.location.join("main.js"), "other profile").unwrap();
        let fresh = second.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).unwrap();
        assert_ne!(fresh.location, original.location);
        assert_eq!(std::fs::read_to_string(fresh.location.join("main.js")).unwrap(), "exports.activate = () => {};");
        assert_eq!(std::fs::read_to_string(original.location.join("main.js")).unwrap(), "other profile");
        let (remove, keep, removed, kept) = if default_first { (first, second, original, fresh) } else { (second, first, fresh, original) };
        remove.uninstall(&gallery.id).unwrap();
        default.clean_up().unwrap();
        assert!(!removed.location.exists());
        assert_eq!(keep.scan().unwrap()[0].location, kept.location);
        keep.uninstall(&gallery.id).unwrap();
        default.clean_up().unwrap();
        assert!(!kept.location.exists());
    }
}

#[test]
fn install_language_server_preserves_a_manual_install_during_extraction() {
    let fixture = Fixture::new("language-server-concurrent");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), ..GalleryExtension::default() };
    let (archive, manifest) = read_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    let other = fixture.extensions.clone_for_profile();
    let vsix = fixture.root.join("other.vsix");
    let mut manual = manifest.clone();
    manual["name"] = json!("Other");
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manual.to_string().as_bytes())])).unwrap();
    fixture.extensions.install(&manifest, InstallSource::LanguageServer(&gallery, &fixture.permit()), |temp| {
        other.install_vsix(&vsix)?;
        archive.extract("extension", temp)
    }).unwrap();
    let entries = fixture.extensions.profile().unwrap();
    assert_eq!(entries.iter().map(entry_id).collect::<Vec<_>>(), ["port.other", "port.sample"]);
}

#[test]
fn install_language_server_rolls_back_a_failed_scan() {
    let fixture = Fixture::new("language-server-scan-failure");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), ..GalleryExtension::default() };
    let manifest = json!({ "name": "Sample", "publisher": "Port", "version": "1.0.0" });
    let result = fixture.extensions.install(&manifest, InstallSource::LanguageServer(&gallery, &fixture.permit()), |temp| {
        Ok(std::fs::write(temp.join("package.json"), manifest.to_string())?)
    });
    assert!(result.is_err());
    assert!(!fixture.extensions.folder.join(extension_key(&gallery)).exists());
    assert!(fixture.extensions.profile().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn install_language_server_rolls_back_a_failed_profile_write() {
    let fixture = Fixture::new("language-server-write-failure");
    let user = UserExtensions { extensions_file: fixture.root.join("profile.json"), ..fixture.extensions.clone_for_profile() };
    std::os::unix::fs::symlink(fixture.root.join("missing/extensions.json"), &user.extensions_file).unwrap();
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    assert!(user.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert!(!user.folder.join(extension_key(&gallery)).exists());
    std::fs::remove_file(&user.extensions_file).unwrap();
    assert!(user.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_ok());
}

#[test]
fn install_language_server_never_reuses_or_replaces_a_leftover_folder() {
    let fixture = Fixture::new("language-server-leftover");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), target_platform: "universal", ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let installed = fixture.extensions.install_gallery(&vsix, &gallery).unwrap();
    fixture.extensions.uninstall(&gallery.id).unwrap();
    let script = installed.location.join("main.js");
    std::fs::write(&script, b"leftover").unwrap();
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert!(fixture.extensions.removed().unwrap().contains_key(&extension_key(&gallery)));
    fixture.extensions.unset_for_removal(&extension_key(&gallery)).unwrap();
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert_eq!(std::fs::read_to_string(script).unwrap(), "leftover");
    std::fs::remove_dir_all(&installed.location).unwrap();
    fixture.extensions.write_removed(&[(extension_key(&gallery), json!(true))].into_iter().collect()).unwrap();
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert!(!installed.location.exists());
    assert!(fixture.profile_ids().is_empty());
}

#[test]
fn install_language_server_rejects_unexpected_manifest_contents() {
    let fixture = Fixture::new("language-server-manifest");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), target_platform: "universal", ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let original = vsix_manifest(&vsix).unwrap();
    for extra in [
        json!({ "extensionDependencies": ["port.other"] }),
        json!({ "contributes": { "localizations": [{ "languageId": "de" }] } }),
        json!({ "name": "other" }),
        json!({ "version": "2.0.0" }),
    ] {
        let mut manifest = original.clone();
        manifest.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.to_string().as_bytes())])).unwrap();
        assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err(), "{extra}");
    }
    // The metadata lookup reads the first entry, extraction writes the last one.
    std::fs::write(&vsix, write_stored(&[("extension/package.json", original.to_string().as_bytes()), ("extension/package.json", b"{}")])).unwrap();
    assert!(fixture.extensions.install_language_server(verified_vsix(&vsix), &gallery, &fixture.permit()).is_err());
    assert!(!fixture.extensions.folder.join(extension_key(&gallery)).exists());
    assert!(fixture.extensions.profile().unwrap().is_empty());
}

#[test]
fn gallery_uninstall_marks_and_deletes_the_platform_folder() {
    let fixture = Fixture::new("gallery-platform");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), target_platform: "universal", ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let installed = fixture.extensions.install_gallery(&vsix, &gallery).unwrap();
    let folder_name = installed.location.file_name().unwrap().to_string_lossy().into_owned();
    fixture.extensions.uninstall("port.sample").unwrap();
    assert!(fixture.extensions.removed().unwrap().contains_key(&folder_name));
    fixture.extensions.clean_up().unwrap();
    assert!(!installed.location.exists());
    assert!(fixture.extensions.removed().unwrap().is_empty());
}

#[test]
fn cleanup_removes_folders_from_legacy_platformless_obsolete_keys() {
    let fixture = Fixture::new("legacy-obsolete");
    let gallery = GalleryExtension { id: "port.sample".into(), version: "1.0.0".into(), target_platform: "universal", ..GalleryExtension::default() };
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    let installed = fixture.extensions.install_gallery(&vsix, &gallery).unwrap();
    fixture.extensions.uninstall("port.sample").unwrap();
    fixture.extensions.write_removed(&[("port.sample-1.0.0".to_owned(), json!(true))].into_iter().collect()).unwrap();
    fixture.extensions.clean_up().unwrap();
    assert!(!installed.location.exists());
    assert!(fixture.extensions.removed().unwrap().is_empty());
}

#[test]
fn uninstall_and_reinstall() {
    let fixture = Fixture::new("uninstall");
    let vsix = fixture.vsix("1.0.0", "^1.80.0");
    fixture.extensions.install_vsix(&vsix).unwrap();
    fixture.extensions.uninstall("port.sample").unwrap();
    assert!(fixture.extensions.scan().unwrap().is_empty());
    assert!(fixture.extensions.uninstall("port.sample").is_err());
    // Reinstalling before a restart unmarks and replaces the folder.
    fixture.extensions.install_vsix(&vsix).unwrap();
    assert!(fixture.extensions.removed().unwrap().is_empty());
    assert_eq!(fixture.extensions.scan().unwrap().len(), 1);
    let leftovers: Vec<_> = std::fs::read_dir(&fixture.extensions.folder).unwrap().flatten().map(|child| child.file_name()).collect();
    assert_eq!(leftovers.len(), 2, "{leftovers:?}");
}

#[test]
fn initializes_the_profile_from_the_folder() {
    let fixture = Fixture::new("initialize");
    let folder = fixture.extensions.folder.join("port.other-2.0.0");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("package.json"), r#"{"name":"other","publisher":"port","version":"2.0.0","engines":{"vscode":"^1.0.0"}}"#).unwrap();
    assert_eq!(fixture.extensions.scan().unwrap()[0].id, "port.other");
    assert_eq!(fixture.profile_ids(), [("port.other".to_owned(), "port.other-2.0.0".to_owned())]);
}

#[test]
fn another_profile_starts_empty_and_keeps_a_folder_in_use() {
    let fixture = Fixture::new("profiles");
    fixture.extensions.install_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    let profiles_home = fixture.root.join("User/profiles");
    let other = UserExtensions { extensions_file: profiles_home.join("p1/extensions.json"), profiles_home: Some(profiles_home.clone()), ..UserExtensions::new(fixture.extensions.folder.clone(), "1.147.0") };
    assert!(other.scan().unwrap().is_empty());
    other.install_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    assert_eq!(other.scan().unwrap().len(), 1);
    let default = UserExtensions { profiles_home: Some(profiles_home), ..UserExtensions::new(fixture.extensions.folder.clone(), "1.147.0") };
    default.uninstall("port.sample").unwrap();
    assert!(default.removed().unwrap().is_empty(), "the other profile still lists the folder");
    other.uninstall("port.sample").unwrap();
    assert_eq!(other.removed().unwrap().len(), 1);
}

/// extensionsScannerService.ts `scanExtensionsFromProfile` and abstractExtensionManagementService.ts
/// `toggleApplicationScope`: an application scoped extension of the default profile is in every profile.
#[test]
fn an_application_scoped_extension_is_in_every_profile() {
    let fixture = Fixture::new("application-scope");
    let profiles_home = fixture.root.join("User/profiles");
    let other = UserExtensions { extensions_file: profiles_home.join("p1/extensions.json"), profiles_home: Some(profiles_home.clone()), ..UserExtensions::new(fixture.extensions.folder.clone(), "1.147.0") };
    std::fs::create_dir_all(&fixture.extensions.folder).unwrap();
    assert!(fixture.extensions.scan().unwrap().is_empty());
    other.install_vsix(&fixture.vsix("1.0.0", "^1.80.0")).unwrap();
    assert!(fixture.extensions.scan().unwrap().is_empty());

    other.toggle_application_scope("port.sample").unwrap();
    let scoped = fixture.extensions.scan().unwrap();
    assert_eq!(scoped.iter().map(|extension| (extension.id.as_str(), &extension.description["isApplicationScoped"])).collect::<Vec<_>>(), [("Port.Sample", &json!(true))]);
    assert_eq!(other.scan().unwrap()[0].description["isApplicationScoped"], json!(true), "the default profile's copy wins");
    let third = UserExtensions { extensions_file: profiles_home.join("p2/extensions.json"), ..other.clone_for_profile() };
    assert_eq!(third.scan().unwrap().len(), 1);

    other.toggle_application_scope("port.sample").unwrap();
    assert!(third.scan().unwrap().is_empty());
    assert_eq!(other.scan().unwrap()[0].description["isApplicationScoped"], json!(false));
    assert_eq!(fixture.extensions.scan().unwrap()[0].description["isApplicationScoped"], json!(false), "the default profile keeps it, unscoped");

    fixture.extensions.toggle_application_scope("port.sample").unwrap();
    assert_eq!(third.scan().unwrap().len(), 1);
    third.uninstall("port.sample").unwrap();
    assert!(fixture.extensions.scan().unwrap().is_empty());
    assert!(third.scan().unwrap().is_empty());
}

/// abstractExtensionManagementService.ts `installExtensions`: a language pack installs into the default profile.
#[test]
fn a_language_pack_installs_for_every_profile() {
    let fixture = Fixture::new("language-pack");
    let manifest = json!({ "name": "pack", "publisher": "Port", "version": "1.0.0", "engines": { "vscode": "^1.80.0" }, "contributes": { "localizations": [{ "languageId": "de" }] } }).to_string();
    let vsix = fixture.root.join("pack.vsix");
    std::fs::write(&vsix, write_stored(&[("extension/package.json", manifest.as_bytes())])).unwrap();
    let profiles_home = fixture.root.join("User/profiles");
    let other = UserExtensions { extensions_file: profiles_home.join("p1/extensions.json"), profiles_home: Some(profiles_home), ..UserExtensions::new(fixture.extensions.folder.clone(), "1.147.0") };
    other.install_vsix(&vsix).unwrap();
    assert_eq!(fixture.profile_ids(), [("port.pack".to_owned(), "port.pack-1.0.0".to_owned())]);
    assert_eq!(fixture.extensions.scan().unwrap()[0].description["isApplicationScoped"], json!(true));
    assert!(other.profile().unwrap().is_empty());
}

#[test]
fn skips_an_invalid_extension() {
    let fixture = Fixture::new("invalid");
    let folder = fixture.extensions.folder.join("port.bad-1.0.0");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("package.json"), r#"{"name":"bad","publisher":"port","version":"1.0.0","engines":{"vscode":"^9.0.0"},"main":"x"}"#).unwrap();
    assert!(fixture.extensions.scan().unwrap().is_empty());
}
