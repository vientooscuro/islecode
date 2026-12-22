//! The pages of the Databases extension, drawn by GPUI. The extension's webview panel owns the tab (`webview_panels.rs`)
//! and talks to the page in the JSON messages the HTML page had. No webview is made for it.

mod editor;
#[allow(dead_code, reason = "the results section is not drawn yet")]
mod grid;
mod home;
#[allow(dead_code, reason = "the results section is not drawn yet")]
mod logic;
mod object_tab;
mod results;
#[allow(dead_code, reason = "the results section and the object tabs are placeholders")]
mod state;
#[cfg(test)]
mod tests;
mod work;
#[cfg(test)]
mod work_tests;

use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;

use gpui::{AnyElement, App, Bounds, BoxShadow, Context, Div, FocusHandle, FontWeight, MouseButton, MouseDownEvent, Pixels, Rgba, Role, ScrollHandle, SharedString, Stateful, Window, canvas, div, point, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::context_menu::ItemRun;
use super::dialog_view::ShownInput;
use super::input_box_view::{InputId, InputLook, InputView};
use crate::editor::OpenEditor;
use crate::input_box::InputBox;
use crate::menus::MenuAction;
use crate::theme::color_mix;
use results::Results;
use state::{Effect, Field, FormValues, Kept, MenuEntry, ObjectTab, Screen, Workspace};
use work::Work;

const EXTENSIONS: [&str; 2] = ["rscode.databases", "rscode.ozma"];
/// The width below which the page takes its narrow layout.
const NARROW: f32 = 540.;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PageId(u32);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    /// The Databases panel: the home screen, then the query workspace.
    Panel,
    /// An object or a query result in a tab of its own.
    Tab,
}

impl Kind {
    /// The page GPUI draws for a webview panel, if it is one of the Databases extension.
    pub(super) fn of(view_type: &str, extension: &str) -> Option<Self> {
        let kind = match view_type {
            "rscode.databases" => Kind::Panel,
            "rscode.databases.tab" => Kind::Tab,
            _ => return None,
        };
        EXTENSIONS.iter().any(|id| id.eq_ignore_ascii_case(extension)).then_some(kind)
    }
}

/// An input of a page. `Page::inputs` is indexed by it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DatabaseField {
    Name,
    Host,
    Port,
    Database,
    User,
    AuthSource,
    Secret,
    UserName,
    Password,
    TreeFilter,
    RowFilter,
    /// The query editor.
    Query,
}

impl DatabaseField {
    const ALL: [Self; 12] = [Self::Name, Self::Host, Self::Port, Self::Database, Self::User, Self::AuthSource, Self::Secret, Self::UserName, Self::Password, Self::TreeFilter, Self::RowFilter, Self::Query];
    /// Outside of the connection form.
    const WORK: [Self; 3] = [Self::TreeFilter, Self::RowFilter, Self::Query];

    fn is_secret(self) -> bool {
        matches!(self, Self::Secret | Self::Password)
    }

    fn selector(self) -> &'static str {
        match self {
            Self::Name => "database-name",
            Self::Host => "database-host",
            Self::Port => "database-port",
            Self::Database => "database-database",
            Self::User => "database-user",
            Self::AuthSource => "database-auth-source",
            Self::Secret => "database-secret",
            Self::UserName => "database-user-name",
            Self::Password => "database-password",
            Self::TreeFilter => "database-tree-filter",
            Self::RowFilter => "database-row-filter",
            Self::Query => "database-query",
        }
    }
}

impl From<Field> for DatabaseField {
    fn from(field: Field) -> Self {
        match field {
            Field::Name => Self::Name,
            Field::Host => Self::Host,
            Field::Port => Self::Port,
            Field::Database => Self::Database,
            Field::User => Self::User,
            Field::Secret => Self::Secret,
            Field::Username => Self::UserName,
            Field::Password => Self::Password,
            Field::AuthSource => Self::AuthSource,
        }
    }
}

/// What the page shows, which `state.rs` keeps.
enum Content {
    Panel(Box<Workspace>),
    Tab(Box<ObjectTab>),
}

impl Content {
    fn new(kind: Kind) -> Self {
        match kind {
            Kind::Panel => Content::Panel(Default::default()),
            Kind::Tab => Content::Tab(Default::default()),
        }
    }

