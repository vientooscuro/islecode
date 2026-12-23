//! The results grid's logic without a view: the port of the Databases extension's grid.js.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::ops::Range;
use std::sync::LazyLock;

use icu_collator::options::{CollatorOptions, Strength};
use icu_collator::preferences::CollationNumericOrdering;
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};
use serde_json::Value;

#[cfg(test)]
mod tests;

/// `None` is NULL.
pub(super) type Cell = Option<Box<str>>;

#[derive(Debug, Default)]
pub(super) struct Table {
    pub columns: Vec<String>,
    /// One per column, `None` where the engine declares no type.
    pub types: Vec<Option<String>>,
    pub rows: Vec<Vec<Cell>>,
}

impl Table {
    /// The worker's `{columns, types, rows}`. Every row gets one cell per column.
    pub fn parse(result: &Value) -> Self {
        let list = |key: &str| result[key].as_array().map_or(&[][..], Vec::as_slice);
        let columns: Vec<String> = list("columns").iter().map(|name| text(name).unwrap_or_default().into()).collect();
        let types = list("types");
        let types = (0..columns.len()).map(|c| types.get(c).and_then(Value::as_str).filter(|kind| !kind.is_empty()).map(str::to_owned)).collect();
        let rows = list("rows").iter().map(|row| (0..columns.len()).map(|c| row.get(c).and_then(text)).collect()).collect();
        Self { columns, types, rows }
    }

    pub fn is_numeric(&self, column: usize) -> bool {
        is_numeric(self.types[column].as_deref(), &self.rows, column)
    }
}

fn text(value: &Value) -> Cell {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.as_str().into()),
        other => Some(other.to_string().into()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Sort {
    pub column: usize,
    pub descending: bool,
}

/// Three states per column: ascending, descending, unsorted.
pub(super) fn next_sort(sort: Option<Sort>, column: usize) -> Option<Sort> {
    match sort {
        Some(Sort { column: sorted, descending }) if sorted == column => (!descending).then_some(Sort { column, descending: true }),
        _ => Some(Sort { column, descending: false }),
    }
}

fn is_numeric_type(kind: &str) -> bool {
    const NUMERIC: [&str; 21] = [
        "tinyint", "smallint", "mediumint", "int", "int2", "int4", "int8", "integer", "bigint", "long", "serial", "decimal", "numeric", "float", "float4",
        "float8", "double", "real", "money", "oid", "year",
    ];
    let end = kind.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(kind.len());
    !kind[end..].starts_with('[') && NUMERIC.iter().any(|name| kind[..end].eq_ignore_ascii_case(name))
}

/// A declared type decides. Without one, every value has to look like a number.
pub(super) fn is_numeric(kind: Option<&str>, rows: &[Vec<Cell>], column: usize) -> bool {
    if let Some(kind) = kind {
        return is_numeric_type(kind);
    }
    let mut values = rows.iter().filter_map(|row| row[column].as_deref()).filter(|value| !value.is_empty()).peekable();
    values.peek().is_some() && values.all(|value| Number::parse(value).is_some())
}

/// A decimal compared digit by digit: a double loses the last digits of 64-bit keys, and mixing exact with rounded
/// comparisons is no total order.
#[derive(Clone, Copy)]
struct Number<'a> {
    /// -2 to 3: negative infinity, negative, zero, positive, infinity, not a number.
    class: i8,
    /// The value is 0.`digits` times ten to this power.
    exponent: i64,
    /// From the first digit that is not 0 to the last, perhaps with the point between them.
    digits: &'a str,
}

impl<'a> Number<'a> {
    fn special(class: i8) -> Self {
        Self { class, exponent: 0, digits: "" }
    }

