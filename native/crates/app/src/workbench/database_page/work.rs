//! The query workspace of the Databases panel: the catalog, the query and its results.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    AnyElement, App, Bounds, ClickEvent, Context, CursorStyle, Div, ElementId, FocusHandle, FontWeight, KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Role, ScrollHandle, ScrollStrategy, SharedString,
    Stateful, Task, UniformListScrollHandle, Window, canvas, div, prelude::*, px, relative, uniform_list,
};

use super::editor::Highlight;
use super::state::{Effect, Group, RUN_SHORTCUT, Session, Workspace};
use super::{ButtonLook, Colors, Content, DatabaseField, DatabaseList, Page, PageId, Workbench};
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::islands::CARD_RADIUS;
use crate::workbench::list_scroll::ListId;

const ROW: f32 = 24.;
const EDITOR_MINIMUM: f32 = 64.;
const EXPLORER_MINIMUM: f32 = 140.;
const RESULTS_MINIMUM: f32 = 200.;

/// What the drawing of the workspace keeps beside the page's state.
pub(super) struct Work {
    /// By session.
    explorers: HashMap<String, Explorer>,
    explorer_focus: FocusHandle,
    pub(super) highlight: Highlight,
    /// The sizes a sash was dragged to.
    explorer_width: Option<f32>,
    editor_height: Option<f32>,
    /// As last painted, where a drag starts from.
    painted_width: Rc<Cell<f32>>,
    painted_height: Rc<Cell<f32>>,
    drag: Option<Drag>,
    hovered: Option<Sash>,
    hover: Option<Task<()>>,
}

#[derive(Default)]
struct Explorer {
    /// The labels of the closed groups.
    collapsed: HashSet<String>,
    focused: Option<Row>,
    scroll: UniformListScrollHandle,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Sash {
    /// Between the explorer and the query.
    Explorer,
    /// Between the query and its results.
    Editor,
}

struct Drag {
    sash: Sash,
    from: f32,
    start: f32,
}

impl Work {
    /// The explorer's rows of the session on screen.
    pub(super) fn explorer_scroll(&self, session: &str) -> Option<ScrollHandle> {
        self.explorers.get(session).map(|explorer| explorer.scroll.0.borrow().base_handle.clone())
    }

    pub(super) fn new(cx: &mut App) -> Self {
        Work {
            explorers: HashMap::new(),
            explorer_focus: cx.focus_handle().tab_stop(true),
            highlight: Highlight::default(),
            explorer_width: None,
            editor_height: None,
            painted_width: Rc::default(),
            painted_height: Rc::default(),
            drag: None,
            hovered: None,
            hover: None,
        }
    }
}

/// A row of the explorer: a group's title, or an object by its position in `Session::items`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Row {
    Group(usize),
    Item(usize),
}

/// Where the groups' titles are, so that a row is found without a list of all the objects.
struct Rows<'a> {
    groups: &'a [Group],
    collapsed: &'a HashSet<String>,
    titles: Vec<usize>,
    count: usize,
}

impl<'a> Rows<'a> {
    fn new(groups: &'a [Group], collapsed: &'a HashSet<String>) -> Self {
        let mut count = 0;
        let titles = groups
            .iter()
            .map(|group| {
                let title = count;
                count += 1 + if collapsed.contains(&group.label) { 0 } else { group.items.len() };
                title
            })
            .collect();
        Rows { groups, collapsed, titles, count }
    }

    fn at(&self, row: usize) -> Option<Row> {
        let group = self.titles.partition_point(|title| *title <= row).checked_sub(1).filter(|_| row < self.count)?;
        Some(match row - self.titles[group] {
            0 => Row::Group(group),
            item => Row::Item(self.groups[group].items[item - 1]),
        })
    }

    fn is_open(&self, group: usize) -> bool {
        !self.collapsed.contains(&self.groups[group].label)
    }

    /// The group of an object and its place there: a group's items keep the order of the catalog.
    fn group_of(&self, item: usize) -> Option<(usize, usize)> {
        self.groups.iter().enumerate().find_map(|(group, found)| Some((group, found.items.binary_search(&item).ok()?)))
    }

