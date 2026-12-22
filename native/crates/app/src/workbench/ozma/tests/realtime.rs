//! OzmaCRM e2e/realtime.spec.js, through the normal native command and its single reply.
use super::*;
use gpui::{Entity, EntityInputHandler, VisualTestContext};
use std::time::Duration;

type Request = oneshot::Receiver<Result<Value, Value>>;
const FIRST: &str = "01234567-89ab-4cde-8fab-000000000001";
const SECOND: &str = "01234567-89ab-4cde-8fab-000000000002";
const THIRD: &str = "01234567-89ab-4cde-8fab-000000000003";
const FOURTH: &str = "01234567-89ab-4cde-8fab-000000000004";

fn invoke(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
    let result = wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    cx.run_until_parked();
    result
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, session: &str) {
    wb.update_in(cx, |_, window, _| window.activate_window());
    cx.run_until_parked();
    let payload = json!({"open":true,"session":session,"routingKey":FOURTH,"schema":"crm","args":{"state":"open"}});
    assert!(matches!(invoke(wb, cx, payload), Outcome::Ready(Ok(_))));
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, payload: Value) -> Request {
    let Outcome::Pending(rx) = invoke(wb, cx, payload) else { panic!("lost the native command reply") };
    rx
}

fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("expected a refresh on the previous native reply").unwrap()
}

fn advance(cx: &mut VisualTestContext, millis: u64) {
    cx.executor().advance_clock(Duration::from_millis(millis));
    cx.run_until_parked();
}

fn event(wb: &Entity<Workbench>, cx: &mut VisualTestContext, token: &str, kind: &str) {
    let payload = json!({"session":"one","realtime":{"online":true,"pages":[{"token":token,"kind":kind}]}});
    assert!(matches!(invoke(wb, cx, payload), Outcome::Ready(Ok(Value::Null))));
}

fn table(rows: &[(i64, &str)]) -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["rows"] = Value::Array(rows.iter().map(|(id, value)| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":value},{"value":"new"},{}]})
    }).collect());
    page
}

#[gpui::test]
fn sparse_rows_move_atomically_preserving_selection_and_the_current_reply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let data = json!({"session":"one","view":table(&[(7,"one"),(8,"two"),(9,"old"),(10,"remove")]),"pageToken":FIRST});
    let mut pending = reply(&wb, cx, data);
    click(cx, "ozma-check-0");
    event(&wb, cx, THIRD, "reload");
    advance(cx, 400);
    assert!(pending.try_recv().unwrap().is_none());
    event(&wb, cx, FIRST, "patch");
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    let refresh = sent(&mut pending);
    assert_eq!(refresh["type"], "load");
    assert_eq!(refresh["args"], json!({"state":"open"}));
    assert_eq!(refresh["realtime"], FIRST);
    // This notification must not be interpreted as the in-flight page response.
    event(&wb, cx, FIRST, "patch");
    let mut next = reply(&wb, cx, json!({
        "session":"one","view":table(&[(9,"updated"),(11,"new")]),"pageToken":SECOND,"more":false,"pageSize":50,
        "rowPatch":{"base":FIRST,"length":4,"moves":[[1,0],[0,1]],"indices":[2,3]}
    }));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model.as_ref().unwrap();
        assert_eq!(model.rows.len(), 4);
        assert_eq!(view.route.query.loaded, 4);
        assert_eq!((0..4).map(|row| model.value(row, 0).as_str().unwrap()).collect::<Vec<_>>(), ["two", "one", "updated", "new"]);
        assert_eq!(view.grid.selected, indexmap::IndexSet::from([1]));
    });
    event(&wb, cx, FIRST, "reload");
    advance(cx, 2000);
    assert!(next.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_mut().unwrap().model.as_mut().unwrap();
        model.edit(1, 0, Some("after")).unwrap();
        assert_eq!(model.value(1, 0), "after");
        assert_eq!(model.operations()[0]["id"], 7);
    });
}

#[gpui::test]
fn hidden_drafts_composition_and_focus_defer_a_refresh_and_failure_keeps_it_retryable(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")]),"pageToken":FIRST}));
    open(&wb, cx, "two");
    let mut second = reply(&wb, cx, json!({"session":"two","view":table(&[(7,"other")]),"pageToken":SECOND}));
    event(&wb, cx, FIRST, "reload");
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    click(cx, "tab-name-0");
    click(cx, "ozma-input");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "京", Some(1..1), w, cx));
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.replace_text_in_range(None, "", w, cx));
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, window, cx| {
        window.focus(&wb.editor_focus, cx);
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(0, 0, Some("local")).unwrap();
        view.changed(cx);
    });
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| wb.discard_ozma(cx));
    advance(cx, 2000);
    assert_eq!(sent(&mut first)["realtime"], FIRST);
    let mut retry = reply(&wb, cx, json!({"session":"one","error":"Request failed"}));
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 0), "original"));
    advance(cx, 2000);
    assert_eq!(sent(&mut retry)["realtime"], FIRST);
    assert!(second.try_recv().unwrap().is_none());
}

#[gpui::test]
fn parent_without_ids_keeps_paused_and_live_children_independent_until_schema_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = json!({
        "info":{"columns":[{"name":"live","valueType":{"type":"json"}},{"name":"paused","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{"control":"user_view"},{"control":"user_view"}],
            "rows":[{"values":[{"value":{"ref":{"name":"live"},"args":{}}},{"value":{"ref":{"name":"paused"},"args":{}}}]}]}
    });
    open(&wb, cx, "one");
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["target"]["name"], "live");
    let mut live = reply(&wb, cx, json!({"session":"one","view":table(&[(1,"live0")]),"pageToken":SECOND}));
    assert_eq!(sent(&mut live)["target"]["name"], "paused");
    let mut paused = table(&[(2, "paused0")]);
    paused["result"]["attributes"]["realtime"] = false.into();
    let mut pending = reply(&wb, cx, json!({"session":"one","view":paused,"pageToken":THIRD}));
    event(&wb, cx, FIRST, "reload");
    event(&wb, cx, SECOND, "reload");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["scope"], 0);
    let mut next = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FOURTH}));
    advance(cx, 1000);
    assert_eq!(sent(&mut next)["realtime"], SECOND);
    let mut idle = reply(&wb, cx, json!({"session":"one","view":table(&[(1,"live1")]),"pageToken":FIRST}));
    advance(cx, 1500);
    assert!(idle.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(1).unwrap().value(0, 0), "live1");
        assert_eq!(view.model_at(2).unwrap().value(0, 0), "paused0");
    });
    event(&wb, cx, THIRD, "schema");
    advance(cx, 400);
    assert_eq!(sent(&mut idle)["autoPage"], true);
}

#[gpui::test]
fn search_entered_during_a_slow_refresh_takes_the_next_reply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"old")]),"pageToken":FIRST}));
    event(&wb, cx, FIRST, "reload");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    click(cx, "ozma-input");
    cx.simulate_input("north");
    cx.simulate_keystrokes("enter");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(8,"stale")]),"pageToken":SECOND}));
    advance(cx, 1000);
    let query = sent(&mut pending);
    assert_eq!(query["search"], "north");
    assert!(query.get("realtime").is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.filter, "north");
        assert_eq!(view.input.input.value, "north");
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "old");
    });
}

fn paired_children(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Request {
    let parent = json!({
        "info":{"columns":[{"name":"left","valueType":{"type":"json"}},{"name":"right","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form","block_sizes":[12]},"columnAttributes":[{"control":"user_view","caption":false},{"control":"user_view","caption":false}],
            "rows":[{"values":[{"value":{"ref":{"name":"left"},"args":{}}},{"value":{"ref":{"name":"right"},"args":{}}}]}]}
    });
    let mut root = reply(wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["scope"], 1);
    let mut left = reply(wb, cx, json!({"session":"one","view":table(&[(7,"north")]),"pageToken":SECOND}));
    assert_eq!(sent(&mut left)["scope"], 2);
    reply(wb, cx, json!({"session":"one","view":table(&[(9,"right")]),"pageToken":THIRD}))
}

#[gpui::test]
fn an_inactive_child_search_does_not_starve_a_sibling_subscription(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = paired_children(&wb, cx);
    click(cx, "ozma-child-1-input");
    cx.simulate_input("north");
    click(cx, "ozma-child-2-input");
    cx.simulate_keystrokes("escape");
    event(&wb, cx, THIRD, "patch");
    advance(cx, 1000);
    assert_eq!(sent(&mut pending)["realtime"], THIRD);
    let mut after = reply(&wb, cx, json!({"session":"one","view":table(&[(9,"updated")]),"pageToken":FOURTH}));
    advance(cx, 1000);
    assert!(after.try_recv().unwrap().is_none());
    click(cx, "ozma-child-1-input");
    advance(cx, 1000);
    let query = sent(&mut after);
    assert_eq!(query["scope"], 1);
    assert_eq!(query["search"], "north");
}

#[gpui::test]
fn an_explicit_move_beats_a_deleted_anonymous_parent_with_the_same_link(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let row = json!({"values":[{"value":{"ref":{"name":"items"},"args":{}}}]});
    let mut parent = json!({
        "info":{"columns":[{"name":"items","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{"control":"user_view"}],"rows":[row,row]}
    });
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["scope"], 1);
    let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"discard")]),"pageToken":SECOND}));
    wb.update(cx, |wb, _| wb.ozma.as_mut().unwrap().load_visible_row(0, 1));
    assert_eq!(sent(&mut first)["scope"], 2);
    let mut second = reply(&wb, cx, json!({"session":"one","view":table(&[(8,"retain")]),"pageToken":THIRD}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut second)["realtime"], FIRST);
    parent["result"]["rows"] = json!([]);
    let mut idle = reply(&wb, cx, json!({
        "session":"one","view":parent,"pageToken":FOURTH,
        "rowPatch":{"base":FIRST,"length":1,"moves":[[0,1]],"indices":[]}
    }));
    assert!(idle.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.model_at(1).is_none());
        assert_eq!(view.model_at(2).unwrap().value(0, 0), "retain");
    });
}

#[gpui::test]
fn an_invalid_internal_delta_retries_as_a_full_read_without_advancing_the_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"old")]),"pageToken":FIRST}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    let mut pending = reply(&wb, cx, json!({
        "session":"one","view":table(&[(8,"stale")]),"pageToken":SECOND,
        "rowPatch":{"base":THIRD,"length":1,"moves":[],"indices":[0]}
    }));
    advance(cx, 2000);
    let query = sent(&mut pending);
    assert_eq!(query["type"], "load");
    assert!(query.get("realtime").is_none());
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), "old"));
}

