//! Check the tree a hook actually proposes while Git still holds the branch lock.
//! The usual case only compares two tree ids. Only a hook that changed the tree needs the byte-wise check.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::{CommitRequest, GitCommand, GitError, Repository, Status, io_error, nul_separated, refused};

const TRANSACTION: &str = include_str!("check-commit.sh");
/// How often a commit looks for the question of its hook.
const ASKED_POLL: Duration = Duration::from_millis(30);

/// A private directory rather than a predictable temporary index: copying the index must never follow a link.
pub(super) struct Session(pub PathBuf);

impl Session {
    pub fn start(git_dir: &Path) -> Result<Self, GitError> {
        let nonce = getrandom::u64().map_err(|error| refused(error.to_string()))?;
        let path = git_dir.join(format!("rscode-index-{nonce:016x}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).map_err(io_error("Cannot prepare the commit"))?;
        Ok(Self(path))
    }

    pub fn file(&self, name: &str) -> Result<String, GitError> {
        self.0.join(name).into_os_string().into_string().map_err(|_| refused("The repository path is not UTF-8."))
    }

    /// Runs git, and answers its hook when that asks about a tree (check-commit.sh).
    pub fn answering<T>(&self, approve: &(dyn Fn(&str) -> bool + Sync), run: impl FnOnce() -> T) -> T {
        let done = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let answers = scope.spawn(|| {
                while !done.load(Ordering::Acquire) {
                    if let Ok(tree) = std::fs::read_to_string(self.0.join("asked")) {
                        let answer = if approve(tree.trim()) { "yes" } else { "no" };
                        // Whole at once: the hook reads it as soon as it is there.
                        let _ = std::fs::write(self.0.join("answer.new"), answer).and_then(|()| std::fs::rename(self.0.join("answer.new"), self.0.join("answer")));
                        return;
                    }
                    std::thread::park_timeout(ASKED_POLL);
                }
            });
            let result = run();
            done.store(true, Ordering::Release);
            answers.thread().unpark();
            result
        })
    }

