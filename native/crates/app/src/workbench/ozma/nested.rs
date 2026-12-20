//! FormControl.vue::user_view. Each placement owns a real page, grid and query defaults.
//! The parent owns input, connection and transaction. Zero is always the root scope.
mod render;
use super::{Grid, Layout, Model, Phase, View, navigation};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};

// The open form loads all its visible panels. Limit only their recursive fan-out.
const RECURSIVE_LOADS: usize = 6;
const MAX_DEPTH: usize = 3;
const PAGE: usize = 20;

#[derive(Default)]
pub(super) struct Nested {
    placements: BTreeMap<(usize, usize, usize), usize>,
    entries: BTreeMap<usize, Child>,
    queue: VecDeque<usize>,
    serial: usize,
    recursive_loads: usize,
}

struct Child {
    parent: usize,
    row: usize,
    col: usize,
    target: Value,
    defaults: Value,
    read_only: bool,
    soft_disabled: bool,
    offset: usize,
    requested: usize,
    more: bool,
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
    fn can_auto_load(&self, parent: usize) -> bool {
        parent == 0 || self.recursive_loads < RECURSIVE_LOADS
    }

    fn contains(&self, ancestor: usize, mut scope: usize) -> bool {
        while let Some(child) = self.entries.get(&scope) {
            if scope == ancestor {
                return true;
            }
            scope = child.parent;
        }
        false
    }
    fn prune(&mut self, scope: usize) {
        let remove = self.entries.keys().copied().filter(|&s| s != scope && self.contains(scope, s)).collect::<Vec<_>>();
        for s in remove {
            if let Some(child) = self.entries.remove(&s) {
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
            self.entries.remove(&scope);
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
        for child in self.entries.values_mut() {
            if let Some(model) = &mut child.model {
                model.discard();
                if child.target["new"] == true && model.insert(&child.defaults, vec![]).is_ok() {
                    model.blank = true;
                }
                child.detail = None;
                child.grid.selected.clear();
                child.grid.refresh(model);
            }
        }
    }
}

impl Model {
    pub fn ui_id(&self, id: impl Into<String>) -> String {
        let id = id.into();
        if self.scope == 0 {
            id
        } else {
            format!("ozma-child-{}-{}", self.scope, id.strip_prefix("ozma-").unwrap_or(&id))
        }
    }
}

impl View {
    pub(super) fn models(&self) -> impl Iterator<Item = &Model> {
        self.model.iter().chain(self.nested.entries.values().filter_map(|c| c.model.as_ref()))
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
        self.nested.entries.get(&scope).map_or(&self.route.args, |c| &c.target["args"])
    }

    pub(super) fn defaults_at(&self, scope: usize) -> &Value {
        self.nested.entries.get(&scope).map_or(&self.route.defaults, |c| &c.defaults)
    }

    pub(super) fn more_at(&self, scope: usize) -> bool {
        self.nested.entries.get(&scope).map_or(self.more, |c| c.more)
    }

    pub(super) fn offset_at(&self, scope: usize) -> usize {
        self.nested.entries.get(&scope).map_or(self.offset, |c| c.offset)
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
        if scope == 0 {
            self.detail = row;
        } else if let Some(child) = self.nested.entries.get_mut(&scope) {
            child.detail = row;
            self.remeasure_ancestors(scope);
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

    pub(super) fn changed_at(&mut self, scope: usize, cells: impl IntoIterator<Item = (usize, Option<usize>)>) {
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
        self.changed();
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
                let Some(child) = self.nested.entries.remove(&s) else { continue };
                self.nested.placements.remove(&(child.parent, child.row, child.col));
                self.frames.remove_scope(s);
            }
        }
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

    fn enqueue(&mut self, parent: usize, row: usize, col: usize, manual: bool) {
        if !manual && !self.nested.can_auto_load(parent) {
            return;
        }
        let Some(model) = self.model_at(parent) else { return };
        let Some(target) = self.nested_target(model, row, col) else { return };
        let disabled = model.attr(row, col, "soft_disabled") == true;
        if self.nested_limit(parent, &target).is_some() || model.attr(row, col, "visible") == false || (disabled && model.attrs["type"] != "form") {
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
                    self.nested.queue.push_back(s);
                }
                return;
            }
            self.nested.prune(s);
            self.nested.entries.remove(&s);
            self.frames.remove_scope(s);
        }
        self.nested.serial += 1;
        if !manual && parent != 0 {
            self.nested.recursive_loads += 1;
        }
        let scope = self.nested.serial;
        self.nested.placements.insert(slot, scope);
        self.nested.entries.insert(
            scope,
            Child {
                parent,
                row,
                col,
                target,
                defaults,
                read_only,
                soft_disabled,
                offset: 0,
                requested: 0,
                more: false,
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
            let entry = &self.nested.entries[&scope];
            let request = json!({"type":"load","target":entry.target,"offset":entry.requested,"limit":PAGE});
            self.phase = Phase::Related(scope);
            self.send(request);
            break;
        }
    }

    pub(super) fn accept_related(&mut self, scope: usize, page: Result<Model, String>, more: bool) {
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
        if result.is_ok() {
            if self.model_at(scope).is_some() {
                self.frames.remove_scope(scope);
            }
            self.nested.prune(scope);
        }
        let entry = self.nested.entries.get_mut(&scope).unwrap();
        match result {
            Err(e) => entry.error = Some(e),
            Ok(model) => {
                entry.grid.reset(&model);
                entry.model = Some(model);
                entry.error = None;
                entry.offset = entry.requested;
                entry.more = more;
                entry.detail = None;
                self.queue_visible(scope, 0);
            }
        }
        self.revision += 1;
        self.remeasure_ancestors(scope);
        self.next_related();
    }
}
