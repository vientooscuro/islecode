//! The pages of the Databases extension, drawn by GPUI. The extension's webview panel owns the tab (`webview_panels.rs`)
//! and talks to the page in the JSON messages the HTML page had. No webview is made for it.

mod home;
mod object_tab;
#[cfg(test)]
mod tests;
mod work;

use std::cell::Cell;
use std::rc::Rc;

use gpui::{AnyElement, App, BoxShadow, Context, Div, FocusHandle, FontWeight, MouseButton, MouseDownEvent, Rgba, Role, SharedString, Stateful, Window, canvas, div, point, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::dialog_view::ShownInput;
use super::input_box_view::{InputId, InputLook, InputView};
use crate::editor::OpenEditor;
use crate::input_box::InputBox;
use crate::theme::color_mix;
use home::Home;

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
}

impl DatabaseField {
    const ALL: [Self; 11] = [Self::Name, Self::Host, Self::Port, Self::Database, Self::User, Self::AuthSource, Self::Secret, Self::UserName, Self::Password, Self::TreeFilter, Self::RowFilter];
    const FILTERS: [Self; 2] = [Self::TreeFilter, Self::RowFilter];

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
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Screen {
    /// The extension has not answered `ready` yet.
    Blank,
    Home,
    Work,
}

/// The state of one panel of the extension. No `Debug`: it holds the typed secrets.
pub(super) struct Page {
    id: PageId,
    handle: String,
    kind: Kind,
    screen: Screen,
    /// Focused when the page is, and the parent of everything focusable in it.
    focus: FocusHandle,
    /// Whether the focus was in the page as it drew last (webviewElement.ts `_focused`).
    focused: Cell<bool>,
    /// Its tab is the active one of its group.
    visible: bool,
    ready: bool,
    /// A request waits for the extension's answer.
    busy: bool,
    notice: Option<SharedString>,
    inputs: [ShownInput; DatabaseField::ALL.len()],
    home: Home,
    /// Measured by the last frame.
    width: Rc<Cell<f32>>,
}

impl Page {
    fn new(id: PageId, handle: String, kind: Kind, extension: &str, cx: &mut App) -> Self {
        Page {
            id,
            handle,
            kind,
            screen: Screen::Blank,
            focus: cx.focus_handle(),
            focused: Cell::new(false),
            visible: true,
            ready: false,
            busy: false,
            notice: None,
            inputs: DatabaseField::ALL.map(|field| ShownInput {
                input: if field.is_secret() { InputBox::secret() } else { InputBox::default() },
                view: InputView::default(),
                focus: cx.focus_handle().tab_stop(true),
            }),
            home: Home::new(extension, cx),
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

    fn text(&self, field: DatabaseField) -> &str {
        &self.input(field).input.value
    }

    /// Whether the field is on the screen and takes text now.
    fn accepts(&self, field: DatabaseField) -> bool {
        self.visible
            && match self.screen {
                Screen::Blank => false,
                Screen::Home => !self.busy && self.home.shows(field),
                Screen::Work => DatabaseField::FILTERS.contains(&field),
            }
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
    pub(super) fn add_database_page(&mut self, handle: &str, kind: Kind, extension: &str, cx: &mut Context<Self>) -> PageId {
        let id = PageId(self.database_pages.next);
        self.database_pages.next += 1;
        self.database_pages.pages.push(Page::new(id, handle.to_owned(), kind, extension, cx));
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

    /// `post_database` of a message the extension answers: the page is busy until then. Nothing while it already is.
    pub(super) fn request_database(&mut self, id: PageId, message: Value, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(page) = self.database_pages.get_mut(id).filter(|page| !page.busy) else { return };
        page.notice = None;
        page.busy = true;
        self.post_database(id, message);
        cx.notify();
    }

    pub(super) fn set_database_notice(&mut self, id: PageId, text: &str, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        page.notice = (!text.is_empty()).then(|| text.to_owned().into());
        if !text.is_empty() && page.visible {
            self.aria_alert(text);
        }
        cx.notify();
    }

    /// The extension's `postMessage`, also while the tab is hidden. Whether the page took it.
    pub(super) fn receive_database(&mut self, id: PageId, text: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.workspace_trust.is_trusted() {
            return false;
        }
        let Some(page) = self.database_pages.get(id) else { return false };
        let Ok(message) = serde_json::from_str::<Value>(text) else { return false };
        let (screen, focused) = (page.screen, page.is_focused());
        match page.kind {
            Kind::Panel => self.receive_panel(id, &message, window, cx),
            Kind::Tab => self.receive_object_tab(id, &message, window, cx),
        }
        // What had the focus went with its screen.
        if focused && self.database_pages.get(id).is_some_and(|page| page.screen != screen && !page.inputs.iter().any(|input| input.focus.is_focused(window))) {
            self.focus_database_page(id, window, cx);
        }
        cx.notify();
        true
    }

    fn receive_panel(&mut self, id: PageId, message: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let kind = message["type"].as_str().unwrap_or_default();
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let at_home = page.screen != Screen::Work;
        if matches!(kind, "setup" | "home") {
            page.home.set_up(message);
        }
        if matches!(kind, "sessions" | "home" | "catalog") {
            page.home.set_roster(message);
        }
        let text = |key: &str| message[key].as_str().unwrap_or_default();
        match kind {
            "setup" => {}
            "sessions" => {
                if !text("notice").is_empty() {
                    self.set_database_notice(id, text("notice"), cx);
                }
                // The switcher of the workspace lists them too.
                self.receive_work(id, message, window, cx);
            }
            "connectError" => {
                page.busy &= !at_home;
                self.set_database_notice(id, text("error"), cx);
                self.receive_work(id, message, window, cx);
            }
            "catalog" if message["show"] == true => {
                page.screen = Screen::Work;
                page.busy = message["busy"] == true;
                page.notice = None;
                page.wipe_secrets();
                self.receive_work(id, message, window, cx);
            }
            "home" => {
                page.busy = false;
                self.receive_work(id, message, window, cx);
                self.set_database_notice(id, text("error"), cx);
                self.show_database_home(id, message, window, cx);
            }
            // Without a session they are about the form, or a connect from a saved row.
            "error" | "cancelled" | "opening" if at_home && message["session"].is_null() => {
                page.busy = kind == "opening";
                self.set_database_notice(id, text("error"), cx);
            }
            _ => self.receive_work(id, message, window, cx),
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
        for page in &mut self.database_pages.pages {
            page.wipe_secrets();
            page.screen = Screen::Blank;
            (page.ready, page.busy, page.notice) = (false, false, None);
            page.home.clear();
        }
    }

    /// The host that answers the pages is gone, and a new one does not know their panels.
    pub(super) fn close_database_pages(&mut self, cx: &mut Context<Self>) {
        if self.database_pages.pages.is_empty() {
            return;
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
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let input = &mut page.input_mut(field).input;
        edit(input);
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
            "tab" => self.move_tab_focus(modifiers.shift, window, cx),
            "enter" if !modifiers.shift && !DatabaseField::FILTERS.contains(&field) => {
                self.connect_database(id, window, cx);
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

    /// The box of a text input. A password has the role of one and no value for a screen reader.
    pub(super) fn database_input(&self, page: &Page, field: DatabaseField, label: &'static str, placeholder: &'static str, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, page_id) = (InputId::Database(page.id, field), page.id);
        let shown = page.input(field);
        let enabled = page.accepts(field);
        let focused = enabled && shown.focus.is_focused(window);
        // Tab, a press and a window of its own all give the focus, so the caret's blink follows the frame.
        if focused != shown.view.blinks() {
            cx.defer_in(window, move |workbench, window, cx| {
                let Some(page) = workbench.database_pages.get(page_id) else { return };
                match page.input(field).focus.is_focused(window) {
                    true if !page.input(field).view.blinks() => workbench.blink_caret(id, window, cx),
                    true => {}
                    false => workbench.input_view_mut(id).stop_blink(),
                }
            });
        }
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

    fn database_notice(&self, text: &SharedString, window: &Window, colors: Colors) -> impl IntoElement {
        div()
            .id("database-notice")
            .debug_selector(|| "database-notice".into())
            .role(Role::Alert)
            .aria_label(text.clone())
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
            .child(div().whitespace_normal().child(text.clone()))
    }

    /// The body of the page's tab.
    pub(super) fn database_page_body(&self, id: PageId, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(page) = self.database_pages.get(id).filter(|_| self.workspace_trust.is_trusted()) else {
            return div().flex_1().min_h_0().into_any_element();
        };
        // The dispatch tree is of the last frame, which lacks an input that got the focus as it was made.
        page.focused.set(page.focus.contains_focused(window, cx) || page.inputs.iter().any(|input| input.focus.is_focused(window)));
        let colors = self.database_colors();
        let content = match (page.kind, page.screen) {
            (Kind::Tab, _) => self.object_tab_body(page, colors, window, cx),
            (Kind::Panel, Screen::Blank) => div().into_any_element(),
            (Kind::Panel, Screen::Home) => self.database_home(page, colors, window, cx),
            (Kind::Panel, Screen::Work) => self.work_body(page, colors, window, cx),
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
            .children(page.notice.as_ref().map(|text| self.database_notice(text, window, colors)))
            .child(div().flex_1().min_h_0().min_w_0().flex().flex_col().child(content))
            .into_any_element()
    }
}
