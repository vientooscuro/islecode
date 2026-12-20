//! The model of the islands design's Git tool window (`workbench/git_log_view.rs`): references, the filtered and paged
//! log with its graph, and a commit's details. Everything here runs git, so it runs on the background. What changes the
//! repository is in `git_log/actions.rs`.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use crate::git_command::{GitCommand, GitError, GitRunner};

pub mod actions;
pub mod guards;

#[cfg(test)]
pub mod tests;

/// The commits of the first page; each later page doubles the log, as git walks it again from the top.
pub const PAGE: usize = 1000;
/// The commits one git call gives: its output stays far below the runner's limit.
pub const CHUNK: usize = 50_000;
/// The bytes a git call may print per commit it gives, on average, before it is stopped.
const COMMIT_OUTPUT: usize = 2 * 1024;
/// Lanes past this one are not drawn.
pub const MAX_COLUMNS: u16 = 24;
/// Colors the graph hands out in turn.
pub const LANE_COLORS: u8 = 6;

/// An object name, SHA-1 or SHA-256, without an allocation per commit.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Oid {
    length: u8,
    bytes: [u8; 32],
}

impl Oid {
    /// A full object name only: what git printed, never what someone typed.
    pub fn parse(text: &str) -> Option<Oid> {
        if !matches!(text.len(), 40 | 64) || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let mut bytes = [0; 32];
        for (index, byte) in bytes.iter_mut().take(text.len() / 2).enumerate() {
            *byte = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?;
        }
        Some(Oid { length: (text.len() / 2) as u8, bytes })
    }

    pub fn short(&self) -> String {
        self.to_string()[..8].to_owned()
    }
}

impl fmt::Display for Oid {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.bytes[..usize::from(self.length)].iter().try_for_each(|byte| write!(formatter, "{byte:02x}"))
    }
}

impl fmt::Debug for Oid {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{self}")
    }
}

pub fn failed(message: impl Into<String>) -> GitError {
    GitError { code: None, message: message.into() }
}

/// A test's repository is the same on every machine.
#[cfg(test)]
fn prepared(command: GitCommand) -> GitCommand {
    command.env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" }).env("GIT_CONFIG_NOSYSTEM", "1")
}

#[cfg(not(test))]
fn prepared(command: GitCommand) -> GitCommand {
    command
}

/// A repository the window shows, with its git directories.
#[derive(Clone)]
pub struct Repository {
    pub git: GitRunner,
    /// `HEAD`, a stopped rebase and the like: a linked worktree has its own.
    pub git_dir: PathBuf,
    /// The references and objects, shared by all worktrees.
    pub common_dir: PathBuf,
}

impl Repository {
    pub fn open(git: GitRunner) -> Result<Repository, GitError> {
        let mut repository = Repository { git, git_dir: PathBuf::new(), common_dir: PathBuf::new() };
        repository.git_dir = repository.query(["rev-parse", "--path-format=absolute", "--git-dir"])?.into();
        repository.common_dir = repository.query(["rev-parse", "--path-format=absolute", "--git-common-dir"])?.into();
        Ok(repository)
    }

    /// Every git call of the tool window goes through here or `text`. The caller has checked that the workspace is trusted.
    pub fn run(&self, command: GitCommand) -> Result<Vec<u8>, GitError> {
        self.git.run(&prepared(command))
    }

    /// `run` as text without the last line end.
    pub fn text(&self, command: GitCommand) -> Result<String, GitError> {
        self.git.text(&prepared(command))
    }