    /// `-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?`
    fn parse(text: &'a str) -> Option<Self> {
        let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
        let (negative, rest) = text.strip_prefix('-').map_or((false, text), |rest| (true, rest));
        let (mantissa, power) = match rest.find(['e', 'E']) {
            Some(at) => {
                let power = &rest[at + 1..];
                let (down, size) = power.strip_prefix('-').map_or((false, power.strip_prefix('+').unwrap_or(power)), |size| (true, size));
                if size.is_empty() || !digits(size) {
                    return None;
                }
                let size = size.parse::<i64>().unwrap_or(i64::MAX);
                (&rest[..at], if down { -size } else { size })
            }
            None => (rest, 0),
        };
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        if whole.len() + fraction.len() == 0 || !digits(whole) || !digits(fraction) {
            return None;
        }
        let Some(first) = mantissa.find(|c| c != '0' && c != '.') else { return Some(Self::special(0)) };
        let exponent = if first < whole.len() { (whole.len() - first) as i64 } else { (whole.len() + 1) as i64 - first as i64 };
        Some(Self {
            class: if negative { -1 } else { 1 },
            exponent: exponent.saturating_add(power),
            digits: mantissa[first..].trim_end_matches(['0', '.']),
        })
    }

    /// What JavaScript's `Number()` reads, with the values that are no numbers last.
    fn read(text: &'a str) -> Self {
        let text = text.trim();
        let text = text.strip_prefix('+').filter(|rest| !rest.starts_with('-')).unwrap_or(text);
        match text {
            "" => Self::special(0),
            "Infinity" => Self::special(2),
            "-Infinity" => Self::special(-2),
            _ => Self::parse(text).unwrap_or(Self::special(3)),
        }
    }

    fn compare(&self, other: &Self) -> Ordering {
        fn digits(text: &str) -> impl Iterator<Item = u8> {
            text.bytes().filter(|&b| b != b'.')
        }
        self.class.cmp(&other.class).then_with(|| {
            let size = self.exponent.cmp(&other.exponent).then_with(|| digits(self.digits).cmp(digits(other.digits)));
            if self.class < 0 { size.reverse() } else { size }
        })
    }
}

/// `Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`.
static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    let mut preferences = CollatorPreferences::default();
    preferences.numeric_ordering = Some(CollationNumericOrdering::True);
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Primary);
    Collator::try_new(preferences, options).expect("the root collation is compiled in")
});

/// Whether `value` in lower case contains `needle`. `scratch` keeps its allocation between cells.
fn contains(value: &str, needle: &str, scratch: &mut String) -> bool {
    if !value.is_ascii() {
        return value.to_lowercase().contains(needle);
    }
    scratch.clear();
    scratch.push_str(value);
    scratch.make_ascii_lowercase();
    scratch.contains(needle)
}

/// Indices of the rows to show. NULL stays last in both directions.
pub(super) fn arrange(table: &Table, filter: &str, sort: Option<Sort>) -> Vec<u32> {
    let needle = filter.to_lowercase();
    let mut scratch = String::new();
    let shown = |row: &Vec<Cell>| needle.is_empty() || row.iter().any(|cell| contains(cell.as_deref().unwrap_or("null"), &needle, &mut scratch));
    let mut order: Vec<u32> = table.rows.iter().map(shown).enumerate().filter_map(|(i, shown)| shown.then_some(i as u32)).collect();
    let Some(Sort { column, descending }) = sort.filter(|sort| sort.column < table.columns.len()) else { return order };
    let directed = |ordering: Ordering| if descending { ordering.reverse() } else { ordering };
    let value = |i: u32| table.rows[i as usize][column].as_deref();
    if table.is_numeric(column) {
        let mut keys: Vec<(Option<Number>, u32)> = order.iter().map(|&i| (value(i).map(Number::read), i)).collect();
        keys.sort_by(|(a, _), (b, _)| nulls_last(a.as_ref(), b.as_ref(), |a, b| directed(a.compare(b))));
        order.clear();
        order.extend(keys.into_iter().map(|(_, i)| i));
    } else {
        order.sort_by(|&a, &b| nulls_last(value(a), value(b), |a, b| directed(COLLATOR.compare(a, b))));
    }
    order
}

fn nulls_last<T>(a: Option<T>, b: Option<T>, compare: impl FnOnce(T, T) -> Ordering) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => compare(a, b),
        (a, b) => a.is_none().cmp(&b.is_none()),
    }
}

