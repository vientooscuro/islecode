//! The Islands toolbar follows the editor group, including an inactive split.
use super::*;
use gpui::{Bounds, Pixels, px, size};

fn table() -> Value {
    let mut page = project(7, "First", Value::Null);
    page["result"]["attributes"] = json!({
        "type":"table","title":"Records and pending customer requests for the current reporting period",
        "show_argument_button":true,
        "buttons":[
            {"display":"desktop","caption":"Archive","ref":{"name":"archive"}},
            {"display":"desktop","caption":"History","ref":{"name":"history"}},
            {"caption":"Reports","ref":{"name":"reports"}}
        ]
    });
    page["info"]["arguments"] = json!([{"name":"q","argType":{"type":"string"},"optional":true}]);
    page
}

#[track_caller]
fn bounds(cx: &mut VisualTestContext, selector: &'static str) -> Bounds<Pixels> {
    cx.debug_bounds(selector).unwrap_or_else(|| panic!("Missing {selector}"))
}

#[track_caller]
fn separate(cx: &mut VisualTestContext, names: &[&'static str]) {
    let group = bounds(cx, "ozma-body");
    for (i, name) in names.iter().enumerate() {
        let control = bounds(cx, name);
        assert!(
            control.left() >= group.left() && control.right() <= group.right(),
            "{name} outside {group:?} at {control:?}"
        );
        for other in &names[..i] {
            assert!(!control.intersects(&bounds(cx, other)), "{name} overlaps {other}");
        }
    }
}

#[gpui::test]
fn table_uses_one_row_and_clears_a_server_search_without_matches(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1420.), px(750.)));
    let mut page = table();
    let mut find = open(&wb, cx, page.clone());
    let y = bounds(cx, "ozma-reload").center().y;
    for name in [
        "ozma-input",
        "ozma-filters",
        "ozma-columns",
        "ozma-new",
        "ozma-panel-0",
        "ozma-actions",
        "ozma-more",
    ] {
        let area = bounds(cx, name);
        assert!((area.center().y - y).abs() < px(3.), "{name} at {area:?} expected y={y:?}");
    }
    assert!(bounds(cx, "ozma-column-0").top() - bounds(cx, "ozma-body").top() <= px(58.));
    assert!(cx.debug_bounds("ozma-add-bottom").is_none());
    type_in(cx, "ozma-input", "missing");
    assert_eq!(sent(&mut find)["search"], "missing");
    page["result"]["rows"] = json!([]);
    let mut clear = load(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-no-matches").is_some());
    click(cx, "ozma-clear-search");
    let op = sent(&mut clear);
    assert_eq!(op["type"], "load");
    assert_eq!(op["offset"], 0);
    assert!(op.get("search").is_none());
}

#[gpui::test]
fn a_split_keeps_search_actions_and_dirty_controls_inside_the_group(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(992.), px(700.)));
    let mut pending = open(&wb, cx, table());
    wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("workbench.action.splitEditorRight", vec![], w, cx);
        wb.execute_command("workbench.action.focusFirstEditorGroup", vec![], w, cx);
    });
    cx.run_until_parked();
    assert!(bounds(cx, "ozma-body").size.width < px(500.));
    assert!(bounds(cx, "ozma-title").size.width >= px(72.));
    assert!(bounds(cx, "ozma-input").size.width >= px(104.));
    assert!(bounds(cx, "ozma-input").top() >= bounds(cx, "ozma-title").bottom());
    separate(
        cx,
        &[
            "ozma-title",
            "ozma-input",
            "ozma-reload",
            "ozma-filters",
            "ozma-columns",
            "ozma-new",
            "ozma-actions",
            "ozma-more",
        ],
    );
    click(cx, "ozma-actions");
    wb.read_with(cx, |wb, _| assert_eq!(wb.context_menu.as_ref().unwrap().levels[0].actions.len(), 3));
    cx.simulate_keystrokes("escape");
    type_in(cx, "ozma-value-0-0", "Changed");
    click(cx, "ozma-check-0");
    separate(
        cx,
        &[
            "ozma-input",
            "ozma-save",
            "ozma-discard",
            "ozma-unselect",
            "ozma-remove-selected",
            "ozma-actions",
        ],
    );
    click(cx, "ozma-unselect");
    click(cx, "ozma-discard");
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn editing_a_form_keeps_the_field_stationary_and_exposes_save(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1250.), px(700.)));
    let mut pending = open(&wb, cx, project(7, "First", Value::Null));
    let top = bounds(cx, "ozma-value-0-0").top();
    type_in(cx, "ozma-value-0-0", "Edited");
    assert_eq!(bounds(cx, "ozma-value-0-0").top(), top);
    separate(cx, &["ozma-title", "ozma-save", "ozma-discard", "ozma-more"]);
    click(cx, "ozma-save");
    assert_eq!(sent(&mut pending)["operations"][0]["fields"]["title"], "Edited");
}

