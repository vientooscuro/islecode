use super::super::super::islands::tests::{Folder, click, run, shown, window};
use super::super::super::layout::Part;
use super::*;
use crate::host_sync::{HostMessage, HostSync};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::{Receiver, TryRecvError, channel};

pub(in crate::workbench::agent_chat) type Host = Receiver<HostMessage>;

pub(in crate::workbench::agent_chat) fn source() -> Source {
    Source {
        id: "login-1".into(),
        name: "Shop".into(),
        engine: "sqlite".into(),
        production: false,
        alias: "db1".into(),
    }
}

pub(in crate::workbench::agent_chat) fn chat<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Host, &'a mut VisualTestContext) {
    let (wb, cx) = window(folder, "islands", cx);
    let (sender, host) = channel();
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        wb.host = HostSync::new(sender);
    });
    run(&wb, "islecode.agents.focus", cx);
    (wb, host, cx)
}

/// A turn whose worker is the test.
pub(in crate::workbench::agent_chat) fn working(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (String, Arc<AtomicBool>) {
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.sources = vec![source()];
        session.turns.push(Turn {
            question: "How many orders?".into(),
            ..Default::default()
        });
        let mut job = Job::new(Provider::Codex, "Running");
        job.sources = vec![source().id];
        let worker = job.cancel.clone();
        session.job = Some(job);
        let key = session.key.clone();
        wb.agent_chat.reset_view();
        (key, worker)
    })
}

/// The next request to the extension, past the workbench's own messages.
pub(in crate::workbench::agent_chat) fn asked(host: &Host) -> Option<(Value, oneshot::Sender<Result<Value, Value>>)> {
    host.try_iter()
        .filter(|message| message.method == "$executeContributedCommand" && message.args[0] == COMMAND)
        .map(|mut message| (message.args.remove(1), message.reply.unwrap()))
        .next()
}

pub(in crate::workbench::agent_chat) fn respond(host: &Host, kind: &str, answer: Value, cx: &mut VisualTestContext) -> Value {
    cx.run_until_parked();
    let (request, reply) = asked(host).unwrap_or_else(|| panic!("{kind} reaches the extension"));
    assert_eq!(request["type"], kind);
    let _ = reply.send(Ok(answer));
    cx.run_until_parked();
    request
}

pub(in crate::workbench::agent_chat) fn query(show: Value) -> Query {
    Query {
        text: "select name, total from orders".into(),
        item: None,
        inputs: Vec::new(),
        show: serde_json::from_value(show).unwrap(),
    }
}

pub(in crate::workbench::agent_chat) fn rows() -> Value {
    json!({ "columns": [{ "name": "Name", "type": "text" }, { "name": "Total" }], "rows": [["secret-ann", "1200"], ["secret-bob", "30"]], "truncated": false, "elapsed": 420 })
}

fn send(wb: &Entity<Workbench>, turn: &(String, Arc<AtomicBool>), query: Query, cx: &mut VisualTestContext) -> Receiver<String> {
    let (reply, answer) = channel();
    let event = Event::Data {
        request: DataRequest::Query {
            query,
            sources: vec![source().id],
        },
        reply,
    };
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, Message::Event(event), cx));
    answer
}

/// `send`, past the extension's check.
pub(in crate::workbench::agent_chat) fn propose(
    wb: &Entity<Workbench>,
    host: &Host,
    turn: &(String, Arc<AtomicBool>),
    query: Query,
    cx: &mut VisualTestContext,
) -> Receiver<String> {
    let answer = send(wb, turn, query, cx);
    respond(host, "check", json!({}), cx);
    answer
}

fn cards(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> usize {
    wb.read_with(cx, |wb, _| wb.agent_chat.active().turns.iter().map(|turn| turn.cards.len()).sum())
}

/// The chat in a 320 px secondary side bar, as tall as the window.
fn side_bar(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, Part::AuxiliaryBar, window, cx));
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        wb.part_grid.grid.as_mut().unwrap().resize(Part::AuxiliaryBar, 320.);
        cx.notify();
    });
    cx.run_until_parked();
}

#[gpui::test]
fn each_consent_decides_what_the_agent_reads(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-consent");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);

    let denied = propose(&wb, &host, &turn, query(json!({})), cx);
    assert_eq!(denied.try_recv(), Err(TryRecvError::Empty), "nothing runs before the user answers");
    click("agents-deny", cx);
    assert_eq!(denied.try_recv().unwrap(), DENIED);
    assert!(asked(&host).is_none() && cards(&wb, cx) == 0);

    let private = propose(&wb, &host, &turn, query(json!({ "title": "Orders" })), cx);
    click("agents-query-show", cx);
    let request = respond(&host, "query", rows(), cx);
    assert_eq!((request["source"].as_str(), request["limit"].as_u64()), (Some("login-1"), Some(1000)));
    let feedback = private.try_recv().unwrap();
    assert!(!feedback.contains("secret") && !feedback.contains("1200"), "{feedback}");
    assert!(feedback.contains("\"row_count\":2") && feedback.contains("Total"));
    assert_eq!(cards(&wb, cx), 1);

    let shared = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-share", cx);
    respond(&host, "query", rows(), cx);
    assert!(shared.try_recv().unwrap().contains("secret-ann"));

    let asked_again = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-share-turn", cx);
    respond(&host, "query", rows(), cx);
    assert!(asked_again.try_recv().unwrap().contains("secret-bob"));
    let remembered = propose(&wb, &host, &turn, query(json!({})), cx);
    respond(&host, "query", rows(), cx);
    assert!(remembered.try_recv().unwrap().contains("secret-bob"), "the turn's consent holds");
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert!(session.job.as_ref().unwrap().permission.is_none());
        let prompt = session.data_prompt("next", false);
        assert!(
            prompt.contains("select name, total") && !prompt.contains("secret"),
            "a follow-up brings the queries, not the rows"
        );
    });
}

