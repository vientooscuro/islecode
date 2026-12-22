//! The query workspace: real presses and keys, and the messages they post.

use std::path::Path;

use gpui::{Modifiers, MouseButton, TestAppContext, point, px, size};
use serde_json::{Value, json};

use super::tests::{Fixture, PANEL, connection, fixture};
use super::*;
use DatabaseField as Input;

const QUERY: &str = "database-query";

fn items() -> Value {
    json!([
        { "kind": "Entity", "schema": "usr", "name": "orders" },
        { "kind": "View", "schema": "usr", "name": "board", "id": 7 },
        { "kind": "Action", "schema": "usr", "name": "send", "id": 8 },
    ])
}

fn catalog(id: &str, engine: &str, items: Value, live: &[&str]) -> Value {
    json!({
        "type": "catalog", "show": true, "session": id, "items": items, "engine": engine, "name": id, "crm": engine == "ozma",
        "sessions": live.iter().map(|id| connection(id, engine)).collect::<Vec<_>>(), "saved": [connection("kept", "mysql")],
    })
}

impl Fixture<'_> {
    fn work(&mut self, message: Value) {
        self.create(PANEL, "h1", PANEL);
        assert!(self.receive("h1", message));
        self.posted();
    }

    fn session<R>(&mut self, read: impl FnOnce(&state::Session) -> R) -> R {
        self.page(|page| match &page.content {
            Content::Panel(workspace) => read(workspace.session().expect("a session is on screen")),
            Content::Tab(_) => panic!("a panel"),
        })
    }

    fn query(&mut self) -> String {
        self.page(|page| page.input(Input::Query).input.value.clone())
    }

    fn keys(&mut self, keys: &str) {
        self.cx.simulate_keystrokes(keys);
        self.cx.run_until_parked();
    }

    /// Picks the menu's entry of this title.
    fn choose(&mut self, title: &str) {
        let index = self.workbench.read_with(self.cx, |workbench, _| {
            let actions = &workbench.context_menu.as_ref().expect("a menu shows").levels[0].actions;
            let titles = actions.iter().filter_map(|action| match action {
                MenuAction::Command { title, enabled: true, .. } => Some(title.as_str()),
                _ => None,
            });
            titles.into_iter().position(|shown| shown == title).unwrap_or_else(|| panic!("no {title}"))
        });
        for _ in 0..=index {
            self.cx.simulate_keystrokes("down");
        }
        self.keys("enter");
    }

    fn height(&mut self, selector: &'static str) -> f32 {
        self.cx.run_until_parked();
        f32::from(self.cx.debug_bounds(selector).unwrap().size.height)
    }

    fn drag(&mut self, selector: &'static str, by: gpui::Point<Pixels>) {
        let from = self.cx.debug_bounds(selector).unwrap().center();
        self.cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
        self.cx.simulate_mouse_move(from + by, MouseButton::Left, Modifiers::none());
        self.cx.simulate_mouse_up(from + by, MouseButton::Left, Modifiers::none());
        self.cx.run_until_parked();
    }

    fn stop_host(&mut self) {
        self.workbench.update_in(self.cx, |workbench, window, cx| workbench.stop_extension_host(window, cx));
        self.cx.run_until_parked();
        assert!(self.workbench.read_with(self.cx, |workbench, _| workbench.database_pages.pages.is_empty()));
        self.posted();
    }
}

const RUN: &str = if cfg!(target_os = "macos") { "cmd-enter" } else { "ctrl-enter" };

#[gpui::test]
fn the_shortcut_runs_the_selection_or_all_of_it(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    it.enter(Input::Query, "select 1");
    it.keys("enter");
    it.cx.simulate_input("where 2");
    assert_eq!(it.query(), "select 1\nwhere 2");
    it.keys(RUN);
    assert_eq!(it.posted(), [json!({ "type": "query", "session": "s1", "mode": "sql", "text": "select 1\nwhere 2" })]);
    assert_eq!(it.query(), "select 1\nwhere 2", "no line break is typed");

    // Read-only while it runs; the caret still moves.
    it.cx.simulate_input("x");
    it.keys("backspace shift-home");
    assert_eq!(it.query(), "select 1\nwhere 2");
    assert_eq!(it.page(|page| page.input(Input::Query).input.selected_text()), "where 2");
    it.keys(RUN);
    assert!(it.posted().is_empty());
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));

    it.keys("ctrl-enter");
    assert_eq!(it.posted()[0]["text"], "where 2");
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));
    it.click("database-run");
    assert_eq!(it.posted()[0]["text"], "where 2");
}

