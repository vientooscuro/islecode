//! UserViewCommon.vue::importFromCsv, staged in the editor until an explicit save.
use super::*;
use gpui::{Entity, VisualTestContext};

fn field(page: &mut Value, name: &str, kind: Value, attrs: Value) {
    let spec = json!({"fieldType":kind,"access":{"insert":true,"select":true},"isNullable":true});
    page["permissions"]["crm.deals"]["columnFields"][name] = spec.clone();
    page["info"]["columns"].as_array_mut().unwrap().push(json!({
        "name":name,"valueType":{"type":"string"},"mainField":{"name":name,"field":spec}
    }));
    page["result"]["columnAttributes"].as_array_mut().unwrap().push(attrs);
}

fn page() -> Value {
    let mut page = model::records::tests::writable();
    page["info"]["columns"][1]["mainField"]["field"]["access"]["select"] = json!(true);
    page["permissions"]["crm.deals"]["columnFields"]["stage"]["access"]["select"] = json!(true);
    page["result"]["attributes"]["auto_save"] = json!(true);
    page["result"]["columnAttributes"][0] = json!({
        "csv_import_column":"Subject","csv_column_name":"Old","save_confirm":{"message":"Save imported records?"}
    });
    field(&mut page, "urgent", json!({"type":"bool"}), json!({"csv_column_name":"Priority","visible":false,"soft_disabled":true}));
    page
}

#[test]
fn utf16_fields_follow_main_types_defaults_and_column_permissions() {
    let mut page = page();
    for (name, kind) in [
        ("count", json!({"type":"int"})),
        ("price", json!({"type":"decimal"})),
        ("owner", json!({"type":"reference","entity":{"schema":"crm","name":"people"}})),
        ("day", json!({"type":"date"})),
        ("start", json!({"type":"datetime"})),
        ("tags", json!({"type":"array","subtype":{"type":"string"}})),
    ] {
        field(&mut page, name, kind, json!({}));
    }
    for (name, attrs) in [("skip", json!({"csv_skip":true})), ("private", json!({})), ("locked", json!({"read_only":true})), ("deny", json!({}))] {
        field(&mut page, name, json!({"type":"string"}), attrs);
    }
    page["permissions"]["crm.deals"]["columnFields"]["private"]["access"]["select"] = json!(false);
    page["permissions"]["crm.deals"]["columnFields"]["deny"]["access"]["insert"] = json!(false);
    let text = "\u{feff}Subject\tOld\tPriority\tcount\tprice\towner\tday\tstart\ttags\tstage\tskip\tprivate\tlocked\tdeny\r\n\
                да\tignored\ttrue\t-3\t12.5\t9\t2026-02-03\t2026-02-03T11:00:00Z\ta, b\tdone\t1\t2\t3\t4\r\n\
                нет\tignored\tfalse\t\t\t\t\t\t\t\t\t\t\t\r\n";
    let bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let model = Model::parse(&page).unwrap();
    let defaults = json!({"owner":7,"locked":"blocked","private":"blocked","deny":"blocked"});
    let batch = model.csv_template().prepare_csv(&bytes, &defaults).unwrap();
    assert_eq!(batch.ignored, 5);
    let operations = batch.drafts.operations();
    assert_eq!(operations.len(), 2);
    assert_eq!(operations[0]["fields"], json!({
        "title":"да","urgent":true,"count":-3,"price":12.5,"owner":9,"day":"2026-02-03",
        "start":"2026-02-03T11:00:00.000Z","tags":["a","b"],"stage":"done"
    }));
    assert_eq!(operations[1]["fields"], json!({"title":"нет","urgent":false,"owner":7,"stage":"new"}));
    assert!(!batch.drafts.rows[0][3].editable);
    assert!(!model.dirty());
}

