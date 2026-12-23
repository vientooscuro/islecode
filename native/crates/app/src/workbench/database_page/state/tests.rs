use super::*;

/// The page around the state: the text of the editor and what was posted.
#[derive(Default)]
struct Page {
    state: Workspace,
    editor: String,
    posts: Vec<Value>,
    last: Vec<Effect>,
}

impl Page {
    fn carry(&mut self, effects: Vec<Effect>) -> &mut Self {
        for effect in &effects {
            match effect {
                Effect::SetEditor(text) => self.editor.clone_from(text),
                Effect::Post(message) => self.posts.push(message.clone()),
                _ => {}
            }
        }
        self.last = effects;
        self
    }

    fn act(&mut self, action: impl FnOnce(&mut Workspace, &str) -> Vec<Effect>) -> &mut Self {
        let effects = action(&mut self.state, &self.editor);
        self.carry(effects)
    }

    fn get(&mut self, message: Value) -> &mut Self {
        self.act(|state, text| state.receive(&message, text))
    }

    fn posted(&mut self) -> Vec<Value> {
        mem::take(&mut self.posts)
    }

    fn work(&self) -> &Session {
        self.state.session().expect("a session is on screen")
    }

    fn open(&mut self, index: usize) -> &mut Self {
        self.act(|state, text| state.open_object(index, text))
    }

    fn mode(&mut self, mode: Mode) -> &mut Self {
        self.act(|state, text| state.change_mode(mode, text))
    }

    fn text(&self) -> &str {
        &self.work().message.text
    }
}

fn card(id: &str, engine: &str) -> Value {
    json!({ "id": id, "engine": engine, "name": id, "location": "there", "production": false, "remember": false })
}

fn catalog(id: &str, engine: &str, items: Value, live: &[&str]) -> Value {
    json!({
        "type": "catalog", "session": id, "items": items, "engine": engine, "name": id, "initial": true, "show": true, "crm": engine == "ozma",
        "sessions": live.iter().map(|id| card(id, engine)).collect::<Vec<_>>(), "saved": [],
    })
}

fn tables() -> Value {
    json!([
        { "kind": "Table", "schema": "public", "name": "users" },
        { "kind": "Table", "schema": "public", "name": "orders" },
        { "kind": "View", "schema": "public", "name": "totals" },
    ])
}

fn sql() -> Page {
    let mut page = Page::default();
    page.get(catalog("a", "postgres", tables(), &["a", "b"]));
    page
}

const VIEW: usize = 1;
const ACTION: usize = 2;

fn ozma() -> Page {
    let items = json!([
        { "kind": "Entity", "schema": "usr", "name": "orders" },
        { "kind": "View", "schema": "usr", "name": "board", "id": 7 },
        { "kind": "Action", "schema": "usr", "name": "send", "id": 8 },
        { "kind": "View", "schema": "usr", "name": "list", "id": 9 },
    ]);
    let mut page = Page::default();
    page.get(catalog("a", "ozma", items, &["a", "b"]));
    page
}

fn result(rows: usize, extra: Value) -> Value {
    let mut message = json!({
        "type": "result", "session": "a", "elapsed": 4, "text": "select 1",
        "result": { "columns": ["id"], "types": ["int4"], "rows": (0..rows).map(|n| json!([n.to_string()])).collect::<Vec<_>>() },
    });
    for (key, value) in extra.as_object().unwrap() {
        message[key] = value.clone();
    }
    message
}

fn home(extra: Value) -> Value {
    let mut message = json!({ "type": "home", "engines": ["postgres", "mongodb", "sqlite", "files", "ozma"], "project": false, "profiles": [], "sessions": [] });
    for (key, value) in extra.as_object().unwrap() {
        message[key] = value.clone();
    }
    message
}

#[test]
fn opening_an_object_asks_for_its_preview() {
    let mut page = sql();
    page.open(1);
    assert_eq!(page.posted(), [json!({ "type": "preview", "session": "a", "index": 1 })]);
    assert!(page.last.contains(&Effect::FoldIfNarrow));
    assert!(page.work().busy);
    assert_eq!(page.work().stats_line(), "Working…");
    assert_eq!(page.work().disconnect_label(), "Stop & Disconnect");
    assert_eq!(page.work().context_line(), "public.orders");
    // One request at a time.
    page.open(0);
    page.act(|state, text| state.refresh(text));
    assert!(page.posted().is_empty());
    assert_eq!(page.work().index, Some(1));
    page.carry(page.state.disconnect());
    assert_eq!(page.posted(), [json!({ "type": "disconnect", "session": "a" })]);
}

#[test]
fn a_preview_fills_the_editor_but_never_over_typed_text() {
    let mut page = sql();
    page.open(0).get(result(2, json!({ "preview": true, "text": "select * from users" })));
    assert_eq!(page.editor, "select * from users");
    assert_eq!(page.work().stats_line(), "Preview · 2 rows · 4 ms");
    assert!(page.last.contains(&Effect::ShowResult));
    page.open(1).get(result(1, json!({ "preview": true, "text": "select * from orders" })));
    assert_eq!(page.editor, "select * from orders");
    page.editor = "select mine".into();
    page.open(0).get(result(1, json!({ "preview": true, "text": "select * from users" })));
    assert_eq!(page.editor, "select mine");
}

