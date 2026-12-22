//! OzmaCRM combined.ts creates rows from mainField, independently of the domains of loaded rows.
//! staging_changes.ts coalesces joined rows into one operation for each affected record.
use super::*;

impl Record {
    pub(super) fn new(entity: &Value, id: Key) -> Option<Self> {
        Some(Self {
            schema: entity["schema"].as_str()?.into(),
            entity: entity["name"].as_str()?.into(),
            id,
        })
    }

    pub(super) fn entity(&self) -> Value {
        json!({"schema":self.schema,"name":self.entity})
    }
}

#[derive(Hash, PartialEq, Eq)]
enum RowId {
    Main(i64),
    Entry(Option<i64>, Value),
}

// Only identity metadata survives a clean reload. Preserve the source column as well
// as the entity so a different projection cannot inherit a selection or detail.
pub(in crate::workbench::ozma) struct SavedRows {
    main: Value,
    column: Option<(usize, Value)>,
    ids: std::collections::HashMap<RowId, usize>,
}

pub(in crate::workbench::ozma) struct SavedDetail {
    pub(in crate::workbench::ozma) row: usize,
    links: Vec<(usize, Field)>,
}

impl Model {
    // A unique main row can still project a different writable join on return.
    // Inspect the open detail only, independently of the selection and scroll anchors.
    fn linked_fields(&self, row: usize) -> impl Iterator<Item = (usize, &Field)> {
        let main = self.records.get(row).and_then(Option::as_ref);
        self.rows.get(row).into_iter().flatten().enumerate().filter_map(move |(col, cell)| {
            let field = cell.field.as_ref()?;
            (cell.editable && Some(&field.0) != main).then_some((col, field))
        })
    }

    pub(in crate::workbench::ozma) fn save_detail(&self, row: usize) -> SavedDetail {
        let links = self.linked_fields(row).map(|(col, field)| (col, field.clone())).collect();
        SavedDetail { row, links }
    }

    pub(in crate::workbench::ozma) fn map_detail(&self, saved: SavedDetail, remap: &BTreeMap<usize, usize>) -> Option<usize> {
        let row = *remap.get(&saved.row)?;
        let links = saved.links.iter().map(|(col, field)| (*col, field));
        (!self.deleted(row) && self.linked_fields(row).eq(links)).then_some(row)
    }

    fn entry_column(&self) -> Option<(usize, Value)> {
        let index = self.column_attrs.iter().position(|a| a["entry_id"] == true)?;
        Some((index, self.column_info[index]["name"].clone()))
    }

    fn row_id(&self, row: usize, column: Option<usize>) -> Option<RowId> {
        if column.is_none() {
            self.records.get(row)?.as_ref()?;
        }
        self.projected_id(row, column)
    }

    fn entry_value(&self, row: usize, col: usize) -> Option<&Value> {
        self.rows.get(row)?.get(col)?.select_allowed.then(|| self.value(row, col))
    }

    // A read-only subtype can still identify its row for export.
    fn projected_id(&self, row: usize, column: Option<usize>) -> Option<RowId> {
        if row >= self.original_rows {
            return None;
        }
        if let Some(col) = column {
            let value = self.entry_value(row, col)?;
            return (value.is_number() || value.as_str().is_some_and(|v| !v.is_empty())).then(|| RowId::Entry(self.main_id(row), value.clone()));
        }
        self.main_id(row).map(RowId::Main)
    }

    // An unreadable entry might duplicate any other key of the same main record.
    // Collect those groups during the uniqueness scan without reading their entry values.
    fn scan_ids(
        &self,
        col: Option<usize>,
        identify: impl Fn(&Self, usize, Option<usize>) -> Option<RowId>,
        mut visit: impl FnMut(RowId, usize),
    ) -> std::collections::HashSet<Option<i64>> {
        let mut restricted = std::collections::HashSet::new();
        for row in 0..self.original_rows {
            if let Some(id) = identify(self, row, col) {
                visit(id, row);
            } else if col.is_some_and(|c| !self.rows[row][c].select_allowed) {
                restricted.insert(self.main_id(row));
            }
        }
        restricted
    }

    // A join can project a record more than once. Reject ambiguous keys in both
    // responses, even if only one of the duplicate rows was selected.
    pub(in crate::workbench::ozma) fn save_rows(&self, rows: &BTreeSet<usize>) -> SavedRows {
        self.unique_rows(rows.iter().copied(), Self::row_id)
    }

