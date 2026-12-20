//! What the Git tool window changes in a repository. Each action checks what git itself would not: that a rewrite leaves
//! commits of a protected branch alone, and that nothing uncommitted is lost. The view asks before it calls one that
//! discards something.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::guards::Losses;
use super::{Commit, Oid, RefKind, Refs, Repository, commits, failed, short_name, split_remote};
use crate::git_command::{GitCommand, GitError};
use crate::pull_requests::is_ref_name;

/// Where the steps of a rewrite wait for git to take them, in the worktree's git directory.
const TODO: &str = "rscode-rewrite";
/// What the configuration must not add to a rebase: stashes of its own, joined commits and other branches moved along,
/// which Undo would not bring back.
const REBASE: [&str; 10] = ["-c", "rebase.autoSquash=false", "-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.missingCommitsCheck=ignore", "rebase", "--no-rebase-merges"];

/// An operation git left unfinished.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Rebase,
    Merge,
    CherryPick,
    Revert,
    /// `git am`, which shares its folder with the older kind of rebase.
    Mail,
}

impl Operation {
    pub fn label(self) -> &'static str {
        match self {
            Operation::Rebase => "Rebase",
            Operation::Merge => "Merge",
            Operation::CherryPick => "Cherry-Pick",
            Operation::Revert => "Revert",
            Operation::Mail => "Patch",
        }
    }

    fn command(self) -> &'static str {
        match self {
            Operation::Rebase => "rebase",
            Operation::Merge => "merge",
            Operation::CherryPick => "cherry-pick",
            Operation::Revert => "revert",
            Operation::Mail => "am",
        }
    }

    /// A merge has one step, so there is nothing to skip.
    pub fn can_skip(self) -> bool {
        self != Operation::Merge
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stopped {
    pub operation: Operation,
    /// The files with conflicts; empty when the stop is for an edit or the conflicts are resolved.
    pub conflicts: Vec<String>,
}

/// How to take a finished rewrite back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UndoPoint {
    pub branch: Option<String>,
    pub old: Oid,
    pub new: Oid,
    /// The reset that goes back without touching what the action left alone: `Soft` after one that kept the index and
    /// the files, `Mixed` after one that kept the files, else `Keep`.
    pub reset: ResetMode,
}

/// Where HEAD was when a question was asked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    pub branch: Option<String>,
    pub head: Option<Oid>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done(Option<UndoPoint>),
    Stopped(Stopped),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Continuation {
    Continue,
    Skip,
    Abort,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResetMode {
    Soft,
    Mixed,
    Hard,
    Keep,
}

impl ResetMode {
    pub const ALL: [ResetMode; 4] = [ResetMode::Soft, ResetMode::Mixed, ResetMode::Hard, ResetMode::Keep];

    pub fn label(self) -> &'static str {
        match self {
            ResetMode::Soft => "Soft",
            ResetMode::Mixed => "Mixed",
            ResetMode::Hard => "Hard",
            ResetMode::Keep => "Keep",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            ResetMode::Soft => "Files stay as they are, differences are staged",
            ResetMode::Mixed => "Files stay as they are, differences are not staged",
            ResetMode::Hard => "Files go back to the selected commit",
            ResetMode::Keep => "Files go back to the selected commit, local changes are kept",
        }
    }

    fn option(self) -> &'static str {
        match self {
            ResetMode::Soft => "--soft",
            ResetMode::Mixed => "--mixed",
            ResetMode::Hard => "--hard",
            ResetMode::Keep => "--keep",
        }
    }
}

/// What an interactive rebase does with a commit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepAction {
    Pick,
    Reword(String),
    /// Into the commit before it, whose message then gets this one's added.
    Squash,
    Fixup,
    /// Stops after the commit for changes by hand.
    Edit,
    Drop,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub id: Oid,
    pub action: StepAction,
}

/// Where a push goes and what it sends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushPlan {
    /// The local branch by its full name.
    pub branch: String,
    /// What is sent: the branch's tip or an earlier commit.
    pub source: Oid,
    pub remote: String,
    /// The branch on the remote, without `refs/heads/`.
    pub target: String,
    /// The remote branch as this repository last saw it.
    pub known: Option<Oid>,
    pub commits: Vec<Commit>,
    /// The remote branch has commits that the source does not.
    pub diverged: bool,
    pub protected: bool,
    pub set_upstream: bool,
    pub(super) destination: [u8; 32],
}

