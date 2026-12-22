use std::collections::HashMap;
use std::sync::Mutex;

use futures::channel::mpsc::UnboundedSender;

use super::components::{Components, Kind, Platform, State, progress};
use super::locations::{BuildLocation, Location, Locations, PlaceKind, add_path, as_shell_script, is_path_name, is_user_cancel, remove_path, set_build, set_cache_limit, set_place, switch_tools};
use super::*;

pub(crate) const XCODE: &str = "/Applications/Xcode.app";
pub(crate) const OLDER: &str = "/Applications/Xcode 26 \"beta\".app";
pub(crate) const IMAGE: &str = "57078C59-D566-4DD4-B31D-FA51C9DE7D7A";
pub(crate) const OLD_IMAGE: &str = "9F3B2F26-8CA7-4B16-969C-077CC1165A80";

const SDKS: &str = r#"[
  { "canonicalName": "driverkit27.3", "displayName": "DriverKit 27.3", "platform": "driverkit", "sdkVersion": "27.3" },
  { "canonicalName": "iphoneos27.3", "displayName": "iOS 27.3", "platform": "iphoneos", "productBuildVersion": "24C60", "sdkVersion": "27.3" },
  { "canonicalName": "iphonesimulator27.3", "displayName": "Simulator - iOS 27.3", "platform": "iphonesimulator", "productBuildVersion": "24C60", "sdkVersion": "27.3" },
  { "canonicalName": "macosx27.3", "displayName": "macOS 27.3", "platform": "macosx", "productBuildVersion": "26C57", "sdkPath": "/Applications/Xcode.app/MacOSX27.3.sdk", "sdkVersion": "27.3" },
  { "canonicalName": "appletvos27.3", "displayName": "tvOS 27.3", "platform": "appletvos", "productBuildVersion": "24K308", "sdkVersion": "27.3" }
]"#;
const RUNTIMES: &str = r#"{
  "9F3B2F26-8CA7-4B16-969C-077CC1165A80": { "build": "24B114", "deletable": true, "identifier": "9F3B2F26-8CA7-4B16-969C-077CC1165A80", "lastUsedAt": "2026-12-19T17:11:12Z",
    "path": "/System/Library/AssetsV2/old.asset", "platformIdentifier": "com.apple.platform.iphonesimulator", "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-2", "sizeBytes": 8311163745, "state": "Ready", "version": "27.2" },
  "57078C59-D566-4DD4-B31D-FA51C9DE7D7A": { "build": "24C64", "deletable": true, "identifier": "57078C59-D566-4DD4-B31D-FA51C9DE7D7A", "lastUsedAt": "2026-12-21T02:38:43Z",
    "path": "/System/Library/AssetsV2/new.asset", "platformIdentifier": "com.apple.platform.iphonesimulator", "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-3", "sizeBytes": 8931977716, "state": "Ready", "version": "27.3" }
}"#;
const MATCHES: &str = r#"{
  "iphoneos27.3": { "chosenRuntimeBuild": "24C64", "defaultBuild": "24C60", "platform": "com.apple.platform.iphoneos", "sdkBuild": "24C60", "sdkVersion": "27.3" },
  "appletvos27.3": { "chosenRuntimeBuild": "24K308", "defaultBuild": "24K308", "platform": "com.apple.platform.appletvos", "sdkBuild": "24K308", "sdkVersion": "27.3" }
}"#;
const METAL: &str = r#"{ "assetPath": "/System/Library/AssetsV2/metal.asset/AssetData", "buildVersion": "27C47", "status": "installed", "toolchainIdentifier": "com.apple.dt.toolchain.Metal.32023.925.10" }"#;

/// Answers from recorded output and keeps every call.
pub(crate) struct FakeTools {
    pub answers: Mutex<HashMap<String, Result<String, String>>>,
    pub calls: Mutex<Vec<Call>>,
    pub followed: Mutex<Vec<(UnboundedSender<Event>, AbortHandle)>>,
    pub apps: Vec<PathBuf>,
}

