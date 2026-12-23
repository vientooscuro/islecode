//! UserView.vue::reload and Table.vue::TableLazyLoad. Keep the displayed query until the
//! replacement and its labels are ready. A connection can have only one outstanding reply.
use super::{arguments::Filter, Layout, Model, Phase, Route, View, Workbench};
use gpui::{AnyElement, Context, Task, div, prelude::*, px};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Initial,
    Pages,
    Infinite,
    Eager,
}

#[derive(Clone)]
pub(super) struct PageQuery {
    mode: Mode,
    source_layout: Layout,
    pub page_size: usize,
    pub search: String,
    pub filters: Vec<Filter>,
    pub offset: usize,
    pub loaded: usize,
    pub more: bool,
    continuation: Option<String>,
}

impl Default for PageQuery {
    fn default() -> Self {
        Self::initial(super::PAGE)
    }
}

fn declared_size(attrs: &Value) -> Option<usize> {
    attrs["lazy_load"]["pagination"]["per_page"].as_u64().filter(|&size| size > 0).map(|size| size.min(500) as usize)
}

impl PageQuery {
    pub fn initial(page_size: usize) -> Self {
        Self {
            mode: Mode::Initial,
            source_layout: Layout::Table,
            page_size,
            search: String::new(),
            filters: Vec::new(),
            offset: 0,
            loaded: 0,
            more: false,
            continuation: None,
        }
    }

    fn initial_size(scope: usize) -> usize {
        if scope == 0 { super::PAGE } else { super::nested::PAGE }
    }

    pub fn first(scope: usize) -> Self {
        Self::initial(Self::initial_size(scope))
    }

    pub fn paginated(&self) -> bool {
        self.mode == Mode::Pages
    }

    fn uses_cursor(&self) -> bool {
        self.paginated() || (self.mode == Mode::Infinite && !self.search.is_empty())
    }

    pub fn can_append(&self) -> bool {
        self.mode == Mode::Infinite && self.more && self.loaded > 0 && self.offset == 0 && self.search.is_empty() && self.continuation.is_some()
    }

    fn prefix(&self) -> Option<usize> {
        (self.mode == Mode::Infinite && self.offset == 0 && self.search.is_empty() && self.loaded > self.page_size).then_some(self.loaded)
    }

    pub fn filter(&mut self, draft: &str) {
        let search = draft.trim();
        if self.search != search {
            self.search = search.to_owned();
            self.offset = 0;
            self.loaded = 0;
            self.continuation = None;
        }
    }

    pub fn same_source(&self, other: &Self) -> bool {
        self.source_layout == other.source_layout
    }

    pub fn same_page(&self, other: &Self) -> bool {
        self.same_source(other) && self.mode == other.mode && self.offset == other.offset && self.search == other.search && self.filters == other.filters && self.page_size == other.page_size
    }

