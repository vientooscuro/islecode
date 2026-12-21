//! links.ts::linkHandler and PopupWindow.vue. Only native gestures may advance a choice.
use super::*;

fn action_result(wb: &Entity<Workbench>, cx: &mut VisualTestContext, link: Value) -> Outcome {
    let mut page = project(7, "Parent", Value::Null);
    page["userStrings"] = json!({"crm":{"publish":"Publish","notice":"Original"}});
    let mut first = open(wb, cx, page);
    run_action(wb, cx);
    assert_eq!(sent(&mut first)["type"], "action");
    reply(wb, cx, json!({"session":"related","action":{"result":link},"userStrings":{"crm":{"notice":"Review Changes"}}}))
}

#[gpui::test]
fn both_question_answers_and_dismissal_continue_once_after_toast(cx: &mut gpui::TestAppContext) {
    for key in ["enter", "tab enter", "escape", "close"] {
        let (wb, cx) = fixture(cx);
        cx.simulate_accessibility_activation();
        let link = json!({"toast":"Prepared","next":{
            "question":{"title":{"schema":"crm","message":"notice"},"message":"Accept changes?",
                "oktitle":{"schema":"crm","message":"publish"},"CancelTitle":"Later"},
            "yes":{"action":{"schema":"crm","name":"approve"},"args":{"id":7}},
            "no":{"toast":"Deferred","next":{"ref":{"name":"inbox"}}}
        }});
        let Outcome::Pending(mut pending) = action_result(&wb, cx, link) else { panic!("expected a question") };
        let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
        for text in ["Review Changes", "Accept changes?", "Publish", "Later"] {
            assert!(tree.contains(text), "missing {text}");
        }
        assert!(pending.try_recv().unwrap().is_none());
        if key == "close" {
            click(cx, "ozma-choice-close");
        } else {
            cx.simulate_keystrokes(key);
            cx.run_until_parked();
        }
        if key == "enter" {
            assert!(pending.try_recv().unwrap().is_none());
            let keystroke = gpui::Keystroke::parse("enter").unwrap();
            cx.simulate_event(gpui::KeyUpEvent { keystroke: gpui::Keystroke::parse("shift").unwrap() });
            cx.simulate_event(gpui::KeyDownEvent { keystroke: keystroke.clone(), is_held: true, prefer_character_input: false });
            cx.run_until_parked();
            assert!(pending.try_recv().unwrap().is_none(), "a held answer must not run an action");
            wb.read_with(cx, |wb, _| assert_eq!(wb.dialog_texts().unwrap().0, "crm.approve"));
            cx.simulate_event(gpui::KeyUpEvent { keystroke });
            cx.simulate_keystrokes("enter");
            cx.run_until_parked();
            assert_eq!(sent(&mut pending), json!({"type":"action","schema":"crm","name":"approve","args":{"id":7}}));
        } else {
            assert_eq!(sent(&mut pending)["target"]["name"], "inbox");
            wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().status.contains("Deferred")));
        }
    }
}

