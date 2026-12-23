//! The Settings editor in the Islands design, laid out after IntelliJ IDEA's settings dialog: the search over the
//! category tree in one card, the page of the selected category under its breadcrumb in the other. It draws the state of
//! the classic editor and shares its commands, focus handles and controls.

use gpui::{
    AnyElement, Context, Div, FontWeight, ListOffset, MouseButton, MouseDownEvent, Rgba, SharedString, Stateful, Window, deferred, div, list, prelude::*, px,
};
use serde_json::json;

use super::super::Workbench;
use super::super::hover::{HoverContent, HoverOptions};
use super::super::input_box_view::{InputId, InputLook};
use super::super::islands::{CELL_RADIUS, TREE_ROW_HEIGHT, TREE_ROW_INSET};
use super::super::layout::{Grid, ISLANDS_GAP};
use super::super::list_scroll::ListId;
use super::popup::FIELD_WIDTH;
use super::{EDITOR_MIN_WIDTH, SettingsEditor, is_list_control, transparent};
use crate::default_settings::Setting;
use crate::input_box::InputBox;
use crate::settings_editor::islands::{Page, setting_title};
use crate::settings_editor::{self as model, Inspection, Row, ValueType, inspect_setting, matches_language_overridable, setting_key_to_display_format, value_type};
use config::configuration::Configuration;
use config::service::Target;

pub(super) const TOC_WIDTH: f32 = 240.;
const NARROW_TOC_SHARE: f32 = 0.34;
const TOC_INDENT: f32 = 14.;
const SEARCH_HEIGHT: f32 = 28.;
const PAGE_HEADER_HEIGHT: f32 = 48.;
/// The text of the page starts here, under the breadcrumb.
pub(super) const PAGE_INSET: f32 = 24.;
/// The space inside a row's focus frame, which starts left of the text.
const ROW_INSET: f32 = 12.;
const TITLE_WIDTH: f32 = 220.;
const TITLE_GAP: f32 = 20.;
/// The narrowest page with the titles beside the controls.
const COLUMNS_MIN_WIDTH: f32 = 2. * PAGE_INSET + TITLE_WIDTH + TITLE_GAP + FIELD_WIDTH;
/// The titles of a page with a sample, which leaves the form less room.
const FORM_TITLE_WIDTH: f32 = 150.;
const FORM_WIDTH: f32 = 430.;
/// The narrowest page with the sample beside the form.
const SAMPLE_MIN_WIDTH: f32 = 700.;
const TEXT_MAX_WIDTH: f32 = 720.;
const HISTORY_LIMIT: usize = 50;

/// The shown pages, oldest first, with the current one.
#[derive(Default)]
pub(super) struct PageHistory {
    pages: Vec<String>,
    current: usize,
}

impl PageHistory {
    fn page(&self) -> Option<&str> {
        self.pages.get(self.current).map(String::as_str)
    }

    /// A page other than the current one drops the pages Back left behind.
    pub(super) fn visit(&mut self, page: Option<&str>) {
        let Some(page) = page.filter(|page| self.page() != Some(page)) else { return };
        self.pages.truncate(self.current + 1);
        self.pages.push(page.to_string());
        if self.pages.len() > HISTORY_LIMIT {
            self.pages.remove(0);
        }
        self.current = self.pages.len() - 1;
    }

    fn step(&self, back: bool) -> Option<usize> {
        if back { self.current.checked_sub(1) } else { Some(self.current + 1).filter(|&next| next < self.pages.len()) }
    }
}

/// How a page lays its rows out.
#[derive(Clone, Copy)]
struct RowLook {
    /// The keyboard shows the focused row.
    framed: bool,
    /// The titles stand beside the controls.
    columns: bool,
    /// The form of a page with a sample: descriptions wait behind a help icon.
    form: bool,
}

/// A language page shows the value a file of the language gets: without a `[language]` block, the one of the scope.
pub(super) fn inherit_base_value(configuration: &Configuration, setting: &Setting, inspection: &mut Inspection, target: Target, folder: Option<&std::path::Path>, language: &str) {
    if !matches_language_overridable(setting) {
        return;
    }
    inspection.overridden_scopes.clear();
    let language_default = inspection.overridden_default_languages.iter().any(|id| id == language);
    inspection.overridden_default_languages.clear();
    if inspection.is_configured || inspection.has_policy_value || language_default {
        return;
    }
    let base = inspect_setting(configuration, &setting.key, target, folder, None);
    if base.is_configured {
        inspection.value = base.value;
    }
}

