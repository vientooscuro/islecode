//! Format on load and edit, never from the row paint path. Keep raw values for transactions.
use super::super::preview::Preview;
use super::*;
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Timelike};

// values.ts::valueToText and Calendar.vue use Moment's L and LT (LTS with show_seconds).
pub(in crate::workbench::ozma) struct CalendarFormat {
    date: &'static str,
    time: &'static str,
    seconds: bool,
}

impl CalendarFormat {
    pub(in crate::workbench::ozma) fn new(locale: &str, seconds: bool) -> Self {
        let region = Region::of(locale);
        let time = match (region.half_day, seconds) {
            (true, false) => "%-I:%M %p",
            (true, true) => "%-I:%M:%S %p",
            (false, false) => "%H:%M",
            (false, true) => "%H:%M:%S",
        };
        Self { date: region.date, time, seconds }
    }

    fn local_time(kind: &str, raw: &str) -> Option<NaiveDateTime> {
        match kind {
            "datetime" => Some(DateTime::parse_from_rfc3339(raw).ok()?.with_timezone(&Local).naive_local()),
            "localdatetime" => raw.parse().ok(),
            _ => None,
        }
    }

    pub(in crate::workbench::ozma) fn text(&self, kind: &str, raw: &str) -> Option<String> {
        if kind == "date" {
            return Some(raw.parse::<NaiveDate>().ok()?.format(self.date).to_string());
        }
        Some(self.moment(Self::local_time(kind, raw)?))
    }

    pub(in crate::workbench::ozma) fn moment(&self, local: NaiveDateTime) -> String {
        format!("{} {}", local.date().format(self.date), local.time().format(self.time))
    }

    pub(in crate::workbench::ozma) fn parse(&self, kind: &str, input: &str, previous: Option<&str>) -> Result<Value, String> {
        if kind == "date" {
            return NaiveDate::parse_from_str(input, self.date)
                .map(|date| Value::from(date.to_string()))
                .map_err(|_| "Enter a valid local date or YYYY-MM-DD.".into());
        }
        let mut local = NaiveDateTime::parse_from_str(input, &format!("{} {}", self.date, self.time))
            .map_err(|_| "Enter a valid local date and time or an ISO timestamp.")?;
        // A day-only edit retains hidden precision. Resolve the offset on the new day.
        if let Some(old) = previous.and_then(|raw| Self::local_time(kind, raw))
            && old.hour() == local.hour()
            && old.minute() == local.minute()
            && (!self.seconds || old.second() == local.second())
        {
            local = local.date().and_time(old.time());
        }
        calendar_value(local, kind == "localdatetime")
    }
}

pub(in crate::workbench::ozma) fn calendar_value(local: NaiveDateTime, wall_time: bool) -> Result<Value, String> {
    if wall_time {
        return Ok(local.format("%Y-%m-%dT%H:%M:%S%.f").to_string().into());
    }
    let instant = Local.from_local_datetime(&local).single()
        .ok_or("Choose an unambiguous local time or specify a UTC offset manually.")?;
    let precision = if instant.timestamp_subsec_nanos() == 0 { SecondsFormat::Millis } else { SecondsFormat::AutoSi };
    Ok(instant.to_utc().to_rfc3339_opts(precision, true).into())
}

pub fn mapping<'a>(info: &'a Value, name: &str, raw: &Value) -> Option<&'a Value> {
    let map = info["cellAttributeTypes"][name].get("mapping").unwrap_or(&info["attributeTypes"][name]["mapping"]);
    map["entries"]
        .as_array()
        .and_then(|entries| entries.iter().find(|item| item["when"] == *raw))
        .map(|item| &item["value"])
        .or_else(|| map.get("default"))
}

pub(in crate::workbench::ozma) fn number(value: f64, region: Region, precision: Option<u64>, signed: bool) -> String {
    let digits = precision.unwrap_or(3).min(20) as usize;
    let absolute = format!("{:.*}", digits, value.abs());
    let (int, frac) = absolute.split_once('.').unwrap_or((&absolute, ""));
    let mut text = String::new();
    if value < 0. {
        text.push(if signed { '−' } else { '-' });
    } else if signed && value != 0. {
        text.push('+');
    }
    for (i, digit) in int.char_indices() {
        if i > 0 && (int.len() - i).is_multiple_of(3) {
            text.push(region.group);
        }
        text.push(digit);
    }
    let frac = if precision.is_none() { frac.trim_end_matches('0') } else { frac };
    if !frac.is_empty() {
        text.push(region.decimal);
        text.push_str(frac);
    }
    text
}

