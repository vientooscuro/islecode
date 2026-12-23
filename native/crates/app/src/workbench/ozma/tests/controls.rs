//! OzmaCRM FormControl.vue, Calendar.vue and MultiSelect.vue through native field edits.
use super::*;
use chrono::{DateTime, Local, NaiveDateTime, NaiveTime};
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

fn form(kind: &str, value: Value, nullable: bool) -> Value {
    let mut page = model::tests::response();
    let field = &mut page["permissions"]["crm.deals"]["columnFields"]["score"];
    field["fieldType"] = json!({"type":kind});
    field["isNullable"] = nullable.into();
    page["result"]["rows"][0]["values"][0] = json!({"value":value});
    page["result"]["columnAttributes"] = json!([{"caption":"Score"},{},{},{}]);
    page
}

fn reference() -> Value {
    let mut page = form("reference", json!(7), true);
    page["permissions"]["crm.deals"]["columnFields"]["score"]["fieldType"]["entity"] = json!({"schema":"crm","name":"people"});
    page["result"]["columnAttributes"][0] = json!({
        "options_view":{"ref":{"name":"staff"}},"select_view":{"ref":{"name":"people"}},
        "link":{"ref":{"name":"person"}},"placeholder":{"schema":"crm","message":"pick"}
    });
    page["userStrings"] = json!({"crm":{"pick":"Choose a Person"}});
    page
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Request {
    let Outcome::Pending(rx) = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx)) else {
        panic!("missing request channel")
    };
    cx.run_until_parked();
    rx
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> Request {
    wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![json!({"session":"controls","open":true,"schema":"crm"})], w, cx));
    reply(wb, cx, json!({"session":"controls","view":page}))
}

#[test]
fn localized_dates_round_trip_the_visible_text_and_reject_invalid_input() {
    let mut model = Model::parse(&form("date", json!("2026-06-12"), false)).unwrap();
    assert_eq!(model.rows[0][0].display, "06/12/2026");
    assert_eq!(model.input(0, 0), "06/12/2026");
    assert!(model.edit(0, 0, Some("02/29/2026")).is_err());
    assert!(!model.dirty());
    model.edit(0, 0, Some("06/20/2026")).unwrap();
    assert_eq!(model.operations()[0]["fields"], json!({"score":"2026-06-20"}));
    model.edit(0, 0, Some("2026-06-12")).unwrap();
    assert!(!model.dirty());

    let mut model = Model::parse(&form("localdatetime", json!("2026-06-12T13:07:53.120"), false)).unwrap();
    assert_eq!(model.rows[0][0].display, "06/12/2026 1:07 PM");
    model.edit(0, 0, Some("06/12/2026 1:07 PM")).unwrap();
    assert!(!model.dirty());
    model.edit(0, 0, Some("06/20/2026 12:01 AM")).unwrap();
    assert_eq!(model.value(0, 0), "2026-06-20T00:01:00");
    assert!(model.edit(0, 0, Some("06/20/2026 12:71 AM")).is_err());
    assert!(model.edit(0, 0, Some("2026-06-20T11:30:00Z")).is_err());
    assert_eq!(model.value(0, 0), "2026-06-20T00:01:00");
}

#[test]
fn russian_local_dates_and_seconds_follow_the_display_format() {
    let ru = model::CalendarFormat::new("ru-RU", false);
    assert_eq!(ru.parse("date", "20.06.2026", None).unwrap(), "2026-06-20");
    assert_eq!(ru.parse("localdatetime", "20.06.2026 14:03", None).unwrap(), "2026-06-20T14:03:00");
    for (language, text) in [("ru", "20.06.2026 14:03:11"), ("en-US", "06/20/2026 2:03:11 PM")] {
        let format = model::CalendarFormat::new(language, true);
        let raw = "2026-06-20T14:03:11";
        assert_eq!(format.text("localdatetime", raw).as_deref(), Some(text));
        assert_eq!(format.parse("localdatetime", text, None).unwrap(), raw);
    }
}