    pub fn query<I: IntoIterator<Item = S>, S: Into<String>>(&self, args: I) -> Result<String, GitError> {
        self.text(GitCommand::query(args))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum RefKind {
    Local,
    Remote,
    Tag,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ref {
    /// `refs/heads/feature/x`.
    pub name: String,
    pub kind: RefKind,
    /// The commit, of an annotated tag the one it names.
    pub id: Oid,
    /// The branch a local branch follows, by its full name.
    pub upstream: Option<String>,
}

impl Ref {
    /// The name without its namespace, as git shows it.
    pub fn short(&self) -> &str {
        short_name(&self.name)
    }
}

pub fn short_name(name: &str) -> &str {
    ["refs/heads/", "refs/remotes/", "refs/tags/"].iter().find_map(|prefix| name.strip_prefix(prefix)).unwrap_or(name)
}

/// Every branch and tag, and where HEAD is.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Refs {
    pub refs: Vec<Ref>,
    /// The checked out branch by its full name, also before its first commit; `None` while HEAD is detached.
    pub branch: Option<String>,
    pub head: Option<Oid>,
    pub remotes: Vec<String>,
    /// The branches of remotes that must not be rewritten: `main`, `master` and each remote's default.
    pub protected: Vec<String>,
}

impl Refs {
    pub fn load(repository: &Repository) -> Result<Refs, GitError> {
        let format = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(upstream)%00%(symref)";
        let output = repository.query(["for-each-ref", format, "refs/heads", "refs/remotes", "refs/tags"])?;
        // Not a failure: a detached HEAD, and a repository without a commit.
        let branch = repository.query(["symbolic-ref", "-q", "HEAD"]).ok().filter(|name| !name.is_empty());
        let head = repository.query(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).ok().and_then(|id| Oid::parse(&id));
        let remotes: Vec<String> = repository.query(["remote"])?.lines().map(str::to_owned).collect();
        let mut refs = Vec::new();
        let mut defaults = HashSet::new();
        for line in output.lines() {
            let fields: Vec<&str> = line.split('\0').collect();
            let [name, id, kind, peeled, peeled_kind, upstream, target] = fields[..] else { continue };
            if !target.is_empty() {
                // `origin/HEAD` is a pointer to the remote's default branch, not a branch.
                defaults.insert(target.to_owned());
                continue;
            }
            let id = match (kind, peeled_kind) {
                ("commit", _) => id,
                (_, "commit") => peeled,
                _ => continue,
            };
            let kind = match name {
                _ if name.starts_with("refs/heads/") => RefKind::Local,
                _ if name.starts_with("refs/remotes/") => RefKind::Remote,
                _ => RefKind::Tag,
            };
            let Some(id) = Oid::parse(id) else { continue };
            refs.push(Ref { name: name.to_owned(), kind, id, upstream: Some(upstream.to_owned()).filter(|name| !name.is_empty()) });
        }
        let is_main = |name: &str| split_remote(&remotes, name).is_some_and(|(_, branch)| matches!(branch, "main" | "master"));
        let protected = refs.iter().filter(|reference| reference.kind == RefKind::Remote && (defaults.contains(&reference.name) || is_main(&reference.name))).map(|reference| reference.name.clone()).collect();
        Ok(Refs { refs, branch, head, remotes, protected })
    }

    pub fn get(&self, name: &str) -> Option<&Ref> {
        self.refs.iter().find(|reference| reference.name == name)
    }

    pub fn by_commit(&self) -> HashMap<Oid, Vec<usize>> {
        let mut map: HashMap<Oid, Vec<usize>> = HashMap::new();
        for (index, reference) in self.refs.iter().enumerate() {
            map.entry(reference.id).or_default().push(index);
        }
        map
    }
}

/// The remote and the branch of `refs/remotes/<remote>/<branch>`; a remote's name may hold slashes.
pub fn split_remote<'a>(remotes: &'a [String], name: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = name.strip_prefix("refs/remotes/")?;
    remotes.iter().filter_map(|remote| Some((remote.as_str(), rest.strip_prefix(remote.as_str())?.strip_prefix('/')?))).max_by_key(|(remote, _)| remote.len())
}

/// The commits a local branch has and its upstream does not, and the reverse.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Tracking {
    pub outgoing: u32,
    pub incoming: u32,
    pub gone: bool,
}