fn shown<'a>(table: &'a Table, order: &'a [u32]) -> impl Iterator<Item = &'a [Cell]> {
    order.iter().map(|&row| table.rows[row as usize].as_slice())
}

/// An unquoted empty field is NULL, as in PostgreSQL's COPY.
pub(super) fn to_csv(table: &Table, order: &[u32]) -> String {
    fn line<'a>(out: &mut String, cells: impl Iterator<Item = Option<&'a str>>) {
        for (i, value) in cells.enumerate() {
            if i > 0 {
                out.push(',');
            }
            let Some(value) = value else { continue };
            // JavaScript's `\s` has the byte order mark too.
            let space = |c: char| c.is_whitespace() || c == '\u{feff}';
            if value.is_empty() || value.contains(['"', ',', '\r', '\n']) || value.starts_with(space) || value.ends_with(space) {
                out.push('"');
                for (i, part) in value.split('"').enumerate() {
                    if i > 0 {
                        out.push_str("\"\"");
                    }
                    out.push_str(part);
                }
                out.push('"');
            } else {
                out.push_str(value);
            }
        }
        out.push_str("\r\n");
    }
    let mut out = String::new();
    line(&mut out, table.columns.iter().map(|name| Some(name.as_str())));
    for row in shown(table, order) {
        line(&mut out, row.iter().map(Option::as_deref));
    }
    out
}

pub(super) fn to_markdown(table: &Table, order: &[u32]) -> String {
    fn line<'a>(out: &mut String, cells: impl Iterator<Item = &'a str>) {
        out.push('|');
        for value in cells {
            out.push(' ');
            let mut chars = value.chars().peekable();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => out.push_str("\\\\"),
                    '|' => out.push_str("\\|"),
                    '\r' => {
                        chars.next_if_eq(&'\n');
                        out.push_str("<br>");
                    }
                    '\n' => out.push_str("<br>"),
                    c => out.push(c),
                }
            }
            out.push_str(" |");
        }
        out.push('\n');
    }
    let mut out = String::new();
    line(&mut out, table.columns.iter().map(String::as_str));
    out.push('|');
    out.extend(table.columns.iter().map(|_| " --- |"));
    out.push('\n');
    for row in shown(table, order) {
        line(&mut out, row.iter().map(|cell| cell.as_deref().unwrap_or("NULL")));
    }
    out
}

/// Whether JavaScript prints the double nearest to `text` as `text`: it is then a JSON number that keeps every digit.
fn is_exact_number(text: &str) -> bool {
    let Some(number) = text.parse::<f64>().ok().filter(|number| number.is_finite() && Number::parse(text).is_some()) else { return false };
    if number == 0. {
        text == "0"
    } else if (1e-6..1e21).contains(&number.abs()) {
        number.to_string() == text
    } else {
        let printed = format!("{number:e}");
        printed == text || printed.replacen('e', "e+", 1) == text && number.abs() >= 1e21
    }
}

fn push_json_string(out: &mut String, text: &str) {
    out.push_str(&serde_json::to_string(text).expect("a string is always JSON"));
}

/// Numbers become JSON numbers only when that keeps every digit.
pub(super) fn to_json(table: &Table, order: &[u32]) -> String {
    let mut taken: HashSet<String> = table.columns.iter().cloned().collect();
    let mut seen = HashSet::new();
    let names: Vec<String> = table
        .columns
        .iter()
        .map(|name| {
            let mut unique = name.clone();
            if !seen.insert(name.as_str()) {
                let free = |n: usize| Some(format!("{name}_{n}")).filter(|name| !taken.contains(name));
                unique = (2..).find_map(free).expect("some suffix is free");
                taken.insert(unique.clone());
            }
            let mut key = String::new();
            push_json_string(&mut key, &unique);
            key
        })
        .collect();
    let numeric: Vec<bool> = table.types.iter().map(|kind| kind.as_deref().is_some_and(is_numeric_type)).collect();
    if order.is_empty() {
        return "[]".into();
    }
    let mut out = String::from("[");
    for (i, row) in shown(table, order).enumerate() {
        out.push_str(if i > 0 { ",\n  {" } else { "\n  {" });
        for (c, cell) in row.iter().enumerate() {
            out.push_str(if c > 0 { ",\n    " } else { "\n    " });
            out.push_str(&names[c]);
            out.push_str(": ");
            match cell.as_deref() {
                None => out.push_str("null"),
                Some(value) if numeric[c] && is_exact_number(value) => out.push_str(value),
                Some(value) => push_json_string(&mut out, value),
            }
        }
        out.push_str(if row.is_empty() { "}" } else { "\n  }" });
    }
    out.push_str("\n]");
    out
}

