//! Checkpoints of the agents that work outside of the Agents panel. Their logs say when a turn starts and ends.
use super::store::{Keep, Store, Turn, Who, now};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

/// A turn seen later than this after its start has no checkpoint: the agent wrote already.
const LATE: i64 = 15;
/// A folder whose snapshot takes longer is not watched any more.
const SLOW: Duration = Duration::from_secs(10);

/// What a log says about a session's turn now.
#[derive(Clone, Debug)]
pub(in crate::workbench) struct Seen<'a> {
    pub session: &'a str,
    pub agent: &'static str,
    pub title: &'a str,
    pub folder: &'a Path,
    /// In seconds.
    pub started: i64,
    pub running: bool,
}

struct Open {
    store: Store,
    turn: Turn,
    overlaps: bool,
}

#[derive(Default)]
struct Session {
    started: i64,
    open: Option<Open>,
}

pub(in crate::workbench) struct Watcher {
    program: String,
    keep: Keep,
    sessions: HashMap<String, Session>,
    given_up: HashSet<PathBuf>,
    /// What the person must know, taken by the caller.
    pub problems: Vec<String>,
}

impl Watcher {
    pub(super) fn with_settings(known: Option<Watcher>, program: String, keep: Keep) -> Self {
        let watcher = known.unwrap_or_else(|| Watcher { program: String::new(), keep, sessions: HashMap::new(), given_up: HashSet::new(), problems: Vec::new() });
        Watcher { program, keep, ..watcher }
    }

    /// Follows the sessions and records where a turn started or ended. Whether a turn was recorded.
    pub fn observe<'a>(&mut self, seen: impl Iterator<Item = Seen<'a>>) -> bool {
        let mut recorded = false;
        for seen in seen {
            let known = self.sessions.entry(seen.session.to_owned()).or_default();
            let next = known.started != seen.started;
            if (next || !seen.running) && let Some(open) = known.open.take() {
                let ended = open.store.snapshot().and_then(|snapshot| open.store.end(open.turn, snapshot, open.overlaps, self.keep));
                match ended {
                    Ok(turn) => recorded |= turn.is_some(),
                    Err(error) => self.problems.push(format!("The checkpoint after an agent's turn failed. {error}")),
                }
            }
            if !next {
                continue;
            }
            known.started = seen.started;
            if seen.running && now() / 1000 - seen.started <= LATE && !self.given_up.contains(seen.folder) {
                self.start(&seen);
            }
        }
        recorded
    }

    fn start(&mut self, seen: &Seen) {
        let began = Instant::now();
        let title = if seen.title.is_empty() { "Untitled Session" } else { seen.title };
        let who = Who { turn: format!("{}@{}", seen.session, seen.started), session: seen.session.to_owned(), agent: seen.agent.to_owned(), title: title.to_owned(), restore: false };
        let turn = Store::open(&self.program, seen.folder).and_then(|store| {
            let Some(store) = store else { return Ok(None) };
            let turn = store.begin(who, store.snapshot()?)?;
            Ok(Some((store, turn)))
        });
        let (store, turn) = match turn {
            Ok(Some(turn)) => turn,
            Ok(None) => {
                self.given_up.insert(seen.folder.to_owned());
                return;
            }
            Err(error) => {
                self.given_up.insert(seen.folder.to_owned());
                return self.problems.push(format!("Turn checkpoints of {} stopped. {error}", name(seen.folder)));
            }
        };
        if began.elapsed() > SLOW {
            self.given_up.insert(seen.folder.to_owned());
            self.problems.push(format!("Turn checkpoints of {} stopped: one took {} seconds.", name(seen.folder), began.elapsed().as_secs()));
        }
        let mut overlaps = false;
        for other in self.sessions.values_mut().filter_map(|session| session.open.as_mut()).filter(|other| other.store.root == store.root) {
            (other.overlaps, overlaps) = (true, true);
        }
        self.sessions.entry(seen.session.to_owned()).or_default().open = Some(Open { store, turn, overlaps });
    }
}

fn name(folder: &Path) -> String {
    folder.file_name().unwrap_or(folder.as_os_str()).to_string_lossy().into_owned()
}
