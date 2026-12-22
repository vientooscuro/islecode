//! What the logs say about a session now, and the sums of a period.
use super::{
    log::{Day, Log, Tokens},
    scan::DAYS,
};
use crate::workbench::agent_runtime::Provider;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
};

/// A tool or a model that gives nothing for this long is stalled.
const STALLED: i64 = 10 * 60;
/// How long a call waits without a sign that it runs before it reads as a request for approval.
const APPROVAL: i64 = 30;
const IDLE: i64 = 60 * 60;
/// A turn nobody ended for this long belongs to an agent that is gone.
const GONE: i64 = 12 * 60 * 60;

pub(super) const PROVIDERS: [Provider; 2] = [Provider::Claude, Provider::Codex];

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Tree {
    pub path: PathBuf,
    pub branch: Option<String>,
    pub main: bool,
    /// The path without links, which a log can name instead.
    pub real: PathBuf,
    /// A folder of this window's project is in it.
    pub open: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Entry {
    pub path: PathBuf,
    /// When this log or one of its subagents was last written.
    pub touched: i64,
    pub subagents: usize,
    pub log: Log,
    /// The worktree in `Report::trees`.
    pub place: Option<usize>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Report {
    pub now: i64,
    pub today: i32,
    pub entries: Arc<Vec<Entry>>,
    pub trees: Vec<Tree>,
    /// Logs are still being read, so the sums will grow.
    pub more: bool,
}

/// In the order the view lists them: what needs a person first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum State {
    Waiting,
    Stalled,
    Working,
    Idle,
    Finished,
}

impl State {
    pub fn label(self) -> &'static str {
        match self {
            State::Waiting => "Waiting for You",
            State::Stalled => "Stalled",
            State::Working => "Working",
            State::Idle => "Idle",
            State::Finished => "Finished",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Status {
    pub state: State,
    pub since: i64,
    pub step: String,
    /// Why the view says so, for the tooltip; "Probably" starts a guess.
    pub reason: &'static str,
}

pub(super) fn status(log: &Log, touched: i64, now: i64) -> Status {
    let last = log.last.max(touched).min(now);
    let quiet = now - last;
    let status = |state: State, since: i64, step: &str, reason: &'static str| Status { state, since, step: step.to_owned(), reason };
    if let Some(call) = log.calls.iter().find(|call| call.question) {
        return status(State::Waiting, call.since, &call.step, "The agent asked a question and has no answer yet.");
    }
    if log.running {
        if quiet > GONE {
            return status(State::Finished, last, "Stopped in the middle of a turn", "Probably closed: the log ends inside a turn and was not written for hours.");
        }
        // Calls can run side by side; the one that waits longest explains the silence.
        let Some(call) = log.calls.iter().min_by_key(|call| call.since) else {
            return match quiet >= STALLED {
                true => status(State::Stalled, last, "No answer from the model", "Probably stuck or closed: a turn is open and the log was not written for 10 minutes."),
                false => status(State::Working, log.turn_started, "Thinking", "A turn is open and the log was written recently."),
            };
        };
        let approval = log.approves && !call.started && (call.escalated || log.records_starts);
        if approval && now - call.since >= APPROVAL && quiet >= APPROVAL {
            return status(State::Waiting, call.since, &call.step, "Probably waiting for your approval: the log has the tool call and no sign that it started.");
        }
        return match quiet >= STALLED {
            true => status(State::Stalled, call.since, &call.step, "Probably stuck: this tool call has no result and the log was not written for 10 minutes."),
            false => status(State::Working, log.turn_started, &call.step, "A tool call has no result yet."),
        };
    }
    if log.asks && !log.interrupted && quiet <= GONE {
        return status(State::Waiting, last, "Asked in its last answer", "Probably waiting for you: the last answer ends with a question.");
    }
    let (step, reason) = match log.interrupted {
        true => ("Interrupted", "The last turn was interrupted."),
        false => ("Turn finished", "The last turn is over."),
    };
    status(if quiet < IDLE { State::Idle } else { State::Finished }, last, step, reason)
}

#[derive(Clone, Debug, Default)]
pub(super) struct Sum {
    pub sessions: usize,
    pub day: Day,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Period {
    /// In the order of `PROVIDERS`.
    pub agents: [Sum; 2],
    /// Entries with work in the period, newest first, with what they did in it.
    pub sessions: Vec<(usize, Day)>,
}

impl Period {
    /// `sum` of all agents; a file two agents changed counts once.
    pub fn total(&self) -> Sum {
        self.agents.iter().fold(Sum::default(), |mut total, sum| {
            total.sessions += sum.sessions;
            total.day.merge(&sum.day);
            total
        })
    }
}

pub(super) fn period(entries: &[Entry], days: std::ops::RangeInclusive<i32>) -> Period {
    let mut period = Period::default();
    for (index, entry) in entries.iter().enumerate() {
        let mut spent: Option<Day> = None;
        for (_, day) in entry.log.days.range(days.clone()) {
            spent.get_or_insert_default().merge(day);
        }
        let Some(day) = spent else { continue };
        let agent = PROVIDERS.iter().position(|provider| *provider == entry.log.provider).unwrap_or_default();
        period.agents[agent].sessions += 1;
        period.agents[agent].day.merge(&day);
        period.sessions.push((index, day));
    }
    period.sessions.sort_by_key(|(index, _)| std::cmp::Reverse(entries[*index].log.last));
    period
}

/// The report as the view draws it.
#[derive(Clone, Debug, Default)]
pub(super) struct Board {
    pub report: Report,
    /// Sessions that are not finished.
    pub current: Vec<(usize, Status)>,
    pub today: Period,
    pub week: Period,
    /// Day by day, the oldest first.
    pub chart: Vec<(i32, [Sum; 2])>,
}

impl Board {
    pub fn new(report: Report) -> Self {
        let entries = &report.entries;
        let mut current: Vec<(usize, Status)> = entries.iter().enumerate().map(|(index, entry)| (index, status(&entry.log, entry.touched, report.now))).filter(|(_, status)| status.state != State::Finished).collect();
        current.sort_by(|(a, left), (b, right)| left.state.cmp(&right.state).then_with(|| entries[*b].log.last.cmp(&entries[*a].log.last)));
        let first = report.today - DAYS + 1;
        Board {
            current,
            today: period(entries, report.today..=report.today),
            week: period(entries, first..=report.today),
            chart: (first..=report.today).map(|day| (day, period(entries, day..=day).agents)).collect(),
            report,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Price {
    input: f64,
    cache_write: f64,
    cached: f64,
    output: f64,
}

/// `rscode.agentActivity.prices`: US dollars per million tokens by the start of the model's name.
#[derive(Clone, Debug, Default)]
pub(super) struct Prices(Vec<(String, Price)>);

impl Prices {
    pub fn read(setting: &Value) -> Self {
        let number = |value: &Value| value.as_f64().filter(|number| number.is_finite() && *number >= 0.);
        let price = |value: &Value| {
            let input = number(&value["input"])?;
            Some(Price { input, output: number(&value["output"])?, cached: number(&value["cachedInput"]).unwrap_or(input), cache_write: number(&value["cacheWrite"]).unwrap_or(input) })
        };
        let entries = setting.as_object().into_iter().flatten().filter(|(model, _)| !model.is_empty());
        Prices(entries.filter_map(|(model, value)| Some((model.clone(), price(value)?))).collect())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The cost of `usage` and whether every model in it has a price; none where no model has one.
    pub fn cost(&self, usage: &BTreeMap<Arc<str>, Tokens>) -> Option<(f64, bool)> {
        let mut cost = None;
        let mut whole = true;
        for (model, tokens) in usage {
            match self.0.iter().filter(|(name, _)| model.starts_with(name.as_str())).max_by_key(|(name, _)| name.len()) {
                Some((_, price)) => {
                    let parts = [(tokens.input, price.input), (tokens.cache_write, price.cache_write), (tokens.cached, price.cached), (tokens.output, price.output)];
                    *cost.get_or_insert(0.) += parts.iter().map(|(count, price)| *count as f64 * price).sum::<f64>() / 1e6;
                }
                None => whole = false,
            }
        }
        cost.map(|cost| (cost, whole))
    }
}

/// `$1.24`, with a `+` where a part has no price.
pub(super) fn cost_text(cost: Option<(f64, bool)>) -> String {
    match cost {
        Some((cost, whole)) => format!("${cost:.2}{}", if whole { "" } else { "+" }),
        None => "–".into(),
    }
}

pub(super) fn count_text(count: u64) -> String {
    let scaled = |unit: f64, name: &str| {
        let value = count as f64 / unit;
        if value < 9.95 { format!("{value:.1}{name}") } else { format!("{value:.0}{name}") }
    };
    match count {
        0..1000 => count.to_string(),
        1000..999_500 => scaled(1e3, "K"),
        999_500..999_500_000 => scaled(1e6, "M"),
        _ => scaled(1e9, "B"),
    }
}

pub(super) fn duration_text(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let (minutes, hours, days) = (seconds / 60, seconds / 3600, seconds / 86400);
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{minutes}m"),
        3600..86400 => format!("{hours}h {:02}m", minutes % 60),
        _ => format!("{days}d {}h", hours % 24),
    }
}

/// The command that continues the session in its folder, for a POSIX shell. The folder comes from a log.
pub(super) fn resume_text(command: &str, folder: &Path, here: bool) -> Option<String> {
    if here {
        return Some(command.to_owned());
    }
    let folder = folder.to_str().filter(|folder| !folder.chars().any(char::is_control))?;
    Some(match cfg!(windows) {
        true => command.to_owned(),
        false => format!("cd '{}' && {command}", folder.replace('\'', r"'\''")),
    })
}

/// The files of `days`, by path.
pub(super) fn files(days: &BTreeMap<i32, Day>) -> BTreeSet<Arc<Path>> {
    days.values().flat_map(|day| day.files.iter().cloned()).collect()
}