/// Of every local branch with an upstream. Apart from `Refs::load`, because git walks the history for each.
pub fn tracking(repository: &Repository) -> Result<HashMap<String, Tracking>, GitError> {
    let output = repository.query(["for-each-ref", "--format=%(refname)%00%(upstream:track,nobracket)", "refs/heads"])?;
    let parse = |line: &str| {
        let (name, track) = line.split_once('\0')?;
        let count = |word: &str| track.split(", ").find_map(|part| part.strip_prefix(word)?.trim().parse().ok()).unwrap_or(0);
        let tracking = Tracking { outgoing: count("ahead"), incoming: count("behind"), gone: track == "gone" };
        (tracking != Tracking::default()).then(|| (name.to_owned(), tracking))
    };
    Ok(output.lines().filter_map(parse).collect())
}

/// What the log starts from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Revisions {
    #[default]
    All,
    /// Full reference names, or `HEAD`.
    Refs(Vec<String>),
    /// The commits of `head` that `base` does not have.
    Compare { base: String, head: String },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Filter {
    pub text: String,
    pub regex: bool,
    pub match_case: bool,
    pub revisions: Revisions,
    /// Part of a name or an email.
    pub user: Option<String>,
    /// Unix seconds.
    pub since: Option<i64>,
    pub until: Option<i64>,
    /// From the repository's root, with slashes.
    pub paths: Vec<String>,
    /// Children right before their parents, instead of newest first.
    pub topological: bool,
}

impl Filter {
    /// Whether commits between the shown ones can be missing, so lines of a graph would lead nowhere.
    pub fn hides_commits(&self) -> bool {
        !self.text.is_empty() || self.user.is_some() || self.since.is_some() || self.until.is_some() || !self.paths.is_empty()
    }

    pub fn narrows(&self) -> bool {
        self.hides_commits() || self.revisions != Revisions::All
    }

    fn arguments(&self) -> Vec<String> {
        let mut arguments = vec![if self.topological { "--topo-order" } else { "--date-order" }.to_owned()];
        if !self.text.is_empty() || self.user.is_some() {
            arguments.push(if self.regex { "--extended-regexp" } else { "--fixed-strings" }.to_owned());
            if !self.match_case {
                arguments.push("--regexp-ignore-case".to_owned());
            }
        }
        if !self.text.is_empty() {
            arguments.push(format!("--grep={}", self.text));
        }
        if let Some(user) = &self.user {
            // git reads both patterns the same way.
            arguments.push(format!("--author={}", if self.regex { regex::escape(user) } else { user.clone() }));
        }
        arguments.extend(self.since.map(|time| format!("--since={time}")));
        arguments.extend(self.until.map(|time| format!("--until={time}")));
        arguments
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Commit {
    pub id: Oid,
    pub parents: Box<[Oid]>,
    pub author: Arc<str>,
    pub email: Arc<str>,
    /// When it was written, in unix seconds.
    pub time: i64,
    pub subject: Box<str>,
}

/// The log of one filter. Its starting points are commits, so every page continues the first one while branches move.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Query {
    filter: Filter,
    /// Lines for `git log --stdin`.
    tips: Vec<String>,
}

impl Query {
    pub fn new(refs: &Refs, filter: Filter) -> Query {
        let resolve = |name: &str| if name == "HEAD" { refs.head } else { refs.get(name).map(|reference| reference.id) };
        let mut tips: Vec<String> = match &filter.revisions {
            Revisions::All => refs.refs.iter().map(|reference| reference.id).chain(refs.head).map(|id| id.to_string()).collect(),
            Revisions::Refs(names) => names.iter().filter_map(|name| resolve(name)).map(|id| id.to_string()).collect(),
            Revisions::Compare { base, head } => match (resolve(base), resolve(head)) {
                (Some(base), Some(head)) => vec![head.to_string(), format!("^{base}")],
                _ => Vec::new(),
            },
        };
        tips.sort_unstable();
        tips.dedup();
        Query { filter, tips }
    }

    pub fn filter(&self) -> &Filter {
        &self.filter
    }