#[test]
fn a_query_runs_the_selection_or_the_whole_text() {
    let mut page = sql();
    page.act(|state, text| state.run(text, ""));
    assert_eq!(page.state.notice.as_deref(), Some("Enter a query first."));
    assert!(page.posted().is_empty());
    page.editor = "select 1; select 2".into();
    page.act(|state, text| state.run(text, "select 2"));
    assert_eq!(page.posted(), [json!({ "type": "query", "session": "a", "mode": "sql", "text": "select 2" })]);
    assert_eq!(page.state.notice, None);
    assert_eq!(page.text(), "Working…");
    page.act(|state, text| state.run(text, ""));
    assert!(page.posted().is_empty(), "busy");
    page.get(result(0, json!({})));
    assert_eq!(page.text(), "The query returned no rows.");
    page.act(|state, text| state.run(text, ""));
    assert_eq!(page.posted()[0]["text"], "select 1; select 2");
    page.get(json!({ "type": "result", "session": "a", "elapsed": 9, "text": "x", "result": { "columns": [], "rows": [], "affected": 0 } }));
    assert_eq!(page.text(), "Statement completed.");
    assert_eq!(page.work().stats_line(), "0 affected · 9 ms");
    assert_eq!(page.editor, "select 1; select 2");
}

#[test]
fn drafts_belong_to_a_mode_and_where_the_text_is_the_objects_own_to_the_object() {
    let mut page = ozma();
    assert_eq!(page.work().mode, Mode::FunQl);
    page.editor = "select shared".into();
    page.open(VIEW);
    assert_eq!((page.work().mode, page.editor.as_str()), (Mode::View, "{}"));
    page.get(result(1, json!({})));
    page.editor = "{\"id\": 1}".into();
    page.open(3).get(result(1, json!({})));
    assert_eq!(page.editor, "{}");
    page.open(VIEW).get(result(1, json!({})));
    assert_eq!(page.editor, "{\"id\": 1}");
    // The FunQL of a view is its own, that of an entity is shared.
    page.mode(Mode::FunQl);
    assert_eq!(page.editor, "");
    page.editor = "select board".into();
    page.open(0).get(result(1, json!({})));
    assert_eq!((page.work().mode, page.editor.as_str()), (Mode::FunQl, "select shared"));
    page.mode(Mode::Sql);
    assert_eq!(page.editor, "");
    page.mode(Mode::FunQl);
    assert_eq!(page.editor, "select shared");
}

#[test]
fn an_emptied_draft_stays_empty() {
    let mut page = ozma();
    page.open(VIEW).get(result(1, json!({})));
    page.editor.clear();
    page.mode(Mode::Sql).mode(Mode::View);
    assert_eq!(page.editor, "{}", "nothing was typed yet");
    page.editor = "{\"id\": 1}".into();
    page.mode(Mode::Sql).mode(Mode::View);
    page.editor.clear();
    page.mode(Mode::Sql).mode(Mode::View);
    assert_eq!(page.editor, "");
}

#[test]
fn a_query_and_a_draft_carry_the_arguments_of_their_view() {
    let mut page = ozma();
    page.open(VIEW).get(result(1, json!({}))).posted();
    page.editor = "{\"id\": 2}".into();
    page.act(|state, text| state.open_crm(text));
    assert_eq!(page.posted(), [json!({ "type": "crm", "session": "a", "index": 1, "mode": "view", "text": "{\"id\": 2}", "argumentsText": "{\"id\": 2}" })]);
    page.mode(Mode::FunQl);
    page.editor = "select x".into();
    page.act(|state, text| state.validate(text, ""));
    assert_eq!(page.posted(), [json!({ "type": "query", "session": "a", "index": 1, "mode": "validate", "text": "select x", "argumentsText": "{\"id\": 2}" })]);
    page.get(json!({ "type": "cancelled", "session": "a" }));
    assert_eq!(page.text(), "Cancelled. Nothing was run.");
    page.act(|state, text| state.open_in_editor(text));
    assert_eq!(page.posted()[0]["argumentsText"], "{\"id\": 2}");
}

#[test]
fn source_replaces_a_draft_and_restore_brings_it_back() {
    let mut page = ozma();
    page.open(VIEW).get(result(1, json!({}))).posted();
    assert_eq!(page.work().editor_bar(), EditorBar { restore: false, open_crm: true, source: Some("Edit Source"), publish: false, validate: false, run: "▶ Run" });
    page.mode(Mode::FunQl);
    page.editor = "select mine".into();
    page.act(|state, text| state.source(text));
    assert_eq!(page.posted(), [json!({ "type": "source", "session": "a", "index": 1 })]);
    page.get(json!({ "type": "source", "session": "a", "index": 1, "text": "select theirs", "revision": "r1" }));
    assert_eq!(page.editor, "select theirs");
    assert_eq!(page.text(), "Source loaded. Changes stay local.");
    assert_eq!(page.work().editor_bar(), EditorBar { restore: true, open_crm: true, source: Some("Reload Source"), publish: true, validate: true, run: "▶ Run" });
    page.act(|state, text| state.restore_draft(text));
    assert_eq!(page.editor, "select mine");
    // The draft had no revision, so it cannot be published over one.
    assert_eq!(page.work().editor_bar(), EditorBar { restore: false, open_crm: true, source: Some("Edit Source"), publish: false, validate: true, run: "▶ Run" });
}