#[gpui::test]
fn a_private_failure_gives_the_agent_only_the_hint(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-refused");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let waiting = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().job.as_ref().unwrap().permission.is_some());
    let steps = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().turns[0].trail.text());

    let refused = send(&wb, &turn, query(json!({})), cx);
    respond(
        &host,
        "check",
        json!({ "error": "Only SELECT is allowed near 'secret-check'.", "hint": "Only SELECT is allowed." }),
        cx,
    );
    assert_eq!(refused.try_recv().unwrap(), "Query refused: Only SELECT is allowed.");
    assert!(!waiting(cx) && steps(cx).contains("secret-check"));

    let older = send(&wb, &turn, query(json!({})), cx);
    respond(&host, "check", json!({ "error": "Unknown request." }), cx);
    assert!(waiting(cx), "an extension without the check still asks the user");
    click("agents-query-show", cx);
    let error = "invalid input syntax for type integer: \"secret-ann\"";
    respond(&host, "query", json!({ "error": error }), cx);
    assert_eq!(older.try_recv().unwrap(), format!("Query failed: {NO_HINT}"));
    assert!(steps(cx).contains(error), "the user sees the whole error");

    let hinted = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-show", cx);
    respond(&host, "query", json!({ "error": error, "hint": "PostgreSQL error 22P02" }), cx);
    assert_eq!(hinted.try_recv().unwrap(), "Query failed: PostgreSQL error 22P02");

    let shared = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-share", cx);
    respond(&host, "query", json!({ "error": error, "hint": "PostgreSQL error 22P02" }), cx);
    assert!(shared.try_recv().unwrap().contains("secret-ann"));

    let (reply, listed) = channel();
    let event = Event::Data {
        request: DataRequest::Tables {
            source: source().id,
            filter: String::new(),
        },
        reply,
    };
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, Message::Event(event), cx));
    respond(&host, "schema", json!({ "error": "secret-list" }), cx);
    assert_eq!(listed.try_recv().unwrap(), format!("Failed: {NO_HINT}"));
    assert!(steps(cx).contains("Failed\nsecret-list"));
    assert_eq!(cards(&wb, cx), 0);
}

#[gpui::test]
fn the_consent_and_the_turn_belong_to_one_source(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-swap");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let other = Source {
        id: "login-2".into(),
        name: "Payroll".into(),
        ..source()
    };
    let shared = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-share-turn", cx);
    respond(&host, "query", rows(), cx);
    shared.try_recv().unwrap();

    // Neither the chip nor a picker changes the source while the agent works.
    click("agents-source-remove", cx);
    wb.update(cx, |wb, _| {
        assert_eq!(wb.agent_chat.active().sources, [source()]);
        assert!(wb.agent_chat.active_mut().notice.take().unwrap().contains("Stop the request"));
        wb.attach_agent_source(other.clone());
        assert_eq!(wb.agent_chat.active().sources, [source()]);
        assert!(wb.agent_chat.active_mut().notice.take().is_some());
    });

    // And if it changed all the same, the consent and the turn do not follow.
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.sources = vec![other.clone()];
        assert!(!session.job.as_ref().unwrap().shares(std::slice::from_ref(&other)));
    });
    let swapped = send(&wb, &turn, query(json!({})), cx);
    assert_eq!(swapped.try_recv().unwrap(), REMOVED);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source()]);

    wb.update(cx, |wb, _| wb.agent_chat.active_mut().job.as_mut().unwrap().share_rows.clear());
    let pending = propose(&wb, &host, &turn, query(json!({})), cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![other]);
    click("agents-query-share", cx);
    assert_eq!(pending.try_recv().unwrap(), REMOVED);
    assert!(asked(&host).is_none(), "nothing runs");
}

#[gpui::test]
fn a_production_source_shares_one_query_at_a_time(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-production");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    wb.update(cx, |wb, cx| {
        wb.agent_chat.active_mut().sources[0].production = true;
        cx.notify();
    });
    cx.run_until_parked();
    assert!(shown(cx, "agents-source-production").is_some());
    let answer = propose(&wb, &host, &turn, query(json!({})), cx);
    assert!(shown(cx, "agents-query-production").is_some() && shown(cx, "agents-query-share").is_some());
    assert!(shown(cx, "agents-query-share-turn").is_none());
    // Not even when something else gives that answer.
    wb.update(cx, |wb, cx| {
        let id = wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().id;
        wb.answer_agent_query(&turn.0, id, Consent::ShareTurn, cx);
    });
    respond(&host, "query", rows(), cx);
    assert!(answer.try_recv().unwrap().contains("secret-ann"));
    let _next = propose(&wb, &host, &turn, query(json!({})), cx);
    assert!(shown(cx, "agents-query-share").is_some(), "the next query asks again");
}

