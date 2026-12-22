//! The rows of one agent query, held in memory only: their compact storage, the exports, the chart they can draw
//! and what the agent learns about them.
use super::super::agent_runtime::{Query, Source, ViewKind};
use super::query_view::source_names;
use gpui::{SharedString, UniformListScrollHandle};
use serde_json::{Value, json};
use std::{
    cell::{Cell, OnceCell},
    rc::Rc,
    sync::Arc,
};

pub(super) const MAX_ROWS: usize = 1000;
/// One card's text. The rows after it are cut and the card says so.
const MAX_CARD: usize = 4 * 1024 * 1024;
const MAX_SESSION: usize = 8 * 1024 * 1024;
const MAX_CARDS: usize = 12;
const MAX_BARS: usize = 200;
const SHARED_ROWS: usize = 100;
const SHARED_BYTES: usize = 32 * 1024;
const SHARED_CELL: usize = 2 * 1024;
const NULL: u32 = 1 << 31;
const SAMPLE_ROWS: usize = 50;

pub(super) struct Column {
    pub name: SharedString,
    pub kind: Option<String>,
    pub numeric: bool,
    /// The longest of the first cells, which the table measures for the column's width.
    pub sample: SharedString,
}

/// One text with the end of each cell, so a thousand rows are three allocations.
pub(super) struct Rows {
    pub columns: Vec<Column>,
    pub count: usize,
    pub truncated: bool,
    pub elapsed: f64,
    text: String,
    ends: Vec<u32>,
}

pub(super) struct Series {
    pub name: SharedString,
    pub column: usize,
    pub values: Vec<Option<f64>>,
}

pub(super) struct Plot {
    pub bars: bool,
    pub labels: Vec<SharedString>,
    pub series: Vec<Series>,
    pub min: f64,
    pub max: f64,
    pub step: f64,
}

pub(super) enum Figure {
    Plot(Plot),
    Stat(Vec<(SharedString, SharedString)>),
}

/// The rows a joined query read from one of its inputs.
pub(super) struct Read {
    pub name: String,
    pub count: u64,
    pub truncated: bool,
}

pub(super) struct Loaded {
    pub rows: Rows,
    pub inputs: Vec<Read>,
    pub figure: Option<Figure>,
    /// Why the rows show as a table instead of the figure the agent asked for.
    fallback: Option<&'static str>,
}

pub(super) enum State {
    Ready(Arc<Loaded>),
    /// Older than the session's budget: Run Again reads the rows anew.
    Released,
    /// A board's card nobody has refreshed yet.
    Unread,
}

pub(super) struct Card {
    pub id: u64,
    pub query: Arc<Query>,
    /// One, or those of the inputs, which name them by their place.
    pub sources: Vec<Source>,
    pub state: State,
    pub shared: bool,
    pub figure: bool,
    pub running: bool,
    /// Why the last read failed, where no chat can say it.
    pub problem: Option<String>,
    /// The first of its databases that is not connected.
    pub missing: Option<Source>,
    /// Names the connection it waits for.
    pub connecting: Option<u64>,
    /// The user agreed to this query here. A copy keeps the answer, and a board's file cannot give it.
    pub approved: bool,
    /// Its rows were read on this computer.
    pub ran: bool,
    /// Every source was found among the connections here. Until then nobody knows whether one is production.
    pub resolved: bool,
    /// The order of the reads, not of the turns: a card run again is the newest.
    stamp: u64,
    pub scroll: UniformListScrollHandle,
    /// The left edge of each column and the end of the last.
    pub edges: OnceCell<Rc<Vec<f32>>>,
    pub hovered: Rc<Cell<Option<usize>>>,
}

fn next_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

fn number(text: &str) -> Option<f64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    // A code such as 007 is a name, not a number.
    let code = digits.len() > 1 && digits.starts_with('0') && !digits.starts_with("0.");
    (digits.starts_with(|c: char| c.is_ascii_digit()) && !code)
        .then(|| text.parse().ok())
        .flatten()
        .filter(|n: &f64| n.is_finite())
}

