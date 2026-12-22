//! On real repositories in a folder of each test's own, with no configuration but their own.

use std::path::Path;

use super::changelists::DEFAULT_CHANGELIST;
use super::*;

mod working;

struct Repo {
    folder: PathBuf,
    repository: Repository,
}

impl Repo {
    fn empty(name: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("git-commit-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(folder.join("work")).unwrap();
        let folder = folder.canonicalize().unwrap();
        let mut repository = Repository::new(GitRunner::new("git", folder.join("work"), Arc::default()));
        repository.env = [("GIT_CONFIG_GLOBAL", "/dev/null"), ("GIT_CONFIG_NOSYSTEM", "1")].map(|(name, value)| (name.to_owned(), value.to_owned())).to_vec();
        let repo = Repo { folder, repository };
        repo.git(&["init", "-q", "-b", "main"]);
        for (name, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false"), ("gc.auto", "0"), ("maintenance.auto", "false")] {
            repo.git(&["config", name, value]);
        }
        repo
    }

    /// With `files` committed.
    fn with(name: &str, files: &[(&str, &str)]) -> Self {
        let repo = Self::empty(name);
        for (path, content) in files {
            repo.write(path, content);
        }
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "first"]);
        repo
    }

    fn git(&self, arguments: &[&str]) -> String {
        self.repository.text(&GitCommand::new(arguments.iter().copied())).unwrap()
    }

    fn path(&self, path: &str) -> PathBuf {
        self.repository.root().join(path)
    }

    fn write(&self, path: &str, content: impl AsRef<[u8]>) {
        let path = self.path(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.path(path)).unwrap()
    }

    fn status(&self) -> Status {
        self.repository.status(false).unwrap()
    }

    fn change(&self, path: &str) -> Change {
        self.status().changes.into_iter().find(|change| change.path == RepoPath::new(path)).unwrap_or_else(|| panic!("{path} has no change"))
    }

    fn whole(&self, path: &str) -> CheckedFile {
        CheckedFile { change: self.change(path), part: None }
    }

    /// `path` with the changes at `checked`, as the window computes them.
    fn part(&self, path: &str, checked: &[usize]) -> CheckedFile {
        let change = self.change(path);
        let original = self.repository.original(&change).unwrap();
        assert!(original.splits);
        let lines = |bytes: &[u8]| Arc::new(String::from_utf8(bytes.to_vec()).unwrap().split('\n').map(|line| line.trim_end_matches('\r').to_owned()).collect::<Vec<_>>());
        let (original, modified) = (lines(&original.content), lines(&std::fs::read(self.path(path)).unwrap()));
        let options = ::diff::DiffOptions { algorithm: ::diff::DiffAlgorithm::Advanced, ignore_trim_whitespace: false, max_computation_time_ms: 5000, compute_moves: false, extend_to_subwords: false };
        let range = |lines: ::diff::LineRange| lines.start - 1..lines.end - 1;
        let changes = ::diff::compute_diff(&original, &modified, options).changes.iter().enumerate().map(|(index, change)| LineChange { original: range(change.original), modified: range(change.modified), checked: checked.contains(&index) }).collect();
        CheckedFile { change, part: Some(Part { original, modified, changes }) }
    }

    fn request(&self, files: Vec<CheckedFile>) -> CommitRequest {
        let status = self.status();
        CommitRequest { head: status.head, branch: status.branch, operation: status.operation, files, message: "second".to_owned(), ..CommitRequest::default() }
    }

    fn commit(&self, files: Vec<CheckedFile>) -> Committed {
        let committed = self.repository.commit(&self.request(files)).unwrap();
        assert_eq!(committed.warning, None);
        self.no_leftovers();
        committed
    }

    /// The commit is refused, and HEAD, the index and the files are as before.
    fn refuses(&self, request: &CommitRequest) -> String {
        let state = || (self.status(), self.git(&["ls-files", "-s"]), std::fs::read(self.path(".git/index")).ok());
        let before = state();
        let error = self.repository.commit(request).unwrap_err().message;
        assert_eq!(state(), before);
        self.no_leftovers();
        error
    }

    fn no_leftovers(&self) {
        let left: Vec<_> = std::fs::read_dir(self.path(".git")).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).filter(|name| name.contains("rscode-index") || name == "index.lock").collect();
        assert!(left.is_empty(), "{left:?}");
    }

    /// `path` as HEAD has it, and the files of HEAD's commit.
    fn committed(&self, path: &str) -> String {
        String::from_utf8(self.repository.run(&GitCommand::query(["cat-file", "blob", &format!("HEAD:{path}")])).unwrap()).unwrap()
    }

    fn committed_files(&self) -> String {
        self.git(&["show", "--no-renames", "--name-status", "--format=", "HEAD"])
    }

    fn short_status(&self) -> String {
        self.git(&["status", "--porcelain", "--untracked-files=all"])
    }

    #[cfg(unix)]
    fn hook(&self, name: &str, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        self.write(&format!(".git/hooks/{name}"), format!("#!/bin/sh\n{script}\n"));
        std::fs::set_permissions(self.path(&format!(".git/hooks/{name}")), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

/// An edit of the same size in the second the index was written, which git finds only by the index's time.
#[test]
fn a_copied_index_still_shows_an_edit_from_the_second_it_was_written() {
    let repo = Repo::empty("racy");
    repo.git(&["config", "core.trustctime", "false"]);
    let time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 123_456_700);
    let set_time = |path: &str| File::options().write(true).open(repo.path(path)).unwrap().set_modified(time).unwrap();
    repo.write("a.txt", "one\n");
    set_time("a.txt");
    repo.git(&["add", "a.txt"]);
    set_time(".git/index");
    repo.write("a.txt", "two\n");
    set_time("a.txt");

    let copy = repo.path(".git/copy");
    // As `fs::copy` does on Linux: the bytes without the time.
    let bytes = |from: &Path, to: &Path| std::io::copy(&mut File::open(from)?, &mut File::create(to)?);
    copy_index_by(bytes, &repo.path(".git/index"), &copy).unwrap();
    assert_eq!(std::fs::metadata(&copy).unwrap().modified().unwrap(), std::fs::metadata(repo.path(".git/index")).unwrap().modified().unwrap());
    let changed = repo.repository.text(&GitCommand::query(["diff-files", "--name-only"]).env("GIT_INDEX_FILE", copy.to_str().unwrap())).unwrap();
    assert_eq!(changed.trim(), "a.txt");
}

#[test]
fn resolving_checks_for_custom_markers_and_an_unmerged_index() {
    let repo = merging("custom markers");
    repo.write(".gitattributes", "a conflict-marker-size=11\n");
    repo.repository.run(&GitCommand::new(["merge", "side"])).unwrap_err();
    assert!(repo.read("a").contains("<<<<<<<<<<< "));
    let before = repo.git(&["ls-files", "-s"]);
    assert!(repo.repository.mark_resolved(&[RepoPath::new("a")]).is_err());
    repo.write("b", "unrelated");
    assert!(repo.repository.mark_resolved(&[RepoPath::new("b")]).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), before);
}

#[test]
fn gitignore_reinstates_a_pattern_after_a_negation() {
    let repo = Repo::empty("unignore");
    repo.write(".gitignore", "/new\n!new\n");
    repo.write("new", "scratch");
    repo.repository.ignore(&[(RepoPath::new("new"), false)]).unwrap();
    assert_eq!(repo.git(&["check-ignore", "new"]), "new");
}

#[test]
fn the_index_lock_is_the_only_lock_owned_by_the_commit() {
    let repo = Repo::with("lock owner", &[("a", "1\n")]);
    repo.write("a", "2\n");
    repo.write(".git/index.lock.lock", "another writer");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.read(".git/index.lock.lock"), "another writer");
}

#[test]
fn a_same_commit_on_another_branch_is_not_the_selected_destination() {
    let repo = Repo::with("same tip", &[("a", "before")]);
    repo.write("a", "after");
    let request = repo.request(vec![repo.whole("a")]);
    repo.git(&["switch", "-q", "-c", "other"]);
    assert!(repo.refuses(&request).contains("branch"));
}

#[test]
fn changing_bytes_without_changing_status_requires_a_new_review() {
    let repo = Repo::with("same status", &[("a", "base")]);
    repo.write("a", "shown");
    let request = repo.request(vec![repo.whole("a")]);
    repo.write("replacement", "other");
    std::fs::rename(repo.path("replacement"), repo.path("a")).unwrap();
    assert!(repo.refuses(&request).contains("a"));
    assert!(repo.repository.roll_back(&[request.files[0].change.clone()]).is_err());
    assert_eq!(repo.read("a"), "other");
}

#[cfg(unix)]
#[test]
fn an_amend_veto_is_a_failure_even_if_it_keeps_the_commit_id() {
    let mut repo = Repo::with("veto unchanged", &[("a", "original")]);
    let date = repo.git(&["log", "-1", "--format=%cI"]);
    repo.repository.env.push(("GIT_COMMITTER_DATE".to_owned(), date));
    repo.hook("reference-transaction", "test \"$1\" != prepared");
    let request = CommitRequest { amend: true, message: "first".into(), ..repo.request(Vec::new()) };
    repo.refuses(&request);
}

