//! Trusted local repositories only. The workbench owns trust, task lifetimes and open buffers.
//! All Git and filesystem calls here run off the UI thread.
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use crate::git_command::{GitCommand, GitRunner};
use crate::git_log::{Oid, Repository};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const UNAVAILABLE: &str = "Safe agent file access is unavailable on this platform.";
const INVALID: &str = "The agent worktree no longer matches this repository and task.";
const DIRTY: &str = "The agent worktree has changes, extra files or local history. Keep it and review the files.";
const LIST_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
pub(super) struct Tree {
    pub root: PathBuf,
    pub path: PathBuf,
    pub base: String,
    pub key: String,
}

fn utf8(path: &Path) -> Result<&str, String> {
    path.to_str().ok_or_else(|| "Git requires a UTF-8 path here.".into())
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    path.canonicalize().map_err(|_| "The folder is unavailable.".into())
}

fn runner(root: &Path) -> GitRunner {
    #[cfg(unix)]
    let git = "/usr/bin/git";
    #[cfg(windows)]
    let git = r"C:\Program Files\Git\cmd\git.exe";
    GitRunner::new(git, root, Arc::default())
}

/// A command of Git in which the configuration of the repository starts no program.
pub(super) fn guarded(args: &[&str], limit: usize) -> GitCommand {
    let command = GitCommand::query(
        [
            "--no-replace-objects",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "core.untrackedCache=false",
        ]
        .into_iter()
        .chain(args.iter().copied()),
    )
    .limit(limit)
    .env("GIT_NO_LAZY_FETCH", "1");
    #[cfg(test)]
    let command = command.env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" }).env("GIT_CONFIG_NOSYSTEM", "1");
    command
}

/// Which of these paths, relative to `root`, Git ignores there. None when it could not say.
#[cfg(unix)]
pub(super) fn ignored(root: &Path, paths: &[&str]) -> Option<Vec<String>> {
    match runner(root).run(&guarded(&["check-ignore", "-z", "--stdin"], 1024 * 1024).input(paths.join("\0"))) {
        Ok(output) => Some(output.split(|&byte| byte == 0).filter(|path| !path.is_empty()).map(|path| String::from_utf8_lossy(path).into_owned()).collect()),
        // None of them is ignored.
        Err(error) if error.code == Some(1) => Some(Vec::new()),
        Err(_) => None,
    }
}

fn git(root: &Path, args: &[&str], limit: usize) -> Result<Vec<u8>, String> {
    // `check-ignore` refuses this flag.
    let mut command = guarded(&["--literal-pathspecs"].iter().chain(args).copied().collect::<Vec<_>>(), limit);
    // Do not interrupt an in-progress administrative change and leave Git's locks behind.
    if args.first() == Some(&"worktree") && args.get(1) != Some(&"list") {
        command.timeout = None;
    }
    runner(root).run(&command).map_err(|_| format!("Git {} failed or exceeded the output limit. Check the local repository.", args[0]))
}

fn line(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut value = String::from_utf8(git(root, args, 16 * 1024)?).map_err(|_| INVALID)?;
    if value.ends_with('\n') {
        value.pop();
    }
    Ok(value)
}

fn repository(root: &Path) -> Result<PathBuf, String> {
    let root = canonical(root)?;
    if !root.join(".git").symlink_metadata().is_ok_and(|m| m.is_dir() || m.is_file()) || canonical(Path::new(&line(&root, &["rev-parse", "--show-toplevel"])?))? != root {
        return Err("Open the root folder of a local Git repository.".into());
    }
    Ok(root)
}

fn private_dir(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    if let Err(e) = builder.create(path)
        && e.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err("Cannot create the agent worktree folder.".into());
    }
    let meta = path.symlink_metadata().map_err(|_| INVALID)?;
    if !meta.is_dir() || canonical(path)? != path {
        return Err(INVALID.into());
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::mode(&meta) & 0o022 != 0 {
        return Err("The agent storage folder is writable by other users.".into());
    }
    Ok(())
}