impl SettingsEditor {
    /// What the shown category is; a search shows plain settings.
    pub(super) fn page(&self) -> Page {
        let browsing = self.search.value.trim().is_empty();
        self.category.as_ref().filter(|_| browsing).and_then(|page| model::find_group(&self.model.root, page)).map_or(Page::Settings, |group| group.page)
    }

    pub(super) fn page_language(&self) -> Option<&'static str> {
        if let Page::CodeStyle(language) = self.page() { language } else { None }
    }

    /// The page shown before the search, else the first one, with its ancestors expanded.
    pub(super) fn return_to_page(&mut self) {
        let page = self.pages.page().filter(|page| model::find_group(&self.model.root, page).is_some()).map(str::to_string);
        // A category without settings of its own only leads to others.
        let landing = || {
            let mut group = self.model.root.children.first()?;
            while group.settings.is_empty() && group.children.iter().all(|child| !child.section) {
                group = group.children.first()?;
            }
            Some(group.id.clone())
        };
        self.category = page.or_else(landing);
        if let Some(page) = &self.category {
            self.expanded.extend(model::group_path(&self.model, page));
        }
    }
}

impl Workbench {
    /// The laid-out design, which rows read without locking the settings.
    pub(super) fn islands_rows(&self) -> bool {
        self.part_grid.grid.as_ref().is_some_and(Grid::is_islands)
    }

    /// The two cards on the shell of the modal part; in a group of the editor area, itself a card, two plain columns.
    pub(super) fn islands_settings_pane(&mut self, width: f32, height: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let cards = self.modal_shows(super::super::modal_editor_group::SETTINGS_EDITOR_PATH);
        let gap = if cards { ISLANDS_GAP } else { 0. };
        let body_width = width - 2. * gap;
        // Only the categories lead to the other pages, so a narrow editor shrinks them where the classic one hides them.
        let narrow = body_width < TOC_WIDTH + EDITOR_MIN_WIDTH;
        let toc_width = if narrow { (body_width * NARROW_TOC_SHARE).round() } else { self.layout_settings_split(body_width) };
        let card = |workbench: &Self, background: &str, content: Div| match cards {
            true => workbench.island_card(background).child(content).child(workbench.island_bottom_corners(window)),
            false => div().flex_1().min_w_0().flex().flex_col().bg(workbench.color(background)).child(content),
        };
        let column = || div().flex_1().min_h_0().flex().flex_col();
        let search = div().flex_none().p(px(TREE_ROW_INSET)).child(self.islands_settings_search(window, cx));
        let page = column().child(self.settings_page_header(cx)).child(self.settings_page(body_width - toc_width, window, cx));
        let toc = card(self, "sideBar.background", column().child(search).child(self.islands_settings_toc(window, cx)));
        let toc = if cards { toc } else { toc.border_r_1().border_color(self.settings_divider()) };
        let dragging = self.settings_editor.split.as_ref().is_some_and(|split| split.dragged_sash().is_some());
        let body = div()
            .relative()
            .flex_1()
            .min_h_0()
            .flex()
            .child(div().w(px(toc_width)).flex_none().flex().pr(px(gap)).child(toc))
            .child(card(self, "editor.background", page))
            .when(!narrow, |body| body.child(self.settings_sash(toc_width - gap / 2., cx)))
            .when(!narrow && dragging, |body| body.child(self.settings_sash_drag(cx)));
        div()
            .w(px(width))
            .h(px(height))
            .px(px(gap))
            .pb(px(gap))
            .flex()
            .flex_col()
            .text_size(px(13.))
            .line_height(px(13. * 1.4))
            .text_color(self.color("foreground"))
            .child(body)
            .into_any_element()
    }

    /// A hairline that shows on every theme's card.
    pub(super) fn settings_divider(&self) -> Rgba {
        self.theme.color("contrastBorder").unwrap_or_else(|| Rgba { a: 0.14, ..self.color("foreground") })
    }

