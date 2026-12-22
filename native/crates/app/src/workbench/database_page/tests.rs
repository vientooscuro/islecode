mod results_tests;
mod work_tests;

use std::path::Path;
use std::sync::mpsc::Receiver;

use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};

use super::*;
use crate::commands::Outcome;
use crate::host_sync::{HostMessage, HostSync};
use crate::menus::MenuAction;
use DatabaseField as Field;

const PANEL: &str = "rscode.databases";

fn workspace(page: &Page) -> &Workspace {
    match &page.content {
        Content::Panel(workspace) => workspace,
        Content::Tab(_) => panic!("a panel"),
    }
}

impl Page {
    fn text(&self, field: DatabaseField) -> &str {
        &self.input(field).input.value
    }
}

struct Fixture<'a> {
    workbench: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
    host: Receiver<HostMessage>,
}

fn fixture(cx: &mut TestAppContext) -> Fixture<'_> {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
    let (sender, host) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|_, cx| {
        let mut workbench = Workbench::new(theme, app_root, None, crate::languages::Languages::new(&[]), crate::default_settings(), HostSync::new(sender), cx);
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), Default::default());
        workbench
    });
    Fixture { workbench, cx, host }
}

impl Fixture<'_> {
    fn request(&mut self, method: &str, args: Vec<Value>) -> Outcome {
        self.workbench.update_in(self.cx, |workbench, window, cx| workbench.handle_webview_request(method, &args, window, cx))
    }

    fn create(&mut self, extension: &str, handle: &str, view_type: &str) {
        let init = json!({ "title": "Databases", "panelOptions": { "retainContextWhenHidden": true }, "webviewOptions": {} });
        let args = vec![json!({ "id": { "value": extension, "_lower": extension } }), json!(handle), json!(view_type), init, json!({ "viewColumn": -1 })];
        drop(self.request("$createWebviewPanel", args));
        self.cx.run_until_parked();
    }

    fn receive(&mut self, handle: &str, message: Value) -> bool {
        let answer = self.request("$postMessage", vec![json!(handle), json!(message.to_string())]);
        self.cx.run_until_parked();
        matches!(answer, Outcome::Ready(Ok(Value::Bool(true))))
    }

    /// The panel on its home screen, `ready` taken.
    fn home(&mut self, message: Value) {
        self.create(PANEL, "h1", PANEL);
        assert_eq!(self.posted(), [json!({ "type": "ready" })]);
        let mut home = json!({ "type": "home", "engines": ["postgres", "mysql", "mariadb", "mongodb", "sqlite", "files", "ozma"], "project": false, "profiles": [], "sessions": [] });
        home.as_object_mut().unwrap().extend(message.as_object().unwrap().clone());
        assert!(self.receive("h1", home));
    }

    /// What the pages sent since the last call.
    fn posted(&mut self) -> Vec<Value> {
        self.cx.run_until_parked();
        let messages = self.host.try_iter().filter(|message| message.method == "$onMessage");
        messages.map(|message| {
            assert_eq!((message.proxy, &message.args[2]), ("ExtHostWebviews", &json!([])));
            serde_json::from_str(message.args[1].as_str().unwrap()).unwrap()
        }).collect()
    }

    fn page<R>(&mut self, read: impl FnOnce(&Page) -> R) -> R {
        self.workbench.read_with(self.cx, |workbench, _| read(&workbench.database_pages.pages[0]))
    }

    fn click(&mut self, selector: &'static str) {
        self.cx.run_until_parked();
        let bounds = self.cx.debug_bounds(selector).unwrap_or_else(|| panic!("missing {selector}"));
        self.cx.simulate_click(bounds.center(), Modifiers::none());
        self.cx.run_until_parked();
    }

    fn enter(&mut self, field: Field, text: &str) {
        self.click(field.selector());
        assert_eq!(self.focused(), Some(field));
        self.cx.simulate_input(text);
    }

    fn focused(&mut self) -> Option<Field> {
        self.cx.run_until_parked();
        self.workbench.update_in(self.cx, |workbench, window, _| match workbench.focused_input(window) {
            Some(InputId::Database(_, field)) => Some(field),
            _ => None,
        })
    }

    fn shown(&mut self, selector: &'static str) -> bool {
        self.cx.run_until_parked();
        self.cx.debug_bounds(selector).is_some()
    }
}

fn connection(id: &str, engine: &str) -> Value {
    json!({ "id": id, "engine": engine, "name": id, "location": "db.example:5432", "production": false, "remember": false })
}

