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
            wb.read_with(cx, |wb, _| assert_eq!(wb.dialog_texts().unwrap().0, "crm.approve"));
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
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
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
        json!({"question":{"title":"Question"},"yes":{"command":"unsafe"}}),
        json!({"popup":{"title":"  ","buttons":[{"label":"Run","link":{"ref":{"name":"unsafe"}}}]}}),
        json!({"enabled":false,"question":{},"yes":{"ref":{"name":"unsafe"}}}),
        json!({"question":{},"yes":{"toast":"One","next":{"toast":"Two","next":{"toast":"Three","next":{"ref":{"name":"unsafe"}}}}}}),
        json!({"question":{},"yes":{"ref":{"name":"unsafe"},"enabled":false}}),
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
