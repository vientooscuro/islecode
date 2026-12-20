//! What an action of the Git and Commit windows must not lose: uncommitted changes, files outside version control and
//! commits that nothing else names. git checks a part of it, and some commands none. Each check names what is at stake.

use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use super::actions::{Continuation, Operation, listed};
use super::{Commit, Oid, Refs, Repository, commits, failed, short_name};
use crate::git_command::{GitCommand, GitError};

#[cfg(test)]
mod tests;

/// Paths per git call, below the limits on a command line.
const PATHS: usize = 500;
/// Commits whose replay is tried out in memory beforehand; it costs a few git calls each.
const REPLAYED: usize = 100;

/// What goes when the user agrees. An action that loses something takes the list the user saw and refuses another.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Losses {
    pub files: Vec<String>,
    pub commits: Vec<Commit>,
}

impl Losses {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty() && self.commits.is_empty()
    }
}

/// A file with changes that no commit has.
struct Changed {
    /// The index against HEAD and the file against the index, as `git status` letters.
    index: u8,
    file: u8,
    path: String,
}

fn names(output: &[u8]) -> Result<Vec<String>, GitError> {
    let text = std::str::from_utf8(output).map_err(|_| failed("A file name is not UTF-8. Git cannot check what would be overwritten here."))?;
    Ok(text.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect())
}

fn pathspec(path: &str) -> String {
    format!(":(top,literal){path}")
}

fn subjects(commits: &[Commit]) -> String {
    listed(&commits.iter().map(|commit| format!("{} {}", commit.id.short(), commit.subject)).collect::<Vec<_>>())
}

