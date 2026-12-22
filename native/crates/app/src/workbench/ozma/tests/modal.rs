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

// Save, Don't Save, Cancel of the question about a window with changes.
#[track_caller]
fn answer(wb: &Entity<Workbench>, cx: &mut VisualTestContext, button: usize) {
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        assert!(wb.dialog_texts().expect("a question before closing").0.contains("save the changes"));
        wb.close_custom_dialog(button, cx);
    });
    cx.run_until_parked();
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
    assert!(cx.debug_bounds("ozma-back").is_none(), "the first page of a window has only Close");
    for id in ["ozma-modal-close", "ozma-modal-expand", "ozma-value-0-0"] {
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
    let request = go(&wb, cx, request, "first", "root");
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
    let mut request = go(&wb, cx, request, "list", "root");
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
    answer(&wb, cx, 2);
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
    wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"start"},"target":"root"}), None, w, cx));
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
    click(cx, "ozma-modal-close");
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
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"parent"},"target":"root"}), None, w, cx));
        assert_eq!(sent(&mut first)["target"]["name"], "parent");
        let parent = project(7, "Parent", json!({"ref":{"name":"lookup"}}));
        let lookup = load(&wb, cx, parent.clone());
        let mut request = child_window(&wb, cx, lookup, "modal");
        if expire {
            cx.executor().advance_clock(std::time::Duration::from_secs(46));
        } else {
            invalidate(&wb, cx, "schema");
        }
        click(cx, "ozma-modal-close");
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
        answer(&wb, cx, 2);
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

#[gpui::test]
fn a_clicked_link_opens_a_window_unless_its_code_names_another_target(cx: &mut gpui::TestAppContext) {
    for (layout, target, modal) in [("table", None, true), ("table", Some("root"), false), ("table", Some("top"), false), ("form", None, true), ("menu", None, false)] {
        let (wb, cx) = fixture(cx);
        let mut page = card("Projects");
        page["result"]["attributes"]["type"] = json!(layout);
        let mut request = open(&wb, cx, page);
        let mut link = json!({"ref":{"name":"card"},"args":{"id":7}});
        if let Some(target) = target {
            link["target"] = json!(target);
        }
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(link, None, w, cx));
        assert_eq!(sent(&mut request)["target"]["args"], json!({"id":7}));
        let _idle = load(&wb, cx, card("Card"));
        at(&wb, cx, "Card", modal);
    }
}

fn changed_window(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Request {
    let mut page = card("Projects");
    page["result"]["attributes"]["type"] = json!("table");
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"}}});
    let mut request = open(wb, cx, page);
    click(cx, "ozma-check-0");
    click(cx, "ozma-row-link-0");
    assert_eq!(sent(&mut request)["target"]["name"], "card");
    let request = load(wb, cx, card("Details"));
    type_in(cx, "ozma-value-0-0", "Edited");
    cx.simulate_keystrokes("escape");
    request
}

#[gpui::test]
fn saving_from_the_question_closes_onto_a_fresh_table_with_its_selection(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = changed_window(&wb, cx);
    answer(&wb, cx, 0);
    assert_eq!(sent(&mut request)["operations"][0]["fields"]["title"], "Edited");
    let read = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})));
    assert_eq!(read["type"], "load");
    assert!(read.get("target").is_none(), "the table behind the window is read again: {read}");
    let mut page = card("Edited");
    page["result"]["attributes"]["type"] = json!("table");
    let mut idle = load(&wb, cx, page);
    at(&wb, cx, "Edited", false);
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().grid.selected.contains(&0)));
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn discarding_from_the_question_returns_to_the_cached_table(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = changed_window(&wb, cx);
    answer(&wb, cx, 1);
    at(&wb, cx, "Projects", false);
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn a_window_expands_into_its_tab_with_the_draft_and_the_way_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1420.), px(900.)));
    let mut request = changed_window(&wb, cx);
    answer(&wb, cx, 2);
    wb.read_with(cx, |wb, _| {
        let name = wb.editor_name(wb.editors.active_tab().unwrap());
        assert!(name.contains("Projects"), "the tab names the page behind the window: {name}");
    });
    // A record of one field does not stretch over the page behind it.
    let window = cx.debug_bounds("ozma-modal").unwrap();
    assert!(window.size.height < px(260.) && window.size.width < px(900.), "{window:?}");
    assert!(cx.debug_bounds("ozma-save").unwrap().top() > cx.debug_bounds("ozma-value-0-0").unwrap().bottom());
    click(cx, "ozma-modal-expand");
    at(&wb, cx, "Edited", false);
    click(cx, "ozma-discard");
    click(cx, "ozma-back");
    at(&wb, cx, "Projects", false);
    assert!(request.try_recv().unwrap().is_none());
}

