use std::sync::{Arc, Mutex};

use gpui::{TestAppContext, VisualTestContext, px, size};
use serde_json::{Value, json};

use super::super::islands::tests::{Folder, click, set, shown, xcode_project};
use super::*;

fn report() -> Value {
    json!({
        "id": 7, "scheme": "Example", "action": "Build", "phase": "Pre-planning",
        "completed": 1, "total": 2182,
    })
}

#[test]
fn build_progress_preserves_weighted_percent_and_exact_step_count() {
    let mut value = report();
    let build = Build::report(&value).unwrap();
    assert_eq!(build.status(), "Building · Pre-planning");
    assert_eq!(build.amount(), (Some(1. / 2182.), Some("1 / 2182".into())));
    value["percent"] = json!(40.5);
    assert_eq!(
        Build::report(&value).unwrap().amount(),
        (Some(0.405), Some("1 / 2182".into()))
    );
    value["completed"] = Value::Null;
    value["percent"] = json!(40);
    assert_eq!(
        Build::report(&value).unwrap().amount(),
        (Some(0.4), Some("40%".into()))
    );
    value["percent"] = Value::Null;
    value["phase"] = json!("Building");
    let build = Build::report(&value).unwrap();
    assert_eq!(build.status(), "Building");
    assert_eq!(build.amount(), (None, None));
}

#[test]
fn build_progress_last_maven_module_is_not_a_completed_build() {
    let value = report();
    let mut build = Build::report(&value).unwrap();
    build.module = true;
    build.counts = Some((3, 3));
    assert_eq!(build.amount(), (None, Some("Module 3 / 3".into())));
}

#[test]
fn build_progress_invalid_report_and_counts_never_invent_progress() {
    for (key, bad) in [
        ("id", json!(0)),
        ("id", json!(u64::MAX)),
        ("id", json!("7")),
        ("scheme", json!("\n")),
        ("scheme", json!("App\nBuild")),
        ("action", json!("unknown")),
    ] {
        let mut value = report();
        value[key] = bad;
        assert!(Build::report(&value).is_none());
    }
    let mut value = report();
    value["percent"] = json!(101);
    for total in [json!(0), json!(-5), json!(u64::MAX), json!("5")] {
        value["total"] = total;
        assert_eq!(Build::report(&value).unwrap().amount(), (None, None));
    }
    value["total"] = json!(1);
    value["completed"] = json!(2);
    assert_eq!(Build::report(&value).unwrap().amount(), (None, None));
    value["completed"] = json!(0);
    assert_eq!(
        Build::report(&value).unwrap().amount(),
        (Some(0.), Some("0 / 1".into()))
    );
}