    /// The screen without what it borrows, to tell a move to another.
    fn screen(&self) -> u8 {
        match self {
            Content::Tab(_) => 0,
            Content::Panel(workspace) => match workspace.screen() {
                Screen::Starting => 1,
                Screen::Home => 2,
                Screen::Work(_) => 3,
            },
        }
    }
}

/// The state of one panel of the extension. No `Debug`: it holds the typed secrets.
pub(super) struct Page {
    id: PageId,
    handle: String,
    kind: Kind,
    content: Content,
    /// Focused when the page is, and the parent of everything focusable in it.
    focus: FocusHandle,
    /// Whether the focus was in the page as it drew last (webviewElement.ts `_focused`).
    focused: Cell<bool>,
    /// Its tab is the active one of its group.
    visible: bool,
    ready: bool,
    inputs: [ShownInput; DatabaseField::ALL.len()],
    /// The New Connection button's.
    new_focus: FocusHandle,
    /// The home screen's.
    scroll: ScrollHandle,
    work: Work,
    results: Results,
    /// Measured by the last frame.
    width: Rc<Cell<f32>>,
}

impl Page {
    fn new(id: PageId, handle: String, kind: Kind, cx: &mut App) -> Self {
        Page {
            id,
            handle,
            kind,
            content: Content::new(kind),
            focus: cx.focus_handle(),
            focused: Cell::new(false),
            visible: true,
            ready: false,
            inputs: DatabaseField::ALL.map(|field| ShownInput {
                input: if field.is_secret() { InputBox::secret() } else { InputBox::default() },
                view: InputView::default(),
                focus: cx.focus_handle().tab_stop(true),
            }),
            new_focus: cx.focus_handle().tab_stop(true),
            scroll: ScrollHandle::new(),
            work: Work::new(cx),
            results: Results::default(),
            width: Rc::new(Cell::new(f32::MAX)),
        }
    }

    pub(super) fn is_focused(&self) -> bool {
        self.focused.get()
    }

    pub(super) fn input(&self, field: DatabaseField) -> &ShownInput {
        &self.inputs[field as usize]
    }

    pub(super) fn input_mut(&mut self, field: DatabaseField) -> &mut ShownInput {
        &mut self.inputs[field as usize]
    }

    /// Whether the field is on the screen and takes text now.
    fn accepts(&self, field: DatabaseField) -> bool {
        self.visible
            && match &self.content {
                Content::Tab(_) => field == DatabaseField::RowFilter,
                Content::Panel(workspace) => match workspace.screen() {
                    Screen::Starting => false,
                    Screen::Home => !workspace.home_busy && workspace.form.open && workspace.form.fields().iter().any(|spec| DatabaseField::from(spec.field) == field),
                    // A narrow page shows the explorer or the query.
                    Screen::Work(session) => match field {
                        DatabaseField::TreeFilter => !session.folded,
                        DatabaseField::RowFilter | DatabaseField::Query => session.folded || !self.narrow(),
                        _ => false,
                    },
                },
            }
    }

    /// The form's inputs take the values the engine starts with. `all` includes the ones no engine changes.
    fn reset_form(&mut self, all: bool) {
        self.wipe_secrets();
        let Page { content: Content::Panel(workspace), inputs, .. } = self else { return };
        for field in DatabaseField::ALL.into_iter().filter(|field| !field.is_secret() && !DatabaseField::WORK.contains(field)) {
            if all || !matches!(field, DatabaseField::Name | DatabaseField::AuthSource) {
                let value = workspace.form.fields().iter().find(|spec| DatabaseField::from(spec.field) == field).map_or("", |spec| spec.value);
                inputs[field as usize].input = InputBox::default();
                inputs[field as usize].input.set_value(value.into());
            }
        }
    }

    /// The form's Connect, with the texts of the inputs.
    fn connect(&mut self) -> Vec<Effect> {
        let Page { content: Content::Panel(workspace), inputs, .. } = self else { return Vec::new() };
        let text = |field: DatabaseField| inputs[field as usize].input.value.as_str();
        workspace.connect(&FormValues {
            name: text(DatabaseField::Name),
            host: text(DatabaseField::Host),
            port: text(DatabaseField::Port),
            database: text(DatabaseField::Database),
            user: text(DatabaseField::User),
            secret: text(DatabaseField::Secret),
            username: text(DatabaseField::UserName),
            password: text(DatabaseField::Password),
            auth_source: text(DatabaseField::AuthSource),
        })
    }