#[gpui::test]
fn the_pages_of_the_extension_make_no_webview_and_say_ready_once(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.create(PANEL, "h1", PANEL);
    it.create("rscode.ozma", "h2", PANEL);
    it.create("RSCode.Databases", "h3", "rscode.databases.tab");
    assert_eq!(it.posted(), vec![json!({ "type": "ready" }); 3]);
    drop(it.request("$setHtml", vec![json!("h3"), json!("<p>page</p>")]));
    drop(it.request("$setOptions", vec![json!("h3"), json!({ "enableScripts": true })]));
    assert!(it.shown("database-object"));
    it.workbench.update_in(it.cx, |workbench, window, cx| {
        workbench.update_webview_panels(window, cx);
        let panels = &workbench.webview_panels.panels;
        assert!(panels.iter().all(|panel| panel.database.is_some() && panel.webview.is_none() && panel.html.is_empty() && panel.content_options == json!({})));
        assert_eq!(workbench.database_pages.pages.len(), 3);
        assert!(workbench.editors.active().is_some_and(|editor| workbench.shows_webview(editor)));
    });
    assert!(it.posted().is_empty(), "ready is said once");
}

#[gpui::test]
fn another_extension_or_view_type_keeps_its_webview(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.create("someone.databases", "h1", PANEL);
    it.create(PANEL, "h2", "rscode.databases.other");
    it.workbench.read_with(it.cx, |workbench, _| {
        assert!(workbench.webview_panels.panels.iter().all(|panel| panel.database.is_none() && panel.first_load_messages.is_some()));
        assert!(workbench.database_pages.pages.is_empty());
    });
    assert!(it.posted().is_empty());
}

#[gpui::test]
fn a_hidden_page_takes_messages_and_closing_the_tab_drops_it(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.create(PANEL, "h1", PANEL);
    it.create("ext", "h2", "other");
    assert!(!it.page(|page| page.visible));
    assert!(it.receive("h1", json!({ "type": "setup", "engines": ["sqlite", "ozma"], "project": true })));
    assert!(it.receive("h1", json!({ "type": "home", "engines": ["sqlite", "ozma"], "project": true, "profiles": [connection("shop", "sqlite")], "sessions": [] })));
    assert!(!it.shown("database-page"));
    drop(it.request("$reveal", vec![json!("h1"), json!({ "viewColumn": null, "preserveFocus": false })]));
    assert!(it.shown("database-open-shop"));
    let mut context = crate::contextkey::KeyContext::default();
    it.workbench.read_with(it.cx, |workbench, _| workbench.webview_editor_context(&mut context));
    assert_eq!((&context["activeWebviewPanelId"], &context["editorAreaFocus"]), (&json!(PANEL), &json!(true)));

    drop(it.request("$disposeWebview", vec![json!("h1")]));
    it.cx.run_until_parked();
    assert!(it.workbench.read_with(it.cx, |workbench, _| workbench.database_pages.pages.is_empty()));
    assert!(!it.receive("h1", json!({ "type": "home" })), "a closed page takes nothing");
}

#[gpui::test]
fn a_page_moves_between_groups_with_what_was_typed(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({}));
    it.enter(Field::Name, "Shop");
    it.create("ext", "h2", "other");
    drop(it.request("$reveal", vec![json!("h1"), json!({ "viewColumn": -2, "preserveFocus": false })]));
    assert!(it.shown("database-form"));
    assert_eq!(it.page(|page| page.text(Field::Name).to_owned()), "Shop");
    assert!(it.posted().is_empty(), "the page is not made again");
}

#[gpui::test]
fn the_form_connects_to_a_server(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({}));
    assert!(it.shown("database-port") && it.shown("database-tls") && !it.shown("database-secret") && !it.shown("database-auth-source"));
    it.enter(Field::Name, "Shop");
    it.enter(Field::Database, "shop");
    it.enter(Field::User, "app");
    it.click("database-tls");
    it.click("database-remember");
    it.click("database-connect");
    let connect = json!({ "type": "connect", "save": true, "profile": {
        "engine": "postgres", "name": "Shop", "host": "localhost", "port": "5432", "database": "shop", "user": "app", "authSource": "", "username": "", "tls": false, "remember": true,
    } });
    assert_eq!(it.posted(), [connect]);
    // Busy: neither the form nor its buttons do anything.
    it.click("database-connect");
    it.click("database-engine-mysql");
    it.cx.simulate_input("x");
    assert_eq!(it.posted(), Vec::<Value>::new());
    assert!(it.page(|page| workspace(page).home_busy && page.text(Field::User) == "app" && workspace(page).form.engine == Some(state::Engine::Postgres)));
    assert!(it.receive("h1", json!({ "type": "cancelled" })));
    assert!(!it.page(|page| workspace(page).home_busy));
}

