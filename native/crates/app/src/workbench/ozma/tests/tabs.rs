use super::*;
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

fn invoke(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
    wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx))
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, session: &str, title: &str) {
    let args = json!({"state":"unpublished"});
    let Outcome::Ready(Ok(op)) = invoke(wb, cx, json!({"session":session,"open":true,"title":title,"schema":"crm","args":args})) else {
        panic!("opening a second UserView must keep the first one alive")
    };
    assert_eq!(op["type"], "load");
    assert_eq!(op["args"], args);
}

fn load(wb: &Entity<Workbench>, cx: &mut VisualTestContext, session: &str, page: Value) -> Request {
    let Outcome::Pending(rx) = invoke(wb, cx, json!({"session":session,"view":page})) else {
        panic!("missing request channel for {session}")
    };
    cx.run_until_parked();
    rx
}

fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("no request sent").unwrap()
}

fn score(wb: &Entity<Workbench>, cx: &mut VisualTestContext, value: &str) {
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(0, 0, Some(value)).unwrap();
        view.changed(cx);
        cx.notify();
    });
}

#[gpui::test]
fn independent_tabs_accept_out_of_order_replies_without_reopening_the_selected_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "first-session", "Deals");
    open(&wb, cx, "second-session", "Tasks");
    let mut tasks = load(&wb, cx, "second-session", model::tests::response());
    score(&wb, cx, "12");
    let mut deals = load(&wb, cx, "first-session", model::tests::response());
    wb.update(cx, |wb, _| {
        let tabs = &wb.editors.editors;
        assert_eq!(tabs.len(), 2);
        assert_ne!(tabs[0].document().path, tabs[1].document().path);
        for tab in tabs {
            let doc = tab.document();
            assert_eq!(doc.scheme, SCHEME);
            assert!(doc.path.to_str().unwrap().strip_prefix("UserView-").unwrap().parse::<u64>().is_ok());
        }
        assert_eq!(wb.editor_name(&tabs[0]), "Deals");
        assert_eq!(wb.editor_name(&tabs[1]), "Tasks");
        assert!(!wb.tab_shows_dirty(0) && wb.tab_shows_dirty(1));
        assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 0), 12);
    });
    click(cx, "tab-name-0");
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut deals)["type"], "load");
    click(cx, "tab-name-1");
    let mut refreshed = load(&wb, cx, "first-session", model::tests::response());
    assert!(tasks.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().session, "second-session"));
    click(cx, "tab-action-0");
    assert_eq!(sent(&mut refreshed), Value::Null);
    assert!(tasks.try_recv().unwrap().is_none());
    assert!(matches!(invoke(&wb, cx, json!({"session":"first-session","view":model::tests::response()})), Outcome::Ready(Ok(Value::Null))));
    wb.update(cx, |wb, _| {
        assert_eq!(wb.editors.all_tabs().count(), 1);
        assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 0), 12);
    });
}

#[gpui::test]
fn inactive_tab_save_revert_and_atomic_disconnect_target_their_documents(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Deals");
    let mut first = load(&wb, cx, "one", model::tests::response());
    score(&wb, cx, "11");
    open(&wb, cx, "two", "Deals");
    let mut second = load(&wb, cx, "two", model::tests::response());
    let disconnect = json!({"session":"two","disconnect":true,"sessions":["two","one"]});
    assert!(matches!(invoke(&wb, cx, disconnect.clone()), Outcome::Ready(Ok(Value::Bool(false)))));
    assert!(second.try_recv().unwrap().is_none());
    let mut saved = wb.update(cx, |wb, cx| wb.save_editor(0, cx));
    assert_eq!(sent(&mut first)["operations"][0]["fields"], json!({"score":11}));
    assert!(second.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, window, cx| {
        wb.close_editors(vec![0], window, cx);
        assert_eq!(wb.editors.all_tabs().count(), 2);
        if wb.dialog_texts().is_some() {
            wb.close_custom_dialog(0, cx);
        }
    });
    let Outcome::Pending(mut retry) = invoke(&wb, cx, json!({"session":"one","error":"Rejected"})) else { panic!() };
    assert_eq!(saved.try_recv(), Ok(Some(false)));
    score(&wb, cx, "22");
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.dirty_working_copy_count(), 2);
        wb.revert_editor(0, cx);
        assert!(!wb.tab_shows_dirty(0) && wb.tab_shows_dirty(1));
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model.as_ref().unwrap().value(0, 0), 22);
        wb.revert_editor(1, cx);
    });
    assert!(matches!(invoke(&wb, cx, disconnect), Outcome::Ready(Ok(Value::Bool(true)))));
    assert_eq!(sent(&mut retry), Value::Null);
    assert_eq!(sent(&mut second), Value::Null);
}

