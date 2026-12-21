//! links.ts::linkHandler, query.ts::goBack and closeWindow in a single editor group.
use super::*;
use gpui::{px, size};

fn card(title: &str) -> Value {
    let mut page = project(7, title, Value::Null);
    page["result"]["attributes"]["title"] = json!(title);
    page
}

fn go(wb: &Entity<Workbench>, cx: &mut VisualTestContext, mut request: Request, name: &str, target: &str) -> Request {
    let mut link = json!({"ref":{"name":name}});
    if !target.is_empty() {
        link["target"] = json!(target);
    }
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(link, None, w, cx));
    assert_eq!(sent(&mut request)["target"], json!({"schema":"crm","name":name,"args":{}}));
    load(wb, cx, card(name))
}

#[track_caller]
fn at(wb: &Entity<Workbench>, cx: &mut VisualTestContext, name: &str, modal: bool) {
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), name));
    assert_eq!(cx.debug_bounds("ozma-modal").is_some(), modal, "at {name}");
}

#[gpui::test]
fn row_link_opens_a_bounded_card_and_escape_restores_the_cached_table(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    cx.simulate_resize(size(px(1420.), px(720.)));
    let mut page = card("Projects");
    page["result"]["attributes"]["type"] = json!("table");
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"},"target":"modal-auto"}});
    let mut initial = open(&wb, cx, page);
    let group = cx.debug_bounds("ozma-body").unwrap();
    click(cx, "ozma-check-0");
    click(cx, "ozma-row-link-0");
    assert_eq!(sent(&mut initial)["target"]["args"], json!({"id":7}));
    let mut request = load(&wb, cx, card("Details"));
    at(&wb, cx, "Details", true);
    let bounds = cx.debug_bounds("ozma-modal").unwrap();
    assert!(bounds.left() > group.left() && bounds.right() < group.right());
    assert!(cx.debug_bounds("ozma-row-link-0").is_none());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Projects") && tree.contains("Details"));
    cx.simulate_resize(size(px(615.), px(670.)));
    cx.run_until_parked();
    let narrow = cx.debug_bounds("ozma-modal").unwrap();
    assert!(narrow.size.width < px(615.));
    for id in ["ozma-modal-close", "ozma-back", "ozma-value-0-0"] {
        let item = cx.debug_bounds(id).unwrap();
        assert!(item.left() >= narrow.left() && item.right() <= narrow.right(), "{id}");
    }
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Details", true);
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Projects", false);
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().grid.selected.contains(&0)));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn back_pops_one_visit_while_close_releases_the_windows_whole_inner_history(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let request = open(&wb, cx, card("Home"));
    let request = go(&wb, cx, request, "first", "");
    at(&wb, cx, "first", false);
    let request = go(&wb, cx, request, "second", "modal");
    let request = go(&wb, cx, request, "third", "root");
    let request = go(&wb, cx, request, "fourth", "modal");
    let request = go(&wb, cx, request, "fifth", "modal-auto");
    click(cx, "ozma-back");
    at(&wb, cx, "fourth", true);
    let mut request = go(&wb, cx, request, "sixth", "modal-auto");
    click(cx, "ozma-modal-close");
    at(&wb, cx, "third", true);
    click(cx, "ozma-modal-close");
    at(&wb, cx, "first", false);
    click(cx, "ozma-back");
    at(&wb, cx, "Home", false);
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn top_preserves_the_outer_history_and_drops_inner_watches(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let request = open(&wb, cx, card("Home"));
    let mut request = go(&wb, cx, request, "list", "");
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"card"},"target":"modal"}), None, w, cx));
    assert_eq!(sent(&mut request)["target"]["name"], "card");
    let token = "01234567-89ab-4cde-8fab-000000000021";
    let Outcome::Pending(request) = reply(&wb, cx, json!({"session":"related","view":card("Card"),"pageToken":token})) else { panic!() };
    let request = go(&wb, cx, request, "nested", "modal");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_mut().unwrap().cache.watch_tokens(0), [token]));
    let mut request = go(&wb, cx, request, "report", "top");
    at(&wb, cx, "report", false);
    wb.update(cx, |wb, _| assert!(wb.ozma.as_mut().unwrap().cache.watch_tokens(0).is_empty()));
    click(cx, "ozma-back");
    at(&wb, cx, "list", false);
    click(cx, "ozma-back");
    at(&wb, cx, "Home", false);
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn dirty_card_keeps_its_changes_and_supports_explicit_tab_open(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut initial = open(&wb, cx, card("Home"));
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"card"},"target":"modal"}), None, w, cx));
    assert_eq!(sent(&mut initial)["target"]["name"], "card");
    let mut page = card("Details");
    page["result"]["attributes"]["buttons"] = json!([{"caption":"Report","display":"desktop","ref":{"name":"report"},"target":"modal"}]);
    let mut request = load(&wb, cx, page);
    type_in(cx, "ozma-value-0-0", "Updated");
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Updated", true);
    click(cx, "ozma-panel-0");
    assert!(request.try_recv().unwrap().is_none());
    let modifiers = if cfg!(target_os = "macos") { gpui::Modifiers::command() } else { gpui::Modifiers::control() };
    let center = cx.debug_bounds("ozma-panel-0").unwrap().center();
    cx.simulate_click(center, modifiers);
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["type"], "openTab");
    let Outcome::Pending(mut request) = reply(&wb, cx, json!({"session":"related","resume":true})) else { panic!() };
    at(&wb, cx, "Updated", true);
    click(cx, "ozma-save");
    assert_eq!(sent(&mut request)["operations"][0]["fields"]["title"], "Updated");
    cx.simulate_keystrokes("escape");
    assert_eq!(ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})))["target"]["name"], "card");
}

