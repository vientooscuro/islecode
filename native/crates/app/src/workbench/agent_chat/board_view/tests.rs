use super::super::super::islands::tests::{Folder, click, run, shown};
use super::super::data::tests::{Host, asked, chat, installed, propose, query, respond, rows, source, working};
use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::Value;

const FILE: &str = "sales.json";

fn entry(title: &str, source: &str, text: &str) -> Value {
    json!({ "title": title, "view": "bar", "x": "Name", "y": ["Total"], "source": source, "engine": "sqlite", "query": text })
}

fn stored(cards: &[Value]) -> String {
    json!({ "version": 1, "title": "Sales", "cards": cards }).to_string()
}

/// The board's file in the test's project.
fn file(wb: &Entity<Workbench>, cards: &[Value], cx: &mut VisualTestContext) -> PathBuf {
    let root = wb.read_with(cx, |wb, _| wb.workspace_folders().remove(0));
    std::fs::create_dir_all(root.join(board::FOLDER)).unwrap();
    let path = root.join(board::FOLDER).join(FILE);
    std::fs::write(&path, stored(cards)).unwrap();
    path
}

fn open(wb: &Entity<Workbench>, path: &Path, cx: &mut VisualTestContext) {
    wb.update_in(cx, |wb, window, cx| wb.open_file(path.to_owned(), true, window, cx));
    cx.run_until_parked();
}

fn connected() -> Value {
    json!({ "sources": [{ "id": "login-1", "name": "Shop", "engine": "sqlite" }], "saved": [{ "id": "s2", "name": "Billing", "engine": "sqlite" }] })
}

/// Answers every question about the databases and returns the next other request.
fn next(host: &Host, cx: &mut VisualTestContext) -> Option<(Value, futures::channel::oneshot::Sender<Result<Value, Value>>)> {
    loop {
        cx.run_until_parked();
        let (request, reply) = asked(host)?;
        if request["type"] != "sources" {
            return Some((request, reply));
        }
        let _ = reply.send(Ok(connected()));
    }
}

fn titles(wb: &Entity<Workbench>, path: &Path, cx: &mut VisualTestContext) -> Vec<String> {
    wb.read_with(cx, |wb, _| {
        let cards = &wb.agent_chat.board(path).unwrap().cards;
        cards.iter().map(|card| card.query.show.title.clone()).collect()
    })
}

#[gpui::test]
fn a_board_from_a_stranger_asks_once_and_again_after_a_change(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-approve");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let cards = [entry("One", "Shop", "select 1"), entry("Two", "Shop", "select 2")];
    let path = file(&wb, &cards, cx);
    open(&wb, &path, cx);
    assert!(next(&host, cx).is_none(), "nothing runs on its own");
    assert!(shown(cx, "agents-board-unapproved").is_some() && shown(cx, "agents-board-card-1").is_some());

    // Neither one card nor all of them skip the question.
    click("agents-card-run", cx);
    assert!(next(&host, cx).is_none());
    assert!(shown(cx, "agents-board-approve").is_some() && shown(cx, "agents-query").is_some());
    click("agents-board-review-close", cx);
    wb.update(cx, |wb, cx| {
        let id = wb.agent_chat.board(&path).unwrap().cards[0].id;
        wb.run_agent_card(id, cx).detach();
    });
    assert!(next(&host, cx).is_none(), "the run itself holds the line");

    click("agents-board-review", cx);
    click("agents-board-approve", cx);
    for text in ["select 1", "select 2"] {
        let (request, reply) = next(&host, cx).unwrap();
        assert_eq!((request["type"].as_str(), request["text"].as_str()), (Some("query"), Some(text)));
        assert!(asked(&host).is_none(), "one connection answers one query at a time");
        let _ = reply.send(Ok(rows()));
    }
    assert!(next(&host, cx).is_none());
    assert!(shown(cx, "agents-card-chart").is_some());

    // The look of a card is not what was approved, its query is.
    let mut renamed = cards.clone();
    renamed[0]["title"] = "Uno".into();
    std::fs::write(&path, stored(&renamed)).unwrap();
    let change = |cx: &mut VisualTestContext| {
        let change = Change {
            path: path.clone(),
            kind: ChangeType::Updated,
        };
        wb.update(cx, |wb, cx| wb.files_changed(vec![change], cx));
        cx.run_until_parked();
    };
    change(cx);
    assert_eq!(titles(&wb, &path, cx), ["Uno", "Two"]);
    wb.read_with(cx, |wb, _| {
        let board = wb.agent_chat.board(&path).unwrap();
        assert!(
            board.unapproved.is_empty() && board.cards.iter().all(|card| card.loaded().is_some()),
            "and the rows stay"
        );
    });
    renamed[1]["query"] = "select 3".into();
    std::fs::write(&path, stored(&renamed)).unwrap();
    change(cx);
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.board(&path).unwrap().unapproved.clone()), [1]);
    assert!(shown(cx, "agents-board-unapproved").is_some());
    std::fs::write(&path, "{").unwrap();
    change(cx);
    assert!(shown(cx, "agents-board-error").is_some());
}