// Markdown is laid out as GPUI elements. Bound the inline preview even for
// generated content, while the editor and the transaction retain the entire value.
pub(in crate::workbench::ozma) fn preview(text: &str) -> std::borrow::Cow<'_, str> {
    bounded_preview(text, 16384, 128, "\n…")
}

// GPUI's line clamp applies per paragraph. Limit explicit line breaks too so
// the reader button stays reachable even on a multi-thousand-line value.
pub(in crate::workbench::ozma) fn table_preview(text: &str) -> std::borrow::Cow<'_, str> {
    bounded_preview(text, 4096, 14, "…")
}

fn bounded_preview<'a>(text: &'a str, bytes: usize, lines: usize, suffix: &str) -> std::borrow::Cow<'a, str> {
    let end = text.floor_char_boundary(text.len().min(bytes));
    let index = text[..end].match_indices('\n').nth(lines - 1).map_or(end, |(i, _)| i);
    if index == text.len() {
        std::borrow::Cow::Borrowed(text)
    } else {
        std::borrow::Cow::Owned(format!("{}{suffix}", text[..index].trim_end_matches('\r')))
    }
}

pub(in crate::workbench::ozma) fn markdown(preview: &str) -> Vec<crate::markdown::Block> {
    crate::markdown::parse(&crate::markdown::MarkdownString {
        value: preview,
        is_trusted: &Value::Bool(false),
        support_html: false,
        support_theme_icons: false,
    })
}

// Keep only the public presentation of identity fields. Raw IDs, link payloads
// and secrets must never become clipboard data through the value viewer.
fn private_name(name: &str) -> bool {
    name.split(['_', '-', '.']).any(|part| {
        ["key", "apikey", "meta", "metadata", "password", "passwd", "secret", "token", "пароль"]
            .iter()
            .any(|keyword| part.eq_ignore_ascii_case(keyword))
    })
}

// Called only while preparing a JSON preview. The render path can check
// the cached preview instead of traversing the document in every frame.
fn public_json(value: &Value) -> bool {
    match value {
        Value::Object(fields) => value["visible"] != false && value["disabled"] != true && value["soft_disabled"] != true
            && fields.iter().all(|(name, child)| {
                !private_name(name) && !matches!(name.as_str(), "ref" | "action" | "href" | "iframe" | "link" | "url")
                    && public_json(child)
            }),
        Value::Array(items) => items.iter().all(public_json),
        _ => true,
    }
}

impl Cell {
    // A server caption is independent of select access. Never reconstruct it from a denied or edited raw value.
    pub(in crate::workbench::ozma) fn current_pun(&self) -> Option<&str> {
        self.pun.as_deref().filter(|label| !self.dirty && !label.is_empty())
    }
}

impl Model {
    fn text_control(&self, row: usize, col: usize) -> bool {
        matches!(self.control(row, col), "" | "static_text" | "codeeditor" | "text" | "multiline" | "markdown" | "wysiwyg")
    }