    fn islands_settings_search(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let editor = &self.settings_editor;
        let focused = editor.search_focus.is_focused(window);
        let border = self.field_border(focused, None, self.theme.color("settings.textInputBorder").unwrap_or(transparent()));
        let foreground = self.foreground_or("icon.foreground");
        let button = |id: &'static str, icon: &str, title: &'static str| {
            self.icon(icon, 22., 16., foreground)
                .id(id)
                .debug_selector(move || id.into())
                .flex_none()
                .rounded(px(self.ui_radius(4.)))
                .cursor_pointer()
                .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                .child(self.action_hover(title, id, HoverOptions::mouse()))
        };
        let clear = button("settings.action.clearSearchResults", "close", "Clear Settings Search Input").on_click(cx.listener(|workbench, _, window, cx| {
            workbench.set_settings_search(String::new(), window, cx);
            workbench.focus_settings_search(false, window, cx);
        }));
        let filter = button("settings.action.suggestFilters", "filter", "Filter Settings").on_mouse_down(MouseButton::Left, cx.listener(|workbench, event: &MouseDownEvent, window, cx| {
            cx.stop_propagation();
            workbench.show_settings_filter_menu(gpui::Bounds { origin: event.position, size: gpui::Size::default() }, window, cx);
        }));
        let placeholder = crate::nls::localize_key(Some("vs/workbench/contrib/preferences/browser/settingsEditor2#SearchSettings.AriaLabel"), "Search settings").into_owned();
        div()
            .debug_selector(|| "settings-search".into())
            .relative()
            .h(px(SEARCH_HEIGHT))
            .pl(px(7.))
            .pr(px(2.))
            .flex()
            .items_center()
            .rounded(px(CELL_RADIUS))
            .bg(self.field_fill(focused))
            .border_1()
            .border_color(border)
            .child(self.icon("search", 16., 14., foreground).flex_none().mr(px(6.)))
            .child(div().flex_1().min_w_0().h(px(20.)).flex().overflow_hidden().child(self.input_text(InputId::SettingsSearch, InputLook { password: false, placeholder: Some(placeholder), focused }, cx)))
            .when(!editor.search.value.is_empty(), |search| search.child(clear))
            .child(filter)
            // The suggestions are wider than the card: drawn last, they leave its clip.
            .children(self.settings_suggest_widget(0., 0., window, cx).map(|suggest| div().absolute().left(px(29.)).top(px(SEARCH_HEIGHT - 2.)).child(deferred(suggest).with_priority(2))))
    }

    fn islands_settings_toc(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let focused = self.settings_editor.toc_focus.is_focused(window);
        let rows = list(self.settings_editor.toc_list.clone(), cx.processor(move |workbench: &mut Workbench, index: usize, _, cx| workbench.islands_toc_row(index, focused, cx))).size_full();
        div().id("settings-toc").flex_1().min_h_0().pb(px(8.)).track_focus(&self.settings_editor.toc_focus).child(rows)
    }