/// `Workbench::databases_available` as the extension's activation events say.
pub(in crate::workbench::agent_chat) fn installed(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, _| {
        wb.commands.register("rscode.databases.open", |wb, _, _, _| {
            wb.agent_chat.active_mut().notice = Some("Databases opened".into());
            Outcome::done()
        })
    });
}

fn state(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (Option<String>, bool, Option<String>) {
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        (
            session.sources.first().map(|s| s.id.clone()),
            session.connecting.is_some(),
            session.notice.clone(),
        )
    })
}

#[gpui::test]
fn a_saved_source_connects_from_the_picker(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-connect");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let saved = json!({ "sources": [], "saved": [{ "id": "s1", "name": "Shop", "engine": "postgres", "production": true }] });
    let pick = |cx: &mut VisualTestContext| {
        run(&wb, "islecode.agents.source", cx);
        // Opening the panel asks for the first screen, the picker for itself.
        respond(&host, "sources", saved.clone(), cx);
        while let Some((_, reply)) = asked(&host) {
            let _ = reply.send(Ok(saved.clone()));
            cx.run_until_parked();
        }
        cx.simulate_input("Connect and Add · PostgreSQL");
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(shown(cx, "agents-connecting").is_some());
        let (request, reply) = asked(&host).unwrap();
        assert_eq!(request, json!({ "type": "connect", "saved": "s1" }));
        reply
    };
    let settle = |cx: &mut VisualTestContext| {
        cx.run_until_parked();
        while let Some((_, reply)) = asked(&host) {
            let _ = reply.send(Ok(json!({ "sources": [] })));
            cx.run_until_parked();
        }
    };

    let reply = pick(cx);
    wb.update(cx, |wb, cx| {
        wb.agent_chat.edit_input(|input| input.set_value("Early".into()));
        wb.send_agent_message(cx);
        assert!(wb.agent_chat.active().job.is_none(), "a message waits for its source");
        wb.agent_chat.edit_input(|input| input.set_value(String::new()));
        wb.agent_chat.active_mut().notice = None;
    });
    let _ = reply.send(Ok(json!({ "cancelled": true })));
    settle(cx);
    assert_eq!(state(&wb, cx), (None, false, None), "cancel leaves no trace");

    let _ = pick(cx).send(Ok(json!({ "error": "The password is wrong." })));
    settle(cx);
    assert_eq!(state(&wb, cx), (None, false, Some("The password is wrong.".into())));

    let late = pick(cx);
    click("agents-connecting-remove", cx);
    let _ = late.send(Ok(json!({ "source": { "id": "login-8", "name": "Shop", "engine": "postgres" } })));
    settle(cx);
    assert_eq!(state(&wb, cx).0, None, "an answer nobody waits for changes nothing");

    let _ = pick(cx).send(Ok(
        json!({ "source": { "id": "login-9", "name": "Shop", "engine": "postgres", "production": true } }),
    ));
    settle(cx);
    assert_eq!(state(&wb, cx), (Some("login-9".into()), false, None));
    assert!(shown(cx, "agents-source-production").is_some() && shown(cx, "agents-connecting").is_none());
}

#[gpui::test]
fn the_extension_starts_before_it_is_asked(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-activate");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    wb.update(cx, |wb, _| wb.host.activation_events.insert(format!("onCommand:{COMMAND}")));
    run(&wb, "islecode.agents.new", cx);
    let messages: Vec<_> = host.try_iter().collect();
    assert!(messages.iter().all(|m| m.method != "$executeContributedCommand"), "not before it runs");
    let start = messages
        .into_iter()
        .find(|m| m.method == "$activateByEvent" && m.args[0] == json!(format!("onCommand:{COMMAND}")));
    let _ = start.unwrap().reply.unwrap().send(Ok(Value::Null));
    respond(
        &host,
        "sources",
        json!({ "sources": [], "saved": [{ "id": "s1", "name": "Shop", "engine": "sqlite" }] }),
        cx,
    );
    assert!(shown(cx, "agents-start-0").is_some(), "the saved database is a suggestion");
}

#[gpui::test]
fn without_any_database_the_picker_leads_to_the_panel(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-none");
    let (wb, host, cx) = chat(&folder, cx);
    run(&wb, "islecode.agents.source", cx);
    assert!(state(&wb, cx).2.unwrap().contains("not available"), "there is no extension to ask");
    installed(&wb, cx);
    run(&wb, "islecode.agents.source", cx);
    // An older extension answers without `saved`.
    while let Some((_, reply)) = asked(&host) {
        let _ = reply.send(Ok(json!({ "sources": [] })));
        cx.run_until_parked();
    }
    cx.simulate_input("Connect a Database");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(state(&wb, cx).2.as_deref(), Some("Databases opened"));
}

