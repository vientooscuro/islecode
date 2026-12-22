//! The first screen of the Databases panel: what is connected, the project's saved connections and the form of a new one.

use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;

use gpui::{AnyElement, App, Bounds, ClickEvent, Context, Div, FocusHandle, FontWeight, Pixels, Rgba, Role, ScrollHandle, SharedString, Stateful, Window, canvas, div, prelude::*, px};
use serde_json::{Value, json};

use super::{ButtonLook, Colors, DatabaseField, Page, PageId, Screen, Workbench, focus_ring};
use crate::menus::MenuAction;
use crate::workbench::context_menu::ItemRun;
use crate::workbench::hover::{HoverContent, HoverOptions};
use DatabaseField as Field;

const COLUMN_WIDTH: f32 = 640.;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Engine {
    Postgres,
    MySql,
    MariaDb,
    MongoDb,
    Sqlite,
    Files,
    Ozma,
}

impl Engine {
    const ALL: [Self; 7] = [Self::Postgres, Self::MySql, Self::MariaDb, Self::MongoDb, Self::Sqlite, Self::Files, Self::Ozma];

    pub(super) fn of(key: &Value) -> Option<Self> {
        let key = key.as_str()?;
        Self::ALL.into_iter().find(|engine| engine.key() == key)
    }

    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Postgres => "postgres",
            Self::MySql => "mysql",
            Self::MariaDb => "mariadb",
            Self::MongoDb => "mongodb",
            Self::Sqlite => "sqlite",
            Self::Files => "files",
            Self::Ozma => "ozma",
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::MySql => "MySQL",
            Self::MariaDb => "MariaDB",
            Self::MongoDb => "MongoDB",
            Self::Sqlite => "SQLite",
            Self::Files => "CSV / JSON Files",
            Self::Ozma => "OzmaCRM / DB",
        }
    }

    pub(super) fn icon(self) -> &'static str {
        match self {
            Self::Postgres | Self::MySql | Self::MariaDb => "database",
            Self::MongoDb => "json",
            Self::Sqlite => "file",
            Self::Files => "table",
            Self::Ozma => "code",
        }
    }

    fn port(self) -> &'static str {
        match self {
            Self::Postgres => "5432",
            Self::MySql | Self::MariaDb => "3306",
            Self::MongoDb => "27017",
            Self::Sqlite | Self::Files | Self::Ozma => "",
        }
    }

    /// The extension asks for its files in a dialog.
    fn is_local(self) -> bool {
        matches!(self, Self::Sqlite | Self::Files)
    }

    /// The form's rows, in the order of Tab.
    fn rows(self) -> &'static [&'static [Field]] {
        match self {
            Self::Sqlite | Self::Files => &[&[Field::Name]],
            Self::Postgres | Self::MySql | Self::MariaDb => &[&[Field::Name], &[Field::Host, Field::Port], &[Field::Database, Field::User]],
            Self::MongoDb => &[&[Field::Name], &[Field::Host, Field::Port], &[Field::Database, Field::User], &[Field::AuthSource]],
            Self::Ozma => &[&[Field::Name], &[Field::Host], &[Field::Database], &[Field::User, Field::Secret], &[Field::UserName, Field::Password]],
        }
    }

    /// A field's label and placeholder.
    fn texts(self, field: Field) -> (&'static str, &'static str) {
        match (field, self) {
            (Field::Name, _) => ("Connection Name", "Optional"),
            (Field::Host, Self::Ozma) => ("Instance or API URL", ""),
            (Field::Host, _) => ("Host", ""),
            (Field::Port, _) => ("Port", ""),
            (Field::Database, Self::Ozma) => ("OAuth Token URL", "Default Ozma account server"),
            (Field::Database, _) => ("Database", ""),
            (Field::User, Self::Ozma) => ("Client ID", "Optional"),
            (Field::User, _) => ("User", ""),
            (Field::AuthSource, _) => ("Authentication Database", "Same as database"),
            (Field::Secret, _) => ("Client Secret", "Optional"),
            (Field::UserName, _) => ("User Name", "Optional"),
            (Field::Password, _) => ("Password", "Optional"),
            (Field::TreeFilter | Field::RowFilter, _) => ("", ""),
        }
    }

    fn hint(self) -> &'static str {
        match self {
            Self::Files => "Choose CSV, TSV, JSON or NDJSON files, or a folder of them. Each file is a table. The files are only read, and their rows are not written to disk.",
            Self::Sqlite => "Choose a local SQLite file. Queries can modify this file.",
            Self::Ozma => "Enter an OzmaCRM instance name or OzmaDB API URL. Sign in with a client ID and its secret, or with a client ID, a user name and a password. Without a client ID, an access token is asked for next. Leave it blank for anonymous access.",
            Self::MongoDb => "A password is asked for next, and kept in the system keychain only if you choose Remember Password. Use Extended JSON to filter documents.",
            Self::Postgres | Self::MySql | Self::MariaDb => "A password is asked for next, and kept in the system keychain only if you choose Remember Password. SQL statements run directly on this database.",
        }
    }
}

