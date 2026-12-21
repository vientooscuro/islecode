//! OzmaCRM UserViewCommon.vue::importFromCsv. Prepare inserts off-thread, then
//! stage one batch for the existing Save/Discard transaction after confirmation.
use super::{Layout, Model, Ticket, View, Workbench, cache, delimited, form, model, view};
use crate::file_dialog::{FileDialog, show_open_dialog};
use gpui::{AppContext, Context};
use serde_json::Value;
use std::{borrow::Cow, collections::{BTreeMap, BTreeSet}, fs::File, io::Read, path::Path, rc::Rc};

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_RECORDS: usize = 500;
const MAX_CELLS: usize = 16_384;
const MAX_DRAFT_BYTES: usize = 32 * 1024 * 1024;
const MAX_JSON_BYTES: usize = 64 * 1024;

fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    if !path.is_file() {
        return Err("Choose a regular CSV or TSV file.".into());
    }
    let file = File::open(path).map_err(|_| "Cannot open the selected CSV file.")?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|_| "Cannot read the selected CSV file.")?;
    Ok(bytes)
}

fn decode(bytes: &[u8]) -> Result<Cow<'_, str>, String> {
    if bytes.len() > MAX_BYTES {
        return Err("The CSV file exceeds the 2 MiB limit.".into());
    }
    let text = if let Some(bytes) = bytes.strip_prefix(&[0xff, 0xfe]) {
        let units = bytes.chunks_exact(2);
        if !units.remainder().is_empty() {
            return Err("Incomplete UTF-16LE text.".into());
        }
        let text = char::decode_utf16(units.map(|u| u16::from_le_bytes([u[0], u[1]])))
            .collect::<Result<String, _>>().map_err(|_| "Invalid UTF-16LE text.")?;
        Cow::Owned(text)
    } else {
        let text = std::str::from_utf8(bytes).map_err(|_| "Use UTF-8 or UTF-16LE with a byte order mark.")?;
        Cow::Borrowed(text.strip_prefix('\u{feff}').unwrap_or(text))
    };
    if text.contains('\0') {
        return Err("Unexpected null characters in the CSV file.".into());
    }
    Ok(text)
}

// Only the header determines the separator. Quoted delimiters and embedded
// newlines belong to the name, and two unquoted separators are ambiguous.
fn separator(text: &str) -> Result<char, String> {
    let mut quoted = false;
    let mut found = None;
    for ch in text.chars() {
        match ch {
            '"' => quoted = !quoted,
            '\n' | '\r' if !quoted => break,
            ',' | ';' | '\t' | '|' if !quoted => {
                if found.replace(ch).is_some_and(|old| old != ch) {
                    return Err("The CSV header uses more than one separator.".into());
                }
            }
            _ => (),
        }
    }
    Ok(found.unwrap_or(','))
}

fn scalar(kind: &Value) -> bool {
    matches!(kind["type"].as_str(), Some(
        "string" | "int" | "reference" | "bool" | "enum" | "decimal" | "date" | "datetime" | "localdatetime" | "uuid" | "interval" | "json"
    ))
}

// The driver transports JSON numbers through JavaScript. Compare the decimal
// significand and scale so a rounded fraction cannot become a different ID.
fn exact_number(input: &str) -> Option<String> {
    fn parts(text: &str) -> Option<(u64, i32)> {
        let text = text.strip_prefix(['+', '-']).unwrap_or(text);
        let (mantissa, power) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let digits = format!("{whole}{fraction}");
        let significant = digits.trim_end_matches('0');
        if significant.is_empty() {
            return Some((0, 0));
        }
        let scale = power.parse::<i32>().ok()?.checked_sub(fraction.len() as i32)?
            .checked_add((digits.len() - significant.len()) as i32)?;
        Some((significant.trim_start_matches('0').parse().ok()?, scale))
    }
    let number = input.parse::<f64>().ok().filter(|n| n.is_finite())?;
    let wire = number.to_string();
    (parts(input)? == parts(&wire)?).then_some(wire)
}