#[gpui::test]
fn a_missing_source_waits_for_its_button(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-missing");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let cards = [
        entry("Bills", "Billing", "select 1"),
        entry("Orders", "Shop", "select 2"),
        entry("Bad", "Shop", "drop table t"),
        entry("More Bills", "Billing", "select 3"),
    ];
    let path = file(&wb, &cards, cx);
    wb.update(cx, |wb, _| {
        let all = cards.iter().map(|card| serde_json::from_value::<Entry>(card.clone()).unwrap().fingerprint());
        wb.approve_queries(all.collect());
    });
    open(&wb, &path, cx);
    let (request, reply) = next(&host, cx).unwrap();
    assert_eq!(request["text"], "select 2", "an approved board reads what is connected");
    let _ = reply.send(Ok(rows()));
    assert!(next(&host, cx).is_none());
    assert!(shown(cx, "agents-card-connect").is_some() && shown(cx, "agents-card-problem").is_some());

    click("agents-card-connect", cx);
    let (request, reply) = next(&host, cx).unwrap();
    assert_eq!(request, json!({ "type": "connect", "saved": "s2" }));
    click("agents-card-connect", cx);
    let billing = json!({ "id": "login-2", "name": "Billing", "engine": "sqlite" });
    let _ = reply.send(Ok(json!({ "source": billing })));
    assert!(next(&host, cx).is_none(), "the person stopped waiting");

    click("agents-card-connect", cx);
    let (_, reply) = next(&host, cx).unwrap();
    let _ = reply.send(Ok(json!({ "source": billing })));
    cx.run_until_parked();
    let mut texts = Vec::new();
    while let Some((request, reply)) = asked(&host) {
        if request["type"] == "sources" {
            let mut all = connected();
            all["sources"].as_array_mut().unwrap().push(billing.clone());
            let _ = reply.send(Ok(all));
        } else {
            texts.push((request["source"].as_str().unwrap().to_owned(), request["text"].as_str().unwrap().to_owned()));
            let _ = reply.send(Ok(rows()));
        }
        cx.run_until_parked();
    }
    assert_eq!(
        texts,
        [("login-2".into(), "select 1".into()), ("login-2".into(), "select 3".into())],
        "both cards that waited, and no other"
    );
}

#[gpui::test]
fn a_production_board_waits_for_a_press(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-production");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let cards = [entry("Orders", "Shop", "select 2")];
    let path = file(&wb, &cards, cx);
    wb.update(cx, |wb, _| {
        wb.approve_queries(vec![serde_json::from_value::<Entry>(cards[0].clone()).unwrap().fingerprint()])
    });
    open(&wb, &path, cx);
    let production = json!({ "sources": [{ "id": "login-1", "name": "Shop", "engine": "sqlite", "production": true }] });
    let settle = |cx: &mut VisualTestContext| {
        cx.run_until_parked();
        while let Some((request, reply)) = asked(&host) {
            if request["type"] != "sources" {
                return Some(request);
            }
            let _ = reply.send(Ok(production.clone()));
            cx.run_until_parked();
        }
        None
    };
    assert!(settle(cx).is_none());
    assert!(shown(cx, "agents-card-production").is_some());
    click("agents-board-refresh", cx);
    assert_eq!(settle(cx).unwrap()["text"], "select 2");
}

