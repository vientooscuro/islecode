use super::*;
use crate::host_sync::{HostMessage, HostSync};
use crate::testing::{Profile, TestResult};
use crate::workbench::islands::tests::{Folder, click, run, set, shown, window};
use crate::workbench::testing_service::Controller;
use crate::workspace_trust::{Startup, WorkspaceTrust};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

const TARGET: &str = "rscode.xcode.tests\0AppTests";
const OUTER: &str = "rscode.xcode.tests\0AppTests\0Outer";
const SUITE: &str = "rscode.xcode.tests\0AppTests\0Outer\0Inner";
const FUNCTION: &str = "rscode.xcode.tests\0AppTests\0Outer\0Inner\0testSum()";
const ARG: &str = "rscode.xcode.tests\0AppTests\0Outer\0Inner\0testSum()\0testSum()#2";
const OTHER: &str = "rscode.xcode.tests\0AppTests\0Outer\0Inner\0testZero()";

fn navigator<'a>(
    folder: &Folder,
    cx: &'a mut TestAppContext,
) -> (
    Entity<Workbench>,
    &'a mut VisualTestContext,
    Receiver<HostMessage>,
) {
    let (wb, cx) = window(folder, "islands", cx);
    let (sender, host) = std::sync::mpsc::channel();
    wb.update(cx, |wb, cx| {
        wb.host = HostSync::new(sender);
        let mut storage = storage::Storage::in_memory();
        let startup = Startup { enabled: false, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage, user_data: std::path::Path::new("") };
        wb.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(storage::Storage::in_memory())), startup);
        wb.context_keys.insert("rscode.xcode.active".into(), json!(true));
        wb.context_keys.insert("rscode.xcode.testProject".into(), json!("Demo"));
        for id in [CONTROLLER, "other"] {
            wb.testing.controllers.insert(id.into(), Controller { label: id.into(), capabilities: CAPABILITY_REFRESH });
            for (profile, group) in [(7, GROUP_RUN), (9, GROUP_DEBUG)] {
                wb.testing.profiles.push(Profile::from_value(&json!({
                    "controllerId": id, "group": group, "profileId": profile, "label": "Profile", "isDefault": true
                })));
            }
        }
        let ops = [
            (CONTROLLER, "Xcode Tests", "root"),
            (TARGET, "AppTests", "target"),
            (OUTER, "Outer", "suite"),
            (SUITE, "Inner", "suite"),
            (FUNCTION, "testSum()", "test"),
            (ARG, "2", "argument"),
            (OTHER, "testZero()", "test"),
            ("other", "Other Provider", "root"),
            ("other\0case", "Other Test", "test"),
        ].map(|(id, label, tag)| {
            let mut item = json!({ "extId": id, "label": label, "tags": [format!("{CONTROLLER}\0{tag}")] });
            if id == FUNCTION || id == OTHER {
                item["uri"] = json!({ "scheme": "file", "path": folder.0.join("OzmaBot/api/auth.py") });
                let line = if id == FUNCTION { 1 } else { 3 };
                item["range"] = json!({ "startLineNumber": line, "endLineNumber": line, "startColumn": 1, "endColumn": 2 });
            }
            json!({ "op": 0, "item": { "expand": 0, "item": item } })
        });
        wb.testing.collection.apply(&ops);
        cx.notify();
    });
    run(&wb, TESTING_VIEW, cx);
    (wb, cx, host)
}