    fn wipe_secrets(&mut self) {
        for field in [DatabaseField::Secret, DatabaseField::Password] {
            let input = self.input_mut(field);
            input.input.wipe();
            // The shaped text keeps the number of characters.
            input.view.reset();
        }
    }

    fn set_visible(&mut self, visible: bool) {
        if self.visible && !visible {
            self.focused.set(false);
            for input in &mut self.inputs {
                input.view.reset();
            }
        }
        self.visible = visible;
    }

    fn narrow(&self) -> bool {
        self.width.get() <= NARROW
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        self.wipe_secrets();
    }
}

#[derive(Default)]
pub struct Pages {
    pages: Vec<Page>,
    next: u32,
    /// The texts of the sessions of a stopped extension host, until their connections are back. In memory only.
    kept: Vec<Kept>,
}

impl Pages {
    pub(super) fn get(&self, id: PageId) -> Option<&Page> {
        self.pages.iter().find(|page| page.id == id)
    }

    pub(super) fn get_mut(&mut self, id: PageId) -> Option<&mut Page> {
        self.pages.iter_mut().find(|page| page.id == id)
    }

    pub(super) fn set_visible(&mut self, id: PageId, visible: bool) {
        if let Some(page) = self.get_mut(id) {
            page.set_visible(visible);
        }
    }

    /// Drops the pages whose panels closed.
    pub(super) fn retain(&mut self, open: impl Fn(PageId) -> bool) {
        self.pages.retain(|page| open(page.id));
    }

    pub(super) fn input_ids(&self) -> impl Iterator<Item = InputId> + use<> {
        let fields = self.pages.iter().flat_map(|page| DatabaseField::ALL.into_iter().filter(|field| page.accepts(*field)).map(|field| InputId::Database(page.id, field)));
        fields.collect::<Vec<_>>().into_iter()
    }
}

/// The colors behind the page's former CSS variables.
#[derive(Clone, Copy)]
pub(super) struct Colors {
    /// Around the cards.
    pub shell: Rgba,
    pub background: Rgba,
    pub foreground: Rgba,
    pub muted: Rgba,
    pub accent: Rgba,
    pub link: Rgba,
    pub icon: Rgba,
    pub line: Rgba,
    pub hover: Rgba,
    pub warning: Rgba,
    /// The outline of buttons and cards, which only High Contrast has.
    pub outline: Rgba,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ButtonLook {
    Plain,
    Secondary,
    Primary,
}

/// A ring outside of a filled button, where a border of the accent color would not show.
fn focus_ring(colors: Colors) -> Vec<BoxShadow> {
    let ring = |color: Rgba, spread: f32| BoxShadow { color: color.into(), offset: point(px(0.), px(0.)), blur_radius: px(0.), spread_radius: px(spread), inset: false };
    vec![ring(colors.accent, 2.), ring(colors.background, 1.)]
}

impl Workbench {
    /// The page of a new panel, which tells the extension it is ready.
    pub(super) fn add_database_page(&mut self, handle: &str, kind: Kind, cx: &mut Context<Self>) -> PageId {
        let id = PageId(self.database_pages.next);
        self.database_pages.next += 1;
        self.database_pages.pages.push(Page::new(id, handle.to_owned(), kind, cx));
        id
    }

    /// `ready`, once for each page, and only while the workspace is trusted.
    pub(super) fn ready_database_pages(&mut self) {
        if self.database_pages.pages.is_empty() || !self.workspace_trust.is_trusted() {
            return;
        }
        let waiting: Vec<PageId> = self.database_pages.pages.iter_mut().filter(|page| !page.ready).map(|page| {
            page.ready = true;
            page.id
        }).collect();
        for id in waiting {
            self.post_database(id, json!({ "type": "ready" }));
        }
    }

    /// The page's `postMessage`: extHostWebviewMessaging.ts's form, JSON text and its ArrayBuffers, of which the page has none.
    pub(super) fn post_database(&self, id: PageId, message: Value) {
        let Some(page) = self.database_pages.get(id).filter(|_| self.workspace_trust.is_trusted()) else { return };
        self.host.send("ExtHostWebviews", "$onMessage", vec![json!(page.handle), json!(message.to_string()), json!([])]);
    }

