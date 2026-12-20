//! A viewport for the Variables pane. Variable references are scoped to the paused frame.
//! Keep the adapter order and identity in DebugService, even while sorting or filtering a nested array.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use gpui::{ClickEvent, Context, Div, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Window, div, prelude::*, px, relative};
use super::debug_view::{Editing, EXPRESSION_FONT, EXPRESSION_FONT_SIZE, WATCH_VIEW};
use super::input_box_view::{InputId, InputLook};
use serde_json::Value;

use super::Workbench;
use super::debug_view::{DebugTreeRow, ROW_HEIGHT, VARIABLES_VIEW};
use super::input_box_view::InputView;
use crate::debug::session::Variable;
use crate::input_box::InputBox;

pub(super) struct Variables {
    pub filter: InputBox,
    pub filter_view: InputView,
    pub filter_focus: gpui::FocusHandle,
    pub types: bool,
    pub sorted: bool,
    pub expressions: bool,
    pub console_only: bool,
    pub width: f32,
    drag: Option<(f32, f32)>,
    pub split_bounds: std::rc::Rc<std::cell::Cell<gpui::Bounds<gpui::Pixels>>>,
    pub revision: u64,
    pub opened_session: Option<String>,
    orders: HashMap<i64, Order>,
}

#[derive(Default)]
struct Order {
    // Positions in adapter order which may have open subtrees, including above the viewport.
    branches: Vec<usize>,
    // A split-only projection. The sidebar has no controls for its filter or ordering.
    split: Option<Projection>,
}

struct Projection {
    indices: Vec<usize>,
    branches: Vec<usize>,
}

impl Variables {
    pub(super) fn new(cx: &mut gpui::App) -> Variables {
        Variables {
            filter: InputBox::default(), filter_view: InputView::default(), filter_focus: cx.focus_handle(),
            types: true, sorted: false, expressions: false, console_only: false, width: 0.4, drag: None, split_bounds: Default::default(), revision: 0, opened_session: None,
            orders: HashMap::new(),
        }
    }

    pub(super) fn clear_rows(&mut self) {
        self.orders.clear();
        self.advance_revision();
    }

    pub(super) fn advance_revision(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }
}

fn matches(variable: &Variable, query: &str) -> bool {
    query.is_empty() || [&variable.name, &variable.value].iter().any(|s| s.to_lowercase().contains(query))
        || variable.type_name.as_ref().is_some_and(|name| name.to_lowercase().contains(query))
}

