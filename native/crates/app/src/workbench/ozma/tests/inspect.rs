//! Read-only UserViews must expose the whole displayed value without starting an edit.
use super::*;
use gpui::{Entity, VisualTestContext};

fn show(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> oneshot::Receiver<Result<Value, Value>> {
    let invoke = |cx: &mut VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"inspect","open":true,"schema":"demo"}));
    let Outcome::Pending(rx) = invoke(cx, json!({"session":"inspect","view":page})) else { panic!("missing reply") };
    cx.run_until_parked();
    rx
}

#[gpui::test]
fn read_only_code_reaches_the_last_wrapped_line_and_copies_the_original(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let code = format!("{}{}tail-marker", "let answer = 'a long value';\r\n".repeat(760), "Результат".repeat(500));
    let caption = "A long heading that needs to remain legible even when the table column is narrow. ".repeat(15);
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"script","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"caption":caption,"text_type":"codeeditor","column_width":180}],
            "rows":[{"values":[{"value":code}]}]}
    }));
    let row = cx.debug_bounds("ozma-table-row-0").unwrap();
    assert!(row.size.height <= gpui::px(240.), "A table preview must not push its reader button offscreen");
    click(cx, "ozma-inspect-0-0");
    assert!(cx.debug_bounds("ozma-inspector").is_some());
    assert!(cx.debug_bounds("ozma-inspector-last").is_none());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains(&caption) && tree.contains('…') && !tree.contains("tail-marker"));
    let header = cx.debug_bounds("ozma-inspector-caption").unwrap();
    let title = cx.debug_bounds("ozma-inspector-title").unwrap();
    assert!(title.size.height > header.size.height);
    cx.simulate_keystrokes("shift-tab end");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-title").unwrap().origin.y < title.origin.y);
    cx.simulate_keystrokes("tab");
    cx.run_until_parked();
    cx.simulate_keystrokes("end");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-last").unwrap().size.height > gpui::px(21.));
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("tail-marker"));
    click(cx, "ozma-inspector-copy");
    assert!(cx.read_from_clipboard().unwrap().text().as_deref() == Some(code.as_str()));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector").is_none());
    // Focus returns to the same field. Reopen from its keyboard shortcut.
    cx.simulate_keystrokes("alt-enter");
    click(cx, "ozma-inspector-close");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn form_copies_all_array_labels_and_reference_captions_without_ids(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let tags = (0..81).map(|i| format!("tag-{i}")).collect::<Vec<_>>();
    let caption = "A long reference caption ".repeat(6);
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[
            {"name":"owner","valueType":{"type":"int"},"mainField":{"field":{"fieldType":{"type":"reference"}}}},
            {"name":"labels","valueType":{"type":"array","subtype":{"type":"enum"}},
                "cellAttributeTypes":{"text":{"mapping":{"entries":[{"when":"tag-80","value":"Last Label"}]}}}}
        ]},
        "result":{"attributes":{"type":"form","read_only":true},"columnAttributes":[{"link":{"ref":{"name":"people"}}},{}],
            "rows":[{"values":[{"value":4826,"pun":caption},{"value":tags}]}]}
    }));
    click(cx, "ozma-inspect-0-0");
    click(cx, "ozma-inspector-copy");
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), caption);
    click(cx, "ozma-inspector-close");
    click(cx, "ozma-inspect-0-1");
    cx.simulate_keystrokes("end");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-last").is_some());
    click(cx, "ozma-inspector-copy");
    let text = cx.read_from_clipboard().unwrap().text().unwrap();
    assert_eq!(text.lines().count(), 81);
    assert_eq!(text.lines().last(), Some("Last Label"));
    wb.update(cx, |wb, cx| {
        assert!(!wb.ozma.as_ref().unwrap().dirty());
        assert!(wb.ozma.disconnect("inspect", &Value::Null));
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector").is_none());
    assert!(request.try_recv().unwrap().unwrap().unwrap().is_null());
}

#[gpui::test]
fn inspection_excludes_hidden_disabled_sensitive_and_link_payloads(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[
            {"name":"document","valueType":{"type":"json"}},
            {"name":"omitted","valueType":{"type":"string"}},
            {"name":"locked","valueType":{"type":"string"}},
            {"name":"password","valueType":{"type":"string"}},
            {"name":"destination","valueType":{"type":"json"}},
            {"name":"unresolved","valueType":{"type":"reference"}},
            {"name":"code","valueType":{"type":"string"}}
        ]},
        "result":{"attributes":{"type":"form","read_only":true},
            "columnAttributes":[{"caption":"Readable heading ".repeat(12)},{"visible":false},{"soft_disabled":true},{},{"link":{"ref":{"name":"detail"}}},{},{"text_type":"password"}],
            "rows":[{"values":[{"value":{"description":"Show me"}},{"value":"hidden"},{"value":"locked"},{"value":"masked"},
                {"value":{"ref":{"name":"detail"},"args":{"id":7}}},{"value":17},{"value":"masked"}]}]}
    }));
    assert!(cx.debug_bounds("ozma-inspect-0-0").is_some());
    assert!(cx.debug_bounds("ozma-caption-0-0").unwrap().size.height > gpui::px(18.));
    for selector in ["ozma-inspect-0-1", "ozma-inspect-0-2", "ozma-inspect-0-3", "ozma-inspect-0-4", "ozma-inspect-0-5", "ozma-inspect-0-6"] {
        assert!(cx.debug_bounds(selector).is_none(), "{selector}");
    }
    click(cx, "ozma-inspect-0-0");
    click(cx, "ozma-inspector-copy");
    let text = cx.read_from_clipboard().unwrap().text().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"description":"Show me"}));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn narrow_cells_keep_their_text_and_switching_tabs_discards_the_viewer(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"internal_count","valueType":{"type":"int"}},{"name":"code","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"column_width":50,"caption":false},{"column_width":64}],
            "rows":[{"values":[{"value":1048},{"value":"West"}]}]}
    }));
    for (header, field, button, width, minimum) in [
        ("ozma-column-0", "ozma-value-0-0", "ozma-inspect-0-0", 50., 32.),
        ("ozma-column-1", "ozma-value-0-1", "ozma-inspect-0-1", 64., 40.),
    ] {
        let value = cx.debug_bounds(field).unwrap();
        let action = cx.debug_bounds(button).unwrap();
        assert_eq!(cx.debug_bounds(header).unwrap().size.width, gpui::px(width));
        assert!(value.size.width >= gpui::px(minimum), "the compact action left only {:?}", value.size.width);
        assert!(action.right() <= value.left() || action.left() >= value.right());
    }
    click(cx, "ozma-inspect-0-0");
    assert!(cx.debug_bounds("ozma-inspector").is_some());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(!tree.contains("internal_count"));
    cx.simulate_keystrokes("tab");
    cx.run_until_parked();
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("1048"));
    wb.update_in(cx, |wb, window, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"another","open":true,"schema":"demo"})], window, cx)
    });
    click(cx, "tab-name-0");
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(cx.debug_bounds("ozma-inspector").is_none());
    assert!(request.try_recv().unwrap().is_none());
}