// values.ts::serializeValue uses moment.duration().toISOString(). Milliseconds
// stay in the time component, while ISO weeks and years are calendar units.
fn interval(input: &str) -> Option<String> {
    use std::fmt::Write;
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^-?P(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)W)?(?:([0-9]+)D)?",
            r"(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)(?:[.,]([0-9]{1,3}))?S)?)?$"
        )).unwrap()
    });
    let (months, days, ms) = if let Some(number) = exact_number(input) {
        (0, 0, number.parse::<i64>().ok()?.unsigned_abs())
    } else {
        let parts = ISO.captures(input)?;
        if input.ends_with(['P', 'T']) {
            return None;
        }
        let unit = |i: usize| parts.get(i).map_or("0", |part| part.as_str()).parse::<u64>().ok();
        let months = unit(1)?.checked_mul(12)?.checked_add(unit(2)?)?;
        let days = unit(3)?.checked_mul(7)?.checked_add(unit(4)?)?;
        let fraction = parts.get(8).map_or("0", |part| part.as_str());
        let seconds = unit(5)?.checked_mul(60)?.checked_add(unit(6)?)?.checked_mul(60)?.checked_add(unit(7)?)?;
        let ms = seconds.checked_mul(1000)?.checked_add(format!("{fraction:0<3}").parse().ok()?)?;
        (months, days, ms)
    };
    if months == 0 && days == 0 && ms == 0 {
        return Some("P0D".into());
    }
    let mut out = String::from(if input.starts_with('-') { "-P" } else { "P" });
    for (amount, unit) in [(months / 12, 'Y'), (months % 12, 'M'), (days, 'D')] {
        if amount > 0 {
            write!(out, "{amount}{unit}").ok()?;
        }
    }
    if ms > 0 {
        out.push('T');
        for (amount, unit) in [(ms / 3_600_000, 'H'), (ms / 60_000 % 60, 'M')] {
            if amount > 0 {
                write!(out, "{amount}{unit}").ok()?;
            }
        }
        if !ms.is_multiple_of(60_000) {
            write!(out, "{}", ms / 1000 % 60).ok()?;
            if !ms.is_multiple_of(1000) {
                out.push_str(format!(".{:03}", ms % 1000).trim_end_matches('0'));
            }
            out.push('S');
        }
    }
    Some(out)
}

fn valid_uuid(input: &str) -> bool {
    matches!(input.len(), 32 | 36) && input.bytes().enumerate().all(|(pos, byte)| {
        if input.len() == 36 && matches!(pos, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    })
}

// A Value has already lost the original number spelling. Let serde_json
// delimit each token, including escaped strings, before checking the JS wire.
fn check_json_numbers(mut input: &str) -> Result<(), &'static str> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    while let Some(start) = input.find(|c: char| c == '"' || c == '-' || c.is_ascii_digit()) {
        let rest = &input[start..];
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<serde::de::IgnoredAny>();
        if !matches!(stream.next(), Some(Ok(_))) {
            return Err("Invalid JSON token.");
        }
        let (token, tail) = rest.split_at(stream.byte_offset());
        input = tail;
        if token.starts_with('"') {
            continue;
        }
        let wire = exact_number(token).ok_or("Imprecise JSON number.")?;
        let number = token.parse::<serde_json::Number>().ok().and_then(|n| n.as_f64()).ok_or("Invalid JSON number.")?;
        if number.abs() > MAX_SAFE_INTEGER || number.to_string() != wire {
            return Err("JSON number cannot be transferred exactly.");
        }
    }
    Ok(())
}

fn count_values(raw: &Value, depth: usize) -> Result<usize, String> {
    if depth > 32 {
        return Err("A JSON value is nested more than 32 levels deep.".into());
    }
    let count = |total, child| count_values(child, depth + 1).map(|n| total + n);
    match raw {
        Value::Object(fields) => fields.values().try_fold(1, count),
        Value::Array(items) => items.iter().try_fold(1, count),
        _ => Ok(1),
    }
}