    /// A row as the Project tree's, the top level in semibold. The twistie alone collapses a group.
    fn islands_toc_row(&mut self, index: usize, list_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        let row = editor.toc[index].clone();
        let selected = editor.category.as_deref() == Some(row.id.as_str());
        let expanded = editor.expanded.contains(&row.id);
        let count = editor.results.is_some().then_some(row.count);
        let (background, foreground) = match list_focused {
            true => ("list.activeSelectionBackground", "list.activeSelectionForeground"),
            false => ("list.inactiveSelectionBackground", "list.inactiveSelectionForeground"),
        };
        let outline = self.theme.color("list.focusOutline").filter(|_| list_focused && editor.toc_focused == Some(index) && self.theme.kind.is_high_contrast());
        let foreground = if selected { self.foreground_or(foreground) } else { self.foreground_or("sideBar.foreground") };
        let icon = match row.icon {
            model::Icon::None => None,
            model::Icon::Codicon(icon) => Some(self.tree_icon(icon, 16., foreground, selected.then(|| self.color(background)))),
            model::Icon::Language(language) => Some(self.language_glyph(language, 16., foreground, foreground, selected.then(|| self.color(background)))),
        };
        let (id, toggled) = (row.id.clone(), row.id.clone());
        let chevron = if expanded { "chevron-down" } else { "chevron-right" };
        let twistie = div().id(("settings-toc-twistie", index)).size(px(16.)).flex_none().mr(px(4.)).when(row.has_children, |twistie| {
            twistie.child(self.icon(chevron, 16., 14., self.foreground_or("icon.foreground"))).on_click(cx.listener(move |workbench, _, _, cx| {
                cx.stop_propagation();
                let expanded = &mut workbench.settings_editor.expanded;
                if !expanded.remove(&toggled) {
                    expanded.insert(toggled.clone());
                }
                workbench.render_settings(cx);
            }))
        });
        let selector = format!("settings-toc-{}", row.id);
        let entry = div()
            .id(("settings-toc-row", index))
            .debug_selector(move || selector)
            .relative()
            .h(px(TREE_ROW_HEIGHT))
            .mx(px(TREE_ROW_INSET))
            .pl(px(4. + TOC_INDENT * (row.level - 1) as f32))
            .pr(px(8.))
            .flex()
            .items_center()
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .text_color(foreground)
            .when(row.level == 1, |entry| entry.font_weight(FontWeight::SEMIBOLD))
            .map(|entry| if selected { entry.bg(self.color(background)) } else { entry.hover(|entry| entry.bg(self.color("list.hoverBackground"))) })
            .when_some(outline, |entry, color| entry.border_1().border_color(color))
            .child(twistie)
            .children(icon.map(|icon| div().size(px(16.)).flex_none().mr(px(6.)).flex().items_center().justify_center().child(icon)))
            .child(div().flex_1().min_w_0().truncate().child(row.label.clone()))
            .when_some(count, |entry, count| entry.child(div().ml(px(6.)).font_weight(FontWeight::NORMAL).text_size(px(11.)).text_color(self.color("descriptionForeground")).child(count.to_string())))
            .on_click(cx.listener(move |workbench, _, window, cx| workbench.open_toc_group(&id, window, cx)));
        // The list measures its rows without their margins.
        div().w_full().child(entry).into_any_element()
    }

    /// The breadcrumb of the page or the count of the search, Back and Forward, and the scopes.
    fn settings_page_header(&self, cx: &mut Context<Self>) -> Div {
        let editor = &self.settings_editor;
        let dimmed = self.color("descriptionForeground");
        let mut crumbs = div().flex_1().min_w_0().flex().items_center().overflow_hidden().whitespace_nowrap().font_weight(FontWeight::SEMIBOLD);
        if let Some(page) = &editor.category {
            for (position, ancestor) in model::group_path(&editor.model, page).into_iter().enumerate() {
                let Some(group) = model::find_group(&editor.model.root, &ancestor) else { continue };
                let hover = self.color("textLink.foreground");
                crumbs = crumbs
                    .child(
                        div()
                            .id(("settings-crumb", position))
                            .debug_selector(move || format!("settings-crumb-{position}"))
                            .flex_none()
                            .cursor_pointer()
                            .hover(move |crumb| crumb.text_color(hover))
                            .child(group.label.clone())
                            .on_click(cx.listener(move |workbench, _, window, cx| workbench.open_toc_group(&ancestor, window, cx))),
                    )
                    .child(self.icon("chevron-right", 20., 12., dimmed).flex_none());
            }
            if let Some(group) = model::find_group(&editor.model.root, page) {
                crumbs = crumbs.child(div().debug_selector(|| "settings-page-title".into()).min_w_0().truncate().child(group.label.clone()));
            }
        }
        if let Some(results) = &editor.results {
            let count = match results.len() {
                0 => crate::nls::localize_key(Some("vs/workbench/contrib/preferences/browser/settingsEditor2#noResults"), "No Settings Found").into_owned(),
                1 => crate::nls::localize_key(Some("vs/workbench/contrib/preferences/browser/settingsEditor2#oneResult"), "1 Setting Found").into_owned(),
                count => crate::nls::localize_args("vs/workbench/contrib/preferences/browser/settingsEditor2#moreThanOneResult", "{0} Settings Found", &[&count.to_string()]),
            };
            crumbs = match editor.category {
                Some(_) => crumbs.child(div().flex_none().ml(px(10.)).font_weight(FontWeight::NORMAL).text_color(dimmed).child(count)),
                None => crumbs.child(count),
            };
        }
        let browsing = editor.results.is_none();
        div()
            .flex_none()
            .h(px(PAGE_HEADER_HEIGHT))
            .pl(px(PAGE_INSET))
            .pr(px(TREE_ROW_INSET))
            .flex()
            .items_center()
            .gap(px(8.))
            .border_b_1()
            .border_color(self.settings_divider())
            .child(crumbs)
            .when(browsing, |header| {
                header.child(div().flex_none().flex().child(self.settings_history_button("settings-page-back", "arrow-left", "Back", true, cx)).child(self.settings_history_button("settings-page-forward", "arrow-right", "Forward", false, cx)))
            })
            .child(self.settings_tabs(cx).flex_none())
    }