impl Workbench {
    pub(super) fn xcode_session(&self) -> bool {
        let Some(session) = self.debug.focused_session() else { return false };
        matches!(session.configuration["type"].as_str(), Some("lldb-dap" | "sweetpad-lldb" | "rscode-xcode"))
            && (session.unresolved_configuration["type"] == "rscode-xcode" || self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true)))
            && self.islands_design()
    }

    pub(super) fn xcode_split(&self) -> bool {
        !self.debug_view.variables.console_only && self.xcode_can_split() && self.debug_console_visible()
    }

    pub(super) fn xcode_can_split(&self) -> bool {
        self.xcode_session() && self.shown_repl_session() == self.debug.focus.session
            && self.stays_in(VARIABLES_VIEW, super::debug_view::DEBUG_CONTAINER)
            && self.stays_in(WATCH_VIEW, super::debug_view::DEBUG_CONTAINER)
            && self.stays_in(super::debug_commands::REPL_VIEW_ID, super::debug_console::DEBUG_PANEL_ID)
            && self.container_location(super::debug_console::DEBUG_PANEL_ID) == super::layout::Part::Panel
    }

    /// Only an explicit filter/sort, a changed expansion or an adapter response can change this projection.
    pub(super) fn index_variables(&mut self) {
        let xcode = self.xcode_session();
        let variables = &mut self.debug_view.variables;
        variables.orders.clear();
        let Some(session) = &self.debug.focus.session else { return };
        let query = if xcode { variables.filter.value.trim().to_lowercase() } else { String::new() };
        let sorted = xcode && variables.sorted;
        let open: HashSet<_> = self.debug_view.expanded.iter().filter_map(|key| {
            let path = key.strip_prefix("scope/").or_else(|| key.strip_prefix("watch/"))?;
            path.rsplit_once('/').map(|(_, name)| name)
        }).collect();
        if query.is_empty() && !sorted && open.is_empty() {
            return;
        }
        let lists = || self.debug.children.iter().filter(|((id, _), _)| id == session);
        // Keep parents of matches among already fetched children without fetching collapsed variables.
        let mut retained = HashSet::new();
        if !query.is_empty() {
            let mut parents = HashMap::<i64, Vec<i64>>::new();
            for ((_, reference), rows) in lists() {
                for row in rows {
                    if matches(row, &query) {
                        retained.insert(*reference);
                    }
                    if row.has_children() {
                        parents.entry(row.variables_reference).or_default().push(*reference);
                    }
                }
            }
            let mut pending: Vec<_> = retained.iter().copied().collect();
            while let Some(child) = pending.pop() {
                for parent in parents.get(&child).into_iter().flatten() {
                    if retained.insert(*parent) {
                        pending.push(*parent);
                    }
                }
            }
        }
        for ((_, reference), rows) in lists() {
            let visible = (sorted || !query.is_empty()).then(|| {
                let mut indices: Vec<_> = (0..rows.len()).filter(|&i| {
                    matches(&rows[i], &query) || (rows[i].has_children() && retained.contains(&rows[i].variables_reference))
                }).collect();
                if sorted {
                    indices.sort_by_cached_key(|&i| rows[i].name.to_lowercase());
                }
                indices
            });
            let branches = |indices: Option<&[usize]>| {
                if open.is_empty() {
                    return Vec::new();
                }
                (0..indices.map_or(rows.len(), <[usize]>::len)).filter(|&position| {
                    let variable = &rows[indices.map_or(position, |indices| indices[position])];
                    variable.has_children() && open.contains(variable.name.rsplit('/').next().unwrap_or_default())
                }).collect()
            };
            let split = visible.map(|indices| {
                let projected = branches(Some(&indices));
                Projection { indices, branches: projected }
            });
            variables.orders.insert(*reference, Order { branches: branches(None), split });
        }
    }

    /// Restore the expanded paths from variablesView.ts and watchExpressionsView.ts. References
    /// belong to this stop, so follow only returned ancestors and request the next missing level.
    pub(super) fn load_expanded_variables(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.debug.focus.session.clone() else { return };
        let first = self.debug.scopes.iter().position(|scope| !scope.expensive);
        let mut paths = Vec::new();
        for (index, scope) in self.debug.scopes.iter().enumerate() {
            let key = format!("scope/{}", scope.name);
            if scope.has_children() && self.row_expanded(&key, self.debug_view.expand_first_scope && first == Some(index)) {
                paths.push((scope.variables_reference, key));
            }
        }
        for (id, watch) in &self.debug.watch_values {
            let key = format!("watch/{id}");
            if watch.has_children() && self.debug_view.expanded.contains(&key) {
                paths.push((watch.variables_reference, key));
            }
        }
        while let Some((reference, path)) = paths.pop() {
            let Some(rows) = self.debug.children.get(&(session.clone(), reference)) else {
                self.fetch_children(&session, reference, window, cx);
                continue;
            };
            let Some(order) = self.debug_view.variables.orders.get(&reference) else { continue };
            for &position in &order.branches {
                let Some(row) = rows.get(position) else { continue };
                let key = format!("{path}/{}", row.name);
                if self.debug_view.expanded.contains(&key) {
                    paths.push((row.variables_reference, key));
                }
            }
        }
    }

    pub(super) fn edit_variable_filter(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let input = &mut self.debug_view.variables.filter;
        let before = input.value.clone();
        edit(input);
        if before != input.value {
            self.index_variables();
            self.scrollable_handle(VARIABLES_VIEW).set_offset(Default::default());
        }
        cx.notify();
    }
}

pub(super) struct Viewport {
    visible: Range<usize>,
    position: usize,
    split: bool,
}

impl Viewport {
    pub(super) fn new(workbench: &Workbench, window: &Window) -> Viewport {
        let range = workbench.list_view_range(VARIABLES_VIEW, window);
        Viewport {
            visible: (range.start / ROW_HEIGHT).floor() as usize..(range.end / ROW_HEIGHT).ceil() as usize + 1,
            position: 0,
            split: workbench.xcode_split(),
        }
    }

    pub(super) fn unbounded() -> Viewport {
        Viewport { visible: 0..usize::MAX, position: 0, split: false }
    }

    pub(super) fn advance(&mut self, by: usize) {
        self.position += by;
    }