// The picture behind a window holds rows. Every way to lose the right to them takes it away.
#[gpui::test]
fn revoked_rows_do_not_stay_behind_an_open_window(cx: &mut gpui::TestAppContext) {
    let event = |reason: &str| json!({"session":"related","invalidate":{"reason":reason,"generation":2}});
    let cases = [
        ("write", event("write"), true),
        ("access", event("access"), false),
        ("auth", event("auth"), false),
        ("schema", event("schema"), false),
        ("offline", json!({"session":"related","realtime":{"online":false}}), false),
        ("schema page", json!({"session":"related","realtime":{"online":true,"pages":[{"kind":"schema"}]}}), false),
        ("reload", json!({"session":"related","reload":true}), false),
        ("disconnect", json!({"session":"related","closed":true}), false),
    ];
    for (name, data, kept) in cases {
        let (wb, cx) = fixture(cx);
        let mut page = card("Private row");
        page["result"]["attributes"]["type"] = json!("table");
        let first = open(&wb, cx, page);
        let mut request = go(&wb, cx, first, "card", "modal");
        let rows = |cx: &mut VisualTestContext| {
            wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().cache.backdrop().map(|b| b.table.as_ref().unwrap().shows("Private row")))
        };
        assert_eq!(rows(cx), Some(true), "{name}");
        // The cached page can go first, for example with its time to live.
        wb.update(cx, |wb, _| wb.ozma.as_mut().unwrap().cache.remove(Some(1)));
        if name == "reload" {
            click(cx, "ozma-reload");
            assert_eq!(sent(&mut request)["type"], "load");
        }
        reply(&wb, cx, data);
        assert_eq!(rows(cx).is_some(), kept, "{name}");
    }
}

#[gpui::test]
fn a_stale_action_or_a_denied_view_drops_the_rows_behind_the_window(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let first = open(&wb, cx, card("Private row"));
    let _request = go(&wb, cx, first, "card", "modal");
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(view.cache.backdrop().is_some());
        view.require_reload(0, "Denied".into(), cx);
        assert!(view.cache.backdrop().is_none());
    });
}

#[gpui::test]
fn closing_or_expanding_a_window_keeps_no_rows(cx: &mut gpui::TestAppContext) {
    for button in ["ozma-modal-close", "ozma-modal-expand"] {
        let (wb, cx) = fixture(cx);
        let first = open(&wb, cx, card("Home"));
        let _request = go(&wb, cx, first, "card", "modal");
        click(cx, button);
        wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().cache.backdrop().is_none(), "{button}"));
    }
}

fn projects(rows: i64) -> Value {
    let mut page = project(7, "Row", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","title":"Projects"});
    page["result"]["rows"] = Value::Array((1..=rows).map(|id| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":format!("Row {id}")},{"value":"new"},{}]})
    }).collect());
    page
}