    /// `count` commits after the first `skip`.
    pub fn load(&self, repository: &Repository, skip: usize, count: usize) -> Result<Vec<Commit>, GitError> {
        if self.tips.is_empty() {
            return Ok(Vec::new());
        }
        if skip == 0 && let Some(id) = find_commit(repository, &self.filter.text) {
            return commits(repository, &[id]);
        }
        let mut commits = self.read(repository, skip, count.min(CHUNK))?;
        // A log that grew longer than one call's is read again in several.
        while commits.len() < count && commits.len() % CHUNK == 0 && !commits.is_empty() {
            let next = self.read(repository, skip + commits.len(), (count - commits.len()).min(CHUNK))?;
            if next.is_empty() {
                break;
            }
            commits.extend(next);
        }
        Ok(commits)
    }

    fn read(&self, repository: &Repository, skip: usize, count: usize) -> Result<Vec<Commit>, GitError> {
        let mut arguments = log_arguments();
        arguments.extend(self.filter.arguments());
        arguments.extend([format!("--skip={skip}"), format!("--max-count={count}"), "--stdin".to_owned(), "--".to_owned()]);
        arguments.extend(self.filter.paths.iter().map(|path| format!(":(top,literal){path}")));
        let output = repository.run(GitCommand::query(arguments).input(self.tips.join("\n") + "\n").limit((count + 1024) * COMMIT_OUTPUT))?;
        Ok(parse_commits(&output))
    }
}

fn log_arguments() -> Vec<String> {
    ["log", "-z", "--no-color", "--no-show-signature", "--encoding=UTF-8", "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s"].map(str::to_owned).into()
}

fn parse_commits(output: &[u8]) -> Vec<Commit> {
    let mut names: HashSet<Arc<str>> = HashSet::new();
    let mut shared = |name: &[u8]| {
        let name = String::from_utf8_lossy(name);
        names.get(&*name).cloned().unwrap_or_else(|| {
            let name: Arc<str> = name.into();
            names.insert(name.clone());
            name
        })
    };
    let fields: Vec<&[u8]> = output.split(|byte| *byte == 0).collect();
    let text = |field: &[u8]| String::from_utf8_lossy(field).into_owned();
    fields
        .chunks_exact(6)
        .filter_map(|fields| {
            Some(Commit {
                id: Oid::parse(&text(fields[0]))?,
                parents: text(fields[1]).split(' ').filter_map(Oid::parse).collect(),
                author: shared(fields[2]),
                email: shared(fields[3]),
                time: text(fields[4]).parse().unwrap_or(0),
                subject: text(fields[5]).into(),
            })
        })
        .collect()
}

/// These commits, in this order.
pub fn commits(repository: &Repository, ids: &[Oid]) -> Result<Vec<Commit>, GitError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut arguments = log_arguments();
    arguments.extend(["--no-walk=unsorted".to_owned(), "--stdin".to_owned()]);
    let input: String = ids.iter().map(|id| format!("{id}\n")).collect();
    Ok(parse_commits(&repository.run(GitCommand::query(arguments).input(input))?))
}

/// The commit a typed, possibly shortened, hash names.
pub fn find_commit(repository: &Repository, text: &str) -> Option<Oid> {
    let text = text.trim();
    if !(4..=64).contains(&text.len()) || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Oid::parse(&repository.query(["rev-parse", "--verify", "-q", &format!("{text}^{{commit}}")]).ok()?)
}

/// Which half of a row a line of the graph crosses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Half {
    Upper,
    Lower,
}

/// From the column at the half's top to the one at its bottom.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Line {
    pub half: Half,
    pub from: u16,
    pub to: u16,
    pub color: u8,
}

/// What the graph draws in one commit's row.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GraphRow {
    pub column: u16,
    pub color: u8,
    /// The columns the row uses.
    pub width: u16,
    pub lines: Box<[Line]>,
}

#[derive(Clone, Copy, Debug)]
struct Lane {
    /// The commit the lane leads down to.
    next: Oid,
    color: u8,
}

/// The lanes below the last row, so that a page continues the one before it.
#[derive(Clone, Debug, Default)]
pub struct Graph {
    lanes: Vec<Option<Lane>>,
    colors: u8,
}