impl Repository {
    fn changed(&self) -> Result<Vec<Changed>, GitError> {
        // A rename as the two files it is: both places are at stake.
        let output = self.run(GitCommand::query(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=none"]))?;
        let parse = |field: String| Some(Changed { index: *field.as_bytes().first()?, file: *field.as_bytes().get(1)?, path: field.get(3..)?.to_owned() });
        Ok(names(&output)?.into_iter().filter_map(parse).collect())
    }

    /// The tracked files with changes that no commit has, staged or not. A rename counts as both of its names.
    pub fn uncommitted(&self) -> Result<Vec<String>, GitError> {
        Ok(self.changed()?.into_iter().map(|changed| changed.path).collect())
    }

    pub fn require_clean(&self, action: &str) -> Result<(), GitError> {
        let files = self.uncommitted()?;
        if files.is_empty() {
            return Ok(());
        }
        Err(failed(format!("{action} needs a working tree without uncommitted changes. Commit or stash them first: {}.", listed(&files))))
    }

    /// Refuses when the index has versions of files that are neither in HEAD nor on the disk.
    pub fn require_nothing_only_staged(&self, action: &str) -> Result<(), GitError> {
        self.require_staged_on_disk(action, None)
    }

    pub(crate) fn require_staged_on_disk(&self, action: &str, selected: Option<&HashSet<&str>>) -> Result<(), GitError> {
        let (different, staged): (Vec<_>, Vec<_>) = self.changed()?.into_iter()
            .filter(|changed| changed.index != b' ' && selected.is_none_or(|paths| paths.contains(changed.path.as_str())))
            .partition(|changed| changed.file != b' ');
        let mut files: Vec<String> = different.into_iter().map(|changed| changed.path).collect();
        if !staged.is_empty() {
            files.extend(self.hidden_changes(&staged.into_iter().map(|changed| changed.path).collect(), false)?);
        }
        match files.is_empty() {
            true => Ok(()),
            false => Err(failed(format!("{action} would lose staged versions that differ from the files on disk: {}. Commit them, or unstage them yourself.", listed(&files)))),
        }
    }

    /// The files outside version control at these paths, inside them, or in place of a folder they need.
    pub fn untracked_at<'a>(&self, paths: impl IntoIterator<Item = &'a String>) -> Result<Vec<String>, GitError> {
        let root = &self.git.root;
        let (mut files, mut folders) = (BTreeSet::new(), BTreeSet::new());
        let mut directories = HashSet::new();
        for path in paths {
            // Start at the root: statting a descendant can follow a link that the checkout would replace.
            // Git uses / on every platform. On Unix a backslash is part of a file name.
            for end in path.match_indices('/').map(|(end, _)| end).chain([path.len()]) {
                let name = &path[..end];
                if !directories.contains(name) {
                    match root.join(name).symlink_metadata() {
                        Ok(metadata) if metadata.is_dir() => {
                            directories.insert(name);
                        }
                        Ok(_) => {
                            files.insert(name.to_owned());
                            break;
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                        Err(error) => return Err(failed(format!("Cannot check {name}: {error}"))),
                    }
                }
                if end == path.len() {
                    folders.insert(path.clone());
                }
            }
        }
        // On a disk that ignores case `.ENV` is the place of `.env`, and a tracked file may be there by another name.
        let ignores_case = self.ignores_case();
        let folded = |name: &str| if ignores_case { name.to_lowercase() } else { name.to_owned() };
        let files: Vec<String> = files.into_iter().collect();
        let mut lost = Vec::new();
        for chunk in files.chunks(PATHS) {
            let magic = if ignores_case { ":(top,literal,icase)" } else { ":(top,literal)" };
            let arguments = ["ls-files", "--cached", "-z", "--"].map(str::to_owned).into_iter().chain(chunk.iter().map(|path| format!("{magic}{path}")));
            let tracked: HashSet<String> = names(&self.run(GitCommand::query(arguments))?)?.iter().map(|name| folded(name)).collect();
            lost.extend(chunk.iter().filter(|path| !tracked.contains(&folded(path))).cloned());
        }
        for chunk in folders.into_iter().collect::<Vec<_>>().chunks(PATHS) {
            let arguments = ["ls-files", "--others", "-z", "--"].map(str::to_owned).into_iter().chain(chunk.iter().map(|path| pathspec(path)));
            lost.extend(names(&self.run(GitCommand::query(arguments))?)?);
        }
        Ok(lost)
    }

    pub(super) fn ignores_case(&self) -> bool {
        self.query(["config", "--type=bool", "--get", "core.ignorecase"]).is_ok_and(|value| value == "true")
    }

    /// Refuses when discarding or stashing these uncommitted files would destroy what no stash holds: files outside
    /// version control in their places, and what is inside a submodule.
    pub fn require_recoverable(&self, action: &str, files: &[String]) -> Result<(), GitError> {
        require_none(action, &self.untracked_at(files)?)?;
        for chunk in files.chunks(PATHS) {
            let arguments = ["ls-files", "--stage", "-z", "--"].map(str::to_owned).into_iter().chain(chunk.iter().map(|path| pathspec(path)));
            let modules: Vec<String> = names(&self.run(GitCommand::query(arguments))?)?.iter().filter(|entry| entry.starts_with("160000 ")).filter_map(|entry| Some(entry.split_once('\t')?.1.to_owned())).collect();
            if !modules.is_empty() {
                return Err(failed(format!("{action} does not reach the changes inside submodules: {}. Commit or discard them there first.", listed(&modules))));
            }
        }
        Ok(())
    }

    /// Refuses when an action would write over a file that is not under version control, such as an ignored `.env`:
    /// git protects those only in some commands, and by default in none. `steps` are the trees the action goes through,
    /// each as the one before and the one after.
    pub fn require_untouched(&self, action: &str, steps: &[(Oid, Oid)]) -> Result<(), GitError> {
        let (mut written, mut touched) = (BTreeSet::new(), BTreeSet::new());
        for (from, to) in steps {
            let output = self.run(GitCommand::query(["diff-tree", "-r", "-z", "--name-status", "--no-renames", &from.to_string(), &to.to_string()]))?;
            for pair in names(&output)?.chunks_exact(2) {
                if pair[0] != "D" {
                    written.insert(pair[1].clone());
                }
                touched.insert(pair[1].clone());
            }
        }
        if touched.is_empty() {
            return Ok(());
        }
        require_none(action, &self.untracked_at(&written)?)?;
        let hidden = self.hidden_changes(&touched, true)?;
        match hidden.is_empty() {
            true => Ok(()),
            false => Err(failed(format!("{action} would overwrite changes of files that git was told to leave out, marked as unchanged: {}.", listed(&hidden)))),
        }
    }

    /// Those of the paths that `git update-index` marked as unchanged or skipped although their content differs, which
    /// no status shows.
    fn hidden_changes(&self, paths: &BTreeSet<String>, allow_sparse_absence: bool) -> Result<Vec<String>, GitError> {
        let entries = self.run(GitCommand::query(["ls-files", "-v", "--stage", "-z"]))?;
        let mut hidden = Vec::new();
        for entry in entries.split(|byte| *byte == 0) {
            let Some(tag) = entry.first().filter(|tag| tag.is_ascii_lowercase() || **tag == b'S') else { continue };
            let Some((info, path)) = std::str::from_utf8(entry).ok().and_then(|entry| entry.split_once('\t')) else { continue };
            if !paths.contains(path) {
                continue;
            }
            let mut fields = info.split(' ').skip(1);
            let (Some(mode), Some(blob)) = (fields.next(), fields.next()) else { return Err(failed("Git returned an incomplete index entry.")) };
            let file = self.git.root.join(path);
            let metadata = file.symlink_metadata();
            let matches = match metadata {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => allow_sparse_absence && tag.eq_ignore_ascii_case(&b'S'),
                Ok(metadata) if metadata.is_symlink() && mode == "120000" => {
                    let target = file.read_link().map_err(|error| failed(error.to_string()))?;
                    self.text(GitCommand::query(["hash-object", "--stdin"]).input(target.as_os_str().as_encoded_bytes()))? == blob
                }
                Ok(metadata) if metadata.is_file() && matches!(mode, "100644" | "100755") => {
                    #[cfg(unix)]
                    let same_mode = {
                        use std::os::unix::fs::PermissionsExt;
                        (metadata.permissions().mode() & 0o100 != 0) == (mode == "100755") || self.query(["config", "--type=bool", "--get", "core.filemode"]).is_ok_and(|value| value == "false")
                    };
                    #[cfg(not(unix))]
                    let same_mode = true;
                    same_mode && self.query(["hash-object", "--", path])? == blob
                }
                _ => false,
            };
            if !matches {
                hidden.push(path.to_owned());
            }
        }
        Ok(hidden)
    }

    /// Puts the uncommitted changes of tracked files into a stash and gives its commit. git also succeeds when there
    /// was nothing it could take.
    pub fn stash(&self, message: &str) -> Result<Oid, GitError> {
        self.require_recoverable("The stash", &self.uncommitted()?)?;
        self.stash_command(GitCommand::new(["stash", "push", "--message", message]))
    }

    pub(crate) fn stash_command(&self, command: GitCommand) -> Result<Oid, GitError> {
        let newest = || self.query(["rev-parse", "--verify", "-q", "refs/stash"]).ok().and_then(|id| Oid::parse(&id));
        let before = newest();
        let result = self.run(command);
        match newest().filter(|stash| Some(*stash) != before) {
            Some(stash) if result.as_ref().is_err_and(|error| error.code.is_some_and(|code| code != 0)) => {
                Err(failed(format!("Stash {} was created but Git could not finish. Check the files and the index: {}", stash.short(), result.unwrap_err().message)))
            }
            Some(stash) => Ok(stash),
            None => Err(result.err().unwrap_or_else(|| failed("Git stashed nothing."))),
        }
    }

    /// The commits that only a detached HEAD has, newest first, and that moving it to `to` leaves behind.
    pub fn abandoned(&self, to: Option<Oid>) -> Result<Vec<Commit>, GitError> {
        match self.head_branch().is_none().then(|| self.head()).transpose() {
            Ok(Some(head)) => self.unnamed(head, to),
            // A branch has them, or there are none yet.
            _ => Ok(Vec::new()),
        }
    }

    /// The commits up to `id` that no branch or tag has, nor `kept`.
    pub(super) fn unnamed(&self, id: Oid, kept: Option<Oid>) -> Result<Vec<Commit>, GitError> {
        let arguments = ["rev-list".to_owned(), "--topo-order".to_owned(), id.to_string()].into_iter().chain(kept.map(|kept| format!("^{kept}"))).chain(["--not", "--branches", "--tags", "--remotes"].map(str::to_owned));
        let output = self.query(arguments)?;
        commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())
    }

    /// Refuses to leave commits behind other than those the user has agreed to lose.
    pub(super) fn require_kept(&self, to: Oid, leaving: &[Oid]) -> Result<(), GitError> {
        let abandoned = self.abandoned(Some(to))?;
        match abandoned.iter().all(|commit| leaving.contains(&commit.id)) {
            true => Ok(()),
            false => Err(failed(format!("No branch or tag has these commits of the detached HEAD: {}. Make a branch for them first.", subjects(&abandoned)))),
        }
    }

    /// What Skip or Abort discards: the uncommitted changes, conflicts resolved so far among them, and for Abort the
    /// commits made since the operation began, other than copies of the branch's own.
    pub fn losses(&self, operation: Operation, how: Continuation) -> Result<Losses, GitError> {
        if how == Continuation::Continue {
            return Ok(Losses::default());
        }
        let files = self.uncommitted()?;
        let start = self.start_of(operation).filter(|_| how == Continuation::Abort);
        let Some(start) = start else { return Ok(Losses { files, commits: Vec::new() }) };
        let mut arguments = ["rev-list", "--topo-order", "--cherry-pick", "--right-only"].map(str::to_owned).to_vec();
        arguments.push(format!("{start}...HEAD"));
        let onto = std::fs::read_to_string(self.git_dir.join("rebase-merge/onto")).ok().and_then(|id| Oid::parse(id.trim()));
        arguments.extend(onto.filter(|_| operation == Operation::Rebase).map(|onto| format!("^{onto}")));
        let output = self.query(arguments)?;
        Ok(Losses { files, commits: commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())? })
    }

