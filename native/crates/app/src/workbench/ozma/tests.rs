use super::*;
mod arguments;
mod colors;
mod controls;
mod csv_import;
mod filters;
mod grid;
mod home;
mod inspect;
mod realtime;
mod related;
mod tabs;

impl Model {
    pub(super) fn first_action(&self) -> Action {
        let button = self.attr_buttons().next().unwrap();
        model::action(&self.button_link(button, &Default::default()).unwrap()).unwrap()
    }
}

fn fixture(cx: &mut gpui::TestAppContext) -> (gpui::Entity<Workbench>, &mut gpui::VisualTestContext) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let islands = exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let registry = config::registry::Registry::with_extensions(&[(islands.id.as_str(), &islands.description)]);
    let settings = config::service::Settings::load(registry, "/nonexistent/User".into(), None);
    let extensions = [islands];
    let host = crate::workbench::themes::HostColorScheme::default();
    let theme = crate::settings_theme(&extensions, &settings, host).unwrap();
    let (sender, _messages) = std::sync::mpsc::channel();
    let (wb, cx) = cx.add_window_view(|_, cx| {
        let mut wb = Workbench::new(
            theme,
            app_root.clone(),
            None,
            crate::languages::Languages::new(&[]),
            std::sync::Arc::new(std::sync::Mutex::new(settings)),
            crate::host_sync::HostSync::new(sender),
            cx,
        );
        wb.host_colors = host;
        wb.color_themes = crate::theme::color_themes(&extensions).unwrap();
        wb.load_keybindings(crate::keybindings::default_keybindings(&[]), Default::default());
        wb
    });
    (wb, cx)
}

fn click(cx: &mut gpui::VisualTestContext, selector: &'static str) {
    cx.run_until_parked();
    let bounds = cx.debug_bounds(selector).unwrap_or_else(|| panic!("Missing control {selector}"));
    cx.simulate_click(bounds.center(), gpui::Modifiers::none());
    cx.run_until_parked();
}

// The first page of a window has no Back, only Close.
#[track_caller]
fn leave(cx: &mut gpui::VisualTestContext) {
    cx.run_until_parked();
    let back = cx.debug_bounds("ozma-back").is_some();
    click(cx, if back { "ozma-back" } else { "ozma-modal-close" });
}

#[track_caller]
fn close_record(cx: &mut gpui::VisualTestContext) {
    cx.run_until_parked();
    let page = cx.debug_bounds("ozma-done").is_some();
    click(cx, if page { "ozma-done" } else { "ozma-modal-close" });
}

#[gpui::test]
fn userview_design_defaults_to_islecode_and_survives_reopening_without_posting_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    invoke(cx, json!({"session":"appearance","open":true,"schema":"crm"}));
    let page = model::records::tests::writable();
    let Outcome::Pending(mut op) = invoke(cx, json!({"session":"appearance","view":page})) else {
        panic!()
    };
    wb.update(cx, |wb, _| {
        assert!(wb.islands_design());
        assert_eq!(wb.theme.settings_id, "IsleCode Glass");
        assert_eq!(wb.ozma.as_ref().unwrap().design, Design::IsleCode);
        let palette = wb.ozma_palette();
        assert_eq!(palette.page, wb.shell_background(true));
        assert_eq!(palette.surface, wb.color("editor.background"));
        assert_eq!(palette.text, wb.color("foreground"));
        assert_eq!(palette.accent, wb.color("button.background"));
    });
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Draft");
    cx.simulate_keystrokes("enter");
    wb.update(cx, |wb, _| {
        let grid = &mut wb.ozma.as_mut().unwrap().grid;
        grid.selected.insert(0);
        grid.collapsed.insert((0, 0, 0));
    });
    wb.update(cx, |wb, cx| {
        wb.set_color_theme("IsleCode Glass Light", crate::workbench::themes::SettingTarget::Preview, cx);
        let p = wb.ozma_palette();
        assert!(wb.theme.kind.is_light());
        assert_eq!(p.page, wb.shell_background(true));
        assert_eq!(p.surface, wb.color("editor.background"));
        assert!(crate::theme::contrast_ratio(p.surface, p.text) > 4.5);
        assert!(crate::theme::contrast_ratio(p.accent, p.on_accent) > 4.5);
    });
    for (selector, design) in [
        ("ozma-design-classic", Design::Classic),
        ("ozma-design-islecode", Design::IsleCode),
        ("ozma-design-ozmacrm", Design::OzmaCrm),
    ] {
        click(cx, "ozma-more");
        assert!(cx.debug_bounds("ozma-layout-Table").is_none());
        click(cx, selector);
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert_eq!(view.design, design);
            assert!(view.grid.selected.contains(&0) && view.dirty());
            assert!(view.grid.collapsed.contains(&(0, 0, 0)));
            assert_eq!(view.model.as_ref().unwrap().value(0, 0), "Draft");
            assert!(!view.grid.columns.layouts);
        });
        assert!(op.try_recv().unwrap().is_none());
    }
    wb.update(cx, |wb, cx| wb.discard_ozma(cx));
    invoke(cx, json!({"session":"another","open":true,"schema":"crm"}));
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().design, Design::OzmaCrm));
}

