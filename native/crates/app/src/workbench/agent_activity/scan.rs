//! Finds the project's logs and follows them. Everything here runs on a background thread, in slices of `SLICE`, and
//! the scanner keeps one small summary per log in memory. Nothing is written.
use super::{
    log::{Day, Log, Progress, Reader, day_start, local_day},
    model::{Entry, Report, Tree},
};
use crate::{
    git_command::GitRunner,
    git_log::Repository,
    workbench::{
        agent_chat::{log_files, provider_label},
        agent_checkpoints::{Seen, Watcher},
        agent_runtime::{Provider, valid_id},
    },
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const SLICE: Duration = Duration::from_millis(300);
/// How often the folders are listed again for new logs. Between the lists only the recently written ones are checked.
const LIST_EVERY: Duration = Duration::from_secs(10);
const TREES_EVERY: Duration = Duration::from_secs(30);
const RECENT: Duration = Duration::from_secs(60 * 60);
const MAX_ENTRIES: usize = 20_000;
/// Today and the six days before it.
pub(super) const DAYS: i32 = 7;
/// Claude Code cuts the folder name of a longer path and adds a hash.
const MAX_FOLDER_NAME: usize = 200;

struct Source {
    provider: Provider,
    path: PathBuf,
    /// The session a Claude Code subagent's log belongs to.
    parent: Option<String>,
    modified: SystemTime,
    size: u64,
}

enum Slot {
    Foreign,
    Known { reader: Box<Reader>, seen: (SystemTime, u64) },
}

pub(super) struct Scanner {
    codex: PathBuf,
    claude: PathBuf,
    folders: Vec<PathBuf>,
    git: String,
    trees: Vec<Tree>,
    roots: Vec<PathBuf>,
    trees_read: Option<Instant>,
    listed: Option<Instant>,
    /// The folders new logs appear in, with their times at the last list.
    places: Vec<(PathBuf, Option<SystemTime>)>,
    sources: Vec<Source>,
    slots: HashMap<PathBuf, Slot>,
    line: Vec<u8>,
    entries: Arc<Vec<Entry>>,
    /// The tab showed, so all of `DAYS` is read. For the checkpoints alone the logs of the last hour do.
    pub full: bool,
    /// Records the turns of the sessions, while the person asked for it.
    pub watcher: Option<Watcher>,
}

impl Scanner {
    pub fn new(codex: PathBuf, claude: PathBuf, folders: Vec<PathBuf>, git: String) -> Self {
        Scanner {
            codex,
            claude,
            folders,
            git,
            trees: Vec::new(),
            roots: Vec::new(),
            trees_read: None,
            listed: None,
            places: Vec::new(),
            sources: Vec::new(),
            slots: HashMap::new(),
            line: Vec::new(),
            entries: Arc::default(),
            full: false,
            watcher: None,
        }
    }

    pub fn folders(&self) -> &[PathBuf] {
        &self.folders
    }

    /// Looks at everything again on the next call.
    pub fn restart(&mut self) {
        (self.trees_read, self.listed) = (None, None);
        self.slots.retain(|_, slot| matches!(slot, Slot::Known { .. }));
    }

    /// Reads for at most about `SLICE`; the report says whether more is left.
    pub fn refresh(&mut self, now: SystemTime) -> Report {
        let started = Instant::now();
        let due = |last: Option<Instant>, every: Duration| last.is_none_or(|last| last.elapsed() >= every);
        if due(self.trees_read, TREES_EVERY) {
            self.read_trees();
            self.trees_read = Some(Instant::now());
        }
        let seconds = now.duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64);
        let today = local_day(seconds);
        // A turn's first checkpoint cannot wait for the next list: a new session's log starts with its first turn.
        let appeared = self.watcher.is_some() && self.places.iter().any(|(folder, time)| written(folder) != *time);
        if appeared || due(self.listed, LIST_EVERY) {
            let week = UNIX_EPOCH + Duration::from_secs(day_start(today - DAYS + 1).max(0) as u64);
            self.list(if self.full { week } else { now.checked_sub(RECENT).unwrap_or(week) });
            self.listed = Some(Instant::now());
        } else {
            for source in self.sources.iter_mut().filter(|source| now.duration_since(source.modified).is_ok_and(|age| age < RECENT)) {
                if let Ok(meta) = std::fs::symlink_metadata(&source.path)
                    && let Ok(modified) = meta.modified()
                {
                    (source.modified, source.size) = (modified, meta.len());
                }
            }
        }
        let expired = || started.elapsed() >= SLICE;
        let (mut more, mut changed) = (false, false);
        for source in &self.sources {
            let stamp = (source.modified, source.size);
            match self.slots.get(&source.path) {
                Some(Slot::Foreign) => continue,
                Some(Slot::Known { seen, .. }) if *seen == stamp => continue,
                _ if expired() => {
                    more = true;
                    break;
                }
                _ => {}
            }
            let slot = self.slots.remove(&source.path);
            let mut reader = match slot {
                Some(Slot::Known { reader, .. }) => reader,
                _ => Box::new(Reader::new(source.provider, source.path.clone(), source.parent.clone())),
            };
            changed = true;
            let progress = reader.read(&self.roots, &mut self.line, &expired);
            // One huge record must not stay in memory between the reads.
            self.line.shrink_to(1024 * 1024);
            let belongs = reader.log.parent.is_some() || reader.log.id.is_empty() || valid_id(&reader.log.id);
            let slot = match progress {
                Progress::Foreign => Slot::Foreign,
                _ if !belongs => Slot::Foreign,
                Progress::Done => Slot::Known { reader, seen: stamp },
                Progress::More => {
                    more = true;
                    Slot::Known { reader, seen: (UNIX_EPOCH, 0) }
                }
            };
            self.slots.insert(source.path.clone(), slot);
        }
        if changed || self.entries.iter().any(|entry| !self.slots.contains_key(&entry.path)) {
            self.entries = Arc::new(self.build());
        }
        Report { now: seconds, today, entries: self.entries.clone(), trees: self.trees.clone(), more }
    }

    /// Hands the turns that `report` shows to the watcher. Whether it recorded one, and what went wrong.
    pub fn record_turns(&mut self, report: &Report) -> (bool, Vec<String>) {
        let Some(watcher) = &mut self.watcher else { return (false, Vec::new()) };
        let seen = report.entries.iter().filter_map(|entry| {
            let folder = &report.trees.get(entry.place?)?.path;
            let log = &entry.log;
            Some(Seen { session: &log.id, agent: provider_label(log.provider), title: log.title.as_deref().unwrap_or_default(), folder, started: log.turn_started, running: log.running })
        });
        (watcher.observe(seen), std::mem::take(&mut watcher.problems))
    }

    /// The repositories of the project's folders with all their worktrees; a folder without a repository stands for itself.
    fn read_trees(&mut self) {
        let mut trees: Vec<Tree> = Vec::new();
        for folder in &self.folders {
            let listed = Repository::open(GitRunner::new(self.git.clone(), folder, Arc::default())).and_then(|repository| repository.worktrees()).unwrap_or_default();
            let known = trees.len();
            for tree in listed.into_iter().filter(|tree| !tree.bare && !tree.prunable) {
                if trees.iter().all(|known| known.path != tree.path) {
                    trees.push(self.tree(tree.path, tree.branch.map(|name| crate::git_log::short_name(&name).to_owned()), tree.main));
                }
            }
            if trees.len() == known && !trees.iter().any(|tree| folder.starts_with(&tree.path)) {
                trees.push(self.tree(folder.clone(), None, true));
            }
        }
        // A log can name a folder through a link, such as macOS's `/tmp`, and git names it without.
        let mut roots: Vec<PathBuf> = trees.iter().flat_map(|tree| [tree.path.clone(), tree.real.clone()]).chain(self.folders.iter().cloned()).collect();
        roots.sort_unstable();
        roots.dedup();
        if roots != self.roots {
            self.roots = roots;
            self.slots.retain(|_, slot| matches!(slot, Slot::Known { .. }));
            self.listed = None;
        }
        self.trees = trees;
    }

    fn tree(&self, path: PathBuf, branch: Option<String>, main: bool) -> Tree {
        let real = path.canonicalize().unwrap_or_else(|_| path.clone());
        let open = self.folders.iter().any(|folder| folder.starts_with(&path) || folder.canonicalize().is_ok_and(|folder| folder.starts_with(&real)));
        Tree { path, branch, main, real, open }
    }

    /// The logs written since `from`, newest first.
    fn list(&mut self, from: SystemTime) {
        let today = chrono::Local::now().format("%Y/%m/%d").to_string();
        // The parents too: a new day or a new project has no folder yet.
        let codex = self.codex.join(today).ancestors().take(4).map(Path::to_owned).collect::<Vec<_>>();
        self.places = codex.into_iter().chain([self.claude.clone()]).map(|folder| {
            let time = written(&folder);
            (folder, time)
        }).collect();
        let mut sources = Vec::new();
        let mut push = |provider: Provider, parent: Option<&str>, files: Vec<(SystemTime, PathBuf, u64)>| {
            let fresh = files.into_iter().filter(|(modified, ..)| *modified >= from);
            sources.extend(fresh.map(|(modified, path, size)| Source { provider, path, parent: parent.map(str::to_owned), modified, size }));
        };
        let mut budget = MAX_ENTRIES;
        push(Provider::Codex, None, log_files(&self.codex, 3, &mut budget));
        let names: Vec<String> = self.roots.iter().map(|root| folder_name(root)).collect();
        let projects = std::fs::read_dir(&self.claude).into_iter().flatten().flatten();
        for project in projects.filter(|project| project.file_name().to_str().is_some_and(|name| names.iter().any(|root| may_hold(name, root)))) {
            self.places.push((project.path(), written(&project.path())));
            let mut budget = MAX_ENTRIES;
            push(Provider::Claude, None, log_files(&project.path(), 0, &mut budget));
            for session in std::fs::read_dir(project.path()).into_iter().flatten().flatten() {
                let name = session.file_name();
                if let Some(id) = name.to_str().filter(|name| valid_id(name)) {
                    push(Provider::Claude, Some(id), log_files(&session.path().join("subagents"), 0, &mut budget));
                }
            }
        }
        sources.sort_unstable_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
        self.sources = sources;
        let listed: std::collections::HashSet<&Path> = self.sources.iter().map(|source| source.path.as_path()).collect();
        self.slots.retain(|path, _| listed.contains(path.as_path()));
    }

    /// The sessions with what their subagents spent and changed.
    fn build(&self) -> Vec<Entry> {
        let logs = || {
            self.sources.iter().filter_map(|source| match self.slots.get(&source.path) {
                Some(Slot::Known { reader, .. }) if reader.log.first != 0 => Some((source, &reader.log)),
                _ => None,
            })
        };
        let parents: HashMap<&str, &str> = logs().filter_map(|(_, log)| Some((log.id.as_str(), log.parent.as_deref()?))).collect();
        let mut children: HashMap<&str, Vec<(&Source, &Log)>> = HashMap::new();
        for (source, log) in logs() {
            let Some(mut root) = log.parent.as_deref() else { continue };
            // Subagents of subagents count for the session a person started.
            for _ in 0..8 {
                match parents.get(root) {
                    Some(parent) => root = parent,
                    None => break,
                }
            }
            children.entry(root).or_default().push((source, log));
        }
        let time = |modified: SystemTime| modified.duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64);
        let own = logs().filter(|(_, log)| log.parent.is_none() && !log.start.as_os_str().is_empty());
        own.map(|(source, log)| {
            let mut entry = Entry { path: source.path.clone(), touched: time(source.modified), subagents: 0, log: log.clone(), place: self.place(&log.place) };
            for (source, child) in children.get(log.id.as_str()).into_iter().flatten() {
                entry.subagents += 1;
                entry.touched = entry.touched.max(time(source.modified));
                for (day, spent) in &child.days {
                    // The session's own turn covers the time its subagents work.
                    entry.log.days.entry(*day).or_default().merge(&Day { active: 0, ..spent.clone() });
                }
            }
            entry
        })
        .collect()
    }

    /// The worktree that holds `folder`, the innermost one: a worktree can lie inside another.
    fn place(&self, folder: &Path) -> Option<usize> {
        let holds = |tree: &Tree| folder.starts_with(&tree.path) || folder.starts_with(&tree.real);
        self.trees.iter().enumerate().filter(|(_, tree)| holds(tree)).max_by_key(|(_, tree)| tree.path.as_os_str().len()).map(|(index, _)| index)
    }
}

fn written(folder: &Path) -> Option<SystemTime> {
    folder.metadata().and_then(|meta| meta.modified()).ok()
}

/// The name of Claude Code's log folder for a session started in `path`.
fn folder_name(path: &Path) -> String {
    path.to_string_lossy().chars().map(|letter| if letter.is_ascii_alphanumeric() { letter } else { '-' }).collect()
}

/// Whether the log folder `name` can belong to the folder `root` names or to one inside it. The logs say for sure.
fn may_hold(name: &str, root: &str) -> bool {
    if root.len() >= MAX_FOLDER_NAME {
        return name.starts_with(&root[..MAX_FOLDER_NAME]);
    }
    name.strip_prefix(root).is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_log_folder_is_skipped_by_its_name() {
        let root = folder_name(Path::new("/work/my.app"));
        assert_eq!(root, "-work-my-app");
        assert!(may_hold("-work-my-app", &root) && may_hold("-work-my-app-crates-core", &root));
        assert!(!may_hold("-work-my-apple", &root) && !may_hold("-work", &root));
        let deep = folder_name(Path::new(&format!("/{}", "a".repeat(250))));
        assert!(may_hold(&format!("{}-1x2y3z", &deep[..200]), &deep));
    }
}