#[test]
fn rollback_never_moves_a_submodule_directory() {
    let repo = Repo::with("rename submodule", &[("a", "original")]);
    let library = Repo::with("rename library", &[("l", "own")]);
    repo.git(&["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.repository.root().to_str().unwrap(), "lib"]);
    repo.git(&["commit", "-q", "-m", "library"]);
    repo.git(&["mv", "lib", "next"]);
    repo.write("next/l", "work");
    let before = repo.git(&["ls-files", "-s"]);
    assert!(repo.repository.roll_back(&[repo.change("next")]).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), before);
    assert_eq!(repo.read("next/l"), "work");
}

#[test]
fn hidden_disk_changes_cannot_replace_a_staged_entry() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let repo = Repo::with("hidden staged version", &[("a", "first")]);
        repo.write("a", "staged");
        repo.git(&["add", "a"]);
        repo.git(&["update-index", flag, "a"]);
        repo.write("a", "hidden");
        assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("a"));
        assert_eq!((repo.git(&["show", ":a"]).as_str(), repo.read("a").as_str()), ("staged", "hidden"));
    }
}

#[test]
fn a_different_submodule_revision_needs_a_new_review() {
    let repo = Repo::with("submodule drift", &[("a", "original")]);
    let library = Repo::with("submodule changes", &[("l", "own")]);
    repo.git(&["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.repository.root().to_str().unwrap(), "lib"]);
    repo.git(&["commit", "-q", "-m", "library"]);
    let commit = |message: &str| repo.git(&["-C", "lib", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "--allow-empty", "-m", message]);
    commit("first change");
    let request = repo.request(vec![repo.whole("lib")]);
    commit("second change");
    assert!(repo.refuses(&request).contains("lib"));
}

#[cfg(unix)]
#[test]
fn older_git_runs_the_original_hooks_alongside_the_commit_check() {
    use std::os::unix::fs::PermissionsExt;
    let mut repo = Repo::with("fallback hooks", &[("a", "base"), ("b", "base")]);
    let program = repo.folder.join("older git");
    std::fs::write(&program, "#!/bin/sh\nif test \"$1\" = hook && test \"$2\" = list; then exit 1; fi\nexec git \"$@\"\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    repo.repository.git.program = program.to_str().unwrap().to_owned();
    repo.write("a", "checked");
    repo.write("b", "other");
    repo.hook("reference-transaction", "printf '%s\\n' \"$1\" >> .git/phases\ncat >/dev/null\ntest \"$1\" != committed");
    repo.hook("pre-commit", "git add b");
    assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("hook"));
    repo.hook("pre-commit", "echo yes > .git/ran");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.read(".git/ran"), "yes\n");
    assert!(repo.read(".git/phases").contains("committed"));
    assert_eq!(repo.short_status(), " M b");
    assert!(repo.repository.config(&["core.hooksPath"]).is_none());
}

#[cfg(unix)]
#[test]
fn partial_selection_cannot_discard_a_staged_only_mode() {
    let repo = Repo::with("index mode", &[("a", TEN)]);
    repo.git(&["config", "core.fileMode", "true"]);
    repo.git(&["update-index", "--chmod=+x", "a"]);
    repo.write("a", format!("zero\n{TEN}eleven\n"));
    assert!(repo.refuses(&repo.request(vec![repo.part("a", &[0])])).contains("staged"));
    assert!(repo.git(&["ls-files", "-s", "a"]).starts_with("100755"));
}

#[test]
fn ignored_files_are_also_bound_to_the_delete_confirmation() {
    let repo = Repo::with("ignored deletion", &[(".gitignore", "ignored")]);
    repo.write("ignored", "old");
    let ignored = repo.repository.status(true).unwrap().changes;
    assert_eq!(ignored[0].kind, Kind::Ignored);
    repo.write("ignored", "new and valuable");
    assert!(repo.repository.check_deletion(&ignored).is_err());
}

#[test]
fn checked_paths_must_still_have_their_shown_status() {
    let repo = Repo::with("stale choices", &[("a", "base"), ("b", "base"), (".gitignore", "")]);
    repo.write("a", "modified");
    repo.write("b", "modified");
    let request = repo.request(vec![repo.whole("a"), repo.whole("b")]);
    std::fs::remove_file(repo.path("a")).unwrap();
    assert!(repo.refuses(&request).contains("a"));
    repo.write("new", "public");
    let request = repo.request(vec![repo.whole("new")]);
    repo.write(".gitignore", "/new\n");
    repo.write("new", "local");
    assert!(repo.refuses(&request).contains("new"));
    let request = repo.request(vec![repo.whole("b")]);
    repo.write("b", "updated");
    repo.git(&["add", "b"]);
    repo.write("b", "modified");
    assert!(repo.refuses(&request).contains("b"));
}

#[test]
fn a_commit_cannot_remove_an_unchecked_parent_or_child() {
    for (tracked, selected) in [("x", "x/child"), ("x/child", "x")] {
        let repo = Repo::with("shape", &[(tracked, "before")]);
        repo.write(tracked, "staged");
        repo.git(&["add", tracked]);
        std::fs::remove_file(repo.path(tracked)).unwrap();
        if selected == "x" {
            std::fs::remove_dir(repo.path("x")).unwrap();
        }
        repo.write(selected, "checked");
        let request = repo.request(vec![repo.whole(selected)]);
        assert!(repo.refuses(&request).contains("x"));
        assert_eq!(repo.git(&["show", &format!(":{tracked}")]), "staged");
        assert_eq!(repo.read(selected), "checked");
    }
}

#[test]
fn a_new_file_cannot_displace_its_parent_from_the_index() {
    let repo = Repo::with("index parent", &[("a", "before")]);
    repo.write("x", "staged");
    repo.git(&["add", "x"]);
    std::fs::remove_file(repo.path("x")).unwrap();
    repo.write("x/child", "new");
    assert!(repo.refuses(&repo.request(vec![repo.whole("x/child")])).contains("x"));
    assert_eq!(repo.git(&["show", ":x"]), "staged");
}

#[test]
fn a_checked_file_missing_in_a_sparse_checkout_is_not_deleted() {
    for flag in ["--skip-worktree", "--assume-unchanged"] {
        let repo = Repo::with("absent", &[("a", "base")]);
        repo.write("a", "staged");
        repo.git(&["add", "a"]);
        repo.git(&["update-index", flag, "a"]);
        std::fs::remove_file(repo.path("a")).unwrap();
        assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("a"));
        assert_eq!(repo.git(&["show", ":a"]), "staged");
    }
}

#[test]
fn a_partial_commit_keeps_a_version_only_the_index_has() {
    let repo = Repo::with("staged hunk", &[("a", TEN)]);
    repo.write("a", TEN.replace("10\n", "staged\n"));
    repo.git(&["add", "a"]);
    repo.write("a", format!("zero\n{TEN}eleven\n"));
    assert!(repo.refuses(&repo.request(vec![repo.part("a", &[0])])).contains("staged"));
    assert_eq!(repo.git(&["show", ":a"]), TEN.trim_end().replace("10", "staged"));
}

#[test]
fn a_partial_commit_carries_the_executable_bit_from_the_index() {
    let repo = Repo::with("mode hunk", &[("script", TEN)]);
    repo.git(&["config", "core.fileMode", "false"]);
    repo.git(&["update-index", "--chmod=+x", "script"]);
    repo.write("script", format!("zero\n{TEN}eleven\n"));
    repo.commit(vec![repo.part("script", &[0])]);
    assert!(repo.git(&["ls-tree", "HEAD", "script"]).starts_with("100755"));
    assert_eq!(repo.committed("script"), format!("zero\n{TEN}"));
}

#[cfg(unix)]
#[test]
fn a_link_in_the_index_does_not_turn_a_regular_file_into_a_link() {
    let repo = Repo::with("mode type", &[("file", "base")]);
    repo.git(&["config", "core.fileMode", "false"]);
    std::fs::remove_file(repo.path("file")).unwrap();
    std::os::unix::fs::symlink("target", repo.path("file")).unwrap();
    repo.git(&["add", "file"]);
    std::fs::remove_file(repo.path("file")).unwrap();
    repo.write("file", "regular");
    repo.commit(vec![repo.whole("file")]);
    assert!(repo.git(&["ls-tree", "HEAD", "file"]).starts_with("100644"));
    assert_eq!(repo.committed("file"), "regular");
}

#[test]
fn amend_respects_the_protected_remote_branch() {
    let repo = with_remote("published amend");
    let request = CommitRequest { amend: true, ..repo.request(Vec::new()) };
    assert!(repo.refuses(&request).contains("protected"));
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), repo.git(&["rev-parse", "origin/main"]));
}

#[cfg(unix)]
#[test]
fn hooks_cannot_include_other_changes_or_remove_checked_files() {
    let repo = Repo::with("hook paths", &[("a", "before"), ("b", "before"), ("c", "before")]);
    repo.write("a", "checked");
    repo.write("b", "staged");
    repo.git(&["add", "b"]);
    repo.write("b", "unstaged");
    repo.write("c", "checked");
    repo.write("new", "local");
    let request = repo.request(vec![repo.whole("a"), repo.whole("c")]);
    for hook in ["git add -A", "git add new", "git reset -q HEAD -- a"] {
        repo.hook("pre-commit", hook);
        assert!(repo.refuses(&request).contains("hook"));
        assert_eq!(repo.git(&["show", ":b"]), "staged");
    }
}

