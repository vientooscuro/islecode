//! UserView.vue::redirectOnInsert and links.ts::linkHandler.
use super::*;

fn ready(outcome: Outcome) -> Value {
    let Outcome::Ready(Ok(request)) = outcome else { panic!("expected a synchronous request") };
    request
}

fn new_entry(wb: &Entity<Workbench>, cx: &mut VisualTestContext, link: Value) -> Request {
    let target = json!({"schema":"crm","name":"entry","args":{},"new":true});
    reply(wb, cx, json!({"session":"related","open":true,"schema":"crm","target":target,"defaults":{"title":"New"}}));
    let mut page = model::records::tests::writable();
    page["result"]["attributes"] = json!({"type":"form","post_create_link":link});
    load(wb, cx, page)
}

fn creation(wb: &Entity<Workbench>, cx: &mut VisualTestContext, link: Value) -> Outcome {
    let mut pending = new_entry(wb, cx, link);
    click(cx, "ozma-save");
    assert_eq!(sent(&mut pending)["operations"][0]["type"], "insert");
    reply(wb, cx, json!({"session":"related","results":[{"type":"insert","id":45}]}))
}

#[gpui::test]
fn post_create_confirms_the_action_before_following_its_root_result(cx: &mut gpui::TestAppContext) {
    for outcome in ["run", "cancel", "stale"] {
        let (wb, cx) = fixture(cx);
        let link = json!({"action":{"schema":"crm","name":"publish"},"args":{"mode":"full"}});
        let Outcome::Pending(mut pending) = creation(&wb, cx, link) else { panic!("expected a confirmation") };
        wb.read_with(cx, |wb, _| {
            assert_eq!(wb.dialog_texts().unwrap().0, "crm.publish");
            assert!(!wb.ozma.as_ref().unwrap().dirty());
        });
        assert!(pending.try_recv().unwrap().is_none());
        if outcome == "stale" {
            reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"auth","generation":1}}));
        }
        cx.simulate_keystrokes(if outcome == "cancel" { "escape" } else { "enter" });
        cx.run_until_parked();
        let op = sent(&mut pending);
        if outcome != "run" {
            assert_eq!(op["type"], "load");
            assert_eq!(op["target"], json!({"schema":"crm","name":"entry","args":{"id":45}}));
            continue;
        }
        assert_eq!(op, json!({"type":"action","schema":"crm","name":"publish","args":{"id":45,"mode":"full"}}));
        let link = json!({"ref":{"schema":"team","name":"report"},"args":{"id":65},"target":"root","replace":true,"search":"Ignored","page":3});
        let read = ready(reply(&wb, cx, json!({"session":"related","action":{"result":link}})));
        assert_eq!(read["target"], json!({"schema":"team","name":"report","args":{"id":65}}));
        assert!(read["search"].is_null());
        assert_eq!(read["offset"], 0);
        wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().history.is_empty()));
        let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"offline"})) else { panic!() };
        click(cx, "ozma-retry");
        assert_eq!(sent(&mut retry)["target"], read["target"]);
    }
}

#[gpui::test]
fn post_create_preserves_defaults_and_explicit_ids_and_rejects_disabled_links(cx: &mut gpui::TestAppContext) {
    for (link, expected, defaults) in [
        (json!({"ref":{"name":"report"},"args":{"id":99},"default_values":{"stage":"new"}}),
         json!({"schema":"crm","name":"report","args":{"id":99}}), json!({"stage":"new"})),
        (json!({"ref":{"name":"another"},"new":true,"defaultValues":{"stage":"done"}}),
         json!({"schema":"crm","name":"another","new":true,"args":{}}), json!({"stage":"done"})),
        (json!({"ref":{"name":"blocked"},"disabled":true}), json!({"schema":"crm","name":"entry","args":{"id":45}}), Value::Null),
    ] {
        let (wb, cx) = fixture(cx);
        assert_eq!(ready(creation(&wb, cx, link))["target"], expected);
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().route.defaults, defaults));
    }
}

