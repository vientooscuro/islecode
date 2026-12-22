use std::path::Path;

use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;

use super::*;

mod accounts;
use crate::workbench::islands::tests::{Folder, click, run, set, shown, window};
use crate::xcode_settings::tests::{FakeTools, IMAGE, OLD_IMAGE, OLDER, XCODE, line};

const DEVELOPER: &str = "/Applications/Xcode.app/Contents/Developer";

/// The settings on `page` with recorded tools, whose home is the folder of the test.
fn open<'a>(folder: &Folder, tools: Arc<FakeTools>, page: &str, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    let (workbench, cx) = window(folder, "islands", cx);
    set(&workbench, "window.dialogStyle", json!("custom"), cx);
    run(&workbench, "workbench.action.openSettings2", cx);
    std::fs::create_dir_all(folder.0.join("Library/Developer/Xcode/DerivedData")).unwrap();
    workbench.update_in(cx, |workbench, window, cx| {
        let xcode = &mut workbench.settings_editor.xcode;
        (xcode.tools, xcode.home) = (tools, folder.0.clone());
        workbench.open_settings_page(page, window, cx);
    });
    cx.run_until_parked();
    (workbench, cx)
}

fn answer(workbench: &Entity<Workbench>, message: &str, button: usize, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| {
        assert_eq!(workbench.dialog_texts().expect("it asks first").0, message);
        workbench.close_custom_dialog(button, cx);
    });
    cx.run_until_parked();
}

fn changes(tools: &FakeTools) -> Vec<String> {
    tools.changes().iter().map(line).collect()
}

fn focused(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Option<Control> {
    workbench.read_with(cx, |workbench, _| workbench.settings_editor.xcode.focused.clone())
}

#[gpui::test]
fn the_pages_stay_in_the_tree_the_search_and_the_history(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-tree");
    let (workbench, cx) = open(&folder, Arc::new(FakeTools::new()), "build/xcode/locations", cx);
    let category = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.category.clone().unwrap_or_default());
    assert_eq!(category(cx), "build/xcode/locations");
    click("settings-toc-build/xcode/components", cx);
    assert!(shown(cx, "xcode-card-components").is_some());
    click("settings-page-back", cx);
    assert_eq!(category(cx), "build/xcode/locations");
    assert!(shown(cx, "xcode-card-paths").is_some());
    click("settings-page-forward", cx);
    assert_eq!(category(cx), "build/xcode/components");

    let search = |query: &str, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| workbench.set_settings_search(query.to_string(), window, cx));
        cx.executor().advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
    };
    search("font", cx);
    assert!(shown(cx, "settings-link-build/xcode/locations").is_none());
    search("", cx);
    assert_eq!(category(cx), "build/xcode/components", "the search returns to the page");
    search("derived data", cx);
    click("settings-link-build/xcode/locations", cx);
    assert_eq!(category(cx), "build/xcode/locations");
    assert!(shown(cx, "xcode-card-derived-data").is_some() && shown(cx, "settings-toc-build/xcode/locations").is_some());
    click("settings-crumb-1", cx);
    assert_eq!(category(cx), "build/xcode");
    click("settings-link-build/xcode/components", cx);
    assert_eq!(category(cx), "build/xcode/components", "the parent leads to it");
}

/// Every control the keyboard can reach shows, and the other way round.
#[gpui::test]
fn the_keyboard_reaches_every_control(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-keyboard");
    let tools = Arc::new(FakeTools::new());
    tools.answer("defaults read com.apple.dt.Xcode IDEApplicationwideBuildSettings", Ok(r#"{ VENDOR = "/vendor"; }"#));
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/locations", cx);
    cx.simulate_resize(gpui::size(px(1400.), px(1600.)));
    for (page, count) in [("build/xcode/accounts", 2), ("build/xcode/locations", 9), ("build/xcode/components", 6)] {
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.open_settings_page(page, window, cx);
            workbench.focus_settings_tree(None, window, cx);
        });
        cx.run_until_parked();
        let mut reached = Vec::new();
        for _ in 0..20 {
            workbench.update_in(cx, |workbench, window, cx| workbench.settings_list_key("down", window, cx));
            cx.run_until_parked();
            let control = focused(&workbench, cx).unwrap();
            assert!(shown(cx, &control.selector()).is_some(), "{control:?} shows");
            if !reached.contains(&control) {
                reached.push(control);
            }
        }
        assert_eq!(reached.len(), count, "{reached:?}");
    }
    assert!(changes(&tools).is_empty(), "moving presses nothing");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.settings_list_key("home", window, cx);
        workbench.settings_list_key("enter", window, cx);
    });
    cx.run_until_parked();
    assert!(shown(cx, "xcode-popup").is_some(), "Enter presses the control");
    cx.simulate_keystrokes("escape");
    assert!(shown(cx, "xcode-popup").is_none());
    assert!(workbench.read_with(cx, |workbench, _| workbench.settings_editor.open), "Escape leaves the dialog open");
}

