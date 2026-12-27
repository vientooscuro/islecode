use super::*;
use crate::xcode_settings::tests::FakeTools;

/// Xcode 27 (selected) and Xcode 26 in a folder of the test's own.
fn two_xcodes(name: &str) -> (PathBuf, PathBuf, PathBuf) {
    let root = std::env::temp_dir().join(format!("rscode-dock-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let (new, old) = (root.join("Xcode.app"), root.join("Xcode26.app"));
    for tool in ["Contents/Applications/DeviceHub.app", "Contents/Applications/Instruments.app", "Contents/Applications/FileMerge.app"] {
        std::fs::create_dir_all(new.join(tool)).unwrap();
    }
    for tool in ["Contents/Developer/Applications/Simulator.app", "Contents/Applications/Instruments.app"] {
        std::fs::create_dir_all(old.join(tool)).unwrap();
    }
    (root, new, old)
}

fn titles(items: &[MenuItem]) -> Vec<String> {
    items
        .iter()
        .map(|item| match item {
            MenuItem::Action { name, .. } => name.to_string(),
            MenuItem::Submenu(menu) => format!("{}: {}", menu.name, titles(&menu.items).join(", ")),
            MenuItem::Separator => "-".into(),
            MenuItem::SystemMenu(_) => "system".into(),
        })
        .collect()
}

#[test]
fn the_dock_menu_lists_only_the_tools_that_are_installed() {
    assert_eq!(titles(&items(&Installed::default()))[..2], ["New Window", "New Terminal"]);

    let (root, new, old) = two_xcodes("items");
    let items = titles(&items(&Installed { xcodes: vec![new, old], folders: vec![("Derived Data", root.join("DerivedData"))] }));
    assert_eq!(items[..7], ["New Window", "New Terminal", "-", "Xcode", "Simulator", "Device Hub", "Instruments"]);
    assert!(items[7].starts_with("More Developer Tools: FileMerge, -, ") && items[7].ends_with("Derived Data"), "{}", items[7]);
    assert!(!items[7].contains("Create ML"));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_tool_opens_from_the_xcode_of_the_project_else_from_one_that_has_it() {
    let (root, new, old) = two_xcodes("open");
    let mut tools = FakeTools::new();
    tools.answer("xcode-select -p", Ok(&format!("{}/Contents/Developer\n", new.display())));
    tools.apps = vec![old.clone(), new.clone()];
    let opened = |target: Target, chosen: Option<&PathBuf>| open_call(&tools, &target, chosen.cloned()).map(|call| call.args);
    let path = |app: &Path, tool: &str| Ok(vec![app.join(tool).to_string_lossy().into_owned()]);
    let instruments = "Contents/Applications/Instruments.app";
    assert_eq!(opened(Target::Xcode, None), Ok(vec![new.to_string_lossy().into_owned()]));
    assert_eq!(opened(Target::Tool("Instruments.app"), None), path(&new, instruments));
    assert_eq!(opened(Target::Tool("Instruments.app"), Some(&old)), path(&old, instruments));
    assert_eq!(opened(Target::Tool("Simulator.app"), None), path(&old, "Contents/Developer/Applications/Simulator.app"));
    assert_eq!(opened(Target::Tool("Create ML.app"), None), Err("not installed".into()));
    std::fs::remove_dir_all(root).unwrap();
}

/// No other step of the CI compiles the menu of the app that does not run.
#[cfg(target_os = "macos")]
#[test]
fn the_dock_plug_in_compiles() {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../port/macos/dock-menu/DockMenu.m");
    let output = std::process::Command::new("xcrun")
        .args(["--sdk", "macosx", "clang", "-fobjc-arc", "-mmacosx-version-min=13.0", "-Wall", "-Wextra", "-Werror", "-fsyntax-only"])
        .arg(source)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}
