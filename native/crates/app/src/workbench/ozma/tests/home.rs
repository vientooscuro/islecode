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
    click(cx, "ozma-menu-entry-1");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    assert_eq!(op["target"], json!({"schema":"crm","name":"orders","args":{}}));
    let Outcome::Pending(mut request) = command(&wb, cx, json!({"session":"main","view":model::records::tests::writable()})) else { panic!() };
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