#[gpui::test]
fn calendar_uses_nine_for_a_new_local_day_unless_time_default_is_given(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("datetime", Value::Null, true);
    page["permissions"]["crm.deals"]["columnFields"]["weight"]["fieldType"] = json!({"type":"localdatetime"});
    page["result"]["rows"][0]["values"][1] = json!({"value":null});
    page["result"]["columnAttributes"][1] = json!({"time_default":"14:25"});
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("right enter");
    click(cx, "ozma-value-0-1");
    click(cx, "cal-apply");
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    let fields = &op["operations"][0]["fields"];
    let instant = DateTime::parse_from_rfc3339(fields["score"].as_str().unwrap()).unwrap().with_timezone(&Local);
    assert_eq!(instant.time(), NaiveTime::from_hms_opt(9, 0, 0).unwrap());
    let local = fields["weight"].as_str().unwrap().parse::<NaiveDateTime>().unwrap();
    assert_eq!(local.time(), NaiveTime::from_hms_opt(14, 25, 0).unwrap());
    assert_eq!(local.date().succ_opt(), Some(instant.date_naive()));
}

#[gpui::test]
fn calendar_and_manual_input_keep_unchanged_seconds_and_offset(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let initial = "2026-10-25T02:30:14.123456+02:00";
    let mut page = form("datetime", json!(initial), false);
    page["result"]["columnAttributes"][0]["time_default"] = "15:33".into();
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.calendar.is_none() && !view.dirty(), "{}", view.status);
        assert_eq!(view.model_at(0).unwrap().value(0, 0), initial);
    });
    click(cx, "ozma-value-0-0");
    click(cx, "cal-manual");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.input.input.value, view.model_at(0).unwrap().rows[0][0].display);
    });
    cx.simulate_keystrokes("enter");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-value-0-0");
    click(cx, "cal-manual");
    cx.simulate_input("06/20/2026 9:00 AM");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    let instant = DateTime::parse_from_rfc3339(op["operations"][0]["fields"]["score"].as_str().unwrap()).unwrap();
    assert_eq!(instant.with_timezone(&Local).naive_local(), "2026-06-20T09:00:00".parse::<NaiveDateTime>().unwrap());
}

#[gpui::test]
fn multiselect_checks_only_readable_duplicates_and_respects_the_insert_template(cx: &mut gpui::TestAppContext) {
    use gpui::{px, size};
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let field = json!({"fieldType":{"type":"reference","entity":{"schema":"crm","name":"people"}},"access":{"insert":true}});
    let mut page = json!({
        "info":{"mainEntity":{"entity":{"schema":"crm","name":"members"},"forInsert":true},
            "columns":[{"name":"person","mainField":{"name":"person","field":field}}],
            "domains":{"2":{"person":{"field":{"access":{"select":false}}}}}},
        "permissions":{"crm.members":{"access":{"insert":true,"delete":true},"isFrozen":false,"isAbstract":false,"columnFields":{"person":field}}},
        "result":{"attributes":{"type":"multi_select"},"columnAttributes":[{"caption":"Reviewers","select":true,"row_link":{"ref":{"name":"person"}}}],
            "rows":[{"domainId":2,"mainId":1,"values":[{"value":42,"pun":"Public Caption"}]}]}
    });
    let mut request = open(&wb, cx, page.clone());
    let long = "A reviewer with a very long public display name that exceeds the width of this panel";
    for repeat in [false, true] {
        click(cx, "ozma-add-reference");
        assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["source"]["field"], "person");
        request = reply(&wb, cx, json!({"session":"controls","options":[{"id":42,"label":long}]}));
        click(cx, "ozma-option-0");
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            let model = view.model_at(0).unwrap();
            assert_eq!(model.operations().len(), 1, "{}", view.status);
            assert_eq!(model.operations()[0]["fields"]["person"], 42);
            assert_eq!(view.status.contains("already selected"), repeat);
        });
    }
    cx.simulate_resize(size(px(375.), px(700.)));
    cx.run_until_parked();
    let tree = cx.update(|w, _| w.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Reviewers") && tree.contains(long) && tree.contains("Public Caption"));
    assert!(cx.debug_bounds("ozma-reference-link-0").is_none());
    let panel = cx.debug_bounds("ozma-multiselect").unwrap();
    let remove = cx.debug_bounds("ozma-remove-reference-1").unwrap();
    let link = cx.debug_bounds("ozma-reference-link-1").unwrap();
    let add = cx.debug_bounds("ozma-add-reference").unwrap();
    let clear = cx.debug_bounds("ozma-clear-references").unwrap();
    assert!(link.right() <= remove.left() && remove.right() <= panel.right());
    assert!(!clear.intersects(&add) && panel.contains(&clear.center()) && panel.contains(&add.center()));
    click(cx, "ozma-remove-reference-1");
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-reload");
    assert!(request.try_recv().unwrap().is_some());
    page["permissions"]["crm.people"] = json!({"access":{"select":false}});
    page["result"]["rows"] = json!([]);
    let _pending = reply(&wb, cx, json!({"session":"controls","view":page}));
    assert!(cx.debug_bounds("ozma-add-reference").is_none() && cx.debug_bounds("ozma-clear-references").is_none());
    assert!(cx.update(|w, _| w.debug_a11y_tree_json()).unwrap().contains("No Selection"));
}

