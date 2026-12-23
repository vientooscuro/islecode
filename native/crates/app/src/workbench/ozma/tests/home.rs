//! The main view of a connection: at the start of a project, and as the way back.
use super::*;
use gpui::{Entity, VisualTestContext};

fn command(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
    let outcome = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    cx.run_until_parked();
    outcome
}

fn opening(session: &str, name: (&str, &str), main: Value) -> Value {
    json!({"open":true,"session":session,"schema":name.0,"name":name.1,"title":format!("{}.{} · CRM", name.0, name.1),
        "connection":"crm","home":true,"editSource":true,"main":main})
}

fn menu() -> Value {
    json!({
        "info":{"columns":[{"name":"menu","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"menu"},"rows":[{"values":[{"value":[
            {"name":"Sales","size":6,"content":[{"name":"Orders","ref":{"schema":"crm","name":"orders"}},{"name":"Clients","ref":{"schema":"crm","name":"clients"}}]}
        ]}]}]}
    })
}

fn tabs(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (usize, Option<String>) {
    wb.read_with(cx, |wb, _| (wb.editors.all_tabs().count(), wb.ozma.as_ref().and_then(|v| v.named()).map(|(schema, name)| format!("{schema}.{name}"))))
}

#[gpui::test]
fn a_project_starts_on_its_main_view_in_place_of_the_welcome_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("workbench.action.openWalkthrough", vec![], w, cx)));
    cx.run_until_parked();
    assert_eq!(tabs(&wb, cx).0, 1);
    let Outcome::Ready(Ok(op)) = command(&wb, cx, opening("a", ("user", "main"), "startup".into())) else { panic!() };
    assert_eq!(op["type"], "load");
    assert_eq!(tabs(&wb, cx), (1, Some("user.main".into())));
    wb.update_in(cx, |wb, w, _| assert!(wb.editor_focus.is_focused(w)));
}

#[gpui::test]
fn the_main_view_never_opens_over_work_or_takes_the_keyboard(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let typing = wb.update_in(cx, |_, w, cx| {
        let focus = cx.focus_handle();
        w.focus(&focus, cx);
        focus
    });
    assert!(matches!(command(&wb, cx, opening("a", ("user", "main"), "startup".into())), Outcome::Ready(Ok(op)) if op["type"] == "load"));
    wb.update_in(cx, |_, w, _| assert!(typing.is_focused(w)));
    assert!(matches!(command(&wb, cx, opening("b", ("user", "main"), "startup".into())), Outcome::Ready(Ok(Value::Null))));

    let (wb, cx) = fixture(cx);
    wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("workbench.action.files.newUntitledFile", vec![], w, cx)));
    cx.run_until_parked();
    assert!(matches!(command(&wb, cx, opening("a", ("user", "main"), "startup".into())), Outcome::Ready(Ok(Value::Null))));
    assert_eq!(tabs(&wb, cx), (1, None));

    // The code of a server is restored before its connection is there, and waits for it.
    let (wb, cx) = fixture(cx);
    wb.update(cx, |wb, cx| {
        let path = Path::new("/CRM/Actions/crm/notify.js");
        let document = wb.waiting_document("islecode-ozma", path);
        wb.editors.open(document, false);
        wb.editors_changed(cx);
    });
    cx.run_until_parked();
    assert!(matches!(command(&wb, cx, opening("a", ("user", "main"), "startup".into())), Outcome::Ready(Ok(Value::Null))));
    assert_eq!(tabs(&wb, cx), (1, None));
    // The person can still go there.
    assert!(matches!(command(&wb, cx, opening("b", ("user", "main"), "show".into())), Outcome::Ready(Ok(op)) if op["type"] == "load"));
    assert_eq!(tabs(&wb, cx).0, 2);
}

#[gpui::test]
fn home_goes_back_to_the_open_main_view_and_its_links_work(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    command(&wb, cx, opening("main", ("user", "main"), Value::Null));
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"main","view":menu()})) else { panic!() };
    command(&wb, cx, opening("other", ("crm", "deals"), Value::Null));
    let Outcome::Pending(_other) = command(&wb, cx, json!({"session":"other","view":model::records::tests::writable()})) else { panic!() };
    assert_eq!(tabs(&wb, cx), (2, Some("crm.deals".into())));
    click(cx, "ozma-home");
    assert_eq!(tabs(&wb, cx), (2, Some("user.main".into())));
    click(cx, "ozma-menu-link-0");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["target"], json!({"schema":"crm","name":"orders","args":{}}));
    let mut page = model::records::tests::writable();
    page["info"]["columns"][0]["valueType"] = json!({"type":"string"});
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"main","view":page})) else { panic!() };
    // The keyboard is on the new page, though the clicked link is gone.
    cx.simulate_keystrokes("f");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().filters_open()));
    cx.simulate_keystrokes("escape");
    // The tab left its main view, so Home takes it back instead of opening another.
    click(cx, "ozma-home");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "main");
    assert_eq!(tabs(&wb, cx), (2, Some("user.main".into())));
    let Outcome::Pending(_request) = command(&wb, cx, json!({"session":"main","view":menu()})) else { panic!() };
    // A new request for the main view shows the same tab.
    assert!(matches!(command(&wb, cx, opening("again", ("user", "main"), "show".into())), Outcome::Ready(Ok(Value::Null))));
    assert_eq!(tabs(&wb, cx).0, 2);
}