/// A connected session or a saved profile: `card` in `port/extensions/databases/extension.js`.
#[derive(Clone)]
pub(super) struct Connection {
    /// A session's id, or a saved profile's.
    pub id: String,
    pub engine: Option<Engine>,
    pub name: SharedString,
    pub location: String,
    pub production: bool,
    pub remember: bool,
}

impl Connection {
    fn list(value: &Value) -> Option<Vec<Self>> {
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let connection = |value: &Value| Connection {
            id: text(&value["id"]),
            engine: Engine::of(&value["engine"]),
            name: text(&value["name"]).into(),
            location: text(&value["location"]),
            production: value["production"] == true,
            remember: value["remember"] == true,
        };
        Some(value.as_array()?.iter().map(connection).collect())
    }

    fn detail(&self) -> String {
        let engine = self.engine.map_or("", Engine::label);
        match (engine.is_empty(), self.location.is_empty()) {
            (false, false) => format!("{engine} \u{b7} {}", self.location),
            (false, true) => engine.to_owned(),
            (true, _) => self.location.clone(),
        }
    }
}

/// The form besides its texts, which are the page's inputs.
pub(super) struct Form {
    pub(super) engine: Engine,
    pub(super) tls: bool,
    pub(super) save: bool,
    pub(super) remember: bool,
}

pub(super) struct Home {
    engines: Vec<Engine>,
    /// The window has a database project, which keeps every connection.
    project: bool,
    pub(super) sessions: Vec<Connection>,
    pub(super) saved: Vec<Connection>,
    pub(super) form: Form,
    form_open: bool,
    new_focus: FocusHandle,
    scroll: ScrollHandle,
}

impl Home {
    pub(super) fn new(extension: &str, cx: &mut App) -> Self {
        // Until `setup` names them. The Ozma extension alone has one engine.
        let engines = if extension.eq_ignore_ascii_case("rscode.ozma") { vec![Engine::Ozma] } else { Engine::ALL.to_vec() };
        Home {
            form: Form { engine: engines[0], tls: true, save: true, remember: false },
            engines,
            project: false,
            sessions: Vec::new(),
            saved: Vec::new(),
            form_open: false,
            new_focus: cx.focus_handle().tab_stop(true),
            scroll: ScrollHandle::new(),
        }
    }

    pub(super) fn shows(&self, field: Field) -> bool {
        self.form_open && self.form.engine.rows().iter().any(|row| row.contains(&field))
    }

    pub(super) fn set_up(&mut self, message: &Value) {
        let engines: Vec<Engine> = message["engines"].as_array().into_iter().flatten().filter_map(Engine::of).collect();
        if !engines.is_empty() {
            self.engines = engines;
        }
        if let Some(project) = message["project"].as_bool() {
            self.project = project;
        }
    }

    /// `home` names the saved ones `profiles`.
    pub(super) fn set_roster(&mut self, message: &Value) {
        if let Some(sessions) = Connection::list(&message["sessions"]) {
            self.sessions = sessions;
        }
        if let Some(saved) = Connection::list(&message["saved"]).or_else(|| Connection::list(&message["profiles"])) {
            self.saved = saved;
        }
        // With no list there is nothing but the form.
        self.form_open |= self.is_empty();
    }

    pub(super) fn clear(&mut self) {
        self.sessions.clear();
        self.saved.clear();
        self.form_open = false;
    }

    fn is_empty(&self) -> bool {
        self.sessions.is_empty() && self.saved.is_empty()
    }
}