// values.ts::valueFromRaw trims strings and splits arrays before converting
// individual elements. Convert timestamps to the same UTC wire representation.
fn value(kind: &Value, input: &str) -> Result<Value, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Empty array item.".into());
    }
    match kind["type"].as_str() {
        Some("int" | "reference" | "decimal") => {
            let wire = exact_number(input).ok_or("Invalid or imprecise number.")?;
            model::parse_value(kind, &wire)
        }
        Some("uuid") => valid_uuid(input).then(|| Value::from(input)).ok_or_else(|| "Invalid UUID.".into()),
        Some("interval") => interval(input).map(Value::from).ok_or_else(|| "Invalid duration.".into()),
        Some("json") => {
            if input.len() > MAX_JSON_BYTES {
                return Err("JSON values are limited to 64 KiB.".into());
            }
            check_json_numbers(input)?;
            model::parse_value(kind, input)
        }
        Some("array") => {
            let mut values = Vec::new();
            for item in input.split(',') {
                if values.len() == 256 {
                    return Err("The array exceeds 256 items.".into());
                }
                values.push(value(&kind["subtype"], item)?);
            }
            Ok(Value::Array(values))
        }
        Some(date @ ("datetime" | "date" | "localdatetime")) => {
            if date == "datetime" {
                if let Ok(timestamp) = chrono::DateTime::parse_from_rfc3339(input) {
                    return Ok(timestamp.to_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true).into());
                }
                if let Ok(local) = input.parse::<chrono::NaiveDateTime>() {
                    return model::calendar_value(local, false);
                }
            } else if let Ok(parsed) = model::parse_value(kind, input) {
                return Ok(parsed);
            }
            let language = &exthost::language_packs::nls().language;
            model::CalendarFormat::new(language, false).parse(date, input, None)
                .or_else(|_| model::CalendarFormat::new(language, true).parse(date, input, None))
        }
        _ => model::parse_value(kind, input),
    }
}

pub(super) struct Batch {
    pub(super) drafts: Model,
    pub(super) ignored: usize,
    columns: Vec<String>,
    filled: Vec<usize>,
}

impl Batch {
    fn details(&self, visible: Option<&[usize]>) -> String {
        fn list(names: &[String]) -> String {
            let mut text = names.iter().take(12).map(|name| {
                let title = name.split_whitespace().collect::<Vec<_>>().join(" ");
                let mut chars = title.chars();
                let mut short: String = chars.by_ref().take(64).collect();
                if chars.next().is_some() {
                    short.push('…');
                }
                short
            }).collect::<Vec<_>>().join(", ");
            if names.len() > 12 {
                text.push_str(&format!(" and {} more", names.len() - 12));
            }
            text
        }
        let projected = visible.map(|cols| cols.iter().copied().collect::<BTreeSet<_>>());
        let hidden = self.filled.iter().copied()
            .filter(|&col| self.drafts.csv_hidden(col) || projected.as_ref().is_some_and(|cols| !cols.contains(&col)))
            .map(|col| {
                let name = self.drafts.csv_name(col);
                let name = if name.is_empty() {
                    self.drafts.column_info[col]["mainField"]["name"].as_str().unwrap_or_default()
                } else {
                    name
                };
                name.split_whitespace().collect::<Vec<_>>().join(" ")
            }).collect::<Vec<_>>();
        let mut text = format!("CSV columns ({} matched, {} ignored)\n{}", self.columns.len(), self.ignored, list(&self.columns));
        if !hidden.is_empty() {
            let noun = if hidden.len() == 1 { "column" } else { "columns" };
            text.push_str(&format!("\n{} hidden or disabled {noun} will be filled, including defaults\n{}", hidden.len(), hidden.join(", ")));
        }
        text.push_str("\nReview the drafts, then choose Save or Discard.");
        text
    }
}

