use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use super::actions::*;
use super::guards::Losses;
use super::*;

/// A repository in a folder of the test's own, removed with it. Commits are a minute apart, so their order is known.
pub struct TestRepository {
    pub root: PathBuf,
    folder: PathBuf,
    clock: AtomicU64,
}

impl TestRepository {
    pub fn new(name: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let folder = std::env::temp_dir().join(format!("git-log {name} {}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&folder);
        let root = folder.join("work tree");
        std::fs::create_dir_all(&root).unwrap();
        let test = TestRepository { root, folder, clock: AtomicU64::new(1_700_000_000) };
        test.git(&["init", "-q", "-b", "main"]);
        for (key, value) in [("user.name", "Ann Author"), ("user.email", "ann@example.com"), ("commit.gpgsign", "false"), ("tag.gpgsign", "false"), ("core.autocrlf", "false")] {
            test.git(&["config", key, value]);
        }
        test
    }

    pub fn runner(&self) -> GitRunner {
        GitRunner::new("git", &self.root, Arc::default())
    }

    pub fn open(&self) -> Repository {
        Repository::open(self.runner()).unwrap()
    }

    pub fn git(&self, args: &[&str]) -> String {
        self.try_git(args).unwrap_or_else(|error| panic!("git {args:?}: {error}"))
    }

    pub fn try_git(&self, args: &[&str]) -> Result<String, GitError> {
        let date = format!("{} +0000", self.clock.load(Ordering::Relaxed));
        let repository = Repository { git: self.runner(), git_dir: PathBuf::new(), common_dir: PathBuf::new() };
        repository.text(GitCommand::new(args.iter().copied()).env("GIT_AUTHOR_DATE", date.clone()).env("GIT_COMMITTER_DATE", date))
    }

    pub fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    pub fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.root.join(path)).unwrap()
    }

    /// Writes the file and commits it.
    pub fn commit(&self, path: &str, text: &str, message: &str) -> Oid {
        self.write(path, text);
        self.git(&["add", "-A"]);
        self.commit_staged(message)
    }

    pub fn commit_staged(&self, message: &str) -> Oid {
        self.clock.fetch_add(60, Ordering::Relaxed);
        self.git(&["commit", "-q", "--allow-empty", "-m", message]);
        self.head()
    }

    pub fn head(&self) -> Oid {
        Oid::parse(&self.git(&["rev-parse", "HEAD"])).unwrap()
    }

    /// A bare repository beside this one, as the remote `origin`.
    pub fn add_remote(&self) -> PathBuf {
        let bare = self.folder.join("remote.git");
        self.git(&["init", "-q", "--bare", "-b", "main", &bare.to_string_lossy()]);
        self.git(&["remote", "add", "origin", &bare.to_string_lossy()]);
        bare
    }

    pub fn sibling(&self, name: &str) -> PathBuf {
        self.folder.join(name)
    }

    pub fn subjects(&self) -> Vec<String> {
        self.git(&["log", "--format=%s"]).lines().map(str::to_owned).collect()
    }
}