fn textual(kind: &str) -> bool {
    let kind = kind.to_lowercase();
    ["char", "text", "string", "uuid", "json", "date", "time", "bool", "enum"]
        .iter()
        .any(|name| kind.contains(name))
}

pub(super) fn one_line(text: &str, limit: usize) -> String {
    let mut line: String = text.chars().take(limit).map(|c| if c.is_control() { ' ' } else { c }).collect();
    if text.chars().nth(limit).is_some() {
        line.push('…');
    }
    line
}

impl Rows {
    pub fn parse(value: Value) -> Result<Self, String> {
        let Value::Object(mut reply) = value else {
            return Err("The database returned an unexpected answer.".into());
        };
        let (Some(Value::Array(names)), Some(Value::Array(records))) = (reply.remove("columns"), reply.remove("rows")) else {
            return Err("The database returned an unexpected answer.".into());
        };
        let width = names.len();
        let mut truncated = reply.get("truncated") == Some(&Value::Bool(true)) || records.len() > MAX_ROWS;
        let mut text = String::new();
        let mut ends = Vec::with_capacity(width * records.len().min(MAX_ROWS));
        let mut count = 0;
        for record in records.into_iter().take(MAX_ROWS) {
            let Value::Array(record) = record else { continue };
            let start = (text.len(), ends.len());
            let mut cells = record.into_iter();
            for _ in 0..width {
                let null = match cells.next() {
                    None | Some(Value::Null) => NULL,
                    Some(Value::String(cell)) => {
                        // Checked before the copy: one value can be larger than the whole budget.
                        if text.len() + cell.len() <= MAX_CARD {
                            text.push_str(&cell);
                        } else {
                            truncated = true;
                            break;
                        }
                        0
                    }
                    Some(other) => {
                        text.push_str(&other.to_string());
                        0
                    }
                };
                ends.push(text.len() as u32 | null);
            }
            if ends.len() - start.1 < width || text.len() > MAX_CARD {
                truncated = true;
                text.truncate(start.0);
                ends.truncate(start.1);
                break;
            }
            count += 1;
        }
        text.shrink_to_fit();
        ends.shrink_to_fit();
        let mut rows = Rows {
            columns: Vec::new(),
            count,
            truncated,
            elapsed: reply.get("elapsed").and_then(Value::as_f64).unwrap_or_default().max(0.),
            text,
            ends,
        };
        rows.columns = names
            .iter()
            .enumerate()
            .map(|(column, entry)| {
                // Each row is as wide as this list, which is assigned below.
                let cells = || (0..count).filter_map(|row| rows.cell_of(row, column, width));
                let kind = entry["type"].as_str().filter(|kind| !kind.is_empty()).map(str::to_owned);
                let sample = cells().take(SAMPLE_ROWS).max_by_key(|cell| cell.chars().take(60).count()).unwrap_or_default();
                Column {
                    name: one_line(entry["name"].as_str().unwrap_or_default(), 200).into(),
                    numeric: !kind.as_deref().is_some_and(textual) && cells().next().is_some() && cells().all(|cell| number(cell).is_some()),
                    kind,
                    sample: one_line(sample, 60).into(),
                }
            })
            .collect();
        Ok(rows)
    }

    fn cell_of(&self, row: usize, column: usize, width: usize) -> Option<&str> {
        let index = row * width + column;
        let end = *self.ends.get(index)?;
        let start = index.checked_sub(1).map_or(0, |before| self.ends[before] & !NULL);
        (end & NULL == 0).then(|| &self.text[start as usize..end as usize])
    }

    pub fn cell(&self, row: usize, column: usize) -> Option<&str> {
        self.cell_of(row, column, self.columns.len())
    }