#[test]
fn a_loaded_source_is_not_read_again() {
    let mut page = ozma();
    page.open(ACTION);
    assert_eq!(page.posted(), [json!({ "type": "source", "session": "a", "index": 2 })]);
    page.get(json!({ "type": "source", "session": "a", "index": 2, "text": "code", "revision": "r1" }));
    assert_eq!((page.work().mode, page.work().editor_bar().run), (Mode::JavaScript, "Check"));
    page.editor = "code, changed".into();
    page.open(0).get(result(1, json!({}))).posted();
    page.open(ACTION);
    assert!(page.posted().is_empty());
    assert_eq!(page.editor, "code, changed");
    // The same for a view: Edit Source only shows what was loaded.
    page.get(json!({ "type": "source", "session": "a", "index": 1, "text": "q", "revision": "r2" }));
    page.mode(Mode::View).act(|state, text| state.source(text));
    assert!(page.posted().is_empty());
    assert_eq!((page.work().mode, page.editor.as_str()), (Mode::FunQl, "q"));
}

#[test]
fn publishing_sends_the_revision_and_keeps_the_new_one() {
    let mut page = ozma();
    page.get(json!({ "type": "source", "session": "a", "index": 1, "text": "q", "revision": "r1" }));
    page.editor = "q2".into();
    page.act(|state, text| state.publish(text));
    assert_eq!(page.posted(), [json!({ "type": "publish", "session": "a", "index": 1, "text": "q2", "revision": "r1" })]);
    page.get(json!({ "type": "published", "session": "a", "revision": "r2" }));
    assert_eq!((page.work().mode, page.text()), (Mode::View, "Published board."));
    page.mode(Mode::FunQl);
    assert_eq!(page.editor, "q2");
    page.act(|state, text| state.publish(text));
    assert_eq!(page.posted()[0]["revision"], "r2");
    // Refused: the source and its revision stay.
    page.get(json!({ "type": "error", "session": "a", "error": "The source changed.", "hint": "Changed" }));
    assert_eq!(page.editor, "q2");
    assert!(page.work().editor_bar().publish);
}

#[test]
fn a_failure_gives_the_agent_only_its_hint() {
    let mut page = sql();
    page.get(json!({ "type": "askable" }));
    page.editor = "select secret".into();
    page.act(|state, text| state.run(text, ""));
    page.get(json!({ "type": "error", "session": "a", "error": "full text of db.example", "hint": "Syntax error" }));
    let message = &page.work().message;
    assert_eq!((message.detail.as_deref(), message.action), (Some("full text of db.example"), Some(MessageAction::Ask)));
    assert_eq!(page.state.notice, None);
    page.act(|state, text| state.ask_error(text));
    let expected = Effect::Ask { session: Some("a".into()), kind: AskKind::Error, object: String::new(), query: "select secret".into(), hint: Some("Syntax error".into()) };
    assert!(page.last == [expected]);
    assert_eq!(ask_message(Some("a"), "why"), json!({ "type": "ask", "session": "a", "text": "why" }));
}

#[test]
fn replies_to_a_hidden_session_change_only_that_session() {
    let mut page = sql();
    page.editor = "select slow".into();
    page.act(|state, text| state.run(text, ""));
    page.get(catalog("b", "postgres", json!([]), &["a", "b"]));
    assert_eq!((page.work().id.as_str(), page.editor.as_str()), ("b", ""));
    assert!(!page.work().busy);
    page.editor = "select b".into();
    page.posted();
    page.get(result(3, json!({ "text": "select slow" })));
    assert!(page.last.is_empty());
    assert!(page.work().result.is_none());
    page.act(|state, text| state.switch_to("a", text));
    assert_eq!(page.posted(), [json!({ "type": "switch", "session": "a", "cached": true })]);
    assert_eq!(page.editor, "select slow");
    assert_eq!(page.work().stats_line(), "3 rows · 4 ms");
    assert!(!page.work().busy);
    assert!(page.last.contains(&Effect::Switched) && page.last.contains(&Effect::ShowResult));
    page.get(json!({ "type": "show", "session": "b" }));
    assert_eq!(page.editor, "select b");
}

#[test]
fn a_session_never_shown_is_asked_for_and_then_gets_what_waited() {
    let mut page = sql();
    page.get(json!({ "type": "structure", "session": "b", "index": 0, "columns": [] }));
    page.get(json!({ "type": "error", "session": "b", "error": "late" }));
    page.act(|state, text| state.switch_to("b", text));
    assert_eq!(page.posted(), [json!({ "type": "switch", "session": "b" })]);
    page.get(catalog("b", "postgres", tables(), &["a", "b"]));
    assert_eq!(page.work().message.detail.as_deref(), Some("late"));
    assert!(page.work().structure.is_none(), "for an object that is not selected");
}

#[test]
fn a_session_keeps_its_request_and_its_arrangement_while_hidden() {
    let mut page = sql();
    page.open(0).get(result(5, json!({})));
    page.state.arranged("ann", Some((0, true)), 2);
    page.state.set_inspecting(true);
    page.act(|state, text| state.refresh(text));
    page.get(catalog("b", "postgres", json!([]), &["a", "b"]));
    page.act(|state, text| state.switch_to("a", text));
    let work = page.work();
    assert!(work.busy && work.inspecting);
    assert_eq!(work.arrangement, Arrangement { filter: "ann".into(), sort: Some((0, true)), shown: Some(2) });
    assert_eq!(work.stats_line(), "2 of 5 rows · Sorted locally · 4 ms");
    assert_eq!(work.stats_tooltip(), "2 of 5 rows · Sorted locally · 4 ms. Sorting and filtering cover the loaded rows only.");
}

