use gpui::{TestAppContext, VisualTestContext};
use serde_json::json;

use super::super::islands::tests::{Folder, click, set, shown, window};
use crate::debug::session::Session;
use crate::menus::MenuAction;
use crate::workbench::Workbench;

/// A window whose folder has two launch configurations and a hidden one, with a debugger for them.
fn configured<'a>(name: &str, cx: &'a mut TestAppContext) -> (Folder, gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    let folder = Folder::new(name);
    std::fs::create_dir_all(folder.0.join("OzmaBot/.vscode")).unwrap();
    let configuration = |name: &str, hidden: bool| json!({ "name": name, "type": "node", "request": "launch", "presentation": { "hidden": hidden } });
    let launch = json!({ "configurations": [configuration("Server", false), configuration("Worker", false), configuration("Secret", true)] });
    std::fs::write(folder.0.join("OzmaBot/.vscode/launch.json"), launch.to_string()).unwrap();
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.update(cx, |workbench, cx| {
        workbench.debug.debuggers.push(crate::debug::configuration::Debugger { debug_type: "node".into(), contribution: json!({ "label": "Node.js" }), extension_id: "a.node".into() });
        cx.notify();
    });
    cx.run_until_parked();
    (folder, workbench, cx)
}

fn titles(actions: &[MenuAction]) -> Vec<(String, bool)> {
    actions.iter().map(|action| match action {
        MenuAction::Command { title, checked, .. } => (title.clone(), *checked),
        _ => ("-".into(), false),
    }).collect()
}

fn buttons(cx: &mut VisualTestContext) -> [bool; 4] {
    ["build", "run", "debug", "stop"].map(|button| shown(cx, &format!("rscode.project.{button}")).is_some())
}

#[gpui::test]
fn without_a_configuration_the_widget_offers_to_add_one(cx: &mut TestAppContext) {
    let folder = Folder::new("run-none");
    let (workbench, cx) = window(&folder, "islands", cx);
    assert!(shown(cx, "run-widget-configuration").is_some());
    assert_eq!(buttons(cx), [false, true, true, true]);
    let menu = workbench.update(cx, |workbench, _| workbench.run_configuration_menu());
    assert_eq!(titles(&menu), [("Edit Scheme…".to_owned(), false), ("Edit Configurations...".to_owned(), false)]);
    let (widget, search) = (shown(cx, "run-widget").unwrap(), shown(cx, "islands-search").unwrap());
    assert!(widget.right() < search.left(), "the widget is before the search icon");

    set(&workbench, "rscode.runWidget.enabled", json!(false), cx);
    assert_eq!(shown(cx, "run-widget"), None);
    set(&workbench, "rscode.runWidget.enabled", json!(true), cx);
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(shown(cx, "run-widget"), None);
}

#[gpui::test]
fn the_menu_selects_a_configuration_without_starting_it(cx: &mut TestAppContext) {
    let (_folder, workbench, cx) = configured("run-select", cx);
    let selected = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.selected_launch().1);
    assert_eq!(selected(cx).as_deref(), Some("Server"));
    let menu = workbench.update(cx, |workbench, _| workbench.run_configuration_menu());
    let expected = [("Server", true), ("Worker", false), ("-", false), ("Edit Scheme…", false), ("Edit Configurations...", false)].map(|(title, checked)| (title.to_owned(), checked));
    assert_eq!(titles(&menu), expected, "hidden ones stay out");
    let MenuAction::Command { id, .. } = &menu[1] else { panic!("a configuration") };
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(id, Vec::new(), window, cx)));
    cx.run_until_parked();
    assert_eq!(selected(cx).as_deref(), Some("Worker"));
    assert!(workbench.read_with(cx, |workbench, _| workbench.debug.sessions.is_empty()));
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.workspace_storage.lock().unwrap().get("debug.selectedconfigname").map(str::to_owned)).as_deref(), Some("Worker"), "the view's own selection");
    click("run-widget-configuration", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.context_menu.is_some()));
}

#[gpui::test]
fn a_running_session_turns_its_own_button_into_restart(cx: &mut TestAppContext) {
    let (_folder, workbench, cx) = configured("run-session", cx);
    let running = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.is_project_running(true), workbench.is_project_running(false)));
    assert_eq!(running(cx), (false, false));
    assert_eq!(buttons(cx), [false, true, true, true]);
    workbench.update(cx, |workbench, cx| {
        workbench.debug.sessions.push(Session::new("s".into(), 1, json!({ "name": "Server", "type": "node", "request": "launch" }), json!({}), None, json!({})));
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(buttons(cx), [false, true, true, true]);
    assert_eq!(running(cx), (false, true), "Debug is Restart, Run stays");
    workbench.update(cx, |workbench, cx| {
        workbench.debug.sessions.clear();
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(buttons(cx), [false, true, true, true]);
}