/// A formatter's tree is what the commit gets, so it is asked about while git waits.
#[cfg(unix)]
#[test]
fn the_tree_of_a_hook_is_approved_before_the_commit() {
    let repo = Repo::with("hook tree", &[("a", "before"), ("b", "before")]);
    repo.write("a", "checked");
    repo.hook("pre-commit", "echo formatted > a\ngit add a");
    let request = repo.request(vec![repo.whole("a")]);
    let asked = std::sync::Mutex::new(Vec::new());
    let ask = |answer: bool| {
        let approve = |tree: &str| {
            asked.lock().unwrap().push(repo.git(&["show", &format!("{tree}:a")]));
            answer
        };
        repo.repository.finish(repo.repository.prepare(&request).unwrap(), Some(&approve))
    };
    assert!(ask(false).unwrap_err().message.contains("stopped"));
    assert_eq!(repo.committed("a"), "before");
    repo.no_leftovers();
    repo.write("a", "checked");
    let request = repo.request(vec![repo.whole("a")]);
    let approve = |_: &str| true;
    let committed = repo.repository.finish(repo.repository.prepare(&request).unwrap(), Some(&approve)).unwrap();
    assert_eq!(committed.warning, None);
    assert_eq!(repo.committed("a"), "formatted\n");
    assert_eq!(*asked.lock().unwrap(), ["formatted"]);
    // An unchanged tree was asked about before git ran.
    repo.hook("pre-commit", "true");
    repo.write("b", "checked");
    let request = repo.request(vec![repo.whole("b")]);
    repo.repository.finish(repo.repository.prepare(&request).unwrap(), Some(&|_| panic!("asked again"))).unwrap();
    repo.no_leftovers();
}

#[test]
fn a_merge_is_compared_with_every_parent() {
    let repo = Repo::with("merge bases", &[("a", "before")]);
    repo.git(&["checkout", "-q", "-b", "side"]);
    repo.write("b", "side");
    repo.git(&["add", "-A"]);
    repo.git(&["commit", "-q", "-m", "side"]);
    repo.git(&["checkout", "-q", "main"]);
    repo.write("a", "main");
    repo.git(&["commit", "-q", "-am", "main"]);
    repo.git(&["merge", "-q", "--no-commit", "side"]);
    let prepared = repo.repository.prepare(&repo.request(vec![repo.whole("b")])).unwrap();
    assert_eq!(prepared.bases, [repo.git(&["rev-parse", "main"]), repo.git(&["rev-parse", "side"])]);
}

#[test]
fn a_push_of_all_tags_counts_the_commits_only_a_tag_has() {
    let repo = Repo::with("tagged", &[("a", "before")]);
    repo.git(&["remote", "add", "origin", "elsewhere"]);
    repo.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    repo.git(&["checkout", "-q", "--detach"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "tagged"]);
    repo.git(&["tag", "v1"]);
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    let outgoing = repo.repository.outgoing(None).unwrap();
    let leaving = |tags| {
        let request = PushRequest { branch: outgoing.branch.clone(), head: outgoing.head.clone(), target: outgoing.target.clone().unwrap(), tags, set_upstream: false, force_with_lease: false };
        repo.repository.leaving(&request).unwrap()
    };
    let (main, tag) = (repo.git(&["rev-parse", "main"]), repo.git(&["rev-parse", "v1"]));
    assert_eq!(leaving(PushTags::None), (vec![main.clone()], false));
    assert_eq!(leaving(PushTags::All), (vec![main, tag], false));
}

#[cfg(unix)]
#[test]
fn a_hook_cannot_stage_an_unchecked_hunk() {
    let repo = Repo::with("hook part", &[("a", TEN)]);
    repo.write("a", format!("zero\n{TEN}eleven\n"));
    repo.hook("pre-commit", "git add a");
    assert!(repo.refuses(&repo.request(vec![repo.part("a", &[0])])).contains("hook"));
    assert_eq!(repo.committed("a"), TEN);
}

#[cfg(unix)]
#[test]
fn an_unexpected_head_after_a_hook_does_not_count_as_success() {
    let repo = Repo::with("post commit", &[("a", "before")]);
    repo.write("a", "changed");
    repo.hook("post-commit", "git update-ref HEAD HEAD~1");
    assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("HEAD"));
    assert_eq!(repo.committed("a"), "before");
}

#[test]
fn restoring_a_path_cannot_evict_staged_children_or_parents() {
    for (tracked, staged) in [("x", "x/child"), ("x/child", "x")] {
        let repo = Repo::with("rollback shape", &[(tracked, "base")]);
        repo.git(&["rm", "-q", tracked]);
        repo.write(staged, "index only");
        repo.git(&["add", staged]);
        std::fs::remove_file(repo.path(staged)).unwrap();
        if tracked == "x" {
            std::fs::remove_dir(repo.path("x")).unwrap();
        }
        let before = repo.git(&["ls-files", "-s"]);
        assert!(repo.repository.roll_back(&[repo.change(tracked)]).is_err());
        assert_eq!(repo.git(&["ls-files", "-s"]), before);
        assert_eq!(repo.git(&["show", &format!(":{staged}")]), "index only");
        assert!(!repo.path("x").exists());
    }
}

#[test]
fn rollback_refuses_an_index_only_version_and_a_replaced_rename() {
    let repo = Repo::with("stale rollback", &[("a", "before"), ("old", TEN)]);
    repo.write("a", "staged");
    repo.git(&["add", "a"]);
    repo.write("a", "disk");
    assert!(repo.repository.roll_back(&[repo.change("a")]).unwrap_err().message.contains("staged"));
    assert_eq!((repo.git(&["show", ":a"]).as_str(), repo.read("a").as_str()), ("staged", "disk"));
    repo.git(&["mv", "old", "new"]);
    let rename = repo.change("new");
    std::fs::remove_file(repo.path("new")).unwrap();
    repo.write("new/mine", "local");
    let before = repo.git(&["ls-files", "-s"]);
    assert!(repo.repository.roll_back(&[rename]).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), before);
    assert_eq!(repo.read("new/mine"), "local");
}

#[test]
fn an_empty_or_stale_stash_does_not_touch_other_work() {
    let repo = Repo::with("stale stash", &[("a", "before"), ("b", "before")]);
    repo.write("b", "keep");
    repo.write("a", "change");
    let stale = repo.change("a");
    repo.write("a", "before");
    assert!(repo.repository.stash(&[], "empty").is_err());
    assert!(repo.repository.stash(&[stale], "old").is_err());
    assert_eq!(repo.read("b"), "keep");
    assert_eq!(repo.git(&["stash", "list"]), "");
}

#[test]
fn a_stash_does_not_include_unchecked_staged_files() {
    let repo = Repo::with("staged stash", &[("a", "before"), ("b", "before")]);
    repo.write("a", "checked");
    repo.write("b", "staged");
    repo.git(&["add", "b"]);
    repo.write("b", "disk");
    assert!(repo.repository.stash(&[repo.change("a")], "only a").is_err());
    assert_eq!(repo.git(&["stash", "list"]), "");
    assert_eq!((repo.git(&["show", ":b"]).as_str(), repo.read("b").as_str()), ("staged", "disk"));
    assert_eq!(repo.read("a"), "checked");
}

#[test]
fn a_stash_of_a_rename_restores_both_versions() {
    let repo = Repo::with("stashed rename", &[("old", TEN)]);
    repo.git(&["mv", "old", "new"]);
    repo.write("new", "changed");
    repo.repository.stash(&[repo.change("new")], "rename").unwrap();
    assert_eq!(repo.short_status(), "");
    assert_eq!(repo.read("old"), TEN);
    repo.git(&["stash", "pop", "--index", "-q"]);
    assert_eq!(repo.read("new"), "changed");
    assert_eq!(repo.git(&["show", ":new"]), TEN.trim_end());
}

#[test]
fn a_commit_takes_the_checked_files_and_leaves_what_is_staged() {
    let repo = Repo::with("checked", &[("a", "a\n"), ("b", "b\n"), ("c", "c\n")]);
    for path in ["a", "b", "c"] {
        repo.write(path, format!("{path}2\n"));
    }
    repo.write("new", "new\n");
    repo.write("other", "other\n");
    repo.git(&["add", "b", "other"]);
    repo.commit(vec![repo.whole("a"), repo.whole("new")]);
    assert_eq!(repo.committed_files(), "M\ta\nA\tnew");
    assert_eq!(repo.short_status(), "M  b\n M c\nA  other");
}

#[test]
fn a_checked_file_is_committed_as_it_is_on_disk_not_as_staged() {
    let repo = Repo::with("disk", &[("a", "1\n")]);
    repo.write("a", "2\n");
    repo.git(&["add", "a"]);
    repo.write("a", "3\n");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.committed("a"), "3\n");
    assert_eq!(repo.short_status(), "");
}