    /// The extension's `postMessage`, also while the tab is hidden. Whether the page took it.
    pub(super) fn receive_database(&mut self, id: PageId, text: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.workspace_trust.is_trusted() {
            return false;
        }
        let Some(page) = self.database_pages.get(id) else { return false };
        let Ok(message) = serde_json::from_str::<Value>(text) else { return false };
        let text = self.database_editor_text(page);
        let kept = Kept::claim(&mut self.database_pages.kept, &message);
        self.act_in_database_page(id, window, cx, |page| match &mut page.content {
            Content::Panel(workspace) => {
                if let Some(kept) = kept {
                    workspace.resume(kept);
                }
                workspace.receive(&message, &text)
            }
            Content::Tab(tab) => tab.receive(&message),
        });
        true
    }

    /// Runs an action on the page's state and carries out what it answers.
    fn act_in_database_page(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>, action: impl FnOnce(&mut Page) -> Vec<Effect>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let (screen, focused) = (page.content.screen(), page.is_focused());
        let effects = action(page);
        let moved = page.content.screen() != screen;
        for effect in effects {
            self.apply_database_effect(id, effect, window, cx);
        }
        // What had the focus went with its screen.
        if moved && focused && self.database_pages.get(id).is_some_and(|page| !DatabaseField::ALL.into_iter().any(|field| page.accepts(field) && page.input(field).focus.is_focused(window))) {
            self.focus_database_page(id, window, cx);
        }
        cx.notify();
    }

    /// `act_in_database_page` for the state of a panel, with the text of its query editor.
    fn act_in_workspace(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>, action: impl FnOnce(&mut Workspace, &str) -> Vec<Effect>) {
        let Some(page) = self.database_pages.get(id) else { return };
        let text = self.database_editor_text(page);
        self.act_in_database_page(id, window, cx, |page| match &mut page.content {
            Content::Panel(workspace) => action(workspace, &text),
            Content::Tab(_) => Vec::new(),
        });
    }

    fn apply_database_effect(&mut self, id: PageId, effect: Effect, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        match effect {
            Effect::Post(message) => self.post_database(id, message),
            Effect::ResetForm { all } => page.reset_form(all),
            Effect::ClearSecrets => page.wipe_secrets(),
            Effect::FocusField(field) if page.visible => self.focus_database_field(id, field.into(), window, cx),
            Effect::FocusNewConnection => {
                let focus = page.new_focus.clone();
                self.focus_in_database_page(id, focus, window, cx);
            }
            Effect::Announce(text) if page.visible => {
                let notice = matches!(&page.content, Content::Panel(workspace) if workspace.notice.as_deref() == Some(text.as_str()));
                if notice { self.aria_alert(&text) } else { self.aria_status(&text) }
            }
            // A hidden page neither takes the focus nor speaks.
            Effect::FocusField(_) | Effect::Announce(_) => {}
            effect => self.apply_work_effect(id, effect, window, cx),
        }
    }

    /// The menu of `entries`, its right edge at that of `anchor`.
    fn show_database_menu(&mut self, id: PageId, entries: Vec<MenuEntry>, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        self.show_database_menu_at(id, entries, anchor, false, window, cx);
    }

    /// `start` puts the menu's left edge at that of `anchor`.
    fn show_database_menu_at(&mut self, id: PageId, entries: Vec<MenuEntry>, anchor: Bounds<Pixels>, start: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut runs: HashMap<String, ItemRun> = HashMap::new();
        let mut actions = Vec::with_capacity(entries.len());
        for entry in entries {
            let item = format!("_isle.databases.menu.{}", actions.len());
            actions.push(match entry {
                MenuEntry::Separator => MenuAction::Separator,
                MenuEntry::Group(title) => MenuAction::Command { id: item, title: title.into(), enabled: false, checked: false, alt: None },
                MenuEntry::Item { title, action, checked, detail, production } => {
                    let parts = [Some(title.as_ref()), detail, production.then_some("Production")];
                    let title = parts.into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
                    runs.insert(item.clone(), Rc::new(move |workbench, window, cx| {
                        let action = action.clone();
                        workbench.act_in_workspace(id, window, cx, |workspace, text| workspace.pick(action, text));
                    }));
                    MenuAction::Command { id: item, title, enabled: true, checked: checked == Some(true), alt: None }
                }
            });
        }
        match start {
            true => self.show_context_menu_actions(actions, &Default::default(), anchor, Vec::new(), window, cx),
            false => self.show_dropdown_menu_actions(actions, &Default::default(), anchor, Vec::new(), window, cx),
        }
        if let Some(menu) = &mut self.context_menu {
            menu.item_runs = runs;
        }
    }