/// The destination shown before a push. A remote can be repointed under the same name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushTarget {
    pub remote: String,
    pub branch: String,
    pub known: Option<Oid>,
    pub protected: bool,
    destination: [u8; 32],
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PushTags {
    #[default]
    None,
    /// The annotated tags of the sent commits.
    Following,
    All,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Update {
    Done,
    /// Both sides have commits of their own: a rebase or a merge is the user's choice.
    Diverged { upstream: String },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Worktree {
    pub path: PathBuf,
    pub head: Option<Oid>,
    /// The full name of its branch.
    pub branch: Option<String>,
    /// The first worktree, which holds the repository.
    pub main: bool,
    pub bare: bool,
    pub locked: bool,
    /// Its folder is gone.
    pub prunable: bool,
}

/// A name for a new branch or tag, or why it cannot be one.
pub fn valid_name(name: &str) -> Result<&str, GitError> {
    let name = name.trim();
    let hidden = name.split('/').any(|part| part.starts_with('.') || part.ends_with(".lock"));
    match is_ref_name(name) && !hidden && name != "@" && name != "HEAD" {
        true => Ok(name),
        false => Err(failed(format!("\"{name}\" is not a valid name."))),
    }
}

impl Repository {
    fn change<I: IntoIterator<Item = S>, S: Into<String>>(&self, args: I) -> Result<(), GitError> {
        self.run(GitCommand::new(args)).map(drop)
    }

    /// The result of a command that may have run hooks. One that ended without an exit code, such as when a hook's
    /// background program kept git's pipes open, counts as done when the repository shows that it is.
    fn judged(&self, result: Result<(), GitError>, reached: impl FnOnce() -> bool) -> Result<(), GitError> {
        match result {
            Err(error) if error.code.is_some() || !reached() => Err(error),
            _ => Ok(()),
        }
    }

    /// `change` that is done once HEAD is at `target`.
    fn change_to<I: IntoIterator<Item = S>, S: Into<String>>(&self, target: Oid, args: I) -> Result<(), GitError> {
        self.judged(self.change(args), || self.head().is_ok_and(|head| head == target))
    }

    /// A checkout of the local branch `name`, which is at `target`.
    fn change_branch<I: IntoIterator<Item = S>, S: Into<String>>(&self, name: &str, target: Oid, args: I) -> Result<(), GitError> {
        self.judged(self.change(args), || self.head_branch().as_deref().map(short_name) == Some(name) && self.head().is_ok_and(|head| head == target))
    }

    pub fn head(&self) -> Result<Oid, GitError> {
        Oid::parse(&self.query(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).unwrap_or_default()).ok_or_else(|| failed("The branch has no commits yet."))
    }

    pub(super) fn head_branch(&self) -> Option<String> {
        self.query(["symbolic-ref", "-q", "HEAD"]).ok().filter(|name| !name.is_empty())
    }

    /// The steps a replay of the commits goes through: each from its parent, or back to it.
    pub(super) fn replayed(&self, ids: &[Oid], back: bool) -> Result<Vec<(Oid, Oid)>, GitError> {
        let root = self.empty_tree()?;
        let steps = commits(self, ids)?.into_iter().map(|commit| (commit.parents.first().copied().unwrap_or(root), commit.id));
        Ok(steps.map(|(parent, id)| if back { (id, parent) } else { (parent, id) }).collect())
    }

    /// The steps of moving HEAD to `to`.
    pub(super) fn moved_to(&self, to: Oid) -> Vec<(Oid, Oid)> {
        self.head().map(|head| vec![(head, to)]).unwrap_or_default()
    }

    pub(super) fn require_idle(&self) -> Result<(), GitError> {
        match self.stopped()? {
            Some(stopped) => Err(failed(format!("A {} is in progress. Continue or abort it first.", stopped.operation.label().to_lowercase()))),
            None => Ok(()),
        }
    }

    /// The operation that waits for Continue, Skip or Abort, read from the files git keeps for it.
    pub fn stopped(&self) -> Result<Option<Stopped>, GitError> {
        let has = |name: &str| self.git_dir.join(name).exists();
        let operation = if has("rebase-apply/applying") {
            Operation::Mail
        } else if has("rebase-merge") || has("rebase-apply") {
            Operation::Rebase
        } else if has("MERGE_HEAD") {
            Operation::Merge
        } else if has("CHERRY_PICK_HEAD") {
            Operation::CherryPick
        } else if has("REVERT_HEAD") {
            Operation::Revert
        } else if let Ok(todo) = std::fs::read_to_string(self.git_dir.join("sequencer/todo")) {
            // The user committed a step by hand: only the sequencer's list is left.
            if todo.trim_start().starts_with("revert") { Operation::Revert } else { Operation::CherryPick }
        } else {
            return Ok(None);
        };
        let output = self.run(GitCommand::query(["diff", "--name-only", "--diff-filter=U", "-z"]))?;
        let conflicts = output.split(|byte| *byte == 0).filter(|path| !path.is_empty()).map(|path| String::from_utf8_lossy(path).into_owned()).collect();
        Ok(Some(Stopped { operation, conflicts }))
    }

    /// Runs a command that can stop halfway. A stop is an answer, not a failure, whatever git's exit code.
    fn run_stoppable(&self, command: GitCommand, undo: Option<(Option<String>, Oid)>) -> Result<Outcome, GitError> {
        let waited = self.stopped()?.is_some();
        let before = self.head()?;
        let result = self.run(command).map(drop);
        if let Some(stopped) = self.stopped()? {
            return Ok(Outcome::Stopped(stopped));
        }
        let _ = std::fs::remove_dir_all(self.git_dir.join(TODO));
        // What waited is over, or HEAD has moved: git got through.
        self.judged(result, || waited || self.head().is_ok_and(|head| head != before))?;
        let new = self.head()?;
        Ok(Outcome::Done(undo.filter(|(_, old)| *old != new).map(|(branch, old)| UndoPoint { branch, old, new, reset: ResetMode::Keep })))
    }

    /// Refuses Skip and Abort where they discard something; `proceed_losing` takes the user's agreement.
    pub fn proceed(&self, operation: Operation, how: Continuation) -> Result<Outcome, GitError> {
        self.proceed_losing(operation, how, &Losses::default())
    }

    pub fn proceed_losing(&self, operation: Operation, how: Continuation, agreed: &Losses) -> Result<Outcome, GitError> {
        if how != Continuation::Abort {
            self.require_remaining_safe(operation, how)?;
        }
        let settings = match how {
            Continuation::Continue => self.keep_whole_message(operation)?,
            _ => {
                self.require_agreed(operation, how, agreed)?;
                Vec::new()
            }
        };
        // Where a rebase started, for Undo once it is through.
        let state = self.git_dir.join("rebase-merge");
        let read = |name: &str| std::fs::read_to_string(state.join(name)).ok().map(|text| text.trim().to_owned());
        let start = read("orig-head").and_then(|id| Oid::parse(&id)).filter(|_| operation == Operation::Rebase && how != Continuation::Abort);
        let undo = start.map(|old| (read("head-name").filter(|name| name.starts_with("refs/heads/")), old));
        let how = match how {
            Continuation::Continue => "--continue",
            Continuation::Skip => "--skip",
            Continuation::Abort => "--abort",
        };
        self.run_stoppable(GitCommand::new(settings.into_iter().flat_map(|setting| ["-c".to_owned(), setting]).chain([operation.command().to_owned(), how.to_owned()])), undo)
    }

    /// Continue commits with the message git saved, and would drop its lines that start with `#`. Only git's own list of
    /// conflicts at the end goes; the settings this gives keep the rest.
    fn keep_whole_message(&self, operation: Operation) -> Result<Vec<String>, GitError> {
        let file = self.git_dir.join(if operation == Operation::Rebase { "rebase-merge/message" } else { "MERGE_MSG" });
        let Ok(message) = std::fs::read_to_string(&file) else { return Ok(Vec::new()) };
        let lines: Vec<&str> = message.lines().collect();
        let listed = lines.iter().rposition(|line| line.ends_with(" Conflicts:") && line.chars().count() == " Conflicts:".len() + 1);
        let end = listed.filter(|at| lines[*at..].iter().all(|line| line.starts_with(&lines[*at][..lines[*at].len() - " Conflicts:".len()])));
        let lines = &lines[..end.unwrap_or(lines.len())];
        if end.is_some() {
            std::fs::write(&file, lines.join("\n").trim_end().to_owned() + "\n").map_err(|error| failed(format!("{}: {error}", file.display())))?;
        }
        if operation == Operation::Rebase {
            // Its list of steps has comments of its own. Without the status git adds no help text, which would stay too.
            return Ok(vec!["commit.cleanup=whitespace".to_owned(), "commit.status=false".to_owned()]);
        }
        // The others always drop comments, so a character that begins no line has to mark them.
        let unused = ";@!$%^&|:~".chars().find(|mark| !lines.iter().any(|line| line.starts_with(*mark)));
        Ok(unused.map(|mark| format!("core.commentChar={mark}")).into_iter().collect())
    }

    /// Refuses when HEAD is not where it was when the user was asked.
    pub fn require_place(&self, place: &Place) -> Result<(), GitError> {
        match self.head().ok() == place.head && self.head_branch() == place.branch {
            true => Ok(()),
            false => Err(failed("The current branch has changed since the question. Try again.")),
        }
    }

    /// Takes a rewrite back, unless something else happened to the branch since.
    pub fn undo(&self, point: &UndoPoint) -> Result<(), GitError> {
        self.require_idle()?;
        if self.head()? != point.new || self.head_branch() != point.branch {
            return Err(failed("The branch has changed since, so the action cannot be undone."));
        }
        match point.reset {
            ResetMode::Soft => {}
            // What was staged since would leave the index.
            ResetMode::Mixed if !self.query(["diff", "--cached", "--name-only"])?.is_empty() => return Err(failed("There are staged changes, so the action cannot be undone.")),
            ResetMode::Mixed => {}
            ResetMode::Hard | ResetMode::Keep => {
                self.require_nothing_only_staged("The undo")?;
                self.require_untouched("The undo", &[(point.new, point.old)])?;
            }
        }
        self.change_to(point.old, ["reset", point.reset.option(), &point.old.to_string()])
    }

    /// The protected branches of remotes that have the commit.
    fn protected_with(&self, id: Oid) -> Result<Vec<String>, GitError> {
        let refs = Refs::load(self)?;
        let containing = super::containing(self, id)?;
        Ok(containing.into_iter().filter(|name| refs.protected.contains(name)).collect())
    }

    pub(crate) fn require_unprotected(&self, id: Oid) -> Result<(), GitError> {
        let branches = self.protected_with(id)?;
        let Some(branch) = branches.first() else { return Ok(()) };
        Err(failed(format!("Commit {} is in the protected branch {}, so it cannot be rewritten.", id.short(), short_name(branch))))
    }

    /// The branches of remotes that already have the commit: a rewrite then needs a forced push.
    pub fn pushed_to(&self, id: Oid) -> Result<Vec<String>, GitError> {
        Ok(super::containing(self, id)?.iter().filter(|name| name.starts_with("refs/remotes/")).map(|name| short_name(name).to_owned()).collect())
    }

    fn is_ancestor(&self, ancestor: Oid, of: Oid) -> bool {
        self.query(["merge-base", "--is-ancestor", &ancestor.to_string(), &of.to_string()]).is_ok()
    }

    /// The commits of `head` that `base` does not have, newest first.
    pub fn commits_between(&self, base: Oid, head: Oid) -> Result<Vec<Commit>, GitError> {
        let output = self.query(["rev-list", "--topo-order", &head.to_string(), &format!("^{base}")])?;
        commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())
    }

    /// The commits from `oldest` up to HEAD, oldest first, once all of them may be rewritten.
    pub fn rewritable(&self, oldest: Oid) -> Result<Vec<Commit>, GitError> {
        self.require_idle()?;
        let head = self.head()?;
        if !self.is_ancestor(oldest, head) {
            return Err(failed(format!("Commit {} is not in the current branch.", oldest.short())));
        }
        self.require_unprotected(oldest)?;
        let output = self.query(["rev-list", "--reverse", "--topo-order", &head.to_string(), "--not", &format!("{oldest}^@")])?;
        let range = commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())?;
        if range.iter().any(|commit| commit.parents.len() > 1) || range.first().is_none_or(|commit| commit.id != oldest) {
            return Err(failed("There is a merge commit between the selected commit and the branch's tip, so the history cannot be rewritten."));
        }
        Ok(range)
    }

    /// `git rebase -i` with our own list of steps. Reworded and joined commits are made beforehand and only picked: an
    /// amend after a pick would change whatever commit HEAD is at once a skipped or empty pick has left nothing, even
    /// one below the range. The list gets into place with `cp`, whose source is an environment variable, so no path is
    /// ever quoted for a shell.
    pub fn rebase_steps(&self, steps: &[Step]) -> Result<Outcome, GitError> {
        let Some(first) = steps.iter().position(|step| step.action != StepAction::Drop) else {
            return Err(failed("The rebase would drop every commit. Reset the branch instead."));
        };
        if matches!(steps[first].action, StepAction::Squash | StepAction::Fixup) {
            return Err(failed("The first commit has no commit before it to join."));
        }
        // The steps are a permutation of what HEAD has above the oldest of them.
        let range = self.rewritable(self.oldest(&steps.iter().map(|step| step.id).collect::<Vec<_>>())?)?;
        let (mut had, mut wanted): (Vec<Oid>, Vec<Oid>) = (range.iter().map(|commit| commit.id).collect(), steps.iter().map(|step| step.id).collect());
        had.sort_unstable();
        wanted.sort_unstable();
        if had != wanted {
            return Err(failed("The branch has changed since the commits were listed."));
        }
        self.require_clean("Rewriting the history")?;
        let picks = self.prepared(steps, &range)?;
        let old = self.head()?;
        let root = self.empty_tree()?;
        let base = range[0].parents.first().copied();
        let ids: Vec<Oid> = picks.iter().map(|(_, id)| *id).collect();
        // A file that one commit adds and a later one takes out of git is written again on the way.
        let mut trees = self.replayed(&ids, false)?;
        trees.extend(self.tried_out(base.unwrap_or(root), &trees)?);
        trees.extend(base.map(|base| (old, base)));
        self.require_untouched("Rewriting the history", &trees)?;
        let directory = self.git_dir.join(TODO);
        let todo: String = picks.iter().map(|(command, id)| format!("{command} {id}\n")).collect();
        std::fs::create_dir_all(&directory).and_then(|()| std::fs::write(directory.join("todo"), todo)).map_err(|error| failed(error.to_string()))?;
        let onto = base.map_or_else(|| "--root".to_owned(), |base| base.to_string());
        let command = GitCommand::new(REBASE.into_iter().map(str::to_owned).chain(["--interactive".to_owned(), onto])).env("GIT_SEQUENCE_EDITOR", "cp \"$RSCODE_REBASE_TODO\"").env("RSCODE_REBASE_TODO", directory.join("todo").to_string_lossy());
        self.run_stoppable(command, Some((self.head_branch(), old)))
    }

    fn empty_tree(&self) -> Result<Oid, GitError> {
        Oid::parse(&super::empty_tree(self)?).ok_or_else(|| failed("git gave no empty tree."))
    }

    /// The commits to pick for the steps, each with its command: the original one, or a new one with the message and the
    /// changes of those it joins. Nothing in the repository refers to a new one yet.
    fn prepared(&self, steps: &[Step], range: &[Commit]) -> Result<Vec<(&'static str, Oid)>, GitError> {
        struct Pick {
            command: &'static str,
            id: Oid,
            base: Option<Oid>,
            tree: Oid,
            /// The last commit of the branch that the tree is the same as.
            last: Option<Oid>,
            message: Option<String>,
        }
        let root = self.empty_tree()?;
        let parent = |id: Oid| range.iter().find(|commit| commit.id == id).and_then(|commit| commit.parents.first().copied());
        let mut picks: Vec<Pick> = Vec::new();
        for step in steps {
            let id = step.id;
            let own = |command, message| Pick { command, id, base: parent(id), tree: id, last: Some(id), message };
            match &step.action {
                StepAction::Drop => {}
                StepAction::Pick => picks.push(own("pick", None)),
                StepAction::Edit => picks.push(own("edit", None)),
                StepAction::Reword(text) => picks.push(own("pick", Some(text.clone()))),
                StepAction::Squash | StepAction::Fixup => {
                    let into = picks.last_mut().expect("checked by the caller");
                    let mut message = match into.message.take() {
                        Some(message) => message,
                        None => super::details(self, into.id)?.message,
                    };
                    if step.action == StepAction::Squash {
                        message = format!("{message}\n\n{}", super::details(self, id)?.message);
                    }
                    into.message = Some(message);
                    if into.last.is_some() && into.last == parent(id) {
                        (into.tree, into.last) = (id, Some(id));
                        continue;
                    }
                    let joined = self.merged_trees(parent(id).unwrap_or(root), into.tree, id).ok_or_else(|| failed("Joining commits that are not next to each other needs git 2.38 or newer."))?;
                    let (tree, true) = joined else {
                        return Err(failed(format!("Commit {} cannot be joined with {} without conflicts, as commits between them change the same lines. Nothing was changed.", id.short(), into.id.short())));
                    };
                    (into.tree, into.last) = (tree, None);
                }
            }
        }
        picks.into_iter().map(|pick| Ok((pick.command, match &pick.message {
            Some(message) => self.commit_like(pick.id, pick.tree, pick.base.as_slice(), message)?,
            None => pick.id,
        }))).collect()
    }

    /// A commit of `tree` with the author of `id` and another message, which no hook sees and no branch has.
    fn commit_like(&self, id: Oid, tree: Oid, parents: &[Oid], message: &str) -> Result<Oid, GitError> {
        let message = self.text(GitCommand::query(["stripspace"]).input(format!("{message}\n")))?;
        if message.is_empty() {
            return Err(failed("The commit message is empty."));
        }
        let author = self.query(["log", "-1", "--no-color", "--no-show-signature", "--encoding=UTF-8", "--date=raw", "--format=%an%x00%ae%x00%ad", &id.to_string()])?;
        let [name, email, date] = author.split('\0').collect::<Vec<_>>()[..] else { return Err(failed("git gave no author.")) };
        let mut arguments = ["-c", "i18n.commitEncoding=UTF-8", "commit-tree"].map(str::to_owned).to_vec();
        if self.query(["config", "--type=bool", "--get", "commit.gpgSign"]).is_ok_and(|signs| signs == "true") {
            arguments.push("-S".to_owned());
        }
        arguments.push(format!("{tree}^{{tree}}"));
        arguments.extend(parents.iter().flat_map(|parent| ["-p".to_owned(), parent.to_string()]));
        let command = GitCommand { quiet: true, ..GitCommand::new(arguments) }.input(format!("{message}\n"));
        let command = command.env("GIT_AUTHOR_NAME", name).env("GIT_AUTHOR_EMAIL", email).env("GIT_AUTHOR_DATE", format!("@{date}"));
        Oid::parse(&self.text(command)?).ok_or_else(|| failed("git gave no commit."))
    }

    /// The selected commit that all the others follow.
    fn oldest(&self, ids: &[Oid]) -> Result<Oid, GitError> {
        let arguments = ["merge-base".to_owned(), "--octopus".to_owned()].into_iter().chain(ids.iter().map(Oid::to_string));
        let base = self.query(arguments).ok().and_then(|id| Oid::parse(&id));
        base.filter(|base| ids.contains(base)).ok_or_else(|| failed("The selected commits are not in one line of history."))
    }

    pub fn edit_message(&self, id: Oid, message: &str) -> Result<Outcome, GitError> {
        if message.trim().is_empty() {
            return Err(failed("The commit message is empty."));
        }
        let old = self.head()?;
        if id != old {
            return self.rewrite(id, |commit| if commit.id == id { StepAction::Reword(message.to_owned()) } else { StepAction::Pick });
        }
        self.require_idle()?;
        self.require_unprotected(id)?;
        // The last commit needs no rebase, so uncommitted changes may stay, staged or not.
        let parents = commits(self, &[id])?.first().map(|commit| commit.parents.clone()).unwrap_or_default();
        let new = self.commit_like(id, id, &parents, message)?;
        self.judged(self.change(["update-ref", "-m", "commit (amend): message", "HEAD", &new.to_string(), &old.to_string()]), || self.head().is_ok_and(|head| head == new))?;
        Ok(Outcome::Done((new != old).then(|| UndoPoint { branch: self.head_branch(), old, new, reset: ResetMode::Soft })))
    }

    fn rewrite(&self, oldest: Oid, action: impl Fn(&Commit) -> StepAction) -> Result<Outcome, GitError> {
        let steps: Vec<Step> = self.rewritable(oldest)?.iter().map(|commit| Step { id: commit.id, action: action(commit) }).collect();
        self.rebase_steps(&steps)
    }

    pub fn drop_commits(&self, ids: &[Oid]) -> Result<Outcome, GitError> {
        self.rewrite(self.oldest(ids)?, |commit| if ids.contains(&commit.id) { StepAction::Drop } else { StepAction::Pick })
    }

    /// The commits a squash of `ids` joins, oldest first: several go into the oldest of them, one into its parent.
    pub fn squash_range(&self, ids: &[Oid]) -> Result<Vec<Commit>, GitError> {
        let oldest = self.oldest(ids)?;
        let target = match ids {
            [_] => commits(self, &[oldest])?.first().and_then(|commit| commit.parents.first().copied()).ok_or_else(|| failed("The commit has no parent to join."))?,
            _ => oldest,
        };
        Ok(self.rewritable(target)?.into_iter().filter(|commit| commit.id == target || ids.contains(&commit.id)).collect())
    }

    /// Joins the commits of `squash_range` with one message, the first one's without `message`.
    pub fn squash(&self, ids: &[Oid], message: Option<&str>) -> Result<Outcome, GitError> {
        let joined: Vec<Oid> = self.squash_range(ids)?.iter().map(|commit| commit.id).collect();
        let target = joined[0];
        let message = match message {
            Some(message) => message.to_owned(),
            None => super::details(self, target)?.message,
        };
        let mut steps = vec![Step { id: target, action: StepAction::Pick }];
        steps.extend(joined[1..].iter().map(|id| Step { id: *id, action: StepAction::Fixup }));
        steps[0].action = StepAction::Reword(message);
        steps.extend(self.rewritable(target)?.iter().filter(|commit| !joined.contains(&commit.id)).map(|commit| Step { id: commit.id, action: StepAction::Pick }));
        self.rebase_steps(&steps)
    }

    /// Takes the last commit back and leaves its changes staged.
    pub fn undo_commit(&self, id: Oid) -> Result<Outcome, GitError> {
        self.require_idle()?;
        let old = self.head()?;
        if id != old {
            return Err(failed("Only the last commit of the branch can be undone."));
        }
        self.require_unprotected(id)?;
        let parent = commits(self, &[id])?.first().and_then(|commit| commit.parents.first().copied()).ok_or_else(|| failed("The first commit of a repository cannot be undone."))?;
        self.change_to(parent, ["reset", "--soft", &parent.to_string()])?;
        Ok(Outcome::Done(Some(UndoPoint { branch: self.head_branch(), old, new: parent, reset: ResetMode::Soft })))
    }

    pub fn reset(&self, to: Oid, mode: ResetMode) -> Result<Outcome, GitError> {
        self.require_idle()?;
        let old = self.head()?;
        if mode == ResetMode::Hard {
            self.require_clean("A hard reset")?;
        }
        if matches!(mode, ResetMode::Mixed | ResetMode::Keep) {
            self.require_nothing_only_staged("The reset")?;
        }
        if matches!(mode, ResetMode::Hard | ResetMode::Keep) {
            self.require_untouched("The reset", &[(old, to)])?;
        }
        self.change_to(to, ["reset", mode.option(), &to.to_string()])?;
        Ok(Outcome::Done((old != to).then(|| UndoPoint { branch: self.head_branch(), old, new: to, reset: if mode == ResetMode::Hard { ResetMode::Keep } else { mode } })))
    }

    /// A hard reset that discards the uncommitted changes of `files`, or puts them into a stash first. Refused when
    /// other files have changes by now.
    pub fn reset_discarding(&self, to: Oid, files: &[String], stash: bool) -> Result<Outcome, GitError> {
        self.require_idle()?;
        let old = self.head()?;
        self.require_untouched("The reset", &[(old, to)])?;
        if self.uncommitted()? != files {
            return Err(failed("Other files have changed since the question, so nothing was reset. Try again."));
        }
        self.require_recoverable("The reset", files)?;
        if !stash {
            self.change_to(to, ["reset", "--hard", &to.to_string()])?;
            // git can also have ended before it wrote the files.
            self.require_clean("A hard reset")?;
            return Ok(Outcome::Done((old != to).then(|| UndoPoint { branch: self.head_branch(), old, new: to, reset: ResetMode::Keep })));
        }
        self.stash(&format!("Before the reset to {}", to.short()))?;
        // Refuses what did not get into the stash.
        self.reset(to, ResetMode::Hard).map_err(|error| failed(format!("The changes are in the stash, but the branch was not reset: {}", error.message)))
    }

    fn require_no_merges(&self, ids: &[Oid], action: &str) -> Result<(), GitError> {
        match commits(self, ids)?.iter().find(|commit| commit.parents.len() > 1) {
            Some(merge) => Err(failed(format!("{action} is not possible for the merge commit {}.", merge.id.short()))),
            None => Ok(()),
        }
    }

    /// `ids` newest first, as the log has them.
    pub fn cherry_pick(&self, ids: &[Oid]) -> Result<Outcome, GitError> {
        self.require_idle()?;
        self.require_no_merges(ids, "Cherry-Pick")?;
        let mut trees = self.replayed(&ids.iter().rev().copied().collect::<Vec<_>>(), false)?;
        trees.extend(self.tried_out(self.head()?, &trees)?);
        self.require_untouched("The cherry-pick", &trees)?;
        let command = ["cherry-pick".to_owned()].into_iter().chain(ids.iter().rev().map(Oid::to_string));
        self.run_stoppable(GitCommand::new(command), None)
    }

    /// `ids` newest first, which is the order to revert them in.
    pub fn revert(&self, ids: &[Oid]) -> Result<Outcome, GitError> {
        self.require_idle()?;
        self.require_no_merges(ids, "Revert")?;
        let mut trees = self.replayed(ids, true)?;
        trees.extend(self.tried_out(self.head()?, &trees)?);
        self.require_untouched("The revert", &trees)?;
        let command = ["revert", "--no-edit"].map(str::to_owned).into_iter().chain(ids.iter().map(Oid::to_string));
        self.run_stoppable(GitCommand::new(command), None)
    }

    /// The commits as one mailbox, oldest first.
    pub fn create_patch(&self, ids: &[Oid]) -> Result<Vec<u8>, GitError> {
        self.require_no_merges(ids, "Create Patch")?;
        let mut patch = Vec::new();
        for id in ids.iter().rev() {
            patch.extend(self.run(GitCommand::query(["format-patch", "--stdout", "--no-signature", "-1", &id.to_string()]))?);
        }
        Ok(patch)
    }

    /// Detaches HEAD at the commit. git refuses where a local change would be lost, as in every checkout here.
    /// `leaving` are the commits of a detached HEAD that the user agreed to leave behind, as in the next ones.
    pub fn check_out_commit(&self, id: Oid, leaving: &[Oid]) -> Result<(), GitError> {
        self.require_idle()?;
        self.require_kept(id, leaving)?;
        self.require_untouched("The checkout", &self.moved_to(id))?;
        self.change_to(id, ["checkout", "--no-overwrite-ignore", "--detach", &id.to_string(), "--"])
    }

    /// Checks a branch or tag out: a remote's branch as the local one that follows it, a tag as its commit. Gives the
    /// name of what is checked out.
    pub fn check_out(&self, name: &str, leaving: &[Oid]) -> Result<String, GitError> {
        self.require_idle()?;
        let refs = Refs::load(self)?;
        let reference = refs.get(name).ok_or_else(|| failed(format!("{} no longer exists.", short_name(name))))?;
        self.require_kept(reference.id, leaving)?;
        self.require_untouched("The checkout", &self.moved_to(reference.id))?;
        match reference.kind {
            RefKind::Local => self.change_branch(reference.short(), reference.id, ["checkout", "--no-overwrite-ignore", valid_name(reference.short())?, "--"])?,
            RefKind::Tag => self.check_out_commit(reference.id, leaving)?,
            RefKind::Remote => {
                let (_, branch) = split_remote(&refs.remotes, name).ok_or_else(|| failed("The branch's remote no longer exists."))?;
                let local = format!("refs/heads/{branch}");
                match refs.get(&local) {
                    Some(existing) if existing.upstream.as_deref() == Some(name) || existing.id == reference.id => {
                        self.require_kept(existing.id, leaving)?;
                        self.require_untouched("The checkout", &self.moved_to(existing.id))?;
                        self.change_branch(branch, existing.id, ["checkout", "--no-overwrite-ignore", valid_name(branch)?, "--"])?;
                    }
                    Some(_) => return Err(failed(format!("A local branch {branch} exists and does not follow {}.", reference.short()))),
                    None => {
                        self.require_free_name(branch, &refs)?;
                        self.change_branch(branch, reference.id, ["checkout", "--no-overwrite-ignore", "-b", valid_name(branch)?, "--track", name, "--"])?;
                    }
                }
                return Ok(branch.to_owned());
            }
        }
        Ok(reference.short().to_owned())
    }

    pub fn create_branch(&self, name: &str, start: Oid, check_out: bool, leaving: &[Oid]) -> Result<(), GitError> {
        let name = valid_name(name)?;
        self.require_free_name(name, &Refs::load(self)?)?;
        if check_out {
            self.require_idle()?;
            self.require_kept(start, leaving)?;
            self.require_untouched("The checkout", &self.moved_to(start))?;
        }
        let commit = start.to_string();
        match check_out {
            true => self.change_branch(name, start, ["checkout", "--no-overwrite-ignore", "--no-track", "-b", name, &commit, "--"]),
            false => self.change(["branch", "--no-track", "--", name, &commit]),
        }
    }

    pub fn create_tag(&self, name: &str, id: Oid, message: &str) -> Result<(), GitError> {
        let name = valid_name(name)?;
        match message.trim() {
            "" => self.change(["tag", "--", name, &id.to_string()]),
            message => self.run(GitCommand::new(["tag", "--annotate", "--cleanup=whitespace", "-F", "-", "--", name, &id.to_string()]).input(message)).map(drop),
        }
    }

    pub fn rename_branch(&self, name: &str, new: &str) -> Result<(), GitError> {
        self.require_idle()?;
        let (old, new) = (short_name(name), valid_name(new)?);
        if old.to_lowercase() != new.to_lowercase() {
            self.require_free_name(new, &Refs::load(self)?)?;
        }
        self.change(["branch", "-m", "--", old, new])
    }

    /// Merges `name`, a full name, into the current branch.
    pub fn merge(&self, name: &str) -> Result<Outcome, GitError> {
        self.require_idle()?;
        let old = self.head()?;
        let other = Refs::load(self)?.get(name).map(|reference| reference.id).ok_or_else(|| failed(format!("{} no longer exists.", short_name(name))))?;
        let tree = if self.is_ancestor(old, other) {
            other
        } else if self.is_ancestor(other, old) {
            old
        } else {
            self.merged_commits(old, other).ok_or_else(|| failed("Cannot check for files moved by the merge. This needs git merge-tree --write-tree (Git 2.38 or newer)."))?.0
        };
        self.require_untouched("The merge", &[(old, tree)])?;
        let command = ["-c", "merge.autoStash=false", "merge", "--no-overwrite-ignore", "--no-edit", "--commit", "--no-squash", name];
        let outcome = self.run_stoppable(GitCommand::new(command), Some((self.head_branch(), old)))?;
        match matches!(outcome, Outcome::Stopped(_)) || self.is_ancestor(other, self.head()?) {
            true => Ok(outcome),
            false => Err(failed(format!("Git ended without merging {}.", short_name(name)))),
        }
    }

    /// Why the current branch cannot move onto another: a rebase rewrites the commits the other does not have.
    fn require_rebasable(&self, branch: Oid, onto: Oid) -> Result<(), GitError> {
        self.require_idle()?;
        self.require_clean("A rebase")?;
        let merges = self.text(GitCommand::query(["rev-list", "--merges", "--stdin"]).input(format!("{branch}\n^{onto}\n")))?;
        if !merges.is_empty() {
            return Err(failed("The branch has merge commits of its own, which a rebase would flatten. Merge instead."));
        }
        let output = self.text(GitCommand::query(["rev-list", "--reverse", "--topo-order", "--stdin"]).input(format!("{branch}\n^{onto}\n")))?;
        let mut steps = self.replayed(&output.lines().filter_map(Oid::parse).collect::<Vec<_>>(), false)?;
        steps.extend(self.tried_out(onto, &steps)?);
        steps.extend(self.moved_to(branch));
        steps.push((branch, onto));
        self.require_untouched("The rebase", &steps)?;
        let protected = Refs::load(self)?.protected;
        let mut arguments = vec!["rev-list".to_owned(), "--stdin".to_owned(), "--count".to_owned()];
        let all = self.text(GitCommand::query(arguments.clone()).input(format!("{branch}\n^{onto}\n")))?;
        arguments.push("--".to_owned());
        let excluded: String = protected.iter().map(|name| format!("^{name}\n")).collect();
        let own = self.text(GitCommand::query(arguments).input(format!("{branch}\n^{onto}\n{excluded}")))?;
        match all == own {
            true => Ok(()),
            false => Err(failed("The rebase would rewrite commits that are in a protected branch.")),
        }
    }

    /// Moves the current branch onto `onto`, a full name.
    pub fn rebase_onto(&self, onto: &str) -> Result<Outcome, GitError> {
        let target = Refs::load(self)?.get(onto).map(|reference| reference.id).ok_or_else(|| failed(format!("{} no longer exists.", short_name(onto))))?;
        let old = self.head()?;
        self.require_rebasable(old, target)?;
        self.run_stoppable(GitCommand::new(REBASE.into_iter().chain([onto])), Some((self.head_branch(), old)))
    }

    /// Checks `name` out and moves it onto the branch that was current.
    pub fn check_out_and_rebase(&self, name: &str) -> Result<Outcome, GitError> {
        let refs = Refs::load(self)?;
        let current = refs.branch.clone().ok_or_else(|| failed("No branch is checked out to rebase onto."))?;
        let (Some(branch), Some(target)) = (refs.get(name), refs.head) else { return Err(failed(format!("{} no longer exists.", short_name(name)))) };
        self.require_rebasable(branch.id, target)?;
        self.check_out(name, &[])?;
        self.rebase_onto(&current)
    }

    /// Brings a local branch up to its upstream, without a merge or a rebase.
    pub fn update(&self, name: &str) -> Result<Update, GitError> {
        self.require_idle()?;
        let refs = Refs::load(self)?;
        let upstream = refs.get(name).and_then(|branch| branch.upstream.clone()).ok_or_else(|| failed(format!("{} follows no remote branch.", short_name(name))))?;
        let (remote, branch) = split_remote(&refs.remotes, &upstream).ok_or_else(|| failed(format!("{} follows no remote branch.", short_name(name))))?;
        if refs.branch.as_deref() != Some(name) {
            // git takes only a fast-forward here, and not into a branch of another worktree.
            return self.change(["fetch", "--", remote, &format!("refs/heads/{branch}:{name}")]).map(|()| Update::Done);
        }
        self.change(["fetch", "--", remote])?;
        let refs = Refs::load(self)?;
        let (Some(head), Some(target)) = (refs.head, refs.get(&upstream).map(|reference| reference.id)) else { return Err(failed(format!("{} no longer exists.", short_name(&upstream)))) };
        if self.is_ancestor(target, head) {
            return Ok(Update::Done);
        }
        if !self.is_ancestor(head, target) {
            return Ok(Update::Diverged { upstream });
        }
        self.require_untouched("The update", &[(head, target)])?;
        self.change_to(target, ["merge", "--no-overwrite-ignore", "--ff-only", &upstream]).map(|()| Update::Done)
    }

    pub fn fetch(&self) -> Result<(), GitError> {
        self.change(["fetch", "--all"])
    }

    /// A URL can contain credentials. Keep only a fingerprint and leave the query out of the Console.
    fn push_destination(&self, remote: &str) -> Result<[u8; 32], GitError> {
        let urls = self.run(GitCommand::query(["remote", "get-url", "--push", "--all", "--", remote]))?;
        Ok(Sha256::digest(urls).into())
    }

    pub(crate) fn push_target(&self, refs: &Refs, remote: String, branch: String) -> Result<PushTarget, GitError> {
        valid_name(&branch)?;
        if !refs.remotes.contains(&remote) {
            return Err(failed("The push remote no longer exists."));
        }
        let tracked = format!("refs/remotes/{remote}/{branch}");
        let protected = refs.protected.contains(&tracked) || matches!(branch.as_str(), "main" | "master");
        let known = refs.get(&tracked).map(|reference| reference.id);
        Ok(PushTarget { destination: self.push_destination(&remote)?, remote, branch, protected, known })
    }

    /// What a push of the branch up to `source` would do; nothing is sent.
    pub fn push_plan(&self, name: &str, source: Option<Oid>) -> Result<PushPlan, GitError> {
        let refs = Refs::load(self)?;
        let branch = refs.get(name).filter(|reference| reference.kind == RefKind::Local).ok_or_else(|| failed(format!("{} no longer exists.", short_name(name))))?;
        let source = source.unwrap_or(branch.id);
        if !self.is_ancestor(source, branch.id) {
            return Err(failed(format!("Commit {} is not in {}.", source.short(), branch.short())));
        }
        let followed = branch.upstream.as_deref().and_then(|upstream| split_remote(&refs.remotes, upstream));
        let (remote, target) = match followed {
            Some((remote, target)) => (remote.to_owned(), target.to_owned()),
            None => {
                let remote = refs.remotes.iter().find(|remote| *remote == "origin").or(refs.remotes.first()).ok_or_else(|| failed("The repository has no remote to push to."))?;
                (remote.clone(), branch.short().to_owned())
            }
        };
        let PushTarget { remote, branch: target, known, protected, destination } = self.push_target(&refs, remote, target)?;
        let base = known.map_or_else(|| vec!["--not".to_owned(), format!("--remotes={remote}")], |known| vec![format!("^{known}")]);
        let output = self.query(["rev-list".to_owned(), "--topo-order".to_owned(), source.to_string()].into_iter().chain(base))?;
        Ok(PushPlan {
            branch: name.to_owned(),
            source,
            commits: commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())?,
            diverged: known.is_some_and(|known| !self.is_ancestor(known, source)),
            protected,
            destination,
            set_upstream: followed.is_none() && source == branch.id,
            remote,
            target,
            known,
        })
    }

    /// Sends what the plan says. `force` replaces the remote branch only while it is as the plan knew it.
    pub fn push(&self, plan: &PushPlan, force: bool) -> Result<(), GitError> {
        if force && plan.known.is_none() {
            return Err(failed("There is no remote branch to overwrite."));
        }
        let target = PushTarget { remote: plan.remote.clone(), branch: plan.target.clone(), known: plan.known, protected: plan.protected, destination: plan.destination };
        self.send_push(&target, plan.source, plan.set_upstream.then(|| short_name(&plan.branch)), force, PushTags::None)
    }

    /// Both windows push the exact commit shown. A branch name could move even after the last check.
    pub(crate) fn send_push(&self, target: &PushTarget, source: Oid, track: Option<&str>, force: bool, tags: PushTags) -> Result<(), GitError> {
        let refs = Refs::load(self)?;
        let now = self.push_target(&refs, target.remote.clone(), target.branch.clone())?;
        if now.destination != target.destination {
            return Err(failed("The push destination changed. Review the remote and push again."));
        }
        if track.is_some_and(|local| refs.get(&format!("refs/heads/{local}")).is_none_or(|branch| branch.id != source)) {
            return Err(failed("The branch has moved since its commits were shown. Check them and push again."));
        }
        let destination = format!("refs/heads/{}", target.branch);
        let mut arguments = vec!["push".to_owned()];
        if force {
            if target.protected || now.protected {
                return Err(failed(format!("{}/{} is a protected branch, so it cannot be overwritten.", target.remote, target.branch)));
            }
            let expected = target.known.map(|oid| oid.to_string()).unwrap_or_default();
            arguments.push(format!("--force-with-lease={destination}:{expected}"));
        }
        match tags {
            PushTags::None => arguments.push("--no-follow-tags".to_owned()),
            PushTags::Following => arguments.extend(["--atomic", "--follow-tags"].map(str::to_owned)),
            PushTags::All => arguments.extend(["--atomic", "--tags"].map(str::to_owned)),
        }
        arguments.extend(["--".to_owned(), target.remote.clone(), format!("{source}:{destination}")]);
        let tracked = format!("refs/remotes/{}/{}", target.remote, target.branch);
        self.judged(self.change(arguments), || now.known != Some(source) && Refs::load(self).is_ok_and(|refs| refs.get(&tracked).is_some_and(|reference| reference.id == source)))?;
        // Pushing by OID cannot set the upstream. Only set it if the local branch still points at that commit.
        if let Some(local) = track {
            let current = self.query(["rev-parse", "--verify", "-q", &format!("refs/heads/{local}")]);
            if !current.is_ok_and(|id| id == source.to_string()) {
                return Err(failed("The push succeeded, but the local branch changed and its upstream was not set."));
            }
            self.change(["branch", &format!("--set-upstream-to={tracked}"), "--", local]).map_err(|error| failed(format!("The push succeeded, but its upstream could not be set: {error}")))?;
        }
        Ok(())
    }

    /// The commits that no other branch or tag has: they go with the branch.
    pub fn only_in(&self, name: &str) -> Result<Vec<Commit>, GitError> {
        // Each `--exclude` counts for the next `--glob` only. `--all` would also have the stash and HEAD.
        let others = ["refs/heads", "refs/remotes", "refs/tags"].into_iter().flat_map(|space| [format!("--exclude={name}"), format!("--glob={space}")]);
        let output = self.query(["rev-list", "--topo-order", name, "--not"].map(str::to_owned).into_iter().chain(others).chain(["--".to_owned()]))?;
        commits(self, &output.lines().filter_map(Oid::parse).collect::<Vec<_>>())
    }

    /// Deletes a local branch or a tag that is still at `id`. git refuses a branch that a worktree has checked out.
    pub fn delete(&self, name: &str, id: Oid) -> Result<(), GitError> {
        self.require_idle()?;
        let refs = Refs::load(self)?;
        let reference = refs.get(name).filter(|reference| reference.id == id).ok_or_else(|| failed(format!("{} has changed since.", short_name(name))))?;
        match reference.kind {
            RefKind::Local if refs.branch.as_deref() == Some(name) => Err(failed("The current branch cannot be deleted.")),
            RefKind::Local => self.change(["branch", "-D", "--", reference.short()]),
            RefKind::Tag => self.change(["tag", "-d", "--", reference.short()]),
            RefKind::Remote => {
                if refs.protected.iter().any(|protected| protected == name) {
                    return Err(failed(format!("{} is a protected branch, so it cannot be deleted.", reference.short())));
                }
                let (remote, branch) = split_remote(&refs.remotes, name).ok_or_else(|| failed("The branch's remote no longer exists."))?;
                let deleted = self.change(["push", &format!("--force-with-lease=refs/heads/{branch}:{id}"), "--", remote, &format!(":refs/heads/{branch}")]);
                self.judged(deleted, || Refs::load(self).is_ok_and(|refs| refs.get(name).is_none()))
            }
        }
    }

    /// Brings a deleted local branch back.
    pub fn restore_branch(&self, name: &str, id: Oid) -> Result<(), GitError> {
        self.change(["branch", "--no-track", "--", short_name(name), &id.to_string()])
    }

    pub fn worktrees(&self) -> Result<Vec<Worktree>, GitError> {
        let output = self.query(["worktree", "list", "--porcelain", "-z"])?;
        let mut worktrees: Vec<Worktree> = Vec::new();
        for field in output.split('\0') {
            let (key, value) = field.split_once(' ').unwrap_or((field, ""));
            if key == "worktree" {
                worktrees.push(Worktree { path: PathBuf::from(value), main: worktrees.is_empty(), ..Worktree::default() });
            }
            let Some(worktree) = worktrees.last_mut() else { continue };
            match key {
                "HEAD" => worktree.head = Oid::parse(value),
                "branch" => worktree.branch = Some(value.to_owned()),
                "bare" => worktree.bare = true,
                "locked" => worktree.locked = true,
                "prunable" => worktree.prunable = true,
                _ => {}
            }
        }
        Ok(worktrees)
    }

    /// A new worktree at `path` with the local branch `branch`, which is made from HEAD when it does not exist.
    pub fn add_worktree(&self, path: &Path, branch: &str) -> Result<(), GitError> {
        let branch = valid_name(branch)?;
        let folder = path.to_string_lossy();
        let refs = Refs::load(self)?;
        self.require_free_name(branch, &refs)?;
        let added = match refs.get(&format!("refs/heads/{branch}")) {
            Some(_) => self.change(["worktree", "add", "--", &folder, branch]),
            None => self.change(["worktree", "add", "-b", branch, "--", &folder, "HEAD"]),
        };
        // The hook runs last, after the files are there.
        self.judged(added, || path.join(".git").exists())
    }

    /// git refuses to remove one with changes or untracked files, but not with ignored ones.
    pub fn remove_worktree(&self, path: &Path, agreed: &Losses) -> Result<(), GitError> {
        let losses = self.worktree_losses(path)?;
        if losses.files.iter().any(|file| !agreed.files.contains(file)) || losses.commits.iter().any(|commit| !agreed.commits.contains(commit)) {
            return Err(failed(format!("Only this worktree has {}.", super::guards::lost(&losses))));
        }
        self.change(["worktree", "remove", "--", &path.to_string_lossy()])
    }
}

/// The first few names and how many more there are.
pub fn listed(names: &[String]) -> String {
    const SHOWN: usize = 5;
    let mut text = names.iter().take(SHOWN).map(String::as_str).collect::<Vec<_>>().join(", ");
    if names.len() > SHOWN {
        text.push_str(&format!(" and {} more", names.len() - SHOWN));
    }
    text
}