#[gpui::test]
fn committed_queries_close_onto_the_saved_record_or_fresh_action_source(cx: &mut gpui::TestAppContext) {
    for create in [true, false] {
        let (wb, cx) = fixture(cx);
        let query = json!({"type":"query","target":"modal","query":{"args":{"source":{"type":"named","ref":{"name":"receipt"}},"args":{}}}});
        let read = if create {
            ready(creation(&wb, cx, query))
        } else {
            let mut pending = open(&wb, cx, card("Projects"));
            run_action(&wb, cx);
            assert_eq!(sent(&mut pending)["type"], "action");
            ready(reply(&wb, cx, json!({"session":"related","action":{"result":query}})))
        };
        assert_eq!(read["target"]["name"], "receipt");
        let mut request = load(&wb, cx, card("Receipt"));
        click(cx, "ozma-modal-close");
        let parent = sent(&mut request);
        assert_eq!(parent["type"], "load");
        if create {
            assert_eq!(parent["target"], json!({"schema":"crm","name":"entry","args":{"id":45}}));
        } else {
            assert!(parent.get("target").is_none());
        }
    }
}

#[gpui::test]
fn redirect_chain_closes_onto_the_actual_parent_without_restarting_the_redirect(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, card("Home"));
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"start"}}), None, w, cx));
    assert_eq!(sent(&mut first)["target"]["name"], "start");
    let mut next = load(&wb, cx, redirect(json!({"ref":{"name":"next"},"target":"modal"})));
    assert_eq!(sent(&mut next)["target"]["name"], "next");
    let mut final_read = load(&wb, cx, redirect(json!({"ref":{"name":"card"}})));
    assert_eq!(sent(&mut final_read)["target"]["name"], "card");
    let mut request = load(&wb, cx, card("Card"));
    click(cx, "ozma-modal-close");
    at(&wb, cx, "Home", false);
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn delayed_reply_belongs_to_its_tab_and_an_expired_parent_is_read_again(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = card("Home");
    page["result"]["attributes"]["buttons"] = json!([{"caption":"Open","display":"desktop","ref":{"name":"card"},"target":"modal"}]);
    let mut first = open(&wb, cx, page);
    click(cx, "ozma-panel-0");
    assert_eq!(sent(&mut first)["target"]["name"], "card");
    reply(&wb, cx, json!({"session":"other","open":true,"schema":"crm","title":"Other"}));
    let Outcome::Pending(mut other) = reply(&wb, cx, json!({"session":"other","view":card("Other")})) else { panic!() };
    let mut request = load(&wb, cx, card("Card"));
    at(&wb, cx, "Other", false);
    cx.executor().advance_clock(std::time::Duration::from_secs(46));
    click(cx, "tab-name-0");
    at(&wb, cx, "Card", true);
    click(cx, "ozma-modal-close");
    let parent = sent(&mut request);
    assert_eq!(parent["type"], "load");
    assert!(parent.get("target").is_none());
    assert!(other.try_recv().unwrap().is_none());
}