#[gpui::test]
fn the_menu_of_a_tab_opens_the_source_of_a_view_that_is_still_loading(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let asked = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let log = asked.clone();
    wb.update(cx, |wb, _| {
        wb.commands.register("rscode.databases.editSource", move |_, args, _, _| {
            log.borrow_mut().extend(args);
            Outcome::done()
        });
    });
    command(&wb, cx, opening("a", ("crm", "deals"), Value::Null));
    let run = |cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, w, cx| {
            let tab = wb.ozma.as_ref().unwrap().tab;
            let run = wb.ozma_tab_source(tab).expect("Edit Source");
            run(wb, w, cx);
        });
        cx.run_until_parked();
    };
    run(cx);
    assert_eq!(*asked.borrow(), [json!({"connection":"crm","schema":"crm","name":"deals"})]);
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"a","view":model::records::tests::writable()})) else { panic!() };
    run(cx);
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["type"], "editSource");
    assert_eq!(asked.borrow().len(), 1);
}

fn catalog() -> Value {
    let group = |name: &str, from: usize| json!({"name":name,"size":3,"content":(from..from + 6).map(|i| json!({"name":format!("Page {i}"),"ref":{"schema":"crm","name":format!("page_{i}")}})).collect::<Vec<_>>()});
    let mut page = menu();
    page["result"]["rows"][0]["values"][0]["value"] = json!([{"name":"","content":[group("Sales", 0), group("Study", 6), group("People", 12)]}]);
    page
}

#[gpui::test]
fn a_menu_fills_the_width_with_cards_and_is_walked_and_searched_by_keyboard(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(gpui::px(1000.), gpui::px(700.)));
    command(&wb, cx, opening("main", ("user", "main"), Value::Null));
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"main","view":catalog()})) else { panic!() };
    let card = |cx: &mut VisualTestContext, name: &'static str| cx.debug_bounds(name).unwrap_or_else(|| panic!("Missing {name}"));
    let (first, last) = (card(cx, "ozma-menu-group-0"), card(cx, "ozma-menu-group-2"));
    assert_eq!(first.top(), last.top());
    assert!(last.right() - first.left() > gpui::px(850.), "{first:?} {last:?}");
    let mut open = |cx: &mut VisualTestContext, keys: &str, name: &str| {
        cx.simulate_keystrokes(keys);
        cx.run_until_parked();
        assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"]["name"], name);
        let Outcome::Pending(_page) = command(&wb, cx, json!({"session":"main","view":model::records::tests::writable()})) else { panic!() };
        cx.simulate_keystrokes("b");
        cx.run_until_parked();
        if let Outcome::Pending(next) = command(&wb, cx, json!({"session":"main","view":catalog()})) {
            request = next;
        } else {
            request = _page;
        }
    };
    open(cx, "down down right enter", "page_7");
    // "/" finds a page by its name and by its group.
    cx.simulate_keystrokes("/");
    cx.simulate_input("peo 14");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-menu-link-13").is_none());
    open(cx, "enter", "page_14");
    // In a split, the cards stand under each other and the search folds.
    cx.simulate_resize(gpui::size(gpui::px(480.), gpui::px(700.)));
    cx.run_until_parked();
    wb.update_in(cx, |wb, _, cx| {
        wb.ozma.as_mut().unwrap().find_in_menu(String::new());
        cx.notify();
    });
    cx.run_until_parked();
    let (first, last) = (card(cx, "ozma-menu-group-0"), card(cx, "ozma-menu-group-1"));
    assert_eq!(first.left(), last.left());
}

#[gpui::test]
fn the_menu_of_a_view_asks_an_agent_about_its_plan(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let asked = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let log = asked.clone();
    wb.update(cx, |wb, _| {
        wb.commands.register("_isle.databases.askView", move |_, args, _, _| {
            log.borrow_mut().extend(args);
            Outcome::done()
        });
    });
    command(&wb, cx, opening("a", ("crm", "deals"), Value::Null));
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"a","view":model::records::tests::writable()})) else { panic!() };
    click(cx, "ozma-actions");
    wb.update_in(cx, |wb, w, cx| {
        let run = wb.context_menu.as_ref().unwrap().item_runs["ozma.analyze"].clone();
        run(wb, w, cx);
    });
    cx.run_until_parked();
    assert_eq!(*asked.borrow(), [json!({"connection":"crm","text":"Look at the plan of the UserView crm.deals and suggest how to make it faster."})]);
    assert!(request.try_recv().unwrap().is_none(), "the page keeps its reply");
}