#[gpui::test]
fn narrow_multiselect_keeps_both_actions_beside_a_long_caption(cx: &mut gpui::TestAppContext) {
    use gpui::{px, size};
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(375.), px(700.)));
    let mut page = model::records::tests::writable();
    let kind = json!({"type":"reference","entity":{"schema":"crm","name":"people"}});
    page["info"]["columns"][0]["mainField"]["field"]["fieldType"] = kind.clone();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = kind;
    page["result"]["attributes"]["type"] = "multi_select".into();
    page["result"]["columnAttributes"][0] = json!({"caption":"W".repeat(300),"select":true});
    page["result"]["rows"] = json!([{"mainId":1,"values":[{"value":42,"pun":"Reviewer"},{"value":"new"},{}]}]);
    let mut request = open(&wb, cx, page);
    let panel = cx.debug_bounds("ozma-multiselect").unwrap();
    let clear = cx.debug_bounds("ozma-clear-references").unwrap();
    let add = cx.debug_bounds("ozma-add-reference").unwrap();
    assert!(
        panel.left() <= clear.left() && clear.right() <= add.left() && add.right() <= panel.right() && add.size.width > clear.size.width,
        "{panel:?} {clear:?} {add:?}"
    );
    click(cx, "ozma-clear-references");
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().0.contains("Deletion")));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-add-reference");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["type"], "options");
}

#[gpui::test]
fn missing_current_reference_requires_a_deliberate_choice(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, reference());
    click(cx, "ozma-value-0-0");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["source"]["view"]["name"], "staff");
    let mut save = reply(&wb, cx, json!({"session":"controls","options":[{"id":8,"label":"North"}]}));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(0, 0), 7);
        assert!(view.picker.is_some() && !view.dirty());
    });
    assert!(save.try_recv().unwrap().is_none());
    cx.simulate_input("No");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    let op = save.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"][0]["fields"], json!({"score":8}));
}

#[gpui::test]
fn clearing_a_joined_reference_never_opens_its_picker_or_link(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = reference();
    page["info"]["domains"]["0"]["rating"]["idColumn"] = 4.into();
    page["result"]["rows"][0]["entityIds"]["4"] = json!({"id":41,"subEntity":{"schema":"crm","name":"deals"}});
    let mut request = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-select-0-0").is_some());
    assert!(cx.debug_bounds("ozma-link-0-0").is_some());
    click(cx, "ozma-clear-0-0");
    assert!(cx.debug_bounds("ozma-clear-0-0").is_none());
    assert!(cx.debug_bounds("ozma-link-0-0").is_none());
    assert!(cx.debug_bounds("ozma-select-0-0").is_some());
    assert!(cx.debug_bounds("ozma-options").is_none());
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"], json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":41,"fields":{"score":null}}]));
}

#[gpui::test]
fn a_form_checkbox_toggles_and_clear_brings_the_empty_value_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut request = open(&wb, cx, form("bool", Value::Null, true));
    let value = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0).clone());
    assert!(cx.debug_bounds("ozma-clear-0-0").is_none());
    for expected in [true, false, true] {
        click(cx, "ozma-value-0-0");
        assert_eq!(value(cx), expected);
        assert!(cx.debug_bounds("ozma-options").is_none());
    }
    assert!(cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Score: Yes"));
    click(cx, "ozma-clear-0-0");
    assert!(value(cx).is_null());
    click(cx, "ozma-value-0-0");
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"][0]["fields"], json!({"score":true}));
}

#[gpui::test]
fn a_table_cell_and_its_detail_toggle_the_same_required_boolean(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("bool", json!(true), false);
    page["result"]["attributes"]["type"] = "table".into();
    let _request = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), false));
    click(cx, "ozma-open-0");
    assert!(cx.debug_bounds("ozma-clear-0-0").is_none());
    click(cx, "ozma-value-0-0");
    assert!(cx.debug_bounds("ozma-options").is_none());
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
}

