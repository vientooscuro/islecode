//! Git Log's working copy, using separate, disposable repositories.

use super::*;

#[test]
fn the_working_copy_can_have_two_versions_of_one_file() {
    let repo = Repo::with("wip both", &[("a", "base"), ("gone", "base")]);
    repo.write("a", "staged");
    repo.git(&["add", "a"]);
    repo.write("a", "working");
    repo.write("new", "new");
    std::fs::remove_file(repo.path("gone")).unwrap();
    let work = repo.repository.working_changes().unwrap();
    assert_eq!(work.count, 3);
    assert_eq!(work.staged.len(), 1);
    assert_eq!(work.unstaged.len(), 3);
    assert_eq!(work.staged[0].path, RepoPath::new("a"));
    assert_eq!(work.unstaged[0].path, work.staged[0].path);
    assert_eq!(work.unstaged[1].kind, Kind::Deleted);
    assert_eq!(work.unstaged[2].kind, Kind::Unversioned);
    repo.repository.commit_staged(&work, "Take the index", false).unwrap();
    assert_eq!(repo.committed("a"), "staged");
    assert_eq!(repo.read("a"), "working");
    assert_eq!(repo.short_status(), " M a\n D gone\n?? new");
    assert_eq!(repo.git(&["log", "-1", "--format=%s"]), "Take the index");
}

#[test]
fn staging_and_unstaging_are_literal_and_leave_the_disk_alone() {
    let repo = Repo::with("wip literal", &[("a[0]", "base"), ("a0", "base")]);
    for path in ["a[0]", "a0"] {
        repo.write(path, "working");
    }
    let changes = || repo.repository.working_changes().unwrap();
    let first = changes();
    let path = first.unstaged.iter().position(|change| change.path == RepoPath::new("a[0]")).unwrap();
    repo.repository.toggle_stage(&first, ChangeSet::Unstaged, Some(path)).unwrap();
    assert_eq!(repo.git(&["show", ":a[0]"]), "working");
    assert_eq!(repo.git(&["show", ":a0"]), "base");
    let staged = changes();
    repo.write("a[0]", "later");
    assert!(repo.repository.toggle_stage(&staged, ChangeSet::Staged, Some(0)).is_err());
    assert_eq!(repo.git(&["show", ":a[0]"]), "working");
    repo.repository.toggle_stage(&changes(), ChangeSet::Staged, Some(0)).unwrap();
    assert_eq!(repo.git(&["show", ":a[0]"]), "base");
    assert_eq!(repo.read("a[0]"), "later");
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    assert_eq!(repo.git(&["show", ":a0"]), "working");
    assert_eq!(repo.git(&["show", ":a[0]"]), "later");
    repo.repository.toggle_stage(&changes(), ChangeSet::Staged, None).unwrap();
    assert_eq!(changes().staged.len(), 0);
    assert_eq!(changes().unstaged.len(), 2);
}

#[cfg(unix)]
#[test]
fn a_post_index_hook_cannot_expand_a_single_file_stage() {
    let repo = Repo::with("wip index hook", &[("a", "first"), ("b", "second")]);
    repo.write("a", "selected");
    repo.write("b", "other");
    let shown = repo.repository.working_changes().unwrap();
    let before = repo.git(&["ls-files", "-s"]);
    repo.hook("post-index-change", "if test ! -e .git/ran; then touch .git/ran; git add b; fi");
    assert!(repo.repository.toggle_stage(&shown, ChangeSet::Unstaged, Some(0)).is_err());
    assert!(repo.path(".git/ran").exists());
    assert_eq!(repo.git(&["ls-files", "-s"]), before);
    assert_eq!(repo.read("b"), "other");
}

#[test]
fn unstage_preserves_a_hidden_staged_version() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let repo = Repo::with(&format!("wip hidden {flag}"), &[("a", "base"), ("b", "base")]);
        repo.write("a", "index only");
        repo.write("b", "visible");
        repo.git(&["add", "a", "b"]);
        let shown = repo.repository.working_changes().unwrap();
        repo.git(&["update-index", flag, "a"]);
        repo.write("a", "later");
        for selected in [Some(0), None] {
            let error = repo.repository.toggle_stage(&shown, ChangeSet::Staged, selected).unwrap_err();
            assert!(error.message.contains("Git hides changes"), "{error}");
        }
        repo.repository.toggle_stage(&shown, ChangeSet::Staged, Some(1)).unwrap();
        assert_eq!(repo.git(&["show", ":b"]), "base");
        assert_eq!(repo.git(&["show", ":a"]), "index only");
        assert_eq!(repo.read("a"), "later");
    }
}