#[test]
fn sessions_the_host_ended_are_forgotten() {
    let mut page = sql();
    page.get(catalog("b", "postgres", json!([]), &["a", "b"]));
    page.get(json!({ "type": "sessions", "sessions": [card("b", "postgres")], "saved": [card("p", "sqlite")], "notice": "a: ended" }));
    assert!(page.last.contains(&Effect::Forget("a".into())));
    assert_eq!(page.state.notice.as_deref(), Some("a: ended"));
    assert_eq!(page.state.roster.saved[0].detail(), "SQLite · there");
    page.posted();
    page.act(|state, text| state.switch_to("a", text));
    assert_eq!(page.posted(), [json!({ "type": "switch", "session": "a" })]);
    // A new login starts afresh.
    page.get(catalog("a", "postgres", tables(), &["a", "b"]));
    assert_eq!(page.editor, "");
}

#[test]
fn a_connection_from_the_switcher_leaves_the_work_alone() {
    let mut page = sql();
    page.editor = "select 1".into();
    page.act(|state, text| state.pick(MenuAction::Connect { id: "p".into(), name: "Prod".into() }, text));
    assert_eq!(page.posted(), [json!({ "type": "connect", "id": "p" })]);
    assert_eq!(page.state.connecting.as_deref(), Some("Connecting to Prod…"));
    assert!(!page.work().busy);
    page.get(json!({ "type": "connectError", "error": "Prod: refused" }));
    assert_eq!((page.state.connecting.as_deref(), page.state.notice.as_deref()), (None, Some("Prod: refused")));
    assert_eq!(page.editor, "select 1");
    page.get(json!({ "type": "connectError" }));
    assert_eq!(page.state.notice, None);
}

#[test]
fn a_refreshed_catalog_keeps_the_drafts() {
    let mut page = sql();
    page.editor = "select 1".into();
    page.open(0).get(result(1, json!({})));
    page.act(|state, text| state.refresh(text));
    let mut message = catalog("a", "postgres", json!([]), &["a"]);
    message["show"] = Value::Null;
    message["initial"] = false.into();
    page.get(message);
    let work = page.work();
    assert_eq!((page.editor.as_str(), work.index, work.busy), ("select 1", None, false));
    assert!(page.text().starts_with("This database has no objects yet."));
    assert_eq!(work.no_groups_text(), "No objects found");
}

#[test]
fn structure_is_read_once_and_again_after_an_error() {
    let mut page = sql();
    page.open(0).get(result(1, json!({}))).posted();
    page.act(|state, text| state.show_tab(ObjectView::Structure, text));
    assert_eq!(page.posted(), [json!({ "type": "describe", "session": "a", "index": 0 })]);
    assert_eq!(page.work().structure_text().unwrap(), "Loading structure…");
    page.get(json!({ "type": "structure", "session": "a", "index": 1, "columns": [] }));
    assert!(page.work().structure.is_none(), "for another object");
    page.get(json!({ "type": "structure", "session": "a", "index": 0, "error": "No access." }));
    assert_eq!(page.work().structure_text().unwrap(), "No access. Select the Structure tab to try again.");
    assert!(!page.work().results_bar(true).ask);
    page.act(|state, text| state.show_tab(ObjectView::Structure, text));
    assert_eq!(page.posted().len(), 1);
    page.get(json!({ "type": "structure", "session": "a", "index": 0, "columns": [
        { "name": "id", "type": "int4", "nullable": false, "key": true }, { "name": "order", "references": "public.orders.id" },
    ] }));
    page.act(|state, text| state.show_tab(ObjectView::Data, text));
    page.act(|state, text| state.show_tab(ObjectView::Structure, text));
    assert!(page.posted().is_empty());
    let work = page.work();
    assert_eq!(work.structure_text(), None);
    assert!(work.results_bar(true).ask);
    let columns = work.structure.as_ref().unwrap().columns().unwrap();
    assert_eq!((columns[0].nullable_text(), columns[0].key_text(), columns[1].nullable_text()), ("No", "Primary", ""));
    let calls = std::cell::Cell::new(0);
    let find = |items: &[Value], reference: &str| {
        calls.set(calls.get() + 1);
        items.iter().position(|item| reference.contains(item["name"].as_str().unwrap()))
    };
    assert_eq!(work.reference_targets(find), [None, Some(1)]);
    assert_eq!(work.reference_targets(find), [None, Some(1)]);
    assert_eq!(calls.get(), 1);
    page.act(|state, text| state.open_reference(1, text));
    assert_eq!(page.posted(), [json!({ "type": "describe", "session": "a", "index": 1 })]);
    assert!(!page.work().busy);
    // Back on Data, which this object did not load yet.
    page.act(|state, text| state.show_tab(ObjectView::Data, text));
    assert_eq!(page.posted(), [json!({ "type": "preview", "session": "a", "index": 1 })]);
}

#[test]
fn an_error_brings_the_data_back() {
    let mut page = sql();
    page.open(0).get(result(1, json!({})));
    page.act(|state, text| state.show_tab(ObjectView::Structure, text));
    page.get(json!({ "type": "error", "session": "a", "error": "gone" }));
    assert_eq!(page.work().view, ObjectView::Data);
}

#[test]
fn objects_are_grouped_and_filtered() {
    let mut page = ozma();
    let labels = |page: &Page| page.work().groups().iter().map(|group| (group.label.clone(), group.items.clone())).collect::<Vec<_>>();
    assert_eq!(labels(&page), [("usr · Entities".into(), vec![0]), ("usr · UserViews".into(), vec![1, 3]), ("usr · Actions".into(), vec![2])]);
    page.state.filter_objects("BOARD");
    assert_eq!(labels(&page), [("usr · UserViews".into(), vec![1])]);
    page.state.filter_objects("nothing");
    assert!(page.work().groups().is_empty());
    assert_eq!(page.work().no_groups_text(), "No matches");
}