    fn unique_rows(&self, rows: impl Iterator<Item = usize>, identify: impl Fn(&Self, usize, Option<usize>) -> Option<RowId>) -> SavedRows {
        let column = self.entry_column();
        let col = column.as_ref().map(|c| c.0);
        let mut ids: std::collections::HashMap<_, _> = rows.filter_map(|r| Some((identify(self, r, col)?, r))).collect();
        if !ids.is_empty() {
            let restricted = self.scan_ids(col, identify, |id, row| {
                if ids.get(&id).is_some_and(|&r| r != row) {
                    ids.remove(&id);
                }
            });
            if !restricted.is_empty() {
                ids.retain(|_, row| !restricted.contains(&self.main_id(*row)));
            }
        }
        SavedRows { main: self.main.clone(), column, ids }
    }

    // Keep the entry key of a join, including when the query has no main entity.
    // The worker rechecks uniqueness and order against a fresh authorized read.
    pub(in crate::workbench::ozma) fn csv_selection(&self, selected: &indexmap::IndexSet<usize>) -> Option<Value> {
        let keys = self.unique_rows(selected.iter().copied(), Self::projected_id);
        if selected.is_empty() || keys.ids.len() != selected.len() {
            return None;
        }
        let mut rows = Vec::with_capacity(selected.len());
        for &row in selected {
            let id = self.projected_id(row, keys.column.as_ref().map(|column| column.0))?;
            rows.push(match id {
                RowId::Main(main) => json!([main, null]),
                RowId::Entry(main, value) => json!([main, value]),
            });
        }
        Some(json!({"main":keys.main, "entry":keys.column.map(|(_, name)| name), "rows":rows}))
    }

