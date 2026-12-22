//! OzmaCRM state/entries.ts::fetchEntriesByDomainByIds and Board.vue::groupInfo.
//! Resolve only IDs on the current page, in the same scope as the field's picker.
use super::*;
use crate::workbench::ozma::{cache, navigation};
use std::{collections::HashMap, sync::Arc};

const MAX_IDS: usize = 250;
// These limits only bound reuse across appends and edits, never which IDs may be resolved.
const SOURCE_CACHE: usize = 16_384;
const MODEL_CACHE: usize = 65_536;
const CACHE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd)]
enum Position {
    Board,
    Argument(usize),
    Cell(usize, usize),
}

#[derive(Default)]
struct Source {
    bytes: usize,
    targets: BTreeMap<i64, Vec<Position>>,
    known: HashMap<i64, Option<Box<str>>>,
}

#[derive(Clone)]
pub(in crate::workbench::ozma) struct Batch {
    revision: Arc<()>,
    source: Arc<Value>,
    ids: BTreeSet<i64>,
}

impl Batch {
    pub fn request(&self) -> Value {
        json!({"type":"options","source":*self.source,"ids":self.ids,"offset":0,"limit":self.ids.len()})
    }

    pub fn lookup(&self) -> Value {
        json!({"source":*self.source,"ids":self.ids})
    }

    pub fn apply(self, model: &mut Model, reply: &Value) -> Updates {
        let options = reply["options"].as_array();
        if let Some(index) = model.directory.as_mut().filter(|d| Arc::ptr_eq(&d.revision, &self.revision)) {
            // Only an explicit options array (including []) is a final answer.
            // A transport failure becomes null, without a server error field.
            let retry = index.retry.take().is_some();
            if cache::forbidden(reply) || (retry && options.is_none()) {
                model.cache_bytes = usize::MAX;
            }
            if !retry && options.is_none() {
                index.retry = Some(Retry { batch: self, delayed: false });
                return Updates::default();
            }
        }
        let names = options
            .into_iter()
            .flatten()
            .take(MAX_IDS)
            .filter_map(|option| Some((option["id"].as_i64()?, option["label"].as_str()?)))
            .collect::<BTreeMap<_, _>>();
        self.resolve(model, options.is_some(), |id| names.get(&id).copied())
    }

    fn resolve<'a>(self, model: &mut Model, cache: bool, lookup: impl Fn(i64) -> Option<&'a str>) -> Updates {
        let mut changes = Updates::default();
        let Some(mut index) = model.directory.take() else { return changes };
        if !Arc::ptr_eq(&index.revision, &self.revision) {
            model.directory = Some(index);
            return changes;
        }
        let Some(group) = index.sources.get_mut(&self.source) else {
            model.directory = Some(index);
            return changes;
        };
        let mut source_bytes = if cache && group.known.is_empty() { group.bytes } else { 0 };
        for id in self.ids {
            let Some(targets) = group.targets.remove(&id) else { continue };
            cache::adjust(&mut index.storage, target_bytes(targets.len()), 0);
            let name = lookup(id);
            let weight = name.map_or(0, str::len);
            let cost = source_bytes.saturating_add(64).saturating_add(weight);
            // A lane title already lives in board_labels. A second copy must
            // not outlive the board's access to that domain.
            let board_only = matches!(targets.as_slice(), [Position::Board]);
            if cache && !board_only && group.known.len() < SOURCE_CACHE && index.cached < MODEL_CACHE && cost <= CACHE_BYTES - index.bytes {
                let previous = group.known.insert(id, name.map(Into::into));
                index.cached += usize::from(previous.is_none());
                let old = previous.map_or(0, |s| 64 + s.as_ref().map_or(0, |name| name.len()));
                index.bytes += cost;
                index.bytes -= old;
                cache::adjust(&mut index.storage, old, 64 + weight);
                source_bytes = 0;
            }
            for target in targets {
                let Some(slot) = index.pending.get_mut(&target) else { continue };
                if !slot.ids.remove(&id) {
                    continue;
                }
                if let Some(name) = name {
                    target.remember(model, id, name);
                    slot.changed = true;
                }
                // Complete each array once, even when visible rows changed the request order.
                if slot.ids.is_empty() {
                    if slot.changed {
                        target.finish(model, &mut changes);
                    }
                    index.pending.remove(&target);
                }
            }
        }
        if group.known.is_empty() && group.targets.is_empty() {
            cache::adjust(&mut index.storage, group.bytes, 0);
            index.sources.remove(&self.source);
        }
        model.directory = Some(index);
        changes
    }
}

