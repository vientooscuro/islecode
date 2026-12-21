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
    child["userStrings"] = json!({"team":{"updated":"Published","title":"Old"}});
    child["result"]["attributes"]["buttons"] = json!([{"display":"desktop","caption":"Send","action":{"schema":"crm","name":"send"}}]);
    let mut save = load(&wb, cx, child);
    type_in(cx, "ozma-child-1-value-0-0", "Change");
    click(cx, "ozma-child-1-panel-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut save)["operations"][0]["id"], 8);
    let action = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":8}]})));
    assert_eq!(action["type"], "action");
    let result = json!({"name":"ignored","title":{"schema":"team","message":"title"},"toast":{"schema":"team","message":"updated"},
        "next":{"ref":{"name":"summary"},"args":{"id":8},"default_values":{"title":"Draft"}}});
    let next = ready(reply(&wb, cx, json!({"session":"related","action":{"result":result},"userStrings":{"team":{"title":"Latest"}}})));
    assert_eq!(next["target"], json!({"schema":"team","name":"summary","args":{"id":8}}));
    let mut back = load(&wb, cx, project(8, "Summary", Value::Null));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.status.contains("Latest: Published") && !view.status.contains("ignored"), "{}", view.status);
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
        json!({"type":"query","query":{"args":{"source":{"type":"anonymous","ref":{"name":"blocked_target"}},"args":{}}}}),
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

fn invalidate(wb: &Entity<Workbench>, cx: &mut VisualTestContext, reason: &str) {
    for (generation, reason) in [(2, reason), (3, "write")] {
        reply(wb, cx, json!({"session":"related","invalidate":{"reason":reason,"generation":generation}}));
    }
}

fn run_action(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, _| {
        let action = model::action(&json!({"action":{"schema":"crm","name":"send"}})).unwrap();
        wb.ozma.as_mut().unwrap().submit(Some(AfterSave::Action(action)));
    });
}

#[gpui::test]
fn outdated_save_keeps_the_committed_id_and_drops_both_kinds_of_followup(cx: &mut gpui::TestAppContext) {
    for (reason, queued) in [("auth", true), ("schema", false)] {
        let (wb, cx) = fixture(cx);
        let mut save = new_entry(&wb, cx, json!({"ref":{"name":"expired"}}));
        if queued {
            run_action(&wb, cx);
        } else {
            click(cx, "ozma-save");
        }
        assert_eq!(sent(&mut save)["operations"][0]["type"], "insert");
        invalidate(&wb, cx, reason);
        let data = json!({"session":"related","generation":1,"results":[{"type":"insert","id":45}]});
        let Outcome::Pending(mut retry) = reply(&wb, cx, data) else { panic!("continued an outdated transaction") };
        assert!(retry.try_recv().unwrap().is_none());
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(!view.dirty() && view.status.contains("#45") && view.status.contains("saved"), "{}", view.status);
            assert!(wb.dialog_texts().is_none());
        });
        click(cx, "ozma-retry");
        let op = sent(&mut retry);
        assert_eq!(op["type"], "load");
        assert_eq!(op["target"], json!({"schema":"crm","name":"entry","args":{"id":45}}));
    }
}

#[gpui::test]
fn outdated_action_cannot_show_a_toast_confirm_or_redirect(cx: &mut gpui::TestAppContext) {
    for (reason, next) in [("auth", json!({"action":{"schema":"crm","name":"review"}})), ("schema", json!({"ref":{"name":"expired"}}))] {
        let (wb, cx) = fixture(cx);
        let mut first = open(&wb, cx, project(7, "Parent", Value::Null));
        run_action(&wb, cx);
        assert_eq!(sent(&mut first)["type"], "action");
        invalidate(&wb, cx, reason);
        let data = json!({"session":"related","generation":1,"action":{"result":{"toast":"Expired","next":next}}});
        let Outcome::Pending(mut retry) = reply(&wb, cx, data) else { panic!("continued an outdated action") };
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(wb.dialog_texts().is_none() && !view.status.contains("Expired"), "{}", view.status);
            assert!(!view.status.is_empty() && !view.dirty());
        });
        assert!(retry.try_recv().unwrap().is_none());
        click(cx, "ozma-retry");
        let read = sent(&mut retry);
        assert_eq!(read["type"], "load");
        assert!(read["target"].is_null());
    }
}

#[gpui::test]
fn operation_starting_after_authorization_survives_its_own_write_notification(cx: &mut gpui::TestAppContext) {
    for (reason, epoch) in [("auth", Some(2)), ("write", Some(1)), ("schema", None)] {
        let (wb, cx) = fixture(cx);
        let mut save = new_entry(&wb, cx, Value::Null);
        run_action(&wb, cx);
        assert_eq!(sent(&mut save)["type"], "save");
        invalidate(&wb, cx, reason);
        let mut data = json!({"session":"related","results":[{"type":"insert","id":45}]});
        let mut result = json!({"session":"related","action":{"result":{"ref":{"name":"report"}}}});
        if let Some(epoch) = epoch {
            data["generation"] = json!(epoch);
            result["generation"] = json!(epoch);
        }
        assert_eq!(ready(reply(&wb, cx, data))["type"], "action");
        assert_eq!(ready(reply(&wb, cx, result))["target"]["name"], "report");
    }
}