#[gpui::test]
fn edits_go_to_the_file_and_never_over_another_edit(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-edit");
    let (wb, _host, cx) = chat(&folder, cx);
    let cards = [
        entry("One", "Shop", "select 1"),
        entry("Two", "Shop", "select 2"),
        entry("Three", "Shop", "select 3"),
    ];
    let path = file(&wb, &cards, cx);
    open(&wb, &path, cx);
    let saved = |path: &Path| {
        let board = Board::parse(&std::fs::read_to_string(path).unwrap()).unwrap();
        (board.title.clone(), board.entries.iter().map(Entry::title).collect::<Vec<_>>())
    };

    // The last card's title onto the first card.
    let from = shown(cx, "agents-board-card-2").unwrap();
    let to = shown(cx, "agents-board-card-0").unwrap().center();
    let grip = from.origin + gpui::point(px(30.), px(14.));
    cx.simulate_mouse_down(grip, MouseButton::Left, Default::default());
    cx.simulate_mouse_move(grip + gpui::point(px(10.), px(4.)), MouseButton::Left, Default::default());
    cx.simulate_mouse_move(to, MouseButton::Left, Default::default());
    cx.simulate_mouse_up(to, MouseButton::Left, Default::default());
    cx.run_until_parked();
    assert_eq!(saved(&path).1, ["Three", "One", "Two"]);

    wb.update_in(cx, |wb, window, cx| {
        window.focus(&wb.agent_chat.page_focus.clone(), cx);
        cx.notify();
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("home alt-end");
    assert_eq!(saved(&path).1, ["One", "Two", "Three"]);
    assert_eq!(titles(&wb, &path, cx), ["One", "Two", "Three"]);

    let id = wb.read_with(cx, |wb, _| wb.agent_chat.board(&path).unwrap().cards[1].id);
    wb.update_in(cx, |wb, window, cx| wb.agent_card_command(id, Command::Rename, window, cx));
    cx.run_until_parked();
    cx.simulate_input("Second");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let first = wb.agent_chat.board(&path).unwrap().cards[0].id;
        wb.agent_card_command(first, Command::Remove, window, cx);
    });
    click("agents-board-title", cx);
    cx.simulate_input("Revenue");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(saved(&path), ("Revenue".into(), vec!["Second".into(), "Three".into()]));

    // Someone else's edit between the last read and this one wins.
    std::fs::write(&path, stored(&cards)).unwrap();
    wb.update(cx, |wb, cx| wb.move_board_card(id, true, cx));
    cx.run_until_parked();
    assert_eq!(saved(&path).1, ["One", "Two", "Three"]);
    assert_eq!(titles(&wb, &path, cx), ["One", "Two", "Three"]);
    assert!(shown(cx, "agents-board-notice").is_some());

    click("agents-board-json", cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.editors.active().unwrap().document().is("file", &path), "the text beside the board")
    });
}