#[gpui::test]
fn saved_nested_action_uses_its_home_and_translations_then_back_restores_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, project(7, "Parent", json!({"ref":{"schema":"team","name":"tasks"}})));
    assert_eq!(sent(&mut first)["target"]["schema"], "team");
    let mut child = project(8, "Child", Value::Null);
    child["userStrings"] = json!({"team":{"updated":"Published"}});
    child["result"]["attributes"]["buttons"] = json!([{"display":"desktop","caption":"Send","action":{"schema":"crm","name":"send"}}]);
    let mut save = load(&wb, cx, child);
    type_in(cx, "ozma-child-1-value-0-0", "Change");
    click(cx, "ozma-child-1-panel-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut save)["operations"][0]["id"], 8);
    let action = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":8}]})));
    assert_eq!(action["type"], "action");
    let result = json!({"name":"ignored","toast":{"schema":"team","message":"updated"},
        "next":{"ref":{"name":"summary"},"args":{"id":8},"default_values":{"title":"Draft"}}});
    let next = ready(reply(&wb, cx, json!({"session":"related","action":{"result":result}})));
    assert_eq!(next["target"], json!({"schema":"team","name":"summary","args":{"id":8}}));
    let mut back = load(&wb, cx, project(8, "Summary", Value::Null));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.status.contains("Published") && !view.status.contains("ignored"), "{}", view.status);
        assert_eq!(view.route.defaults, json!({"title":"Draft"}));
        assert!(!view.dirty());
    });
    click(cx, "ozma-back");
    let read = sent(&mut back);
    assert_eq!(read["type"], "load");
    assert!(read["target"].is_null());
}

#[gpui::test]
fn named_query_results_reset_page_and_restore_the_previous_search_on_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm","args":{"state":"open"}}));
    let mut request = load(&wb, cx, project(7, "Parent", Value::Null));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        view.grid.filter = "Parent".into();
        view.route.query.search = "Parent".into();
        view.route.query.offset = 50;
        let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
        view.submit(Some(AfterSave::Action(action)));
    });
    assert_eq!(sent(&mut request)["type"], "action");
    let result = json!({"type":"query","target":"top","replace":true,"query":{"args":{
        "source":{"type":"named","ref":{"name":"result"}},"args":{"order":7}},"search":"Unused","page":5}});
    let next = ready(reply(&wb, cx, json!({"session":"related","action":{"result":result}})));
    assert_eq!(next["target"], json!({"schema":"crm","name":"result","args":{"order":7}}));
    assert_eq!(next["offset"], 0);
    assert!(next["search"].is_null());
    let mut back = load(&wb, cx, project(7, "Result", Value::Null));
    click(cx, "ozma-back");
    let read = sent(&mut back);
    assert_eq!(read["search"], "Parent");
    assert_eq!(read["args"], json!({"state":"open"}));
    assert_eq!(read["offset"], 50);
}

#[gpui::test]
fn redirect_views_replace_the_intermediate_route_and_stop_after_three_hops(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut initial = open(&wb, cx, project(7, "Parent", Value::Null));
    wb.update_in(cx, |wb, window, cx| wb.ozma_link(json!({"ref":{"name":"start"}}), None, window, cx));
    assert_eq!(sent(&mut initial)["target"]["name"], "start");
    for id in 1..=4 {
        let mut page = model::records::tests::writable();
        page["result"]["attributes"]["type"] = json!({"link":{"ref":{"name":"next"},"args":{"id":id}}});
        let mut op = load(&wb, cx, page);
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().history.len(), 1));
        if id < 4 {
            assert_eq!(sent(&mut op)["target"], json!({"schema":"crm","name":"next","args":{"id":id}}));
        } else {
            assert!(op.try_recv().unwrap().is_none());
            wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().status.to_lowercase().contains("redirect")));
        }
    }
}

#[gpui::test]
fn automatic_links_never_start_an_action_a_download_or_an_external_opener(cx: &mut gpui::TestAppContext) {
    for link in [
        json!({"action":{"schema":"crm","name":"write"}}),
        json!({"document_template":{"schema":"crm","name":"report"}}),
        json!({"href":"https://example.org"}), json!({"ref":{"name":"hidden"},"visible":false}),
        json!({"type":"iframe","ref":{"name":"embed"}}),
    ] {
        let (wb, cx) = fixture(cx);
        let mut page = model::records::tests::writable();
        page["result"]["attributes"]["type"] = json!({"link":link});
        let mut pending = open(&wb, cx, page);
        assert!(pending.try_recv().unwrap().is_none());
        wb.read_with(cx, |wb, _| {
            assert!(wb.dialog_texts().is_none());
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.model.is_none() && !view.status.is_empty());
        });
    }
}