#[gpui::test]
fn xcode_test_navigator_counts_functions_and_opens_nested_rows(cx: &mut TestAppContext) {
    let folder = Folder::new("test-navigator-rows");
    let (wb, cx, _host) = navigator(&folder, cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.xcode_test_navigator());
        let tree = wb.xcode_projection();
        let rows: Vec<_> = tree
            .rows
            .iter()
            .map(|row| (row.id.as_str(), row.summary.count))
            .collect();
        assert_eq!(
            rows,
            [
                (CONTROLLER, 2),
                (TARGET, 2),
                (OUTER, 2),
                (SUITE, 2),
                (FUNCTION, 1),
                (OTHER, 1)
            ]
        );
        assert_eq!(
            wb.xcode_test_label(&wb.testing.collection.items[CONTROLLER]),
            "Demo"
        );
        assert!(Rc::ptr_eq(&tree, &wb.xcode_projection()));
    });
    assert!(shown(cx, "xcode-test-row-5").is_some());
    click("xcode-test-row-3", cx);
    assert!(shown(cx, "xcode-test-row-4").is_none());
    run(&wb, "list.expand", cx);
    run(&wb, "list.focusDown", cx);
    run(&wb, "list.expand", cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.testing_view.selected.as_deref(), Some(FUNCTION));
        assert_eq!(wb.xcode_projection().rows[5].id, ARG);
    });
    click("xcode-test-row-5", cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(
            wb.editors.active().unwrap().document().path,
            folder.0.join("OzmaBot/api/auth.py")
        );
    });
    run(&wb, SWITCH, cx);
    assert!(shown(cx, "xcode-test-row-0").is_none());
    run(&wb, SWITCH, cx);
    assert!(shown(cx, "xcode-test-row-0").is_some());
    set(&wb, "rscode.design", json!("classic"), cx);
    wb.read_with(cx, |wb, _| assert!(!wb.xcode_test_navigator()));
}

#[gpui::test]
fn xcode_test_navigator_scopes_runs_and_refresh_cancellation(cx: &mut TestAppContext) {
    let folder = Folder::new("test-navigator-actions");
    let (wb, cx, host) = navigator(&folder, cx);
    click("xcode-test-row-3", cx);
    click("xcode-test-run-3", cx);
    let request = host
        .try_iter()
        .find(|message| message.method == "$runControllerTests")
        .unwrap();
    assert_eq!(request.args[0][0]["testIds"], json!([SUITE]));
    assert_eq!(request.args[0][0]["controllerId"], CONTROLLER);
    assert_eq!(request.args[0][0]["profileId"], 7);
    let run_id = request.args[0][0]["runId"].clone();
    wb.update_in(cx, |wb, window, cx| {
        for (id, targets) in [
            ("newer", json!([{ "controllerId": CONTROLLER }])),
            ("foreign", json!([{ "controllerId": "other" }])),
            (
                "mixed",
                json!([{ "controllerId": "other" }, { "controllerId": CONTROLLER }]),
            ),
        ] {
            wb.testing
                .results
                .insert(0, TestResult::new(id.into(), json!({ "targets": targets })));
        }
        for id in [json!("foreign"), json!("mixed"), run_id.clone()] {
            drop(wb.execute_command(CANCEL, vec![id], window, cx));
        }
        wb.refresh_tests(&["other".into()], cx);
    });
    run(&wb, REFRESH, cx);
    let messages: Vec<_> = host.try_iter().collect();
    let cancels: Vec<_> = messages
        .iter()
        .filter(|m| m.method == "$cancelExtensionTestRun")
        .collect();
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0].args, vec![run_id, Value::Null]);
    let refreshes: Vec<_> = messages
        .iter()
        .filter(|m| m.method == "$refreshTests")
        .collect();
    assert_eq!(refreshes.len(), 2);
    assert_eq!(refreshes[1].args, vec![json!(CONTROLLER)]);
    wb.update_in(cx, |wb, window, cx| {
        let own = wb.xcode_refresh_id().unwrap();
        drop(wb.execute_command(CANCEL_REFRESH, vec![json!(own)], window, cx));
    });
    cx.run_until_parked();
    assert!(!refreshes[0].reply.as_ref().unwrap().is_canceled());
    assert!(refreshes[1].reply.as_ref().unwrap().is_canceled());
    request.reply.unwrap().send(Ok(json!([]))).unwrap();
}