#[gpui::test]
fn unchanged_permissions_advance_only_the_page_token(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")]),"pageToken":FIRST}));
    click(cx, "ozma-check-0");
    let before = wb.update(cx, |wb, _| wb.ozma.as_ref().unwrap().revision);
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    let mut idle = reply(&wb, cx, json!({"session":"one","base":FIRST,"unchanged":true,"pageToken":SECOND}));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.revision, before);
        assert!(view.grid.selected.contains(&0));
        assert_eq!(view.model_at(0).unwrap().page_token.as_deref(), Some(SECOND));
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "original");
    });
    event(&wb, cx, FIRST, "patch");
    advance(cx, 2000);
    assert!(idle.try_recv().unwrap().is_none());
    event(&wb, cx, SECOND, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut idle)["realtime"], SECOND);
}

#[gpui::test]
fn cache_weight_back_after_one_hundred_live_patches(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut page = table(&[(7, "000")]);
    page["result"]["attributes"]["description"] = "x".repeat(128 * 1024).into();
    let mut token = FIRST.to_owned();
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":token}));
    let bytes = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().model_at(0).unwrap().snapshot_bytes());
    let start = bytes(cx);
    for i in 1..=100 {
        event(&wb, cx, &token, "patch");
        advance(cx, 280);
        assert_eq!(sent(&mut pending)["realtime"], token);
        let next = format!("01234567-89ab-4cde-8fab-{:012}", i + 1);
        page["result"]["rows"][0]["values"][0]["value"] = format!("{i:03}").into();
        pending = reply(
            &wb,
            cx,
            json!({
                "session":"one","view":page,"pageToken":next,
                "rowPatch":{"base":token,"length":1,"moves":[],"indices":[0]}
            }),
        );
        token = next;
    }
    let end = bytes(cx);
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"other"}}), None, w, cx));
    assert_eq!(sent(&mut pending)["target"]["name"], "other");
    let mut other = reply(&wb, cx, json!({"session":"one","view":table(&[(8,"other")])}));
    click(cx, "ozma-back");
    assert!(
        other.try_recv().unwrap().is_none(),
        "Back reloaded a page after identical-size patches: {start} -> {end} bytes"
    );
    assert_eq!(start, end);
    wb.read_with(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
        assert_eq!(model.value(0, 0), "100");
        assert_eq!(model.page_token, Some(token));
    });
}

fn measured(view: Value) -> Model {
    let mut model = Model::parse(&view).unwrap();
    model.measure_page(&mut json!({"view":view}));
    model.index_labels("crm", false);
    model
}

#[test]
fn cache_weight_follows_live_rows_through_append_move_replace_and_delete() {
    use super::super::realtime::Patch;
    let long = "x".repeat(64 * 1024);
    let page = |rows: &[(i64, &str)]| measured(table(rows));
    let mut model = page(&[(1, "a")]);
    let start = model.snapshot_bytes();
    model.append(page(&[(2, &long)]));
    assert!(model.snapshot_bytes() > start + long.len());
    assert_eq!(model.snapshot_bytes(), page(&[(1, "a"), (2, &long)]).snapshot_bytes());
    let large = model.snapshot_bytes();
    let reorder = Patch::parse(json!({"base":FIRST,"length":2,"moves":[[1,0],[0,1]],"indices":[]}), FIRST, 2, 2, 0).unwrap();
    model.apply_rows(page(&[]), &reorder);
    assert_eq!(model.snapshot_bytes(), large);
    let replace = Patch::parse(json!({"base":FIRST,"length":2,"moves":[],"indices":[0]}), FIRST, 2, 2, 1).unwrap();
    model.apply_rows(page(&[(2, "b")]), &replace);
    assert_eq!(model.snapshot_bytes(), page(&[(2, "b"), (1, "a")]).snapshot_bytes());
    model.apply_rows(page(&[(2, &long)]), &replace);
    assert_eq!(model.snapshot_bytes(), large);
    let remove = Patch::parse(json!({"base":FIRST,"length":1,"moves":[[0,1]],"indices":[]}), FIRST, 2, 2, 0).unwrap();
    model.apply_rows(page(&[]), &remove);
    assert_eq!(model.snapshot_bytes(), start);
}

#[test]
fn cache_weight_tracks_retained_translations_and_reference_names_only_once() {
    use super::super::realtime::Patch;
    let page = |strings: Value| {
        let mut data = table(&[(7, "a")]);
        data["userStrings"] = json!({"crm":strings});
        data["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        data["result"]["rows"][0]["values"][2] = json!({"value":[9]});
        measured(data)
    };
    let mut model = page(json!({"key":"a"}));
    let initial = model.snapshot_bytes();
    let long = "x".repeat(64 * 1024);
    model.next_labels(&[]).unwrap().apply(&mut model, &json!({"options":[{"id":9,"label":long}]}));
    let resolved = model.snapshot_bytes();
    assert!(resolved >= initial + long.len() * 2);
    let patch = Patch::parse(json!({"base":FIRST,"length":1,"moves":[],"indices":[0]}), FIRST, 1, 1, 1).unwrap();
    let update = |model: &mut Model, strings: Value| {
        let mut next = page(strings);
        next.reuse_labels(model);
        model.apply_rows(next, &patch);
        assert_eq!(model.rows[0][2].display, long);
        model.snapshot_bytes()
    };
    assert_eq!(update(&mut model, json!({"key":"a"})), resolved);
    let extended = update(&mut model, json!({"other":long}));
    assert!(extended >= resolved + long.len());
    assert_eq!(update(&mut model, json!({"key":"a"})), extended);
    assert!(update(&mut model, json!({"other":"b"})) < extended);
}

#[test]
fn cache_weight_refuses_unmeasured_or_private_deltas_even_after_removing_the_rows() {
    use super::super::realtime::Patch;
    let patch = Patch::parse(json!({"base":FIRST,"length":1,"moves":[],"indices":[0]}), FIRST, 1, 1, 1).unwrap();
    let remove = Patch::parse(json!({"base":FIRST,"length":0,"moves":[],"indices":[]}), FIRST, 1, 1, 0).unwrap();
    for mut flags in [Value::Null, json!({"restricted":true}), json!({"error":"failed"})] {
        let mut model = measured(table(&[(1, "visible")]));
        let view = table(&[(1, "delta")]);
        let mut delta = Model::parse(&view).unwrap();
        if !flags.is_null() {
            flags["view"] = view;
            delta.measure_page(&mut flags);
        }
        model.apply_rows(delta, &patch);
        model.apply_rows(measured(table(&[])), &remove);
        assert_eq!(model.snapshot_bytes(), usize::MAX);
    }
    // A missing projection charge must not borrow the cost of a different row.
    let mut inconsistent = measured(table(&[(1, "a"), (2, "b")]));
    inconsistent.adjust_row(0, inconsistent.cache_rows[0] + 1, 0);
    assert_eq!(inconsistent.snapshot_bytes(), usize::MAX);
}

#[test]
fn cache_weight_includes_clean_picker_labels_and_releases_replacements() {
    let mut model = measured(table(&[(1, "a")]));
    let original = model.snapshot_bytes();
    model.set_label(0, 0, "x".repeat(32768));
    assert!(!model.dirty());
    let expanded = model.snapshot_bytes();
    assert!(expanded >= original + 32768);
    model.set_label(0, 0, "y".repeat(32768));
    assert_eq!(model.snapshot_bytes(), expanded);
    model.set_label(0, 0, "short".into());
    assert!(model.snapshot_bytes() < expanded);
    model.patch(vec![(0, 0, "a".into())]).unwrap();
    assert_eq!(model.snapshot_bytes(), original);
}

fn picker_table(rows: &[(i64, i64, &str)]) -> Value {
    let mut view = table(&[]);
    let kind = json!({"type":"reference","entity":{"schema":"crm","name":"people"}});
    view["info"]["domains"]["1"]["caption"]["field"]["fieldType"] = kind.clone();
    view["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = kind;
    view["result"]["rows"] = Value::Array(rows.iter().map(|&(record, id, pun)| json!({
        "mainId":record,"domainId":1,"entityIds":{"1":{"id":record}},
        "values":[{"value":id,"pun":pun},{"value":"new"},{}]
    })).collect());
    view
}

fn picker_rows(rows: &[(i64, i64, &str)]) -> Model {
    measured(picker_table(rows))
}

#[test]
fn cache_picker_label_yields_to_the_live_reference_and_leaves_with_access() {
    use super::super::realtime::Patch;
    let mut model = picker_rows(&[(1, 5, "Old")]);
    let replace = Patch::parse(json!({"base":FIRST,"length":1,"moves":[],"indices":[0]}), FIRST, 1, 1, 1).unwrap();
    model.set_label(0, 0, "Picked".into());
    assert_eq!(model.inspection_text(0, 0).as_deref(), Some("Picked"));
    model.apply_rows(picker_rows(&[(1, 8, "Fresh")]), &replace);
    assert_eq!(model.inspection_text(0, 0).as_deref(), Some("Fresh"));
    model.set_label(0, 0, "Picked again".into());
    let mut restricted = picker_rows(&[(1, 8, "")]);
    restricted.rows[0][0].select_allowed = false;
    let bytes = restricted.snapshot_bytes();
    model.apply_rows(restricted, &replace);
    assert_eq!(model.snapshot_bytes(), bytes);
}

#[test]
fn cache_picker_label_follows_surviving_aliases_but_not_a_reused_record_id() {
    use super::super::realtime::Patch;
    let mut model = picker_rows(&[(1, 5, "Old"), (1, 5, "Old")]);
    model.set_label(0, 0, "Picked".into());
    let replace = Patch::parse(json!({"base":FIRST,"length":2,"moves":[],"indices":[0]}), FIRST, 2, 2, 1).unwrap();
    model.apply_rows(picker_rows(&[(2, 7, "Other")]), &replace);
    assert_eq!(model.inspection_text(1, 0).as_deref(), Some("Picked"));
    let reorder = Patch::parse(json!({"base":FIRST,"length":2,"moves":[[0,1],[1,0]],"indices":[]}), FIRST, 2, 2, 0).unwrap();
    model.apply_rows(picker_rows(&[]), &reorder);
    assert_eq!(model.inspection_text(0, 0).as_deref(), Some("Picked"));
    let reuse = Patch::parse(json!({"base":FIRST,"length":2,"moves":[[0,1]],"indices":[1]}), FIRST, 2, 2, 1).unwrap();
    model.apply_rows(picker_rows(&[(1, 5, "Renamed")]), &reuse);
    assert_eq!(model.inspection_text(1, 0).as_deref(), Some("Renamed"));
    assert_eq!(model.snapshot_bytes(), picker_rows(&[(2, 7, "Other"), (1, 5, "Renamed")]).snapshot_bytes());
}

#[test]
fn cache_weight_releases_pending_lookups_and_retains_new_ancestors() {
    use super::super::realtime::Patch;
    let page = |ids: &[i64], parents: bool| {
        let mut data = table(&ids.iter().map(|&id| (id, "item")).collect::<Vec<_>>());
        data["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        for (i, id) in ids.iter().enumerate() {
            data["result"]["rows"][i]["values"][2] = json!({"value":[9,id]});
        }
        if parents {
            data["permissions"]["crm.items"] = json!({"parents":[{"schema":"crm","name":"x".repeat(4096)}]});
        }
        measured(data)
    };
    let mut model = page(&[1, 2], false);
    let before = model.snapshot_bytes();
    let replace = Patch::parse(json!({"base":FIRST,"length":2,"moves":[],"indices":[0]}), FIRST, 2, 2, 1).unwrap();
    for _ in 0..5 {
        model.apply_rows(page(&[1], false), &replace);
        assert_eq!(model.snapshot_bytes(), before);
    }
    let drop_first = Patch::parse(json!({"base":FIRST,"length":1,"moves":[[0,1]],"indices":[]}), FIRST, 2, 2, 0).unwrap();
    model.apply_rows(page(&[], false), &drop_first);
    assert_eq!(model.snapshot_bytes(), page(&[2], false).snapshot_bytes());
    let empty = page(&[], false).snapshot_bytes();
    let drop_all = Patch::parse(json!({"base":FIRST,"length":0,"moves":[],"indices":[]}), FIRST, 1, 1, 0).unwrap();
    model.apply_rows(page(&[], false), &drop_all);
    assert_eq!(model.snapshot_bytes(), empty);
    model.append(page(&[], true));
    let added = model.snapshot_bytes();
    assert!(added > empty + 4096);
    model.append(page(&[], true));
    assert_eq!(model.snapshot_bytes(), added);
}

#[gpui::test]
fn cache_weight_budget_includes_retained_reference_data(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut page = table(&[(7, "item")]);
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    page["result"]["rows"][0]["values"][2] = json!({"value":[9]});
    let mut names = reply(&wb, cx, json!({"session":"one","view":page}));
    assert_eq!(sent(&mut names)["type"], "options");
    let _pending = reply(&wb, cx, json!({"session":"one","options":[{"id":9,"label":"Alice"}]}));
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        let budget = 24 * 1024 * 1024;
        let model = view.model_at_mut(0).unwrap();
        let reference = model.reference_bytes();
        assert!(reference > 0);
        model.cache_bytes = budget - reference + 1;
        assert!(view.cache_page(cx).is_none());
        view.model_at_mut(0).unwrap().cache_bytes -= 1;
        let key = view.cache_page(cx).expect("a page at the budget fits");
        assert!(view.restore_cached(Some(key), cx));
    });
}