fn location(root: &Path, key: &str) -> Result<PathBuf, String> {
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err(INVALID.into());
    }
    #[cfg(not(test))]
    let home = canonical(&crate::home_dir().ok_or(INVALID)?)?;
    // TestRepository owns this parent and removes it with its synthetic repository.
    #[cfg(test)]
    let home = root.parent().filter(|p| p.starts_with(canonical(&std::env::temp_dir()).unwrap())).ok_or(INVALID)?;
    let app = home.join(".islecode");
    let store = app.join("agent-worktrees");
    if store.starts_with(root) || root.starts_with(&store) {
        return Err("Agent worktrees must be outside the workspace.".into());
    }
    private_dir(&app)?;
    private_dir(&store)?;
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::mode(&store.metadata().map_err(|_| INVALID)?) & 0o077 != 0 {
        return Err("The agent worktree folder must be private.".into());
    }
    Ok(store.join(key))
}

impl Tree {
    fn reason(&self) -> String {
        let owner: String = Sha256::digest(self.root.as_os_str().as_encoded_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        format!("islecode:{}:{owner}:{}", self.key, self.base)
    }

    pub(super) fn create(root: &Path, key: &str) -> Result<Self, String> {
        let root = repository(root)?;
        let path = location(&root, key)?;
        if !matches!(path.symlink_metadata(), Err(e) if e.kind()==std::io::ErrorKind::NotFound) {
            return Err("This task already has a worktree.".into());
        }
        let base = line(&root, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        Oid::parse(&base).ok_or(INVALID)?;
        let tree = Self { root, path, base, key: key.into() };
        git(&tree.root, &["worktree", "add", "--quiet", "--detach", "--lock", "--reason", &tree.reason(), "--", utf8(&tree.path)?, &tree.base], LIST_LIMIT)?;
        tree.verify(&tree.root)?;
        Ok(tree)
    }

    pub(super) fn recover(root: &Path, key: &str) -> Result<Self, String> {
        let root = repository(root)?;
        let path = location(&root, key)?;
        if canonical(&path)? != path || repository(&path)? != path || !path.join(".git").symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err(INVALID.into());
        }
        let common = canonical(Path::new(&line(&root, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?))?;
        let admin = common.join("worktrees").join(key);
        if canonical(&admin)? != admin || canonical(Path::new(&line(&path, &["rev-parse", "--absolute-git-dir"])?))? != admin {
            return Err(INVALID.into());
        }
        // Unlike an ordinary worktree list, this needs the exact lock reason, including the original base.
        let list = git(&root, &["worktree", "list", "--porcelain", "-z"], LIST_LIMIT)?;
        let target = format!("worktree {}", utf8(&path)?);
        let mut fields = list.split(|&b| b == 0).skip_while(|field| *field != target.as_bytes()).skip(1).take_while(|f| !f.is_empty());
        let mut detached = false;
        let mut lock = None;
        for field in &mut fields {
            if field == b"detached" {
                detached = true;
            }
            if let Some(value) = field.strip_prefix(b"locked ") {
                lock = std::str::from_utf8(value).ok();
            }
        }
        let reason = lock.filter(|_| detached).ok_or(INVALID)?;
        let base = reason.rsplit(':').next().ok_or(INVALID)?;
        Oid::parse(base).ok_or(INVALID)?;
        let tree = Self { root, path, base: base.into(), key: key.into() };
        if tree.reason() != reason {
            return Err(INVALID.into());
        }
        Ok(tree)
    }

    pub(super) fn verify(&self, root: &Path) -> Result<(), String> {
        if &Self::recover(root, &self.key)? != self {
            return Err(INVALID.into());
        }
        Ok(())
    }

    fn clean(&self) -> Result<(), String> {
        if line(&self.path, &["rev-parse", "HEAD"])? != self.base
            || !git(&self.path, &["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", "--ignore-submodules=none"], LIST_LIMIT)?.is_empty()
            || git(&self.path, &["ls-files", "-v", "-z"], LIST_LIMIT)?.split(|&b| b == 0).any(|f| !f.is_empty() && !f.starts_with(b"H "))
            || git(&self.path, &["reflog", "show", "--format=%H", "HEAD"], LIST_LIMIT)?.split(|&b| b == b'\n').any(|id| !id.is_empty() && id != self.base.as_bytes())
        {
            return Err(DIRTY.into());
        }
        let repo = Repository::open(runner(&self.root)).map_err(|_| INVALID)?;
        if !repo.worktree_losses(&self.path).map_err(|_| DIRTY)?.is_empty() {
            return Err(DIRTY.into());
        }
        Ok(())
    }

    pub(super) fn remove(&self, root: &Path) -> Result<(), String> {
        self.verify(root)?;
        self.clean()?;
        self.verify(root)?;
        let path = utf8(&self.path)?;
        git(&self.root, &["worktree", "unlock", "--", path], LIST_LIMIT)?;
        if let Err(error) = git(&self.root, &["worktree", "remove", "--", path], LIST_LIMIT) {
            let _ = git(&self.root, &["worktree", "lock", "--reason", &self.reason(), "--", path], LIST_LIMIT);
            return Err(error);
        }
        Ok(())
    }
}

#[derive(Debug)]
pub(super) struct Change {
    pub path: PathBuf,
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Debug, Default)]
pub(super) struct Changes {
    pub files: Vec<Change>,
    pub skipped: Vec<String>,
}

/// Only a lexical check. The reader must also reject links under the selected root.
pub(super) fn private_path(path: &Path) -> bool {
    path.to_str().is_none_or(|s| s.len() > 1024 || s.split('/').any(|part| part.is_empty() || part.starts_with('.')))
        || path.components().any(|component| {
            let Component::Normal(name) = component else {
                return true;
            };
            let Some(name) = name.to_str() else {
                return true;
            };
            let name = name.to_lowercase();
            name.starts_with('.')
                || name.contains(['\\', ':', '?'])
                || name.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
                || name.ends_with([' ', '.'])
                || matches!(name.as_str(), "credentials" | "secrets" | "auth.json" | "mcp.json" | "id_rsa" | "id_ecdsa" | "id_ed25519" | "id_dsa")
                || name.starts_with("credentials.")
                || name.starts_with("secrets.")
                || [".env", ".key", ".p8", ".pem", ".p12", ".pfx", ".jks", ".keystore", ".keychain-db", ".kdbx"].iter().any(|suffix| name.ends_with(suffix))
        })
}

pub(in crate::workbench) const FILE_LIMIT: usize = 512 * 1024;
const FILE_COUNT: usize = 128;

fn text(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.contains(&0) || bytes.len() > FILE_LIMIT {
        return Err("Binary or oversized file".into());
    }
    String::from_utf8(bytes).map_err(|_| "Invalid UTF-8".into())
}

/// For recovery UI only. A leftover directory is not proof of task ownership.
pub(in crate::workbench) fn registered_path(root: &Path, key: &str) -> Option<PathBuf> {
    let path = location(&canonical(root).ok()?, key).ok()?;
    (path.symlink_metadata().ok()?.is_dir() && canonical(&path).ok()? == path).then_some(path)
}

#[cfg(unix)]
pub(super) fn checked_file(root: &Path, relative: &Path) -> Result<Option<fs::File>, String> {
    use rustix::fs::{AtFlags, FileType, Mode, OFlags, fstat, open, openat, statat};
    use rustix::io::Errno;
    use std::os::unix::fs::MetadataExt;
    if private_path(relative) || !root.is_absolute() {
        return Err(INVALID.into());
    }
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let dir = flags | OFlags::DIRECTORY;
    let mut parent = open(root, dir, Mode::empty()).map_err(|_| INVALID)?;
    // Each lookup is relative to the directory already opened, even when a parent is renamed.
    for part in relative.parent().ok_or(INVALID)?.iter() {
        match openat(&parent, part, dir, Mode::empty()) {
            Ok(fd) => parent = fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(INVALID.into()),
        }
    }
    let name = relative.file_name().ok_or(INVALID)?;
    let stat = match statat(&parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(Errno::NOENT) => return Ok(None),
        Err(_) => return Err(INVALID.into()),
    };
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(INVALID.into());
    }
    let file = fs::File::from(openat(&parent, name, flags | OFlags::NONBLOCK, Mode::empty()).map_err(|_| INVALID)?);
    let identity = fstat(&file).map_err(|_| INVALID)?;
    let opened = file.metadata().map_err(|_| INVALID)?;
    let current = root.join(relative).symlink_metadata().map_err(|_| INVALID)?;
    if !opened.is_file()
        || opened.nlink() != 1
        || identity.st_ino != stat.st_ino
        || identity.st_dev != stat.st_dev
        || opened.ino() != current.ino()
        || opened.dev() != current.dev()
        || current.nlink() != 1
        || canonical(&root.join(relative))? != canonical(root)?.join(relative)
    {
        return Err(INVALID.into());
    }
    Ok(Some(file))
}

