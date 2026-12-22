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
use super::{EDITOR_MIN_WIDTH, SettingsEditor, is_list_control, transparent};
use crate::settings_editor::{self as model, Row, ValueType, setting_key_to_display_format, value_type};

pub(super) const TOC_WIDTH: f32 = 240.;
const NARROW_TOC_SHARE: f32 = 0.34;
const TOC_INDENT: f32 = 14.;
const SEARCH_HEIGHT: f32 = 28.;
const PAGE_HEADER_HEIGHT: f32 = 48.;
/// The text of the page starts here, under the breadcrumb.
const PAGE_INSET: f32 = 24.;
/// The space inside a row's focus frame, which starts left of the text.
const ROW_INSET: f32 = 12.;
const TITLE_WIDTH: f32 = 220.;
const TITLE_GAP: f32 = 20.;
/// The narrowest page with the titles beside the controls: the widest control is 420px.
const COLUMNS_MIN_WIDTH: f32 = 2. * PAGE_INSET + TITLE_WIDTH + TITLE_GAP + 420.;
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

impl SettingsEditor {
    /// The page shown before the search, else the first one, with its ancestors expanded.
    pub(super) fn return_to_page(&mut self) {
        let page = self.pages.page().filter(|page| model::find_group(&self.model.root, page).is_some()).map(str::to_string);
        self.category = page.or_else(|| self.model.root.children.first().map(|group| group.id.clone()));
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
    fn settings_divider(&self) -> Rgba {
        self.theme.color("contrastBorder").unwrap_or_else(|| Rgba { a: 0.14, ..self.color("foreground") })
    }

    fn islands_settings_search(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let editor = &self.settings_editor;
        let focused = editor.search_focus.is_focused(window);
        let border = if focused { self.color("focusBorder") } else { self.theme.color("settings.textInputBorder").unwrap_or(transparent()) };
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
            .bg(self.color("input.background"))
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

    fn settings_page(&self, width: f32, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        if editor.rows.is_empty() {
            // The header has the count.
            return div().flex_1().into_any_element();
        }
        let columns = width >= COLUMNS_MIN_WIDTH;
        // Only the keyboard shows the focused row, as a click already shows where it went.
        let framed = editor.tree_focus.is_focused(window) && window.last_input_was_keyboard();
        let rows = list(editor.tree.clone(), cx.processor(move |workbench: &mut Workbench, index: usize, window, cx| workbench.settings_page_row(index, framed, columns, window, cx))).size_full();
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

    fn settings_page_row(&mut self, index: usize, framed: bool, columns: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let framed = framed && self.settings_editor.focused == Some(index);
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
            Row::Setting(setting, group) => self.islands_setting(index, setting, &group, framed, columns, window, cx),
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
    #[allow(clippy::too_many_arguments, reason = "the row, its setting and how to draw them")]
    fn islands_setting(&mut self, row: usize, index: usize, group: &str, framed: bool, columns: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        let setting = &editor.model.settings[index];
        let inspection = &editor.inspections[index];
        let kind = value_type(setting);
        let hovered = editor.hovered == Some(row);
        let (category, label) = setting_key_to_display_format(&setting.key, group, !setting.overrides.is_empty());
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
        let has_description = !setting.description.is_empty();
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
                        .child(title.w(px(TITLE_WIDTH)).flex_none().content_start().pt(px(4.)))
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
            .child(div().pr(px(24.)).child(body))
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