#[gpui::test]
fn each_engine_has_its_fields_and_message(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({}));
    let profile = |engine: &str, host: &str, port: &str| json!({ "engine": engine, "name": "", "host": host, "port": port, "database": "", "user": "", "username": "", "authSource": "", "tls": true, "remember": false });
    for (button, engine, port) in [("database-engine-mysql", "mysql", "3306"), ("database-engine-mariadb", "mariadb", "3306"), ("database-engine-mongodb", "mongodb", "27017"), ("database-engine-sqlite", "sqlite", ""), ("database-engine-files", "files", "")] {
        it.click(button);
        assert_eq!(it.shown("database-auth-source"), engine == "mongodb");
        assert_eq!(it.shown("database-host"), !port.is_empty());
        it.click("database-connect");
        assert_eq!(it.posted(), [json!({ "type": "connect", "save": true, "profile": profile(engine, if port.is_empty() { "" } else { "localhost" }, port) })]);
        it.receive("h1", json!({ "type": "cancelled" }));
    }
}

#[gpui::test]
fn ozma_sends_its_secrets_beside_the_profile_and_forgets_them(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({ "engines": ["ozma"], "engine": "ozma" }));
    it.enter(Field::Host, "acme");
    it.cx.simulate_keystrokes("enter");
    let mut profile = json!({ "engine": "ozma", "name": "", "host": "acme", "port": "", "database": "", "user": "", "username": "", "authSource": "", "tls": true, "remember": false });
    assert_eq!(it.posted(), [json!({ "type": "connect", "save": true, "profile": profile })], "empty secrets are left out");
    it.receive("h1", json!({ "type": "error", "error": "Refused" }));

    // Tab goes through the fields in their order.
    it.click("database-user");
    it.cx.simulate_input("client");
    for (field, text) in [(Field::Secret, "s3cret"), (Field::UserName, "ann"), (Field::Password, "pass word")] {
        it.cx.simulate_keystrokes("tab");
        assert_eq!(it.focused(), Some(field));
        it.cx.simulate_input(text);
    }
    it.cx.simulate_keystrokes("shift-tab");
    assert_eq!(it.focused(), Some(Field::UserName));
    it.cx.simulate_keystrokes("tab");
    it.workbench.update_in(it.cx, |workbench, window, _| {
        assert!(workbench.keys_are_private(window));
        let page = &workbench.database_pages.pages[0];
        for field in [Field::Secret, Field::Password] {
            assert_eq!(format!("{:?}", page.input(field).input), "InputBox(secret)");
        }
    });
    it.cx.simulate_keystrokes("enter");
    (profile["user"], profile["username"]) = (json!("client"), json!("ann"));
    assert_eq!(it.posted(), [json!({ "type": "connect", "save": true, "profile": profile, "secret": "s3cret", "password": "pass word" })]);

    // A refusal keeps them for another try, a connection does not.
    it.receive("h1", json!({ "type": "error", "error": "Refused" }));
    assert_eq!(it.page(|page| page.text(Field::Password).to_owned()), "pass word");
    it.receive("h1", json!({ "type": "catalog", "show": true, "session": "s1", "items": [], "engine": "ozma", "name": "acme", "sessions": [connection("s1", "ozma")], "saved": [] }));
    assert!(it.shown("database-work") && !it.shown("database-form"));
    it.page(|page| {
        assert!(page.text(Field::Secret).is_empty() && page.text(Field::Password).is_empty() && workspace(page).notice.is_none());
        assert_eq!(workspace(page).roster.sessions.len(), 1);
        assert!(page.is_focused(), "the focus of the form stays in the page");
    });
}

#[gpui::test]
fn the_form_names_what_is_missing(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({}));
    it.click("database-port");
    it.cx.simulate_keystrokes("backspace backspace backspace backspace");
    it.cx.simulate_input("x7y");
    assert_eq!(it.page(|page| page.text(Field::Port).to_owned()), "7", "a port has digits only");
    it.cx.simulate_keystrokes("backspace enter");
    assert_eq!(it.page(|page| workspace(page).notice.clone()).unwrap(), "Enter a port from 1 to 65535.");
    it.click("database-engine-ozma");
    it.click("database-connect");
    assert_eq!(it.focused(), Some(Field::Host));
    assert!(it.posted().is_empty());
}

