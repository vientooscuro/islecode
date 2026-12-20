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