    fn settings_history_button(&self, id: &'static str, icon: &str, title: &'static str, back: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let enabled = self.settings_editor.pages.step(back).is_some();
        let color = if enabled { self.foreground_or("icon.foreground") } else { self.color("disabledForeground") };
        self.icon(icon, 26., 16., color)
            .id(id)
            .debug_selector(move || id.into())
            .relative()
            .role(gpui::Role::Button)
            .aria_label(title)
            .rounded(px(self.ui_radius(4.)))
            .child(self.hover_target(SharedString::from(id), HoverContent::Text(title.into()), HoverOptions::mouse()))
            .when(enabled, |button| button.cursor_pointer().hover(|button| button.bg(self.color("toolbar.hoverBackground"))).on_click(cx.listener(move |workbench, _, window, cx| workbench.step_settings_page(back, window, cx))))
    }

    fn step_settings_page(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_write_now(cx);
        let editor = &mut self.settings_editor;
        let Some(next) = editor.pages.step(back) else { return };
        editor.pages.current = next;
        editor.focused = None;
        editor.return_to_page();
        self.render_settings(cx);
        let editor = &self.settings_editor;
        editor.tree.scroll_to(ListOffset::default());
        if let Some(index) = editor.toc_focused {
            editor.toc_list.scroll_to_reveal_item(index);
        }
        window.focus(&editor.toc_focus.clone(), cx);
    }

    /// Opens a category from anywhere, also one the tree does not show yet.
    pub(super) fn open_settings_page(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_write_now(cx);
        if self.settings_editor.results.is_some() {
            // The page opens in the whole tree, not among the results.
            let editor = &mut self.settings_editor;
            editor.search = InputBox::default();
            editor.search_view.reset();
            editor.expanded.clear();
            editor.category = Some(id.to_string());
            self.refresh_settings_model();
        }
        let ancestors = model::group_path(&self.settings_editor.model, id);
        self.settings_editor.expanded.extend(ancestors);
        self.render_settings(cx);
        self.open_toc_group(id, window, cx);
    }

    fn settings_page(&mut self, width: f32, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let page = self.settings_editor.page();
        let rows = |workbench: &Self, width: f32, form: bool, cx: &mut Context<Self>| workbench.settings_rows(width, form, window, cx);
        let column = || div().flex_1().min_h_0().flex().flex_col();
        match page {
            Page::Settings => rows(self, width, false, cx),
            Page::Keymap => column().child(self.keymap_link(cx)).child(rows(self, width, false, cx)).into_any_element(),
            Page::ColorScheme(area) => {
                let focus = self.settings_editor.tree_focus.clone();
                let page = self.color_scheme_page(area, window, cx);
                column().track_focus(&focus).on_key_down(cx.listener(|workbench, event, window, cx| workbench.setting_control_key(event, window, cx))).child(page).into_any_element()
            }
            Page::Font | Page::CodeStyle(_) => {
                let beside = width >= SAMPLE_MIN_WIDTH;
                let form = rows(self, if beside { FORM_WIDTH } else { width }, true, cx);
                let sample = self.settings_sample(page, window, cx);
                let banner = matches!(page, Page::CodeStyle(_)).then(|| self.indent_detection_banner(cx)).flatten();
                let body = div().flex_1().min_h_0().flex();
                let body = match beside {
                    true => body.child(div().w(px(FORM_WIDTH)).flex_none().flex().flex_col().child(form)).child(div().flex_1().min_w_0().pt(px(14.)).pr(px(PAGE_INSET)).pb(px(14.)).child(sample)),
                    false => body.flex_col().child(form).child(div().h(gpui::relative(0.45)).flex_none().px(px(PAGE_INSET)).pb(px(14.)).child(sample)),
                };
                column().children(banner).child(body).into_any_element()
            }
            #[cfg(target_os = "macos")]
            Page::Xcode(page) => self.xcode_settings_page(page, window, cx),
        }
    }