#[gpui::test]
fn modal_depth_is_bounded_without_discarding_the_deepest_view(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, card("Home"));
    for i in 1..=8 {
        request = go(&wb, cx, request, &format!("card{i}"), "modal");
    }
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"too_deep"},"target":"modal"}), None, w, cx));
    assert!(request.try_recv().unwrap().is_none());
    at(&wb, cx, "card8", true);
    click(cx, "ozma-back");
    at(&wb, cx, "card7", true);
}

#[gpui::test]
fn auto_action_keeps_the_current_card_in_back_history_even_with_replace(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let initial = open(&wb, cx, card("Home"));
    let mut pending = go(&wb, cx, initial, "source", "modal");
    run_action(&wb, cx);
    assert_eq!(sent(&mut pending)["type"], "action");
    let query = json!({"ref":{"name":"result"},"target":"modal-auto","replace":true});
    assert_eq!(ready(reply(&wb, cx, json!({"session":"related","action":{"result":query}})))["target"]["name"], "result");
    let mut request = load(&wb, cx, card("Result"));
    click(cx, "ozma-back");
    assert_eq!(sent(&mut request)["target"]["name"], "source");
    let _idle = load(&wb, cx, card("Source"));
    at(&wb, cx, "Source", true);
}

#[gpui::test]
fn revoked_access_drops_cached_rows_and_their_modal_caption_before_close(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let initial = open(&wb, cx, card("Previous caption"));
    let mut pending = go(&wb, cx, initial, "card", "modal");
    assert!(cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Previous caption"));
    invalidate(&wb, cx, "access");
    assert!(!cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Previous caption"));
    assert!(pending.try_recv().unwrap().is_none());
    click(cx, "ozma-modal-close");
    let op = sent(&mut pending);
    assert_eq!(op["type"], "load");
    assert!(op.get("target").is_none());
}

#[gpui::test]
fn escape_dismisses_columns_and_local_record_before_the_window(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, card("Home"));
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"table"},"target":"modal"}), None, w, cx));
    assert_eq!(sent(&mut first)["target"]["name"], "table");
    let mut table = card("Table");
    table["result"]["attributes"]["type"] = json!("table");
    let mut pending = load(&wb, cx, table);
    click(cx, "ozma-columns");
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Table", true);
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().grid.columns.open));
    click(cx, "ozma-open-0");
    assert!(cx.debug_bounds("ozma-done").is_some());
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Table", true);
    assert!(cx.debug_bounds("ozma-done").is_none());
    cx.simulate_keystrokes("escape");
    at(&wb, cx, "Home", false);
    assert!(pending.try_recv().unwrap().is_none());
}

fn child_window(wb: &Entity<Workbench>, cx: &mut VisualTestContext, mut lookup: Request, target: &str) -> Request {
    assert_eq!(sent(&mut lookup)["target"]["name"], "lookup");
    let mut report = load(wb, cx, redirect(json!({"ref":{"name":"report"},"target":target})));
    assert_eq!(sent(&mut report)["target"]["name"], "report");
    let request = load(wb, cx, card("Report"));
    at(wb, cx, "Report", true);
    request
}

#[gpui::test]
fn child_modal_returns_to_the_loaded_parent_and_can_be_opened_again(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = project(7, "Parent", json!({"ref":{"name":"lookup"}}));
    let mut request = open(&wb, cx, parent.clone());
    for target in ["modal", "modal-auto"] {
        request = child_window(&wb, cx, request, target);
        if target == "modal" {
            click(cx, "ozma-modal-close");
        } else {
            cx.simulate_keystrokes("escape");
        }
        at(&wb, cx, "Parent", false);
        assert!(request.try_recv().unwrap().is_none());
        click(cx, "ozma-related-0-2-load");
    }
    assert_eq!(sent(&mut request)["target"]["name"], "lookup");
    let mut loaded = load(&wb, cx, card("Ordinary panel"));
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut loaded)["scope"], 0);
    let mut refreshed = load(&wb, cx, parent);
    assert_eq!(sent(&mut refreshed)["target"]["name"], "lookup", "manual loading must resume normal refresh");
}

