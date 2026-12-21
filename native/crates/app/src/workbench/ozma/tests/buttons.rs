//! UserViewCommon.vue::attrButtons, BaseUserView.ts::creationButtons and buttons.ts.
use super::*;
use crate::menus::MenuAction;

#[gpui::test]
fn legacy_panel_keeps_submenus_and_discards_missing_names_and_stale_clicks(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", Value::Null);
    page["result"]["attributes"]["buttons"] = json!([{"display":"desktop","caption":"Wrong","ref":{"name":"wrong"}}]);
    page["result"]["attributes"]["panel_buttons"] = json!([{"name":"Status","actions":[
        {"name":null,"ref":{"name":"unnamed"}}, {"name":"Hidden","visible":false,"ref":{"name":"hidden"}},
        {"name":"Set","actions":[{"name":"Archive","ref":{"name":"archive"},"args":{"mode":"old"}}]},
        {"name":"Locked","disabled":true,"actions":[{"name":"Delete","action":{"schema":"crm","name":"delete"}}]}
    ]}]);
    let mut request = open(&wb, cx, page);
    for stale in [true, false] {
        click(cx, "ozma-panel-0");
        wb.update(cx, |wb, _| {
            let items = &wb.context_menu.as_ref().expect("expected a dropdown").levels[0].actions;
            assert!(matches!(&items[..], [MenuAction::Submenu { title, .. }, MenuAction::Command { enabled:false, .. }] if title == "Set"));
            if stale {
                wb.ozma.as_mut().unwrap().revision += 1;
            }
        });
        cx.simulate_keystrokes("down right enter");
        cx.run_until_parked();
        if stale {
            assert!(request.try_recv().unwrap().is_none());
        }
    }
    assert_eq!(sent(&mut request)["target"], json!({"schema":"crm","name":"archive","args":{"mode":"old"}}));
}

#[gpui::test]
fn overflow_respects_empty_legacy_panels_and_opens_links_in_tabs(cx: &mut gpui::TestAppContext) {
    for legacy in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Parent", Value::Null);
        let attrs = &mut page["result"]["attributes"];
        attrs["buttons"] = json!([{"caption":"History","ref":{"name":"history"}}]);
        if legacy {
            attrs["panel_buttons"] = json!([]);
            attrs["extra_actions"] = json!([{"name":"More","ref":{"name":"extra"}}]);
        }
        let mut pending = open(&wb, cx, page);
        assert!(cx.debug_bounds("ozma-panel-0").is_none());
        click(cx, "ozma-actions");
        let origin = wb.read_with(cx, |wb, _| {
            let menu = &wb.context_menu.as_ref().unwrap().levels[0];
            let [MenuAction::Command { .. }, MenuAction::Separator, MenuAction::Command { id, .. }] = menu.actions.as_slice() else {
                panic!("expected one CRM command followed by import")
            };
            assert_eq!(id, "ozma.importCsv");
            menu.origin
        });
        cx.executor().advance_clock(std::time::Duration::from_millis(101));
        cx.run_until_parked();
        let modifier = if cfg!(target_os = "macos") { gpui::Modifiers::command() } else { gpui::Modifiers::control() };
        cx.simulate_click(origin + gpui::point(gpui::px(30.), gpui::px(17.)), modifier);
        cx.run_until_parked();
        let op = sent(&mut pending);
        assert_eq!(op["type"], "openTab");
        assert_eq!(op["target"]["name"], if legacy { "extra" } else { "history" });
    }
}