#[gpui::test]
fn a_location_moves_and_returns_to_the_default(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-locations");
    let tools = Arc::new(FakeTools::new());
    let (_workbench, cx) = open(&folder, tools.clone(), "build/xcode/locations", cx);
    assert!(shown(cx, "xcode-reveal-Archives").is_none(), "a missing folder has no arrow");
    click("xcode-reveal-Derived Data", cx);
    assert_eq!(changes(&tools), [format!("open -R {}/Library/Developer/Xcode/DerivedData", folder.0.display())]);

    let custom = Path::new("/Volumes/Build Disk/$(id)");
    click("xcode-location-Derived Data", cx);
    click("xcode-choice-Custom...", cx);
    cx.simulate_path_prompt_response(|options| {
        assert!(options.directories && !options.files && !options.multiple);
        Some(vec![custom.to_path_buf()])
    });
    cx.run_until_parked();
    let written = tools.changes();
    assert_eq!(written.len(), 1);
    assert_eq!(written[0].args, ["write", "com.apple.dt.Xcode", "IDECustomDerivedDataLocation", "-string", "/Volumes/Build Disk/$(id)"]);

    click("xcode-location-Archives", cx);
    click("xcode-choice-Custom...", cx);
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    assert!(changes(&tools).is_empty(), "a closed folder dialog changes nothing");
    click("xcode-location-Archives", cx);
    click("xcode-choice-Default", cx);
    assert_eq!(changes(&tools), ["defaults delete com.apple.dt.Xcode IDECustomDistributionArchivesLocation"]);
    assert!(shown(cx, "xcode-failure").is_none());
}

#[gpui::test]
fn the_cache_limit_and_the_build_location_are_typed(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-limits");
    let tools = Arc::new(FakeTools::new());
    let (_workbench, cx) = open(&folder, tools.clone(), "build/xcode/locations", cx);
    click("xcode-location-Compilation Cache", cx);
    click("xcode-choice-Custom Limit...", cx);
    cx.simulate_input("0");
    cx.simulate_keystrokes("enter");
    assert!(changes(&tools).is_empty() && shown(cx, "xcode-popup").is_some(), "zero is no limit");
    cx.simulate_keystrokes("backspace");
    cx.simulate_input("40");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(changes(&tools), ["defaults write com.apple.dt.Xcode IDECustomCompilationCacheSize -string 40"]);

    click("xcode-build-location", cx);
    click("xcode-choice-Shared Folder...", cx);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(changes(&tools), ["defaults write com.apple.dt.Xcode IDESharedBuildFolderName -string Build", "defaults write com.apple.dt.Xcode IDEBuildLocationStyle -string Shared"]);
    click("xcode-build-location", cx);
    click("xcode-choice-Legacy", cx);
    assert_eq!(changes(&tools), ["defaults write com.apple.dt.Xcode IDEBuildLocationStyle -string DeterminedByTargets"]);
}

