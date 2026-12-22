//! OzmaCRM's user_views/combined.ts binds updates to domain fields, not displayed column names.
use super::cache;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

mod format;
mod group;
mod patch;
mod region;
mod values;
pub(super) use region::Region;
pub(super) use values::{interval_text, parse_value};
pub(super) use format::{CalendarFormat, calendar_value, mapping, markdown, number, preview, table_preview};
pub(super) mod records;
pub(super) mod references;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Key {
    Existing(i64),
    Draft(usize),
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Record {
    schema: String,
    entity: String,
    id: Key,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Field(Record, String);

// Choosing the current ID can retain a display name on a clean page.
// Keep its cost with the same field map used by edits, joins and discard.
#[derive(Default)]
struct FieldLabels {
    entries: BTreeMap<Field, String>,
    bytes: usize,
}

impl FieldLabels {
    fn weight(field: &Field, label: &str) -> usize {
        size_of::<(Field, String)>() + 64 + field.0.schema.len() + field.0.entity.len() + field.1.len() + label.len()
    }

    fn get(&self, field: &Field) -> Option<&String> {
        self.entries.get(field)
    }

    fn insert(&mut self, field: Field, label: String) {
        let bytes = Self::weight(&field, &label);
        let len = label.len();
        if let Some(old) = self.entries.insert(field, label) {
            cache::adjust(&mut self.bytes, old.len(), len);
        } else {
            self.bytes = self.bytes.saturating_add(bytes);
        }
    }

    fn remove(&mut self, field: &Field) {
        if let Some(old) = self.entries.remove(field) {
            cache::adjust(&mut self.bytes, Self::weight(field, &old), 0);
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
}

#[derive(Clone)]
pub struct Cell {
    pub attrs: Value,
    pub origin: Option<i64>,
    pub required: bool,
    pub(super) fitted_width: u16,
    pub(in crate::workbench::ozma) select_allowed: bool,
    pub media: Option<super::media::Media>,
    pub(super) rich: Option<std::sync::Arc<super::preview::Preview>>,
    pub display: String,
    pub amount: Option<String>,
    card_text: Option<Box<str>>,
    pub editable: bool,
    pub nullable: bool,
    pub dirty: bool,
    field: Option<Field>,
    pub kind: Value,
    initial: Value,
    pun: Option<String>,
}

impl Cell {
    // An update can be projected by many columns and many joined rows.
    pub(super) fn binding(&self) -> Option<impl Ord + '_> {
        self.field.as_ref()
    }

    pub fn card_text(&self) -> &str {
        self.card_text.as_deref().unwrap_or(&self.display)
    }

    pub fn hint(&self) -> String {
        match self.kind["type"].as_str() {
            Some("reference") => "Record ID".to_owned(),
            Some("enum") => self.kind["values"].to_string(),
            Some(kind) => kind.to_owned(),
            None => String::new(),
        }
    }
}

#[derive(Clone)]
pub struct Action {
    pub scope: usize,
    pub caption: String,
    pub schema: String,
    pub name: String,
    pub args: Value,
    pub confirm: Option<String>,
}

#[derive(Default)]
pub struct Model {
    pub scope: usize,
    pub(super) page_token: Option<String>,
    // Retained data and row charges. snapshot_bytes adds the live lookup directory.
    pub(super) cache_bytes: usize,
    pub(super) cache_rows: Vec<usize>,
    // A nested creation form displays its defaults without submitting an untouched row.
    pub blank: bool,
    pub(super) frame_markup: super::markup::Cache,
    pub(super) form_mode: Option<Box<str>>,
    pub(super) arguments: Option<Box<super::arguments::Arguments>>,
    pub(super) user_strings: Value,
    locale: Option<Box<str>>,
    pub attrs: Value,
    pub(super) export_to_csv: bool,
    pub column_attrs: Vec<Value>,
    pub column_info: Vec<Value>,
    pub row_attrs: Vec<Value>,
    pub board: OnceLock<Result<super::board::Board, &'static str>>,

    // The main entity owns inserts/deletes. Individual update bindings may belong to joins.
    pub(super) main: Value,
    pub(super) username: Option<String>,
    pub(super) board_labels: BTreeMap<i64, String>,
    names: BTreeMap<(usize, usize), BTreeMap<i64, String>>,
    directory: Option<Box<references::Directory>>,
    denied_references: BTreeSet<usize>,
    template: Option<Vec<Cell>>,
    pub(super) csv_columns: Vec<usize>,
    csv_writable: Vec<bool>,
    records: Vec<Option<Record>>,
    main_ids: Vec<Option<i64>>,
    selections: Vec<Option<Record>>,
    parents: BTreeMap<String, Vec<Value>>,
    delete_allowed: bool,
    removed: BTreeSet<Record>,
    original_rows: usize,
    next_key: usize,
    defaults: BTreeMap<String, Value>,
    labels: FieldLabels,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    pub(super) panel: super::buttons::Panel,
    pub(super) row_actions: Vec<Vec<super::buttons::RowButton>>,
    pub(super) has_row_links: bool,
    /// Some row can be opened as a record.
    pub(super) has_open_rows: bool,
    aliases: BTreeMap<Field, Vec<(usize, usize)>>,
    changes: BTreeMap<Field, Value>,
}

// The translation dictionary is cumulative across pages. Return only the
// storage removed and inserted, without walking unrelated schemas or messages.
pub(super) fn merge_user_strings(target: &mut Value, incoming: Value) -> (usize, usize) {
    let Value::Object(groups) = incoming else { return (0, 0) };
    let (mut removed, mut added) = (0, 0);
    if !target.is_object() {
        *target = json!({});
        added += cache::member_bytes("userStrings");
    }
    for (schema, messages) in groups {
        let Value::Object(messages) = messages else { continue };
        let group = &mut target[&schema];
        if !group.is_object() {
            *group = json!({});
            added += cache::member_bytes(&schema);
        }
        for (key, text) in messages {
            let Value::String(text) = text else { continue };
            if let Some(previous) = group[&key].as_str() {
                removed += previous.len() * 2;
            } else {
                added += cache::member_bytes(&key);
            }
            added += text.len() * 2;
            group[&key] = Value::String(text);
        }
    }
    (removed, added)
}

pub(super) fn user_label<'a>(strings: &'a Value, value: &'a Value) -> Option<&'a str> {
    if let (Some(schema), Some(message)) = (value["schema"].as_str(), value["message"].as_str())
        && let Some(text) = strings[schema][message].as_str()
    {
        return Some(text);
    }
    label(value)
}

pub(super) fn label(value: &Value) -> Option<&str> {
    if let Some(text) = value.as_str() {
        return Some(text);
    }
    let fields = value.as_object()?;
    // OzmaCRM state/translations.ts::$ustOrEmpty. Embedded links can carry raw UserStrings.
    if fields.contains_key("schema") {
        return value["message"].as_str();
    }
    let variants = fields.get("strings").unwrap_or(value).as_object()?;
    let locale = &exthost::language_packs::nls().language;
    let lookup = |key: &str| variants.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))?.1.as_str();
    lookup(locale)
        .or_else(|| lookup(locale.split_once(['-', '_'])?.0))
        .or_else(|| value["default"].as_str())
        .or_else(|| variants.get("en")?.as_str())
        .or_else(|| variants.values().find_map(Value::as_str))
}

// form_modes.ts::currentFormMode uses the declared default for absent or null arguments.
fn form_mode<'a>(attrs: &Value, info: &'a Value, args: &'a Value) -> Option<&'a str> {
    if attrs["type"] != "form" {
        return None;
    }
    let name = attrs["form_mode_argument"].as_str()?;
    let argument = info["arguments"].as_array()?.iter().find(|a| a["name"] == name)?;
    if !matches!(argument["argType"]["type"].as_str(), Some("enum" | "string")) {
        return None;
    }
    args.get(name).filter(|v| !v.is_null()).unwrap_or(&argument["defaultValue"]).as_str()
}

pub(super) fn display(value: &Value) -> String {
    match value {
        Value::Null => "NULL".into(),
        Value::String(s) => s.clone(),
        _ => value.to_string(),
    }
}

pub(super) fn confirm_text<'a>(attr: &'a Value, key: &str) -> Option<&'a str> {
    let (_, value) = attr.as_object()?.iter().find(|(name, _)| name.eq_ignore_ascii_case(key))?;
    label(value).filter(|s| !s.is_empty())
}