#[gpui::test]
fn save_all_confirms_each_tab_once_and_file_only_saves_skip_both(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::tests::response();
    page["result"]["columnAttributes"] = json!([{"save_confirm":{"message":"Update the score?"}}]);
    open(&wb, cx, "one", "Sales");
    let mut first = load(&wb, cx, "one", page.clone());
    score(&wb, cx, "13");
    open(&wb, cx, "two", "Support");
    let mut second = load(&wb, cx, "two", page);
    score(&wb, cx, "24");
    let mut saves = wb.update(cx, |wb, cx| {
        assert!(wb.save_file_editors(true, cx).is_empty());
        assert!(wb.dialog_texts().is_none());
        wb.save_all_editors(true, cx)
    });
    assert_eq!(saves.len(), 2);
    assert!(first.try_recv().unwrap().is_none() && second.try_recv().unwrap().is_none());
    for _ in 0..2 {
        wb.update(cx, |wb, cx| {
            assert!(wb.dialog_texts().unwrap().1.contains("Update the score?"));
            wb.close_custom_dialog(0, cx);
        });
        cx.run_until_parked();
    }
    assert_eq!(sent(&mut first)["operations"][0]["fields"], json!({"score":13}));
    assert_eq!(sent(&mut second)["operations"][0]["fields"], json!({"score":24}));
    for session in ["two", "one"] {
        let Outcome::Ready(Ok(op)) = invoke(&wb, cx, json!({"session":session,"results":[{"type":"update","id":1}]})) else { panic!() };
        assert_eq!(op["type"], "load");
    }
    assert!(saves.iter_mut().all(|rx| rx.try_recv() == Ok(Some(true))));
    wb.update(cx, |wb, _| {
        assert!(wb.dialog_texts().is_none());
        assert_eq!(wb.dirty_working_copy_count(), 0);
        assert_eq!(wb.ozma.as_ref().unwrap().session, "two");
    });
}

#[gpui::test]
fn split_does_not_duplicate_live_views_and_moving_preserves_their_channels(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Table");
    let mut page = model::tests::response();
    page["result"]["attributes"]["type"] = "table".into();
    let mut first = load(&wb, cx, "one", page);
    let source = wb.update_in(cx, |wb, w, cx| {
        let source = wb.editors.id;
        wb.execute_command("workbench.action.splitEditorRight", vec![], w, cx);
        assert_ne!(wb.editors.id, source);
        assert!(wb.editors.active_tab().is_none());
        assert_eq!(wb.editors.all_tabs().count(), 1);
        source
    });
    open(&wb, cx, "two", "Form");
    let mut second = load(&wb, cx, "two", model::tests::response());
    click(cx, "ozma-check-0");
    wb.update_in(cx, |wb, w, cx| {
        assert_eq!(wb.editors.id, source);
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.session, "one");
        assert!(view.grid.selected.contains(&0));
        wb.execute_command("workbench.action.moveEditorToRightGroup", vec![], w, cx);
        assert_ne!(wb.editors.id, source);
        assert_eq!(wb.editors.editors.len(), 2);
        assert!(wb.ozma.as_ref().unwrap().grid.selected.contains(&0));
    });
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut first)["type"], "load");
    assert!(second.try_recv().unwrap().is_none());
}