#[gpui::test]
fn child_modal_after_eviction_restores_its_own_parent_without_a_redirect_loop(cx: &mut gpui::TestAppContext) {
    for expire in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut first = open(&wb, cx, card("Home"));
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"parent"}}), None, w, cx));
        assert_eq!(sent(&mut first)["target"]["name"], "parent");
        let parent = project(7, "Parent", json!({"ref":{"name":"lookup"}}));
        let lookup = load(&wb, cx, parent.clone());
        let mut request = child_window(&wb, cx, lookup, "modal");
        if expire {
            cx.executor().advance_clock(std::time::Duration::from_secs(46));
        } else {
            invalidate(&wb, cx, "schema");
        }
        click(cx, if expire { "ozma-back" } else { "ozma-modal-close" });
        assert_eq!(sent(&mut request)["target"]["name"], "parent");
        let mut restored = load(&wb, cx, parent.clone());
        at(&wb, cx, "Parent", false);
        assert!(restored.try_recv().unwrap().is_none());
        assert!(cx.debug_bounds("ozma-related-0-2-load").is_some());
        click(cx, "ozma-back");
        assert!(sent(&mut restored).get("target").is_none());
        let mut previous = load(&wb, cx, parent);
        assert_eq!(sent(&mut previous)["target"]["name"], "lookup", "only the returning parent defers the panel");
    }
}

#[gpui::test]
fn child_modal_does_not_suppress_a_sibling_or_a_different_lookup(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = project(7, "Parent", json!({"ref":{"name":"lookup"}}));
    parent["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"second"}));
    parent["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view","caption":false}));
    parent["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({"value":{"ref":{"name":"second"}}}));
    let lookup = open(&wb, cx, parent.clone());
    let mut request = child_window(&wb, cx, lookup, "modal");
    click(cx, "ozma-modal-close");
    assert_eq!(sent(&mut request)["type"], "load");
    let mut second = load(&wb, cx, parent);
    assert_eq!(sent(&mut second)["target"]["name"], "second");
    let mut loaded = load(&wb, cx, card("Sibling"));
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut loaded)["scope"], 0);
    let mut changed = load(&wb, cx, project(7, "Parent", json!({"ref":{"name":"lookup"},"args":{"id":9}})));
    assert_eq!(sent(&mut changed)["target"]["args"], json!({"id":9}));
}

#[gpui::test]
fn disconnect_cannot_revive_a_revoked_modal_caption(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let initial = open(&wb, cx, card("Previous caption"));
    let mut pending = go(&wb, cx, initial, "card", "modal");
    invalidate(&wb, cx, "access");
    reply(&wb, cx, json!({"session":"related","closed":true}));
    assert_eq!(sent(&mut pending), Value::Null);
    assert!(!cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Previous caption"));
}

#[gpui::test]
fn discarding_a_modal_draft_restores_only_a_current_parent(cx: &mut gpui::TestAppContext) {
    for stale in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut parent = card("Projects");
        parent["result"]["attributes"]["type"] = json!("table");
        let link = json!({"ref":{"name":"entry"},"target":"modal","new":true,"default_values":{"title":"Draft"}});
        let mut prior = open(&wb, cx, parent);
        click(cx, "ozma-check-0");
        wb.update_in(cx, |wb, window, cx| wb.ozma_link(link, None, window, cx));
        assert_eq!(sent(&mut prior)["target"]["new"], true);
        let mut page = model::records::tests::writable();
        page["result"]["attributes"] = json!({"type":"form"});
        let mut pending = load(&wb, cx, page);
        at(&wb, cx, "Draft", true);
        if stale {
            wb.update(cx, |wb, cx| wb.ozma.as_mut().unwrap().invalidate(&json!({"generation":1,"reason":"write"}), cx));
        }
        cx.simulate_keystrokes("escape");
        at(&wb, cx, "Draft", true);
        click(cx, "ozma-discard");
        if stale {
            let read = sent(&mut pending);
            assert_eq!(read["type"], "load");
            assert!(read.get("target").is_none());
        } else {
            assert!(pending.try_recv().unwrap().is_none(), "a cancelled form does not invalidate its parent");
            at(&wb, cx, "Projects", false);
            wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().grid.selected.contains(&0)));
        }
    }
}