#[gpui::test]
fn the_editor_undoes_and_tab_leaves_it(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "ozma", items(), &["s1"]));
    it.enter(Input::Query, "one");
    it.keys("enter");
    let undo = if cfg!(target_os = "macos") { "cmd-z" } else { "ctrl-z" };
    it.keys(undo);
    it.keys(undo);
    assert_eq!(it.query(), "");
    it.cx.simulate_input("two");
    it.keys("tab");
    assert_eq!((it.focused(), it.query().as_str()), (None, "two"));
    it.keys("shift-tab");
    assert_eq!(it.focused(), Some(Input::Query));
    it.workbench.read_with(it.cx, |workbench, _| assert!(workbench.editors.all_tabs().all(|editor| !editor.is_dirty())));
}

#[gpui::test]
fn drafts_follow_the_language_and_the_session(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "ozma", items(), &["s1"]));
    it.enter(Input::Query, "select a");
    it.click("database-mode");
    it.choose("SQL \u{b7} Read Only");
    assert_eq!(it.query(), "");
    it.enter(Input::Query, "select b");
    it.receive("h1", catalog("s2", "postgres", items(), &["s1", "s2"]));
    assert_eq!(it.query(), "");
    it.posted();
    it.click("database-switcher");
    it.choose("s1 \u{b7} PostgreSQL");
    assert_eq!(it.posted(), [json!({ "type": "switch", "session": "s1", "cached": true })]);
    assert_eq!(it.query(), "select b");
    it.click("database-mode");
    it.choose("FunQL");
    assert_eq!(it.query(), "select a");
    it.click("database-validate");
    assert_eq!(it.posted(), [json!({ "type": "query", "session": "s1", "mode": "validate", "text": "select a" })]);
}

#[gpui::test]
fn the_header_and_the_bar_send_their_messages(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    let mut message = catalog("s1", "ozma", items(), &["s1"]);
    message["production"] = json!(true);
    it.work(message);
    assert!(it.shown("database-production") && !it.shown("database-read-only") && !it.shown("database-publish"));
    it.click("database-object-1");
    assert_eq!(it.posted(), [json!({ "type": "preview", "session": "s1", "index": 1 })]);
    it.click("database-disconnect");
    assert_eq!(it.posted(), [json!({ "type": "disconnect", "session": "s1" })], "it works while a request runs");
    it.click("database-refresh");
    it.click("database-source");
    assert!(it.posted().is_empty());
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));
    it.click("database-source");
    assert_eq!(it.posted(), [json!({ "type": "source", "session": "s1", "index": 1 })]);
    it.receive("h1", json!({ "type": "source", "session": "s1", "index": 1, "text": "select 1", "revision": "r1" }));
    it.click("database-publish");
    assert_eq!(it.posted(), [json!({ "type": "publish", "session": "s1", "index": 1, "text": "select 1", "revision": "r1" })]);
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));
    it.click("database-open-editor");
    assert_eq!(it.posted()[0]["type"], "editor");
    it.click("database-open-view");
    assert_eq!(it.posted()[0]["type"], "crm");
    it.click("database-refresh");
    assert_eq!(it.posted(), [json!({ "type": "catalog", "session": "s1" })]);
    it.click("database-switcher");
    it.choose("kept \u{b7} MySQL");
    assert_eq!(it.posted(), [json!({ "type": "connect", "id": "kept" })]);
    assert!(it.shown("database-connecting"));
    it.receive("h1", catalog("f", "files", items(), &["s1", "f"]));
    assert!(it.shown("database-read-only") && !it.shown("database-production") && !it.shown("database-connecting"));
}

#[gpui::test]
fn the_explorer_filters_folds_and_takes_the_keys(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "ozma", items(), &["s1"]));
    it.click("database-group-0");
    assert!(!it.shown("database-object-0") && it.shown("database-object-1"));
    it.keys("right down enter");
    assert_eq!(it.posted(), [json!({ "type": "preview", "session": "s1", "index": 0 })]);
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));
    it.keys("left left");
    assert!(!it.shown("database-object-0"));
    it.keys("end space");
    assert_eq!(it.posted(), [json!({ "type": "source", "session": "s1", "index": 2 })]);
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));

    it.enter(Input::TreeFilter, "ORD");
    assert!(it.shown("database-object-0") && !it.shown("database-object-1"), "the filter opens the group");
    it.keys("down down enter");
    assert_eq!(it.posted()[0]["index"], 0);
    it.receive("h1", json!({ "type": "cancelled", "session": "s1" }));
    it.click("database-tree-filter");
    it.cx.simulate_input("zzz");
    assert!(it.shown("database-objects-empty"));
    // Each session has its own filter.
    it.receive("h1", catalog("s2", "postgres", items(), &["s1", "s2"]));
    assert_eq!(it.page(|page| page.input(Input::TreeFilter).input.value.clone()), "");
    it.click("database-toggle");
    assert!(!it.shown("database-objects") && it.shown(QUERY));
}

