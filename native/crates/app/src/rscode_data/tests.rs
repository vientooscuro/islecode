use std::os::unix::fs::{PermissionsExt, symlink};
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

/// A home folder of the test's own, removed when it drops.
struct Home(PathBuf);

impl Home {
    fn new() -> Home {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let home = std::env::temp_dir().join(format!("first-start-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        Home(home)
    }

    fn source(&self) -> PathBuf {
        self.0.join(".rscode")
    }

    fn target(&self) -> PathBuf {
        self.0.join(crate::product::data_folder_name())
    }

    fn partial(&self) -> PathBuf {
        let name = self.target().file_name().unwrap().to_string_lossy().into_owned();
        self.0.join(format!("{name}.copying"))
    }

    fn write(&self, file: &str, text: &str) {
        let file = self.source().join(file);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn copy(&self) -> anyhow::Result<bool> {
        copy_once(&self.source(), &self.target())
    }

    fn read(&self, file: &str) -> Option<String> {
        fs::read_to_string(self.target().join(file)).ok()
    }

    fn json(&self, file: &str) -> Value {
        serde_json::from_str(&self.read(file).unwrap_or_else(|| panic!("{file} is copied"))).unwrap()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Every file under `folder` with its content, to see that nothing changed there.
fn tree(folder: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files = Vec::new();
    for entry in fs::read_dir(folder).unwrap().flatten() {
        let path = entry.path();
        if path.symlink_metadata().unwrap().is_dir() {
            files.extend(tree(&path));
        } else {
            files.push((path.clone(), fs::read(&path).unwrap_or_default()));
        }
    }
    files.sort();
    files
}

#[test]
fn the_users_files_are_copied_and_machine_state_and_secrets_are_not() {
    let home = Home::new();
    for file in ["User/settings.json", "User/keybindings.json", "User/tasks.json", "User/snippets/rust.json", "extensions/pub.a-1.0.0/package.json", "extensions/pub.a-1.0.0/out/main.js"] {
        home.write(file, file);
    }
    let left = [
        "User/mcp.json", "User/globalStorage/state.vscdb", "User/globalStorage/pub.a/token", "User/workspaceStorage/w/state.vscdb", "User/History/h/entries.json",
        "Backups/b/file", "logs/main.log", "CachedData/tree-sitter/m", "CachedExtensionVSIXs/pub.a-1.0.0", "argv.json", "sharedStorage/state.vscdb", "extensions/.4f2c/package.json",
    ];
    for file in left {
        home.write(file, file);
    }
    let _socket = std::os::unix::net::UnixListener::bind(home.source().join("1.15-main.sock")).ok();
    let before = tree(&home.source());
    assert!(home.copy().unwrap());
    for file in ["User/settings.json", "User/keybindings.json", "User/tasks.json", "User/snippets/rust.json", "extensions/pub.a-1.0.0/package.json", "extensions/pub.a-1.0.0/out/main.js"] {
        assert_eq!(home.read(file).as_deref(), Some(file));
    }
    assert_eq!(tree(&home.target()).len(), 6, "{:?}", tree(&home.target()));
    assert_eq!(tree(&home.source()), before, "the source is only read");
    assert!(!home.partial().exists());
}

#[test]
fn extension_locations_point_into_the_copy() {
    let home = Home::new();
    home.write("extensions/pub.a-1.0.0/package.json", "{}");
    home.write("extensions/pub.gone-1.0.0/package.json", "{}");
    home.write("extensions/.obsolete", r#"{ "pub.gone-1.0.0": true }"#);
    let entry = |id: &str, path: &Path| json!({ "identifier": { "id": id }, "version": "1.0.0", "location": exthost::scan::file_uri(path), "relativeLocation": path.file_name().unwrap().to_string_lossy(), "metadata": { "pinned": true } });
    let outside = home.0.join("dev/pub.b");
    // `/private/var/...`: the same folder by its real path.
    let real = home.source().canonicalize().unwrap().join("extensions/pub.a-1.0.0");
    let entries = json!([entry("pub.a", &home.source().join("extensions/pub.a-1.0.0")), entry("pub.a", &real), entry("pub.b", &outside)]);
    home.write("extensions/extensions.json", &entries.to_string());
    home.copy().unwrap();
    let copied = home.target().join("extensions/pub.a-1.0.0");
    assert_eq!(home.json("extensions/extensions.json"), json!([entry("pub.a", &copied), entry("pub.a", &copied), entry("pub.b", &outside)]));
    assert!(!home.target().join("extensions/pub.gone-1.0.0").exists(), "an uninstalled extension stays behind");
    assert!(!home.target().join("extensions/.obsolete").exists());
}

#[test]
fn profiles_come_with_their_files_but_without_the_machines_state() {
    let home = Home::new();
    let external = home.0.join("elsewhere");
    let state = json!({
        "telemetry.machineId": "machine",
        "userDataProfiles": [
            { "location": "5f1", "name": "Work", "icon": "rocket", "useDefaultFlags": { "snippets": true } },
            { "location": exthost::scan::file_uri(&home.source().join("User/profiles/6a2")), "name": "Old" },
            { "location": exthost::scan::file_uri(&external), "name": "External" },
            { "location": "../../logs", "name": "Escaping" },
        ],
        "profileAssociations": { "workspaces": { "file:///w": "5f1" }, "emptyWindows": { "123": "5f1" } },
    });
    home.write("User/globalStorage/storage.json", &state.to_string());
    home.write("User/profiles/5f1/settings.json", "work");
    home.write("User/profiles/5f1/snippets/a.json", "snippet");
    home.write("User/profiles/5f1/globalStorage/state.vscdb", "state");
    home.write("User/profiles/5f1/extensions.json", &json!([{ "identifier": { "id": "pub.a" }, "location": exthost::scan::file_uri(&home.source().join("extensions/pub.a-1.0.0")) }]).to_string());
    home.write("User/profiles/6a2/keybindings.json", "old");
    home.write("User/profiles/removed/settings.json", "removed");
    home.write("logs/settings.json", "not a profile");
    home.copy().unwrap();
    assert_eq!(home.read("User/profiles/5f1/settings.json").as_deref(), Some("work"));
    assert_eq!(home.read("User/profiles/5f1/snippets/a.json").as_deref(), Some("snippet"));
    assert_eq!(home.read("User/profiles/6a2/keybindings.json").as_deref(), Some("old"));
    assert_eq!(home.json("User/profiles/5f1/extensions.json")[0]["location"], exthost::scan::file_uri(&home.target().join("extensions/pub.a-1.0.0")));
    for file in ["User/profiles/5f1/globalStorage", "User/profiles/removed", "logs"] {
        assert!(!home.target().join(file).exists(), "{file}");
    }
    let mut profiles = state["userDataProfiles"].clone();
    profiles[1]["location"] = exthost::scan::file_uri(&home.target().join("User/profiles/6a2"));
    assert_eq!(home.json("User/globalStorage/storage.json"), json!({ "userDataProfiles": profiles, "profileAssociations": { "workspaces": { "file:///w": "5f1" }, "emptyWindows": {} } }));
    let paths = storage::profiles::Paths { user_home: home.target().join("User"), cache_home: home.target(), extensions_dir: None };
    let loaded = storage::profiles::Profiles::load(&FileStorage::open(&home.target().join("User/globalStorage/storage.json")), &paths);
    assert!(loaded.profiles().iter().any(|profile| profile.name == "Work"), "the profiles service reads the copy");
}

#[test]
fn links_are_resolved_for_settings_and_kept_in_extensions() {
    let home = Home::new();
    let dotfiles = home.0.join("dotfiles");
    fs::create_dir_all(dotfiles.join("extension")).unwrap();
    fs::write(dotfiles.join("settings.json"), "mine").unwrap();
    home.write("extensions/pub.a-1.0.0/node_modules/tool/cli.js", "tool");
    home.write("extensions/pub.a-1.0.0/script.sh", "#!/bin/sh\n");
    let extension = home.source().join("extensions/pub.a-1.0.0");
    fs::set_permissions(extension.join("script.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    symlink("../tool/cli.js", extension.join("node_modules/relative")).unwrap();
    symlink(extension.join("script.sh"), extension.join("absolute")).unwrap();
    symlink("missing", extension.join("dangling")).unwrap();
    symlink(dotfiles.join("extension"), home.source().join("extensions/pub.dev-1.0.0")).unwrap();
    fs::create_dir_all(home.source().join("User")).unwrap();
    symlink(dotfiles.join("settings.json"), home.source().join("User/settings.json")).unwrap();
    symlink("missing", home.source().join("User/keybindings.json")).unwrap();
    home.copy().unwrap();

    let settings = home.target().join("User/settings.json");
    assert!(settings.symlink_metadata().unwrap().is_file(), "a write to the copy must not reach the linked file");
    assert_eq!(home.read("User/settings.json").as_deref(), Some("mine"));
    assert!(home.target().join("User/keybindings.json").symlink_metadata().is_err());
    let copied = home.target().join("extensions/pub.a-1.0.0");
    assert_eq!(fs::read_link(copied.join("node_modules/relative")).unwrap(), Path::new("../tool/cli.js"));
    assert_eq!(fs::read_link(copied.join("absolute")).unwrap(), copied.join("script.sh"));
    assert_eq!(fs::read_link(copied.join("dangling")).unwrap(), Path::new("missing"));
    assert_eq!(fs::read_link(home.target().join("extensions/pub.dev-1.0.0")).unwrap(), dotfiles.join("extension"));
    assert_eq!(fs::metadata(copied.join("script.sh")).unwrap().permissions().mode() & 0o777, 0o755);
}

#[test]
fn an_existing_folder_or_a_missing_source_copies_nothing() {
    let home = Home::new();
    assert!(!home.copy().unwrap(), "no RSCode here");
    assert!(!home.target().exists() && !home.partial().exists());
    home.write("User/settings.json", "{}");
    fs::create_dir(home.target()).unwrap();
    assert!(!home.copy().unwrap());
    assert_eq!(fs::read_dir(home.target()).unwrap().count(), 0, "an empty folder is the user's too");
    fs::remove_dir(home.target()).unwrap();
    symlink("nowhere", home.target()).unwrap();
    assert!(!home.copy().unwrap(), "a dangling link is an existing folder on a disk that is not mounted");
    fs::remove_file(home.target()).unwrap();
    assert!(home.copy().unwrap());
    home.write("User/settings.json", "changed");
    assert!(!home.copy().unwrap(), "once");
    assert_eq!(home.read("User/settings.json").as_deref(), Some("{}"));
}

#[test]
fn a_copy_that_died_halfway_starts_over() {
    let home = Home::new();
    home.write("User/settings.json", "whole");
    fs::create_dir_all(home.partial().join("User/snippets")).unwrap();
    fs::write(home.partial().join("User/settings.json"), "ha").unwrap();
    fs::write(home.partial().join("User/snippets/stale.json"), "stale").unwrap();
    fs::write(home.partial().join("stale"), "stale").unwrap();
    assert!(home.copy().unwrap());
    assert_eq!(tree(&home.target()), [(home.target().join("User/settings.json"), b"whole".to_vec())]);
    assert!(!home.partial().exists());
}

#[test]
fn a_failed_copy_leaves_no_folder_behind() {
    let home = Home::new();
    home.write("User/settings.json", "{}");
    home.write("extensions/pub.a-1.0.0/package.json", "{}");
    let unreadable = home.source().join("extensions/pub.a-1.0.0/package.json");
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
    assert!(home.copy().is_err());
    assert!(!home.target().exists() && !home.partial().exists());
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(home.copy().unwrap(), "the next try is a whole copy");
}

#[test]
fn starts_at_the_same_time_make_one_copy() {
    let home = Home::new();
    home.write("User/settings.json", "{}");
    for index in 0..40 {
        home.write(&format!("extensions/pub.a-{index}/package.json"), "{}");
    }
    let copies = std::thread::scope(|scope| {
        let starts: Vec<_> = (0..4).map(|_| scope.spawn(|| home.copy().unwrap())).collect();
        starts.into_iter().map(|start| start.join().unwrap()).filter(|copied| *copied).count()
    });
    assert_eq!(copies, 1);
    assert_eq!(fs::read_dir(home.target().join("extensions")).unwrap().count(), 40);
    assert!(!home.partial().exists());
}

#[test]
#[should_panic(expected = "a test must not touch")]
fn a_test_cannot_copy_outside_the_temp_folder() {
    let _ = copy_once(Path::new("/nonexistent/source"), Path::new("/nonexistent/target"));
}