    /// RFC 4180. A cell that looks like a formula stays as it is: the export never changes a value.
    pub fn csv(&self) -> String {
        let mut out = String::with_capacity(self.text.len() + self.ends.len() * 2);
        let field = |out: &mut String, text: &str| {
            if text.is_empty() || text.contains(['"', ',', '\n', '\r']) || text.starts_with(' ') || text.ends_with(' ') {
                out.push('"');
                out.push_str(&text.replace('"', "\"\""));
                out.push('"');
            } else {
                out.push_str(text);
            }
        };
        for row in 0..=self.count {
            for (column, heading) in self.columns.iter().enumerate() {
                if column > 0 {
                    out.push(',');
                }
                let cell = if row == 0 { Some(heading.name.as_ref()) } else { self.cell(row - 1, column) };
                // NULL is an empty field, an empty text is quoted.
                if let Some(cell) = cell {
                    field(&mut out, cell);
                }
            }
            out.push('\n');
        }
        out
    }

    pub fn markdown(&self) -> String {
        let field = |out: &mut String, text: &str| {
            let mut chars = text.chars().peekable();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => out.push_str("\\\\"),
                    '|' => out.push_str("\\|"),
                    '\r' if chars.peek() == Some(&'\n') => (),
                    '\r' | '\n' => out.push_str("<br>"),
                    _ => out.push(c),
                }
            }
        };
        let mut out = String::with_capacity(self.text.len() + self.ends.len() * 3);
        for heading in &self.columns {
            out.push_str("| ");
            field(&mut out, &heading.name);
            out.push(' ');
        }
        out.push_str("|\n");
        for heading in &self.columns {
            out.push_str(if heading.numeric { "| ---: " } else { "| --- " });
        }
        out.push_str("|\n");
        for row in 0..self.count {
            for column in 0..self.columns.len() {
                out.push_str("| ");
                field(&mut out, self.cell(row, column).unwrap_or("NULL"));
                out.push(' ');
            }
            out.push_str("|\n");
        }
        out
    }

    fn column(&self, name: &str) -> Option<usize> {
        let position = |same: &dyn Fn(&str) -> bool| self.columns.iter().position(|column| same(&column.name));
        position(&|column| column == name).or_else(|| position(&|column| column.to_lowercase() == name.to_lowercase()))
    }

    fn values(&self, column: usize) -> Vec<Option<f64>> {
        (0..self.count).map(|row| self.cell(row, column).and_then(number)).collect()
    }

    fn figure(&self, query: &Query) -> Result<Figure, &'static str> {
        let show = &query.show;
        if self.count == 0 {
            return Err("there are no rows");
        }
        let x = match &show.x {
            Some(name) if !name.is_empty() => Some(self.column(name).ok_or("the x column is missing")?),
            _ => None,
        };
        let mut y = show
            .y
            .iter()
            .map(|name| self.column(name))
            .collect::<Option<Vec<_>>>()
            .ok_or("a y column is missing")?;
        let stat = show.view == ViewKind::Stat;
        if y.is_empty() {
            let label = x.or((!stat && self.columns.len() > 1).then_some(0));
            y = (0..self.columns.len())
                .filter(|&column| Some(column) != label && self.columns[column].numeric)
                .collect();
        }
        if y.is_empty() || y.len() > 4 {
            return Err("it needs one to four numeric y columns");
        }
        if y.iter().any(|&column| !self.columns[column].numeric) {
            return Err("a y column is not numeric");
        }
        if stat {
            if self.count != 1 {
                return Err("stat needs exactly one row");
            }
            let entry = |&column: &usize| (self.columns[column].name.clone(), grouped(self.cell(0, column).unwrap_or("–")).into());
            return Ok(Figure::Stat(y.iter().map(entry).collect()));
        }
        let bars = show.view == ViewKind::Bar;
        if bars && self.count > MAX_BARS {
            return Err("a bar chart holds at most 200 rows");
        }
        if !bars && self.count < 2 {
            return Err("a line needs two rows");
        }
        let x = x.or_else(|| (0..self.columns.len()).find(|column| !y.contains(column)));
        let series: Vec<_> = y
            .into_iter()
            .map(|column| Series {
                name: self.columns[column].name.clone(),
                column,
                values: self.values(column),
            })
            .collect();
        let values = || series.iter().flat_map(|series| series.values.iter().flatten().copied());
        let (min, max) = (values().fold(f64::INFINITY, f64::min), values().fold(f64::NEG_INFINITY, f64::max));
        let (min, max, step) = axis(min, max, bars).ok_or("the values are out of range")?;
        let labels = (0..self.count).map(|row| match x {
            Some(column) => one_line(self.cell(row, column).unwrap_or("NULL"), 60).into(),
            None => (row + 1).to_string().into(),
        });
        Ok(Figure::Plot(Plot {
            bars,
            labels: labels.collect(),
            series,
            min,
            max,
            step,
        }))
    }
}