    fn position(&self, row: Row) -> Option<usize> {
        match row {
            Row::Group(group) => self.titles.get(group).copied(),
            Row::Item(item) => {
                let (group, at) = self.group_of(item)?;
                self.is_open(group).then(|| self.titles[group] + 1 + at)
            }
        }
    }

    /// The row the keys start from: the focused one, else the open object, else the first.
    fn current(&self, focused: Option<Row>, index: Option<usize>) -> usize {
        focused.and_then(|row| self.position(row)).or_else(|| self.position(Row::Item(index?))).unwrap_or(0)
    }
}

fn clicked(id: PageId, action: fn(&mut Workspace, &str) -> Vec<Effect>, cx: &mut Context<Workbench>) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
    cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_in_workspace(id, window, cx, action))
}

fn measured(size: &Rc<Cell<f32>>, of: fn(Bounds<Pixels>) -> Pixels) -> impl IntoElement + use<> {
    let size = size.clone();
    canvas(move |bounds, _, _| size.set(f32::from(of(bounds))), |_, _, _, _| {}).absolute().size_full()
}

// What changes it.
impl Workbench {
    /// The effects about the query editor, the grid, the explorer and the agent, of the workspace and of the tabs.
    pub(super) fn apply_work_effect(&mut self, id: PageId, effect: Effect, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        match &effect {
            Effect::SetEditor(_) => {
                let Effect::SetEditor(text) = effect else { return };
                return self.set_database_query(id, text);
            }
            Effect::FocusEditor if page.visible => return self.focus_database_field(id, DatabaseField::Query, window, cx),
            Effect::FoldIfNarrow if page.narrow() => return self.fold_database_explorer(id, true, window, cx),
            Effect::FoldToWidth => {
                let narrow = page.narrow();
                return self.fold_database_explorer(id, narrow, window, cx);
            }
            Effect::Switched => {
                let Page { content: Content::Panel(workspace), work, inputs, .. } = page else { return self.apply_results_effect(id, &effect, window, cx) };
                work.drag = None;
                let filter = &mut inputs[DatabaseField::TreeFilter as usize];
                filter.input = Default::default();
                filter.view.reset();
                if let Some(session) = workspace.session() {
                    filter.input.set_value(session.search().to_owned());
                    work.explorers.entry(session.id.clone()).or_default();
                }
            }
            Effect::Forget(session) => drop(page.work.explorers.remove(session)),
            Effect::ShowResult | Effect::Ask { .. } => {}
            _ => return,
        }
        self.apply_results_effect(id, &effect, window, cx);
    }

    fn fold_database_explorer(&mut self, id: PageId, folded: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let Content::Panel(workspace) = &mut page.content else { return };
        workspace.set_folded(folded);
        let explorer = page.work.explorer_focus.is_focused(window) || page.input(DatabaseField::TreeFilter).focus.is_focused(window);
        // The focus does not stay on what is not drawn any more.
        if folded && explorer {
            self.focus_database_page(id, window, cx);
        } else if !folded && page.narrow() && page.is_focused() {
            self.focus_database_field(id, DatabaseField::TreeFilter, window, cx);
        }
        cx.notify();
    }

    /// The text of the explorer's filter changed: the groups open to show what matches.
    pub(super) fn filter_database_objects(&mut self, id: PageId) {
        let Some(Page { content: Content::Panel(workspace), work, inputs, .. }) = self.database_pages.get_mut(id) else { return };
        let filter = &inputs[DatabaseField::TreeFilter as usize].input.value;
        // A move of the caret is an edit of the input too.
        if workspace.session().is_none_or(|session| session.search() == filter) {
            return;
        }
        workspace.filter_objects(filter);
        if let Some(explorer) = workspace.session().and_then(|session| work.explorers.get_mut(&session.id)) {
            explorer.collapsed.clear();
            explorer.focused = None;
            explorer.scroll.scroll_to_item(0, ScrollStrategy::Top);
        }
    }