#[gpui::test]
fn create_from_an_empty_table_then_confirm_undo_and_save_a_deletion(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"one","open":true,"title":"Deals"}));
    let mut view = model::records::tests::writable();
    let Outcome::Pending(mut pending) = invoke(cx, json!({"session":"one","view":view})) else {
        panic!("expected editor")
    };
    click(cx, "ozma-new");
    click(cx, "ozma-save");
    assert!(pending.try_recv().unwrap().is_none());
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Renewal");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    assert_eq!(
        pending.try_recv().unwrap().unwrap().unwrap()["operations"],
        json!([{"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"Renewal","stage":"new"}}])
    );
    assert!(matches!(invoke(cx, json!({"session":"one","results":[{"type":"insert","id":7}]})), Outcome::Ready(Ok(_))));
    view["result"]["rows"] = json!([{"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[{"value":"Renewal"},{"value":"new"},{"value":"result"}]}]);
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"one","view":view})) else {
        panic!("expected reloaded row")
    };
    click(cx, "ozma-input");
    cx.simulate_input("missing");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-table-row-0").is_none());
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-delete-0");
    cx.simulate_keystrokes("escape");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-delete-0");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-restore-0");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-delete-0");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    assert_eq!(
        save.try_recv().unwrap().unwrap().unwrap()["operations"],
        json!([{"type":"delete","entity":{"schema":"crm","name":"deals"},"id":7}])
    );
    let Outcome::Pending(mut next) = invoke(cx, json!({"session":"one","uncertain":true})) else {
        panic!("must wait for explicit reconciliation")
    };
    let mut result = wb.update(cx, |wb, cx| wb.save_ozma(cx));
    assert_eq!(result.try_recv(), Ok(Some(false)));
    assert!(next.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-reconcile");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(next.try_recv().unwrap().unwrap().unwrap()["type"], "load");
    assert!(cx.debug_bounds("ozma-reconcile").is_none());
    wb.update_in(cx, |wb, w, cx| {
        wb.ozma_reconcile(w, cx);
        assert!(!wb.ozma.as_ref().unwrap().can_reconcile());
    });
    let Outcome::Pending(_retry) = invoke(cx, json!({"session":"one","error":"unavailable"})) else {
        panic!()
    };
    cx.run_until_parked();
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().can_reconcile()));
}

#[gpui::test]
fn save_confirmation_guards_save_and_run_and_preserves_cancelled_edits(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"confirm","open":true}));
    let mut page = model::tests::response();
    page["result"]["columnAttributes"] = json!([{"save_confirm":{"Title":"Confirm","message":{"en":"Update score?"},"oktitle":"Approve"}}]);
    page["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"submit"}}]);
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"confirm","view":page})) else {
        panic!()
    };
    cx.run_until_parked();
    let mut answer = wb.update(cx, |wb, cx| {
        let m = wb.ozma.as_mut().unwrap().model.as_mut().unwrap();
        m.edit(0, 0, Some("18")).unwrap();
        wb.save_ozma(cx)
    });
    assert!(save.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(answer.try_recv(), Ok(Some(false)));
    let run = |wb: &mut Workbench, cx: &mut gpui::Context<Workbench>| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.dirty());
        wb.ozma_submit(Some(AfterSave::Action(v.model.as_ref().unwrap().first_action())), cx)
    };
    wb.update(cx, run);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(save.try_recv().unwrap().is_none());
    wb.update(cx, run);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(save.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"], json!({"score":18}));
    let Outcome::Ready(Ok(action)) = invoke(cx, json!({"session":"confirm","results":[{"type":"update","id":1}]})) else {
        panic!()
    };
    assert_eq!(action["name"], "submit");
}

