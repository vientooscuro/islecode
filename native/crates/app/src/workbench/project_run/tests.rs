#[cfg(target_os = "macos")]
use std::path::Path;
use std::sync::{Arc, Mutex};

use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};

use super::super::islands::tests::{Folder, click, run, set, shown, window, xcode_project};
use super::*;
use crate::debug::session::Session;

type Calls = Arc<Mutex<Vec<(String, Vec<Value>)>>>;

/// The commands of others, replaced by a record of their calls.
fn record(workbench: &Entity<Workbench>, ids: &[&'static str], cx: &mut VisualTestContext) -> Calls {
    let calls = Calls::default();
    workbench.update(cx, |workbench, _| {
        for id in ids.iter().copied() {
            let calls = calls.clone();
            workbench.commands.register(id, move |_, args, _, _| {
                calls.lock().unwrap().push((id.to_owned(), args));
                Outcome::done()
            });
        }
    });
    calls
}

fn taken(calls: &Calls) -> Vec<String> {
    std::mem::take(&mut *calls.lock().unwrap()).into_iter().map(|(id, _)| id).collect()
}

fn push_session(workbench: &Entity<Workbench>, id: &str, configuration: Value, unresolved: Value, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| {
        let mut session = Session::new(id.into(), 1, configuration, unresolved, None, json!({}));
        session.initialized = true;
        workbench.debug.sessions.push(session);
        workbench.debug.focus = workbench.debug.focus_target(Some(id), None);
        cx.notify();
    });
    cx.run_until_parked();
}

fn project(name: &str, files: &[(&str, &str)]) -> Folder {
    let folder = Folder::new(name);
    for (path, text) in files {
        let path = folder.0.join("OzmaBot").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    folder
}

fn scan(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| workbench.find_projects(cx));
    cx.run_until_parked();
}

const BUILDS: [&str; 3] = ["rscode.xcode.build", "workbench.action.tasks.build", "rscode.projects.build"];

#[gpui::test]
fn build_shows_in_a_project_with_a_build_and_only_builds(cx: &mut TestAppContext) {
    let folder = project("project-build", &[]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    assert!(shown(cx, BUILD).is_none(), "nothing to build");
    for id in [RUN, DEBUG, STOP] {
        assert!(shown(cx, id).is_some(), "{id}");
    }

    let marker = folder.0.join("OzmaBot/Cargo.toml");
    std::fs::write(&marker, "").unwrap();
    workbench.update(cx, |workbench, cx| workbench.project_markers_changed([marker.as_path()].into_iter(), cx));
    cx.run_until_parked();
    let calls = record(&workbench, &[&BUILDS[..], &["workbench.action.debug.run", "workbench.action.debug.start"]].concat(), cx);
    click(BUILD, cx);
    assert_eq!(taken(&calls), ["rscode.projects.build"]);
    assert!(workbench.read_with(cx, |workbench, _| workbench.debug.sessions.is_empty() && !workbench.debug.initializing));

    std::fs::remove_file(&marker).unwrap();
    workbench.update(cx, |workbench, cx| workbench.project_markers_changed([marker.as_path()].into_iter(), cx));
    cx.run_until_parked();
    assert!(shown(cx, BUILD).is_none());
}

#[gpui::test]
fn the_default_build_task_comes_before_the_found_project(cx: &mut TestAppContext) {
    let tasks = r#"{"version":"2.0.0","tasks":[{"label":"make","type":"shell","command":"make","group":{"kind":"build","isDefault":true}}]}"#;
    let folder = project("project-task", &[("Cargo.toml", ""), (".vscode/tasks.json", tasks)]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    let calls = record(&workbench, &BUILDS, cx);
    click(BUILD, cx);
    assert_eq!(taken(&calls), ["workbench.action.tasks.build"]);
}

#[gpui::test]
fn xcode_has_the_same_buttons_beside_its_scheme(cx: &mut TestAppContext) {
    let folder = project("project-xcode", &[("Makefile", "")]);
    let (workbench, cx) = xcode_project(&folder, cx);
    let bounds = ["xcode-destination", BUILD, RUN, DEBUG, STOP].map(|id| shown(cx, id).unwrap_or_else(|| panic!("{id} shows")));
    assert!(bounds.windows(2).all(|pair| pair[0].right() <= pair[1].left()), "{bounds:?}");
    let calls = record(&workbench, &BUILDS, cx);
    click(BUILD, cx);
    assert_eq!(taken(&calls), ["rscode.xcode.build"]);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.project_target(&[])), Target::Xcode);
}

#[gpui::test]
fn without_a_configuration_run_and_debug_take_the_found_project(cx: &mut TestAppContext) {
    let folder = project("project-target", &[("Cargo.toml", "")]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    let target = |args: &[Value], cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.project_target(args));
    assert_eq!(target(&[], cx), Target::Project);
    assert_eq!(target(&[json!({ "type": "rscode-xcode" })], cx), Target::Xcode);
}