    /// Where HEAD was when the operation began, and an abort puts it back.
    pub(super) fn start_of(&self, operation: Operation) -> Option<Oid> {
        let read = |name: &str| std::fs::read_to_string(self.git_dir.join(name)).ok().and_then(|id| Oid::parse(id.trim()));
        match operation {
            Operation::Rebase => read("rebase-merge/orig-head").or_else(|| read("rebase-apply/orig-head")),
            Operation::Mail => read("ORIG_HEAD"),
            Operation::CherryPick | Operation::Revert => read("sequencer/head"),
            Operation::Merge => None,
        }
    }

    /// Refuses Skip and Abort unless the user has seen all that goes, and where more than that would.
    pub(super) fn require_agreed(&self, operation: Operation, how: Continuation, agreed: &Losses) -> Result<(), GitError> {
        let losses = self.losses(operation, how)?;
        let new = Losses { files: losses.files.iter().filter(|file| !agreed.files.contains(file)).cloned().collect(), commits: losses.commits.iter().filter(|commit| !agreed.commits.contains(commit)).cloned().collect() };
        if !new.is_empty() {
            return Err(failed(format!("This would discard {}.", lost(&new))));
        }
        self.require_recoverable("This", &losses.files)?;
        let back = self.start_of(operation).filter(|_| how == Continuation::Abort);
        self.require_untouched("The abort", &back.map(|start| self.moved_to(start)).unwrap_or_default())
    }