impl Graph {
    fn new_color(&mut self) -> u8 {
        let color = self.colors;
        self.colors = (self.colors + 1) % LANE_COLORS;
        color
    }

    /// The leftmost column without a lane.
    fn free_column(&mut self) -> usize {
        self.lanes.iter().position(Option::is_none).unwrap_or_else(|| {
            self.lanes.push(None);
            self.lanes.len() - 1
        })
    }

    /// The row of the next commit. A lane keeps its column until the commit it leads to.
    pub fn row(&mut self, id: Oid, parents: &[Oid]) -> GraphRow {
        let leads_here = |lane: &Option<Lane>| lane.is_some_and(|lane| lane.next == id);
        let (column, color) = match self.lanes.iter().position(leads_here) {
            Some(column) => (column, self.lanes[column].expect("a lane leads here").color),
            None => (self.free_column(), self.new_color()),
        };
        let mut lines = Vec::new();
        let mut width = column;
        let mut line = |half: Half, from: usize, to: usize, color: u8| {
            width = width.max(from).max(to);
            if from.max(to) < usize::from(MAX_COLUMNS) {
                lines.push(Line { half, from: from as u16, to: to as u16, color });
            }
        };
        for (index, lane) in self.lanes.iter_mut().enumerate() {
            let Some(open) = *lane else { continue };
            if open.next == id {
                line(Half::Upper, index, column, open.color);
                *lane = None;
            } else {
                line(Half::Upper, index, index, open.color);
                line(Half::Lower, index, index, open.color);
            }
        }
        for (index, parent) in parents.iter().enumerate() {
            let known = self.lanes.iter().position(|lane| lane.is_some_and(|lane| lane.next == *parent));
            let (target, color) = match (index, known) {
                // The first parent goes on in the commit's own column.
                (0, _) => (column, color),
                (_, Some(target)) => (target, self.lanes[target].expect("found above").color),
                (_, None) => (self.free_column(), self.new_color()),
            };
            self.lanes[target] = Some(Lane { next: *parent, color });
            line(Half::Lower, column, target, color);
        }
        while self.lanes.last().is_some_and(Option::is_none) {
            self.lanes.pop();
        }
        let last = usize::from(MAX_COLUMNS) - 1;
        GraphRow { column: column.min(last) as u16, color, width: (width.min(last) + 1) as u16, lines: lines.into() }
    }
}

/// A commit's message, people and dates.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Details {
    pub id: Oid,
    pub parents: Vec<Oid>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub committer: String,
    pub committer_email: String,
    pub commit_time: i64,
    pub message: String,
}

pub fn details(repository: &Repository, id: Oid) -> Result<Details, GitError> {
    let format = "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%B";
    let output = repository.query(["log", "-1", "-z", "--no-color", "--no-show-signature", "--encoding=UTF-8", format, &id.to_string()])?;
    let fields: Vec<&str> = output.split('\0').collect();
    let [_, parents, author, email, time, committer, committer_email, commit_time, message, ..] = fields[..] else { return Err(failed("git gave no commit.")) };
    Ok(Details {
        id,
        parents: parents.split(' ').filter_map(Oid::parse).collect(),
        author: author.to_owned(),
        email: email.to_owned(),
        time: time.parse().unwrap_or(0),
        committer: committer.to_owned(),
        committer_email: committer_email.to_owned(),
        commit_time: commit_time.parse().unwrap_or(0),
        message: message.trim_end().to_owned(),
    })
}

/// The branches and tags whose history has the commit, by their full names.
pub fn containing(repository: &Repository, id: Oid) -> Result<Vec<String>, GitError> {
    let output = repository.query(["for-each-ref", &format!("--contains={id}"), "--format=%(refname)%00%(symref)", "refs/heads", "refs/remotes", "refs/tags"])?;
    Ok(output.lines().filter_map(|line| line.strip_suffix('\0')).map(str::to_owned).collect())
}

/// A file between two states, each a path at a commit; `None` where the file is not there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileChange {
    pub before: Option<(String, Oid)>,
    pub after: Option<(String, Oid)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
}

