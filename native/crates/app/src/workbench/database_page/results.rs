//! The results of a query or an object: the toolbar, the grid or the cards, the cell inspector, the structure and the
//! messages in their place. The workspace of the Databases panel and the object and result tabs both draw it.

use std::borrow::Cow;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    AnyElement, App, Bounds, ClickEvent, Context, Div, Entity, FocusHandle, Focusable, FontWeight, KeyDownEvent, ListAlignment, ListHorizontalSizingBehavior, ListState,
    Role, ScrollHandle, SharedString, Stateful, StyledText, Subscription, UniformListScrollHandle, Window, canvas, div, list, point, prelude::*, px, uniform_list,
};

use super::grid::{DataGrid, GridColors, GridEvent, Selected};
use super::logic::{self, Sort, Table};
use super::state::{self, Arrangement, Column, Effect, Message, MessageAction, ObjectTab, ObjectView, ResultData, ResultsBar, STRUCTURE_HEADERS, Screen, Structure, Workspace};
use super::{ButtonLook, Colors, Content, DatabaseField, Page, PageId, Workbench};
use crate::input_box::InputBox;
use crate::menus::MenuAction;
use crate::theme::{color_mix, make_opaque};
use crate::workbench::context_menu::ItemRun;
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::islands::CARD_RADIUS;
use crate::workbench::layout::Part;
use crate::workbench::list_scroll::{ListId, ListScroller};
use crate::workbench::part_view::CachedPart;
use crate::workbench::text_selection::TextSurface;

const STRUCTURE_ROW: f32 = 28.;
/// A longer text of the structure is cut, with the whole of it in its hover.
const MAX_STRUCTURE_COLUMN: f32 = 420.;
const CODE_SIZE: f32 = 12.;
const KEY_SCROLL: f32 = 40.;

/// The selectable texts of a page. Two pages on screen must not share one, and a surface has a static name.
const SURFACES: [TextSurface; 8] = ["database-0", "database-1", "database-2", "database-3", "database-4", "database-5", "database-6", "database-7"];

fn surface(id: PageId) -> TextSurface {
    SURFACES[id.0 as usize % SURFACES.len()]
}

/// What scrolls in the workspace and the results, apart from the grid, which scrolls itself.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum DatabaseList {
    Cards,
    Structure,
    Value,
    /// The explorer's rows.
    Objects,
}

/// What takes the focus by a key or an action, not only by a press.
#[derive(Clone, Copy)]
enum Target {
    Data,
    Structure,
    StructurePane,
    Value,
}

/// The selected cell in the inspector. Made once for each cell: a value can be long JSON.
pub(super) struct Inspected {
    cell: Selected,
    pub(super) title: SharedString,
    pub(super) detail: String,
    is_null: bool,
    pub(super) text: SharedString,
}

/// The grid of one result, kept while another session is on screen, with its scroll position and column widths.
pub(super) struct Shown {
    pub(super) grid: Entity<DataGrid>,
    pub(super) inspected: RefCell<Option<Inspected>>,
    _events: Subscription,
}

struct StructureLayout {
    columns: Rc<[Column]>,
    family: &'static str,
    widths: [f32; 5],
}

/// What the results keep between frames.
pub(super) struct Results {
    /// By session. A tab has one result, under the empty name.
    pub(super) shown: HashMap<String, Shown>,
    focus: [OnceCell<FocusHandle>; 4],
    pub(super) cards: ListState,
    structure: UniformListScrollHandle,
    layout: RefCell<Option<StructureLayout>>,
    value: ScrollHandle,
}

impl Default for Results {
    fn default() -> Self {
        Self {
            shown: HashMap::new(),
            focus: Default::default(),
            cards: ListState::new(0, ListAlignment::Top, px(200.)),
            structure: UniformListScrollHandle::new(),
            layout: RefCell::default(),
            value: ScrollHandle::new(),
        }
    }
}

impl Results {
    fn focus(&self, target: Target, cx: &App) -> &FocusHandle {
        self.focus[target as usize].get_or_init(|| cx.focus_handle())
    }
}

/// What both kinds of page show, borrowed from their state.
struct Section<'a> {
    /// The session, empty in a tab.
    key: &'a str,
    /// The heading, the production mark and the buttons that only a tab has.
    tab: Option<&'a ObjectTab>,
    /// A request runs, and the workspace takes no other.
    locked: bool,
    bar: ResultsBar,
    view: ObjectView,
    result: Option<&'a ResultData>,
    arrangement: &'a Arrangement,
    stats: Cow<'static, str>,
    tooltip: Option<Cow<'static, str>>,
    message: &'a Message,
    action: Option<&'static str>,
    structure: Option<&'a Structure>,
    structure_text: Option<Cow<'static, str>>,
    inspecting: bool,
    inspector: bool,
    /// How many records the form view shows.
    cards: Option<usize>,
}

