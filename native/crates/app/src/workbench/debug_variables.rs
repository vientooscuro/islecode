//! A viewport for the Variables pane. Variable references are scoped to the paused frame.
//! Keep the adapter order and identity in DebugService, even while sorting or filtering a nested array.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::time::{Duration, Instant};

use gpui::{ClickEvent, Context, Div, FontWeight, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Rgba, Role, SharedString, Window, div, prelude::*, px, relative};
use serde_json::Value;

use super::Workbench;
use super::debug_view::{DebugTreeRow, Editing, ROW_HEIGHT, VARIABLES_VIEW, WATCH_VIEW};
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook, InputView};
use super::variable_menu::{Formats, Request, component};
use crate::debug::session::Variable;
use crate::input_box::InputBox;

pub(super) const VARIABLE_TOOLS: &str = "isle-variable-tools";

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub(super) enum SortBy {
    #[default]
    Declaration,
    Name,
    Type,
    Value,
}

impl SortBy {
    fn compare(self, left: (&str, Option<&Variable>), right: (&str, Option<&Variable>)) -> Ordering {
        let by_name = || crate::explorer::compare_file_names(left.0, right.0);
        if self == SortBy::Name {
            return by_name();
        }
        let (Some(a), Some(b)) = (left.1, right.1) else {
            return right.1.is_some().cmp(&left.1.is_some()).then_with(by_name);
        };
        match self {
            SortBy::Declaration | SortBy::Name => Ordering::Equal,
            SortBy::Type => match (&a.type_name, &b.type_name) {
                (Some(a), Some(b)) => crate::explorer::compare_file_names(a, b),
                (a, b) => b.is_some().cmp(&a.is_some()),
            }.then_with(by_name),
            SortBy::Value => {
                let number = |s: &str| (s.len() <= 64).then(|| s.parse::<f64>().ok()).flatten();
                match (number(&a.value), number(&b.value)) {
                    (Some(x), Some(y)) => x.total_cmp(&y).then_with(|| {
                        a.value.parse::<i128>().ok().cmp(&b.value.parse::<i128>().ok())
                    }),
                    (None, None) => crate::explorer::compare_file_names(&a.value, &b.value),
                    (a, b) => b.is_some().cmp(&a.is_some()),
                }.then_with(by_name)
            }
        }
    }
}

/// An adapter can invalidate variables during or immediately after every evaluate. Allow one
/// retry per burst. Independent changes after a quiet interval start a fresh watch evaluation.
#[derive(Clone, Copy, Default)]
pub(super) struct Evaluations {
    pending: usize,
    quiet_since: Option<Instant>,
    echoes: u8,
}

impl Evaluations {
    pub(super) fn sent(&mut self, count: usize) {
        self.pending += count;
        self.quiet_since = None;
    }

    pub(super) fn answered(&mut self) {
        if self.pending > 0 {
            self.pending -= 1;
            if self.pending == 0 {
                self.quiet_since = Some(Instant::now());
            }
        }
    }

    pub(super) fn invalidated(self) -> Self {
        if self.pending == 0 && self.quiet_since.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
            return Self::default();
        }
        let echoes = self.echoes.saturating_add(1);
        Self { pending: 0, quiet_since: (echoes >= 2).then(Instant::now), echoes }
    }

    pub(super) fn blocked(&self) -> bool {
        self.echoes >= 2
    }
}

pub(super) struct Variables {
    pub filter: InputBox,
    pub filter_view: InputView,
    pub filter_focus: gpui::FocusHandle,
    pub types: bool,
    pub sort: SortBy,
    pub sidebar_sort: SortBy,
    pub watch_sort: SortBy,
    pub watch_indices: Vec<usize>,
    pub formats: Formats,
    pub evaluations: Evaluations,
    pub menu_serial: u64,
    pub menu_key: Option<String>,
    pub summary_input: Option<i64>,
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
    // The split's filter and sort never affect the sidebar or a Watch sharing the same DAP handle.
    split: Option<Projection>,
    sidebar: Option<Projection>,
    watch: Option<Projection>,
}

struct Projection {
    indices: Vec<usize>,
    branches: Vec<usize>,
}

impl Projection {
    fn new(rows: &[Variable], mut indices: Vec<usize>, sort: SortBy, branches: &[usize]) -> Self {
        if sort != SortBy::Declaration {
            let row = |i: usize| (rows[i].name.as_str(), Some(&rows[i]));
            indices.sort_by(|&a, &b| sort.compare(row(a), row(b)));
        }
        let branches = if branches.is_empty() {
            Vec::new()
        } else {
            indices.iter().enumerate().filter_map(|(position, index)| {
                (rows[*index].has_children() && branches.binary_search(index).is_ok()).then_some(position)
            }).collect()
        };
        Self { indices, branches }
    }
}

impl Variables {
    pub(super) fn new(cx: &mut gpui::App) -> Variables {
        Variables {
            filter: InputBox::default(), filter_view: InputView::default(), filter_focus: cx.focus_handle(),
            sort: SortBy::Declaration, sidebar_sort: SortBy::Declaration, watch_sort: SortBy::Declaration, watch_indices: Vec::new(),
            types: true, expressions: false, console_only: false, width: 0.4, drag: None, split_bounds: Default::default(), revision: 0, opened_session: None,
            orders: HashMap::new(), formats: Formats::default(), evaluations: Evaluations::default(), menu_serial: 0, menu_key: None, summary_input: None,
        }
    }