pub(super) fn action(value: &Value) -> Option<Action> {
    if value["visible"] == false || value["disabled"] == true || value["soft_disabled"] == true {
        return None;
    }
    let schema = value["action"]["schema"].as_str()?;
    let name = value["action"]["name"].as_str()?;
    let args = match value.get("args") {
        None => json!({}),
        Some(args) if args.is_object() => args.clone(),
        _ => return None,
    };
    let confirm = &value["confirm"];
    Some(Action {
        scope: 0,
        caption: label(&value["caption"]).or_else(|| label(&value["name"])).unwrap_or(name).into(),
        schema: schema.into(),
        name: name.into(),
        args,
        confirm: confirm_text(confirm, "message")
            .or_else(|| confirm_text(confirm, "title"))
            .or_else(|| confirm.as_str())
            .or_else(|| (confirm == true || confirm.is_object()).then_some("Run this action?"))
            .map(str::to_owned),
    })
}

// Keep the two name components distinct, including identifiers containing dots or percent signs.
fn permission_key(schema: &str, name: &str) -> String {
    let escape = |part: &str| part.replace('%', "%25").replace('.', "%2E");
    format!("{}.{}", escape(schema), escape(name))
}

// Missing select metadata is common for computed and read-only values. Only explicit
// denials restrict reads, independently of the update binding. Avoid building permission
// keys for each cell when this page has no entity or column denials.
fn select_restrictions(permissions: &Value) -> Option<&Value> {
    permissions.as_object()?.values().any(|entity| {
        entity["access"]["select"] == false
            || entity["columnFields"].as_object().is_some_and(|fields| fields.values().any(|f| f["access"]["select"] == false))
    }).then_some(permissions)
}

fn origin<'a>(domain: &'a Value, ids: &'a Value) -> Option<(&'a Value, i64)> {
    let target = match &domain["idColumn"] {
        Value::Number(n) => ids.get(n.to_string())?,
        Value::String(key) => ids.get(key)?,
        _ => return None,
    };
    let entity = target.get("subEntity").filter(|v| !v.is_null()).unwrap_or(&domain["ref"]["entity"]);
    Some((entity, target["id"].as_i64()?))
}

fn binding<'a>(domain: &Value, origin: Option<(&Value, i64)>, permissions: &'a Value) -> Option<(Field, &'a Value)> {
    if !domain["field"].is_object() || domain["field"]["isImmutable"] == true || domain["field"]["access"]["update"] == false {
        return None;
    }
    let (entity, id) = origin?;
    let reference = &domain["ref"];
    let schema = entity["schema"].as_str()?;
    let name = entity["name"].as_str()?;
    let field = reference["name"].as_str()?;
    let permission = &permissions[permission_key(schema, name)];
    let column = &permission["columnFields"][field];
    if permission["isFrozen"] != false || column["access"]["update"] != true || column["isImmutable"] == true || !column["fieldType"]["type"].is_string() {
        return None;
    }
    let record = Record {
        schema: schema.into(),
        entity: name.into(),
        id: Key::Existing(id),
    };
    Some((Field(record, field.into()), column))
}