    pub(in crate::workbench::ozma) fn map_rows(&self, saved: &SavedRows) -> BTreeMap<usize, usize> {
        if saved.ids.is_empty() || self.main != saved.main || self.entry_column() != saved.column {
            return BTreeMap::new();
        }
        let column = saved.column.as_ref().map(|c| c.0);
        let mut matches = BTreeMap::new();
        let restricted = self.scan_ids(column, Self::row_id, |id, row| {
            if let Some(&previous) = saved.ids.get(&id) {
                matches.entry(previous).and_modify(|unique| *unique = None).or_insert(Some(row));
            }
        });
        matches.into_iter().filter_map(|(old, row)| {
            let row = row?;
            (!restricted.contains(&self.main_id(row))).then_some((old, row))
        }).collect()
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn restored_selection(&self, old: &Self, selected: &BTreeSet<usize>) -> BTreeSet<usize> {
        self.restored_rows(old, selected).into_values().collect()
    }

    pub(in crate::workbench::ozma) fn restored_rows(&self, old: &Self, selected: &BTreeSet<usize>) -> BTreeMap<usize, usize> {
        self.map_rows(&old.save_rows(selected))
    }

    pub(super) fn record_for(&self, row: &Value) -> Option<Record> {
        if !row["mainSubEntity"].is_null() && row["mainSubEntity"] != self.main {
            return None;
        }
        Record::new(&self.main, Key::Existing(row["mainId"].as_i64()?))
    }

    pub(super) fn prepare_records(&mut self, payload: &Value, restrictions: Option<&Value>) {
        let Some(record) = Record::new(&self.main, Key::Draft(0)) else { return };
        let permission = &payload["permissions"][permission_key(&record.schema, &record.entity)];
        if permission["isFrozen"] != false || self.attrs["soft_disabled"] == true || self.attrs["read_only"] == true {
            return;
        }
        self.delete_allowed = permission["access"]["delete"] == true && self.attrs["disable_delete"] != true && self.attrs["business_mode_disable_delete"] != true;
        if payload["info"]["mainEntity"]["forInsert"] != true || permission["access"]["insert"] != true || permission["isAbstract"] != false || self.attrs["disable_insert"] == true
        {
            return;
        }
        let mut cells = Vec::with_capacity(self.columns.len());
        self.csv_writable.reserve(self.columns.len());
        for (col, info) in self.column_info.iter().enumerate() {
            let attrs = &self.column_attrs[col];
            let main = &info["mainField"];
            let name = main["name"].as_str().unwrap_or("");
            let column = &permission["columnFields"][name];
            let writable = !name.is_empty()
                && main["field"].is_object()
                && column["fieldType"]["type"].is_string()
                && column["access"]["insert"] == true
                && main["field"]["access"]["insert"] != false;
            let kind = column.get("fieldType").unwrap_or(&info["valueType"]);
            let server_default = column.get("defaultValue").or_else(|| main["field"].get("defaultValue"));
            let nullable = column["isNullable"] == true;
            if writable
                && let Some(raw) = attrs.get("default_value").or_else(|| self.attrs.get("default_value"))
                && let Some(value) = default_value(kind, raw, nullable)
            {
                self.defaults.insert(name.to_owned(), value);
            }
            let select_allowed = self.select_allowed(col, kind, &Value::Null, None, restrictions);
            let csv_writable = writable && select_allowed && self.csv_write_allowed(col, column);
            self.csv_writable.push(csv_writable);
            if csv_writable && self.csv_field(col, column) {
                self.csv_columns.push(col);
            }
            cells.push(Cell {
                attrs: Value::Null,
                origin: None,
                fitted_width: 0,
                select_allowed,
                required: writable && !nullable && server_default.is_none(),
                media: None,
                rich: None,
                amount: None,
                card_text: None,
                display: String::new(),
                editable: writable && insert_control_enabled(attrs) && !(self.attrs["type"] == "board" && attrs["read_only"] == true),
                nullable,
                dirty: false,
                field: writable.then(|| Field(record.clone(), name.into())),
                kind: kind.clone(),
                initial: server_default.cloned().unwrap_or(Value::Null),
                pun: None,
            });
        }
        if cells.iter().any(|c| c.field.is_some()) {
            self.template = Some(cells);
        }
    }

    // Prepare only the insert projection on the worker. Never copy the loaded rows
    // or expose edits to the live transaction before the entire file is approved.
    pub(in crate::workbench::ozma) fn csv_template(&self) -> Self {
        let mut template = self.template.clone();
        let mut defaults = BTreeMap::new();
        for (col, cell) in template.iter_mut().flatten().enumerate() {
            if !self.csv_writable[col] {
                cell.field = None;
                cell.editable = false;
                continue;
            }
            // A denied alias can have a different default for the same field.
            // Collect only permitted projections before grouping by field name.
            if let Some(field) = &cell.field
                && let Some(raw) = self.column_attrs[col].get("default_value").or_else(|| self.attrs.get("default_value"))
                && let Some(value) = default_value(&cell.kind, raw, cell.nullable)
            {
                defaults.insert(field.1.clone(), value);
            }
        }
        Self {
            scope: self.scope,
            main: self.main.clone(),
            attrs: self.attrs.clone(),
            form_mode: self.form_mode.clone(),
            columns: self.columns.clone(),
            column_info: self.column_info.clone(),
            column_attrs: self.column_attrs.clone(),
            template,
            csv_columns: self.csv_columns.clone(),
            csv_writable: self.csv_writable.clone(),
            defaults,
            next_key: self.next_key,
            ..Self::default()
        }
    }

    pub(in crate::workbench::ozma) fn csv_row_bytes(&self) -> usize {
        use crate::workbench::ozma::cache::response_bytes;
        self.template.iter().flatten().fold(0usize, |bytes, cell| {
            let default = cell.field.as_ref().and_then(|field| self.defaults.get(&field.1));
            bytes.saturating_add(std::mem::size_of::<Cell>())
                .saturating_add(response_bytes(&cell.kind))
                .saturating_add(response_bytes(&cell.initial))
                .saturating_add(default.map_or(0, response_bytes))
        })
    }

    pub(in crate::workbench::ozma) fn append_csv(&mut self, mut drafts: Self) -> bool {
        if self.dirty() || self.scope != drafts.scope || self.main != drafts.main || self.next_key + drafts.rows.len() != drafts.next_key {
            return false;
        }
        self.next_key = drafts.next_key;
        // append offsets aliases and retains the original row count for drafts.
        drafts.page_token = self.page_token.take();
        self.append(drafts);
        true
    }

    pub fn has_default(&self, col: usize) -> bool {
        self.field_cell(None, col)
            .is_some_and(|cell| !cell.initial.is_null() || cell.field.as_ref().is_some_and(|field| self.defaults.contains_key(&field.1)))
    }

    pub fn incomplete(&self, row: usize) -> bool {
        self.rows[row].iter().enumerate().any(|(col, cell)| cell.required && self.value(row, col).is_null())
    }

    pub fn can_insert(&self) -> bool {
        self.template.is_some()
    }

    pub fn can_delete(&self, row: usize) -> bool {
        self.records.get(row).is_some_and(|record| {
            record.is_some() && (self.is_new(row) || (self.delete_allowed && self.row_attrs[row]["soft_disabled"] != true && self.row_attrs[row]["disable_delete"] != true))
        })
    }

    pub fn main_id(&self, row: usize) -> Option<i64> {
        self.main_ids.get(row).copied().flatten()
    }

    // Layout/Info.fs supplies the inheritance chain of the chosen row. This is the inverse of
    // OzmaCRM values.ts::inheritedFromEntity, without a second request for the reference type.
    pub fn accepts_entity(&self, actual: &Value, expected: &Value) -> bool {
        let (Some(schema), Some(name)) = (actual["schema"].as_str(), actual["name"].as_str()) else {
            return false;
        };
        if !expected["schema"].is_string() || !expected["name"].is_string() {
            return false;
        }
        (expected["schema"] == schema && expected["name"] == name)
            || self
                .parents
                .get(&permission_key(schema, name))
                .is_some_and(|parents| parents.iter().any(|p| p["name"] == expected["name"] && p["schema"] == expected["schema"]))
    }

    pub fn selection_id(&self, row: usize, entity: &Value) -> Option<i64> {
        let record = self.selections.get(row)?.as_ref()?;
        match record.id {
            Key::Existing(id) if self.accepts_entity(&record.entity(), entity) => Some(id),
            _ => None,
        }
    }

    pub fn is_new(&self, row: usize) -> bool {
        row >= self.original_rows && row < self.rows.len()
    }

    pub fn deleted(&self, row: usize) -> bool {
        self.records.get(row).and_then(Option::as_ref).is_some_and(|record| self.removed.contains(record))
    }

    // UserViewCommon.vue::selectedRowIds prefers entry_id, even when there is a main entity.
    // Only a clicked selection action needs this list. A render must not walk the selection.
    pub(in crate::workbench::ozma) fn selected_ids(&self, rows: &indexmap::IndexSet<usize>) -> Result<Option<Vec<Value>>, &'static str> {
        let entry_id = self.column_attrs.iter().position(|a| a["entry_id"] == true);
        if entry_id.is_none() && !self.main.is_object() {
            return Ok(None);
        }
        let mut ids = Vec::with_capacity(rows.len());
        for row in rows.iter().copied().filter(|&row| row < self.rows.len() && !self.deleted(row)) {
            if let Some(col) = entry_id {
                // Sending only the readable subset would change the scope of the action.
                let value = self.entry_value(row, col).ok_or("A selected row has a restricted ID. Change the selection and try again.")?;
                ids.push(value.clone());
            } else if let Some(id) = self.main_id(row) {
                ids.push(Value::from(id));
            }
        }
        Ok(Some(ids))
    }