    /// What removing a worktree deletes besides its checkout: files outside version control, ignored ones too, and the
    /// commits that only its detached HEAD has.
    pub fn worktree_losses(&self, path: &Path) -> Result<Losses, GitError> {
        // git lists the resolved path, as `/private/var` for `/var`.
        let resolved = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        let known = self.worktrees()?.into_iter().find(|tree| resolved(&tree.path) == resolved(path));
        let unnamed = known.filter(|tree| tree.branch.is_none()).and_then(|tree| tree.head);
        let commits = unnamed.map_or_else(|| Ok(Vec::new()), |head| self.unnamed(head, None))?;
        if !path.exists() {
            return Ok(Losses { files: Vec::new(), commits });
        }
        let mut git = self.git.clone();
        git.root = path.to_path_buf();
        let tree = Repository::open(git)?;
        tree.require_idle()?;
        let files = names(&tree.run(GitCommand::query(["ls-files", "--others", "--directory", "--no-empty-directory", "-z"]))?)?;
        Ok(Losses { files, commits })
    }

    /// Refuses a branch name that differs from another one only in case, where the disk takes them for one.
    pub(super) fn require_free_name(&self, name: &str, refs: &Refs) -> Result<(), GitError> {
        let taken = refs.refs.iter().map(|reference| short_name(&reference.name)).find(|taken| *taken != name && taken.to_lowercase() == name.to_lowercase());
        match taken.filter(|_| self.ignores_case()) {
            Some(taken) => Err(failed(format!("There is {taken} already, which this disk does not tell from {name}."))),
            None => Ok(()),
        }
    }