#[gpui::test]
fn build_progress_title_fits_and_opens_only_the_current_report(cx: &mut TestAppContext) {
    let folder = Folder::new("build-progress");
    let (wb, cx) = xcode_project(&folder, cx);
    let opened = Arc::new(Mutex::new(Vec::new()));
    wb.update(cx, |wb, _| {
        let record = opened.clone();
        wb.commands
            .register("rscode.xcode.openReport", move |_, args, _, _| {
                record.lock().unwrap().push(args);
                crate::commands::Outcome::done()
            });
    });
    let publish = |value: Value, cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            drop(wb.execute_command("_setContext", vec![json!(KEY), value], window, cx));
        });
        cx.run_until_parked();
    };
    set(&wb, "workbench.reduceMotion", json!("on"), cx);
    cx.simulate_resize(size(px(1500.), px(900.)));
    assert!(shown(cx, BUTTON).is_none());
    let mut value = report();
    value["command"] = json!("workbench.action.closeWindow");
    publish(value.clone(), cx);
    let bar = shown(cx, "titlebar").unwrap();
    let button = shown(cx, BUTTON).unwrap();
    let caption = shown(cx, "build-progress-caption").unwrap();
    let ring = shown(cx, "build-progress-ring").unwrap();
    assert_eq!(ring.size, size(px(RING), px(RING)));
    assert_eq!(bar.center().y, ring.center().y);
    assert!(bar.top() <= caption.top() && caption.bottom() <= bar.bottom());
    assert!(shown(cx, "islands-project-add").unwrap().right() <= button.left());
    assert!(
        ring.right() < caption.left()
            && button.right() <= shown(cx, "xcode-scheme").unwrap().left()
    );

    value["id"] = json!(8);
    value["total"] = Value::Null;
    publish(value, cx);
    assert!(shown(cx, "build-progress-ring").is_none());
    assert!(shown(cx, "codicon-loading-spin").is_none());
    click(BUTTON, cx);
    assert_eq!(*opened.lock().unwrap(), [vec![json!(8)]]);

    publish(report(), cx);
    cx.simulate_resize(size(px(720.), px(600.)));
    cx.run_until_parked();
    // Below the picker breakpoint the controls have constant width. Leave
    // only enough space for the ring, without relying on platform font metrics.
    let gap = shown(cx, "xcode-scheme").unwrap().left()
        - shown(cx, "islands-project-add").unwrap().right();
    cx.simulate_resize(size(px(720. + 56.) - gap, px(600.)));
    cx.run_until_parked();
    assert!(shown(cx, "build-progress-caption").is_none());
    let button = shown(cx, BUTTON).unwrap();
    assert!(shown(cx, "islands-project-add").unwrap().right() <= button.left());
    assert!(button.right() <= shown(cx, "xcode-scheme").unwrap().left());
    click(BUTTON, cx);
    assert_eq!(*opened.lock().unwrap(), [vec![json!(8)], vec![json!(7)]]);

    publish(Value::Null, cx);
    assert!(shown(cx, BUTTON).is_none());
}

#[gpui::test]
fn build_progress_hover_follows_live_counts_and_leaves_with_the_button(cx: &mut TestAppContext) {
    let folder = Folder::new("build-progress-hover");
    let (wb, cx) = xcode_project(&folder, cx);
    cx.simulate_resize(size(px(1500.), px(900.)));
    let publish = |value: Value, cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            drop(wb.execute_command("_setContext", vec![json!(KEY), value], window, cx));
        });
        cx.run_until_parked();
    };
    let tooltip = |cx: &mut VisualTestContext| {
        wb.read_with(cx, |wb, _| wb.hovers.shown_text().map(str::to_owned))
    };
    set(&wb, "workbench.reduceMotion", json!("on"), cx);
    publish(report(), cx);
    let position = shown(cx, BUTTON).unwrap().center();
    cx.simulate_mouse_move(position, None, gpui::Modifiers::none());
    cx.run_until_parked();
    cx.executor().advance_clock(std::time::Duration::from_millis(1600));
    cx.run_until_parked();
    assert!(tooltip(cx).unwrap().contains("1 / 2182"));
    let mut next = report();
    next["phase"] = json!("Linking");
    next["completed"] = json!(2179);
    publish(next, cx);
    assert!(tooltip(cx).unwrap().contains("Linking 2179 / 2182"));
    wb.update_in(cx, |wb, window, cx| wb.show_last_hover(window, cx));
    cx.run_until_parked();
    let focused = |cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, _| wb.workbench_hover_focus.is_focused(window))
    };
    assert!(focused(cx));
    publish(Value::Null, cx);
    assert!(tooltip(cx).is_none());
    assert!(!focused(cx));
}

