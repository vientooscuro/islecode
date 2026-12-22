//! The model of the islands design's Commit window, after IntelliJ's: what differs from HEAD, a commit of exactly the
//! checked files and changes, roll back, stash and push. Drawn by `workbench/commit_view.rs`. git runs through
//! `git_command.rs`, so everything here blocks: call it on the background executor only.
//!
//! A commit never goes through the real index. A second index starts from HEAD and takes the checked files, `git commit`
//! runs on it with its hooks and signing, and then only the committed paths of the real index move to the new HEAD.
//! The real index's lock is held from before the commit until then, as git's own partial commit holds it.

use std::borrow::Cow;
use std::collections::HashSet;
use std::fs::File;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::git_command::{GitCommand, GitError, GitRunner};

mod changelists;
mod check;
mod ignore;
mod push;
mod selection;
pub mod selection_history;
mod working;
pub use working::{ChangeSet, WorkingChanges};
pub(crate) use selection::check_hook;
#[cfg(test)]
mod tests;

pub use changelists::Changelists;
pub use check::CHECKED_COMMITS;
pub use push::{Outgoing, PushRequest, PushTags, Target};

/// git looks for a NUL in this many first bytes to call a file binary (xdiff-interface.c `buffer_is_binary`).
const BINARY_PROBE: usize = 8000;
/// A larger file is committed whole and has no diff in the window.
pub const SHOWN_BYTES: usize = 20 * 1024 * 1024;
const LOG_FORMAT: &str = "--format=%x01%H%x00%s%x00%an%x00%at%x00";

/// A path from the repository's root as git has it: bytes with `/` between the folders.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RepoPath(Vec<u8>);

impl RepoPath {
    pub fn new(path: impl Into<Vec<u8>>) -> Self {
        RepoPath(path.into())
    }

    /// `path` of the file system as git names it; `None` outside the repository.
    pub fn of(root: &Path, path: &Path) -> Option<Self> {
        let relative = path.strip_prefix(root).ok()?;
        let bytes = relative.as_os_str().as_encoded_bytes();
        (!bytes.is_empty()).then(|| RepoPath(if cfg!(windows) { bytes.iter().map(|byte| if *byte == b'\\' { b'/' } else { *byte }).collect() } else { bytes.to_vec() }))
    }

    pub fn label(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.0)
    }

    pub fn name(&self) -> Cow<'_, str> {
        let start = self.0.iter().rposition(|byte| *byte == b'/').map_or(0, |slash| slash + 1);
        String::from_utf8_lossy(&self.0[start..])
    }

    /// The folder without a slash at its end, empty at the root.
    pub fn folder(&self) -> Cow<'_, str> {
        let end = self.0.iter().rposition(|byte| *byte == b'/').unwrap_or(0);
        String::from_utf8_lossy(&self.0[..end])
    }

    pub fn on_disk(&self, root: &Path) -> PathBuf {
        #[cfg(unix)]
        return root.join(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(&self.0));
        #[cfg(not(unix))]
        root.join(self.label().as_ref())
    }
}

/// `text` for one line of a list or a question: a name can have line breaks and other control characters in it.
pub fn one_line(text: &str) -> Cow<'_, str> {
    match text.contains(char::is_control) {
        true => Cow::Owned(text.replace(char::is_control, "\u{fffd}")),
        false => Cow::Borrowed(text),
    }
}

/// How a file differs from HEAD.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Conflict,
    Modified,
    Added,
    Deleted,
    Renamed,
    Unversioned,
    Ignored,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Conflict => "Conflict",
            Kind::Modified => "Modified",
            Kind::Added => "Added",
            Kind::Deleted => "Deleted",
            Kind::Renamed => "Renamed",
            Kind::Unversioned => "Unversioned",
            Kind::Ignored => "Ignored",
        }
    }

    /// Part of the history or of the next commit's tree: what a merge commit must take whole.
    pub fn tracked(self) -> bool {
        !matches!(self, Kind::Unversioned | Kind::Ignored)
    }
}