// values.ts::valueFromRaw only accepts grouping when the view opted in and every group is valid.
fn ungroup(input: &str) -> Option<String> {
    let raw = input.trim();
    let unsigned = raw.strip_prefix(['+', '-']).unwrap_or(raw);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let spaces = [' ', '\u{00a0}', '\u{2009}', '\u{202f}'];
    let mut parts = whole.split(spaces);
    let first = parts.next()?;
    if !(1..=3).contains(&first.len()) || !first.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if !whole.contains(spaces) || !parts.all(|part| part.len() == 3 && part.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    Some(raw.trim_end_matches('.').replace(spaces, ""))
}

// FormField.vue merges attributes. Table.vue::valueIsReadOnly tests every level.
fn soft_disabled(form: bool, attrs: [&Value; 4]) -> bool {
    if form {
        attrs.into_iter().find_map(|a| a.get("soft_disabled")).is_some_and(|v| v == true)
    } else {
        attrs.into_iter().any(|a| a["soft_disabled"] == true)
    }
}

pub(super) fn table_column_visible(column: &Value, view: &Value) -> bool {
    column.get("visible").or_else(|| view.get("visible")).is_none_or(|v| crate::contextkey::truthy(Some(v)))
}

impl Model {
    /// The `language` setting of the instance, which `driver.js` adds, else the region of the OS.
    pub(super) fn locale(&self) -> &str {
        self.locale.as_deref().unwrap_or_else(|| crate::nls::os_region())
    }

    // A label embedded in cell JSON must not replace the value used for edits or navigation.
    pub(super) fn user_label<'a>(&'a self, value: &'a Value) -> Option<&'a str> {
        user_label(&self.user_strings, value)
    }

    #[cfg(test)]
    pub fn parse(payload: &Value) -> Result<Self, String> {
        Self::parse_with_args(payload, &Value::Null)
    }

    #[cfg(test)]
    pub fn parse_with_args(payload: &Value, args: &Value) -> Result<Self, String> {
        Self::parse_page(payload, args, None)
    }

    /// `filters` are those of a root page. A related view and a picker have none.
    pub fn parse_page(payload: &Value, args: &Value, filters: Option<&[super::arguments::Filter]>) -> Result<Self, String> {
        let info = &payload["info"];
        let result = &payload["result"];
        let source_attrs = &result["attributes"];
        let mode = form_mode(source_attrs, info, args);
        let attributes = |raw: &Value| {
            let mut attrs = raw.clone();
            if let Some(overrides) = mode.and_then(|m| raw["form_mode_overrides"][m].as_object())
                && let Some(attrs) = attrs.as_object_mut()
            {
                attrs.extend(overrides.clone());
            }
            attrs
        };
        let columns = info["columns"].as_array().ok_or("Missing UserView columns.")?;
        let rows = result["rows"].as_array().ok_or("Missing UserView rows.")?;
        let column_attrs: Vec<_> = (0..columns.len()).map(|i| attributes(&result["columnAttributes"][i])).collect();
        let mut model = Self {
            scope: 0,
            page_token: None,
            cache_bytes: usize::MAX,
            cache_rows: Vec::new(),
            blank: false,
            frame_markup: BTreeMap::new(),
            form_mode: mode.map(Into::into),
            arguments: match filters {
                Some(filters) => super::arguments::Arguments::root(info, result, args, filters),
                None => super::arguments::Arguments::parse(info, result, args),
            },
            user_strings: payload["userStrings"].clone(),
            locale: info["locale"].as_str().map(Into::into),
            attrs: attributes(source_attrs),
            export_to_csv: source_attrs["export_to_csv"] == true,
            column_info: columns.clone(),
            row_attrs: rows.iter().map(|row| row["attributes"].clone()).collect(),
            main: info["mainEntity"]["entity"].clone(),
            original_rows: rows.len(),
            names: BTreeMap::new(),
            directory: None,
            denied_references: BTreeSet::new(),
            username: None,
            board_labels: BTreeMap::new(),
            next_key: 0,
            records: Vec::with_capacity(rows.len()),
            main_ids: Vec::with_capacity(rows.len()),
            selections: Vec::with_capacity(rows.len()),
            parents: payload["permissions"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(key, info)| Some((key.clone(), info["parents"].as_array()?.clone())))
                .collect(),
            delete_allowed: false,
            template: None,
            csv_columns: Vec::new(),
            csv_writable: Vec::new(),
            removed: BTreeSet::new(),
            defaults: BTreeMap::new(),
            board: OnceLock::new(),

            labels: FieldLabels::default(),
            columns: columns
                .iter()
                .enumerate()
                .map(|(i, col)| label(&column_attrs[i]["caption"]).or_else(|| col["name"].as_str()).unwrap_or_default().into())
                .collect(),
            column_attrs,
            rows: Vec::with_capacity(rows.len()),
            panel: Default::default(),
            row_actions: Vec::with_capacity(rows.len()),
            has_row_links: false,
            has_open_rows: rows.iter().any(|row| row["attributes"]["soft_disabled"] != true),
            aliases: BTreeMap::new(),
            changes: BTreeMap::new(),
        };
        model.panel = super::buttons::Panel::project(&model);
        let attrs = &model.attrs;
        let form = attrs["type"] == "form";
        let board = attrs["type"] == "board";
        let table = super::Layout::from_attrs(attrs) == super::Layout::Table;

        let restrictions = select_restrictions(&payload["permissions"]);
        // An empty board still has a domain for each configured lane. A delta
        // must also prove it has the same rights as the labels it would inherit.
        for (col, info) in model.column_info.iter().enumerate() {
            let kind = info["mainField"]["field"].get("fieldType").unwrap_or(&info["valueType"]);
            let target = if kind["type"] == "array" { &kind["subtype"] } else { kind };
            if target["type"] == "reference" && !model.select_allowed(col, kind, &Value::Null, None, restrictions) {
                model.denied_references.insert(col);
            }
        }
        model.prepare_records(payload, restrictions);
        for (row_index, row) in rows.iter().enumerate() {
            model.records.push(model.record_for(row));
            let main_id = row["mainId"].as_i64();
            model.main_ids.push(main_id);
            let mut selection = main_id.and_then(|id| Record::new(&model.main, Key::Existing(id)));
            let mut actions = Vec::new();

            let row_attrs = &row["attributes"];
            let disabled = table && (model.attrs["soft_disabled"] == true || row_attrs["soft_disabled"] == true);
            if !disabled && (!board || !model.board_row_disabled(row_index)) {
                super::buttons::append_row_buttons(&mut actions, None, &row_attrs["buttons"]);
            }
            let domain = row["domainId"].as_i64().and_then(|id| info["domains"].get(id.to_string()));
            let mut cells = Vec::with_capacity(columns.len());
            for (i, col) in columns.iter().enumerate() {
                let attr = &model.column_attrs[i];
                let attrs = &model.attrs;
                let value = row["values"].get(i).ok_or("Missing UserView cell.")?;
                let cell_attrs = &value["attributes"];
                let inherited = |name: &str| [cell_attrs, attr, row_attrs, attrs].into_iter().find_map(|a| a.get(name));
                let disabled = soft_disabled(form, [cell_attrs, attr, row_attrs, attrs]);
                let control = inherited("control").filter(|v| v.is_string()).or_else(|| inherited("column_type")).unwrap_or(&Value::Null);
                let is_buttons = control == "buttons";
                if !disabled && cell_attrs.get("buttons").is_some() && (!table || model.column_visible(i)) {
                    super::buttons::append_row_buttons(&mut actions, Some(i), &cell_attrs["buttons"]);
                }
                if !disabled && !model.has_row_links && inherited("row_link").is_some_and(super::table::row_link_enabled) {
                    model.has_row_links = true;
                }
                let source = domain.and_then(|d| d.get(col["name"].as_str()?)).unwrap_or(&Value::Null);
                let origin = origin(source, &row["entityIds"]);
                if let Some((entity, id)) = origin
                    && inherited("selectable").is_some_and(|v| v == true)
                {
                    selection = Record::new(entity, Key::Existing(id));
                }
                let bound = binding(source, origin, &payload["permissions"]);
                let (field, column) = match bound {
                    Some((field, column)) => {
                        model.aliases.entry(field.clone()).or_default().push((row_index, cells.len()));
                        (Some(field), column)
                    }
                    None => (None, source.get("field").unwrap_or(&col["mainField"]["field"])),
                };
                let kind = column.get("fieldType").unwrap_or(&col["valueType"]);
                let initial = value["value"].clone();
                let select_allowed = model.select_allowed(i, kind, source, origin, restrictions);
                if select_allowed && !is_buttons && kind["type"] == "array" && kind["subtype"]["type"] == "reference"
                    && let (Some(ids), Some(puns)) = (initial.as_array(), value["pun"].as_array())
                {
                    // Keep tag labels paired with the original IDs. A comma may belong to a name.
                    for (id, label) in ids.iter().zip(puns).filter_map(|(id, pun)| Some((id.as_i64()?, pun.as_str()?))) {
                        model.names.entry((row_index, i)).or_default().insert(id, label.to_owned());
                    }
                }
                let pun = if is_buttons {
                    Some(String::new())
                } else {
                    value.get("pun").filter(|v| !v.is_null()).map(|pun| {
                        if pun.is_array() { crate::contextkey::js_string(Some(pun)) } else { display(pun) }
                    })
                };
                let mut kind = kind.clone();
                // A joined ID can point to a different entity (or subtype) than the view's main row.
                if control == "qrcode"
                    && source["ref"]["name"] == "id"
                    && let Some((entity, _)) = origin
                    && (kind.is_object() || kind.is_null())
                {
                    kind["entity"] = entity.clone();
                }
                cells.push(Cell {
                    attrs: cell_attrs.clone(),
                    origin: origin.map(|(_, id)| id),
                    display: String::new(),
                    required: false,
                    fitted_width: 0,
                    select_allowed,
                    media: None,
                    rich: None,
                    amount: None,
                    card_text: None,
                    editable: field.is_some()
                        && !disabled
                        && !matches!(control.as_str(), Some("buttons" | "static_image" | "static_text" | "user_view" | "barcode" | "qrcode"))
                        && attrs["read_only"] != true
                        && !(board && inherited("read_only").is_some_and(|value| value == true)),
                    nullable: column["isNullable"] == true,
                    dirty: false,
                    field,
                    kind,
                    initial,
                    pun,
                });
            }
            model.selections.push(selection);
            model.rows.push(cells);
            for col in 0..model.columns.len() {
                model.format_cell(row_index, col);
            }
            model.row_actions.push(actions);
        }
        Ok(model)
    }

    pub(super) fn accepts_more(&self, page: &Self) -> bool {
        self.scope == page.scope
            && self.original_rows == self.rows.len()
            && !self.dirty()
            && self.main == page.main
            && self.attrs == page.attrs
            && self.form_mode == page.form_mode
            && match (&self.arguments, &page.arguments) {
                (Some(current), Some(next)) => current.compatible(next),
                (None, None) => true,
                _ => false,
            }
            && self.column_info == page.column_info
            && self.column_attrs == page.column_attrs
            && self.denied_references == page.denied_references
            && self.delete_allowed == page.delete_allowed
            && self.can_insert() == page.can_insert()
            && self.csv_columns == page.csv_columns
            && self.csv_writable == page.csv_writable
            && self.parents.iter().all(|(key, parents)| page.parents.get(key) == Some(parents))
    }

    // The driver verified the raw overlap. Preserve repeated rows and merge the field aliases
    // so an edit through either side of a join reaches every occurrence of the same record.
    pub(super) fn append(&mut self, mut page: Self) {
        let start = self.rows.len();
        self.merge_labels(&mut page, |row| row + start);
        // Local CSV drafts never enter a snapshot. Discard restores the server prefix.
        if page.original_rows != 0 || page.rows.is_empty() {
            self.merge_cache_rows(&mut page, None);
        }
        self.merge_metadata(&mut page);
        self.original_rows += page.original_rows;
        self.rows.extend(page.rows);
        self.row_attrs.extend(page.row_attrs);
        self.row_actions.extend(page.row_actions);
        self.has_row_links |= page.has_row_links;
        self.has_open_rows |= page.has_open_rows;
        self.records.extend(page.records);
        self.main_ids.extend(page.main_ids);
        self.selections.extend(page.selections);
        self.names.extend(page.names.into_iter().map(|((r, c), names)| ((r + start, c), names)));
        for (field, cells) in page.aliases {
            self.aliases.entry(field).or_default().extend(cells.into_iter().map(|(r, c)| (r + start, c)));
        }
    }

    fn merge_metadata(&mut self, page: &mut Self) {
        self.page_token = page.page_token.take();
        if page.username.is_some() {
            self.username = page.username.take();
        }
        // accepts_more verified all existing parent lists. Only newly discovered
        // entities add ancestry to the retained page.
        for (key, parents) in std::mem::take(&mut page.parents) {
            if let std::collections::btree_map::Entry::Vacant(entry) = self.parents.entry(key) {
                let added = cache::parents_bytes(entry.key(), &parents);
                self.cache_bytes = self.cache_bytes.saturating_add(added);
                entry.insert(parents);
            }
        }
        self.board.take();
        for (id, label) in std::mem::take(&mut page.board_labels) {
            self.remember_board_label(id, label);
        }
        self.changes.append(&mut page.changes);
        for (field, label) in std::mem::take(&mut page.labels).entries {
            self.labels.insert(field, label);
        }
        self.removed.append(&mut page.removed);
        super::markup::merge(self, std::mem::take(&mut page.frame_markup));
        let (removed, added) = merge_user_strings(&mut self.user_strings, page.user_strings.take());
        cache::adjust(&mut self.cache_bytes, removed, added);
    }

    pub(super) fn field_disabled(&self, row: usize, col: usize) -> bool {
        soft_disabled(self.attrs["type"] == "form", [&self.rows[row][col].attrs, &self.column_attrs[col], &self.row_attrs[row], &self.attrs])
    }

    fn select_allowed(&self, col: usize, kind: &Value, source: &Value, origin: Option<(&Value, i64)>, restrictions: Option<&Value>) -> bool {
        let info = &self.column_info[col];
        let main = &info["mainField"];
        if info["access"]["select"] == false || main["field"]["access"]["select"] == false || source["field"]["access"]["select"] == false {
            return false;
        }
        let Some(permissions) = restrictions else { return true };
        let allows = |entity: &Value, field: Option<&str>| {
            let (Some(schema), Some(name)) = (entity["schema"].as_str(), entity["name"].as_str()) else { return true };
            let permission = &permissions[permission_key(schema, name)];
            permission["access"]["select"] != false && field.is_none_or(|f| permission["columnFields"][f]["access"]["select"] != false)
        };
        let reference = &source["ref"];
        let field = reference["name"].as_str().or_else(|| main["name"].as_str());
        let declared = &reference["entity"];
        let target = if kind["type"] == "array" { &kind["subtype"] } else { kind };
        allows(&self.main, main["name"].as_str())
            && allows(declared, field)
            && origin.is_none_or(|(actual, _)| actual == declared || allows(actual, field))
            && (target["type"] != "reference" || allows(&target["entity"], None))
    }

    // Table.vue::getColumnAttr distinguishes a missing attribute from an explicit null.
    pub(super) fn column_attr(&self, col: usize, key: &str) -> Option<&Value> {
        self.column_attrs[col].get(key).or_else(|| self.attrs.get(key))
    }

    pub(super) fn column_visible(&self, col: usize) -> bool {
        table_column_visible(&self.column_attrs[col], &self.attrs)
    }

    pub(super) fn visible(&self, row: usize, col: usize) -> bool {
        if super::Layout::from_attrs(&self.attrs) == super::Layout::Table {
            self.column_visible(col)
        } else {
            self.form_visible(row, col)
        }
    }

    // A table's detail panel uses form visibility on top of the column projection.
    pub(super) fn form_visible(&self, row: usize, col: usize) -> bool {
        let table = super::Layout::from_attrs(&self.attrs) == super::Layout::Table;
        super::form::geometry::includes_column(&self.attrs, &self.column_attrs[col], self.form_mode.as_deref(), table)
            && super::form::geometry::visible(self.attr(row, col, "visible"))
    }

    pub(super) fn has_delete_action(&self) -> bool {
        self.delete_allowed || self.rows.len() > self.original_rows
    }

    pub(super) fn column_caption(&self, col: usize) -> &str {
        self.field_caption(None, col)
    }

    pub fn attr(&self, row: usize, col: usize, key: &str) -> &Value {
        [&self.rows[row][col].attrs, &self.column_attrs[col], &self.row_attrs[row], &self.attrs]
            .into_iter()
            .find_map(|a| a.get(key))
            .unwrap_or(&Value::Null)
    }

    pub(super) fn required_but_empty(&self, row: usize, col: usize) -> bool {
        let cell = &self.rows[row][col];
        cell.field.is_some() && !cell.nullable && self.value(row, col).is_null() && super::Layout::from_attrs(&self.attrs) == super::Layout::Table
    }

    pub fn value(&self, row: usize, col: usize) -> &Value {
        let cell = &self.rows[row][col];
        cell.field.as_ref().and_then(|field| self.changes.get(field)).unwrap_or(&cell.initial)
    }

    pub fn input(&self, row: usize, col: usize) -> String {
        let value = self.value(row, col);
        if value.is_null() {
            String::new()
        } else if let Some(kind @ ("date" | "datetime" | "localdatetime")) = self.rows[row][col].kind["type"].as_str() {
            value.as_str().and_then(|raw| self.calendar_format(row, col).text(kind, raw)).unwrap_or_else(|| display(value))
        } else if self.rows[row][col].kind["type"] == "interval" {
            interval_text(value)
        } else if let Some(items) = value.as_array() && self.rows[row][col].kind["subtype"]["type"] == "interval" {
            Value::Array(items.iter().map(|v| if v.is_string() { interval_text(v).into() } else { v.clone() }).collect()).to_string()
        } else if self.rows[row][col].kind["type"] == "json" {
            value.to_string()
        } else if self.rows[row][col].kind["type"] == "decimal" {
            self.decimal_text(row, col, value)
        } else {
            display(value)
        }
    }

    pub fn edit(&mut self, row: usize, col: usize, input: Option<&str>) -> Result<(), String> {
        let Some(value) = self.input_value(row, col, input)? else { return Ok(()) };
        self.patch(vec![(row, col, value)])
    }

    pub(super) fn input_value(&self, row: usize, col: usize, input: Option<&str>) -> Result<Option<Value>, String> {
        let cell = self.editable(row, col)?;
        let value = match input {
            Some(input) if !input.trim().is_empty() => {
                if let Some(kind @ ("date" | "datetime" | "localdatetime")) = cell.kind["type"].as_str() {
                    let input = input.trim();
                    // An unchanged localized minute can hide seconds or a DST offset.
                    if self.input(row, col) == input {
                        return Ok(None);
                    }
                    parse_value(&cell.kind, input).or_else(|_| self.calendar_format(row, col).parse(kind, input, self.value(row, col).as_str()))?
                } else if matches!(cell.kind["type"].as_str(), Some("int" | "decimal"))
                    && let Some(number) = self.number_region(row, col).plain(input)
                {
                    parse_value(&cell.kind, &number)?
                } else if self.attr(row, col, "allow_signed_grouped_number") == true
                    && matches!(cell.kind["type"].as_str(), Some("int" | "decimal"))
                    && let Some(number) = ungroup(input)
                {
                    parse_value(&cell.kind, &number)?
                } else {
                    parse_value(&cell.kind, input)?
                }
            }
            _ => Value::Null,
        };
        Ok(Some(value))
    }

    pub(super) fn editable(&self, row: usize, col: usize) -> Result<&Cell, &'static str> {
        self.rows
            .get(row)
            .and_then(|r| r.get(col))
            .filter(|c| c.editable && !self.deleted(row) && c.field.as_ref().is_none_or(|f| !self.removed.contains(&f.0)))
            .ok_or("This cell is read-only.")
    }

    pub fn patch(&mut self, values: Vec<(usize, usize, Value)>) -> Result<(), String> {
        // Validate a drag or multi-field edit in full before touching a draft.
        let mut edits = Vec::with_capacity(values.len());
        for (row, col, value) in values {
            let cell = self.editable(row, col)?;
            let field = cell.field.clone().ok_or("Missing field binding.")?;
            let value = if value.is_null() {
                if !cell.nullable {
                    return Err(format!("{} is required.", self.columns[col]));
                }
                Value::Null
            } else if cell.kind["type"] == "json" {
                value
            } else {
                parse_value(&cell.kind, &display(&value))?
            };
            let reset = !self.is_new(row) && values::same_value(&cell.kind, &cell.initial, &value);
            edits.push((field, (!reset).then_some(value)));
        }
        if !edits.is_empty() {
            self.blank = false;
        }
        for (field, value) in edits {
            self.labels.remove(&field);
            if let Some(value) = value {
                self.changes.insert(field.clone(), value);
            } else {
                self.changes.remove(&field);
            }
            self.refresh(&field);
        }
        Ok(())
    }

    pub fn set_label(&mut self, row: usize, col: usize, text: String) {
        if let Some(field) = self.rows[row][col].field.clone() {
            self.labels.insert(field.clone(), text);
            self.refresh(&field);
        }
    }

    fn refresh(&mut self, field: &Field) {
        self.board.take();
        for (row, col) in self.aliases[field].clone() {
            self.rows[row][col].dirty = self.changes.contains_key(field);
            self.reindex_cell(row, col);
            let before = self.rows[row][col].display.len();
            self.format_cell(row, col);
            self.adjust_row(row, before * 2, self.rows[row][col].display.len() * 2);
        }
    }
}