impl Model {
    fn csv_hidden(&self, col: usize) -> bool {
        self.column_attrs[col]["soft_disabled"] == true
            || !form::geometry::includes_column(&self.attrs, &self.column_attrs[col], self.form_mode.as_deref(), self.attrs["type"] != "form")
    }

    fn csv_name(&self, col: usize) -> &str {
        let attrs = &self.column_attrs[col];
        attrs["csv_import_column"].as_str().or_else(|| attrs["csv_column_name"].as_str())
            .or_else(|| self.column_info[col]["name"].as_str()).unwrap_or("").trim()
    }

    // CSV defaults and supplied values share this check. The column chooser
    // affects the confirmation only, never the server's permissions.
    pub(super) fn csv_write_allowed(&self, col: usize, permission: &Value) -> bool {
        let info = &self.column_info[col];
        let field = &info["mainField"]["field"];
        let attrs = &self.column_attrs[col];
        info["access"]["insert"] != false && field["access"]["insert"] == true
            && attrs["disabled"] != true && attrs["read_only"] != true
            && (!self.csv_hidden(col) || field["access"]["select"] == true && permission["access"]["select"] == true)
    }

    pub(super) fn csv_field(&self, col: usize, permission: &Value) -> bool {
        let kind = &self.column_info[col]["mainField"]["field"]["fieldType"];
        let control = self.column_attr(col, "control").and_then(Value::as_str)
            .or_else(|| self.column_attr(col, "column_type").and_then(Value::as_str));
        !crate::contextkey::truthy(self.column_attrs[col].get("csv_skip")) && !self.csv_name(col).is_empty()
            && !matches!(control, Some("buttons" | "static_image" | "static_text" | "user_view" | "barcode" | "qrcode" | "iframe"))
            && kind["type"] == permission["fieldType"]["type"]
            && (scalar(kind) || kind["type"] == "array" && scalar(&kind["subtype"]))
    }

    fn csv_allowed(&self) -> bool {
        self.can_insert() && !self.csv_columns.is_empty() && !self.blank
            && self.attrs["hide_default_actions"] != true && self.attrs["disabled"] != true
            && self.attrs["soft_disabled"] != true && self.attrs["read_only"] != true && self.attrs["disable_insert"] != true
    }