#[gpui::test]
fn xcode_test_navigator_filters_debug_and_retries_a_failure_once(cx: &mut TestAppContext) {
    let folder = Folder::new("test-navigator-retry");
    let (wb, cx, host) = navigator(&folder, cx);
    wb.update(cx, |wb, cx| {
        let mut result = TestResult::new("previous".into(), json!({}));
        result.add_task(&json!({ "id": "task", "name": "Run", "ctrlId": CONTROLLER }));
        let items = &wb.testing.collection.items;
        result.add_chain(
            &[CONTROLLER, TARGET, OUTER, SUITE, FUNCTION, ARG].map(|id| items[id].item.clone()),
        );
        result.add_chain(&[items[SUITE].item.clone(), items[OTHER].item.clone()]);
        for id in [FUNCTION, ARG, OTHER] {
            result.update_state(id, "task", ResultState::Failed, None);
        }
        result.append_message(
            FUNCTION,
            "task",
            json!({ "type": 0, "message": "Expected 3" }),
        );
        result.mark_complete(1);
        wb.testing.results.insert(0, result);
        wb.testing_view.filter.state.set_text("testSum");
        wb.testing_view.invalidate_test_navigator();
        cx.notify();
    });
    cx.run_until_parked();
    click("xcode-test-error-4", cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.testing_peek.is_some());
        assert_eq!(wb.xcode_projection().rows[0].summary.count, 1);
    });
    run(&wb, RETRY, cx);
    run(&wb, DEBUG, cx);
    let runs: Vec<_> = host
        .try_iter()
        .filter(|m| m.method == "$runControllerTests")
        .collect();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].args[0][0]["testIds"], json!([FUNCTION]));
    assert_eq!(runs[1].args[0][0]["testIds"], json!([CONTROLLER]));
    assert_eq!(runs[1].args[0][0]["profileId"], 9);
    assert_eq!(runs[1].args[0][0]["excludeExtIds"], json!([OTHER]));
}

#[gpui::test]
fn xcode_test_navigator_retired_results_and_unbuilt_targets(cx: &mut TestAppContext) {
    let folder = Folder::new("test-navigator-retired");
    let (wb, cx, host) = navigator(&folder, cx);
    wb.update(cx, |wb, cx| {
        let mut run = TestResult::new("old-plan".into(), json!({}));
        run.add_task(&json!({ "id": "task", "name": "Run", "ctrlId": CONTROLLER }));
        let items = &wb.testing.collection.items;
        run.add_chain(
            &[CONTROLLER, TARGET, OUTER, SUITE, FUNCTION].map(|id| items[id].item.clone()),
        );
        run.update_state(FUNCTION, "task", ResultState::Failed, None);
        run.mark_complete(1);
        run.mark_retired(Some(&[TARGET.into()]));
        wb.testing.results.insert(0, run);
        cx.notify();
    });
    for term in ["@failed", "@executed"] {
        wb.update(cx, |wb, _| {
            wb.testing_view.filter.state.set_text(term);
            wb.testing_view.invalidate_test_navigator();
            assert!(wb.xcode_projection().rows.is_empty());
            assert!(
                wb.testing_include_exclude(GROUP_RUN, Some(&[CONTROLLER.into()]))
                    .0
                    .is_empty()
            );
        });
        run(&wb, RUN, cx);
        assert!(
            host.try_iter()
                .all(|message| message.method != "$runControllerTests")
        );
    }
    run(&wb, SWITCH, cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.testing_filtered_tests().unwrap().0.contains(FUNCTION));
    });
    wb.update(cx, |wb, _| {
        wb.testing_view.filter.state.set_text("");
        wb.testing
            .collection
            .apply(&[json!({ "op": 3, "itemId": OUTER })]);
    });
    run(&wb, SWITCH, cx);
    assert!(shown(cx, "xcode-test-row-1").is_some());
    click("xcode-test-discover", cx);
    let refresh = host
        .try_iter()
        .find(|message| message.method == "$refreshTests")
        .unwrap();
    assert_eq!(refresh.args, vec![json!(CONTROLLER)]);
}

#[gpui::test]
fn the_xcode_extension_hears_when_testing_shows_and_hides(cx: &mut TestAppContext) {
    let folder = Folder::new("test-navigator-visible");
    let (wb, cx, host) = navigator(&folder, cx);
    let told = || {
        host.try_iter()
            .filter(|message| message.method == "$executeContributedCommand" && message.args[0] == VISIBLE)
            .map(|message| message.args[1].clone())
            .collect::<Vec<_>>()
    };
    cx.run_until_parked();
    assert_eq!(told(), [json!(true)]);
    run(&wb, "workbench.view.explorer", cx);
    cx.run_until_parked();
    assert_eq!(told(), [json!(false)]);
    wb.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    assert!(told().is_empty());
}