#[cfg(not(unix))]
pub(super) fn checked_file(_root: &Path, _relative: &Path) -> Result<Option<fs::File>, String> {
    Err(UNAVAILABLE.into())
}

/// Approve a snapshot or diagnostic without reading the file or imposing a limit on its disk size.
pub(in crate::workbench) fn attachment_path_allowed(root: &Path, path: &Path) -> bool {
    path.is_absolute() && path.strip_prefix(root).is_ok_and(|relative| matches!(checked_file(root, relative), Ok(Some(_))))
}

pub(in crate::workbench) fn working_text(root: &Path, relative: &Path) -> Result<Option<String>, String> {
    use std::io::Read;
    let Some(file) = checked_file(root, relative)? else {
        return Ok(None);
    };
    if file.metadata().map_err(|_| INVALID)?.len() > FILE_LIMIT as u64 {
        return Err("Oversized file".into());
    }
    let mut bytes = Vec::new();
    file.take(FILE_LIMIT as u64 + 1).read_to_end(&mut bytes).map_err(|_| INVALID)?;
    text(bytes).map(Some)
}

struct Candidate {
    path: PathBuf,
    old: Option<Oid>,
}

const DIFF: &[&str] = &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=none"];

/// The raw diff provides the old blob without interpreting a filename as a revision.
/// No rename pairing: a secret file renamed into the project must not expose its previous contents.
fn candidates(root: &Path, revision: Option<&str>, skipped: &mut Vec<String>) -> Result<Vec<Candidate>, String> {
    let mut args = DIFF.to_vec();
    args.extend(["--raw", "--no-abbrev", "-z"]);
    args.extend(revision);
    args.push("--");
    let raw = git(root, &args, LIST_LIMIT)?;
    let mut fields = raw.split(|&b| b == 0);
    let mut entries = Vec::new();
    while let Some(header) = fields.next().filter(|f| !f.is_empty()) {
        let header = std::str::from_utf8(header).map_err(|_| INVALID)?;
        let mut parts = header.strip_prefix(':').ok_or(INVALID)?.split(' ');
        let (from, to, oid, _target, status) = (parts.next(), parts.next(), parts.next(), parts.next(), parts.next());
        let name = fields.next().ok_or(INVALID)?;
        let Ok(name) = std::str::from_utf8(name) else {
            skipped.push("Non-UTF-8 filename".into());
            continue;
        };
        let path = PathBuf::from(name);
        if private_path(&path)
            || !matches!(from, Some("000000" | "100644" | "100755"))
            || !matches!(to, Some("000000" | "100644" | "100755"))
            || !matches!(status, Some("A" | "M" | "D"))
        {
            skipped.push(name.to_owned());
            continue;
        }
        let old = if from == Some("000000") { None } else { Some(Oid::parse(oid.ok_or(INVALID)?).ok_or(INVALID)?) };
        entries.push(Candidate { path, old });
    }
    Ok(entries)
}

