//! Table.vue copySelectedCells, pasteManyCellsToSelectedCell and clearSelectedCells.
//! Stage the entire rectangle, including repeated join bindings, before editing.
use super::{Grid, Model, Pos, Selection, View, Workbench};
use crate::workbench::ozma::{delimited, model};
use gpui::{ClipboardEntry, ClipboardItem, Context, Window};
use serde_json::{Value, json};
use std::collections::{BTreeMap, btree_map::Entry};

const REDACTED: &str = "isle.ozma.range.redacted";
const MAX_CELLS: usize = 10_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_REFERENCE_BYTES: usize = 256 * 1024;
const TOO_LARGE: &str = "Select at most 10,000 cells and 4 MiB of text.";
const MISSING_REFERENCE: &str = "Copy a reference from the same UserView and target, or use the picker.";

struct Reference {
    // None belongs only to a public null cut from a nullable reference field.
    id: Option<i32>,
    target: Box<str>,
}

// Only a random marker is public. The owning View keeps at most one bounded
// set of reference IDs, never a connection, credentials or cached page.
pub(in crate::workbench::ozma) struct References {
    marker: String,
    text: Box<str>,
    entries: BTreeMap<(usize, usize), Reference>,
}

struct Copied {
    item: ClipboardItem,
    refs: Option<Box<References>>,
}

struct Patch {
    changes: Vec<(usize, usize, Value)>,
    labels: Vec<(usize, usize, String)>,
    range: Selection,
    rows: Vec<usize>,
    cols: Vec<usize>,
}

fn reference_target(model: &Model, row: usize, col: usize, home: &str) -> Option<Box<str>> {
    let entity = &model.rows[row][col].kind["entity"];
    let schema = entity["schema"].as_str()?;
    let name = entity["name"].as_str()?;
    if schema.trim().is_empty() || name.trim().is_empty() {
        return None;
    }
    let options = model.reference_options(Some(row), col, home).ok()?;
    serde_json::to_string(&(schema, name, options)).ok().map(String::into_boxed_str)
}

fn clipboard_text(model: &Model, row: usize, col: usize) -> Option<String> {
    let kind = &model.rows[row][col].kind;
    let raw = model.value(row, col);
    // The inspector omits inline controls. Preserve the exact public value for
    // a round trip, including seconds and offsets hidden by the calendar format.
    match kind["type"].as_str() {
        Some("bool") if model.public_field(row, col) => raw.as_bool().map(|b| b.to_string()),
        Some("date" | "datetime" | "localdatetime") if model.public_field(row, col) => {
            let text = raw.as_str()?;
            model::parse_value(kind, text).ok()?;
            Some(text.to_owned())
        }
        _ => model.inspection_text(row, col),
    }
}

impl Selection {
    fn copy(&self, grid: &Grid, model: &Model, home: &str, cut: bool) -> Result<Copied, String> {
        let rows = &grid.rows[self.rows()];
        let cols = &grid.cols[self.cols()];
        if rows.len().saturating_mul(cols.len()) > MAX_CELLS {
            return Err(TOO_LARGE.into());
        }
        let mut text = String::new();
        let mut redacted = false;
        let mut entries = BTreeMap::new();
        let mut bytes = 0;
        for (r, &row) in rows.iter().enumerate() {
            for (c, &col) in cols.iter().enumerate() {
                if c != 0 {
                    text.push('\t');
                }
                let cell = &model.rows[row][col];
                let raw = model.value(row, col);
                if cell.display.len() > MAX_BYTES && model.inspectable(row, col) {
                    return Err(TOO_LARGE.into());
                }
                let cut_null = cut && raw.is_null() && cell.nullable && cell.kind["type"] == "reference" && model.public_field(row, col);
                let Some(value) = clipboard_text(model, row, col).or_else(|| cut_null.then(String::new)) else {
                    // An empty string and null produce the same TSV slot. Only
                    // null survives a plain paste without changing its value.
                    let public = model.public_field(row, col);
                    if cut && (!public || !raw.is_null()) {
                        return Err("Only cells with restorable values can be cut.".into());
                    }
                    redacted |= !public || !raw.is_null() && raw != "";
                    continue;
                };
                if value.len() > MAX_BYTES.saturating_sub(text.len()) {
                    return Err(TOO_LARGE.into());
                }
                if value.starts_with('"') || value.contains(['\t', '\r', '\n']) {
                    text.push('"');
                    text.push_str(&value.replace('"', "\"\""));
                    text.push('"');
                } else {
                    text.push_str(&value);
                }
                if text.len() >= MAX_BYTES {
                    return Err(TOO_LARGE.into());
                }
                if cell.kind["type"] == "reference" {
                    let id = raw.as_i64().and_then(|id| i32::try_from(id).ok());
                    if (cut_null || id.is_some() && !value.trim().is_empty())
                        && let Some(target) = reference_target(model, row, col, home)
                    {
                        bytes += target.len() + std::mem::size_of::<((usize, usize), Reference)>();
                        if bytes > MAX_REFERENCE_BYTES || entries.len() >= 1024 {
                            return Err("Select fewer references to copy.".into());
                        }
                        entries.insert((r, c), Reference { id, target });
                    } else if cut {
                        return Err(MISSING_REFERENCE.into());
                    }
                } else if cut && (cell.kind["type"] == "array" || cell_value(model, row, col, home, Some(&value), None)?.0 != *raw) {
                    // A caption, formatted value or list of labels may not round-trip through TSV.
                    return Err("This value can be copied but cannot be restored after cutting.".into());
                }
            }
            text.push('\n');
        }
        if text.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        if redacted {
            // Keep the public rectangle for other applications. Empty placeholders
            // for inaccessible values must never become a request to clear fields.
            return Ok(Copied { item: ClipboardItem::new_string_with_json_metadata(text, REDACTED), refs: None });
        }
        if entries.is_empty() {
            return Ok(Copied { item: ClipboardItem::new_string(text), refs: None });
        }
        if bytes + text.len() > MAX_REFERENCE_BYTES {
            return Err("Select fewer references to copy.".into());
        }
        let mut token = [0u8; 16];
        getrandom::fill(&mut token).map_err(|_| "Could not prepare references for the clipboard.")?;
        let item = ClipboardItem::new_string_with_json_metadata(text.clone(), json!({"isle.ozma.range":token}));
        let refs = References { marker: item.metadata().unwrap().clone(), text: text.into(), entries };
        Ok(Copied { item, refs: Some(Box::new(refs)) })
    }