/// Porcelain has no worktree hash. Recheck the file at the boundary of each operation without reading every file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiskVersion {
    length: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl DiskVersion {
    pub(crate) fn read(path: &Path) -> Option<Self> {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Some(Self {
            length: metadata.len(),
            modified: metadata.modified().ok()?,
            #[cfg(unix)]
            identity: (metadata.dev(), metadata.ino(), metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

/// A file that differs from HEAD in the working tree or the index, staged or not.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub path: RepoPath,
    /// The path in HEAD of a renamed file.
    pub original: Option<RepoPath>,
    pub kind: Kind,
    pub submodule: bool,
    /// The blob in HEAD, which the file is compared with.
    pub head_blob: Option<String>,
    /// The mode in the index when `core.fileMode` is off and the working tree cannot hold it.
    staged_mode: Option<String>,
    /// Preserve the index snapshot independently of HEAD and disk. An absent entry can be a staged deletion.
    index: Option<Entry>,
    head_mode: Option<String>,
    worktree_link: Option<String>,
    states: [u8; 2],
    pub(crate) disk: Option<DiskVersion>,
}

impl Change {
    fn new(path: &[u8], kind: Kind) -> Self {
        Change { path: RepoPath::new(path), original: None, kind, submodule: false, head_blob: None, staged_mode: None, index: None, head_mode: None, worktree_link: None, states: [b'.'; 2], disk: None }
    }

    #[cfg(test)]
    pub fn of_kind(path: &str, kind: Kind) -> Self {
        Self::new(path.as_bytes(), kind)
    }

    pub(crate) fn separate_index(&self) -> bool {
        self.states[0] != b'.' && self.states[1] != b'.' && self.index.as_ref().is_some_and(|entry| Some(&entry.blob) != self.head_blob.as_ref() || Some(&entry.mode) != self.head_mode.as_ref())
    }

    /// The paths of HEAD and the index the change touches.
    pub fn paths(&self) -> impl Iterator<Item = &RepoPath> {
        self.original.iter().chain([&self.path])
    }
}

/// What git is in the middle of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Merge,
    CherryPick,
    Revert,
    Rebase,
}

impl Operation {
    pub fn label(self) -> &'static str {
        match self {
            Operation::Merge => "merge",
            Operation::CherryPick => "cherry-pick",
            Operation::Revert => "revert",
            Operation::Rebase => "rebase",
        }
    }

    /// The commit that ends it takes all of it: git refuses a partial one.
    fn takes_everything(self) -> bool {
        self != Operation::Rebase
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Status {
    /// `None` before the first commit.
    pub head: Option<String>,
    /// `None` when HEAD is detached.
    pub branch: Option<String>,
    pub operation: Option<Operation>,
    /// Sorted by path.
    pub changes: Vec<Change>,
    /// Staged for addition but gone from the disk. The file has no whole-file diff against HEAD.
    pub(super) index_only: Vec<RepoPath>,
}

/// A change of a file as two ranges of 0-based lines, and whether the commit takes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineChange {
    pub original: Range<usize>,
    pub modified: Range<usize>,
    pub checked: bool,
}

/// A file of which a commit takes only some changes: the lines the changes were computed on, without line ends, and
/// every change in order. The commit stops when the file has other lines by then.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Part {
    pub original: Arc<Vec<String>>,
    pub modified: Arc<Vec<String>>,
    pub changes: Vec<LineChange>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckedFile {
    pub change: Change,
    /// `None` takes the whole file.
    pub part: Option<Part>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CommitRequest {
    /// HEAD as the window showed it: a commit made elsewhere meanwhile stops this one.
    pub head: Option<String>,
    pub branch: Option<String>,
    pub operation: Option<Operation>,
    pub files: Vec<CheckedFile>,
    pub message: String,
    pub amend: bool,
    /// A fixup commit of this one, whose message git writes.
    pub fixup: Option<String>,
    pub sign_off: bool,
    pub skip_hooks: bool,
    /// `Name <mail>` instead of the configured author.
    pub author: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Committed {
    pub hash: String,
    /// The commit is made, and something after it failed.
    pub warning: Option<String>,
}

/// A commit ready to be made: git's locks are held until it is made or dropped.
pub struct Prepared {
    pub tree: String,
    /// What the commit's lines are new against: its parents, or the empty tree.
    pub bases: Vec<String>,
    request: CommitRequest,
    status: Status,
    command: GitCommand,
    index: PathBuf,
    /// The staged tree, which leaves the real index as it is.
    exact: bool,
    // Dropped in this order: the lock goes last.
    _staging: Temporary,
    session: selection::Session,
    _lock: Temporary,
}

/// The two sides of a file's diff.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Original {
    /// HEAD's content as a checkout writes it.
    pub content: Vec<u8>,
    /// Whether a commit can take some of its changes: text whose lines git stores as they are on disk.
    pub splits: bool,
}

/// A commit in a list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommitSummary {
    pub hash: String,
    pub subject: String,
    pub author: String,
    /// Seconds since 1970.
    pub time: i64,
    /// The file's path in it, for a file's history.
    pub path: Option<RepoPath>,
}

/// What ends with the value: a file that must not stay.
struct Temporary(PathBuf);

impl Temporary {
    fn env(&self) -> Result<String, GitError> {
        self.0.to_str().map(str::to_owned).ok_or_else(|| refused("The repository's path is not UTF-8."))
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn refused(message: impl Into<String>) -> GitError {
    GitError { code: None, message: message.into() }
}

fn io_error(what: &str) -> impl Fn(std::io::Error) -> GitError {
    move |error| refused(format!("{what}: {error}"))
}

/// Copies an index with its modification time: git reads a file again when it changed no earlier than its index, so a
/// newer copy hides an edit of the same size from the same second. `fs::copy` does not keep the time on Linux.
pub(crate) fn copy_index(from: &Path, to: &Path) -> std::io::Result<()> {
    copy_index_by(|from, to| std::fs::copy(from, to), from, to)
}

fn copy_index_by(copy: impl FnOnce(&Path, &Path) -> std::io::Result<u64>, from: &Path, to: &Path) -> std::io::Result<()> {
    let modified = std::fs::metadata(from)?.modified()?;
    copy(from, to)?;
    File::options().write(true).open(to)?.set_modified(modified)
}

fn nul_separated<'a>(paths: impl IntoIterator<Item = &'a RepoPath>) -> Vec<u8> {
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(&path.0);
        input.push(0);
    }
    input
}

/// A command whose pathspecs are exactly `paths`.
fn with_paths<'a>(command: GitCommand, paths: impl IntoIterator<Item = &'a RepoPath>) -> GitCommand {
    let mut command = command.env("GIT_LITERAL_PATHSPECS", "1").input(nul_separated(paths));
    command.args.extend(["--pathspec-from-file=-".to_owned(), "--pathspec-file-nul".to_owned()]);
    command
}

/// `git status --porcelain=v2 -z --branch`, staged and unstaged joined into one change per file.
fn parse_status(output: &[u8], file_modes: bool, separate: bool) -> Status {
    let mut status = Status::default();
    let mut records = output.split(|byte| *byte == 0).filter(|record| !record.is_empty());
    while let Some(record) = records.next() {
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        match record[0] {
            b'#' => {
                let header = text(&record[2..]);
                let Some((name, value)) = header.split_once(' ') else { continue };
                match name {
                    "branch.oid" => status.head = (value != "(initial)").then(|| value.to_owned()),
                    "branch.head" => status.branch = (value != "(detached)").then(|| value.to_owned()),
                    _ => {}
                }
            }
            // A nested repository ends in a slash: its files are not this repository's.
            b'?' if record.last() != Some(&b'/') => status.changes.push(Change::new(&record[2..], Kind::Unversioned)),
            b'!' => status.changes.push(Change::new(record[2..].strip_suffix(b"/").unwrap_or(&record[2..]), Kind::Ignored)),
            b'u' => {
                if let Some(path) = record.splitn(11, |byte| *byte == b' ').nth(10) {
                    status.changes.push(Change::new(path, Kind::Conflict));
                }
            }
            b'1' | b'2' => {
                let renamed = record[0] == b'2';
                let original = if renamed { records.next() } else { None };
                let fields: Vec<&[u8]> = record.splitn(if renamed { 10 } else { 9 }, |byte| *byte == b' ').collect();
                let (Some(path), [_, states, submodule, head_mode, index_mode, disk_mode, head_blob, index_blob, ..]) = (fields.last(), &fields[..]) else { continue };
                let absent = |mode: &[u8]| mode.iter().all(|byte| *byte == b'0');
                let is_submodule = submodule.first() == Some(&b'S');
                // Only a submodule's own files changed: there is nothing to commit here.
                let nested_only = is_submodule && submodule.get(1) != Some(&b'C') && (!separate || states.get(1) == Some(&b'M'));
                if nested_only && states.first() == Some(&b'.') {
                    continue;
                }
                let mut change = Change::new(path, Kind::Modified);
                change.submodule = is_submodule;
                change.head_blob = (!absent(head_mode)).then(|| text(head_blob));
                change.head_mode = (!absent(head_mode)).then(|| text(head_mode));
                let regular = |mode: &[u8]| matches!(mode, b"100644" | b"100755");
                change.staged_mode = (!file_modes && index_mode != head_mode && regular(index_mode) && regular(disk_mode)).then(|| text(index_mode));
                change.index = (!absent(index_mode)).then(|| Entry { mode: text(index_mode), blob: text(index_blob) });
                change.states = (*states).try_into().unwrap_or([b'.'; 2]);
                if separate && nested_only {
                    change.states[1] = b'.';
                }
                // A copy is a new file.
                let source = original.filter(|_| fields.get(8).is_some_and(|score| score.first() == Some(&b'R')));
                change.kind = match source {
                    Some(original) if !separate && absent(disk_mode) => {
                        status.index_only.push(RepoPath::new(*path));
                        change.path = RepoPath::new(original);
                        Kind::Deleted
                    }
                    Some(original) => {
                        change.original = Some(RepoPath::new(original));
                        Kind::Renamed
                    }
                    None if renamed || absent(head_mode) => {
                        // Staged as new and gone from the disk: nothing differs from HEAD.
                        if !separate && absent(disk_mode) {
                            status.index_only.push(RepoPath::new(*path));
                            continue;
                        }
                        change.head_blob = None;
                        Kind::Added
                    }
                    None if absent(disk_mode) || states.first() == Some(&b'D') => Kind::Deleted,
                    None => Kind::Modified,
                };
                status.changes.push(change);
            }
            _ => {}
        }
    }
    status.changes.sort_by(|a, b| a.path.cmp(&b.path));
    status
}

/// Lines with their line ends; the last one has none.
struct Lines<'a> {
    lines: Vec<(&'a str, &'static str)>,
    /// The file's first line end, for a line that gets one.
    eol: &'static str,
}

impl<'a> Lines<'a> {
    fn new(text: &'a str) -> Self {
        let mut parts = text.split('\n').peekable();
        let mut lines = Vec::new();
        while let Some(part) = parts.next() {
            lines.push(match (parts.peek().is_some(), part.strip_suffix('\r')) {
                (true, Some(line)) => (line, "\r\n"),
                (true, None) => (part, "\n"),
                (false, _) => (part, ""),
            });
        }
        let eol = if lines[0].1.is_empty() { "\n" } else { lines[0].1 };
        Lines { lines, eol }
    }

    /// Adds the lines of `range` with their line ends and the one of the file.
    fn copy(&self, range: Range<usize>, merged: &mut Vec<(&'a str, &'a str, &'a str)>) -> Option<()> {
        merged.extend(self.lines.get(range)?.iter().map(|(line, end)| (*line, *end, self.eol)));
        Some(())
    }

    /// Whether these are the editor's `lines`, which have no byte order mark.
    fn are(&self, lines: &[String]) -> bool {
        self.lines.len() == lines.len() && self.lines.iter().zip(lines).enumerate().all(|(index, ((own, _), line))| own == line || index == 0 && own.strip_prefix('\u{feff}') == Some(line))
    }
}

/// The text a commit stores of a file it takes in part: HEAD's with the checked changes.
fn merge_part(original: &str, modified: &str, part: &Part) -> Result<String, &'static str> {
    const CHANGED: &str = "has changed since its diff was shown";
    let (original, modified) = (Lines::new(original), Lines::new(modified));
    if !original.are(&part.original) || !modified.are(&part.modified) {
        return Err(CHANGED);
    }
    let mut merged: Vec<(&str, &str, &str)> = Vec::new();
    let mut next = 0;
    for change in &part.changes {
        original.copy(next..change.original.start, &mut merged).ok_or(CHANGED)?;
        match change.checked {
            true => modified.copy(change.modified.clone(), &mut merged),
            false => original.copy(change.original.clone(), &mut merged),
        }
        .ok_or(CHANGED)?;
        next = change.original.end;
    }
    original.copy(next..original.lines.len(), &mut merged).ok_or(CHANGED)?;
    let mut text = String::new();
    let last = merged.len().saturating_sub(1);
    for (index, (line, end, eol)) in merged.into_iter().enumerate() {
        text.push_str(line);
        if index < last {
            text.push_str(if end.is_empty() { eol } else { end });
        }
    }
    Ok(text)
}

/// Two names of one file.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let id = |path: &Path| std::fs::symlink_metadata(path).ok().map(|metadata| (metadata.dev(), metadata.ino()));
        id(a).is_some_and(|id_of_a| id(b) == Some(id_of_a))
    }
    #[cfg(not(unix))]
    {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
}