impl Tree {
    pub(super) fn changes(&self, root: &Path) -> Result<Changes, String> {
        self.verify(root)?;
        if !cfg!(unix) {
            return Err(UNAVAILABLE.into());
        }
        let mut changes = Changes::default();
        let mut entries = candidates(&self.path, Some(&self.base), &mut changes.skipped)?;
        // A staged deletion recreated on disk appears in both lists. Keep the base blob in that case.
        let tracked: std::collections::HashSet<_> = entries.iter().map(|entry| entry.path.clone()).collect();
        let others = git(&self.path, &["ls-files", "--others", "--exclude-standard", "-z"], LIST_LIMIT)?;
        for raw in others.split(|&b| b == 0).filter(|f| !f.is_empty()) {
            let Ok(name) = std::str::from_utf8(raw) else {
                changes.skipped.push("Non-UTF-8 filename".into());
                continue;
            };
            let path = PathBuf::from(name);
            if private_path(&path) {
                changes.skipped.push(name.to_owned());
            } else if !tracked.contains(&path) {
                entries.push(Candidate { path, old: None });
            }
        }
        let mut remaining = LIST_LIMIT;
        for (i, Candidate { path, old }) in entries.into_iter().enumerate() {
            if i >= FILE_COUNT || remaining == 0 {
                changes.skipped.push("Review limit reached".into());
                break;
            }
            let data = old.map(|id| git(&self.path, &["cat-file", "blob", &id.to_string()], FILE_LIMIT).and_then(text)).transpose();
            let (Ok(before), Ok(after)) = (data, working_text(&self.path, &path)) else {
                changes.skipped.push(utf8(&path)?.into());
                continue;
            };
            let size = before.as_ref().map_or(0, String::len) + after.as_ref().map_or(0, String::len);
            if before == after || size > remaining {
                changes.skipped.push(utf8(&path)?.into());
                continue;
            }
            remaining -= size;
            changes.files.push(Change { path, before, after });
        }
        self.verify(root)?;
        Ok(changes)
    }
}

