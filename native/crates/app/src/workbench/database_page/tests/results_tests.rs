use super::*;
use crate::workbench::database_page::state::ObjectView;

const TAB: &str = "rscode.databases.tab";

fn rows(count: usize) -> Value {
    (0..count).map(|n| json!([n.to_string(), if n == 0 { Value::Null } else { json!(format!("name {n}")) }, "{\"a\":[1,2]}"])).collect()
}

fn table(count: usize) -> Value {
    json!({ "columns": ["id", "name", "data"], "types": ["int4", "text", "jsonb"], "rows": rows(count), "elapsed": 7 })
}

fn result(session: Option<&str>, count: usize) -> Value {
    let mut message = json!({ "type": "result", "text": "select 1", "elapsed": 7, "result": table(count) });
    if let Some(session) = session {
        message["session"] = json!(session);
    }
    message
}

fn columns() -> Value {
    json!([
        { "name": "id", "type": "int4", "nullable": false, "key": true },
        { "name": "owner", "type": "int4", "nullable": true, "references": "public.users.id" },
        { "name": "other", "type": "int4", "references": "gone.away.id" },
    ])
}

fn catalog(session: &str, engine: &str, sessions: &[&str]) -> Value {
    let kind = if engine == "ozma" { "Entity" } else { "Table" };
    let sessions: Vec<_> = sessions.iter().map(|id| connection(id, engine)).collect();
    json!({
        "type": "catalog", "show": true, "session": session, "engine": engine, "name": session, "sessions": sessions, "saved": [],
        "items": [{ "kind": kind, "schema": "public", "name": "orders" }, { "kind": kind, "schema": "public", "name": "users" }],
    })
}

impl Fixture<'_> {
    /// An object's tab, `ready` taken.
    fn tab(&mut self, open: Value) {
        self.create(PANEL, "h1", TAB);
        assert_eq!(self.posted(), [json!({ "type": "ready" })]);
        let mut message = json!({ "type": "open", "title": "orders", "object": "public.orders", "structure": true, "askable": true, "query": true });
        message.as_object_mut().unwrap().extend(open.as_object().unwrap().clone());
        self.receive("h1", message);
    }

    /// The workspace of session `a`, with the object at 0 open and its first rows.
    fn work(&mut self, engine: &str) {
        self.home(json!({}));
        self.receive("h1", catalog("a", engine, &["a"]));
        self.receive("h1", json!({ "type": "askable" }));
        self.workbench.update_in(self.cx, |workbench, window, cx| {
            let id = workbench.database_pages.pages[0].id;
            workbench.act_in_workspace(id, window, cx, |workspace, text| workspace.open_object(0, text));
        });
        assert_eq!(self.posted(), [json!({ "type": "preview", "session": "a", "index": 0 })]);
    }

    fn press(&mut self, keys: &str) {
        self.cx.simulate_keystrokes(keys);
        self.cx.run_until_parked();
    }

    fn stats(&mut self) -> String {
        self.page(|page| match &page.content {
            Content::Panel(workspace) => workspace.session().unwrap().stats_line().into_owned(),
            Content::Tab(tab) => tab.stats_line().into_owned(),
        })
    }

    fn menu(&mut self) -> Vec<String> {
        self.workbench.read_with(self.cx, |workbench, _| workbench.context_menu.as_ref().expect("the menu shows").levels[0].actions.iter().map(|action| match action {
            MenuAction::Command { title, .. } => title.clone(),
            _ => panic!("only commands"),
        }).collect())
    }
}

const COPY: &str = if cfg!(target_os = "macos") { "cmd-c" } else { "ctrl-c" };

#[gpui::test]
fn a_tab_reads_its_rows_again_and_copies_them(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    it.click("database-refresh");
    assert!(it.posted().is_empty(), "the first rows are on their way");
    it.receive("h1", result(None, 3));
    assert_eq!(it.stats(), "3 rows \u{b7} 7 ms");
    assert!(it.shown("grid-cell-2-1") && !it.shown("database-message") && !it.shown("database-inspector"));
    it.click("database-copy");
    let csv = "id,name,data\r\n0,,\"{\"\"a\"\":[1,2]}\"\r\n1,name 1,\"{\"\"a\"\":[1,2]}\"\r\n2,name 2,\"{\"\"a\"\":[1,2]}\"\r\n";
    assert_eq!(it.posted(), [json!({ "type": "copy", "text": csv })]);
    it.click("database-refresh");
    it.click("database-new-query");
    it.click("database-ask");
    let ask = "Help me analyze the results of this query on public.orders:\n\n```\nselect 1\n```";
    assert_eq!(it.posted(), [json!({ "type": "run" }), json!({ "type": "query" }), json!({ "type": "ask", "text": ask })]);
}