#[gpui::test]
fn cached_back_preserves_the_grid_until_a_change_to_the_previous_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut page = table(&(1..=25).map(|i| (i, "north")).collect::<Vec<_>>());
    page["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":25}});
    let mut initial = reply(&wb, cx, json!({"session":"one","view":page,"pageSize":25}));
    click(cx, "ozma-input");
    cx.simulate_input("north");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut initial)["search"], "north");
    let mut parent = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST,"cursor":"first"}));
    invoke(&wb, cx, json!({"session":"one","realtime":{"online":true}}));
    click(cx, "ozma-check-0");
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to_reveal_item(24);
        cx.notify();
    });
    cx.run_until_parked();
    let visit = |cx: &mut VisualTestContext, pending: &mut Request, token: &str| {
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"other"}}), None, w, cx));
        assert_eq!(sent(pending)["target"]["name"], "other");
        reply(&wb, cx, json!({"session":"one","view":table(&[(7,"other")]),"pageToken":token}))
    };
    let mut other = visit(cx, &mut parent, SECOND);
    click(cx, "ozma-back");
    assert!(other.try_recv().unwrap().is_none(), "clean Back should keep the reply idle");
    let check = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "north");
        assert_eq!(view.input.input.value, "north");
        assert!(view.grid.selected.contains(&0));
        assert!(view.grid.list.logical_scroll_top().item_ix > 0);
    });
    check(cx);
    click(cx, "ozma-reload");
    let refresh = sent(&mut other);
    assert_eq!(refresh["search"], "north");
    assert_eq!(refresh["limit"], 25);
    assert!(refresh.get("cursor").is_none() && refresh.get("realtime").is_none());
    let mut retry = reply(&wb, cx, json!({"session":"one","error":"Temporarily unavailable"}));
    check(cx);
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut retry)["type"], "load");
    let mut refreshed = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":THIRD,"cursor":"fresh"}));
    check(cx);
    let mut next = visit(cx, &mut refreshed, FOURTH);
    event(&wb, cx, THIRD, "reload");
    advance(cx, 500);
    assert!(next.try_recv().unwrap().is_none(), "the other page did not change");
    click(cx, "ozma-back");
    let read = sent(&mut next);
    assert_eq!(read["search"], "north");
    assert!(read.get("cursor").is_none() && read.get("target").is_none());
}

#[gpui::test]
fn cached_back_invalidation_spares_drafts_and_access_loss_blocks_late_rows(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut draft = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")])}));
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(0, 0, Some("local")).unwrap();
        view.changed(cx);
    });
    open(&wb, cx, "two");
    let mut clean = reply(&wb, cx, json!({"session":"two","view":table(&[(8,"current")])}));
    let invalidate = |cx: &mut VisualTestContext, session: &str, generation: u64, reason: &str| {
        let event = json!({"session":session,"invalidate":{"generation":generation,"reason":reason}});
        assert!(matches!(invoke(&wb, cx, event), Outcome::Ready(Ok(Value::Null))));
    };
    invalidate(cx, "one", 1, "write");
    let first = wb.read_with(cx, |wb, _| wb.ozma.session("one").unwrap());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.get(first).unwrap();
        assert!(view.visible() && view.dirty());
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "local");
    });
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut clean)["type"], "load");
    for session in ["one", "two"] {
        invalidate(cx, session, 2, "access");
    }
    let protected = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| {
        assert!(wb.ozma.get(first).unwrap().dirty());
        assert!(wb.ozma.iter().all(|v| !v.visible() || v.model.is_none()), "revoked data was visible");
    });
    protected(cx);
    assert!(draft.try_recv().unwrap().is_none());
    let _late = invoke(&wb, cx, json!({"session":"two","generation":1,"view":table(&[(8,"stale")])}));
    protected(cx);
}

#[gpui::test]
fn tab_history_drops_evicted_watches_during_editing_and_after_options(cx: &mut gpui::TestAppContext) {
    for options in [false, true] {
        let (wb, cx) = fixture(cx);
        let (sender, messages) = std::sync::mpsc::channel::<crate::host_sync::HostMessage>();
        wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
        let last_watch = || messages.try_iter()
            .filter(|msg| msg.args.first().and_then(Value::as_str) == Some("_isle.ozma.watch"))
            .map(|msg| msg.args[2].clone()).last();
        open(&wb, cx, "one");
        let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"Parent")]),"pageToken":FIRST}));
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"name":"other"}), None, w, cx));
        assert_eq!(sent(&mut first)["target"]["name"], "other");
        let other = if options { reference_draft() } else { table(&[(8,"Other")]) };
        let mut next = reply(&wb, cx, json!({"session":"one","view":other,"pageToken":SECOND}));
        let active = last_watch().unwrap();
        let watched = active.as_array().unwrap();
        assert!(watched.contains(&json!(FIRST)) && watched.contains(&json!(SECOND)));
        if options {
            click(cx, "ozma-new");
            click(cx, "ozma-value-0-2");
            assert_eq!(sent(&mut next)["type"], "options");
            advance(cx, 61_000);
            next = reply(&wb, cx, json!({"session":"one","options":[]}));
        } else {
            click(cx, "ozma-value-0-0");
            cx.simulate_input("draft");
            event(&wb, cx, FIRST, "reload");
        }
        assert_eq!(last_watch(), Some(json!([SECOND])));
        assert!(next.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn patch_moves_anonymous_group_anchors_only_while_the_original_row_survives(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let page = |rows: &[(i64, i64)]| json!({
        "info":{"columns":[{"name":"group","valueType":{"type":"int"}},{"name":"total","valueType":{"type":"int"}}]},
        "result":{"attributes":{"type":"table"},"columnAttributes":[{},{}],
            "rows":rows.iter().map(|(group,total)| json!({"values":[{"value":group},{"value":total}]})).collect::<Vec<_>>()}
    });
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page(&[(2,360),(3,190)]),"pageToken":FIRST}));
    click(cx, "ozma-check-0");
    click(cx, "ozma-check-1");
    click(cx, "ozma-open-1");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        assert_eq!(view.detail, Some(1));
        view.grid.collapsed.insert((1, 0, 0));
        view.grid.list.scroll_to(gpui::ListOffset { item_ix: 1, offset_in_item: gpui::px(5.) });
    });
    event(&wb, cx, FIRST, "patch");
    advance(cx, 280);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut next = reply(&wb, cx, json!({
        "session":"one","view":page(&[(1,10),(2,350)]),"pageToken":SECOND,
        "rowPatch":{"base":FIRST,"length":3,"moves":[[2,1]],"indices":[0,1]}
    }));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(2, 0), 3);
        assert_eq!(view.grid.selected, indexmap::IndexSet::from([2]));
        assert_eq!(view.detail, Some(2));
        assert!(view.grid.collapsed.contains(&(2, 0, 0)));
        assert_eq!(view.grid.list.logical_scroll_top(), gpui::ListOffset { item_ix: 2, offset_in_item: gpui::px(5.) });
    });
    event(&wb, cx, SECOND, "patch");
    advance(cx, 280);
    assert_eq!(sent(&mut next)["realtime"], SECOND);
    let _idle = reply(&wb, cx, json!({
        "session":"one","view":page(&[]),"pageToken":THIRD,
        "rowPatch":{"base":SECOND,"length":2,"moves":[],"indices":[]}
    }));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.grid.selected.is_empty() && view.detail.is_none() && view.grid.collapsed.is_empty());
    });
}