    pub fn accepted(&self) -> Option<String> {
        std::fs::read_to_string(self.0.join("accepted")).ok().map(|hash| hash.trim().to_owned())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type ChangedEntries<'a> = HashMap<&'a [u8], (&'a [u8], &'a [u8], bool)>;

/// Paths and new entries of a raw, NUL-delimited diff without rename detection.
fn changes(diff: &[u8]) -> Option<ChangedEntries<'_>> {
    let mut paths = HashMap::new();
    if diff.is_empty() {
        return Some(paths);
    }
    let mut records = diff.strip_suffix(b"\0")?.split(|byte| *byte == 0);
    while let Some(info) = records.next() {
        let mut fields = info.strip_prefix(b":")?.split(|byte| *byte == b' ');
        let added = fields.next()? == b"000000";
        let mode = fields.next()?;
        let blob = fields.nth(1)?;
        let path = records.next().filter(|path| !path.is_empty())?;
        if paths.insert(path, (mode, blob, added)).is_some() {
            return None;
        }
    }
    Some(paths)
}

fn paths(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes.split(|byte| *byte == 0).filter(|path| !path.is_empty())
}

/// A hook or a file/directory replacement can update extra paths even when Git returned success.
/// Compare both indexes as raw deltas from HEAD, keeping the cost proportional to the changed paths.
pub(super) fn check_staging(before: &[u8], after: &[u8], unstaging: bool, selected: &[super::Change]) -> Result<(), GitError> {
    let parse = |bytes| changes(bytes).ok_or_else(|| refused("Git returned an incomplete list of staged paths."));
    let mut before = parse(before)?;
    let mut after = parse(after)?;
    for change in selected {
        for path in change.paths() {
            before.remove(path.0.as_slice());
            let entry = after.remove(path.0.as_slice());
            if unstaging && entry.is_some() {
                return Err(refused(format!("{} is still staged. Check the index and Git hooks.", path.label())));
            }
            if !unstaging && path == &change.path && change.submodule && change.kind != super::Kind::Deleted {
                let actual = entry.map(|(mode, blob, _)| (mode, blob))
                    .or_else(|| Some((change.head_mode.as_deref()?.as_bytes(), change.head_blob.as_deref()?.as_bytes())));
                if !actual.is_some_and(|(mode, blob)| mode == b"160000" && Some(blob) == change.worktree_link.as_deref().map(str::as_bytes)) {
                    return Err(refused(format!("{} changed while staging.", change.path.label())));
                }
            }
        }
    }
    if before != after {
        return Err(refused("Updating these files would also change other index entries. Check the selection and Git hooks."));
    }
    Ok(())
}

pub(super) fn overlaps(known: &BTreeSet<&[u8]>, path: &[u8]) -> bool {
    if known.contains(path) || path.iter().enumerate().any(|(i, byte)| *byte == b'/' && known.contains(&path[..i])) {
        return true;
    }
    let mut prefix = path.to_vec();
    prefix.push(b'/');
    known.range(prefix.as_slice()..).next().is_some_and(|name| name.starts_with(&prefix))
}

impl Repository {
    /// Preflight the paths in the alternate index, including implicit removals of a parent file or its children.
    fn save_selection(&self, request: &CommitRequest, status: &Status, session: &Session, base: &str, tree: &str) -> Result<(), GitError> {
        let planned = self.run(&GitCommand::query(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--no-commit-id", "--ignore-submodules=none", base, tree]))?;
        let diff = changes(&planned).ok_or_else(|| refused("Git returned an incomplete list of committed paths."))?;
        let selected: HashSet<_> = request.files.iter().flat_map(|file| file.change.paths().map(|path| path.0.as_slice())).collect();
        if let Some(other) = diff.keys().find(|path| !selected.contains(**path)) {
            return Err(refused(format!("Committing these paths would also change {}. Check both sides of the change.", String::from_utf8_lossy(other))));
        }
        for file in &request.files {
            let change = &file.change;
            if let Some((mode, blob, _)) = diff.get(change.path.0.as_slice()) {
                if change.worktree_link.as_ref().is_some_and(|link| *mode != b"160000" || *blob != link.as_bytes()) {
                    return Err(refused(format!("{} moved to another commit. Review the submodule.", change.path.label())));
                }
                // Status can hide a second version behind assume-unchanged or skip-worktree.
                if file.part.is_none() && change.states[1] == b'.' && change.states[0] != b'.'
                    && change.index.as_ref().is_some_and(|entry| *mode != entry.mode.as_bytes() || *blob != entry.blob.as_bytes())
                {
                    return Err(refused(format!("{} has a hidden version on disk. Review the staged changes.", change.path.label())));
                }
            }
            for path in change.paths() {
                let deletion = change.kind == super::Kind::Deleted || path != &change.path;
                if !diff.get(path.0.as_slice()).is_some_and(|(mode, _, _)| (*mode == b"000000") == deletion) {
                    return Err(refused(format!("{} no longer has the selected change. Refresh and check the files again.", path.label())));
                }
            }
        }
        let partial = nul_separated(request.files.iter().filter(|file| file.part.is_some()).map(|file| &file.change.path));
        let mut occupied = self.run(&GitCommand::query(["ls-files", "--others", "--directory", "-z"]))?;
        occupied.extend(nul_separated(status.changes.iter().flat_map(|change| change.paths()).chain(&status.index_only)));
        let mut file = std::fs::File::create_new(session.0.join("selection")).map_err(io_error("Cannot save the selection"))?;
        for bytes in [&planned, &partial, &occupied] {
            file.write_all(&(bytes.len() as u64).to_le_bytes()).and_then(|()| file.write_all(bytes)).map_err(io_error("Cannot save the selection"))?;
        }
        Ok(())
    }

    pub(super) fn guard_selection(&self, command: GitCommand, request: &CommitRequest, status: &Status, session: &Session, staging: &str, exact_index: bool) -> Result<(GitCommand, String, String), GitError> {
        let tree = self.text(&GitCommand::query(["write-tree"]).env("GIT_INDEX_FILE", staging))?;
        let base = match &status.head {
            Some(head) => head.clone(),
            None => self.text(&GitCommand::query(["hash-object", "-w", "-t", "tree", "--stdin"]))?,
        };
        if !exact_index {
            self.save_selection(request, status, session, &base, &tree)?;
        }
        let guard = session.file("reference-transaction")?;
        let reference = status.branch.as_ref().map(|branch| format!("refs/heads/{branch}")).unwrap_or_else(|| "HEAD".to_owned());
        let executable = std::env::current_exe().map_err(io_error("Cannot locate the editor"))?.into_os_string().into_string().map_err(|_| refused("The editor path is not UTF-8."))?;
        let command = command
            .env("RSCODE_CHECK_DIR", session.0.to_string_lossy())
            .env("RSCODE_CHECK_REF", reference)
            .env("RSCODE_CHECK_HEAD", status.head.clone().unwrap_or_else(|| "0".repeat(tree.len())))
            .env("RSCODE_CHECK_TREE", tree.clone())
            .env("RSCODE_EXACT_INDEX", if exact_index { "1" } else { "0" })
            .env("RSCODE_CHECK_BASE", base.clone())
            .env("RSCODE_CHECK_ASKS", "0")
            .env("RSCODE_CHECK_EDITOR", executable)
            .env("RSCODE_CHECK_TEST", if cfg!(test) { "1" } else { "0" });
        write_script(Path::new(&guard), TRANSACTION)?;
        // Configured hooks coexist with every hook in the repository, including its reference-transaction hook.
        let install = |cmd: GitCommand| cmd
            .env("GIT_CONFIG_COUNT", "2")
            .env("GIT_CONFIG_KEY_0", "hook.rscode-check.event")
            .env("GIT_CONFIG_VALUE_0", "reference-transaction")
            .env("GIT_CONFIG_KEY_1", "hook.rscode-check.command")
            .env("GIT_CONFIG_VALUE_1", "sh \"$RSCODE_CHECK_DIR/reference-transaction\"");
        if self.text(&install(GitCommand::query(["hook", "list", "reference-transaction"]))).is_ok_and(|list| list.lines().any(|line| line == "rscode-check")) {
            return Ok((install(command).env("RSCODE_FORWARD_HOOKS", ""), tree, base));
        }
        // Older Git only knows hooks in a directory. Forward installed hooks by their original paths so a hook
        // looking for its siblings relative to $0 still finds them.
        let hooks = self.path(&["rev-parse", "--path-format=absolute", "--git-path", "hooks"])?;
        for name in ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-rewrite", "post-index-change", "pre-auto-gc", "fsmonitor-watchman"] {
            if hooks.join(name).is_file() {
                write_script(&session.0.join(name), &format!("#!/bin/sh\nhook=\"$RSCODE_FORWARD_HOOKS/{name}\"\nif test -x \"$hook\"; then exec \"$hook\" \"$@\"; fi\n"))?;
            }
        }
        let command = command.env("GIT_CONFIG_COUNT", "1").env("GIT_CONFIG_KEY_0", "core.hooksPath").env("GIT_CONFIG_VALUE_0", session.0.to_string_lossy()).env("RSCODE_FORWARD_HOOKS", hooks.to_string_lossy());
        Ok((command, tree, base))
    }
}

fn write_script(path: &Path, script: &str) -> Result<(), GitError> {
    let error = io_error("Cannot install the commit check");
    let mut file = std::fs::File::create_new(path).map_err(&error)?;
    file.write_all(script.as_bytes()).map_err(&error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o700)).map_err(error)?;
    }
    Ok(())
}