/// The text of the cell inspector: JSON on several lines, everything else as it is.
pub(super) fn pretty(value: &Cell) -> String {
    let Some(value) = value.as_deref() else { return "NULL".into() };
    if value.trim_start().starts_with(['{', '[']) && let Some(json) = reindent(value) { json } else { value.into() }
}

const MAX_DEPTH: usize = 128;
const MAX_PRETTY: usize = 1 << 20;

/// `JSON.stringify(JSON.parse(json), null, 2)`, but a number keeps the digits it has in the database.
/// None past the limits: a cell of nested brackets would grow with the square of its length.
fn reindent(json: &str) -> Option<String> {
    serde_json::from_str::<serde::de::IgnoredAny>(json).ok()?;
    let mut out = String::with_capacity(json.len() * 2);
    let mut depth = 0;
    let line = |out: &mut String, depth: usize| {
        out.push('\n');
        out.extend(std::iter::repeat_n("  ", depth));
    };
    let mut rest = json.trim_start();
    while let Some(c) = rest.chars().next() {
        if depth > MAX_DEPTH || out.len() > MAX_PRETTY {
            return None;
        }
        let mut end = c.len_utf8();
        match c {
            '"' => {
                let bytes = rest.as_bytes();
                while bytes[end] != b'"' {
                    end += if bytes[end] == b'\\' { 2 } else { 1 };
                }
                end += 1;
                match serde_json::from_str::<String>(&rest[..end]) {
                    Ok(text) => push_json_string(&mut out, &text),
                    // Half of a surrogate pair has no Rust string.
                    Err(_) => out.push_str(&rest[..end]),
                }
            }
            '{' | '[' => {
                out.push(c);
                let inside = rest[end..].trim_start();
                if inside.starts_with(['}', ']']) {
                    out.push(if c == '{' { '}' } else { ']' });
                    rest = &inside[1..];
                    rest = rest.trim_start();
                    continue;
                }
                depth += 1;
                line(&mut out, depth);
            }
            '}' | ']' => {
                depth -= 1;
                line(&mut out, depth);
                out.push(c);
            }
            ',' => {
                out.push(c);
                line(&mut out, depth);
            }
            ':' => out.push_str(": "),
            c => out.push(c),
        }
        rest = rest[end..].trim_start();
    }
    Some(out)
}

/// One line of at most `limit` characters, so a cell of 32K is never shaped.
pub(super) fn one_line(text: &str, limit: usize) -> String {
    let mut chars = text.chars();
    let mut line: String = chars.by_ref().take(limit).map(|c| if c.is_control() { ' ' } else { c }).collect();
    if chars.next().is_some() {
        line.push('…');
    }
    line
}

/// The grid's font is monospaced, so the longest text gives the width.
pub(super) fn fit_width(rows: &[Vec<Cell>], column: usize, header: &str, kind: Option<&str>, char_width: f32, max: f32) -> f32 {
    let enough = (max / char_width).ceil() as usize;
    let mut length = 0;
    for row in rows {
        length = length.max(match &row[column] {
            None => 4,
            // No text has more characters than bytes.
            Some(value) if value.len() <= length => 0,
            Some(value) => value.chars().take(enough).count(),
        });
        if length >= enough {
            break;
        }
    }
    // The header leaves room for the sort arrow.
    length = length.max(header.chars().count() + 2).max(kind.map_or(0, |kind| kind.chars().count()));
    ((length as f32 * char_width).ceil() + 20.).max(64.).min(max)
}