impl FileChange {
    pub fn path(&self) -> &str {
        self.after.as_ref().or(self.before.as_ref()).map_or("", |(path, _)| path)
    }

    pub fn kind(&self) -> ChangeKind {
        match (&self.before, &self.after) {
            (None, _) => ChangeKind::Added,
            (_, None) => ChangeKind::Deleted,
            (Some((before, _)), Some((after, _))) if before != after => ChangeKind::Renamed,
            _ => ChangeKind::Modified,
        }
    }
}

/// `git diff --name-status -z` as pairs of the old and the new path.
fn parse_name_status(output: &[u8]) -> Vec<(Option<String>, Option<String>)> {
    let mut fields = output.split(|byte| *byte == 0).map(|field| String::from_utf8_lossy(field).into_owned());
    let mut changes = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        changes.push(match status.as_bytes().first() {
            Some(b'A') => (None, Some(path)),
            Some(b'D') => (Some(path), None),
            Some(b'R') => (Some(path), fields.next()),
            // The source of a copy stays as it was.
            Some(b'C') => (None, fields.next()),
            _ => (Some(path.clone()), Some(path)),
        });
    }
    changes
}

fn empty_tree(repository: &Repository) -> Result<String, GitError> {
    repository.query(["hash-object", "-t", "tree", "--stdin"])
}

/// What the commits changed together, `ids` newest first; a merge counts against its first parent. Sorted by path.
pub fn changed_files(repository: &Repository, ids: &[Oid]) -> Result<Vec<FileChange>, GitError> {
    let mut files: Vec<FileChange> = Vec::new();
    // Where each path's change is in `files`, by the path's last name.
    let mut places: HashMap<String, usize> = HashMap::new();
    for commit in commits(repository, ids)?.iter().rev() {
        let parent = commit.parents.first().copied();
        let from = parent.map_or_else(|| empty_tree(repository), |parent| Ok(parent.to_string()))?;
        let output = repository.run(GitCommand::query(["diff-tree", "-r", "-z", "-M", "--name-status", "--no-commit-id", &from, &commit.id.to_string()]))?;
        for (old, new) in parse_name_status(&output) {
            let last = old.as_ref().or(new.as_ref()).cloned().unwrap_or_default();
            let after = new.clone().map(|path| (path, commit.id));
            let place = match places.remove(&last) {
                Some(place) => {
                    files[place].after = after;
                    place
                }
                None => {
                    files.push(FileChange { before: old.zip(parent), after });
                    files.len() - 1
                }
            };
            places.insert(new.unwrap_or(last), place);
        }
    }
    files.retain(|file| file.before.is_some() || file.after.is_some());
    files.sort_by(|a, b| a.path().cmp(b.path()));
    Ok(files)
}

/// The files that differ between `from` and `to`, or the working tree without `to`.
pub fn compare(repository: &Repository, from: Oid, to: Option<Oid>) -> Result<Vec<(Option<String>, Option<String>)>, GitError> {
    let mut arguments = ["diff", "--no-ext-diff", "--no-color", "-z", "-M", "--name-status"].map(str::to_owned).to_vec();
    arguments.push(from.to_string());
    arguments.extend(to.map(|to| to.to_string()));
    arguments.push("--".to_owned());
    Ok(parse_name_status(&repository.run(GitCommand::query(arguments))?))
}

/// The address of the user who commits here, for the User filter's Me.
pub fn own_email(repository: &Repository) -> Option<String> {
    repository.query(["config", "--get", "user.email"]).ok().filter(|email| !email.is_empty())
}

/// A commit's page on GitHub, from the remotes.
pub fn web_url(repository: &Repository, id: Oid) -> Result<String, GitError> {
    let remotes = crate::pull_requests::remotes(&repository.query(["remote", "-v"])?);
    let remote = remotes.first().ok_or_else(|| failed("The repository has no remote on GitHub."))?;
    Ok(format!("https://{}/{}/{}/commit/{id}", remote.host, remote.owner, remote.name))
}