#[test]
fn a_commit_takes_some_changes_of_a_file() {
    let repo = Repo::with("part", &[("a", TEN)]);
    let modified = "0\n1\n2\n3\nfour\n5\n6\n7\n8\n10\n11\n";
    repo.write("a", modified);
    repo.commit(vec![repo.part("a", &[1])]);
    assert_eq!(repo.committed("a"), "1\n2\n3\nfour\n5\n6\n7\n8\n9\n10\n");
    assert_eq!(repo.read("a"), modified);
    assert_eq!(repo.short_status(), " M a");
    repo.commit(vec![repo.part("a", &[0, 1])]);
    assert_eq!(repo.committed("a"), "0\n1\n2\n3\nfour\n5\n6\n7\n8\n10\n");
    repo.commit(vec![repo.part("a", &[0])]);
    assert_eq!(repo.committed("a"), modified);
    assert_eq!(repo.short_status(), "");
}

#[test]
fn a_part_keeps_line_ends_and_the_missing_last_one() {
    let merge = |original: &str, modified: &str, changes: &[(Range<usize>, Range<usize>, bool)]| {
        let lines = |text: &str| Arc::new(text.split('\n').map(|line| line.trim_end_matches('\r').to_owned()).collect::<Vec<_>>());
        let changes = changes.iter().map(|(original, modified, checked)| LineChange { original: original.clone(), modified: modified.clone(), checked: *checked }).collect();
        merge_part(original, modified, &Part { original: lines(original), modified: lines(modified), changes }).unwrap()
    };
    // Only the last line end is new.
    assert_eq!(merge("a\r\nb", "a\r\nb\r\n", &[(2..2, 2..3, false)]), "a\r\nb");
    assert_eq!(merge("a\r\nb", "a\r\nb\r\n", &[(2..2, 2..3, true)]), "a\r\nb\r\n");
    assert_eq!(merge("a\r\nb\r\n", "a\r\nb", &[(2..3, 2..2, false)]), "a\r\nb\r\n");
    assert_eq!(merge("a\r\nb\r\n", "a\r\nb", &[(2..3, 2..2, true)]), "a\r\nb");
    // Line ends that the diff does not show stay HEAD's.
    assert_eq!(merge("a\nb\nc\n", "a\r\nB\r\nc\r\nd\r\n", &[(1..2, 1..2, false), (3..3, 3..4, true)]), "a\nb\nc\nd\r\n");
    assert_eq!(merge("a\nb", "A\nb\nc", &[(0..1, 0..1, true), (2..2, 2..3, false)]), "A\nb");
    assert_eq!(merge("", "a\nb\n", &[(0..0, 0..2, true)]), "a\nb\n");
}

#[test]
fn a_part_of_a_file_that_changed_meanwhile_is_refused() {
    let repo = Repo::with("stale", &[("a", TEN)]);
    repo.write("a", "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n11\n");
    let request = repo.request(vec![repo.part("a", &[0])]);
    repo.write("a", "00\n1\n2\n3\n4\n5\n6\n7\n8\n9\n11\n");
    assert!(repo.refuses(&request).contains("has changed since its diff was shown"));
}

#[test]
fn a_file_without_a_last_newline_commits_in_part() {
    let repo = Repo::with("newline", &[("a", "1\n2\n3\n4\n5")]);
    repo.write("a", "one\n2\n3\n4\n5\n");
    repo.commit(vec![repo.part("a", &[0])]);
    assert_eq!(repo.committed("a"), "one\n2\n3\n4\n5");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.committed("a"), "one\n2\n3\n4\n5\n");
}

#[test]
fn git_converts_line_ends() {
    // Stored with CRLF before autocrlf came: git leaves such a file alone, and so must a part of it.
    let repo = Repo::with("crlf", &[("stored", "1\r\n2\r\n3\r\n4\r\n"), ("plain", "1\n2\n3\n4\n")]);
    repo.git(&["config", "core.autocrlf", "true"]);
    repo.write("stored", "one\r\n2\r\n3\r\nfour\r\n");
    repo.write("plain", "one\r\n2\r\n3\r\nfour\r\n");
    repo.write("new", "1\r\n2\r\n");
    repo.commit(vec![repo.part("stored", &[1]), repo.part("plain", &[0]), repo.whole("new")]);
    assert_eq!(repo.committed("stored"), "1\r\n2\r\n3\r\nfour\r\n");
    assert_eq!(repo.committed("plain"), "one\n2\n3\n4\n");
    assert_eq!(repo.committed("new"), "1\n2\n");
    assert_eq!(repo.short_status(), " M plain\n M stored");
}

#[cfg(unix)]
#[test]
fn a_filter_cleans_whole_files_and_hides_their_parts() {
    let repo = Repo::with("filter", &[(".gitattributes", "*.up filter=up\n"), ("a.up", "x\n")]);
    repo.git(&["config", "filter.up.clean", "tr a-z A-Z"]);
    repo.git(&["config", "filter.up.smudge", "tr A-Z a-z"]);
    repo.write("a.up", "y\n");
    assert!(!repo.repository.original(&repo.change("a.up")).unwrap().splits || repo.committed("a.up") == "x\n");
    repo.commit(vec![repo.whole("a.up")]);
    assert_eq!(repo.committed("a.up"), "Y\n");
    repo.write("a.up", "z\n");
    let original = repo.repository.original(&repo.change("a.up")).unwrap();
    assert_eq!((original.content.as_slice(), original.splits), (b"y\n".as_slice(), false));
}

#[test]
fn renames_and_deletions() {
    let repo = Repo::with("renames", &[("old", TEN), ("gone", "gone\n"), ("untracked", "u\n"), ("stays", "s\n")]);
    repo.git(&["mv", "old", "new"]);
    repo.write("new", format!("{TEN}11\n"));
    std::fs::remove_file(repo.path("gone")).unwrap();
    repo.git(&["rm", "-q", "--cached", "untracked"]);
    repo.git(&["rm", "-q", "stays"]);
    let status = repo.status();
    let kinds: Vec<_> = status.changes.iter().map(|change| (change.path.label().into_owned(), change.kind)).collect();
    let expected = [("gone", Kind::Deleted), ("new", Kind::Renamed), ("stays", Kind::Deleted), ("untracked", Kind::Deleted), ("untracked", Kind::Unversioned)];
    assert_eq!(kinds, expected.map(|(path, kind)| (path.to_owned(), kind)));
    let untracked = status.changes.iter().find(|change| change.kind == Kind::Deleted && change.path == RepoPath::new("untracked")).unwrap().clone();
    repo.commit(vec![repo.whole("new"), repo.whole("gone"), CheckedFile { change: untracked, part: None }]);
    assert_eq!(repo.committed_files(), "D\tgone\nA\tnew\nD\told\nD\tuntracked");
    assert_eq!(repo.committed("new"), format!("{TEN}11\n"));
    assert_eq!(repo.short_status(), "D  stays\n?? untracked");
}