    /// What a merge of two trees gives without touching the files, and whether it has no conflicts; `None` without
    /// `git merge-tree --write-tree`, which came with git 2.38. `base` is the tree both come from.
    pub(super) fn merged_trees(&self, base: Oid, ours: Oid, theirs: Oid) -> Option<(Oid, bool)> {
        // The trees as commits on a common one, as git finds the base by itself.
        let commit = |tree: Oid, parent: Option<Oid>| {
            let arguments = ["commit-tree".to_owned(), format!("{tree}^{{tree}}")].into_iter().chain(parent.into_iter().flat_map(|parent| ["-p".to_owned(), parent.to_string()]));
            // The same commits for the same trees, so that they do not pile up.
            let command = ["AUTHOR", "COMMITTER"].into_iter().fold(GitCommand::query(arguments).input("tree\n"), |command, who| command.env(&format!("GIT_{who}_NAME"), "rscode").env(&format!("GIT_{who}_EMAIL"), "rscode").env(&format!("GIT_{who}_DATE"), "@0 +0000"));
            self.text(command).ok().and_then(|id| Oid::parse(&id))
        };
        let base = commit(base, None)?;
        self.merged_commits(commit(ours, Some(base))?, commit(theirs, Some(base))?)
    }

    pub(super) fn merged_commits(&self, ours: Oid, theirs: Oid) -> Option<(Oid, bool)> {
        let result = self.text(GitCommand::query(["merge-tree", "--write-tree", "--no-messages", &ours.to_string(), &theirs.to_string()]));
        let (output, clean) = match result {
            Ok(output) => (output, true),
            Err(error) if error.code == Some(1) => (error.message, false),
            Err(_) => return None,
        };
        Some((Oid::parse(output.lines().next()?)?, clean))
    }

    /// The trees a replay goes through: from `start` each pick in turn, as its base and its own tree, up to the first
    /// conflict. This finds what the commits alone do not show, such as a file that follows a renamed folder.
    pub(super) fn tried_out(&self, start: Oid, picks: &[(Oid, Oid)]) -> Result<Vec<(Oid, Oid)>, GitError> {
        let mut steps = Vec::new();
        let mut current = start;
        for &(base, theirs) in picks {
            // The caller already checks the direct change from base to theirs.
            if current == base {
                current = theirs;
                continue;
            }
            if steps.len() == REPLAYED {
                self.require_safe_without_preview("There are too many steps to preview.")?;
                break;
            }
            let Some((tree, clean)) = self.merged_trees(base, current, theirs) else {
                if self.query(["diff-tree", "--quiet", &base.to_string(), &current.to_string()]).is_ok() {
                    current = theirs;
                    continue;
                }
                self.require_safe_without_preview("The preview needs git merge-tree --write-tree (Git 2.38 or newer).")?;
                break;
            };
            steps.push((current, tree));
            if !clean {
                break;
            }
            current = tree;
        }
        Ok(steps)
    }