#[gpui::test]
fn custom_paths_are_added_and_removed(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-paths");
    let tools = Arc::new(FakeTools::new());
    let (_workbench, cx) = open(&folder, tools.clone(), "build/xcode/locations", cx);
    cx.simulate_resize(gpui::size(px(1400.), px(1600.)));
    cx.run_until_parked();
    assert!(shown(cx, "xcode-path-remove").is_none(), "nothing to remove");
    click("xcode-path-add", cx);
    cx.simulate_input("MY PATH");
    cx.simulate_keystrokes("enter");
    assert!(!cx.did_prompt_for_paths(), "a build setting has no space");
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("VENDOR");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    tools.answer("defaults read com.apple.dt.Xcode IDEApplicationwideBuildSettings", Ok(r#"{ VENDOR = "/a b"; }"#));
    cx.simulate_path_prompt_response(|_| Some(vec!["/a b".into()]));
    cx.run_until_parked();
    assert_eq!(changes(&tools), ["defaults write com.apple.dt.Xcode IDEApplicationwideBuildSettings -dict-add VENDOR -string /a b", "defaults write com.apple.dt.Xcode IDESourceTreeDisplayNames -dict-add VENDOR -string VENDOR"]);
    click("xcode-path-VENDOR", cx);
    click("xcode-path-remove", cx);
    assert_eq!(changes(&tools), ["defaults delete com.apple.dt.Xcode IDEApplicationwideBuildSettings", "defaults delete com.apple.dt.Xcode IDESourceTreeDisplayNames"]);
}

#[gpui::test]
fn the_command_line_tools_switch_after_a_question(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-switch");
    let tools = Arc::new(FakeTools::new());
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/locations", cx);
    cx.simulate_resize(gpui::size(px(1400.), px(1600.)));
    cx.run_until_parked();
    click("xcode-reveal-tools", cx);
    assert_eq!(changes(&tools), [format!("open -R {XCODE}")]);
    let choose = |cx: &mut VisualTestContext| {
        click("xcode-tools", cx);
        click("xcode-choice-Xcode 26.6 (17F109)", cx);
    };
    click("xcode-tools", cx);
    let notes = workbench.read_with(cx, |workbench, _| if let Some(Popup::Xcode(popup)) = &workbench.settings_editor.popup { popup.items.iter().map(|item| item.note.clone()).collect::<Vec<_>>() } else { Vec::new() });
    assert_eq!(notes, [XCODE, OLDER]);
    click("xcode-choice-Xcode 27.3 (27C47)", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.dialog_texts().is_none()), "the one in use needs no switch");
    let question = "Use Xcode 26.6 (17F109) for the command line tools?";
    choose(cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.dialog_texts().unwrap().1.starts_with(&format!("{OLDER}\n"))), "two Xcodes can have one version");
    answer(&workbench, question, 1, cx);
    assert!(changes(&tools).is_empty(), "Cancel switches nothing");
    choose(cx);
    let switch = model::switch_tools(&format!("{OLDER}/Contents/Developer"));
    tools.answer(&line(&switch), Err("0:17: execution error: User canceled. (-128)"));
    answer(&workbench, question, 0, cx);
    assert_eq!(tools.changes(), [switch.clone()]);
    assert!(shown(cx, "xcode-failure").is_none(), "closing the prompt is no failure");
    tools.answer(&line(&switch), Err("0:17: execution error: xcode-select: error: invalid developer directory (1)"));
    choose(cx);
    answer(&workbench, question, 0, cx);
    assert!(shown(cx, "xcode-failure").is_some());
}

#[gpui::test]
fn a_platform_downloads_with_progress_and_cancel(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-get");
    let tools = Arc::new(FakeTools::new());
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/components", cx);
    assert!(shown(cx, "xcode-get-iOS").is_none() && shown(cx, "xcode-get-macOS").is_none(), "only a missing one has Get");
    let get = |cx: &mut VisualTestContext| {
        click("xcode-get-tvOS", cx);
        let started = tools.changes();
        assert_eq!((started.len(), line(&started[0])), (1, "xcodebuild -downloadPlatform tvOS".to_owned()));
        assert_eq!(started[0].developer, crate::xcode_settings::Developer::Folder(DEVELOPER.into()));
        tools.followed.lock().unwrap().pop().unwrap()
    };
    let (events, cancel) = get(cx);
    events.unbounded_send(Event::Line("Downloading tvOS 27.3 Simulator (24K308): 12.5% (1.1 GB of 8.9 GB)".into())).unwrap();
    cx.run_until_parked();
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.settings_editor.xcode.downloads["tvOS"].share), Some(12.5));
    run(&workbench, "workbench.action.closeModalEditor", cx);
    assert!(!cancel.is_aborted(), "a download goes on without the page");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_settings_editor(None, None, window, cx);
        workbench.open_settings_page("build/xcode/components", window, cx);
    });
    cx.run_until_parked();
    click("xcode-cancel-tvOS", cx);
    assert!(cancel.is_aborted() && shown(cx, "xcode-get-tvOS").is_some());

    let (events, _) = get(cx);
    events.unbounded_send(Event::Done(Err("No space left on device".into()))).unwrap();
    cx.run_until_parked();
    assert!(shown(cx, "xcode-failure").is_some() && shown(cx, "xcode-get-tvOS").is_some());
    let (events, _) = get(cx);
    tools.calls.lock().unwrap().clear();
    events.unbounded_send(Event::Done(Ok(()))).unwrap();
    cx.run_until_parked();
    assert!(tools.calls.lock().unwrap().iter().any(|call| line(call) == "xcrun simctl runtime list -j"), "the page asks again");
}