#[gpui::test]
fn native_view_saves_before_actions_and_keeps_rejected_edits(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    let Outcome::Ready(Ok(load)) = invoke(cx, json!({"session":"one","open":true})) else {
        panic!("expected load")
    };
    assert_eq!(load["type"], "load");
    let mut response = model::tests::response();
    response["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"submit"}}]);
    let Outcome::Pending(mut request) = invoke(cx, json!({"session":"one","view":response})) else {
        panic!("expected editor")
    };
    cx.run_until_parked();
    let submit = |wb: &mut Workbench, _: &mut Context<Workbench>| {
        let view = wb.ozma.as_mut().unwrap();
        let model = view.model.as_mut().unwrap();
        model.edit(0, 0, Some("12")).unwrap();
        let action = model.first_action();
        view.submit(Some(AfterSave::Action(action)));
    };
    wb.update(cx, submit);
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"], json!({"score":12}));
    invoke(cx, json!({"session":"stale","results":[{"type":"update","id":1}]}));
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"one","error":"denied"})) else {
        panic!("ran action after error")
    };
    assert!(retry.try_recv().unwrap().is_none());
    assert!(matches!(invoke(cx, json!({"session":"one","disconnect":true})), Outcome::Ready(Ok(Value::Bool(false)))));
    wb.update(cx, |wb, cx| {
        assert!(wb.ozma.as_ref().unwrap().dirty());
        submit(wb, cx);
    });
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["type"], "save");
    let Outcome::Ready(Ok(action)) = invoke(cx, json!({"session":"one","results":[{"type":"update","id":1}]})) else {
        panic!("expected action")
    };
    assert_eq!(action["name"], "submit");
    let Outcome::Ready(Ok(reload)) = invoke(cx, json!({"session":"one","error":"action failed"})) else {
        panic!("expected reload")
    };
    assert_eq!(reload["type"], "load");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    let Outcome::Pending(mut next) = invoke(cx, json!({"session":"one","view":response})) else {
        panic!("expected reload response")
    };
    cx.run_until_parked();
    let mut saves = wb.update(cx, |wb, cx| {
        wb.ozma.as_mut().unwrap().model.as_mut().unwrap().edit(0, 0, Some("7")).unwrap();
        assert_eq!(wb.dirty_working_copy_count(), 1);
        assert!(wb.save_file_editors(false, cx).is_empty());
        assert!(next.try_recv().unwrap().is_none());
        wb.save_all_editors(true, cx)
    });
    assert_eq!(next.try_recv().unwrap().unwrap().unwrap()["type"], "save");
    invoke(cx, json!({"session":"one","results":[{"type":"update","id":1}]}));
    assert_eq!(saves[0].try_recv(), Ok(Some(true)));
}
#[gpui::test]
fn nested_form_inherits_the_parent_id_and_never_follows_the_preview_recursively(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"form","open":true,"title":"Accounts","schema":"crm"}));
    let mut page = model::records::tests::writable();
    page["info"]["domains"]["1"]["computed"] = json!({
        "idColumn":1,"ref":{"entity":{"schema":"crm","name":"deals"},"name":"items"},
        "field":{"fieldType":{"type":"json"},"access":{"update":false}}
    });
    page["result"]["attributes"]["type"] = json!("form");
    page["result"]["columnAttributes"][2] = json!({"control":"user_view"});
    page["result"]["rows"] = json!([{"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[
        {"value":"Account"},{"value":"new"},{"value":{"ref":{"name":"items"},"args":{"state":"due"}}}]}]);
    let Outcome::Pending(mut request) = invoke(cx, json!({"session":"form","view":page})) else {
        panic!("expected editor")
    };
    cx.run_until_parked();
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["target"], json!({"schema":"crm","name":"items","args":{"id":7,"state":"due"}}));
    let Outcome::Pending(mut preview) = invoke(cx, json!({"session":"form","view":page})) else {
        panic!("expected nested response")
    };
    cx.run_until_parked();
    assert!(preview.try_recv().unwrap().is_none());
    click(cx, "ozma-related-0-2-open");
    let open = preview.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(open["target"], op["target"]);
    assert_eq!(open["limit"], PAGE);
    let Outcome::Pending(mut back) = invoke(cx, json!({"session":"form","view":model::records::tests::writable()})) else {
        panic!("expected linked view")
    };
    leave(cx);
    assert!(back.try_recv().unwrap().is_none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().models().count(), 2));
    click(cx, "ozma-related-0-2-open");
    assert_eq!(back.try_recv().unwrap().unwrap().unwrap()["target"], op["target"]);
    let Outcome::Pending(mut back) = invoke(cx, json!({"session":"form","view":model::records::tests::writable()})) else {
        panic!("expected linked view")
    };
    cx.executor().advance_clock(std::time::Duration::from_secs(61));
    leave(cx);
    let parent = back.try_recv().unwrap().unwrap().unwrap();
    assert!(parent.get("target").is_none());
}

fn reference_draft() -> Value {
    let mut page = model::records::tests::writable();
    let reference = json!({"fieldType":{"type":"reference","entity":{"schema":"crm","name":"people"}},"access":{"insert":true},"isNullable":true});
    page["info"]["columns"][2] = json!({"name":"manager","mainField":{"name":"owner","field":reference}});
    page["permissions"]["crm.deals"]["columnFields"]["owner"] = reference;
    page
}

#[gpui::test]
fn unavailable_options_do_not_clear_the_reference_on_enter(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    invoke(cx, json!({"session":"retry","open":true,"schema":"crm"}));
    let mut page = reference_draft();
    page["result"]["columnAttributes"][2]["default_value"] = json!(7);
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"retry","view":page})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-2");
    assert_eq!(load.try_recv().unwrap().unwrap().unwrap()["type"], "options");
    let Outcome::Pending(mut again) = invoke(cx, json!({"session":"retry","error":"Unavailable"})) else {
        panic!()
    };
    cx.run_until_parked();
    cx.simulate_keystrokes("left enter");
    cx.run_until_parked();
    assert_eq!(again.try_recv().unwrap().unwrap().unwrap()["type"], "options");
    let Outcome::Pending(mut more) = invoke(cx, json!({"session":"retry","options":[{"id":8,"label":"Sales"}],"more":true})) else {
        panic!()
    };
    click(cx, "ozma-option-search");
    assert_eq!(more.try_recv().unwrap().unwrap().unwrap()["offset"], 1);
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"retry","error":"Unavailable"})) else {
        panic!()
    };
    cx.run_until_parked();
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["offset"], 1);
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 2), 7));
}