#[derive(Default)]
pub(in crate::workbench::ozma) struct Updates {
    pub cells: Vec<(usize, usize, u16)>,
    pub board: bool,
}

impl Position {
    fn remember(self, model: &mut Model, id: i64, name: &str) {
        match self {
            Self::Board => {
                model.remember_board_label(id, name.to_owned());
            }
            Self::Argument(i) => {
                if let Some(args) = &mut model.arguments {
                    args.fields[i].names.entry(id).or_insert_with(|| {
                        model.cache_bytes = model.cache_bytes.saturating_add(64 + name.len());
                        name.to_owned()
                    });
                }
            }
            Self::Cell(row, col) => {
                model.remember_cell_label(row, col, id, name.to_owned());
            }
        }
    }

    fn finish(self, model: &mut Model, updates: &mut Updates) {
        match self {
            Self::Board => {
                model.board.take();
                updates.board = true;
            }
            Self::Argument(i) => {
                if let Some(args) = &mut model.arguments {
                    let field = &mut args.fields[i];
                    field.format();
                    if let Some(value) = &field.value {
                        let labels = value.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(value));
                        let expanded = labels.iter().filter_map(|v| field.names.get(&v.as_i64()?)).map(String::len).sum::<usize>();
                        model.cache_bytes = model.cache_bytes.saturating_add(expanded);
                    }
                }
            }
            Self::Cell(row, col) => {
                let before = &model.rows[row][col];
                updates.cells.push((row, col, before.fitted_width));
                let displayed = before.display.len();
                let empty = before.card_text().trim().is_empty();
                model.format_cell(row, col);
                let after = &model.rows[row][col];
                let new_len = after.display.len();
                // Board card lines have fixed height. A line appears or disappears
                // only when the resolved text crosses the empty-string boundary.
                if empty != after.card_text().trim().is_empty() {
                    model.board.take();
                }
                model.adjust_row(row, displayed * 2, new_len * 2);
            }
        }
    }

    fn moved(self, remap: &impl Fn(usize) -> Option<usize>) -> Option<Self> {
        match self {
            Self::Cell(row, col) => Some(Self::Cell(remap(row)?, col)),
            _ => Some(self),
        }
    }
}

struct Retry {
    batch: Batch,
    delayed: bool,
}

struct Slot {
    source: Arc<Value>,
    ids: BTreeSet<i64>,
    changed: bool,
}

// Construct both directions on the parsing executor. Lookup only visits visible
// positions and one batch, while the reverse index fans shared IDs out once.
#[derive(Default)]
pub(super) struct Directory {
    home: String,
    revision: Arc<()>,
    retry: Option<Retry>,
    sources: HashMap<Arc<Value>, Source>,
    pending: BTreeMap<Position, Slot>,
    hidden_groups: BTreeSet<usize>,
    cached: usize,
    bytes: usize,
    // Sources, memoized names and outstanding reverse links have different
    // lifetimes from the server rows. Charge shared entries just once.
    storage: usize,
}

fn target_bytes(count: usize) -> usize {
    if count == 0 { 0 } else { 160 + count * 96 }
}

impl Directory {
    fn invalidate(&mut self) {
        self.retry = None;
        Arc::make_mut(&mut self.revision);
    }

    pub(super) fn remap(&mut self, map: impl Fn(usize) -> Option<usize>) {
        self.invalidate();
        self.hidden_groups = std::mem::take(&mut self.hidden_groups).into_iter().filter_map(&map).collect();
        self.pending = std::mem::take(&mut self.pending).into_iter().filter_map(|(p, slot)| Some((p.moved(&map)?, slot))).collect();
        self.sources.retain(|_, group| {
            group.targets.retain(|_, targets| {
                let old = target_bytes(targets.len());
                targets.retain_mut(|p| {
                    let Some(to) = p.moved(&map) else { return false };
                    *p = to;
                    true
                });
                cache::adjust(&mut self.storage, old, target_bytes(targets.len()));
                !targets.is_empty()
            });
            if group.targets.is_empty() && group.known.is_empty() {
                cache::adjust(&mut self.storage, group.bytes, 0);
                return false;
            }
            true
        });
    }