#[gpui::test]
fn the_filter_and_the_sort_work_on_the_rows_shown(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    it.receive("h1", result(None, 12));
    let header = it.cx.debug_bounds("grid-column-1").unwrap().center();
    it.cx.simulate_mouse_move(header, None, Modifiers::none());
    it.cx.executor().advance_clock(std::time::Duration::from_secs(2));
    assert!(it.shown("title-tooltip"));
    it.click("grid-column-0");
    it.click("grid-column-0");
    assert_eq!(it.stats(), "12 rows \u{b7} Sorted locally \u{b7} 7 ms");
    it.enter(Field::RowFilter, "name 1");
    assert_eq!(it.stats(), "3 of 12 rows \u{b7} Sorted locally \u{b7} 7 ms");
    it.click("database-copy");
    let copied = it.posted()[0]["text"].as_str().unwrap().to_owned();
    assert_eq!(copied.lines().skip(1).map(|line| line.split(',').next().unwrap()).collect::<Vec<_>>(), ["11", "10", "1"]);
    it.enter(Field::RowFilter, "zzz");
    assert!(it.shown("database-message") && it.shown("grid-column-0"), "the header stays over the message");
    let (header, message) = (it.cx.debug_bounds("grid-column-0").unwrap(), it.cx.debug_bounds("database-message").unwrap());
    assert!(message.top() >= header.bottom());
    // New rows start without a filter.
    it.receive("h1", result(None, 2));
    assert_eq!(it.page(|page| page.text(Field::RowFilter).to_owned()), "");
    assert_eq!(it.stats(), "2 rows \u{b7} 7 ms");
}

#[gpui::test]
fn the_inspector_shows_copies_and_closes(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    it.receive("h1", result(None, 4));
    it.click("grid-cell-1-2");
    it.press("enter");
    assert!(it.shown("database-inspector") && it.shown("database-copy-value"));
    let inspected = |it: &mut Fixture| it.page(|page| page.shown().unwrap().inspected.borrow().as_ref().map(|value| (value.title.to_string(), value.detail.clone(), value.text.to_string())));
    assert_eq!(inspected(&mut it).unwrap(), ("data".into(), "jsonb \u{b7} row 2".into(), "{\n  \"a\": [\n    1,\n    2\n  ]\n}".into()));
    it.press(COPY);
    it.click("database-copy-value");
    assert_eq!(it.posted(), vec![json!({ "type": "copy", "text": "{\"a\":[1,2]}" }); 2], "the value as it is in the database");

    // Text of the value is selected with the pointer and copied by the same key.
    let value = it.cx.debug_bounds("database-value").unwrap();
    let start = value.origin + point(px(14.), px(14.));
    it.cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::none());
    it.cx.simulate_mouse_move(start + point(px(200.), px(0.)), MouseButton::Left, Modifiers::none());
    it.cx.simulate_mouse_up(start + point(px(200.), px(0.)), MouseButton::Left, Modifiers::none());
    it.cx.run_until_parked();
    it.press(COPY);
    assert_eq!(it.cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("{"));
    assert!(it.posted().is_empty());

    it.press("escape");
    assert!(!it.shown("database-inspector"));
    // The grid has the focus again.
    it.press("up left");
    it.press(COPY);
    assert_eq!(it.posted(), [json!({ "type": "copy", "text": "NULL" })]);
    it.click("database-inspect");
    assert!(it.shown("database-inspector"));
    assert_eq!(inspected(&mut it).unwrap().2, "NULL");
    it.click("database-close-inspector");
    assert!(!it.shown("database-inspector"));
}

#[gpui::test]
fn the_structure_of_a_tab_links_its_references(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    it.receive("h1", result(None, 2));
    it.click("database-tab-structure");
    assert_eq!(it.posted(), [json!({ "type": "describe" })]);
    assert!(!it.shown("database-copy") && !it.shown("grid-cell-0-0") && !it.shown("database-ask"));
    it.receive("h1", json!({ "type": "structure", "columns": columns() }));
    assert!(it.shown("database-structure-row-2") && it.shown("database-ask"));
    it.click("database-reference-1");
    assert_eq!(it.posted(), [json!({ "type": "reference", "name": "public.users" })]);
    it.click("database-refresh");
    assert_eq!(it.posted(), [json!({ "type": "describe" })]);
    // The arrows move between the tabs, and the focus goes with them.
    it.click("database-tab-structure");
    it.press("left");
    assert!(it.shown("grid-cell-0-0"));
    it.press("right");
    assert!(it.shown("database-structure"));
    it.receive("h1", json!({ "type": "structure", "error": "No access" }));
    assert!(!it.shown("database-structure-row-0"));
}