#[gpui::test]
fn a_missing_source_reconnects_from_its_notice(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-reconnect");
    let (wb, host, cx) = chat(&folder, cx);
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.sources = vec![source()];
        session.input.insert(None, "How many orders?");
        wb.send_agent_message(cx);
    });
    let saved = json!({ "sources": [], "saved": [{ "id": "s1", "name": "Shop", "engine": "sqlite" }] });
    respond(&host, "sources", saved.clone(), cx);
    click("agents-reconnect", cx);
    respond(&host, "sources", saved.clone(), cx);
    respond(
        &host,
        "connect",
        json!({ "source": { "id": "login-2", "name": "Shop", "engine": "sqlite" } }),
        cx,
    );
    assert_eq!(state(&wb, cx), (Some("login-2".into()), false, None));
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.clone()), "How many orders?");

    // A card reads its rows again once its source is back.
    let turn = working(&wb, cx);
    let _answer = propose(&wb, &host, &turn, query(json!({})), cx);
    click("agents-query-show", cx);
    respond(&host, "query", rows(), cx);
    click("agents-card-run", cx);
    respond(&host, "sources", saved, cx);
    assert!(shown(cx, "agents-reconnect").is_some());
    click("agents-reconnect", cx);
    let connected = json!({ "sources": [{ "id": "login-3", "name": "Shop", "engine": "sqlite" }] });
    respond(&host, "sources", connected.clone(), cx);
    respond(&host, "sources", connected, cx);
    assert_eq!(respond(&host, "query", rows(), cx)["source"], "login-3");
    assert_eq!(state(&wb, cx).0.as_deref(), Some("login-1"), "a card's connection is not the chat's");
    wb.update(cx, |wb, cx| {
        wb.agent_chat.active_mut().notice = Some("Something else".into());
        cx.notify();
    });
    cx.run_until_parked();
    assert!(shown(cx, "agents-reconnect").is_none());
}

#[gpui::test]
fn a_question_from_the_databases_panel_only_fills_a_draft(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-ask");
    let (wb, host, cx) = chat(&folder, cx);
    let ask = |request: Value, cx: &mut VisualTestContext| {
        let outcome = wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.agents.askData", vec![request], window, cx));
        cx.run_until_parked();
        matches!(outcome, Outcome::Ready(Ok(_)))
    };
    let named = json!({ "id": "login-1", "name": "Shop", "engine": "sqlite", "production": true });
    for bad in [
        json!(null),
        json!({ "source": named }),
        json!({ "source": named, "text": 5 }),
        json!({ "source": named, "text": "x".repeat(20_000) }),
        json!({ "source": { "id": "1", "name": "Shop" }, "text": "x" }),
        json!({ "source": { "id": "1", "name": "Sh\u{202e}op", "engine": "sqlite" }, "text": "x" }),
        json!({ "source": { "id": "1", "name": "Shop", "engine": "sqlite", "production": "yes" }, "text": "x" }),
        json!({ "source": { "id": "1", "name": "Shop", "engine": "x".repeat(50) }, "text": "x" }),
    ] {
        assert!(!ask(bad.clone(), cx), "{bad}");
    }
    let chats = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.chats.len());
    assert_eq!((chats(cx), state(&wb, cx).0), (1, None));

    assert!(ask(json!({ "source": named, "text": "Why so few\u{200b} orders?" }), cx));
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!(session.input.value, "Why so few orders?");
        assert_eq!(session.input.selection, (18, 18), "the caret is at the end");
        assert!(session.sources[0].production);
        assert!(session.job.is_none() && !session.loading && session.turns.is_empty());
    });
    assert_eq!(chats(cx), 1, "an empty chat is used");
    assert!(asked(&host).is_none(), "nothing is asked of the database");

    // A busy chat keeps its draft, its turn and its approval.
    let turn = working(&wb, cx);
    let pending = propose(&wb, &host, &turn, query(json!({})), cx);
    assert!(ask(json!({ "source": named, "text": "Next" }), cx));
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.agent_chat.chats.len(), 2);
        assert_eq!(wb.agent_chat.active().input.value, "Next");
        let busy = wb.agent_chat.find(&turn.0).unwrap();
        assert_eq!(busy.input.value, "Why so few orders?");
        assert!(busy.job.as_ref().unwrap().permission.is_some() && !busy.stopped());
    });
    assert_eq!(pending.try_recv(), Err(TryRecvError::Empty));
    let palette = crate::command_palette::menu(&[]);
    assert!(palette.iter().any(|item| item.id == "islecode.agents.source") && palette.iter().all(|item| !item.id.starts_with("_isle.")));
}

#[gpui::test]
fn a_tall_card_keeps_its_header_in_a_short_panel(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-reveal");
    let (wb, host, cx) = chat(&folder, cx);
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, Part::Panel, window, cx));
    let turn = working(&wb, cx);
    let _answer = propose(&wb, &host, &turn, query(json!({ "title": "Orders" })), cx);
    click("agents-query-show", cx);
    let many: Vec<_> = (0..100).map(|i| json!([format!("Customer {i}")])).collect();
    respond(
        &host,
        "query",
        json!({ "columns": [{ "name": "Name" }], "rows": many, "truncated": false, "elapsed": 1 }),
        cx,
    );
    let inside = |cx: &mut VisualTestContext| {
        let view = wb.read_with(cx, |wb, _| wb.agent_chat.list.viewport_bounds());
        let card = shown(cx, "agents-card").unwrap();
        assert!(card.size.height > view.size.height, "the card is taller than the list: {card:?} in {view:?}");
        card.top() >= view.top() && card.top() < view.bottom() - px(40.)
    };
    assert!(inside(cx));
    wb.update(cx, |wb, cx| {
        wb.agent_message(&turn.0, &turn.1, Message::Event(Event::Text("A line.\n".repeat(12))), cx)
    });
    cx.run_until_parked();
    assert!(inside(cx), "the answer below does not push it away");
}

