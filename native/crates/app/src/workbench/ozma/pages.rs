//! UserView.vue::reload and Table.vue::TableLazyLoad. Keep the displayed query until the
//! replacement and its labels are ready. A connection can have only one outstanding reply.
use super::{Layout, Model, Phase, View, Workbench};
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
    pub offset: usize,
    pub loaded: usize,
    pub more: bool,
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
            offset: 0,
            loaded: 0,
            more: false,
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

    pub fn filter(&mut self, draft: &str) {
        let search = draft.trim();
        if self.search != search {
            self.search = search.to_owned();
            self.offset = 0;
        }
    }

    pub fn same_source(&self, other: &Self) -> bool {
        self.source_layout == other.source_layout
    }

    pub fn same_page(&self, other: &Self) -> bool {
        self.same_source(other) && self.mode == other.mode && self.offset == other.offset && self.search == other.search && self.page_size == other.page_size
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
        if changed && data["view"]["result"]["rows"].is_array() && (self.offset != 0 || !self.search.is_empty() || (more && self.page_size < size)) {
            return false;
        }
        self.source_layout = layout;
        self.mode = mode;
        self.more = more;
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
            self.more |= rows.len() > self.page_size;
            rows.truncate(self.page_size);
            self.loaded = rows.len();
        }
        true
    }
}

pub(super) struct PageRequest {
    pub scope: usize,
    pub query: PageQuery,
    pub args: Value,
    previous_search: Option<String>,
}

#[derive(Default)]
pub(super) struct Search {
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
        self.search.timer = None;
        self.search.queued = false;
        let args = self.args_at(scope).clone();
        let mut op = json!({"type":"load","offset":query.offset,"limit":query.page_size,"args":args});
        if let Some(target) = self.target_at(scope) {
            op["target"] = target.clone();
        }
        if query.mode == Mode::Initial {
            op["autoPage"] = true.into();
        }
        if !query.search.is_empty() {
            op["search"] = query.search.clone().into();
        }
        let previous_search = (query.mode == Mode::Initial && self.search.running == Some(scope)).then(|| self.grid_at(scope).filter.trim().to_owned());
        self.phase = Phase::Loading(Box::new(PageRequest { scope, query, args, previous_search }));
        op
    }

    fn request_page(&mut self, scope: usize, query: PageQuery) {
        self.status.clear();
        if let Some((_, grid)) = self.grid_data(scope) {
            grid.sizes_open = false;
            grid.pending_search = false;
            self.search.running = Some(scope);
        }
        let op = self.start_page(scope, query);
        self.send(op);
    }

    pub(super) fn search_placeholder(&self, scope: usize) -> &'static str {
        if !self.page_dirty(scope) {
            "Search"
        } else if self.model_at(scope).is_some_and(|m| m.rows.len() > 500) {
            "Search After Saving"
        } else {
            "Search This Page"
        }
    }

    pub(super) fn search_changed(&mut self, cx: &mut Context<Workbench>) {
        let scope = self.search.scope;
        if !(self.idle() || self.search.running == Some(scope)) || self.model_at(scope).is_none() || self.layout_at(scope) != Layout::Table || self.detail_at(scope).is_some() {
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

    pub(super) fn resume_search(&mut self, cx: &mut Context<Workbench>) {
        let scope = self.search.scope;
        if self.model_at(scope).is_none() || !self.grid_at(scope).pending_search || self.page_dirty(scope) || self.input.view.marked.is_some() {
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
        if self.search.running == Some(scope) {
            self.search.queued = true;
            return;
        }
        if !self.idle() {
            return;
        }
        let mut query = self.query_at(scope).clone();
        query.filter(&self.grid_at(scope).filter);
        if query.search != self.query_at(scope).search {
            self.request_page(scope, query);
        }
    }

    pub(super) fn obsolete_page(&mut self, pending: &PageRequest) -> bool {
        let scope = pending.scope;
        let draft = pending.previous_search.as_deref().unwrap_or(&pending.query.search);
        if self.search.running != Some(scope) || (self.grid_at(scope).filter.trim() == draft && self.input.view.marked.is_none()) {
            return false;
        }
        self.search.running = None;
        if std::mem::take(&mut self.search.queued) {
            self.submit_search();
        }
        true
    }

    pub(super) fn finish_page(&mut self, scope: usize, failed: bool) {
        self.search.running = None;
        self.search.queued = false;
        if failed && let Some((model, grid)) = self.grid_data(scope) {
            grid.pending_search = false;
            if grid.local_filter {
                grid.local_filter = false;
                grid.refresh(model);
            }
        }
    }
}

impl Workbench {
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
        view.request_page(scope, query);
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