impl Drop for TestRepository {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

fn subjects(commits: &[Commit]) -> Vec<&str> {
    commits.iter().map(|commit| &*commit.subject).collect()
}

fn load(repository: &Repository, filter: Filter) -> Vec<String> {
    let refs = Refs::load(repository).unwrap();
    let commits = Query::new(&refs, filter).load(repository, 0, PAGE).unwrap();
    commits.iter().map(|commit| commit.subject.to_string()).collect()
}

pub fn undo_of(outcome: Outcome) -> UndoPoint {
    match outcome {
        Outcome::Done(Some(point)) => point,
        other => panic!("not undoable: {other:?}"),
    }
}

#[test]
fn an_empty_repository_has_no_log() {
    let test = TestRepository::new("empty");
    let repository = test.open();
    let refs = Refs::load(&repository).unwrap();
    assert_eq!((refs.branch.as_deref(), refs.head, refs.refs.len()), (Some("refs/heads/main"), None, 0));
    assert!(Query::new(&refs, Filter::default()).load(&repository, 0, PAGE).unwrap().is_empty());
    assert!(repository.head().is_err());
}

#[test]
fn references_have_their_kind_upstream_and_protection() {
    let test = TestRepository::new("refs");
    test.add_remote();
    let first = test.commit("a", "1", "first");
    test.git(&["push", "-q", "-u", "origin", "main"]);
    test.git(&["checkout", "-q", "-b", "ветка/с-именем"]);
    let second = test.commit("a", "2", "second");
    test.git(&["push", "-q", "-u", "origin", "HEAD"]);
    test.commit("a", "3", "third");
    test.git(&["tag", "-a", "v1", "-m", "one", &first.to_string()]);
    test.git(&["remote", "set-head", "origin", "main"]);
    let repository = test.open();
    let refs = Refs::load(&repository).unwrap();
    let seen: Vec<(&str, RefKind)> = refs.refs.iter().map(|reference| (reference.short(), reference.kind)).collect();
    assert_eq!(seen, [("main", RefKind::Local), ("ветка/с-именем", RefKind::Local), ("origin/main", RefKind::Remote), ("origin/ветка/с-именем", RefKind::Remote), ("v1", RefKind::Tag)]);
    assert_eq!(refs.get("refs/tags/v1").unwrap().id, first, "a tag object stands for its commit");
    assert_eq!(refs.get("refs/remotes/origin/ветка/с-именем").unwrap().id, second);
    assert_eq!(refs.get("refs/heads/main").unwrap().upstream.as_deref(), Some("refs/remotes/origin/main"));
    assert_eq!(refs.protected, ["refs/remotes/origin/main"]);
    assert_eq!(tracking(&repository).unwrap().into_iter().collect::<Vec<_>>(), [("refs/heads/ветка/с-именем".to_owned(), Tracking { outgoing: 1, ..Tracking::default() })]);
    assert_eq!(split_remote(&["a".into(), "a/b".into()], "refs/remotes/a/b/c"), Some(("a/b", "c")));
}

#[test]
fn pages_continue_the_first_one_while_the_branch_moves() {
    let test = TestRepository::new("pages");
    for index in 0..7 {
        test.commit("a", &index.to_string(), &format!("commit {index}"));
    }
    let repository = test.open();
    let query = Query::new(&Refs::load(&repository).unwrap(), Filter::default());
    let first = query.load(&repository, 0, 3).unwrap();
    test.commit("a", "new", "newer");
    let second = query.load(&repository, 3, 3).unwrap();
    let last = query.load(&repository, 6, 3).unwrap();
    assert_eq!([subjects(&first), subjects(&second), subjects(&last)].concat(), ["commit 6", "commit 5", "commit 4", "commit 3", "commit 2", "commit 1", "commit 0"]);
    assert!(Arc::ptr_eq(&first[0].author, &first[2].author), "a page shares its names");
}

/// A hook that leaves a program behind makes the runner give up after git is done; HEAD tells that it is.
#[cfg(unix)]
#[test]
fn an_action_counts_by_what_it_did() {
    use std::os::unix::fs::PermissionsExt;
    let (test, ids) = line("hooks");
    // Stands in for the runner's error: a git that does its work and is then killed by a signal, without an exit code.
    let program = test.sibling("killed git");
    std::fs::write(&program, "#!/bin/sh\ngit \"$@\" || exit $?\ncase \"$1\" in checkout|reset|commit|cherry-pick|push) kill -9 $$;; esac\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repository = Repository::open(GitRunner::new(program.to_string_lossy(), &test.root, Arc::default())).unwrap();
    repository.create_branch("side", ids[1], true, &[]).unwrap();
    assert_eq!(repository.cherry_pick(&[ids[3]]).unwrap(), Outcome::Done(None));
    undo_of(repository.edit_message(test.head(), "4").unwrap());
    undo_of(repository.reset(ids[0], ResetMode::Hard).unwrap());
    repository.check_out("refs/heads/main", &[]).unwrap();
    assert_eq!(test.subjects(), ["four", "three", "two", "one"]);
    test.add_remote();
    repository.push(&repository.push_plan("refs/heads/main", None).unwrap(), false).unwrap();
    // A real refusal keeps its exit code and stays a failure.
    test.write("four", "mine");
    assert!(repository.check_out_commit(ids[0], &[]).is_err());
}

#[test]
fn filters_narrow_the_log() {
    let test = TestRepository::new("filters");
    let first = test.commit("dir/one file", "1", "Fix (one) thing");
    test.git(&["config", "user.name", "Bob [x]"]);
    test.git(&["config", "user.email", "bob@example.com"]);
    test.commit("two", "1", "fix two");
    test.git(&["checkout", "-q", "-b", "side"]);
    test.commit("three", "1", "Add three");
    test.git(&["checkout", "-q", "main"]);
    let repository = test.open();
    let filter = Filter::default;
    assert_eq!(load(&repository, filter()), ["Add three", "fix two", "Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { text: "fix".into(), ..filter() }), ["fix two", "Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { text: "fix".into(), match_case: true, ..filter() }), ["fix two"]);
    assert_eq!(load(&repository, Filter { text: "(one)".into(), ..filter() }), ["Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { text: "^add|two$".into(), regex: true, ..filter() }), ["Add three", "fix two"]);
    assert_eq!(load(&repository, Filter { user: Some("bob [x]".into()), ..filter() }), ["Add three", "fix two"]);
    assert_eq!(load(&repository, Filter { user: Some("Bob [x]".into()), text: "^fix".into(), regex: true, ..filter() }), ["fix two"]);
    assert_eq!(load(&repository, Filter { revisions: Revisions::Refs(vec!["HEAD".into()]), ..filter() }), ["fix two", "Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { revisions: Revisions::Compare { base: "HEAD".into(), head: "refs/heads/side".into() }, ..filter() }), ["Add three"]);
    assert_eq!(load(&repository, Filter { paths: vec!["dir".into()], ..filter() }), ["Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { since: Some(1_700_000_120), ..filter() }), ["Add three", "fix two"]);
    assert_eq!(load(&repository, Filter { until: Some(1_700_000_060), ..filter() }), ["Fix (one) thing"]);
    assert_eq!(load(&repository, Filter { text: first.short(), ..filter() }), ["Fix (one) thing"], "a hash finds its commit");
    assert!(load(&repository, Filter { text: "--all".into(), ..filter() }).is_empty());
    let error = Query::new(&Refs::load(&repository).unwrap(), Filter { text: "(".into(), regex: true, ..filter() }).load(&repository, 0, PAGE);
    assert!(error.is_err(), "a broken expression is an error, not an empty log");
}

fn oid(number: u8) -> Oid {
    Oid::parse(&format!("{number:02x}").repeat(20)).unwrap()
}

#[test]
fn the_graph_gives_a_merge_a_lane_and_closes_it() {
    let mut graph = Graph::default();
    let upper = |from, to, color| Line { half: Half::Upper, from, to, color };
    let lower = |from, to, color| Line { half: Half::Lower, from, to, color };
    // 4 merges 3 into 2; both come from 1.
    let rows = [(4, vec![2, 3]), (3, vec![1]), (2, vec![1]), (1, vec![])].map(|(id, parents)| graph.row(oid(id), &parents.into_iter().map(oid).collect::<Vec<_>>()));
    assert_eq!((rows[0].column, &*rows[0].lines), (0, &[lower(0, 0, 0), lower(0, 1, 1)][..]));
    assert_eq!((rows[1].column, rows[1].color, rows[1].width), (1, 1, 2));
    assert_eq!(&*rows[1].lines, [upper(0, 0, 0), lower(0, 0, 0), upper(1, 1, 1), lower(1, 1, 1)]);
    assert_eq!((rows[2].column, rows[2].color), (0, 0));
    assert_eq!((rows[3].column, &*rows[3].lines), (0, &[upper(0, 0, 0), upper(1, 0, 1)][..]));
    assert!(graph.lanes.is_empty());
}

#[test]
fn a_graph_wider_than_its_limit_keeps_its_rows_small() {
    let mut graph = Graph::default();
    let rows: Vec<GraphRow> = (0..100).map(|index| graph.row(oid(index), &[oid(200)])).collect();
    assert!(rows.iter().all(|row| row.column < MAX_COLUMNS && row.width <= MAX_COLUMNS && row.lines.len() <= 2 * usize::from(MAX_COLUMNS)));
    let last = graph.row(oid(200), &[]);
    assert_eq!((last.column, graph.lanes.len()), (0, 0));
}

#[test]
fn several_commits_show_their_joint_changes() {
    let test = TestRepository::new("details");
    let first = test.commit("старый файл", "1\n2\n3\n4\n", "first");
    test.write("gone", "x");
    let second = test.commit("new", "x\ny\nz\n", "second");
    test.git(&["mv", "старый файл", "dir file"]);
    test.git(&["rm", "-q", "gone"]);
    let third = test.commit_staged("third\n\nThe body.");
    let repository = test.open();
    let files = |ids: &[Oid]| changed_files(&repository, ids).unwrap().iter().map(|file| (file.path().to_owned(), file.kind())).collect::<Vec<_>>();
    assert_eq!(files(&[first]), [("старый файл".to_owned(), ChangeKind::Added)], "the first commit against nothing");
    assert_eq!(files(&[third]), [("dir file".to_owned(), ChangeKind::Renamed), ("gone".to_owned(), ChangeKind::Deleted)]);
    assert_eq!(files(&[third, second, first]), [("dir file".to_owned(), ChangeKind::Added), ("new".to_owned(), ChangeKind::Added)]);
    let joint = changed_files(&repository, &[third, second]).unwrap();
    assert_eq!(joint[0].before, Some(("старый файл".to_owned(), second)));
    let details = details(&repository, third).unwrap();
    assert_eq!((details.message.as_str(), details.author.as_str(), details.parents), ("third\n\nThe body.", "Ann Author", vec![second]));
    assert_eq!(containing(&repository, first).unwrap(), ["refs/heads/main"]);
}

/// Four commits that touch files of their own.
pub fn line(name: &str) -> (TestRepository, Vec<Oid>) {
    let test = TestRepository::new(name);
    let ids = ["one", "two", "three", "four"].map(|file| test.commit(file, file, file)).to_vec();
    (test, ids)
}

#[test]
fn the_history_is_rewritten_and_taken_back() {
    let (test, ids) = line("rewrite");
    let repository = test.open();
    let tip = test.head();

    let point = undo_of(repository.edit_message(ids[1], "# two again\n\nwith 'quotes' and \"$HOME\"").unwrap());
    assert_eq!(test.git(&["log", "-1", "--skip=2", "--format=%B"]), "# two again\n\nwith 'quotes' and \"$HOME\"");
    assert_eq!((point.old, point.branch.as_deref()), (tip, Some("refs/heads/main")));
    repository.undo(&point).unwrap();
    assert_eq!(test.head(), tip);
    assert!(repository.undo(&point).is_err(), "only while the branch is as the rewrite left it");

    let point = undo_of(repository.drop_commits(&[ids[2], ids[1]]).unwrap());
    assert_eq!(test.subjects(), ["four", "one"]);
    assert!(!test.root.join("two").exists());
    repository.undo(&point).unwrap();

    // Not next to each other: the later one moves down to the first.
    let point = undo_of(repository.squash(&[ids[3], ids[1]], Some("joined")).unwrap());
    assert_eq!(test.subjects(), ["three", "joined", "one"]);
    repository.undo(&point).unwrap();

    let point = undo_of(repository.squash(&[ids[1]], None).unwrap());
    assert_eq!(test.subjects(), ["four", "three", "one"], "one commit joins its parent, here the first commit");
    assert_eq!(test.read("two"), "two");
    repository.undo(&point).unwrap();

    let step = |index: usize, action: StepAction| Step { id: ids[index], action };
    let steps = [step(0, StepAction::Pick), step(2, StepAction::Pick), step(1, StepAction::Squash), step(3, StepAction::Reword("4".into()))];
    undo_of(repository.rebase_steps(&steps).unwrap());
    assert_eq!(test.git(&["log", "--format=%B%x00"]).replace('\n', ""), "4\0threetwo\0one\0");
    assert!(repository.rebase_steps(&steps).is_err(), "those commits are no longer in the branch");
    assert!(!repository.git_dir.join("rscode-rewrite").exists());
}

#[test]
fn a_rewrite_refuses_what_it_would_lose_or_break() {
    let (test, ids) = line("refusals");
    let repository = test.open();
    let tip = test.head();
    let message = |result: Result<Outcome, GitError>| result.unwrap_err().message;
    test.write("four", "changed");
    for result in [repository.drop_commits(&[ids[2]]), repository.squash(&[ids[3]], None), repository.edit_message(ids[1], "x"), repository.reset(ids[0], ResetMode::Hard)] {
        assert!(message(result).contains("four"), "the uncommitted file is named");
    }
    assert_eq!(test.read("four"), "changed");
    // The tip's message can change beside uncommitted changes, which stay out of the commit.
    test.git(&["add", "four"]);
    let point = undo_of(repository.edit_message(ids[3], "4").unwrap());
    assert_eq!((test.subjects()[0].as_str(), test.git(&["show", "HEAD:four"]).as_str()), ("4", "four"));
    assert_eq!(repository.uncommitted().unwrap(), ["four"]);
    repository.undo(&point).unwrap();
    assert_eq!(test.head(), tip);
    test.git(&["reset", "-q", "--hard"]);

    assert!(message(repository.edit_message(ids[1], "  ")).contains("empty"));
    assert!(message(repository.drop_commits(&ids)).contains("every commit"));
    assert!(message(repository.undo_commit(ids[1])).contains("last commit"));

    test.git(&["checkout", "-q", "-b", "side", &ids[2].to_string()]);
    let side = test.commit("side", "side", "side");
    test.git(&["checkout", "-q", "main"]);
    assert!(message(repository.drop_commits(&[side])).contains("not in the current branch"));
    assert!(message(repository.drop_commits(&[side, ids[3]])).contains("one line"));
    test.git(&["merge", "-q", "--no-edit", "side"]);
    assert!(message(repository.drop_commits(&[ids[1]])).contains("merge commit"));
}

#[test]
fn commits_of_a_protected_branch_are_not_rewritten() {
    let (test, ids) = line("protected");
    test.add_remote();
    test.git(&["push", "-q", "-u", "origin", &format!("{}:refs/heads/main", ids[2])]);
    test.git(&["push", "-q", "origin", "HEAD:refs/heads/feature"]);
    let repository = test.open();
    for result in [repository.drop_commits(&[ids[2]]), repository.edit_message(ids[1], "x"), repository.squash(&[ids[3]], None)] {
        assert!(result.unwrap_err().message.contains("protected branch origin/main"));
    }
    assert_eq!(test.head(), ids[3]);
    assert_eq!(repository.pushed_to(ids[3]).unwrap(), ["origin/feature"]);
    undo_of(repository.edit_message(ids[3], "only in a feature branch").unwrap());
    // After the undo of the commit the tip is protected.
    undo_of(repository.undo_commit(test.head()).unwrap());
    assert_eq!(test.git(&["diff", "--cached", "--name-only"]), "four");
    assert!(repository.undo_commit(ids[2]).unwrap_err().message.contains("protected"));
}

#[test]
fn a_hard_reset_keeps_untracked_files() {
    let (test, ids) = line("reset");
    let repository = test.open();
    let point = undo_of(repository.reset(ids[1], ResetMode::Hard).unwrap());
    assert!(!test.root.join("four").exists());
    test.write("four", "mine");
    assert!(repository.reset(ids[3], ResetMode::Hard).unwrap_err().message.contains("four"));
    assert_eq!(test.read("four"), "mine");
    assert!(repository.undo(&point).is_err(), "the undo does not overwrite it either");
    std::fs::remove_file(test.root.join("four")).unwrap();
    repository.undo(&point).unwrap();
    assert_eq!(test.read("four"), "four");
    let point = undo_of(repository.reset(ids[2], ResetMode::Soft).unwrap());
    assert_eq!(test.git(&["diff", "--cached", "--name-only"]), "four");
    repository.undo(&point).unwrap();
    assert_eq!(test.git(&["status", "--porcelain"]), "");
    let point = undo_of(repository.reset(ids[2], ResetMode::Mixed).unwrap());
    assert_eq!(test.git(&["status", "--porcelain"]), "?? four");
    repository.undo(&point).unwrap();
    assert_eq!(test.git(&["status", "--porcelain"]), "", "the index goes back too");
    let place = Place { branch: Some("refs/heads/main".into()), head: Some(ids[3]) };
    repository.require_place(&place).unwrap();
    test.git(&["checkout", "-q", "-b", "other"]);
    assert!(repository.require_place(&place).is_err());
}

/// `main` and `side` change the same line.
pub fn conflicting(name: &str) -> (TestRepository, Oid, Oid) {
    let test = TestRepository::new(name);
    test.commit("file", "base\n", "base");
    test.git(&["checkout", "-q", "-b", "side"]);
    let side = test.commit("file", "side\n", "side");
    test.git(&["checkout", "-q", "main"]);
    let main = test.commit("file", "main\n", "main");
    (test, main, side)
}

/// Goes on once the user has agreed to what is lost.
fn agreed(repository: &Repository, operation: Operation, how: Continuation) -> Result<Outcome, GitError> {
    repository.proceed_losing(operation, how, &repository.losses(operation, how)?)
}

#[test]
fn a_stopped_operation_continues_skips_and_aborts() {
    let (test, main, side) = conflicting("stopped");
    let repository = test.open();
    let stopped = |operation: Operation| Outcome::Stopped(Stopped { operation, conflicts: vec!["file".into()] });
    assert_eq!(repository.stopped().unwrap(), None);

    assert_eq!(repository.cherry_pick(&[side]).unwrap(), stopped(Operation::CherryPick));
    assert!(repository.revert(&[main]).unwrap_err().message.contains("in progress"));
    assert_eq!(agreed(&repository, Operation::CherryPick, Continuation::Abort).unwrap(), Outcome::Done(None));
    assert_eq!(repository.cherry_pick(&[side]).unwrap(), stopped(Operation::CherryPick));
    assert_eq!(agreed(&repository, Operation::CherryPick, Continuation::Skip).unwrap(), Outcome::Done(None));
    assert_eq!((test.head(), test.read("file").as_str()), (main, "main\n"));

    assert_eq!(repository.merge("refs/heads/side").unwrap(), stopped(Operation::Merge));
    assert_eq!(repository.proceed(Operation::Merge, Continuation::Continue).unwrap(), stopped(Operation::Merge), "the conflict is still there");
    test.write("file", "both\n");
    test.git(&["add", "file"]);
    assert_eq!(repository.stopped().unwrap().unwrap().conflicts, Vec::<String>::new());
    assert_eq!(repository.proceed(Operation::Merge, Continuation::Continue).unwrap(), Outcome::Done(None));
    assert_eq!(repository.query(["rev-list", "--parents", "-1", "HEAD"]).unwrap().split(' ').count(), 3);
    test.git(&["reset", "-q", "--hard", &main.to_string()]);

    assert_eq!(repository.rebase_onto("refs/heads/side").unwrap(), stopped(Operation::Rebase));
    test.write("file", "both\n");
    test.git(&["add", "file"]);
    let point = undo_of(repository.proceed(Operation::Rebase, Continuation::Continue).unwrap());
    assert_eq!((point.old, point.branch.as_deref()), (main, Some("refs/heads/main")));
    assert_eq!(test.subjects(), ["main", "side", "base"]);
    repository.undo(&point).unwrap();
    assert_eq!(test.head(), main);
}

#[test]
fn a_message_survives_a_rewrite_that_stopped() {
    let test = TestRepository::new("message");
    test.commit("file", "1\n", "one");
    let two = test.commit("file", "2\n", "two");
    let three = test.commit("file", "3\n", "three");
    let repository = test.open();
    let steps = [Step { id: three, action: StepAction::Reword("third".into()) }, Step { id: two, action: StepAction::Drop }];
    let Outcome::Stopped(stopped) = repository.rebase_steps(&steps).unwrap() else { panic!("three needs two") };
    assert_eq!(stopped.conflicts, ["file"]);
    test.write("file", "3\n");
    test.git(&["add", "file"]);
    // A new `Repository`, as after a restart.
    let point = undo_of(test.open().proceed(Operation::Rebase, Continuation::Continue).unwrap());
    assert_eq!((test.subjects(), point.old), (vec!["third".to_owned(), "one".to_owned()], three));

    let Outcome::Stopped(stopped) = repository.rebase_steps(&[Step { id: test.head(), action: StepAction::Edit }]).unwrap() else { panic!("an edit stops") };
    assert!(stopped.conflicts.is_empty());
    agreed(&repository, Operation::Rebase, Continuation::Abort).unwrap();
    assert_eq!(repository.stopped().unwrap(), None);
}

#[test]
fn commits_are_picked_and_reverted_in_order() {
    let (test, ids) = line("pick");
    let repository = test.open();
    assert_eq!(repository.revert(&[ids[3], ids[2]]).unwrap(), Outcome::Done(None));
    assert_eq!(test.subjects()[..2], ["Revert \"three\"", "Revert \"four\""]);
    test.git(&["checkout", "-q", "-b", "other", &ids[0].to_string()]);
    assert_eq!(repository.cherry_pick(&[ids[3], ids[2]]).unwrap(), Outcome::Done(None));
    assert_eq!(test.subjects(), ["four", "three", "one"]);
    let patch = String::from_utf8(repository.create_patch(&[ids[2], ids[1]]).unwrap()).unwrap();
    let (two, three) = (patch.find("Subject: [PATCH] two").unwrap(), patch.find("Subject: [PATCH] three").unwrap());
    assert!(two < three, "a patch applies from its top");
}

#[test]
fn branches_are_made_checked_out_renamed_and_deleted() {
    let (test, ids) = line("branches");
    let repository = test.open();
    for name in ["", "-d", "a b", "a..b", "a/.b", "a.lock/b", "@", "HEAD", "x~1"] {
        assert!(repository.create_branch(name, ids[0], false, &[]).is_err(), "{name}");
    }
    repository.create_branch("функция/один", ids[1], false, &[]).unwrap();
    assert_eq!(repository.check_out("refs/heads/функция/один", &[]).unwrap(), "функция/один");
    assert_eq!(test.head(), ids[1]);
    let extra = test.commit("extra", "x", "extra");
    test.git(&["checkout", "-q", "main"]);
    repository.rename_branch("refs/heads/функция/один", "renamed").unwrap();
    assert_eq!(subjects(&repository.only_in("refs/heads/renamed").unwrap()), ["extra"]);
    assert!(repository.delete("refs/heads/main", ids[3]).unwrap_err().message.contains("current branch"));
    assert!(repository.delete("refs/heads/renamed", ids[0]).is_err(), "it is not where the dialog said");
    repository.delete("refs/heads/renamed", extra).unwrap();
    repository.restore_branch("refs/heads/renamed", extra).unwrap();
    assert_eq!(Refs::load(&repository).unwrap().get("refs/heads/renamed").unwrap().id, extra);

    repository.create_tag("v1", ids[0], "").unwrap();
    repository.create_tag("v2", ids[0], "with\na message").unwrap();
    assert_eq!(test.git(&["cat-file", "-t", "v1"]) + &test.git(&["cat-file", "-t", "v2"]), "committag");
    repository.check_out("refs/tags/v2", &[]).unwrap();
    assert_eq!(Refs::load(&repository).unwrap().branch, None);
    repository.check_out("refs/heads/main", &[]).unwrap();

    let point = undo_of(repository.check_out_and_rebase("refs/heads/renamed").unwrap());
    assert_eq!((test.subjects(), point.old), (["extra", "four", "three", "two", "one"].map(str::to_owned).to_vec(), extra));
}

#[test]
fn a_checkout_does_not_overwrite_local_changes() {
    let (test, main, _) = conflicting("checkout");
    let repository = test.open();
    test.write("file", "mine\n");
    assert!(repository.check_out("refs/heads/side", &[]).is_err());
    assert!(repository.check_out_commit(Oid::parse(&test.git(&["rev-parse", "main~1"])).unwrap(), &[]).is_err());
    assert_eq!((test.read("file").as_str(), test.head()), ("mine\n", main));
}

#[test]
fn a_push_shows_its_target_and_forces_only_with_a_lease() {
    let (test, ids) = line("push");
    let bare = test.add_remote();
    test.git(&["checkout", "-q", "-b", "feature/x"]);
    let repository = test.open();
    let remote = |name: &str| test.git(&["--git-dir", &bare.to_string_lossy(), "rev-parse", name]);

    let plan = repository.push_plan("refs/heads/feature/x", Some(ids[1])).unwrap();
    assert_eq!((plan.remote.as_str(), plan.target.as_str(), subjects(&plan.commits), plan.set_upstream), ("origin", "feature/x", vec!["two", "one"], false));
    repository.push(&plan, false).unwrap();
    assert_eq!(remote("feature/x"), ids[1].to_string(), "only up to the chosen commit");
    let plan = repository.push_plan("refs/heads/feature/x", None).unwrap();
    assert_eq!((subjects(&plan.commits), plan.set_upstream, plan.diverged), (vec!["four", "three"], true, false));
    repository.push(&plan, false).unwrap();
    assert_eq!(Refs::load(&repository).unwrap().get("refs/heads/feature/x").unwrap().upstream.as_deref(), Some("refs/remotes/origin/feature/x"));

    undo_of(repository.edit_message(ids[3], "4").unwrap());
    let plan = repository.push_plan("refs/heads/feature/x", None).unwrap();
    assert!(plan.diverged && repository.push(&plan, false).is_err());
    let stale = PushPlan { known: Some(ids[0]), ..plan.clone() };
    assert!(repository.push(&stale, true).is_err(), "someone else pushed meanwhile");
    assert!(repository.push(&PushPlan { protected: true, ..plan.clone() }, true).is_err());
    repository.push(&plan, true).unwrap();
    assert_eq!(remote("feature/x"), test.head().to_string());

    let reference = Refs::load(&repository).unwrap().get("refs/remotes/origin/feature/x").unwrap().clone();
    repository.delete(&reference.name, reference.id).unwrap();
    assert!(test.try_git(&["--git-dir", &bare.to_string_lossy(), "rev-parse", "--verify", "-q", "refs/heads/feature/x"]).is_err());
}

#[test]
fn a_push_from_the_log_omits_tags_even_when_git_would_follow_them() {
    let (test, ids) = line("push tags");
    let bare = test.add_remote();
    test.git(&["config", "push.followTags", "true"]);
    test.git(&["tag", "-a", "v1", "-m", "release"]);
    let repository = test.open();
    let plan = repository.push_plan("refs/heads/main", None).unwrap();
    repository.push(&plan, false).unwrap();
    assert_eq!(test.git(&["--git-dir", &bare.to_string_lossy(), "rev-parse", "main"]), ids[3].to_string());
    assert!(test.git(&["--git-dir", &bare.to_string_lossy(), "tag"]).is_empty());
}

#[test]
fn a_push_from_the_log_rechecks_the_remote_before_forcing() {
    let (test, ids) = line("push default");
    let bare = test.add_remote();
    test.git(&["checkout", "-q", "-b", "release/v1"]);
    test.git(&["push", "-q", "-u", "origin", "release/v1"]);
    test.git(&["reset", "-q", "--hard", &ids[2].to_string()]);
    let repository = test.open();
    let plan = repository.push_plan("refs/heads/release/v1", None).unwrap();
    assert!(plan.diverged && !plan.protected);
    test.git(&["remote", "set-head", "origin", "release/v1"]);
    assert!(repository.push(&plan, true).is_err());
    assert_eq!(test.git(&["--git-dir", &bare.to_string_lossy(), "rev-parse", "release/v1"]), ids[3].to_string());
}

#[test]
fn a_branch_is_brought_up_to_its_upstream() {
    let (test, ids) = line("update");
    test.add_remote();
    test.git(&["push", "-q", "-u", "origin", "main"]);
    test.git(&["reset", "-q", "--hard", &ids[1].to_string()]);
    let repository = test.open();
    assert_eq!(repository.update("refs/heads/main").unwrap(), Update::Done);
    assert_eq!(test.head(), ids[3]);
    test.git(&["reset", "-q", "--hard", &ids[1].to_string()]);
    test.git(&["checkout", "-q", "-b", "other"]);
    assert_eq!(repository.update("refs/heads/main").unwrap(), Update::Done, "one that is not checked out");
    assert_eq!(test.git(&["rev-parse", "main"]), ids[3].to_string());
    assert!(repository.update("refs/heads/other").is_err());
    test.git(&["checkout", "-q", "-B", "main", &ids[1].to_string()]);
    test.git(&["branch", "-q", "-u", "origin/main"]);
    let own = test.commit("own", "x", "own");
    assert_eq!(repository.update("refs/heads/main").unwrap(), Update::Diverged { upstream: "refs/remotes/origin/main".into() });
    assert_eq!(test.head(), own);
    undo_of(repository.rebase_onto("refs/remotes/origin/main").unwrap());
    // main~1 is in origin/main now: moving it elsewhere would rewrite it.
    test.git(&["branch", "base", &ids[0].to_string()]);
    test.git(&["checkout", "-q", "base"]);
    test.commit("base", "x", "base");
    test.git(&["checkout", "-q", "main"]);
    assert!(repository.rebase_onto("refs/heads/base").unwrap_err().message.contains("protected"));
}

#[test]
fn worktrees_are_listed_added_and_removed() {
    let (test, _) = line("worktrees");
    let repository = test.open();
    let path = test.sibling("second tree");
    repository.add_worktree(&path, "second").unwrap();
    let trees = repository.worktrees().unwrap();
    assert_eq!(trees.iter().map(|tree| (tree.main, tree.branch.as_deref())).collect::<Vec<_>>(), [(true, Some("refs/heads/main")), (false, Some("refs/heads/second"))]);
    assert!(trees[1].path.ends_with("second tree"));
    std::fs::write(path.join("note"), "x").unwrap();
    assert!(repository.remove_worktree(&path, &Losses::default()).is_err(), "it has an untracked file");
    assert!(path.join("note").exists());
    // A rewrite in a linked worktree keeps its messages in that worktree's git directory.
    let linked = Repository::open(GitRunner::new("git", &path, Arc::default())).unwrap();
    assert_ne!(linked.git_dir, linked.common_dir);
    let parent = Oid::parse(&linked.query(["rev-parse", "HEAD~1"]).unwrap()).unwrap();
    undo_of(linked.edit_message(parent, "in the second tree").unwrap());
    assert_eq!(linked.query(["log", "-1", "--skip=1", "--format=%s"]).unwrap(), "in the second tree");
    std::fs::remove_file(path.join("note")).unwrap();
    repository.remove_worktree(&path, &Losses::default()).unwrap();
    assert_eq!(repository.worktrees().unwrap().len(), 1);
}

/// `.env` is ignored and only on this disk; another branch has one under version control.
#[test]
fn ignored_local_files_are_never_overwritten() {
    let test = TestRepository::new("ignored");
    test.commit(".gitignore", ".env\nlocal\n", "ignore");
    let base = test.commit("file", "1", "base");
    test.git(&["checkout", "-q", "-b", "side"]);
    test.write(".env", "theirs");
    test.write("local/nested", "theirs");
    test.git(&["add", "-f", ".env", "local/nested"]);
    let side = test.commit_staged("with .env");
    test.add_remote();
    test.git(&["push", "-q", "origin", "side:refs/heads/work"]);
    test.git(&["checkout", "-q", "-b", "work", &base.to_string()]);
    test.git(&["branch", "-q", "-u", "origin/work"]);
    test.write(".env", "SECRET=mine");
    // A file where the other branch has a folder.
    test.write("local", "mine");
    let repository = test.open();
    let refused: [(&str, Result<(), GitError>); 11] = [
        ("checkout", repository.check_out("refs/heads/side", &[]).map(drop)),
        ("revision", repository.check_out_commit(side, &[])),
        ("branch", repository.create_branch("new", side, true, &[])),
        ("merge", repository.merge("refs/heads/side").map(drop)),
        ("update", repository.update("refs/heads/work").map(drop)),
        ("hard", repository.reset(side, ResetMode::Hard).map(drop)),
        ("keep", repository.reset(side, ResetMode::Keep).map(drop)),
        ("pick", repository.cherry_pick(&[side]).map(drop)),
        ("rebase", repository.rebase_onto("refs/heads/side").map(drop)),
        ("checkout and rebase", repository.check_out_and_rebase("refs/heads/side").map(drop)),
        ("undo", repository.undo(&UndoPoint { branch: Some("refs/heads/work".into()), old: side, new: base, reset: ResetMode::Keep })),
    ];
    for (action, result) in refused {
        let message = result.expect_err(action).message;
        assert!(message.contains(".env") && message.contains("local"), "{action}: {message}");
        assert_eq!((test.read(".env").as_str(), test.read("local").as_str(), test.head()), ("SECRET=mine", "mine", base), "{action}");
    }
}

/// The branch once had `.env` and then took it out of git: a replay would write the old one again.
#[test]
fn a_replay_does_not_bring_an_old_ignored_file_back() {
    let test = TestRepository::new("replay");
    let first = test.commit("file", "1", "first");
    let added = test.commit(".env", "old", "add .env");
    test.git(&["rm", "-q", "--cached", ".env"]);
    test.write(".gitignore", ".env\n");
    test.git(&["add", ".gitignore"]);
    let removed = test.commit_staged("untrack .env");
    test.write(".env", "SECRET=mine");
    let tip = test.head();
    let repository = test.open();
    for result in [repository.edit_message(added, "x"), repository.edit_message(first, "x"), repository.revert(&[removed]), repository.squash(&[added], None)] {
        assert!(result.unwrap_err().message.contains(".env"));
        assert_eq!((test.read(".env").as_str(), test.head()), ("SECRET=mine", tip));
    }
}

/// The runner reports a hook's program that outlives git as an error, although the checkout is done.
#[cfg(unix)]
#[test]
fn a_hook_that_leaves_a_program_behind_does_not_fail_a_checkout() {
    use std::os::unix::fs::PermissionsExt;
    let (test, ids) = line("hook");
    let hook = test.root.join(".git/hooks/post-checkout");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\nsleep 4 &\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repository = test.open();
    assert_eq!(repository.git.run(&GitCommand::new(["checkout", "-q", "--detach", "--"])).unwrap_err().code, None);
    repository.check_out_commit(ids[1], &[]).unwrap();
    repository.create_branch("side", ids[2], true, &[]).unwrap();
    assert_eq!(test.head(), ids[2]);
}

#[test]
fn a_hard_reset_discards_or_stashes_exactly_what_was_named() {
    let (test, ids) = line("discard");
    let repository = test.open();
    test.write("one", "mine");
    test.write("note", "untracked");
    let files = repository.uncommitted().unwrap();
    assert_eq!(files, ["one"]);
    test.write("two", "also mine");
    assert!(repository.reset_discarding(ids[2], &files, false).unwrap_err().message.contains("Other files"));
    assert_eq!((test.head(), test.read("one").as_str()), (ids[3], "mine"));
    test.git(&["checkout", "--", "two"]);

    let point = undo_of(repository.reset_discarding(ids[2], &files, true).unwrap());
    assert_eq!((test.head(), test.read("one").as_str(), test.read("note").as_str()), (ids[2], "one", "untracked"));
    assert!(test.git(&["stash", "list"]).contains("Before the reset to"));
    repository.undo(&point).unwrap();
    test.git(&["stash", "pop", "-q"]);
    assert_eq!(test.read("one"), "mine");

    undo_of(repository.reset_discarding(ids[2], &files, false).unwrap());
    assert_eq!((test.read("one").as_str(), test.read("note").as_str()), ("one", "untracked"));
    // A file outside version control is still in the way, whatever was agreed to.
    test.write("one", "mine");
    test.write("four", "untracked");
    for stash in [true, false] {
        assert!(repository.reset_discarding(ids[3], &files, stash).unwrap_err().message.contains("four"));
        assert_eq!((test.read("one").as_str(), test.read("four").as_str(), test.git(&["stash", "list"]).as_str()), ("mine", "untracked", ""));
    }
}