#[gpui::test]
fn a_stop_a_timeout_or_a_removed_source_ends_the_query(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-stop");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let start = |cx: &mut VisualTestContext| {
        let answer = propose(&wb, &host, &turn, query(json!({})), cx);
        click("agents-query-share", cx);
        let (request, reply) = asked(&host).unwrap();
        assert_eq!(request["type"], "query");
        (answer, request, reply)
    };

    let (slow, request, _reply) = start(cx);
    cx.executor().advance_clock(REQUEST_TIMEOUT + Duration::from_secs(1));
    cx.run_until_parked();
    let (cancel, _) = asked(&host).unwrap();
    assert_eq!((&cancel["type"], &cancel["id"]), (&json!("cancel"), &request["id"]));
    assert!(slow.try_recv().unwrap().contains("in time"));

    let (removed, _, reply) = start(cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources.clear());
    let _ = reply.send(Ok(rows()));
    cx.run_until_parked();
    assert_eq!(removed.try_recv().unwrap(), REMOVED);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source()]);

    let (stopped, request, reply) = start(cx);
    wb.update(cx, |wb, cx| wb.stop_active_agent(cx));
    cx.run_until_parked();
    let (cancel, _) = asked(&host).unwrap();
    assert_eq!((&cancel["type"], &cancel["id"]), (&json!("cancel"), &request["id"]));
    assert!(reply.send(Ok(rows())).is_err(), "nobody reads a late answer");
    cx.run_until_parked();
    assert_eq!(stopped.try_recv(), Err(TryRecvError::Disconnected), "the worker is released");
    assert_eq!(cards(&wb, cx), 0);
}

#[gpui::test]
fn losing_trust_or_closing_the_chat_dismisses_an_approval(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-trust");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let pending = propose(&wb, &host, &turn, query(json!({})), cx);
    wb.update(cx, |wb, _| {
        let storage = wb.workspace_storage.clone();
        wb.workspace_trust.enabled = true;
        wb.workspace_trust.set_workspace(
            &config::workspace::Workspace::folder(folder.0.join("OzmaBot")),
            &mut storage.lock().unwrap(),
            false,
        );
        assert!(!wb.agent_can_run(wb.agent_chat.active()));
        wb.cancel_agent_jobs();
    });
    assert_eq!(pending.try_recv(), Err(TryRecvError::Disconnected));
    assert!(turn.1.load(Ordering::Acquire));

    wb.update(cx, |wb, _| {
        let storage = wb.workspace_storage.clone();
        wb.workspace_trust.set_workspace_trust(true, &mut storage.lock().unwrap(), false).unwrap();
        wb.workspace_trust.enabled = false;
        wb.agent_chat.active_mut().job = None;
    });
    let turn = working(&wb, cx);
    let pending = propose(&wb, &host, &turn, query(json!({})), cx);
    wb.update(cx, |wb, _| wb.reset_agent_sessions());
    assert_eq!(pending.try_recv(), Err(TryRecvError::Disconnected));
    assert!(turn.1.load(Ordering::Acquire));
}

#[gpui::test]
fn a_stale_source_is_reported_instead_of_sent(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-stale");
    let (wb, host, cx) = chat(&folder, cx);
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.sources = vec![source()];
        session.input.insert(None, "How many orders?");
        wb.send_agent_message(cx);
        assert!(wb.agent_chat.active().loading);
    });
    respond(&host, "sources", json!({ "sources": [{ "id": "9", "name": "Other", "engine": "sqlite" }] }), cx);
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        assert_eq!(session.notice.as_deref(), Some("Reconnect Shop or remove it."));
        assert!(session.job.is_none() && session.turns.is_empty() && session.available());
        assert_eq!(session.input.value, "How many orders?");
        session.share(folder.0.clone());
        wb.attach_agent_source(source());
        assert!(wb.agent_chat.active().notice.as_ref().unwrap().contains("Shared chats"));
        cx.notify();
    });
    cx.run_until_parked();
    click("agents-source-remove", cx);
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().sources.is_empty()));
    assert!(shown(cx, "agents-source").is_none());
}

#[gpui::test]
fn add_context_lists_the_connected_databases(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-pick");
    let (wb, host, cx) = chat(&folder, cx);
    run(&wb, "islecode.agents.context", cx);
    respond(
        &host,
        "sources",
        json!({ "sources": [{ "id": "login-1", "name": "Shop", "engine": "sqlite" }] }),
        cx,
    );
    cx.simulate_input("Add Data Source · SQLite");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.active().sources.clone()), [source()]);
    assert!(shown(cx, "agents-source").is_some());
}