#[gpui::test]
fn outdated_linked_save_keeps_the_parent_draft_without_a_lookup(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    submit_linked_record(&wb, cx);
    invalidate(&wb, cx, "schema");
    let data = json!({"session":"related","generation":1,"results":[{"type":"insert","id":77}]});
    let Outcome::Pending(mut pending) = reply(&wb, cx, data) else { panic!("lookup after schema change") };
    assert!(pending.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.status.contains("#77") && view.status.contains("saved"), "{}", view.status);
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "Renewal");
        assert!(view.parent.is_none() && view.dirty() && view.model_at(0).unwrap().value(0, 2).is_null());
    });
}

#[gpui::test]
fn opening_a_tab_does_not_reload_after_access_loss_even_for_a_blank_action_result(cx: &mut gpui::TestAppContext) {
    for action in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut first = open(&wb, cx, project(7, "Parent", Value::Null));
        let link = json!({"ref":{"name":"report"},"target":"blank"});
        let request = if action {
            run_action(&wb, cx);
            assert_eq!(sent(&mut first)["type"], "action");
            ready(reply(&wb, cx, json!({"session":"related","action":{"result":link}})))
        } else {
            wb.update_in(cx, |wb, window, cx| wb.ozma_link(link, None, window, cx));
            sent(&mut first)
        };
        assert_eq!(request["type"], "openTab");
        invalidate(&wb, cx, "access");
        let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","resume":true})) else { panic!("automatic read after access loss") };
        assert!(retry.try_recv().unwrap().is_none());
        wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().status.contains("Access")));
        click(cx, "ozma-retry");
        assert_eq!(sent(&mut retry)["type"], "load");
    }
}

fn redirect(link: Value) -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["type"] = json!({"link":link});
    page
}

#[gpui::test]
fn a_failed_redirect_chain_does_not_spend_the_next_cached_visits_budget(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut pending = open(&wb, cx, project(7, "Parent", Value::Null));
    for failed in [true, false] {
        wb.update_in(cx, |wb, window, cx| wb.ozma_link(json!({"ref":{"name":"start"}}), None, window, cx));
        assert_eq!(sent(&mut pending)["target"]["name"], "start");
        for id in 1..=3 {
            let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"next"},"args":{"id":id}})));
            assert_eq!(sent(&mut next)["target"]["args"]["id"], id);
        }
        if !failed {
            break;
        }
        let Outcome::Pending(back) = reply(&wb, cx, json!({"session":"related","error":"offline"})) else { panic!() };
        pending = back;
        click(cx, "ozma-back");
        assert!(pending.try_recv().unwrap().is_none());
    }
}

fn redirect_form() -> Value {
    let mut view = project(7, "Parent", Value::Null);
    view["info"]["arguments"] = json!([
        {"name":"mode","argType":{"type":"string"},"defaultValue":"full"},
        {"name":"q","argType":{"type":"string"},"optional":true}
    ]);
    view["result"]["attributes"] = json!({
        "type":"form","show_argument_editor":true,"confirm_argument_changes":true,
        "form_mode_argument":"mode","form_modes":[{"value":"full","caption":"Full"},{"value":"brief","caption":"Brief"}]
    });
    view
}

#[gpui::test]
fn applying_filters_or_a_form_mode_follows_the_link_without_an_intermediate_history_entry(cx: &mut gpui::TestAppContext) {
    for mode in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut input = open(&wb, cx, redirect_form());
        if mode {
            click(cx, "ozma-form-mode-brief");
            assert_eq!(sent(&mut input)["args"], json!({"mode":"brief"}));
        } else {
            click(cx, "ozma-filters");
            click(cx, "ozma-argument-q");
            cx.simulate_input("test");
            click(cx, "ozma-arguments-apply");
            assert_eq!(sent(&mut input)["args"], json!({"q":"test"}));
        }
        let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"report"},"args":{"id":18}})));
        assert_eq!(sent(&mut next)["target"], json!({"schema":"crm","name":"report","args":{"id":18}}));
        let mut back = load(&wb, cx, project(18, "Report", Value::Null));
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert_eq!(view.history.len(), usize::from(!mode));
            assert_eq!(view.route.args, json!({"id":18}));
            assert!(view.filters.is_none());
        });
        if !mode {
            click(cx, "ozma-back");
            let previous = sent(&mut back);
            assert!(previous["target"].is_null());
            assert_eq!(previous["args"], json!({}));
        }
    }
}

