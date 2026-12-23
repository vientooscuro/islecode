use super::super::data::tests::{Host, asked, chat, propose, query, respond, rows};
use super::*;
use crate::workbench::islands::tests::{Folder, click, shown};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::{Receiver, channel};

pub(in crate::workbench::agent_chat) fn login(id: &str, production: bool) -> Value {
    json!({ "sources": [{ "id": id, "name": "Shop", "engine": "sqlite", "production": production, "key": "address-1", "place": "/data/shop.db" }] })
}

pub(super) fn project<'a>(folder: &Folder, production: bool, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Host, &'a mut VisualTestContext) {
    let (wb, host, cx) = chat(folder, cx);
    wb.update(cx, |wb, cx| {
        wb.database_project = true;
        wb.agent_project_sources(&login("login-1", production), cx);
    });
    cx.run_until_parked();
    let _ = asked(&host);
    (wb, host, cx)
}

pub(super) fn working(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (String, Arc<AtomicBool>) {
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.turns.push(Turn { question: "How many orders?".into(), ..Default::default() });
        let mut job = Job::new(Provider::Codex, "Running");
        job.sources = session.sources.iter().map(|source| source.id.clone()).collect();
        let worker = job.cancel.clone();
        session.job = Some(job);
        let key = session.key.clone();
        wb.agent_chat.reset_view();
        (key, worker)
    })
}

pub(super) fn send(wb: &Entity<Workbench>, turn: &(String, Arc<AtomicBool>), request: DataRequest, cx: &mut VisualTestContext) -> Receiver<String> {
    let (reply, answer) = channel();
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, Message::Event(Event::Data { request, reply }), cx));
    cx.run_until_parked();
    answer
}

fn change(text: &str) -> DataRequest {
    DataRequest::Change { source: "login-1".into(), text: text.into(), title: "Rename Ann".into() }
}

#[gpui::test]
fn a_new_chat_has_the_projects_database(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-attached");
    let (wb, _host, cx) = project(&folder, false, cx);
    let attached = |wb: &Workbench| wb.agent_chat.active().sources.iter().map(|source| (source.id.clone(), source.alias.clone())).collect::<Vec<_>>();
    assert_eq!(wb.read_with(cx, |wb, _| attached(wb)), [("login-1".into(), "db1".into())]);
    wb.update(cx, |wb, cx| {
        wb.agent_chat.active_mut().turns.push(Turn::default());
        assert!(wb.agent_chat.add(Provider::Claude));
        assert_eq!(attached(wb), [("login-1".into(), "db1".into())]);
        // A new login reaches the chats that have the database already.
        wb.agent_project_sources(&login("login-2", false), cx);
        assert!(wb.agent_chat.chats.iter().all(|chat| chat.sources.len() == 1 && chat.sources[0].id == "login-2"));
        // Outside of a database project nothing attaches itself.
        wb.database_project = false;
        wb.agent_project_sources(&login("login-3", false), cx);
        assert_eq!(attached(wb), [("login-2".into(), "db1".into())]);
    });
}

#[gpui::test]
fn an_allowed_project_runs_reads_without_asking(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-grant");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let _first = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-share-project", cx);
    respond(&host, "query", rows(), cx);
    let second = propose(&wb, &host, &turn, query(json!({})), cx);
    respond(&host, "query", rows(), cx);
    assert!(second.try_recv().unwrap().contains("secret-ann"));

    // A change still waits.
    let _third = send(&wb, &turn, change("update people set name = 'Bo' where id = 1"), cx);
    assert!(asked(&host).is_none() && shown(cx, "agents-change-apply").is_some());
    click("agents-change-deny", cx);

    // The chip takes the permission back.
    click("agents-source-granted", cx);
    let _fourth = propose(&wb, &host, &turn, query(json!({})), cx);
    assert!(asked(&host).is_none() && shown(cx, "agents-query-show").is_some());
}