#[gpui::test]
fn leaving_a_tab_pauses_search_and_trust_revocation_stops_all_channels_immediately(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Table");
    let mut page = model::tests::response();
    page["result"]["attributes"]["type"] = "table".into();
    let mut first = load(&wb, cx, "one", page.clone());
    click(cx, "ozma-input");
    cx.simulate_input("north");
    open(&wb, cx, "two", "Table");
    let mut second = load(&wb, cx, "two", page.clone());
    let advance = |cx: &mut VisualTestContext| {
        cx.executor().advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
    };
    advance(cx);
    assert!(first.try_recv().unwrap().is_none() && second.try_recv().unwrap().is_none());
    click(cx, "tab-name-0");
    advance(cx);
    assert_eq!(sent(&mut first)["search"], "north");
    let mut idle = load(&wb, cx, "one", page);
    score(&wb, cx, "41");
    wb.update_in(cx, |wb, w, cx| {
        wb.workspace_trust.enabled = true;
        wb.set_workspace_trust(false, w, cx);
        assert!(!wb.workspace_trust.is_trusted());
        assert_eq!(sent(&mut idle), Value::Null);
        assert_eq!(sent(&mut second), Value::Null);
        assert!(wb.ozma.as_ref().is_none_or(|view| matches!(view.phase, Phase::Closed)));
        assert_eq!(wb.save_ozma(cx).try_recv(), Ok(Some(false)));
    });
}

fn enable_custom_dialogs(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, _| {
        wb.skip_dialogs = false;
        let config = &mut wb.settings.lock().unwrap().configuration;
        let mut local = config.local_user.clone();
        local.set_value("window.dialogStyle", json!("custom"));
        config.compare_and_update_local_user(local);
    });
}

fn start_quit(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> std::rc::Rc<std::cell::Cell<bool>> {
    enable_custom_dialogs(wb, cx);
    let done = std::rc::Rc::new(std::cell::Cell::new(false));
    let completed = done.clone();
    wb.update_in(cx, |wb, w, cx| wb.shutdown(crate::workbench::lifecycle::ShutdownReason::Quit, w, cx, move |_, _, _| completed.set(true)));
    cx.run_until_parked();
    assert!(wb.read_with(cx, |wb, _| wb.dialog_texts().is_some()));
    done
}

#[gpui::test]
fn review_quit_never_loses_a_new_draft_while_a_background_save_finishes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales");
    let mut first = load(&wb, cx, "one", model::tests::response());
    score(&wb, cx, "11");
    open(&wb, cx, "two", "Tasks");
    let mut second = load(&wb, cx, "two", model::tests::response());
    let done = start_quit(&wb, cx);
    wb.update(cx, |wb, cx| wb.close_custom_dialog(0, cx));
    cx.run_until_parked();
    assert_eq!(sent(&mut first)["type"], "save");
    score(&wb, cx, "22");
    invoke(&wb, cx, json!({"session":"one","results":[{"type":"update","id":1}]}));
    cx.run_until_parked();
    assert!(!done.get(), "the confirmation was for Sales only");
    assert!(second.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| assert!(wb.tab_shows_dirty(1)));
}