#[test]
fn a_renamed_file_commits_in_part() {
    let repo = Repo::with("rename-part", &[("old", TEN)]);
    repo.git(&["mv", "old", "new"]);
    repo.write("new", "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    repo.commit(vec![repo.part("new", &[1])]);
    assert_eq!(repo.committed("new"), "1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    assert_eq!(repo.short_status(), " M new");
}

#[test]
fn a_file_that_becomes_a_folder_takes_only_the_checked_file() {
    let repo = Repo::with("folder", &[("x", "x\n"), ("y", "y\n")]);
    std::fs::remove_file(repo.path("x")).unwrap();
    repo.write("x/checked", "1\n");
    repo.write("x/other", "2\n");
    repo.commit(vec![repo.whole("x"), repo.whole("x/checked")]);
    assert_eq!(repo.committed_files(), "D\tx\nA\tx/checked");
    assert_eq!(repo.short_status(), "?? x/other");
}

#[cfg(unix)]
#[test]
fn modes_and_symbolic_links() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let repo = Repo::with("modes", &[("script", "1\n2\n3\n"), ("link", "file\n")]);
    std::fs::set_permissions(repo.path("script"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::remove_file(repo.path("link")).unwrap();
    symlink("script", repo.path("link")).unwrap();
    symlink("nowhere", repo.path("broken")).unwrap();
    repo.commit(vec![repo.whole("script"), repo.whole("link"), repo.whole("broken")]);
    let tree = repo.git(&["ls-tree", "HEAD"]);
    let modes: Vec<_> = tree.lines().map(|line| (&line[..6], line.split('\t').nth(1).unwrap())).collect();
    assert_eq!(modes, [("120000", "broken"), ("120000", "link"), ("100755", "script")]);
    assert_eq!(repo.committed("link"), "script");
    assert_eq!(repo.short_status(), "");
}

#[test]
fn a_staged_mode_the_disk_cannot_hold_is_committed() {
    let repo = Repo::with("file-mode", &[("script", "1\n")]);
    repo.git(&["config", "core.fileMode", "false"]);
    repo.git(&["update-index", "--chmod=+x", "script"]);
    repo.commit(vec![repo.whole("script")]);
    assert!(repo.git(&["ls-tree", "HEAD"]).starts_with("100755"));
}

#[test]
fn names_git_would_read_as_patterns_or_quote() {
    let names = ["sp ace", "*.txt", ":(top)x", "-dash", "кэш", "quo\"te", "[a]"];
    let repo = Repo::with("names", &[("a.txt", "a\n")]);
    for name in names {
        if cfg!(windows) && name.contains(['*', ':', '"']) {
            continue;
        }
        repo.write(name, "1\n");
    }
    #[cfg(unix)]
    repo.write("new\nline", "1\n");
    repo.write("a.txt", "b\n");
    let files: Vec<CheckedFile> = repo.status().changes.into_iter().filter(|change| change.kind == Kind::Unversioned).map(|change| CheckedFile { change, part: None }).collect();
    assert!(files.len() >= 4);
    repo.commit(files);
    assert_eq!(repo.short_status(), " M a.txt");
}

#[test]
fn binary_and_other_encodings_commit_whole() {
    let repo = Repo::empty("binary");
    repo.write("binary", b"\0\x01\x02");
    repo.write("latin", b"caf\xe9\n");
    repo.git(&["add", "-A"]);
    repo.git(&["commit", "-q", "-m", "first"]);
    repo.write("binary", b"\0\x01\x03");
    repo.write("latin", b"caf\xe9s\n");
    for path in ["binary", "latin"] {
        assert!(!repo.repository.original(&repo.change(path)).unwrap().splits);
    }
    repo.commit(vec![repo.whole("binary"), repo.whole("latin")]);
    assert_eq!(repo.repository.run(&GitCommand::query(["cat-file", "blob", "HEAD:latin"])).unwrap(), b"caf\xe9s\n");
    assert_eq!(repo.short_status(), "");
}

#[test]
fn the_first_commit_takes_the_checked_files() {
    let repo = Repo::empty("first");
    repo.write("a", "a\n");
    repo.write("b", "b\n");
    repo.write("staged", "s\n");
    repo.git(&["add", "staged"]);
    assert_eq!(repo.status().head, None);
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.git(&["ls-tree", "--name-only", "HEAD"]), "a");
    assert_eq!(repo.short_status(), "A  staged\n?? b");
    // Without any index yet.
    let bare = Repo::empty("first-no-index");
    bare.write("a", "a\n");
    bare.commit(vec![bare.whole("a")]);
    assert_eq!(bare.short_status(), "");
}

#[cfg(unix)]
#[test]
fn a_failing_hook_changes_nothing() {
    let repo = Repo::with("hook-fails", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("a", "2\n");
    repo.write("b", "2\n");
    repo.git(&["add", "b"]);
    repo.hook("pre-commit", "echo no way >&2\ngit add -A\nexit 1");
    assert_eq!(repo.refuses(&repo.request(vec![repo.whole("a")])), "no way");
    repo.hook("pre-commit", "exit 0");
    repo.hook("commit-msg", "echo bad message >&2\nexit 1");
    assert_eq!(repo.refuses(&repo.request(vec![repo.whole("a")])), "bad message");
    let request = CommitRequest { skip_hooks: true, ..repo.request(vec![repo.whole("a")]) };
    repo.repository.commit(&request).unwrap();
    assert_eq!(repo.short_status(), "M  b");
}

#[cfg(unix)]
#[test]
fn hooks_see_and_change_only_the_commit() {
    let repo = Repo::with("hook-adds", &[("a", "1\n"), ("b", "1\n"), ("c", "1\n")]);
    repo.write("a", "2\n");
    repo.write("b", "2\n");
    repo.write("c", "2\n");
    repo.git(&["add", "b"]);
    // A formatter that stages its result, and a file of its own.
    repo.hook("pre-commit", "git diff --cached --name-only > .git/seen\necho formatted > a\necho made > made\ngit add a made");
    repo.hook("prepare-commit-msg", "echo 'Hooked: yes' >> \"$1\"");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.read(".git/seen"), "a\n");
    assert_eq!(repo.committed_files(), "M\ta\nA\tmade");
    assert_eq!(repo.committed("a"), "formatted\n");
    assert!(repo.git(&["log", "-1", "--format=%B"]).contains("Hooked: yes"));
    assert_eq!(repo.short_status(), "M  b\n M c");
}

/// The program keeps git's output open after git is done.
#[cfg(unix)]
#[test]
fn a_hook_that_leaves_a_program_behind_is_no_failure() {
    let repo = Repo::with("background", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("a", "2\n");
    repo.write("b", "2\n");
    repo.git(&["add", "b"]);
    repo.hook("post-commit", "sleep 8 &");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.committed_files(), "M\ta");
    assert_eq!(repo.short_status(), "M  b");
}

#[test]
fn only_a_commit_on_top_of_the_old_head_is_ours() {
    let repo = Repo::with("ours", &[("a", "1\n")]);
    let first = repo.status().head.unwrap();
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    let second = repo.status().head.unwrap();
    repo.git(&["commit", "-q", "--allow-empty", "--amend", "-m", "amended"]);
    let amended = repo.status().head.unwrap();
    let ours = |head: &str, before: Option<&str>, amend| repo.repository.is_our_commit(Some(head), before, amend);
    assert!(ours(&first, None, false) && ours(&second, Some(&first), false) && ours(&amended, Some(&second), true));
    assert!(!ours(&amended, Some(&second), false) && !ours(&first, Some(&second), false) && !ours(&first, Some(&second), true));
}

#[cfg(unix)]
#[test]
fn a_failing_signature_changes_nothing() {
    let repo = Repo::with("signature", &[("a", "1\n")]);
    repo.write("a", "2\n");
    repo.git(&["config", "commit.gpgsign", "true"]);
    repo.git(&["config", "gpg.program", "false"]);
    assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("gpg failed to sign"));
}

#[test]
fn a_busy_index_stops_the_commit_before_it_starts() {
    let repo = Repo::with("busy", &[("a", "1\n")]);
    repo.write("a", "2\n");
    let request = repo.request(vec![repo.whole("a")]);
    let head = repo.status().head;
    repo.write(".git/index.lock", "");
    assert!(repo.repository.commit(&request).unwrap_err().message.contains("Another git process"));
    // The other process's lock is not ours to remove.
    assert!(repo.path(".git/index.lock").exists());
    std::fs::remove_file(repo.path(".git/index.lock")).unwrap();
    assert_eq!((repo.status().head, repo.short_status()), (head, " M a".to_owned()));
}

#[test]
fn a_head_that_moved_stops_the_commit() {
    let repo = Repo::with("moved", &[("a", "1\n")]);
    repo.write("a", "2\n");
    let request = repo.request(vec![repo.whole("a")]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "elsewhere"]);
    assert!(repo.refuses(&request).contains("HEAD has moved"));
}

#[test]
fn nothing_to_commit_says_so() {
    let repo = Repo::with("nothing", &[("a", "1\n")]);
    repo.write("a", "2\n");
    repo.git(&["add", "a"]);
    repo.write("a", "1\n");
    let request = repo.request(vec![repo.whole("a")]);
    assert_eq!(repo.refuses(&request), "The checked files have no changes to commit.");
}