impl Page {
    fn section(&self) -> Option<Section<'_>> {
        Some(match &self.content {
            Content::Tab(tab) => Section {
                key: "",
                tab: Some(tab),
                locked: false,
                bar: ResultsBar { tabs: tab.has_structure, filter: tab.has_rows(), ask: tab.shows_ask(), slow: tab.slow().is_some(), presentation: None, inspect: tab.has_rows(), copy: tab.has_rows() },
                view: tab.view,
                result: tab.result.as_ref(),
                arrangement: &tab.arrangement,
                stats: tab.stats_line(),
                tooltip: tab.stats_tooltip().map(Cow::Borrowed),
                message: &tab.message,
                action: (tab.message.action == Some(MessageAction::Connect)).then_some("Connect"),
                structure: tab.structure.as_ref(),
                structure_text: tab.structure_text(),
                inspecting: tab.inspecting,
                inspector: tab.shows_inspector(),
                cards: None,
            },
            Content::Panel(workspace) => {
                let Screen::Work(session) = workspace.screen() else { return None };
                Section {
                    key: &session.id,
                    tab: None,
                    locked: session.busy,
                    bar: session.results_bar(workspace.askable),
                    view: session.view,
                    result: session.result.as_ref(),
                    arrangement: &session.arrangement,
                    stats: session.stats_line(),
                    tooltip: Some(session.stats_tooltip().into()),
                    message: &session.message,
                    action: (workspace.askable && session.message.action == Some(MessageAction::Ask)).then_some("Ask Agent"),
                    structure: session.structure.as_ref(),
                    structure_text: session.structure_text(),
                    inspecting: session.inspecting,
                    inspector: session.shows_inspector(),
                    cards: session.cards.then_some(session.cards_shown),
                }
            }
        })
    }

    pub(super) fn shown(&self) -> Option<&Shown> {
        self.results.shown.get(self.section()?.key)
    }

    fn set_inspecting(&mut self, inspecting: bool) {
        match &mut self.content {
            Content::Panel(workspace) => workspace.set_inspecting(inspecting),
            Content::Tab(tab) => tab.inspecting = inspecting,
        }
    }

    fn copy(&self, text: &str) -> Vec<Effect> {
        match &self.content {
            Content::Panel(workspace) => workspace.copy(text),
            Content::Tab(tab) => tab.copy(text),
        }
    }
}

/// What the Copy menu writes of the rows shown, in their order.
type Export = fn(&Table, &[u32]) -> String;

// State.
impl Workbench {
    /// ShowResult, Switched, Forget and Ask, for the panel and for the tabs.
    pub(super) fn apply_results_effect(&mut self, id: PageId, effect: &Effect, _window: &mut Window, cx: &mut Context<Self>) {
        match effect {
            Effect::ShowResult => self.show_database_result(id, cx),
            Effect::Switched => self.text_selection.collapse_in(surface(id)),
            Effect::Forget(session) => {
                if let Some(page) = self.database_pages.get_mut(id) {
                    page.results.shown.remove(session);
                }
            }
            Effect::Ask { session, kind, object, query, hint } => {
                let draft = logic::ask_draft(*kind, object, query, hint.as_deref());
                self.post_database(id, state::ask_message(session.as_deref(), &draft));
            }
            _ => {}
        }
    }

    /// Makes the grid of the result on screen, or takes the one it has.
    fn show_database_result(&mut self, id: PageId, cx: &mut Context<Self>) {
        self.text_selection.collapse_in(surface(id));
        let Some(page) = self.database_pages.get(id) else { return };
        let Some(section) = page.section() else { return };
        let key = section.key.to_owned();
        let (filter, sort) = (section.arrangement.filter.clone(), section.arrangement.sort);
        let table = section.result.filter(|result| result.columns > 0).map(|result| result.table.clone());
        let kept = matches!((page.results.shown.get(&key), &table), (Some(shown), Some(table)) if Rc::ptr_eq(shown.grid.read(cx).table(), table));
        let made = table.filter(|_| !kept).map(|table| {
            // The first draw sets the colors, and the font where no editor resolved it yet.
            let grid = cx.new(|cx| DataGrid::new(table, GridColors::default(), self.global_editor_font_info().family.into(), cx));
            grid.update(cx, |grid, cx| {
                grid.set_sort(sort.map(|(column, descending)| Sort { column, descending }), cx);
                grid.set_filter(&filter, cx);
            });
            // Without a window: a page can move to another one, and the first can close.
            let events = cx.subscribe(&grid, move |workbench, _, event: &GridEvent, cx| workbench.database_grid_event(id, event, cx));
            Shown { grid, inspected: RefCell::default(), _events: events }
        });
        let page = self.database_pages.get_mut(id).expect("read above");
        page.results.cards.reset(0);
        page.results.value.set_offset(point(px(0.), px(0.)));
        if !kept {
            match made {
                Some(shown) => page.results.shown.insert(key, shown),
                None => page.results.shown.remove(&key),
            };
        }
        let input = page.input_mut(DatabaseField::RowFilter);
        if input.input.value != filter {
            input.input = InputBox::default();
            input.input.set_value(filter);
        }
    }

    fn database_grid_event(&mut self, id: PageId, event: &GridEvent, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        match event {
            GridEvent::Sorted(_) => self.arrange_database_rows(id, cx),
            GridEvent::Open => {
                page.set_inspecting(true);
                self.notify_database_page(id, cx);
            }
            GridEvent::Selected(_) => {
                if page.section().is_some_and(|section| section.inspector) {
                    page.results.value.set_offset(point(px(0.), px(0.)));
                    self.text_selection.collapse_in(surface(id));
                    self.notify_database_page(id, cx);
                }
            }
            GridEvent::Copy(text) => {
                for effect in page.copy(text) {
                    if let Effect::Post(message) = effect {
                        self.post_database(id, message);
                    }
                }
            }
        }
    }