#[test]
fn invalid_or_ambiguous_files_reject_the_whole_batch() {
    let mut page = page();
    let model = Model::parse(&page).unwrap();
    for input in [
        "Subject;Priority\nGood;true\nBad;unknown", "Subject,stage\nok,unknown", "Old\nwrong",
        "Subject|Priority\nok|false\nmissing", "Subject;Subject\na;b", "Subject,Priority;other\na,true;x",
        "Subject;Priority\n;true", "Subject\n\"unfinished", "Subject\n\n", "Subject\na\0b", "Subject;Priority\nOk;да",
    ] {
        assert!(model.csv_template().prepare_csv(input.as_bytes(), &Value::Null).is_err(), "{input}");
    }
    for bytes in [&[0xff,0xfe,0x61][..], &[0x80], &vec![b'x'; 2 * 1024 * 1024 + 1]] {
        assert!(model.csv_template().prepare_csv(bytes, &Value::Null).is_err());
    }
    let too_many = format!("Subject\n{}", "abc\n".repeat(501));
    assert!(model.csv_template().prepare_csv(too_many.as_bytes(), &Value::Null).is_err());
    let mut many_cells = page.clone();
    field(&mut many_cells, "numbers", json!({"type":"array","subtype":{"type":"int"}}), json!({}));
    let row = format!("ok;{}1\n", "1,".repeat(255));
    let input = format!("Subject;numbers\n{}", row.repeat(65));
    assert!(Model::parse(&many_cells).unwrap().csv_template().prepare_csv(input.as_bytes(), &Value::Null).is_err());
    let input = "\u{feff}Subject;Priority\r\n\" Yes; no \";true\r\n;\r\n";
    let batch = model.csv_template().prepare_csv(input.as_bytes(), &Value::Null).unwrap();
    assert_eq!(batch.drafts.operations()[0]["fields"]["title"], "Yes; no");
    assert_eq!(batch.drafts.rows.len(), 1);
    page["result"]["attributes"]["csv_import_skip_empty_rows"] = json!(false);
    let model = Model::parse(&page).unwrap();
    assert!(model.csv_template().prepare_csv(input.as_bytes(), &Value::Null).is_err());
    assert!(!model.dirty());
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> oneshot::Receiver<Result<Value, Value>> {
    let mut page = page();
    page["result"]["rows"] = json!([{
        "mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},
        "values":[{"value":"Existing"},{"value":"done"},{"value":null},{"value":false}]
    }]);
    let Outcome::Pending(request) = wb.update_in(cx, |wb, window, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"csv","open":true,"schema":"crm"})], window, cx);
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"csv","view":page})], window, cx)
    }) else { panic!() };
    cx.run_until_parked();
    request
}

fn choose(wb: &Entity<Workbench>, cx: &mut VisualTestContext, scope: usize, hidden: usize) {
    wb.update(cx, |wb, cx| wb.ozma_import_csv(scope, cx));
    cx.run_until_parked();
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|options| {
        assert!(options.files && !options.directories && !options.multiple);
        Some(vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("src/workbench/ozma/tests/import.csv")])
    });
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let (title, message) = wb.dialog_texts().unwrap();
        assert!(title.contains('2') && message.contains("Subject") && message.contains("Priority"));
        assert!(message.contains(&format!("{hidden} hidden")) && message.contains("stage") && message.contains("1 ignored") && !message.contains("One, two"), "{message}");
        assert!(!wb.ozma.as_ref().unwrap().dirty());
    });
}

#[gpui::test]
fn drafts_refresh_once_and_use_normal_discard_and_confirmed_save(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx);
    for discard in [true, false] {
        choose(&wb, cx, 0, 2);
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(request.try_recv().unwrap().is_none());
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_mut().unwrap();
            assert!(view.dirty() && !view.can_import_csv(0));
            assert_eq!(view.grid.rows.len(), 3);
            let model = view.model.as_mut().unwrap();
            assert_eq!(model.value(0, 0), "Existing");
            assert_eq!(model.value(1, 0), "One, two");
            assert_eq!(model.value(2, 0), "Three\n\"Four\"");
            model.edit(1, 0, Some("Updated")).unwrap();
        });
        if discard {
            wb.update(cx, |wb, cx| wb.discard_ozma(cx));
            wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.rows, [0]));
        }
    }
    click(cx, "ozma-save");
    wb.read_with(cx, |wb, _| assert!(wb.dialog_texts().unwrap().1.contains("Save imported records?")));
    assert!(request.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let operations = request.try_recv().unwrap().unwrap().unwrap()["operations"].clone();
    assert_eq!(operations.as_array().unwrap().len(), 2);
    assert_eq!(operations[0]["fields"], json!({"title":"Updated","urgent":true,"stage":"new"}));
    assert_eq!(operations[1]["fields"], json!({"title":"Three\n\"Four\"","urgent":false,"stage":"new"}));
}