#[gpui::test]
fn popup_skips_hidden_invalid_and_disabled_choices_and_can_ask_again(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let link = json!({"popup":{
        "title":{"schema":"crm","message":"notice"},"subtitle":"Select a destination",
        "fields":[{"label":"Rows","value":9},{"label":"Pending","value":false},{"label":"Invalid","value":{}}],
        "sections":[{"title":"Projects","items":[
            {"label":"Unavailable","disabled":true,"link":{"ref":{"name":"blocked"}}},
            {"label":"Hidden","visible":false,"link":{"ref":{"name":"hidden"}}},
            {"label":"Invalid","link":{"count":1}},
            {"label":"Summary","hint":"Current year","link":{"ref":{"name":"summary"}}},
            {"label":"Forbidden","link":{"enabled":false,"ref":{"name":"forbidden"}}}
        ]}],"empty":"Nothing here",
        "buttons":[{"label":{"schema":"crm","message":"publish"},"link":{
            "question":{},"no":{"ref":{"name":"later"}}}}]
    }});
    let Outcome::Pending(mut pending) = action_result(&wb, cx, link) else { panic!("expected a popup") };
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    for text in ["Review Changes", "Select a destination", "Rows", "Pending", "false", "Projects", "Unavailable", "Current year", "Forbidden", "Publish"] {
        assert!(tree.contains(text), "missing {text}");
    }
    for text in ["Invalid", "Hidden", "Nothing here"] {
        assert!(!tree.contains(text), "unexpected {text}");
    }
    click(cx, "ozma-choice-0");
    assert!(pending.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("down space");
    cx.run_until_parked();
    let keystroke = gpui::Keystroke::parse("space").unwrap();
    cx.simulate_event(gpui::KeyDownEvent { keystroke: keystroke.clone(), is_held: true, prefer_character_input: false });
    cx.run_until_parked();
    cx.simulate_event(gpui::KeyUpEvent { keystroke });
    assert!(pending.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["target"], json!({"schema":"crm","name":"later","args":{}}));
}

#[gpui::test]
fn post_create_popup_closes_or_navigates_without_reinserting(cx: &mut gpui::TestAppContext) {
    for outcome in ["choose", "escape", "auth", "schema", "access", "close-tab"] {
        let (wb, cx) = fixture(cx);
        cx.simulate_accessibility_activation();
        let link = json!({"popup":{"title":"Saved","empty":"No suggestions",
            "buttons":[{"label":"List","link":{"ref":{"name":"items"},"args":{"filter":"open"}}}]}});
        let Outcome::Pending(mut pending) = creation(&wb, cx, link) else { panic!("expected a popup") };
        assert!(cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("No suggestions"));
        wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
        match outcome {
            "choose" => {
                click(cx, "ozma-choice-0");
                assert_eq!(sent(&mut pending)["target"], json!({"schema":"crm","name":"items","args":{"filter":"open"}}));
                continue;
            }
            "close-tab" => {
                reply(&wb, cx, json!({"session":"other","open":true,"schema":"crm","title":"Other"}));
                let Outcome::Pending(mut other) = reply(&wb, cx, json!({"session":"other","view":project(9,"Other",Value::Null)})) else { panic!() };
                assert!(cx.debug_bounds("ozma-choice-0").is_none());
                assert!(pending.try_recv().unwrap().is_none());
                click(cx, "tab-action-0");
                assert!(sent(&mut pending).is_null());
                assert!(other.try_recv().unwrap().is_none());
                continue;
            }
            "escape" => {
                cx.simulate_keystrokes("escape");
                cx.run_until_parked();
            }
            reason => {
                invalidate(&wb, cx, reason);
                assert!(cx.debug_bounds("ozma-choice-0").is_none());
                assert!(pending.try_recv().unwrap().is_none());
                click(cx, "ozma-retry");
            }
        }
        let request = sent(&mut pending);
        assert_eq!(request["type"], "load");
        assert_eq!(request["target"], json!({"schema":"crm","name":"entry","args":{"id":45}}));
    }
}

#[gpui::test]
fn choices_do_not_reset_the_redirect_limit_or_run_an_untrusted_branch(cx: &mut gpui::TestAppContext) {
    for link in [
        json!({"question":{"title":"Question"},"yes":{"command":"blocked_target"}}),
        json!({"popup":{"title":"  ","buttons":[{"label":"Run","link":{"ref":{"name":"blocked_target"}}}]}}),
        json!({"enabled":false,"question":{},"yes":{"ref":{"name":"blocked_target"}}}),
        json!({"question":{},"yes":{"toast":"One","next":{"toast":"Two","next":{"toast":"Three","next":{"ref":{"name":"blocked_target"}}}}}}),
        json!({"question":{},"yes":{"ref":{"name":"blocked_target"},"enabled":false}}),
    ] {
        let (wb, cx) = fixture(cx);
        let request = match action_result(&wb, cx, link) {
            Outcome::Ready(Ok(read)) => read,
            Outcome::Pending(mut pending) => {
                cx.simulate_keystrokes("enter");
                cx.run_until_parked();
                sent(&mut pending)
            }
            _ => panic!(),
        };
        assert_eq!(request["type"], "load");
        assert!(request["target"].is_null());
    }
}

#[gpui::test]
fn explicit_cell_question_saves_only_after_the_next_action_is_confirmed(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "42", Value::Null);
    page["result"]["columnAttributes"][0]["link"] = json!({
        "question":{"message":"Ready?"},"yes":{"toast":"Proceeding","next":{
            "action":{"schema":"crm","name":"review"},"args":{"mode":"preview"}}}
    });
    let mut pending = open(&wb, cx, page);
    type_in(cx, "ozma-value-0-0", "53");
    click(cx, "ozma-link-0-0");
    click(cx, "ozma-choice-close");
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().dirty()));
    assert!(pending.try_recv().unwrap().is_none());
    click(cx, "ozma-link-0-0");
    click(cx, "ozma-choice-0");
    assert!(pending.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.dialog_texts().unwrap().0, "crm.review"));
    cx.simulate_keystrokes("right space space");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.dialogs[0].inputs[0].input.value.ends_with("  ")));
    assert!(cx.update(|window, cx| window.dispatch_event(gpui::PlatformInput::KeyDown(gpui::KeyDownEvent {
        keystroke: gpui::Keystroke::parse("space").unwrap(),
        is_held: true,
        prefer_character_input: false,
    }), cx).propagate), "the JSON field must receive held spaces");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["operations"][0]["id"], 7);
    let action = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})));
    assert_eq!(action, json!({"type":"action","schema":"crm","name":"review","args":{"mode":"preview"}}));
}