#[gpui::test]
fn create_menu_uses_the_chosen_defaults_and_the_source_schema(cx: &mut gpui::TestAppContext) {
    for nested in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(11, "Task", Value::Null);
        let attrs = &mut page["result"]["attributes"];
        attrs["type"] = "table".into();
        attrs["create_link"] = json!({"name":"fallback"});
        attrs["create_buttons"] = json!([{"caption":"Task","ref":{"name":"task"},"default_values":{"title":"New"}}]);
        if !nested {
            attrs["create_buttons"].as_array_mut().unwrap().extend([
                json!({"caption":"Note","ref":{"name":"note"},"default_values":{"title":"Note"}}),
                json!({"caption":"Event","ref":{"name":"event"},"new":false}),
            ]);
        }
        let mut pending = if nested {
            let mut first = open(&wb, cx, project(7, "Parent", json!({"ref":{"schema":"other","name":"tasks"}})));
            assert_eq!(sent(&mut first)["target"]["schema"], "other");
            load(&wb, cx, page)
        } else {
            open(&wb, cx, page)
        };
        click(cx, if nested { "ozma-child-1-create-link" } else { "ozma-create-link" });
        wb.read_with(cx, |wb, _| assert_eq!(wb.context_menu.as_ref().unwrap().levels[0].actions.len(), if nested { 1 } else { 3 }));
        cx.simulate_keystrokes(if nested { "down enter" } else { "down down enter" });
        cx.run_until_parked();
        let (schema, name, title) = if nested { ("other", "task", "New") } else { ("crm", "note", "Note") };
        assert_eq!(sent(&mut pending)["target"], json!({"schema":schema,"name":name,"args":{},"new":true}));
        let _save = load(&wb, cx, model::records::tests::writable());
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), title));
    }
}

#[gpui::test]
fn selected_actions_use_entry_values_and_preserve_explicit_ids(cx: &mut gpui::TestAppContext) {
    for explicit in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "First", Value::Null);
        let attrs = &mut page["result"]["attributes"];
        attrs["type"] = "table".into();
        attrs["buttons"] = json!([]);
        attrs["panel_buttons"] = json!([{
            "name":"Submit","action":{"schema":"crm","name":"submit"},"display":if explicit { "selectionPanel" } else { "selection_panel" },
            "args":{"stage":"ready"},"confirm":{"message":"Submit entries?"}
        }]);
        if explicit {
            attrs["panel_buttons"][0]["args"]["ids"] = json!([99]);
        }
        page["result"]["columnAttributes"][0] = json!({"entry_id":true});
        page["result"]["rows"].as_array_mut().unwrap().push(project(9, "Second", Value::Null)["result"]["rows"][0].take());
        let mut pending = open(&wb, cx, page);
        assert!(cx.debug_bounds("ozma-action-None-0").is_none());
        click(cx, "ozma-check-1");
        click(cx, "ozma-check-0");
        click(cx, "ozma-action-None-0");
        wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().1.contains("Submit entries?")));
        assert!(pending.try_recv().unwrap().is_none());
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        let ids = if explicit { json!([99]) } else { json!(["Second","First"]) };
        assert_eq!(sent(&mut pending)["args"], json!({"stage":"ready","ids":ids}));
    }
}

#[gpui::test]
fn form_buttons_survive_a_fieldless_block_and_cells_keep_original_arguments(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = project(7, "Parent", Value::Null);
    page["result"]["attributes"]["block_sizes"] = json!([6,6]);
    page["result"]["attributes"]["form_buttons"] = json!([{"form_block":1,"actions":[
        {"name":"Print","variant":"primary","ref":{"name":"report"},"args":{"format":"full"}}
    ]}]);
    page["userStrings"] = json!({"crm":{"Open":"Abrir","Ready":"Pronto?"}});
    page["result"]["columnAttributes"][2] = json!({"control":"buttons"});
    page["result"]["rows"][0]["values"][2]["value"] = json!([{
        "caption":{"schema":"crm","message":"Open"},"action":{"schema":"crm","name":"show"},"confirm":{"message":{"schema":"crm","message":"Ready"}}
    }]);
    let mut request = open(&wb, cx, page);
    assert!(cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Abrir"));
    click(cx, "ozma-value-0-2-0");
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().1.contains("Pronto?")));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-form-buttons-0-0-0");
    assert_eq!(sent(&mut request)["target"], json!({"schema":"crm","name":"report","args":{"format":"full"}}));
}