#[gpui::test]
fn frozen_timeline_keeps_an_inactive_comment_row(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["type"] = "timeline".into();
    page["result"]["columnAttributes"] = json!([{"timeline_message":true},{"timeline_datetime":true},{}]);
    page["info"]["columns"][1]["valueType"] = json!({"type":"datetime"});
    page["info"]["mainEntity"]["forInsert"] = false.into();
    page["permissions"]["crm.deals"]["isFrozen"] = true.into();
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-compose-readonly");
    assert!(cx.debug_bounds("ozma-compose").is_none());
    assert!(cx.debug_bounds("ozma-send").is_none());
    assert!(request.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().composing_comment()));
}

#[gpui::test]
fn a_disabled_or_read_only_choice_has_no_clear_or_picker(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("bool", json!(false), true);
    page["result"]["columnAttributes"][0]["soft_disabled"] = true.into();
    page["permissions"]["crm.deals"]["columnFields"]["weight"]["fieldType"] = json!({"type":"enum","values":["A","B"]});
    page["result"]["rows"][0]["values"][1] = json!({"value":"A","attributes":{"read_only":true}});
    let mut request = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-clear-0-0").is_none());
    assert!(cx.debug_bounds("ozma-clear-0-1").is_none());
    click(cx, "ozma-value-0-0");
    click(cx, "ozma-value-0-1");
    assert!(cx.debug_bounds("ozma-options").is_none());
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn an_embedded_form_clears_false_without_editing_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("bool", json!(true), false);
    page["result"]["attributes"]["block_sizes"] = json!([12]);
    page["result"]["columnAttributes"][3] = json!({"control":"user_view","caption":false});
    page["result"]["rows"][0]["values"][3] = json!({"value":{"ref":{"name":"details"}}});
    let mut load = open(&wb, cx, page);
    assert_eq!(load.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "details");
    let mut child = form("bool", json!(false), true);
    child["result"]["rows"][0]["entityIds"]["1"]["id"] = 2.into();
    let mut save = reply(&wb, cx, json!({"session":"controls","view":child}));
    click(cx, "ozma-child-1-clear-0-0");
    click(cx, "ozma-save");
    let op = save.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"], json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":2,"fields":{"score":null}}]));
}

#[gpui::test]
fn loading_keeps_the_writable_comment_slot_but_prevents_input(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["type"] = "timeline".into();
    page["result"]["columnAttributes"] = json!([{"timeline_message":true},{"timeline_datetime":true},{}]);
    page["info"]["columns"][1]["valueType"] = json!({"type":"datetime"});
    let mut request = open(&wb, cx, page);
    let height = cx.debug_bounds("ozma-compose").unwrap().size.height;
    click(cx, "ozma-reload");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["type"], "load");
    assert_eq!(cx.debug_bounds("ozma-compose-busy").unwrap().size.height, height);
    click(cx, "ozma-compose-busy");
    assert!(cx.debug_bounds("ozma-send").is_none());
}