#[gpui::test]
fn explicit_panel_and_row_popups_preserve_the_query_and_back_history(cx: &mut gpui::TestAppContext) {
    for panel in [true, false] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "42", Value::Null);
        page["result"]["attributes"]["type"] = json!("table");
        let mut link = json!({"caption":"Review","display":"desktop",
            "popup":{"title":"Choose","buttons":[{"label":"Summary","link":{
                "type":"toast","message":"Selected","next":{"type":"query","query":{
                    "args":{"source":{"type":"named","ref":{"name":"summary"}},"args":{"kind":"open"}}
                }}
            }}]}});
        if panel {
            link["name"] = json!("label_only");
            page["result"]["attributes"]["buttons"] = json!([link]);
        } else {
            page["result"]["columnAttributes"][0]["row_link"] = link;
        }
        let mut pending = open(&wb, cx, page);
        click(cx, if panel { "ozma-panel-0" } else { "ozma-row-link-0" });
        assert!(pending.try_recv().unwrap().is_none());
        click(cx, "ozma-choice-0");
        assert_eq!(sent(&mut pending)["target"], json!({"schema":"crm","name":"summary","args":{"kind":"open"}}));
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert_eq!(view.history.len(), 1);
            assert_eq!(view.status, "Selected");
        });
    }
}

#[gpui::test]
fn explicit_nested_popup_allows_a_read_only_query_but_no_action(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"ref":{"schema":"team","name":"tasks"}}));
    page["result"]["columnAttributes"][2] = json!({"control":"user_view","read_only":true});
    let mut first = open(&wb, cx, page);
    assert_eq!(sent(&mut first)["target"]["name"], "tasks");
    let mut child = project(9, "Task", Value::Null);
    child["result"]["columnAttributes"][2] = json!({"control":"buttons"});
    child["result"]["rows"][0]["values"][2]["value"] = json!({"caption":"Choose","popup":{
        "title":"Task","buttons":[
            {"label":"Archive","link":{"action":{"schema":"team","name":"archive"}}},
            {"label":"History","link":{"ref":{"name":"history"}}}
        ]
    }});
    let mut pending = load(&wb, cx, child);
    click(cx, "ozma-child-1-value-0-2-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().is_none()));
    assert_eq!(sent(&mut pending)["target"], json!({"schema":"team","name":"history","args":{}}));
}

#[gpui::test]
fn explicit_popup_loses_authority_on_write_without_discarding_the_draft(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Task", Value::Null);
    page["result"]["attributes"]["buttons"] = json!([{
        "caption":"Tools","display":"desktop","popup":{"title":"Review","buttons":[
            {"label":"Publish","link":{"action":{"schema":"crm","name":"publish"}}}
        ]}
    }]);
    let mut pending = open(&wb, cx, page);
    type_in(cx, "ozma-value-0-0", "Changed");
    click(cx, "ozma-panel-0");
    assert!(cx.debug_bounds("ozma-choice-0").is_some());
    invalidate(&wb, cx, "write");
    assert!(cx.debug_bounds("ozma-choice-0").is_none());
    assert!(pending.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.dirty() && view.visible() && view.idle());
        assert!(wb.dialog_texts().is_none());
    });
}

#[gpui::test]
fn holding_continue_does_not_answer_the_question_that_it_opens(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Task", Value::Null);
    page["result"]["attributes"]["buttons"] = json!([{
        "caption":"Review","display":"desktop","confirm":true,
        "question":{"message":"Continue?"},"yes":{"ref":{"name":"accepted"}}
    }]);
    let mut pending = open(&wb, cx, page);
    click(cx, "ozma-panel-0");
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().is_some()));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-choice-0").is_some());
    let keystroke = gpui::Keystroke::parse("enter").unwrap();
    cx.simulate_event(gpui::KeyDownEvent { keystroke: keystroke.clone(), is_held: true, prefer_character_input: false });
    cx.run_until_parked();
    assert!(pending.try_recv().unwrap().is_none(), "a repeated Continue must not also accept the question");
    cx.simulate_event(gpui::KeyUpEvent { keystroke });
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["target"]["name"], "accepted");
}