#[gpui::test]
fn patch_replacements_grow_and_shrink_a_fitted_column(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let page = |label: &str| json!({
        "info":{"columns":[{"name":"title","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"table"},"columnAttributes":[{"column_width":90,"column_fit_content":true}],
            "rows":[{"values":[{"value":label}]}]}
    });
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page("Demo"),"pageToken":FIRST}));
    let width = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-column-0").unwrap().size.width;
    let initial = width(cx);
    assert_eq!(initial, gpui::px(90.));
    for (base, next, text) in [(FIRST, SECOND, "Updated name with a much longer label"), (SECOND, THIRD, "Short")] {
        event(&wb, cx, base, "patch");
        advance(cx, 280);
        assert_eq!(sent(&mut pending)["realtime"], base);
        pending = reply(&wb, cx, json!({
            "session":"one","view":page(text),"pageToken":next,
            "rowPatch":{"base":base,"length":1,"moves":[],"indices":[0]}
        }));
        if next == SECOND {
            assert!(width(cx) > initial + gpui::px(130.));
        } else {
            assert_eq!(width(cx), initial);
        }
    }
}

fn focus_range(cx: &mut VisualTestContext, column: &'static str, row: &'static str) {
    let point = gpui::point(cx.debug_bounds(column).unwrap().left() + gpui::px(4.), cx.debug_bounds(row).unwrap().center().y);
    cx.simulate_click(point, gpui::Modifiers::none());
    cx.run_until_parked();
}

#[gpui::test]
fn live_range_keeps_the_keyboard_but_not_reference_metadata_across_unrelated_replacements(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let page = picker_table(&[(1, 11, "One"), (2, 12, "Two"), (3, 13, "Old")]);
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST}));
    focus_range(cx, "ozma-column-0", "ozma-table-row-0");
    cx.simulate_keystrokes("shift-down cmd-c");
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("One\nTwo\n"));
    let focus = wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.copied_refs.is_some());
        view.range_focus().unwrap().clone()
    });
    event(&wb, cx, FIRST, "patch");
    advance(cx, 280);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    cx.simulate_keystrokes("cmd-v");
    wb.update_in(cx, |wb, w, cx| {
        assert!(focus.is_focused(w) && wb.ozma.as_ref().unwrap().focus.contains_focused(w, cx));
        assert!(!wb.ozma.as_ref().unwrap().dirty());
    });
    let mut pending = reply(&wb, cx, json!({
        "session":"one","view":picker_table(&[(3, 14, "Fresh")]),"pageToken":SECOND,
        "rowPatch":{"base":FIRST,"length":3,"moves":[],"indices":[2]}
    }));
    wb.update_in(cx, |wb, w, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(focus.is_focused(w) && view.focused_range_scope(w) == Some(0));
        assert!(view.copied_refs.is_none());
    });
    cx.simulate_keystrokes("shift-down ctrl-c");
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("One\nTwo\nFresh\n"));
    cx.simulate_keystrokes("up cmd-c");
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("Two\n"));
    event(&wb, cx, SECOND, "patch");
    advance(cx, 280);
    assert_eq!(sent(&mut pending)["realtime"], SECOND);
    let _idle = reply(&wb, cx, json!({"session":"one","base":SECOND,"unchanged":true,"pageToken":THIRD}));
    wb.update_in(cx, |wb, w, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.focused_range_scope(w), Some(0));
        assert!(view.copied_refs.is_none());
    });
}

#[gpui::test]
fn live_range_never_retargets_a_repeated_paste_after_a_projection_or_focus_change(cx: &mut gpui::TestAppContext) {
    for case in ["selected", "identity", "join", "reorder", "sorted", "full", "restricted", "focus", "drag", "escape", "search"] {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one");
        let mut page = table(&[(1,"One"),(2,"Two")]);
        if case == "join" {
            page["result"]["rows"][1]["entityIds"]["1"]["id"] = 1.into();
        }
        let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST}));
        if case == "sorted" {
            click(cx, "ozma-column-0");
        }
        if case == "drag" {
            let start = cx.debug_bounds("ozma-value-0-0").unwrap().center();
            cx.simulate_mouse_down(start, gpui::MouseButton::Left, gpui::Modifiers::none());
            cx.run_until_parked();
        } else {
            focus_range(cx, "ozma-column-0", "ozma-table-row-0");
        }
        wb.update_in(cx, |wb, w, _| assert_eq!(wb.ozma.as_ref().unwrap().focused_range_scope(w), Some(0)));
        event(&wb, cx, FIRST, "patch");
        advance(cx, 280);
        assert_eq!(sent(&mut pending)["realtime"], FIRST);
        let mut payload = json!({"session":"one","view":table(&[(2,"Fresh")]),"pageToken":SECOND,
            "rowPatch":{"base":FIRST,"length":2,"moves":[],"indices":[1]}});
        match case {
            "selected" => {
                cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("stale".into())));
                cx.simulate_keystrokes("cmd-v cmd-v");
                assert!(!wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().dirty()));
                payload["view"] = table(&[(1, "Fresh")]);
                payload["rowPatch"]["indices"] = json!([0]);
            }
            "identity" => payload["view"] = table(&[(9, "Fresh")]),
            "join" => payload["view"]["result"]["rows"][0]["entityIds"]["1"]["id"] = 1.into(),
            "sorted" | "drag" => {}
            "reorder" => {
                payload["view"] = table(&[]);
                payload["rowPatch"] = json!({"base":FIRST,"length":2,"moves":[[0,1],[1,0]],"indices":[]});
            }
            "full" => {
                payload["view"] = table(&[(1, "One"), (2, "Fresh")]);
                payload["rowPatch"] = Value::Null;
            }
            "restricted" => payload["restricted"] = true.into(),
            "focus" => wb.update_in(cx, |wb, w, cx| w.focus(&wb.editor_focus, cx)),
            "escape" => cx.simulate_keystrokes("escape"),
            "search" => click(cx, "ozma-input"),
            _ => unreachable!(),
        }
        let _idle = reply(&wb, cx, payload);
        cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("stale".into())));
        cx.simulate_keystrokes("cmd-v cmd-v");
        wb.update_in(cx, |wb, w, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.range.is_none() && !view.dirty(), "{case}");
            if case == "focus" {
                assert!(wb.editor_focus.is_focused(w));
            }
        });
    }
}

#[gpui::test]
fn live_range_drops_the_paste_target_after_pointer_or_key_input_during_a_patch(cx: &mut gpui::TestAppContext) {
    let mut pasted = Vec::new();
    for case in ["click", "fixed", "down", "space"] {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one");
        let mut page = table(&[(1,"One"),(2,"Two"),(3,"Three")]);
        let mut delta = table(&[(3, "Updated")]);
        if case == "fixed" {
            for view in [&mut page, &mut delta] {
                view["result"]["columnAttributes"][0]["fixed"] = true.into();
            }
        }
        let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST}));
        focus_range(cx, "ozma-column-0", "ozma-table-row-0");
        wb.update_in(cx, |wb, w, _| assert_eq!(wb.ozma.as_ref().unwrap().focused_range_scope(w), Some(0)));
        event(&wb, cx, FIRST, "patch");
        advance(cx, 280);
        assert_eq!(sent(&mut pending)["realtime"], FIRST);
        match case {
            "click" | "fixed" => focus_range(cx, "ozma-column-0", "ozma-table-row-1"),
            key => cx.simulate_keystrokes(key),
        }
        let _idle = reply(&wb, cx, json!({"session":"one","view":delta,"pageToken":SECOND,
            "rowPatch":{"base":FIRST,"length":3,"moves":[],"indices":[2]}}));
        cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("stale".into())));
        cx.simulate_keystrokes("cmd-v");
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert_eq!(view.model_at(0).unwrap().value(2, 0), "Updated");
            if view.range.is_some() || view.dirty() {
                pasted.push((case, view.model_at(0).unwrap().value(0, 0).clone()));
            }
        });
    }
    assert!(pasted.is_empty(), "stale targets: {pasted:?}");
}

#[gpui::test]
fn live_range_drops_the_paste_target_while_its_schema_is_pending(cx: &mut gpui::TestAppContext) {
    let mut pasted = Vec::new();
    for (schema, sibling) in [(SECOND, true), (FIRST, true), (SECOND, false), (FIRST, false)] {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one");
        let mut pending = paired_children(&wb, cx);
        focus_range(cx, "ozma-child-1-column-0", "ozma-child-1-table-row-0");
        wb.update_in(cx, |wb, w, _| assert_eq!(wb.ozma.as_ref().unwrap().focused_range_scope(w), Some(1)));
        if sibling {
            event(&wb, cx, THIRD, "patch");
            advance(cx, 280);
            assert_eq!(sent(&mut pending)["scope"], 2);
        }
        event(&wb, cx, schema, "schema");
        if sibling {
            pending = reply(&wb, cx, json!({"session":"one","view":table(&[(9,"Fresh")]),"pageToken":FOURTH,
                "rowPatch":{"base":THIRD,"length":1,"moves":[],"indices":[0]}}));
        }
        cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("stale".into())));
        cx.simulate_keystrokes("cmd-v");
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            if view.range.is_some() || view.dirty() {
                pasted.push((schema, sibling, view.model_at(1).unwrap().value(0, 0).clone()));
            }
        });
        assert!(pending.try_recv().unwrap().is_none());
        advance(cx, 280);
        let refresh = sent(&mut pending);
        assert_eq!(refresh["scope"], usize::from(schema == SECOND));
        assert_eq!(refresh["autoPage"], true);
    }
    assert!(pasted.is_empty(), "stale targets: {pasted:?}");
}