#[gpui::test]
fn production_always_asks(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-production");
    let (wb, host, cx) = project(&folder, true, cx);
    let turn = working(&wb, cx);
    wb.update(cx, |wb, _| {
        let sources = wb.agent_chat.active().sources.clone();
        wb.set_agent_reads(&sources, true);
        assert!(!wb.agent_reads_granted(&sources));
    });
    let _answer = propose(&wb, &host, &turn, query(json!({})), cx);
    assert!(shown(cx, "agents-query-show").is_some() && shown(cx, "agents-query-share-project").is_none());
}

#[gpui::test]
fn a_change_waits_for_apply_and_its_ticket_works_once(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-change");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let denied = send(&wb, &turn, change("delete from people"), cx);
    assert!(asked(&host).is_none(), "nothing runs before the user answers");
    assert!(shown(cx, "agents-change-warning").is_some(), "no WHERE");
    click("agents-change-deny", cx);
    assert_eq!(denied.try_recv().unwrap(), DENIED);
    assert!(asked(&host).is_none());

    let text = "update people set name = 'Bo' where id = 1";
    let applied = send(&wb, &turn, change(text), cx);
    assert!(shown(cx, "agents-change-warning").is_none());
    click("agents-change-apply", cx);
    let (request, reply) = asked(&host).expect("the extension is asked");
    assert_eq!((request["type"].as_str(), request.get("text")), (Some("change"), None), "the statement does not travel with the request");
    let ticket = request["ticket"].as_str().unwrap().to_owned();
    let take = |cx: &mut VisualTestContext| wb.update(cx, |wb, _| wb.agent_chat.approved.remove(&ticket));
    assert_eq!(take(cx), Some(json!({ "type": "apply", "source": "login-1", "text": text })));
    assert_eq!(take(cx), None);
    let _ = reply.send(Ok(json!({ "affected": 1 })));
    cx.run_until_parked();
    assert_eq!(applied.try_recv().unwrap(), "Applied. 1 rows affected.");
}

#[gpui::test]
fn a_publish_shows_the_difference(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-publish");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let publish = |old: &str| DataRequest::Publish { source: "login-1".into(), item: json!({ "schema": "crm", "name": "people" }), old: old.into(), new: "phone".into() };
    let unread = send(&wb, &turn, publish("mail"), cx);
    assert!(unread.try_recv().unwrap().starts_with("Read the source of this object first"));
    assert!(asked(&host).is_none(), "a refusal would tell something about the code");
    let shared = send(&wb, &turn, DataRequest::Source { source: "login-1".into(), items: vec![json!({ "schema": "crm", "name": "people" })] }, cx);
    assert!(asked(&host).is_none(), "code is asked for like rows");
    click("agents-change-apply", cx);
    let current = json!({ "text": "select\n  name,\n  mail\nfrom crm.people", "revision": "r1" });
    respond(&host, "code", json!({ "items": [{ "schema": "crm", "name": "people", "kind": "View", "text": current["text"], "revision": "r1" }] }), cx);
    assert!(shared.try_recv().unwrap().contains("from crm.people"));
    let missing = send(&wb, &turn, publish("fax"), cx);
    respond(&host, "source", current.clone(), cx);
    assert!(missing.try_recv().unwrap().contains("not in the current source"));
    let _answer = send(&wb, &turn, publish("mail"), cx);
    respond(&host, "source", current, cx);
    wb.read_with(cx, |wb, _| {
        let permission = wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap();
        assert_eq!(permission.detail.as_ref(), "Line 3\n  select\n    name,\n-   mail\n+   phone\n  from crm.people\n");
        let Answer::Change(Change { act: Act::Apply(request), .. }) = &permission.reply else { panic!("a change") };
        assert_eq!((request["revision"].as_str(), request["text"].as_str()), (Some("r1"), Some("select\n  name,\n  phone\nfrom crm.people")));
    });
}