    pub(in crate::workbench::ozma) fn field_caption(&self, row: Option<usize>, col: usize) -> &str {
        let attr = |key: &str| match row {
            Some(row) => self.attr(row, col, key),
            None => self.column_attrs[col].get(key).unwrap_or(&self.attrs[key]),
        };
        let caption = attr("caption");
        if caption == false || attr("show_caption") == false {
            return "Value";
        }
        if let Some(label) = self.user_label(caption).filter(|s| !s.trim().is_empty()) {
            return label;
        }
        // Field::input_label never uses a static text column's internal name.
        if row.is_some_and(|row| self.control(row, col) == "static_text") {
            return "Value";
        }
        self.column_info[col]["name"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("Value")
    }

    fn projected_label(&self, row: usize, col: usize) -> Option<&str> {
        let cell = &self.rows[row][col];
        self.mapped(col, "text", self.value(row, col)).and_then(label)
            .or_else(|| self.labels.get(cell.field.as_ref()?).map(String::as_str))
            .or_else(|| (!cell.dirty).then_some(cell.pun.as_deref()).flatten())
    }

    pub(in crate::workbench::ozma) fn public_field(&self, row: usize, col: usize) -> bool {
        let cell = &self.rows[row][col];
        let info = &self.column_info[col];
        let visible = self.attr(row, col, "visible");
        !(cell.media.is_some()
            || self.deleted(row)
            || !self.text_control(row, col)
            || !cell.dirty && cell.pun.is_some() && matches!(info["punType"]["type"].as_str(), Some("json" | "array"))
            || !matches!(self.attr(row, col, "text_type").as_str(), None | Some("" | "text" | "multiline" | "codeeditor" | "markdown" | "wysiwyg"))
            || !cell.select_allowed
            || [info["name"].as_str(), info["mainField"]["name"].as_str(), cell.field.as_ref().map(|field| field.1.as_str())]
                .into_iter().flatten().any(private_name)
            || visible == false || visible == 0 || visible == "" || self.column_attrs[col]["visible"] == false
            || self.attr(row, col, "soft_disabled") == true
            || [&cell.attrs, &self.column_attrs[col], &self.row_attrs[row], &self.attrs].iter().any(|a| {
                a["hidden"] == true || a["disabled"] == true || a["password"] == true || a["sensitive"] == true
                    || self.attrs["type"] != "form" && a["soft_disabled"] == true
            }))
    }

    pub(in crate::workbench::ozma) fn inspectable(&self, row: usize, col: usize) -> bool {
        let cell = &self.rows[row][col];
        if cell.display.is_empty() || !self.public_field(row, col) {
            return false;
        }
        let info = &self.column_info[col];
        let value = self.value(row, col);
        if value.is_null() || value.as_str() == Some("") {
            return false;
        }
        match cell.kind["type"].as_str() {
            Some("json") => cell.rich.is_some(),
            Some("array") => value.as_array().is_some_and(|items| !items.is_empty())
                && matches!(cell.kind["subtype"]["type"].as_str(), Some("string" | "enum" | "reference" | "int" | "bigint" | "decimal" | "bool" | "date" | "datetime" | "localdatetime")),
            Some("reference") => self.projected_label(row, col).is_some(),
            Some("string" | "enum") => value.is_string(),
            Some("int" | "bigint" | "decimal") => (value.is_number() || value.is_string()) && info["name"] != "id"
                && (info["punType"].is_null() || !cell.dirty && cell.pun.is_some()),
            _ => false,
        }
    }

    // Materialize only the requested field, never a row or the whole UserView.
    pub(in crate::workbench::ozma) fn inspection_text(&self, row: usize, col: usize) -> Option<String> {
        if !self.inspectable(row, col) {
            return None;
        }
        let cell = &self.rows[row][col];
        let value = self.value(row, col);
        match cell.kind["type"].as_str()? {
            "array" => {
                let references = cell.kind["subtype"]["type"] == "reference";
                let names = self.names.get(&(row, col));
                let mut text = String::new();
                for (index, item) in value.as_array()?.iter().enumerate() {
                    if index != 0 {
                        text.push('\n');
                    }
                    if item.is_object() || item.is_array() {
                        return None;
                    }
                    if references && !item.as_i64().is_some_and(|id| names.is_some_and(|map| map.contains_key(&id)))
                        && self.mapped(col, "text", item).and_then(label).is_none()
                    {
                        text.push_str("Unresolved Reference");
                    } else {
                        text.push_str(&self.array_label(row, col, item));
                    }
                }
                Some(text)
            }
            _ if let Some(label) = self.projected_label(row, col) => Some(label.to_owned()),
            "json" => serde_json::to_string_pretty(value).ok(),
            "reference" => None,
            _ => Some(display(value)),
        }
    }

    pub fn control(&self, row: usize, col: usize) -> &str {
        self.attr(row, col, "control")
            .as_str()
            .or_else(|| self.attr(row, col, "column_type").as_str())
            .unwrap_or("")
    }

    pub fn mapped<'a>(&'a self, col: usize, key: &str, raw: &Value) -> Option<&'a Value> {
        mapping(&self.column_info[col], key, raw)
    }

    pub fn enum_label(&self, col: usize, value: &Value) -> String {
        self.enum_label_text(col, value).into_owned()
    }

    pub(super) fn enum_label_text<'a>(&'a self, col: usize, value: &'a Value) -> std::borrow::Cow<'a, str> {
        self.mapped(col, "text", value)
            .and_then(label)
            .or_else(|| value.as_str())
            .map(std::borrow::Cow::Borrowed)
            .unwrap_or_else(|| std::borrow::Cow::Owned(display(value)))
    }

    pub(super) fn calendar_format(&self, row: usize, col: usize) -> CalendarFormat {
        CalendarFormat::new(self.locale(), self.attr(row, col, "show_seconds") == true)
    }

    fn formatted(&self, row: usize, col: usize, layout: Option<&str>) -> String {
        let cell = &self.rows[row][col];
        let value = self.value(row, col);
        if value.is_null() {
            return String::new();
        }
        if layout != Some("timeline")
            && let Some(mapped) = self.mapped(col, "text", value).and_then(label)
        {
            return mapped.into();
        }
        let signed = self.attr(row, col, "number_sign") == "except_zero";
        let format = self.attr(row, col, "number_format").as_str();
        // Board.vue and Timeline.vue pass no format, which leaves their numbers raw. One value reads alike everywhere here.
        if cell.kind["type"] != "reference"
            && let Some(amount) = value.as_f64()
            && (signed || format.is_some())
        {
            if let Some(region) = Region::of(self.locale()).for_number(format.unwrap_or("auto")) {
                return number(amount, region, self.attr(row, col, "fraction_digits").as_u64(), signed);
            }
        }
        if let Some(text) = cell.field.as_ref().and_then(|f| self.labels.get(f)) {
            return text.clone();
        }
        // Directory labels can supersede individual names in an array pun.
        let pun = cell.pun.as_deref().filter(|_| !cell.dirty);
        if let Some(text) = pun
            && !(value.is_array() && self.names.contains_key(&(row, col)))
        {
            return text.to_owned();
        }
        match cell.kind["type"].as_str() {
            Some(kind @ ("date" | "datetime" | "localdatetime")) => {
                if let Some(text) = value.as_str().and_then(|raw| self.calendar_format(row, col).text(kind, raw)) {
                    return text;
                }
            }
            Some("interval") => return super::interval_text(value),
            Some("array") => {
                if cell.kind["subtype"]["type"] == "string" && super::super::Layout::from_attrs(&self.attrs) == super::super::Layout::Table {
                    return crate::contextkey::js_string(Some(value));
                }
                if let Some(values) = value.as_array() {
                    let separator = if pun.is_some() { "," } else { ", " };
                    return values.iter().map(|v| self.array_label(row, col, v)).collect::<Vec<_>>().join(separator);
                }
            }
            Some("json") => return value.to_string(),
            // Without number_format there are no groups, but one form writes its decimals one way.
            Some("decimal") => return self.decimal_text(row, col, value),
            _ => {}
        }
        display(value)
    }

    // How the cell writes numbers: its number_format, else the reader's region.
    pub(super) fn number_region(&self, row: usize, col: usize) -> Region {
        let region = Region::of(self.locale());
        self.attr(row, col, "number_format").as_str().and_then(|style| region.for_number(style)).unwrap_or(region)
    }

    pub(super) fn decimal_text(&self, row: usize, col: usize, value: &Value) -> String {
        let mut text = display(value);
        let decimal = self.number_region(row, col).decimal;
        if decimal != '.' && let Some(at) = text.find('.') {
            text.replace_range(at..at + 1, decimal.encode_utf8(&mut [0; 4]));
        }
        text
    }

    pub(super) fn format_cell(&mut self, row: usize, col: usize) {
        if !self.rows[row][col].select_allowed {
            // A public caption can survive a denied reference. Keep the original value
            // for writes but never feed it to mappings, previews or card formatting.
            let cell = &mut self.rows[row][col];
            cell.display = cell.current_pun().map(str::to_owned).unwrap_or_else(|| crate::nls::localize_key(None, "Restricted Value").into_owned());
            cell.card_text = None;
            cell.amount = None;
            cell.rich = None;
            cell.media = None;
            self.rows[row][col].fitted_width = self.fitted_width(row, col, &self.rows[row][col].display);
            return;
        }
        let mut display = self.formatted(row, col, None);
        // Switching to a table or opening a card as a form always uses the normal display text.
        let layout = self.attrs["type"].as_str();
        // Timeline.vue reads the punned text directly, without the column's mapping.
        let card_text = if layout == Some("timeline") && self.mapped(col, "text", self.value(row, col)).is_some() {
            let card = self.formatted(row, col, layout);
            (card != display).then(|| card.into_boxed_str())
        } else if matches!(layout, Some("board" | "timeline")) && self.rows[row][col].kind["type"] == "bool"
            && let Some(on) = self.value(row, col).as_bool() && display == on.to_string()
        {
            Some(crate::nls::localize_key(None, if on { "Yes" } else { "No" }).into())
        } else {
            None
        };
        let kind = &self.rows[row][col].kind;
        let media = super::super::media::prepare(
            self.control(row, col),
            self.value(row, col),
            kind.get("entity").unwrap_or(&self.main),
            self.attr(row, col, "format").as_str(),
        );
        let text_type = self.attr(row, col, "text_type").as_str();
        let json = kind["type"] == "json" && self.text_control(row, col);
        let projected = json && self.projected_label(row, col).is_some();
        let rich = if json && !projected && (!self.attr(row, col, "link").is_null() || !public_json(self.value(row, col))) {
            display = "Restricted Value".into();
            None
        } else if self.control(row, col) == "iframe" {
            super::super::markup::preview(self, row, col)
        } else if matches!(text_type, Some("markdown" | "wysiwyg")) {
            let (body, compact) = Preview::note(&display);
            if let Some(compact) = compact {
                display = compact;
            }
            Some(std::sync::Arc::new(body))
        } else {
            match text_type {
                Some("codeeditor") => Some(vec![crate::markdown::Block::Code {
                    language: self.attr(row, col, "language").as_str().filter(|s| !s.is_empty()).unwrap_or("sql").to_owned(),
                    text: preview(&display).into_owned(),
                }]),
                _ if json => Some(vec![crate::markdown::Block::Code {
                    language: "json".into(),
                    text: if projected {
                        preview(&display).into_owned()
                    } else {
                        preview(&serde_json::to_string_pretty(self.value(row, col)).unwrap_or_default()).into_owned()
                    },
                }]),
                _ => None,
            }
            .map(Preview::plain)
            .map(std::sync::Arc::new)
        };
        let amount = match self.attr(row, col, "editorial_amount_sign").as_str() {
            Some(sign @ ("positive" | "negative")) if self.attr(row, col, "number_sign") != "except_zero" && matches!(kind["type"].as_str(), Some("int" | "decimal")) => {
                self.value(row, col).as_f64().map(|raw| {
                    let value = if raw > 0. && sign == "negative" { -raw } else { raw };
                    if value == 0. {
                        "0".to_string()
                    } else {
                        number(value, Region::of("ru"), self.attr(row, col, "fraction_digits").as_u64(), true)
                    }
                })
            }
            _ => None,
        };
        let fitted_width = self.fitted_width(row, col, &display);
        let cell = &mut self.rows[row][col];
        cell.fitted_width = fitted_width;
        cell.amount = amount;
        cell.card_text = card_text;
        cell.rich = rich;
        cell.display = display;
        cell.media = media;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mapped_labels_and_numbers_never_replace_raw_values() {
        let mut data = super::super::tests::response();
        data["info"]["columns"][0]["cellAttributeTypes"] = json!({"text":{"mapping":{"entries":[{"when":9,"value":"Nine mapped"}]}}});
        data["result"]["columnAttributes"] = json!([{},{"number_format":"ru","fraction_digits":2,"number_sign":"except_zero"}]);
        let mut model = Model::parse(&data).unwrap();
        assert_eq!(model.rows[0][0].display, "Nine mapped");
        model.edit(0, 1, Some("1520")).unwrap();
        assert_eq!(model.rows[0][1].display, "+1\u{a0}520,00");
        assert_eq!(model.operations()[0]["fields"]["weight"], 1520);
    }

    #[test]
    fn cards_use_mappings_events_use_puns_and_both_use_the_number_format() {
        let mut data = super::super::tests::response();
        data["info"]["columns"][0]["cellAttributeTypes"] = json!({"text":{"mapping":{"entries":[{"when":9,"value":"Mapped"}]}}});
        data["result"]["columnAttributes"] = json!([{},{"number_format":"ru","fraction_digits":2}]);
        data["result"]["rows"][0]["values"][1]["value"] = json!(12500.5);
        for (layout, label) in [("board", "Mapped"), ("timeline", "Nine")] {
            data["result"]["attributes"]["type"] = layout.into();
            let model = Model::parse(&data).unwrap();
            assert_eq!(model.rows[0][0].card_text(), label);
            assert_eq!(model.rows[0][1].card_text(), "12\u{a0}500,50");
            assert_eq!(model.rows[0][0].display, "Mapped");
            assert_eq!(model.rows[0][1].display, "12\u{a0}500,50");
        }
    }

    #[test]
    fn editorial_amount_direction_does_not_mutate_values_or_double_signs() {
        let mut data = super::super::tests::response();
        data["result"]["columnAttributes"] = json!([{"editorial_amount_sign":"negative"},{"editorial_amount_sign":"negative","number_sign":"except_zero"}]);
        let mut model = Model::parse(&data).unwrap();
        model.edit(0, 0, Some("7500")).unwrap();
        assert_eq!(model.rows[0][0].amount.as_deref(), Some("−7\u{a0}500"));
        assert!(model.rows[0][1].amount.is_none());
        assert_eq!(model.value(0, 0), 7500);
    }
}

#[cfg(test)]
#[test]
fn a_moment_is_written_as_the_region_writes_it() {
    let moment = "2026-03-16T14:06:09".parse().unwrap();
    let written = |locale, seconds| CalendarFormat::new(locale, seconds).moment(moment);
    assert_eq!([written("ru", false), written("en_US@rg=ruzzzz", true), written("en-US", false)], ["16.03.2026 14:06", "16.03.2026 14:06:09", "03/16/2026 2:06 PM"]);
}