fn is_binary(content: &[u8]) -> bool {
    content[..content.len().min(BINARY_PROBE)].contains(&0)
}

/// What the window asks of one repository. The caller checks Workspace Trust first: git runs the repository's hooks
/// and filters.
#[derive(Clone)]
pub struct Repository {
    pub git: GitRunner,
    /// Environment of every call, under a command's own.
    env: Vec<(String, String)>,
}

impl Repository {
    pub fn new(git: GitRunner) -> Self {
        #[cfg(test)]
        let env = vec![("GIT_CONFIG_GLOBAL".into(), if cfg!(windows) { "NUL" } else { "/dev/null" }.into()), ("GIT_CONFIG_NOSYSTEM".into(), "1".into())];
        #[cfg(not(test))]
        let env = Vec::new();
        Repository { git, env }
    }

    /// The repository `folder` is in.
    pub fn of_folder(git: GitRunner) -> Option<Self> {
        Self::of_folder_cancellable(git, None)
    }

    pub fn of_folder_cancellable(git: GitRunner, cancel: Option<futures::future::AbortHandle>) -> Option<Self> {
        let mut query = GitCommand::query(["rev-parse", "--show-toplevel"]);
        query.cancel = cancel;
        let top = Repository::new(git.clone()).query_path(&query).ok()?;
        (!top.as_os_str().is_empty()).then(|| Repository::new(GitRunner { root: top, ..git }))
    }

    fn path(&self, arguments: &[&str]) -> Result<PathBuf, GitError> {
        self.query_path(&GitCommand::query(arguments.iter().copied()))
    }

    /// Remove only git's line end. A path can end with newlines of its own.
    fn query_path(&self, query: &GitCommand) -> Result<PathBuf, GitError> {
        let output = self.run(query)?;
        let path = output.strip_suffix(b"\n").unwrap_or(&output);
        std::str::from_utf8(path).map(PathBuf::from).map_err(|_| refused("The repository's path is not UTF-8."))
    }

    fn run(&self, command: &GitCommand) -> Result<Vec<u8>, GitError> {
        match self.env.is_empty() {
            true => self.git.run(command),
            false => self.git.run(&GitCommand { env: self.env.iter().chain(&command.env).cloned().collect(), ..command.clone() }),
        }
    }