/// Read only the proposed diff and its constraints from stdin. No workspace, config or user data is opened.
pub(crate) fn check_hook() -> anyhow::Result<()> {
    let mut input = Vec::new();
    let limit = crate::git_command::OUTPUT_LIMIT * 5;
    std::io::stdin().lock().take((limit + 1) as u64).read_to_end(&mut input)?;
    anyhow::ensure!(input.len() <= limit && permitted(&input) == Some(true), "A Git hook changed the selected files or added an unchecked change. Review the files and try again.");
    Ok(())
}

fn permitted(input: &[u8]) -> Option<bool> {
    let mut rest = input;
    let mut read = || {
        let (size, bytes) = rest.split_at_checked(8)?;
        let (part, remaining) = bytes.split_at_checked(usize::try_from(u64::from_le_bytes(size.try_into().ok()?)).ok()?)?;
        rest = remaining;
        Some(part)
    };
    let before = changes(read()?)?;
    let partial: HashSet<_> = paths(read()?).collect();
    let occupied: BTreeSet<_> = paths(read()?).map(|path| path.strip_suffix(b"/").unwrap_or(path)).collect();
    let mut after = changes(rest)?;
    for (path, (mode, blob, _)) in before {
        let (new_mode, new_blob, _) = after.remove(path)?;
        if mode != new_mode || blob != new_blob && (partial.contains(path) || !matches!(mode, b"100644" | b"100755")) {
            return Some(false);
        }
    }
    // An added file may be generated by the hook. Every tracked or pre-existing path is out of bounds.
    Some(after.into_iter().all(|(path, (mode, _, added))| added && matches!(mode, b"100644" | b"100755") && !overlaps(&occupied, path)))
}

#[cfg(test)]
#[test]
fn verify_proposed_commit() {
    if std::env::var_os("RSCODE_CHECK_DIR").is_some() {
        check_hook().unwrap();
        return;
    }
    let diff = b":100644 100644 old new M\0a\0";
    assert_eq!(changes(diff).unwrap().len(), 1);
    assert!(changes(&diff[..diff.len() - 1]).is_none());
    assert!(changes(&[&diff[..], b"\0b\0"].concat()).is_none());
}