#[gpui::test]
fn rows_queries_and_sources_are_never_stored(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-store");
    let (wb, host, cx) = chat(&folder, cx);
    wb.update(cx, |wb, _| wb.set_agent_history(true));
    let turn = working(&wb, cx);
    let answer = propose(&wb, &host, &turn, query(json!({ "title": "Orders by name" })), cx);
    click("agents-query-share", cx);
    respond(&host, "query", rows(), cx);
    answer.try_recv().unwrap();
    wb.update(cx, |wb, cx| {
        wb.agent_message(&turn.0, &turn.1, Message::Event(Event::Text("See the card.".into())), cx);
        wb.agent_message(&turn.0, &turn.1, Message::Done(Ok(None)), cx);
        let storage = wb.workspace_storage.lock().unwrap();
        let stored: String = storage.items_with_prefix("islecode.agents.").map(|(_, value)| value.to_owned()).collect();
        assert!(stored.contains("See the card."));
        for private in ["secret", "select name", "Orders by name", "Shop", "login-1"] {
            assert!(!stored.contains(private), "{private}");
        }
    });
    wb.update(cx, |wb, _| {
        wb.restore_agent_sessions();
        wb.load_agent_history();
        assert_eq!(wb.agent_chat.active().turns.len(), 1);
        assert!(wb.agent_chat.active().sources.is_empty());
    });
    assert_eq!(cards(&wb, cx), 0);
}

#[gpui::test]
fn the_approval_and_the_cards_fit_a_narrow_panel(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-narrow");
    let (wb, host, cx) = chat(&folder, cx);
    side_bar(&wb, cx);
    let turn = working(&wb, cx);
    let inside = |selectors: &[&str], cx: &mut VisualTestContext| {
        let [left, top, width, height] = wb.read_with(cx, |wb, _| wb.part_grid.grid.as_ref().unwrap().part_bounds(Part::AuxiliaryBar).unwrap());
        let panel = gpui::Bounds::new(
            gpui::point(px(left), px(top)),
            gpui::size(px(width), px(height + wb.read_with(cx, |wb, _| wb.title_bar_height(false)))),
        );
        assert!(f32::from(panel.size.width) <= 321., "{panel:?}");
        for selector in selectors {
            let bounds = shown(cx, selector).unwrap_or_else(|| panic!("{selector} shows"));
            assert!(
                bounds.left() >= panel.left() && bounds.right() <= panel.right() && bounds.bottom() <= panel.bottom(),
                "{selector}: {bounds:?} in {panel:?}"
            );
        }
    };
    let mut long = query(json!({ "title": "A long title that has to end with an ellipsis in a narrow panel", "view": "bar" }));
    long.text = "select a_rather_long_column_name_here from a_rather_long_table_name_here ".repeat(8);
    let answer = propose(&wb, &host, &turn, long, cx);
    inside(
        &[
            "agents-query",
            "agents-deny",
            "agents-query-show",
            "agents-query-share",
            "agents-query-share-turn",
            "agents-stop",
        ],
        cx,
    );
    click("agents-query-show", cx);
    let many: Vec<_> = (0..200)
        .map(|i| json!([format!("Customer {i}"), i.to_string(), "a long value ".repeat(20), null]))
        .collect();
    respond(
        &host,
        "query",
        json!({ "columns": [{ "name": "Name" }, { "name": "Total" }, { "name": "Note" }, { "name": "Empty" }], "rows": many, "truncated": true, "elapsed": 90 }),
        cx,
    );
    answer.try_recv().unwrap();
    inside(
        &[
            "agents-card",
            "agents-card-chart",
            "agents-card-view",
            "agents-card-copy",
            "agents-card-run",
            "agents-card-more",
        ],
        cx,
    );
    click("agents-card-view", cx);
    inside(&["agents-card", "agents-card-table"], cx);
    let height = f32::from(shown(cx, "agents-card-table").unwrap().size.height);
    assert!((200.0..=262.).contains(&height), "{height}");
    let drawn = wb.read_with(cx, |wb, _| wb.agent_chat.rows_drawn.get());
    assert!((1..30).contains(&drawn), "drew {drawn} of 200 rows");
    let scroll = wb.read_with(cx, |wb, _| wb.agent_chat.active().turns[0].cards[0].scroll.0.borrow().base_handle.clone());
    assert!(scroll.max_offset().x > px(0.) && scroll.max_offset().y > px(0.), "the table scrolls both ways");
    let position = shown(cx, "agents-card-table").unwrap().center();
    let wheel = |x: f32, y: f32, cx: &mut VisualTestContext| {
        let delta = gpui::ScrollDelta::Pixels(gpui::point(px(x), px(y)));
        cx.simulate_event(gpui::ScrollEvent {
            position,
            delta,
            ..Default::default()
        });
        cx.run_until_parked();
    };
    wheel(0., -100., cx);
    assert!(scroll.offset().y < px(0.));
    wheel(-100., 0., cx);
    assert!(scroll.offset().x < px(0.));
    click("agents-card-view", cx);
    let chart = shown(cx, "agents-card-chart").unwrap();
    cx.simulate_mouse_move(chart.center(), None, gpui::Modifiers::none());
    cx.run_until_parked();
    assert!(
        wb.read_with(cx, |wb, _| wb.agent_chat.active().turns[0].cards[0].hovered.get())
            .is_some_and(|index| index > 50 && index < 150)
    );
}

