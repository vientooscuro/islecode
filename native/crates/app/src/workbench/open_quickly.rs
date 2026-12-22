//! Open Quickly, after Xcode's: the files and the symbols of the workspace in one list. The files come from Quick Open's
//! search and history, the symbols from the providers of Go to Symbol in Workspace. Here they are ranked together.

use gpui::{Context, Window};

use super::Workbench;
use super::quick_access::Accept;
use crate::anything_quick_access::extract_range_from_filter;
use crate::commands::Outcome;
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Entry, Item, Kind, Look, Popover, QuickInput};

#[cfg(test)]
mod tests;

pub(crate) const COMMAND: &str = "rscode.openQuickly";
/// Fewer rows than either search gives: past these, another letter finds it sooner.
const MOST_ROWS: usize = 200;
/// A single letter matches almost every symbol, and a language server takes long to list them.
const SYMBOLS_FROM: usize = 2;

pub(super) struct QuicklyState {
    pub(super) input: i64,
    /// The last files found. The file search says nothing while it has nothing new.
    files: Vec<(Item, Accept)>,
    loading: bool,
}

/// How well a name fits what was typed: the whole name, its start, the start of one of its words, inside it, or
/// letters apart. A file counts without its extension.
fn rank(name: &str, query: &str) -> u8 {
    let query = query.to_lowercase();
    let lower = name.to_lowercase();
    let stem = lower.split_once('.').map_or(lower.as_str(), |(stem, _)| stem);
    if lower == query || stem == query {
        return 0;
    }
    if lower.starts_with(&query) {
        return 1;
    }
    let mut inside = false;
    // Lowercase can change a name's length outside ASCII, so a word's start is looked for in the name itself.
    let letters: Vec<(usize, char)> = name.char_indices().collect();
    for (position, &(offset, letter)) in letters.iter().enumerate().skip(1) {
        if !name[offset..].to_lowercase().starts_with(&query) {
            continue;
        }
        let before = letters[position - 1].1;
        if !before.is_alphanumeric() || letter.is_uppercase() && !before.is_uppercase() {
            return 2;
        }
        inside = true;
    }
    if inside { 3 } else { 4 }
}

/// Between equally good names: types, then files, then the members of types.
fn weight(item: &Item) -> u8 {
    match item.icon.as_deref() {
        _ if item.file_icon.is_some() => 1,
        Some("symbol-class" | "symbol-struct" | "symbol-structure" | "symbol-enum" | "symbol-interface") => 0,
        _ => 2,
    }
}

/// Both lists as one, each keeping its own order among equals.
fn merge(files: Vec<(Item, Accept)>, symbols: Vec<(Item, Accept)>, query: &str) -> Vec<(Item, Accept)> {
    let mut rows: Vec<_> = symbols.into_iter().chain(files).map(|row| ((rank(&row.0.label, query), weight(&row.0)), row)).collect();
    rows.sort_by_key(|(key, _)| *key);
    rows.truncate(MOST_ROWS);
    rows.into_iter().map(|(_, row)| row).collect()
}

impl Workbench {
    pub(super) fn register_open_quickly(&mut self) {
        self.commands.register(COMMAND, |workbench, _, window, cx| {
            if !workbench.islands_design() {
                return workbench.execute_command("workbench.action.quickOpen", Vec::new(), window, cx);
            }
            workbench.show_open_quickly(window, cx);
            Outcome::done()
        });
    }

    fn show_open_quickly(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // The same key again closes it, as in Xcode.
        if let Some(input) = self.quick_access.quickly.as_ref().map(|state| state.input).filter(|id| self.quick_inputs.current().is_some_and(|input| input.id == *id)) {
            self.hide_quick_input_by_id(input, window, cx);
            self.flush_quick_input_events(window, cx);
            return;
        }
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some("Open Quickly".into());
        input.popover = Some(Popover { look: Look::Quickly, anchor: None });
        // The searches filter and sort, the list does not.
        input.match_on_label = false;
        input.sort_by_label = false;
        let id = self.quick_inputs.add(input, Owner::QuickAccess(Vec::new()));
        // Showing it hides a visible picker, whose Hide event drops that one's state.
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
        self.quick_access.quickly = Some(QuicklyState { input: id, files: Vec::new(), loading: true });
        self.update_open_quickly(id, window, cx);
        self.flush_quick_input_events(window, cx);
    }

    /// The rows for what is typed, from what the searches know so far; each search calls again when it knows more.
    pub(super) fn update_open_quickly(&mut self, id: i64, window: &Window, cx: &mut Context<Self>) {
        let Some(input) = self.quick_inputs.get(id) else { return };
        let filter = input.input_box.value.trim().to_owned();
        if let Some((entries, accepts, loading)) = self.file_picks(id, &filter, window, cx) {
            let files = entries.into_iter().filter_map(|entry| match entry {
                Entry::Item(item) => Some(item),
                _ => None,
            });
            let files = files.zip(accepts).filter(|(_, accept)| matches!(accept, Accept::File { .. })).map(|(item, accept)| {
                let detail = item.description.as_deref().map(breadcrumb);
                (Item { description: None, description_highlights: Vec::new(), detail: detail.or_else(|| Some("Project".into())), buttons: Vec::new(), ..item }, accept)
            });
            let files = files.collect();
            if let Some(state) = self.quick_access.quickly.as_mut() {
                (state.files, state.loading) = (files, loading);
            }
        }
        // `name:12` opens a file at a line; the symbols are asked for the name.
        let name = extract_range_from_filter(&filter, &["@"]).map_or(filter, |(name, _)| name);
        let (symbols, searching) = match name.chars().count() >= SYMBOLS_FROM && !name.contains('/') {
            true => self.quickly_symbols(id, &name, window, cx),
            false => {
                self.quick_access.workspace_symbols = None;
                (Vec::new(), false)
            }
        };
        let symbols = symbols.into_iter().map(|(item, symbol)| (Item { detail: item.detail.as_deref().map(breadcrumb), ..item }, Accept::WorkspaceSymbol(symbol))).collect();
        let Some(state) = self.quick_access.quickly.as_ref() else { return };
        let loading = state.loading || searching;
        let rows = if name.is_empty() { state.files.clone() } else { merge(state.files.clone(), symbols, &name) };
        let mut entries = Vec::with_capacity(rows.len() + 1);
        let mut accepts = Vec::with_capacity(rows.len());
        if name.is_empty() && !rows.is_empty() {
            entries.push(Entry::Separator(Some("Recent".into())));
        }
        for (item, accept) in rows {
            entries.push(Entry::Item(Item { handle: accepts.len() as i64, ..item }));
            accepts.push(accept);
        }
        let Some(input) = self.quick_inputs.get_mut(id) else { return };
        input.busy = loading;
        input.can_accept_in_background = true;
        input.set_items(entries);
        if let Some(Owner::QuickAccess(picks)) = self.quick_inputs.owner_mut(id) {
            *picks = accepts;
        }
        cx.notify();
    }
}

/// A path as Xcode writes it.
fn breadcrumb(path: &str) -> String {
    path.split(['/', '\\']).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" \u{203a} ")
}