#[gpui::test]
fn pasted_reference_codes_check_entity_and_the_original_domain(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    invoke(cx, json!({"session":"qr","open":true,"schema":"crm"}));
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"qr","view":reference_draft()})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-2");
    assert_eq!(load.try_recv().unwrap().unwrap().unwrap()["type"], "options");
    let Outcome::Pending(mut lookup) = invoke(cx, json!({"session":"qr","options":[{"id":9,"label":"Name"}]})) else {
        panic!()
    };
    cx.run_until_parked();
    cx.simulate_input("1/crm/deals/9");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(lookup.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| wb.edit_ozma_input(|i| i.set_value("1/crm/people/42".into()), cx));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let op = lookup.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["ids"], json!([42]));
    assert_eq!(op["source"]["field"], "owner");
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"qr","options":[{"id":43,"label":"Other"}]})) else {
        panic!()
    };
    wb.update(cx, |wb, cx| {
        assert!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 2).is_null());
        wb.edit_ozma_input(|i| i.set_value("#42".into()), cx);
    });
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["ids"], json!([42]));
    let Outcome::Pending(mut next) = invoke(cx, json!({"session":"qr","options":[{"id":42,"label":"Sales"}]})) else {
        panic!()
    };
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 2), 42));
    assert!(next.try_recv().unwrap().is_none());
}

#[gpui::test]
fn multiline_text_and_reference_choices_share_the_record_transaction(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"ref","open":true,"title":"Deals","schema":"crm"}));
    let mut page = model::records::tests::writable();
    let reference = json!({"fieldType":{"type":"reference","entity":{"schema":"crm","name":"people"}},"access":{"insert":true},"isNullable":false});
    page["result"]["columnAttributes"][0] = json!({"text_type":"markdown"});
    page["info"]["columns"][2] = json!({"name":"manager","mainField":{"name":"owner","field":reference}});
    page["permissions"]["crm.deals"]["columnFields"]["owner"] = reference;
    let Outcome::Pending(mut request) = invoke(cx, json!({"session":"ref","view":page})) else {
        panic!("expected editor")
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-0");
    cx.simulate_input("First");
    cx.simulate_keystrokes("enter");
    cx.simulate_input("Second");
    click(cx, "ozma-apply");
    click(cx, "ozma-value-0-2");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["source"], json!({"field":"owner","entity":{"schema":"crm","name":"deals"}}));
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"ref","options":[{"label":"Ada","id":17},{"label":"Grace","id":29}]})) else {
        panic!("expected picker")
    };
    cx.run_until_parked();
    cx.simulate_input("Grace");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model.as_ref().unwrap();
        assert!(view.picker.is_none(), "picker should commit on Enter");
        assert_eq!(model.value(0, 2), 29, "{}", view.status);
        assert_eq!(model.value(0, 0), "First\nSecond");
    });
    click(cx, "ozma-save");
    assert_eq!(
        save.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"],
        json!({"title":"First\nSecond","stage":"new","owner":29})
    );
}

#[gpui::test]
fn linked_creation_opens_the_committed_id_and_retains_the_return_route(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"new","open":true,"title":"Deals","schema":"crm"}));
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["create_link"] = json!({"ref":{"name":"entry"},"default_values":{"title":"From parent"}});
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"new","view":page})) else {
        panic!("expected editor")
    };
    click(cx, "ozma-create-link");
    assert_eq!(
        load.try_recv().unwrap().unwrap().unwrap()["target"],
        json!({"schema":"crm","name":"entry","new":true,"args":{}})
    );
    let mut child = model::records::tests::writable();
    child["result"]["attributes"]["post_create_link"] = json!({"ref":{"name":"saved"},"args":{"display":"full"}});
    let Outcome::Pending(mut insert) = invoke(cx, json!({"session":"new","view":child})) else {
        panic!("expected form")
    };
    click(cx, "ozma-save");
    assert_eq!(insert.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"]["title"], "From parent");
    let Outcome::Ready(Ok(reload)) = invoke(cx, json!({"session":"new","results":[{"type":"insert","id":45}]})) else {
        panic!("expected redirect")
    };
    assert_eq!(reload["target"], json!({"schema":"crm","name":"saved","args":{"id":45,"display":"full"}}));
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().history.len(), 1));
}