#[gpui::test]
fn quit_rechecks_every_window_before_draining_extension_locks(cx: &mut gpui::TestAppContext) {
    let (first, _sales) = {
        let (wb, cx) = fixture(cx);
        open(&wb, cx, "one", "Sales");
        let sales = load(&wb, cx, "one", model::tests::response());
        (wb, sales)
    };
    let (second, cx) = fixture(cx);
    open(&second, cx, "two", "Tasks");
    let _tasks = load(&second, cx, "two", model::tests::response());
    enable_custom_dialogs(&second, cx);
    score(&second, cx, "22");
    let (done, mut quit) = oneshot::channel();
    second.update_in(cx, |_, w, cx| {
        cx.spawn_in(w, async move |_, cx| {
            let _ = done.send(crate::workbench::lifecycle::quit_all_windows(cx).await);
        })
        .detach();
    });
    cx.run_until_parked();
    assert!(second.read_with(cx, |wb, _| wb.dialog_texts().is_some()));
    score(&first, cx, "11");
    second.update(cx, |wb, cx| wb.close_custom_dialog(1, cx));
    cx.run_until_parked();
    assert_eq!(quit.try_recv(), Ok(Some(false)));
    assert!(first.read_with(cx, |wb, _| wb.tab_shows_dirty(0)));
    first.update(cx, |wb, cx| {
        let lock = wb.handle_extension_lock("$acquireExtensionLock", &[json!("after-quit"), json!("pub.ext")], cx);
        assert!(matches!(lock, Outcome::Ready(Ok(_))), "a vetoed quit must leave the extension host usable");
        drop(wb.handle_extension_lock("$releaseExtensionLock", &[json!("after-quit")], cx));
    });
}

#[gpui::test]
fn review_dont_save_only_covers_the_revision_in_the_prompt(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales");
    let mut request = load(&wb, cx, "one", model::tests::response());
    score(&wb, cx, "11");
    let done = start_quit(&wb, cx);
    score(&wb, cx, "12");
    wb.update(cx, |wb, cx| wb.close_custom_dialog(1, cx));
    cx.run_until_parked();
    assert!(!done.get());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn review_cancel_close_in_open_editors_keeps_the_activated_group_and_its_draft(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    enable_custom_dialogs(&wb, cx);
    open(&wb, cx, "first", "Sales");
    let _sales = load(&wb, cx, "first", model::tests::response());
    score(&wb, cx, "11");
    wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("workbench.action.splitEditorRight", vec![], w, cx)));
    open(&wb, cx, "second", "Tasks");
    let _tasks = load(&wb, cx, "second", model::tests::response());
    wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("workbench.files.action.focusOpenEditorsView", vec![], w, cx)));
    cx.run_until_parked();
    let position = cx.debug_bounds("open-editors-row-1").expect("Sales row").center();
    cx.simulate_event(gpui::MouseDownEvent { position, button: gpui::MouseButton::Middle, first_mouse: false, click_count: 1, modifiers: Default::default() });
    cx.simulate_event(gpui::MouseUpEvent { position, button: gpui::MouseButton::Middle, click_count: 1, modifiers: Default::default() });
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        assert!(wb.dialog_texts().unwrap().0.contains("Sales"));
        wb.close_custom_dialog(2, cx);
    });
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editor_name(wb.editors.active_tab().unwrap()), "Sales");
        assert_eq!(wb.ozma.as_ref().unwrap().session, "first");
        assert!(wb.tab_shows_dirty(0));
        assert!(wb.active_editor_type().is_none(), "Reopen With must not replace a live UserView");
    });
}

#[gpui::test]
fn review_wheel_scrolls_an_inactive_table_without_selecting_it(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "first", "Sales");
    let mut page = model::tests::response();
    page["result"]["attributes"]["type"] = "table".into();
    page["result"]["rows"] = Value::Array(vec![page["result"]["rows"][0].clone(); 50]);
    let _sales = load(&wb, cx, "first", page);
    wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("workbench.action.splitEditorRight", vec![], w, cx)));
    open(&wb, cx, "second", "Tasks");
    let _tasks = load(&wb, cx, "second", model::tests::response());
    let list = wb.read_with(cx, |wb, _| wb.ozma.get(wb.ozma.session("first").unwrap()).unwrap().grid.list.clone());
    let position = list.viewport_bounds().center();
    cx.simulate_event(gpui::ScrollEvent {
        position,
        delta: gpui::ScrollDelta::Pixels(gpui::point(gpui::px(0.), gpui::px(-120.))),
        touch_phase: gpui::TouchPhase::Moved,
        ..Default::default()
    });
    cx.run_until_parked();
    assert!(list.logical_scroll_top().item_ix > 0);
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().session, "second"));
}