#[test]
fn staged_files_that_are_missing_from_disk_are_not_lost() {
    let repo = Repo::with("wip absent", &[("old", TEN)]);
    repo.git(&["mv", "old", "moved"]);
    repo.write("added", "index only");
    repo.git(&["add", "added"]);
    for name in ["moved", "added"] {
        std::fs::remove_file(repo.path(name)).unwrap();
    }
    let changes = repo.repository.working_changes().unwrap();
    assert_eq!(changes.count, 2);
    assert_eq!(changes.staged[0].kind, Kind::Added);
    assert_eq!(changes.staged[1].kind, Kind::Renamed);
    assert_eq!(changes.staged[1].original, Some(RepoPath::new("old")));
    assert_eq!(changes.unstaged.len(), 2);
    assert!(changes.unstaged.iter().all(|change| change.kind == Kind::Deleted));
    repo.repository.commit_staged(&changes, "Renamed and added", false).unwrap();
    assert_eq!(repo.committed("added"), "index only");
    assert_eq!(repo.committed("moved"), TEN);
    assert_eq!(repo.short_status(), " D added\n D moved");
}

#[test]
fn unstage_restores_both_sides_of_a_rename_and_never_rewrites_the_files() {
    let repo = Repo::with("wip renamed", &[("old", TEN)]);
    repo.git(&["mv", "old", "new"]);
    repo.write("new", "working");
    let changes = repo.repository.working_changes().unwrap();
    assert_eq!(changes.staged[0].kind, Kind::Renamed);
    assert_eq!(changes.unstaged[0].kind, Kind::Modified);
    repo.repository.toggle_stage(&changes, ChangeSet::Staged, Some(0)).unwrap();
    assert_eq!(repo.git(&["show", ":old"]), TEN.trim_end());
    assert_eq!(repo.short_status(), " D old\n?? new");
    assert_eq!(repo.read("new"), "working");
}

#[test]
fn stage_all_round_trips_a_file_directory_change_atomically() {
    let repo = Repo::with("wip directory", &[("folder", "original")]);
    std::fs::remove_file(repo.path("folder")).unwrap();
    repo.write("folder/file", "new");
    let changes = || repo.repository.working_changes().unwrap();
    let before = changes();
    let old = repo.git(&["ls-files", "-s"]);
    let path = before.unstaged.iter().position(|change| change.path == RepoPath::new("folder/file")).unwrap();
    assert!(repo.repository.toggle_stage(&before, ChangeSet::Unstaged, Some(path)).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), old);
    repo.repository.toggle_stage(&before, ChangeSet::Unstaged, None).unwrap();
    assert_eq!(repo.git(&["show", ":folder/file"]), "new");
    let staged = changes();
    let index = repo.git(&["ls-files", "-s"]);
    let parent = staged.staged.iter().position(|change| change.kind == Kind::Deleted).unwrap();
    assert!(repo.repository.toggle_stage(&staged, ChangeSet::Staged, Some(parent)).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), index);
    repo.repository.toggle_stage(&staged, ChangeSet::Staged, None).unwrap();
    assert_eq!(repo.git(&["ls-files", "-s"]), old);
    assert_eq!(repo.read("folder/file"), "new");
}

#[test]
fn unstaging_a_child_cannot_destroy_its_staged_parent() {
    let repo = Repo::with("wip parent", &[("folder/child", "original")]);
    repo.git(&["rm", "-q", "folder/child"]);
    repo.write("folder", "staged only");
    repo.git(&["add", "folder"]);
    repo.write("folder", "later");
    let staged = repo.repository.working_changes().unwrap();
    let child = staged.staged.iter().position(|change| change.kind == Kind::Deleted).unwrap();
    assert!(repo.repository.toggle_stage(&staged, ChangeSet::Staged, Some(child)).is_err());
    assert_eq!(repo.git(&["show", ":folder"]), "staged only");
    assert_eq!(repo.read("folder"), "later");
}