#[gpui::test]
fn an_error_is_a_wrapped_bar_over_the_whole_page(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({}));
    it.receive("h1", json!({ "type": "error", "error": "Short" }));
    let (page, short) = (it.cx.debug_bounds("database-page").unwrap(), it.cx.debug_bounds("database-notice").unwrap());
    assert_eq!((short.origin, short.size.width), (page.origin, page.size.width));
    let text = "The server refused the connection. ".repeat(60);
    it.receive("h1", json!({ "type": "error", "error": text }));
    let long = it.cx.debug_bounds("database-notice").unwrap();
    assert_eq!(it.page(|page| workspace(page).notice.clone()).unwrap(), text);
    assert!(long.size.height > short.size.height * 2. && long.size.width == page.size.width);
    assert!(it.cx.debug_bounds("database-home").unwrap().origin.y >= long.bottom(), "the form starts below it");
    // The next request takes it away.
    it.click("database-connect");
    assert!(!it.shown("database-notice"));
}

#[gpui::test]
fn saved_and_connected_rows_send_their_messages(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    let mut kept = connection("kept", "mysql");
    (kept["remember"], kept["production"]) = (json!(true), json!(true));
    it.home(json!({ "profiles": [connection("shop", "postgres"), kept, connection("file", "sqlite")], "sessions": [connection("s1", "postgres")] }));
    assert!(!it.shown("database-form"));
    it.click("database-open-shop");
    assert_eq!(it.posted(), [json!({ "type": "connect", "id": "shop" })]);
    // A connected session does not wait for that request.
    it.click("database-open-s1");
    assert_eq!(it.posted(), [json!({ "type": "switch", "session": "s1" })]);
    it.receive("h1", json!({ "type": "connectError" }));

    let titles = |it: &mut Fixture, more: &'static str| {
        it.click(more);
        it.workbench.read_with(it.cx, |workbench, _| workbench.context_menu.as_ref().expect("the menu shows").levels[0].actions.iter().map(|action| match action {
            MenuAction::Command { id, title, .. } => (id.clone(), title.clone()),
            _ => panic!("only commands"),
        }).collect::<Vec<_>>())
    };
    let names = |items: &[(String, String)]| items.iter().map(|(_, title)| title.clone()).collect::<Vec<_>>();
    let shop = titles(&mut it, "database-more-shop");
    assert_eq!(names(&shop), ["Rename\u{2026}", "Remember Password", "Mark as Production", "Forget\u{2026}"]);
    it.cx.simulate_keystrokes("escape");
    assert_eq!(names(&titles(&mut it, "database-more-kept")), ["Rename\u{2026}", "Forget Password", "Remove Production Mark", "Forget\u{2026}"]);
    it.cx.simulate_keystrokes("escape");
    assert_eq!(names(&titles(&mut it, "database-more-file")), ["Rename\u{2026}", "Mark as Production", "Forget\u{2026}"]);
    it.cx.simulate_keystrokes("escape");
    for (index, kind) in ["rename", "remember", "production", "forget"].into_iter().enumerate() {
        titles(&mut it, "database-more-shop");
        for _ in 0..=index {
            it.cx.simulate_keystrokes("down");
        }
        it.cx.simulate_keystrokes("enter");
        assert_eq!(it.posted(), [json!({ "type": kind, "id": "shop" })]);
        it.receive("h1", json!({ "type": "cancelled" }));
    }
    assert_eq!(names(&titles(&mut it, "database-more-s1")), ["Disconnect"]);
    it.cx.simulate_keystrokes("down enter");
    assert_eq!(it.posted(), [json!({ "type": "disconnect", "session": "s1" })]);
}

#[gpui::test]
fn a_new_roster_keeps_a_half_filled_form(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({ "project": true, "profiles": [connection("shop", "postgres")] }));
    it.click("database-new");
    assert_eq!(it.focused(), Some(Field::Name));
    assert!(!it.shown("database-new") && !it.shown("database-save"), "a project keeps every connection");
    assert!(it.page(|page| workspace(page).form.remember));
    it.cx.simulate_input("Half");
    it.receive("h1", json!({ "type": "sessions", "sessions": [connection("s1", "postgres")], "saved": [], "notice": "shop: ended" }));
    assert!(it.shown("database-open-s1") && !it.shown("database-open-shop") && it.shown("database-notice"));
    assert_eq!(it.page(|page| page.text(Field::Name).to_owned()), "Half");
    it.click("database-cancel");
    assert!(it.shown("database-new") && !it.shown("database-form"));
    // The button has the focus again, and Space presses it.
    it.cx.simulate_keystrokes("space");
    it.cx.simulate_event(gpui::KeyUpEvent { keystroke: gpui::Keystroke::parse("space").unwrap() });
    assert!(it.shown("database-form"));
}