/// The ends and the step of an axis with round numbers. Bars always start at zero.
fn axis(mut min: f64, mut max: f64, bars: bool) -> Option<(f64, f64, f64)> {
    if bars || min == max || (min > 0. && min < max / 2.) {
        (min, max) = (min.min(0.), max.max(0.));
    }
    if min == max {
        max = 1.;
    }
    let rough = (max - min) / 3.;
    let power = 10f64.powf(rough.log10().floor());
    let step = [1., 2., 2.5, 5., 10.]
        .into_iter()
        .map(|unit| unit * power)
        .find(|&step| step >= rough * 0.999)?;
    let ends = ((min / step).floor() * step, (max / step).ceil() * step);
    (step.is_finite() && step > 0. && ends.0.is_finite() && ends.1.is_finite()).then_some((ends.0, ends.1, step))
}

/// A short axis label: 1.5K, 20M, 0.25.
pub(super) fn compact(value: f64) -> String {
    let size = value.abs();
    let (unit, suffix) = [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")]
        .into_iter()
        .find(|(unit, _)| size >= *unit)
        .unwrap_or((1., ""));
    if size >= 1e15 || (size > 0. && size < 1e-4) {
        return format!("{value:.1e}");
    }
    let text = format!("{:.*}", if size < 1. { 5 } else { 2 }, value / unit);
    let text = if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        &text
    };
    format!("{}{suffix}", if text == "-0" { "0" } else { text })
}