impl Page {
    fn choose(&mut self, engine: Engine) {
        self.home.form.engine = engine;
        self.wipe_secrets();
        for field in [Field::User, Field::Database, Field::UserName] {
            self.input_mut(field).input = Default::default();
        }
        self.input_mut(Field::Host).input.set_value(if engine == Engine::Ozma { String::new() } else { "localhost".into() });
        self.input_mut(Field::Port).input.set_value(engine.port().into());
    }

    /// What keeps the form from connecting: the field, and what to enter there.
    fn missing(&self) -> Option<(Field, &'static str)> {
        let engine = self.home.form.engine;
        if engine.is_local() {
            return None;
        }
        if self.text(Field::Host).trim().is_empty() {
            return Some((Field::Host, if engine == Engine::Ozma { "Enter an instance name or an API URL." } else { "Enter a host." }));
        }
        let port = self.text(Field::Port).parse::<u16>().is_ok_and(|port| port > 0);
        (engine != Engine::Ozma && !port).then_some((Field::Port, "Enter a port from 1 to 65535."))
    }

    /// `connect` of the form. The secrets stay out of the profile, which the extension stores.
    fn connect_message(&self) -> Value {
        let form = &self.home.form;
        let mut profile = json!({
            "engine": form.engine.key(),
            "tls": form.tls,
            "remember": !form.engine.is_local() && form.save && form.remember,
        });
        for (key, field) in [("name", Field::Name), ("host", Field::Host), ("port", Field::Port), ("database", Field::Database), ("user", Field::User), ("authSource", Field::AuthSource)] {
            profile[key] = json!(self.text(field));
        }
        let mut message = json!({ "type": "connect", "save": form.save });
        if form.engine == Engine::Ozma {
            profile["username"] = json!(self.text(Field::UserName));
            for (key, field) in [("secret", Field::Secret), ("password", Field::Password)] {
                if !self.text(field).is_empty() {
                    message[key] = json!(self.text(field));
                }
            }
        }
        message["profile"] = profile;
        message
    }
}

// What the screen does.
impl Workbench {
    /// `home`: the form starts over.
    pub(super) fn show_database_home(&mut self, id: PageId, message: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        page.screen = Screen::Home;
        page.busy = message["connecting"] == true;
        for field in [Field::Name, Field::AuthSource] {
            page.input_mut(field).input = Default::default();
        }
        let asked = Engine::of(&message["engine"]);
        let engine = asked.filter(|engine| page.home.engines.contains(engine)).unwrap_or(page.home.engines[0]);
        page.home.form = Form { engine, tls: true, save: true, remember: page.home.project };
        page.home.form_open = page.home.is_empty() || !message["engine"].is_null() || message["form"] == true;
        page.choose(engine);
        if message["form"] == true && page.visible {
            self.focus_database_field(id, Field::Name, window, cx);
        }
    }

    pub(super) fn connect_database(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id).filter(|page| !page.busy && page.screen == Screen::Home && page.home.form_open) else { return };
        if let Some((field, text)) = page.missing() {
            self.set_database_notice(id, text, cx);
            return self.focus_database_field(id, field, window, cx);
        }
        let message = page.connect_message();
        self.request_database(id, message, cx);
    }

    fn open_database_form(&mut self, id: PageId, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        page.home.form_open = open;
        match open {
            true => self.focus_database_field(id, Field::Name, window, cx),
            false => {
                let focus = page.home.new_focus.clone();
                self.focus_in_database_page(id, focus, window, cx);
            }
        }
        cx.notify();
    }

    fn change_database_form(&mut self, id: PageId, change: impl FnOnce(&mut Page), cx: &mut Context<Self>) {
        if let Some(page) = self.database_pages.get_mut(id).filter(|page| !page.busy) {
            change(page);
            cx.notify();
        }
    }

    /// Moves the panel to a connected session.
    pub(super) fn switch_database_session(&mut self, id: PageId, session: &str) {
        self.post_database(id, json!({ "type": "switch", "session": session }));
    }

    fn database_connection_menu(&mut self, id: PageId, connection: &Connection, open: bool, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let mut items: Vec<(&'static str, &'static str)> = Vec::new();
        if open {
            items.push(("disconnect", "Disconnect"));
        } else {
            items.push(("rename", "Rename\u{2026}"));
            if !connection.engine.is_some_and(Engine::is_local) {
                items.push(("remember", if connection.remember { "Forget Password" } else { "Remember Password" }));
            }
            items.push(("production", if connection.production { "Remove Production Mark" } else { "Mark as Production" }));
            items.push(("forget", "Forget\u{2026}"));
        }
        let mut runs: HashMap<String, ItemRun> = HashMap::new();
        let mut actions = Vec::new();
        for (kind, title) in items {
            let item = format!("_isle.databases.{kind}");
            let target = connection.id.clone();
            runs.insert(item.clone(), Rc::new(move |workbench, _, cx| match kind {
                "disconnect" => workbench.post_database(id, json!({ "type": kind, "session": target })),
                _ => workbench.request_database(id, json!({ "type": kind, "id": target }), cx),
            }));
            actions.push(MenuAction::Command { id: item, title: title.into(), enabled: true, checked: false, alt: None });
        }
        self.show_dropdown_menu_actions(actions, &Default::default(), anchor, Vec::new(), window, cx);
        if let Some(menu) = &mut self.context_menu {
            menu.item_runs = runs;
        }
    }
}