    // A changed view definition can turn a paginated table into a board or vice versa.
    // A complete, unfiltered first window can be sliced directly, even on a type change.
    pub fn resolve(&mut self, scope: usize, data: &mut Value) -> bool {
        let attrs = &data["view"]["result"]["attributes"];
        let layout = Layout::from_attrs(attrs);
        let (mode, size) = match layout {
            Layout::Board | Layout::Timeline => (Mode::Eager, 5000),
            Layout::Menu | Layout::MultiSelect => (Mode::Eager, 250),
            _ => declared_size(attrs).map_or((Mode::Infinite, Self::initial_size(scope)), |size| (Mode::Pages, size)),
        };
        let initial = self.mode == Mode::Initial;
        let changed = !initial && (self.source_layout != layout || self.mode != mode);
        let more = data["more"] == true;
        // driver.js::loadView binds a live token to the resolved mode and requested pageSize.
        // Never relabel even a short, complete page with a different live identity.
        let different_token = data["pageToken"].is_string() && data["pageSize"].as_u64().unwrap_or(self.page_size as u64) != size as u64;
        if changed && data["view"]["result"]["rows"].is_array() && (different_token || self.offset != 0 || !self.search.is_empty() || (more && self.page_size < size)) {
            return false;
        }
        let prefix = self.prefix().filter(|_| !changed);
        self.source_layout = layout;
        self.mode = mode;
        self.more = more;
        self.continuation = if self.uses_cursor() {
            data["cursor"].as_str()
        } else if mode == Mode::Infinite {
            data["boundary"].as_str()
        } else {
            None
        }.filter(|s| !s.is_empty()).map(str::to_owned);
        let max = if mode == Mode::Eager { 5000 } else { 500 };
        if changed {
            self.page_size = size;
        } else if let Some(size) = data["pageSize"].as_u64().filter(|&n| n > 0 && n <= max) {
            self.page_size = size as usize;
        } else if initial && mode == Mode::Pages {
            // An older driver has only read the original window. Never skip the unseen tail.
            self.page_size = if self.more { size.min(self.page_size) } else { size };
        }
        if let Some(rows) = data.pointer_mut("/view/result/rows").and_then(Value::as_array_mut) {
            let count = prefix.unwrap_or(self.page_size);
            self.more |= rows.len() > count;
            rows.truncate(count);
            self.loaded = rows.len();
        }
        true
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PageMove {
    Reload,
    Turn,
    Append,
    Prefix,
    Filters,
    AutoFilters { replace: bool },
    FormMode,
}

impl PageMove {
    pub fn filters(self) -> bool {
        matches!(self, Self::Filters | Self::AutoFilters { .. })
    }

    pub fn changes_arguments(self) -> bool {
        self.filters() || self == Self::FormMode
    }
}

// Keep only the original placement and the latest destination. A failed
// read must leave a form or filter editor available for retry.
pub(super) struct PendingRoute {
    pub origin: PageRequest,
    pub route: Route,
}

#[derive(Default)]
pub(super) struct Redirects {
    pub depth: u8,
    pub pending: Option<Box<PendingRoute>>,
}

pub(super) struct PageRequest {
    pub redirects: Redirects,
    pub movement: PageMove,
    pub scope: usize,
    pub query: PageQuery,
    pub args: Value,
    previous_search: Option<String>,
    generation: u64,
}

impl PageRequest {
    pub(super) fn placement_scope(&self) -> usize {
        self.redirects.pending.as_ref().map_or(self.scope, |next| next.origin.scope)
    }

    pub(super) fn origin(mut self) -> Self {
        match self.redirects.pending.take() {
            Some(pending) => pending.origin,
            None => self,
        }
    }

    pub(super) fn home<'a>(&'a self, view: &'a View) -> &'a str {
        self.redirects.pending.as_ref().and_then(|p| p.route.target.as_ref()?.get("schema")?.as_str())
            .unwrap_or_else(|| view.home_at(self.scope))
    }

    pub fn resolve(&mut self, data: &mut Value) -> Result<bool, &'static str> {
        if self.movement != PageMove::Append {
            return Ok(self.query.resolve(self.scope, data));
        }
        let query = &mut self.query;
        let invalid = "The next portion of this view no longer matches. Reload the view.";
        let delta = data["append"].as_bool().ok_or(invalid)?;
        let offset = if delta { query.loaded } else { 0 };
        let result = &data["view"]["result"];
        let attributes = &result["attributes"];
        let count = result["rows"].as_array().ok_or(invalid)?.len();
        if !query.can_append()
            || data["restricted"] == true
            || data["offset"].as_u64() != Some(offset as u64)
            || data["pageSize"].as_u64().is_some_and(|size| size != query.page_size as u64)
            || Layout::from_attrs(attributes) != query.source_layout
            || declared_size(attributes).is_some()
            || count > (query.loaded - offset) + query.page_size
        {
            return Err(invalid);
        }
        query.more = data["more"].as_bool().ok_or(invalid)?;
        query.continuation = data["boundary"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        if query.more && (count == 0 || query.continuation.is_none()) {
            return Err(invalid);
        }
        query.loaded = offset + count;
        if !delta {
            self.movement = PageMove::Prefix;
        }
        Ok(true)
    }
}

struct PageRetry {
    query: PageQuery,
    ticket: super::buttons::ButtonTicket,
}

#[derive(Default)]
pub(super) struct Search {
    retry: Option<Box<PageRetry>>,
    pub scope: usize,
    pub running: Option<usize>,
    queued: bool,
    marked: bool,
    timer: Option<Task<()>>,
}

impl View {
    pub(super) fn load(&mut self) -> Value {
        self.start_page(0, self.route.query.clone())
    }

    pub(super) fn start_page(&mut self, scope: usize, query: PageQuery) -> Value {
        self.start_move(scope, query, PageMove::Reload)
    }

    fn start_move(&mut self, scope: usize, query: PageQuery, movement: PageMove) -> Value {
        self.start_read(scope, query, movement, self.args_at(scope).clone(), Redirects::default())
    }

    pub(super) fn change_arguments(&mut self, scope: usize, args: Value, movement: PageMove) {
        let filters = self.query_at(scope).filters.clone();
        self.change_query(scope, args, filters, movement);
    }

    pub(super) fn change_query(&mut self, scope: usize, args: Value, filters: Vec<Filter>, movement: PageMove) {
        let old = self.query_at(scope);
        // Arguments can change the server layout or lazy_load. Let the driver size its
        // first window before staging the new token. Keep an explicit page-size choice.
        let mut query = PageQuery::first(scope);
        if old.paginated() && self.model_at(scope).and_then(|m| declared_size(&m.attrs)).is_some_and(|size| old.page_size != size) {
            query.mode = Mode::Pages;
            query.source_layout = old.source_layout;
            query.page_size = old.page_size;
        }
        // UserView.vue::applyUpdatedArguments navigates at the root. Nested reloads
        // use the existing remoteSearch, even as they start again at the first row.
        if scope != 0 || !movement.filters() {
            query.search.clone_from(&old.search);
        }
        query.filters = filters;
        self.status.clear();
        let op = self.start_read(scope, query, movement, args, Redirects::default());
        self.send(op);
    }

    pub(super) fn start_read(&mut self, scope: usize, query: PageQuery, movement: PageMove, args: Value, redirects: Redirects) -> Value {
        self.search.timer = None;
        self.search.queued = false;
        let mode = match query.mode {
            Mode::Initial => "auto",
            Mode::Pages => "pages",
            Mode::Infinite => "infinite",
            Mode::Eager => "eager",
        };
        let mut op = json!({"type":"load","offset":query.offset,"limit":query.page_size,"args":args,"scope":scope,"pageMode":mode});
        if movement == PageMove::Append {
            op["append"] = true.into();
            op["boundary"] = json!(query.continuation);
            op["offset"] = query.loaded.into();
        } else if movement == PageMove::Reload && let Some(depth) = query.prefix() {
            op["prefix"] = depth.into();
        } else if redirects.pending.is_none() && !movement.changes_arguments() && self.live.inflight.is_none() && self.query_at(scope).uses_cursor() {
            let cursor = self.query_at_mut(scope).continuation.take();
            if movement == PageMove::Turn && let Some(cursor) = cursor {
                op["cursor"] = cursor.into();
            }
        }
        let target = redirects.pending.as_ref().and_then(|p| p.route.target.as_ref()).or_else(|| self.target_at(scope));
        if let Some(target) = target {
            op["target"] = target.clone();
            if target["args"] != args {
                op["target"]["args"] = args.clone();
            }
        }
        if query.mode == Mode::Initial {
            op["autoPage"] = true.into();
        }
        if !query.search.is_empty() {
            op["search"] = query.search.clone().into();
        }
        if !query.filters.is_empty() {
            op["filters"] = Filter::request(&query.filters);
        }
        let previous_search = (query.mode == Mode::Initial && self.search.running == Some(scope)).then(|| self.grid_at(scope).filter.trim().to_owned());
        if scope == 0 {
            self.search.retry = None;
        }
        self.phase = Phase::Loading(Box::new(PageRequest { scope, query, args, previous_search, movement, redirects, generation: self.cache.generation }));
        op
    }

    // Keep the requested page separate from the one still on screen. A retry
    // borrows the current route and arguments only while its owner is unchanged.
    pub(super) fn remember_page_retry(&mut self, request: PageRequest) {
        if matches!(request.movement, PageMove::Reload | PageMove::Turn)
            && self.model.is_some() && self.cache.generation == request.generation
        {
            self.search.retry = Some(Box::new(PageRetry { query: request.query, ticket: self.button_ticket() }));
        }
    }

    pub(super) fn can_retry_page(&self) -> bool {
        self.idle() && !self.dirty() && self.calendar.is_none() && self.input.view.marked.is_none()
            && self.grid.failed.is_some() && !self.shows_load_more()
            && self.search.retry.as_ref().is_some_and(|r| r.ticket == self.button_ticket() && r.query.search == self.grid.filter.trim())
    }

    pub(super) fn request_page(&mut self, scope: usize, query: PageQuery, movement: PageMove) {
        self.status.clear();
        if let Some((_, grid)) = self.grid_data(scope) {
            grid.sizes_open = false;
            grid.pending_search = false;
            self.search.running = Some(scope);
        }
        let op = self.start_move(scope, query, movement);
        self.send(op);
    }

    pub(super) fn search_placeholder(&self, scope: usize) -> &'static str {
        if scope == 0 && self.layout == Layout::Menu {
            "Find a Page"
        } else if !self.page_dirty(scope) {
            "Search"
        } else if self.model_at(scope).is_some_and(|m| m.rows.len() > 500) {
            "Search After Saving"
        } else {
            "Search This Page"
        }
    }

    pub(super) fn search_changed(&mut self, cx: &mut Context<Workbench>) {
        let scope = self.search.scope;
        if scope == 0 && self.layout == Layout::Menu {
            // The whole menu is on the page, so its search asks the server nothing.
            if self.input.view.marked.is_none() {
                self.find_in_menu(self.input.input.value.clone());
            }
            return;
        }
        if !(self.idle() || self.search.running == Some(scope) || self.live.inflight.is_some())
            || self.model_at(scope).is_none() || self.layout_at(scope) != Layout::Table || self.detail_at(scope).is_some()
        {
            return;
        }
        let marked = self.input.view.marked.is_some();
        if self.grid_at(scope).filter == self.input.input.value && self.search.marked == marked {
            return;
        }
        self.search.marked = marked;
        self.search.timer = None;
        self.search.queued = false;
        if marked {
            return;
        }
        let draft = self.input.input.value.clone();
        if scope == 0 && self.search.retry.as_ref().is_some_and(|r| r.query.search != draft.trim()) {
            self.search.retry = None;
        }
        let changed = draft.trim() != self.query_at(scope).search;
        let dirty = self.page_dirty(scope);
        if let Some((model, grid)) = self.grid_data(scope) {
            grid.filter = draft;
            grid.pending_search = changed;
            // The server can match fields outside the projection. Preview just the current page
            // while waiting, without hiding selected records or re-filtering a confirmed result.
            let local = changed && model.rows.len() <= 500 && (dirty || grid.selected.is_empty());
            if local || grid.local_filter {
                grid.local_filter = local;
                grid.refresh(model);
            }
        }
        self.resume_search(cx);
    }

    pub(super) fn pause_search(&mut self, cx: &mut Context<Workbench>) {
        let marked = self.input.view.marked.is_some();
        self.input.view.reset();
        if marked && self.argument_input().is_some() {
            self.pause_argument_composition();
        } else if marked && !self.filters_open() && self.text_edit.is_none() && self.selection.is_none() && self.picker.is_none() {
            self.search_changed(cx);
        }
        self.search.timer = None;
        self.search.queued = false;
    }

    pub(super) fn resume_search(&mut self, cx: &mut Context<Workbench>) {
        let scope = self.search.scope;
        if self.filters_open() || self.model_at(scope).is_none() || !self.grid_at(scope).pending_search || self.page_dirty(scope) || self.input.view.marked.is_some() {
            return;
        }
        let ticket = self.ticket();
        let delay = cx.background_executor().timer(Duration::from_millis(300));
        self.search.timer = Some(cx.spawn(async move |wb, cx| {
            delay.await;
            let _ = wb.update(cx, |wb, cx| {
                if wb.workspace_trust.is_trusted()
                    && wb.editors.active().is_some_and(|e| e.document().scheme == super::SCHEME)
                    && let Some(view) = wb.ozma.as_mut().filter(|v| v.ticket() == ticket && v.search.scope == scope)
                {
                    view.submit_search();
                    cx.notify();
                }
            });
        }));
    }

    pub(super) fn submit_search(&mut self) {
        self.search.timer = None;
        let scope = self.search.scope;
        if self.input.view.marked.is_some()
            || self.calendar.is_some()
            || self.model_at(scope).is_none()
            || self.page_dirty(scope)
            || self.detail_at(scope).is_some()
            || self.layout_at(scope) != Layout::Table
        {
            return;
        }
        if self.search.running == Some(scope) || self.live.inflight.is_some() {
            self.search.queued = true;
            return;
        }
        if !self.idle() {
            return;
        }
        let mut query = self.query_at(scope).clone();
        query.filter(&self.grid_at(scope).filter);
        if query.search != self.query_at(scope).search {
            self.request_page(scope, query, PageMove::Reload);
        }
    }

    pub(super) fn resume_after_refresh(&mut self, cx: &mut Context<Workbench>) {
        // The live read borrowed the reply while the user typed. Keep Enter
        // immediate and leave an unexpired debounce timer alone.
        if std::mem::take(&mut self.search.queued) {
            self.submit_search();
        } else if self.search.timer.is_none() {
            self.resume_search(cx);
        }
    }

    pub(super) fn obsolete_page(&mut self, pending: &PageRequest) -> bool {
        let scope = pending.scope;
        let draft = pending.previous_search.as_deref().unwrap_or(&pending.query.search);
        if self.search.running != Some(scope) || (self.grid_at(scope).filter.trim() == draft && self.input.view.marked.is_none()) {
            return false;
        }
        self.search.running = None;
        if self.query_at(scope).can_append() && let Some((_, grid)) = self.grid_data(scope) {
            // A superseded read has already consumed the driver's boundary.
            grid.failed = Some(PageMove::Reload);
        }
        if std::mem::take(&mut self.search.queued) {
            self.submit_search();
        }
        true
    }

    pub(super) fn finish_page(&mut self, scope: usize, failed: Option<PageMove>) {
        self.search.running = None;
        self.search.queued = false;
        if failed.is_some() && self.search.scope == scope {
            self.search.timer = None;
        }
        if failed.is_some() && let Some((model, grid)) = self.grid_data(scope) {
            grid.failed = failed;
            grid.pending_search = false;
            if grid.local_filter {
                grid.local_filter = false;
                grid.refresh(model);
            }
        }
    }

    pub(super) fn watch_scroll(&self, scope: usize, cx: &mut Context<Workbench>) {
        let query = self.query_at(scope);
        if !query.can_append() {
            return;
        }
        let grid = self.grid_at(scope);
        for (layout, state) in [(Layout::Table, &grid.list), (Layout::Form, &grid.forms)] {
            let workbench = cx.weak_entity();
            let source = std::rc::Rc::new((self.tab, query.continuation.clone()));
            state.set_scroll_handler(move |event, _, cx| {
                if !event.is_scrolled {
                    return;
                }
                // ListState is borrowed during the scroll callback. Also discard queued events
                // from an old placement, even if its scope number has since been reused.
                let workbench = workbench.clone();
                let source = source.clone();
                let visible = event.visible_range.len();
                cx.defer(move |cx| {
                    let _ = workbench.update(cx, |wb, cx| {
                        let Some(v) = wb.ozma.get(source.0).filter(|v| v.model_at(scope).is_some()) else { return };
                        if v.layout_at(scope) != layout || v.query_at(scope).continuation != source.1 || v.grid_at(scope).failed.is_some() {
                            return;
                        }
                        let grid = v.grid_at(scope);
                        let state = if layout == Layout::Table { &grid.list } else { &grid.forms };
                        let top = state.logical_scroll_top();
                        if (top.item_ix > 0 || top.offset_in_item > px(0.)) && top.item_ix + visible + 3 >= state.item_count() {
                            wb.with_ozma_tab(source.0, |wb| wb.ozma_load_more(scope, cx));
                        }
                    });
                });
            });
        }
    }
}

impl Workbench {
    pub(super) fn ozma_load_more(&mut self, scope: usize, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(tab) = self.ozma.as_ref().map(|v| v.tab) else { return };
        if !self.ozma.selected(tab) && !self.editors.group_ids_mru().into_iter().any(|group| self.editors.group_active_tab(group).and_then(super::TabId::of) == Some(tab)) {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.calendar.is_none() && v.input.view.marked.is_none()) else { return };
        if view.model_at(scope).is_none() || view.detail_at(scope).is_some() || view.page_dirty(scope) {
            return;
        }
        let query = view.query_at(scope);
        let grid = view.grid_at(scope);
        if !query.can_append() || grid.pending_search || grid.filter.trim() != query.search {
            return;
        }
        let movement = if grid.failed.is_some_and(|m| m != PageMove::Append) { PageMove::Reload } else { PageMove::Append };
        view.request_page(scope, query.clone(), movement);
        cx.notify();
    }