    fn keymap_link(&self, cx: &mut Context<Self>) -> Div {
        div().flex_none().px(px(PAGE_INSET)).pt(px(16.)).pb(px(4.)).flex().items_center().gap(px(14.)).child(
            div()
                .id("settings-open-keymap")
                .debug_selector(|| "settings-open-keymap".into())
                .role(gpui::Role::Button)
                .h(px(28.))
                .px(px(14.))
                .flex()
                .items_center()
                .rounded(px(self.button_radius(4.)))
                .bg(self.color("button.background"))
                .text_color(self.color("button.foreground"))
                .cursor_pointer()
                .hover(|button| button.bg(self.color("button.hoverBackground")))
                .child("Open Keyboard Shortcuts")
                .on_click(cx.listener(|workbench, _, window, cx| {
                    let outcome = workbench.execute_command(super::super::keybindings_editor_view::OPEN_COMMAND, Vec::new(), window, cx);
                    super::super::keyboard::report_failure(outcome, cx);
                })),
        )
    }

    /// The indent of an open file can win over the one set here.
    fn indent_detection_banner(&self, cx: &mut Context<Self>) -> Option<Div> {
        let editor = &self.settings_editor;
        let index = editor.model.index_of("editor.detectIndentation").filter(|&index| editor.inspections[index].value == json!(true))?;
        let disable = div()
            .id("settings-disable-detection")
            .debug_selector(|| "settings-disable-detection".into())
            .flex_none()
            .text_color(self.color("textLink.foreground"))
            .cursor_pointer()
            .hover(|link| link.underline())
            .child("Disable")
            .on_click(cx.listener(move |workbench, _, _, cx| workbench.write_setting(index, Some(json!(false)), false, cx)));
        let warning = self.color("editorWarning.foreground");
        Some(
            div()
                .flex_none()
                .mx(px(PAGE_INSET))
                .mt(px(14.))
                .px(px(12.))
                .py(px(7.))
                .flex()
                .items_center()
                .gap(px(8.))
                .rounded(px(CELL_RADIUS))
                .border_1()
                .border_color(Rgba { a: 0.4, ..warning })
                .bg(Rgba { a: 0.1, ..warning })
                .child(self.icon("warning", 16., 14., warning).flex_none())
                .child(div().min_w_0().child("Tab size and indents may be overridden by their detection from file contents"))
                .child(disable),
        )
    }

    fn settings_rows(&self, width: f32, form: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        if editor.rows.is_empty() {
            // The header has the count.
            return div().flex_1().into_any_element();
        }
        let columns = form || width >= COLUMNS_MIN_WIDTH;
        // Only the keyboard shows the focused row, as a click already shows where it went.
        let framed = editor.tree_focus.is_focused(window) && window.last_input_was_keyboard();
        let rows = list(editor.tree.clone(), cx.processor(move |workbench: &mut Workbench, index: usize, window, cx| workbench.settings_page_row(index, RowLook { framed, columns, form }, window, cx))).size_full();
        div()
            .id("settings-tree")
            .relative()
            .flex_1()
            .min_h_0()
            .track_focus(&editor.tree_focus)
            .on_key_down(cx.listener(|workbench, event, window, cx| workbench.setting_control_key(event, window, cx)))
            .child(rows)
            .child(self.list_scroll_layer(ListId::SettingsTree, cx))
            .into_any_element()
    }

