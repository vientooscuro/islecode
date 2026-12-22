//! Filters of every root page, the columns of a table, and views that did not get their values.
use super::*;
use crate::workbench::ozma::arguments::Op;
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

fn page(attrs: Value, arguments: Value) -> Value {
    let mut page = model::records::tests::writable();
    page["info"]["arguments"] = arguments;
    page["result"]["attributes"] = attrs;
    page["result"]["rows"] = json!([{"mainId":11,"domainId":1,"entityIds":{"1":{"id":11}},"values":[{"value":"Title"},{"value":"new"},{}]}]);
    page
}

fn run(wb: &Entity<Workbench>, cx: &mut VisualTestContext, mut data: Value) -> Outcome {
    data["session"] = "filters".into();
    let outcome = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    cx.run_until_parked();
    outcome
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Request {
    let Outcome::Pending(rx) = run(wb, cx, data) else { panic!("expected a UserView reply channel") };
    cx.run_until_parked();
    rx
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, args: Value, answer: Value) -> Request {
    run(wb, cx, json!({"open":true,"editSource":true,"schema":"crm","name":"by_name","title":"crm.by_name · Test","args":args}));
    reply(wb, cx, answer)
}

#[track_caller]
fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("missing UserView request").unwrap()
}

fn unanswered(argument: &str, reason: &str) -> Value {
    json!({
        "error":"Error in argument $name: Required argument not found. Ozma HTTP 422.",
        "parameters":{
            "argument":argument, "reason":reason,
            "info":{"arguments":[
                {"name":"limit","argType":{"type":"int"},"defaultValue":5},
                {"name":"name","argType":{"type":"string"}},
                {"name":"state","argType":{"type":"enum","values":["open","closed"]}},
                {"name":"note","argType":{"type":"string"},"optional":true}
            ]},
            "result":{"attributes":{"type":"form"},"argumentAttributes":{"name":{"caption":"Full Name","visible":false}}}
        }
    })
}

#[gpui::test]
fn a_view_without_required_values_asks_for_them_and_loads_after_apply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, json!({}), unanswered("name", "required"));
    assert!(cx.debug_bounds("ozma-argument-missing-name").is_some(), "a required value shows even if the view hides it");
    assert!(cx.debug_bounds("ozma-argument-missing-state").is_some());
    assert!(cx.debug_bounds("ozma-argument-missing-limit").is_none(), "a default is a value");
    assert!(cx.debug_bounds("ozma-argument-missing-note").is_none());
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().status.contains("Required argument not found")));
    // The first missing value has the keyboard.
    cx.simulate_input("Ann");
    click(cx, "ozma-arguments-apply");
    assert!(request.try_recv().unwrap().is_none());
    assert!(cx.debug_bounds("ozma-argument-error-state").is_some());
    click(cx, "ozma-argument-state");
    click(cx, "ozma-option-0");
    click(cx, "ozma-arguments-apply");
    let op = sent(&mut request);
    assert_eq!((&op["type"], &op["args"], &op["autoPage"]), (&json!("load"), &json!({"name":"Ann","state":"open"}), &json!(true)));
    // A second refusal keeps what was typed.
    let mut retry = reply(&wb, cx, json!({"error":"Unavailable"}));
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut retry)["args"], op["args"]);
    let form = page(json!({"type":"form"}), unanswered("", "")["parameters"]["info"]["arguments"].clone());
    let mut next = reply(&wb, cx, json!({"view":form}));
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.filters_open() && v.history.is_empty() && v.parameters.is_none());
        assert_eq!(v.layout, Layout::Form);
        assert_eq!(v.route.args, json!({"name":"Ann","state":"open"}));
    });
    // The values stay for a refresh.
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut next)["args"], json!({"name":"Ann","state":"open"}));
}

#[gpui::test]
fn a_view_that_failed_offers_its_source_its_filters_and_a_retry(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut failed = unanswered("limit", "invalidType");
    failed["parameters"]["info"]["arguments"].as_array_mut().unwrap().retain(|a| a["name"] == "limit");
    let mut source = open(&wb, cx, json!({"limit":7}), failed.clone());
    assert!(cx.debug_bounds("ozma-argument-error-limit").is_some());
    click(cx, "ozma-edit-source");
    assert_eq!(sent(&mut source), json!({"type":"editSource","args":{"limit":7}}));
    let Outcome::Ready(Ok(Value::Bool(true))) = run(&wb, cx, json!({"checkSource":true})) else { panic!("the source may open") };
    let mut request = reply(&wb, cx, json!({"resume":true}));
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut request)["args"], json!({"limit":7}));
    // Without a named argument the page only offers its form.
    failed["parameters"].as_object_mut().unwrap().remove("argument");
    let mut request = reply(&wb, cx, failed);
    assert!(cx.debug_bounds("ozma-argument-limit").is_none());
    click(cx, "ozma-set-filters");
    click(cx, "ozma-argument-limit");
    cx.simulate_input("8");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["args"], json!({"limit":8}));
    let mut request = reply(&wb, cx, json!({"error":"User view not found. Ozma HTTP 404."}));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut request)["type"], "load");
}

