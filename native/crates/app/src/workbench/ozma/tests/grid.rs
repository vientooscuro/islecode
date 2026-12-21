//! OzmaCRM Table.vue columns, TableRow.vue technical cells and TableCell.vue content.
use super::*;
use gpui::{Entity, VisualTestContext, px};

fn table() -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["rows"] = json!([{
        "mainId":42,"domainId":1,"entityIds":{"1":{"id":7}},
        "values":[{"value":"Alpha"},{"value":"new"},{"value":"Other"}]
    }]);
    page
}

fn load(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> oneshot::Receiver<Result<Value, Value>> {
    let Outcome::Pending(request) = wb.update_in(cx, |wb, window, cx| {
        if wb.ozma.as_ref().is_none() {
            wb.execute_command("_isle.ozma.userView", vec![json!({"session":"grid","open":true,"schema":"crm"})], window, cx);
        }
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"grid","view":page})], window, cx)
    }) else {
        panic!("missing request channel")
    };
    cx.run_until_parked();
    request
}

#[test]
fn column_visibility_distinguishes_missing_from_null_and_ignores_cell_overrides() {
    let mut page = table();
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"visible":false});
    page["result"]["rows"][0]["values"][2]["attributes"] = json!({"visible":true});
    for (value, visible) in [
        (Value::Null, false), (json!(false), false), (json!(0), false), (json!(""), false),
        (json!("false"), true), (json!([]), true), (json!({}), true), (json!(1), true),
    ] {
        page["result"]["columnAttributes"][2] = json!({"visible":value});
        let model = Model::parse(&page).unwrap();
        let mut grid = Grid::default();
        grid.reset(&model);
        grid.local_filter = true;
        grid.filter = "other".into();
        grid.refresh(&model);
        assert_eq!(!grid.rows.is_empty(), visible, "visible = {value}");
        grid.filter = "alpha".into();
        grid.refresh(&model);
        assert_eq!(grid.rows, [0]);
    }
}

#[gpui::test]
fn column_projection_is_shared_by_the_header_and_chooser(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["attributes"] = json!({"type":"table","visible":false,"column_width":"127","editorial_required_columns":["computed"]});
    page["result"]["columnAttributes"] = json!([{"visible":"yes","column_fixed":true},{},{"visible":null,"fixed":true}]);
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"visible":false});
    let _pending = load(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-column-2").is_none());
    assert!(cx.debug_bounds("ozma-column-1").is_none());
    assert_eq!(cx.debug_bounds("ozma-column-0").unwrap().size.width, px(127.));
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    click(cx, "ozma-columns");
    assert!(cx.debug_bounds("ozma-visible-0").is_some());
    assert!(cx.debug_bounds("ozma-visible-1").is_none());
    assert!(cx.debug_bounds("ozma-visible-2").is_none());
}

#[test]
fn array_puns_are_searchable_as_text_while_ids_stay_structured() {
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference"}});
    page["result"]["rows"][0]["values"][2] = json!({"value":[2,3],"pun":["One","Two"]});
    let model = Model::parse(&page).unwrap();
    assert_eq!(model.rows[0][2].display, "One,Two");
    assert_eq!(model.value(0, 2), &json!([2,3]));
}

#[test]
fn hidden_table_controls_do_not_queue_background_requests() {
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    page["result"]["columnAttributes"][0] = json!({"visible":null,"control":"iframe","iframe_markup_name":"preview"});
    page["result"]["columnAttributes"][2] = json!({"visible":0});
    page["result"]["rows"][0]["values"][2] = json!({"value":[7],"attributes":{"visible":true}});
    let model = Model::parse(&page).unwrap();
    assert!(markup::Markup::pending(&model).is_empty());
    assert!(model.label_batches("crm").is_empty());
}

#[gpui::test]
fn fitted_columns_follow_translated_buttons_and_edits_but_respect_manual_width(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point};
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["userStrings"] = json!({"crm":{"Go":"Открыть запись"}});
    page["result"]["attributes"]["column_fit_content"] = true.into();
    page["result"]["columnAttributes"][0] = json!({"column_width":70});
    page["result"]["columnAttributes"][2] = json!({"column_width":50,"control":"buttons"});
    page["result"]["rows"][0]["values"][2]["value"] = json!([
        {"caption":{"schema":"crm","message":"Go"},"icon":"arrow_forward","ref":{"name":"card"}},
        {"visible":false,"caption":"A very long hidden caption that should never affect the layout"}
    ]);
    let _pending = load(&wb, cx, page);
    let buttons = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    assert!(buttons > px(146.) && buttons < px(245.), "{buttons:?}");
    let first = cx.debug_bounds("ozma-column-0").unwrap().size.width;
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Длинное название карточки");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width > first + px(90.));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let saved = cx.debug_bounds("ozma-column-0").unwrap().size.width;
    assert!(saved > first + px(90.));
    let grab = cx.debug_bounds("ozma-resize-0").unwrap().center();
    cx.simulate_mouse_down(grab, MouseButton::Left, Modifiers::none());
    for delta in [10., 40.] {
        cx.simulate_mouse_move(grab - point(px(delta), px(0.)), MouseButton::Left, Modifiers::none());
        cx.run_until_parked();
    }
    cx.simulate_mouse_up(grab - point(px(40.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width < saved - px(25.));
}
