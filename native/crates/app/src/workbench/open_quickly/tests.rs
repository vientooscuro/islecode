use std::path::PathBuf;
use std::time::Duration;

use gpui::TestAppContext;
use serde_json::json;

use super::*;
use crate::workbench::goto_symbol::tests::{answer, open, run};
use crate::workbench::quick_access::workspace_symbols::REGISTER;

#[test]
fn a_name_ranks_by_where_the_typed_letters_are() {
    let ranks = ["View", "view.rs", "ViewType", "WebView.swift", "web_view", "review", "vertical_new"].map(|name| rank(name, "view"));
    assert_eq!(ranks, [0, 0, 1, 2, 2, 3, 4]);
    assert_eq!(rank("ПроектВид", "вид"), 2);
}

#[test]
fn types_lead_files_and_files_lead_members_of_the_same_rank() {
    let symbol = |label: &str, icon: &str| (Item { label: label.into(), icon: Some(icon.into()), ..Item::default() }, Accept::Nothing);
    let file = |label: &str| (Item { label: label.into(), file_icon: Some(PathBuf::from(label)), ..Item::default() }, Accept::Nothing);
    let rows = merge(vec![file("view.rs"), file("review.rs")], vec![symbol("view", "symbol-function"), symbol("ViewType", "symbol-class"), symbol("View", "symbol-interface")], "view");
    assert_eq!(rows.iter().map(|(item, _)| item.label.as_str()).collect::<Vec<_>>(), ["View", "view.rs", "view", "ViewType", "review.rs"]);
}

#[gpui::test]
fn files_and_symbols_share_the_list_and_a_symbol_opens(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "open-quickly", "let a = 1;\nfunction atlas() {}\n");
    workbench.update(cx, |workbench, _| workbench.language_features.register(REGISTER, vec![json!(7), json!(false)]));
    workbench.update_in(cx, |workbench, window, cx| workbench.show_open_quickly(window, cx));
    cx.run_until_parked();
    cx.simulate_input("at");
    cx.executor().advance_clock(Duration::from_millis(200));
    let uri = json!({ "scheme": "file", "path": dir.join("a.txt").to_string_lossy() });
    let range = json!({ "startLineNumber": 2, "startColumn": 10, "endLineNumber": 2, "endColumn": 15 });
    answer(&receiver, "$provideWorkspaceSymbols", json!({ "cacheId": 3, "symbols": [{ "name": "atlas", "kind": 11, "location": { "uri": uri, "range": range } }] }), cx);
    cx.run_until_parked();
    let rows = |cx: &mut gpui::VisualTestContext| workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().unwrap();
        input.order.iter().map(|row| (input.rows[*row].item.label.clone(), input.rows[*row].item.detail.clone().unwrap_or_default())).collect::<Vec<_>>()
    });
    let shown = rows(cx);
    assert_eq!(shown[0].0, "atlas");
    assert!(shown[0].1.ends_with("a.txt:2"), "{shown:?}");
    // The next letter asks again; the symbols that still match stay meanwhile.
    cx.simulate_input("l");
    assert_eq!(rows(cx)[0].0, "atlas");
    run(&workbench, cx, "workbench.action.acceptSelectedQuickOpenItem");
    cx.run_until_parked();
    let position = workbench.read_with(cx, |workbench, _| {
        assert!(workbench.quick_inputs.current().is_none() && workbench.quick_access.quickly.is_none());
        workbench.editors.active().unwrap().selection().head
    });
    assert_eq!(position.line, 1);
    std::fs::remove_dir_all(dir).unwrap();
}

/// Another picker of quick access takes over, and what it asked for survives the hide of Open Quickly.
#[gpui::test]
fn another_picker_replaces_it_and_keeps_its_own_search(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "open-quickly-replaced", "let a = 1;\n");
    workbench.update(cx, |workbench, _| workbench.language_features.register(REGISTER, vec![json!(7), json!(false)]));
    workbench.update_in(cx, |workbench, window, cx| workbench.show_open_quickly(window, cx));
    cx.simulate_input("at");
    run(&workbench, cx, "workbench.action.showAllSymbols");
    cx.executor().advance_clock(Duration::from_millis(200));
    let uri = json!({ "scheme": "file", "path": dir.join("a.txt").to_string_lossy() });
    let range = json!({ "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 2 });
    answer(&receiver, "$provideWorkspaceSymbols", json!({ "cacheId": 3, "symbols": [{ "name": "atlas", "kind": 11, "location": { "uri": uri, "range": range } }] }), cx);
    cx.run_until_parked();
    let shown = |cx: &mut gpui::VisualTestContext| workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().unwrap();
        (input.input_box.value.clone(), input.popover.is_some(), input.order.len())
    });
    assert_eq!(shown(cx), ("#at".to_owned(), false, 1));

    workbench.update_in(cx, |workbench, window, cx| workbench.show_open_quickly(window, cx));
    run(&workbench, cx, "workbench.action.quickOpen");
    cx.run_until_parked();
    assert!(!shown(cx).1, "Go to File replaces Open Quickly");
    std::fs::remove_dir_all(dir).unwrap();
}