    pub(super) fn clear_rows(&mut self) {
        self.orders.clear();
        self.watch_indices.clear();
        self.advance_revision();
    }

    pub(super) fn advance_revision(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.formats.invalidate();
        self.evaluations = Evaluations::default();
        self.menu_serial = self.menu_serial.wrapping_add(1);
        self.menu_key = None;
    }
}

fn matches(variable: &Variable, query: &str) -> bool {
    query.is_empty() || [&variable.name, &variable.value].iter().any(|s| s.to_lowercase().contains(query))
        || variable.type_name.as_ref().is_some_and(|name| name.to_lowercase().contains(query))
}

impl Workbench {
    pub(super) fn xcode_session(&self) -> bool {
        let Some(session) = self.debug.focused_session() else { return false };
        self.lldb_session(session)
            && (session.uses_lldb_dap() || session.unresolved_configuration["type"] == "rscode-xcode" || self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true)))
    }

    pub(super) fn visual_debug_session(&self) -> bool {
        self.debug.focused_session().is_some_and(|session| !session.no_debug()) && self.islands_design()
    }

    pub(super) fn xcode_split(&self) -> bool {
        !self.debug_view.variables.console_only && self.xcode_can_split() && self.debug_console_visible()
    }

    pub(super) fn xcode_can_split(&self) -> bool {
        self.visual_debug_session() && self.shown_repl_session() == self.debug.focus.session
            && self.stays_in(VARIABLES_VIEW, super::debug_view::DEBUG_CONTAINER)
            && self.stays_in(WATCH_VIEW, super::debug_view::DEBUG_CONTAINER)
            && self.stays_in(super::debug_commands::REPL_VIEW_ID, super::debug_console::DEBUG_PANEL_ID)
            && self.container_location(super::debug_console::DEBUG_PANEL_ID) == super::layout::Part::Panel
    }

    pub(super) fn index_watch_expressions(&mut self) {
        let islands = self.islands_variable_menu();
        let options = &mut self.debug_view.variables;
        options.watch_indices.clear();
        if !islands || options.watch_sort == SortBy::Declaration {
            return;
        }
        let expressions = &self.debug.model.watch_expressions;
        let row = |i: usize| {
            let expression = &expressions[i];
            let value = (options.watch_sort != SortBy::Name).then(|| self.debug.watch_values.get(&expression.id)).flatten();
            (expression.name.as_str(), value)
        };
        options.watch_indices.extend(0..expressions.len());
        options.watch_indices.sort_by(|&a, &b| options.watch_sort.compare(row(a), row(b)));
    }

    pub(super) fn index_watch_result(&mut self, expanded: bool, reference: i64) {
        if matches!(self.debug_view.variables.watch_sort, SortBy::Type | SortBy::Value) {
            self.index_watch_expressions();
        }
        // A watch can share a handle with already loaded locals. A fresh handle is indexed
        // by the variables response when the expanded watch fetches its children.
        if expanded && self.debug_view.variables.watch_sort != SortBy::Declaration
            && self.debug.focus.session.as_ref().is_some_and(|id| self.debug.children.contains_key(&(id.clone(), reference)))
        {
            self.index_watch_children();
        }
    }

    fn index_watch_children(&mut self) {
        let Some(session) = self.debug.focus.session.as_ref() else { return };
        let options = &mut self.debug_view.variables;
        for order in options.orders.values_mut() {
            order.watch = None;
        }
        if options.watch_sort == SortBy::Declaration {
            return;
        }
        let mut pending: Vec<_> = self.debug.watch_values.iter().filter_map(|(id, value)| {
            (value.has_children() && self.debug_view.expanded.contains(&format!("watch/{id}"))).then_some(value.variables_reference)
        }).collect();
        while let Some(reference) = pending.pop() {
            let Some(rows) = self.debug.children.get(&(session.clone(), reference)) else { continue };
            let order = options.orders.entry(reference).or_default();
            if order.watch.is_some() {
                continue;
            }
            pending.extend(order.branches.iter().filter_map(|&index| rows.get(index)).map(|row| row.variables_reference));
            order.watch = Some(Projection::new(rows, (0..rows.len()).collect(), options.watch_sort, &order.branches));
        }
    }

    pub(super) fn change_variable_sort(&mut self, watch: bool, sort: SortBy, cx: &mut Context<Self>) {
        if watch {
            self.debug_view.variables.watch_sort = sort;
            self.index_watch_expressions();
            self.index_watch_children();
        } else {
            if self.xcode_split() {
                self.debug_view.variables.sort = sort;
            } else {
                self.debug_view.variables.sidebar_sort = sort;
            }
            self.index_variables();
        }
        self.scrollable_handle(if watch { WATCH_VIEW } else { VARIABLES_VIEW }).set_offset(Default::default());
        cx.notify();
    }

    /// Only an explicit filter/sort, a changed expansion or an adapter response can change this projection.
    pub(super) fn index_variables(&mut self) {
        let islands = self.visual_debug_session();
        let variables = &mut self.debug_view.variables;
        variables.orders.clear();
        let Some(session) = &self.debug.focus.session else { return };
        let query = if islands { variables.filter.value.trim().to_lowercase() } else { String::new() };
        let sorted = islands && (variables.sort != SortBy::Declaration || variables.sidebar_sort != SortBy::Declaration);
        let watch_sorted = islands && variables.watch_sort != SortBy::Declaration;
        let open: HashSet<_> = self.debug_view.expanded.iter().filter_map(|key| {
            let path = key.strip_prefix("scope/").or_else(|| key.strip_prefix("watch/"))?;
            path.rsplit_once('/').map(|(_, name)| name)
        }).collect();
        if query.is_empty() && !sorted && open.is_empty() {
            if watch_sorted {
                self.index_watch_children();
            }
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
            let branches = if open.is_empty() {
                Vec::new()
            } else {
                rows.iter().enumerate().filter_map(|(index, row)| {
                    (row.has_children() && open.contains(component(&row.name).as_ref())).then_some(index)
                }).collect()
            };
            let project = |sort: SortBy, filter: &str| {
                if !islands || (sort == SortBy::Declaration && filter.is_empty()) {
                    return None;
                }
                let indices = (0..rows.len()).filter(|&i| {
                    matches(&rows[i], filter) || (rows[i].has_children() && retained.contains(&rows[i].variables_reference))
                }).collect();
                Some(Projection::new(rows, indices, sort, &branches))
            };
            variables.orders.insert(*reference, Order {
                split: project(variables.sort, &query),
                sidebar: project(variables.sidebar_sort, ""),
                watch: None,
                branches,
            });
        }
        if !query.is_empty() && self.xcode_split() {
            // Enter uses the list focus, Copy Value the selection. They can differ after a right click.
            let hidden = |key: &str| key.strip_prefix("scope/").is_some_and(|path| !self.projected_path_visible(session, key, path, None));
            let focus_hidden = self.debug_view.focused_row.as_deref().is_some_and(hidden);
            let selection_hidden = if self.debug_view.selected == self.debug_view.focused_row {
                focus_hidden
            } else {
                self.debug_view.selected.as_deref().is_some_and(hidden)
            };
            if focus_hidden {
                self.debug_view.focused_row = None;
            }
            if selection_hidden {
                self.debug_view.selected = None;
            }
        }
        if watch_sorted {
            self.index_watch_children();
        }
    }

    /// A projected row can be offscreen. Check its path through the loaded, expanded parents only.
    fn projected_path_visible(&self, session: &str, key: &str, path: &str, parent: Option<i64>) -> bool {
        let visible = |row: &Variable, default: bool| {
            let Some(suffix) = path.strip_prefix(component(&row.name).as_ref()) else { return false };
            suffix.is_empty() || suffix.strip_prefix('/').is_some_and(|tail| {
                row.has_children() && self.row_expanded(&key[..key.len() - suffix.len()], default)
                    && self.projected_path_visible(session, key, tail, Some(row.variables_reference))
            })
        };
        let Some(reference) = parent else {
            let first = self.debug.scopes.iter().position(|scope| !scope.expensive);
            return self.debug.scopes.iter().enumerate().any(|(i, scope)| visible(scope, self.debug_view.expand_first_scope && first == Some(i)));
        };
        let Some(rows) = self.debug.children.get(&(session.to_owned(), reference)) else { return false };
        let Some(projection) = self.debug_view.variables.orders.get(&reference).and_then(|order| order.split.as_ref()) else { return false };
        projection.indices.iter().any(|&index| rows.get(index).is_some_and(|row| visible(row, false)))
    }

    /// Restore the expanded paths from variablesView.ts and watchExpressionsView.ts. References
    /// belong to this stop, so follow only returned ancestors and request the next missing level.
    pub(super) fn load_expanded_variables(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.debug.focus.session.clone() else { return };
        let first = self.debug.scopes.iter().position(|scope| !scope.expensive);
        let mut paths = Vec::new();
        for (index, scope) in self.debug.scopes.iter().enumerate() {
            let key = format!("scope/{}", component(&scope.name));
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
                let key = format!("{path}/{}", component(&row.name));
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
    watch: bool,
    pub style: Option<VariableStyle>,
    pub requests: Vec<Request>,
}

impl Viewport {
    pub(super) fn new(workbench: &Workbench, view: &'static str, focused: bool, window: &Window) -> Viewport {
        let style = workbench.variable_style(window, focused);
        if view == WATCH_VIEW && style.is_none() {
            return Self::unbounded();
        }
        let mut range = workbench.list_view_range(view, window);
        if style.is_some() {
            // An LLDB pane can occupy a small fraction of the window. Keep five rows past
            // the measured bottom. The scrollbar requests a redraw when its bounds change.
            let handle = workbench.scrollable_handle(view);
            let height = f32::from(handle.bounds().size.height);
            if height > 0. {
                range.end = range.end.min(-f32::from(handle.offset().y) + height + 5. * ROW_HEIGHT);
            }
        }
        Viewport {
            visible: (range.start / ROW_HEIGHT).floor() as usize..(range.end / ROW_HEIGHT).ceil() as usize + 1,
            position: 0,
            split: view == VARIABLES_VIEW && workbench.xcode_split(),
            watch: view == WATCH_VIEW,
            requests: Vec::new(),
            style,
        }
    }

    pub(super) fn unbounded() -> Viewport {
        Viewport { visible: 0..usize::MAX, position: 0, split: false, watch: false, style: None, requests: Vec::new() }
    }

    pub(super) fn advance(&mut self, by: usize) {
        self.position += by;
    }

    pub(super) fn visible(&self) -> bool {
        self.visible.contains(&self.position.saturating_sub(1))
    }

    /// The range between two expanded rows is flat. Collapse both hidden ends to spacers, preserving
    /// the original scroll extent and the depth used by the native tree's indentation guides.
    pub(super) fn visit(&mut self, workbench: &Workbench, list: &[Variable], reference: i64, depth: usize, rows: &mut Vec<DebugTreeRow>,
        mut draw: impl FnMut(&mut Viewport, &Variable, &mut Vec<DebugTreeRow>)) {
        let unlimited = self.visible.end == usize::MAX;
        let order = (!unlimited).then(|| workbench.debug_view.variables.orders.get(&reference)).flatten();
        let projection = order.filter(|_| self.style.is_some()).and_then(|order| {
            if self.split { order.split.as_ref() } else if self.watch { order.watch.as_ref() } else { order.sidebar.as_ref() }
        });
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

pub(super) struct VariableStyle {
    pub family: &'static str,
    pub features: gpui::FontFeatures,
    selection: Option<Rgba>,
    foreground: Rgba,
    muted: Rgba,
    type_color: Rgba,
    show_types: bool,
}

// LLDB's Swift and Objective-C formatters often render the same type with and without its
// module, or return an untyped expression. Never try to parse an entire large string as a number.
pub(super) fn variable_symbol(variable: &Variable) -> &'static str {
    let value = variable.value.as_str();
    if variable.error {
        return "error";
    }
    if matches!(value, "None" | "nil" | "null" | "nullptr" | "NULL" | "(null)") {
        return "circle-slash";
    }
    if matches!(variable.name.as_str(), "self" | "this") {
        return "symbol-class";
    }
    let ty = variable.type_name.as_deref().unwrap_or("");
    let ty = ty.strip_prefix("Swift.").unwrap_or(ty);
    let ty = ty.strip_prefix("Optional<").and_then(|s| s.strip_suffix('>')).or_else(|| ty.strip_suffix('?')).unwrap_or(ty);
    let ty = ty.strip_prefix("Swift.").unwrap_or(ty);
    let base = ty.split(['<', ' ', '*']).next().unwrap_or("");
    match base {
        "Bool" | "BOOL" | "bool" => return "symbol-boolean",
        "str" | "string" | "std::string" | "String" | "Substring" | "Character" | "NSString" | "NSMutableString" => return "symbol-string",
        "list" | "tuple" | "List" | "Vec" | "std::vector" | "Array" | "ArraySlice" | "Set" | "NSArray" | "NSMutableArray" | "NSSet" => return "symbol-array",
        "dict" | "Map" | "HashMap" | "std::map" | "Dictionary" | "NSDictionary" | "NSMutableDictionary" => return "symbol-object",
        _ => {}
    }
    if let Some(element) = ty.strip_prefix('[') {
        let mut depth = 0;
        for (index, byte) in element.bytes().enumerate() {
            match byte {
                b'[' | b'(' | b'<' => depth += 1,
                b']' if depth == 0 => break,
                b'>' if index > 0 && element.as_bytes()[index - 1] == b'-' => {}
                b']' | b')' | b'>' if depth > 0 => depth -= 1,
                b':' if depth == 0 => return "symbol-object",
                _ => {}
            }
        }
        return "symbol-array";
    }
    if matches!(value, "true" | "false" | "YES" | "NO") {
        return "symbol-boolean";
    }
    if value.starts_with(['"', '\'', '`']) || value.starts_with("@\"") {
        return "symbol-string";
    }
    if variable.indexed_variables.is_some_and(|n| n > 0) {
        return "symbol-array";
    }
    if matches!(variable.presentation_hint["kind"].as_str(), Some("method" | "function")) || ty.contains(" -> ") {
        return "symbol-function";
    }
    if ty.ends_with('*') || ty.starts_with("Unsafe") {
        return "link";
    }
    if matches!(base, "Int" | "Int8" | "Int16" | "Int32" | "Int64" | "UInt" | "UInt8" | "UInt16" | "UInt32" | "UInt64"
        | "Float" | "Double" | "CGFloat" | "NSNumber" | "NSInteger" | "NSUInteger" | "int" | "double" | "float")
        || (value.len() <= 96 && value.parse::<f64>().is_ok()) {
        return "symbol-number";
    }
    if value.starts_with("0x") {
        return "link";
    }
    if variable.has_children() { "symbol-struct" } else { "symbol-variable" }
}

fn variable_summary(variable: &Variable, value: &str) -> String {
    let mut text = variable.name.clone();
    if let Some(ty) = variable.type_name.as_deref().filter(|ty| !ty.is_empty()) {
        text.push_str(": ");
        text.push_str(ty);
    }
    if !value.is_empty() && variable.type_name.as_deref() != Some(value) {
        text.push_str(" = ");
        let end = value.floor_char_boundary(crate::debug::ansi::MAX_LINE_RENDER_LENGTH);
        text.push_str(&value[..end]);
        if end < value.len() {
            text.push('…');
        }
    }
    text
}

impl Workbench {
    pub(super) fn variable_style(&self, window: &Window, focused: bool) -> Option<VariableStyle> {
        self.visual_debug_session().then(|| VariableStyle {
            family: self.global_editor_font(window).family,
            features: self.global_editor_font_features(),
            selection: self.theme.color(if focused { "list.activeSelectionForeground" } else { "list.inactiveSelectionForeground" }),
            foreground: self.foreground_or("foreground"),
            muted: self.foreground_or("descriptionForeground"),
            type_color: self.color("debugTokenExpression.name"),
            show_types: self.debug_view.variables.types,
        })
    }

    pub(super) fn variable_scope_label(&self, viewport: &Viewport, session: &str, scope: &Variable, key: &str) -> Div {
        let label = div().debug_selector(|| format!("{key}/label"));
        let Some(style) = &viewport.style else {
            return label.font_weight(FontWeight::BOLD).text_size(px(11.)).child(scope.name.clone());
        };
        let icon = match scope.name.as_str() {
            "Globals" | "Global" => "globe",
            "Registers" => "circuit-board",
            "Arguments" => "symbol-parameter",
            _ => "layers",
        };
        let reference = scope.variables_reference;
        let count = self.debug.children.get(&(session.to_owned(), reference)).map(|rows| {
            let total = rows.len();
            let shown = viewport.split.then(|| self.debug_view.variables.orders.get(&reference)).flatten()
                .and_then(|order| order.split.as_ref()).map_or(total, |projection| projection.indices.len());
            if shown == total { total.to_string() } else { format!("{shown} / {total}") }
        });
        let selected = style.selection.filter(|_| self.row_selected(key));
        let muted = selected.unwrap_or(style.muted);
        label.flex_1().min_w_0().flex().items_center().gap(px(5.)).pr(px(8.)).text_size(px(12.))
            .child(self.icon(icon, 15., 14., muted))
            .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(scope.name.clone()))
            .child(div().flex_1().h(px(1.)).mx(px(3.)).bg(self.color("editorWidget.border")))
            .when_some(count, |label, count| label.child(div().flex_none().text_size(px(11.)).text_color(muted).child(count)))
    }

    /// Reserve space for the result even when a generic Swift type or watched expression fills the pane.
    pub(super) fn xcode_variable_label(&self, style: &VariableStyle, key: &str, variable: &Variable, lazy_button: Option<gpui::AnyElement>) -> Div {
        let selected = style.selection.filter(|_| self.row_selected(key));
        let muted = selected.unwrap_or(style.muted);
        let symbol = variable_symbol(variable);
        let token = match symbol {
            "error" => Some("debugTokenExpression.error"),
            "symbol-string" => Some("debugTokenExpression.string"),
            "symbol-number" => Some("debugTokenExpression.number"),
            "symbol-boolean" | "link" => Some("debugTokenExpression.boolean"),
            "circle-slash" => Some("debugTokenExpression.name"),
            _ => None,
        };
        let ink = selected.or_else(|| token.map(|key| self.color(key)));
        let icon = ink.unwrap_or_else(|| self.foreground_or(match symbol {
            "symbol-class" | "symbol-struct" => "symbolIcon.classForeground",
            "symbol-object" | "symbol-array" | "symbol-function" => "symbolIcon.functionForeground",
            _ => "symbolIcon.variableForeground",
        }));
        let ty = variable.type_name.as_deref().filter(|ty| style.show_types && !ty.is_empty());
        let value = self.debug_view.variables.formats.value(key).unwrap_or(&variable.value);
        let show_result = !value.is_empty() && ty != Some(value);
        let name = div().flex().min_w_0()
            .when(show_result, |name| name.flex_none().max_w(relative(0.62)))
            .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(variable.name.clone()))
            .when_some(ty, |name, ty| name.child(
                div().min_w_0().truncate().text_color(selected.unwrap_or(style.type_color))
                    .debug_selector(|| format!("{key}/type")).child(format!(": {ty}"))
            ));
        let result = div().relative().flex_1().min_w_0().overflow_hidden().flex().items_center().gap(px(5.)).whitespace_nowrap()
            .child(name)
            .when(show_result, |label| {
                let first = value[..value.floor_char_boundary(2048)].split(['\r', '\n']).next().unwrap_or("");
                let shown = if first.len() == value.len() { first.to_owned() } else { format!("{first}…") };
                label.child(div().flex_none().text_color(muted).child("="))
                    .child(div().min_w_0().truncate().debug_selector(|| format!("{key}/value"))
                        .text_color(ink.unwrap_or(style.foreground)).child(shown))
            })
            .when(self.debug_view.hovered_row.as_deref() == Some(key), |label| {
                label.child(self.hover_target(SharedString::from(format!("{key}/details")), HoverContent::Text(variable_summary(variable, value)), HoverOptions::mouse()))
            });
        div().flex().flex_1().min_w_0().items_center().gap(px(5.)).pr(px(5.)).font_family(style.family).font_features(style.features.clone()).text_size(px(12.))
            .child(self.icon(symbol, 15., 14., icon)).child(result).children(lazy_button)
    }

    pub(super) fn variable_tree_item(&self, row: gpui::Stateful<Div>, key: &str, variable: &Variable, depth: usize, expanded: Option<bool>) -> gpui::Stateful<Div> {
        let value = self.debug_view.variables.formats.value(key).unwrap_or(&variable.value);
        row.role(Role::TreeItem).aria_level(depth + 1).aria_selected(self.row_selected(key)).aria_label(variable_summary(variable, value))
            .when(self.debug_view.focused_row.as_deref() == Some(key), |row| row.aria_active_descendant())
            .when_some(expanded, |row, expanded| row.aria_expanded(expanded))
    }

    pub(super) fn debug_chip(&self, key: &'static str, text: &'static str, selected: bool, cx: &mut Context<Self>,
        clicked: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> gpui::Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        let active = self.color("list.inactiveSelectionBackground");
        div().id(key).debug_selector(move || key.into()).px(px(6.)).rounded(px(self.ui_radius(5.))).h(px(21.)).flex_none()
            .text_size(px(11.)).line_height(px(21.)).cursor_pointer().whitespace_nowrap()
            .when(selected, |chip| chip.bg(active).font_weight(gpui::FontWeight::SEMIBOLD))
            .hover(move |chip| chip.bg(hover))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                clicked(workbench, window, cx);
                cx.notify();
            })).child(text)
    }

    /// `debug_chip` as a button, not a tab: the answers to an agent's request.
    pub(super) fn chip_button(&self, key: &'static str, text: &'static str, primary: bool, cx: &mut Context<Self>,
        clicked: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> gpui::Stateful<Div> {
        self.debug_chip(key, text, primary, cx, clicked).role(Role::Button).aria_label(text)
            .px(px(self.button_padding(6., 21.))).rounded(px(self.button_radius(5.)))
    }

    fn locals_header(&self, compact: bool, cx: &mut Context<Self>) -> Div {
        let state = &self.debug_view.variables;
        let muted = self.foreground_or("descriptionForeground");
        let active = self.foreground_or("textLink.foreground");
        let hover = self.color("toolbar.hoverBackground");
        let mut header = self.action_bar(VARIABLE_TOOLS, false, div(), cx).h(px(32.)).flex_none().flex().items_center().gap(px(2.)).px(px(8.))
            .border_b_1().border_color(self.color("editorWidget.border"));
        let mut tabs = div().id("isle-variable-tabs").role(Role::TabList).aria_label("Debug Variables")
            .flex().flex_none().items_center().rounded(px(self.ui_radius(7.))).bg(hover).p(px(2.));
        for (key, label, symbol, expressions) in [("isle-locals", "Variables", "symbol-variable", false), ("isle-watches", "Watch", "eye", true)] {
            let selected = expressions == state.expressions;
            let color = if selected { self.foreground_or("foreground") } else { muted };
            let tab = div().id(key).debug_selector(move || key.into()).role(Role::Tab).aria_label(label).aria_selected(selected)
                .flex().items_center().justify_center().px(px(8.)).h(px(21.)).rounded(px(self.ui_radius(5.))).cursor_pointer()
                .whitespace_nowrap().text_size(px(12.)).line_height(px(18.)).text_color(color)
                .when(selected, |tab| tab.bg(self.color("editor.background")).font_weight(FontWeight::SEMIBOLD)
                    .when_some(self.theme.color("contrastActiveBorder"), |tab, color| tab.border_1().border_color(color)))
                .when(!selected, |tab| tab.hover(move |tab| tab.bg(hover)))
                .map(|tab| if compact {
                    tab.child(self.icon(symbol, 16., 15., color)).child(self.hover_target(key, HoverContent::Text(label.into()), HoverOptions::action_item()))
                } else {
                    tab.child(label)
                })
                .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    if wb.debug_view.variables.expressions != expressions {
                        wb.debug_view.variables.expressions = expressions;
                        let view = if expressions { WATCH_VIEW } else { VARIABLES_VIEW };
                        if let Some(focus) = wb.debug_view.list_focus.get(view) {
                            window.focus(focus, cx);
                        }
                        cx.notify();
                    }
                }));
            tabs = tabs.child(self.action_bar_item(VARIABLE_TOOLS, key, tab, cx));
        }
        header = header.child(tabs).child(div().flex_1());
        let sort = if state.expressions { state.watch_sort } else { state.sort };
        let sort_title = match sort {
            SortBy::Declaration => "Sort by Name",
            SortBy::Name => "Sorted by Name (Click to Reset)",
            SortBy::Type => "Sorted by Type (Click to Reset)",
            SortBy::Value => "Sorted by Value (Click to Reset)",
        };
        for (key, title, symbol, selected) in [
            ("isle-var-types", "Show Types", "symbol-type-parameter", state.types),
            ("isle-var-sort", sort_title, "list-ordered", sort != SortBy::Declaration),
        ] {
            let toggle = self.icon(symbol, 22., 15., if selected { active } else { muted }).id(key).debug_selector(move || key.into())
                .role(Role::Button).aria_label(title).aria_toggled(if selected { gpui::Toggled::True } else { gpui::Toggled::False })
                .rounded(px(self.ui_radius(6.))).cursor_pointer().when(selected, |toggle| {
                    toggle.bg(crate::theme::color_mix(active, 0.12, gpui::transparent_black().into()))
                        .when_some(self.theme.color("contrastActiveBorder"), |toggle, color| toggle.border_1().border_color(color))
                })
                .hover(move |toggle| toggle.bg(hover))
                .child(self.hover_target(key, HoverContent::Text(title.into()), HoverOptions::action_item()))
                .on_click(cx.listener(move |wb, _: &ClickEvent, _, cx| {
                    if key == "isle-var-types" {
                        wb.debug_view.variables.types ^= true;
                    } else {
                        let sort = if selected { SortBy::Declaration } else { SortBy::Name };
                        return wb.change_variable_sort(wb.debug_view.variables.expressions, sort, cx);
                    }
                    cx.notify();
                }));
            header = header.child(self.action_bar_item(VARIABLE_TOOLS, key, toggle, cx));
        }
        let add = self.search_action("add", "workbench.debug.viewlet.action.addWatchExpression", true, cx)
            .debug_selector(|| "isle-add-watch".into()).role(Role::Button).aria_label("Add Watch Expression").rounded(px(self.ui_radius(6.)))
            .child(self.hover_target("isle-add-watch", HoverContent::Text("Add Watch Expression".into()), HoverOptions::action_item()));
        header.child(self.action_bar_item(VARIABLE_TOOLS, "add", add, cx))
    }

    fn variable_filter(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.debug_view.variables.filter_focus.is_focused(window);
        let input = self.input_text(InputId::VariableFilter, InputLook { password: false, placeholder: Some("Filter Variables".to_owned()), focused }, cx);
        let border = if focused { self.color("focusBorder") } else { self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border")) };
        let muted = self.foreground_or("descriptionForeground");
        let filtered = !self.debug_view.variables.filter.value.is_empty();
        let icon = if filtered { self.foreground_or("textLink.foreground") } else { muted };
        let field = div().id("isle-variable-filter").debug_selector(|| "isle-variable-filter".into()).flex_1().min_w_0().h(px(26.)).rounded(px(self.ui_radius(7.)))
            .border_1().border_color(border).bg(self.color("input.background")).cursor_text().flex().items_center().gap(px(5.)).px(px(6.))
            .child(self.icon("list-filter", 15., 14., icon))
            .child(div().flex_1().min_w_0().flex().h(px(18.)).text_size(px(12.)).child(input))
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _: &MouseDownEvent, window, cx| window.focus(&wb.debug_view.variables.filter_focus, cx)))
            .on_key_down(cx.listener(|wb, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    if !wb.debug_view.variables.filter.value.is_empty() {
                        wb.edit_variable_filter(|input| input.set_value(String::new()), cx);
                    } else if let Some(focus) = wb.debug_view.list_focus.get(VARIABLES_VIEW) {
                        window.focus(focus, cx);
                    }
                    cx.stop_propagation();
                }
            }))
            .when(filtered, |field| {
                field.child(self.icon("close", 17., 13., muted).id("isle-var-clear").debug_selector(|| "isle-var-clear".into())
                    .role(Role::Button).aria_label("Clear Filter").rounded(px(self.ui_radius(5.))).cursor_pointer()
                    .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                    .child(self.hover_target("isle-var-clear", HoverContent::Text("Clear Filter (Esc)".into()), HoverOptions::action_item()))
                    .on_click(cx.listener(|wb, _: &ClickEvent, _, cx| wb.edit_variable_filter(|input| input.set_value(String::new()), cx))))
            });
        div().flex().items_center().flex_none().h(px(36.)).px(px(8.)).child(field)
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
        let mut sash = div().relative().flex_none().w(px(1.)).h_full().bg(self.color("editorWidget.border")).child(gpui::deferred(handle));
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
                (self.debug.model.watch_expressions.is_empty() && self.debug_view.editing != Some(Editing::NewWatch)).then_some(("add", "Add Watch Expression"))
            } else if self.debug.focus.frame.is_none() {
                Some(("debug-pause", "Pause to inspect variables."))
            } else {
                self.debug.scopes.is_empty().then_some(("layers", "No variables in this frame."))
            };
            let items = div().id("isle-variable-content").debug_selector(|| "isle-variable-content".into())
                .relative().flex_1().min_h_0().flex().flex_col()
                .on_mouse_down(MouseButton::Right, cx.listener(move |wb, event: &MouseDownEvent, window, cx| {
                    wb.show_variable_pane_menu(expressions, gpui::Bounds::new(event.position, Default::default()), window, cx);
                }))
                .child(tree).when_some(empty, |items, (icon, label)| {
                let color = self.foreground_or(if expressions { "textLink.foreground" } else { "descriptionForeground" });
                let hint = div().id("isle-debug-empty").debug_selector(|| "isle-debug-empty".into()).flex().items_center().gap(px(5.))
                    .rounded(px(self.button_radius(6.))).px(px(self.button_padding(7., 26.))).py(px(4.)).text_color(color).text_size(px(12.))
                    .when(expressions, |hint| hint.role(Role::Button).aria_label(label).cursor_pointer()
                        .hover(|style| style.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(|wb, _: &ClickEvent, window, cx| wb.start_debug_view_edit(Editing::NewWatch, window, cx))))
                    .child(self.icon(icon, 16., 15., color)).child(label);
                items.child(div().absolute().inset_0().flex().items_center().justify_center().overflow_hidden().child(hint))
            });
            let width = f32::from(state.split_bounds.get().size.width);
            let share = if width > 0. {
                let min = (260. / width).min(0.52);
                state.width.clamp(min, (1. - 240. / width).max(min))
            } else { state.width };
            let variables = div().debug_selector(|| "isle-debug-locals".into()).min_w_0().w(relative(share)).h_full().overflow_hidden().flex_none().flex().flex_col()
                .child(self.locals_header(width > 0. && width * share < 225., cx)).child(items)
                .when(!expressions, |pane| pane.child(self.variable_filter(window, cx)));
            layout = layout.child(variables).child(self.variable_sash(cx));
        }
        layout.child(div().debug_selector(|| "isle-debug-lldb".into()).flex_1().min_w_0().h_full().flex().flex_col().child(console))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_memory_changes_do_not_permanently_block_watch_evaluation() {
        let mut eval = Evaluations::default();
        eval.sent(2);
        eval.answered();
        eval = eval.invalidated();
        eval.sent(1);
        eval.answered();
        eval = eval.invalidated();
        assert!(eval.blocked());
        eval.quiet_since = Some(Instant::now() - Duration::from_secs(2));
        eval = eval.invalidated();
        assert!(!eval.blocked());
        eval.sent(1);
        eval.answered();
        eval.quiet_since = Some(Instant::now() - Duration::from_secs(2));
        assert_eq!(eval.invalidated().echoes, 0);
    }

    #[gpui::test]
    fn sorting_watches_only_projects_their_expanded_children(cx: &mut gpui::TestAppContext) {
        use crate::workbench::variable_menu::tests::stopped_session;
        use serde_json::json;

        let (wb, cx, _host) = stopped_session(cx, json!({}));
        wb.update(cx, |wb, cx| {
            {
                let mut settings = wb.settings.lock().unwrap();
                settings.configuration.has_workspace = true;
                settings.configuration.workspace.set_value("rscode.design", json!("islands"));
                settings.configuration.layers_changed();
            }
            wb.debug.sessions[0].configuration["type"] = json!("lldb-dap");
            wb.debug.scopes.push(Variable { name: "Locals".into(), variables_reference: 4, ..Default::default() });
            let row = |i: usize| Variable { name: format!("item{i}"), value: i.to_string(), ..Default::default() };
            wb.debug.children.insert(("s".into(), 4), (0..2_000).map(row).collect());
            wb.debug.children.insert(("s".into(), 5), vec![row(12), row(2)]);
            let id = wb.debug.model.add_watch_expression("z");
            wb.debug.model.add_watch_expression("a");
            wb.debug.watch_values.insert(id.clone(), Variable { name: "z".into(), variables_reference: 5, ..Default::default() });
            wb.debug_view.expanded.insert(format!("watch/{id}"));
            wb.change_variable_sort(true, SortBy::Name, cx);
            for _ in 0..2 {
                let options = &wb.debug_view.variables;
                assert_eq!(options.watch_indices, [1, 0]);
                assert!(options.orders.get(&4).is_none_or(|order| order.watch.is_none()));
                assert_eq!(options.orders[&5].watch.as_ref().unwrap().indices, [1, 0]);
                wb.index_variables();
            }
            wb.change_variable_sort(true, SortBy::Declaration, cx);
            assert!(wb.debug_view.variables.orders[&5].watch.is_none());
        });
    }

    #[test]
    fn xcode_variables_distinguish_typed_values_and_untyped_lldb_summaries() {
        for (ty, value, expected) in [
            ("Swift.Optional<Swift.Int>", "nil", "circle-slash"),
            ("Swift.Optional<Swift.Bool>", "1", "symbol-boolean"),
            ("dict", "3 items", "symbol-object"),
            ("NoneType", "None", "circle-slash"),
            ("List<int>", "2 items", "symbol-array"),
            ("std::vector<int>", "size=2", "symbol-array"),
            ("Swift.Int?", "0xff", "symbol-number"),
            ("NSString *", "0x1", "symbol-string"),
            ("[Int]", "3 values", "symbol-array"),
            ("[[String: Int]]", "2 values", "symbol-array"),
            ("[(id: Int, count: Int)]", "2 values", "symbol-array"),
            ("[(handler: () -> Int, count: Int)]", "2 values", "symbol-array"),
            ("[String: [Int: Int]]", "2 key/value pairs", "symbol-object"),
            ("[String: Item]", "2 key/value pairs", "symbol-object"),
            ("Swift.UnsafePointer<Swift.Int>", "0x12345678", "link"),
            ("", "YES", "symbol-boolean"),
            ("", "@\"title\"", "symbol-string"),
            ("", "-5.1e-12", "symbol-number"),
        ] {
            let variable = Variable { type_name: Some(ty.into()), value: value.into(), ..Variable::default() };
            assert_eq!(variable_symbol(&variable), expected, "{ty} = {value}");
        }
        let mut receiver = Variable { name: "self".into(), type_name: Some("App.View".into()), value: "App.View".into(), ..Variable::default() };
        assert_eq!(variable_symbol(&receiver), "symbol-class");
        assert_eq!(variable_summary(&receiver, &receiver.value), "self: App.View");
        receiver.error = true;
        assert_eq!(variable_symbol(&receiver), "error");
    }
}
