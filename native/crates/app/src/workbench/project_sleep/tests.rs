use std::time::Duration;

use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;

use super::HostSleep;
use crate::workbench::Workbench;
use crate::workbench::extension_host_restart::tests::{restart_silent_host, silent_host_window};
use crate::workbench::project_tabs::{TabTarget, open_workbench};

fn second_tab(first: &Entity<Workbench>, cx: &mut VisualTestContext) {
    let handle = cx.update(|window, _| window.window_handle().downcast::<Workbench>().unwrap());
    let (theme, app_root) = first.read_with(cx, |workbench, _| (workbench.theme.clone(), workbench.app_root.clone()));
    cx.cx.update(|cx| {
        open_workbench(Some(TabTarget { handle, index: None }), Default::default(), cx, |_, cx| {
            use gpui::AppContext as _;
            let sync = crate::host_sync::HostSync::new(std::sync::mpsc::channel().0);
            cx.new(|cx| Workbench::new(theme, app_root, None, crate::languages::Languages::new(&[]), crate::default_settings(), sync, cx))
        })
        .unwrap()
    });
    cx.run_until_parked();
}

fn minutes(count: u64, cx: &mut VisualTestContext) {
    cx.executor().advance_clock(Duration::from_secs(count * 60));
    cx.run_until_parked();
}

fn asleep(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> bool {
    workbench.read_with(cx, |workbench, _| matches!(workbench.host_sleep, HostSleep::Asleep(_)))
}

fn show(first: &Entity<Workbench>, cx: &mut VisualTestContext) {
    let id = first.entity_id();
    let root = cx.update(|window, _| window.root::<Workbench>().flatten().unwrap());
    root.update_in(cx, |workbench, window, cx| workbench.activate_project_tab(id, window, cx));
    cx.run_until_parked();
}

#[gpui::test]
fn a_background_tab_stops_its_host_and_starts_it_when_shown(cx: &mut TestAppContext) {
    let (first, cx, host_opened, dir) = silent_host_window(cx, "sleep");
    first.update(cx, |workbench, _| workbench.update_setting("rscode.projectTabs.suspendAfter", json!(5)));
    let _peer = restart_silent_host(&first, cx, &host_opened);
    first.update(cx, |workbench, _| workbench.host.started = true);
    second_tab(&first, cx);
    minutes(4, cx);
    assert!(!asleep(&first, cx), "not before the time is up");
    minutes(2, cx);
    assert!(asleep(&first, cx));
    assert!(host_opened.try_recv().is_err(), "nothing starts it in the background");

    show(&first, cx);
    host_opened.recv_timeout(Duration::from_secs(10)).expect("the shown tab starts a host");
    assert!(!asleep(&first, cx));
    let _ = std::fs::remove_dir_all(dir);
}

#[gpui::test]
fn a_tab_that_works_or_is_shown_in_time_keeps_its_host(cx: &mut TestAppContext) {
    let (first, cx, host_opened, dir) = silent_host_window(cx, "sleep-busy");
    first.update(cx, |workbench, _| workbench.update_setting("rscode.projectTabs.suspendAfter", json!(5)));
    let _peer = restart_silent_host(&first, cx, &host_opened);
    first.update(cx, |workbench, _| {
        workbench.host.started = true;
        workbench.context_keys.insert("rscode.xcode.building".into(), json!(true));
    });
    second_tab(&first, cx);
    minutes(10, cx);
    assert!(!asleep(&first, cx), "a build keeps the host");
    first.update(cx, |workbench, _| workbench.context_keys.remove("rscode.xcode.building"));
    show(&first, cx);
    minutes(10, cx);
    assert!(!asleep(&first, cx), "the shown tab never sleeps");
    assert!(host_opened.try_recv().is_err(), "and its host was not restarted");
    let _ = std::fs::remove_dir_all(dir);
}