#[gpui::test]
fn review_closing_an_auxiliary_window_preserves_an_in_flight_server_action(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales");
    let mut page = model::tests::response();
    page["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"submit"}}]);
    let mut request = load(&wb, cx, "one", page);
    wb.update_in(cx, |wb, w, cx| {
        let action = wb.ozma.as_ref().unwrap().model.as_ref().unwrap().first_action();
        wb.ozma_submit(Some(AfterSave::Action(action)), cx);
        drop(wb.execute_command("workbench.action.moveEditorToNewWindow", vec![], w, cx));
    });
    assert_eq!(sent(&mut request)["type"], "action");
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        let part = wb.auxiliary_windows.part_ids().next().unwrap();
        wb.close_auxiliary_window(part, cx);
    });
    cx.run_until_parked();
    let Outcome::Ready(Ok(next)) = invoke(&wb, cx, json!({"session":"one","action":{}})) else { panic!() };
    assert_eq!(next["type"], "load");
    wb.read_with(cx, |wb, _| assert_eq!(wb.editors.all_tabs().count(), 1));
}

#[gpui::test]
fn review_tab_names_distinguish_duplicates_and_follow_navigation_without_arguments(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::tests::response();
    page["result"]["attributes"]["title"] = json!({"message":"Balance","schema":"crm"});
    open(&wb, cx, "first", "crm.sales · Draft");
    let _first = load(&wb, cx, "first", page.clone());
    open(&wb, cx, "second", "crm.sales · Draft");
    let mut second = load(&wb, cx, "second", page);
    wb.update_in(cx, |wb, w, cx| {
        let names: Vec<_> = wb.editors.editors.iter().map(|editor| wb.editor_name(editor)).collect();
        assert_ne!(names[0], names[1]);
        assert!(names.iter().all(|name| name.contains("Balance") && name.contains("Draft")));
        wb.ozma_link(json!({"ref":{"name":"details"},"args":{"other":"private"},"target":"root"}), None, w, cx);
    });
    assert_eq!(sent(&mut second)["target"]["name"], "details");
    let _details = load(&wb, cx, "second", model::tests::response());
    wb.read_with(cx, |wb, _| {
        let title = wb.editor_name(wb.editors.active_tab().unwrap());
        assert!(title.contains("details") && title.contains("Draft"));
        assert!(!title.contains("private") && !title.contains("second"));
    });
}

#[gpui::test]
fn review_copy_to_window_skips_live_tabs_and_preserves_the_selected_file(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales");
    let _request = load(&wb, cx, "one", model::tests::response());
    wb.update_in(cx, |wb, w, cx| {
        drop(wb.execute_command("workbench.action.copyEditorToNewWindow", vec![], w, cx));
        assert!(wb.auxiliary_windows.part_ids().next().is_none());
        for name in ["a.rs", "b.rs"] {
            let document = TextDocument::from_text("untitled", Path::new(name), "", "utf8".into(), None, &wb.languages, &wb.settings.lock().unwrap());
            wb.editors.open(document, false);
        }
        wb.editors.activate(1);
        wb.editors_changed(cx);
        drop(wb.execute_command("workbench.action.copyEditorGroupToNewWindow", vec![], w, cx));
        assert_eq!(wb.editors.editors.len(), 2);
        assert_eq!(wb.editors.active_tab().unwrap().document().name(), "a.rs");
        assert_eq!(wb.editors.all_tabs().filter(|e| e.document().scheme == SCHEME).count(), 1);
    });
}

