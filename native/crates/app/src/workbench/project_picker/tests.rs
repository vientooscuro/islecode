use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};
use serde_json::json;

use super::*;
use crate::recently_opened::Kind as RecentKind;
use crate::workbench::islands::tests::{Folder, click, run, set, shown, window};

fn recent(workbench: &Entity<Workbench>, paths: &[&Path], cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, _| {
        let entries = paths.iter().map(|path| recently_opened::entry(RecentKind::Folder, path, None)).collect();
        recently_opened::add(&mut workbench.shared_storage.lock().unwrap(), entries);
    });
}

fn labels(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("the projects show");
        input.order.iter().map(|row| input.rows[*row].item.label.clone()).collect()
    })
}

fn root(cx: &mut VisualTestContext) -> Entity<Workbench> {
    cx.update(|window, _| window.root::<Workbench>().flatten().unwrap())
}

#[gpui::test]
fn the_project_chip_lists_projects_under_itself(cx: &mut TestAppContext) {
    let folder = Folder::new("project-picker");
    let (workbench, cx) = window(&folder, "islands", cx);
    let other = folder.0.join("Atlas");
    std::fs::create_dir_all(&other).unwrap();
    recent(&workbench, &[&other, &folder.0.join("OzmaBot")], cx);
    click("islands-project", cx);
    assert_eq!(labels(&workbench, cx), ["Open Folder...", "New Database Project...", "OzmaBot", "Atlas"], "the open project is not listed as recent too");
    let (chip, popover) = (shown(cx, "islands-project").unwrap(), shown(cx, "popover").unwrap());
    assert!(popover.top() >= chip.bottom() && popover.left() <= chip.left() + gpui::px(1.));
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.quick_inputs.current().unwrap().active_handles()), [3], "Enter opens the latest other project");

    cx.simulate_input("atl");
    assert_eq!(labels(&workbench, cx), ["Open Folder...", "Atlas"]);
    // Its first button keeps this project and opens the other beside it.
    let row = shown(cx, "popover-row-1").unwrap();
    cx.simulate_mouse_move(row.center(), None, Modifiers::none());
    cx.run_until_parked();
    let buttons: Vec<_> = cx.all_debug_bounds().into_iter().filter(|(name, bounds)| name == "popover-row-button-0" && row.contains(&bounds.center())).collect();
    cx.simulate_click(buttons[0].1.center(), Modifiers::none());
    cx.run_until_parked();
    assert_ne!(root(cx).entity_id(), workbench.entity_id());
    root(cx).read_with(cx, |second, _| {
        assert_eq!(second.workspace_location(), Some(other));
        assert_eq!(second.project_tabs.entries().len(), 2);
    });
}

#[gpui::test]
fn add_opens_the_accepted_project_in_a_new_tab(cx: &mut TestAppContext) {
    let folder = Folder::new("project-add");
    let (workbench, cx) = window(&folder, "islands", cx);
    let other = folder.0.join("Atlas");
    std::fs::create_dir_all(&other).unwrap();
    recent(&workbench, &[&other], cx);
    click("islands-project-add", cx);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let second = root(cx);
    assert_ne!(second.entity_id(), workbench.entity_id());
    // The open projects lead the list, and picking one goes to it.
    second.update_in(cx, |second, window, cx| second.activate_project_tab(workbench.entity_id(), window, cx));
    cx.run_until_parked();
    run(&workbench, SHOW, cx);
    assert_eq!(labels(&workbench, cx), ["Open Folder...", "New Database Project...", "OzmaBot", "Atlas"]);
    click("popover-row-3", cx);
    assert_eq!(root(cx).entity_id(), second.entity_id());
}

/// The prompt over unsaved files has a way to keep them: the other project opens beside this one.
#[gpui::test]
fn replacing_a_project_with_unsaved_files_offers_a_new_tab(cx: &mut TestAppContext) {
    let folder = Folder::new("project-replace");
    let (workbench, cx) = window(&folder, "islands", cx);
    set(&workbench, "files.hotExit", json!("off"), cx);
    let other = folder.0.join("Atlas");
    std::fs::create_dir_all(&other).unwrap();
    recent(&workbench, &[&other], cx);
    workbench.update(cx, |workbench, _| workbench.skip_dialogs = false);
    run(&workbench, "workbench.action.files.newUntitledFile", cx);
    cx.simulate_input("unsaved");
    let ask = |cx: &mut VisualTestContext| {
        run(&workbench, SHOW, cx);
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
    };
    ask(cx);
    let buttons = workbench.read_with(cx, |workbench, _| workbench.dialogs[0].dialog.buttons.iter().map(|button| button.shown_label()).collect::<Vec<_>>());
    assert_eq!(buttons, ["Save", "Don't Save", "Open in New Tab", "Cancel"]);
    workbench.update(cx, |workbench, cx| workbench.close_custom_dialog(3, cx));
    cx.run_until_parked();
    assert_eq!(root(cx).entity_id(), workbench.entity_id(), "Cancel changes nothing");
    assert!(workbench.read_with(cx, |workbench, _| workbench.lifecycle.replacement.is_none()));

    ask(cx);
    workbench.update(cx, |workbench, cx| workbench.close_custom_dialog(2, cx));
    cx.run_until_parked();
    assert_eq!(root(cx).read_with(cx, |second, _| second.workspace_location()), Some(other));
    assert!(workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().is_dirty()), "the unsaved file is still open");
}

#[gpui::test]
fn message_boxes_are_the_designs_unless_native_ones_are_chosen(cx: &mut TestAppContext) {
    let folder = Folder::new("dialog-style");
    let (workbench, cx) = window(&folder, "islands", cx);
    let custom = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.uses_custom_dialogs());
    assert!(custom(cx));
    set(&workbench, "window.dialogStyle", json!("native"), cx);
    assert!(!custom(cx));
    set(&workbench, "window.dialogStyle", json!("custom"), cx);
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert!(custom(cx));
}
