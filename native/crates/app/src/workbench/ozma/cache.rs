//! Only an explicit Back can reuse a page. Navigation history keeps the cheap
//! query and presentation state independently, so eviction always falls back to a read.
use super::{Grid, Model, Outcome, Phase, View, Workbench, nested::Nested, pages::PageMove};
use gpui::{Context, Task};
use serde_json::Value;
use std::{
    collections::{BTreeSet, VecDeque},
    mem::{size_of, size_of_val},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(45);
const PAGES: usize = 8;
const BUDGET: usize = 24 * 1024 * 1024;

struct Snapshot {
    key: u64,
    saved: Instant,
    bytes: usize,
    tokens: Vec<String>,
    model: Model,
    grid: Grid,
    nested: Nested,
    detail: Option<usize>,
    search_scope: usize,
    _expiry: Task<()>,
}

#[derive(Default)]
pub(super) struct Cache {
    serial: u64,
    pages: VecDeque<Box<Snapshot>>,
    pub generation: u64,
    context_generation: u64,
    pub stale: bool,
    pub(super) discard_reply: bool,
}

// Estimate on the parsing executor. Account for the source, display strings,
// row indices and derived cells. Appends and patches add to the estimate.
pub(super) fn response_bytes(data: &Value) -> usize {
    fn weight(value: &Value) -> usize {
        size_of::<Value>() + match value {
            Value::String(s) => s.len(),
            Value::Array(items) => items.iter().map(weight).sum(),
            Value::Object(items) => items.iter().map(|(key, child)| key.len() + 64 + weight(child)).sum(),
            _ => 0,
        }
    }
    if data["restricted"] == true || !data["error"].is_null() {
        return usize::MAX;
    }
    weight(data).saturating_mul(2)
}

pub(super) fn page_bytes(data: &Value, model: &Model) -> usize {
    let rows: usize = model.rows.iter().map(|row| {
        256 + row.iter().map(|cell| {
            let media = if cell.media.is_some() { 4096 } else { 0 };
            size_of_val(cell) + 128 + media + cell.display.len() * 2
        }).sum::<usize>()
    }).sum();
    response_bytes(data).saturating_add(rows).saturating_add(size_of::<Snapshot>())
}

impl Cache {
    // Every save and action advances generation as part of its own write.
    // Only a schema or identity change retires its follow-up instructions.
    pub(super) fn outdated_operation(&self, data: &Value) -> bool {
        data["generation"].as_u64().is_some_and(|generation| generation < self.context_generation)
    }

    fn tokens(&self) -> impl Iterator<Item = &String> {
        self.pages.iter().flat_map(|page| &page.tokens)
    }

    pub fn watch_tokens(&mut self, active: usize) -> Vec<String> {
        while !self.pages.is_empty() && active + self.tokens().count() > 4096 {
            self.pages.pop_front();
        }
        self.tokens().cloned().collect()
    }

    pub fn clear(&mut self) {
        self.pages.clear();
    }

    pub fn remove(&mut self, key: Option<u64>) {
        if let Some(key) = key {
            self.pages.retain(|page| page.key != key);
        }
    }

    pub fn live_event(&mut self, event: &Value) {
        if self.pages.is_empty() {
            return;
        }
        if event["online"] == false {
            self.pages.clear();
            return;
        }
        let mut changed = BTreeSet::new();
        for page in event["pages"].as_array().into_iter().flatten().take(4096) {
            if page["kind"] == "schema" {
                self.pages.clear();
                return;
            }
            if let Some(token) = page["token"].as_str() {
                changed.insert(token);
            }
        }
        self.pages.retain(|snapshot| !snapshot.tokens.iter().any(|t| changed.contains(t.as_str())));
    }
}

impl View {
    fn stop_read(&mut self) {
        let scope = self.phase.page_scope();
        let options = matches!(self.phase, Phase::Options);
        self.phase = Phase::Idle;
        self.live.inflight = None;
        if self.hidden_until_reload {
            return;
        }
        if options && let Some(picker) = &mut self.picker {
            picker.interrupted();
            return;
        }
        if let Some(scope) = scope {
            self.finish_page(scope, Some(PageMove::Reload));
            if scope != 0 {
                self.interrupted_related(scope);
                return;
            }
        }
        if self.selection.take().is_some() {
            self.reset_input();
        }
        if !self.cache.discard_reply {
            self.status = "This view changed. Refresh to load the latest data.".into();
        }
    }

    pub(super) fn reject_outdated_read(&mut self, data: &Value, cx: &mut Context<Workbench>) -> Option<Outcome> {
        if !matches!(self.phase, Phase::Loading(_) | Phase::Labels(_) | Phase::Options | Phase::Selecting | Phase::Resolve(_) | Phase::Markup(_)) {
            return None;
        }
        if !self.cache.discard_reply && data["generation"].as_u64().is_none_or(|epoch| epoch >= self.cache.generation) {
            return None;
        }
        let pending = if let Some(id) = self.resolving_creation() {
            // The insert succeeded. Report its ID as unavailable for linking
            // without using the label or record returned by the old lookup.
            self.resolve_selection(id, &Value::Null, cx)
        } else {
            self.stop_read();
            self.wait_for_request()
        };
        self.cache.discard_reply = false;
        Some(pending)
    }

    pub(super) fn invalidate(&mut self, event: &Value, cx: &mut Context<Workbench>) {
        let Some(generation) = event["generation"].as_u64().filter(|g| *g > self.cache.generation) else { return };
        let Some(reason @ ("access" | "auth" | "schema" | "write")) = event["reason"].as_str() else { return };
        self.cache.generation = generation;
        if matches!(reason, "auth" | "schema") {
            self.cache.context_generation = generation;
        }
        self.drop_filters();
        if reason != "write" {
            self.forget_authors();
            self.copied_refs = None;
        }
        self.cache.clear();
        self.cache.stale |= self.model.is_some();
        if let Some(parent) = &mut self.parent {
            parent.invalidate(event, cx);
        }
        // A parser or markup task already holds a reply. Cancel it by revision,
        // keeping the channel available for a retry. Replies still in the worker
        // are filtered by generation without replacing that outstanding reply.
        if matches!(self.phase, Phase::Preparing(_)) {
            self.stop_read();
            self.revision += 1;
        }
        // A label response can be current even if its underlying rows are not.
        if matches!(self.phase, Phase::Labels(_)) {
            self.cache.discard_reply = true;
        }
        // A choice owns the original reply. Leave that channel for Retry, never
        // dispatch either branch (including the question's "no" branch) on invalidation.
        if matches!(self.phase, Phase::Choosing(_)) {
            self.phase = Phase::Idle;
            if reason == "write" && self.model.is_some() {
                return;
            }
            if reason != "access" {
                self.require_reload(0, "The view changed. Reload to continue. No operation will be repeated.".into(), cx);
                return;
            }
        }
        if reason != "access" {
            return;
        }
        self.cache.discard_reply = matches!(self.phase,
            Phase::Loading(_) | Phase::Labels(_) | Phase::Options | Phase::Selecting | Phase::Resolve(_) | Phase::Markup(_) | Phase::Running(_)
        );
        if matches!(self.phase, Phase::Confirming) {
            self.phase = Phase::Idle;
            if let Some(save) = self.save_result.take() {
                let _ = save.send(false);
            }
        }
        self.revision += 1;
        let created = self.resolving_creation();
        self.calendar = None;
        self.picker = None;
        self.selection = None;
        self.live.inflight = None;
        if !self.text_dirty() {
            self.reset_input();
        }
        let mut message = "Access changed. Reload to check permissions.".to_owned();
        if let Some(id) = created {
            message.push_str(&format!(" Record #{id} was saved but could not be linked."));
        }
        self.require_reload(0, message, cx);
    }

    pub(super) fn cache_page(&mut self, cx: &mut Context<Workbench>) -> Option<u64> {
        if self.cache.stale || !self.live.cacheable() || !self.nested.cacheable()
            || !self.visible() || !self.idle() || self.dirty() || self.search.running.is_some()
        {
            return None;
        }
        let mut tokens = Vec::new();
        let mut bytes = 0usize;
        for model in self.models() {
            let grid = self.grid_at(model.scope);
            bytes = bytes.saturating_add(model.cache_bytes);
            if bytes > BUDGET || grid.failed.is_some() || grid.pending_search || grid.filter.trim() != self.query_at(model.scope).search {
                return None;
            }
            if let Some(token) = &model.page_token {
                tokens.push(token.clone());
            }
        }
        self.clear_highlights();
        let model = self.model.take()?;
        let tab = self.tab;
        self.cache.serial += 1;
        let key = self.cache.serial;
        let saved = cx.background_executor().now();
        let delay = cx.background_executor().timer(TTL);
        let expiry = cx.spawn(async move |wb, cx| {
            delay.await;
            let _ = wb.update(cx, |wb, _| wb.evict_ozma_page(tab, key));
        });
        self.cache.pages.push_back(Box::new(Snapshot {
            key, saved, bytes, tokens, model,
            grid: std::mem::take(&mut self.grid),
            nested: std::mem::take(&mut self.nested),
            detail: self.detail,
            search_scope: self.search.scope,
            _expiry: expiry,
        }));
        Some(key)
    }

    pub(super) fn restore_cached(&mut self, key: Option<u64>, cx: &Context<Workbench>) -> bool {
        let Some(index) = self.cache.pages.iter().position(|page| Some(page.key) == key) else { return false };
        let page = self.cache.pages.remove(index).unwrap();
        if cx.background_executor().now().saturating_duration_since(page.saved) >= TTL {
            return false;
        }
        self.frames.clear();
        self.filters = None;
        self.copied_refs = None;
        self.range = None;
        self.model = Some(page.model);
        self.grid = page.grid;
        self.nested = page.nested;
        self.detail = page.detail;
        self.return_to = None;
        self.calendar = None;
        self.search = Default::default();
        self.search.scope = page.search_scope;
        self.reset_input();
        self.cache.stale = false;
        self.status.clear();
        self.revision += 1;
        true
    }
}

impl Workbench {
    fn evict_ozma_page(&mut self, tab: super::TabId, key: u64) {
        if let Some(view) = self.ozma.get_mut(tab) {
            view.cache.remove(Some(key));
            view.sync_evictions(&self.host);
        }
    }

    pub(super) fn trim_ozma_cache(&mut self) {
        // At most PAGES + 1 records across the workbench, independent of the
        // number of history entries in any one tab.
        let mut records = self.ozma.iter().flat_map(|view| {
            view.cache.pages.iter().map(move |page| (page.saved, view.tab, page.key, page.bytes))
        }).collect::<Vec<_>>();
        let mut bytes: usize = records.iter().map(|r| r.3).sum();
        records.sort_unstable();
        for (left, (_, tab, key, size)) in (1..=records.len()).rev().zip(records) {
            if left <= PAGES && bytes <= BUDGET {
                break;
            }
            self.evict_ozma_page(tab, key);
            bytes -= size;
        }
    }
}