#[gpui::test]
fn live_range_stays_in_the_focused_sibling_table(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = paired_children(&wb, cx);
    focus_range(cx, "ozma-child-1-column-0", "ozma-child-1-table-row-0");
    event(&wb, cx, THIRD, "patch");
    advance(cx, 280);
    assert_eq!(sent(&mut pending)["scope"], 2);
    let _idle = reply(&wb, cx, json!({
        "session":"one","view":table(&[(9,"Fresh")]),"pageToken":FOURTH,
        "rowPatch":{"base":THIRD,"length":1,"moves":[],"indices":[0]}
    }));
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("north\n"));
    wb.update_in(cx, |wb, w, _| assert_eq!(wb.ozma.as_ref().unwrap().focused_range_scope(w), Some(1)));
}

#[gpui::test]
fn patch_siblings_wait_for_a_draft_then_refresh_one_per_frame(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = paired_children(&wb, cx);
    wb.update(cx, |wb, _| wb.ozma.as_mut().unwrap().model_at_mut(1).unwrap().edit(0, 0, Some("draft")).unwrap());
    event(&wb, cx, THIRD, "patch");
    event(&wb, cx, SECOND, "patch");
    advance(cx, 300);
    assert!(pending.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.ozma.as_ref().unwrap().model_at(1).unwrap().value(0, 0), "draft");
        wb.discard_ozma(cx);
    });
    cx.run_until_parked();
    for (scope, base, next, id) in [(1, SECOND, FOURTH, 7), (2, THIRD, SECOND, 9)] {
        assert!(pending.try_recv().unwrap().is_none());
        advance(cx, 17);
        let request = sent(&mut pending);
        assert_eq!(request["scope"], scope);
        assert_eq!(request["realtime"], base);
        pending = reply(&wb, cx, json!({
            "session":"one","view":table(&[(id,"updated")]),"pageToken":next,
            "rowPatch":{"base":base,"length":1,"moves":[],"indices":[0]}
        }));
    }
    advance(cx, 300);
    assert!(pending.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(1).unwrap().value(0, 0), "updated");
        assert_eq!(view.model_at(2).unwrap().value(0, 0), "updated");
    });
}

#[gpui::test]
fn patch_coalesces_with_schema_and_preserves_failure_backoff(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"old")]),"pageToken":FIRST}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 17);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut retry = reply(&wb, cx, json!({"session":"one","error":"Request failed"}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 900);
    assert!(retry.try_recv().unwrap().is_none());
    advance(cx, 110);
    assert_eq!(sent(&mut retry)["realtime"], FIRST);
    let mut next = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"new")]),"pageToken":SECOND}));
    event(&wb, cx, SECOND, "patch");
    event(&wb, cx, SECOND, "schema");
    event(&wb, cx, SECOND, "patch");
    advance(cx, 50);
    assert!(next.try_recv().unwrap().is_none());
    advance(cx, 210);
    let request = sent(&mut next);
    assert_eq!(request["realtime"], SECOND);
    assert_eq!(request["autoPage"], true);
}

#[gpui::test]
fn named_frame_reuses_preview_on_live_changes_until_the_reference_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let form = |name: &str, field: &str| {
        let mut data = table(&[(7, field)]);
        data["result"]["attributes"]["type"] = "form".into();
        data["result"]["columnAttributes"][2] = json!({"control":"iframe"});
        data["result"]["rows"][0]["values"][2]["attributes"] = json!({"iframe_markup_name":name});
        data
    };
    let patch = |token: &str, next: &str, name: &str| json!({
        "session":"one","pageToken":next,"view":form(name, "Edited"),
        "rowPatch":{"base":token,"length":1,"moves":[],"indices":[0]}
    });
    let mut request = reply(&wb, cx, json!({"session":"one","view":form("card", "Original"),"pageToken":FIRST}));
    assert_eq!(sent(&mut request)["target"]["args"]["name"], "card");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":{"result":{"rows":[{"values":[{"value":"<p>First</p>"}]}]}}}));
    assert!(cx.debug_bounds("ozma-frame-preview-0-2").is_some());
    event(&wb, cx, FIRST, "patch");
    advance(cx, 20);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut same = reply(&wb, cx, patch(FIRST, SECOND, "card"));
    assert!(same.try_recv().unwrap().is_none(), "a value change must not refetch the frame");
    assert!(cx.debug_bounds("ozma-frame-preview-0-2").is_some());
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), "Edited"));
    event(&wb, cx, SECOND, "patch");
    advance(cx, 20);
    assert_eq!(sent(&mut same)["realtime"], SECOND);
    let mut load = reply(&wb, cx, patch(SECOND, THIRD, "other"));
    assert_eq!(sent(&mut load)["target"]["args"]["name"], "other");
    let mut last = reply(&wb, cx, json!({"session":"one","view":{"result":{"rows":[]}}}));
    assert!(cx.debug_bounds("ozma-frame-preview-0-2").is_none());
    assert!(cx.debug_bounds("ozma-frame-retry-0-2").is_some());
    assert!(last.try_recv().unwrap().is_none());
}

#[test]
fn named_frame_live_rows_release_the_preview_only_after_the_last_reference_leaves() {
    use super::super::realtime::Patch;
    let parse = |rows: &[(i64, &str)]| {
        let mut data = table(rows);
        data["result"]["columnAttributes"][2] = json!({"control":"iframe"});
        for (i, (_, name)) in rows.iter().enumerate() {
            data["result"]["rows"][i]["values"][2]["attributes"] = json!({"iframe_markup_name":name});
        }
        let mut model = measured(data);
        let pending = markup::Markup::pending(&mut model);
        (model, pending)
    };
    let (mut model, mut requests) = parse(&[(1, "same"), (2, "same")]);
    assert_eq!(requests.len(), 1);
    requests.pop().unwrap().apply(&mut model, &json!({"view":{"result":{"rows":[{"values":[{"value":"<b>Shared</b>"}]}]}}}));
    let (one, _) = parse(&[(1, "other")]);
    let patch = Patch::parse(json!({"length":2,"base":FIRST,"indices":[0],"moves":[]}), FIRST, 2, 2, 1).unwrap();
    model.apply_rows(one, &patch);
    assert_eq!(markup::document(&model, 1, 2), Some("<b>Shared</b>"));
    let (empty, _) = parse(&[]);
    let patch = Patch::parse(json!({"length":1,"base":SECOND,"indices":[],"moves":[]}), SECOND, 2, 2, 0).unwrap();
    model.apply_rows(empty, &patch);
    let (_, original) = parse(&[(2, "same")]);
    assert!(!original[0].resolved(&model), "a departed row retained its markup");
    assert_eq!(model.snapshot_bytes(), parse(&[(1, "other")]).0.snapshot_bytes());
}

#[gpui::test]
fn named_frame_rechecks_the_column_domain_on_a_live_patch(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut data = table(&[(7, "Original")]);
    data["result"]["attributes"]["type"] = "form".into();
    data["result"]["columnAttributes"][0] = json!({"control":"iframe","iframe_markup_name":"badge"});
    data["info"]["domains"]["2"] = data["info"]["domains"]["1"].clone();
    data["info"]["domains"]["2"]["caption"]["field"]["access"]["select"] = false.into();
    let mut request = reply(&wb, cx, json!({"session":"one","view":data,"pageToken":FIRST}));
    assert_eq!(sent(&mut request)["target"]["args"]["name"], "badge");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":{"result":{"rows":[{"values":[{"value":"<p>Card</p>"}]}]}}}));
    assert!(cx.debug_bounds("ozma-frame-preview-0-0").is_some());
    event(&wb, cx, FIRST, "patch");
    advance(cx, 20);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    data["result"]["rows"][0]["domainId"] = 2.into();
    let mut next = reply(&wb, cx, json!({
        "session":"one","pageToken":SECOND,"view":data,"rowPatch":{"base":FIRST,"length":1,"moves":[],"indices":[0]}
    }));
    assert!(next.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_mut().unwrap().model_at_mut(0).unwrap();
        assert!(!model.rows[0][0].select_allowed);
        assert!(markup::document(model, 0, 0).is_none());
        assert!(markup::Markup::for_field(model, 0, 0).is_none());
        assert!(model.patch_embedded(0, 0, json!("updated")).is_err());
    });
    assert!(cx.debug_bounds("ozma-frame-preview-0-0").is_none());
    assert!(cx.debug_bounds("ozma-frame-open-0-0").is_none());
}

#[test]
fn named_frame_disabled_table_row_rejects_column_overrides() {
    let mut data = table(&[(7, "Disabled"), (8, "Active")]);
    data["result"]["attributes"]["type"] = "table".into();
    data["result"]["columnAttributes"][0] = json!({"control":"iframe","iframe_markup_name":"badge","soft_disabled":false});
    data["result"]["rows"][0]["attributes"] = json!({"soft_disabled":true});
    let mut model = Model::parse(&data).unwrap();
    let mut requests = markup::Markup::pending(&mut model);
    requests.pop().unwrap().apply(&mut model, &json!({"view":{"result":{"rows":[{"values":[{"value":"<b>Active</b>"}]}]}}}));
    assert!(markup::document(&model, 1, 0).is_some());
    assert!(markup::document(&model, 0, 0).is_none());
    assert!(markup::Markup::for_field(&model, 0, 0).is_none());
}

#[gpui::test]
fn tab_history_access_loss_closes_the_inspector_and_allows_retry(cx: &mut gpui::TestAppContext) {
    for dirty in [false, true] {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one");
        let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"Visible")])}));
        if dirty {
            wb.update(cx, |wb, cx| {
                let view = wb.ozma.as_mut().unwrap();
                view.model.as_mut().unwrap().edit(0, 0, Some("Draft")).unwrap();
                view.changed(cx);
            });
            cx.run_until_parked();
        }
        click(cx, "ozma-inspect-0-0");
        assert!(cx.debug_bounds("ozma-inspector-copy").is_some());
        let event = json!({"session":"one","invalidate":{"generation":2,"reason":"access"}});
        invoke(&wb, cx, event);
        assert!(cx.debug_bounds("ozma-inspector-copy").is_none());
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.inspector.is_none(), "access loss retained the copy target");
            assert_eq!(view.dirty(), dirty);
        });
        if dirty {
            assert!(cx.debug_bounds("ozma-reconcile").is_some());
            assert!(pending.try_recv().unwrap().is_none());
        } else {
            click(cx, "ozma-retry");
            assert_eq!(sent(&mut pending)["type"], "load");
        }
    }
}