#[gpui::test]
fn every_layout_with_arguments_has_a_filters_control_with_the_number_of_values(cx: &mut gpui::TestAppContext) {
    for kind in ["table", "form", "board", "timeline", "menu"] {
        let (wb, cx) = fixture(cx);
        cx.simulate_resize(gpui::size(gpui::px(1400.), gpui::px(800.)));
        let view = page(json!({"type":kind}), json!([{"name":"id","argType":{"type":"int"}},{"name":"q","argType":{"type":"string"},"optional":true}]));
        let mut request = open(&wb, cx, json!({"id":3}), json!({"view":view}));
        assert!(cx.debug_bounds("ozma-filters").is_some(), "{kind}");
        assert!(cx.debug_bounds("ozma-filters-count").is_some(), "{kind}");
        click(cx, "ozma-filters");
        click(cx, "ozma-argument-q");
        cx.simulate_input("x");
        cx.executor().advance_clock(std::time::Duration::from_secs(2));
        cx.run_until_parked();
        assert!(request.try_recv().unwrap().is_none(), "{kind} waits for Apply");
        click(cx, "ozma-arguments-apply");
        assert_eq!(sent(&mut request)["args"], json!({"id":3,"q":"x"}), "{kind}");
    }
    let (wb, cx) = fixture(cx);
    let _request = open(&wb, cx, json!({}), json!({"view":page(json!({"type":"form"}), json!([]))}));
    assert!(cx.debug_bounds("ozma-filters").is_none(), "a form without arguments has nothing to filter");
}

fn columns() -> Value {
    let mut view = page(json!({"type":"table"}), json!([]));
    view["result"]["columnAttributes"][1]["visible"] = true.into();
    view["info"]["columns"][0]["name"] = "title".into();
    view["info"]["columns"][0]["valueType"] = json!({"type":"string"});
    view["info"]["columns"][1]["name"] = "stage".into();
    view["info"]["columns"][1]["valueType"] = json!({"type":"string"});
    view["info"]["columns"][1]["mainField"]["field"]["fieldType"] = json!({"type":"enum","values":["new","won"]});
    view["info"]["columns"][2]["name"] = "owner".into();
    view["info"]["columns"][2]["valueType"] = json!({"type":"int"});
    view["info"]["columns"][2]["punType"] = json!({"type":"string"});
    view["info"]["columns"][2]["mainField"] = json!({"name":"owner","field":{"fieldType":{"type":"reference","entity":{"schema":"crm","name":"people"}}}});
    view
}

#[gpui::test]
fn a_table_without_arguments_filters_all_its_rows_by_its_columns(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(gpui::px(1400.), gpui::px(800.)));
    let view = columns();
    let mut request = open(&wb, cx, json!({}), json!({"view":view}));
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-column:title");
    cx.simulate_input("50%");
    click(cx, "ozma-argument-column:stage");
    click(cx, "ozma-option-1");
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_mut().unwrap();
        let index = v.arguments_at(0).unwrap().fields.iter().position(|a| a.name == "column:owner").unwrap();
        v.choose_op(0, index, Op::NotContains, cx);
        cx.notify();
    });
    // The operator turned the picker of records into a text field.
    click(cx, "ozma-argument-column:owner");
    cx.simulate_input("Ann");
    click(cx, "ozma-arguments-apply");
    let op = sent(&mut request);
    let filters = json!([
        {"column":"title","op":"contains","type":"string","value":"50%"},
        {"column":"stage","op":"equal","type":"string","value":"won"},
        {"column":"owner","op":"notContains","type":"string","pun":true,"value":"Ann"}
    ]);
    assert_eq!((&op["filters"], &op["args"], &op["offset"]), (&filters, &json!({}), &json!(0)));
    let mut request = reply(&wb, cx, json!({"view":view}));
    cx.simulate_keystrokes("escape");
    assert!(cx.debug_bounds("ozma-argument-chip-column:title").is_some());
    // They belong to the query: a refresh, a search and an export keep them.
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut request)["filters"], filters);
    let mut request = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-input");
    cx.simulate_input("find");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let op = sent(&mut request);
    assert_eq!((&op["filters"], &op["search"]), (&filters, &json!("find")));
    let mut request = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-argument-remove-column:stage");
    assert_eq!(sent(&mut request)["filters"], json!([filters[0], filters[2]]));
    let mut request = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-back");
    assert_eq!(sent(&mut request)["filters"], filters);
}