/// The program and its arguments, as the answers name them.
pub(crate) fn line(call: &Call) -> String {
    std::iter::once(call.program.rsplit('/').next().unwrap()).chain(call.args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")
}

impl FakeTools {
    pub(crate) fn new() -> Self {
        let version = |version: &str, build: &str| Ok(format!(r#"{{"CFBundleShortVersionString":"{version}","ProductBuildVersion":"{build}"}}"#));
        let answers = [
            ("xcode-select -p".to_owned(), Ok(format!("{XCODE}/Contents/Developer\n"))),
            (format!("plutil -convert json -o - -- {XCODE}/Contents/version.plist"), version("27.3", "27C47")),
            (format!("plutil -convert json -o - -- {OLDER}/Contents/version.plist"), version("26.6", "17F109")),
            ("xcodebuild -showsdks -json".into(), Ok(SDKS.into())),
            ("xcodebuild -showComponent metalToolchain -json".into(), Ok(METAL.into())),
            ("xcrun simctl runtime list -j".into(), Ok(RUNTIMES.into())),
            ("xcrun simctl runtime match list -j".into(), Ok(MATCHES.into())),
            ("du -sk /System/Library/AssetsV2/metal.asset/AssetData".into(), Ok("887160\t/System/Library/AssetsV2/metal.asset/AssetData\n".into())),
        ];
        FakeTools { answers: Mutex::new(answers.into()), calls: Mutex::default(), followed: Mutex::default(), apps: vec![OLDER.into(), XCODE.into()] }
    }

    pub(crate) fn answer(&self, call: &str, answer: Result<&str, &str>) {
        self.answers.lock().unwrap().insert(call.into(), answer.map(Into::into).map_err(Into::into));
    }

    /// The calls since the last time that are not reads.
    pub(crate) fn changes(&self) -> Vec<Call> {
        let reads = ["xcode-select -p", "plutil ", "xcodebuild -show", "xcrun simctl runtime list", "xcrun simctl runtime match", "du ", "defaults read "];
        self.calls.lock().unwrap().drain(..).filter(|call| !reads.iter().any(|read| line(call).starts_with(read))).collect()
    }
}

impl Tools for FakeTools {
    fn run(&self, call: &Call) -> Result<String, String> {
        self.calls.lock().unwrap().push(call.clone());
        let line = line(call);
        if let Some(answer) = self.answers.lock().unwrap().get(&line) {
            return answer.clone();
        }
        match line.split(' ').nth(1) {
            _ if line.starts_with("defaults read ") => Err(format!("Error: Could not find key '{}' in domain 'com.apple.dt.Xcode'.", call.args[2])),
            _ if line.starts_with("plutil ") => Ok(call.input.clone()),
            _ => Ok(String::new()),
        }
    }

    fn follow(&self, call: Call, cancel: AbortHandle) -> UnboundedReceiver<Event> {
        self.calls.lock().unwrap().push(call);
        let (sender, receiver) = unbounded();
        self.followed.lock().unwrap().push((sender, cancel));
        receiver
    }

    fn applications(&self) -> Vec<PathBuf> {
        self.apps.clone()
    }
}

fn args(call: &Call) -> Vec<&str> {
    call.args.iter().map(String::as_str).collect()
}

const DOMAIN: &str = "com.apple.dt.Xcode";

#[test]
fn locations_without_preferences_are_xcodes_defaults() {
    let tools = FakeTools::new();
    let locations = Locations::load(&tools, Path::new("/nobody"), None).unwrap();
    assert_eq!((locations.derived_data.kind, locations.derived_data.path.as_str()), (PlaceKind::Default, "/nobody/Library/Developer/Xcode/DerivedData"));
    assert_eq!(locations.archives.path, "/nobody/Library/Developer/Xcode/Archives");
    assert_eq!(locations.cache.path, "/nobody/Library/Developer/Xcode/DerivedData/CompilationCache.noindex");
    assert!(!locations.archives.exists, "Finder has nothing to show");
    assert_eq!((locations.cache_limit, &locations.build, locations.paths.len()), (None, &BuildLocation::Unique, 0));
    assert_eq!(locations.xcodes.iter().map(Xcode::title).collect::<Vec<_>>(), ["Xcode 27.3 (27C47)", "Xcode 26.6 (17F109)"]);
    assert_eq!(locations.selected_xcode().unwrap().app, Path::new(XCODE));
    let select = tools.calls.lock().unwrap().iter().find(|call| call.program.ends_with("xcode-select")).cloned().unwrap();
    assert_eq!(select.developer, Developer::Selected, "DEVELOPER_DIR would answer for xcode-select");
}

/// The domain holds accounts too.
#[test]
fn only_the_keys_of_the_page_are_read() {
    let tools = FakeTools::new();
    tools.answer("defaults read com.apple.dt.Xcode IDEBuildLocationStyle", Ok("Shared\n"));
    Locations::load(&tools, Path::new("/nobody"), None).unwrap();
    let calls = tools.calls.lock().unwrap();
    let mut keys: Vec<&str> = calls.iter().filter(|call| call.program.ends_with("defaults")).map(|call| { assert_eq!(args(call)[..2], ["read", DOMAIN]); args(call)[2] }).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["IDEApplicationwideBuildSettings", "IDEBuildLocationStyle", "IDECustomCompilationCacheLocation", "IDECustomCompilationCacheSize", "IDECustomDerivedDataLocation", "IDECustomDistributionArchivesLocation", "IDESharedBuildFolderName", "IDESourceTreeDisplayNames"]);
}

#[test]
fn custom_locations_come_from_the_preferences() {
    let tools = FakeTools::new();
    let set = |key: &str, value: &str| tools.answer(&format!("defaults read {DOMAIN} {key}"), Ok(value));
    set("IDECustomDerivedDataLocation", "/Volumes/Build Disk/Derived\n");
    set("IDECustomDistributionArchivesLocation", "\n");
    set("IDECustomCompilationCacheSize", "40\n");
    set("IDEBuildLocationStyle", "Shared\n");
    set("IDESharedBuildFolderName", "Build\n");
    set("IDEApplicationwideBuildSettings", "{\n    ART = \"/art\";\n    VENDOR = \"/a b\";\n}\n");
    set("IDESourceTreeDisplayNames", "{\n    VENDOR = \"Vendor Code\";\n}\n");
    let locations = Locations::load(&tools, Path::new("/nobody"), None).unwrap();
    assert_eq!((locations.derived_data.kind, locations.derived_data.path.as_str()), (PlaceKind::Custom, "/Volumes/Build Disk/Derived"));
    assert_eq!(locations.archives.kind, PlaceKind::Default, "an empty value is none");
    assert_eq!(locations.cache.path, "/Volumes/Build Disk/Derived/CompilationCache.noindex", "the cache follows the derived data");
    assert_eq!((locations.cache_limit, locations.build), (Some(40), BuildLocation::Shared("Build".into())));
    let paths: Vec<_> = locations.paths.iter().map(|path| [&*path.name, &*path.display_name, &*path.path]).collect();
    assert_eq!(paths, [["ART", "ART", "/art"], ["VENDOR", "Vendor Code", "/a b"]]);

    set("IDECustomDerivedDataLocation", "DerivedData\n");
    let relative = Locations::load(&tools, Path::new("/nobody"), None).unwrap().derived_data;
    assert_eq!((relative.kind, relative.exists), (PlaceKind::Relative, false));
}

#[test]
fn a_failed_tool_and_a_missing_xcode_differ() {
    let mut tools = FakeTools::new();
    tools.answer(&format!("defaults read {DOMAIN} IDEBuildLocationStyle"), Err("defaults: broken"));
    assert_eq!(Locations::load(&tools, Path::new("/nobody"), None), Err(Problem::Failed("defaults: broken".into())));
    tools.apps.clear();
    tools.answer("xcode-select -p", Ok("/Library/Developer/CommandLineTools\n"));
    assert_eq!(Locations::load(&tools, Path::new("/nobody"), None), Err(Problem::NoXcode));
    assert_eq!(Components::load(&tools, None), Err(Problem::NoXcode));
    tools.answer("xcode-select -p", Err("xcode-select: error: unable to get active developer directory"));
    assert_eq!(Components::load(&tools, None), Err(Problem::NoXcode));
}

#[test]
fn a_location_changes_one_preference() {
    let call = set_place(Location::Archives, Some(Path::new("/a \"b\"/$(c)")));
    assert_eq!((call.program, args(&call)), ("/usr/bin/defaults", vec!["write", DOMAIN, "IDECustomDistributionArchivesLocation", "-string", "/a \"b\"/$(c)"]));
    assert_eq!(args(&set_place(Location::DerivedData, None)), ["delete", DOMAIN, "IDECustomDerivedDataLocation"]);
    assert_eq!(args(&set_place(Location::CompilationCache, None)), ["delete", DOMAIN, "IDECustomCompilationCacheLocation"]);
    assert_eq!(args(&set_cache_limit(Some(40))), ["write", DOMAIN, "IDECustomCompilationCacheSize", "-string", "40"]);
    assert_eq!(args(&set_cache_limit(None)), ["delete", DOMAIN, "IDECustomCompilationCacheSize"]);
    let shared = set_build(&BuildLocation::Shared("Build".into()));
    assert_eq!(shared.iter().map(args).collect::<Vec<_>>(), [["write", DOMAIN, "IDESharedBuildFolderName", "-string", "Build"], ["write", DOMAIN, "IDEBuildLocationStyle", "-string", "Shared"]]);
    assert_eq!(args(&set_build(&BuildLocation::Legacy)[0])[4], "DeterminedByTargets");
    assert!(set_build(&BuildLocation::Custom).is_empty());
}

/// `defaults` itself on a file of the test: what it writes reads back, and a removed path leaves the others.
#[test]
fn custom_paths_survive_defaults() {
    let file = std::env::temp_dir().join(format!("rscode-custom-paths-{}.plist", std::process::id()));
    let run = |mut call: Call| {
        call.args[1] = file.to_string_lossy().into_owned();
        SystemTools.run(&call).unwrap()
    };
    let read = || {
        let mut entries = locations::old_dictionary(&run(Call::new("/usr/bin/defaults", ["read", DOMAIN, "IDEApplicationwideBuildSettings"]))).unwrap();
        entries.sort();
        entries
    };
    let entry = |name: &str, path: &str| (name.to_owned(), path.to_owned());
    let odd = "/a \"b\"\\c, {d} = (e); Код 😀";
    for call in [add_path("ODD", Path::new(odd)), add_path("PLAIN", Path::new("/plain"))].concat() {
        run(call);
    }
    assert_eq!(read(), [entry("ODD", odd), entry("PLAIN", "/plain")]);
    let paths = [("ODD", odd), ("PLAIN", "/plain")].map(|(name, path)| locations::CustomPath { name: name.into(), display_name: name.into(), path: path.into() });
    remove_path(&paths, "PLAIN").into_iter().for_each(|call| drop(run(call)));
    assert_eq!(read(), [entry("ODD", odd)]);
    assert_eq!(remove_path(&paths[..1], "ODD").iter().map(args).collect::<Vec<_>>(), [["delete", DOMAIN, "IDEApplicationwideBuildSettings"], ["delete", DOMAIN, "IDESourceTreeDisplayNames"]]);
    let _ = std::fs::remove_file(&file);
}

#[test]
fn the_old_property_list_format_keeps_strings_and_skips_other_values() {
    let text = "{\n ARR = ( a, \"b ) c\", { x = 1; } );\n NUM = 5;\n DATA = <0fbf>;\n \"A B\" = \"\\U041a\\\\U043e\\Ud83d\\Ude00\\t\\\"\\\\\";\n}\n";
    let strings = |text| locations::old_dictionary(text).map(|entries| entries.into_iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>());
    assert_eq!(strings(text).unwrap(), ["NUM=5", "A B=Ко😀\t\"\\"]);
    assert_eq!(strings("{\n}\n").unwrap(), Vec::<String>::new());
    for broken in ["", "{", "{ A = ", "{ A = \"x }", "{ A = 1 }", "{ A = 1; } x", "{ A = ( 1; }", "{ A = \"\\U04\"; "] {
        assert_eq!(strings(broken), None, "{broken}");
    }
}

#[test]
fn a_custom_path_has_the_name_of_a_build_setting() {
    assert!(is_path_name("VENDOR_2") && is_path_name("_x"));
    assert!(!["", "2X", "A B", "-A", "A$(B)", "Ä"].into_iter().any(is_path_name));
}

#[test]
fn the_switch_asks_the_system_for_an_administrator() {
    let path = "/Applications/Xcode \"26\" 'b' \\ $(id).app/Contents/Developer";
    let call = switch_tools(path);
    assert_eq!(call.program, "/usr/bin/osascript");
    assert_eq!(args(&call), ["-e", "on run argv", "-e", "do shell script \"/usr/bin/xcode-select --switch \" & quoted form of (item 1 of argv) with administrator privileges", "-e", "end run", "--", path]);
    assert!(call.unlimited, "the prompt waits for the person");
    assert!(is_user_cancel("0:17: execution error: User canceled. (-128)") && !is_user_cancel("xcode-select: error: invalid developer directory"));
}

/// The same script around `printf` and without the privileges: the shell gets the path as one word.
#[test]
fn no_character_of_the_path_reaches_the_shell_as_code() {
    let path = "/Applications/Xcode \"26\" 'b' \\n $(id) `id` ;x.app";
    let script = as_shell_script("/usr/bin/printf %s", "");
    let call = Call::new("/usr/bin/osascript", script.iter().flat_map(|line| ["-e", line]).chain(["--", path]));
    assert_eq!(SystemTools.run(&call).unwrap().trim_end_matches('\n'), path);
}

#[test]
fn components_are_the_platforms_of_the_xcode_with_their_runtimes() {
    let tools = FakeTools::new();
    let components = Components::load(&tools, None).unwrap();
    let rows: Vec<_> = components.platforms.iter().map(|platform| (platform.name.as_str(), &platform.state, platform.size)).collect();
    assert_eq!(rows, [("macOS 27.3", &State::BuiltIn, None), ("iOS 27.3", &State::Installed, Some(8_931_977_716)), ("tvOS 27.3", &State::Missing, None)]);
    let ios = &components.platforms[1];
    assert_eq!((ios.image.as_str(), ios.build.as_str(), ios.last_used), (IMAGE, "24C64", Some(1_797_820_723_000)));
    assert_eq!((components.metal.name.as_str(), components.metal.size), ("Metal Toolchain 27.3", Some(887_160 * 1024)));
    assert_eq!(components.others.iter().map(|other| (other.name.as_str(), other.kind)).collect::<Vec<_>>(), [("iOS 27.2 Simulator", Kind::Runtime(Platform::Ios))]);
}

/// The app's own choice of Xcode wins over xcode-select, in every call.
#[test]
fn components_belong_to_the_chosen_xcode() {
    let tools = FakeTools::new();
    let chosen = format!("{OLDER}/Contents/Developer");
    let components = Components::load(&tools, Some(&chosen)).unwrap();
    assert_eq!((components.xcode.version.as_str(), components.metal.name.as_str()), ("26.6", "Metal Toolchain 27C47"));
    let calls = tools.calls.lock().unwrap();
    assert!(!calls.iter().any(|call| call.program.ends_with("xcode-select")));
    assert!(calls.iter().filter(|call| call.program.ends_with("xcodebuild") || call.program.ends_with("xcrun")).all(|call| call.developer == Developer::Folder(chosen.clone())));
}

#[test]
fn a_component_without_its_tool_leaves_the_others() {
    let tools = FakeTools::new();
    tools.answer("xcrun simctl runtime match list -j", Err("Unrecognized subcommand: match"));
    tools.answer("xcodebuild -showComponent metalToolchain -json", Err("2026 xcodebuild[1] Writing error result bundle\nxcodebuild: error: Unknown component type `metalToolchain`.\n\nUsage: ..."));
    let components = Components::load(&tools, None).unwrap();
    assert_eq!(components.platforms[1].image, IMAGE, "the version finds the runtime");
    assert_eq!(components.metal.state, State::Unknown("xcodebuild: error: Unknown component type `metalToolchain`.".into()));
    assert!(components.metal.delete("/x").is_none() && components.metal.get("/x").is_none());
    tools.answer("xcrun simctl runtime list -j", Err("simctl: error: no service"));
    assert_eq!(Components::load(&tools, None), Err(Problem::Failed("simctl: error: no service".into())));
}

#[test]
fn get_and_delete_name_what_the_row_shows() {
    let tools = FakeTools::new();
    tools.answer("xcodebuild -showComponent metalToolchain -json", Ok(r#"{ "status": "uninstalled" }"#));
    let missing = Components::load(&tools, None).unwrap();
    let developer = Developer::Folder("/x".into());
    let get = |component: &components::Component| component.get("/x").map(|call| { assert_eq!((&call.developer, call.program), (&developer, "/usr/bin/xcodebuild")); call.args });
    assert_eq!(get(&missing.platforms[2]).unwrap(), ["-downloadPlatform", "tvOS"]);
    assert_eq!(get(&missing.metal).unwrap(), ["-downloadComponent", "metalToolchain"]);
    assert_eq!((get(&missing.platforms[0]), get(&missing.platforms[1]), get(&missing.others[0])), (None, None, None));
    let installed = Components::load(&FakeTools::new(), None).unwrap();
    let delete = |component: &components::Component| component.delete("/x").map(|call| line(&call));
    assert_eq!(delete(&installed.others[0]).unwrap(), format!("xcrun simctl runtime delete {OLD_IMAGE}"));
    assert_eq!(delete(&installed.metal).unwrap(), "xcodebuild -deleteComponent metalToolchain -buildVersion 27C47");
    assert_eq!((delete(&installed.platforms[0]), delete(&missing.platforms[2])), (None, None), "macOS is part of Xcode");
}

#[test]
fn progress_is_the_share_of_the_line() {
    assert_eq!(progress("Downloading iOS 27.3 Simulator (24C64): 12.5% (1.1 GB of 8.9 GB)"), Some(12.5));
    assert_eq!(progress("Загрузка: 7,25 %"), Some(7.25));
    assert_eq!(progress("100%"), Some(100.));
    assert_eq!([progress("Finding content..."), progress("50"), progress("%"), progress("900%")], [None; 4]);
}

/// The lines of a real process, and Cancel, which ends its children too.
#[test]
fn a_followed_call_gives_its_lines_and_stops() {
    let script = |script: &str| {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    };
    let mut lines = Vec::new();
    let failed = follow_lines(script("printf 'one\\rtwo\\n'; echo broken >&2; exit 3"), &AbortHandle::new_pair().0, |line| lines.push(line.to_owned()));
    lines.sort();
    assert_eq!(lines, ["broken", "one", "two"]);
    assert!(failed.is_err());
    let cancel = AbortHandle::new_pair().0;
    let started = std::time::Instant::now();
    let canceled = follow_lines(script("echo ready; sleep 60 & wait"), &cancel, |_| cancel.abort());
    assert_eq!(canceled, Err("Canceled.".into()));
    assert!(started.elapsed() < Duration::from_secs(20));
}