#[test]
fn only_a_changed_gitlink_or_its_deletion_is_stageable() {
    let repo = Repo::with("wip gitlink", &[("a", "base")]);
    let library = Repo::with("wip library", &[("l", "one")]);
    repo.git(&["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.repository.root().to_str().unwrap(), "lib"]);
    repo.git(&["commit", "-q", "-m", "library"]);
    let changes = || repo.repository.working_changes().unwrap();
    repo.write("lib/l", "two");
    assert_eq!(changes().count, 0);
    repo.git(&["-C", "lib", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-a", "-m", "second"]);
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    repo.write("lib/l", "newer");
    assert_eq!(changes().staged.len(), 1);
    assert!(changes().unstaged.is_empty());
    std::fs::rename(repo.path("lib"), repo.folder.join("away")).unwrap();
    repo.repository.toggle_stage(&changes(), ChangeSet::Staged, None).unwrap();
    assert_eq!(changes().unstaged[0].kind, Kind::Deleted);
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    assert_eq!(changes().staged[0].kind, Kind::Deleted);
}

#[test]
fn stage_and_commit_stop_when_the_reviewed_files_or_branch_change() {
    let repo = Repo::with("wip stale", &[("a", "base")]);
    repo.write("a", "working");
    let changes = || repo.repository.working_changes().unwrap();
    let old = changes();
    repo.write("a", "other");
    assert!(repo.repository.toggle_stage(&old, ChangeSet::Unstaged, Some(0)).is_err());
    assert_eq!(repo.git(&["show", ":a"]), "base");
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    let shown = changes();
    repo.write("b", "unreviewed");
    repo.git(&["add", "b"]);
    assert!(repo.repository.commit_staged(&shown, "Stale", false).is_err());
    let shown = changes();
    repo.git(&["switch", "-q", "-c", "other"]);
    assert!(repo.repository.toggle_stage(&shown, ChangeSet::Staged, None).is_err());
    assert!(repo.repository.commit_staged(&shown, "Stale branch", false).is_err());
    assert_eq!(repo.git(&["log", "--format=%s"]), "first");
    assert_eq!(repo.git(&["show", ":b"]), "unreviewed");
}

#[test]
fn the_working_copy_supports_a_first_commit_and_amend() {
    let repo = Repo::empty("wip first");
    let changes = || repo.repository.working_changes().unwrap();
    repo.write("a", "first");
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    repo.repository.toggle_stage(&changes(), ChangeSet::Staged, None).unwrap();
    assert_eq!(repo.short_status(), "?? a");
    repo.repository.toggle_stage(&changes(), ChangeSet::Unstaged, None).unwrap();
    repo.repository.commit_staged(&changes(), "New project\n\nOriginal", false).unwrap();
    assert_eq!(changes().count, 0);
    repo.repository.commit_staged(&changes(), "Initial\n\nRevised", true).unwrap();
    assert_eq!(repo.git(&["log", "--format=%B"]), "Initial\n\nRevised");
    assert_eq!(repo.git(&["rev-list", "--count", "HEAD"]), "1");
    assert_eq!(repo.committed("a"), "first");
}

#[cfg(unix)]
#[test]
fn commit_staged_rejects_hooks_that_expand_the_selection() {
    let repo = Repo::with("wip hook", &[("a", "base"), ("b", "base")]);
    repo.write("a", "staged");
    repo.git(&["add", "a"]);
    repo.write("a", "working");
    repo.write("b", "private");
    let changes = repo.repository.working_changes().unwrap();
    repo.hook("pre-commit", "git add -A");
    let before = repo.git(&["ls-files", "-s"]);
    assert!(repo.repository.commit_staged(&changes, "Only a", false).is_err());
    assert_eq!(repo.git(&["ls-files", "-s"]), before);
    assert_eq!(repo.git(&["log", "--format=%s"]), "first");
    assert_eq!(repo.read("a"), "working");
    repo.no_leftovers();
}

#[test]
fn working_copy_actions_respect_conflicts_protection_and_foreign_locks() {
    let repo = merging("wip conflict");
    repo.repository.run(&GitCommand::new(["merge", "side"])).unwrap_err();
    let changes = repo.repository.working_changes().unwrap();
    assert_eq!(changes.conflicts.len(), 1);
    assert!(repo.repository.toggle_stage(&changes, ChangeSet::Unstaged, None).is_err());
    assert!(repo.repository.commit_staged(&changes, "Partial merge", false).is_err());
    let repo = with_remote("wip protected");
    let changes = repo.repository.working_changes().unwrap();
    assert!(repo.repository.commit_staged(&changes, "Rewrite published", true).is_err());
    repo.write("new", "first");
    let changes = repo.repository.working_changes().unwrap();
    repo.write(".git/index.lock", "owned by git");
    assert!(repo.repository.toggle_stage(&changes, ChangeSet::Unstaged, None).is_err());
    assert_eq!(repo.read(".git/index.lock"), "owned by git");
}