#[gpui::test]
fn action_fallbacks_do_not_interpret_status_or_external_content_as_navigation(cx: &mut gpui::TestAppContext) {
    for result in [
        json!({"count":23}),
        json!("https://example.org"),
        json!({"href":"https://example.org"}),
        json!({"document_template":{"schema":"crm","name":"report"}}),
        json!({"name":"status","toast":"Complete"}),
        json!({"name":"status","message":"Complete"}),
        json!({"ref":{"name":"hidden"},"disabled":true}),
        json!({"type":"query","query":{"args":{"source":{"type":"anonymous","ref":{"name":"unsafe"}},"args":{}}}}),
    ] {
        let (wb, cx) = fixture(cx);
        let mut pending = open(&wb, cx, project(7, "Parent", Value::Null));
        wb.update(cx, |wb, _| {
            let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
            wb.ozma.as_mut().unwrap().submit(Some(AfterSave::Action(action)));
        });
        assert_eq!(sent(&mut pending)["type"], "action");
        let read = ready(reply(&wb, cx, json!({"session":"related","action":{"result":result}})));
        assert_eq!(read["type"], "load");
        assert!(read["target"].is_null());
        wb.read_with(cx, |wb, _| {
            assert!(wb.dialog_texts().is_none());
            let view = wb.ozma.as_ref().unwrap();
            assert!(!view.status.is_empty() && view.history.is_empty());
            if result["count"].is_number() {
                assert!(view.status.contains("count") && view.status.contains("23"), "{}", view.status);
            }
            if result["toast"].is_string() {
                assert!(view.status.contains("Complete") && !view.status.contains("status"), "{}", view.status);
            }
        });
    }
}

#[test]
fn single_insert_counts_matching_entities_across_the_whole_batch() {
    let entity = json!({"schema":"crm","name":"entry"});
    let insert = json!({"type":"insert","entity":entity});
    let mut ops = vec![
        json!({"type":"update","entity":entity,"id":9}),
        json!({"type":"insert","entity":{"schema":"other","name":"entry"}}),
    ];
    assert_eq!(transaction::single_insert(&ops, &entity), None);
    ops.push(insert.clone());
    assert_eq!(transaction::single_insert(&ops, &entity), Some(2));
    ops.push(insert);
    assert_eq!(transaction::single_insert(&ops, &entity), None);
}

#[gpui::test]
fn returned_actions_need_another_confirmation_and_errors_stop_navigation(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", Value::Null);
    page["userStrings"] = json!({"crm":{"review":"Review changes?"}});
    let mut pending = open(&wb, cx, page);
    wb.update(cx, |wb, _| {
        let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
        wb.ozma.as_mut().unwrap().submit(Some(AfterSave::Action(action)));
    });
    assert_eq!(sent(&mut pending)["name"], "send");
    let result = json!({"action":{"schema":"team","name":"review"},"args":{"id":7},
        "confirm":{"message":{"schema":"crm","message":"review"}}});
    let Outcome::Pending(mut pending) = reply(&wb, cx, json!({"session":"related","action":{"result":result}})) else { panic!() };
    assert!(pending.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().1.contains("Review changes?")));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending), json!({"type":"action","schema":"team","name":"review","args":{"id":7}}));
    let error = json!({"finishInfo":{"status":"error","message":"Rejected"},"result":{"ref":{"name":"invalid"}}});
    let read = ready(reply(&wb, cx, json!({"session":"related","action":error})));
    assert!(read["target"].is_null());
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().status.contains("Rejected")));
}

#[gpui::test]
fn explicit_root_replacement_and_a_blank_action_result_keep_distinct_histories(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, project(7, "Parent", Value::Null));
    let link = json!({"ref":{"name":"report"},"target":"root","replace":true});
    wb.update_in(cx, |wb, window, cx| wb.ozma_link(link, None, window, cx));
    let report = sent(&mut first)["target"].clone();
    assert_eq!(report["name"], "report");
    let mut run = load(&wb, cx, project(7, "Report", Value::Null));
    wb.update(cx, |wb, _| {
        let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
        wb.ozma.as_mut().unwrap().submit(Some(AfterSave::Action(action)));
    });
    assert_eq!(sent(&mut run)["type"], "action");
    let result = json!({"ref":{"name":"other"},"target":"blank","default_values":{"stage":"new"}});
    let open = ready(reply(&wb, cx, json!({"session":"related","action":{"result":result}})));
    assert_eq!(open, json!({"type":"openTab","target":{"schema":"crm","name":"other","args":{}},"defaults":{"stage":"new"}}));
    let read = ready(reply(&wb, cx, json!({"session":"related","resume":true})));
    assert_eq!(read["target"], report);
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().history.is_empty()));
}

#[gpui::test]
fn failed_queued_action_keeps_the_post_create_query_without_repeating_the_insert(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let link = json!({"ref":{"schema":"team","name":"saved"},"args":{"mode":"full"}});
    let mut pending = new_entry(&wb, cx, link);
    wb.update(cx, |wb, _| {
        let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
        wb.ozma.as_mut().unwrap().submit(Some(AfterSave::Action(action)));
    });
    assert_eq!(sent(&mut pending)["operations"][0]["type"], "insert");
    let action = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"insert","id":45}]})));
    assert_eq!(action["type"], "action");
    let read = ready(reply(&wb, cx, json!({"session":"related","error":"Unavailable"})));
    assert_eq!(read["target"], json!({"schema":"team","name":"saved","args":{"id":45,"mode":"full"}}));
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
}