    fn require_safe_without_preview(&self, reason: &str) -> Result<(), GitError> {
        let others = self.run(GitCommand::query(["ls-files", "--others", "--directory", "--no-empty-directory", "-z"]))?;
        if !others.is_empty() {
            return Err(failed(format!("{reason} Cannot rule out overwriting untracked or ignored files: {}.", listed(&names(&others)?))));
        }
        let entries = self.run(GitCommand::query(["ls-files", "-v", "-z"]))?;
        if entries.split(|byte| *byte == 0).any(|entry| entry.first().is_some_and(|tag| tag.is_ascii_lowercase() || *tag == b'S')) {
            return Err(failed(format!("{reason} Cannot rule out overwriting files marked as unchanged or skipped.")));
        }
        Ok(())
    }

    /// The first conflict stops the preview. Resolutions can change the next merge, and new local files can appear
    /// during a stop. The sequencer keeps the stopped pick in its list, whereas rebase already moved it to done.
    pub(super) fn require_remaining_safe(&self, operation: Operation, how: Continuation) -> Result<(), GitError> {
        const UNKNOWN: &str = "Cannot preview the remaining steps.";
        let (name, skip) = match operation {
            Operation::Merge => return Ok(()),
            Operation::CherryPick | Operation::Revert => ("sequencer/todo", 1),
            Operation::Rebase if self.git_dir.join("rebase-merge").exists() => ("rebase-merge/git-rebase-todo", 0),
            Operation::Rebase | Operation::Mail => {
                let number = |file: &str| std::fs::read_to_string(self.git_dir.join("rebase-apply").join(file)).ok()?.trim().parse::<usize>().ok();
                return match (number("next"), number("last")) {
                    (Some(next), Some(last)) if next >= last => Ok(()),
                    _ => self.require_safe_without_preview(UNKNOWN),
                };
            }
        };
        let todo = match std::fs::read_to_string(self.git_dir.join(name)) {
            Ok(todo) => todo,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && skip == 1 => return Ok(()),
            Err(_) => return self.require_safe_without_preview(UNKNOWN),
        };
        let mut ids = Vec::new();
        for line in todo.lines().map(str::trim).filter(|line| !line.is_empty() && !line.starts_with('#')).skip(skip) {
            let mut words = line.split_whitespace();
            match words.next().unwrap_or_default() {
                "noop" | "drop" | "d" => continue,
                "revert" if operation == Operation::Revert => {}
                "pick" | "p" | "reword" | "r" | "edit" | "e" | "squash" | "s" | "fixup" | "f" if operation != Operation::Revert => {}
                _ => return self.require_safe_without_preview(UNKNOWN),
            }
            if ids.len() == REPLAYED {
                return self.require_safe_without_preview(UNKNOWN);
            }
            let Some(id) = words.find(|word| !matches!(*word, "-c" | "-C")).and_then(|word| super::find_commit(self, word)) else {
                return self.require_safe_without_preview(UNKNOWN);
            };
            ids.push(id);
        }
        if ids.is_empty() {
            return Ok(());
        }
        let start = match how {
            Continuation::Continue => Oid::parse(&self.query(["write-tree"])?).ok_or_else(|| failed(UNKNOWN))?,
            _ => self.head()?,
        };
        let mut steps = self.replayed(&ids, operation == Operation::Revert)?;
        steps.extend(self.tried_out(start, &steps)?);
        self.require_untouched("The remaining steps", &steps)
    }
}

/// Files and commits as a part of a sentence.
pub fn lost(losses: &Losses) -> String {
    let files = (!losses.files.is_empty()).then(|| format!("the changes of {}", listed(&losses.files)));
    let commits = (!losses.commits.is_empty()).then(|| format!("the commits {}", subjects(&losses.commits)));
    files.into_iter().chain(commits).collect::<Vec<_>>().join(" and ")
}

fn require_none(action: &str, untracked: &[String]) -> Result<(), GitError> {
    match untracked.is_empty() {
        true => Ok(()),
        false => Err(failed(format!("{action} would overwrite files that are not under version control: {}. Move or commit them first.", listed(untracked)))),
    }
}