#[test]
fn a_draft_from_an_editor_lands_on_its_object() {
    let mut page = ozma();
    page.open(VIEW).get(result(1, json!({})));
    page.editor = "{\"id\": 1}".into();
    page.get(json!({ "type": "draft", "session": "a", "draft": { "index": 1, "mode": "funql", "text": "select new", "revision": "r5", "argumentsText": "{\"id\": 5}" } }));
    assert_eq!((page.work().mode, page.editor.as_str()), (Mode::FunQl, "select new"));
    assert_eq!(page.text(), "Review the editor selection before running it.");
    assert!(page.last.contains(&Effect::FocusEditor) && page.last.contains(&Effect::FoldToWidth));
    assert!(page.work().editor_bar().publish);
    page.mode(Mode::View);
    assert_eq!(page.editor, "{\"id\": 5}");
    assert!(page.work().editor_bar().restore);
    page.act(|state, text| state.restore_draft(text));
    assert_eq!(page.editor, "{\"id\": 1}");
    // An object the catalog no longer has.
    page.get(json!({ "type": "draft", "session": "a", "draft": { "index": -1, "mode": "sql", "text": "select 1" } }));
    assert_eq!((page.work().index, page.editor.as_str()), (None, "select 1"));
}

#[test]
fn a_form_result_is_drawn_as_records() {
    let mut page = ozma();
    let mut message = result(30, json!({}));
    message["result"]["form"] = true.into();
    page.open(0).get(message);
    page.state.set_inspecting(true);
    assert!(page.work().cards && !page.work().shows_inspector());
    let bar = page.work().results_bar(false);
    assert_eq!((bar.presentation, bar.inspect, bar.copy, bar.ask), (Some("Table"), false, true, false));
    page.state.show_more_cards();
    assert_eq!(page.work().cards_shown, 40);
    page.state.toggle_cards();
    assert!(page.work().shows_inspector());
    assert_eq!(page.work().results_bar(false).presentation, Some("Form"));
}

#[test]
fn copying_is_confirmed_until_the_statistics_change() {
    let mut page = sql();
    page.open(0).get(result(2, json!({}))).posted();
    page.carry(page.state.copy_value(None));
    assert_eq!(page.posted(), [json!({ "type": "copy", "session": "a", "text": "NULL" })]);
    page.get(json!({ "type": "copied", "session": "a" }));
    assert_eq!(page.work().stats_line(), "Copied");
    page.state.arranged("zz", None, 0);
    assert_eq!(page.work().stats_line(), "0 of 2 rows · 4 ms");
    assert_eq!(page.text(), NO_MATCHING_ROW);
}

#[test]
fn the_home_screen_lists_connections_and_opens_the_form_without_them() {
    let mut page = Page::default();
    assert!(matches!(page.state.screen(), Screen::Starting));
    page.get(home(json!({})));
    assert!(matches!(page.state.screen(), Screen::Home));
    let form = &page.state.form;
    assert!(form.open && !form.closable && form.empty_text().is_some());
    assert_eq!(form.engine, Some(Engine::Postgres));
    assert!(page.last.contains(&Effect::ResetForm { all: true }));
    page.get(home(json!({ "profiles": [card("p", "postgres")] })));
    assert!(!page.state.form.open && page.state.form.shows_new());
    page.act(|state, _| state.toggle_form());
    assert_eq!(page.last, [Effect::FocusField(Field::Name)]);
    page.act(|state, _| state.cancel_form());
    assert!(!page.state.form.open);
    page.get(home(json!({ "profiles": [card("p", "postgres")], "engine": "ozma", "connecting": true, "error": "No route." })));
    assert!(page.state.form.open && page.state.home_busy);
    assert_eq!((page.state.form.engine, page.state.notice.as_deref()), (Some(Engine::Ozma), Some("No route.")));
    assert_eq!(page.state.connect_label(), "Connecting…");
    page.get(json!({ "type": "cancelled" }));
    assert_eq!((page.state.connect_label(), page.state.notice.as_deref()), ("Connect", None));
}

#[test]
fn going_home_and_back_keeps_the_work() {
    let mut page = sql();
    page.editor = "select 1".into();
    page.act(|state, text| state.pick(MenuAction::Home { form: true }, text));
    assert_eq!(page.posted(), [json!({ "type": "home", "form": true })]);
    page.get(home(json!({ "sessions": [card("a", "postgres")], "form": true })));
    assert!(page.last.contains(&Effect::FocusField(Field::Name)));
    page.editor.clear();
    page.act(|state, text| state.switch_to("a", text));
    assert_eq!(page.editor, "select 1");
    assert!(page.last.contains(&Effect::ClearSecrets));
}

#[test]
fn a_connection_row_offers_what_its_state_allows() {
    let titles = |entries: Vec<MenuEntry>| {
        entries
            .into_iter()
            .map(|entry| match entry {
                MenuEntry::Separator => "-".into(),
                MenuEntry::Group(title) => title.into(),
                MenuEntry::Item { title, .. } => title,
            })
            .collect::<Vec<Cow<str>>>()
    };
    let mut profile = Profile::parse(&card("p", "postgres")).unwrap();
    assert_eq!(titles(profile.saved_menu()), ["Rename…", "Remember Password", "Mark as Production", "Forget…"]);
    (profile.remember, profile.production) = (true, true);
    assert_eq!(titles(profile.saved_menu()), ["Rename…", "Forget Password", "Remove Production Mark", "Forget…"]);
    profile.engine = Engine::Sqlite;
    assert_eq!(titles(profile.saved_menu()), ["Rename…", "Remove Production Mark", "Forget…"]);
    let mut page = Page::default();
    page.get(home(json!({ "profiles": [card("p", "postgres")] })));
    let edit = MenuAction::Edit { kind: "remember", id: "p".into() };
    page.act(|state, text| state.pick(edit.clone(), text));
    assert_eq!(page.posted(), [json!({ "type": "remember", "id": "p" })]);
    page.act(|state, text| state.pick(edit, text)).act(|state, _| state.connect_saved("p"));
    assert!(page.posted().is_empty(), "one request at a time");
    let page = sql();
    assert_eq!(titles(page.state.switcher_menu()), ["Connected", "a", "b", "-", "New Connection…", "All Connections", "Disconnect"]);
}