#[gpui::test]
fn a_chats_card_opens_in_a_tab_and_goes_to_a_new_board(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-pin");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let _answer = propose(
        &wb,
        &host,
        &turn,
        query(json!({ "title": "Orders", "view": "bar", "x": "Name", "y": ["Total"] })),
        cx,
    );
    click("agents-query-show", cx);
    respond(&host, "query", rows(), cx);
    click("agents-card-tab", cx);
    assert!(shown(cx, "agents-result").is_some() && shown(cx, "agents-result-query-toggle").is_some());
    let tab = wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editor_name(wb.editors.active_tab().unwrap()), "Orders");
        assert!(wb.active_editor_readonly().is_some(), "there is no text to type into");
        wb.agent_chat.tabs[0].id
    });

    wb.update_in(cx, |wb, window, cx| wb.agent_card_command(tab, Command::Pin, window, cx));
    cx.run_until_parked();
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    cx.simulate_input("Sales / EU");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let path = wb.read_with(cx, |wb, _| wb.workspace_folders()[0].join(board::FOLDER).join("sales-eu.json"));
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(
        text.contains("\"source\": \"Shop\"") && !text.contains("secret") && !text.contains("login-1"),
        "{text}"
    );
    wb.read_with(cx, |wb, _| {
        let board = wb.agent_chat.board(&path).unwrap();
        assert!(board.unapproved.is_empty() && board.cards[0].loaded().is_some(), "the user ran it already");
        assert_eq!(wb.editor_name(wb.editors.active_tab().unwrap()), "Sales / EU");
    });

    // Closing a tab lets its rows go.
    wb.update_in(cx, |wb, window, cx| drop(wb.close_editors((0..wb.editors.editors.len()).collect(), window, cx)));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.agent_chat.tabs.is_empty() && wb.agent_chat.boards.is_empty()));

    let host_name = Source {
        name: "db.example.com:5432/shop".into(),
        engine: "postgres".into(),
        ..source()
    };
    wb.update_in(cx, |wb, window, cx| {
        let card = &mut wb.agent_chat.active_mut().turns[0].cards[0];
        card.sources = vec![host_name];
        let id = card.id;
        wb.agent_card_command(id, Command::Pin, window, cx);
        assert!(wb.quick_inputs.current().is_none(), "an address never reaches the file");
    });
}

#[gpui::test]
fn the_first_screen_and_the_command_lead_to_a_board(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-start");
    let (wb, _host, cx) = chat(&folder, cx);
    let path = file(&wb, &[entry("One", "Shop", "select 1")], cx);
    run(&wb, "islecode.agents.focus", cx);
    let listed = wb.read_with(cx, |wb, _| wb.agent_chat.listed.clone());
    assert_eq!((listed[0].title.as_str(), listed[0].cards), ("Sales", 1));
    // As a suggestion in a short panel, and as a row of its own in a tall one.
    let open_from = |cx: &mut VisualTestContext| {
        let rows: Vec<_> = (0..8).map(|row| format!("agents-start-{row}")).filter(|row| shown(cx, row).is_some()).collect();
        for row in rows {
            if wb.read_with(cx, |wb, _| wb.agent_chat.boards.is_empty()) && shown(cx, &row).is_some() {
                let board = wb.read_with(cx, |wb, _| wb.agent_start_opens_board(row.trim_start_matches("agents-start-").parse().unwrap()));
                if board {
                    click(&row, cx);
                }
            }
        }
        assert!(shown(cx, "agents-board-card-0").is_some());
        wb.update_in(cx, |wb, window, cx| drop(wb.close_editors(vec![0], window, cx)));
        cx.run_until_parked();
    };
    open_from(cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.move_view_container(PANEL, super::super::super::layout::Part::AuxiliaryBar, window, cx)
    });
    cx.run_until_parked();
    open_from(cx);

    run(&wb, "islecode.agents.board", cx);
    cx.simulate_input("Sales");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.board(&path).is_some()));
}

fn changed(wb: &Entity<Workbench>, path: &Path, cx: &mut VisualTestContext) {
    let change = Change {
        path: path.to_owned(),
        kind: ChangeType::Updated,
    };
    wb.update(cx, |wb, cx| wb.files_changed(vec![change], cx));
}