#[gpui::test]
fn open_record_is_a_window_over_its_table_and_keeps_staged_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, projects(3));
    click(cx, "ozma-open-1");
    let window = cx.debug_bounds("ozma-modal").expect("Open Record opens a window");
    assert!(window.contains(&cx.debug_bounds("ozma-value-1-0").unwrap().center()));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.window_title(view.model_at(0).unwrap(), 1), "Row 2");
    });
    assert!(cx.debug_bounds("ozma-done").is_none() && cx.debug_bounds("ozma-back").is_none());
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().cache.backdrop().is_some()));
    type_in(cx, "ozma-value-1-0", "Edited");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-modal").is_none() && cx.debug_bounds("ozma-table-row-1").is_some());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(wb.dialog_texts().is_none(), "the table keeps the change, so there is nothing to ask");
        assert!(view.dirty() && view.model_at(0).unwrap().value(1, 0) == "Edited" && view.cache.backdrop().is_none());
    });
    click(cx, "ozma-save");
    assert_eq!(sent(&mut request)["operations"][0]["fields"]["title"], "Edited");
}

#[gpui::test]
fn open_record_expands_into_the_page_until_it_is_closed(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _request = open(&wb, cx, projects(2));
    click(cx, "ozma-open-0");
    click(cx, "ozma-modal-expand");
    assert!(cx.debug_bounds("ozma-modal").is_none());
    click(cx, "ozma-done");
    click(cx, "ozma-open-1");
    assert!(cx.debug_bounds("ozma-modal").is_some());
}

#[gpui::test]
fn the_save_key_saves_a_window_and_the_table_returns_to_its_scroll_position(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = projects(60);
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"}}});
    let mut request = open(&wb, cx, page.clone());
    let place = gpui::ListOffset { item_ix: 24, offset_in_item: px(5.) };
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to(place);
        cx.notify();
    });
    click(cx, "ozma-row-link-26");
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 27);
    let mut request = load(&wb, cx, card("Details"));
    // The save command works while the field still has the caret.
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Edited");
    let save = if cfg!(target_os = "macos") { "cmd-s" } else { "ctrl-s" };
    cx.simulate_keystrokes(save);
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["operations"][0]["fields"]["title"], "Edited");
    let read = ready(reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})));
    assert_eq!(read["target"]["name"], "card");
    let mut request = load(&wb, cx, card("Edited"));
    at(&wb, cx, "Edited", true);
    // Writes from the worker retire the cached table. It is read again, at its old place.
    wb.update(cx, |wb, cx| wb.ozma.as_mut().unwrap().invalidate(&json!({"generation":1,"reason":"write"}), cx));
    click(cx, "ozma-modal-close");
    assert_eq!(sent(&mut request)["type"], "load");
    let _idle = load(&wb, cx, page);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.list.logical_scroll_top(), place));
}

#[gpui::test]
fn the_table_behind_a_window_keeps_its_columns_colors_and_chips(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = projects(2);
    page["info"]["columns"][1]["valueType"] = json!({"type":"enum","values":["new"]});
    page["result"]["columnAttributes"][1] = json!({"visible":true});
    page["result"]["rows"][0]["attributes"] = json!({"cell_color":"#F2BCAF"});
    page["result"]["rows"][0]["values"][1]["attributes"] = json!({"cell_variant":"success"});
    let _request = open(&wb, cx, page);
    cx.simulate_resize(size(px(1420.), px(720.)));
    cx.run_until_parked();
    let column = cx.debug_bounds("ozma-column-1").unwrap();
    click(cx, "ozma-open-1");
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let still = view.cache.backdrop().unwrap().table.as_ref().unwrap();
        assert_eq!(still.width(1), f32::from(column.size.width));
        let live = |col| wb.ozma_cell_tint(view.model.as_ref().unwrap(), 0, col);
        assert!(live(0).fill.is_some() && live(0) != live(1));
        assert_eq!([0, 1].map(|col| wb.ozma_paint(still.paint(0, col))), [live(0), live(1)]);
        assert!(still.chip(0, 1), "an option stays a chip");
    });
}