#[gpui::test]
fn a_large_catalog_draws_only_its_rows_in_view(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    let many: Vec<Value> = (0..10_000).map(|n| json!({ "kind": "Table", "schema": format!("s{}", n % 50), "name": format!("t{n}") })).collect();
    it.work(catalog("s1", "postgres", many.into(), &["s1"]));
    it.click("database-group-0");
    it.click("database-group-0");
    it.keys("end");
    assert!(it.shown("database-object-9999") && !it.shown("database-object-0"));
    it.keys("home");
    assert!(it.shown("database-object-0") && !it.shown("database-object-9999"));
}

#[gpui::test]
fn the_sashes_size_the_editor_and_the_explorer(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.cx.simulate_resize(size(px(1400.), px(1000.)));
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    let before = it.height(QUERY);
    it.drag("database-editor-sash", point(px(0.), px(60.)));
    assert_eq!(it.height(QUERY), before + 60.);
    it.drag("database-editor-sash", point(px(0.), px(-900.)));
    assert_eq!(it.height(QUERY), 64.);
    let width = |it: &mut Fixture| f32::from(it.cx.debug_bounds("database-objects").unwrap().size.width);
    let explorer = width(&mut it);
    it.drag("database-explorer-sash", point(px(40.), px(0.)));
    assert!((width(&mut it) - explorer - 40.).abs() <= 1.);
}

#[gpui::test]
fn a_narrow_page_shows_the_explorer_or_the_query(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    let used = it.cx.update(|window, _| window.viewport_size().width) - it.cx.debug_bounds("database-page").unwrap().size.width;
    it.cx.simulate_resize(size(used + px(400.), px(900.)));
    assert!(it.shown("database-objects") && !it.shown(QUERY));
    it.click("database-object-0");
    assert!(!it.shown("database-objects") && it.shown(QUERY), "opening an object folds the explorer");
    let page = it.cx.debug_bounds("database-page").unwrap();
    for selector in [QUERY, "database-run", "database-disconnect"] {
        assert!(it.cx.debug_bounds(selector).unwrap().right() <= page.right(), "{selector}");
    }
    it.click("database-toggle");
    assert!(it.shown("database-objects"));
}

#[gpui::test]
fn a_key_in_a_long_query_shapes_one_line(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.cx.simulate_resize(size(px(1000.), px(900.)));
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    let text: Vec<String> = (0..800).map(|n| format!("select {n} from a_table_with_a_long_name_{n} where the_column_{n} = 'a text that is much wider than the editor' and another_{n} = {n}")).collect();
    let text = text.join("\n");
    it.receive("h1", json!({ "type": "draft", "session": "s1", "draft": { "index": null, "mode": "sql", "text": text } }));
    assert_eq!(it.focused(), Some(Input::Query), "a draft takes the focus");
    let id = it.page(|page| InputId::Database(page.id, Input::Query));
    let shaped = |it: &mut Fixture| {
        it.cx.run_until_parked();
        it.workbench.read_with(it.cx, |workbench, _| workbench.input_shape_count(id))
    };
    let first = shaped(&mut it);
    it.keys("pagedown");
    assert_eq!(shaped(&mut it), first);
    assert!(it.page(|page| page.input(Input::Query).input.selection.1) > 0);
    it.cx.simulate_input("x");
    assert_eq!(shaped(&mut it), first + 1);
    it.keys("enter");
    assert_eq!(shaped(&mut it), first + 3, "both halves of the broken line");
    assert_eq!(it.query().lines().count(), 801);

    // The wheel goes both ways and leaves the caret where it is.
    let at = it.cx.debug_bounds(QUERY).unwrap().center();
    let top = |it: &mut Fixture| it.workbench.read_with(it.cx, |workbench, _| workbench.input_first_line(id).0);
    let before = top(&mut it);
    let caret = it.page(|page| page.input(Input::Query).input.selection);
    let wheel = |it: &mut Fixture, x: f32, y: f32| {
        it.cx.simulate_event(gpui::ScrollEvent { position: at, delta: gpui::ScrollDelta::Pixels(point(px(x), px(y))), ..Default::default() });
        it.cx.run_until_parked();
    };
    wheel(&mut it, 0., -400.);
    assert!(top(&mut it) < before - 300.);
    let x = |it: &mut Fixture| it.page(|page| { let input = page.input(Input::Query); input.view.x_of_char(&input.input.value, 0) });
    let left = x(&mut it);
    wheel(&mut it, -100., 0.);
    assert!(x(&mut it) < left - 50.);
    assert_eq!(it.page(|page| page.input(Input::Query).input.selection), caret);
}

