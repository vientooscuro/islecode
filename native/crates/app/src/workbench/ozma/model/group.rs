//! OzmaCRM staging_changes.ts shares persisted rows across views, while temporary keys
//! belong to the form that created them. Never coalesce two unsaved rows by local ID.
use super::*;

pub(in crate::workbench::ozma) struct Change {
    record: Record,
    removed: bool,
    field: Option<(String, Option<Value>, Option<String>)>,
}

impl Model {
    pub fn same_record(&self, row: usize, other: &Self, index: usize) -> bool {
        let Some(record) = self.records.get(row).and_then(Option::as_ref) else {
            return false;
        };
        (matches!(record.id, Key::Existing(_)) || self.scope == other.scope) && other.records.get(index).and_then(Option::as_ref) == Some(record)
    }

    pub fn same_binding(&self, row: usize, col: usize, other: &Self, index: usize, field: usize) -> bool {
        fn binding(m: &Model, r: usize, c: usize) -> Option<&Field> {
            m.rows.get(r)?.get(c)?.field.as_ref()
        }
        let Some(left) = binding(self, row, col) else {
            return false;
        };
        (matches!(left.0.id, Key::Existing(_)) || self.scope == other.scope) && binding(other, index, field) == Some(left)
    }

    // A live delta can touch the same writable field through a join or
    // a sibling view. Probe the patch keys, never the whole selected range.
    pub(in crate::workbench::ozma) fn shares_fields(&self, rows: std::ops::RangeInclusive<usize>, patch: &Self) -> bool {
        patch.aliases.keys().any(|field| self.aliases.get(field).is_some_and(|cells| cells.iter().any(|(row, _)| rows.contains(row))))
    }

    pub fn change(&self, row: usize, col: Option<usize>) -> Option<Change> {
        if let Some(col) = col {
            let field = self.rows.get(row)?.get(col)?.field.as_ref()?;
            self.field_change(field)
        } else {
            let record = self.records.get(row)?.as_ref()?;
            matches!(record.id, Key::Existing(_)).then(|| Change {
                record: record.clone(),
                removed: self.removed.contains(record),
                field: None,
            })
        }
    }

    fn field_change(&self, field: &Field) -> Option<Change> {
        matches!(field.0.id, Key::Existing(_)).then(|| Change {
            record: field.0.clone(),
            removed: self.removed.contains(&field.0),
            field: Some((field.1.clone(), self.changes.get(field).cloned(), self.labels.get(field).cloned())),
        })
    }

    pub fn inherit(&mut self, source: &Self) {
        for field in source.changes.keys().filter(|field| matches!(field.0.id, Key::Existing(_))) {
            if self.aliases.contains_key(field)
                && let Some(change) = source.field_change(field)
            {
                self.mirror(&change);
            }
        }
        for record in &source.removed {
            self.mirror(&Change {
                record: record.clone(),
                removed: true,
                field: None,
            });
        }
    }

    pub fn mirror(&mut self, change: &Change) -> bool {
        if let Some((name, value, label)) = &change.field {
            let field = Field(change.record.clone(), name.clone());
            if !self.aliases.contains_key(&field) {
                return false;
            }
            if let Some(value) = value {
                self.changes.insert(field.clone(), value.clone());
            } else {
                self.changes.remove(&field);
            }
            if let Some(label) = label {
                self.labels.insert(field.clone(), label.clone());
            } else {
                self.labels.remove(&field);
            }
            self.refresh(&field);
        } else if !self.records.iter().flatten().any(|r| r == &change.record) && !self.aliases.keys().any(|f| f.0 == change.record) {
            return false;
        }
        if change.removed {
            self.removed.insert(change.record.clone());
        } else {
            self.removed.remove(&change.record);
        }
        self.board.take();
        true
    }

    // Keep the root insert index alongside the ordered request. Insert replies contain
    // the new ID, but no identifying entity or originating UserView.
    pub fn operations_for<'a>(models: impl IntoIterator<Item = &'a Self>) -> (Vec<Value>, Option<usize>) {
        let mut mutations = BTreeMap::<(&Record, usize), Value>::new();
        let mut deletes = BTreeSet::<&Record>::new();
        for model in models.into_iter().filter(|m| m.dirty()) {
            for record in model.records[model.original_rows..].iter().flatten() {
                mutations.insert((record, model.scope), json!({}));
            }
            deletes.extend(&model.removed);
            for (Field(record, name), value) in &model.changes {
                let scope = match record.id {
                    Key::Existing(_) => 0,
                    Key::Draft(_) => model.scope,
                };
                mutations.entry((record, scope)).or_insert_with(|| json!({}))[name] = value.clone();
            }
        }
        let mut ops = Vec::with_capacity(mutations.len() + deletes.len());
        let mut roots = Vec::new();
        for ((record, scope), fields) in mutations {
            if deletes.contains(record) {
                continue;
            }
            let entity = record.entity();
            let op = match record.id {
                Key::Existing(id) => json!({"type":"update","entity":entity,"id":id,"fields":fields}),
                Key::Draft(_) => {
                    if scope == 0 {
                        roots.push(ops.len());
                    }
                    json!({"type":"insert","entity":entity,"fields":fields})
                }
            };
            ops.push(op);
        }
        for record in deletes {
            if let Key::Existing(id) = record.id {
                ops.push(json!({"type":"delete","entity":record.entity(),"id":id}));
            }
        }
        (ops, if roots.len() == 1 { Some(roots[0]) } else { None })
    }
}