#[gpui::test]
fn compact_rows_reserve_space_for_visible_qr_codes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    page["result"]["columnAttributes"][2] = json!({"control":"qrcode"});
    page["result"]["rows"] = json!([
        {"mainId":2,"values":[{},{},{"value":2,"attributes":{"control_height":48}}]},
        {"mainId":3,"values":[{},{},{"value":3}]}
    ]);
    let _reply = wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"codes","open":true})], w, cx);
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"codes","view":page})], w, cx)
    });
    click(cx, "ozma-more");
    click(cx, "ozma-density");
    let first = cx.debug_bounds("ozma-table-row-0").unwrap();
    let second = cx.debug_bounds("ozma-table-row-1").unwrap();
    assert!(first.size.height >= gpui::px(48.) && second.size.height >= gpui::px(36.));
    assert!(second.origin.y >= first.origin.y + first.size.height);
}

#[gpui::test]
fn columns_resize_and_calendar_keep_the_table_in_place(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, px};
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"dates","open":true,"title":"Calendar"}));
    let mut page = model::records::tests::writable();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = json!({"type":"date"});
    page["result"]["rows"] = json!([{"mainId":9,"domainId":1,"entityIds":{"1":{"id":9}},"values":[{"value":"2024-02-28"},{"value":"new"},{"value":"Leap Year"}]}]);
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"dates","view":page})) else {
        panic!()
    };
    cx.run_until_parked();
    let width = cx.debug_bounds("ozma-column-0").unwrap().size.width;
    let grab = cx.debug_bounds("ozma-resize-0").unwrap().center();
    cx.simulate_mouse_down(grab, MouseButton::Left, Modifiers::none());
    for delta in [10., 35.] {
        cx.simulate_mouse_move(grab + point(px(delta), px(0.)), MouseButton::Left, Modifiers::none());
        cx.run_until_parked();
    }
    cx.simulate_mouse_up(grab + point(px(35.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width > width + px(30.));
    click(cx, "ozma-columns");
    assert!(cx.debug_bounds("ozma-visible-1").is_none());
    click(cx, "ozma-visible-2");
    assert!(cx.debug_bounds("ozma-column-2").is_none());
    click(cx, "ozma-columns");
    click(cx, "ozma-value-0-0");
    assert!(cx.debug_bounds("ozma-calendar").is_some());
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    cx.simulate_keystrokes("down escape");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-calendar").is_none());
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("right enter");
    click(cx, "ozma-save");
    assert_eq!(save.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"], json!({"title":"2024-02-29"}));
}

#[gpui::test]
fn select_view_validates_the_entity_and_field_domain_before_applying_an_id(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"select","open":true,"title":"Deal","schema":"crm"}));
    let mut parent = reference_draft();
    let people = json!({"schema":"crm","name":"people"});
    parent["result"]["columnAttributes"][2] =
        json!({"select_view":{"ref":{"name":"all_people"}},"extra_select_views":[{"name":"Staff","ref":{"name":"staff"},"args":{"active":true}}]});
    let Outcome::Pending(mut request) = invoke(cx, json!({"session":"select","view":parent})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Renewal");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-select-0-2");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "all_people");
    let mut result = json!({"info":{"mainEntity":{"entity":{"schema":"crm","name":"other"}},"columns":[{"name":"name"}]},
        "result":{"rows":[{"mainId":2,"values":[{"value":"Sales"}]},{"mainId":7,"values":[{"value":"Support"}]}]}});
    let Outcome::Pending(mut alternate) = invoke(cx, json!({"session":"select","view":result})) else {
        panic!()
    };
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-choice-0").is_none());
    click(cx, "ozma-select-tab-1");
    assert_eq!(
        alternate.try_recv().unwrap().unwrap().unwrap()["target"],
        json!({"schema":"crm","name":"staff","args":{"active":true}})
    );
    result["info"]["mainEntity"]["entity"] = people;
    let Outcome::Pending(mut check) = invoke(cx, json!({"session":"select","view":result})) else {
        panic!()
    };
    cx.run_until_parked();
    click(cx, "ozma-choice-0");
    assert_eq!(check.try_recv().unwrap().unwrap().unwrap()["ids"], json!([2]));
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"select","options":[]})) else {
        panic!()
    };
    cx.run_until_parked();
    cx.simulate_input("Support");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let op = retry.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["ids"], json!([7]));
    assert_eq!(op["source"]["field"], "owner");
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"select","options":[{"id":7,"label":"Support"}]})) else {
        panic!()
    };
    click(cx, "ozma-save");
    assert_eq!(
        save.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"],
        json!({"owner":7,"title":"Renewal","stage":"new"})
    );
}