    pub(super) fn ozma_retry_page(&mut self, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(view) = self.ozma.as_mut().filter(|v| v.can_retry_page())
            && let Some(retry) = view.search.retry.take()
        {
            // A page turn may already have consumed its single-use cursor.
            view.request_page(0, retry.query, PageMove::Reload);
            cx.notify();
        }
    }

    pub(super) fn ozma_page(&mut self, scope: usize, offset: usize, size: Option<usize>, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.calendar.is_none() && v.input.view.marked.is_none()) else { return };
        if view.page_dirty(scope) || (scope != 0 && view.model_at(scope).is_none()) {
            return;
        }
        let mut query = view.query_at(scope).clone();
        query.offset = offset;
        if let Some(size) = size {
            query.page_size = size;
        }
        if view.model_at(scope).is_some() {
            query.filter(&view.grid_at(scope).filter);
        }
        let current = view.query_at(scope);
        let movement = if size.is_none() && query.search == current.search && query.offset.abs_diff(current.offset) == current.page_size {
            PageMove::Turn
        } else {
            PageMove::Reload
        };
        view.request_page(scope, query, movement);
        cx.notify();
    }

    pub(super) fn ozma_size_button(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let size = view.query_at(scope).page_size;
        self.ozma_button(model.ui_id("ozma-page-size"), format!("{size} ▾"), false, cx, move |wb, _, cx| {
            if let Some(v) = wb.ozma.as_mut().filter(|v| v.idle() && !v.page_dirty(scope))
                && let Some((_, grid)) = v.grid_data(scope)
            {
                grid.sizes_open = !grid.sizes_open;
                v.remeasure_ancestors(scope);
                cx.notify();
            }
        })
    }

    pub(super) fn ozma_sizes(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let mut sizes = vec![5, 10, 25, 50, 100, 500];
        if let Some(size) = declared_size(&model.attrs) && let Err(i) = sizes.binary_search(&size) {
            sizes.insert(i, size);
        }
        div()
            .flex()
            .flex_none()
            .flex_wrap()
            .justify_end()
            .items_center()
            .gap(px(4.))
            .child("Rows per Page")
            .children(sizes.into_iter().map(|size| {
                self.ozma_button(model.ui_id(format!("ozma-page-size-{size}")), size.to_string(), size == view.query_at(scope).page_size, cx,
                    move |wb, _, cx| wb.ozma_page(scope, 0, Some(size), cx))
            }))
            .into_any_element()
    }
}