#[gpui::test]
fn the_query_is_colored_by_its_language(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    let root = Path::new(env!("VSCODE_SRC")).join("extensions");
    let sql = exthost::scan::scan_extension(&root.join("sql"), true).unwrap();
    it.workbench.update(it.cx, |workbench, _| workbench.languages = crate::languages::Languages::new(&[sql]));
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    it.enter(Input::Query, "select 'a' -- note");
    let colors = |it: &mut Fixture| {
        it.cx.run_until_parked();
        it.workbench.read_with(it.cx, |workbench, _| {
            let page = &workbench.database_pages.pages[0];
            page.work.highlight.colors(workbench, state::Mode::Sql, &page.input(Input::Query).input.value).expect("a grammar").as_ref().clone()
        })
    };
    let dark = colors(&mut it);
    let color_at = |colors: &[(std::ops::Range<usize>, Rgba)], at: usize| colors.iter().find(|(range, _)| range.contains(&at)).unwrap().1;
    assert!(color_at(&dark, 0) != color_at(&dark, 8) && color_at(&dark, 8) != color_at(&dark, 13));
    it.workbench.update(it.cx, |workbench, _| {
        let themes = exthost::scan::scan_extension(&root.join("theme-defaults"), true).unwrap();
        workbench.theme = crate::theme::load_theme(&[themes], "Light Modern").unwrap();
        workbench.recolor_database_editors();
    });
    assert_ne!(color_at(&colors(&mut it), 0), color_at(&dark, 0));
}

#[gpui::test]
fn the_text_outlives_the_extension_host(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "ozma", items(), &["s1"]));
    it.enter(Input::Query, "select fun");
    it.click("database-mode");
    it.choose("SQL \u{b7} Read Only");
    it.enter(Input::Query, "select plain");
    it.receive("h1", catalog("s2", "postgres", items(), &["s1", "s2"]));
    it.enter(Input::Query, "select other");
    it.stop_host();

    // New logins have new ids; the name and the address are those of the connection.
    let back = |id: &str, name: &str, engine: &str| {
        let mut message = catalog(id, engine, items(), &[id]);
        message["sessions"][0]["name"] = json!(name);
        message
    };
    it.create(PANEL, "h2", PANEL);
    it.receive("h2", back("n0", "stranger", "postgres"));
    assert_eq!(it.query(), "");
    it.receive("h2", back("n1", "s1", "ozma"));
    assert_eq!(it.query(), "select plain");
    it.click("database-mode");
    it.choose("FunQL");
    assert_eq!(it.query(), "select fun");
    it.receive("h2", back("n2", "s2", "postgres"));
    assert_eq!(it.query(), "select other");
    assert!(it.workbench.read_with(it.cx, |workbench, _| workbench.database_pages.kept.is_empty()));
}

#[gpui::test]
fn a_crash_keeps_the_text_and_lost_trust_or_a_closed_tab_does_not(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "postgres", items(), &["s1"]));
    it.enter(Input::Query, "typed");
    it.workbench.update_in(it.cx, |workbench, window, cx| {
        let start = workbench.extension_host_started(cx);
        workbench.extension_host_exited(start, window, cx);
    });
    it.cx.run_until_parked();
    let kept = |it: &mut Fixture| it.workbench.read_with(it.cx, |workbench, _| workbench.database_pages.kept.len());
    assert_eq!(kept(&mut it), 1);
    it.workbench.update(it.cx, |workbench, _| workbench.revoke_database_trust());
    assert_eq!(kept(&mut it), 0);

    it.create(PANEL, "h2", PANEL);
    it.receive("h2", catalog("s1", "postgres", items(), &["s1"]));
    assert_eq!(it.query(), "");
    it.enter(Input::Query, "typed");
    drop(it.request("$disposeWebview", vec![json!("h2")]));
    it.cx.run_until_parked();
    assert_eq!(kept(&mut it), 0);
}

#[gpui::test]
fn the_workspace_draws_in_every_kind_of_theme(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.work(catalog("s1", "ozma", items(), &["s1"]));
    let themes = exthost::scan::scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/theme-defaults"), true).unwrap();
    for name in ["Dark Modern", "Light Modern", "Default High Contrast", "Default High Contrast Light"] {
        it.workbench.update(it.cx, |workbench, cx| {
            workbench.theme = crate::theme::load_theme(std::slice::from_ref(&themes), name).unwrap();
            cx.notify();
        });
        for selector in ["database-objects", QUERY, "database-results", "database-run"] {
            assert!(it.shown(selector), "{name}: {selector}");
        }
    }
    assert_eq!(it.session(|session| session.engine), state::Engine::Ozma);
}