#[gpui::test]
fn nested_goto_replaces_a_clean_parent_only_after_the_destination_loads(cx: &mut gpui::TestAppContext) {
    for fails in [true, false] {
        let (wb, cx) = fixture(cx);
        let mut first = open(&wb, cx, project(7, "Parent", json!({"ref":{"schema":"team","name":"lookup"}})));
        assert_eq!(sent(&mut first)["scope"], 1);
        let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"report"},"args":{"id":18}})));
        let request = sent(&mut next);
        assert_eq!(request["scope"], 0);
        assert_eq!(request["target"], json!({"schema":"team","name":"report","args":{"id":18}}));
        if fails {
            let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Offline"})) else { panic!() };
            assert!(retry.try_recv().unwrap().is_none());
            wb.read_with(cx, |wb, _| {
                let view = wb.ozma.as_ref().unwrap();
                assert!(view.route.target.is_none() && view.history.is_empty());
                assert_eq!(view.model_at(0).unwrap().value(0, 0), "Parent");
            });
            click(cx, "ozma-related-0-2-load");
            assert_eq!(sent(&mut retry)["target"]["name"], "lookup");
        } else {
            let mut loaded = load(&wb, cx, project(18, "Report", Value::Null));
            assert!(loaded.try_recv().unwrap().is_none());
            wb.read_with(cx, |wb, _| {
                let view = wb.ozma.as_ref().unwrap();
                assert_eq!(view.home_schema(), "team");
                assert!(view.history.is_empty() && view.model_at(1).is_none());
                assert_eq!(view.model_at(0).unwrap().value(0, 0), "Report");
            });
        }
    }
}

#[gpui::test]
fn nested_goto_does_not_discard_a_parent_draft_or_follow_a_disabled_placement(cx: &mut gpui::TestAppContext) {
    for disabled in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut parent = project(17, "Parent", json!({"ref":{"name":"lookup"}}));
        parent["result"]["columnAttributes"][2]["soft_disabled"] = json!(disabled);
        let mut first = open(&wb, cx, parent);
        assert_eq!(sent(&mut first)["scope"], 1);
        if !disabled {
            let mut mode = load(&wb, cx, redirect_form());
            type_in(cx, "ozma-value-0-0", "Unsaved");
            click(cx, "ozma-child-1-form-mode-brief");
            assert_eq!(sent(&mut mode)["args"]["mode"], "brief");
        }
        let mut pending = load(&wb, cx, redirect(json!({"ref":{"name":"report"}})));
        assert!(pending.try_recv().unwrap().is_none());
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.route.target.is_none());
            assert_eq!(view.dirty(), !disabled);
            assert_eq!(view.model_at(0).unwrap().value(0, 0), if disabled { "Parent" } else { "Unsaved" });
            if disabled {
                assert!(view.model_at(1).is_none());
            } else {
                assert_eq!(view.args_at(1), &json!({}));
                assert!(!view.status.is_empty());
            }
        });
    }
}

#[gpui::test]
fn nested_goto_cannot_restart_the_same_child_chain_forever(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = project(7, "Parent", json!({"ref":{"name":"lookup"}}));
    let mut first = open(&wb, cx, parent.clone());
    assert_eq!(sent(&mut first)["scope"], 1);
    for id in 1..=4 {
        let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"container"},"args":{"id":id}})));
        if id <= 3 {
            assert_eq!(sent(&mut next)["target"]["args"]["id"], id);
            let mut child = load(&wb, cx, parent.clone());
            assert_eq!(sent(&mut child)["target"]["name"], "lookup");
        } else {
            assert!(next.try_recv().unwrap().is_none());
            wb.read_with(cx, |wb, _| {
                let view = wb.ozma.as_ref().unwrap();
                assert_eq!(view.route.args["id"], 3);
                assert_eq!(view.model_at(0).unwrap().value(0, 0), "Parent");
                assert!(view.history.is_empty());
            });
            assert!(cx.debug_bounds("ozma-related-0-2-load").is_some());
        }
    }
}

#[gpui::test]
fn an_interrupted_nested_goto_retries_the_original_child(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"lookup"}})));
    let child = sent(&mut first);
    let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"report"}})));
    assert_eq!(sent(&mut next)["target"]["name"], "report");
    invalidate(&wb, cx, "schema");
    let data = json!({"session":"related","generation":1,"view":project(9, "Expired", Value::Null)});
    let Outcome::Pending(mut retry) = reply(&wb, cx, data) else { panic!() };
    assert!(retry.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "Parent");
        assert!(view.route.target.is_none());
    });
    click(cx, "ozma-related-0-2-load");
    assert_eq!(sent(&mut retry)["target"], child["target"]);
}

#[gpui::test]
fn empty_type_links_leave_related_table_rows_available(cx: &mut gpui::TestAppContext) {
    for link in [Value::Null, json!(false), json!({})] {
        let (wb, cx) = fixture(cx);
        let mut first = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"lookup"}})));
        assert_eq!(sent(&mut first)["scope"], 1);
        let mut child = project(9, "Child", Value::Null);
        child["result"]["attributes"] = json!({"type":{"link":link}});
        let mut pending = load(&wb, cx, child);
        assert!(pending.try_recv().unwrap().is_none());
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            let table = view.model_at(1).expect("ordinary table with a missing link");
            assert_eq!(view.layout_at(1), Layout::Table);
            assert_eq!(table.value(0, 0), "Child");
            assert!(view.status.is_empty());
        });
    }
}

#[path = "questions.rs"]
mod questions;

#[path = "modal.rs"]
mod modal;