#[test]
fn reference_arrays_use_resolved_names_and_cannot_fall_back_to_keys() {
    let mut model = Model::parse(&json!({
        "info":{"columns":[{"name":"teams","valueType":{"type":"array","subtype":{"type":"reference"}}}]},
        "result":{"attributes":{"type":"table"},"rows":[{"values":[{"value":[4827,4828]}]}]}
    })).unwrap();
    model.remember_array(0, 0, std::iter::once((4827, "Team, West".to_owned())));
    let text = model.inspection_text(0, 0).unwrap();
    assert_eq!(text, "Team, West\nUnresolved Reference");
}

#[test]
fn json_projections_and_reference_names_take_precedence_over_underlying_values() {
    let secret = json!({"metadata":{"id":7},"details":{"token":"masked"}});
    let model = Model::parse(&json!({
        "info":{"columns":[
            {"name":"caption","valueType":{"type":"json"}},
            {"name":"mapped","valueType":{"type":"json"},"cellAttributeTypes":{"text":{"mapping":{"default":"Rendered"}}}},
            {"name":"document","valueType":{"type":"json"}},
            {"name":"people","valueType":{"type":"reference"}},
            {"name":"formatted","valueType":{"type":"json"}}
        ]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{},{},{},{"number_format":"en"},{"control":"text","text_type":"markdown"}],
            "rows":[{"values":[{"value":secret,"pun":"Open"},{"value":secret},
                {"value":[{"content":{"token":"masked"}}]},{"value":4826,"pun":"Alice"},{"value":secret}]}]}
    })).unwrap();
    assert_eq!(model.inspection_text(0, 0).as_deref(), Some("Open"));
    assert_eq!(model.inspection_text(0, 1).as_deref(), Some("Rendered"));
    assert!(model.inspection_text(0, 2).is_none());
    assert_eq!(model.inspection_text(0, 3).as_deref(), Some("Alice"));
    assert!(model.inspection_text(0, 4).is_none());
}