#[gpui::test]
fn tab_history_reconcile_drops_the_stale_editor_even_when_the_input_matches_the_filter(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"Initial")])}));
    click(cx, "ozma-value-0-0");
    wb.update(cx, |wb, cx| wb.edit_ozma_input(|i| i.select_all(), cx));
    cx.simulate_keystrokes("backspace");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.text_dirty() && view.input.input.value.is_empty());
    });
    invoke(&wb, cx, json!({"session":"one","invalidate":{"generation":2,"reason":"access"}}));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.hidden_until_reload && view.text_dirty());
    });
    click(cx, "ozma-reconcile");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["type"], "load");
    let mut active = reply(&wb, cx, json!({"session":"one","generation":2,"view":table(&[(8,"Reloaded")])}));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model.as_ref().unwrap().value(0, 0), "Reloaded");
        assert!(view.idle() && !view.dirty() && view.draft_input().is_none());
    });
    assert!(active.try_recv().unwrap().is_none());
}

fn activity(hours: &[Option<u8>]) -> Value {
    let rows = hours.iter().map(|hour| {
        let time = hour.map(|h| format!("2025-01-01T{h:02}:00:00Z"));
        json!({"values":[{"value":"Comment"},{"value":time}]})
    }).collect::<Vec<_>>();
    json!({
        "info":{"columns":[{"name":"body","valueType":{"type":"string"}},{"name":"time","valueType":{"type":"datetime"}}]},
        "result":{"attributes":{"type":"timeline"},"columnAttributes":[{"timeline_message":true},{"timeline_datetime":true}],"rows":rows}
    })
}

#[gpui::test]
fn timeline_patch_reorders_replaced_dates_and_hides_missing_times(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":activity(&[Some(9),Some(10),None]),"pageToken":FIRST,"pageSize":5000}));
    let y = |cx: &mut VisualTestContext, row: usize| cx.debug_bounds(["ozma-event-0", "ozma-event-1", "ozma-event-2"][row]).map(|b| b.top());
    assert!(y(cx, 1).unwrap() < y(cx, 0).unwrap());
    assert!(y(cx, 2).is_none());
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let _next = reply(&wb, cx, json!({
        "session":"one","view":activity(&[Some(11),Some(11),None]),"pageToken":SECOND,"pageSize":5000,
        "rowPatch":{"base":FIRST,"length":3,"moves":[],"indices":[2,0,1]}
    }));
    assert!(y(cx, 1).is_none());
    assert!(y(cx, 0).unwrap() < y(cx, 2).unwrap());
}

#[gpui::test]
fn timeline_patch_keeps_untouched_rows_on_insert_and_delete(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":activity(&[Some(9),Some(10)]),"pageToken":FIRST,"pageSize":5000}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut next = reply(&wb, cx, json!({
        "session":"one","view":activity(&[Some(8)]),"pageToken":SECOND,"pageSize":5000,
        "rowPatch":{"base":FIRST,"length":3,"moves":[[1,0],[2,1]],"indices":[0]}
    }));
    let y = |cx: &mut VisualTestContext, row: usize| cx.debug_bounds(["ozma-event-0", "ozma-event-1", "ozma-event-2"][row]).unwrap().top();
    assert!(y(cx, 2) < y(cx, 1) && y(cx, 1) < y(cx, 0));
    event(&wb, cx, SECOND, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut next)["realtime"], SECOND);
    let _last = reply(&wb, cx, json!({
        "session":"one","view":activity(&[]),"pageToken":THIRD,"pageSize":5000,
        "rowPatch":{"base":SECOND,"length":2,"moves":[[1,2]],"indices":[]}
    }));
    assert!(y(cx, 1) < y(cx, 0));
    assert!(cx.debug_bounds("ozma-event-2").is_none());
}

fn label_page(ids: &[i64]) -> Value {
    let mut view = table(&[]);
    view["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    view["result"]["rows"] = Value::Array(ids.iter().map(|&id| json!({
        "mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},
        "values":[{"value":"Item"},{"value":"new"},{"value":[id],"attributes":{"options_view":{"ref":{"name":"staff"},"args":{"team":id}}}}]
    })).collect());
    view
}

fn pending_labels(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (Request, std::sync::mpsc::Receiver<crate::host_sync::HostMessage>) {
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(wb, cx, "one");
    let mut request = reply(wb, cx, json!({"session":"one","view":label_page(&[1,2,3,4]),"pageToken":FIRST}));
    for id in [1, 2] {
        let op = sent(&mut request);
        assert_eq!(op["ids"], json!([id]));
        request = reply(wb, cx, json!({"session":"one","options":[]}));
    }
    assert!(request.try_recv().unwrap().is_none(), "more than two directory reads delayed installation");
    assert!(wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().idle()));
    (request, messages)
}

fn label_read(messages: &std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, id: i64) -> Reply {
    let mut reads = messages.try_iter().filter(|msg| msg.args.first().and_then(Value::as_str) == Some("_isle.ozma.labels"));
    let request = reads.next().expect("the visible view should request the next batch");
    assert!(reads.next().is_none(), "overlapping label requests");
    assert_eq!(request.args[1], FOURTH);
    assert_eq!(request.args[2]["ids"], json!([id]));
    assert_eq!(request.args[2]["source"]["view"]["args"]["team"], id);
    request.reply.unwrap()
}

#[gpui::test]
fn deferred_labels_follow_filter_changes_without_blocking_realtime_or_crossing_access_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    let third = label_read(&messages, 3);
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.grid.local_filter = true;
        view.grid.filter = "north".into();
        view.grid.refresh(view.model.as_ref().unwrap());
        assert!(view.grid.rows.is_empty());
        wb.notify_editor_view(cx);
    });
    third.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"North"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.rows, [2]));
    let fourth = label_read(&messages, 4);
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut idle = reply(&wb, cx, json!({
        "session":"one","view":label_page(&[5]),"pageToken":SECOND,"more":false,"pageSize":50,
        "rowPatch":{"base":FIRST,"length":4,"moves":[],"indices":[3]}
    }));
    assert!(idle.try_recv().unwrap().is_none());
    fourth.send(Ok(json!({"generation":0,"options":[{"id":4,"label":"Stale"}]}))).unwrap();
    cx.run_until_parked();
    let fifth = label_read(&messages, 5);
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().rows[3][2].display, "5"));
    invoke(&wb, cx, json!({"session":"one","invalidate":{"generation":1,"reason":"access"}}));
    fifth.send(Ok(json!({"generation":0,"options":[{"id":5,"label":"Forbidden"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.visible() || view.model.is_none());
        assert!(view.model.as_ref().is_none_or(|m| m.rows[3][2].display != "Forbidden"));
    });
}

#[gpui::test]
fn deferred_labels_do_not_occupy_the_save_channel_or_overwrite_an_edit(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    let third = label_read(&messages, 3);
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(2, 0, Some("Local")).unwrap();
        view.changed(cx);
        cx.notify();
    });
    click(cx, "ozma-save");
    assert_eq!(sent(&mut pending)["operations"][0]["fields"]["title"], "Local");
    third.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Stale"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
        assert_eq!(model.value(2, 0), "Local");
        assert_eq!(model.rows[2][2].display, "3");
    });
}

#[gpui::test]
fn deferred_labels_drop_a_read_even_after_cached_back_and_resort_by_current_text(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    let stale = label_read(&messages, 3);
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"name":"other"}), None, w, cx));
    assert_eq!(sent(&mut pending)["target"]["name"], "other");
    let mut idle = reply(&wb, cx, json!({"session":"one","view":table(&[(9,"Other")]),"pageToken":SECOND}));
    click(cx, "ozma-back");
    assert!(idle.try_recv().unwrap().is_none());
    stale.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Stale"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().rows[2][2].display, "3"));
    let current = label_read(&messages, 3);
    click(cx, "ozma-column-2");
    current.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Zulu"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.rows, [0,1,3,2]));
    let last = label_read(&messages, 4);
    last.send(Ok(json!({"generation":0,"options":[]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().model_at(0).unwrap().labels_pending()));
}

#[gpui::test]
fn deferred_labels_sample_scrolled_rows_and_preserve_the_anchor_while_fitting_text(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(&wb, cx, "one");
    let mut page = label_page(&[]);
    page["result"]["attributes"] = json!({"lazy_load":{"pagination":{"per_page":250}}});
    page["result"]["columnAttributes"][2] = json!({"column_fit_content":true});
    page["result"]["rows"] = Value::Array((0..250).map(|i| {
        let first = i * 5 + 1;
        json!({"values":[{"value":"Title"},{},{"value":(first..first+5).collect::<Vec<_>>()}]})
    }).collect());
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST,"pageSize":250}));
    for _ in 0..2 {
        assert_eq!(sent(&mut pending)["ids"].as_array().unwrap().len(), 250);
        pending = reply(&wb, cx, json!({"session":"one","options":[]}));
    }
    let next = || messages.try_iter().find(|m| m.args.first().and_then(Value::as_str) == Some("_isle.ozma.labels")).unwrap();
    let before = next();
    let offscreen = before.args[2]["ids"][0].as_i64().unwrap();
    assert!((501..=750).contains(&offscreen));
    super::grid::double_click_separator(cx, "ozma-resize-2", true);
    let fitted = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to_reveal_item(249);
        cx.notify();
    });
    cx.run_until_parked();
    before.reply.unwrap().send(Ok(json!({"generation":0, "options":[{"id":offscreen,"label":"Outside the current sample"}]}))).unwrap();
    cx.run_until_parked();
    assert_eq!(cx.debug_bounds("ozma-column-2").unwrap().size.width, fitted);
    super::grid::double_click_separator(cx, "ozma-resize-2", false);
    let visible = next();
    assert!(visible.args[2]["ids"].as_array().unwrap().contains(&json!(1250)));
    let top = wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.list.logical_scroll_top());
    assert!(top.item_ix > 0);
    let old = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    let text = "A very long name in the final row of the directory";
    visible.reply.unwrap().send(Ok(json!({"generation":0, "options":[{"id":1250,"label":text}]}))).unwrap();
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-2").unwrap().size.width > old);
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.list.logical_scroll_top().item_ix, top.item_ix);
        assert!(view.model_at(0).unwrap().rows[249][2].display.ends_with(text));
    });
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn deferred_labels_discard_hidden_tab_reads_even_after_immediate_reveal(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    let stale = label_read(&messages, 3);
    open(&wb, cx, "two");
    let mut other = reply(&wb, cx, json!({"session":"two","view":table(&[(6,"Other")]),"pageToken":SECOND}));
    click(cx, "tab-name-0");
    stale.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Stale"}]}))).unwrap();
    cx.run_until_parked();
    let _current = label_read(&messages, 3);
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().rows[2][2].display, "3"));
    assert!(pending.try_recv().unwrap().is_none() && other.try_recv().unwrap().is_none());
}