/// 1284300.5 as 1,284,300.5. The digits stay as the database wrote them.
pub(super) fn grouped(text: &str) -> String {
    let (sign, digits) = text.strip_prefix('-').map_or(("", text), |digits| ("-", digits));
    let (whole, fraction) = digits.find('.').map_or((digits, ""), |at| digits.split_at(at));
    if whole.len() < 4 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return text.to_owned();
    }
    let mut out = String::from(sign);
    for (index, digit) in whole.chars().enumerate() {
        if index > 0 && (whole.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    out.push_str(fraction);
    out
}

impl Loaded {
    pub fn new(reply: Value, query: &Query) -> Result<Self, String> {
        let read = |input: &Value| {
            Some(Read {
                name: one_line(input["name"].as_str()?, 63),
                count: input["rows"].as_u64()?,
                truncated: input["truncated"] == true,
            })
        };
        let inputs = reply["inputs"].as_array().into_iter().flatten().take(6).filter_map(read).collect();
        let rows = Rows::parse(reply)?;
        let figure = (query.show.view != ViewKind::Table).then(|| rows.figure(query));
        let fallback = figure.as_ref().and_then(|figure| figure.as_ref().err().copied());
        Ok(Self {
            rows,
            inputs,
            figure: figure.and_then(Result::ok),
            fallback,
        })
    }

    /// Why the numbers may be too small: an input that reached its limit.
    pub fn warning(&self) -> Option<String> {
        let cut = self.inputs.iter().filter(|input| input.truncated);
        let cut: Vec<_> = cut
            .map(|input| format!("{} cut at {} rows", input.name, grouped(&input.count.to_string())))
            .collect();
        (!cut.is_empty()).then(|| format!("{}, totals may be wrong", cut.join(", ")))
    }

    fn bytes(&self) -> usize {
        let plot = match &self.figure {
            Some(Figure::Plot(plot)) => plot.labels.len() * (40 + plot.series.len() * size_of::<Option<f64>>()),
            _ => 0,
        };
        self.rows.text.len() + self.rows.ends.len() * size_of::<u32>() + plot
    }

    /// What the agent reads. Without `share` it holds no value of any row.
    pub fn feedback(&self, query: &Query, share: bool) -> String {
        let rows = &self.rows;
        let mut size = 512;
        let mut columns = Vec::new();
        for column in &rows.columns {
            let entry = json!({ "name": column.name.as_ref(), "type": column.kind.as_deref().or(column.numeric.then_some("number")) });
            size += entry.to_string().len() + 1;
            if size > SHARED_BYTES / 4 {
                break;
            }
            columns.push(entry);
        }
        let view = if self.figure.is_none() { ViewKind::Table } else { query.show.view };
        let mut reply = json!({
            "shown_as": format!("{view:?}").to_lowercase(),
            "row_count": rows.count,
            "more_rows_cut": rows.truncated,
            "column_count": rows.columns.len(),
            "columns": columns,
        });
        if let Some(reason) = self.fallback {
            reply["note"] = format!("Shown as a table because {reason}.").into();
        }
        if !self.inputs.is_empty() {
            let read = |input: &Read| json!({ "name": input.name, "row_count": input.count, "cut": input.truncated });
            reply["inputs"] = self.inputs.iter().map(read).collect();
        }
        if let Some(warning) = self.warning() {
            reply["warning"] = format!("{warning}. Filter or aggregate more inside the input, or tell the user.").into();
        }
        if !share {
            reply["values"] = "Private. The user sees them in the card. Refer to the card and do not guess values.".into();
            return reply.to_string();
        }
        let mut shared = Vec::new();
        for row in 0..rows.count.min(SHARED_ROWS) {
            let cells: Vec<_> = (0..rows.columns.len())
                .map(|column| {
                    rows.cell(row, column).map(|cell| match cell.len() > SHARED_CELL {
                        true => format!("{}…[cut]", &cell[..cell.floor_char_boundary(SHARED_CELL)]),
                        false => cell.to_owned(),
                    })
                })
                .collect();
            let cells = json!(cells);
            size += cells.to_string().len() + 1;
            if size > SHARED_BYTES {
                break;
            }
            shared.push(cells);
        }
        reply["rows_shared"] = shared.len().into();
        reply["rows"] = shared.into();
        reply.to_string()
    }
}

impl Card {
    pub fn new(query: Arc<Query>, sources: Vec<Source>, loaded: Arc<Loaded>, shared: bool) -> Self {
        let mut card = Self::unread(query, sources);
        card.figure = loaded.figure.is_some();
        card.state = State::Ready(loaded);
        card.shared = shared;
        (card.approved, card.ran, card.resolved) = (true, true, true);
        card
    }

    pub fn unread(query: Arc<Query>, sources: Vec<Source>) -> Self {
        let id = next_id();
        Self {
            id,
            query,
            sources,
            figure: true,
            state: State::Unread,
            shared: false,
            running: false,
            problem: None,
            missing: None,
            connecting: None,
            approved: false,
            ran: false,
            resolved: false,
            stamp: id,
            scroll: Default::default(),
            edges: Default::default(),
            hovered: Default::default(),
        }
    }

    /// The same rows on their own, for a tab.
    pub fn copy(&self) -> Self {
        let mut card = Self::unread(self.query.clone(), self.sources.clone());
        if let Some(loaded) = self.loaded() {
            card.state = State::Ready(loaded.clone());
        }
        card.figure = self.figure;
        card.shared = self.shared;
        (card.approved, card.ran, card.resolved) = (self.approved, self.ran, self.resolved);
        card
    }

    /// Whether one of its sources is known to be production. False says nothing before `resolved`.
    pub fn production(&self) -> bool {
        self.sources.iter().any(|source| source.production)
    }

    pub fn loaded(&self) -> Option<&Arc<Loaded>> {
        match &self.state {
            State::Ready(loaded) => Some(loaded),
            State::Released | State::Unread => None,
        }
    }

    pub fn source_names(&self) -> String {
        source_names(&self.sources)
    }

    pub fn replace(&mut self, sources: Vec<Source>, loaded: Arc<Loaded>) {
        self.sources = sources;
        (self.ran, self.resolved) = (true, true);
        self.figure = loaded.figure.is_some() && (self.figure || self.loaded().is_none_or(|old| old.figure.is_none()));
        self.state = State::Ready(loaded);
        self.shared = false;
        self.problem = None;
        self.missing = None;
        self.stamp = next_id();
        self.scroll = Default::default();
        self.edges = Default::default();
        self.hovered.take();
    }
}

/// Releases the rows over the session's budget, the oldest read first.
pub(super) fn release<'a>(cards: impl Iterator<Item = &'a mut Card>) {
    release_over(cards, MAX_CARDS);
}