#[gpui::test]
fn a_selected_configuration_comes_before_the_found_project(cx: &mut TestAppContext) {
    let launch = json!({ "configurations": [{ "name": "Server", "type": "node", "request": "launch" }] }).to_string();
    let folder = project("project-configured", &[("Cargo.toml", ""), (".vscode/launch.json", &launch)]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.project_target(&[])), Target::Configured);
    let calls = record(&workbench, &["workbench.action.debug.run", "workbench.action.debug.start", "workbench.action.debug.restart"], cx);
    click(RUN, cx);
    click(DEBUG, cx);
    assert_eq!(taken(&calls), ["workbench.action.debug.run", "workbench.action.debug.start"]);

    // In the same mode the session restarts as upstream's does.
    push_session(&workbench, "s", json!({ "name": "Server", "type": "node", "request": "launch", "noDebug": true }), json!({}), cx);
    click(RUN, cx);
    let restarts = std::mem::take(&mut *calls.lock().unwrap());
    assert_eq!(restarts, [("workbench.action.debug.restart".to_owned(), vec![json!({ "noDebug": true })])]);
}

#[gpui::test]
fn a_restart_waits_for_the_end_of_the_session_and_starts_again(cx: &mut TestAppContext) {
    use crate::workbench::variable_menu::tests::{respond, sent_request, stopped_session};

    let (workbench, cx, host) = stopped_session(cx, json!({}));
    workbench.update(cx, |workbench, _| {
        workbench.debug.sessions[0].unresolved_configuration = json!({ "type": PROJECT });
        workbench.project_run.found = Found { build: true, run: true };
    });
    let state = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.is_project_running(true), workbench.is_project_running(false), workbench.debug.initializing));
    assert_eq!(state(cx), (false, true, false));
    run(&workbench, RUN, cx);
    assert_eq!(state(cx), (true, true, false), "the new start waits");
    let disconnect = sent_request(&host, "disconnect");
    respond(&workbench, cx, &disconnect, true, json!({}));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.debug.sessions.iter_mut().for_each(|session| session.exited = true);
        drop(workbench.stop_session(None, false, false, window, cx));
    });
    cx.run_until_parked();
    assert_eq!(state(cx), (true, false, true), "Run took the place of Debug");

    // Stop reaches what prepares the launch.
    let calls = record(&workbench, &["rscode.projects.stop"], cx);
    run(&workbench, STOP, cx);
    assert_eq!(taken(&calls), ["rscode.projects.stop"]);
}

#[gpui::test]
fn stop_is_there_and_idle_until_something_runs(cx: &mut TestAppContext) {
    let folder = project("project-stop", &[("Cargo.toml", "")]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    let calls = record(&workbench, &["rscode.projects.stop", "rscode.projects.build", "workbench.action.debug.stop"], cx);
    click(STOP, cx);
    run(&workbench, STOP, cx);
    assert!(taken(&calls).is_empty());
    let building = |value: bool, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("_setContext", vec![json!(PROJECT_BUILDING), json!(value)], window, cx)));
        cx.run_until_parked();
    };
    building(true, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_building_project()));
    click(BUILD, cx);
    assert_eq!(taken(&calls), ["rscode.projects.build"], "the extension restarts its build");
    click(STOP, cx);
    assert_eq!(taken(&calls), ["rscode.projects.stop"]);
    building(false, cx);
    push_session(&workbench, "s", json!({ "name": "app", "type": "node", "request": "launch" }), json!({}), cx);
    click(STOP, cx);
    assert_eq!(taken(&calls), ["workbench.action.debug.stop"]);
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert!(shown(cx, STOP).is_none());
}