    // Only an authorized mainField has a binding in the insert template.
    pub(in crate::workbench::ozma) fn board_default(&self, col: usize, raw: &Value) -> Result<(String, Value), String> {
        let cell = self.field_cell(None, col).ok_or("This view does not allow inserts.")?;
        let attrs = &self.column_attrs[col];
        let field = cell
            .field
            .as_ref()
            .filter(|_| insert_control_enabled(attrs) && (attrs["board_group"] == true || attrs["board_order"] == true))
            .ok_or_else(|| format!("{} does not allow inserts.", self.columns[col]))?;
        let value = default_value(&cell.kind, raw, cell.nullable).ok_or_else(|| format!("Invalid board value for {}.", self.columns[col]))?;
        Ok((field.1.clone(), value))
    }

    pub fn insert(&mut self, preselect: &Value, values: Vec<(usize, Value)>) -> Result<usize, String> {
        let mut cells = self.template.clone().ok_or("This view does not allow inserts.")?;
        let record = Record::new(&self.main, Key::Draft(self.next_key)).ok_or("Missing main entity.")?;
        let row = self.rows.len();
        for (col, cell) in cells.iter_mut().enumerate() {
            if let Some(field) = cell.field.as_mut() {
                field.0 = record.clone();
                self.aliases.entry(field.clone()).or_default().push((row, col));
                if let Some(value) = preselect
                    .get(&field.1)
                    .and_then(|raw| default_value(&cell.kind, raw, cell.nullable))
                    .or_else(|| self.defaults.get(&field.1).cloned())
                {
                    self.changes.insert(field.clone(), value);
                    cell.dirty = true;
                }
            }
        }
        self.next_key += 1;
        self.rows.push(cells);
        self.row_attrs.push(Value::Null);
        self.row_actions.push(Vec::new());
        self.records.push(Some(record));
        for col in 0..self.columns.len() {
            self.reindex_cell(row, col);
            self.format_cell(row, col);
        }
        if let Err(error) = self.patch(values.into_iter().map(|(col, v)| (row, col, v)).collect()) {
            self.remove_draft(row);
            return Err(error);
        }
        self.board.take();
        Ok(row)
    }