/// `release` for a page that shows up to `most` cards at once.
pub(super) fn release_over<'a>(cards: impl Iterator<Item = &'a mut Card>, most: usize) {
    let mut cards: Vec<_> = cards.filter(|card| card.loaded().is_some()).collect();
    cards.sort_unstable_by_key(|card| std::cmp::Reverse(card.stamp));
    let mut bytes = 0;
    for (index, card) in cards.into_iter().enumerate() {
        bytes += card.loaded().map_or(0, |loaded| loaded.bytes());
        if index >= most || bytes > MAX_SESSION {
            card.state = State::Released;
            card.edges = Default::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(show: Value) -> Query {
        Query {
            text: "select 1".into(),
            item: None,
            inputs: Vec::new(),
            show: serde_json::from_value(show).unwrap(),
        }
    }

    fn reply(columns: &[&str], rows: Value) -> Value {
        json!({ "columns": columns.iter().map(|name| json!({ "name": name })).collect::<Vec<_>>(), "rows": rows, "truncated": false, "elapsed": 12 })
    }

    fn source() -> Source {
        Source {
            id: "1".into(),
            name: "Shop".into(),
            engine: "sqlite".into(),
            production: false,
            alias: "db1".into(),
        }
    }

    #[test]
    fn exports_keep_every_value_and_escape_the_format() {
        let rows = Rows::parse(reply(
            &["a,b", "n|m"],
            json!([["say \"hi\"", "1"], [null, "x|y\\z"], ["", "=1+1"], ["line\r\nbreak", " pad "]]),
        ))
        .unwrap();
        assert_eq!(
            rows.csv(),
            "\"a,b\",n|m\n\"say \"\"hi\"\"\",1\n,x|y\\z\n\"\",=1+1\n\"line\r\nbreak\",\" pad \"\n"
        );
        assert_eq!(
            rows.markdown(),
            "| a,b | n\\|m |\n| --- | --- |\n| say \"hi\" | 1 |\n| NULL | x\\|y\\\\z |\n|  | =1+1 |\n| line<br>break |  pad  |\n"
        );
    }

    #[test]
    fn numbers_are_told_from_codes_and_typed_text() {
        let mut value = reply(&["n", "code", "phone", "gaps"], json!([["1.5", "007", "49", null], ["-2", "1", "50", "3"]]));
        value["columns"][2]["type"] = "varchar(20)".into();
        let rows = Rows::parse(value).unwrap();
        assert_eq!(rows.columns.iter().map(|c| c.numeric).collect::<Vec<_>>(), [true, false, false, true]);
        assert_eq!(rows.cell(0, 3), None);
        assert_eq!(rows.cell(1, 3), Some("3"));
        assert!(Rows::parse(json!({ "error": "x" })).is_err());
    }

    #[test]
    fn a_figure_that_does_not_fit_falls_back_to_the_table() {
        let load = |show: Value, rows: Value| Loaded::new(reply(&["Month", "Total"], rows), &query(show)).unwrap();
        let months = json!([["Jan", "10"], ["Feb", null], ["Mar", "30"]]);
        let chart = load(json!({ "view": "bar", "x": "month", "y": ["total"] }), months.clone());
        let Some(Figure::Plot(plot)) = &chart.figure else { panic!() };
        assert_eq!((plot.min, plot.max, plot.step), (0., 30., 10.));
        assert_eq!(plot.series[0].values, [Some(10.), None, Some(30.)]);
        assert_eq!(plot.labels[2].as_ref(), "Mar");
        assert!(
            load(json!({ "view": "line" }), months.clone()).figure.is_some(),
            "the columns are found without names"
        );
        for (show, rows) in [
            (json!({ "view": "bar", "x": "Year" }), months.clone()),
            (json!({ "view": "bar", "y": ["Month"] }), months.clone()),
            (json!({ "view": "stat" }), months),
            (json!({ "view": "line" }), json!([["Jan", "1"]])),
            (json!({ "view": "bar" }), json!([])),
            (json!({ "view": "bar" }), (0..201).map(|i| json!([i.to_string() + "a", "1"])).collect()),
        ] {
            let loaded = load(show.clone(), rows);
            assert!(
                loaded.figure.is_none() && loaded.feedback(&query(show.clone()), false).contains("Shown as a table because"),
                "{show}"
            );
        }
        let stat = load(json!({ "view": "stat", "y": ["Total"] }), json!([["all", "1284300.50"]]));
        assert!(matches!(&stat.figure, Some(Figure::Stat(entries)) if entries[0].1.as_ref() == "1,284,300.50"));
        assert_eq!(
            [compact(1500.), compact(-20e6), compact(0.25), compact(0.), compact(100.)],
            ["1.5K", "-20M", "0.25", "0", "100"]
        );
        assert_eq!(axis(98., 101., false), Some((98., 101., 1.)));
        assert_eq!(axis(-1e308, 1.7e308, true), None);
    }

    #[test]
    fn the_agent_learns_the_shape_or_a_bounded_sample() {
        let rows: Value = (0..500)
            .map(|i| json!([format!("secret-{i}"), "z".repeat(if i == 0 { 5000 } else { 100 })]))
            .collect();
        let show = query(json!({ "title": "People" }));
        let loaded = Loaded::new(reply(&["name", "note"], rows), &show).unwrap();
        let private = loaded.feedback(&show, false);
        assert!(!private.contains("secret") && !private.contains("zzz"));
        assert!(private.contains("\"row_count\":500") && private.contains("note"));
        let shared = loaded.feedback(&show, true);
        assert!(shared.len() <= SHARED_BYTES && shared.contains("secret-0") && shared.contains("[cut]"));
        let shared: Value = serde_json::from_str(&shared).unwrap();
        assert_eq!(shared["rows"].as_array().unwrap().len(), 100);
        assert_eq!((shared["rows_shared"].as_u64(), shared["row_count"].as_u64()), (Some(100), Some(500)));
        let wide: Value = (0..100).map(|_| json!(["w".repeat(1500), "x"])).collect();
        let shared = Loaded::new(reply(&["a", "b"], wide), &show).unwrap().feedback(&show, true);
        assert!(shared.len() <= SHARED_BYTES);
        assert!(serde_json::from_str::<Value>(&shared).unwrap()["rows_shared"].as_u64().unwrap() < 30);
    }

    #[test]
    fn rows_stay_within_the_card_and_session_budgets() {
        let big = |bytes: usize| Loaded::new(reply(&["a"], json!([["x".repeat(bytes)], ["y"]])), &query(json!({}))).unwrap();
        let cut = big(MAX_CARD + 1);
        assert!(cut.rows.count == 0 && cut.rows.truncated);
        let many = Rows::parse(reply(&["a"], (0..1200).map(|i| json!([i.to_string()])).collect())).unwrap();
        assert!(many.count == MAX_ROWS && many.truncated);

        let card = |bytes| Card::new(Arc::new(query(json!({}))), vec![source()], Arc::new(big(bytes)), false);
        let mut cards: Vec<_> = (0..14).map(|_| card(10)).collect();
        release(cards.iter_mut());
        let kept = |cards: &[Card]| cards.iter().map(|card| card.loaded().is_some()).collect::<Vec<_>>();
        assert_eq!(kept(&cards), [vec![false; 2], vec![true; 12]].concat());
        cards[0].replace(vec![source()], Arc::new(big(10)));
        release(cards.iter_mut());
        assert!(cards[0].loaded().is_some() && cards[2].loaded().is_none(), "a card run again is the newest");
        let mut heavy: Vec<_> = (0..3).map(|_| card(3 * 1024 * 1024)).collect();
        release(heavy.iter_mut());
        assert_eq!(kept(&heavy), [false, true, true]);
    }
}