    pub(super) fn discard(&mut self, row: usize) {
        self.hidden_groups.remove(&row);
        while let Some((&position, _)) = self.pending.range(Position::Cell(row, 0)..=Position::Cell(row, usize::MAX)).next() {
            self.remove(position);
        }
    }

    fn intern(&self, source: Value) -> Arc<Value> {
        if let Some((key, _)) = self.sources.get_key_value(&source) {
            return key.clone();
        }
        Arc::new(source)
    }

    fn add(&mut self, position: Position, source: Arc<Value>, ids: impl Iterator<Item = i64>) {
        self.invalidate();
        let group = self.sources.entry(source.clone()).or_insert_with(|| {
            let bytes = cache::response_bytes(&source).saturating_add(size_of::<Source>());
            self.storage = self.storage.saturating_add(bytes);
            Source { bytes, ..Source::default() }
        });
        let slot = self.pending.entry(position).or_insert_with(|| Slot {
            source,
            ids: BTreeSet::new(),
            changed: false,
        });
        for id in ids {
            if slot.ids.insert(id) {
                let targets = group.targets.entry(id).or_default();
                let old = target_bytes(targets.len());
                targets.push(position);
                cache::adjust(&mut self.storage, old, target_bytes(targets.len()));
            }
        }
    }

    fn remove(&mut self, position: Position) {
        let Some(slot) = self.pending.remove(&position) else { return };
        self.invalidate();
        let Some(group) = self.sources.get_mut(&slot.source) else { return };
        for id in slot.ids {
            if let Some(targets) = group.targets.get_mut(&id) {
                let old = target_bytes(targets.len());
                targets.retain(|&p| p != position);
                cache::adjust(&mut self.storage, old, target_bytes(targets.len()));
                if targets.is_empty() {
                    group.targets.remove(&id);
                }
            }
        }
        if group.targets.is_empty() && group.known.is_empty() {
            cache::adjust(&mut self.storage, group.bytes, 0);
            self.sources.remove(&slot.source);
        }
    }

    fn row(&self, row: usize) -> impl Iterator<Item = &Slot> {
        self.pending.range(Position::Cell(row, 0)..=Position::Cell(row, usize::MAX)).map(|(_, slot)| slot)
    }

    fn next(&self, visible: &[usize], skip: impl Fn(&Position) -> bool) -> Option<Batch> {
        if let Some(retry) = &self.retry {
            return Some(retry.batch.clone());
        }
        let (position, first) = self.pending.iter().find(|(position, _)| !skip(position))?;
        let mut visible = visible.iter().flat_map(|&row| self.row(row)).peekable();
        let source = if matches!(position, Position::Cell(..)) {
            visible.peek().copied().unwrap_or(first)
        } else {
            first
        }
        .source
        .clone();
        let mut ids = BTreeSet::new();
        for slot in visible.take(MAX_IDS).chain(self.pending.values().take(MAX_IDS)) {
            if !Arc::ptr_eq(&source, &slot.source) {
                continue;
            }
            for &id in &slot.ids {
                ids.insert(id);
                if ids.len() == MAX_IDS {
                    return Some(Batch {
                        revision: self.revision.clone(),
                        source,
                        ids,
                    });
                }
            }
        }
        for &id in self.sources[&source].targets.keys() {
            ids.insert(id);
            if ids.len() == MAX_IDS {
                break;
            }
        }
        Some(Batch {
            revision: self.revision.clone(),
            source,
            ids,
        })
    }

    fn cell(&mut self, model: &Model, row: usize, col: usize) {
        let cell = &model.rows[row][col];
        if !cell.select_allowed || cell.kind["type"] != "array" || cell.kind["subtype"]["type"] != "reference" || !model.visible(row, col) || !model.control(row, col).is_empty() {
            return;
        }
        let Some(values) = model.value(row, col).as_array() else { return };
        let names = model.names.get(&(row, col));
        let mut missing = values
            .iter()
            .filter_map(Value::as_i64)
            .filter(|id| names.is_none_or(|map| !map.contains_key(id)))
            .peekable();
        if missing.peek().is_some()
            && let Ok(source) = model.picker_source(Some(row), col, &self.home)
        {
            let source = self.intern(source);
            self.add(Position::Cell(row, col), source, missing);
        }
    }

