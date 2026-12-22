//! FormControl.vue::user_view. Each placement owns a real page, grid and query defaults.
//! The parent owns input, connection and transaction. Zero is always the root scope.
mod expand;
mod render;
use super::{Grid, Layout, Model, PageQuery, PageRequest, View, Workbench, navigation, pages::PageMove};
use gpui::Context;
use serde_json::Value;
use std::{
    cell::{Cell, OnceCell},
    collections::{BTreeMap, BTreeSet, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
    rc::Rc,
};

// The open form loads all its visible panels. Limit only their recursive fan-out.
const RECURSIVE_LOADS: usize = 6;
const MAX_DEPTH: usize = 3;
pub(super) const PAGE: usize = 20;

#[derive(Default)]
pub(super) struct Nested {
    placements: BTreeMap<(usize, usize, usize), usize>,
    entries: BTreeMap<usize, Child>,
    saved: BTreeMap<(usize, usize, usize), SavedPage>,
    parent_rows: BTreeMap<usize, super::model::records::SavedRows>,
    queue: VecDeque<usize>,
    restoring_heights: bool,
    // Ancestors remain mounted in the model but only the top panel is laid out.
    pub(super) expanded: Vec<usize>,
    serial: usize,
    recursive_loads: usize,
}

// Carry query and presentation state across a clean read, never a child's data or failed request.
struct SavedPage {
    scope: usize,
    auto_height: gpui::Pixels,
    restore: Option<Box<super::table::SavedGrid>>,
    target: Value,
    applied: Option<Value>,
    defaults: Value,
    query: PageQuery,
}

struct Child {
    parent: usize,
    row: usize,
    col: usize,
    target: Value,
    applied: Option<Value>,
    defaults: Value,
    read_only: bool,
    soft_disabled: bool,
    expand_focus: OnceCell<gpui::FocusHandle>,
    auto_height: OnceCell<Rc<Cell<gpui::Pixels>>>,
    query: PageQuery,
    retry: Option<(PageQuery, PageMove)>,
    restore: Option<Box<super::table::SavedGrid>>,
    grid: Grid,
    detail: Option<usize>,
    model: Option<Model>,
    error: Option<String>,
}

impl Child {
    fn matches(&self, target: &Value, link: &Value) -> bool {
        self.target == *target && self.defaults == *link.get("default_values").unwrap_or(&link["defaultValues"])
    }
}

impl Nested {
    pub fn cacheable(&self) -> bool {
        self.queue.is_empty() && self.entries.values().all(|child| {
            child.model.is_some() && child.error.is_none() && child.retry.is_none() && child.target["new"] != true
        })
    }

    pub fn clear_pages(&mut self) {
        *self = self.take_saved();
    }

    pub fn take_saved(&mut self) -> Self {
        let saved = std::mem::take(&mut self.saved);
        let serial = saved.values().map(|s| s.scope).max().unwrap_or_default();
        let parent_rows = std::mem::take(&mut self.parent_rows);
        Self { saved, parent_rows, serial, ..Default::default() }
    }

    pub fn remap_saved(&mut self, scope: usize, model: &Model) {
        let Some(rows) = self.parent_rows.remove(&scope) else { return };
        let remap = model.map_rows(&rows);
        let keys = self.saved.range((scope, 0, 0)..=(scope, usize::MAX, usize::MAX)).map(|(&key, _)| key).collect::<Vec<_>>();
        let moved = keys.into_iter().filter_map(|key| {
            let saved = self.saved.remove(&key)?;
            Some(((scope, *remap.get(&key.1)?, key.2), saved))
        }).collect::<Vec<_>>();
        self.saved.extend(moved);
    }

    fn can_auto_load(&self, parent: usize) -> bool {
        parent == 0 || self.recursive_loads < RECURSIVE_LOADS
    }

    pub(super) fn contains(&self, ancestor: usize, mut scope: usize) -> bool {
        while let Some(child) = self.entries.get(&scope) {
            if scope == ancestor {
                return true;
            }
            scope = child.parent;
        }
        false
    }
    fn remove_entry(&mut self, scope: usize) -> Option<Child> {
        self.expanded.retain(|&s| s != scope);
        self.entries.remove(&scope)
    }

    fn prune(&mut self, scope: usize) {
        let remove = self.entries.keys().copied().filter(|&s| s != scope && self.contains(scope, s)).collect::<Vec<_>>();
        for s in remove {
            if let Some(child) = self.remove_entry(s) {
                self.placements.remove(&(child.parent, child.row, child.col));
            }
        }
        self.queue.retain(|s| self.entries.contains_key(s));
    }

    fn dirty_below(&self, scope: usize) -> bool {
        self.entries.iter().any(|(&s, c)| c.model.as_ref().is_some_and(Model::dirty) && self.contains(scope, s))
    }

    pub fn remove_draft(&mut self, parent: usize, row: usize) {
        let removed = self
            .entries
            .iter()
            .filter_map(|(&s, c)| (c.parent == parent && c.row == row).then_some(s))
            .collect::<Vec<_>>();
        for scope in removed {
            self.prune(scope);
            self.remove_entry(scope);
        }
        self.placements.clear();
        for (&scope, c) in &mut self.entries {
            if c.parent == parent && c.row > row {
                c.row -= 1;
            }
            self.placements.insert((c.parent, c.row, c.col), scope);
        }
    }

    pub fn reset_creation(&mut self, scope: usize) {
        if let Some(child) = self.entries.get_mut(&scope)
            && child.target["new"] == true
            && let Some(model) = &mut child.model
            && model.rows.is_empty()
        {
            match model.insert(&child.defaults, vec![]) {
                Ok(_) => model.blank = true,
                Err(message) => child.error = Some(message),
            }
        }
    }

    pub fn grids_mut(&mut self) -> impl Iterator<Item = &mut Grid> {
        self.entries.values_mut().map(|c| &mut c.grid)
    }

    pub fn discard(&mut self) {
        self.expanded.clear();
        for child in self.entries.values_mut() {
            if let Some(model) = &mut child.model {
                model.discard();
                if child.target["new"] == true && model.insert(&child.defaults, vec![]).is_ok() {
                    model.blank = true;
                }
                child.detail = None;
                child.grid.clear_selection();
                child.grid.refresh(model);
            }
        }
    }
}

impl Model {
    pub fn ui_id(&self, id: impl Into<String>) -> String {
        scoped_id(self.scope, id)
    }
}

/// The controls of a view that has no model yet are named the same.
pub(super) fn scoped_id(scope: usize, id: impl Into<String>) -> String {
    let id = id.into();
    if scope == 0 {
        id
    } else {
        format!("ozma-child-{scope}-{}", id.strip_prefix("ozma-").unwrap_or(&id))
    }
}

impl View {
    pub(super) fn models(&self) -> impl Iterator<Item = &Model> {
        self.model.iter().chain(self.nested.entries.values().filter_map(|c| c.model.as_ref()))
    }

    pub(super) fn forget_authors(&mut self) {
        for model in self.model.iter_mut().chain(self.nested.entries.values_mut().filter_map(|entry| entry.model.as_mut())) {
            model.username = None;
        }
    }

    pub(super) fn placement_chain(&self, scope: usize) -> impl Iterator<Item = &Model> {
        std::iter::successors(Some(scope), |id| self.nested.entries.get(id).map(|child| child.parent)).filter_map(|id| self.model_at(id))
    }

    pub(super) fn model_at(&self, scope: usize) -> Option<&Model> {
        if scope == 0 {
            self.model.as_ref()
        } else {
            self.nested.entries.get(&scope)?.model.as_ref()
        }
    }

    pub(super) fn model_at_mut(&mut self, scope: usize) -> Option<&mut Model> {
        if scope == 0 {
            self.model.as_mut()
        } else {
            self.nested.entries.get_mut(&scope)?.model.as_mut()
        }
    }

    pub(super) fn grid_data(&mut self, scope: usize) -> Option<(&Model, &mut Grid)> {
        if scope == 0 {
            Some((self.model.as_ref()?, &mut self.grid))
        } else {
            let entry = self.nested.entries.get_mut(&scope)?;
            Some((entry.model.as_ref()?, &mut entry.grid))
        }
    }

    pub(super) fn grid_at(&self, scope: usize) -> &Grid {
        if scope == 0 { &self.grid } else { &self.nested.entries[&scope].grid }
    }

    pub(super) fn home_at(&self, scope: usize) -> &str {
        self.nested
            .entries
            .get(&scope)
            .and_then(|c| c.target["schema"].as_str())
            .unwrap_or_else(|| self.home_schema())
    }

    pub(super) fn args_at(&self, scope: usize) -> &Value {
        self.nested.entries.get(&scope).map_or(&self.route.args, |c| c.applied.as_ref().unwrap_or(&c.target["args"]))
    }

    pub(super) fn opening_args(&self, scope: usize) -> &Value {
        self.nested.entries.get(&scope).map_or_else(|| self.route.initial_args.as_deref().unwrap_or(&self.route.args), |c| &c.target["args"])
    }

    pub(super) fn defaults_at(&self, scope: usize) -> &Value {
        self.nested.entries.get(&scope).map_or(&self.route.defaults, |c| &c.defaults)
    }

    pub(super) fn target_at(&self, scope: usize) -> Option<&Value> {
        if scope == 0 { self.route.target.as_ref() } else { Some(&self.nested.entries.get(&scope)?.target) }
    }

    pub(super) fn query_at(&self, scope: usize) -> &PageQuery {
        self.nested.entries.get(&scope).map_or(&self.route.query, |c| &c.query)
    }

    pub(super) fn query_at_mut(&mut self, scope: usize) -> &mut PageQuery {
        if scope == 0 { &mut self.route.query } else { &mut self.nested.entries.get_mut(&scope).unwrap().query }
    }

    pub(super) fn page_dirty(&self, scope: usize) -> bool {
        if scope == 0 { self.dirty() } else { self.nested.dirty_below(scope) }
    }

    pub(super) fn offset_at(&self, scope: usize) -> usize {
        self.query_at(scope).offset
    }

    pub(super) fn clear_highlights(&mut self) {
        for grid in std::iter::once(&mut self.grid).chain(self.nested.entries.values_mut().map(|child| &mut child.grid)) {
            grid.changed.clear();
            grid.changed_token = None;
        }
    }

    pub(super) fn remember_related(&mut self) {
        let mut parents = BTreeMap::<usize, BTreeSet<usize>>::new();
        self.nested.saved = self.nested.entries.iter().map(|(&scope, child)| {
            parents.entry(child.parent).or_default().insert(child.row);
            let mut query = child.query.clone();
            let restore = child.model.as_ref().and_then(|model| {
                let unchanged = query.search == child.grid.filter.trim();
                query.filter(&child.grid.filter);
                unchanged.then(|| child.grid.remember(model, child.detail))
            });
            let slot = (child.parent, child.row, child.col);
            (slot, SavedPage {
                scope,
                auto_height: child.auto_height.get().map(|h| h.get()).unwrap_or_default(),
                restore,
                target: child.target.clone(),
                applied: child.applied.clone(),
                defaults: child.defaults.clone(),
                query,
            })
        }).collect();
        self.nested.parent_rows = parents.into_iter().filter_map(|(scope, rows)| Some((scope, self.model_at(scope)?.save_rows(&rows)))).collect();
    }

    pub(super) fn detail_at(&self, scope: usize) -> Option<usize> {
        self.nested.entries.get(&scope).map_or(self.detail, |c| c.detail)
    }

    pub(super) fn layout_at(&self, scope: usize) -> Layout {
        if scope == 0 {
            self.layout
        } else if self.nested.entries.get(&scope).is_some_and(|c| c.target["new"] == true) {
            Layout::Form
        } else {
            self.model_at(scope).map_or(Layout::Table, |m| Layout::from_attrs(&m.attrs))
        }
    }

    pub(super) fn set_detail(&mut self, scope: usize, row: Option<usize>) {
        self.calendar = None;
        let (detail, grid) = if scope == 0 {
            (&mut self.detail, &self.grid)
        } else if let Some(child) = self.nested.entries.get_mut(&scope) {
            (&mut child.detail, &child.grid)
        } else {
            return;
        };
        if *detail != row {
            self.range = None;
            grid.detail_scroll.set_offset(Default::default());
            *detail = row;
        }
        if scope == 0 {
            if row.is_none() {
                self.detail_in_page = false;
            }
            self.picture_page();
        }
        self.remeasure_ancestors(scope);
    }

    fn in_scrolled_detail(&self, mut scope: usize) -> bool {
        loop {
            if self.detail_at(scope).is_some() {
                return true;
            }
            let Some(child) = self.nested.entries.get(&scope) else { return false };
            scope = child.parent;
        }
    }

    pub(super) fn remeasure_ancestors(&self, mut scope: usize) {
        while let Some(child) = self.nested.entries.get(&scope) {
            self.grid_at(child.parent).forms.remeasure_items(child.row..child.row + 1);
            scope = child.parent;
        }
    }

    pub(super) fn can_edit_at(&self, mut scope: usize) -> bool {
        while scope != 0 {
            let Some(child) = self.nested.entries.get(&scope) else { return false };
            if child.read_only || self.model_at(child.parent).is_none_or(|m| m.deleted(child.row)) {
                return false;
            }
            scope = child.parent;
        }
        true
    }

    // Read-only forms may still navigate. A soft-disabled panel and its descendants only display data.
    pub(super) fn allows_actions_at(&self, scope: usize) -> bool {
        scope == 0 || self.nested.entries.get(&scope).is_some_and(|child| !child.soft_disabled)
    }

    pub(super) fn validate_all(&self) -> Result<(), String> {
        for model in self.models().filter(|m| m.dirty()) {
            if let Err(message) = model.validate() {
                if let Some(c) = self.nested.entries.get(&model.scope) {
                    return Err(format!(
                        "{}: {message}",
                        super::model::label(&model.attrs["title"])
                            .or_else(|| c.target["name"].as_str())
                            .unwrap_or("Related records")
                    ));
                }
                return Err(message);
            }
        }
        Ok(())
    }

    pub(super) fn changed_at(&mut self, scope: usize, cells: impl IntoIterator<Item = (usize, Option<usize>)>, cx: &mut Context<Workbench>) {
        if !self.nested.entries.is_empty() {
            let changes = cells.into_iter().filter_map(|(r, c)| self.model_at(scope)?.change(r, c)).collect::<Vec<_>>();
            if scope != 0
                && let Some(model) = &mut self.model
            {
                for change in &changes {
                    model.mirror(change);
                }
            }
            for (&s, child) in &mut self.nested.entries {
                let Some(m) = &mut child.model else { continue };
                let mut changed = s == scope;
                if s != scope {
                    for change in &changes {
                        changed |= m.mirror(change);
                    }
                }
                if changed {
                    child.grid.refresh(m);
                }
            }
        }
        self.drop_stale_related();
        self.changed(cx);
    }

    // A second column or even another UserView can expose the JSON behind a relation.
    // A child with edits must remain reachable until the transaction is resolved.
    pub(super) fn guard_related(&self, scope: usize, row: usize, col: usize) -> Result<(), String> {
        let model = self.model_at(scope).ok_or("No view loaded.")?;
        for (&s, c) in &self.nested.entries {
            if let Some(parent) = self.model_at(c.parent)
                && model.same_binding(row, col, parent, c.row, c.col)
                && self.nested.dirty_below(s)
            {
                return Err("Save or discard the related records before changing their link.".into());
            }
        }
        Ok(())
    }

    pub(super) fn drop_stale_related(&mut self) {
        let stale = self
            .nested
            .entries
            .iter()
            .filter_map(|(&s, child)| {
                let Some(parent) = self.model_at(child.parent) else {
                    return Some(s);
                };
                if parent.deleted(child.row) {
                    return None;
                }
                let Some(target) = self.nested_target(parent, child.row, child.col) else {
                    return Some(s);
                };
                (!child.matches(&target, parent.value(child.row, child.col))).then_some(s)
            })
            .collect::<Vec<_>>();
        for s in stale {
            if !self.nested.dirty_below(s) {
                self.nested.prune(s);
                let Some(child) = self.nested.remove_entry(s) else { continue };
                self.nested.placements.remove(&(child.parent, child.row, child.col));
                self.frames.remove_scope(s);
            }
        }
        self.trim_expanded();
    }

    pub(super) fn dirty_children(&self, scope: usize, rows: &[usize]) -> bool {
        let Some(model) = self.model_at(scope) else { return false };
        self.nested
            .entries
            .iter()
            .any(|(&s, c)| self.model_at(c.parent).is_some_and(|parent| rows.iter().any(|&row| model.same_record(row, parent, c.row))) && self.nested.dirty_below(s))
    }

    fn nested_target(&self, model: &Model, row: usize, col: usize) -> Option<Value> {
        let cell = model.rows.get(row)?.get(col)?;
        if model.control(row, col) != "user_view" || model.deleted(row) {
            return None;
        }
        let link = model.value(row, col);
        if link.get("action").is_some() || link.get("href").is_some() {
            return None;
        }
        if model.is_new(row) && link["new"] != true && link["args"].get("id").is_none() {
            return None;
        }
        // FormValueControl.ts passes value.info?.id. A computed cell has no source row.
        navigation::target(link, self.home_at(model.scope), cell.origin)
    }

    fn nested_limit(&self, mut scope: usize, target: &Value) -> Option<&'static str> {
        let mut depth = 1;
        while let Some(entry) = self.nested.entries.get(&scope) {
            if entry.target == *target {
                return Some("This UserView is already open above.");
            }
            depth += 1;
            if depth > MAX_DEPTH {
                return Some("Open this UserView to continue.");
            }
            scope = entry.parent;
        }
        if self.route.target.as_ref() == Some(target) {
            return Some("This UserView is already open above.");
        }
        None
    }

    // Keep only the identity of this placement in its parent's route. Scope
    // numbers can be reassigned on a fresh read, including after cache expiry.
    fn panel_key(&self, mut parent: usize, mut row: usize, mut col: usize, target: &Value, defaults: &Value) -> u64 {
        let mut key = DefaultHasher::new();
        (target, defaults).hash(&mut key);
        loop {
            let id = self.model_at(parent).and_then(|model| model.main_id(row));
            (id, id.is_none().then_some(row), col).hash(&mut key);
            let Some(child) = self.nested.entries.get(&parent) else { break };
            child.target.hash(&mut key);
            (parent, row, col) = (child.parent, child.row, child.col);
        }
        key.finish()
    }

    // UserView.vue keeps the parent mounted after linkHandler opens a window.
    // Leave a normal Load affordance for the panel that opened it, so returning
    // never reopens that same window automatically.
    pub(super) fn defer_modal_panel(&mut self, scope: usize) -> bool {
        let Some(child) = self.nested.entries.get(&scope) else { return false };
        let (parent, row, col) = (child.parent, child.row, child.col);
        let Some(model) = self.model_at(parent) else { return false };
        if !self.visible() || child.soft_disabled || self.nested.placements.get(&(parent, row, col)) != Some(&scope)
            || !self.nested_target(model, row, col).is_some_and(|target| child.matches(&target, model.value(row, col)))
            || model.field_disabled(row, col) || !model.form_visible(row, col)
        {
            return false;
        }
        let key = self.panel_key(parent, row, col, &child.target, &child.defaults);
        self.route.deferred_panels.insert(key);
        if child.model.is_none() {
            self.nested.placements.remove(&(parent, row, col));
            self.nested.remove_entry(scope);
        }
        true
    }

    fn enqueue(&mut self, parent: usize, row: usize, col: usize, manual: bool) {
        if !manual && !self.nested.can_auto_load(parent) {
            return;
        }
        let Some(model) = self.model_at(parent) else { return };
        let Some(target) = self.nested_target(model, row, col) else { return };
        let disabled = model.attr(row, col, "soft_disabled") == true;
        if self.nested_limit(parent, &target).is_some() || !model.form_visible(row, col) || (disabled && model.attrs["type"] != "form") {
            return;
        }
        let link = model.value(row, col);
        let defaults = link.get("default_values").unwrap_or(&link["defaultValues"]).clone();
        let soft_disabled = disabled || !self.allows_actions_at(parent);
        let read_only = soft_disabled || !self.can_edit_at(parent) || model.attrs["read_only"] == true || model.attr(row, col, "read_only") == true;
        let slot = (parent, row, col);
        if let Some(&s) = self.nested.placements.get(&slot) {
            let entry = &self.nested.entries[&s];
            if self.nested.dirty_below(s) {
                return;
            }
            if entry.matches(&target, link) {
                if manual && entry.error.is_some() {
                    self.nested.queue.push_front(s);
                }
                return;
            }
            self.nested.prune(s);
            self.nested.remove_entry(s);
            self.frames.remove_scope(s);
        }
        if !self.route.deferred_panels.is_empty() {
            let key = self.panel_key(parent, row, col, &target, &defaults);
            if manual {
                self.route.deferred_panels.remove(&key);
            } else if self.route.deferred_panels.contains(&key) {
                return;
            }
        }
        if !manual && parent != 0 {
            self.nested.recursive_loads += 1;
        }
        // A disabled child has no filter controls. Its link must be the whole query.
        let saved = self.nested.saved.remove(&slot).filter(|s| !soft_disabled && s.target == target && s.defaults == defaults);
        let auto_height = saved.as_ref().filter(|s| !manual && s.restore.is_some() && s.auto_height > gpui::px(0.))
            .map(|s| OnceCell::from(Rc::new(Cell::new(s.auto_height)))).unwrap_or_default();
        self.nested.restoring_heights |= auto_height.get().is_some();
        let (scope, query, restore, applied) = if let Some(saved) = saved {
            (saved.scope, saved.query, saved.restore, saved.applied)
        } else {
            self.nested.serial += 1;
            (self.nested.serial, PageQuery::initial(PAGE), None, None)
        };
        self.nested.placements.insert(slot, scope);
        self.nested.entries.insert(
            scope,
            Child {
                parent,
                row,
                col,
                target,
                applied,
                defaults,
                read_only,
                soft_disabled,
                expand_focus: Default::default(),
                auto_height,
                query,
                retry: None,
                restore,
                grid: Grid::default(),
                detail: None,
                model: None,
                error: None,
            },
        );
        self.nested.queue.push_back(scope);
    }

    fn queue_visible(&mut self, scope: usize, row: usize) {
        if !self.nested.can_auto_load(scope) || (self.detail_at(scope).is_none() && self.layout_at(scope) != Layout::Form) {
            return;
        }
        let Some(model) = self.model_at(scope).filter(|m| row < m.rows.len()) else { return };
        let mut cols = Vec::new();
        for (b, block) in self.form_layout(model, row).iter().enumerate() {
            for (i, section) in block.sections.iter().enumerate() {
                if self.grid_at(scope).collapsed.contains(&(row, b, i)) {
                    continue;
                }
                for field in section.fields.iter().chain(&section.right).chain(&section.inset) {
                    if model.control(row, field.col) == "user_view" {
                        cols.push(field.col);
                    }
                }
            }
        }
        for col in cols {
            self.enqueue(scope, row, col, false);
        }
    }

    // A redirected form may immediately load another redirecting child.
    // Only a request started synchronously by this read inherits its depth.
    pub(super) fn inherit_redirects(&mut self, depth: u8) {
        if let super::Phase::Loading(next) = &mut self.phase && next.scope != 0 {
            next.redirects.depth = depth;
        }
    }

    pub(super) fn load_visible(&mut self, scope: usize) {
        self.load_visible_row(scope, self.detail_at(scope).unwrap_or(0));
    }

    pub(super) fn load_visible_row(&mut self, scope: usize, row: usize) {
        if self.idle() {
            self.queue_visible(scope, row);
            self.next_related();
        }
    }

    fn next_related(&mut self) {
        while let Some(scope) = self.nested.queue.pop_front() {
            if self.nested.dirty_below(scope) {
                continue;
            }
            let Some(entry) = self.nested.entries.get(&scope) else { continue };
            let (mut query, movement) = entry.retry.clone().unwrap_or_else(|| (entry.query.clone(), PageMove::Reload));
            if entry.model.is_some() {
                query.filter(&entry.grid.filter);
                let movement = if query.can_append() { movement } else { PageMove::Reload };
                self.request_page(scope, query, movement);
            } else {
                let request = self.start_page(scope, query);
                self.send(request);
            }
            return;
        }
        self.nested.restoring_heights = false;
    }

    fn remove_branch(&mut self, scope: usize) {
        for &child in self.nested.entries.keys() {
            if self.nested.contains(scope, child) {
                self.frames.remove_scope(child);
            }
        }
        self.nested.prune(scope);
    }

    pub(super) fn interrupted_related(&mut self, scope: usize) {
        if let Some(entry) = self.nested.entries.get_mut(&scope) {
            // The old continuation can be invalid after a write. Retry with a
            // fresh read of the placement while retaining any accepted rows.
            entry.retry = None;
            entry.error = Some("Related records changed. Retry to reload them.".into());
            self.remeasure_ancestors(scope);
        }
    }

    pub(super) fn require_reload(&mut self, scope: usize, message: String, cx: &mut Context<Workbench>) {
        self.cache.clear();
        self.drop_filters();
        self.finish_page(scope, Some(PageMove::Reload));
        // A hidden overlay must not keep the old field as a copy target or
        // intercept the next Retry while its model is unavailable.
        self.inspector = None;
        self.range = None;
        self.copied_refs = None;
        if self.page_dirty(scope) || self.uncertain {
            // A denied reconciliation must neither expose the old rows nor make the
            // outstanding changes eligible for another transaction.
            self.frames.clear();
            self.hidden_until_reload = true;
            self.uncertain = true;
            self.status = message;
            return;
        }
        if scope == 0 {
            self.frames.clear();
            self.nested = Nested::default();
            self.grid = Grid::default();
            self.route.query = PageQuery::first(0);
            self.return_to = None;
            self.model = None;
            self.detail = None;
            self.status = message;
        } else {
            self.remove_branch(scope);
            self.nested.expanded.retain(|&s| s != scope);
            let Some(entry) = self.nested.entries.get_mut(&scope) else { return };
            entry.grid = Grid::default();
            entry.query = PageQuery::first(scope);
            entry.restore = None;
            entry.model = None;
            entry.retry = None;
            entry.detail = None;
            entry.error = Some(message);
        }
        if self.model_at(self.search.scope).is_none() {
            self.search = Default::default();
            self.reset_input();
        }
        self.finish_related(scope, cx);
    }

    // On a moved boundary, retain a subform only when both its row and its link still
    // identify the same placement. Clear the old keys first, since rows can swap places.
    fn rebase_children(&mut self, model: &Model, remap: &BTreeMap<usize, usize>) {
        let scope = model.scope;
        let moves = self.nested.entries.iter().filter(|(_, child)| child.parent == scope).map(|(&id, child)| {
            let row = remap.get(&child.row).copied().filter(|&r| {
                let col = child.col;
                if model.rows.get(r).and_then(|cells| cells.get(col)).is_none() {
                    return false;
                }
                let disabled = model.attr(r, col, "soft_disabled") == true || !self.allows_actions_at(scope);
                let read_only = disabled || !self.can_edit_at(scope) || model.attrs["read_only"] == true || model.attr(r, col, "read_only") == true;
                child.read_only == read_only && child.soft_disabled == disabled && model.form_visible(r, col)
                    && self.nested_target(model, r, col).is_some_and(|target| child.matches(&target, model.value(r, col)))
            });
            (id, row)
        }).collect::<Vec<_>>();
        self.nested.placements.retain(|(parent, _, _), _| *parent != scope);
        self.nested.saved.retain(|(parent, _, _), _| *parent != scope);
        for (id, row) in moves {
            if let Some(row) = row {
                let child = self.nested.entries.get_mut(&id).unwrap();
                child.row = row;
                self.nested.placements.insert((scope, row, child.col), id);
            } else {
                self.remove_branch(id);
                self.nested.remove_entry(id);
            }
        }
    }

    pub(super) fn accept_live(
        &mut self, request: PageRequest, mut page: Model, patch: Option<super::realtime::Patch>,
        events: Option<super::special::Events>, highlight: bool, cx: &mut Context<Workbench>,
    ) {
        let PageRequest { scope, query, .. } = request;
        let range = self.range.take();
        if patch.is_none() {
            self.check_filter_metadata(&mut page);
        }
        let Some(old) = self.model_at(scope) else { return };
        if patch.as_ref().is_some_and(|delta| !delta.compatible(old, &page)) {
            self.retry_full_read(scope);
            return;
        }
        let cells = if highlight && matches!(self.layout_at(scope), Layout::Table | Layout::Form) {
            old.changed_cells(&page, patch.as_ref())
        } else {
            BTreeSet::new()
        };
        let children = self.nested.entries.values().filter(|c| c.parent == scope).map(|c| c.row).collect::<BTreeSet<_>>();
        let detail = self.detail_at(scope);
        let grid = self.grid_at(scope);
        let mut events = events;
        let timeline = patch.as_ref().and_then(|delta| grid.timeline.patched(old, &page, delta, events.take()));
        let widths = patch.as_ref()
            .filter(|p| p.replacements && children.is_empty() && detail.is_none() && grid.can_replace_cells(old, &page, &p.indices))
            .map(|p| grid.replacement_widths(old, &page, p));
        let range = range.filter(|r| widths.is_some() && patch.as_ref().is_some_and(|p| r.survives_replacements(self, old, &page, &p.indices)));
        let saved = widths.is_none().then(|| grid.remember(old, detail));
        let board = widths.as_ref().and_then(|_| grid.board_scroll.remember(old));
        let dormant = (saved.is_some() && self.search.scope != scope && grid.pending_search)
            .then(|| (grid.filter.clone(), grid.local_filter));
        // Computed forms often have no row keys at all. Keep such a placement only
        // for the same projection, exact link, arguments, defaults and access mode.
        let anonymous = old.main == page.main && old.column_info == page.column_info
            && !old.column_attrs.iter().chain(&page.column_attrs).any(|c| c["entry_id"] == true);
        let retained = patch.as_ref().filter(|_| anonymous).map(|delta| &delta.reverse[..old.rows.len()]);
        let placements: Vec<_> = children.iter().filter(|&&r| anonymous && old.main_id(r).is_none()).filter_map(|&r| {
            let to = if let Some(delta) = &patch {
                // Never let a deleted row claim the destination of a move. An
                // explicit replacement can keep its position if its link matches.
                delta.reverse.get(r).copied().flatten()
                    .or_else(|| delta.order.get(r).is_some_and(|&src| src >= old.rows.len()).then_some(r))?
            } else {
                r
            };
            Some((r, to))
        }).collect();
        let mut wanted = children;
        if let (Some(position), Some(delta)) = (&board, &patch) {
            position.include_replaced_rows(old, &page, delta, &mut wanted);
        }
        let saved_rows = old.save_rows(&wanted);
        let model = if let Some(patch) = &patch {
            let mut model = if scope == 0 { self.model.take() } else { self.nested.entries.get_mut(&scope).and_then(|entry| entry.model.take()) }.unwrap();
            model.apply_rows(page, patch);
            model
        } else {
            page
        };
        let mut remap = model.map_rows(&saved_rows);
        for (from, to) in placements {
            if to < model.rows.len() && model.main_id(to).is_none() && !remap.values().any(|&dest| dest == to) {
                remap.insert(from, to);
            }
        }
        self.rebase_children(&model, &remap);
        let (current, grid, committed, detail) = if scope == 0 {
            (&mut self.model, &mut self.grid, &mut self.route.query, &mut self.detail)
        } else {
            let entry = self.nested.entries.get_mut(&scope).unwrap();
            entry.retry = None;
            entry.error = None;
            (&mut entry.model, &mut entry.grid, &mut entry.query, &mut entry.detail)
        };
        if let Some(saved) = saved {
            *detail = grid.restore_moved(&model, &query, events, *saved, retained);
            if let Some((filter, preview)) = dormant {
                grid.filter = filter;
                grid.pending_search = true;
                if preview && model.rows.len() <= 500 && grid.selected.is_empty() {
                    grid.local_filter = true;
                    grid.refresh(&model);
                }
            }
        } else if let (Some(patch), Some(widths)) = (&patch, widths) {
            grid.replace_cells(&model, &patch.indices, widths);
            grid.board_scroll.restore(&model, board, |row| patch.reverse[row].or_else(|| remap.get(&row).copied()));
        }
        if let Some(timeline) = timeline {
            grid.timeline = timeline;
        }
        *current = Some(model);
        *committed = query;
        self.trim_expanded();
        self.sync_argument_reset();
        if self.model_at(self.search.scope).is_none() {
            self.search = Default::default();
            self.reset_input();
        }
        self.highlight(scope, cells, cx);
        self.watch_scroll(scope, cx);
        self.queue_visible(scope, self.detail_at(scope).unwrap_or(0));
        self.finish_related(scope, cx);
        if let Some(range) = range {
            self.restore_live_range(range);
        }
    }

    pub(super) fn accept_more(&mut self, request: PageRequest, mut page: Model, cx: &mut Context<Workbench>) {
        let PageRequest { scope, query, movement, .. } = request;
        let Some(old) = self.model_at(scope) else { return };
        if self.page_dirty(scope) || !old.accepts_more(&page) || old.rows.len() != self.query_at(scope).loaded {
            self.require_reload(scope, "The view changed. Reload the view.".into(), cx);
            return;
        }
        for other in self.models().filter(|m| m.dirty() && m.scope != scope) {
            page.inherit(other);
        }
        let remap = if movement == PageMove::Prefix {
            let (mut wanted, position) = self.grid_at(scope).anchor_rows(old);
            wanted.extend(self.nested.entries.values().filter(|c| c.parent == scope).map(|c| c.row));
            let remap = page.restored_rows(old, &wanted);
            self.frames.remove_scope(scope);
            self.rebase_children(&page, &remap);
            Some((position, remap))
        } else {
            None
        };
        let (current, grid, committed) = if scope == 0 {
            (&mut self.model, &mut self.grid, &mut self.route.query)
        } else {
            let entry = self.nested.entries.get_mut(&scope).unwrap();
            entry.retry = None;
            entry.error = None;
            (&mut entry.model, &mut entry.grid, &mut entry.query)
        };
        if let Some((position, remap)) = remap {
            grid.rebase(&page, &query, position, &remap);
            *current = Some(page);
        } else {
            let model = current.as_mut().unwrap();
            let start = model.rows.len();
            let board = grid.board_scroll.remember(model);
            let hidden_groups = model.hidden_groups();
            model.append(page);
            model.reconcile_group_titles(hidden_groups);
            grid.append(model, start);
            grid.board_scroll.restore(model, board, Some);
        }
        *committed = query;
        if self.model_at(self.search.scope).is_none() {
            self.search = Default::default();
            self.reset_input();
        }
        self.watch_scroll(scope, cx);
        if movement == PageMove::Prefix {
            self.queue_visible(scope, 0);
        }
        self.finish_related(scope, cx);
    }

    pub(super) fn accept_related(&mut self, request: PageRequest, page: Result<Model, String>, events: Option<super::special::Events>, cx: &mut Context<Workbench>) {
        let PageRequest { scope, query, movement, args, redirects, .. } = request;
        let result = page.and_then(|mut model| {
            model.scope = scope;
            let entry = &self.nested.entries[&scope];
            if entry.target["new"] == true {
                if entry.read_only {
                    return Err("This creation form is read-only.".to_owned());
                }
                model.insert(&entry.defaults, vec![])?;
                model.blank = true;
            }
            for other in self.models().filter(|m| m.dirty() && m.scope != scope) {
                model.inherit(other);
            }
            Ok(model)
        });
        if let Ok(model) = &result {
            if self.model_at(scope).is_some() {
                self.frames.remove_scope(scope);
            }
            self.nested.prune(scope);
            self.nested.remap_saved(scope, model);
        }
        let entry = self.nested.entries.get_mut(&scope).unwrap();
        match result {
            Err(e) => {
                entry.error = Some(e);
                entry.retry = Some(if movement == PageMove::Append {
                    (entry.query.clone(), PageMove::Append)
                } else {
                    (query, PageMove::Reload)
                });
            }
            Ok(model) => {
                let same_page = !movement.changes_arguments() && entry.query.same_page(&query);
                if movement.changes_arguments() {
                    // Keep the original link intact for Child::matches and Reset.
                    entry.applied = Some(args);
                }
                entry.detail = if let Some(saved) = entry.restore.take().filter(|_| same_page) {
                    entry.grid.restore(&model, &query, events, *saved)
                } else {
                    entry.grid.replace(entry.model.as_ref(), &model, &query, same_page, events);
                    None
                };
                entry.model = Some(model);
                entry.query = query;
                entry.retry = None;
                entry.error = None;
                if self.search.scope != 0 && (self.model_at(self.search.scope).is_none() || self.layout_at(self.search.scope) != Layout::Table) {
                    self.search.scope = 0;
                    if self.argument_input().is_none() {
                        self.reset_input();
                    }
                } else if self.argument_input().is_none() && self.search.scope == scope && self.input.input.value.trim() != self.grid_at(scope).filter {
                    self.reset_input();
                }
                self.sync_argument_reset();
                self.watch_scroll(scope, cx);
                self.queue_visible(scope, self.detail_at(scope).unwrap_or(0));
            }
        }
        self.finish_related(scope, cx);
        self.inherit_redirects(redirects.depth);
    }

    fn finish_related(&mut self, scope: usize, cx: &mut Context<Workbench>) {
        self.revision += 1;
        self.remeasure_ancestors(scope);
        if !self.filters_active() {
            self.next_related();
        }
        // A sibling request borrows the same reply and invalidates the active search timer.
        if self.idle() {
            self.resume_search(cx);
        }
    }
}