fn toggled_by_click(check: Stateful<Div>, page: &Page, change: fn(&mut Form), cx: &mut Context<Workbench>) -> Stateful<Div> {
    let id = page.id;
    check.when(!page.busy, |check| check.on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.change_database_form(id, |page| change(&mut page.home.form), cx))))
}

// Drawing.
impl Workbench {
    pub(super) fn database_home(&self, page: &Page, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (id, home, narrow) = (page.id, &page.home, page.narrow());
        let new = (!home.is_empty() && !home.form_open).then(|| {
            self.database_button("database-new", "New Connection", ButtonLook::Secondary, !page.busy, colors)
                .track_focus(&home.new_focus)
                .aria_expanded(false)
                .when(!page.busy, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.open_database_form(id, true, window, cx))))
        });
        let heading = div()
            .min_h(px(40.))
            .px(px(12.))
            .flex()
            .items_center()
            .gap(px(8.))
            .child(self.icon("database", 20., 20., colors.link))
            .child(div().id("database-title").role(Role::Heading).aria_level(1).aria_label("Databases").flex_1().min_w_0().truncate().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child("Databases"))
            .children(new);
        let islands = self.islands_design() && !self.theme.kind.is_high_contrast();
        let column = div()
            .w_full()
            .max_w(px(COLUMN_WIDTH))
            .flex_none()
            .px(px(if narrow { 8. } else { 16. }))
            .py(px(if narrow { 8. } else { 24. }))
            .flex()
            .flex_col()
            .gap(px(if islands { 5. } else { 0. }))
            .child(heading)
            .children(self.database_connections(page, true, colors, cx))
            .children(self.database_connections(page, false, colors, cx))
            .children(home.form_open.then(|| self.database_form(page, colors, window, cx)));
        let content = div().id("database-home-column").flex().flex_col().items_center().child(column);
        self.scrollable("database-home", Some(&home.scroll), content, cx).debug_selector(|| "database-home".into()).flex_1().into_any_element()
    }

    /// An island in that design, else a plain block, outlined in High Contrast.
    fn database_card(&self, page: &Page, colors: Colors) -> Div {
        let narrow = page.narrow();
        let islands = self.islands_design();
        div()
            .flex_none()
            .min_w_0()
            .px(px(if narrow { 8. } else { 16. }))
            .py(px(if narrow { 8. } else { 12. }))
            .border_1()
            .border_color(if islands { self.island_card_border("editor.background") } else { colors.outline })
            .when(islands, |card| card.rounded(px(crate::workbench::islands::CARD_RADIUS)))
            .bg(colors.background)
    }

    fn database_heading(&self, id: &'static str, text: &'static str) -> Stateful<Div> {
        div().id(id).role(Role::Heading).aria_level(2).aria_label(text).font_weight(FontWeight::SEMIBOLD).child(text)
    }

    fn database_connections(&self, page: &Page, open: bool, colors: Colors, cx: &mut Context<Self>) -> Option<Div> {
        let (connections, id, title) = match open {
            true => (&page.home.sessions, "database-connected", "Connected"),
            false => (&page.home.saved, "database-saved", "Project Connections"),
        };
        if connections.is_empty() {
            return None;
        }
        let rows: Vec<_> = connections.iter().map(|connection| self.database_connection(page, connection, open, colors, cx)).collect();
        let list = div().id(id).debug_selector(move || id.into()).role(Role::List).aria_label(title).flex().flex_col().children(rows);
        Some(self.database_card(page, colors).child(self.database_heading(if open { "database-connected-title" } else { "database-saved-title" }, title).px(px(8.)).pb(px(4.))).child(list))
    }

    fn database_connection(&self, page: &Page, connection: &Connection, open: bool, colors: Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        // Another session is always reachable; a saved one waits for the request that runs.
        let enabled = open || !page.busy;
        let selector = |part: &str| SharedString::from(format!("database-{part}-{}", connection.id));
        let radius = px(if self.islands_layout() { 6. } else { 4. });
        let (row, press, more) = (selector("row"), selector("open"), selector("more"));
        let (press_selector, more_selector) = (press.to_string(), more.to_string());
        let detail = connection.detail();
        let mut label = format!("{}, {detail}", connection.name);
        if connection.production {
            label.push_str(", Production");
        }
        let target = connection.id.clone();
        let button = div()
            .id(press)
            .debug_selector(move || press_selector)
            .role(Role::Button)
            .aria_label(label)
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_1()
            .min_w_0()
            .min_h(px(44.))
            .px(px(8.))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(12.))
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(radius)
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(self.icon(connection.engine.map_or("database", Engine::icon), 16., 16., colors.icon).flex_none())
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(connection.name.clone()))
                    .child(div().truncate().text_size(px(12.)).text_color(colors.muted).child(detail)),
            )
            .children(connection.production.then(|| self.database_badge("Production", colors)))
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button.cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| match open {
                    true => workbench.switch_database_session(id, &target),
                    false => workbench.request_database(id, json!({ "type": "connect", "id": target }), cx),
                })),
            });
        let bounds = Rc::new(Cell::new(Bounds::default()));
        let measured = bounds.clone();
        let shown = connection.clone();
        let hover = self.theme.color("toolbar.hoverBackground").unwrap_or(colors.hover);
        let more = self
            .icon("ellipsis", 28., 16., colors.icon)
            .id(more.clone())
            .debug_selector(move || more_selector)
            .role(Role::Button)
            .aria_label(format!("More actions for {}", connection.name))
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_none()
            .mr(px(4.))
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(radius)
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(self.hover_target(SharedString::from(format!("{more}-hover")), HoverContent::Text("More".into()), HoverOptions::mouse()))
            .child(canvas(move |bounds, _, _| measured.set(bounds), |_, _, _, _| {}).absolute().size_full())
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button.cursor_pointer().hover(move |button| button.bg(hover)).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    workbench.database_connection_menu(id, &shown, open, bounds.get(), window, cx);
                })),
            });
        div().id(row).role(Role::ListItem).aria_label(connection.name.clone()).flex().items_center().gap(px(4.)).rounded(radius).hover(move |row| row.bg(colors.hover)).child(button).child(more)
    }

    pub(super) fn database_badge(&self, text: &'static str, colors: Colors) -> Div {
        let tint = |alpha: f32| Rgba { a: colors.warning.a * alpha, ..colors.warning };
        div()
            .flex_none()
            .px(px(8.))
            .rounded(px(8.))
            .border_1()
            .border_color(tint(0.45))
            .bg(tint(0.14))
            .text_color(colors.warning)
            .text_size(px(11.))
            .line_height(px(16.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(text)
    }

    fn database_engine(&self, page: &Page, engine: Engine, colors: Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, enabled, chosen) = (page.id, !page.busy, page.home.form.engine == engine);
        let theme = |key: &str, unset: Rgba| self.theme.color(key).unwrap_or(unset);
        let hover = theme("toolbar.hoverBackground", colors.hover);
        let icon = match chosen {
            true if self.islands_design() => colors.link,
            true => theme("inputOption.activeForeground", colors.foreground),
            false => colors.icon,
        };
        div()
            .id(engine.key())
            .debug_selector(move || format!("database-engine-{}", engine.key()))
            .role(Role::Button)
            .aria_label(engine.label())
            .aria_toggled(if chosen { gpui::Toggled::True } else { gpui::Toggled::False })
            .aria_disabled(!enabled)
            .tab_index(0)
            .min_w_0()
            .h(px(28.))
            .px(px(self.button_padding(8., 28.)))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .map(|button| match chosen {
                true => button
                    .border_color(theme("contrastActiveBorder", theme("inputOption.activeBorder", colors.accent)))
                    .bg(theme("inputOption.activeBackground", colors.hover))
                    .text_color(theme("inputOption.activeForeground", colors.foreground)),
                false => button.border_color(theme("contrastBorder", theme("button.secondaryBorder", colors.line))),
            })
            .focus_visible(move |button| button.shadow(focus_ring(colors)))
            .child(self.icon(engine.icon(), 16., 16., icon).flex_none())
            .child(div().min_w_0().truncate().child(engine.label()))
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button
                    .cursor_pointer()
                    .when(!chosen, |button| button.hover(move |button| button.bg(hover)))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.change_database_form(id, |page| page.choose(engine), cx))),
            })
    }

    fn database_form(&self, page: &Page, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, home, enabled) = (page.id, &page.home, !page.busy);
        let engine = home.form.engine;
        let columns = match (home.engines.len(), page.narrow()) {
            (1, _) => 1,
            (_, false) => 3,
            // As many of 136px as fit, 4px apart, between the paddings of the column and the card.
            (_, true) => (((page.width.get() - 34. + 4.) / 140.) as u16).max(1),
        };
        let engines: Vec<_> = home.engines.iter().map(|&engine| self.database_engine(page, engine, colors, cx)).collect();
        let engines = div().id("database-engines").role(Role::Group).aria_label("Engine").grid().grid_cols(columns).gap(px(4.)).children(engines);
        let mut rows = Vec::new();
        for row in engine.rows() {
            let mut line = div().flex().gap(px(8.));
            for (index, &field) in row.iter().enumerate() {
                let (label, placeholder) = engine.texts(field);
                let input = self.database_labeled_input(page, field, label, placeholder, colors, window, cx);
                // Ozma's halves, and two thirds and one for a server.
                line = line.child(input.flex_basis(px(0.)).map(|mut input| {
                    input.style().flex_grow = Some(if index == 0 && engine != Engine::Ozma { 2. } else { 1. });
                    input
                }));
            }
            if row == &[Field::AuthSource] {
                line = line.child(div().flex_1());
            }
            rows.push(line);
        }
        let tls = (!engine.is_local() && engine != Engine::Ozma).then(|| {
            let check = self.database_check("database-tls", "Use TLS (Verified)", home.form.tls, enabled, colors);
            div().flex().child(toggled_by_click(check, page, |form| form.tls = !form.tls, cx))
        });
        let save = (!home.project).then(|| {
            let check = self.database_check("database-save", "Save in This Project", home.form.save, enabled, colors);
            toggled_by_click(check, page, |form| form.save = !form.save, cx)
        });
        let remember = (!engine.is_local()).then(|| {
            let check = self.database_check("database-remember", "Remember Password", home.form.remember, enabled, colors);
            toggled_by_click(check, page, |form| form.remember = !form.remember, cx)
        });
        let cancel = (!home.is_empty()).then(|| {
            self.database_button("database-cancel", "Cancel", ButtonLook::Plain, enabled, colors)
                .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.open_database_form(id, false, window, cx))))
        });
        let connect = match engine {
            _ if page.busy => "Connecting\u{2026}",
            Engine::Sqlite => "Choose File\u{2026}",
            Engine::Files => "Choose Files\u{2026}",
            _ => "Connect",
        };
        let connect = self
            .database_button("database-connect", connect, ButtonLook::Primary, enabled, colors)
            .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.connect_database(id, window, cx))));
        let paragraph = |text: &'static str| div().line_height(px(19.5)).text_color(colors.muted).child(text);
        self.database_card(page, colors)
            .id("database-form")
            .debug_selector(|| "database-form".into())
            .role(Role::Form)
            .aria_label("New Connection")
            .flex()
            .flex_col()
            .child(self.database_heading("database-form-title", "New Connection").pb(px(8.)))
            .children(home.is_empty().then(|| paragraph("No saved connections yet. Choose an engine, then its address or files, and connect.").pb(px(12.))))
            .child(engines)
            .child(div().pt(px(12.)).pb(px(8.)).flex().flex_col().gap(px(8.)).children(rows).children(tls))
            .child(paragraph(engine.hint()))
            .child(
                div()
                    .pt(px(12.))
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.))
                    .children(save)
                    .children(remember)
                    // Pushes the buttons to the right, together when they wrap.
                    .child(div().flex_1().flex().justify_end().gap(px(8.)).children(cancel).child(connect)),
            )
    }
}