// links.ts::attrToLink selects exactly one destination. Dispatch must not
// reconsider the other destinations or remove identically named arguments.
#[test]
fn button_links_keep_only_the_selected_destination() {
    use crate::workbench::ozma::buttons::Kind;

    let mut page = project(7, "Parent", Value::Null);
    let action = json!({"schema":"crm","name":"archive"});
    let args = json!({"action":"preview","href":"label"});
    page["result"]["attributes"]["buttons"] = json!([
        {"caption":"Open","href":"https://example.org","action":action},
        {"caption":"History","ref":{"name":"history"},"args":args,"href":"https://example.org","action":action},
        {"caption":"Archive","action":action,"args":args}
    ]);
    let model = Model::parse(&page).unwrap();
    let mut buttons = model.attr_buttons();
    let mut next = |kind| {
        let button = buttons.next().unwrap();
        assert_eq!(button.kind, kind);
        model.button_link(button, &Default::default()).unwrap()
    };
    let href = next(Kind::Href);
    assert_eq!(href["href"], "https://example.org");
    assert!(href.get("action").is_none());
    let query = next(Kind::Query);
    assert_eq!(query["ref"]["name"], "history");
    assert_eq!(query["args"], args);
    assert!(query.get("action").is_none() && query.get("href").is_none());
    let command = next(Kind::Action);
    assert_eq!(command["action"], action);
    assert_eq!(command["args"], args);
}

#[gpui::test]
fn read_only_nested_cell_query_cannot_become_a_server_action(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = project(7, "Parent", json!({"ref":{"schema":"other","name":"tasks"}}));
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view","read_only":true});
    let mut first = open(&wb, cx, parent);
    assert_eq!(sent(&mut first)["target"]["name"], "tasks");
    let mut child = project(11, "Task", Value::Null);
    child["result"]["columnAttributes"][2] = json!({"control":"buttons"});
    child["result"]["rows"][0]["values"][2]["value"] = json!([
        {"caption":"History","ref":{"name":"history"},"args":{"mode":"summary"},"action":{"schema":"crm","name":"archive"}},
        {"caption":"Archive","action":{"schema":"crm","name":"archive"}}
    ]);
    let mut pending = load(&wb, cx, child);
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().can_edit_at(1)));
    assert!(cx.debug_bounds("ozma-child-1-value-0-2-1").is_none());
    click(cx, "ozma-child-1-value-0-2-0");
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().is_none()));
    assert_eq!(sent(&mut pending)["target"], json!({"schema":"other","name":"history","args":{"mode":"summary"}}));
}

#[gpui::test]
fn selection_keeps_desktop_groups_in_more_and_uses_ids_from_their_table(cx: &mut gpui::TestAppContext) {
    for nested in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        page["result"]["attributes"] = json!({"type":"table","buttons":[
            {"caption":"Batch","display":"desktop","buttons":[
                {"caption":"Send","display":"selection_panel","action":{"schema":"crm","name":"send"}}
            ]}
        ]});
        let mut pending = if nested {
            let mut first = open(&wb, cx, project(19, "Parent", json!({"ref":{"name":"tasks"}})));
            assert_eq!(sent(&mut first)["target"]["name"], "tasks");
            load(&wb, cx, page)
        } else {
            open(&wb, cx, page)
        };
        click(cx, if nested { "ozma-child-1-check-0" } else { "ozma-check-0" });
        click(cx, if nested { "ozma-child-1-actions" } else { "ozma-actions" });
        wb.read_with(cx, |wb, _| {
            let items = &wb.context_menu.as_ref().unwrap().levels[0].actions;
            assert!(matches!(&items[0], MenuAction::Submenu { title, .. } if title == "Batch"));
        });
        cx.simulate_keystrokes("down right enter");
        cx.run_until_parked();
        let keystroke = gpui::Keystroke::parse("enter").unwrap();
        cx.simulate_event(gpui::KeyDownEvent { keystroke: keystroke.clone(), is_held: true, prefer_character_input: false });
        cx.run_until_parked();
        assert!(pending.try_recv().unwrap().is_none(), "enter in a menu must not also confirm the action");
        cx.simulate_event(gpui::KeyUpEvent { keystroke });
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        let action = sent(&mut pending);
        assert_eq!(action["name"], "send");
        assert_eq!(action["args"], json!({"ids":[7]}));
    }
}

