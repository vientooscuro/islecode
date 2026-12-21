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
    let caption = "A long heading that needs to remain legible even when the table column is narrow";
    let mut request = show(&wb, cx, json!({
        "info":{"columns":[{"name":"script","valueType":{"type":"string"}}]},
        "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"caption":caption,"text_type":"codeeditor","column_width":180}],
            "rows":[{"values":[{"value":code}]}]}
    }));
    click(cx, "ozma-inspect-0-0");
    assert!(cx.debug_bounds("ozma-inspector").is_some());
    assert!(cx.debug_bounds("ozma-inspector-last").is_none());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains(caption) && !tree.contains("tail-marker"));
    cx.simulate_keystrokes("end");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-inspector-last").is_some());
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
            "columnAttributes":[{},{"visible":false},{"soft_disabled":true},{},{"link":{"ref":{"name":"detail"}}},{},{"text_type":"password"}],
            "rows":[{"values":[{"value":{"description":"Show me"}},{"value":"hidden"},{"value":"locked"},{"value":"masked"},
                {"value":{"ref":{"name":"detail"},"args":{"id":7}}},{"value":17},{"value":"masked"}]}]}
    }));
    assert!(cx.debug_bounds("ozma-inspect-0-0").is_some());
    for selector in ["ozma-inspect-0-1", "ozma-inspect-0-2", "ozma-inspect-0-3", "ozma-inspect-0-4", "ozma-inspect-0-5", "ozma-inspect-0-6"] {
        assert!(cx.debug_bounds(selector).is_none(), "{selector}");
    }
    click(cx, "ozma-inspect-0-0");
    click(cx, "ozma-inspector-copy");
    let text = cx.read_from_clipboard().unwrap().text().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"description":"Show me"}));
    assert!(request.try_recv().unwrap().is_none());
}