#[gpui::test]
fn loading_empty_and_revoked_forms_do_not_offer_unauthorized_creation(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm","title":"Projects"}));
    assert!(cx.debug_bounds("ozma-loading").is_some());
    let mut empty = project(7, "First", Value::Null);
    empty["permissions"]["crm.deals"]["access"]["insert"] = false.into();
    empty["result"]["rows"] = json!([]);
    let mut retry = load(&wb, cx, empty);
    assert!(cx.debug_bounds("ozma-empty").is_some());
    assert!(cx.debug_bounds("ozma-new").is_none());
    wb.update(cx, |wb, cx| {
        wb.ozma.as_mut().unwrap().invalidate(&json!({"generation":2,"reason":"access"}), cx);
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-unavailable").is_some());
    assert!(cx.debug_bounds("ozma-new").is_none());
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry)["type"], "load");
    let mut page = table();
    page["result"]["rows"] = json!([]);
    let _pending = load(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-column-0").is_some());
    assert!(cx.debug_bounds("ozma-new").is_some());
    let pane = bounds(cx, "ozma-body");
    let message = bounds(cx, "ozma-empty");
    assert!((message.center().x - pane.center().x).abs() < px(2.), "{message:?} in {pane:?}");
}

#[gpui::test]
fn a_crowded_form_keeps_filters_and_subscription_visible_beside_long_commands(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1280.), px(720.)));
    let mut page = project(7, "First", Value::Null);
    page["info"]["arguments"] = json!([
        {"name":"mode","argType":{"type":"enum","values":["full","brief","links"]},"defaultValue":"full"},
        {"name":"q","argType":{"type":"string"},"optional":true}
    ]);
    let commands = json!([
        {"display":"desktop","caption":"Open the current project in a new view","ref":{"name":"open"}},
        {"display":"desktop","caption":"Add this entry to a collection","ref":{"name":"add"}},
        {"display":"desktop","caption":"Show the complete history","ref":{"name":"history"}}
    ]);
    page["result"]["attributes"] = json!({
        "type":"form", "title":"Customer requests for the previous reporting period",
        "show_argument_button":true, "form_mode_argument":"mode", "form_modes":[
            {"value":"full","caption":"Full"},
            {"value":"brief","caption":"Summary of outstanding issues"},
            {"value":"links","caption":"Projects and related entries"}
        ], "buttons":commands
    });
    page["result"]["rows"][0]["attributes"] = json!({"buttons":commands});
    reply(
        &wb,
        cx,
        json!({"session":"related","open":true,"schema":"crm","routingKey":"01234567-89ab-4cde-8fab-000000000002"}),
    );
    let _pending = reply(
        &wb,
        cx,
        json!({"session":"related","view":page,"pageToken":"01234567-89ab-4cde-8fab-000000000001"}),
    );
    reply(&wb, cx, json!({"session":"related","realtime":{"online":false,"pages":[]}}));
    wb.update(cx, |wb, cx| {
        wb.ozma.as_mut().unwrap().invalidate(&json!({"generation":2,"reason":"schema"}), cx);
        cx.notify();
    });
    cx.run_until_parked();
    let title = bounds(cx, "ozma-title");
    assert!(title.size.width >= px(90.), "{title:?}");
    assert!(cx.debug_bounds("ozma-stale").is_some());
    separate(
        cx,
        &[
            "ozma-title",
            "ozma-reload",
            "ozma-realtime",
            "ozma-filters",
            "ozma-new",
            "ozma-actions",
            "ozma-row-actions-0",
            "ozma-delete-0",
            "ozma-more",
        ],
    );
    click(cx, "ozma-filters");
    assert!(cx.debug_bounds("ozma-argument-q").is_some());
}

#[gpui::test]
fn a_failed_search_retries_its_draft_over_an_infinite_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let Outcome::Pending(mut search) = reply(&wb, cx, infinite_rows(1..=50, 50, Some("tail"), None)) else {
        panic!()
    };
    type_in(cx, "ozma-input", "unmatched");
    let request = sent(&mut search);
    assert_eq!(request["search"], "unmatched");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Request failed"})) else {
        panic!()
    };
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(cx.debug_bounds("ozma-load-more").is_none());
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry), request);
}