#[gpui::test]
fn single_cell_button_and_named_panel_link_keep_their_own_arguments(cx: &mut gpui::TestAppContext) {
    for cell in [true, false] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        page["result"]["attributes"] = json!({"type":"table","buttons":[
            {"display":"desktop","caption":"Card","name":"card","args":{"id":7}},
            {"display":"desktop","caption":false,"name":"internal_label"}
        ]});
        page["result"]["columnAttributes"][2] = json!({"control":"buttons"});
        page["result"]["rows"][0]["values"][2]["value"] = json!({"caption":"Open","ref":{"schema":"crm","name":"card"}});
        let mut pending = open(&wb, cx, page);
        assert!(cx.debug_bounds("ozma-panel-1").is_none());
        click(cx, if cell { "ozma-value-0-2-0" } else { "ozma-panel-0" });
        let args = if cell { json!({}) } else { json!({"id":7}) };
        assert_eq!(sent(&mut pending)["target"], json!({"schema":"crm","name":"card","args":args}));
    }
}

#[gpui::test]
fn invalidation_cancels_an_open_menu_and_pending_button_confirmations(cx: &mut gpui::TestAppContext) {
    for reason in ["schema", "auth", "write"] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        page["result"]["attributes"]["buttons"] = json!([{
            "caption":"Send","action":{"schema":"crm","name":"send"},"args":{"id":7}
        }]);
        page["result"]["columnAttributes"][0]["save_confirm"] = json!({"message":"Save title?"});
        let mut pending = open(&wb, cx, page);
        if reason == "write" {
            type_in(cx, "ozma-value-0-0", "New title");
        }
        click(cx, "ozma-actions");
        if reason != "schema" {
            cx.simulate_keystrokes("down enter");
            cx.run_until_parked();
            cx.simulate_event(gpui::KeyUpEvent { keystroke: gpui::Keystroke::parse("enter").unwrap() });
            wb.read_with(cx, |wb, _| assert_eq!(wb.dialog_texts().unwrap().0, "crm.send"));
        }
        if reason == "write" {
            cx.simulate_keystrokes("enter");
            cx.run_until_parked();
            let keystroke = gpui::Keystroke::parse("enter").unwrap();
            cx.simulate_event(gpui::KeyDownEvent { keystroke: keystroke.clone(), is_held: true, prefer_character_input: false });
            cx.run_until_parked();
            assert!(pending.try_recv().unwrap().is_none(), "Run must not also confirm Save");
            cx.simulate_event(gpui::KeyUpEvent { keystroke });
            wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().1.contains("Save title?")));
        }
        reply(&wb, cx, json!({"session":"related","invalidate":{"reason":reason,"generation":2}}));
        cx.simulate_keystrokes(if reason == "schema" { "down enter" } else { "enter" });
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| {
            assert!(wb.dialog_texts().is_none(), "stale dialog after {reason}");
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.idle(), "stale request after {reason}");
            if reason == "write" {
                assert!(view.dirty());
            }
        });
        assert!(pending.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn more_offers_creation_while_rows_are_selected_in_parent_and_child_tables(cx: &mut gpui::TestAppContext) {
    for nested in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        page["result"]["attributes"] = json!({"type":"table"});
        let link = json!({"ref":{"name":"task_form"},"default_values":{"priority":3}});
        if nested {
            page["result"]["attributes"]["create_buttons"] = json!([link]);
        } else {
            page["result"]["attributes"]["create_link"] = link;
        }
        let mut pending = if nested {
            let mut first = open(&wb, cx, project(19, "Parent", json!({"ref":{"name":"tasks"}})));
            assert_eq!(sent(&mut first)["target"]["name"], "tasks");
            load(&wb, cx, page)
        } else {
            open(&wb, cx, page)
        };
        click(cx, if nested { "ozma-child-1-check-0" } else { "ozma-check-0" });
        click(cx, if nested { "ozma-child-1-actions" } else { "ozma-actions" });
        cx.simulate_keystrokes(if nested { "down right enter" } else { "down enter" });
        cx.run_until_parked();
        let op = sent(&mut pending);
        assert_eq!(op["target"], json!({"schema":"crm","name":"task_form","args":{},"new":true}));
    }
}