    /// The text of the row filter changed.
    pub(super) fn filter_database_rows(&mut self, id: PageId, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id) else { return };
        let filter = &page.input(DatabaseField::RowFilter).input.value;
        // Moving the caret edits the input too.
        if page.section().is_none_or(|section| section.arrangement.filter == *filter) {
            return;
        }
        let Some(grid) = page.shown().map(|shown| shown.grid.clone()) else { return };
        grid.update(cx, |grid, cx| grid.set_filter(filter, cx));
        self.arrange_database_rows(id, cx);
    }

    /// The state takes the grid's order, which the statistics and the cards follow.
    fn arrange_database_rows(&mut self, id: PageId, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let Some(shown) = page.shown() else { return };
        let grid = shown.grid.read(cx);
        let (sort, count) = (grid.sort().map(|sort| (sort.column, sort.descending)), grid.order().len());
        let filter = page.input(DatabaseField::RowFilter).input.value.clone();
        match &mut page.content {
            Content::Panel(workspace) => workspace.arranged(&filter, sort, count),
            Content::Tab(tab) => tab.arranged(&filter, sort, count),
        }
        page.results.cards.reset(0);
        let stats = page.section().filter(|_| page.visible).map(|section| section.stats);
        if let Some(stats) = stats {
            self.aria_status(&stats);
        }
        self.notify_database_page(id, cx);
    }

    /// Draws the page again, alone when the editor part shows it.
    fn notify_database_page(&self, id: PageId, cx: &mut Context<Self>) {
        let group = self.database_pages.get(id).and_then(|page| self.webview_editor_group(&page.handle));
        let part = group.and_then(|(group, _)| self.part_of_group(group)).filter(|part| *part == crate::workbench::editor_groups::MAIN_PART);
        match part.and_then(|_| self.part_views.get(&CachedPart::Grid(Part::Editor))) {
            Some(view) => App::notify(cx, view.entity_id()),
            None => cx.notify(),
        }
    }

    /// Copy while a grid has the focus: the keybinding takes the key before the grid sees it.
    pub(in crate::workbench) fn copy_database_cell(&mut self, window: &Window, cx: &mut Context<Self>) -> bool {
        let focused = self.database_pages.pages.iter().filter_map(Page::shown).find(|shown| shown.grid.focus_handle(cx).is_focused(window));
        let Some(grid) = focused.map(|shown| shown.grid.clone()) else { return false };
        grid.update(cx, |grid, cx| grid.copy(cx));
        true
    }

    pub(in crate::workbench) fn database_list_scroller(&self, id: PageId, list: DatabaseList) -> ListScroller {
        let Some(page) = self.database_pages.get(id) else { return ListScroller::Div(ScrollHandle::new()) };
        match list {
            DatabaseList::Cards => ListScroller::List(page.results.cards.clone()),
            DatabaseList::Structure => ListScroller::Div(page.results.structure.0.borrow().base_handle.clone()),
            DatabaseList::Value => ListScroller::Div(page.results.value.clone()),
            DatabaseList::Objects => {
                let session = match &page.content {
                    Content::Panel(workspace) => workspace.session(),
                    Content::Tab(_) => None,
                };
                ListScroller::Div(session.and_then(|session| page.work.explorer_scroll(&session.id)).unwrap_or_default())
            }
        }
    }

    fn act_on_results(
        &mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>, panel: impl FnOnce(&mut Workspace, &str) -> Vec<Effect>, tab: impl FnOnce(&mut ObjectTab) -> Vec<Effect>,
    ) {
        let Some(page) = self.database_pages.get(id) else { return };
        let text = self.database_editor_text(page);
        self.act_in_database_page(id, window, cx, |page| match &mut page.content {
            Content::Panel(workspace) => panel(workspace, &text),
            Content::Tab(content) => tab(content),
        });
    }

    fn show_database_tab(&mut self, id: PageId, view: ObjectView, window: &mut Window, cx: &mut Context<Self>) {
        self.act_on_results(id, window, cx, |workspace, text| workspace.show_tab(view, text), |tab| tab.show_tab(view));
    }

    fn close_database_inspector(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>) {
        self.act_in_database_page(id, window, cx, |page| {
            page.set_inspecting(false);
            Vec::new()
        });
        let grid = self.database_pages.get(id).and_then(Page::shown).map(|shown| shown.grid.focus_handle(cx));
        if let Some(focus) = grid {
            self.focus_in_database_page(id, focus, window, cx);
        }
    }

    fn copy_database_rows(&mut self, id: PageId, export: Export, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shown) = self.database_pages.get(id).and_then(Page::shown) else { return };
        let grid = shown.grid.read(cx);
        let text = export(grid.table(), grid.order());
        self.act_in_database_page(id, window, cx, |page| page.copy(&text));
    }

    fn copy_inspected_value(&mut self, id: PageId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(grid) = self.database_pages.get(id).and_then(Page::shown).map(|shown| shown.grid.read(cx)) else { return };
        let Some(Selected { row, column }) = grid.selected() else { return };
        let table = grid.table().clone();
        let value = table.rows[row][column].as_deref();
        self.act_on_results(id, window, cx, |workspace, _| workspace.copy_value(value), |tab| tab.copy_value(value));
    }

    /// The arrow, Page, Home and End keys of a pane that only scrolls.
    fn database_scroll_key(&mut self, id: PageId, list: DatabaseList, event: &KeyDownEvent, cx: &mut Context<Self>) {
        if event.keystroke.modifiers.modified() {
            return;
        }
        let list = ListId::Database(id, list);
        let scroller = self.list_scroller(list);
        let (at, max) = (scroller.position(), scroller.max_position());
        let page = (f32::from(scroller.bounds().size.height) - KEY_SCROLL).max(KEY_SCROLL);
        let to = match event.keystroke.key.as_str() {
            "up" => point(at.x, at.y - KEY_SCROLL),
            "down" => point(at.x, at.y + KEY_SCROLL),
            "left" => point(at.x - KEY_SCROLL, at.y),
            "right" => point(at.x + KEY_SCROLL, at.y),
            "pageup" => point(at.x, at.y - page),
            "pagedown" => point(at.x, at.y + page),
            "home" => point(at.x, 0.),
            "end" => point(at.x, max.y),
            _ => return,
        };
        self.set_list_scroll(list, to, cx);
        cx.stop_propagation();
    }
}