#[gpui::test]
fn a_component_is_deleted_after_a_question_with_its_size(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-delete");
    let tools = Arc::new(FakeTools::new());
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/components", cx);
    cx.simulate_resize(gpui::size(px(1400.), px(1600.)));
    cx.run_until_parked();
    let delete = |id: &str, cx: &mut VisualTestContext| {
        click(&format!("xcode-details-{id}"), cx);
        click("xcode-choice-Delete...", cx);
    };
    delete("iOS", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.dialog_texts().unwrap().1.contains("8.93 GB")));
    answer(&workbench, "Delete iOS 27.3?", 1, cx);
    assert!(changes(&tools).is_empty());
    delete("iOS", cx);
    answer(&workbench, "Delete iOS 27.3?", 0, cx);
    delete(OLD_IMAGE, cx);
    answer(&workbench, "Delete iOS 27.2 Simulator?", 0, cx);
    delete("metalToolchain", cx);
    answer(&workbench, "Delete Metal Toolchain 27.3?", 0, cx);
    let runtime = |image: &str| format!("xcrun simctl runtime delete {image}");
    assert_eq!(changes(&tools), [runtime(IMAGE), runtime(OLD_IMAGE), "xcodebuild -deleteComponent metalToolchain -buildVersion 27C47".into()]);
    click("xcode-details-macOS", cx);
    assert!(shown(cx, "xcode-choice-Delete...").is_none(), "macOS is part of Xcode");
    click("xcode-choice-Reveal in Finder", cx);
    click("xcode-open", cx);
    assert_eq!(changes(&tools), ["open -R /Applications/Xcode.app/MacOSX27.3.sdk".to_owned(), format!("open -a {XCODE}")]);
}

/// The app's own choice of Xcode decides whose components show.
#[gpui::test]
fn the_chosen_xcode_has_its_own_components(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-chosen");
    let tools = Arc::new(FakeTools::new());
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/components", cx);
    let title = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.xcode.components.ready().unwrap().xcode.version.clone());
    assert_eq!(title(cx), "27.3");
    workbench.update(cx, |workbench, cx| {
        workbench.settings.lock().unwrap().configuration.local_user.set_value("rscode.xcode.applicationPath", json!(OLDER));
        workbench.xcode_page_shown(cx);
    });
    cx.run_until_parked();
    assert_eq!(title(cx), "26.6");
}

#[gpui::test]
fn a_page_says_why_it_is_empty_and_tries_again(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-problems");
    let tools = Arc::new(FakeTools::new());
    tools.answer("xcrun simctl runtime list -j", Err("simctl: error: no service"));
    let (workbench, cx) = open(&folder, tools.clone(), "build/xcode/components", cx);
    let problem = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.xcode.components.value.as_ref().and_then(|value| value.as_ref().err().cloned()));
    assert_eq!(problem(cx), Some(Problem::Failed("simctl: error: no service".into())));
    assert!(shown(cx, "xcode-problem").is_some());
    tools.answer("xcrun simctl runtime list -j", Ok("{}"));
    click("xcode-retry", cx);
    assert!(problem(cx).is_none() && shown(cx, "xcode-get-iOS").is_some());
    tools.answer("xcode-select -p", Err("no developer tools"));
    workbench.update(cx, |workbench, cx| {
        let xcode = &mut workbench.settings_editor.xcode;
        xcode.hide();
        xcode.components = Load::default();
        workbench.xcode_page_shown(cx);
        assert!(workbench.settings_editor.xcode.components.value.is_none());
    });
    cx.run_until_parked();
    assert_eq!(problem(cx), Some(Problem::NoXcode));
}