#[gpui::test]
fn an_untrusted_workspace_draws_and_sends_nothing(cx: &mut TestAppContext) {
    use std::sync::{Arc, Mutex};

    use crate::workspace_trust::{Startup, WorkspaceTrust};

    let mut it = fixture(cx);
    it.home(json!({ "engine": "ozma" }));
    it.enter(Field::Password, "pass");
    it.workbench.update(it.cx, |workbench, cx| {
        let mut storage = storage::Storage::in_memory();
        let startup = Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage, user_data: Path::new("") };
        workbench.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(storage::Storage::in_memory())), startup);
        workbench.revoke_database_trust();
        cx.notify();
    });
    assert!(!it.shown("database-page"));
    assert!(it.page(|page| page.text(Field::Password).is_empty()));
    assert!(!it.receive("h1", json!({ "type": "home", "profiles": [connection("shop", "postgres")] })));
    it.workbench.update(it.cx, |workbench, _| {
        let id = workbench.database_pages.pages[0].id;
        workbench.post_database(id, json!({ "type": "home" }));
    });
    assert!(it.posted().is_empty() && it.page(|page| workspace(page).roster.saved.is_empty()));
}

#[gpui::test]
fn the_pages_go_with_their_extension_host(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.create(PANEL, "h1", PANEL);
    it.create("ext", "h2", "other");
    it.create(PANEL, "h3", "rscode.databases.tab");
    it.workbench.update_in(it.cx, |workbench, window, cx| workbench.stop_extension_host(window, cx));
    it.cx.run_until_parked();
    it.workbench.read_with(it.cx, |workbench, _| {
        assert!(workbench.database_pages.pages.is_empty());
        assert_eq!(workbench.webview_panels.panels.iter().map(|panel| panel.handle.as_str()).collect::<Vec<_>>(), ["h2"]);
    });
}

#[gpui::test]
fn the_home_screen_draws_in_every_kind_of_theme_and_when_narrow(cx: &mut TestAppContext) {
    let mut it = fixture(cx);
    it.home(json!({ "form": true, "profiles": [connection("shop", "postgres")] }));
    let themes = exthost::scan::scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/theme-defaults"), true).unwrap();
    for name in ["Dark Modern", "Light Modern", "Default High Contrast", "Default High Contrast Light"] {
        it.workbench.update(it.cx, |workbench, cx| {
            workbench.theme = crate::theme::load_theme(std::slice::from_ref(&themes), name).unwrap();
            let colors = workbench.database_colors();
            for text in [colors.foreground, colors.muted, colors.link] {
                assert!(crate::theme::contrast_ratio(colors.background, crate::theme::make_opaque(text, colors.background)) >= 4.5, "{name}");
            }
            assert_eq!(colors.outline.a > 0., workbench.theme.kind.is_high_contrast(), "{name}");
            cx.notify();
        });
        assert!(it.shown("database-form"), "{name}");
    }
    let top = |it: &mut Fixture, selector: &'static str| it.cx.debug_bounds(selector).unwrap().origin.y;
    assert_eq!(top(&mut it, "database-engine-postgres"), top(&mut it, "database-engine-mongodb"), "four in a row");
    assert_eq!(top(&mut it, "database-engine-sqlite"), top(&mut it, "database-engine-ozma"), "three in the last one");
    assert!(top(&mut it, "database-engine-postgres") < top(&mut it, "database-engine-sqlite"));
    let used = it.cx.update(|window, _| window.viewport_size().width) - it.cx.debug_bounds("database-page").unwrap().size.width;
    it.cx.simulate_resize(gpui::size(used + px(340.), px(900.)));
    it.cx.run_until_parked();
    assert!(it.page(Page::narrow));
    assert!(top(&mut it, "database-engine-postgres") < top(&mut it, "database-engine-mariadb"), "two in a row");
    let page = it.cx.debug_bounds("database-page").unwrap();
    for selector in ["database-form", "database-engine-mysql", "database-port", "database-connect"] {
        assert!(it.cx.debug_bounds(selector).unwrap().right() <= page.right(), "{selector}");
    }
}