    fn patch(&self, view: &View, paste: Option<&ClipboardItem>) -> Result<Patch, String> {
        if !view.can_edit_at(self.scope) {
            return Err("This view is read-only.".into());
        }
        let model = view.model_at(self.scope).ok_or("No view loaded.")?;
        let grid = view.grid_at(self.scope);
        let (input, references) = if let Some(item) = paste {
            let [ClipboardEntry::String(entry)] = item.entries() else {
                return Err("Paste text or a tab-separated table.".into());
            };
            if item.metadata().filter(|m| m.len() == REDACTED.len() + 2).and_then(|m| serde_json::from_str::<&str>(m).ok()) == Some(REDACTED) {
                return Err("Copy only readable cells before pasting.".into());
            }
            let text = entry.text();
            if text.len() > MAX_BYTES {
                return Err(TOO_LARGE.into());
            }
            let refs = view.copied_refs.as_ref().filter(|refs| item.metadata() == Some(&refs.marker) && text == refs.text.as_ref());
            (delimited::parse(text, '\t', MAX_CELLS, MAX_CELLS)?, refs)
        } else {
            (vec![vec![String::new()]], None)
        };
        let width = input.first().ok_or("There is no text to paste.")?.len();
        if !input.iter().all(|row| row.len() == width) {
            return Err("Each pasted row must have the same number of cells.".into());
        }
        let mut range = self.clone();
        let fill = width == 1 && input.len() == 1;
        if !fill {
            // A matrix begins at the moving cursor. A single value fills the selection.
            range.anchor = self.cursor;
            range.cursor = Pos { row: self.cursor.row + input.len() - 1, col: self.cursor.col + width - 1 };
        }
        let rows = grid.rows.get(range.rows()).ok_or("Paste within the loaded rows.")?;
        let cols = grid.cols.get(range.cols()).ok_or("Paste within the visible columns.")?;
        let count = rows.len().saturating_mul(cols.len());
        if count > MAX_CELLS || fill && input[0][0].len().saturating_mul(count) > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        let home = view.home_at(self.scope);
        let mut edits = BTreeMap::<_, (usize, usize, Value, Option<String>)>::new();
        for (r, &row) in rows.iter().enumerate() {
            for (c, &col) in cols.iter().enumerate() {
                let pos = if fill { (0, 0) } else { (r, c) };
                let text = &input[pos.0][pos.1];
                let reference = references.and_then(|refs| refs.entries.get(&pos));
                let (value, label) = cell_value(model, row, col, home, paste.map(|_| text.as_str()), reference)
                    .map_err(|message| format!("Row {}, column {}. {message}", r + 1, c + 1))?;
                let field = model.rows[row][col].binding().ok_or("Missing field binding.")?;
                match edits.entry(field) {
                    Entry::Occupied(prev) => {
                        if prev.get().2 != value {
                            return Err("The same field appears more than once with conflicting values.".into());
                        }
                    }
                    Entry::Vacant(slot) => {
                        slot.insert((row, col, value, label));
                    }
                }
            }
        }
        let mut changes = Vec::with_capacity(edits.len());
        let mut labels = Vec::new();
        for (row, col, value, label) in edits.into_values() {
            if model.value(row, col) != &value {
                changes.push((row, col, value));
                if let Some(label) = label {
                    labels.push((row, col, label));
                }
            }
        }
        Ok(Patch { changes, labels, range, rows: rows.to_vec(), cols: cols.to_vec() })
    }
}