#[test]
fn amend_takes_the_checked_files_into_the_last_commit() {
    let repo = Repo::with("amend", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("a", "2\n");
    repo.commit(vec![repo.whole("a")]);
    assert_eq!(repo.repository.message_of("HEAD").unwrap(), "second");
    repo.write("a", "3\n");
    repo.write("b", "3\n");
    repo.write("c", "3\n");
    repo.git(&["add", "c"]);
    let request = CommitRequest { amend: true, message: "better".to_owned(), ..repo.request(vec![repo.whole("b")]) };
    repo.repository.commit(&request).unwrap();
    assert_eq!(repo.git(&["log", "--format=%s"]), "better\nfirst");
    assert_eq!(repo.committed_files(), "M\ta\nM\tb");
    assert_eq!(repo.committed("a"), "2\n");
    assert_eq!(repo.short_status(), " M a\nA  c");
    // Only the message.
    let request = CommitRequest { amend: true, message: "best".to_owned(), ..repo.request(Vec::new()) };
    repo.repository.commit(&request).unwrap();
    assert_eq!(repo.git(&["log", "--format=%s"]), "best\nfirst");
    assert_eq!(repo.short_status(), " M a\nA  c");
}

#[test]
fn a_fixup_author_and_sign_off() {
    let repo = Repo::with("fixup", &[("a", "1\n")]);
    repo.write("a", "2\n");
    let head = repo.status().head;
    let request = CommitRequest { fixup: head, author: Some("Grace <grace@example.com>".to_owned()), ..repo.request(vec![repo.whole("a")]) };
    repo.repository.commit(&request).unwrap();
    assert_eq!(repo.git(&["log", "-1", "--format=%s %an <%ae> %cn"]), "fixup! first Grace <grace@example.com> Ada");
    repo.write("a", "3\n");
    repo.repository.commit(&CommitRequest { sign_off: true, ..repo.request(vec![repo.whole("a")]) }).unwrap();
    assert_eq!(repo.git(&["log", "-1", "--format=%B"]), "second\n\nSigned-off-by: Ada <ada@example.com>");
}

#[test]
fn a_message_keeps_its_lines_and_loses_the_templates_comments() {
    let repo = Repo::with("message", &[("a", "1\n")]);
    repo.write("a", "2\n");
    repo.repository.commit(&CommitRequest { message: "Fix #12\n\n#12 is fixed".to_owned(), ..repo.request(vec![repo.whole("a")]) }).unwrap();
    assert_eq!(repo.git(&["log", "-1", "--format=%B"]), "Fix #12\n\n#12 is fixed");
    repo.write("template", "Subject\n# a hint\n");
    repo.git(&["config", "commit.template", "template"]);
    assert_eq!(repo.repository.prepared_message().as_deref(), Some("Subject\n# a hint\n"));
    repo.write("a", "3\n");
    repo.repository.commit(&CommitRequest { message: "Subject\n# a hint\n".to_owned(), ..repo.request(vec![repo.whole("a")]) }).unwrap();
    assert_eq!(repo.git(&["log", "-1", "--format=%B"]), "Subject");
    repo.write("a", "4\n");
    let head = repo.status().head;
    assert!(repo.refuses(&CommitRequest { message: " \n".to_owned(), ..repo.request(vec![repo.whole("a")]) }).contains("empty commit message"));
    assert_eq!(repo.status().head, head);
}

/// `main` and `side` changed `a` in two ways and `b` and `c` in one each.
fn merging(name: &str) -> Repo {
    let repo = Repo::with(name, &[("a", "1\n"), ("b", "1\n"), ("c", "1\n"), ("d", "1\n")]);
    repo.git(&["checkout", "-q", "-b", "side"]);
    repo.write("a", "side\n");
    repo.write("b", "side\n");
    repo.git(&["commit", "-q", "-a", "-m", "side"]);
    repo.git(&["checkout", "-q", "main"]);
    repo.write("a", "main\n");
    repo.git(&["commit", "-q", "-a", "-m", "main"]);
    repo
}

#[test]
fn a_merge_commits_whole_after_its_conflicts_are_resolved() {
    let repo = merging("merge");
    repo.repository.run(&GitCommand::new(["merge", "side"])).unwrap_err();
    let status = repo.status();
    assert_eq!(status.operation, Some(Operation::Merge));
    assert_eq!(status.changes.iter().map(|change| change.kind).collect::<Vec<_>>(), [Kind::Conflict, Kind::Modified]);
    assert!(repo.refuses(&repo.request(vec![repo.whole("a"), repo.whole("b")])).contains("a has conflicts"));
    assert!(repo.refuses(&repo.request(vec![repo.whole("b")])).contains("unresolved conflicts"));
    repo.write("a", "both\n");
    repo.repository.mark_resolved(&[RepoPath::new("a")]).unwrap();
    assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("cannot be partial"));
    assert!(repo.refuses(&CommitRequest { amend: true, ..repo.request(vec![repo.whole("a"), repo.whole("b")]) }).contains("cannot be amended"));
    assert!(repo.repository.prepared_message().unwrap().starts_with("Merge branch 'side'"));
    repo.commit(vec![repo.whole("a"), repo.whole("b")]);
    assert_eq!(repo.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);
    assert_eq!((repo.status().operation, repo.short_status()), (None, String::new()));
}

#[test]
fn a_cherry_pick_commits_whole_and_a_rebase_in_steps() {
    let repo = merging("pick");
    repo.repository.run(&GitCommand::new(["cherry-pick", "side"])).unwrap_err();
    assert_eq!(repo.status().operation, Some(Operation::CherryPick));
    repo.write("a", "both\n");
    repo.repository.mark_resolved(&[RepoPath::new("a")]).unwrap();
    assert!(repo.refuses(&repo.request(vec![repo.whole("a")])).contains("cherry-pick cannot be partial"));
    repo.commit(vec![repo.whole("a"), repo.whole("b")]);
    assert_eq!(repo.status().operation, None);

    repo.repository.run(&GitCommand::new(["rebase", "-q", "--exec", "false", "HEAD~1"])).unwrap_err();
    assert_eq!(repo.status().operation, Some(Operation::Rebase));
    repo.write("c", "2\n");
    repo.write("d", "2\n");
    repo.commit(vec![repo.whole("c")]);
    assert_eq!(repo.short_status(), " M d");
}