#[gpui::test]
fn cancel_stale_context_and_trust_loss_leave_no_drafts(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx);
    wb.update(cx, |wb, cx| wb.ozma_import_csv(0, cx));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().can_import_csv(0)));
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    for change in 0..4 {
        choose(&wb, cx, 0, 2);
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_mut().unwrap();
            match change {
                0 => (),
                1 => view.revision += 1,
                2 => view.cache.generation += 1,
                _ => {
                    wb.workspace_trust.enabled = true;
                    wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
                }
            }
        });
        cx.simulate_keystrokes(if change == 0 { "escape" } else { "enter" });
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
        assert!(request.try_recv().unwrap().is_none());
    }
}

#[test]
fn csv_rejects_disabled_views_and_never_maps_inert_or_restricted_fields() {
    let prepare = |page: &Value| Model::parse(page).unwrap().csv_template().prepare_csv(b"Subject|Priority\nTitle|true", &Value::Null);
    for block in ["read_only", "disabled", "soft_disabled", "hide_default_actions", "disable_insert"] {
        let mut page = page();
        page["result"]["attributes"][block] = true.into();
        assert!(prepare(&page).is_err(), "{block}");
    }
    let mut frozen = page();
    frozen["permissions"]["crm.deals"]["isFrozen"] = true.into();
    assert!(prepare(&frozen).is_err());
    let mut ambiguous = page();
    ambiguous["result"]["columnAttributes"][3]["csv_import_column"] = "Subject".into();
    assert!(prepare(&ambiguous).is_err());
    for mode in ["select", "insert", "control", "column_type"] {
        let mut page = page();
        match mode {
            "select" | "insert" => page["info"]["columns"][3]["mainField"]["field"]["access"][mode] = false.into(),
            _ => page["result"]["columnAttributes"][3][mode] = "buttons".into(),
        }
        let batch = prepare(&page).unwrap();
        assert_eq!(batch.ignored, 1, "{mode}");
        assert_eq!(batch.drafts.operations()[0]["fields"], json!({"title":"Title","stage":"new"}));
    }
}

#[gpui::test]
fn csv_confirmation_names_columns_hidden_by_the_local_chooser(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _request = open(&wb, cx);
    click(cx, "ozma-columns");
    click(cx, "ozma-visible-0");
    click(cx, "ozma-columns");
    choose(&wb, cx, 0, 3);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
}

#[gpui::test]
fn csv_follows_the_visible_writable_panel_and_inherits_its_creation_defaults(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = model::records::tests::writable();
    parent["result"]["attributes"] = json!({"type":"form","block_sizes":[12]});
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view"});
    parent["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"readonly"}));
    parent["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view","read_only":true}));
    parent["result"]["rows"] = json!([{"mainId":9,"domainId":1,"entityIds":{"1":{"id":9}},"values":[
        {"value":"Parent"},{"value":"new"},{"value":{"ref":{"name":"child"},"default_values":{"stage":"done"}}},{"value":{"ref":{"name":"locked"}}}
    ]}]);
    let load = |cx: &mut VisualTestContext, model: Value| {
        let Outcome::Pending(request) = wb.update_in(cx, |wb, window, cx| {
            if wb.ozma.as_ref().is_none() {
                wb.execute_command("_isle.ozma.userView", vec![json!({"session":"panel","open":true,"schema":"crm"})], window, cx);
            }
            wb.execute_command("_isle.ozma.userView", vec![json!({"session":"panel","view":model})], window, cx)
        }) else { panic!() };
        cx.run_until_parked();
        request
    };
    let mut first = load(cx, parent);
    assert_eq!(first.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "child");
    let mut second = load(cx, page());
    assert_eq!(second.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "locked");
    let mut request = load(cx, page());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(view.can_import_csv(0) && view.can_import_csv(1));
        assert!(!view.can_import_csv(2));
        view.grid.collapsed.insert((0, 0, 0));
        assert!(!view.can_import_csv(1));
        view.grid.collapsed.clear();
    });
    click(cx, "ozma-child-1-expand");
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().can_import_csv(0)));
    choose(&wb, cx, 1, 2);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.model_at(0).unwrap().dirty() && !view.model_at(2).unwrap().dirty());
        assert_eq!(view.model_at(1).unwrap().operations()[0]["fields"]["stage"], "done");
        assert_eq!(view.grid_at(1).rows.len(), 2);
    });
    assert!(request.try_recv().unwrap().is_none());
}