#[gpui::test]
fn deferred_labels_prefer_the_front_card_and_the_latest_event_over_wire_order(cx: &mut gpui::TestAppContext) {
    for layout in ["board", "timeline"] {
        let (wb, cx) = fixture(cx);
        let (sender, messages) = std::sync::mpsc::channel();
        wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
        open(&wb, cx, "one");
        let mut page = label_page(&[1,2,3,4]);
        page["result"]["attributes"] = json!({"type":layout});
        if layout == "board" {
            page["result"]["attributes"]["board_columns"] = json!(["done","new"]);
            page["result"]["columnAttributes"][1]["board_group"] = true.into();
            page["result"]["rows"][3]["values"][1]["value"] = "done".into();
        } else {
            page["info"]["columns"][1]["valueType"] = json!({"type":"datetime"});
            page["result"]["columnAttributes"][1]["timeline_datetime"] = true.into();
            for i in 0..4 {
                page["result"]["rows"][i]["values"][1]["value"] = format!("2026-02-0{}T12:00:00Z", i+1).into();
            }
        }
        let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST,"pageSize":5000}));
        for id in [1, 2] {
            assert_eq!(sent(&mut pending)["ids"], json!([id]));
            pending = reply(&wb, cx, json!({"session":"one","options":[]}));
        }
        let front = label_read(&messages, 4);
        front.send(Ok(json!({"generation":0,"options":[{"id":4,"label":"Front"}]}))).unwrap();
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().rows[3][2].card_text(), "Front"));
        assert!(pending.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn label_fix_transient_failure_delays_once_and_a_successful_miss_stays_final(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    label_read(&messages, 3).send(Ok(json!({"generation":0}))).unwrap();
    advance(cx, 20);
    assert!(!messages.try_iter().any(|m| m.args.first() == Some(&json!("_isle.ozma.labels"))));
    advance(cx, 1200);
    label_read(&messages, 3).send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Restored"}]}))).unwrap();
    cx.run_until_parked();
    label_read(&messages, 4).send(Ok(json!({"generation":0,"options":[]}))).unwrap();
    advance(cx, 2000);
    wb.read_with(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
        assert_eq!(model.rows[2][2].display, "Restored");
        assert!(!model.labels_pending());
        assert_ne!(model.snapshot_bytes(), usize::MAX);
    });
    assert!(!messages.try_iter().any(|m| m.args.first() == Some(&json!("_isle.ozma.labels"))));
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn label_fix_repeated_failure_stops_until_manual_reload(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    for attempt in 0..2 {
        label_read(&messages, 3).send(Err(json!({"message":"Disconnected"}))).unwrap();
        cx.run_until_parked();
        if attempt == 0 {
            wb.read_with(cx, |wb, _| {
                let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
                assert!(model.labels_pending());
                assert_ne!(model.snapshot_bytes(), usize::MAX);
            });
        }
        advance(cx, 1200);
    }
    label_read(&messages, 4).send(Ok(json!({"generation":0,"options":[]}))).unwrap();
    cx.run_until_parked();
    advance(cx, 10_000);
    assert!(!messages.try_iter().any(|m| m.args.first() == Some(&json!("_isle.ozma.labels"))));
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(!view.model_at(0).unwrap().labels_pending());
        assert!(view.cache_page(cx).is_none());
    });
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut pending)["type"], "load");
    let mut fresh = reply(&wb, cx, json!({"session":"one","view":label_page(&[1,2,3,4]),"pageToken":THIRD}));
    for id in [1, 2] {
        assert_eq!(sent(&mut fresh)["ids"], json!([id]));
        fresh = reply(&wb, cx, json!({"session":"one","options":[]}));
    }
    let _new = label_read(&messages, 3);
    assert!(fresh.try_recv().unwrap().is_none());
}

#[gpui::test]
fn label_fix_unresolved_picker_ids_survive_apply_and_numeric_names_are_real(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(&wb, cx, "one");
    let mut page = label_page(&[1,2,777]);
    let kind = page["info"]["columns"][2]["valueType"].clone();
    page["info"]["domains"]["1"]["caption"]["field"]["fieldType"] = kind.clone();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = kind;
    for row in page["result"]["rows"].as_array_mut().unwrap() {
        row["values"][0] = row["values"][2].take();
        row["values"][2] = json!({});
    }
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST}));
    for id in [1,2] {
        assert_eq!(sent(&mut pending)["ids"], json!([id]));
        pending = reply(&wb, cx, json!({"session":"one","options":[]}));
    }
    let stale = label_read(&messages, 777);
    click(cx, "ozma-value-2-0");
    assert_eq!(sent(&mut pending)["type"], "options");
    let mut idle = reply(&wb, cx, json!({"session":"one","options":[{"id":8,"label":"8"}]}));
    click(cx, "ozma-option-1");
    click(cx, "ozma-option-apply");
    stale.send(Ok(json!({"generation":0,"options":[{"id":777,"label":"Stale"}]}))).unwrap();
    cx.run_until_parked();
    label_read(&messages, 777).send(Ok(json!({"generation":0,"options":[{"id":777,"label":"Team"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
        assert_eq!(model.value(2, 0), &json!([777,8]));
        assert_eq!(model.rows[2][0].display, "Team, 8");
        assert!(!model.labels_pending());
    });
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn label_fix_realtime_refresh_of_one_embedded_form_reads_the_new_label(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(&wb, cx, "one");
    let parent = json!({
        "info":{"columns":[{"name":"child","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{"control":"user_view"}],
            "rows":[{"values":[{"value":{"ref":{"name":"child"},"args":{}}}]}]}
    });
    let child = |id| {
        let mut page = label_page(&[id]);
        page["result"]["attributes"] = json!({"type":"form"});
        page
    };
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["target"]["name"], "child");
    let mut first = reply(&wb, cx, json!({"session":"one","view":child(3),"pageToken":SECOND}));
    assert_eq!(sent(&mut first)["ids"], json!([3]));
    let mut pending = reply(&wb, cx, json!({"session":"one","options":[]}));
    event(&wb, cx, SECOND, "reload");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["realtime"], SECOND);
    let mut idle = reply(&wb, cx, json!({"session":"one","view":child(4),"pageToken":THIRD}));
    assert!(idle.try_recv().unwrap().is_none());
    label_read(&messages, 4).send(Ok(json!({"generation":0,"options":[{"id":4,"label":"Updated"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(1).unwrap().rows[0][2].display, "Updated"));
}

#[gpui::test]
fn failed_startup_label_request_releases_the_transaction_before_retry(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(&wb, cx, "one");
    let mut first = reply(&wb, cx, json!({"session":"one","view":label_page(&[9]),"pageToken":FIRST}));
    assert_eq!(sent(&mut first)["ids"], json!([9]));
    let mut idle = reply(&wb, cx, json!({"session":"one","error":"Temporary failure"}));
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().idle()));
    assert!(idle.try_recv().unwrap().is_none());
    assert!(!messages.try_iter().any(|m| m.args.first() == Some(&json!("_isle.ozma.labels"))));
    advance(cx, 1000);
    label_read(&messages, 9).send(Ok(json!({"generation":0,"options":[{"id":9,"label":"Owner"}]}))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().rows[0][2].display, "Owner"));
}

#[gpui::test]
fn deferred_labels_extend_a_requested_fit_but_leave_a_dragged_width_alone(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, px};
    let (wb, cx) = fixture(cx);
    let (mut pending, messages) = pending_labels(&wb, cx);
    let width = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-column-2").unwrap().size.width;
    let third = label_read(&messages, 3);
    click(cx, "ozma-columns");
    click(cx, "ozma-columns-fit");
    let initial = width(cx);
    third.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"Customer support and operations"}]}))).unwrap();
    cx.run_until_parked();
    let fitted = width(cx);
    assert!(fitted > initial + px(100.), "{initial:?} -> {fitted:?}");
    let fourth = label_read(&messages, 4);
    let grip = cx.debug_bounds("ozma-resize-2").unwrap().center();
    cx.simulate_mouse_down(grip, MouseButton::Left, Modifiers::none());
    for dx in [12., 70.] {
        cx.simulate_mouse_move(grip - point(px(dx), px(0.)), MouseButton::Left, Modifiers::none());
        cx.run_until_parked();
    }
    cx.simulate_mouse_up(grip - point(px(70.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    let dragged = width(cx);
    assert!(dragged < fitted - px(50.));
    fourth.send(Ok(json!({"generation":0,"options":[{"id":4,"label":"A much longer name for the operations department"}]}))).unwrap();
    cx.run_until_parked();
    assert_eq!(width(cx), dragged);
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn deferred_labels_extend_a_pinned_separator_fit_after_append_and_respect_resets(cx: &mut gpui::TestAppContext) {
    use super::grid::double_click_separator;
    let (wb, cx) = fixture(cx);
    let (sender, messages) = std::sync::mpsc::channel();
    wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
    open(&wb, cx, "one");
    let page = |ids: &[i64]| {
        let mut page = label_page(ids);
        page["result"]["columnAttributes"][2] = json!({"fixed":true,"column_width":170,"caption":"A"});
        page
    };
    let mut first = reply(&wb, cx, json!({"session":"one","view":page(&[1]),"pageToken":FIRST,"pageSize":50,"more":true,"boundary":"tail"}));
    assert_eq!(sent(&mut first)["ids"], json!([1]));
    let mut more = reply(&wb, cx, json!({"session":"one","options":[]}));
    click(cx, "ozma-load-more");
    assert_eq!(sent(&mut more)["append"], true);
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page(&[2,3,4]),"pageToken":SECOND,"pageSize":50,"offset":1,"append":true,"more":false}));
    let header = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-column-2").unwrap();
    let original = header(cx);
    let second = label_read(&messages, 2);
    double_click_separator(cx, "ozma-resize-2", true);
    assert!(header(cx).size.width < original.size.width);
    second.send(Ok(json!({"generation":0,"options":[{"id":2,"label":"An appended directory caption"}]}))).unwrap();
    cx.run_until_parked();
    assert!(header(cx).size.width > original.size.width);
    assert_eq!(header(cx).left(), original.left());
    let third = label_read(&messages, 3);
    double_click_separator(cx, "ozma-resize-2", false);
    third.send(Ok(json!({"generation":0,"options":[{"id":3,"label":"A much longer caption after separator reset"}]}))).unwrap();
    cx.run_until_parked();
    assert_eq!(header(cx), original);
    let fourth = label_read(&messages, 4);
    click(cx, "ozma-columns");
    click(cx, "ozma-columns-fit");
    click(cx, "ozma-columns-reset");
    fourth.send(Ok(json!({"generation":0,"options":[{"id":4,"label":"A longer caption after a reset of all table columns"}]}))).unwrap();
    cx.run_until_parked();
    assert_eq!(header(cx).size.width, original.size.width);
    assert!(pending.try_recv().unwrap().is_none());
}