    pub(super) fn focus_database_explorer(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id) else { return };
        self.focus_in_database_page(id, page.work.explorer_focus.clone(), window, cx);
    }

    fn activate_database_row(&mut self, id: PageId, row: Row, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Page { content: Content::Panel(workspace), work, .. }) = self.database_pages.get_mut(id) else { return };
        let Some(session) = workspace.session() else { return };
        let Some(explorer) = work.explorers.get_mut(&session.id) else { return };
        explorer.focused = Some(row);
        match row {
            Row::Item(index) => self.act_in_workspace(id, window, cx, |workspace, text| workspace.open_object(index, text)),
            Row::Group(group) => {
                if let Some(group) = session.groups().get(group)
                    && !explorer.collapsed.remove(&group.label)
                {
                    explorer.collapsed.insert(group.label.clone());
                }
            }
        }
        cx.notify();
    }

    fn database_explorer_key(&mut self, id: PageId, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let modifiers = event.keystroke.modifiers;
        if modifiers.control || modifiers.alt || modifiers.platform || modifiers.shift {
            return;
        }
        let Some(Page { content: Content::Panel(workspace), work, .. }) = self.database_pages.get_mut(id) else { return };
        let Some(session) = workspace.session() else { return };
        let Some(explorer) = work.explorers.get_mut(&session.id) else { return };
        let rows = Rows::new(session.groups(), &explorer.collapsed);
        let at = rows.current(explorer.focused, session.index);
        let Some(row) = rows.at(at) else { return };
        let page = (f32::from(explorer.scroll.0.borrow().base_handle.bounds().size.height) / ROW) as usize;
        let last = rows.count - 1;
        let next = match event.keystroke.key.as_str() {
            "up" => at.saturating_sub(1),
            "down" => (at + 1).min(last),
            "home" => 0,
            "end" => last,
            "pageup" => at.saturating_sub(page.max(2) - 1),
            "pagedown" => (at + page.max(2) - 1).min(last),
            "left" | "right" => {
                let right = event.keystroke.key == "right";
                match row {
                    Row::Item(_) if right => at,
                    Row::Item(item) => rows.group_of(item).map_or(at, |(group, _)| rows.titles[group]),
                    Row::Group(group) if rows.is_open(group) != right => {
                        cx.stop_propagation();
                        return self.activate_database_row(id, row, window, cx);
                    }
                    Row::Group(_) if right => (at + 1).min(last),
                    Row::Group(_) => at,
                }
            }
            "enter" | "space" => {
                cx.stop_propagation();
                return self.activate_database_row(id, row, window, cx);
            }
            _ => return,
        };
        cx.stop_propagation();
        explorer.focused = rows.at(next);
        explorer.scroll.scroll_to_item(next, ScrollStrategy::Nearest);
        cx.notify();
    }

    fn drag_database_sash(&mut self, id: PageId, event: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let Some(drag) = &page.work.drag else { return };
        cx.stop_propagation();
        if event.pressed_button != Some(MouseButton::Left) {
            page.work.drag = None;
        } else if drag.sash == Sash::Explorer {
            let widest = (page.width.get() * 0.6).max(EXPLORER_MINIMUM);
            page.work.explorer_width = Some((drag.start + f32::from(event.position.x) - drag.from).clamp(EXPLORER_MINIMUM, widest).round());
        } else {
            page.work.editor_height = Some(editor_height(Some(drag.start + f32::from(event.position.y) - drag.from), window));
        }
        cx.notify();
    }
}

fn editor_height(wanted: Option<f32>, window: &Window) -> f32 {
    let page = f32::from(window.viewport_size().height);
    wanted.unwrap_or(page * 0.2).min(page * 0.55).max(EDITOR_MINIMUM).round()
}