#[test]
fn a_dangerous_statement_is_marked() {
    let marked = |text| warning(text, "postgres").is_some();
    assert!(marked("delete from people") && marked("UPDATE people SET a = 1") && marked("drop table people") && marked("alter table people drop column a"));
    assert!(!marked("delete from people where id = 1") && !marked("insert into people values (1)") && !marked("alter table people add column a int"));
    assert!(marked("delete from people -- where id = 1"), "a comment is no condition");
    assert!(marked("with x as (select 1 where true) delete from people"), "another statement's WHERE is no condition");
    assert!(marked("with gone as (delete from people returning id) select * from gone where id = 1"));
    assert!(!marked("with x as (select 1 as id) update people set a = 1 where id in (select id from x)"));
    assert!(!marked("insert into people values (1) on conflict (id) do update set a = 2"));
    assert!(!marked("create table orders (person int references people(id) on delete cascade)"));
    assert!(marked("do $$ begin null; end $$") && marked("vacuum"));
}

#[gpui::test]
fn a_chat_keeps_its_own_database_and_the_users_choice(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-identity");
    let (wb, _host, cx) = project(&folder, false, cx);
    wb.update(cx, |wb, cx| {
        wb.agent_chat.sources.open = Some(("login-1".into(), "people".into()));
        assert_eq!(wb.agent_open_object().as_deref(), Some("db1:people"));
        wb.agent_chat.sources.open = Some(("other".into(), "salaries".into()));
        assert_eq!(wb.agent_open_object(), None, "a database the chat does not have stays unnamed");

        // Another address under the same name is another database.
        wb.agent_chat.active_mut().turns.push(Turn::default());
        let mut other = login("login-2", false);
        other["sources"][0]["key"] = json!("address-2");
        wb.agent_project_sources(&other, cx);
        assert_eq!(wb.agent_chat.active().sources[0].id, "login-1");

        // A removed database does not come back with the next login.
        assert!(wb.agent_chat.add(Provider::Claude));
        assert_eq!(wb.agent_chat.active().sources[0].id, "login-2");
        wb.remove_agent_source("login-2");
        other["sources"][0]["id"] = json!("login-3");
        wb.agent_project_sources(&other, cx);
        assert!(wb.agent_chat.active().sources.is_empty());

        // The mark of the project's entry counts, not the one a chat still holds.
        let attached = wb.agent_chat.project[0].source.clone();
        wb.set_agent_reads(std::slice::from_ref(&attached), true);
        assert!(wb.agent_reads_granted(std::slice::from_ref(&attached)));
        other["sources"][0]["production"] = json!(true);
        wb.agent_project_sources(&other, cx);
        assert!(!wb.agent_reads_granted(&[attached]));
    });
}

pub(super) fn read(items: Value) -> DataRequest {
    DataRequest::Source { source: "login-1".into(), items: items.as_array().unwrap().clone() }
}