#[test]
fn each_engine_has_its_own_fields() {
    let mut page = Page::default();
    page.get(json!({ "type": "setup", "engines": ["postgres", "mongodb", "files", "ozma"], "project": true }));
    assert!(page.state.form.remember && !page.state.form.shows_save());
    let fields = |page: &Page| page.state.form.fields().iter().map(|spec| spec.label).collect::<Vec<_>>();
    assert_eq!(fields(&page), ["Connection Name", "Host", "Port", "Database", "User"]);
    assert_eq!(page.state.form.fields()[2].value, "5432");
    page.act(|state, _| state.choose(Engine::MongoDb));
    assert_eq!(fields(&page).last(), Some(&"Authentication Database"));
    page.act(|state, _| state.choose(Engine::Files));
    assert_eq!(fields(&page), ["Connection Name"]);
    assert!(!page.state.form.shows_remember() && !page.state.form.shows_tls());
    assert_eq!(page.state.connect_label(), "Choose Files…");
    page.act(|state, _| state.choose(Engine::Sqlite));
    assert_eq!(page.state.form.engine, Some(Engine::Files), "not offered");
    page.act(|state, _| state.choose(Engine::Ozma));
    assert_eq!(fields(&page), ["Connection Name", "Instance or API URL", "OAuth Token URL", "Client ID", "Client Secret", "User Name", "Password"]);
    assert_eq!(page.state.form.fields().iter().filter(|spec| spec.masked).map(|spec| spec.field).collect::<Vec<_>>(), [Field::Secret, Field::Password]);
}

#[test]
fn an_ozma_login_carries_its_secrets_beside_the_profile() {
    let mut page = Page::default();
    page.get(home(json!({ "engine": "ozma" })));
    page.act(|state, _| state.connect(&FormValues::default()));
    assert!(page.posted().is_empty() && page.last.contains(&Effect::FocusField(Field::Host)));
    page.state.form.remember = true;
    let values = FormValues { host: "demo", user: "client", username: "ann", secret: "s", password: "p", port: "5432", ..FormValues::default() };
    page.act(|state, _| state.connect(&values));
    assert_eq!(format!("{:?}", page.last), "[Post(\"connect\")]");
    assert_eq!(page.posted(), [json!({
        "type": "connect", "save": true, "secret": "s", "password": "p",
        "profile": { "engine": "ozma", "name": "", "host": "demo", "port": "", "database": "", "user": "client", "username": "ann", "authSource": "", "tls": true, "remember": true },
    })]);
    page.get(json!({ "type": "error", "error": "401" }));
    page.act(|state, _| state.connect(&FormValues { host: "demo", ..FormValues::default() }));
    let message = &page.posted()[0];
    assert!(message.get("secret").is_none() && message.get("password").is_none());
}

#[test]
fn another_engine_never_sends_a_secret_left_in_the_form() {
    let mut page = Page::default();
    page.get(home(json!({})));
    page.state.form.save = false;
    page.state.form.remember = true;
    let values = FormValues { host: "localhost", port: "0", secret: "s", password: "p", username: "ann", ..FormValues::default() };
    page.act(|state, _| state.connect(&values));
    assert!(page.last.contains(&Effect::FocusField(Field::Port)));
    page.act(|state, _| state.connect(&FormValues { port: "5432", ..values }));
    let message = &page.posted()[0];
    assert!(message.get("secret").is_none() && message.get("password").is_none());
    assert_eq!((&message["profile"]["username"], &message["profile"]["remember"], &message["save"]), (&json!(""), &json!(false), &json!(false)));
}

fn tab() -> ObjectTab {
    let mut tab = ObjectTab::default();
    tab.receive(&json!({ "type": "open", "title": "users", "object": "public.users", "structure": true, "askable": true, "query": true }));
    tab
}

fn tab_result(rows: Value) -> Value {
    json!({ "type": "result", "text": "select 1", "production": true, "result": { "columns": ["id"], "rows": rows, "clipped": true, "elapsed": 3 } })
}

#[test]
fn a_tab_keeps_its_rows_until_the_new_ones_come() {
    let mut tab = tab();
    assert_eq!((tab.heading(), tab.refresh_label(), tab.stats_line().as_ref()), ("public.users", "Refresh", "Working…"));
    assert!(tab.refresh().is_empty(), "busy");
    tab.receive(&tab_result(json!([["1"]])));
    assert!(tab.production);
    assert_eq!(tab.stats_line(), "1 row · First rows only · 3 ms");
    tab.arranged("x", None, 0);
    assert_eq!((tab.stats_line().as_ref(), tab.message.text.as_ref()), ("0 of 1 row · First rows only · 3 ms", NO_MATCHING_ROW));
    assert_eq!(tab.refresh(), [Effect::Post(json!({ "type": "run" }))]);
    tab.receive(&json!({ "type": "loading" }));
    assert!(tab.busy && tab.has_rows());
    tab.receive(&json!({ "type": "offline" }));
    assert!(tab.has_rows() && tab.message.action.is_none());
    tab.receive(&tab_result(json!([])));
    assert_eq!((tab.message.text.as_ref(), tab.arrangement.clone()), ("There are no rows.", Arrangement::default()));
}

