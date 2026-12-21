//! Back retains the current parsed page. Weigh each server row separately
//! so a replacement only touches that row and its shared references.
use super::{Model, Snapshot};
use serde_json::Value;
use std::mem::{size_of, size_of_val};

pub(in crate::workbench::ozma) fn forbidden(data: &Value) -> bool {
    data["restricted"] == true || !data["error"].is_null()
}

fn weight(value: &Value) -> usize {
    size_of::<Value>()
        + match value {
            Value::String(s) => s.len(),
            Value::Array(items) => items.iter().map(weight).sum(),
            Value::Object(items) => items.iter().map(|(key, child)| key.len() + 64 + weight(child)).sum(),
            _ => 0,
        }
}

pub(in crate::workbench::ozma) fn response_bytes(data: &Value) -> usize {
    if forbidden(data) { usize::MAX } else { weight(data).saturating_mul(2) }
}

pub(in crate::workbench::ozma) fn member_bytes(key: &str) -> usize {
    (key.len() + 64 + size_of::<Value>()) * 2
}

pub(in crate::workbench::ozma) fn parents_bytes(key: &str, items: &[Value]) -> usize {
    member_bytes(key) + member_bytes("parents") + items.iter().map(weight).sum::<usize>() * 2
}

// An unknown weight must stay uncacheable even when a large row leaves.
pub(in crate::workbench::ozma) fn adjust(bytes: &mut usize, old: usize, new: usize) {
    if *bytes != usize::MAX {
        *bytes = bytes.checked_sub(old).and_then(|n| n.checked_add(new)).unwrap_or(usize::MAX);
    }
}

impl Model {
    // The parser has consumed the rows. Detach them to weigh the unchanged
    // envelope exactly once, without traversing the row payload twice.
    pub(in crate::workbench::ozma) fn measure_page(&mut self, data: &mut Value) {
        let Value::Array(rows) = data["view"]["result"]["rows"].take() else { return };
        if rows.len() != self.rows.len() || forbidden(data) {
            return;
        }
        let mut total = weight(data).saturating_mul(2).saturating_add(size_of::<Snapshot>());
        self.cache_rows = rows
            .iter()
            .zip(&self.rows)
            .map(|(raw, row)| {
                let mut bytes = weight(raw).saturating_mul(2).saturating_add(256 + size_of::<usize>());
                for cell in row {
                    let media = if cell.media.is_some() { 4096 } else { 0 };
                    bytes = bytes.saturating_add(size_of_val(cell) + 128 + media + cell.display.len() * 2);
                }
                total = total.saturating_add(bytes);
                bytes
            })
            .collect();
        self.cache_bytes = total;
        self.charge_initial_names();
    }

    pub(in crate::workbench::ozma) fn snapshot_bytes(&self) -> usize {
        if self.cache_bytes == 0 {
            return usize::MAX;
        }
        self.cache_bytes.saturating_add(self.reference_bytes()).saturating_add(self.username.as_ref().map_or(0, String::len))
    }

    pub(in crate::workbench::ozma) fn adjust_row(&mut self, row: usize, old: usize, new: usize) {
        if let Some(bytes) = self.cache_rows.get_mut(row) {
            let previous = *bytes;
            adjust(bytes, old, new);
            adjust(&mut self.cache_bytes, previous, *bytes);
        }
    }

    pub(in crate::workbench::ozma) fn merge_cache_rows(&mut self, page: &mut Self, replacements: Option<&[usize]>) {
        if page.cache_bytes == 0 || page.cache_bytes == usize::MAX || self.cache_rows.len() != self.rows.len() || page.cache_rows.len() != page.rows.len() {
            self.cache_bytes = usize::MAX;
            self.cache_rows.clear();
            return;
        }
        if let Some(indices) = replacements {
            for (&index, bytes) in indices.iter().zip(&page.cache_rows) {
                let previous = std::mem::replace(&mut self.cache_rows[index], *bytes);
                adjust(&mut self.cache_bytes, previous, *bytes);
            }
        } else {
            for &bytes in &page.cache_rows {
                self.cache_bytes = self.cache_bytes.saturating_add(bytes);
            }
            self.cache_rows.append(&mut page.cache_rows);
        }
    }
}