/// The defaults of a window: the registry's, then the workbench's own.
#[cfg(target_os = "macos")]
#[test]
fn ctrl_d_debugs_in_every_keymap_but_not_in_a_terminal_or_a_text_box() {
    use crate::keybindings::{Resolution, Resolver};

    let extensions = ["idea-keymap", "xcode"].map(|name| exthost::scan::scan_extension(&Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions")).join(name), true).unwrap());
    let mut defaults = crate::keybindings::default_keybindings_in(crate::keybindings::Os::Macintosh, &extensions);
    defaults.extend(keybindings());
    let resolver = Resolver::new(defaults, Vec::new());
    let press = |keymap: &str, keys: &[&str], key: &str| {
        let mut context = crate::contextkey::KeyContext::default();
        context.insert("config.rscode.keymap".into(), json!(keymap));
        context.insert("debuggersAvailable".into(), json!(true));
        context.extend(keys.iter().map(|key| ((*key).to_owned(), json!(true))));
        match resolver.resolve(&context, &[], parse_keybinding(key)[0]) {
            Resolution::KbFound { command, .. } => command,
            _ => String::new(),
        }
    };
    let editor = ["editorTextFocus", "editorFocus", "textInputFocus", "inputFocus"];
    for keymap in ["vscode", "idea"] {
        assert_eq!(press(keymap, &editor, "ctrl+d"), DEBUG, "{keymap}");
        assert_eq!(press(keymap, &[], "ctrl+d"), DEBUG, "{keymap}");
        assert_ne!(press(keymap, &["terminalFocus"], "ctrl+d"), DEBUG, "{keymap}");
        assert_ne!(press(keymap, &["textInputFocus", "inputFocus"], "ctrl+d"), DEBUG, "{keymap}");
    }
    assert_eq!(press("idea", &editor, "ctrl+r"), RUN);
    assert_ne!(press("vscode", &editor, "ctrl+r"), RUN);
}

#[gpui::test]
fn the_default_build_has_the_tasks_it_depends_on(cx: &mut TestAppContext) {
    let tasks = r#"{"version":"2.0.0","tasks":[
        {"label":"all","dependsOn":["client","server"],"group":{"kind":"build","isDefault":true}},
        {"label":"client","type":"shell","command":"c","dependsOn":"shared"},{"label":"server","type":"shell","command":"s"},
        {"label":"shared","type":"shell","command":"x","dependsOn":"all"},{"label":"other","type":"shell","command":"o"}]}"#;
    let folder = project("project-depends", &[(".vscode/tasks.json", tasks)]);
    let (workbench, cx) = window(&folder, "islands", cx);
    scan(&workbench, cx);
    let labels = workbench.update(cx, |workbench, _| {
        let all = workbench.configured_tasks();
        workbench.project_run.build_tasks.iter().map(|id| all.iter().find(|task| task.id == *id).unwrap().label.clone()).collect::<Vec<_>>()
    });
    assert_eq!(labels, ["all", "client", "server", "shared"]);
    assert!(shown(cx, BUILD).is_some());
}

#[gpui::test]
fn another_configuration_starts_beside_the_one_that_runs(cx: &mut TestAppContext) {
    let configuration = |name: &str| json!({ "name": name, "type": "node", "request": "launch" });
    let launch = json!({
        "configurations": [configuration("Server"), configuration("Worker")],
        "compounds": [{ "name": "Both", "configurations": ["Server", "Worker"] }]
    });
    let folder = project("project-other", &[(".vscode/launch.json", &launch.to_string())]);
    let (workbench, cx) = window(&folder, "islands", cx);
    let calls = record(&workbench, &["workbench.action.debug.start", "workbench.action.debug.restart"], cx);
    let select = |name: &str, cx: &mut VisualTestContext| {
        workbench.update(cx, |workbench, _| workbench.debug.selected = Some((Some(folder.0.join("OzmaBot")), name.to_owned())));
    };
    push_session(&workbench, "s", configuration("Server"), json!({}), cx);
    let running = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.is_project_running(false));
    select("Worker", cx);
    assert!(!running(cx), "Worker does not run");
    run(&workbench, DEBUG, cx);
    assert_eq!(taken(&calls), ["workbench.action.debug.start"]);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.debug.sessions.len()), 1, "Server stays");
    select("Both", cx);
    assert!(running(cx), "a member of the compound runs");
    select("Server", cx);
    run(&workbench, DEBUG, cx);
    assert_eq!(taken(&calls), ["workbench.action.debug.restart"]);
}

#[gpui::test]
fn a_session_that_got_through_after_stop_ends(cx: &mut TestAppContext) {
    let folder = project("project-late", &[(".vscode/launch.json", r#"{"configurations":[{"name":"Server","type":"node","request":"launch"}]}"#)]);
    let (workbench, cx) = window(&folder, "islands", cx);
    let (started, wait) = oneshot::channel();
    let wait = std::cell::RefCell::new(Some(wait));
    workbench.update(cx, |workbench, _| workbench.commands.register("workbench.action.debug.start", move |_, _, _, _| Outcome::Pending(wait.borrow_mut().take().unwrap())));
    run(&workbench, DEBUG, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_project_running(false) && workbench.can_stop_project()));
    run(&workbench, STOP, cx);
    push_session(&workbench, "late", json!({ "name": "Server", "type": "node", "request": "launch" }), json!({}), cx);
    workbench.update(cx, |workbench, _| workbench.debug.session_mut("late").unwrap().exited = true);
    started.send(Ok(json!(true))).unwrap();
    cx.run_until_parked();
    assert!(workbench.read_with(cx, |workbench, _| workbench.debug.sessions.is_empty() && !workbench.can_stop_project()));
}

#[gpui::test]
fn a_gone_extension_host_leaves_no_build_running(cx: &mut TestAppContext) {
    let folder = project("project-host", &[("Cargo.toml", "")]);
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.update_in(cx, |workbench, window, cx| {
        for key in [XCODE_BUILDING, PROJECT_BUILDING] {
            drop(workbench.execute_command("_setContext", vec![json!(key), json!(true)], window, cx));
        }
        assert!(workbench.is_building_project());
        workbench.project_host_disposed(window, cx);
        assert!(!workbench.is_building_project());
    });
}