#[gpui::test]
fn form_overrides_control_inspection_and_hidden_captions_remain_private(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[
            {"name":"omitted","valueType":{"type":"string"}},
            {"name":"internal_name","valueType":{"type":"string"}},
            {"name":"internal_note","valueType":{"type":"string"}},
            {"name":"not_shown","valueType":{"type":"string"}}
        ]},
        "result":{"attributes":{"type":"form","read_only":true,"block_sizes":[8,4]},
            "columnAttributes":[{},{"form_block":1,"visible":true,"soft_disabled":false,"show_caption":false},
                {"form_block":1,"caption":false},{"form_block":1,"visible":false}],
            "rows":[{"attributes":{"visible":false,"soft_disabled":true},"values":[{"value":"none"},{"value":"Displayed"},
                {"value":"Also Displayed","attributes":{"visible":true,"soft_disabled":false}},
                {"value":"none","attributes":{"visible":true,"soft_disabled":false}}]}]}
    }));
    assert!(cx.debug_bounds("ozma-inspect-0-0").is_none() && cx.debug_bounds("ozma-inspect-0-3").is_none());
    for selector in ["ozma-inspect-0-1", "ozma-inspect-0-2"] {
        click(cx, selector);
        let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
        assert!(tree.contains("Value") && !tree.contains("internal_name") && !tree.contains("internal_note"));
        click(cx, "ozma-inspector-close");
    }
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn page_up_from_the_end_stays_near_the_last_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let text = format!("{}{}last-line", "early-section\n".repeat(380), "late-section\n".repeat(379));
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"script","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"text_type":"codeeditor"}],
            "rows":[{"values":[{"value":text}]}]}
    }));
    click(cx, "ozma-inspect-0-0");
    cx.simulate_keystrokes("end");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-last").is_some());
    cx.simulate_keystrokes("pageup");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-last").is_none());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("late-section"));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn keyboard_inspection_from_clear_keeps_the_original_focus_handle(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::tests::response();
    page["permissions"]["crm.deals"]["columnFields"]["score"]["fieldType"] = json!({"type":"enum","values":["A","B"]});
    page["result"]["rows"][0]["values"][0] = json!({"value":"A"});
    let mut request = show(&wb, cx, page);
    click(cx, "ozma-inspect-0-0");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    cx.update(|window, cx| window.focus_prev(cx));
    cx.run_until_parked();
    for _ in 0..2 {
        cx.simulate_keystrokes("alt-enter");
        cx.run_until_parked();
        assert!(cx.debug_bounds("ozma-inspector").is_some());
        assert!(cx.debug_bounds("ozma-clear-0-0").is_some());
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
    }
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn static_text_without_a_caption_keeps_internal_names_out_of_the_viewer(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"internal_static","valueType":{"type":"string"}},{"name":"captioned","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"form","read_only":true},
            "columnAttributes":[{"control":"static_text"},{"control":"static_text","caption":"Details"}],
            "rows":[{"values":[{"value":"Visible content"},{"value":"Other content"}]}]}
    }));
    click(cx, "ozma-inspect-0-0");
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(!tree.contains("internal_static"));
    assert!(tree.contains("Value: Visible content") && tree.contains("Details: Other content"));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn table_mode_does_not_inherit_a_form_override_for_inspection(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"note","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"form","read_only":true},"columnAttributes":[{}],
            "rows":[{"attributes":{"soft_disabled":true},"values":[{"value":"Note","attributes":{"soft_disabled":false}}]}]}
    }));
    assert!(cx.debug_bounds("ozma-inspect-0-0").is_some());
    click(cx, "ozma-more");
    click(cx, "ozma-layout-Table");
    assert!(cx.debug_bounds("ozma-table-row-0").is_some());
    assert!(cx.debug_bounds("ozma-inspect-0-0").is_none());
    assert!(request.try_recv().unwrap().is_none());
}