// Drawing.
impl Workbench {
    fn database_grid_colors(&self, colors: Colors) -> GridColors {
        let surface = self.theme.color("panel.background").unwrap_or(colors.background);
        GridColors {
            surface,
            foreground: colors.foreground,
            muted: colors.muted,
            line: colors.line,
            header: self.database_soft(colors),
            gutter: surface,
            hover: self.theme.color("list.hoverBackground"),
            selection: self.theme.color("list.inactiveSelectionBackground"),
            accent: colors.accent,
            link: colors.link,
            slider: self.color("scrollbarSlider.background"),
            slider_hover: self.color("scrollbarSlider.hoverBackground"),
            slider_active: self.color("scrollbarSlider.activeBackground"),
        }
    }

    /// Under the headers and the names of a card.
    fn database_soft(&self, colors: Colors) -> gpui::Rgba {
        match self.theme.color("editor.lineHighlightBackground").filter(|color| self.islands_design() && color.a > 0.) {
            Some(color) => make_opaque(color, colors.background),
            None => color_mix(colors.foreground, 0.05, colors.background),
        }
    }

    /// The whole results section, for both kinds of page.
    pub(super) fn database_results(&self, page: &Page, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(section) = page.section() else { return div().into_any_element() };
        self.text_selection.begin(surface(page.id));
        let id = page.id;
        let high_contrast = self.theme.kind.is_high_contrast();
        let islands = self.islands_design() && !high_contrast;
        let inspector = section.inspector;
        let body = match section.view {
            ObjectView::Data => self.database_data(page, &section, colors, window, cx),
            ObjectView::Structure => self.database_structure(page, &section, colors, window, cx),
        };
        let mut results = div()
            .id("database-results")
            .debug_selector(|| "database-results".into())
            .role(Role::Group)
            .aria_label(if section.tab.is_some() { "Data" } else { "Results" })
            .relative()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_hidden()
            .flex()
            .flex_col()
            .border_1()
            .border_color(if islands { self.island_card_border("panel.background") } else { colors.outline })
            .when(islands, |results| results.rounded(px(CARD_RADIUS)))
            .bg(self.theme.color("panel.background").unwrap_or(colors.background))
            .child(self.database_results_bar(page, &section, colors, window, cx))
            .child(body);
        if inspector {
            results = results.on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    workbench.close_database_inspector(id, window, cx);
                    cx.stop_propagation();
                }
            }));
        }
        results.when(islands, |results| results.child(self.island_bottom_corners(window))).into_any_element()
    }

    fn database_results_bar(&self, page: &Page, section: &Section, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let (id, bar, narrow, enabled) = (page.id, section.bar, page.narrow(), !section.locked);
        let button = |selector: &'static str, label: &'static str| self.database_button(selector, label, ButtonLook::Plain, enabled, colors);
        let title = match section.tab {
            Some(tab) => Some(SharedString::from(tab.heading().to_owned())),
            None => (!bar.tabs).then(|| "Results".into()),
        };
        let title = title.map(|title| {
            div()
                .id("database-results-title")
                .debug_selector(|| "database-results-title".into())
                .role(Role::Heading)
                .aria_level(2)
                .aria_label(title.clone())
                .relative()
                .min_w_0()
                .max_w(px(320.))
                .px(px(4.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(div().truncate().child(title.clone()))
                .child(self.cut_off_text_hover(("database-results-title", id.0 as usize), title, HoverOptions::mouse()))
        });
        let production = section.tab.is_some_and(|tab| tab.production).then(|| self.database_badge("Production", colors));
        let tabs = bar.tabs.then(|| self.database_object_tabs(page, section, enabled, colors, cx));
        let stats = (section.view == ObjectView::Data).then(|| {
            let hover = section.tooltip.clone().filter(|text| !text.is_empty());
            let hover = hover.map(|text| self.hover_target(("database-stats", id.0 as usize), HoverContent::Text(text.into_owned()), HoverOptions::mouse()));
            let text: SharedString = section.stats.clone().into();
            div()
                .id("database-stats")
                .debug_selector(|| "database-stats".into())
                .role(Role::Status)
                .aria_label(text.clone())
                .relative()
                .size_full()
                .child(div().truncate().child(text))
                .children(hover)
        });
        // The statistics give way first, then the buttons wrap.
        let stats = div().flex_1().flex_basis(px(80.)).min_w(px(80.)).text_size(px(12.)).text_color(colors.muted).children(stats);
        let filter = bar.filter.then(|| {
            let input = self.database_input(page, DatabaseField::RowFilter, "Filter loaded rows", "Filter rows\u{2026}", colors, window, cx);
            if narrow { div().w_full().child(input) } else { div().flex_basis(px(180.)).min_w(px(96.)).flex_shrink_1().child(input) }
        });
        let (filter, wide_filter) = if narrow { (filter, None) } else { (None, filter) };
        let ask = bar.ask.then(|| {
            button("database-ask", "Ask Agent").when(enabled, |button| {
                button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_on_results(id, window, cx, Workspace::ask, |tab| tab.ask())))
            })
        });
        let analyze = bar.slow.then(|| {
            button("database-analyze", "Analyze with Agent").when(enabled, |button| {
                button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_on_results(id, window, cx, Workspace::ask_slow, |tab| tab.ask_slow())))
            })
        });
        let presentation = bar.presentation.map(|label| {
            button("database-presentation", label).when(enabled, |button| {
                button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    workbench.act_in_workspace(id, window, cx, |workspace, _| {
                        workspace.toggle_cards();
                        Vec::new()
                    });
                }))
            })
        });
        let query = section.tab.is_some_and(|tab| tab.has_query).then(|| {
            button("database-new-query", "New Query").on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_on_results(id, window, cx, |_, _| Vec::new(), |tab| tab.query())))
        });
        let inspecting = section.inspecting;
        let inspect = bar.inspect.then(|| {
            button("database-inspect", "Inspector")
                .aria_toggled(if inspecting { gpui::Toggled::True } else { gpui::Toggled::False })
                .when(inspecting, |button| button.bg(self.theme.color("inputOption.activeBackground").unwrap_or(colors.hover)))
                .when(enabled, |button| {
                    button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                        workbench.act_in_database_page(id, window, cx, |page| {
                            page.set_inspecting(!inspecting);
                            Vec::new()
                        });
                    }))
                })
        });
        let copy = bar.copy.then(|| match section.tab {
            Some(_) => button("database-copy", "Copy CSV")
                .relative()
                .child(self.hover_target(("database-copy", id.0 as usize), HoverContent::Text("Copy the rows shown as CSV".into()), HoverOptions::mouse()))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.copy_database_rows(id, logic::to_csv, window, cx))),
            None => {
                let bounds = Rc::new(Cell::new(Bounds::default()));
                let measured = bounds.clone();
                button("database-copy", "Copy")
                    .relative()
                    .child(canvas(move |bounds, _, _| measured.set(bounds), |_, _, _, _| {}).absolute().size_full())
                    .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.show_database_copy_menu(id, bounds.get(), window, cx))))
            }
        });
        let refresh = section.tab.map(|tab| {
            let enabled = !tab.busy;
            self.database_icon_button("database-refresh", "refresh", tab.refresh_label(), enabled, colors)
                .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_on_results(id, window, cx, |_, _| Vec::new(), ObjectTab::refresh))))
        });
        div()
            .flex_none()
            .min_h(px(36.))
            .px(px(if narrow { 4. } else { 8. }))
            .py(px(4.))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .border_b_1()
            .border_color(colors.line)
            .children(title)
            .children(refresh)
            .children(production)
            .children(tabs)
            .child(stats)
            .children(wide_filter)
            .children(analyze)
            .children(ask)
            .children(presentation)
            .children(query)
            .children(inspect)
            .children(copy)
            .children(filter)
    }

    /// Data and Structure: one tab stop, and the arrows move between the two.
    fn database_object_tabs(&self, page: &Page, section: &Section, enabled: bool, colors: Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, view) = (page.id, section.view);
        let radius = px(if self.islands_layout() { 6. } else { 4. });
        let border = self.theme.color("contrastActiveBorder").unwrap_or(gpui::transparent_black().into());
        let tab = |label: &'static str, selector: &'static str, target: Target, shows: ObjectView, cx: &mut Context<Self>| {
            let selected = view == shows;
            div()
                .id(selector)
                .debug_selector(move || selector.into())
                .role(Role::Tab)
                .aria_label(label)
                .aria_selected(selected)
                .aria_disabled(!enabled)
                .track_focus(&page.results.focus(target, cx).clone().tab_stop(selected))
                .h(px(26.))
                .px(px(8.))
                .flex()
                .items_center()
                .rounded(radius)
                .border_1()
                .border_color(if selected { border } else { colors.outline })
                .map(|tab| if selected { tab.bg(colors.hover).font_weight(FontWeight::SEMIBOLD) } else { tab.text_color(colors.muted) })
                .focus_visible(move |tab| tab.border_color(colors.accent))
                .map(|tab| match enabled {
                    false => tab.opacity(0.5),
                    true => tab
                        .cursor_pointer()
                        .hover(move |tab| tab.bg(colors.hover))
                        .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.show_database_tab(id, shows, window, cx))),
                })
                .child(label)
        };
        let tabs = [tab("Data", "database-tab-data", Target::Data, ObjectView::Data, cx), tab("Structure", "database-tab-structure", Target::Structure, ObjectView::Structure, cx)];
        div().id("database-tabs").role(Role::TabList).aria_label("Object details").flex_none().flex().gap(px(4.)).children(tabs).when(enabled, |tabs| {
            tabs.on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, window, cx| {
                if !matches!(event.keystroke.key.as_str(), "left" | "right") || event.keystroke.modifiers.modified() {
                    return;
                }
                let (other, target) = if view == ObjectView::Data { (ObjectView::Structure, Target::Structure) } else { (ObjectView::Data, Target::Data) };
                workbench.show_database_tab(id, other, window, cx);
                if let Some(focus) = workbench.database_pages.get(id).map(|page| page.results.focus(target, cx).clone()) {
                    workbench.focus_in_database_page(id, focus, window, cx);
                }
                cx.stop_propagation();
            }))
        })
    }

    fn show_database_copy_menu(&mut self, id: PageId, anchor: Bounds<gpui::Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let exports: [(&str, Export); 3] = [("Copy as CSV", logic::to_csv), ("Copy as Markdown", logic::to_markdown), ("Copy as JSON", logic::to_json)];
        let mut runs: HashMap<String, ItemRun> = HashMap::new();
        let actions = exports.into_iter().enumerate().map(|(index, (title, export))| {
            let item = format!("_isle.databases.copy.{index}");
            runs.insert(item.clone(), Rc::new(move |workbench, window, cx| workbench.copy_database_rows(id, export, window, cx)));
            MenuAction::Command { id: item, title: title.into(), enabled: true, checked: false, alt: None }
        }).collect();
        self.show_dropdown_menu_actions(actions, &Default::default(), anchor, Vec::new(), window, cx);
        if let Some(menu) = &mut self.context_menu {
            menu.item_runs = runs;
        }
    }

    fn database_data(&self, page: &Page, section: &Section, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let shown = page.results.shown.get(section.key);
        // Below the grid's header, which stays while no row matches.
        let mut top = 0.;
        let rows = shown.map(|shown| {
            let (theme, font) = (self.database_grid_colors(colors), self.global_editor_font(window).family);
            shown.grid.update(cx, |grid, cx| {
                grid.set_colors(theme, cx);
                grid.set_font(font.into(), cx);
            });
            match section.cards {
                Some(limit) => self.database_cards(page, shown, limit, colors, cx).into_any_element(),
                None => {
                    top = shown.grid.read(cx).header_height();
                    shown.grid.clone().into_any_element()
                }
            }
        });
        let message = (!section.message.text.is_empty()).then(|| self.database_message(page, section, top, colors, window, cx));
        let inspector = shown.filter(|_| section.inspector).map(|shown| self.database_inspector(page, shown, colors, window, cx));
        div()
            .id("database-data")
            .when(section.bar.tabs, |pane| pane.role(Role::TabPanel).aria_label("Data"))
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .when(page.narrow(), |pane| pane.flex_col())
            .child(div().relative().flex_1().min_w_0().min_h_0().flex().flex_col().children(rows).children(message))
            .children(inspector)
    }

    fn database_message(&self, page: &Page, section: &Section, top: f32, colors: Colors, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        let detail = section.message.detail.clone().map(|detail| {
            let detail = SharedString::from(detail);
            let text = StyledText::new(detail.clone());
            let selection = self.selectable_text(surface(id), text.layout(), detail, "\n");
            let block = div()
                .relative()
                .max_w(px(420.))
                .text_size(px(CODE_SIZE))
                .font_family(self.global_editor_font(window).family)
                .text_color(self.foreground_or("errorForeground"))
                .cursor_text()
                .child(selection)
                .child(text);
            self.text_selection_root(surface(id), block, cx)
        });
        let action = section.action.map(|label| {
            let enabled = !section.locked;
            self.database_button("database-message-action", label, ButtonLook::Secondary, enabled, colors)
                .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_on_results(id, window, cx, Workspace::ask_error, |tab| tab.run()))))
        });
        div()
            .id("database-message")
            .debug_selector(|| "database-message".into())
            .role(Role::Group)
            .aria_label(match &section.message.detail {
                Some(detail) => format!("{} {detail}", section.message.text),
                None => section.message.text.to_string(),
            })
            .absolute()
            .top(px(top))
            .left_0()
            .right_0()
            .bottom_0()
            .overflow_y_scroll()
            .child(
                div()
                    .min_h_full()
                    .p(px(24.))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(8.))
                    .text_center()
                    .child(div().max_w(px(420.)).text_color(colors.muted).child(section.message.text.clone()))
                    .children(detail)
                    .children(action),
            )
    }

    /// The records of a form, windowed: a record with long values can be taller than the page.
    fn database_cards(&self, page: &Page, shown: &Shown, limit: usize, colors: Colors, cx: &mut Context<Self>) -> Div {
        let id = page.id;
        let grid = shown.grid.read(cx);
        let rows = grid.order().len();
        // One line for each field, until a record is measured: the scrollbar and the end of the list need a height.
        let height = px(grid.table().columns.len() as f32 * 27. + 10.);
        let records = rows.min(limit);
        // The last item is Show More.
        let count = records + usize::from(records < rows);
        let state = &page.results.cards;
        match state.item_count() {
            drawn if drawn == count => {}
            drawn if 0 < drawn && drawn < count => state.splice(drawn - 1..drawn, count - drawn + 1),
            _ => state.reset_with_uniform_height(count, height),
        }
        let items = list(state.clone(), cx.processor(move |workbench: &mut Workbench, index: usize, window, cx| workbench.database_card_item(id, index, records, colors, window, cx)));
        div()
            .relative()
            .flex_1()
            .min_h_0()
            .debug_selector(|| "database-cards".into())
            .child(items.size_full())
            .child(self.list_scroll_layer(ListId::Database(id, DatabaseList::Cards), cx))
    }

    fn database_card_item(&self, id: PageId, index: usize, records: usize, colors: Colors, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(shown) = self.database_pages.get(id).and_then(Page::shown) else { return div().into_any_element() };
        if index >= records {
            let more = self
                .database_button("database-more-cards", "Show More", ButtonLook::Plain, true, colors)
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    workbench.act_in_workspace(id, window, cx, |workspace, _| {
                        workspace.show_more_cards();
                        Vec::new()
                    });
                }));
            return div().py(px(8.)).flex().justify_center().child(more).into_any_element();
        }
        let grid = shown.grid.read(cx);
        let Some(&row) = grid.order().get(index) else { return div().into_any_element() };
        let table = grid.table();
        let radius = px(self.ui_radius(8.));
        let (soft, family) = (self.database_soft(colors), self.global_editor_font(window).family);
        let last = table.columns.len().saturating_sub(1);
        let fields = table.columns.iter().zip(&table.rows[row as usize]).enumerate().map(|(column, (name, value))| {
            div()
                .flex()
                .when(column < last, |field| field.border_b_1().border_color(colors.line))
                .child(
                    div()
                        .w(gpui::relative(0.3))
                        .min_w(px(80.))
                        .flex_none()
                        .px(px(12.))
                        .py(px(4.))
                        .bg(soft)
                        .text_color(colors.muted)
                        .when(column == 0, |name| name.rounded_tl(radius))
                        .when(column == last, |name| name.rounded_bl(radius))
                        .child(name.clone()),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .px(px(12.))
                        .py(px(4.))
                        .font_family(family)
                        .when(value.is_none(), |field| field.italic().text_color(colors.muted))
                        .child(SharedString::from(value.as_deref().unwrap_or("NULL").to_owned())),
                )
        });
        let card = div()
            .id(("database-card", row as usize))
            .debug_selector(move || format!("database-card-{index}"))
            .role(Role::Group)
            .aria_label(format!("Row {}", row + 1))
            .when(window.is_a11y_active(), |card| {
                let text = table.columns.iter().zip(&table.rows[row as usize]).map(|(name, value)| format!("{name}: {}", value.as_deref().map_or("NULL".into(), |value| logic::one_line(value, 200))));
                card.aria_description(text.collect::<Vec<_>>().join(", "))
            })
            .border_1()
            .border_color(colors.line)
            .rounded(radius)
            .children(fields);
        div().px(px(8.)).pt(px(8.)).when(index + 1 == records, |item| item.pb(px(8.))).child(card).into_any_element()
    }

    /// Beside the grid, or below it in a narrow page.
    fn database_inspector(&self, page: &Page, shown: &Shown, colors: Colors, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        let grid = shown.grid.read(cx);
        let mut inspected = shown.inspected.borrow_mut();
        if grid.selected() != inspected.as_ref().map(|inspected| inspected.cell) {
            *inspected = grid.selected().zip(grid.inspected()).map(|(cell, value)| Inspected {
                cell,
                title: value.column,
                detail: value.kind.map(|kind| format!("{kind} \u{b7} ")).unwrap_or_default() + &format!("row {}", value.row),
                is_null: value.is_null,
                text: value.text.into(),
            });
        }
        let (title, detail, text, muted) = match &*inspected {
            Some(value) => (value.title.clone(), value.detail.clone(), value.text.clone(), value.is_null),
            None => ("No cell selected".into(), String::new(), "Select a cell to see its full value.".into(), false),
        };
        let has_cell = inspected.is_some();
        let copy = has_cell.then(|| {
            self.database_button("database-copy-value", "Copy", ButtonLook::Plain, true, colors)
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.copy_inspected_value(id, window, cx)))
        });
        let close = self
            .database_button("database-close-inspector", "Close", ButtonLook::Plain, true, colors)
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.close_database_inspector(id, window, cx)));
        let styled = StyledText::new(text.clone());
        let selection = self.selectable_text(surface(id), styled.layout(), text.clone(), "\n");
        let content = div()
            .relative()
            .px(px(12.))
            .py(px(8.))
            .text_size(px(CODE_SIZE))
            .line_height(px(19.))
            .font_family(self.global_editor_font(window).family)
            .when(muted, |value| value.italic().text_color(colors.muted))
            // The selection is painted over the text's own box, inside the padding.
            .child(div().relative().child(selection).child(styled));
        let value = div()
            .id("database-value")
            .debug_selector(|| "database-value".into())
            .role(Role::Document)
            .aria_label(format!("{title} value"))
            .when(window.is_a11y_active(), |value| value.aria_value(text))
            .track_focus(&page.results.focus(Target::Value, cx).clone().tab_stop(true))
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&page.results.value)
            .cursor_text()
            .border_1()
            .border_color(gpui::transparent_black())
            .focus_visible(move |value| value.border_color(colors.accent))
            .on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, _, cx| workbench.database_scroll_key(id, DatabaseList::Value, event, cx)))
            .child(content);
        let value = self.text_selection_root(surface(id), value, cx);
        let bar = div()
            .flex_none()
            .min_h(px(36.))
            .px(px(8.))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(4.))
            .border_b_1()
            .border_color(colors.line)
            .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(title))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(colors.muted).child(detail))
            .children(copy)
            .child(close);
        div()
            .id("database-inspector")
            .debug_selector(|| "database-inspector".into())
            .role(Role::Group)
            .aria_label("Cell inspector")
            .flex()
            .flex_col()
            .flex_none()
            .min_w_0()
            .min_h_0()
            .border_color(colors.line)
            .map(|pane| if page.narrow() { pane.h(gpui::relative(0.5)).border_t_1() } else { pane.w(gpui::relative(0.45)).max_w(px(360.)).border_l_1() })
            .child(bar)
            .child(div().relative().flex_1().min_h_0().child(value).child(self.list_scroll_layer(ListId::Database(id, DatabaseList::Value), cx)))
    }

    fn database_structure(&self, page: &Page, section: &Section, colors: Colors, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        let pane = div()
            .id("database-structure")
            .debug_selector(|| "database-structure".into())
            .role(Role::TabPanel)
            .aria_label("Structure")
            .track_focus(&page.results.focus(Target::StructurePane, cx).clone().tab_stop(true))
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .border_1()
            .border_color(gpui::transparent_black())
            .focus_visible(move |pane| pane.border_color(colors.accent))
            .on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, _, cx| workbench.database_scroll_key(id, DatabaseList::Structure, event, cx)));
        if let Some(text) = &section.structure_text {
            return pane.child(div().p(px(24.)).text_center().text_color(colors.muted).child(text.clone()));
        }
        let Some(columns) = section.structure.and_then(Structure::columns) else { return pane };
        let family = self.global_editor_font(window).family;
        let widths = {
            let mut layout = page.results.layout.borrow_mut();
            match &*layout {
                Some(layout) if Rc::ptr_eq(&layout.columns, columns) && layout.family == family => layout.widths,
                _ => {
                    let widths = structure_widths(columns, family, cx);
                    // Another object's columns start at the top.
                    page.results.structure.0.borrow().base_handle.set_offset(point(px(0.), px(0.)));
                    *layout = Some(StructureLayout { columns: columns.clone(), family, widths });
                    widths
                }
            }
        };
        let total: f32 = widths.iter().sum();
        let scroll = &page.results.structure;
        let left = scroll.0.borrow().base_handle.offset().x;
        let headings = STRUCTURE_HEADERS.iter().zip(widths).enumerate().map(|(index, (label, width))| {
            structure_cell(width).id(("database-structure-heading", index)).role(Role::ColumnHeader).aria_label(*label).aria_column_index(index).child(*label)
        });
        let heading = div()
            .relative()
            .flex_none()
            .overflow_hidden()
            .h(px(STRUCTURE_ROW))
            .bg(self.database_soft(colors))
            .border_b_1()
            .border_color(colors.line)
            .font_weight(FontWeight::SEMIBOLD)
            .child(div().id("database-structure-headings").role(Role::Row).aria_row_index(0).absolute().top_0().left(left).h_full().w(px(total)).min_w_full().flex().children(headings));
        let rows = uniform_list(
            ("database-structure-rows", id.0 as usize),
            columns.len(),
            cx.processor(move |workbench: &mut Workbench, range: Range<usize>, _, cx| workbench.database_structure_rows(id, range, widths, family, colors, cx)),
        )
        .track_scroll(scroll)
        .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
        .size_full();
        let name = match (&page.content, section.tab) {
            (_, Some(tab)) => tab.heading().to_owned(),
            (Content::Panel(workspace), _) => workspace.session().map(state::Session::object_name).unwrap_or_default(),
            _ => String::new(),
        };
        let table = div()
            .id("database-structure-table")
            .role(Role::Table)
            .aria_label(format!("Columns of {name}"))
            .aria_row_count(columns.len() + 1)
            .aria_column_count(STRUCTURE_HEADERS.len())
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .text_size(px(CODE_SIZE))
            .line_height(px(STRUCTURE_ROW - 1.))
            .child(heading)
            .child(div().relative().flex_1().min_h_0().overflow_hidden().child(rows).child(self.list_scroll_layer(ListId::Database(id, DatabaseList::Structure), cx)));
        pane.child(table)
    }

    fn database_structure_rows(&self, id: PageId, range: Range<usize>, widths: [f32; 5], family: &'static str, colors: Colors, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(page) = self.database_pages.get(id) else { return Vec::new() };
        let Some(section) = page.section() else { return Vec::new() };
        let Some(columns) = section.structure.and_then(Structure::columns) else { return Vec::new() };
        let targets = match &page.content {
            Content::Panel(workspace) => workspace.session().map(|session| session.reference_targets(logic::find_reference)),
            Content::Tab(_) => None,
        };
        let total: f32 = widths.iter().sum();
        let locked = section.locked;
        let cell = |row: usize, index: usize, text: SharedString| {
            structure_cell(widths[index])
                .id(index)
                .role(Role::Cell)
                .aria_label(text.clone())
                .aria_column_index(index)
                .relative()
                .child(div().truncate().child(text.clone()))
                .children((widths[index] >= MAX_STRUCTURE_COLUMN).then(|| self.cut_off_text_hover(SharedString::from(format!("database-structure-{}-{row}-{index}", id.0)), text, HoverOptions::mouse())))
        };
        range
            .filter_map(|row| Some((row, columns.get(row)?)))
            .map(|(row, column)| {
                let reference = column.references.as_ref().map(|reference| {
                    let target = targets.and_then(|targets| targets[row]);
                    let label = SharedString::from(reference.clone());
                    let reference = reference.clone();
                    let linked = target.is_some() || section.tab.is_some();
                    let text = cell(row, 4, label.clone()).font_family(family);
                    if !linked {
                        return text;
                    }
                    let link = div()
                        .id("link")
                        .debug_selector(move || format!("database-reference-{row}"))
                        .role(Role::Link)
                        .aria_label(label.clone())
                        .aria_disabled(locked)
                        .tab_index(0)
                        .max_w_full()
                        .truncate()
                        .text_color(colors.link)
                        .border_1()
                        .border_color(gpui::transparent_black())
                        .focus_visible(move |link| link.border_color(colors.accent))
                        .line_height(px(STRUCTURE_ROW - 3.))
                        .map(|link| match locked {
                            true => link.opacity(0.5),
                            false => link.cursor_pointer().hover(|link| link.underline()).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                                workbench.act_on_results(id, window, cx, |workspace, text| target.map(|target| workspace.open_reference(target, text)).unwrap_or_default(), |tab| tab.reference(&reference));
                            })),
                        })
                        .child(label);
                    structure_cell(widths[4]).id(4_usize).role(Role::Cell).aria_column_index(4).font_family(family).flex().child(link)
                });
                div()
                    .id(row)
                    .debug_selector(move || format!("database-structure-row-{row}"))
                    .role(Role::Row)
                    .aria_row_index(row + 1)
                    .h(px(STRUCTURE_ROW))
                    .w(px(total))
                    .min_w_full()
                    .flex()
                    .border_b_1()
                    .border_color(colors.line)
                    .child(cell(row, 0, column.name.clone().into()).font_family(family))
                    .child(cell(row, 1, column.kind.clone().into()).font_family(family))
                    .child(cell(row, 2, column.nullable_text().into()).text_color(colors.muted))
                    .child(cell(row, 3, column.key_text().into()))
                    .child(reference.unwrap_or_else(|| cell(row, 4, SharedString::default())))
                    .into_any_element()
            })
            .collect()
    }
}

/// A cell of the structure, and of its header, which share what the row has left over in the same way.
fn structure_cell(width: f32) -> Div {
    div().h_full().flex_basis(px(width)).flex_grow(1.).flex_shrink_0().min_w_0().px(px(12.)).whitespace_nowrap().overflow_hidden()
}

fn structure_widths(columns: &[Column], family: &'static str, cx: &App) -> [f32; 5] {
    let text = cx.text_system();
    let advance = text.ch_advance(text.resolve_font(&gpui::font(family)), px(CODE_SIZE)).map_or(7.5, f32::from);
    let mut longest = STRUCTURE_HEADERS.map(|label| label.chars().count());
    for column in columns {
        let texts = [column.name.as_str(), &column.kind, column.nullable_text(), column.key_text(), column.references.as_deref().unwrap_or_default()];
        for (longest, text) in longest.iter_mut().zip(texts) {
            *longest = (*longest).max(text.chars().count());
        }
    }
    longest.map(|length| ((length as f32 * advance).ceil() + 28.).min(MAX_STRUCTURE_COLUMN))
}