#[test]
fn a_tab_says_why_it_has_no_rows() {
    let mut tab = tab();
    tab.receive(&json!({ "type": "offline" }));
    assert_eq!(tab.message.action, Some(MessageAction::Connect));
    assert_eq!(tab.run(), [Effect::Post(json!({ "type": "run" }))]);
    tab.receive(&json!({ "type": "error", "error": "full", "hint": "short" }));
    assert_eq!((tab.message.text.as_ref(), tab.message.detail.as_deref()), (REQUEST_FAILED, Some("full")));
    assert!(tab.shows_ask());
    assert!(tab.ask() == [Effect::Ask { session: None, kind: AskKind::Error, object: "public.users".into(), query: String::new(), hint: Some("short".into()) }]);
    tab.receive(&json!({ "type": "cancelled" }));
    assert_eq!(tab.message.text, "Nothing was run.");
    assert!(!tab.shows_ask());
}

#[test]
fn a_tab_reads_its_structure_when_it_is_first_shown() {
    let mut tab = tab();
    tab.receive(&tab_result(json!([["1"]])));
    let describe = [Effect::Post(json!({ "type": "describe" }))];
    assert_eq!(tab.show_tab(ObjectView::Structure), describe);
    tab.receive(&json!({ "type": "structure", "error": "No access." }));
    assert_eq!(tab.structure_text().unwrap(), "No access. Choose Refresh to try again.");
    assert_eq!(tab.refresh(), describe);
    tab.receive(&json!({ "type": "structure", "columns": [{ "name": "id" }] }));
    assert!(tab.show_tab(ObjectView::Data).is_empty() && tab.show_tab(ObjectView::Structure).is_empty());
    assert!(tab.shows_ask() && !tab.has_rows());
    assert_eq!(tab.refresh(), describe);
    assert_eq!(tab.reference("public.orders.id"), [Effect::Post(json!({ "type": "reference", "name": "public.orders" }))]);
    assert_eq!(tab.query(), [Effect::Post(json!({ "type": "query" }))]);
    assert_eq!(tab.copy_value(None), [Effect::Post(json!({ "type": "copy", "text": "" }))]);
}

/// The connection logs in again on a new page: its session has a new id.
fn reconnect(kept: &mut Vec<Kept>, message: Value) -> Page {
    let mut page = Page::default();
    if let Some(kept) = Kept::claim(kept, &message) {
        page.state.resume(kept);
    }
    page.get(message);
    page
}

fn renamed(mut message: Value, id: &str) -> Value {
    message["session"] = json!(id);
    message["sessions"][0]["id"] = json!(id);
    message
}

#[test]
fn a_restart_keeps_the_drafts_of_a_connection() {
    let mut page = ozma();
    page.mode(Mode::Sql);
    page.editor = "select typed".into();
    page.open(VIEW).get(result(1, json!({})));
    page.editor = "{\"id\": 4}".into();
    let mut kept = page.state.keep(&page.editor);
    assert_eq!(kept.len(), 1);
    assert!(page.state.session().is_none());

    // The catalog moved, and the view has a new id.
    let items = json!([{ "kind": "View", "schema": "usr", "name": "board", "id": 70 }, { "kind": "Entity", "schema": "usr", "name": "orders" }]);
    let mut page = reconnect(&mut kept, renamed(catalog("a", "ozma", items.clone(), &["a"]), "new"));
    assert!(kept.is_empty(), "the copy is given once");
    assert_eq!((page.work().mode, page.work().index, page.editor.as_str()), (Mode::View, Some(0), "{\"id\": 4}"));
    assert!(page.posted().is_empty() && page.state.notice.is_none());
    page.get(result(1, json!({ "session": "new", "preview": true, "text": "select preview" })));
    assert_eq!(page.editor, "{\"id\": 4}", "a preview does not take its place");
    page.mode(Mode::Sql);
    assert_eq!(page.editor, "select typed");
    let page = reconnect(&mut kept, catalog("a", "ozma", items, &["a"]));
    assert_eq!(page.editor, "");
}

#[test]
fn only_the_same_connection_gets_the_drafts_and_twins_get_theirs_in_order() {
    let mut page = sql();
    page.editor = "first".into();
    page.get(catalog("b", "postgres", tables(), &["a", "b"]));
    page.editor = "second".into();
    let mut kept = page.state.keep(&page.editor);
    kept[1].name = "a".into();
    let mut other = catalog("a", "postgres", tables(), &["a"]);
    other["sessions"][0]["location"] = json!("elsewhere");
    assert_eq!(reconnect(&mut kept, other).editor, "");
    assert_eq!(reconnect(&mut kept, catalog("a", "mysql", tables(), &["a"])).editor, "");
    let mut hidden = catalog("a", "postgres", tables(), &["a"]);
    hidden["show"] = json!(false);
    assert!(Kept::claim(&mut kept, &hidden).is_none());
    assert_eq!(kept.len(), 2);
    let back = |kept: &mut Vec<Kept>, id| reconnect(kept, renamed(catalog("a", "postgres", tables(), &["a"]), id)).editor;
    assert_eq!([back(&mut kept, "x"), back(&mut kept, "y")], ["first", "second"]);
}