fn source_available(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> bool {
    matches!(reply(wb, cx, json!({"session":"related","checkSource":true})), Outcome::Ready(Ok(Value::Bool(true))))
}

#[gpui::test]
fn edit_source_round_trip_keeps_the_applied_arguments_and_pending_edits(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Original", Value::Null);
    page["info"]["mainEntity"]["forInsert"] = false.into();
    reply(&wb, cx, json!({"session":"related","open":true,"editSource":true,"schema":"crm","args":{"customer":7}}));
    let mut request = load(&wb, cx, page);
    type_in(cx, "ozma-value-0-0", "Pending");
    click(cx, "ozma-actions");
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut request), json!({"type":"editSource","args":{"customer":7}}));
    assert!(source_available(&wb, cx));
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({"session":"related","resume":true,"error":"Not available"})) else { panic!() };
    assert!(!source_available(&wb, cx));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.idle() && view.dirty());
        assert_eq!(view.status, "Not available");
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "Pending");
    });
    click(cx, "ozma-save");
    assert_eq!(sent(&mut next)["operations"][0]["fields"]["title"], "Pending");
}

#[gpui::test]
fn edit_source_resolves_the_named_child_without_forwarding_creation_defaults(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = project(7, "Company", json!({
        "ref":{"schema":"sales","name":"tasks"},"args":{"owner":7},"default_values":{"name":"ignored"}
    }));
    parent["result"]["columnAttributes"][2]["read_only"] = true.into();
    reply(&wb, cx, json!({"session":"related","open":true,"editSource":true,"schema":"crm","args":{"id":91}}));
    let mut first = load(&wb, cx, parent);
    assert_eq!(sent(&mut first)["target"]["name"], "tasks");
    let mut request = load(&wb, cx, project(2, "Task", Value::Null));
    click(cx, "ozma-child-1-edit-source");
    assert_eq!(sent(&mut request), json!({"type":"editSource","args":{"owner":7},"target":{"schema":"sales","name":"tasks"}}));
    assert!(source_available(&wb, cx));
    reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"access","generation":15}}));
    assert!(!source_available(&wb, cx));
}