#[test]
fn conflicts_outside_the_commit_stay_after_it() {
    let repo = Repo::with("stash-conflict", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("a", "stashed\n");
    repo.git(&["stash", "push", "-q"]);
    repo.write("a", "2\n");
    repo.git(&["commit", "-q", "-a", "-m", "second"]);
    repo.repository.run(&GitCommand::new(["stash", "pop"])).unwrap_err();
    repo.write("b", "2\n");
    repo.commit(vec![repo.whole("b")]);
    assert_eq!(repo.short_status(), "UU a");
}

#[test]
fn submodules_commit_their_new_commit_only() {
    let repo = Repo::with("submodule", &[("a", "1\n")]);
    let library = Repo::with("submodule-library", &[("l", "1\n")]);
    repo.git(&["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.repository.root().to_str().unwrap(), "lib"]);
    repo.git(&["commit", "-q", "-m", "library"]);
    repo.write("lib/l", "2\n");
    assert!(repo.status().changes.is_empty(), "its own files are not this repository's");
    repo.git(&["-C", "lib", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-a", "-m", "in the library"]);
    let change = repo.change("lib");
    assert!(change.submodule);
    repo.commit(vec![CheckedFile { change, part: None }]);
    assert_eq!(repo.committed_files(), "M\tlib");
    assert_eq!(repo.short_status(), "");
}

#[test]
fn a_linked_worktree_commits_with_its_own_index() {
    let repo = Repo::with("worktree", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("b", "staged\n");
    repo.git(&["add", "b"]);
    let folder = repo.folder.join("linked");
    repo.git(&["worktree", "add", "-q", folder.to_str().unwrap(), "-b", "linked"]);
    let linked = Repository { git: GitRunner { root: folder.clone(), ..repo.repository.git.clone() }, ..repo.repository.clone() };
    std::fs::write(folder.join("a"), "2\n").unwrap();
    let status = linked.status(false).unwrap();
    let files = status.changes.iter().map(|change| CheckedFile { change: change.clone(), part: None }).collect();
    linked.commit(&CommitRequest { head: status.head, branch: status.branch, operation: status.operation, files, message: "linked".to_owned(), ..CommitRequest::default() }).unwrap();
    assert!(linked.status(false).unwrap().changes.is_empty());
    assert_eq!((repo.git(&["log", "--format=%s"]), repo.short_status()), ("first".to_owned(), "M  b".to_owned()));
}

#[test]
fn ignored_files_show_on_request() {
    let repo = Repo::with("ignored", &[(".gitignore", "out/\n*.log\n")]);
    repo.write("out/x", "1\n");
    repo.write("a.log", "1\n");
    assert!(repo.status().changes.is_empty());
    let ignored = repo.repository.status(true).unwrap().changes;
    assert_eq!(ignored.iter().map(|change| (change.path.label().into_owned(), change.kind)).collect::<Vec<_>>(), [("a.log".to_owned(), Kind::Ignored), ("out".to_owned(), Kind::Ignored)]);
    assert!(repo.refuses(&repo.request(vec![CheckedFile { change: ignored[0].clone(), part: None }])).contains("cannot be committed"));
}

#[test]
fn roll_back_restores_head_and_keeps_new_files() {
    let repo = Repo::with("rollback", &[("a", "1\n"), ("b", "1\n"), ("gone", "1\n"), ("old", TEN)]);
    repo.write("a", "2\n");
    repo.git(&["add", "a"]);
    repo.write("a", "3\n");
    repo.write("b", "2\n");
    repo.git(&["rm", "-q", "gone"]);
    repo.git(&["mv", "old", "new"]);
    repo.write("added", "not like any other\n");
    repo.git(&["add", "added"]);
    let changes: Vec<Change> = ["a", "gone", "new", "added"].map(|path| repo.change(path)).to_vec();
    assert!(repo.repository.roll_back(&changes).unwrap_err().message.contains("staged"));
    assert_eq!(repo.git(&["show", ":a"]), "2");
    repo.git(&["reset", "-q", "HEAD", "--", "a"]);
    let changes: Vec<Change> = ["a", "gone", "new", "added"].map(|path| repo.change(path)).to_vec();
    repo.repository.roll_back(&changes).unwrap();
    assert_eq!(repo.short_status(), " M b\n?? added");
    assert_eq!((repo.read("a"), repo.read("gone"), repo.read("old")), ("1\n".to_owned(), "1\n".to_owned(), TEN.to_owned()));
}

#[test]
fn restoring_never_overwrites_what_git_does_not_know() {
    let repo = Repo::with("obstructed", &[("config", "1\n"), ("folder", "1\n"), ("deep/file", "1\n"), (".gitignore", "")]);
    for path in ["config", "folder", "deep/file"] {
        repo.git(&["rm", "-q", path]);
    }
    repo.write(".gitignore", "config\nfolder/\ndeep\n");
    repo.write("config", "secret\n");
    repo.write("folder/inside", "secret\n");
    repo.write("deep", "secret\n");
    let before = repo.short_status();
    for path in ["config", "folder", "deep/file"] {
        assert!(repo.repository.roll_back(&[repo.change(path)]).unwrap_err().message.contains("would be lost"), "{path}");
        assert!(repo.repository.stash(&[repo.change(path)], "x").unwrap_err().message.contains("would be lost"), "{path}");
    }
    assert_eq!(["config", "folder/inside", "deep"].map(|path| repo.read(path)), ["secret\n"; 3]);
    assert_eq!(repo.short_status(), before);
}

#[test]
fn a_rename_of_the_case_rolls_back() {
    let repo = Repo::with("case", &[("name", "1\n")]);
    repo.git(&["mv", "-f", "name", "Name"]);
    repo.repository.roll_back(&[repo.change("Name")]).unwrap();
    let names: Vec<_> = std::fs::read_dir(repo.repository.root()).unwrap().map(|entry| entry.unwrap().file_name()).filter(|name| name != ".git").collect();
    assert_eq!((names, repo.short_status()), (vec!["name".into()], String::new()));
}

#[test]
fn a_stash_takes_the_given_files() {
    let repo = Repo::with("stash", &[("a", "1\n"), ("b", "1\n")]);
    repo.write("a", "2\n");
    repo.write("b", "2\n");
    repo.write("new", "1\n");
    repo.write("other", "1\n");
    repo.repository.stash(&[repo.change("a"), repo.change("new")], "Changes").unwrap();
    assert_eq!(repo.short_status(), " M b\n?? other");
    repo.git(&["stash", "pop", "-q"]);
    assert_eq!(repo.short_status(), " M a\n M b\n?? new\n?? other");
}

#[test]
fn a_files_history_follows_its_rename() {
    let repo = Repo::with("history", &[("old", TEN)]);
    repo.git(&["mv", "old", "new"]);
    repo.git(&["commit", "-q", "-m", "rename"]);
    repo.write("new", format!("{TEN}11\n"));
    repo.git(&["commit", "-q", "-a", "-m", "edit"]);
    let history = repo.repository.file_history(&RepoPath::new("new"), 10).unwrap();
    let entries: Vec<_> = history.iter().map(|commit| (commit.subject.as_str(), commit.path.as_ref().unwrap().label().into_owned())).collect();
    assert_eq!(entries, [("edit", "new".to_owned()), ("rename", "new".to_owned()), ("first", "old".to_owned())]);
    assert_eq!(repo.repository.file_history(&RepoPath::new("new"), 1).unwrap().len(), 1);
}

/// What git ignores of `names`, all of them on disk.
#[cfg(unix)]
fn ignored(repo: &Repo, names: &[&str]) -> Vec<String> {
    let input = names.join("\0") + "\0";
    // Fails when it ignores none.
    let output = repo.repository.run(&GitCommand::query(["check-ignore", "-z", "--no-index", "--stdin"]).input(input)).unwrap_or_default();
    String::from_utf8(output).unwrap().split_terminator('\0').map(str::to_owned).collect()
}

#[cfg(unix)]
#[test]
fn only_the_chosen_file_is_ignored() {
    let names = [
        " start", "start", "end ", "end", "ends  ", "ends", " both ", "both", "#hash", "hash", "!not", "not", "a*b", "axb", "a?b", "a[x]b", "a\\b", "ab", "end\\", "кэш", "кэшx", "a]b", "tab\t", "tab", "**", "sub/a*b", "sub/axb", "line\nbreak", "line", "break",
        "cr\rbreak",
    ];
    let repo = Repo::empty("ignore");
    names.iter().for_each(|name| repo.write(name, "1\n"));
    for chosen in names {
        let _ = std::fs::remove_file(repo.path(".gitignore"));
        let result = repo.repository.ignore(&[(RepoPath::new(chosen), false)]);
        if chosen.contains(['\n', '\r']) {
            assert!(result.unwrap_err().message.contains("has a line break"));
            assert!(!repo.path(".gitignore").exists());
            continue;
        }
        result.unwrap();
        assert_eq!(ignored(&repo, &names), [chosen], "{chosen:?}");
    }
    // A hostile name among good ones stops all of them.
    repo.write(".gitignore", "kept\n");
    assert!(repo.repository.ignore(&[(RepoPath::new("start"), false), (RepoPath::new("x\n*"), false)]).is_err());
    assert_eq!(repo.read(".gitignore"), "kept\n");
    std::fs::remove_file(repo.path(".gitignore")).unwrap();
    repo.repository.ignore(&[(RepoPath::new("sub"), true)]).unwrap();
    assert_eq!(ignored(&repo, &names), ["sub/a*b", "sub/axb"]);
}

#[test]
fn gitignore_keeps_its_form() {
    let repo = Repo::empty("ignore-form");
    let add = |before: &str, name: &str| {
        repo.write(".gitignore", before);
        repo.repository.ignore(&[(RepoPath::new(name), false)]).unwrap();
        repo.read(".gitignore")
    };
    assert_eq!(add("a\r\nb\r\n", "new"), "a\r\nb\r\n/new\r\n");
    assert_eq!(add("a\nb", "new"), "a\nb\n/new\n");
    assert_eq!(add("", "new"), "/new\n");
    assert_eq!(add("/new\r\na\r\n", "new"), "/new\r\na\r\n");
    assert_eq!(add("a\n/new", "new"), "a\n/new");
    assert_eq!(std::fs::read_dir(repo.repository.root()).unwrap().count(), 2, "nothing is left beside it");
}

#[cfg(unix)]
#[test]
fn a_gitignore_link_is_not_followed() {
    let repo = Repo::empty("ignore-link");
    let outside = repo.folder.join("outside");
    std::fs::write(&outside, "mine\n").unwrap();
    std::os::unix::fs::symlink(&outside, repo.path(".gitignore")).unwrap();
    assert!(repo.repository.ignore(&[(RepoPath::new("a"), false)]).unwrap_err().message.contains("not a regular file"));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "mine\n");
}

#[test]
fn a_path_does_not_pass_for_a_commit() {
    let log = b"\x01aaa\0one\0Ada\x0010\0\0\nM\0\x01bbb\0A\0D\0R100\0old\0new\nline\0\0\x01ccc\0two\0Bob\x0020\0";
    let commits = parse_log(log);
    assert_eq!(commits.iter().map(|(commit, _)| (commit.hash.as_str(), commit.subject.as_str(), commit.time)).collect::<Vec<_>>(), [("aaa", "one", 10), ("ccc", "two", 20)]);
    assert_eq!(commits[0].1, [(Kind::Modified, RepoPath::new("\x01bbb")), (Kind::Added, RepoPath::new("D")), (Kind::Renamed, RepoPath::new("new\nline"))]);
    assert_eq!(one_line("a\nb\x01"), "a\u{fffd}b\u{fffd}");
}

#[test]
fn changelists_follow_the_changes() {
    let change = |path: &str, kind| Change::new(path.as_bytes(), kind);
    let path = |path: &str| RepoPath::new(path);
    let mut lists = Changelists::default();
    lists.follow(&[change("a", Kind::Modified), change("b", Kind::Modified), change("u", Kind::Unversioned)]);
    let second = lists.create(" Second ", "note").unwrap();
    assert_eq!((lists.create("Second", ""), lists.create("  ", "")), (None, None));
    lists.move_files([&path("b")], second);
    lists.set_active(second);
    // A rename stays, a new change goes to the active list.
    let renamed = Change { original: Some(path("a")), ..change("a2", Kind::Renamed) };
    lists.follow(&[renamed, change("b", Kind::Modified), change("c", Kind::Added)]);
    assert_eq!([path("a2"), path("b"), path("c")].map(|path| lists.list_of(&path)), [0, 1, 1]);
    assert_eq!(Changelists::from_value(&lists.to_value()), lists);
    assert!(lists.edit(second, "Other", ""));
    assert!(!lists.edit(second, DEFAULT_CHANGELIST, ""));
    assert!(lists.delete(second));
    assert_eq!((lists.active(), lists.list_of(&path("b")), lists.lists().len()), (0, 0, 1));
    assert!(!lists.delete(0));
    assert_eq!(Changelists::from_value(&serde_json::json!({ "lists": [{}] })), Changelists::default());
}

/// A repository with a bare remote `origin` beside it, `main` pushed.
fn with_remote(name: &str) -> Repo {
    let repo = Repo::with(name, &[("a", "1\n")]);
    let remote = repo.folder.join("remote.git");
    repo.git(&["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
    repo.git(&["remote", "add", "origin", remote.to_str().unwrap()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);
    repo
}

fn remote_log(repo: &Repo, branch: &str) -> String {
    repo.git(&["--git-dir", repo.folder.join("remote.git").to_str().unwrap(), "log", "--format=%s", branch])
}

fn push_request(outgoing: &Outgoing) -> PushRequest {
    PushRequest { branch: outgoing.branch.clone(), head: outgoing.head.clone(), target: outgoing.target.clone().unwrap(), tags: PushTags::None, set_upstream: !outgoing.has_upstream, force_with_lease: false }
}

#[test]
fn a_push_sends_the_listed_commits() {
    let repo = with_remote("push");
    repo.write("a", "2\n");
    repo.write("b c", "2\n");
    repo.commit(vec![repo.whole("a"), repo.whole("b c")]);
    let outgoing = repo.repository.outgoing(None).unwrap();
    assert_eq!((outgoing.branch.as_str(), outgoing.has_upstream, outgoing.missing, outgoing.more), ("main", true, 0, false));
    assert_eq!(outgoing.commits.len(), 1);
    assert_eq!(outgoing.commits[0].summary.subject, "second");
    assert_eq!(outgoing.commits[0].files, [(Kind::Modified, RepoPath::new("a")), (Kind::Added, RepoPath::new("b c"))]);
    let request = push_request(&outgoing);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "third"]);
    assert!(repo.repository.push(&request).unwrap_err().message.contains("has moved"));
    let outgoing = repo.repository.outgoing(None).unwrap();
    repo.repository.push(&push_request(&outgoing)).unwrap();
    assert_eq!(remote_log(&repo, "main"), "third\nsecond\nfirst");
    assert!(repo.repository.outgoing(None).unwrap().commits.is_empty());
}

#[test]
fn a_new_branch_goes_to_its_own_name_with_its_tags() {
    let repo = with_remote("push-branch");
    // Tracks another name: a push must not land on main.
    repo.git(&["checkout", "-q", "-b", "feature/x", "--track", "origin/main"]);
    repo.write("a", "2\n");
    repo.commit(vec![repo.whole("a")]);
    repo.git(&["tag", "-a", "v1", "-m", "v1"]);
    repo.git(&["tag", "light"]);
    let outgoing = repo.repository.outgoing(None).unwrap();
    let target = outgoing.target.as_ref().unwrap();
    assert_eq!((target.remote.as_str(), target.branch.as_str(), target.known, target.protected), ("origin", "feature/x", None, false));
    assert_eq!(outgoing.commits.len(), 1);
    repo.repository.push(&PushRequest { tags: PushTags::Following, set_upstream: true, ..push_request(&outgoing) }).unwrap();
    assert_eq!((remote_log(&repo, "feature/x"), remote_log(&repo, "main")), ("second\nfirst".to_owned(), "first".to_owned()));
    let remote = repo.folder.join("remote.git");
    assert_eq!(repo.git(&["--git-dir", remote.to_str().unwrap(), "tag"]), "v1");
    assert_eq!(repo.git(&["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/feature/x");
    repo.repository.push(&PushRequest { tags: PushTags::All, ..push_request(&repo.repository.outgoing(None).unwrap()) }).unwrap();
    assert_eq!(repo.git(&["--git-dir", remote.to_str().unwrap(), "tag"]), "light\nv1");
}

#[test]
fn a_push_uses_the_upstream_name_when_configured() {
    let repo = with_remote("push-upstream");
    repo.git(&["checkout", "-q", "-b", "topic"]);
    repo.git(&["push", "-q", "-u", "origin", "topic:published"]);
    repo.git(&["config", "push.default", "upstream"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    let request = push_request(&repo.repository.outgoing(None).unwrap());
    assert_eq!(request.target.branch, "published");
    repo.repository.push(&request).unwrap();
    assert_eq!(remote_log(&repo, "published"), "second\nfirst");
}

#[test]
fn a_push_distinguishes_the_current_branch_from_a_tag_of_the_same_name() {
    let repo = with_remote("push-ambiguous");
    repo.git(&["tag", "main"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    let request = push_request(&repo.repository.outgoing(None).unwrap());
    assert_eq!(request.branch, "main");
    repo.repository.push(&request).unwrap();
    assert_eq!(remote_log(&repo, "main"), "second\nfirst");
}

#[test]
fn a_push_with_a_conflicting_tag_leaves_the_remote_branch_in_place() {
    let repo = with_remote("push-conflicting-tag");
    repo.git(&["tag", "v1"]);
    repo.git(&["push", "-q", "origin", "v1"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    repo.git(&["tag", "-f", "v1"]);
    let request = PushRequest { tags: PushTags::All, ..push_request(&repo.repository.outgoing(None).unwrap()) };
    let error = repo.repository.push(&request).unwrap_err();
    assert!(!error.is_push_rejection(), "a rejected tag must not suggest forcing the branch");
    assert_eq!(remote_log(&repo, "main"), "first");
    assert_eq!(remote_log(&repo, "v1"), "first");
}

#[test]
fn a_push_refuses_a_new_destination_behind_the_same_remote_name() {
    let repo = with_remote("push-destination");
    repo.git(&["commit", "-q", "--allow-empty", "-m", "second"]);
    let request = push_request(&repo.repository.outgoing(None).unwrap());
    let other = repo.folder.join("elsewhere.git");
    let path = other.to_str().unwrap();
    repo.git(&["init", "-q", "--bare", "-b", "main", path]);
    repo.git(&["remote", "set-url", "--push", "origin", path]);
    assert!(repo.repository.push(&request).is_err());
    assert!(repo.git(&["--git-dir", path, "for-each-ref"]).is_empty());
    assert_eq!(remote_log(&repo, "main"), "first");
}

#[test]
fn a_push_cannot_succeed_on_the_strength_of_a_stale_tracking_ref() {
    let repo = with_remote("push-stale");
    repo.git(&["commit", "-q", "--allow-empty", "-m", "ours"]);
    let request = push_request(&repo.repository.outgoing(None).unwrap());
    repo.git(&["commit", "-q", "--amend", "--allow-empty", "-m", "theirs"]);
    repo.git(&["push", "-q", "origin", "main"]);
    repo.git(&["reset", "-q", "--hard", &request.head]);
    repo.git(&["update-ref", "refs/remotes/origin/main", &request.head]);
    assert!(repo.repository.push(&request).is_err());
    assert_eq!(remote_log(&repo, "main"), "theirs\nfirst");
}

#[test]
fn a_force_push_rechecks_the_default_branch() {
    let repo = with_remote("push-protected");
    repo.git(&["checkout", "-q", "-b", "release/v1"]);
    repo.git(&["push", "-q", "-u", "origin", "release/v1"]);
    repo.git(&["commit", "-q", "--amend", "-m", "rewritten"]);
    let request = PushRequest { force_with_lease: true, ..push_request(&repo.repository.outgoing(None).unwrap()) };
    assert!(!request.target.protected);
    repo.git(&["remote", "set-head", "origin", "release/v1"]);
    assert!(repo.repository.push(&request).unwrap_err().message.contains("protected branch"));
    assert_eq!(remote_log(&repo, "release/v1"), "first");
}

#[test]
fn force_with_lease_replaces_only_the_commit_it_showed() {
    let repo = with_remote("push-force");
    let protected = push_request(&repo.repository.outgoing(None).unwrap());
    assert!(repo.repository.push(&PushRequest { force_with_lease: true, ..protected }).unwrap_err().message.contains("protected branch"));
    repo.git(&["checkout", "-q", "-b", "topic"]);
    repo.git(&["push", "-q", "-u", "origin", "topic"]);
    repo.git(&["commit", "-q", "--amend", "-m", "rewritten"]);
    let outgoing = repo.repository.outgoing(None).unwrap();
    assert_eq!((outgoing.missing, outgoing.commits.len()), (1, 1));
    assert!(repo.repository.push(&push_request(&outgoing)).unwrap_err().is_push_rejection());
    // Someone else pushes meanwhile.
    let other = repo.folder.join("other");
    repo.git(&["clone", "-q", "-b", "topic", repo.folder.join("remote.git").to_str().unwrap(), other.to_str().unwrap()]);
    let at_other = |arguments: &[&str]| repo.git(&[&["-C", other.to_str().unwrap(), "-c", "user.name=Bob", "-c", "user.email=bob@example.com"], arguments].concat());
    at_other(&["commit", "-q", "--allow-empty", "-m", "theirs"]);
    at_other(&["push", "-q"]);
    let force = PushRequest { force_with_lease: true, ..push_request(&outgoing) };
    assert!(repo.repository.push(&force).is_err());
    assert_eq!(remote_log(&repo, "topic"), "theirs\nfirst");
    repo.git(&["fetch", "-q"]);
    let outgoing = repo.repository.outgoing(None).unwrap();
    assert_eq!(outgoing.missing, 2);
    repo.repository.push(&PushRequest { force_with_lease: true, ..push_request(&outgoing) }).unwrap();
    assert_eq!(remote_log(&repo, "topic"), "rewritten");
}

#[test]
fn a_push_needs_a_branch_and_a_remote() {
    let repo = Repo::with("push-none", &[("a", "1\n")]);
    assert_eq!(repo.repository.outgoing(None).unwrap().target, None);
    repo.git(&["checkout", "-q", "--detach"]);
    assert!(repo.repository.outgoing(None).unwrap_err().message.contains("detached"));
}

#[test]
fn paths() {
    let path = RepoPath::of(Path::new("/work"), Path::new("/work/a b/c.rs")).unwrap();
    assert_eq!((path.name(), path.folder(), path.label()), ("c.rs".into(), "a b".into(), "a b/c.rs".into()));
    assert_eq!(path.on_disk(Path::new("/work")), Path::new("/work/a b/c.rs"));
    assert_eq!(RepoPath::of(Path::new("/work"), Path::new("/other/c")), None);
    assert_eq!(RepoPath::new("top").folder(), "");
}