    fn board(&mut self, model: &Model, col: usize) {
        let main = &model.column_info[col]["mainField"];
        if main["field"]["fieldType"]["type"] == "reference"
            && main["name"].is_string()
            && !model.denied_references.contains(&col)
            && let Some(lanes) = model.attrs["board_columns"].as_array()
        {
            let mut ids = lanes.iter().filter_map(Value::as_i64).peekable();
            if ids.peek().is_some() {
                let source = self.intern(json!({"entity":model.main,"field":main["name"]}));
                self.add(Position::Board, source, ids);
            }
        }
    }

    fn collect(model: &Model, home: &str, full: bool) -> Self {
        let mut index = Self {
            home: home.into(),
            ..Self::default()
        };
        if model.attrs["type"] == "board"
            && let Some(col) = model.column_attrs.iter().position(|a| a["board_group"] == true)
        {
            index.hidden_groups.extend(model.rows.iter().enumerate().filter_map(|(r, row)| (!row[col].select_allowed).then_some(r)));
            if full && index.hidden_groups.is_empty() {
                index.board(model, col);
            }
        }
        if full && let Some(arguments) = &model.arguments {
            for &i in &arguments.visible {
                let arg = &arguments.fields[i];
                let Some(value) = arg.value.as_ref() else { continue };
                let mut ids = value
                    .as_i64()
                    .into_iter()
                    .chain(value.as_array().into_iter().flatten().filter_map(Value::as_i64))
                    .peekable();
                if ids.peek().is_some()
                    && let Ok(source) = arg.source(home)
                {
                    let source = index.intern(source);
                    index.add(Position::Argument(i), source, ids);
                }
            }
        }
        for (row, cells) in model.rows.iter().enumerate() {
            for col in 0..cells.len() {
                index.cell(model, row, col);
            }
        }
        // A same-source directory answer can improve another row's fallback pun.
        if !index.sources.is_empty() {
            for (&(row, col), names) in &model.names {
                if !model.rows[row][col].select_allowed || !model.visible(row, col) || !model.control(row, col).is_empty() {
                    continue;
                }
                let Ok(source) = model.picker_source(Some(row), col, home) else { continue };
                let Some((source, group)) = index.sources.get_key_value(&source) else { continue };
                let ids = names.keys().copied().filter(|id| group.targets.contains_key(id)).collect::<Vec<_>>();
                if !ids.is_empty() {
                    index.add(Position::Cell(row, col), source.clone(), ids.into_iter());
                }
            }
        }
        index
    }
}