#[gpui::test]
fn a_card_copies_opens_and_runs_again(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-card");
    let (wb, host, cx) = chat(&folder, cx);
    side_bar(&wb, cx);
    let turn = working(&wb, cx);
    let _answer = propose(&wb, &host, &turn, query(json!({ "view": "bar", "x": "Name", "y": ["Total"] })), cx);
    click("agents-query-share", cx);
    respond(&host, "query", rows(), cx);
    click("agents-card-copy", cx);
    let copied = cx.read_from_clipboard().unwrap().text().unwrap();
    assert_eq!(copied, "Name,Total\nsecret-ann,1200\nsecret-bob,30\n");

    click("agents-card-run", cx);
    respond(&host, "sources", json!({ "sources": [] }), cx);
    let id = wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!(session.notice.as_deref(), Some("Reconnect Shop to run this query again."));
        let card = &session.turns[0].cards[0];
        assert!(card.shared && card.loaded().is_some() && !card.running);
        card.id
    });
    click("agents-card-run", cx);
    respond(
        &host,
        "sources",
        json!({ "sources": [{ "id": "login-2", "name": "Shop", "engine": "sqlite" }] }),
        cx,
    );
    let request = respond(
        &host,
        "query",
        json!({ "columns": [{ "name": "Name" }], "rows": [["new"]], "truncated": false, "elapsed": 1 }),
        cx,
    );
    assert_eq!(request["source"], "login-2");
    wb.update_in(cx, |wb, window, cx| {
        let card = &wb.agent_chat.active().turns[0].cards[0];
        assert!(!card.shared && !card.figure, "the agent has not seen the new rows, and they fit no chart");
        assert_eq!(card.loaded().unwrap().rows.csv(), "Name\nnew\n");
        assert_eq!(card.id, id);
        wb.agent_card_command(id, super::super::card_view::Command::Editor, window, cx);
        assert_eq!(wb.editors.active().unwrap().document().lines[0], "Name");
    });
    click("agents-card-more", cx);
    // Its analysis is a draft in a chat of its own, and nothing is sent.
    wb.update_in(cx, |wb, window, cx| {
        let analyze = wb.context_menu.as_ref().unwrap().item_runs["agents.card.analyze"].clone();
        analyze(wb, window, cx);
        let session = wb.agent_chat.active();
        assert!(session.turns.is_empty() && session.job.is_none());
        assert_eq!(session.sources[0].id, "login-2");
        assert_eq!(session.input.value, "Look at the plan of this query and suggest how to make it faster:\n\n```\nselect name, total from orders\n```");
    });
}

#[gpui::test]
fn a_long_query_is_broken_for_the_eye_and_copied_as_it_was(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-lines");
    let (wb, host, cx) = chat(&folder, cx);
    // Wide enough that no clause wraps.
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, Part::Panel, window, cx));
    let turn = working(&wb, cx);
    let mut long = query(json!({}));
    long.text =
        "select c.name, sum(o.total) as total from customers c join orders o on o.customer = c.id where o.state = 'paid from here' group by c.name".into();
    let text = long.text.clone();
    let _answer = propose(&wb, &host, &turn, long, cx);
    let query = shown(cx, "agents-query").unwrap();
    assert_eq!(f32::from(query.size.height), 5. * 18. + 16., "five clauses");
    let corner = query.bottom_right() - gpui::point(px(4.), px(12.));
    cx.simulate_mouse_down(query.origin + gpui::point(px(8.), px(12.)), gpui::MouseButton::Left, Default::default());
    cx.simulate_mouse_move(corner, gpui::MouseButton::Left, Default::default());
    cx.simulate_mouse_up(corner, gpui::MouseButton::Left, Default::default());
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.text_selection.to_text()), text);
}

fn people() -> Source {
    Source {
        id: "login-2".into(),
        name: "People".into(),
        engine: "postgres".into(),
        production: false,
        alias: String::new(),
    }
}

/// `working` with a second database.
fn working_with_two(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (String, Arc<AtomicBool>) {
    let turn = working(wb, cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.aliases = 1;
        session.add_source(people()).unwrap();
        session.job.as_mut().unwrap().sources.push(people().id);
    });
    turn
}

fn joined() -> Query {
    let input = |name: &str, source: usize, text: &str| agent_runtime::Input {
        name: name.into(),
        source,
        text: text.into(),
        item: None,
    };
    Query {
        text: "select people.name as Name, sum(total) as Total from people join orders on person = people.id group by 1".into(),
        inputs: vec![
            input("orders", 0, "select person, total from orders"),
            input("people", 1, "select id, name from people"),
        ],
        ..query(json!({ "title": "Orders by Person", "view": "bar" }))
    }
}

fn join(wb: &Entity<Workbench>, turn: &(String, Arc<AtomicBool>), cx: &mut VisualTestContext) -> Receiver<String> {
    let (reply, answer) = channel();
    let request = DataRequest::Query {
        query: joined(),
        sources: vec![source().id, people().id],
    };
    let event = Message::Event(Event::Data { request, reply });
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, event, cx));
    answer
}

fn joined_rows() -> Value {
    let mut rows = rows();
    rows["inputs"] = json!([{ "name": "orders", "rows": 50_000, "truncated": true }, { "name": "people", "rows": 40, "truncated": false }]);
    rows
}

