//! The Git log's working copy. HEAD to index and index to disk are separate views of the same paths.

use std::collections::HashSet;

use super::{Change, CommitRequest, DiskVersion, GitCommand, GitError, Kind, Operation, Prepared, Repository, Status, Temporary, copy_index, io_error, nul_separated, push_entry, refused, selection::Session};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ChangeSet {
    Unstaged,
    Staged,
    Conflicts,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WorkingChanges {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub operation: Option<Operation>,
    pub unstaged: Vec<Change>,
    pub staged: Vec<Change>,
    pub conflicts: Vec<Change>,
    pub count: usize,
}

impl WorkingChanges {
    pub(super) fn from_status(status: &Status) -> Self {
        let mut result = Self { head: status.head.clone(), branch: status.branch.clone(), operation: status.operation, ..Self::default() };
        let mut distinct = HashSet::new();
        for mut change in status.changes.iter().cloned() {
            distinct.insert(change.path.clone());
            match change.kind {
                Kind::Conflict => result.conflicts.push(change),
                Kind::Unversioned => result.unstaged.push(change),
                _ => {
                    let [index, disk] = change.states;
                    if index != b'.' {
                        let mut staged = change.clone();
                        staged.kind = match index {
                            b'A' | b'C' => Kind::Added,
                            b'D' => Kind::Deleted,
                            b'R' => Kind::Renamed,
                            _ => Kind::Modified,
                        };
                        // Changes made after staging must never enter a staged commit or prevent unstaging it.
                        staged.disk = None;
                        staged.worktree_link = None;
                        staged.states[1] = b'.';
                        staged.staged_mode = None;
                        if staged.kind != Kind::Renamed {
                            staged.original = None;
                        }
                        result.staged.push(staged);
                    }
                    if disk != b'.' {
                        change.kind = match disk {
                            b'A' | b'C' => Kind::Added,
                            b'D' => Kind::Deleted,
                            b'R' => Kind::Renamed,
                            _ => Kind::Modified,
                        };
                        if change.kind != Kind::Renamed {
                            change.original = None;
                        }
                        result.unstaged.push(change);
                    }
                }
            }
        }
        result.count = distinct.len();
        result
    }

    pub fn files(&self, set: ChangeSet) -> &[Change] {
        match set {
            ChangeSet::Unstaged => &self.unstaged,
            ChangeSet::Staged => &self.staged,
            ChangeSet::Conflicts => &self.conflicts,
        }
    }

    pub(super) fn check(&self, current: &Self) -> Result<(), GitError> {
        if self.head != current.head || self.branch != current.branch || self.operation != current.operation {
            return Err(refused("The branch or Git operation changed. Refresh the working copy first."));
        }
        if !current.conflicts.is_empty() {
            return Err(refused("Resolve the conflicts in the Commit window first."));
        }
        Ok(())
    }
}

impl Repository {
    pub fn working_changes(&self) -> Result<WorkingChanges, GitError> {
        self.read_status(false, true).map(|status| WorkingChanges::from_status(&status))
    }

    /// Apply the selection to a copy under the real lock. The worktree stays untouched, including dirty editor buffers.
    pub fn toggle_stage(&self, shown: &WorkingChanges, set: ChangeSet, row: Option<usize>) -> Result<(), GitError> {
        let git_dir = self.git_dir()?;
        let index = git_dir.join("index");
        let _lock = self.lock(&index)?;
        let current = self.working_changes()?;
        shown.check(&current)?;
        let list = shown.files(set);
        let selected = match row {
            Some(index) => list.get(index).map(std::slice::from_ref).unwrap_or_default(),
            None => list,
        };
        if selected.is_empty() || set == ChangeSet::Conflicts {
            return Err(refused("Select a changed file first."));
        }
        let fresh = current.files(set);
        let changed = match row {
            Some(_) => {
                let at = fresh.partition_point(|candidate| candidate.path < selected[0].path);
                fresh.get(at) != selected.first()
            }
            None => list != fresh,
        };
        // A newly edited disk file makes the index the only copy of the staged version.
        let needs_review = set == ChangeSet::Staged && selected.iter().any(|change| {
            let contains = |files: &[Change]| files.binary_search_by(|file| file.path.cmp(&change.path)).is_ok();
            contains(&current.unstaged) && !contains(&shown.unstaged)
        });
        if changed || needs_review {
            return Err(refused("The selected files changed. Review them before updating the index."));
        }
        if set == ChangeSet::Staged {
            self.check_visible_entries(selected)?;
        }
        let delta = || GitCommand::query(["diff", "--cached", "--raw", "-z", "--no-ext-diff", "--no-renames", "--no-abbrev", "--ita-visible-in-index", "--ignore-submodules=none", "--"]);
        let before = self.run(&delta())?;
        let session = Session::start(&git_dir)?;
        let temporary = Temporary(session.0.join("next"));
        let env = temporary.env()?;
        let run = |command: GitCommand| self.run(&command.env("GIT_INDEX_FILE", &env).env("GIT_OPTIONAL_LOCKS", "1"));
        if index.exists() {
            copy_index(&index, &temporary.0).map_err(io_error("Cannot copy the index"))?;
        } else {
            run(GitCommand::new(["read-tree", "--empty"]))?;
        }
        // Remove old names first. No --replace: a path cannot silently remove unselected siblings or a parent.
        let remove = selected.iter().filter_map(|change| match set {
            ChangeSet::Staged if matches!(change.kind, Kind::Added | Kind::Renamed) => Some(&change.path),
            ChangeSet::Unstaged if change.kind == Kind::Deleted => Some(&change.path),
            ChangeSet::Unstaged => change.original.as_ref(),
            _ => None,
        });
        let remove = nul_separated(remove);
        if !remove.is_empty() {
            run(GitCommand::new(["update-index", "-z", "--force-remove", "--stdin"]).input(remove))?;
        }
        if set == ChangeSet::Staged {
            let mut info = Vec::new();
            for change in selected.iter().filter(|change| change.kind != Kind::Added) {
                let (Some(mode), Some(blob)) = (&change.head_mode, &change.head_blob) else { return Err(refused("The original entry is missing.")) };
                push_entry(&mut info, mode, blob, change.original.as_ref().unwrap_or(&change.path));
            }
            if !info.is_empty() {
                run(GitCommand::new(["update-index", "-z", "--index-info"]).input(info))?;
            }
        } else {
            let paths = nul_separated(selected.iter().filter(|change| change.kind != Kind::Deleted).map(|change| &change.path));
            if !paths.is_empty() {
                run(GitCommand::new(["update-index", "--add", "-z", "--stdin"]).input(paths))?;
            }
            for change in selected {
                if !change.submodule && change.disk != DiskVersion::read(&change.path.on_disk(self.root())) {
                    return Err(refused(format!("{} changed while staging.", change.path.label())));
                }
            }
        }
        let after = self.run(&delta().env("GIT_INDEX_FILE", &env))?;
        super::selection::check_staging(&before, &after, set == ChangeSet::Staged, selected)?;
        let branch = self.text(&GitCommand::query(["symbolic-ref", "--quiet", "HEAD"])).ok();
        if self.head() != shown.head || branch != shown.branch.as_ref().map(|name| format!("refs/heads/{name}")) {
            return Err(refused("The branch changed while updating the index. Review the working copy again."));
        }
        std::fs::rename(&temporary.0, index).map_err(io_error("Cannot update the index"))
    }

    // Status hides later edits under assume-unchanged and skip-worktree. Unstaging could remove the only
    // remaining copy of the staged content, including files absent from a sparse checkout.
    fn check_visible_entries(&self, selected: &[Change]) -> Result<(), GitError> {
        let mut command = GitCommand::query(["ls-files", "-v", "-z", "--"]).env("GIT_LITERAL_PATHSPECS", "1");
        if let [file] = selected && let Ok(path) = std::str::from_utf8(&file.path.0) {
            command.args.push(path.to_owned());
        }
        let flags = self.run(&command)?;
        for record in flags.split(|byte| *byte == 0) {
            if let [tag, b' ', path @ ..] = record && (*tag == b'S' || tag.is_ascii_lowercase())
                && let Ok(row) = selected.binary_search_by(|change| change.path.0.as_slice().cmp(path))
            {
                return Err(refused(format!("Git hides changes to {}. Review its assume-unchanged or skip-worktree flag before unstaging.", selected[row].path.label())));
            }
        }
        Ok(())
    }

    /// Record exactly the reviewed index. This is separate from Cmd+K, which commits selected worktree changes.
    pub fn prepare_staged(&self, shown: &WorkingChanges, message: &str, amend: bool) -> Result<Prepared, GitError> {
        if message.trim().is_empty() || !amend && shown.staged.is_empty() {
            return Err(refused("Stage changes and enter a commit message first."));
        }
        if shown.operation.is_some() {
            return Err(refused("Finish the Git operation in the Commit window first."));
        }
        let request = CommitRequest { branch: shown.branch.clone(), head: shown.head.clone(), message: message.to_owned(), amend, ..CommitRequest::default() };
        self.prepare_from(&request, Some(shown))
    }

    #[cfg(test)]
    pub fn commit_staged(&self, shown: &WorkingChanges, message: &str, amend: bool) -> Result<super::Committed, GitError> {
        self.finish(self.prepare_staged(shown, message, amend)?, None)
    }
}