    /// The page of the panel that shows over `editor`.
    pub(super) fn database_page_of(&self, editor: &OpenEditor) -> Option<PageId> {
        if self.database_pages.pages.is_empty() {
            return None;
        }
        self.webview_panels.panels.iter().find(|panel| panel.shows(editor))?.database
    }

    pub(super) fn focus_database_page(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id) else { return };
        self.focus_in_database_page(id, page.focus.clone(), window, cx);
    }

    /// Focuses an element of the page in the window that shows it.
    pub(super) fn focus_in_database_page(&mut self, id: PageId, focus: FocusHandle, window: &mut Window, cx: &mut Context<Self>) {
        // A project behind another tab keeps its hands off the window's focus.
        if !Self::owns_window_focus(window, cx) {
            return;
        }
        let Some(page) = self.database_pages.get(id) else { return };
        let group = self.webview_editor_group(&page.handle).map(|(group, _)| group);
        match group.and_then(|group| self.group_window(group)).filter(|target| *target != window.window_handle()) {
            None => window.focus(&focus, cx),
            Some(target) => cx.defer(move |cx| {
                let _ = target.update(cx, |_, window, cx| {
                    window.activate_window();
                    window.focus(&focus, cx);
                });
            }),
        }
    }

    pub(super) fn focus_database_field(&mut self, id: PageId, field: DatabaseField, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id) else { return };
        self.focus_in_database_page(id, page.input(field).focus.clone(), window, cx);
    }

    /// Trust is gone: the pages forget what they showed, and ask again if it comes back.
    pub(super) fn revoke_database_trust(&mut self) {
        self.database_pages.kept.clear();
        for page in &mut self.database_pages.pages {
            page.wipe_secrets();
            page.content = Content::new(page.kind);
            page.ready = false;
        }
    }

    /// The host that answers the pages is gone, and a new one does not know their panels. What was typed waits for the
    /// connections to come back.
    pub(super) fn close_database_pages(&mut self, cx: &mut Context<Self>) {
        if self.database_pages.pages.is_empty() {
            return;
        }
        for index in 0..self.database_pages.pages.len() {
            let text = self.database_editor_text(&self.database_pages.pages[index]);
            if let Content::Panel(workspace) = &mut self.database_pages.pages[index].content {
                let kept = workspace.keep(&text);
                self.database_pages.kept.extend(kept);
            }
        }
        let handles: Vec<String> = self.database_pages.pages.iter().map(|page| page.handle.clone()).collect();
        for handle in handles {
            if let Some((group, index)) = self.webview_editor_group(&handle) {
                self.with_group(group, |workbench| workbench.editors.close(index));
                self.close_group_if_empty(group);
            }
        }
        self.editors_changed(cx);
    }

    pub(super) fn stale_database_input(&self, id: InputId) -> bool {
        matches!(id, InputId::Database(page, field) if !self.workspace_trust.is_trusted() || self.database_pages.get(page).is_none_or(|page| !page.accepts(field)))
    }

    pub(super) fn edit_database_input(&mut self, id: PageId, field: DatabaseField, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        if field == DatabaseField::Query {
            return self.edit_database_query(id, edit, cx);
        }
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let input = &mut page.input_mut(field).input;
        let before = DatabaseField::WORK.contains(&field).then(|| input.value.clone());
        edit(input);
        if before.is_some_and(|before| before != input.value) {
            match field {
                DatabaseField::TreeFilter => self.filter_database_objects(id),
                _ => self.filter_database_rows(id, cx),
            }
            return cx.notify();
        }
        if field == DatabaseField::Port && !input.value.bytes().all(|byte| byte.is_ascii_digit()) {
            input.set_value(input.value.chars().filter(char::is_ascii_digit).collect());
        }
        cx.notify();
    }

    /// Tab, and Enter in the form, before the input's own keys.
    pub(super) fn database_input_key(&mut self, id: PageId, field: DatabaseField, keystroke: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let modifiers = keystroke.modifiers;
        if modifiers.control || modifiers.alt || modifiers.platform {
            return false;
        }
        match keystroke.key.as_str() {
            "down" if field == DatabaseField::TreeFilter => {
                self.focus_database_explorer(id, window, cx);
                true
            }
            "tab" => self.move_tab_focus(modifiers.shift, window, cx),
            "enter" if !modifiers.shift && !DatabaseField::WORK.contains(&field) => {
                self.act_in_database_page(id, window, cx, Page::connect);
                true
            }
            _ => false,
        }
    }

    pub(super) fn database_colors(&self) -> Colors {
        let high_contrast = self.theme.kind.is_high_contrast();
        let (background, foreground) = (self.color("editor.background"), self.color("foreground"));
        let outline = self.color("contrastBorder");
        Colors {
            shell: if self.islands_design() && !high_contrast { self.shell_background(true) } else { background },
            background,
            foreground,
            muted: self.foreground_or("descriptionForeground"),
            accent: self.color("focusBorder"),
            link: self.foreground_or("textLink.foreground"),
            icon: self.foreground_or("icon.foreground"),
            line: self.theme.color("contrastBorder").unwrap_or(Rgba { a: foreground.a * 0.14, ..foreground }),
            hover: self.theme.color("list.hoverBackground").unwrap_or_else(|| color_mix(foreground, 0.05, background)),
            warning: self.foreground_or("editorWarning.foreground"),
            outline,
        }
    }

    /// A text button. The caller adds `on_click` when `enabled`; a disabled one keeps the focus it had.
    pub(super) fn database_button(&self, id: &'static str, label: impl Into<SharedString>, look: ButtonLook, enabled: bool, colors: Colors) -> Stateful<Div> {
        let label = label.into();
        let hover = match look {
            ButtonLook::Primary => self.color("button.hoverBackground"),
            _ => self.theme.color("toolbar.hoverBackground").unwrap_or(colors.hover),
        };
        let border = |key: &str, unset: Rgba| self.theme.color("contrastBorder").or(self.theme.color(key)).unwrap_or(unset);
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::Button)
            .aria_label(label.clone())
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_none()
            .h(px(26.))
            .px(px(self.button_padding(if look == ButtonLook::Primary { 12. } else { 8. }, 28.)))
            .flex()
            .items_center()
            .whitespace_nowrap()
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .map(|button| match look {
                ButtonLook::Plain => button.border_color(colors.outline),
                ButtonLook::Secondary => button
                    .border_color(border("button.secondaryBorder", colors.line))
                    .bg(self.color("button.secondaryBackground"))
                    .text_color(self.foreground_or("button.secondaryForeground")),
                ButtonLook::Primary => button
                    .border_color(border("button.border", colors.outline))
                    .bg(self.color("button.background"))
                    .text_color(self.foreground_or("button.foreground"))
                    .font_weight(FontWeight::SEMIBOLD),
            })
            .map(|button| match enabled {
                true => button.cursor_pointer().hover(move |button| button.bg(hover)),
                false => button.opacity(0.5),
            })
            .focus_visible(move |button| if look == ButtonLook::Primary { button.shadow(focus_ring(colors)) } else { button.border_color(colors.accent) })
            .child(label)
    }

    /// A labeled check box; the caller adds `on_click` when `enabled`.
    pub(super) fn database_check(&self, id: &'static str, label: &'static str, checked: bool, enabled: bool, colors: Colors) -> Stateful<Div> {
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::CheckBox)
            .aria_label(label)
            .aria_toggled(if checked { gpui::Toggled::True } else { gpui::Toggled::False })
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_none()
            .flex()
            .items_center()
            .gap(px(8.))
            .pr(px(4.))
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(px(self.ui_radius(4.)))
            .map(|check| if enabled { check.cursor_pointer() } else { check.opacity(0.5) })
            .focus_visible(move |check| check.border_color(colors.accent))
            .child(self.checkbox(checked, false))
            .child(label)
    }

    /// Tab, a press and a window of its own all give the focus, so the caret's blink follows the frame.
    fn follow_database_caret(&self, page: &Page, field: DatabaseField, focused: bool, window: &mut Window, cx: &mut Context<Self>) {
        let (id, page_id) = (InputId::Database(page.id, field), page.id);
        if focused == page.input(field).view.blinks() {
            return;
        }
        cx.defer_in(window, move |workbench, window, cx| {
            let Some(page) = workbench.database_pages.get(page_id) else { return };
            match page.input(field).focus.is_focused(window) {
                true if !page.input(field).view.blinks() => workbench.blink_caret(id, window, cx),
                true => {}
                false => workbench.input_view_mut(id).stop_blink(),
            }
        });
    }

    /// The box of a text input. A password has the role of one and no value for a screen reader.
    pub(super) fn database_input(&self, page: &Page, field: DatabaseField, label: &'static str, placeholder: &'static str, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = InputId::Database(page.id, field);
        let shown = page.input(field);
        let enabled = page.accepts(field);
        let focused = enabled && shown.focus.is_focused(window);
        self.follow_database_caret(page, field, focused, window, cx);
        let border = self.theme.color("input.border").filter(|color| color.a > 0.).unwrap_or(colors.line);
        let look = InputLook { password: field.is_secret(), placeholder: (!placeholder.is_empty()).then(|| placeholder.to_owned()), focused };
        div()
            .id(field.selector())
            .debug_selector(move || field.selector().into())
            .role(if field.is_secret() { Role::PasswordInput } else { Role::TextInput })
            .aria_label(label)
            .aria_disabled(!enabled)
            .h(px(28.))
            .px(px(8.))
            .flex()
            .items_center()
            .rounded(px(if self.islands_layout() { 8. } else { 4. }))
            .border_1()
            .border_color(if focused { colors.accent } else { border })
            .bg(self.color("input.background"))
            .when(!enabled, |input| input.opacity(0.5))
            .child(div().flex_1().min_w_0().h(px(20.)).flex().overflow_hidden().child(self.input_text(id, look, cx)))
    }

    /// A label over its input; a press on the label focuses the input.
    #[allow(clippy::too_many_arguments, reason = "the field's texts, and what drawing needs")]
    pub(super) fn database_labeled_input(&self, page: &Page, field: DatabaseField, label: &'static str, placeholder: &'static str, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = page.id;
        div()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(div().truncate().child(label).on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _: &MouseDownEvent, window, cx| {
                window.prevent_default();
                workbench.focus_database_field(id, field, window, cx);
            })))
            .child(self.database_input(page, field, label, placeholder, colors, window, cx))
    }

    fn database_notice(&self, text: &str, window: &Window, colors: Colors) -> impl IntoElement {
        div()
            .id("database-notice")
            .debug_selector(|| "database-notice".into())
            .role(Role::Alert)
            .aria_label(text.to_owned())
            .flex_none()
            .w_full()
            // A long text scrolls, so that it cannot push the form out.
            .max_h(window.viewport_size().height * 0.4)
            .overflow_y_scroll()
            .px(px(12.))
            .py(px(8.))
            .border_1()
            .border_color(self.theme.color("inputValidation.errorBorder").unwrap_or(colors.line))
            .bg(self.theme.color("inputValidation.errorBackground").unwrap_or(colors.background))
            .text_color(self.foreground_or("inputValidation.errorForeground"))
            .child(div().whitespace_normal().child(text.to_owned()))
    }

    /// The body of the page's tab.
    pub(super) fn database_page_body(&self, id: PageId, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(page) = self.database_pages.get(id).filter(|_| self.workspace_trust.is_trusted()) else {
            return div().flex_1().min_h_0().into_any_element();
        };
        // The dispatch tree is of the last frame, which lacks an input that got the focus as it was made.
        page.focused.set(page.focus.contains_focused(window, cx) || page.inputs.iter().any(|input| input.focus.is_focused(window)));
        let colors = self.database_colors();
        let (content, notice) = match &page.content {
            Content::Tab(tab) => (self.object_tab_body(page, tab, colors, window, cx), None),
            Content::Panel(workspace) => {
                let content = match workspace.screen() {
                    Screen::Starting => div().into_any_element(),
                    Screen::Home => self.database_home(page, workspace, colors, window, cx),
                    Screen::Work(session) => self.work_body(page, workspace, session, colors, window, cx),
                };
                (content, workspace.notice.as_deref())
            }
        };
        let (width, narrow) = (page.width.clone(), page.narrow());
        div()
            .id(("database-page", id.0 as usize))
            .debug_selector(|| "database-page".into())
            .role(Role::Group)
            .aria_label("Databases")
            .track_focus(&page.focus)
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .bg(colors.shell)
            .text_color(colors.foreground)
            .text_size(px(13.))
            .line_height(px(18.))
            .child(
                canvas(
                    move |bounds, window, cx| {
                        width.set(f32::from(bounds.size.width));
                        if (width.get() <= NARROW) != narrow {
                            super::part_view::redraw_after_frame(window, cx);
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            .children(notice.map(|text| self.database_notice(text, window, colors)))
            .child(div().flex_1().min_h_0().min_w_0().flex().flex_col().child(content))
            .into_any_element()
    }
}