#[gpui::test]
fn build_progress_links_the_running_debugger_build_to_its_cancel_action(cx: &mut TestAppContext) {
    let folder = Folder::new("build-progress-debug");
    let (wb, cx) = super::super::islands::tests::window(&folder, "islands", cx);
    cx.simulate_resize(size(px(1500.), px(900.)));
    set(&wb, "workbench.reduceMotion", json!("on"), cx);
    let start = |id: u64, source: &str, title: &str, cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            let options = json!({
                "location": 15, "title": title, "cancellable": true,
                "source": {"label": "Compiler", "id": source},
            });
            drop(wb.start_progress(&[json!(id), options], window, cx));
        });
        cx.run_until_parked();
    };
    start(1, "example.language", "Building Index", cx);
    start(2, "islecode.isle-cpp-debug", "Locating LLDB", cx);
    assert!(shown(cx, BUTTON).is_none());

    start(3, "islecode.isle-rust-debug", "Building Rust (LLDB)", cx);
    let key = wb.read_with(cx, |wb, _| {
        let build = wb.current_build().unwrap();
        assert_eq!(build.name, "Rust");
        assert_eq!(build.amount(), (None, None));
        wb.notifications.model.items[0].key
    });
    start(4, "islecode.isle-jvm-debug", "Building Java and Kotlin (JVM)", cx);
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.report_progress(&[json!(4), json!({"increment": 30})], window, cx));
        drop(wb.report_progress(&[json!(4), json!({"increment": 10})], window, cx));
        let build = wb.current_build().unwrap();
        assert_eq!(build.name, "JVM");
        assert_eq!(build.amount(), (Some(0.4), Some("40%".into())));
        drop(wb.end_progress(&[json!(4)], window, cx));
        assert_eq!(wb.current_build().unwrap().name, "Rust");
    });
    cx.run_until_parked();
    click(BUTTON, cx);
    wb.update_in(cx, |wb, window, cx| {
        assert!(wb.notifications.center_visible);
        assert_eq!(wb.notifications.focused, Some(key));
        wb.run_notification_action(key, 0, window, cx);
    });
    cx.run_until_parked();
    assert!(shown(cx, BUTTON).is_none());

    // A new host may reuse a handle before the old toast's delay expires.
    start(5, "islecode.isle-cpp-debug", "Building C++ (LLDB)", cx);
    wb.update_in(cx, |wb, window, cx| {
        assert_eq!(wb.current_build().unwrap().name, "C++");
        wb.stop_extension_host(window, cx);
        assert!(wb.current_build().is_none());
    });
    start(4, "islecode.isle-csharp-debug", "Building C# (NetCoreDbg)", cx);
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.current_build().unwrap().name, "C#"));
}

#[gpui::test]
fn build_progress_classic_keeps_the_command_center_or_plain_title(cx: &mut TestAppContext) {
    let folder = Folder::new("build-progress-classic");
    let (wb, cx) = super::super::islands::tests::window(&folder, "classic", cx);
    if cfg!(target_os = "linux") {
        let window = cx.update(|window, _| window.window_handle());
        cx.simulate_window_decorations_change(
            window,
            gpui::Decorations::Client {
                tiling: gpui::Tiling::default(),
            },
        );
    }
    cx.simulate_resize(size(px(1440.), px(900.)));
    let extension = exthost::scan::scan_extension(
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../port/extensions/xcode"
        )),
        true,
    )
    .unwrap();
    wb.update_in(cx, |wb, window, cx| {
        wb.settings
            .lock()
            .unwrap()
            .set_registry(config::registry::Registry::with_extensions(&[(
                extension.id.as_str(),
                &*extension.description,
            )]));
        drop(wb.execute_command("_setContext", vec![json!(KEY), report()], window, cx));
    });
    cx.run_until_parked();
    assert!(
        shown(cx, BUTTON).is_none(),
        "an inactive Xcode project has no report"
    );
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.execute_command(
            "_setContext",
            vec![json!("rscode.xcode.active"), json!(true)],
            window,
            cx,
        ));
    });
    cx.run_until_parked();
    let bar = shown(cx, "titlebar").unwrap();
    let caption = shown(cx, "build-progress-caption").unwrap();
    assert!(bar.top() <= caption.top() && caption.bottom() <= bar.bottom());
    assert!(
        shown(cx, "command-center-label").unwrap().right() <= shown(cx, BUTTON).unwrap().left()
    );
    assert!(shown(cx, "xcode-scheme").is_none());

    set(&wb, "window.commandCenter", json!(false), cx);
    let title = shown(cx, "window-title").unwrap();
    let button = shown(cx, BUTTON).unwrap();
    assert!(title.contains(&button.center()) && title.right() > button.right());
    assert!(shown(cx, "build-progress-ring").is_some());
    assert!(shown(cx, "build-progress-caption").is_none());

    set(&wb, "rscode.xcode.titleBar", json!(false), cx);
    assert!(shown(cx, BUTTON).is_none());
    assert!(shown(cx, "window-title").is_some());
}