fn cell_value(model: &Model, row: usize, col: usize, home: &str, input: Option<&str>, reference: Option<&Reference>) -> Result<(Value, Option<String>), String> {
    let cell = model.editable(row, col)?;
    if !model.public_field(row, col) || model.table_disabled(row, col) || model.column_info[col]["name"] == "id"
        || model.attr(row, col, "read_only") == true
        || cell.kind["type"] == "json" && !model.value(row, col).is_null() && !model.inspectable(row, col)
    {
        return Err("This cell is read-only.".into());
    }
    let kind = &cell.kind;
    // An explicit clear has no input. Even a blank pasted reference must
    // come from a matching entry in the original, unmodified clipboard.
    if let Some(text) = input && kind["type"] == "reference" {
        let reference = reference.ok_or(if text.is_empty() { "Use Delete to clear a reference." } else { MISSING_REFERENCE })?;
        if reference_target(model, row, col, home).as_ref() != Some(&reference.target) || reference.id.is_none() != text.is_empty() {
            return Err(MISSING_REFERENCE.into());
        }
        if let Some(id) = reference.id {
            return Ok((id.into(), Some(text.into())));
        }
    } else if reference.is_some_and(|reference| reference.id.is_none()) {
        return Err(MISSING_REFERENCE.into());
    }
    let text = input.unwrap_or_default();
    if text.is_empty() {
        if !cell.nullable {
            return Err("This field is required.".into());
        }
        return Ok((Value::Null, None));
    }
    if kind["type"] == "array" && kind["subtype"]["type"] == "reference" {
        return Err("Choose references from the field's picker.".into());
    }
    let value = if kind["type"] == "string" {
        Value::String(text.into())
    } else {
        model.input_value(row, col, Some(text))?.unwrap_or_else(|| model.value(row, col).clone())
    };
    Ok((value, None))
}

impl View {
    fn apply_range(&mut self, paste: Option<&ClipboardItem>, cx: &mut Context<Workbench>) -> Result<(), String> {
        let Patch { changes, labels, mut range, rows, cols } = self.current_range().ok_or("Select cells to edit.")?.patch(self, paste)?;
        let scope = range.scope;
        if !changes.is_empty() {
            self.patch_at(scope, changes, labels, cx)?;
        }
        // An edit can move or filter rows. Never retarget a repeated command to
        // whatever record just replaced the selection at the same screen position.
        if let Some(grid) = self.range_grid(scope)
            && grid.rows.get(range.rows()) == Some(rows.as_slice())
            && grid.cols.get(range.cols()) == Some(cols.as_slice())
        {
            range.ticket = self.ticket();
            range.epoch = grid.epoch;
            range.down = None;
            range.extending = false;
            self.range = Some(Box::new(range));
        }
        self.status.clear();
        cx.notify();
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Copy,
    Cut,
    Paste,
    Clear,
}

impl Workbench {
    pub(in crate::workbench) fn ozma_range_clipboard(&mut self, command: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let op = match command {
            "editor.action.clipboardCopyAction" => Operation::Copy,
            "editor.action.clipboardCutAction" => Operation::Cut,
            "editor.action.clipboardPasteAction" => Operation::Paste,
            "deleteLeft" | "deleteRight" => Operation::Clear,
            _ => return false,
        };
        let Some((view, range)) = self.focused_range(window) else { return false };
        let copied = if matches!(op, Operation::Copy | Operation::Cut) {
            match range.copy(view.grid_at(range.scope), view.model_at(range.scope).unwrap(), view.home_at(range.scope), op == Operation::Cut) {
                Ok(item) => Some(item),
                Err(message) => {
                    self.ozma_error(message, cx);
                    return true;
                }
            }
        } else {
            None
        };
        if op != Operation::Copy {
            let item = if op == Operation::Paste {
                let Some(item) = cx.read_from_clipboard() else { return true };
                Some(item)
            } else {
                None
            };
            let view = self.ozma.as_mut().unwrap();
            if let Err(message) = view.apply_range(item.as_ref(), cx) {
                self.ozma_error(message, cx);
                return true;
            }
            if view.range.is_none() {
                window.focus(&self.editor_focus, cx);
            }
        }
        // A failed cut must leave the previous clipboard intact.
        if let Some(copied) = copied {
            self.ozma.as_mut().unwrap().copied_refs = copied.refs;
            cx.write_to_clipboard(copied.item);
        }
        true
    }
}