    /// The range between two expanded rows is flat. Collapse both hidden ends to spacers, preserving
    /// the original scroll extent and the depth used by the native tree's indentation guides.
    pub(super) fn visit(&mut self, workbench: &Workbench, list: &[Variable], reference: i64, depth: usize, rows: &mut Vec<DebugTreeRow>,
        mut draw: impl FnMut(&mut Viewport, &Variable, &mut Vec<DebugTreeRow>)) {
        let unlimited = self.visible.end == usize::MAX;
        let order = (!unlimited).then(|| workbench.debug_view.variables.orders.get(&reference)).flatten();
        let projection = order.filter(|_| self.split).and_then(|order| order.split.as_ref());
        let indices = projection.map(|projection| projection.indices.as_slice());
        let branches = match projection {
            Some(projection) => projection.branches.as_slice(),
            None => order.map_or(&[][..], |order| &order.branches),
        };
        let count = indices.map_or(list.len(), <[usize]>::len);
        let clip = !unlimited && list.len() > 100 && workbench.debug.visualizers.visualized.is_empty();
        let gap = |length, rows: &mut Vec<DebugTreeRow>| {
            if length > 0 {
                rows.push((div().h(px(length as f32 * ROW_HEIGHT)).into_any_element(), depth, false));
            }
        };
        let mut start = 0usize;
        for end in branches.iter().copied().filter(|&i| i < count).chain([count]) {
            let length = end.saturating_sub(start);
            let first = if clip { self.visible.start.saturating_sub(self.position).min(length) } else { 0 };
            let last = if clip { self.visible.end.saturating_sub(self.position).min(length) } else { length };
            gap(first, rows);
            self.advance(first);
            for position in start + first..start + last {
                if let Some(row) = list.get(indices.map_or(position, |indices| indices[position])) {
                    self.advance(1);
                    draw(self, row, rows);
                }
            }
            gap(length - last, rows);
            self.advance(length - last);
            if end < count && let Some(row) = list.get(indices.map_or(end, |indices| indices[end])) {
                self.advance(1);
                draw(self, row, rows);
            }
            start = end + 1;
        }
    }
}


impl Workbench {
    /// Keep the DAP value (and Copy Value) verbatim. The type badge is presentation only.
    pub(super) fn xcode_variable_label(&self, variable: &Variable, lazy_button: Option<gpui::AnyElement>) -> Div {
        let name = self.color("debugTokenExpression.name");
        let muted = self.foreground_or("descriptionForeground");
        let value = crate::debug::ansi::truncate_long_lines(&variable.value, crate::debug::ansi::MAX_LINE_RENDER_LENGTH).into_owned();
        let kind = variable.type_name.as_deref().filter(|kind| self.debug_view.variables.types && !kind.is_empty());
        div().flex().items_center().min_w_0().gap(px(5.)).overflow_hidden().whitespace_nowrap()
            .font_family(EXPRESSION_FONT).text_size(px(EXPRESSION_FONT_SIZE))
            .child(div().flex_none().text_color(name).child(variable.name.clone()))
            .when_some(kind, |row, kind| row.child(
                div().rounded(px(4.)).px(px(4.)).h(px(16.)).line_height(px(16.)).text_size(px(10.))
                    .max_w(px(180.)).overflow_hidden().text_ellipsis()
                    .bg(self.color("textCodeBlock.background")).text_color(muted).child(kind.to_owned())
            ))
            .children(lazy_button)
            .child(div().text_color(muted).child("="))
            .child(div().min_w_0().overflow_hidden().text_ellipsis().text_color(self.value_color(variable)).child(value))
    }

