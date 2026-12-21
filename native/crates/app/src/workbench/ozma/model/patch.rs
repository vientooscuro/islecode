//! Keep parsed cells, media and labels when the worker only moved a wire row.
//! Field aliases and row-indexed caches must move with the original row.
use super::{BTreeMap, BTreeSet, Model};
use crate::workbench::ozma::{markup, realtime::Patch};

fn replace<T>(rows: &mut [T], replacements: Vec<T>, indices: &[usize]) {
    for (&index, replacement) in indices.iter().zip(replacements) {
        rows[index] = replacement;
    }
}

fn reorder<T: Default>(rows: &mut Vec<T>, order: &[usize]) {
    *rows = order.iter().map(|&from| std::mem::take(&mut rows[from])).collect();
}

impl Model {
    pub(in crate::workbench::ozma) fn apply_rows(&mut self, mut page: Self, patch: &Patch) {
        let hidden_groups = self.hidden_groups();
        let mut board = self.board.take().and_then(Result::ok).filter(|_| {
            page.board_labels.iter().all(|(id, label)| self.board_labels.get(id) == Some(label))
        });
        let reuse = patch.replacements && board.as_ref().is_some_and(|board| {
            patch.indices.iter().enumerate().all(|(i, &r)| {
                self.main_ids[r] == page.main_ids[i] && self.records[r] == page.records[i]
                    && self.rows[r].iter().zip(&page.rows[i]).enumerate().all(|(col, (a, b))| {
                        a.field == b.field && (self.column_attrs[col]["entry_id"] != true || a.initial == b.initial)
                    })
                    && board.same_card_layout(self, r, &page, i)
            })
        });
        if !reuse && let Some(projection) = &mut board && projection.apply_patch(self, &mut page, patch).is_none() {
            board = None;
        }
        if patch.replacements {
            self.replace_rows(page, &patch.indices);
        } else {
            self.reorder_rows(page, patch);
        }
        if !self.reconcile_group_titles(hidden_groups) && let Some(mut board) = board {
            if !reuse {
                board.update_titles(self);
            }
            self.board = std::sync::OnceLock::from(Ok(board));
        }
    }

    fn reorder_rows(&mut self, page: Self, patch: &Patch) {
        let old_rows = self.rows.len();
        self.append(page);
        if let Some(index) = &mut self.directory {
            index.remap(|row| patch.reverse[row]);
        }
        markup::release(self, patch.reverse.iter().enumerate().filter_map(|(r, to)| to.is_none().then_some(r)));
        self.original_rows = patch.order.len();
        if self.cache_rows.len() == patch.reverse.len() {
            for (row, to) in patch.reverse.iter().enumerate() {
                if to.is_none() {
                    super::super::cache::adjust(&mut self.cache_bytes, self.cache_rows[row], 0);
                }
            }
            reorder(&mut self.cache_rows, &patch.order);
        }
        reorder(&mut self.rows, &patch.order);
        reorder(&mut self.row_attrs, &patch.order);
        reorder(&mut self.row_actions, &patch.order);
        reorder(&mut self.records, &patch.order);
        reorder(&mut self.main_ids, &patch.order);
        reorder(&mut self.selections, &patch.order);
        self.names = std::mem::take(&mut self.names).into_iter()
            .filter_map(|((r, c), names)| Some(((patch.reverse[r]?, c), names))).collect();
        self.aliases.retain(|field, positions| {
            // A picker override outranks the server pun. An appended row can
            // reuse the field key without inheriting any of its old aliases.
            let mut survives = false;
            positions.retain_mut(|(row, _)| {
                let Some(new) = patch.reverse[*row] else { return false };
                survives |= *row < old_rows;
                *row = new;
                true
            });
            if !survives {
                self.labels.remove(field);
            }
            !positions.is_empty()
        });
    }

    fn replace_rows(&mut self, mut page: Self, indices: &[usize]) {
        if let Some(index) = &mut self.directory {
            for &row in indices {
                index.discard(row);
            }
        }
        self.merge_labels(&mut page, |row| indices[row]);
        self.merge_cache_rows(&mut page, Some(indices));
        self.merge_metadata(&mut page);
        markup::release(self, indices.iter().copied());
        for &row in indices {
            for (col, cell) in self.rows[row].iter().enumerate() {
                self.names.remove(&(row, col));
                if let Some(field) = &cell.field && let Some(positions) = self.aliases.get_mut(field) {
                    positions.retain(|&(r, _)| r != row);
                    if positions.is_empty() {
                        self.labels.remove(field);
                        self.aliases.remove(field);
                    }
                }
            }
        }
        self.names.extend(page.names.into_iter().map(|((r, c), names)| ((indices[r], c), names)));
        for (field, cells) in page.aliases {
            self.aliases.entry(field).or_default().extend(cells.into_iter().map(|(r, c)| (indices[r], c)));
        }
        replace(&mut self.rows, page.rows, indices);
        replace(&mut self.row_attrs, page.row_attrs, indices);
        replace(&mut self.row_actions, page.row_actions, indices);
        replace(&mut self.records, page.records, indices);
        replace(&mut self.main_ids, page.main_ids, indices);
        replace(&mut self.selections, page.selections, indices);
    }

    pub(in crate::workbench::ozma) fn changed_cells(&self, page: &Self, patch: Option<&Patch>) -> BTreeSet<(usize, usize)> {
        let mut changed = BTreeSet::new();
        if self.main != page.main || self.column_info != page.column_info {
            return changed;
        }
        let mut previous = None;
        for (index, cells) in page.rows.iter().enumerate() {
            let to = patch.map_or(index, |p| p.indices[index]);
            let from = match page.main_id(index) {
                Some(id) if self.main_id(to) != Some(id) => {
                    let previous = previous.get_or_insert_with(|| {
                        let mut map = BTreeMap::new();
                        for (row, id) in self.main_ids.iter().enumerate() {
                            if let Some(id) = id {
                                map.entry(*id).and_modify(|unique| *unique = None).or_insert(Some(row));
                            }
                        }
                        map
                    });
                    previous.get(&id).copied().flatten()
                }
                _ => Some(to),
            };
            let before = from.and_then(|r| self.rows.get(r));
            for (col, cell) in cells.iter().enumerate() {
                if before.is_none_or(|row| {
                    let old = &row[col];
                    old.display != cell.display || old.select_allowed && cell.select_allowed && old.initial != cell.initial
                }) {
                    changed.insert((to, col));
                    if changed.len() == 4096 {
                        return changed;
                    }
                }
            }
        }
        changed
    }
}