#[test]
fn an_edited_source_comes_back_without_its_revision() {
    let mut page = ozma();
    page.get(json!({ "type": "source", "session": "a", "index": 1, "text": "select theirs", "revision": "r1" }));
    page.editor = "select mine".into();
    assert!(page.work().editor_bar().publish);
    let mut kept = page.state.keep(&page.editor);
    let items = json!([{ "kind": "View", "schema": "usr", "name": "board", "id": 7 }]);
    let mut page = reconnect(&mut kept, catalog("a", "ozma", items, &["a"]));
    assert_eq!((page.work().mode, page.editor.as_str()), (Mode::FunQl, "select mine"));
    assert_eq!((page.work().editor_bar().publish, page.work().editor_bar().source), (false, Some("Edit Source")));
    page.act(|state, text| state.source(text)).get(json!({ "type": "source", "session": "a", "index": 0, "text": "select newer", "revision": "r2" }));
    assert_eq!(page.editor, "select newer");
    assert!(page.work().editor_bar().publish && page.work().editor_bar().restore);
    page.act(|state, text| state.restore_draft(text));
    assert_eq!(page.editor, "select mine");
}

#[test]
fn the_text_of_an_object_that_is_gone_waits_under_restore_draft() {
    let mut page = ozma();
    page.get(json!({ "type": "source", "session": "a", "index": 2, "text": "code", "revision": "r1" }));
    page.editor = "my code".into();
    let mut kept = page.state.keep(&page.editor);
    let mut page = reconnect(&mut kept, catalog("a", "ozma", json!([{ "kind": "Entity", "schema": "usr", "name": "orders" }]), &["a"]));
    assert_eq!((page.work().mode, page.work().index, page.editor.as_str()), (Mode::JavaScript, None, ""));
    assert_eq!(page.state.notice.as_deref(), Some(LOST_OBJECTS));
    assert!(page.work().editor_bar().restore);
    page.act(|state, text| state.restore_draft(text));
    assert_eq!(page.editor, "my code");
}

#[test]
fn a_restart_keeps_no_result_and_nothing_of_an_untouched_session() {
    let mut page = ozma();
    page.open(VIEW).get(result(3, json!({})));
    assert!(page.state.keep(&page.editor).is_empty(), "the editor's own empty object is nobody's text");
    let mut page = sql();
    page.open(0).get(result(3, json!({ "preview": true, "text": "select preview" })));
    let mut kept = page.state.keep(&page.editor);
    let mut page = reconnect(&mut kept, catalog("a", "postgres", tables(), &["a"]));
    assert!(page.work().result.is_none() && page.work().index == Some(0));
    // An untouched preview still gives way to the next one.
    page.open(1).get(result(1, json!({ "preview": true, "text": "select other" })));
    assert_eq!(page.editor, "select other");
}

#[test]
fn a_draft_that_comes_with_the_catalog_leaves_the_kept_text_under_restore() {
    let mut page = sql();
    page.editor = "typed".into();
    let mut kept = page.state.keep(&page.editor);
    let mut message = catalog("a", "postgres", tables(), &["a"]);
    message["draft"] = json!({ "index": 1, "mode": "sql", "text": "from a file" });
    let mut page = reconnect(&mut kept, message);
    assert_eq!((page.work().index, page.editor.as_str()), (Some(1), "from a file"));
    page.act(|state, text| state.restore_draft(text));
    assert_eq!(page.editor, "typed");
}

#[test]
fn a_slow_result_is_offered_for_analysis() {
    let mut page = sql();
    page.get(json!({ "type": "askable" }));
    page.editor = "select slow".into();
    page.act(|state, text| state.run(text, ""));
    page.get(result(1, json!({ "text": "select slow", "elapsed": 1000 })));
    assert!(!page.work().results_bar(true).slow);
    page.act(|state, text| state.run(text, ""));
    page.get(result(1, json!({ "text": "select slow", "elapsed": 2440 })));
    assert!(page.work().results_bar(true).slow && !page.work().results_bar(false).slow);
    page.act(|state, text| state.ask_slow(text));
    let ask = |object: &str, query: &str| [Effect::Ask { session: Some("a".into()), kind: AskKind::Slow(Some(2440)), object: object.into(), query: query.into(), hint: None }];
    assert!(page.last == ask("", "select slow"));
    // A write has no plan here.
    page.act(|state, text| state.run(text, ""));
    page.get(json!({ "type": "result", "session": "a", "elapsed": 9000, "text": "x", "result": { "columns": [], "rows": [], "affected": 5 } }));
    assert!(!page.work().results_bar(true).slow);

    let mut page = ozma();
    page.get(json!({ "type": "askable" }));
    page.open(VIEW).get(result(1, json!({ "text": "{}", "elapsed": 2440 })));
    assert!(page.work().results_bar(true).slow);
    page.act(|state, text| state.ask_slow(text));
    assert!(page.last == ask("usr.board", ""), "the arguments of a view are not its query");
    page.mode(Mode::Sql);
    page.editor = "select 1".into();
    page.act(|state, text| state.run(text, ""));
    page.get(result(1, json!({ "elapsed": 2440 })));
    assert!(!page.work().results_bar(true).slow, "no plan of the server's own SQL");
}

#[test]
fn a_tab_offers_the_analysis_too() {
    let mut tab = tab();
    let mut slow = tab_result(json!([["1"]]));
    tab.receive(&slow);
    assert_eq!(tab.slow(), None);
    slow["result"]["elapsed"] = json!(1500);
    tab.receive(&slow);
    assert!(tab.ask_slow() == [Effect::Ask { session: None, kind: AskKind::Slow(Some(1500)), object: "public.users".into(), query: "select 1".into(), hint: None }]);
    tab.show_tab(ObjectView::Structure);
    assert_eq!(tab.slow(), None);
}