    // Removing a draft never creates a delete operation or changes another draft's identity.
    fn remove_draft(&mut self, row: usize) {
        for cell in self.rows.remove(row) {
            if let Some(field) = cell.field {
                self.aliases.remove(&field);
                self.changes.remove(&field);
                self.labels.remove(&field);
            }
        }
        if let Some(index) = &mut self.directory {
            if row == self.rows.len() {
                index.discard(row);
            } else {
                index.remap(|r| (r != row).then(|| if r > row { r - 1 } else { r }));
            }
        }
        // Discard pops drafts from the end. No surviving alias needs to move.
        if row == self.rows.len() {
            drop(self.names.split_off(&(row, 0)));
        } else {
            for locations in self.aliases.values_mut() {
                for (index, _) in locations {
                    if *index > row {
                        *index -= 1;
                    }
                }
            }
        }
        if row < self.rows.len() && !self.names.is_empty() {
            self.names = std::mem::take(&mut self.names)
                .into_iter()
                .filter(|((r, _), _)| *r != row)
                .map(|((r, c), labels)| ((if r > row { r - 1 } else { r }, c), labels))
                .collect();
        }
        self.row_attrs.remove(row);
        self.row_actions.remove(row);
        self.records.remove(row);
        self.board.take();
    }

    pub fn delete(&mut self, row: usize) -> Result<(), String> {
        if !self.can_delete(row) {
            return Err("This record cannot be deleted.".into());
        }
        if self.is_new(row) {
            self.remove_draft(row);
        } else if let Some(record) = &self.records[row] {
            self.removed.insert(record.clone());
            self.board.take();
        }
        Ok(())
    }

    pub fn restore(&mut self, row: usize) {
        if let Some(Some(record)) = self.records.get(row) {
            self.removed.remove(record);
            self.board.take();
        }
    }