#[gpui::test]
fn a_tab_says_what_went_wrong(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({ "structure": false }));
    assert!(!it.shown("database-tab-data"));
    it.receive("h1", json!({ "type": "offline" }));
    it.click("database-message-action");
    assert_eq!(it.posted(), [json!({ "type": "run" })]);
    it.receive("h1", json!({ "type": "error", "error": "relation is missing", "hint": "Unknown table" }));
    assert!(it.shown("database-message") && !it.shown("database-message-action"));
    it.click("database-ask");
    let text = it.posted()[0]["text"].as_str().unwrap().to_owned();
    assert!(text.contains("Error: Unknown table") && !text.contains("relation is missing"), "{text}");
}

#[gpui::test]
fn the_workspace_copies_from_a_menu_and_asks_about_a_failure(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work("postgres");
    it.receive("h1", result(Some("a"), 1));
    it.click("database-copy");
    assert_eq!(it.menu(), ["Copy as CSV", "Copy as Markdown", "Copy as JSON"]);
    it.press("down down enter");
    let markdown = "| id | name | data |\n| --- | --- | --- |\n| 0 | NULL | {\"a\":[1,2]} |\n";
    assert_eq!(it.posted(), [json!({ "type": "copy", "session": "a", "text": markdown })]);
    it.receive("h1", json!({ "type": "copied", "session": "a" }));
    assert_eq!(it.stats(), "Copied");
    it.receive("h1", json!({ "type": "error", "session": "a", "error": "syntax error at id 5", "hint": "Syntax error" }));
    assert!(!it.shown("grid-cell-0-0"));
    it.click("database-message-action");
    let posted = it.posted();
    assert_eq!((posted.len(), &posted[0]["type"], &posted[0]["session"]), (1, &json!("ask"), &json!("a")));
    assert!(posted[0]["text"].as_str().unwrap().ends_with("Error: Syntax error\n\nExplain why and suggest a fix."));
}

#[gpui::test]
fn a_session_comes_back_with_its_order_and_filter(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work("postgres");
    it.receive("h1", result(Some("a"), 12));
    it.click("grid-column-0");
    it.click("grid-column-0");
    it.enter(Field::RowFilter, "name 1");
    let grid = |it: &mut Fixture| {
        let grid = it.page(|page| page.shown().map(|shown| shown.grid.clone()));
        grid.map(|grid| (grid.entity_id(), it.cx.read(|cx| grid.read(cx).order().to_vec())))
    };
    let first = grid(&mut it).unwrap();
    assert_eq!(first.1, [11, 10, 1]);
    it.receive("h1", catalog("b", "postgres", &["a", "b"]));
    assert!(grid(&mut it).is_none() && !it.shown("grid-column-0"));
    it.receive("h1", json!({ "type": "show", "session": "a" }));
    assert_eq!(grid(&mut it).unwrap(), first, "the same grid");
    assert_eq!(it.page(|page| page.text(Field::RowFilter).to_owned()), "name 1");
    // Rows that came while it was away.
    it.receive("h1", json!({ "type": "show", "session": "b" }));
    it.receive("h1", result(Some("a"), 2));
    it.receive("h1", json!({ "type": "show", "session": "a" }));
    assert_eq!(grid(&mut it).unwrap().1, [0, 1]);
    // The host ended it.
    it.receive("h1", json!({ "type": "show", "session": "b" }));
    it.receive("h1", json!({ "type": "sessions", "sessions": [connection("b", "postgres")], "saved": [] }));
    assert!(it.page(|page| page.results.shown.is_empty()));
}

#[gpui::test]
fn a_reference_in_the_workspace_opens_the_structure_of_its_object(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work("postgres");
    it.receive("h1", result(Some("a"), 1));
    it.click("database-tab-structure");
    it.posted();
    it.receive("h1", json!({ "type": "structure", "session": "a", "index": 0, "columns": columns() }));
    assert!(it.shown("database-reference-1") && !it.shown("database-reference-2"), "an unknown object is only named");
    it.click("database-reference-1");
    assert_eq!(it.posted(), [json!({ "type": "describe", "session": "a", "index": 1 })]);
    it.page(|page| {
        let session = workspace(page).session().unwrap();
        assert_eq!((session.index, session.view), (Some(1), ObjectView::Structure));
    });
}