pub(super) fn trail(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> String {
    wb.read_with(cx, |wb, _| wb.agent_chat.active().turns.last().unwrap().trail.text())
}

#[gpui::test]
fn a_search_shares_lines_of_code_after_a_question_and_opens_their_objects_for_a_change(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-find");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let find = || DataRequest::Find { source: "login-1".into(), text: "total".into(), regex: false, kinds: vec!["Action"] };
    let denied = send(&wb, &turn, find(), cx);
    assert!(asked(&host).is_none() && shown(cx, "agents-change-apply").is_some(), "a line of code can hold a secret");
    click("agents-change-deny", cx);
    assert_eq!(denied.try_recv().unwrap(), DENIED);

    let found = send(&wb, &turn, find(), cx);
    click("agents-change-apply", cx);
    let secret = "0123456789abcdefghijklmnopqrstuvwxyz";
    let code = format!("// start\n\n  let total = 1; total += 2;\nconst token = \"{}total{secret}\";\n-----BEGIN PRIVATE KEY-----\n{secret}\n-----END PRIVATE KEY-----\nreturn total;", "a".repeat(300));
    let object = |name: &str, code: &str| json!({ "schema": "crm", "name": name, "kind": "Action", "text": code });
    let request = respond(&host, "find", json!({ "items": [object("sync", &code), object("other", &format!("let password = 'total{secret}';"))], "truncated": true, "skipped": ["Module"] }), cx);
    assert_eq!((&request["text"], &request["kinds"], &request["regex"]), (&json!("total"), &json!(["Action"]), &json!(false)));
    let text = found.try_recv().unwrap();
    assert!(text.contains("crm.sync (Action):3: let total = 1; total += 2;\ncrm.sync (Action):6: return total;"), "each line once, none of the secret: {text}");
    assert!(text.contains("Not searched, because this login may not read them: Module.") && text.contains("There are more lines"));
    assert!(!text.contains("0123") && !text.contains("aaa") && !text.contains("other"), "a match inside a secret says nothing: {text}");

    // Lines are not the object: a refusal of an edit would tell more of it.
    let publish = DataRequest::Publish { source: "login-1".into(), item: json!({ "schema": "crm", "name": "sync" }), old: "1".into(), new: "2".into() };
    assert!(send(&wb, &turn, publish, cx).try_recv().unwrap().contains("Lines from find are not enough"));
    assert!(asked(&host).is_none());
}

#[test]
fn a_found_line_is_cut_out_of_the_masked_code() {
    let found = |code: &str, text: &str, expression: bool| {
        let pattern = agent_runtime::code_pattern(text, expression).unwrap();
        found_text(&json!({ "items": [{ "schema": "crm", "name": "a", "kind": "View", "text": code }] }), &pattern).text
    };
    // The excerpt would start inside of the token, which is then no longer known as one.
    let line = format!("{}token = '{}'; call(total)", "x".repeat(500), "s3cr3t-".repeat(40));
    let text = found(&line, "TOTAL", false);
    assert!(text.contains("token = ***; call(total)") && !text.contains("s3cr3t") && text.contains(": …xxx"), "{text}");
    assert_eq!(found("let token = 'abcdef';", "token = .abc", true), "No line holds this text.", "an expression cannot feel its way into a secret");
    assert_eq!(found("a.b\naxb", "a.b", false), "crm.a (View):1: a.b");
    assert_eq!(found("a.b\naxb", "^A.b$", true), "crm.a (View):1: a.b\ncrm.a (View):2: axb");
    assert!(found(&"total\n".repeat(300), "total", false).starts_with("There are more lines"));
}

#[gpui::test]
fn several_objects_are_read_with_one_question(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-code");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let items = json!([{ "schema": "crm", "name": "a" }, { "schema": "crm", "name": "b", "kind": "Action" }, { "schema": "crm", "name": "c" }, { "schema": "crm", "name": "gone" }]);
    let code = send(&wb, &turn, read(items.clone()), cx);
    click("agents-change-apply", cx);
    let object = |name: &str, kind: &str, text: &str| json!({ "schema": "crm", "name": name, "kind": kind, "text": text, "revision": "r" });
    let request = respond(&host, "code", json!({ "items": [object("a", "View", "select 1"), object("b", "Action", &"x".repeat(100 * 1024)), object("c", "View", &"y".repeat(60 * 1024)),
        { "schema": "crm", "name": "gone", "error": "Unknown object crm.gone." }] }), cx);
    assert_eq!(request["items"], items);
    let text = code.try_recv().unwrap();
    assert!(text.starts_with("--- crm.a (View) ---\nselect 1\n--- crm.b (Action) ---\nxxx"));
    assert!(text.contains("crm.c (View): Left out, because this reply is full.") && !text.contains("yyy"));
    assert!(text.ends_with("crm.gone: Unknown object crm.gone.\n"));
    wb.read_with(cx, |wb, _| {
        let shared = |item: Value| wb.agent_read_code(&turn.0, "login-1", &item).is_some();
        assert!(shared(json!({ "schema": "crm", "name": "a" })) && shared(json!({ "schema": "crm", "name": "b", "kind": "Action" })));
        assert!(!shared(json!({ "schema": "crm", "name": "a", "kind": "Action" })) && !shared(json!({ "schema": "crm", "name": "gone" })));
        assert!(!shared(json!({ "schema": "crm", "name": "c" })), "it was left out, so nobody read it");
    });

    // Allowed for the project, nothing is asked. A production connection is never allowed so.
    wb.update(cx, |wb, _| {
        let sources = wb.agent_chat.active().sources.clone();
        wb.set_agent_reads(&sources, true);
    });
    let free = send(&wb, &turn, read(json!([{ "schema": "crm", "name": "d" }])), cx);
    respond(&host, "code", json!({ "items": [object("d", "View", "select 4")] }), cx);
    assert!(free.try_recv().unwrap().contains("select 4"));
}

#[test]
fn a_fragment_is_replaced_only_where_it_is_the_only_one() {
    let edits = |edits: &[(&str, &str)]| edits.iter().map(|(old, new)| ((*old).to_owned(), (*new).to_owned())).collect::<Vec<_>>();
    let run = |source: &str, list: &[(&str, &str)]| replaced(source, &edits(list));
    assert_eq!(run("a b c", &[("c", "x"), ("a", "")]).unwrap(), " b x", "in any order");
    assert_eq!(run("a b c", &[("a", "c"), ("c", "a")]).unwrap(), "c b a", "each is looked up in the source, not in the result of another");
    for (list, reason) in [(&[("", "x")][..], "empty"), (&[("d", "x")], "not in the current source"), (&[("a b", "x"), ("b c", "y")], "overlap")] {
        assert!(run("a b c", list).unwrap_err().contains(reason), "{reason}");
    }
    assert!(run("a a", &[("a", "b")]).unwrap_err().contains("more than once"));
    // An agent writes \n. The other lines keep their ends.
    assert_eq!(run("a\r\nb\r\nc", &[("a\nb", "a\nx\nb")]).unwrap(), "a\r\nx\r\nb\r\nc");
    assert_eq!(run("a\r\nb\nc", &[("b\nc", "d\ne")]).unwrap(), "a\r\nd\ne", "lines that end in another way stay so");
    assert_eq!(run("a\nb", &[("a\nb", "ы\n")]).unwrap(), "ы\n");
}

#[test]
fn an_edit_works_on_the_code_as_the_agent_saw_it() {
    let source = "let a = 1;\nconst token = 'hunter2-secret';\nlet b = 2;";
    let run = |old: &str, new: &str| replaced(source, &[(old.to_owned(), new.to_owned())]);
    assert_eq!(run("let b = 2", "let c = 3").unwrap(), "let a = 1;\nconst token = 'hunter2-secret';\nlet c = 3;", "the secret stays in the code");
    // A right guess gets the answer of a wrong one.
    let missing = run("let z = 9;", "x").unwrap_err();
    for guess in ["token = 'hunter2-secret'", "hunter2", "'h", "const token = 'hunter3-secret';"] {
        assert_eq!(run(guess, "x").unwrap_err(), missing, "{guess}");
    }
    for touching in ["const token = ***;", "***", "const token = ", ";\nlet b"] {
        assert_eq!(run(touching, "x").unwrap_err(), MASKED, "{touching:?}");
    }
    // Not next to the secret, but the mask would no longer know it.
    assert_eq!(run("const tok", "const x = 1, not_a_k").unwrap_err(), MASKED);
    // The same guess as new text is no question either.
    assert!(run("let a = 1;", "let a = 'hunter2-secret';").is_ok() && run("let a = 1;", "let a = 'hunter3-secret';").is_ok());
}

#[gpui::test]
fn a_guest_is_named_as_the_one_who_gets_the_code(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-project-guest");
    let (wb, _host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().job.as_mut().unwrap().provider = Provider::Cursor);
    let _code = send(&wb, &turn, read(json!([{ "schema": "crm", "name": "a" }])), cx);
    wb.read_with(cx, |wb, _| {
        let detail = wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().detail.clone();
        assert_eq!(detail.as_ref(), "Sends the code of crm.a to Cursor.");
    });
}