#[gpui::test]
fn note_formatting_keeps_markdown_source_in_the_pending_transaction(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let Outcome::Pending(mut pending) = wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"note","open":true})], w, cx);
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"note","view":page})], w, cx)
    }) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Café");
    wb.update(cx, |wb, cx| wb.edit_ozma_input(|i| i.select_all(), cx));
    click(cx, "ozma-format-bold");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Café"));
    click(cx, "ozma-note-markdown");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "**Café**"));
    click(cx, "ozma-note-preview");
    assert!(cx.debug_bounds("ozma-live-preview").is_some());
    click(cx, "ozma-note-visual");
    assert!(cx.debug_bounds("ozma-live-preview").is_none());
    click(cx, "ozma-apply");
    assert!(pending.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    assert_eq!(pending.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"]["title"], "**Café**");
}

#[gpui::test]
fn reference_tags_survive_search_and_commit_only_on_apply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"options","open":true,"title":"Deal","schema":"crm"}));
    let mut page = model::records::tests::writable();
    let field = json!({"fieldType":{"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}},"access":{"insert":true},"isNullable":true});
    page["info"]["columns"][2] = json!({"name":"people","mainField":{"name":"team","field":field}});
    page["permissions"]["crm.deals"]["columnFields"]["team"] = field;
    let Outcome::Pending(mut first) = invoke(cx, json!({"session":"options","view":page})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-2");
    assert_eq!(first.try_recv().unwrap().unwrap().unwrap()["source"], json!({"entity":{"schema":"crm","name":"people"}}));
    let Outcome::Pending(mut next) = invoke(cx, json!({"session":"options","options":[{"id":7,"label":"Sales"}],"more":true})) else {
        panic!()
    };
    click(cx, "ozma-option-0");
    cx.simulate_input("support");
    click(cx, "ozma-option-search");
    assert_eq!(next.try_recv().unwrap().unwrap().unwrap()["search"], "support");
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"options","options":[{"id":5,"label":"Support"}]})) else {
        panic!()
    };
    click(cx, "ozma-option-1");
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 2).is_null()));
    click(cx, "ozma-option-apply");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!(model.value(0, 2), &json!([7, 5]));
        assert_eq!(model.rows[0][2].display, "Sales, Support");
    });
    assert!(save.try_recv().unwrap().is_none());
}

#[gpui::test]
fn primary_creation_also_offers_existing_records_and_revert_returns_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    invoke(cx, json!({"session":"form","open":true,"schema":"crm"}));
    let mut parent = reference_draft();
    parent["result"]["columnAttributes"][2] = json!({"select_view":{"ref":{"name":"new_person"},"new":true},"extra_select_views":[{"name":"Staff","ref":{"name":"staff"}}]});
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"form","view":parent})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-select-0-2");
    assert_eq!(load.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "staff");
    let mut staff = model::records::tests::writable();
    staff["info"]["mainEntity"]["entity"] = json!({"schema":"crm","name":"employee"});
    staff["permissions"]["crm.employee"] = staff["permissions"]["crm.deals"].take();
    staff["permissions"]["crm.employee"]["parents"] = json!([{"schema":"crm","name":"people"}]);
    staff["result"]["rows"] = json!([{"mainId":39,"values":[{"value":"Sales"},{},{}]}]);
    let Outcome::Pending(mut create) = invoke(cx, json!({"session":"form","view":staff})) else {
        panic!()
    };
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-choice-0").is_some());
    click(cx, "ozma-select-tab-0");
    assert_eq!(create.try_recv().unwrap().unwrap().unwrap()["target"]["new"], true);
    staff["result"]["rows"] = json!([]);
    let Outcome::Pending(mut submit) = invoke(cx, json!({"session":"form","view":staff})) else {
        panic!()
    };
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Ada");
    wb.update(cx, |wb, cx| {
        wb.discard_ozma(cx);
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.parent.is_none() && view.selection.is_none() && view.dirty());
        assert!(view.model.as_ref().unwrap().value(0, 2).is_null());
    });
    assert!(submit.try_recv().unwrap().is_none());
}