    /// `run` as text without the last line end.
    fn text(&self, command: &GitCommand) -> Result<String, GitError> {
        self.run(command).map(|output| String::from_utf8_lossy(&output).trim_end_matches(['\n', '\r']).to_owned())
    }

    fn root(&self) -> &Path {
        &self.git.root
    }

    fn git_dir(&self) -> Result<PathBuf, GitError> {
        self.path(&["rev-parse", "--absolute-git-dir"])
    }

    /// A setting's value, `None` when it has none.
    fn config(&self, arguments: &[&str]) -> Option<String> {
        self.text(&GitCommand::query(["config"].iter().chain(arguments).copied())).ok().filter(|value| !value.is_empty())
    }

    pub fn status(&self, ignored: bool) -> Result<Status, GitError> {
        self.read_status(ignored, false)
    }

    /// A file added to the index and deleted on disk has two changes in the log but no whole-file change in Cmd+K.
    fn read_status(&self, ignored: bool, separate: bool) -> Result<Status, GitError> {
        let mut command = GitCommand::query(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--renames"]);
        command.args.extend(ignored.then(|| "--ignored=matching".to_owned()));
        let output = self.run(&command)?;
        let file_modes = self.config(&["--type=bool", "core.fileMode"]).is_none_or(|value| value != "false");
        let mut status = parse_status(&output, file_modes, separate);
        for change in &mut status.changes {
            let path = change.path.on_disk(self.root());
            if !change.submodule {
                change.disk = DiskVersion::read(&path);
            } else if change.kind != Kind::Deleted && path.join(".git").exists() {
                let path = path.to_str().ok_or_else(|| refused("The submodule path is not UTF-8."))?;
                change.worktree_link = Some(self.text(&GitCommand::query(["-C", path, "rev-parse", "--verify", "HEAD^{commit}"]))?);
            }
        }
        let git_dir = self.git_dir()?;
        let is = |name: &str| git_dir.join(name).exists();
        status.operation = if is("MERGE_HEAD") {
            Some(Operation::Merge)
        } else if is("CHERRY_PICK_HEAD") {
            Some(Operation::CherryPick)
        } else if is("REVERT_HEAD") {
            Some(Operation::Revert)
        } else {
            (is("rebase-merge") || is("rebase-apply")).then_some(Operation::Rebase)
        };
        Ok(status)
    }

    /// HEAD's version of a file, for its diff.
    pub fn original(&self, change: &Change) -> Result<Original, GitError> {
        let Some(blob) = change.head_blob.as_deref().filter(|_| !change.submodule) else { return Ok(Original { content: Vec::new(), splits: false }) };
        // HEAD can have a large version of a file that is small on disk.
        let stored = self.run(&GitCommand::query(["cat-file", "blob", blob]).limit(SHOWN_BYTES))?;
        let path = change.original.as_ref().unwrap_or(&change.path);
        let content = match std::str::from_utf8(&path.0) {
            Ok(path) => self.run(&GitCommand::query(["cat-file".to_owned(), "--filters".to_owned(), format!("--path={path}"), blob.to_owned()]).limit(SHOWN_BYTES))?,
            Err(_) => stored.clone(),
        };
        let same_lines = |a: &str, b: &str| Lines::new(a).lines.iter().map(|line| line.0).eq(Lines::new(b).lines.iter().map(|line| line.0));
        let splits = matches!(change.kind, Kind::Modified | Kind::Renamed)
            && !is_binary(&stored)
            && std::str::from_utf8(&stored).is_ok_and(|stored| std::str::from_utf8(&content).is_ok_and(|content| same_lines(stored, content)));
        Ok(Original { content, splits })
    }

    /// The message a new commit starts with: the one a merge or a squash prepared, else the template.
    pub fn prepared_message(&self) -> Option<String> {
        let git_dir = self.git_dir().ok()?;
        let read = |path: PathBuf| std::fs::read_to_string(path).ok().filter(|text| !text.trim().is_empty());
        let comment = self.config(&["core.commentChar"]).filter(|comment| comment != "auto").unwrap_or_else(|| "#".to_owned());
        let without_comments = |text: String| text.lines().filter(|line| !line.starts_with(&comment)).collect::<Vec<_>>().join("\n").trim_end().to_owned();
        ["MERGE_MSG", "SQUASH_MSG"].iter().find_map(|name| read(git_dir.join(name))).map(without_comments).or_else(|| {
            let template = PathBuf::from(self.config(&["--type=path", "commit.template"])?);
            read(self.root().join(template))
        })
    }

    pub fn message_of(&self, commit: &str) -> Result<String, GitError> {
        self.text(&GitCommand::query(["log", "-1", "--format=%B", "--end-of-options", commit])).map(|message| message.trim_end().to_owned())
    }

    /// Commits exactly `request.files`. When it fails, the index and the working tree are as before, but for what a
    /// hook itself wrote to the files.
    #[cfg(test)]
    pub fn commit(&self, request: &CommitRequest) -> Result<Committed, GitError> {
        self.finish(self.prepare(request)?, None)
    }

    /// Everything of a commit up to git's part, with the tree git gets.
    pub fn prepare(&self, request: &CommitRequest) -> Result<Prepared, GitError> {
        self.prepare_from(request, None)
    }

    fn prepare_from(&self, request: &CommitRequest, staged: Option<&WorkingChanges>) -> Result<Prepared, GitError> {
        let git_dir = self.git_dir()?;
        let index = git_dir.join("index");
        let lock = self.lock(&index)?;
        let status = self.read_status(false, staged.is_some())?;
        self.check(request, &status)?;
        let session = selection::Session::start(&git_dir)?;
        let staging = Temporary(session.0.join("index"));
        if let Some(shown) = staged {
            let current = WorkingChanges::from_status(&status);
            shown.check(&current)?;
            if current.staged != shown.staged {
                return Err(refused("The staged changes no longer match the list. Review them again."));
            }
            copy_index(&index, &staging.0).map_err(io_error("Cannot copy the index"))?;
        } else {
            self.stage(request, &status, &index, &staging)?;
        }

        let mut command = GitCommand::new(["commit"]).env("GIT_INDEX_FILE", staging.env()?);
        command.args.extend(request.amend.then(|| "--amend".to_owned()));
        command.args.extend(request.sign_off.then(|| "--signoff".to_owned()));
        command.args.extend(request.skip_hooks.then(|| "--no-verify".to_owned()));
        command.args.extend(request.author.as_ref().map(|author| format!("--author={author}")));
        match &request.fixup {
            Some(commit) => command.args.push(format!("--fixup={commit}")),
            None => {
                // The template's comment lines are not part of the message, as after an editor.
                command.args.extend(self.config(&["commit.template"]).map(|_| "--cleanup=strip".to_owned()));
                command.args.extend(["--file=-".to_owned()]);
                command.input = request.message.clone().into_bytes();
            }
        }
        let (command, tree, base) = self.guard_selection(command, request, &status, &session, &staging.env()?, staged.is_some())?;
        let bases = self.bases(request, &status, &git_dir, base)?;
        Ok(Prepared { tree, bases, request: request.clone(), exact: staged.is_some(), status, command, index, _staging: staging, session, _lock: lock })
    }

    /// Makes the commit. `approve` gets the tree of a commit that a hook changed, while git waits for the answer.
    pub fn finish(&self, prepared: Prepared, approve: Option<&(dyn Fn(&str) -> bool + Sync)>) -> Result<Committed, GitError> {
        let Prepared { request, status, command, index, session, exact, .. } = &prepared;
        let result = match approve {
            Some(approve) => session.answering(approve, || self.run(&command.clone().env("RSCODE_CHECK_ASKS", "1"))),
            None => self.run(command),
        };
        let head = self.head();
        // The repository says whether the commit exists, not how the call ended: a hook's background program can hold
        // git's output open after git is done. Then the index must follow the commit all the same.
        if result.is_err() && head == status.head || head.is_none() || head != session.accepted() || !self.is_our_commit(head.as_deref(), status.head.as_deref(), request.amend) {
            return Err(result.err().unwrap_or_else(|| refused("HEAD does not match the proposed commit. Check the history and the index.")));
        }
        let mut warning = result.err().and_then(|error| error.code.filter(|code| *code != 0).map(|_| error.message));
        let hash = head.ok_or_else(|| refused("git made no commit."))?;
        if !exact && let Err(error) = self.follow_head(request, status.head.as_deref(), &hash, index, &session.0) {
            warning = Some(format!("The commit was made, but the index could not follow it: {error}"));
        }
        Ok(Committed { hash, warning })
    }

    /// Whether `head` is on top of `before`, or in its place for an amend, and not where another process moved HEAD.
    fn is_our_commit(&self, head: Option<&str>, before: Option<&str>, amend: bool) -> bool {
        let parents = |commit: &str| self.text(&GitCommand::query(["log", "-1", "--format=%P", commit])).ok();
        let Some(after) = head.and_then(parents) else { return false };
        match (before, amend) {
            (None, _) => after.is_empty(),
            (Some(before), true) => parents(before).is_some_and(|before| before == after),
            (Some(before), false) => after.split(' ').next() == Some(before),
        }
    }

    fn head(&self) -> Option<String> {
        self.text(&GitCommand::query(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).ok()
    }

    /// What git would refuse late, or not at all.
    fn check(&self, request: &CommitRequest, status: &Status) -> Result<(), GitError> {
        if request.head != status.head {
            return Err(refused("HEAD has moved since the changes were shown. Check them and commit again."));
        }
        if request.branch != status.branch || request.operation != status.operation {
            return Err(refused("The branch or Git operation changed. Review the files before committing."));
        }
        if (request.amend || request.fixup.is_some()) && status.head.is_none() {
            return Err(refused("There is no commit to amend."));
        }
        let conflicted = |path: &RepoPath| status.changes.iter().any(|change| change.kind == Kind::Conflict && change.path == *path);
        if let Some(path) = request.files.iter().flat_map(|file| file.change.paths()).find(|path| conflicted(path)) {
            return Err(refused(format!("{} has conflicts. Resolve them before you commit.", path.label())));
        }
        if let Some(file) = request.files.iter().find(|file| file.change.kind == Kind::Ignored || file.part.is_some() && !matches!(file.change.kind, Kind::Modified | Kind::Renamed)) {
            return Err(refused(format!("{} cannot be committed this way.", file.change.path.label())));
        }
        if request.amend || request.fixup.is_some() {
            let id = request.fixup.as_ref().or(status.head.as_ref()).and_then(|id| crate::git_log::Oid::parse(id)).ok_or_else(|| refused("The commit to amend no longer exists."))?;
            crate::git_log::Repository::open(self.git.clone())?.require_unprotected(id)?;
        }
        self.require_current(status, request.files.iter().map(|file| &file.change))?;
        let Some(operation) = status.operation else { return Ok(()) };
        let name = operation.label();
        if status.changes.iter().any(|change| change.kind == Kind::Conflict) {
            return Err(refused(format!("The {name} has unresolved conflicts. Resolve them before you commit.")));
        }
        if !operation.takes_everything() {
            return Ok(());
        }
        if request.amend || request.fixup.is_some() {
            return Err(refused(format!("A commit cannot be amended during a {name}.")));
        }
        let whole: HashSet<&RepoPath> = request.files.iter().filter(|file| file.part.as_ref().is_none_or(|part| part.changes.iter().all(|change| change.checked))).map(|file| &file.change.path).collect();
        match !status.index_only.is_empty() || status.changes.iter().any(|change| change.kind.tracked() && !whole.contains(&change.path)) {
            true => Err(refused(format!("The commit that ends a {name} cannot be partial. Check all changes."))),
            false => Ok(()),
        }
    }

    /// Check both names of a rename. A selected file can replace an entire subtree, including a staged-only file
    /// that the whole-file diff does not show.
    fn require_current<'a>(&self, status: &Status, changes: impl IntoIterator<Item = &'a Change>) -> Result<(), GitError> {
        let mut selected = HashSet::new();
        let mut written = std::collections::BTreeSet::new();
        for change in changes {
            let start = status.changes.partition_point(|current| current.path < change.path);
            let mut matches = status.changes[start..].iter().take_while(|current| current.path == change.path).filter(|current| current.kind.tracked() == change.kind.tracked());
            if matches.next() != Some(change) || matches.next().is_some() {
                return Err(refused(format!("{} has changed since its diff was shown. Review the changes and try again.", change.path.label())));
            }
            if change.kind != Kind::Deleted {
                written.insert(change.path.0.as_slice());
            }
            for path in change.paths() {
                if !selected.insert(path.0.as_slice()) {
                    return Err(refused(format!("{} appears twice in the selection.", path.label())));
                }
            }
        }
        for path in status.changes.iter().flat_map(Change::paths).filter(|path| !selected.contains(path.0.as_slice())).chain(&status.index_only) {
            if selection::overlaps(&written, &path.0) {
                return Err(refused(format!("This would also change {}. Review the file and directory changes together.", path.label())));
            }
        }
        Ok(())
    }

    /// The index's lock, as git takes it: whoever has it makes every other writer wait or fail.
    fn lock(&self, index: &Path) -> Result<Temporary, GitError> {
        let path = index.with_extension("lock");
        match File::create_new(&path) {
            Ok(_) => Ok(Temporary(path)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(refused(format!("Another git process is working in this repository. If none is, remove {}.", path.display())))
            }
            Err(error) => Err(io_error("The index cannot be locked")(error)),
        }
    }

    /// Fills `staging` with HEAD and the checked files.
    fn stage(&self, request: &CommitRequest, status: &Status, index: &Path, staging: &Temporary) -> Result<(), GitError> {
        let env = staging.env()?;
        let run = |command: GitCommand| self.run(&GitCommand { quiet: true, ..command }.env("GIT_INDEX_FILE", env.clone()).env("GIT_OPTIONAL_LOCKS", "1"));
        // The copy keeps what git knows of the files on disk, so it does not read all of them again.
        if index.exists() {
            copy_index(index, &staging.0).map_err(io_error("The index cannot be copied"))?;
        }
        match &status.head {
            Some(head) => run(GitCommand::new(["read-tree", "--reset", head]))?,
            None => run(GitCommand::new(["read-tree", "--empty"]))?,
        };
        let removed = request.files.iter().flat_map(|file| file.change.original.iter().chain((file.change.kind == Kind::Deleted).then_some(&file.change.path)));
        let removed = nul_separated(removed);
        if !removed.is_empty() {
            run(GitCommand::new(["update-index", "-z", "--force-remove", "--stdin"]).input(removed))?;
        }
        // Not `git add`: its pathspecs take a folder's files too, and it skips ignored ones.
        let added = nul_separated(request.files.iter().filter(|file| file.change.kind != Kind::Deleted).map(|file| &file.change.path));
        if !added.is_empty() {
            run(GitCommand::new(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"]).input(added))?;
        }
        let parts: Vec<(&Change, &Part)> = request.files.iter().filter_map(|file| Some((&file.change, file.part.as_ref()?))).collect();
        let modes = request.files.iter().any(|file| file.change.staged_mode.is_some());
        if !parts.is_empty() || modes {
            let staged = entries_by_path(&run(GitCommand::new(["ls-files", "-s", "-z"]))?);
            let mut info = Vec::new();
            for (change, part) in &parts {
                let blob = self.partial_blob(change, part, staged.get(&change.path).map(|entry| entry.blob.as_str()), &run)?;
                let mode = change.staged_mode.as_deref().or_else(|| staged.get(&change.path).map(|entry| entry.mode.as_str())).unwrap_or("100644");
                if let Some(index) = &change.index
                    && (Some(&index.mode) != change.head_mode.as_ref() && mode != index.mode
                        || Some(&index.blob) != change.head_blob.as_ref() && index.blob != blob
                            && staged.get(&change.path).is_none_or(|entry| entry.blob != index.blob))
                {
                    return Err(refused(format!("{} has a separate staged version. Commit or unstage it before selecting individual changes.", change.path.label())));
                }
                push_entry(&mut info, mode, &blob, &change.path);
            }
            for file in request.files.iter().filter(|file| file.part.is_none()) {
                if let (Some(mode), Some(entry)) = (&file.change.staged_mode, staged.get(&file.change.path)) {
                    push_entry(&mut info, mode, &entry.blob, &file.change.path);
                }
            }
            if !info.is_empty() {
                run(GitCommand::new(["update-index", "-z", "--index-info"]).input(info))?;
            }
        }
        // `git commit` says it in a page of status.
        for file in &request.files {
            let change = &file.change;
            if !change.submodule && change.disk != DiskVersion::read(&change.path.on_disk(self.root())) {
                return Err(refused(format!("{} changed while Git was reading it. Review the file again.", change.path.label())));
            }
        }
        let moves_on = request.amend || request.fixup.is_some() || status.operation.is_some();
        if let (Some(head), false) = (&status.head, moves_on)
            && run(GitCommand::new(["diff-index", "--cached", "--quiet", head])).is_ok()
        {
            return Err(refused("The checked files have no changes to commit."));
        }
        Ok(())
    }

    /// The blob of a file taken in part. `cleaned` is what git made of the whole file, so line ends and filters are
    /// git's own work, and only lines move here.
    fn partial_blob(&self, change: &Change, part: &Part, cleaned: Option<&str>, run: &dyn Fn(GitCommand) -> Result<Vec<u8>, GitError>) -> Result<String, GitError> {
        let name = change.path.label();
        let refuse = |why: &str| refused(format!("{name} {why}. Refresh, or commit the whole file."));
        let (Some(head), Some(cleaned)) = (change.head_blob.as_deref(), cleaned) else { return Err(refuse("has changed since its diff was shown")) };
        let blob = |hash: &str| run(GitCommand::new(["cat-file", "blob", hash]));
        let (original, modified) = (blob(head)?, blob(cleaned)?);
        if is_binary(&original) || is_binary(&modified) {
            return Err(refuse("is binary"));
        }
        let (Ok(original), Ok(modified)) = (String::from_utf8(original), String::from_utf8(modified)) else { return Err(refuse("is not UTF-8")) };
        let merged = merge_part(&original, &modified, part).map_err(refuse)?;
        let hash = run(GitCommand::new(["hash-object", "-w", "--no-filters", "--stdin"]).input(merged))?;
        Ok(String::from_utf8_lossy(&hash).trim().to_owned())
    }

    /// Moves the committed paths of the real index to the new HEAD, and what the hooks added to the commit; every
    /// other entry stays as it is staged. The caller holds the lock.
    fn follow_head(&self, request: &CommitRequest, before: Option<&str>, head: &str, index: &Path, git_dir: &Path) -> Result<(), GitError> {
        let mut paths: HashSet<RepoPath> = request.files.iter().flat_map(|file| file.change.paths().cloned()).collect();
        let mut info = Vec::new();
        if let Some(before) = before {
            let output = self.run(&GitCommand::query(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", before, head]))?;
            let mut records = output.split(|byte| *byte == 0);
            while let (Some(record), Some(path)) = (records.next(), records.next()) {
                let record = String::from_utf8_lossy(record).into_owned();
                let fields: Vec<&str> = record.trim_start_matches(':').split(' ').collect();
                let [_, mode, _, blob, ..] = fields[..] else { continue };
                let path = RepoPath::new(path);
                // Zeros for a deleted path, which `--index-info` takes as its removal.
                push_entry(&mut info, if mode == "000000" { "0" } else { mode }, blob, &path);
                paths.remove(&path);
            }
        }
        // Checked files that HEAD has as before, and a first commit's.
        if !paths.is_empty() || before.is_none() {
            let tree = entries_by_path(&self.run(&GitCommand::query(["ls-tree", "-r", "-z", "--full-tree", head]))?);
            if before.is_none() {
                paths.extend(tree.keys().cloned());
            }
            let nothing = "0".repeat(head.len());
            for path in &paths {
                match tree.get(path) {
                    Some(entry) => push_entry(&mut info, &entry.mode, &entry.blob, path),
                    None => push_entry(&mut info, "0", &nothing, path),
                }
            }
        }
        let next = Temporary(git_dir.join("next"));
        let env = next.env()?;
        let run = |command: GitCommand| self.run(&GitCommand { quiet: true, ..command }.env("GIT_INDEX_FILE", env.clone()).env("GIT_OPTIONAL_LOCKS", "1"));
        match index.exists() {
            true => copy_index(index, &next.0).map_err(io_error("The index cannot be copied"))?,
            false => drop(run(GitCommand::new(["read-tree", "--empty"]))?),
        }
        run(GitCommand::new(["update-index", "-z", "--replace", "--index-info"]).input(info))?;
        // Fails when files differ from the index, which is fine: it only notes the ones that do not.
        let _ = run(GitCommand::new(["update-index", "-q", "--refresh"]));
        std::fs::rename(&next.0, index).map_err(io_error("The index cannot be replaced"))
    }

    /// Whether HEAD's version of the files can go to the disk without overwriting a file git does not know, an ignored
    /// one too: `git checkout` of a path replaces whatever is there, a folder with all its files.
    fn check_restorable(&self, changes: &[Change]) -> Result<(crate::git_log::Repository, Status), GitError> {
        if changes.is_empty() || changes.iter().any(|change| change.kind == Kind::Ignored) {
            return Err(refused("Select files with changes first."));
        }
        let repository = crate::git_log::Repository::open(self.git.clone())?;
        let status = self.status(false)?;
        let paths = changes.iter().filter(|change| change.kind.tracked() && !change.submodule).flat_map(Change::paths)
            .map(|path| String::from_utf8(path.0.clone()).map_err(|_| refused("Cannot check an invalid UTF-8 file name before restoring it.")))
            .collect::<Result<Vec<_>, _>>()?;
        if let Some(path) = repository.untracked_at(&paths)?.first() {
            return Err(refused(format!("{path} would be lost. Move it away before restoring files.")));
        }
        self.require_current(&status, changes)?;
        // checkout of a path also replaces colliding index entries, even when they have no file on disk.
        let restored = changes.iter().filter(|change| change.kind.tracked() && change.kind != Kind::Added)
            .map(|change| change.original.as_ref().unwrap_or(&change.path).0.as_slice()).collect();
        let selected: HashSet<_> = changes.iter().map(|change| &change.path).collect();
        let unselected = status.changes.iter().filter(|change| change.index.is_some() && !selected.contains(&change.path)).map(|change| &change.path);
        if let Some(path) = status.index_only.iter().chain(unselected).find(|path| selection::overlaps(&restored, &path.0)) {
            return Err(refused(format!("Restoring these files would also replace the staged version of {}.", path.label())));
        }
        for change in changes.iter().filter(|change| !change.submodule && matches!(change.kind, Kind::Modified | Kind::Conflict | Kind::Deleted | Kind::Renamed)) {
            let path = change.original.as_ref().unwrap_or(&change.path);
            let target = path.on_disk(self.root());
            let own = match change.kind {
                // HEAD's file, changed: the caller saved it.
                Kind::Modified | Kind::Conflict => true,
                // Only the case of the name changed, on a disk that ignores it.
                Kind::Renamed => same_file(&target, &change.path.on_disk(self.root())),
                _ => false,
            };
            let blocked_by = match std::fs::symlink_metadata(&target) {
                Ok(metadata) if metadata.is_dir() || !own => Some(target.as_path()),
                _ => target.ancestors().skip(1).take_while(|folder| *folder != self.root()).find(|folder| std::fs::symlink_metadata(folder).is_ok_and(|metadata| !metadata.is_dir())),
            };
            if let Some(blocked_by) = blocked_by {
                return Err(refused(format!("{} cannot be restored: {} is in its place and would be lost. Move it away first.", path.label(), blocked_by.display())));
            }
        }
        Ok((repository, status))
    }

    /// Puts HEAD's version of tracked files back in the index and on disk, a renamed one under its old name. A file
    /// that HEAD does not have stays on disk as an unversioned one. The caller has saved the discarded contents and
    /// asked first.
    pub fn roll_back(&self, changes: &[Change]) -> Result<(), GitError> {
        if changes.iter().any(|change| change.submodule && change.original.is_some()) {
            return Err(refused("A renamed submodule cannot be rolled back here. Check the submodule and its original location first."));
        }
        let (repository, _) = self.check_restorable(changes)?;
        let selected = changes.iter().filter(|change| change.kind != Kind::Conflict).flat_map(Change::paths).filter_map(|path| std::str::from_utf8(&path.0).ok()).collect();
        repository.require_staged_on_disk("Rollback", Some(&selected))?;
        let has_head = self.head().is_some();
        let (mut forgotten, mut restored, mut links) = (Vec::new(), Vec::new(), Vec::new());
        for change in changes.iter().filter(|change| change.kind.tracked()) {
            match change.kind {
                Kind::Added => forgotten.push(&change.path),
                Kind::Renamed => {
                    forgotten.push(&change.path);
                    restored.extend(&change.original);
                }
                // The submodule's own checkout is not touched.
                _ if change.submodule => links.push(&change.path),
                Kind::Conflict if !has_head || !self.in_head(&change.path) => forgotten.push(&change.path),
                _ => restored.push(&change.path),
            }
        }
        if !forgotten.is_empty() {
            self.run(&GitCommand::new(["update-index", "-z", "--force-remove", "--stdin"]).input(nul_separated(forgotten)))?;
        }
        if !links.is_empty() {
            self.run(&with_paths(GitCommand::new(["reset", "--quiet", "HEAD"]), links))?;
        }
        for change in changes {
            if let Some(original) = &change.original {
                let (from, to) = (change.path.on_disk(self.root()), original.on_disk(self.root()));
                let _ = to.parent().map(std::fs::create_dir_all);
                std::fs::rename(&from, &to).map_err(io_error("The file cannot be moved back"))?;
            }
        }
        if !restored.is_empty() {
            self.run(&with_paths(GitCommand::new(["checkout", "HEAD"]), restored))?;
        }
        Ok(())
    }

    fn in_head(&self, path: &RepoPath) -> bool {
        std::str::from_utf8(&path.0).is_ok_and(|path| self.run(&GitCommand::query(["cat-file".to_owned(), "-e".to_owned(), format!("HEAD:{path}")])).is_ok())
    }

    /// Stashes the files, unversioned ones too, and leaves HEAD's versions.
    pub fn stash(&self, changes: &[Change], message: &str) -> Result<(), GitError> {
        let (repository, status) = self.check_restorable(changes)?;
        if status.operation.is_some() || changes.iter().any(|change| change.submodule || change.kind == Kind::Conflict) {
            return Err(refused("Finish the Git operation or stash changes inside the submodule first."));
        }
        let selected: HashSet<_> = changes.iter().map(|change| &change.path).collect();
        let mut outside = status.changes.iter().filter(|change| change.kind.tracked() && !selected.contains(&change.path)).peekable();
        let everything = outside.peek().is_none();
        if !status.index_only.is_empty() || outside.any(|change| change.states[0] != b'.') {
            return Err(refused("Git would include other staged files in the stash. Commit or unstage them first."));
        }
        let untracked = changes.iter().any(|change| change.kind == Kind::Unversioned);
        if everything && !untracked {
            return repository.stash(message).map(drop);
        }
        if changes.iter().any(|change| change.kind == Kind::Renamed || change.states[0] == b'D') {
            return Err(refused("Stash renamed or removed files with all tracked changes, separately from new files."));
        }
        let mut command = GitCommand::new(["stash", "push"]);
        command.args.extend(untracked.then(|| "--include-untracked".to_owned()));
        command.args.push(format!("--message={message}"));
        repository.stash_command(with_paths(command, changes.iter().flat_map(Change::paths))).map(drop)
    }

    pub(crate) fn check_deletion(&self, changes: &[Change]) -> Result<(), GitError> {
        let status = self.status(changes.iter().any(|change| change.kind == Kind::Ignored))?;
        self.require_current(&status, changes)?;
        for change in changes {
            let file = change.path.on_disk(self.root());
            let invalid_parent = file.ancestors().skip(1).take_while(|parent| *parent != self.root()).any(|parent| !std::fs::symlink_metadata(parent).is_ok_and(|meta| meta.is_dir()));
            if file.to_str().is_none() || invalid_parent || !std::fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() || meta.is_symlink()) {
                return Err(refused(format!("{} is not a single file inside this repository.", change.path.label())));
            }
        }
        Ok(())
    }

    /// The files are resolved as they are on disk.
    pub fn mark_resolved(&self, paths: &[RepoPath]) -> Result<(), GitError> {
        let status = self.status(false)?;
        for path in paths {
            if !status.changes.iter().any(|change| change.kind == Kind::Conflict && change.path == *path) {
                return Err(refused(format!("{} is no longer in conflict.", path.label())));
            }
            let file = path.on_disk(self.root());
            match std::fs::symlink_metadata(&file) {
                Ok(metadata) if metadata.is_file() => {
                    let content = std::fs::read(&file).map_err(io_error("Cannot check the conflict markers"))?;
                    let marker = |line: &[u8]| {
                        let length = line.iter().take_while(|byte| **byte == b'<').count();
                        length >= 7 && line.get(length) == Some(&b' ')
                    };
                    if content.split(|byte| *byte == b'\n').any(marker) {
                        return Err(refused(format!("{} still has conflict markers.", path.label())));
                    }
                }
                Ok(metadata) if metadata.is_symlink() => {}
                Ok(_) => return Err(refused(format!("{} is not a file.", path.label()))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io_error("Cannot check the conflicted file")(error)),
            }
        }
        self.run(&GitCommand::new(["update-index", "--add", "--remove", "-z", "--stdin"]).input(nul_separated(paths))).map(drop)
    }

    /// The commits of one file, through its renames, newest first.
    pub fn file_history(&self, path: &RepoPath, count: usize) -> Result<Vec<CommitSummary>, GitError> {
        let Ok(path) = std::str::from_utf8(&path.0) else { return Err(refused("The file's name is not UTF-8.")) };
        let count = format!("--max-count={count}");
        let command = GitCommand::query(["log", &count, "--follow", "--name-status", "-z", LOG_FORMAT, "--", path]).env("GIT_LITERAL_PATHSPECS", "1");
        let output = self.run(&command)?;
        Ok(parse_log(&output).into_iter().map(|(commit, files)| CommitSummary { path: files.into_iter().next().map(|(_, path)| path), ..commit }).collect())
    }
}

/// `git log -z --name-status` in `LOG_FORMAT`. Read field by field, never searched for a mark: a path can have any byte
/// but NUL in it and must not pass for a commit.
fn parse_log(output: &[u8]) -> Vec<(CommitSummary, Vec<(Kind, RepoPath)>)> {
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    let mut fields = output.split(|byte| *byte == 0);
    let mut commits: Vec<(CommitSummary, Vec<(Kind, RepoPath)>)> = Vec::new();
    while let Some(field) = fields.next() {
        // git puts a line end before the first file of a commit.
        let field = field.strip_prefix(b"\n").unwrap_or(field);
        match field.first() {
            None => {}
            Some(1) => {
                let mut next = || fields.next().map(text).unwrap_or_default();
                let (subject, author, time) = (next(), next(), next());
                commits.push((CommitSummary { hash: text(&field[1..]), subject, author, time: time.parse().unwrap_or(0), path: None }, Vec::new()));
            }
            Some(state) => {
                let Some(mut path) = fields.next() else { break };
                let kind = match state {
                    b'A' => Kind::Added,
                    b'D' => Kind::Deleted,
                    // The old path comes first.
                    b'R' | b'C' => {
                        path = fields.next().unwrap_or(path);
                        Kind::Renamed
                    }
                    _ => Kind::Modified,
                };
                if let Some((_, files)) = commits.last_mut() {
                    files.push((kind, RepoPath::new(path)));
                }
            }
        }
    }
    commits
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    mode: String,
    blob: String,
}

/// `ls-files -s -z` (mode, blob, stage) or `ls-tree -r -z` (mode, type, blob).
fn entries_by_path(output: &[u8]) -> std::collections::HashMap<RepoPath, Entry> {
    let records = output.split(|byte| *byte == 0);
    records
        .filter_map(|record| {
            let tab = record.iter().position(|byte| *byte == b'\t')?;
            let fields = String::from_utf8_lossy(&record[..tab]).into_owned();
            let fields: Vec<&str> = fields.split(' ').collect();
            let [mode, second, third] = fields[..] else { return None };
            let blob = if matches!(second, "blob" | "commit" | "tree") { third } else { second };
            Some((RepoPath::new(&record[tab + 1..]), Entry { mode: mode.to_owned(), blob: blob.to_owned() }))
        })
        .collect()
}

/// An entry of `update-index -z --index-info`.
fn push_entry(info: &mut Vec<u8>, mode: &str, blob: &str, path: &RepoPath) {
    info.extend_from_slice(format!("{mode} {blob} 0\t").as_bytes());
    info.extend_from_slice(&path.0);
    info.push(0);
}