    pub(super) fn debug_chip(&self, key: &'static str, text: &'static str, selected: bool, cx: &mut Context<Self>,
        clicked: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> gpui::Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        let active = self.color("list.inactiveSelectionBackground");
        div().id(key).debug_selector(move || key.into()).px(px(6.)).rounded(px(5.)).h(px(21.)).flex_none()
            .text_size(px(11.)).line_height(px(21.)).cursor_pointer().whitespace_nowrap()
            .when(selected, |chip| chip.bg(active).font_weight(gpui::FontWeight::SEMIBOLD))
            .hover(move |chip| chip.bg(hover))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                clicked(workbench, window, cx);
                cx.notify();
            })).child(text)
    }

    fn locals_header(&self, cx: &mut Context<Self>) -> Div {
        let expressions = self.debug_view.variables.expressions;
        let mut header = div().h(px(30.)).flex_none().flex().items_center().gap(px(2.)).px(px(6.))
            .border_b_1().border_color(self.color("panel.border"))
            .child(self.debug_chip("isle-locals", "Variables", !expressions, cx, |wb, _, _| wb.debug_view.variables.expressions = false))
            .child(self.debug_chip("isle-watches", "Watch", expressions, cx, |wb, _, _| wb.debug_view.variables.expressions = true))
            .child(div().flex_1());
        if !expressions {
            header = header.child(self.debug_chip("isle-var-types", "Types", self.debug_view.variables.types, cx, |wb, _, _| {
                wb.debug_view.variables.types ^= true;
            })).child(self.debug_chip("isle-var-sort", "A–Z", self.debug_view.variables.sorted, cx, |wb, _, _| {
                wb.debug_view.variables.sorted ^= true;
                wb.index_variables();
                wb.scrollable_handle(VARIABLES_VIEW).set_offset(Default::default());
            }));
        }
        let add = self.search_action("add", "workbench.debug.viewlet.action.addWatchExpression", true, cx);
        header.child(self.action_bar_item("isle-add-watch", "add", add, cx))
    }

    fn variable_filter(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.debug_view.variables.filter_focus.is_focused(window);
        let input = self.input_text(InputId::VariableFilter, InputLook { password: false, placeholder: Some("Filter Variables".to_owned()), focused }, cx);
        let border = self.color(if focused { "focusBorder" } else { "panel.border" });
        let muted = self.foreground_or("descriptionForeground");
        let field = div().flex_1().min_w_0().h(px(23.)).rounded(px(6.)).border_1().border_color(border).bg(self.color("input.background"))
            .flex().items_center().gap(px(4.)).px(px(6.)).child(self.icon("filter", 13., 13., muted))
            .child(div().flex_1().min_w_0().flex().h(px(18.)).text_size(px(12.)).child(input))
            .when(!self.debug_view.variables.filter.value.is_empty(), |field| {
                field.child(self.debug_chip("isle-var-clear", "×", false, cx, |wb, _, cx| wb.edit_variable_filter(|input| input.set_value(String::new()), cx)))
            });
        div().flex().items_center().flex_none().h(px(31.)).px(px(6.)).border_t_1().border_color(self.color("panel.border")).child(field)
    }

    fn variable_sash(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let hover = self.color("focusBorder");
        let handle = div().id("isle-lldb-sash").absolute().top_0().bottom_0().left(px(-2.)).w(px(5.)).occlude()
            .cursor(gpui::CursorStyle::ResizeColumn).hover(move |style| style.bg(hover))
            .on_mouse_down(MouseButton::Left, cx.listener(|workbench, event: &MouseDownEvent, _, cx| {
                cx.stop_propagation();
                let options = &mut workbench.debug_view.variables;
                if event.click_count == 2 {
                    options.width = 0.4;
                } else {
                    options.drag = Some((f32::from(event.position.x), options.width));
                }
                cx.notify();
            }));
        let mut sash = div().relative().flex_none().w(px(1.)).h_full().bg(self.color("panel.border")).child(gpui::deferred(handle));
        if self.debug_view.variables.drag.is_some() {
            let workbench = cx.entity();
            sash = sash.child(gpui::canvas(|_, _, _| (), move |_, _, window, _| {
                let moved = workbench.clone();
                window.on_mouse_event(move |event: &MouseMoveEvent, _, _, cx| {
                    moved.update(cx, |wb, cx| {
                        let options = &mut wb.debug_view.variables;
                        let Some((start, initial)) = options.drag else { return };
                        let width = f32::from(options.split_bounds.get().size.width).max(1.);
                        options.width = (initial + (f32::from(event.position.x) - start) / width).clamp(0.2, 0.75);
                        cx.notify();
                    });
                });
                let released = workbench.clone();
                window.on_mouse_event(move |_: &MouseUpEvent, _, _, cx| {
                    released.update(cx, |wb, cx| {
                        wb.debug_view.variables.drag = None;
                        cx.notify();
                    });
                });
            }).size_0());
        }
        sash
    }

    pub(super) fn xcode_console_body(&self, console: Div, window: &Window, cx: &mut Context<Self>) -> Div {
        let split = self.xcode_split();
        let state = &self.debug_view.variables;
        let mut layout = div().relative().size_full().min_w_0().min_h_0().flex()
            .child(super::panel::size_tracker(state.split_bounds.clone()));
        if split {
            let expressions = state.expressions;
            let view = if expressions { WATCH_VIEW } else { VARIABLES_VIEW };
            let tree = self.debug_view_pane(view, window, cx).body;
            let empty = if expressions {
                (self.debug.model.watch_expressions.is_empty() && self.debug_view.editing != Some(Editing::NewWatch)).then_some("Add an expression to watch.")
            } else if self.debug.focus.frame.is_none() {
                Some("Pause to inspect variables.")
            } else {
                self.debug.scopes.is_empty().then_some("No variables in this frame.")
            };
            let items = div().relative().flex_1().min_h_0().flex().flex_col().child(tree)
                .when_some(empty, |items, label| items.child(div().absolute().inset_0().flex().items_center().justify_center().text_color(self.foreground_or("descriptionForeground")).text_size(px(12.)).child(label)));
            let width = f32::from(state.split_bounds.get().size.width);
            let share = if width > 0. {
                let min = (260. / width).min(0.52);
                state.width.clamp(min, (1. - 240. / width).max(min))
            } else { state.width };
            let variables = div().debug_selector(|| "isle-debug-locals".into()).min_w_0().w(relative(share)).h_full().overflow_hidden().flex_none().flex().flex_col()
                .child(self.locals_header(cx)).child(items)
                .when(!expressions, |pane| pane.child(self.variable_filter(window, cx)));
            layout = layout.child(variables).child(self.variable_sash(cx));
        }
        layout.child(div().debug_selector(|| "isle-debug-lldb".into()).flex_1().min_w_0().h_full().flex().flex_col().child(console))
    }
}