#[gpui::test]
fn linked_creation_saves_only_the_child_then_validates_and_fills_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"new","open":true,"title":"Deal","schema":"crm"}));
    let mut parent = reference_draft();
    let people = json!({"schema":"crm","name":"people"});
    parent["result"]["columnAttributes"][2] = json!({"select_view":{"ref":{"name":"add_person"},"new":true,"default_values":{"stage":"done"}}});
    let mut child = model::records::tests::writable();
    child["info"]["mainEntity"]["entity"] = people.clone();
    child["permissions"]["crm.people"] = child["permissions"]["crm.deals"].take();
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"new","view":parent})) else {
        panic!()
    };
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Renewal");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-select-0-2");
    assert_eq!(
        load.try_recv().unwrap().unwrap().unwrap()["target"],
        json!({"schema":"crm","name":"add_person","args":{},"new":true})
    );
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"new","view":child})) else {
        panic!()
    };
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let tab = wb.editors.active_index().unwrap();
        let child = wb.ozma.as_ref().unwrap().title.clone();
        assert!(wb.ozma.as_ref().unwrap().parent.is_some());
        wb.close_editors(vec![tab], window, cx);
        let (title, detail) = wb.dialog_texts().expect("closing must protect the hidden parent");
        assert!(title.contains(&child) && detail.contains("Deal"));
        assert!(wb.ozma.as_ref().unwrap().parent.is_some());
        wb.close_custom_dialog(0, cx);
    });
    click(cx, "ozma-more");
    click(cx, "ozma-design-classic");
    click(cx, "ozma-cancel-linked");
    wb.update(cx, |wb, _| {
        let parent = wb.ozma.as_ref().unwrap();
        assert_eq!(parent.design, Design::Classic);
        assert_eq!(parent.model.as_ref().unwrap().value(0, 0), "Renewal");
    });
    assert!(retry.try_recv().unwrap().is_none());
    click(cx, "ozma-select-0-2");
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["type"], "load");
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"new","view":child})) else {
        panic!()
    };
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Ada");
    cx.simulate_keystrokes("enter");
    wb.update_in(cx, |wb, w, cx| {
        let other = cx.focus_handle();
        w.focus(&other, cx);
        let shortcut = gpui::Keystroke::parse(if cfg!(target_os = "macos") { "cmd-s" } else { "ctrl-s" }).unwrap();
        assert!(!wb.ozma_input_key(&shortcut, w, cx));
        w.focus(&wb.editor_focus, cx);
        if cfg!(target_os = "macos") {
            assert!(!wb.ozma_input_key(&gpui::Keystroke::parse("ctrl-s").unwrap(), w, cx));
        }
    });
    assert!(save.try_recv().unwrap().is_none());
    click(cx, "ozma-save-linked");
    assert_eq!(
        save.try_recv().unwrap().unwrap().unwrap()["operations"],
        json!([{"type":"insert","entity":people,"fields":{"title":"Ada","stage":"done"}}])
    );
    let Outcome::Ready(Ok(lookup)) = invoke(cx, json!({"session":"new","results":[{"type":"insert","id":77}]})) else {
        panic!()
    };
    assert_eq!(lookup["source"]["field"], "owner");
    assert_eq!(lookup["ids"], json!([77]));
    cx.run_until_parked();
    cx.simulate_keystrokes("escape");
    wb.update_in(cx, |wb, w, cx| {
        wb.ozma_close_overlay(w, cx);
        assert_eq!(wb.ozma.as_ref().unwrap().resolving_creation(), Some(77));
    });
    let Outcome::Pending(mut submit) = invoke(cx, json!({"session":"new","options":[{"id":77,"label":"Ada"}]})) else {
        panic!()
    };
    assert!(submit.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    assert_eq!(
        submit.try_recv().unwrap().unwrap().unwrap()["operations"],
        json!([{"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"Renewal","stage":"new","owner":77}}])
    );
}

#[gpui::test]
fn timeline_sends_one_comment_and_keeps_rejected_drafts_out_of_later_sends(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"comment","open":true,"title":"Activity","schema":"crm"}));
    let mut page = model::records::tests::writable();
    let date = json!({"fieldType":{"type":"datetime"},"access":{"insert":true},"isNullable":false});
    let username = json!({"fieldType":{"type":"string"},"access":{"insert":true},"isNullable":false});
    page["result"]["attributes"]["type"] = "timeline".into();
    page["result"]["columnAttributes"] = json!([{"timeline_message":true},{"timeline_datetime":true},{"timeline_username":true}]);
    page["info"]["columns"][1] = json!({"name":"time","valueType":{"type":"datetime"},"mainField":{"name":"time","field":date}});
    page["info"]["columns"][2] = json!({"name":"author","mainField":{"name":"author","field":username}});
    page["permissions"]["crm.deals"]["columnFields"]["time"] = date;
    page["permissions"]["crm.deals"]["columnFields"]["author"] = username;
    let Outcome::Pending(mut author) = invoke(cx, json!({"session":"comment","view":page})) else {
        panic!()
    };
    cx.run_until_parked();
    assert_eq!(author.try_recv().unwrap().unwrap().unwrap()["type"], "author");
    let Outcome::Pending(mut request) = invoke(cx, json!({"session":"comment","username":"Test Operator"})) else {
        panic!()
    };
    click(cx, "ozma-compose");
    click(cx, "ozma-send");
    assert!(request.try_recv().unwrap().is_none());
    cx.simulate_input("Review");
    cx.simulate_keystrokes("enter");
    cx.simulate_input("Friday");
    click(cx, "ozma-send");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"].as_array().unwrap().len(), 1);
    let fields = &op["operations"][0]["fields"];
    assert_eq!(fields["title"], "Review\nFriday");
    assert_eq!(fields["author"], "Test Operator");
    assert!(chrono::DateTime::parse_from_rfc3339(fields["time"].as_str().unwrap()).is_ok());
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"comment","error":"Write rejected"})) else {
        panic!()
    };
    click(cx, "ozma-compose");
    cx.simulate_input("Another");
    click(cx, "ozma-send");
    assert!(retry.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["operations"].as_array().unwrap().len(), 2);
}

