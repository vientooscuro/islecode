//! Checkpoints of a working tree as commits under `SPACE`. A snapshot goes through a copy of the index, so git hashes
//! only the files that differ from it, and nothing of the person's is touched: index, HEAD, stash and working tree.
//! Blocking: background threads only, in a trusted folder.
use crate::{
    git_command::{GitCommand, GitError, GitRunner},
    git_commit::copy_index,
    git_log::Oid,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Neither a branch nor a tag, so `git push`, `--all` and `--tags` leave it here. Only a mirror push sends everything.
const SPACE: &str = "refs/islecode/checkpoints";
pub(super) const LARGE: u64 = 5 * 1024 * 1024;
/// The content read at once for a diff or a restore.
const TOTAL: u64 = 64 * 1024 * 1024;
const PATHS: usize = 20_000;
const LIST_LIMIT: usize = 16 * 1024 * 1024;
const TEMPORARY: &str = "islecode-checkpoint-";
/// A turn without an end is kept this long whatever the limits say: its agent may still work.
const OPEN: i64 = 12 * 60 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Reason {
    Large,
    Secret,
    Filter,
    Repository,
    Unreadable,
}

impl Reason {
    pub fn label(self) -> &'static str {
        match self {
            Reason::Large => "over 5 MB",
            Reason::Secret => "may hold a secret",
            Reason::Filter => "stored by a Git filter",
            Reason::Repository => "a repository of its own",
            Reason::Unreadable => "not readable",
        }
    }
}

/// A changed file that a snapshot leaves out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Skipped {
    pub path: String,
    pub reason: Reason,
}

#[derive(Clone, Debug)]
pub(super) struct Snapshot {
    pub tree: String,
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Edge {
    Before,
    After,
}

/// The message of a checkpoint's commit.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Meta {
    turn: String,
    edge: Edge,
    /// The chat's key or the provider's session.
    session: String,
    agent: String,
    title: String,
    time: i64,
    /// The linked worktree by git's own name for it, empty for the main one. A path would tell where the person works.
    tree: String,
    skipped: Vec<Skipped>,
    #[serde(default)]
    files: usize,
    #[serde(default)]
    overlaps: bool,
    #[serde(default)]
    restore: bool,
}