    fn settings_page_row(&mut self, index: usize, look: RowLook, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let look = RowLook { framed: look.framed && self.settings_editor.focused == Some(index), ..look };
        let framed = look.framed;
        let contents = match self.settings_editor.rows[index].clone() {
            Row::Group { label, .. } => div()
                .debug_selector(|| format!("settings-group-{index}"))
                .px(px(ROW_INSET))
                .pt(px(if index == 0 { 6. } else { 18. }))
                .pb(px(6.))
                .flex()
                .items_center()
                .gap(px(10.))
                .rounded(px(CELL_RADIUS))
                .border_1()
                .border_color(if framed { self.color("focusBorder") } else { transparent() })
                .child(div().flex_none().font_weight(FontWeight::SEMIBOLD).text_color(self.color("settings.headerForeground")).child(label))
                .child(div().flex_1().h(px(1.)).bg(self.settings_divider()))
                .into_any_element(),
            Row::Setting(setting, group) => self.islands_setting(index, setting, &group, look, window, cx),
            Row::Link { id, label } => div()
                .id(("settings-link", index))
                .debug_selector(|| format!("settings-link-{id}"))
                .px(px(ROW_INSET))
                .h(px(28.))
                .flex()
                .items_center()
                .gap(px(4.))
                .rounded(px(CELL_RADIUS))
                .border_1()
                .border_color(if framed { self.color("focusBorder") } else { transparent() })
                .text_color(self.color("textLink.foreground"))
                .cursor_pointer()
                .hover(|link| link.bg(self.color("list.hoverBackground")))
                .child(label)
                .on_click(cx.listener(move |workbench, _, window, cx| workbench.open_settings_page(&id, window, cx)))
                .into_any_element(),
        };
        let count = self.settings_editor.rows.len();
        div()
            .id(("settings-tree-row", index))
            .w_full()
            .cursor_default()
            .px(px(PAGE_INSET - ROW_INSET - 1.))
            .when(index == 0, |row| row.pt(px(8.)))
            .when(index + 1 == count, |row| row.pb(px(16.)))
            .on_hover(cx.listener(move |workbench, hovered: &bool, _, cx| {
                let editor = &mut workbench.settings_editor;
                if *hovered {
                    editor.hovered = Some(index);
                } else if editor.hovered == Some(index) {
                    editor.hovered = None;
                }
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _, window, cx| {
                if workbench.settings_editor.focused != Some(index) || !workbench.settings_editor.tree_focus.is_focused(window) {
                    workbench.settings_write_now(cx);
                    workbench.focus_settings_tree(Some(index), window, cx);
                }
            }))
            .child(contents)
            .into_any_element()
    }

    /// A setting: a checkbox beside its title, a list under it, any other control in the column right of the title.
    fn islands_setting(&mut self, row: usize, index: usize, group: &str, look: RowLook, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let RowLook { framed, columns, form } = look;
        let editor = &self.settings_editor;
        let setting = &editor.model.settings[index];
        let inspection = &editor.inspections[index];
        // Ligatures and variations can also be a string of font features, which the file keeps.
        let kind = match value_type(setting) {
            ValueType::Boolean if inspection.value.is_string() => ValueType::Complex,
            kind => kind,
        };
        let key = setting.key.clone();
        let hovered = editor.hovered == Some(row);
        let (category, label) = match editor.results {
            Some(_) => setting_key_to_display_format(&setting.key, group, !setting.overrides.is_empty()),
            None => {
                // The page and the section name the feature already.
                let (category, label) = setting_title(&setting.key);
                let named = |id: Option<&str>| id.and_then(|id| model::find_group(&editor.model.root, id)).is_some_and(|group| group.label.to_lowercase().contains(&category.to_lowercase()));
                if named(Some(group)) || named(editor.category.as_deref()) { (String::new(), label) } else { (category, label) }
            }
        };
        let indicators = self.setting_indicators(setting, inspection);
        let indicators = (!indicators.is_empty()).then(|| div().flex().flex_wrap().items_center().text_size(px(12.)).text_color(self.color("descriptionForeground")).children(indicators));
        let modified = inspection.is_configured;
        let deprecation = setting.deprecation_message.clone().map(|message| {
            let (icon, color) = if setting.deprecation_is_info { ("info", self.color("editorInfo.foreground")) } else { ("error", self.color("errorForeground")) };
            div().mt(px(4.)).flex().gap(px(4.)).text_size(px(12.)).child(self.icon(icon, 16., 14., color).flex_none()).child(div().min_w_0().child(message))
        });
        let title = div()
            .debug_selector(|| format!("setting-title-{}", setting.key))
            .flex()
            .flex_wrap()
            .when(!category.is_empty(), |title| title.child(div().mr(px(4.)).text_color(self.color("descriptionForeground")).child(format!("{category}:"))))
            .child(div().text_color(self.color("settings.headerForeground")).child(label));
        let has_description = !setting.description.is_empty() && !form;
        let title = title.when(form && !setting.description.is_empty(), |title| {
            let text = setting.description.join("\n").replace("`#", "`").replace("#`", "`");
            let content = if setting.description_is_markdown { HoverContent::Markdown(json!({ "value": text })) } else { HoverContent::Text(text) };
            let help = self.icon("question", 18., 14., self.color("descriptionForeground")).id(("setting-help", index)).relative().ml(px(4.));
            title.child(help.child(self.hover_target(("setting-help-hover", index), content, HoverOptions::mouse())))
        });
        let checked = inspection.value == json!(true);
        let description = has_description.then(|| div().max_w(px(TEXT_MAX_WIDTH)).text_size(px(12.)).child(self.setting_description(index, window, cx)));
        let body = match kind {
            ValueType::Boolean => {
                let text = div().child(div().flex().flex_wrap().gap_x(px(8.)).child(title).children(indicators)).children(description.map(|description| description.mt(px(2.)))).children(deprecation);
                self.bool_control(index, checked, text.into_any_element(), cx).into_any_element()
            }
            kind => {
                let list = is_list_control(kind);
                let control = div().flex().when(list, |control| control.w_full()).child(self.setting_control(row, index, kind, window, cx));
                let notes = div().children(indicators).children(description).children(deprecation);
                match columns && !list {
                    true => div()
                        .flex()
                        .gap(px(TITLE_GAP))
                        // The title sits on the line of a 26px control's text.
                        .child(title.w(px(if form { FORM_TITLE_WIDTH } else { TITLE_WIDTH })).flex_none().content_start().pt(px(4.)))
                        .child(div().flex_1().min_w_0().child(control).child(notes.mt(px(5.)))),
                    false => div().child(title).child(notes.mt(px(2.))).child(control.mt(px(8.))),
                }
                .into_any_element()
            }
        };
        div()
            .debug_selector(|| format!("setting-item-{row}"))
            .relative()
            .px(px(ROW_INSET))
            .py(px(8.))
            .rounded(px(CELL_RADIUS))
            .border_1()
            .border_color(if framed { self.color("focusBorder") } else { transparent() })
            .child(div().pr(px(if modified { 50. } else { 24. })).child(body))
            .when(modified, |item| {
                let text = crate::nls::localize_key(Some("vs/workbench/contrib/preferences/browser/settingsTree#modified"), "The setting has been configured in the current scope.").into_owned();
                item.child(
                    div()
                        .id(("setting-modified", index))
                        .absolute()
                        .left(px(2.))
                        .top(px(9.))
                        .bottom(px(9.))
                        .w(px(3.))
                        .rounded(px(1.5))
                        .bg(self.color("settings.modifiedItemIndicator"))
                        .child(self.hover_target(("setting-modified-hover", index), HoverContent::Text(text), HoverOptions::mouse())),
                )
            })
            .when(modified, |item| {
                item.child(
                    self.icon("discard", 22., 14., self.foreground_or("icon.foreground"))
                        .id(("setting-reset", index))
                        .debug_selector(|| format!("setting-reset-{key}"))
                        .absolute()
                        .right(px(28.))
                        .top(px(6.))
                        .rounded(px(self.ui_radius(4.)))
                        .cursor_pointer()
                        .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(move |workbench, _, _, cx| {
                            workbench.settings_editor.value = None;
                            workbench.settings_editor.writing = None;
                            workbench.write_setting(index, None, true, cx);
                        }))
                        .child(self.hover_target(("setting-reset-hover", index), HoverContent::Text("Reset Setting".into()), HoverOptions::mouse())),
                )
            })
            .when(hovered || framed, |item| {
                item.child(
                    self.icon("gear", 22., 16., self.foreground_or("icon.foreground"))
                        .id(("setting-toolbar", index))
                        .absolute()
                        .right(px(4.))
                        .top(px(6.))
                        .rounded(px(self.ui_radius(4.)))
                        .cursor_pointer()
                        .hover(|gear| gear.bg(self.color("toolbar.hoverBackground")))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            workbench.show_setting_context_menu(index, gpui::Bounds { origin: event.position, size: gpui::Size::default() }, window, cx);
                        }))
                        .child(self.action_hover("More Actions...", "settings.action.showContextMenu", HoverOptions::mouse())),
                )
            })
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                workbench.focus_settings_tree(Some(row), window, cx);
                workbench.show_setting_context_menu(index, gpui::Bounds { origin: event.position, size: gpui::Size::default() }, window, cx);
            }))
            .into_any_element()
    }
}