impl Model {
    pub fn picker_source(&self, row: Option<usize>, col: usize, home: &str) -> Result<Value, &'static str> {
        let cell = self.field_cell(row, col).ok_or("Missing reference field.")?;
        if !cell.select_allowed || self.denied_references.contains(&col) {
            return Err("This reference cannot be read.");
        }
        let mut source = if cell.kind["type"] == "array" {
            json!({"entity":cell.kind["subtype"]["entity"]})
        } else {
            self.reference_source(row, col).ok_or("Missing reference binding.")?
        };
        if let Some(view) = self.reference_options(row, col, home)? {
            source["view"] = view;
        }
        Ok(source)
    }

    pub(in crate::workbench::ozma) fn reference_options(&self, row: Option<usize>, col: usize, home: &str) -> Result<Option<Value>, &'static str> {
        for key in ["options_view", "entries_view", "constraint_view"] {
            let link = if let Some(r) = row {
                self.attr(r, col, key)
            } else {
                self.column_attrs[col].get(key).unwrap_or(&self.attrs[key])
            };
            if !link.is_null() {
                return navigation::target(link, home, None).filter(|q| q["new"] != true).map(Some).ok_or("Invalid options view.");
            }
        }
        Ok(None)
    }

    pub fn array_label(&self, row: usize, col: usize, value: &Value) -> String {
        self.array_label_text(row, col, value).into_owned()
    }

    pub(in crate::workbench::ozma) fn array_label_text<'a>(&'a self, row: usize, col: usize, value: &'a Value) -> std::borrow::Cow<'a, str> {
        if let Some(id) = value.as_i64()
            && let Some(label) = self.names.get(&(row, col)).and_then(|map| map.get(&id))
        {
            return std::borrow::Cow::Borrowed(label);
        }
        if self.rows[row][col].kind["subtype"]["type"] == "interval" {
            return std::borrow::Cow::Owned(interval_text(value));
        }
        self.enum_label_text(col, value)
    }

    pub fn remember_array(&mut self, row: usize, col: usize, names: impl Iterator<Item = (i64, String)>) {
        if let Some(index) = self.directory.as_mut() {
            index.remove(Position::Cell(row, col));
        }
        for (id, name) in names {
            self.remember_cell_label(row, col, id, name);
        }
    }

    pub(super) fn remember_board_label(&mut self, id: i64, name: String) {
        let bytes = 64 + name.len();
        let prior = self.board_labels.insert(id, name);
        cache::adjust(&mut self.cache_bytes, prior.map_or(0, |old| 64 + old.len()), bytes);
    }

    fn remember_cell_label(&mut self, row: usize, col: usize, id: i64, name: String) {
        let bytes = 64 + name.len();
        let prior = self.names.entry((row, col)).or_default().insert(id, name);
        self.adjust_row(row, prior.map_or(0, |old| 64 + old.len()), bytes);
    }

    pub(in crate::workbench::ozma) fn charge_initial_names(&mut self) {
        for (&(row, _), names) in &self.names {
            let bytes = names.values().map(|name| 64 + name.len()).sum::<usize>();
            self.cache_rows[row] = self.cache_rows[row].saturating_add(bytes);
            self.cache_bytes = self.cache_bytes.saturating_add(bytes);
        }
    }

    pub(in crate::workbench::ozma) fn reference_bytes(&self) -> usize {
        let directory = self.directory.as_ref().map_or(0, |index| {
            index.storage.saturating_add(size_of::<Directory>() + index.home.len() + index.pending.len() * 256 + index.hidden_groups.len() * 64)
        });
        self.labels.bytes.saturating_add(directory)
    }

    pub(in crate::workbench::ozma) fn index_labels(&mut self, home: &str, full: bool) {
        self.directory = Some(Box::new(Directory::collect(self, home, full)));
    }

    pub(in crate::workbench::ozma) fn hidden_groups(&self) -> bool {
        self.directory.as_ref().is_some_and(|index| !index.hidden_groups.is_empty())
    }

    // Row domains can revoke access without changing the schema of the board.
    // Invalidate the pending batch as well as any titles already on screen.
    pub(in crate::workbench::ozma) fn reconcile_group_titles(&mut self, was_hidden: bool) -> bool {
        if was_hidden == self.hidden_groups() {
            return false;
        }
        for name in std::mem::take(&mut self.board_labels).into_values() {
            cache::adjust(&mut self.cache_bytes, 64 + name.len(), 0);
        }
        if let Some(mut index) = self.directory.take() {
            index.remove(Position::Board);
            if was_hidden && let Some(col) = self.column_attrs.iter().position(|a| a["board_group"] == true) {
                index.board(self, col);
            }
            self.directory = Some(index);
        }
        true
    }

    pub(in crate::workbench::ozma) fn labels_pending(&self) -> bool {
        self.directory.as_ref().is_some_and(|d| !d.pending.is_empty())
    }

    pub(in crate::workbench::ozma) fn needs_labels(&self, rows: &[usize]) -> bool {
        self.directory
            .as_ref()
            .is_some_and(|index| index.pending.first_key_value().is_some_and(|(p, _)| !matches!(p, Position::Cell(..))) || rows.iter().any(|&row| index.row(row).next().is_some()))
    }

    pub(in crate::workbench::ozma) fn delay_label_retry(&mut self) -> bool {
        self.directory
            .as_mut()
            .and_then(|d| d.retry.as_mut())
            .is_some_and(|retry| !std::mem::replace(&mut retry.delayed, true))
    }

    pub(in crate::workbench::ozma) fn next_labels(&self, visible: &[usize]) -> Option<Batch> {
        self.directory.as_ref()?.next(visible, |_| false)
    }

    /// The labels that the first drawing of a page waits for.
    pub(in crate::workbench::ozma) fn startup_labels(&self) -> Option<Batch> {
        let deferred = |i| self.arguments.as_ref().is_some_and(|args| args.deferred_label(i));
        self.directory.as_ref()?.next(&[], |position| matches!(position, Position::Argument(i) if deferred(*i)))
    }

    // A delta never replaces the original query's argument or board bindings.
    // Apply cached hits and misses before comparing replacement cells or measuring widths.
    pub(in crate::workbench::ozma) fn reuse_labels(&mut self, current: &Model) {
        let (Some(old), Some(index)) = (&current.directory, &self.directory) else { return };
        if old.cached == 0 || self.denied_references != current.denied_references {
            return;
        }
        let mut hits = Vec::new();
        for (source, group) in &index.sources {
            let Some(cache) = old.sources.get(source) else { continue };
            let mut ids = BTreeSet::new();
            for id in group.targets.keys().filter(|id| cache.known.contains_key(id)) {
                ids.insert(*id);
                if ids.len() == MAX_IDS {
                    hits.push(Batch {
                        revision: index.revision.clone(),
                        source: source.clone(),
                        ids: std::mem::take(&mut ids),
                    });
                }
            }
            if !ids.is_empty() {
                hits.push(Batch {
                    revision: index.revision.clone(),
                    source: source.clone(),
                    ids,
                });
            }
        }
        for batch in hits {
            let known = &old.sources[&batch.source].known;
            batch.resolve(self, false, |id| known[&id].as_deref());
        }
    }

    pub(super) fn merge_labels(&mut self, page: &mut Model, map: impl Fn(usize) -> usize) {
        let Some(from) = page.directory.take() else { return };
        let Directory { home, pending, hidden_groups, .. } = *from;
        let index = self.directory.get_or_insert_with(|| Box::new(Directory { home, ..Directory::default() }));
        index.hidden_groups.extend(hidden_groups.into_iter().map(&map));
        for (position, slot) in pending {
            if let Position::Cell(row, col) = position {
                let key = index.sources.get_key_value(&slot.source).map(|(key, _)| key.clone()).unwrap_or(slot.source);
                let target = Position::Cell(map(row), col);
                index.add(target, key, slot.ids.into_iter());
                if slot.changed {
                    index.pending.get_mut(&target).unwrap().changed = true;
                }
            }
        }
    }

    pub(super) fn reindex_cell(&mut self, row: usize, col: usize) {
        if self.rows[row][col].kind["type"] != "array" {
            return;
        }
        let Some(mut index) = self.directory.take() else { return };
        let position = Position::Cell(row, col);
        index.remove(position);
        index.cell(self, row, col);
        if let Some(slot) = index.pending.get(&position) {
            let group = &index.sources[&slot.source];
            let mut remaining = BTreeSet::new();
            for &id in &slot.ids {
                match group.known.get(&id) {
                    Some(Some(label)) => position.remember(self, id, label),
                    Some(None) => {}
                    None => {
                        remaining.insert(id);
                    }
                }
            }
            if remaining.len() != slot.ids.len() {
                let source = slot.source.clone();
                index.remove(position);
                if !remaining.is_empty() {
                    index.add(position, source, remaining.into_iter());
                }
            }
        }
        self.directory = Some(index);
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn first_labels(&mut self, home: &str) -> Option<Batch> {
        self.index_labels(home, true);
        self.next_labels(&[])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn people(rows: Value) -> Model {
        let mut page = records::tests::writable();
        page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        page["result"]["rows"] = rows;
        Model::parse(&page).unwrap()
    }

    #[test]
    fn deferred_labels_reach_the_end_of_large_pages() {
        let mut model = people(Value::Array((0..5000).map(|row| json!({"values":[{},{},{"value":[row * 2, row * 2 + 1]}]})).collect()));
        let mut seen = BTreeSet::new();
        model.index_labels("crm", true);
        while let Some(batch) = model.next_labels(&[]) {
            let request = batch.request();
            let ids = request["ids"].as_array().unwrap();
            assert!(!ids.is_empty() && ids.len() <= 250);
            let options = ids
                .iter()
                .map(|id| {
                    assert!(seen.insert(id.as_i64().unwrap()));
                    json!({"id":id,"label":format!("Person {id}")})
                })
                .collect::<Vec<_>>();
            batch.apply(&mut model, &json!({"options":options}));
        }
        assert_eq!(seen.len(), 10000);
        assert_eq!(model.rows[4999][2].display, "Person 9998, Person 9999");
    }

    #[test]
    fn deferred_labels_separate_the_ninth_source_by_arguments() {
        let mut model = people(Value::Array(
            (0..9)
                .map(|team| {
                    json!({"values":[{},{},{"value":[1,1],"attributes":{
                        "options_view":{"ref":{"name":"team"},"args":{"team":team}}
                    }}]})
                })
                .collect(),
        ));
        let mut seen = BTreeSet::new();
        model.index_labels("crm", true);
        while let Some(batch) = model.next_labels(&[]) {
            let request = batch.request();
            assert_eq!(request["ids"], json!([1]));
            let team = request["source"]["view"]["args"]["team"].as_i64().unwrap();
            assert!(seen.insert(team));
            batch.apply(&mut model, &json!({"options":[{"id":1,"label":format!("Team {team}")}]}));
        }
        assert_eq!(seen.len(), 9);
        assert_eq!(model.rows[8][2].display, "Team 8, Team 8");
    }

    #[test]
    fn deferred_labels_prioritize_an_argument_even_when_there_are_eight_row_sources() {
        let mut page = records::tests::writable();
        let people = json!({"type":"reference","entity":{"schema":"crm","name":"people"}});
        page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":people});
        page["info"]["arguments"] = json!([{"name":"owner","argType":people,"optional":true,"defaultValue":7}]);
        page["result"]["attributes"] = json!({"show_argument_editor":true});
        page["result"]["rows"] = Value::Array(
            (0..8)
                .map(|team| {
                    json!({"values":[{},{},{"value":[7],"attributes":{
                        "options_view":{"ref":{"name":"team"},"args":{"team":team}}
                    }}]})
                })
                .collect(),
        );
        let mut model = Model::parse_with_args(&page, &json!({})).unwrap();
        let argument = model.first_labels("crm").unwrap();
        assert!(argument.request()["source"]["view"].is_null());
        argument.apply(&mut model, &json!({"options":[{"id":7, "label":"Owner"}]}));
        assert_eq!(model.arguments.as_ref().unwrap().fields[0].label(&json!(7)), "Owner");
        assert_eq!(model.rows[0][2].display, "7");
    }

    #[test]
    fn deferred_labels_prioritize_visible_ids_and_remember_missing_ids_across_appends() {
        let mut model = people(Value::Array((1..=501).map(|id| json!({"values":[{},{},{"value":[id]}]})).collect()));
        model.index_labels("crm", true);
        let visible = model.next_labels(&[500, 499]).unwrap();
        assert!(visible.ids.contains(&501) && visible.ids.contains(&500));
        visible.apply(&mut model, &json!({"options":[{"id":501,"label":"Top"}]}));
        assert_eq!(model.rows[500][2].display, "Top");
        let mut page = people(json!([{"values":[{},{},{"value":[500, 501, 900]}]}]));
        page.index_labels("crm", false);
        page.reuse_labels(&model);
        model.append(page);
        let more = model.next_labels(&[501]).unwrap();
        assert!(more.ids.contains(&900));
        assert!(!more.ids.contains(&501) && !more.ids.contains(&500));
        more.apply(&mut model, &json!({"options":[]}));
        assert_eq!(model.rows[501][2].display, "500, Top, 900");
    }

    #[test]
    fn deferred_labels_preserve_user_choices_and_move_pending_ids_with_wire_rows() {
        use crate::workbench::ozma::realtime::Patch;
        let mut model = people(json!([{"values":[{},{},{"value":[1]}]},{"values":[{},{},{"value":[2]}]}]));
        let stale = model.first_labels("crm").unwrap();
        model.remember_array(0, 2, [(1, "Chosen".into())].into_iter());
        model.reindex_cell(0, 2);
        let mut page = people(json!([{"values":[{},{},{"value":[3]}]}]));
        page.index_labels("crm", false);
        let patch = Patch::parse(json!({"base":"old","length":3,"moves":[[0,1],[1,0]],"indices":[2]}), "old", 2, 3, 1).unwrap();
        model.apply_rows(page, &patch);
        stale.apply(&mut model, &json!({"options":[{"id":1,"label":"Stale"}]}));
        assert_eq!(model.array_label(1, 2, &json!(1)), "Chosen");
        let next = model.next_labels(&[]).unwrap();
        assert_eq!(next.request()["ids"], json!([2, 3]));
        next.apply(&mut model, &json!({"options":[{"id":2,"label":"Moved"},{"id":3,"label":"Fresh"}]}));
        assert_eq!(model.rows[0][2].display, "Moved");
        assert_eq!(model.rows[2][2].display, "Fresh");
        assert!(!model.labels_pending());
    }

    #[test]
    fn userview_revision_array_labels_share_batches_across_rows_without_losing_board_groups() {
        let mut page = records::tests::writable();
        page["result"]["attributes"] = json!({"type":"board","board_columns":[9]});
        page["result"]["columnAttributes"][1]["board_group"] = true.into();
        page["info"]["columns"][1]["mainField"]["field"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"lanes"}});
        page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        page["result"]["rows"] = Value::Array((1..=2001).map(|id| json!({"values":[{},{"value":9},{"value":[1,id]}]})).collect());
        let mut model = Model::parse(&page).unwrap();
        model.index_labels("crm", true);
        let mut count = 0;
        let mut seen = BTreeSet::new();
        while let Some(batch) = model.next_labels(&[]) {
            count += 1;
            let request = batch.request();
            let ids = request["ids"].as_array().unwrap();
            assert!(!ids.is_empty() && ids.len() <= 250);
            if request["source"]["field"] == "stage" {
                batch.apply(&mut model, &json!({"options":[{"id":9,"label":"Review"}]}));
            } else {
                assert_eq!(request["source"]["entity"]["name"], "people");
                let options = ids
                    .iter()
                    .map(|id| {
                        assert!(seen.insert(id.as_i64().unwrap()), "requested a duplicate ID within one source");
                        json!({"id":id,"label":format!("Person {id}")})
                    })
                    .collect::<Vec<_>>();
                batch.apply(&mut model, &json!({"options":options}));
            }
        }
        assert_eq!(seen.len(), 2001);
        assert_eq!(count, 10);
        assert_eq!(model.board_labels[&9], "Review");
        assert_eq!(model.rows[2000][2].display, "Person 1, Person 2001");
    }

    #[test]
    fn array_names_stay_in_scope_even_when_labels_contain_commas() {
        let mut p = records::tests::writable();
        p["result"]["attributes"]["type"] = "form".into();
        let kind = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        p["info"]["columns"][2]["valueType"] = kind;
        p["result"]["columnAttributes"][2] = json!({"options_view":{"ref":{"name":"team"},"args":{"active":true}}});
        p["result"]["rows"] = json!([
            {"values":[{},{},{"value":[4,2]}]},
            {"values":[{},{},{"value":[2,5]}]},
            {"values":[{},{},{"value":[3],"attributes":{"visible":false}}]}
        ]);
        let mut model = Model::parse(&p).unwrap();
        let batch = model.first_labels("crm").unwrap();
        let op = batch.request();
        assert_eq!(op["ids"], json!([2, 4, 5]));
        assert_eq!(op["source"]["view"], json!({"name":"team","schema":"crm","args":{"active":true}}));
        batch.apply(
            &mut model,
            &json!({"options":[{"id":4,"label":"Team, West"},{"id":2,"label":"Sales"},{"id":3,"label":"Hidden"}]}),
        );
        assert!(!model.labels_pending());
        assert_eq!(model.array_label(0, 2, &json!(4)), "Team, West");
        assert_eq!(model.rows[1][2].display, "Sales, 5");
        assert_eq!(model.rows[2][2].display, "3");
        assert!(!model.dirty());
    }
}

#[cfg(test)]
#[test]
fn label_fix_empty_board_denied_domain_cannot_request_or_inherit_cached_titles() {
    let mut page = records::tests::writable();
    page["info"]["mainEntity"]["forInsert"] = false.into();
    page["result"]["attributes"] = json!({"type":"board","board_columns":[7]});
    page["result"]["columnAttributes"][1]["board_group"] = true.into();
    page["info"]["columns"][1]["mainField"]["field"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"lanes"}});
    let mut old = Model::parse(&page).unwrap();
    old.first_labels("crm").unwrap().apply(&mut old, &json!({"options":[{"id":7,"label":"Private"}]}));
    assert_eq!(old.board_labels[&7], "Private");
    page["permissions"]["crm.deals"]["columnFields"]["stage"]["access"]["select"] = false.into();
    let mut denied = Model::parse(&page).unwrap();
    denied.index_labels("crm", true);
    denied.reuse_labels(&old);
    assert!(denied.board_labels.is_empty());
    assert!(!old.accepts_more(&denied));
    assert!(denied.first_labels("crm").is_none());
}