/// Whose turn it is.
#[derive(Clone, Debug, Default)]
pub(super) struct Who {
    pub turn: String,
    pub session: String,
    pub agent: String,
    pub title: String,
    /// The safety checkpoint of a restore.
    pub restore: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Turn {
    pub who: Who,
    pub tree: String,
    pub start: i64,
    pub before: Snapshot,
    /// None while the turn runs, and when the app closed during it.
    pub after: Option<Snapshot>,
    pub end: i64,
    pub files: usize,
    pub overlaps: bool,
    refs: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Keep {
    pub days: i64,
    pub count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Entry {
    pub mode: String,
    pub id: String,
}

impl Entry {
    pub fn link(&self) -> bool {
        self.mode == "120000"
    }
    pub fn executable(&self) -> bool {
        self.mode == "100755"
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Change {
    pub path: String,
    /// The path before a rename.
    pub from: Option<String>,
    pub before: Option<Entry>,
    pub after: Option<Entry>,
}

#[derive(Clone)]
pub(super) struct Store {
    git: GitRunner,
    pub root: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
    /// As `Meta::tree`.
    pub tree: String,
}

fn text(error: GitError) -> String {
    format!("Git: {}", error.message.lines().next().unwrap_or("no answer"))
}

/// In milliseconds: two turns can share a second.
pub(super) fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

pub(super) fn nonce() -> String {
    exthost::main_thread_storage::generate_uuid().replace('-', "")
}

/// A name that keys and passwords usually have. The content is not read for this.
pub(in crate::workbench) fn secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    let example = [".example", ".sample", ".template", ".dist"].iter().any(|end| name.ends_with(end));
    if name == ".env" || (name.starts_with(".env.") && !example) || name.ends_with(".env") {
        return true;
    }
    let stem = name.split('.').next().unwrap_or(&name);
    matches!(name.as_str(), ".netrc" | ".npmrc" | ".pypirc" | ".pgpass" | ".htpasswd" | ".git-credentials" | "auth.json" | "id_rsa" | "id_ecdsa" | "id_ed25519" | "id_dsa")
        || (matches!(stem, "credentials" | "secrets") && !name.ends_with(".rs") && !name.ends_with(".md"))
        || name.starts_with("service-account") && name.ends_with(".json")
        || [".key", ".pem", ".p8", ".p12", ".pfx", ".jks", ".keystore", ".keychain-db", ".kdbx"].iter().any(|end| name.ends_with(end))
}

/// A file or a folder of its own beside the index, removed with the value.
struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        let _ = fs::remove_file(self.0.with_extension("lock"));
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fields(output: &[u8]) -> impl Iterator<Item = &[u8]> {
    output.split(|byte| *byte == 0).filter(|field| !field.is_empty())
}

impl Store {
    /// None where `folder` is in no repository with a working tree.
    pub fn open(program: &str, folder: &Path) -> Result<Option<Store>, String> {
        let git = GitRunner::new(program, folder, Arc::default());
        let query = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"];
        let output = match run(&git, &query, |command| command) {
            Ok(output) => output,
            Err(error) if error.message.contains("not a git repository") || error.message.contains("must be run in a work tree") => return Ok(None),
            Err(error) => return Err(text(error)),
        };
        let output = String::from_utf8(output).map_err(|_| "The repository's path is not UTF-8.")?;
        let mut lines = output.lines().map(PathBuf::from);
        let (Some(root), Some(git_dir), Some(common_dir)) = (lines.next(), lines.next(), lines.next()) else { return Ok(None) };
        let tree = match git_dir == common_dir {
            true => String::new(),
            false => git_dir.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        };
        Ok(Some(Store { git: GitRunner { root: root.clone(), ..git }, root, git_dir, common_dir, tree }))
    }

    pub fn same_repository(&self, other: &Store) -> bool {
        self.common_dir == other.common_dir
    }

    /// The working tree of `Turn::tree`, if it still exists.
    pub fn root_of(&self, tree: &str) -> Option<PathBuf> {
        if tree == self.tree {
            return Some(self.root.clone());
        }
        let root = if tree.is_empty() {
            let list = self.git(&["worktree", "list", "--porcelain", "-z"]).ok()?;
            PathBuf::from(std::str::from_utf8(fields(&list).next()?).ok()?.strip_prefix("worktree ")?)
        } else {
            let link = fs::read_to_string(self.common_dir.join("worktrees").join(tree).join("gitdir")).ok()?;
            PathBuf::from(link.trim_end()).parent()?.to_owned()
        };
        root.is_dir().then_some(root)
    }

    fn git(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        self.git_with(args, |command| command)
    }

    fn git_with(&self, args: &[&str], with: impl FnOnce(GitCommand) -> GitCommand) -> Result<Vec<u8>, String> {
        run(&self.git, args, with).map_err(text)
    }

    fn id(&self, args: &[&str], with: impl FnOnce(GitCommand) -> GitCommand) -> Result<String, String> {
        let output = String::from_utf8(self.git_with(args, with)?).unwrap_or_default();
        Oid::parse(output.trim()).map(|id| id.to_string()).ok_or_else(|| "Git gave no object name.".into())
    }

    fn temporary(&self) -> Temporary {
        Temporary(self.git_dir.join(format!("{TEMPORARY}{}", nonce())))
    }

    /// The working tree as a git tree. Untracked files are in it, ignored ones are not.
    pub fn snapshot(&self) -> Result<Snapshot, String> {
        // An agent or the person can write while git reads; the second try finds the file at rest.
        self.try_snapshot().or_else(|_| self.try_snapshot())
    }

    fn try_snapshot(&self) -> Result<Snapshot, String> {
        let index = self.temporary();
        match copy_index(&self.git_dir.join("index"), &index.0) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(format!("The index is not readable: {error}")),
            _ => {}
        }
        let file = index.0.to_str().ok_or("The repository's path is not UTF-8.")?;
        let git = |args: &[&str], input: Vec<u8>| self.git_with(args, |command| command.env("GIT_INDEX_FILE", file).input(input).limit(LIST_LIMIT));
        let listed = git(&["ls-files", "-z", "--modified", "--deleted", "--others", "--exclude-standard", "--deduplicate"], Vec::new())?;
        let (mut paths, mut skipped) = (Vec::new(), Vec::new());
        for name in fields(&listed) {
            let path = String::from_utf8_lossy(name).into_owned();
            let reason = match self.root.join(path.trim_end_matches('/')).symlink_metadata() {
                // git takes a missing file, and one in a folder's place, out of the index.
                Err(_) => None,
                Ok(_) if std::str::from_utf8(name).is_err() || path.contains('\n') => Some(Reason::Unreadable),
                Ok(_) if path.ends_with('/') || self.root.join(&path).join(".git").symlink_metadata().is_ok() => Some(Reason::Repository),
                Ok(_) if secret(&path) => Some(Reason::Secret),
                Ok(meta) if meta.is_file() && meta.len() > LARGE => Some(Reason::Large),
                Ok(meta) if meta.is_file() && fs::File::open(self.root.join(&path)).is_err() => Some(Reason::Unreadable),
                Ok(_) => None,
            };
            match reason {
                Some(reason) => skipped.push(Skipped { path: path.trim_end_matches('/').to_owned(), reason }),
                None => paths.push(path),
            }
        }
        if paths.len() > PATHS {
            return Err(format!("More than {PATHS} files differ from the index."));
        }
        if !paths.is_empty() {
            let input = |paths: &[String]| paths.iter().flat_map(|path| path.bytes().chain([0])).collect::<Vec<u8>>();
            // Git LFS and the like keep the content elsewhere, so a restore could write a pointer in its place.
            let attributes = git(&["check-attr", "-z", "--stdin", "filter"], input(&paths))?;
            let attributes: Vec<&[u8]> = attributes.split(|byte| *byte == 0).collect();
            let filtered: HashSet<&[u8]> = attributes.chunks_exact(3).filter(|line| !matches!(line[2], b"unspecified" | b"unset")).map(|line| line[0]).collect();
            paths.retain(|path| {
                let keep = !filtered.contains(path.as_bytes());
                if !keep {
                    skipped.push(Skipped { path: path.clone(), reason: Reason::Filter });
                }
                keep
            });
            git(&["update-index", "-z", "--add", "--remove", "--replace", "--stdin"], input(&paths))?;
        }
        // A partial clone lacks the content of files nobody opened.
        let tree = self.id(&["write-tree", "--missing-ok"], |command| command.env("GIT_INDEX_FILE", file))?;
        Ok(Snapshot { tree, skipped })
    }

    fn record(&self, snapshot: &Snapshot, meta: &Meta) -> Result<String, String> {
        let message = format!("IsleCode checkpoint\n\n{}\n", serde_json::to_string(meta).map_err(|error| error.to_string())?);
        let date = format!("{} +0000", meta.time / 1000);
        let commit = self.id(&["commit-tree", "--no-gpg-sign", &snapshot.tree], |command| {
            let people = ["AUTHOR", "COMMITTER"].into_iter().flat_map(|role| [("NAME", "IsleCode"), ("EMAIL", "checkpoint@islecode.invalid"), ("DATE", date.as_str())].map(|(field, value)| (format!("GIT_{role}_{field}"), value)));
            people.fold(command.input(message), |command, (name, value)| command.env(&name, value))
        })?;
        let turn: String = Sha256::digest(meta.turn.as_bytes()).iter().take(8).map(|byte| format!("{byte:02x}")).collect();
        let name = format!("{SPACE}/{:014}-{turn}-{}", meta.time, if meta.edge == Edge::Before { "before" } else { "after" });
        self.git(&["update-ref", &name, &commit])?;
        Ok(name)
    }

    fn delete(&self, names: &[String]) -> Result<(), String> {
        if names.is_empty() {
            return Ok(());
        }
        let input: String = names.iter().map(|name| format!("delete {name}\n")).collect();
        self.git_with(&["update-ref", "--stdin"], |command| command.input(input)).map(drop)
    }

    pub fn begin(&self, who: Who, snapshot: Snapshot) -> Result<Turn, String> {
        let time = now();
        let meta = Meta { turn: who.turn.clone(), edge: Edge::Before, session: who.session.clone(), agent: who.agent.clone(), title: who.title.clone(), time, tree: self.tree.clone(), skipped: snapshot.skipped.clone(), files: 0, overlaps: false, restore: who.restore };
        let name = self.record(&snapshot, &meta)?;
        Ok(Turn { who, tree: self.tree.clone(), start: time, before: snapshot, after: None, end: time, files: 0, overlaps: false, refs: vec![name] })
    }

    /// Records the end of `turn`. One that changed nothing leaves no checkpoint and gives None.
    pub fn end(&self, mut turn: Turn, snapshot: Snapshot, overlaps: bool, keep: Keep) -> Result<Option<Turn>, String> {
        let files = match turn.before.tree == snapshot.tree {
            true => 0,
            false => changed(self.changes(&turn.before.tree, &snapshot.tree, true)?, &[&turn.before, &snapshot]).len(),
        };
        if files == 0 {
            self.delete(&turn.refs)?;
            return Ok(None);
        }
        let who = &turn.who;
        let meta = Meta { turn: who.turn.clone(), edge: Edge::After, session: who.session.clone(), agent: who.agent.clone(), title: who.title.clone(), time: now(), tree: self.tree.clone(), skipped: snapshot.skipped.clone(), files, overlaps, restore: who.restore };
        turn.refs.push(self.record(&snapshot, &meta)?);
        (turn.after, turn.end, turn.files, turn.overlaps) = (Some(snapshot), meta.time, files, overlaps);
        self.prune(keep)?;
        Ok(Some(turn))
    }

    /// The turns of all worktrees, the newest first.
    pub fn turns(&self) -> Result<Vec<Turn>, String> {
        let output = self.git_with(&["for-each-ref", "--format=%(refname)%00%(tree)%00%(contents:body)%00", SPACE], |command| command.limit(4 * LIST_LIMIT))?;
        let parts: Vec<&[u8]> = output.split(|byte| *byte == 0).collect();
        let mut turns: BTreeMap<String, Turn> = BTreeMap::new();
        let mut ends = Vec::new();
        for part in parts.chunks_exact(3) {
            let field = |index: usize| String::from_utf8_lossy(part[index]).trim().to_owned();
            let (name, tree) = (field(0), field(1));
            let Ok(meta) = serde_json::from_slice::<Meta>(part[2]) else { continue };
            let snapshot = Snapshot { tree, skipped: meta.skipped };
            match meta.edge {
                Edge::Before => {
                    let who = Who { turn: meta.turn.clone(), session: meta.session, agent: meta.agent, title: meta.title, restore: meta.restore };
                    turns.insert(meta.turn, Turn { who, tree: meta.tree, start: meta.time, before: snapshot, after: None, end: meta.time, files: 0, overlaps: false, refs: vec![name] });
                }
                Edge::After => ends.push((meta.turn, name, snapshot, meta.time, meta.files, meta.overlaps)),
            }
        }
        for (id, name, snapshot, time, files, overlaps) in ends {
            if let Some(turn) = turns.get_mut(&id) {
                turn.refs.push(name);
                (turn.after, turn.end, turn.files, turn.overlaps) = (Some(snapshot), time, files, overlaps);
            }
        }
        let mut turns: Vec<Turn> = turns.into_values().collect();
        turns.sort_by_key(|turn| std::cmp::Reverse((turn.start, turn.end)));
        Ok(turns)
    }

    /// Removes the references of the turns past `keep`, whole turns at a time. git's own housekeeping removes the content.
    pub fn prune(&self, keep: Keep) -> Result<usize, String> {
        let (oldest, time) = (now() - keep.days.max(0) * 24 * 60 * 60 * 1000, now());
        let (mut count, mut gone) = (0, Vec::new());
        for turn in self.turns()? {
            let open = turn.after.is_none() && time - turn.start < OPEN;
            count += turn.refs.len();
            if !open && (turn.end < oldest || count > keep.count) {
                gone.extend(turn.refs);
            }
        }
        self.delete(&gone)?;
        // What a crash left behind.
        for entry in fs::read_dir(&self.git_dir).into_iter().flatten().flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with(TEMPORARY)) {
            if entry.metadata().and_then(|meta| meta.modified()).is_ok_and(|time| time.elapsed().is_ok_and(|age| age > Duration::from_secs(60 * 60))) {
                drop(Temporary(entry.path()));
            }
        }
        Ok(gone.len())
    }

    pub fn remove(&self, turn: &Turn) -> Result<(), String> {
        self.delete(&turn.refs)
    }

    pub fn changes(&self, before: &str, after: &str, renames: bool) -> Result<Vec<Change>, String> {
        let renames = if renames { "--find-renames" } else { "--no-renames" };
        let output = self.git_with(&["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv", renames, before, after], |command| command.limit(LIST_LIMIT))?;
        let mut parts = fields(&output);
        let mut changes = Vec::new();
        while let Some(header) = parts.next() {
            let header = std::str::from_utf8(header).map_err(|_| "Git gave an unknown list of changes.")?;
            let header: Vec<&str> = header.trim_start_matches(':').split(' ').collect();
            let (&[old_mode, new_mode, old, new, status], Some(name)) = (header.as_slice(), parts.next()) else { return Err("Git gave an unknown list of changes.".into()) };
            let name = String::from_utf8_lossy(name).into_owned();
            let (from, path) = match status.starts_with(['R', 'C']) {
                true => (Some(name), String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned()),
                false => (None, name),
            };
            let entry = |mode: &str, id: &str| (mode != "000000").then(|| Entry { mode: mode.to_owned(), id: id.to_owned() });
            // The commit of a submodule is no content of this repository.
            if old_mode != "160000" && new_mode != "160000" {
                changes.push(Change { path, from, before: entry(old_mode, old), after: entry(new_mode, new) });
            }
        }
        Ok(changes)
    }

    /// The contents of `entries` by object and path, as git would write them to the disk with `written`. One that is too
    /// large is missing.
    pub fn contents(&self, entries: &[(&Entry, &str)], written: bool) -> Result<HashMap<(String, String), Vec<u8>>, String> {
        let ids: String = entries.iter().map(|(entry, _)| format!("{}\n", entry.id)).collect();
        let sizes = String::from_utf8(self.git_with(&["cat-file", "--batch-check=%(objectsize)"], |command| command.input(ids))?).unwrap_or_default();
        let mut total = 0;
        let wanted: Vec<&(&Entry, &str)> = entries.iter().zip(sizes.lines()).filter(|(_, size)| {
            let size = size.parse().unwrap_or(u64::MAX);
            total += if size <= LARGE { size } else { 0 };
            size <= LARGE && total <= TOTAL
        }).map(|(entry, _)| entry).collect();
        let converted = if written { self.converted(wanted.iter().filter(|(entry, _)| !entry.link()).map(|(_, path)| *path))? } else { HashSet::new() };
        let (single, batch): (Vec<_>, Vec<_>) = wanted.into_iter().partition(|(entry, path)| !entry.link() && converted.contains(*path));
        let mut contents = HashMap::new();
        for (entry, path) in single {
            // `--batch` tells the size from before the conversion, so its output cannot be split.
            contents.insert((entry.id.clone(), (*path).to_owned()), self.git(&["cat-file", "--filters", &format!("--path={path}"), &entry.id])?);
        }
        if batch.is_empty() {
            return Ok(contents);
        }
        let input: String = batch.iter().map(|(entry, _)| format!("{}\n", entry.id)).collect();
        let output = self.git_with(&["cat-file", "--batch"], |command| command.input(input))?;
        let mut rest = output.as_slice();
        for (entry, path) in batch {
            let end = rest.iter().position(|byte| *byte == b'\n').ok_or("Git gave no content.")?;
            let size: usize = std::str::from_utf8(&rest[..end]).ok().and_then(|line| line.rsplit(' ').next()?.parse().ok()).ok_or("The content of a checkpoint is missing.")?;
            let body = rest.get(end + 1..end + 1 + size).ok_or("Git gave no content.")?;
            contents.insert((entry.id.clone(), (*path).to_owned()), body.to_vec());
            rest = rest.get(end + size + 2..).unwrap_or_default();
        }
        Ok(contents)
    }

    /// The paths whose bytes on the disk differ from the stored ones: line ends, an encoding or a keyword.
    fn converted<'a>(&self, paths: impl Iterator<Item = &'a str>) -> Result<HashSet<String>, String> {
        let paths: Vec<&str> = paths.collect();
        if paths.is_empty() {
            return Ok(HashSet::new());
        }
        // Not set, or `input`, is an error of git here and converts nothing on the way out.
        if self.git(&["config", "--type=bool", "--get", "core.autocrlf"]).is_ok_and(|value| value.starts_with(b"true")) {
            return Ok(paths.into_iter().map(str::to_owned).collect());
        }
        let input: Vec<u8> = paths.iter().flat_map(|path| path.bytes().chain([0])).collect();
        let output = self.git_with(&["check-attr", "-z", "--stdin", "text", "eol", "crlf", "ident", "working-tree-encoding"], |command| command.input(input))?;
        let parts: Vec<&[u8]> = output.split(|byte| *byte == 0).collect();
        Ok(parts.chunks_exact(3).filter(|line| line[2] != b"unspecified").map(|line| String::from_utf8_lossy(line[0]).into_owned()).collect())
    }

    /// `ours` with the way from `base` to `theirs` applied, or None where both changed the same lines.
    pub fn merge(&self, ours: &[u8], base: &[u8], theirs: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let folder = self.temporary();
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&folder.0).map_err(|error| error.to_string())?;
        let mut args = vec!["merge-file".to_owned(), "-p".into(), "-q".into(), "--".into()];
        for (name, content) in [("ours", ours), ("base", base), ("theirs", theirs)] {
            let path = folder.0.join(name);
            fs::write(&path, content).map_err(|error| error.to_string())?;
            args.push(path.to_str().ok_or("The repository's path is not UTF-8.")?.to_owned());
        }
        match run(&self.git, &args.iter().map(String::as_str).collect::<Vec<_>>(), |command| command) {
            Ok(merged) => Ok(Some(merged)),
            // The number of conflicts.
            Err(GitError { code: Some(1..=127), .. }) => Ok(None),
            Err(error) => Err(text(error)),
        }
    }
}