    pub(super) fn prepare_csv(mut self, bytes: &[u8], defaults: &Value) -> Result<Batch, String> {
        if !self.csv_allowed() || !self.rows.is_empty() {
            return Err("This view does not allow CSV imports.".into());
        }
        let text = decode(bytes)?;
        let text = text.trim_start_matches(['\r', '\n']);
        let mut rows = delimited::parse(text, separator(text)?, MAX_CELLS, MAX_CELLS)?.into_iter();
        let header = rows.next().ok_or("Missing CSV header.")?;
        let mut columns = BTreeMap::new();
        for &col in &self.csv_columns {
            columns.entry(self.csv_name(col)).and_modify(|found| *found = None).or_insert(Some(col));
        }
        let mut headers = BTreeSet::new();
        let mut targets = BTreeSet::new();
        let mut mappings = Vec::new();
        for (i, header) in header.iter().enumerate() {
            let name = header.trim();
            if name.is_empty() || !headers.insert(name) {
                return Err("Every CSV header must have a unique, nonempty name.".into());
            }
            let Some(&target) = columns.get(name) else { continue };
            let col = target.ok_or_else(|| format!("CSV column {} has an ambiguous destination.", i + 1))?;
            let field = self.column_info[col]["mainField"]["name"].as_str().unwrap_or_default();
            if !targets.insert(field) {
                return Err(format!("CSV column {} has an ambiguous destination.", i + 1));
            }
            mappings.push((i, col));
        }
        if mappings.is_empty() {
            return Err("No CSV headers match insertable columns in this view.".into());
        }
        let skip_empty = self.attrs.get("csv_import_skip_empty_rows").filter(|v| !v.is_null()).is_none_or(|v| crate::contextkey::truthy(Some(v)));
        // Bound the expanded projection too. A narrow file can have hundreds of
        // columns with large types or repeated defaults in the target view.
        let row_bytes = self.csv_row_bytes().saturating_add(cache::response_bytes(defaults));
        let mut atoms = 0usize;
        let mut supplied = Vec::with_capacity(mappings.len());
        for (index, row) in rows.enumerate() {
            if row.len() == 1 && row[0].is_empty() || skip_empty && row.iter().all(String::is_empty) {
                continue;
            }
            let number = index + 2;
            if row.len() != header.len() {
                return Err(format!("CSV row {number} has a different number of fields than the header."));
            }
            let count = self.rows.len() + 1;
            if count > MAX_RECORDS || count.saturating_mul(self.columns.len()) > MAX_CELLS || count.saturating_mul(row_bytes) > MAX_DRAFT_BYTES {
                return Err(format!("Import fewer records. The limit is {MAX_RECORDS} records and {MAX_CELLS} cells per batch, or less for large defaults."));
            }
            let mut fields = defaults.as_object().cloned().unwrap_or_default();
            supplied.clear();
            for &(i, col) in &mappings {
                let input = row[i].trim();
                let main = &self.column_info[col]["mainField"];
                let field = &main["field"];
                // UserViewCommon.vue validates explicit blanks before merging the
                // empty row. Only a server default or nullability permits a blank.
                if input.is_empty() {
                    if field["isNullable"] != true && field.get("defaultValue").is_none() {
                        return Err(format!("A value is required in CSV row {number}, column {}.", i + 1));
                    }
                    continue;
                }
                let typed = value(&field["fieldType"], input)
                    .map_err(|_| format!("Invalid value in CSV row {number}, column {}.", i + 1))?;
                if typed.is_null() {
                    continue;
                }
                atoms += count_values(&typed, 0)?;
                if atoms > MAX_CELLS {
                    return Err(format!("Import at most {MAX_CELLS} values, including array items and JSON fields."));
                }
                fields.insert(main["name"].as_str().unwrap().to_owned(), typed);
                supplied.push((i, col));
            }
            let fields = Value::Object(fields);
            let draft = self.insert(&fields, Vec::new())?;
            if self.incomplete(draft) {
                return Err(format!("A required value is missing in CSV row {number}."));
            }
            for &(i, col) in &supplied {
                let name = self.column_info[col]["mainField"]["name"].as_str().unwrap();
                if self.value(draft, col) != &fields[name] {
                    return Err(format!("Incompatible value in CSV row {number}, column {}.", i + 1));
                }
            }
        }
        if self.rows.is_empty() {
            return Err("No records to import.".into());
        }
        let columns = mappings.iter().map(|&(_, col)| self.csv_name(col).to_owned()).collect();
        let filled = (0..self.columns.len()).filter(|&col| self.rows.iter().any(|row| row[col].dirty)).collect();
        Ok(Batch { drafts: self, ignored: header.len() - mappings.len(), columns, filled })
    }
}

pub(super) struct Selection {
    ticket: Ticket,
    generation: u64,
    scope: usize,
    layout: Layout,
    expanded: Option<usize>,
    visible: Option<Vec<usize>>,
}

impl View {
    pub(super) fn offers_import(&self, model: &Model) -> bool {
        let scope = model.scope;
        model.csv_allowed() && self.parent.is_none() && self.detail_at(scope).is_none()
            && !self.route.metadata_only() && self.target_at(scope).is_none_or(|target| target["new"] != true)
            && matches!(self.layout_at(scope), Layout::Table | Layout::Form) && self.can_edit_at(scope)
    }

    pub(super) fn can_import_csv(&self, scope: usize) -> bool {
        self.csv_import.strong_count() == 0 && self.csv_ready(scope)
    }