pub(super) fn git_diff(root: &Path, staged: bool) -> Result<String, String> {
    if !cfg!(unix) {
        return Err(UNAVAILABLE.into());
    }
    let root = repository(root)?;
    let mut skipped = Vec::new();
    let mut entries = candidates(&root, staged.then_some("--cached"), &mut skipped)?;
    if entries.len() > FILE_COUNT {
        return Err("Too many paths to attach.".into());
    }
    entries.retain(|entry| {
        if checked_file(&root, &entry.path).is_err() {
            skipped.push(entry.path.display().to_string());
            false
        } else {
            true
        }
    });
    if entries.is_empty() {
        return Err(if skipped.is_empty() { "No changes in this diff." } else { "Only private or unsupported paths changed." }.into());
    }
    let mut args = DIFF.to_vec();
    if staged {
        args.push("--cached");
    }
    args.push("--");
    if entries.iter().map(|e| e.path.as_os_str().len()).sum::<usize>() > 16 * 1024 {
        return Err("Too many paths to attach.".into());
    }
    for entry in &entries {
        args.push(utf8(&entry.path)?);
    }
    let mut diff = text(git(&root, &args, 48 * 1024)?)?;
    if !skipped.is_empty() {
        diff.push_str("\n[Private or unsupported paths omitted.]\n");
    }
    Ok(diff)
}

#[cfg(test)]
mod tests;