#[cfg(test)]
pub(in crate::workbench::ozma) mod tests {
    use super::*;

    pub(in crate::workbench::ozma) fn response() -> Value {
        let column = json!({"access":{"update":true},"isNullable":true,"fieldType":{"type":"int"}});
        let field = json!({"ref":{"entity":{"schema":"crm","name":"base"},"name":"score"},"idColumn":1,"field":column});
        json!({
            "permissions":{"crm.deals":{"isFrozen":false,"columnFields":{"score":column,"weight":column}},"crm.base":{"isFrozen":false,"columnFields":{"score":column}}},
            "info":{
                "columns":[{"name":"rating"},{"name":"amount"},{"name":"other"},{"name":"computed"}],
                "domains":{"0":{"rating":field, "amount":{"ref":{"entity":{"schema":"crm","name":"base"},"name":"weight"},"idColumn":1,"field":column},
                    "other":{"ref":field["ref"],"idColumn":2,"field":column}}}
            },
            "result":{"attributes":{"type":"form"},"rows":[{
                "domainId":0, "entityIds":{"1":{"id":1,"subEntity":{"schema":"crm","name":"deals"}},"2":{"id":1}},
                "values":[{"value":9,"pun":"Nine"},{"value":2},{"value":9},{"value":9}]
            }]}
        })
    }