#[gpui::test]
fn a_chat_holds_four_sources_with_an_alias_each(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-four");
    let (wb, _host, cx) = chat(&folder, cx);
    let named = |index: usize| Source {
        id: format!("login-{index}"),
        name: format!("Shop {index} at db.internal"),
        ..people()
    };
    wb.update(cx, |wb, cx| {
        for index in 1..=5 {
            wb.attach_agent_source(named(index));
        }
        let session = wb.agent_chat.active_mut();
        assert_eq!(
            session.sources.iter().map(|s| s.alias.as_str()).collect::<Vec<_>>(),
            ["db1", "db2", "db3", "db4"]
        );
        assert!(session.notice.take().unwrap().contains("up to 4"));
        cx.notify();
    });
    cx.run_until_parked();
    click("agents-source-remove-1", cx);
    wb.update(cx, |wb, _| {
        wb.attach_agent_source(named(6));
        wb.attach_agent_source(Source {
            id: "again".into(),
            ..named(3)
        });
        let session = wb.agent_chat.active();
        let kept: Vec<_> = session.sources.iter().map(|s| (s.id.as_str(), s.alias.as_str())).collect();
        assert_eq!(
            kept,
            [("login-1", "db1"), ("again", "db3"), ("login-4", "db4"), ("login-6", "db5")],
            "an alias is never given twice"
        );
    });
}

#[gpui::test]
fn a_join_is_one_approval_over_all_of_its_queries(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-join");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working_with_two(&wb, cx);
    let private = join(&wb, &turn, cx);
    let checked = respond(&host, "check", json!({}), cx);
    assert_eq!(
        checked["inputs"][1],
        json!({ "name": "people", "source": "login-2", "text": "select id, name from people" })
    );
    for block in ["agents-query", "agents-query-1", "agents-query-2"] {
        assert!(shown(cx, block).is_some(), "{block}");
    }
    click("agents-query-show", cx);
    let request = respond(&host, "combine", joined_rows(), cx);
    assert_eq!((request["limit"].as_u64(), request["inputs"].as_array().unwrap().len()), (Some(1000), 2));
    assert!(request.get("source").is_none());
    let feedback = private.try_recv().unwrap();
    assert!(!feedback.contains("secret") && feedback.contains("orders cut at 50,000 rows"), "{feedback}");
    assert!(shown(cx, "agents-card-warning").is_some());
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        let prompt = session.data_prompt("next", false);
        assert!(prompt.contains("people from db2: select id") && !prompt.contains("People"), "{prompt}");
    });

    // The consent for the turn is each source's, so a query of one of them follows it and a join needs both.
    let shared = join(&wb, &turn, cx);
    respond(&host, "check", json!({}), cx);
    click("agents-query-share-turn", cx);
    respond(&host, "combine", joined_rows(), cx);
    assert!(shared.try_recv().unwrap().contains("secret-ann"));
    let single = propose(&wb, &host, &turn, query(json!({})), cx);
    respond(&host, "query", rows(), cx);
    assert!(single.try_recv().unwrap().contains("secret-ann"));

    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.job.as_mut().unwrap().share_rows = vec![source().id];
        session.sources[1].production = true;
    });
    let production = join(&wb, &turn, cx);
    respond(&host, "check", json!({}), cx);
    assert!(shown(cx, "agents-query-production").is_some() && shown(cx, "agents-query-share-turn").is_none());

    // One removed source ends the join, the other goes on.
    wb.update(cx, |wb, _| drop(wb.agent_chat.active_mut().sources.pop()));
    click("agents-query-share", cx);
    assert_eq!(production.try_recv().unwrap(), REMOVED);
    assert_eq!(join(&wb, &turn, cx).try_recv().unwrap(), REMOVED);
    let _alone = propose(&wb, &host, &turn, query(json!({})), cx);
}

#[gpui::test]
fn a_join_may_take_longer_and_one_missing_source_stops_the_message(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-slow");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working_with_two(&wb, cx);
    let slow = join(&wb, &turn, cx);
    respond(&host, "check", json!({}), cx);
    click("agents-query-show", cx);
    let (_, _reply) = asked(&host).unwrap();
    cx.executor().advance_clock(Duration::from_secs(70));
    cx.run_until_parked();
    assert_eq!(slow.try_recv(), Err(TryRecvError::Empty));
    cx.executor().advance_clock(Duration::from_secs(25));
    cx.run_until_parked();
    assert_eq!(slow.try_recv().unwrap(), format!("Query failed: {LATE}"));
    assert_eq!(asked(&host).unwrap().0["type"], "cancel");

    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.job = None;
        session.input.set_value("How many?".into());
        wb.send_agent_message(cx);
    });
    respond(
        &host,
        "sources",
        json!({ "sources": [{ "id": "login-1", "name": "Shop", "engine": "sqlite" }] }),
        cx,
    );
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert!(session.job.is_none() && session.can_reconnect());
        assert_eq!(session.notice.as_deref(), Some("Reconnect People or remove it."));
    });
}

#[gpui::test]
fn a_connection_waits_for_the_person_and_not_for_a_clock(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-patient");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let saved = Source { id: "s1".into(), ..source() };
    wb.update_in(cx, |wb, window, cx| wb.connect_agent_source(saved, true, None, window, cx));
    cx.run_until_parked();
    let _reply = std::iter::from_fn(|| asked(&host)).find(|(request, _)| request["type"] == "connect").unwrap();
    cx.executor().advance_clock(Duration::from_secs(3600));
    cx.run_until_parked();
    assert!(state(&wb, cx).1);
    click("agents-connecting-remove", cx);
    assert_eq!(state(&wb, cx), (None, false, None));
}