#[gpui::test]
fn a_deleted_join_target_loses_its_other_clear_button_until_undo(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("bool", json!(true), true);
    page["info"]["mainEntity"] = json!({"entity":{"schema":"crm","name":"deals"}});
    page["permissions"]["crm.deals"]["access"] = json!({"delete":true});
    let mut first = page["result"]["rows"][0].clone();
    first["mainId"] = 1.into();
    let mut second = first.clone();
    second["mainId"] = 2.into();
    page["result"]["rows"] = json!([first, second]);
    let mut request = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-clear-1-0").is_some());
    click(cx, "ozma-delete-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-clear-0-0").is_none());
    assert!(cx.debug_bounds("ozma-clear-1-0").is_none());
    click(cx, "ozma-restore-0");
    assert!(cx.debug_bounds("ozma-clear-1-0").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn typing_a_new_day_preserves_hidden_wall_time_precision(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut save = open(&wb, cx, form("localdatetime", json!("2026-06-12T13:07:53.120"), false));
    click(cx, "ozma-value-0-0");
    click(cx, "cal-manual");
    cx.simulate_input("06/20/2026 1:07 PM");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    let op = save.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"][0]["fields"]["score"], "2026-06-20T13:07:53.120");
}

#[test]
fn typing_a_new_day_preserves_instant_precision_with_the_new_dates_offset() {
    let initial = "2026-01-12T13:07:53.123456".parse::<NaiveDateTime>().unwrap().and_local_timezone(Local).single().unwrap();
    let expected = "2026-06-20T13:07:53.123456".parse::<NaiveDateTime>().unwrap().and_local_timezone(Local).single().unwrap();
    for (show_seconds, input) in [(false, "06/20/2026 1:07 PM"), (true, "06/20/2026 1:07:53 PM")] {
        let mut page = form("datetime", json!(initial.to_rfc3339()), false);
        page["result"]["columnAttributes"][0]["show_seconds"] = show_seconds.into();
        let mut model = Model::parse(&page).unwrap();
        model.edit(0, 0, Some(input)).unwrap();
        assert_eq!(DateTime::parse_from_rfc3339(model.value(0, 0).as_str().unwrap()).unwrap(), expected);
        let explicit = "2026-06-20T13:07:00+00:00";
        model.edit(0, 0, Some(explicit)).unwrap();
        assert_eq!(model.value(0, 0), explicit);
    }
}

#[gpui::test]
fn arrows_from_an_empty_choice_start_on_a_real_option(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("enum", Value::Null, true);
    page["permissions"]["crm.deals"]["columnFields"]["score"]["fieldType"]["values"] = json!(["A","B","C"]);
    let mut request = open(&wb, cx, page);
    for (keys, expected) in [("down enter", "A"), ("up enter", "C")] {
        click(cx, "ozma-value-0-0");
        cx.simulate_keystrokes(keys);
        wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), expected, "{keys}"));
        click(cx, "ozma-clear-0-0");
    }
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn an_empty_pun_cannot_replace_false_with_a_placeholder(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = form("bool", json!(false), true);
    page["result"]["rows"][0]["values"][0]["pun"] = "".into();
    page["result"]["columnAttributes"][0]["placeholder"] = json!({"schema":"crm","message":"pick"});
    page["userStrings"] = json!({"crm":{"pick":"Choose an Answer"}});
    let mut request = open(&wb, cx, page);
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Score: No") && !tree.contains("Choose an Answer"));
    click(cx, "ozma-clear-0-0");
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Score: Choose an Answer"));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn only_an_explicit_arrow_selects_a_lone_not_set_option(cx: &mut gpui::TestAppContext) {
    for keys in ["down enter", "up enter"] {
        let (wb, cx) = fixture(cx);
        let mut page = form("enum", json!("A"), true);
        page["permissions"]["crm.deals"]["columnFields"]["score"]["fieldType"]["values"] = json!(["A","B"]);
        let mut save = open(&wb, cx, page);
        click(cx, "ozma-value-0-0");
        cx.simulate_input("Not Set");
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(cx.debug_bounds("ozma-option-2").is_some());
        assert!(cx.debug_bounds("ozma-option-1").is_none());
        wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
        cx.simulate_keystrokes(keys);
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.picker.is_none(), "{keys}");
            assert!(view.model_at(0).unwrap().value(0, 0).is_null());
        });
        click(cx, "ozma-save");
        assert_eq!(save.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"], json!({"score":null}));
    }
}

#[test]
fn a_number_is_typed_the_way_it_is_shown() {
    let mut page = form("decimal", json!(1250000.5), true);
    page["result"]["columnAttributes"][0] = json!({"number_format":"ru","fraction_digits":2});
    let mut model = Model::parse(&page).unwrap();
    assert_eq!(model.rows[0][0].display, "1\u{a0}250\u{a0}000,50");
    assert_eq!(model.input(0, 0), "1250000,5");
    let shown = model.rows[0][0].display.clone();
    model.edit(0, 0, Some(&shown)).unwrap();
    assert!(!model.dirty(), "the shown text is the same number");
    for (typed, value) in [("2 000,25", json!(2000.25)), ("2000.75", json!(2000.75)), ("-6,5", json!(-6.5)), ("12", json!(12))] {
        model.edit(0, 0, Some(typed)).unwrap();
        assert_eq!(model.value(0, 0), &value, "{typed}");
    }
    assert!(model.edit(0, 0, Some("2,5,1")).is_err());
}

#[test]
fn a_card_writes_a_boolean_in_words_and_its_form_keeps_the_value() {
    for (layout, text) in [("board", "Yes"), ("timeline", "Yes"), ("form", "true")] {
        let mut page = form("bool", json!(true), false);
        page["result"]["attributes"]["type"] = layout.into();
        let model = Model::parse(&page).unwrap();
        assert_eq!((model.rows[0][0].card_text(), model.rows[0][0].display.as_str()), (text, "true"), "{layout}");
    }
}