    #[test]
    fn user_string_captions_use_messages_and_localized_variants_without_changing_actions() {
        let mut data = response();
        let message = json!({"schema":"crm","message":"Rating"});
        data["result"]["columnAttributes"] = json!([
            {"caption":message}, {"caption":{"strings":{"en":"Amount"},"default":"Fallback"}},
            {"caption":{"strings":{"fr":"Autre"},"default":"Other"}}, {"caption":{"fr":"Calcul","en":"Computed"}}
        ]);
        data["result"]["attributes"]["buttons"] = json!([{
            "action":{"schema":"crm","name":"submit"}, "name":{"schema":"crm","message":"Submit"}, "args":{"caption":message}
        }]);
        let model = Model::parse(&data).unwrap();
        assert_eq!(model.columns, ["Rating", "Amount", "Other", "Computed"]);
        let action = model.first_action();
        assert_eq!(action.caption, "Submit");
        assert_eq!(action.name, "submit");
        assert_eq!(action.args["caption"], message);
    }

    #[test]
    fn update_groups_aliases_by_actual_subentity_and_id() {
        let mut data = response();
        let repeated = data["result"]["rows"][0].clone();
        data["result"]["rows"].as_array_mut().unwrap().push(repeated);
        let mut model = Model::parse(&data).unwrap();
        assert_eq!(model.input(0, 0), "9");
        assert!(model.edit(0, 0, Some("oops")).is_err());
        assert!(!model.dirty());
        model.edit(0, 0, Some("12")).unwrap();
        assert_eq!(model.rows[1][0].display, "12");
        model.edit(0, 1, None).unwrap();
        model.edit(0, 2, Some("7")).unwrap();
        assert_eq!(
            model.operations(),
            vec![
                json!({"type":"update","entity":{"schema":"crm","name":"base"},"id":1,"fields":{"score":7}}),
                json!({"type":"update","entity":{"schema":"crm","name":"deals"},"id":1,"fields":{"score":12,"weight":null}})
            ]
        );
        model.discard();
        assert!(!model.dirty());
        assert_eq!(model.rows[1][0].display, "Nine");
    }