#[test]
fn board_patch_rechecks_group_titles_across_domain_changes_and_removal() {
    let mut page = table(&[(7, "Note"), (8, "Task")]);
    page["result"]["attributes"] = json!({"type":"board","board_columns":[7,8]});
    page["result"]["columnAttributes"][1] = json!({"board_group":true});
    let field = json!({"fieldType":{"type":"reference","entity":{"schema":"crm","name":"lanes"}}});
    page["info"]["columns"][1]["mainField"]["field"] = field.clone();
    page["info"]["domains"]["1"]["stage"] = json!({"field":field});
    page["info"]["domains"]["2"] = page["info"]["domains"]["1"].clone();
    page["info"]["domains"]["2"]["stage"]["field"]["access"]["select"] = false.into();
    page["result"]["rows"][0]["values"][1]["value"] = 7.into();
    page["result"]["rows"][1]["values"][1]["value"] = 8.into();
    let mut model = measured(page.clone());
    model.index_labels("crm", true);
    let first = model.next_labels(&[]).unwrap();
    first.apply(&mut model, &json!({"options":[{"id":7,"label":"First"},{"id":8,"label":"Second"}]}));
    assert_eq!(model.board_labels[&7], "First");
    let mut delta = page.clone();
    delta["result"]["rows"].as_array_mut().unwrap().truncate(1);
    delta["result"]["rows"][0]["domainId"] = 2.into();
    let apply = |model: &mut Model, data: &Value, len, moves: Value, indices: Value| {
        let mut patch = measured(data.clone());
        patch.reuse_labels(model);
        let wire = json!({"base":FIRST,"length":len,"moves":moves,"indices":indices});
        let change = super::super::realtime::Patch::parse(wire, FIRST, model.rows.len(), 5000, patch.rows.len()).unwrap();
        assert!(change.compatible(model, &patch));
        model.apply_rows(patch, &change);
    };
    apply(&mut model, &delta, 2, json!([]), json!([0]));
    assert!(!model.rows[0][1].select_allowed);
    assert!(model.board_labels.is_empty());
    let mut restricted = page.clone();
    restricted["result"]["rows"][0]["domainId"] = 2.into();
    assert_eq!(model.snapshot_bytes(), measured(restricted).snapshot_bytes());
    assert!(!model.labels_pending());
    delta["result"]["rows"][0]["domainId"] = 1.into();
    apply(&mut model, &delta, 2, json!([]), json!([0]));
    let stale = model.next_labels(&[]).unwrap();
    delta["result"]["rows"][0]["domainId"] = 2.into();
    apply(&mut model, &delta, 2, json!([]), json!([0]));
    stale.apply(&mut model, &json!({"options":[{"id":7,"label":"Stale"}]}));
    assert!(model.board_labels.is_empty());
    assert!(!model.labels_pending());
    delta["result"]["rows"] = json!([]);
    apply(&mut model, &delta, 2, json!([[0,1],[1,0]]), json!([]));
    assert!(!model.labels_pending());
    apply(&mut model, &delta, 1, json!([]), json!([]));
    model.next_labels(&[]).unwrap().apply(&mut model, &json!({"options":[{"id":8,"label":"Updated"}]}));
    assert_eq!(model.board_labels[&8], "Updated");
}

fn message_page() -> Value {
    let mut page = table(&[(7, "Hi")]);
    let date = json!({"fieldType":{"type":"datetime"},"access":{"insert":true},"isNullable":false});
    let author = json!({"fieldType":{"type":"string"},"access":{"insert":true},"isNullable":false});
    page["result"]["attributes"]["type"] = "timeline".into();
    page["result"]["columnAttributes"] = json!([{"timeline_message":true},{"timeline_datetime":true},{"timeline_username":true}]);
    page["result"]["rows"][0]["values"][1]["value"] = "2025-01-01T00:00:00Z".into();
    page["info"]["columns"][1] = json!({"name":"time","valueType":{"type":"datetime"},"mainField":{"name":"time","field":date}});
    page["info"]["columns"][2] = json!({"name":"author","mainField":{"name":"author","field":author}});
    page["permissions"]["crm.deals"]["columnFields"]["time"] = date;
    page["permissions"]["crm.deals"]["columnFields"]["author"] = author;
    page
}

#[gpui::test]
fn timeline_patch_reuses_the_current_author_and_retries_a_missing_one(cx: &mut gpui::TestAppContext) {
    for known in [false, true] {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one");
        let mut data = message_page();
        let mut author = reply(&wb, cx, json!({"session":"one","view":data,"pageToken":FIRST,"pageSize":5000}));
        assert_eq!(sent(&mut author)["type"], "author");
        let mut channel = reply(&wb, cx, json!({"session":"one","username":known.then_some("Operator")}));
        for (base, token) in [(FIRST, SECOND), (SECOND, THIRD)] {
            event(&wb, cx, base, "patch");
            advance(cx, 400);
            assert_eq!(sent(&mut channel)["realtime"], base);
            data["result"]["rows"][0]["values"][0]["value"] = token.into();
            channel = reply(&wb, cx, json!({
                "session":"one","view":data,"pageToken":token,"pageSize":5000,
                "rowPatch":{"base":base,"length":1,"moves":[],"indices":[0]}
            }));
            if !known && base == FIRST {
                assert_eq!(sent(&mut channel)["type"], "author");
                channel = reply(&wb, cx, json!({"session":"one","username":"Operator"}));
            }
            assert!(channel.try_recv().unwrap().is_none());
            wb.read_with(cx, |wb, _| {
                let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
                assert_eq!(model.value(0, 0), token);
                assert_eq!(model.username.as_deref(), Some("Operator"));
            });
        }
        wb.update(cx, |wb, cx| {
            let view = wb.ozma.as_mut().unwrap();
            view.invalidate(&json!({"generation":1,"reason":"auth"}), cx);
            assert!(view.model_at(0).is_none_or(|model| model.username.is_none()));
        });
    }
}

#[test]
fn a_hidden_value_does_not_flash_on_an_unrelated_live_change() {
    let mut page = table(&[(7, "One")]);
    page["info"]["domains"]["1"]["caption"]["field"]["access"]["select"] = false.into();
    page["result"]["rows"][0]["values"][0]["pun"] = "Alias".into();
    let before = Model::parse(&page).unwrap();
    page["result"]["rows"][0]["values"][0]["value"] = "Two".into();
    page["result"]["rows"][0]["values"][1]["value"] = "done".into();
    let after = Model::parse(&page).unwrap();
    assert_eq!(before.changed_cells(&after, None), [(0, 1)].into());
    page["result"]["rows"][0]["values"][0]["pun"] = "New alias".into();
    assert!(after.changed_cells(&Model::parse(&page).unwrap(), None).contains(&(0, 0)));
}

#[gpui::test]
fn islands_refits_public_labels_after_a_sparse_update(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let page = |text: &str| {
        let mut page = table(&[(7, text)]);
        page["result"]["columnAttributes"][0] = json!({"column_width":75});
        page
    };
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page("Short"),"pageToken":FIRST}));
    let width = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-column-0").unwrap().size.width;
    assert_eq!(width(cx), gpui::px(75.));
    for (base, next, text) in [(FIRST, SECOND, "New project milestone"), (SECOND, THIRD, "Short")] {
        event(&wb, cx, base, "patch");
        advance(cx, 400);
        assert_eq!(sent(&mut pending)["realtime"], base);
        pending = reply(&wb, cx, json!({
            "session":"one","view":page(text),"pageToken":next,"more":false,"pageSize":50,
            "rowPatch":{"base":base,"length":1,"moves":[],"indices":[0]}
        }));
        if next == SECOND {
            assert!(width(cx) >= gpui::px(180.), "{:?}", width(cx));
        } else {
            assert_eq!(width(cx), gpui::px(75.));
        }
    }
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn islands_queues_a_live_patch_while_a_column_separator_is_moving(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, px};
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let page = |label: &str| {
        let mut page = table(&[(7, label)]);
        page["result"]["columnAttributes"][0] = json!({"column_width":75});
        page
    };
    let mut pending = reply(&wb, cx, json!({"session":"one","view":page("New project milestone"),"pageToken":FIRST}));
    let left = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-column-0").unwrap().size.width;
    let initial = left(cx);
    assert!(initial > px(150.));
    let dragged = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    let grab = cx.debug_bounds("ozma-resize-2").unwrap().center();
    cx.simulate_mouse_down(grab, MouseButton::Left, Modifiers::none());
    // The gesture is active one event before GPUI delivers the first DragMoveEvent.
    cx.simulate_mouse_move(grab + point(px(10.), px(0.)), Some(MouseButton::Left), Modifiers::none());
    cx.run_until_parked();
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert!(pending.try_recv().unwrap().is_none());
    let finish = grab + point(px(60.), px(0.));
    cx.simulate_mouse_move(finish, Some(MouseButton::Left), Modifiers::none());
    cx.run_until_parked();
    assert_eq!(left(cx), initial);
    cx.simulate_mouse_up(finish, MouseButton::Left, Modifiers::none());
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["realtime"], FIRST);
    let mut next = reply(&wb, cx, json!({
        "session":"one","view":page("Short"),"pageToken":SECOND,"more":false,"pageSize":50,
        "rowPatch":{"base":FIRST,"length":1,"moves":[],"indices":[0]}
    }));
    assert_eq!(left(cx), px(75.));
    assert_eq!(cx.debug_bounds("ozma-column-2").unwrap().size.width, dragged + px(60.));
    assert!(next.try_recv().unwrap().is_none());
}