/// `changes` without the files a snapshot left out: what the tree has in their place says nothing.
pub(super) fn changed(mut changes: Vec<Change>, snapshots: &[&Snapshot]) -> Vec<Change> {
    let skipped: HashSet<&str> = snapshots.iter().flat_map(|snapshot| &snapshot.skipped).map(|skipped| skipped.path.as_str()).collect();
    changes.retain(|change| !skipped.contains(change.path.as_str()) && change.from.as_deref().is_none_or(|from| !skipped.contains(from)));
    changes
}

fn run(git: &GitRunner, args: &[&str], with: impl FnOnce(GitCommand) -> GitCommand) -> Result<Vec<u8>, GitError> {
    const SAFE: [&str; 20] = [
        "--literal-pathspecs", "--no-replace-objects",
        "-c", "core.hooksPath=/dev/null",
        "-c", "core.fsmonitor=false",
        "-c", "core.untrackedCache=false",
        "-c", "core.splitIndex=false",
        "-c", "core.quotePath=false",
        "-c", "core.safecrlf=false",
        "-c", "submodule.recurse=false",
        "-c", "safe.bareRepository=explicit",
        "-c", "gc.auto=0",
    ];
    let mut command = with(GitCommand::query(SAFE.into_iter().chain(args.iter().copied())).env("GIT_NO_LAZY_FETCH", "1"));
    // A reference's lock must not stay behind. Every other call writes objects or a file of its own.
    if args[0] == "update-ref" {
        command.timeout = None;
    }
    #[cfg(test)]
    let command = command.env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" }).env("GIT_CONFIG_NOSYSTEM", "1");
    git.run(&command)
}