fn drag_board_card(cx: &mut gpui::VisualTestContext, source: &'static str, target: &'static str) {
    use gpui::{Modifiers, MouseButton, point, px};
    let from = cx.debug_bounds(source).unwrap().center();
    let to = cx.debug_bounds(target).unwrap().center();
    cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(from + point(px(15.), px(5.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
}

#[gpui::test]
fn board_drag_commits_the_source_record_with_the_new_lane_and_rank(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"board","open":true,"title":"Deals"}));
    let Outcome::Pending(mut reload) = invoke(cx, json!({"session":"board","view":board::tests::data(),"pageSize":5000,"more":true})) else {
        panic!()
    };
    cx.run_until_parked();
    assert!(reload.try_recv().unwrap().is_none());
    drag_board_card(cx, "ozma-board-card-0", "ozma-board-column-2");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-reload");
    let request = reload.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(request["limit"], 5000);
    assert_eq!(request["offset"], 0);
    let Outcome::Pending(mut save) = invoke(cx, json!({"session":"board","view":board::tests::data(),"pageSize":5000})) else {
        panic!()
    };
    cx.run_until_parked();
    drag_board_card(cx, "ozma-board-card-0", "ozma-board-column-2");
    assert!(save.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    let op = save.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["operations"].as_array().unwrap().len(), 1);
    assert_eq!(op["operations"][0]["id"], 1);
    assert_eq!(op["operations"][0]["fields"]["stage"], "done");
    assert_eq!(op["operations"][0]["fields"]["rank"].as_f64(), Some(0.));
}

#[gpui::test]
fn named_form_markup_loads_once_and_does_not_replace_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"markup","open":true,"title":"Summary"}));
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["type"] = "form".into();
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup":{"schema":"crm","name":"summary"}});
    page["result"]["rows"] = json!([{"values":[{"value":"First"},{},{}]},{"values":[{"value":"Second"},{},{}]}]);
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"markup","view":page})) else {
        panic!()
    };
    cx.run_until_parked();
    assert_eq!(
        load.try_recv().unwrap().unwrap().unwrap()["target"],
        json!({"schema":"funapp","name":"iframe_markup_by_name","args":{"schema":"crm","name":"summary"}})
    );
    let Outcome::Pending(mut idle) = invoke(cx, json!({"session":"markup","view":{"result":{"rows":[{"values":[{"value":"<h3>Billing</h3>"}]}]}}})) else {
        panic!()
    };
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model.as_ref().unwrap();
        assert_eq!(model.value(0, 0), "First");
        assert!(model.rows[1][2].rich.is_some());
        assert!(!view.dirty());
    });
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn named_frame_in_a_new_record_loads_on_demand_and_can_retry(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    invoke(cx, json!({"session":"embed","open":true,"title":"Record"}));
    let mut page = model::records::tests::writable();
    page["result"]["attributes"]["type"] = "form".into();
    page["result"]["columnAttributes"][0] = json!({"control":"iframe","iframe_markup_name":"signature"});
    let Outcome::Pending(mut load) = invoke(cx, json!({"session":"embed","view":page})) else {
        panic!()
    };
    click(cx, "ozma-new");
    let request = json!({"schema":"funapp","name":"iframe_markup_by_name","args":{"schema":"user","name":"signature"}});
    click(cx, "ozma-frame-open-0-0");
    assert_eq!(load.try_recv().unwrap().unwrap().unwrap()["target"], request);
    let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"embed","error":"Unavailable"})) else {
        panic!()
    };
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.idle() && !view.status.contains("Unavailable"));
        assert!(view.dirty());
    });
    click(cx, "ozma-frame-retry-0-0");
    assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["target"], request);
}

#[test]
fn named_frames_share_previews_by_reference_beyond_the_eager_limit() {
    let mut page = model::records::tests::writable();
    page["result"]["columnAttributes"][0] = json!({"control":"iframe","iframe_markup_name":"signature"});
    page["result"]["rows"] = (0..7)
        .map(|i| json!({"values":[{"attributes":{"iframe_markup":{"schema":"crm","name":format!("page{i}")}}},{},{}]}))
        .collect();
    let mut model = Model::parse(&page).unwrap();
    let eager = markup::Markup::pending(&mut model);
    assert_eq!(eager.len(), 6);
    let late = markup::Markup::for_field(&model, 6, 0).unwrap();
    assert_eq!(late.request()["target"]["args"], json!({"schema":"crm","name":"page6"}));
    let result = |text: &str| json!({"view":{"result":{"rows":[{"values":[{"value":text}]}]}}});
    late.apply(&mut model, &result("<b>Seventh</b>"));
    let draft = model.insert(&json!({}), vec![]).unwrap();
    markup::Markup::for_field(&model, draft, 0).unwrap().apply(&mut model, &result("<i>Signature</i>"));
    let second = model.insert(&json!({}), vec![]).unwrap();
    assert!(model.rows[second][0].rich.is_some());
    model.delete(draft).unwrap();
    assert_eq!(markup::document(&model, draft, 0), Some("<i>Signature</i>"));
    assert_eq!(markup::document(&model, 6, 0), Some("<b>Seventh</b>"));
    assert_eq!(markup::document(&model, 5, 0), None);
}