#[gpui::test]
fn a_form_shows_records_twenty_at_a_time(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work("ozma");
    let mut message = result(Some("a"), 45);
    message["result"]["form"] = json!(true);
    it.receive("h1", message);
    assert!(it.shown("database-card-0") && !it.shown("grid-cell-0-0") && !it.shown("database-inspect"));
    let count = |it: &mut Fixture| it.page(|page| page.results.cards.item_count());
    assert_eq!(count(&mut it), 21);
    assert!(!it.shown("database-card-19"), "only the records in view are drawn");
    // The wheel over the records reaches the end of them.
    let over = it.cx.debug_bounds("database-cards").unwrap().center();
    for _ in 0..3 {
        it.cx.simulate_event(gpui::ScrollEvent { position: over, delta: gpui::ScrollDelta::Pixels(point(px(0.), px(-20000.))), ..Default::default() });
        it.cx.run_until_parked();
    }
    it.click("database-more-cards");
    assert_eq!(count(&mut it), 41);
    it.enter(Field::RowFilter, "name 4");
    assert_eq!(count(&mut it), 6);
    it.click("database-presentation");
    assert!(it.shown("grid-cell-0-0") && it.shown("database-inspect"));
}

#[gpui::test]
fn a_busy_workspace_takes_no_other_request(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work("postgres");
    assert_eq!(it.stats(), "Working\u{2026}");
    it.click("database-tab-structure");
    assert!(it.posted().is_empty() && !it.shown("database-structure"));
}

#[gpui::test]
fn the_structure_draws_only_the_columns_in_view(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    it.click("database-tab-structure");
    let columns: Vec<_> = (0..1600).map(|n| json!({ "name": format!("column_{n}"), "type": "text" })).collect();
    it.receive("h1", json!({ "type": "structure", "columns": columns }));
    assert!(it.shown("database-structure-row-0") && !it.shown("database-structure-row-200"));
    it.press("tab");
    it.click("database-structure-row-3");
    it.press("end");
    assert!(it.shown("database-structure-row-1599") && !it.shown("database-structure-row-0"));
}

#[gpui::test]
fn the_results_fit_every_theme_design_and_width(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.tab(json!({}));
    let mut message = result(None, 30);
    message["production"] = json!(true);
    it.receive("h1", message);
    it.click("grid-cell-1-2");
    it.press("enter");
    let themes = exthost::scan::scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/theme-defaults"), true).unwrap();
    // The extension contributes the setting of the design, which takes a folder to write to.
    let home = std::env::temp_dir().join(format!("rscode-{}-{}", crate::test_name(), std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    let extension = exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let registry = config::registry::Registry::with_extensions(&[(extension.id.as_str(), &*extension.description)]);
    let settings = config::service::Settings::load(registry, home.clone(), None);
    it.workbench.update(it.cx, |workbench, _| *workbench.settings.lock().unwrap() = settings);
    for name in ["Dark Modern", "Light Modern", "Default High Contrast", "Default High Contrast Light"] {
        for design in ["islands", "classic"] {
            it.workbench.update(it.cx, |workbench, cx| {
                workbench.theme = crate::theme::load_theme(std::slice::from_ref(&themes), name).unwrap();
                workbench.update_setting("rscode.design", json!(design));
                assert_eq!(workbench.islands_design(), design == "islands");
                cx.notify();
            });
            assert!(it.shown("database-inspector"), "{name}");
            let expected = it.workbench.read_with(it.cx, |workbench, _| workbench.color("focusBorder"));
            let grid = it.page(|page| page.shown().unwrap().grid.clone());
            assert_eq!(it.cx.read(|cx| grid.read(cx).colors().accent), expected, "{name}: the grid follows the theme");
        }
    }
    std::fs::remove_dir_all(&home).unwrap();
    let bounds = |it: &mut Fixture, selector: &'static str| it.cx.debug_bounds(selector).unwrap_or_else(|| panic!("missing {selector}"));
    assert!(bounds(&mut it, "database-inspector").left() > bounds(&mut it, "grid-cell-0-0").left());
    let used = it.cx.update(|window, _| window.viewport_size().width) - bounds(&mut it, "database-page").size.width;
    it.cx.simulate_resize(gpui::size(used + px(340.), px(900.)));
    it.cx.run_until_parked();
    assert!(it.page(Page::narrow));
    assert!(bounds(&mut it, "database-inspector").top() > bounds(&mut it, "grid-column-0").bottom(), "below the grid");
    let page = bounds(&mut it, "database-page");
    for selector in ["database-refresh", "database-copy", "database-ask", "database-row-filter", "database-close-inspector"] {
        let bounds = bounds(&mut it, selector);
        assert!(bounds.left() >= page.left() && bounds.right() <= page.right(), "{selector}");
    }
    it.click("database-ask");
    assert_eq!(it.posted().len(), 1);
}