#[gpui::test]
fn an_operator_without_a_value_and_reset_need_no_typing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, json!({}), json!({"view":columns()}));
    let choose = |cx: &mut VisualTestContext, op| {
        wb.update(cx, |wb, cx| {
            wb.ozma.as_mut().unwrap().choose_op(0, 0, op, cx);
            cx.notify();
        });
        cx.run_until_parked();
    };
    click(cx, "ozma-filters");
    choose(cx, Op::Empty);
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut request)["filters"], json!([{"column":"title","op":"empty","type":"string"}]));
    let mut request = reply(&wb, cx, json!({"view":columns()}));
    // Escape forgets an operator that was not applied.
    choose(cx, Op::StartsWith);
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-filters");
    click(cx, "ozma-arguments-apply");
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-arguments-reset");
    click(cx, "ozma-arguments-apply");
    assert!(sent(&mut request).get("filters").is_none());
}

#[gpui::test]
fn a_long_form_is_searched_by_caption_and_a_default_only_goes_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut arguments: Vec<Value> = (0..36).map(|i| json!({"name":format!("field_{i}"),"argType":{"type":"string"},"optional":true})).collect();
    arguments.push(json!({"name":"company","argType":{"type":"bool"},"defaultValue":false}));
    let view = page(json!({"type":"form"}), arguments.into());
    let mut request = open(&wb, cx, json!({"company":true}), json!({"view":view}));
    click(cx, "ozma-filters");
    assert!(cx.debug_bounds("ozma-argument-company").is_none(), "far below the first fields");
    cx.simulate_input("COMP");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-argument-field_0").is_none());
    click(cx, "ozma-argument-clear-company");
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut request)["args"], json!({}));
}

#[gpui::test]
fn chips_are_edited_removed_and_cleared_and_tab_walks_the_form(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(json!({"type":"table"}), json!([
        {"name":"a","argType":{"type":"string"},"optional":true},
        {"name":"b","argType":{"type":"enum","values":["one","two"]},"optional":true},
        {"name":"c","argType":{"type":"int"}}
    ]));
    let mut request = open(&wb, cx, json!({"a":"first","b":"one","c":3}), json!({"view":view}));
    assert!(cx.debug_bounds("ozma-argument-remove-c").is_none(), "a required value is changed, not removed");
    click(cx, "ozma-argument-chip-a");
    cx.simulate_input("second");
    // An enum waits for Enter, so that Tab can pass it.
    cx.simulate_keystrokes("tab");
    assert!(cx.debug_bounds("ozma-option-0").is_none());
    cx.simulate_keystrokes("tab");
    cx.simulate_input("4");
    cx.simulate_keystrokes("shift-tab enter");
    cx.run_until_parked();
    click(cx, "ozma-option-1");
    cx.simulate_keystrokes("cmd-enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["args"], json!({"a":"second","b":"two","c":4}));
}

#[gpui::test]
fn clear_all_keeps_required_values(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = columns();
    view["info"]["arguments"] = json!([{"name":"a","argType":{"type":"string"},"optional":true},{"name":"c","argType":{"type":"int"}}]);
    let mut request = open(&wb, cx, json!({"a":"first","c":3}), json!({"view":view}));
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_mut().unwrap();
        assert!(v.begin_filters(0, cx));
        v.choose_op(0, 2, Op::NotEmpty, cx);
        v.apply_arguments(0, cx);
    });
    assert_eq!(sent(&mut request)["filters"].as_array().unwrap().len(), 1);
    let mut request = reply(&wb, cx, json!({"view":view}));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-arguments-clear");
    let op = sent(&mut request);
    assert_eq!((op["args"].clone(), op.get("filters")), (json!({"c":3}), None));
}

#[gpui::test]
fn a_page_without_a_view_says_what_happened(cx: &mut gpui::TestAppContext) {
    use failure::Cause;
    for (answer, cause) in [
        (json!({"error":"Unreachable","offline":true}), Cause::Offline),
        (json!({"reload":true,"error":"Denied","status":403}), Cause::Denied),
        (json!({"error":"Missing","status":404}), Cause::Missing),
        (json!({"error":"Broken","status":500}), Cause::Refused),
        (json!({"error":"Odd"}), Cause::Unknown),
    ] {
        let (wb, cx) = fixture(cx);
        let mut request = open(&wb, cx, json!({}), answer);
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().failure, cause));
        assert!(cx.debug_bounds("ozma-status").is_some() && cx.debug_bounds("ozma-edit-source").is_some());
        assert!(cx.debug_bounds("ozma-set-filters").is_none());
        // The letter of a page works without a page, too.
        cx.simulate_keystrokes("r");
        cx.run_until_parked();
        assert_eq!(sent(&mut request)["type"], "load");
    }
}