#[gpui::test]
fn link_tab_modified_click_keeps_a_dirty_parent_and_resumes_its_reply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales · Draft");
    let mut page = model::tests::response();
    page["result"]["attributes"]["buttons"] = json!([{
        "caption":"Create","display":"desktop","ref":{"schema":"other","name":"customer"},"args":{"owner":7},"new":true,"default_values":{"title":"From Sales"}
    }]);
    let mut parent = load(&wb, cx, "one", page);
    score(&wb, cx, "22");
    cx.run_until_parked();
    let modifiers = gpui::Modifiers { platform: cfg!(target_os = "macos"), control: !cfg!(target_os = "macos"), ..Default::default() };
    let center = cx.debug_bounds("ozma-panel-0").unwrap().center();
    cx.simulate_click(center, modifiers);
    cx.run_until_parked();
    let op = sent(&mut parent);
    let target = json!({"schema":"other","name":"customer","args":{"owner":7},"new":true});
    assert_eq!(op["type"], "openTab");
    assert_eq!(op["target"], target);
    assert_eq!(op["defaults"], json!({"title":"From Sales"}));
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().idle()));
    let child = json!({"open":true,"session":"child","schema":"other","target":target,"args":target["args"],"defaults":op["defaults"]});
    let Outcome::Ready(Ok(load_child)) = invoke(&wb, cx, child) else { panic!("missing child request") };
    assert_eq!(load_child["target"], target);
    let mut child = load(&wb, cx, "child", model::records::tests::writable());
    let Outcome::Pending(mut resumed) = invoke(&wb, cx, json!({"session":"one","resume":true})) else { panic!("parent reply was lost") };
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.session, "child");
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "From Sales");
    });
    click(cx, "tab-name-0");
    wb.read_with(cx, |wb, _| {
        let parent = wb.ozma.as_ref().unwrap();
        assert!(parent.history.is_empty() && parent.route.target.is_none() && parent.dirty());
    });
    click(cx, "ozma-save");
    assert_eq!(sent(&mut resumed)["operations"][0]["fields"], json!({"score":22}));
    assert!(child.try_recv().unwrap().is_none());
}

#[gpui::test]
fn link_tab_context_menu_uses_the_current_cell_and_ignores_a_stale_menu(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one", "Sales");
    let mut page = model::tests::response();
    page["result"]["columnAttributes"] = json!([{"link":{"ref":{"name":"contact"}}},{},{},{}]);
    let mut request = load(&wb, cx, "one", page);
    for stale in [true, false] {
        let center = cx.debug_bounds("ozma-link-0-0").unwrap().center();
        cx.simulate_mouse_down(center, gpui::MouseButton::Right, gpui::Modifiers::none());
        cx.run_until_parked();
        let item = wb.read_with(cx, |wb, _| {
            let menu = wb.context_menu.as_ref().expect("missing link context menu");
            menu.levels[0].actions.iter().position(|action| {
                matches!(action, crate::menus::MenuAction::Command { title, enabled: true, .. } if title == "Open in New Tab")
            }).expect("missing Open in New Tab")
        });
        if stale {
            score(&wb, cx, "19");
        }
        wb.update_in(cx, |wb, w, cx| wb.run_context_menu_item(0, item, false, w, cx));
        cx.run_until_parked();
        if stale {
            assert!(request.try_recv().unwrap().is_none());
        }
    }
    let op = sent(&mut request);
    assert_eq!(op["type"], "openTab");
    assert_eq!(op["target"], json!({"schema":"crm","name":"contact","args":{"id":19}}));
    let Outcome::Pending(mut retry) = invoke(&wb, cx, json!({"session":"one","resume":true,"error":"Could not open tab"})) else { panic!("missing retry channel") };
    click(cx, "ozma-save");
    assert_eq!(sent(&mut retry)["operations"][0]["fields"], json!({"score":19}));
}