#[gpui::test]
fn review_selection_only_descendants_hide_empty_groups_and_filter_mixed_menus(cx: &mut gpui::TestAppContext) {
    for mixed in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        let mut tools = json!({"caption":"Tools","display":"desktop","buttons":[
            {"caption":"Publish","display":"selection_panel","question":{},"yes":{"action":{"schema":"crm","name":"publish"}}},
            {"caption":"Batch","display":"selectionPanel","buttons":[{"caption":"Report","ref":{"name":"report"}}]}
        ]});
        if mixed {
            tools["buttons"].as_array_mut().unwrap().push(json!({"caption":"Preview","ref":{"name":"preview"}}));
        }
        page["result"]["attributes"] = json!({"type":"table","buttons":[tools]});
        let mut pending = open(&wb, cx, page);
        if mixed {
            click(cx, "ozma-panel-0");
            wb.read_with(cx, |wb, _| {
                let actions = &wb.context_menu.as_ref().unwrap().levels[0].actions;
                assert!(matches!(actions.as_slice(), [MenuAction::Command { title, .. }] if title == "Preview"));
            });
        } else {
            assert!(cx.debug_bounds("ozma-panel-0").is_none(), "the only commands require a selection");
        }
        assert!(pending.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn review_selection_rechecks_every_menu_level_without_injecting_ids_into_question_answers(cx: &mut gpui::TestAppContext) {
    for intermediate in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        let mut question = json!({"caption":"Publish","question":{},"yes":{"action":{"schema":"crm","name":"publish"}}});
        if intermediate {
            question = json!({"caption":"Batch","buttons":[question]});
        }
        question["display"] = json!("selection_panel");
        page["result"]["attributes"] = json!({"type":"table","buttons":[
            {"caption":"Tools","display":"desktop","buttons":[question]}
        ]});
        let mut pending = open(&wb, cx, page);
        click(cx, "ozma-check-0");
        click(cx, "ozma-actions");
        let run = wb.read_with(cx, |wb, _| {
            let menu = wb.context_menu.as_ref().unwrap();
            let mut item = &menu.levels[0].actions[0];
            while let MenuAction::Submenu { actions, .. } = item {
                item = &actions[0];
            }
            let MenuAction::Command { id, title, enabled: true, .. } = item else { panic!("expected Publish") };
            assert_eq!(title, "Publish");
            menu.item_runs[id].clone()
        });
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        wb.update_in(cx, |wb, window, cx| {
            // The selection can change without invalidating the menu's model revision.
            wb.ozma.as_mut().unwrap().grid.selected.clear();
            run(wb, window, cx);
            assert!(wb.ozma.as_ref().unwrap().idle(), "stale menu opened a question");
            wb.ozma.as_mut().unwrap().grid.selected.insert(0);
            run(wb, window, cx);
        });
        click(cx, "ozma-choice-0");
        assert!(pending.try_recv().unwrap().is_none());
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert_eq!(sent(&mut pending), json!({"type":"action","schema":"crm","name":"publish","args":{}}));
    }
}

#[gpui::test]
fn review_named_popup_is_never_a_query_even_for_open_in_new_tab(cx: &mut gpui::TestAppContext) {
    for modified in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        page["result"]["attributes"]["buttons"] = json!([{
            "caption":"Choose","display":"desktop","type":"popup","schema":"crm","name":"label_only",
            "popup":{"title":"Choose","buttons":[{"label":"Report","link":{"ref":{"name":"report"}}}]}
        }]);
        let mut pending = open(&wb, cx, page);
        let center = cx.debug_bounds("ozma-panel-0").unwrap().center();
        if modified {
            cx.simulate_mouse_down(center, gpui::MouseButton::Right, gpui::Modifiers::none());
            cx.run_until_parked();
            wb.read_with(cx, |wb, _| assert!(wb.context_menu.as_ref().is_none_or(|m| !m.item_runs.contains_key("ozma.openInNewTab"))));
            let modifiers = if cfg!(target_os = "macos") { gpui::Modifiers::command() } else { gpui::Modifiers::control() };
            cx.simulate_click(center, modifiers);
            cx.run_until_parked();
        } else {
            click(cx, "ozma-panel-0");
        }
        assert!(pending.try_recv().unwrap().is_none(), "the popup caption became a destination");
        click(cx, "ozma-choice-0");
        assert_eq!(sent(&mut pending)["target"]["name"], "report");
    }
}

#[gpui::test]
fn review_named_toast_continues_to_a_query_while_an_explicit_ref_keeps_priority(cx: &mut gpui::TestAppContext) {
    for (mut button, status) in [
        (json!({"type":"toast","schema":"crm","name":"label_only","message":"Ready","next":{"ref":{"name":"report"}}}), "Ready"),
        (json!({"schema":"crm","name":"label_only","toast":"Ready","next":{"ref":{"name":"report"}}}), "Ready"),
        (json!({"ref":{"name":"report"},"toast":"Ignored"}), ""),
        (json!({"type":"query","schema":"crm","name":"report"}), ""),
    ] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Task", Value::Null);
        button["display"] = json!("desktop");
        button["caption"] = json!("Report");
        page["result"]["attributes"]["buttons"] = json!([button]);
        let mut pending = open(&wb, cx, page);
        click(cx, "ozma-panel-0");
        assert_eq!(sent(&mut pending)["target"]["name"], "report");
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().status, status));
    }
}