#[gpui::test]
fn neither_a_tab_nor_a_pin_gets_around_the_approval(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-around");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let path = file(&wb, &[entry("One", "Shop", "select 1")], cx);
    open(&wb, &path, cx);
    assert!(next(&host, cx).is_none());
    let id = wb.read_with(cx, |wb, _| wb.agent_chat.board(&path).unwrap().cards[0].id);
    wb.update_in(cx, |wb, window, cx| wb.agent_card_command(id, Command::Tab, window, cx));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.agent_chat.tabs.is_empty()));
    assert!(shown(cx, "agents-board-approve").is_some(), "the board asks instead");

    // A copy made some other way still carries no approval.
    let copy = wb.update(cx, |wb, cx| {
        let copy = wb.agent_chat.board(&path).unwrap().cards[0].copy();
        let id = copy.id;
        wb.agent_chat.tabs.push(copy);
        wb.run_agent_card(id, cx).detach();
        wb.agent_chat.tabs.pop().unwrap()
    });
    assert!(next(&host, cx).is_none(), "the copy does not run");
    wb.update(cx, |wb, cx| wb.pin_to_board(&path, copy, cx));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert!(wb.approved_queries().is_empty());
        assert_eq!(wb.agent_chat.board(&path).unwrap().unapproved, [0, 1]);
    });
}

#[gpui::test]
fn the_review_shows_the_whole_source_and_its_collection(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-names");
    let (wb, _host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let card = |name: &str, collection: &str| json!({ "title": "Docs", "source": name, "engine": "mongodb", "collection": collection, "query": "{}" });
    let long = "a_collection_with_a_rather_long_name_".repeat(12);
    let path = file(&wb, &[card("Shop", "orders"), card("Shop", &long)], cx);
    open(&wb, &path, cx);
    let height = |index: usize, cx: &mut VisualTestContext| {
        wb.update(cx, |wb, cx| {
            let id = wb.agent_chat.board(&path).unwrap().cards[index].id;
            wb.review_board_card(&path, id);
            cx.notify();
        });
        cx.run_until_parked();
        let line = shown(cx, "agents-board-review-source").expect("the source shows");
        let page = shown(cx, "agents-board").unwrap();
        assert!(line.right() <= page.right(), "{line:?} in {page:?}");
        f32::from(line.size.height)
    };
    let one = height(0, cx);
    assert!(height(1, cx) >= one * 2., "a long name wraps");
    wb.read_with(cx, |wb, _| {
        let card = &wb.agent_chat.board(&path).unwrap().cards[1];
        assert_eq!(super::super::query_view::source_line(&card.query, &card.sources), format!("Shop · {long}"));
    });
}

#[gpui::test]
fn no_approval_before_production_is_known(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-board-unknown");
    let (wb, host, cx) = chat(&folder, cx);
    installed(&wb, cx);
    let path = file(&wb, &[entry("One", "Shop", "select 1")], cx);
    open(&wb, &path, cx);
    assert!(next(&host, cx).is_none());

    // Another branch brings a query on production and one on a database nobody has here.
    let cards = [
        entry("One", "Shop", "select 1"),
        entry("Pay", "Payroll", "select 2"),
        entry("Gone", "Nowhere", "select 3"),
    ];
    std::fs::write(&path, stored(&cards)).unwrap();
    changed(&wb, &path, cx);
    wb.update(cx, |wb, cx| wb.refresh_board(&path, None, cx));
    cx.run_until_parked();
    assert!(shown(cx, "agents-board-approve").is_none(), "the connections did not answer yet");
    wb.update(cx, |wb, cx| wb.approve_board(&path, cx));
    assert!(wb.read_with(cx, |wb, _| wb.approved_queries().is_empty()));

    let mut known = connected();
    known["saved"] = json!([{ "id": "s3", "name": "Payroll", "engine": "sqlite", "production": true }]);
    let mut queries = Vec::new();
    let mut settle = |cx: &mut VisualTestContext| {
        cx.run_until_parked();
        while let Some((request, reply)) = asked(&host) {
            let answer = if request["type"] == "sources" { known.clone() } else { rows() };
            if request["type"] != "sources" {
                queries.push(request["text"].as_str().unwrap().to_owned());
            }
            let _ = reply.send(Ok(answer));
            cx.run_until_parked();
        }
    };
    settle(cx);
    assert!(shown(cx, "agents-board-review-production").is_some());
    click("agents-board-approve", cx);
    settle(cx);
    assert_eq!(queries, ["select 1"], "Payroll is not connected, Nowhere was not approved");
    wb.read_with(cx, |wb, _| assert_eq!(wb.agent_chat.board(&path).unwrap().unapproved, [2]));
}