    fn csv_ready(&self, scope: usize) -> bool {
        self.idle() && self.reply.as_ref().is_some_and(|reply| !reply.is_canceled()) && !self.cache.stale && self.live.cacheable()
            && self.calendar.is_none() && self.input.view.marked.is_none() && self.search.running.is_none()
            && self.scope_available(scope) && !self.dirty() && self.grid_at(scope).selected.is_empty() && !self.grid_at(scope).pending_search
            && self.model_at(scope).is_some_and(|model| self.offers_import(model))
    }
}

impl Workbench {
    fn csv_current(&mut self, choice: &Rc<Selection>) -> Option<&mut View> {
        if self.ozma.draining() || !self.workspace_trust.is_trusted() || !self.ozma.selected(choice.ticket.tab) {
            return None;
        }
        self.ozma.get_mut(choice.ticket.tab).filter(|v| {
            v.csv_import.ptr_eq(&Rc::downgrade(choice)) && v.matches(&choice.ticket) && v.cache.generation == choice.generation
                && v.layout_at(choice.scope) == choice.layout && v.expanded_scope() == choice.expanded && v.csv_ready(choice.scope)
                && choice.visible.as_deref().is_none_or(|cols| v.grid_at(choice.scope).visible_columns() == cols)
        })
    }

    pub(super) fn ozma_import_csv(&mut self, scope: usize, cx: &mut Context<Self>) {
        if self.ozma.draining() || !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_ref().filter(|v| self.ozma.selected(v.tab) && v.can_import_csv(scope)) else { return };
        let choice = Rc::new(Selection {
            ticket: view.ticket(),
            generation: view.cache.generation,
            scope,
            layout: view.layout_at(scope),
            expanded: view.expanded_scope(),
            visible: (view.layout_at(scope) == Layout::Table).then(|| view.grid_at(scope).visible_columns().to_vec()),
        });
        // A weak owner leaves no latch behind on cancellation, tab removal or failure.
        self.ozma.as_mut().unwrap().csv_import = Rc::downgrade(&choice);
        let picked = show_open_dialog(FileDialog {
            title: Some("Import From CSV".into()),
            filters: vec![("CSV and TSV Files".into(), vec!["csv".into(), "tsv".into()])],
            files: true,
            ..FileDialog::default()
        }, cx);
        cx.spawn(async move |wb, cx| {
            let Ok(mut paths) = picked.await else { return };
            let Some(path) = paths.pop().filter(|_| paths.is_empty()) else { return };
            let Ok(Some((model, defaults))) = wb.update(cx, |wb, _| {
                let view = wb.csv_current(&choice)?;
                Some((view.model_at(scope)?.csv_template(), view.defaults_at(scope).clone()))
            }) else { return };
            let result = cx.background_spawn(async move { model.prepare_csv(&read_file(&path)?, &defaults) }).await;
            let Ok(Some((batch, answer))) = wb.update(cx, |wb, cx| {
                let view = wb.csv_current(&choice)?;
                let batch = match result {
                    Ok(batch) => batch,
                    Err(error) => {
                        view.status = error;
                        cx.notify();
                        return None;
                    }
                };
                let count = batch.drafts.rows.len();
                let noun = if count == 1 { "Record" } else { "Records" };
                let prompt = view::dialog(format!("Import {count} {noun}?"), batch.details(choice.visible.as_deref()), None, "Import");
                Some((batch, wb.show_custom_dialog(prompt, cx)))
            }) else { return };
            if matches!(answer.await, Ok(r) if r.button == 0) {
                let _ = wb.update(cx, |wb, cx| {
                    let Some(view) = wb.csv_current(&choice) else { return };
                    if view.model_at_mut(scope).is_some_and(|model| model.append_csv(batch.drafts)) {
                        view.changed_at(scope, [], cx);
                        view.remeasure_ancestors(scope);
                        cx.notify();
                    }
                });
            }
        }).detach();
    }
}