    #[test]
    fn numeric_input_accepts_equivalent_ozma_spellings_without_rounding_a_value() {
        let int = json!({"type":"int"});
        let decimal = json!({"type":"decimal"});
        for (input, expected) in [("9.0", 9), ("+08.", 8), ("23e0", 23), ("03100e-2", 31), ("-0", 0)] {
            assert_eq!(parse_value(&int, input).unwrap(), expected, "{input}");
        }
        for input in ["+-3", "++1", "2e+-1", "1e999", "1e-500", "0.999999999999999999", "9007199254740993"] {
            assert!(parse_value(&decimal, input).is_err(), "{input}");
        }
        assert_eq!(parse_value(&decimal, " +.125 ").unwrap(), json!(0.125));
        assert_eq!(parse_value(&decimal, " -01.5e2 ").unwrap(), json!(-150));
        assert!(parse_value(&int, "9.0000000000000001").is_err());
        assert!(parse_value(&int, "2147483648").is_err());
    }

    #[test]
    fn structured_input_preserves_strings_and_rejects_rounded_numbers_before_a_patch() {
        let doc = json!({"type":"json"});
        let array = json!({"type":"array","subtype":{"type":"decimal"}});
        for (kind, input) in [(&doc, r#"{"ref":9007199254740993}"#), (&array, "[5,9.0000000000000001]")] {
            assert!(parse_value(kind, input).is_err(), "{input}");
        }
        let valid = json!({"ref":"9007199254740993","weight":0.125,"active":false});
        assert_eq!(parse_value(&doc, &valid.to_string()).unwrap(), valid);
        assert_eq!(parse_value(&array, "[1,2.5]").unwrap(), json!([1,2.5]));
    }

    #[test]
    fn nodatime_intervals_round_trip_signed_components_through_the_editor() {
        let kind = json!({"type":"interval"});
        for (wire, ui) in [
            ("PT-1S-500s", "-PT1.5S"), ("PT1S234s567000n", "PT1.234567S"), ("P-3M3D", "P-3M3D"),
            ("PT-1H-30M", "-PT1H30M"), ("P0D", "P0D"),
        ] {
            let page = json!({"info":{"columns":[{"name":"elapsed","valueType":kind}]},
                "result":{"rows":[{"values":[{"value":wire}]}]}});
            let model = Model::parse(&page).unwrap();
            assert_eq!(model.rows[0][0].display, ui);
            assert_eq!(model.input(0, 0), ui);
            assert_eq!(parse_value(&kind, ui).unwrap(), wire);
        }
        assert_eq!(parse_value(&kind, "PT0.0001S").unwrap(), "PT100000n");
        assert_eq!(parse_value(&kind, "PT2345670t").unwrap(), "PT234s567000n");
        assert!(parse_value(&kind, "PT0.0000001S").is_err());
    }

    #[test]
    fn intervals_accept_exact_fractional_milliseconds() {
        let interval = json!({"type":"interval"});
        assert_eq!(parse_value(&interval, "0.001").unwrap(), "PT1000n");
        assert_eq!(parse_value(&interval, "-0.125").unwrap(), "PT-125000n");
        assert_eq!(parse_value(&interval, "-1500.001").unwrap(), "PT-1S-500s-1000n");
        assert!(parse_value(&interval, "0.0001").is_err());
    }

    #[test]
    fn interval_array_tags_and_editor_agree_with_the_display_text() {
        let kind = json!({"type":"array","subtype":{"type":"interval"}});
        let values = json!(["PT-1S-500s","PT1H","PT-125000n"]);
        let page = json!({"info":{"columns":[{"name":"elapsed","valueType":kind}]},
            "result":{"rows":[{"values":[{"value":values}]}]}});
        let model = Model::parse(&page).unwrap();
        assert_eq!(model.rows[0][0].display, "-PT1.5S, PT1H, -PT0.000125S");
        assert_eq!(model.array_label(0, 0, &values[0]), "-PT1.5S");
        let input = model.input(0, 0);
        assert_eq!(input, r#"["-PT1.5S","PT1H","-PT0.000125S"]"#);
        assert_eq!(parse_value(&kind, &input).unwrap(), values);
    }

    #[test]
    fn reentering_an_integral_decimal_array_does_not_create_a_change() {
        let mut page = crate::workbench::ozma::board::tests::data();
        page["permissions"]["crm.deal"]["columnFields"]["rank"]["fieldType"] = json!({"type":"array","subtype":{"type":"decimal"}});
        page["result"]["rows"][0]["values"][1]["value"] = json!([9.0, 0, 3.125]);
        let mut model = Model::parse(&page).unwrap();
        model.edit(0, 1, Some("[9,0.0,3.125]")).unwrap();
        assert!(!model.dirty());
        model.edit(0, 1, Some("[0,9,3.125]")).unwrap();
        assert!(model.dirty());
    }

    #[test]
    fn fractional_intervals_follow_the_smallest_supplied_unit() {
        let interval = json!({"type":"interval"});
        for (raw, wire) in [
            ("PT1.5H", "PT1H30M"), ("-PT1,5H", "PT-1H-30M"), ("PT1.5M", "PT1M30S"),
            ("P1.5Y", "P1Y6M"), ("P1.5W", "P10DT12H"), ("P1DT2.5H", "P1DT2H30M"),
            ("PT2H3M4.50000S", "PT2H3M4S500s"), ("01:02:03.5", "PT1H2M3S500s"),
            ("1.01:02:03.5", "P1DT1H2M3S500s"), ("-02:30", "PT-2H-30M"),
        ] {
            assert_eq!(parse_value(&interval, raw).unwrap(), wire, "{raw}");
            assert_eq!(parse_value(&interval, wire).unwrap(), wire);
        }
        for invalid in ["garbage", "PT", "PT1.5H45M", "P0.2DT1S", "1:xx", "P0.5M"] {
            assert!(parse_value(&interval, invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn reentering_an_integral_decimal_does_not_create_a_change() {
        let mut page = crate::workbench::ozma::board::tests::data();
        page["result"]["rows"][0]["values"][1]["value"] = json!(9.0);
        let mut model = Model::parse(&page).unwrap();
        model.edit(0, 1, Some("09.00")).unwrap();
        assert!(!model.dirty());
    }

    #[test]
    fn structured_input_shares_the_duration_and_identifier_rules_used_on_import() {
        let interval = json!({"type":"interval"});
        let uuid = json!({"type":"uuid"});
        assert_eq!(parse_value(&interval, "-1500").unwrap(), "PT-1S-500s");
        assert_eq!(parse_value(&interval, "P1Y2M1DT1H").unwrap(), "P1Y2M1DT1H");
        assert!(parse_value(&interval, "PT").is_err());
        assert!(parse_value(&uuid, "partial").is_err());
        let id = "123e4567-e89b-12d3-a456-426614174000";
        assert_eq!(parse_value(&uuid, id).unwrap(), id);
    }

    #[test]
    fn grouped_number_entry_requires_the_attribute_and_valid_group_sizes() {
        let mut data = response();
        data["permissions"]["crm.deals"]["columnFields"]["weight"]["fieldType"] = json!({"type":"decimal"});
        data["result"]["columnAttributes"] = json!([{},{"allow_signed_grouped_number":true}]);
        let mut model = Model::parse(&data).unwrap();
        assert!(model.edit(0, 0, Some("-1 234")).is_err());
        assert!(model.edit(0, 1, Some("12 34")).is_err());
        model.edit(0, 1, Some("+1\u{202f}234\u{00a0}567.25")).unwrap();
        assert_eq!(model.value(0, 1), &json!(1234567.25));
        model.edit(0, 1, Some("  ")).unwrap();
        assert!(model.value(0, 1).is_null());
    }

    #[test]
    fn permissions_disabled_immutable_and_computed_cells_are_read_only() {
        let mut data = response();
        data["permissions"]["crm.deals"]["columnFields"]["score"]["access"]["update"] = json!(false);
        data["permissions"]["crm.base"]["columnFields"]["score"]["isImmutable"] = json!(true);
        data["result"]["rows"][0]["values"][1]["attributes"] = json!({"soft_disabled":true});
        let mut model = Model::parse(&data).unwrap();
        for i in 0..4 {
            assert!(model.edit(0, i, Some("1")).is_err());
        }
        assert!(!model.dirty());
    }

    #[test]
    fn action_links_keep_explicit_arguments_and_selection_context() {
        let mut data = response();
        let action = json!({"schema":"crm","name":"submit"});
        data["result"]["attributes"]["buttons"] = json!([
            {"action":action,"visible":false},
            {"buttons":[{"action":action,"caption":"Submit","confirm":{"message":"Proceed?"},"args":{"mode":"all"}}]},
            {"action":action,"display":"selection_panel"}
        ]);
        data["result"]["rows"][0]["mainId"] = json!(42);
        data["info"]["mainEntity"] = json!({"entity":{"schema":"crm","name":"deals"}});
        let model = Model::parse(&data).unwrap();
        let buttons = model.attr_buttons().collect::<Vec<_>>();
        assert_eq!(buttons.len(), 2);
        let nested = buttons[0].children().next().unwrap();
        let submit = super::action(&model.button_link(nested, &Default::default()).unwrap()).unwrap();
        assert_eq!(submit.confirm.as_deref(), Some("Proceed?"));
        assert_eq!(submit.args, json!({"mode":"all"}));
        let checked = indexmap::IndexSet::from([0]);
        assert_eq!(model.button_link(buttons[1], &checked).unwrap()["args"], json!({"ids":[42]}));
        data["result"]["columnAttributes"] = json!([{"entry_id":true}]);
        data["info"]["mainEntity"] = Value::Null;
        let mut model = Model::parse(&data).unwrap();
        model.edit(0, 0, Some("71")).unwrap();
        let selected = model.attr_buttons().nth(1).unwrap();
        assert_eq!(model.button_link(selected, &checked).unwrap()["args"], json!({"ids":[71]}));
    }
}
