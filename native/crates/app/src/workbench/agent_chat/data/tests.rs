use super::super::super::islands::tests::{Folder, click, run, shown, window};
use super::super::super::layout::Part;
use super::*;
use crate::host_sync::{HostMessage, HostSync};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::{Receiver, TryRecvError, channel};

type Host = Receiver<HostMessage>;

fn source() -> Source {
    Source {
        id: "login-1".into(),
        name: "Shop".into(),
        engine: "sqlite".into(),
    }
}

fn chat<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Host, &'a mut VisualTestContext) {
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
fn working(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (String, Arc<AtomicBool>) {
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.source = Some(source());
        session.turns.push(Turn {
            question: "How many orders?".into(),
            ..Default::default()
        });
        let job = Job::new("Running");
        let worker = job.cancel.clone();
        session.job = Some(job);
        let key = session.key.clone();
        wb.agent_chat.reset_view();
        (key, worker)
    })
}

/// The next request to the extension, past the workbench's own messages.
fn asked(host: &Host) -> Option<(Value, oneshot::Sender<Result<Value, Value>>)> {
    host.try_iter()
        .filter(|message| message.method == "$executeContributedCommand" && message.args[0] == COMMAND)
        .map(|mut message| (message.args.remove(1), message.reply.unwrap()))
        .next()
}

fn respond(host: &Host, kind: &str, answer: Value, cx: &mut VisualTestContext) -> Value {
    cx.run_until_parked();
    let (request, reply) = asked(host).unwrap_or_else(|| panic!("{kind} reaches the extension"));
    assert_eq!(request["type"], kind);
    let _ = reply.send(Ok(answer));
    cx.run_until_parked();
    request
}

fn query(show: Value) -> Query {
    Query {
        text: "select name, total from orders".into(),
        item: None,
        show: serde_json::from_value(show).unwrap(),
    }
}

fn rows() -> Value {
    json!({ "columns": [{ "name": "Name", "type": "text" }, { "name": "Total" }], "rows": [["secret-ann", "1200"], ["secret-bob", "30"]], "truncated": false, "elapsed": 420 })
}

fn send(wb: &Entity<Workbench>, turn: &(String, Arc<AtomicBool>), query: Query, cx: &mut VisualTestContext) -> Receiver<String> {
    let (reply, answer) = channel();
    let event = Event::Data {
        request: DataRequest::Query(query),
        reply,
    };
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, Message::Event(event), cx));
    answer
}

/// `send`, past the extension's check.
fn propose(wb: &Entity<Workbench>, host: &Host, turn: &(String, Arc<AtomicBool>), query: Query, cx: &mut VisualTestContext) -> Receiver<String> {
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
        let prompt = session.data_prompt("next", &source());
        assert!(
            prompt.contains("select name, total") && !prompt.contains("secret"),
            "a follow-up brings the queries, not the rows"
        );
    });
}

#[gpui::test]
fn a_refused_query_never_asks_and_a_private_error_quotes_no_value(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-data-refused");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let waiting = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().job.as_ref().unwrap().permission.is_some());

    let refused = send(&wb, &turn, query(json!({})), cx);
    respond(&host, "check", json!({ "error": "Only SELECT is allowed." }), cx);
    assert!(refused.try_recv().unwrap().contains("Only SELECT is allowed."));
    assert!(!waiting(cx));

    let older = send(&wb, &turn, query(json!({})), cx);
    respond(&host, "check", json!({ "error": "Unknown request." }), cx);
    assert!(waiting(cx), "an extension without the check still asks the user");
    click("agents-query-show", cx);
    respond(&host, "query", json!({ "error": "invalid input syntax for type integer: \"secret-ann\"" }), cx);
    let feedback = older.try_recv().unwrap();
    assert!(feedback.contains("invalid input syntax") && !feedback.contains("secret"), "{feedback}");
    assert_eq!(cards(&wb, cx), 0);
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
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().source = None);
    let _ = reply.send(Ok(rows()));
    cx.run_until_parked();
    assert_eq!(removed.try_recv().unwrap(), REMOVED);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().source = Some(source()));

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
        session.source = Some(source());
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
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().source.is_none()));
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
    cx.simulate_input("Add Data Source");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.active().source.clone()), Some(source()));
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
        assert!(wb.agent_chat.active().source.is_none());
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
        cx.simulate_event(gpui::ScrollEvent { position, delta, ..Default::default() });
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
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().turns[0].cards[0].hovered.get()).is_some_and(|index| index > 50 && index < 150));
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
    assert!(wb.read_with(cx, |wb, _| wb.context_menu.is_some()));
}