#[test]
fn review_mixed_popup_cannot_fall_through_to_an_action_or_external_link() {
    let mut page = project(7, "Task", Value::Null);
    page["result"]["attributes"]["buttons"] = json!([
        {"type":"popup","schema":"crm","name":"label_only","popup":{"title":"Choose"},"action":{"schema":"crm","name":"publish"}},
        {"type":"popup","schema":"crm","name":"label_only","popup":{"title":"Choose"},"href":"https://example.org"},
        {"type":"question","schema":"crm","name":"label_only","question":{},"yes":{"ref":{"name":"report"}},"ref":{"name":"ignored"}}
    ]);
    let model = Model::parse(&page).unwrap();
    assert!(model.attr_buttons().next().is_none());
}

fn entry_table_with_restricted_key() -> Value {
    let mut page = project(7, "First", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","buttons":[
        {"action":{"schema":"crm","name":"send"},"caption":"Send","display":"selection_panel"},
        {"action":{"schema":"crm","name":"send"},"caption":"Send preset","display":"selection_panel","args":{"ids":[99]}}
    ]});
    page["result"]["columnAttributes"][0] = json!({"entry_id":true,"visible":false});
    page["result"]["columnAttributes"][1] = json!({"visible":true});
    let mut other = project(9, "Second", Value::Null)["result"]["rows"][0].take();
    other["domainId"] = 2.into();
    page["result"]["rows"].as_array_mut().unwrap().push(other);
    page["info"]["domains"]["2"] = page["info"]["domains"]["1"].clone();
    page["info"]["domains"]["2"]["caption"]["field"]["access"]["select"] = false.into();
    page
}

#[gpui::test]
fn selection_rejects_the_whole_implicit_action_if_an_entry_key_is_restricted(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut pending = open(&wb, cx, entry_table_with_restricted_key());
    click(cx, "ozma-check-0");
    click(cx, "ozma-check-1");
    click(cx, "ozma-action-None-0");
    assert!(pending.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| {
        assert!(wb.dialog_texts().is_none());
        assert!(wb.ozma.as_ref().unwrap().status.contains("restricted"));
    });
    click(cx, "ozma-action-None-1");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["args"]["ids"], json!([99]));
}

#[test]
fn selection_excludes_restricted_entry_keys_from_export_and_restoration() {
    let model = Model::parse(&entry_table_with_restricted_key()).unwrap();
    let all = indexmap::IndexSet::from([0, 1]);
    assert!(model.csv_selection(&all).is_none());
    assert_eq!(model.csv_selection(&indexmap::IndexSet::from([0])).unwrap()["rows"], json!([[7,"First"]]));
    assert_eq!(model.restored_selection(&model, &[0, 1].into()), [0].into());
}

#[test]
fn an_unreadable_join_never_moves_the_selection_to_its_twin() {
    let mut page = entry_table_with_restricted_key();
    let first = &page["result"]["rows"][0];
    let mut twin = first.clone();
    twin["domainId"] = 2.into();
    twin["values"][1]["value"] = "done".into();
    page["result"]["rows"][1] = twin;
    let old = Model::parse(&page).unwrap();
    page["result"]["rows"][0]["domainId"] = 2.into();
    page["result"]["rows"][1]["domainId"] = 1.into();
    let new = Model::parse(&page).unwrap();
    page["result"]["rows"].as_array_mut().unwrap().remove(0);
    let single = Model::parse(&page).unwrap();
    let checked = [0].into();
    assert!(new.restored_selection(&old, &checked).is_empty());
    assert!(new.restored_selection(&single, &checked).is_empty());
    assert!(single.restored_selection(&old, &checked).is_empty());
    assert!(old.csv_selection(&indexmap::IndexSet::from([0])).is_none());
}