    // App.vue collects the pending fields into one confirmation just before submission.
    pub fn save_confirms(&self) -> Vec<&Value> {
        let mut confirms = Vec::new();
        for field in self.changes.keys().filter(|f| !self.removed.contains(&f.0)) {
            for &(row, col) in &self.aliases[field] {
                let attr = self.attr(row, col, "save_confirm");
                if (attr == true || attr.is_object()) && !confirms.contains(&attr) {
                    confirms.push(attr);
                }
            }
        }
        confirms
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.blank {
            return Ok(());
        }
        for row in self.original_rows..self.rows.len() {
            for (col, cell) in self.rows[row].iter().enumerate() {
                if cell.required && self.value(row, col).is_null() {
                    let name = &self.columns[col];
                    return Err(if self.rows.len() == 1 { format!("{name} is required.") } else { format!("Row {}: {name} is required.", row + 1) });
                }
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn operations(&self) -> Vec<Value> {
        Model::operations_for([self]).0
    }

    pub fn dirty(&self) -> bool {
        !self.blank && (self.rows.len() > self.original_rows || !self.changes.is_empty() || !self.removed.is_empty())
    }

    pub fn discard(&mut self) {
        self.blank = false;
        self.removed.clear();
        self.labels.clear();
        while self.rows.len() > self.original_rows {
            self.remove_draft(self.rows.len() - 1);
        }
        for field in std::mem::take(&mut self.changes).into_keys() {
            self.refresh(&field);
        }
        self.board.take();
    }

    pub fn field_cell(&self, row: Option<usize>, col: usize) -> Option<&Cell> {
        match row {
            Some(row) => self.rows.get(row)?.get(col),
            None => self.template.as_ref()?.get(col),
        }
    }

    pub fn reference_source(&self, row: Option<usize>, col: usize) -> Option<Value> {
        let cell = self.field_cell(row, col)?;
        let Field(record, name) = cell.field.as_ref()?;
        if cell.kind["type"] == "array" {
            return Some(json!({"entity":cell.kind["subtype"]["entity"]}));
        }
        let mut source = json!({"entity":record.entity(),"field":name});
        if let Key::Existing(id) = record.id {
            source["rowId"] = id.into();
        }
        Some(source)
    }
}

fn insert_control_enabled(attrs: &Value) -> bool {
    attrs["soft_disabled"] != true
        && !matches!(attrs["control"].as_str(), Some("buttons" | "static_image" | "static_text" | "user_view" | "barcode" | "qrcode"))
}

fn default_value(kind: &Value, raw: &Value, nullable: bool) -> Option<Value> {
    if raw.is_null() {
        nullable.then_some(Value::Null)
    } else if kind["type"] == "json" {
        Some(raw.clone())
    } else {
        parse_value(kind, &display(raw)).ok()
    }
}

#[cfg(test)]
pub(in crate::workbench::ozma) mod tests {
    use super::*;
    pub(in crate::workbench::ozma) fn writable() -> Value {
        let title = json!({"fieldType":{"type":"string"},"access":{"insert":true,"update":true},"isNullable":false});
        let stage = json!({"fieldType":{"type":"enum","values":["new","done"]},"access":{"insert":true},"isImmutable":true,"isNullable":false});
        let entity = json!({"schema":"crm","name":"deals"});
        json!({
            "info":{"mainEntity":{"entity":entity,"forInsert":true},
                "columns":[{"name":"caption","mainField":{"name":"title","field":title}},
                    {"name":"stage","mainField":{"name":"stage","field":stage}},{"name":"computed"}],
                "domains":{"1":{"caption":{"ref":{"entity":entity,"name":"title"},"field":title,"idColumn":1}}}
            },
            "permissions":{"crm.deals":{"access":{"insert":true,"delete":true},"isFrozen":false,"isAbstract":false,"columnFields":{"title":title,"stage":stage}}},
            "result":{"attributes":{"type":"table"},"columnAttributes":[{},{"visible":false,"default_value":"new"},{}],"rows":[]}
        })
    }

    #[test]
    fn empty_view_inserts_by_field_name_with_hidden_defaults_and_no_local_id() {
        let mut model = Model::parse(&writable()).unwrap();
        let row = model.insert(&Value::Null, vec![]).unwrap();
        assert!(model.validate().is_err());
        assert!(model.edit(row, 2, Some("not allowed")).is_err());
        model.edit(row, 0, Some("Ada")).unwrap();
        let next = model.insert(&json!({"stage":"done"}), vec![(0, json!("Grace"))]).unwrap();
        model.validate().unwrap();
        assert_eq!(
            model.operations(),
            vec![
                json!({"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"Ada","stage":"new"}}),
                json!({"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"Grace","stage":"done"}})
            ]
        );
        model.delete(row).unwrap();
        model.edit(next - 1, 0, Some("G")).unwrap();
        assert_eq!(model.operations()[0]["fields"]["title"], "G");
        model.delete(0).unwrap();
        assert!(!model.dirty());
        assert!(model.operations().is_empty());
    }

    #[test]
    fn disabled_controls_retain_authorized_defaults_without_becoming_editable() {
        for (layout, guard) in [("table", "soft_disabled"), ("board", "read_only")] {
            let mut data = writable();
            data["result"]["attributes"]["type"] = layout.into();
            data["result"]["columnAttributes"][1][guard] = true.into();
            let mut model = Model::parse(&data).unwrap();
            let row = model.insert(&json!({"stage":"done"}), vec![(0, json!("A"))]).unwrap();
            assert!(model.edit(row, 1, Some("new")).is_err());
            assert_eq!(model.operations()[0]["fields"]["stage"], "done");
            data["permissions"]["crm.deals"]["columnFields"]["stage"]["access"]["insert"] = false.into();
            let mut model = Model::parse(&data).unwrap();
            model.insert(&json!({"stage":"done"}), vec![(0, json!("A"))]).unwrap();
            assert_eq!(model.operations()[0]["fields"], json!({"title":"A"}));
        }
    }

    #[test]
    fn selecting_a_subtype_requires_the_expected_ancestor() {
        let mut data = writable();
        data["result"]["rows"] = json!([{"mainId":7,"values":[{},{},{}]}]);
        let party = json!({"schema":"crm","name":"party"});
        data["permissions"]["crm.deals"]["parents"] = json!([party]);
        let model = Model::parse(&data).unwrap();
        assert_eq!(model.selection_id(0, &party), Some(7));
        assert_eq!(model.selection_id(0, &json!({"schema":"other","name":"party"})), None);

        data["info"]["domains"]["1"]["computed"] = json!({"ref":{"entity":party,"name":"id"},"idColumn":2});
        data["result"]["columnAttributes"][2]["selectable"] = true.into();
        data["result"]["rows"] = json!([{"mainId":7,"domainId":1,"entityIds":{"2":{"id":19,"subEntity":{"schema":"crm","name":"employee"}}},"values":[{},{},{"value":19}]}]);
        data["permissions"]["crm.employee"] = json!({"parents":[party],"isFrozen":false,"columnFields":{}});
        let model = Model::parse(&data).unwrap();
        assert_eq!(model.selection_id(0, &party), Some(19));
        assert!(!model.rows[0][2].editable);
    }

    #[test]
    fn distinct_dotted_entities_never_share_insert_update_or_delete_rights() {
        let mut data = writable();
        let entity = json!({"schema":"crm.eu","name":"deals"});
        data["info"]["mainEntity"]["entity"] = entity.clone();
        data["info"]["domains"]["1"]["caption"]["ref"]["entity"] = entity;
        data["result"]["rows"] = json!([{"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[{"value":"A"},{},{}]}]);
        data["permissions"]["crm.eu%2Edeals"] = data["permissions"]["crm.deals"].clone();
        data["permissions"]["crm.eu.deals"] = data["permissions"]["crm.deals"].clone();
        let denied = Model::parse(&data).unwrap();
        assert!(!denied.can_insert() && !denied.can_delete(0) && !denied.rows[0][0].editable);
        data["permissions"]["crm%2Eeu.deals"] = data["permissions"]["crm.deals"].clone();
        let allowed = Model::parse(&data).unwrap();
        assert!(allowed.can_insert() && allowed.can_delete(0) && allowed.rows[0][0].editable);
    }

    #[test]
    fn joined_rows_share_one_pending_delete_and_undo_restores_edits() {
        let mut data = writable();
        let row = json!({"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[{"value":"old"},{"value":"new"},{"value":999}]});
        data["result"]["rows"] = json!([row, row, row]);
        data["result"]["rows"][2]["mainSubEntity"] = json!({"schema":"crm","name":"retail"});
        let mut model = Model::parse(&data).unwrap();
        assert!(model.delete(2).is_err());
        model.edit(0, 0, Some("edited")).unwrap();
        model.delete(1).unwrap();
        assert!(model.deleted(0));
        assert_eq!(model.operations(), vec![json!({"type":"delete","entity":{"schema":"crm","name":"deals"},"id":7})]);
        model.restore(0);
        assert!(!model.deleted(1));
        assert_eq!(model.operations()[0]["fields"]["title"], "edited");
        model.discard();
        assert_eq!(model.rows[0][0].display, "old");
        assert!(!model.dirty());
    }

    #[test]
    fn missing_rights_or_disabled_views_do_not_allow_mutations() {
        for (path, v) in [
            ("/permissions", json!({})),
            ("/permissions/crm.deals/isFrozen", json!(true)),
            ("/result/attributes", json!({"soft_disabled":true})),
            ("/permissions/crm.deals/access", json!({"insert":false,"delete":false})),
        ] {
            let mut data = writable();
            data["result"]["rows"] = json!([{"mainId":5,"values":[{}, {}, {}]}]);
            *data.pointer_mut(path).unwrap() = v;
            let mut model = Model::parse(&data).unwrap();
            assert!(model.insert(&Value::Null, vec![]).is_err());
            assert!(model.delete(0).is_err());
            assert!(!model.dirty());
        }
    }
}