// Drawing.
impl Workbench {
    /// Below the notice, in a column that fills the tab.
    pub(super) fn work_body(&self, page: &Page, workspace: &Workspace, session: &Session, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let gap = if self.database_islands() { 5. } else { 0. };
        let (id, narrow) = (page.id, page.narrow());
        let explorer = (!session.folded).then(|| {
            div()
                .relative()
                .flex()
                .min_h_0()
                .map(|side| match (narrow, page.work.explorer_width) {
                    (true, _) => side.flex_1().min_w_0(),
                    (false, Some(width)) => side.flex_none().w(px(width)).max_w(relative(0.6)),
                    (false, None) => side.flex_none().w(relative(0.24)).min_w(px(180.)).max_w(px(310.)),
                })
                .child(measured(&page.work.painted_width, |bounds| bounds.size.width))
                .child(self.database_explorer(page, session, colors, window, cx))
        });
        let article = (session.folded || !narrow).then(|| {
            let sash = (!session.folded).then(|| self.database_sash(page, Sash::Explorer, gap, cx));
            let results = self.database_results(page, colors, window, cx);
            let column = div()
                .id("database-article")
                .flex_1()
                .min_w_0()
                .min_h_0()
                .flex()
                .flex_col()
                .gap(px(gap))
                .overflow_y_scroll()
                .child(self.database_query(page, session, colors, window, cx))
                .child(
                    div()
                        .relative()
                        .flex_grow(1.)
                        .flex_shrink_0()
                        .flex_basis(px(RESULTS_MINIMUM))
                        .min_h_0()
                        .min_w_0()
                        .flex()
                        .child(results)
                        .child(self.database_sash(page, Sash::Editor, gap, cx)),
                );
            div().relative().flex_1().min_w_0().min_h_0().flex().child(column).children(sash)
        });
        let workbench = cx.entity();
        // On the window: a drag goes on outside of the sash.
        let listeners = canvas(|_, _, _| {}, move |_, _, window, _| {
            let dragging = move |workbench: &Workbench| workbench.database_pages.get(id).is_some_and(|page| page.work.drag.is_some());
            let moved = workbench.clone();
            window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                if phase.capture() && dragging(moved.read(cx)) {
                    moved.update(cx, |workbench, cx| workbench.drag_database_sash(id, event, window, cx));
                }
            });
            window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                if phase.capture() && event.button == MouseButton::Left && dragging(workbench.read(cx)) {
                    cx.stop_propagation();
                    workbench.update(cx, |workbench, cx| {
                        if let Some(page) = workbench.database_pages.get_mut(id) {
                            page.work.drag = None;
                        }
                        cx.notify();
                    });
                }
            });
        });
        div()
            .id("database-work")
            .debug_selector(|| "database-work".into())
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .px(px(gap))
            .pb(px(gap))
            .flex()
            .flex_col()
            .child(self.database_work_header(page, workspace, session, colors, cx))
            .child(div().flex_1().min_h_0().min_w_0().flex().gap(px(gap)).children(explorer).children(article))
            .child(listeners.absolute().size_0())
            .into_any_element()
    }

    /// High Contrast has no islands.
    fn database_islands(&self) -> bool {
        self.islands_design() && !self.theme.kind.is_high_contrast()
    }

    /// An island in that design, else a block, outlined in High Contrast. Only the classic design has dividers, which
    /// the caller adds: GPUI has one color for the four borders.
    fn database_section(&self, background: &str, colors: Colors) -> Div {
        let islands = self.database_islands();
        let background_color = self.theme.color(background).unwrap_or(colors.background);
        div()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .map(|section| match (islands, self.theme.kind.is_high_contrast()) {
                (true, _) => section.border_1().border_color(self.island_card_border(background)).rounded(px(CARD_RADIUS)),
                (_, true) => section.border_1().border_color(colors.outline),
                _ => section.border_color(colors.line),
            })
            .bg(background_color)
    }

    pub(super) fn database_icon_button(&self, id: &'static str, icon: &'static str, label: &'static str, enabled: bool, colors: Colors) -> Stateful<Div> {
        let hover = self.theme.color("toolbar.hoverBackground").unwrap_or(colors.hover);
        self.icon(icon, 28., 16., colors.icon)
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::Button)
            .aria_label(label)
            .aria_disabled(!enabled)
            .tab_index(0)
            .relative()
            .flex_none()
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(px(self.ui_radius(4.)))
            .focus_visible(move |button| button.border_color(colors.accent))
            .map(|button| if enabled { button.cursor_pointer().hover(move |button| button.bg(hover)) } else { button.opacity(0.5) })
            .child(self.hover_target(SharedString::from(format!("{id}-hover")), HoverContent::Text(label.into()), HoverOptions::mouse()))
    }

    fn database_work_header(&self, page: &Page, workspace: &Workspace, session: &Session, colors: Colors, cx: &mut Context<Self>) -> Div {
        let id = page.id;
        let folded = session.folded;
        let small = |id: &'static str, text: String| div().id(id).debug_selector(move || id.into()).min_w_0().truncate().text_color(colors.muted).child(text);
        let toggle = self
            .database_icon_button("database-toggle", "layout-sidebar-left", "Toggle Explorer", true, colors)
            .aria_expanded(!folded)
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.fold_database_explorer(id, !folded, window, cx)));
        let bounds = Rc::new(Cell::new(Bounds::default()));
        let placed = bounds.clone();
        let hover = self.theme.color("toolbar.hoverBackground").unwrap_or(colors.hover);
        let switcher = div()
            .id("database-switcher")
            .debug_selector(|| "database-switcher".into())
            .role(Role::Button)
            .aria_label(session.switcher_label())
            .tab_index(0)
            .relative()
            .min_w(px(64.))
            .h(px(26.))
            .px(px(self.button_padding(8., 26.)))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .border_color(colors.outline)
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(div().flex_none().size(px(7.)).rounded_full().bg(self.foreground_or("debugIcon.startForeground")))
            .child(div().min_w_0().truncate().font_weight(FontWeight::BOLD).child(session.name.clone()))
            .child(self.icon("chevron-down", 14., 14., colors.muted).flex_none())
            .child(canvas(move |bounds, _, _| placed.set(bounds), |_, _, _, _| {}).absolute().size_full())
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                let Some(Content::Panel(workspace)) = workbench.database_pages.get(id).map(|page| &page.content) else { return };
                let entries = workspace.switcher_menu();
                workbench.show_database_menu_at(id, entries, bounds.get(), true, window, cx);
            }));
        let read_only = session.is_read_only().then(|| {
            let hover = self.hover_target("database-read-only-hover", HoverContent::Text("Queries cannot change these files.".into()), HoverOptions::mouse());
            self.database_badge("Read Only", colors).id("database-read-only").debug_selector(|| "database-read-only".into()).relative().child(hover)
        });
        let connecting = workspace.connecting.clone().map(|text| small("database-connecting", text.clone()).role(Role::Status).aria_label(text).text_size(px(12.)));
        let disconnect = self.database_button("database-disconnect", session.disconnect_label(), ButtonLook::Plain, true, colors).on_click(clicked(id, |workspace, _| workspace.disconnect(), cx));
        div()
            .flex_none()
            .min_h(px(36.))
            .p(px(4.))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(!self.database_islands(), |header| header.border_b_1().border_color(colors.line))
            .child(toggle)
            .child(switcher)
            .children((!page.narrow()).then(|| small("database-engine", session.engine.label().to_owned())))
            .children(session.production.then(|| self.database_badge("Production", colors).debug_selector(|| "database-production".into())))
            .children(read_only)
            .children(connecting)
            .child(div().flex_1())
            .child(disconnect)
    }

    fn database_explorer(&self, page: &Page, session: &Session, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = page.id;
        let foreground = self.foreground_or("sideBar.foreground");
        let refresh = self
            .database_icon_button("database-refresh", "refresh", "Refresh Catalog", !session.busy, colors)
            .when(!session.busy, |button| button.on_click(clicked(id, |workspace, text| workspace.refresh(text), cx)));
        let header = div()
            .flex_none()
            .min_h(px(36.))
            .px(px(8.))
            .py(px(4.))
            .flex()
            .items_center()
            .child(div().id("database-explorer-title").role(Role::Heading).aria_level(2).aria_label("Explorer").flex_1().font_weight(FontWeight::SEMIBOLD).child("Explorer"))
            .child(refresh);
        let filter = div().flex_none().px(px(8.)).pb(px(8.)).child(self.database_input(page, DatabaseField::TreeFilter, "Filter objects", "Filter objects\u{2026}", colors, window, cx));
        let section = self.database_section("sideBar.background", colors).text_color(foreground).child(header).child(filter);
        let section = section.when(!self.database_islands() && !page.narrow(), |section| section.border_r_1());
        let Some(explorer) = page.work.explorers.get(&session.id) else { return section };
        let count = Rows::new(session.groups(), &explorer.collapsed).count;
        if count == 0 {
            return section.child(div().id("database-objects-empty").debug_selector(|| "database-objects-empty".into()).px(px(12.)).text_color(colors.muted).child(session.no_groups_text()));
        }
        let focused = page.work.explorer_focus.is_focused(window);
        let list = uniform_list("database-object-rows", count, cx.processor(move |workbench, range: Range<usize>, _, cx| workbench.database_rows(id, range, focused, colors, cx)))
            .track_scroll(&explorer.scroll)
            .size_full();
        section.child(
            div()
                .id("database-objects")
                .debug_selector(|| "database-objects".into())
                .role(Role::Tree)
                .aria_label("Database objects")
                .track_focus(&page.work.explorer_focus)
                .relative()
                .flex_1()
                .min_h_0()
                .mb(px(8.))
                .on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, window, cx| workbench.database_explorer_key(id, event, window, cx)))
                .child(list)
                .child(self.list_scroll_layer(ListId::Database(id, DatabaseList::Objects), cx)),
        )
    }

    fn database_rows(&self, id: PageId, range: Range<usize>, focused: bool, colors: Colors, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(Page { content: Content::Panel(workspace), work, .. }) = self.database_pages.get(id) else { return Vec::new() };
        let Some(session) = workspace.session() else { return Vec::new() };
        let Some(explorer) = work.explorers.get(&session.id) else { return Vec::new() };
        let rows = Rows::new(session.groups(), &explorer.collapsed);
        let current = focused.then(|| rows.current(explorer.focused, session.index));
        let radius = px(if self.islands_layout() { 6. } else { 4. });
        let hover = self.theme.color("list.hoverBackground").unwrap_or(colors.hover);
        let hover_text = self.foreground_or("list.hoverForeground");
        range
            .filter_map(|at| {
                let row = rows.at(at)?;
                let ring = if current == Some(at) { colors.accent } else { gpui::Rgba::default() };
                let frame = |id: ElementId| div()
                    .id(id)
                    .role(Role::TreeItem)
                    .when(current == Some(at), |row| row.aria_active_descendant())
                    .h_full()
                    .flex()
                    .items_center()
                    .rounded(radius)
                    .border_1()
                    .border_color(ring)
                    .cursor_pointer();
                let press = cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    workbench.focus_database_explorer(id, window, cx);
                    workbench.activate_database_row(id, row, window, cx);
                });
                let content = match row {
                    Row::Group(group) => {
                        let label = format!("{} ({})", rows.groups[group].label, rows.groups[group].items.len());
                        let open = rows.is_open(group);
                        frame(("database-group", group).into())
                            .debug_selector(move || format!("database-group-{group}"))
                            .aria_label(label.clone())
                            .aria_level(1)
                            .aria_expanded(open)
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(self.icon(if open { "chevron-down" } else { "chevron-right" }, 16., 14., colors.icon).flex_none())
                            .child(div().min_w_0().truncate().child(label))
                            .on_click(press)
                    }
                    Row::Item(index) => {
                        let item = session.item(index)?;
                        let selected = session.index == Some(index);
                        let name = SharedString::from(item.name.to_owned());
                        let icon = match selected {
                            true => self.theme.color("list.activeSelectionIconForeground").or(self.theme.color("list.activeSelectionForeground")).unwrap_or(colors.icon),
                            false => colors.icon,
                        };
                        frame(("database-object", index).into())
                            .debug_selector(move || format!("database-object-{index}"))
                            .aria_label(name.clone())
                            .aria_level(2)
                            .aria_selected(selected)
                            .aria_disabled(session.busy)
                            .pl(px(16.))
                            .pr(px(8.))
                            .gap(px(8.))
                            .map(|row| match selected {
                                true => row
                                    .bg(self.theme.color("list.activeSelectionBackground").unwrap_or(colors.hover))
                                    .text_color(self.foreground_or("list.activeSelectionForeground"))
                                    .when_some(self.theme.color("contrastActiveBorder"), |row, border| row.border_color(border)),
                                false => row.hover(move |row| row.bg(hover).text_color(hover_text)),
                            })
                            .child(self.icon(if item.is_table() { "table" } else { "code" }, 16., 16., icon).flex_none())
                            .child(
                                div().relative().flex_1().min_w_0().truncate().child(name.clone()).child(div().absolute().inset_0().child(self.cut_off_text_hover(("database-object-hover", index), name, HoverOptions::mouse()))),
                            )
                            .on_click(press)
                    }
                };
                Some(div().h(px(ROW)).w_full().px(px(8.)).child(content).into_any_element())
            })
            .collect()
    }

    fn database_query(&self, page: &Page, session: &Session, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let (id, enabled, bar) = (page.id, !session.busy, session.editor_bar());
        let bounds = Rc::new(Cell::new(Bounds::default()));
        let placed = bounds.clone();
        let mode = session.mode.label(session.engine);
        let language = div()
            .id("database-mode")
            .debug_selector(|| "database-mode".into())
            .role(Role::Button)
            .aria_label("Language")
            .aria_description(mode)
            .aria_disabled(!enabled)
            .tab_index(0)
            .relative()
            .flex_none()
            .h(px(26.))
            .px(px(self.button_padding(6., 26.)))
            .flex()
            .items_center()
            .gap(px(4.))
            .whitespace_nowrap()
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .border_color(self.field_border(false, None, self.theme.color("contrastBorder").or(self.theme.color("dropdown.border")).unwrap_or(colors.line)))
            .bg(self.field_fill_or(false, self.theme.color("dropdown.background").unwrap_or(colors.background)))
            .text_color(self.foreground_or("dropdown.foreground"))
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(mode)
            .child(self.icon("chevron-down", 14., 14., colors.muted).flex_none())
            .child(canvas(move |bounds, _, _| placed.set(bounds), |_, _, _, _| {}).absolute().size_full())
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button.cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    let Some(Content::Panel(workspace)) = workbench.database_pages.get(id).map(|page| &page.content) else { return };
                    let Some(entries) = workspace.session().map(Session::mode_menu) else { return };
                    workbench.show_database_menu_at(id, entries, bounds.get(), true, window, cx);
                })),
            });
        let button = |selector: &'static str, label: &'static str, action: fn(&mut Workspace, &str) -> Vec<Effect>, cx: &mut Context<Self>| {
            let button = self.database_button(selector, label, ButtonLook::Plain, enabled, colors);
            button.when(enabled, |button| button.on_click(clicked(id, action, cx)))
        };
        let header = div()
            .id("database-query-header")
            .flex_none()
            .min_h(px(36.))
            .px(px(if page.narrow() { 4. } else { 8. }))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(4.))
            .overflow_x_scroll()
            .child(language)
            .child(div().flex_1())
            .children(bar.restore.then(|| button("database-restore", "Restore Draft", |workspace, text| workspace.restore_draft(text), cx)))
            .children(bar.open_crm.then(|| button("database-open-view", "Open UserView", |workspace, text| workspace.open_crm(text), cx)))
            .children(bar.source.map(|label| button("database-source", label, |workspace, text| workspace.source(text), cx)))
            .children(bar.publish.then(|| button("database-publish", "Publish\u{2026}", |workspace, text| workspace.publish(text), cx)))
            .child(
                button("database-open-editor", "Open in Editor", |workspace, text| workspace.open_in_editor(text), cx)
                    .relative()
                    .child(self.hover_target("database-open-editor-hover", HoverContent::Text("Open a Copy in IsleCode".into()), HoverOptions::mouse())),
            );
        let run = |selector: &'static str, label: String, look: ButtonLook, validate: bool, cx: &mut Context<Self>| {
            let button = self.database_button(selector, label, look, enabled, colors);
            button.when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.run_database_query(id, validate, window, cx))))
        };
        let context = session.context_line();
        let footer = div()
            .flex_none()
            .min_h(px(36.))
            .px(px(if page.narrow() { 4. } else { 8. }))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(4.))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(colors.muted).child(context.into_owned()))
            .children(bar.validate.then(|| run("database-validate", "Validate".into(), ButtonLook::Plain, true, cx)))
            .child(run("database-run", format!("{}  {RUN_SHORTCUT}", bar.run), ButtonLook::Primary, false, cx));
        let editor = self.database_query_editor(page, session, editor_height(page.work.editor_height, window), window, cx);
        let islands = self.database_islands();
        div()
            .flex_none()
            .min_w_0()
            .flex()
            .flex_col()
            .child(
                self.database_section("editor.background", colors)
                    .when(!islands, |section| section.border_b_1())
                    .child(header)
                    .child(div().relative().flex_none().min_w_0().child(measured(&page.work.painted_height, |bounds| bounds.size.height)).child(editor))
                    .child(footer),
            )
    }

    /// The last child of what comes after it, whose near edge it covers.
    fn database_sash(&self, page: &Page, sash: Sash, gap: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        let vertical = sash == Sash::Explorer;
        let (size, hover) = (self.sash_size(), self.sash_hover_size());
        let (offset, inset) = (px(-(gap + size) / 2.), px((size - hover) / 2.));
        let selector = if vertical { "database-explorer-sash" } else { "database-editor-sash" };
        let active = page.work.drag.as_ref().map(|drag| drag.sash).or(page.work.hovered) == Some(sash);
        let highlight = match vertical {
            true => div().absolute().top_0().bottom_0().left(inset).w(px(hover)),
            false => div().absolute().left_0().right_0().top(inset).h(px(hover)),
        };
        div()
            .id(selector)
            .debug_selector(move || selector.into())
            .occlude()
            .absolute()
            .map(|bar| match vertical {
                true => bar.top_0().bottom_0().left(offset).w(px(size)).cursor(CursorStyle::ResizeColumn),
                false => bar.left_0().right_0().top(offset).h(px(size)).cursor(CursorStyle::ResizeRow),
            })
            .children(self.sash_highlight(selector, active, highlight))
            .on_hover(cx.listener(move |workbench, over: &bool, window, cx| {
                let delay = workbench.sash_hover_delay();
                let Some(page) = workbench.database_pages.get_mut(id) else { return };
                page.work.hovered = None;
                page.work.hover = over.then(|| {
                    cx.spawn_in(window, async move |workbench, cx| {
                        cx.background_executor().timer(delay).await;
                        let _ = workbench.update(cx, |workbench, cx| {
                            if let Some(page) = workbench.database_pages.get_mut(id) {
                                page.work.hovered = Some(sash);
                                cx.notify();
                            }
                        });
                    })
                });
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                window.prevent_default();
                let Some(page) = workbench.database_pages.get_mut(id) else { return };
                let work = &mut page.work;
                if event.click_count == 2 {
                    // Back to the first size.
                    match sash {
                        Sash::Explorer => work.explorer_width = None,
                        Sash::Editor => work.editor_height = None,
                    }
                } else {
                    let (from, start) = match sash {
                        Sash::Explorer => (event.position.x, work.painted_width.get()),
                        Sash::Editor => (event.position.y, work.painted_height.get()),
                    };
                    work.drag = Some(Drag { sash, from: f32::from(from), start });
                }
                cx.notify();
            }))
    }
}