/// Column left edges, with the total width last.
pub(super) fn offsets(widths: &[f32]) -> Vec<f32> {
    let mut edges = Vec::with_capacity(widths.len() + 1);
    edges.push(0.);
    edges.extend(widths.iter().scan(0., |edge, width| {
        *edge += width;
        Some(*edge)
    }));
    edges
}

/// The columns that intersect a viewport, with `over` more on each side.
pub(super) fn visible_columns(edges: &[f32], scroll: f32, width: f32, over: usize) -> Range<usize> {
    let count = edges.len() - 1;
    let first = edges[1..].partition_point(|&right| right <= scroll);
    let end = edges[..count].partition_point(|&left| left < scroll + width).max(first);
    first.saturating_sub(over)..(end + over).min(count)
}

pub(super) fn visible_rows(count: usize, height: f32, scroll: f32, viewport: f32, over: usize) -> Range<usize> {
    let end = (((scroll + viewport) / height).ceil() as usize + over).min(count);
    ((scroll / height).floor() as usize).saturating_sub(over).min(end)..end
}

/// The catalog object a `schema.table.column` reference points at.
pub(super) fn find_reference(items: &[Value], reference: &str) -> Option<usize> {
    let target = reference.rsplit_once('.').map_or(reference, |(target, _)| target);
    items.iter().position(|item| {
        let name = item["name"].as_str().unwrap_or_default();
        matches!(item["kind"].as_str(), Some("Table" | "View" | "Entity" | "Collection"))
            && match item["schema"].as_str().filter(|schema| !schema.is_empty()) {
                Some(schema) => target.strip_prefix(schema).and_then(|rest| rest.strip_prefix('.')) == Some(name),
                None => target == name,
            }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum AskKind {
    Results,
    Error,
    Structure,
    /// How to make it faster, with the milliseconds it took where they are known. Without a query it is a UserView.
    Slow(Option<u64>),
}

/// A result that took this many milliseconds is offered for analysis.
const SLOW: f64 = 1000.;

/// `elapsed` as the page shows it, when it is worth an analysis.
pub(super) fn slow(elapsed: &str) -> Option<u64> {
    elapsed.parse::<f64>().ok().filter(|elapsed| elapsed.is_finite() && *elapsed > SLOW).map(|elapsed| elapsed as u64)
}

/// A draft never carries row values: an error reaches it only as the hint the worker made.
pub(in crate::workbench) fn ask_draft(kind: AskKind, object: &str, query: &str, hint: Option<&str>) -> String {
    const QUERY_LIMIT: usize = 4000;
    let subject = if object.is_empty() { String::new() } else { format!(" on {object}") };
    let code = match query.char_indices().nth(QUERY_LIMIT) {
        _ if query.is_empty() => String::new(),
        Some((end, _)) => format!("\n\n```\n{}\n…\n```", &query[..end]),
        None => format!("\n\n```\n{query}\n```"),
    };
    match kind {
        AskKind::Structure => format!("Explain the structure of {object} and how it relates to other tables."),
        AskKind::Error => {
            let hint = hint.unwrap_or("The request failed.");
            format!("This query{subject} failed:{code}\n\nError: {hint}\n\nExplain why and suggest a fix.")
        }
        AskKind::Results => format!("Help me analyze the results of this query{subject}:{code}"),
        AskKind::Slow(elapsed) => {
            let what = if query.is_empty() { format!("the UserView {object}") } else { format!("this query{subject}") };
            let took = elapsed.filter(|ms| *ms as f64 > SLOW).map(|ms| format!(", which took {:.1} s,", ms as f64 / 1000.)).unwrap_or_default();
            let end = if query.is_empty() { "." } else { ":" };
            format!("Look at the plan of {what}{took} and suggest how to make it faster{end}{code}")
        }
    }
}
