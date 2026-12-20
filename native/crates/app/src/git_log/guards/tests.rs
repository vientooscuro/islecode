//! What an action must not destroy, rewrite or leave behind without a word. Each case was first seen to fail.

use std::sync::Arc;

use super::super::actions::*;
use super::super::tests::{TestRepository, conflicting, line, undo_of};
use super::super::*;
use super::Losses;

fn refused<T: std::fmt::Debug>(result: Result<T, GitError>, named: &str) {
    let message = result.unwrap_err().message;
    assert!(message.contains(named), "{named}: {message}");
}

/// Goes on as the window does once the user has read what is lost.
fn proceed(repository: &Repository, operation: Operation, how: Continuation) -> Result<Outcome, GitError> {
    repository.proceed_losing(operation, how, &repository.losses(operation, how)?)
}

#[test]
fn a_hard_reset_keeps_untracked_files_where_tracked_ones_were() {
    let (test, ids) = line("in place");
    test.commit("d/x", "x", "folder");
    let tip = test.head();
    let repository = test.open();
    std::fs::remove_file(test.root.join("one")).unwrap();
    test.write("one/x", "mine");
    for stash in [false, true] {
        refused(repository.reset_discarding(ids[3], &repository.uncommitted().unwrap(), stash), "one/x");
        assert_eq!((test.read("one/x").as_str(), test.head()), ("mine", tip));
    }
    std::fs::remove_dir_all(test.root.join("one")).unwrap();
    test.git(&["checkout", "--", "one"]);

    std::fs::remove_dir_all(test.root.join("d")).unwrap();
    test.write("d", "mine");
    for stash in [false, true] {
        refused(repository.reset_discarding(ids[3], &repository.uncommitted().unwrap(), stash), "d");
        assert_eq!((test.read("d").as_str(), test.head()), ("mine", tip));
    }
    std::fs::remove_file(test.root.join("d")).unwrap();
    test.git(&["checkout", "--", "d"]);

    // The old place of a rename, taken by a new file.
    test.git(&["mv", "two", "moved"]);
    test.write("two", "mine");
    refused(repository.reset_discarding(ids[3], &repository.uncommitted().unwrap(), false), "two");
    assert_eq!(test.read("two"), "mine");
}

#[test]
fn every_changed_file_is_named_after_a_rename() {
    let test = TestRepository::new("rename");
    test.commit("a", "1\n2\n3\n", "a");
    test.commit("other.txt", "1", "other");
    test.git(&["mv", "a", "b"]);
    test.write("other.txt", "2");
    let files = test.open().uncommitted().unwrap();
    assert_eq!(files, ["a", "b", "other.txt"]);
}

#[cfg(unix)]
#[test]
fn a_backslash_in_a_name_is_not_a_directory_on_unix() {
    let (test, _) = line("backslash");
    let tip = test.commit(r"one\two", "tracked", "backslash");
    std::fs::remove_file(test.root.join(r"one\two")).unwrap();
    test.write(r"one\two/local", "mine");
    let repository = test.open();
    let files = repository.uncommitted().unwrap();
    refused(repository.reset_discarding(tip, &files, false), r"one\two/local");
    assert_eq!((test.read(r"one\two/local").as_str(), test.head()), ("mine", tip));
}

#[cfg(unix)]
#[test]
fn a_nested_checkout_does_not_replace_a_link_to_a_directory() {
    let test = TestRepository::new("link in parent");
    let base = test.commit("file", "a", "base");
    let tip = test.commit("new/deep/leaf", "b", "inside");
    test.git(&["reset", "--hard", &base.to_string()]);
    let outside = test.sibling("outside");
    std::fs::create_dir_all(outside.join("deep")).unwrap();
    let link = test.root.join("new");
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    refused(test.open().reset(tip, ResetMode::Hard), "new");
    assert_eq!(std::fs::read_link(link).unwrap(), outside);
    assert_eq!(test.head(), base);
    assert!(!outside.join("deep/leaf").exists());
}

#[cfg(unix)]
#[test]
fn a_path_that_cannot_be_displayed_is_not_replaced_by_a_different_name() {
    let (test, _) = line("raw name");
    let tip = test.head();
    let repository = test.open();
    // A raw name can be staged even on a file system that rejects it.
    let blob = test.git(&["rev-parse", "HEAD:one"]);
    let mut info = format!("100644 {blob}\traw-").into_bytes();
    info.extend([0xff, 0]);
    repository.run(GitCommand::new(["update-index", "-z", "--index-info"]).input(info)).unwrap();
    let before = repository.run(GitCommand::query(["ls-files", "--stage", "-z"])).unwrap();
    let reset = repository.uncommitted().and_then(|files| repository.reset_discarding(tip, &files, false));
    refused(reset.map(drop), "UTF-8");
    assert_eq!(repository.run(GitCommand::query(["ls-files", "--stage", "-z"])).unwrap(), before);
    assert_eq!(test.head(), tip);
}

/// `below`, then two commits of one file, then one of its own; without the first the second does not apply.
fn vanishing(name: &str) -> (TestRepository, Vec<Oid>) {
    let test = TestRepository::new(name);
    let ids = [("f", "0\n", "base"), ("g", "g\n", "below"), ("f", "1\n", "one"), ("f", "2\n", "two"), ("h", "h\n", "three")].map(|(file, text, message)| test.commit(file, text, message));
    (test, ids.to_vec())
}

#[test]
fn a_vanished_commit_does_not_pass_its_message_or_changes_on() {
    let step = |id: Oid, action: StepAction| Step { id, action };
    for skip in [true, false] {
        for joined in [false, true] {
            let (test, ids) = vanishing("vanish");
            let repository = test.open();
            let second = if joined { [step(ids[3], StepAction::Pick), step(ids[4], StepAction::Squash)] } else { [step(ids[3], StepAction::Reword("two again".into())), step(ids[4], StepAction::Pick)] };
            let steps: Vec<Step> = [step(ids[2], StepAction::Drop)].into_iter().chain(second).collect();
            let Outcome::Stopped(_) = repository.rebase_steps(&steps).unwrap() else { panic!("two needs one") };
            if !skip {
                // Resolved to what is already there: nothing is left of the commit.
                test.write("f", "0\n");
                test.git(&["add", "f"]);
                if joined {
                    test.git(&["rm", "-q", "--cached", "--ignore-unmatch", "h"]);
                }
            }
            let outcome = proceed(&repository, Operation::Rebase, if skip { Continuation::Skip } else { Continuation::Continue }).unwrap();
            assert!(matches!(outcome, Outcome::Done(_)), "{outcome:?}");
            let expected = if joined { vec!["below", "base"] } else { vec!["three", "below", "base"] };
            assert_eq!((test.subjects(), skip, joined), (expected.into_iter().map(str::to_owned).collect::<Vec<_>>(), skip, joined));
            assert_eq!(test.git(&["rev-parse", if joined { "HEAD" } else { "HEAD~1" }]), ids[1].to_string(), "the commit below is the same one");
        }
    }
}

#[test]
fn no_branch_moves_while_an_operation_waits() {
    let (test, main, side) = conflicting("busy");
    test.git(&["branch", "other", &side.to_string()]);
    let repository = test.open();
    repository.merge("refs/heads/side").unwrap();
    // Resolved as ours: a checkout could now leave without a conflict.
    test.git(&["checkout", "--ours", "--", "file"]);
    test.git(&["add", "file"]);
    let merge_head = test.git(&["rev-parse", "MERGE_HEAD"]);
    refused(repository.check_out_commit(main, &[]).map(drop), "in progress");
    refused(repository.check_out("refs/heads/other", &[]).map(drop), "in progress");
    refused(repository.create_branch("new", main, true, &[]), "in progress");
    refused(repository.rename_branch("refs/heads/other", "renamed"), "in progress");
    refused(repository.delete("refs/heads/other", side), "in progress");
    refused(repository.update("refs/heads/main").map(drop), "in progress");
    refused(repository.reset_discarding(main, &[], false).map(drop), "in progress");
    assert_eq!((test.git(&["rev-parse", "MERGE_HEAD"]), test.head()), (merge_head, main));
    assert_eq!(test.git(&["symbolic-ref", "HEAD"]), "refs/heads/main");
    proceed(&repository, Operation::Merge, Continuation::Abort).unwrap();
    for operation in [Operation::CherryPick, Operation::Rebase] {
        match operation {
            Operation::CherryPick => repository.cherry_pick(&[side]).unwrap(),
            _ => repository.rebase_onto("refs/heads/side").unwrap(),
        };
        test.git(&["checkout", "--ours", "--", "file"]);
        test.git(&["add", "file"]);
        let at = test.head();
        refused(repository.check_out("refs/heads/other", &[]), "in progress");
        refused(repository.create_branch("new", main, true, &[]), "in progress");
        assert_eq!((test.head(), repository.stopped().unwrap().unwrap().operation), (at, operation));
        proceed(&repository, operation, Continuation::Abort).unwrap();
    }
}

#[test]
fn a_file_of_another_case_or_of_a_nested_repository_is_not_overwritten() {
    let test = TestRepository::new("case");
    test.commit(".gitignore", ".env\n.ENV\nnested\n", "ignore");
    let base = test.commit("readme", "r", "readme");
    test.git(&["checkout", "-q", "-b", "side"]);
    test.write(".env", "theirs");
    test.git(&["add", "-f", ".env"]);
    let env = test.commit_staged(".env");
    test.git(&["checkout", "-q", "-b", "deep", &base.to_string()]);
    test.write("nested/file", "theirs");
    test.git(&["add", "-f", "nested/file"]);
    let nested = test.commit_staged("nested");
    test.git(&["checkout", "-q", "main"]);
    let repository = test.open();

    test.write("nested/file", "mine");
    test.git(&["init", "-q", "nested"]);
    refused(repository.check_out_commit(nested, &[]), "nested/file");
    refused(repository.reset(nested, ResetMode::Hard).map(drop), "nested/file");
    assert_eq!((test.read("nested/file").as_str(), test.head()), ("mine", base));

    if test.git(&["config", "--get", "--default", "false", "core.ignorecase"]) == "true" {
        test.write(".ENV", "mine");
        refused(repository.check_out_commit(env, &[]), ".env");
        refused(repository.merge("refs/heads/side").map(drop), ".env");
        assert_eq!((test.read(".ENV").as_str(), test.head()), ("mine", base));
        std::fs::remove_file(test.root.join(".ENV")).unwrap();
    }
    // A tracked file that only changes its case is no one's loss.
    test.git(&["checkout", "-q", "-b", "renamed"]);
    test.git(&["mv", "-f", "readme", "README"]);
    test.commit_staged("README");
    test.git(&["checkout", "-q", "main"]);
    repository.check_out("refs/heads/renamed", &[]).unwrap();
    assert_eq!(test.read("README"), "r");
}

#[test]
fn commits_of_a_detached_head_are_not_left_behind() {
    let (test, ids) = line("detached");
    test.git(&["checkout", "-q", "--detach"]);
    let own = test.commit("own", "x", "own");
    let repository = test.open();
    refused(repository.check_out("refs/heads/main", &[]).map(drop), "own");
    refused(repository.check_out_commit(ids[0], &[]), "own");
    refused(repository.create_branch("new", ids[0], true, &[]), "own");
    assert_eq!(test.head(), own);
    // A branch at HEAD, or above it, takes them along.
    repository.create_branch("kept", own, true, &[]).unwrap();
    repository.check_out("refs/heads/main", &[]).unwrap();
}

#[test]
fn a_worktree_is_not_removed_with_what_only_it_has() {
    let test = TestRepository::new("worktree");
    test.commit(".gitignore", ".env\n", "ignore");
    let repository = test.open();
    let path = test.sibling("second");
    repository.add_worktree(&path, "second").unwrap();
    std::fs::write(path.join(".env"), "mine").unwrap();
    refused(repository.remove_worktree(&path, &Losses::default()), ".env");
    assert!(path.join(".env").exists());
    std::fs::remove_file(path.join(".env")).unwrap();

    let second = Repository::open(GitRunner::new("git", &path, Arc::default())).unwrap();
    second.query(["checkout", "-q", "--detach"]).unwrap();
    second.run(GitCommand::new(["commit", "-q", "--allow-empty", "-m", "only here"])).unwrap();
    refused(repository.remove_worktree(&path, &Losses::default()), "only here");
    assert!(path.exists());
    second.query(["branch", "kept"]).unwrap();
    repository.remove_worktree(&path, &Losses::default()).unwrap();
}

#[test]
fn skip_and_abort_name_what_they_discard() {
    let (test, main, side) = conflicting("discards");
    let later = test.commit("later", "x", "later");
    let repository = test.open();
    repository.cherry_pick(&[side]).unwrap();
    test.write("later", "resolved by hand");
    for how in [Continuation::Skip, Continuation::Abort] {
        refused(repository.proceed(Operation::CherryPick, how), "later");
        assert_eq!(test.read("later"), "resolved by hand");
    }
    test.git(&["cherry-pick", "--abort"]);
    test.git(&["reset", "-q", "--hard", &later.to_string()]);

    // A commit made by hand while the rebase waits goes with an abort.
    repository.rebase_onto("refs/heads/side").unwrap();
    test.write("file", "both\n");
    test.git(&["add", "file"]);
    test.git(&["commit", "-q", "-m", "by hand"]);
    refused(repository.proceed(Operation::Rebase, Continuation::Abort), "by hand");
    assert!(test.subjects().contains(&"by hand".to_owned()));
    let _ = main;
}

#[test]
fn a_rebase_does_not_flatten_a_merge() {
    let (test, ids) = line("merges");
    test.git(&["checkout", "-q", "-b", "feature", &ids[1].to_string()]);
    test.commit("feature", "x", "feature");
    test.git(&["checkout", "-q", "-b", "topic"]);
    test.commit("topic", "x", "topic");
    test.git(&["checkout", "-q", "feature"]);
    test.git(&["merge", "-q", "--no-ff", "--no-edit", "topic"]);
    let tip = test.head();
    refused(test.open().rebase_onto("refs/heads/main").map(drop), "merge");
    assert_eq!(test.head(), tip);
}

#[test]
fn a_rebase_moves_no_other_branch() {
    let (test, ids) = line("update refs");
    test.git(&["config", "rebase.updateRefs", "true"]);
    test.git(&["checkout", "-q", "-b", "feature", &ids[1].to_string()]);
    let below = test.commit("feature", "x", "feature");
    test.git(&["branch", "stacked"]);
    test.commit("more", "x", "more");
    let repository = test.open();
    let point = undo_of(repository.rebase_onto("refs/heads/main").unwrap());
    assert_eq!(test.git(&["rev-parse", "stacked"]), below.to_string());
    repository.undo(&point).unwrap();
    undo_of(repository.edit_message(below, "renamed").unwrap());
    assert_eq!(test.git(&["rev-parse", "stacked"]), below.to_string());
}

#[cfg(unix)]
#[test]
fn a_failing_hook_does_not_lose_the_message() {
    use std::os::unix::fs::PermissionsExt;
    let (test, ids) = line("hook message");
    let hook = test.root.join(".git/hooks/prepare-commit-msg");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repository = test.open();
    // Neither the last commit nor one before it.
    undo_of(repository.edit_message(ids[3], "typed for four").unwrap());
    // Before it the hook stops the picks above, with the typed message committed already.
    let Outcome::Stopped(_) = repository.edit_message(ids[0], "typed for one").unwrap() else { panic!("the hook fails the next pick") };
    assert_eq!(test.subjects(), ["typed for one"]);
    proceed(&repository, Operation::Rebase, Continuation::Abort).unwrap();
    assert_eq!(test.subjects(), ["typed for four", "three", "two", "one"]);
}

#[test]
fn a_file_marked_unchanged_keeps_its_content() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let (test, main, side) = conflicting("flagged");
        test.git(&["update-index", flag, "file"]);
        test.write("file", "mine\n");
        let repository = test.open();
        for result in [repository.check_out_commit(side, &[]), repository.reset(side, ResetMode::Hard).map(drop), repository.merge("refs/heads/side").map(drop)] {
            refused(result, "marked as unchanged: file");
            assert_eq!((test.read("file").as_str(), test.head()), ("mine\n", main));
        }
    }
}

#[cfg(unix)]
#[test]
fn a_marked_path_keeps_a_changed_type_or_executable_bit() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let (test, main, side) = conflicting("hidden type");
        test.git(&["config", "core.filemode", "true"]);
        test.git(&["update-index", flag, "file"]);
        let path = test.root.join("file");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let repository = test.open();
        refused(repository.reset(side, ResetMode::Hard), "marked as unchanged: file");
        assert_ne!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o100, 0);
        std::fs::remove_file(&path).unwrap();
        symlink("missing", &path).unwrap();
        refused(repository.reset(side, ResetMode::Hard), "marked as unchanged: file");
        assert_eq!(std::fs::read_link(&path).unwrap(), std::path::Path::new("missing"));
        assert_eq!(test.head(), main);
    }
}

#[test]
fn resuming_a_pick_rechecks_ignored_files_created_while_stopped() {
    let test = TestRepository::new("resume rename");
    test.git(&["config", "merge.directoryRenames", "true"]);
    test.commit(".gitignore", "new/local\n", "ignore");
    test.commit("old/a", "a\na\na\n", "a");
    test.commit("file", "base", "base");
    test.git(&["checkout", "-q", "-b", "side"]);
    let first = test.commit("file", "side", "conflict");
    let next = test.commit("old/local", "theirs", "add");
    test.git(&["checkout", "-q", "main"]);
    test.git(&["mv", "old", "new"]);
    let main = test.commit("file", "main", "rename");
    let repository = test.open();
    assert!(matches!(repository.cherry_pick(&[next, first]).unwrap(), Outcome::Stopped(_)));
    test.write("file", "both");
    test.git(&["add", "file"]);
    test.write("new/local", "mine");
    for how in [Continuation::Continue, Continuation::Skip] {
        refused(proceed(&repository, Operation::CherryPick, how), "new/local");
        assert_eq!((test.read("new/local").as_str(), test.head()), ("mine", main));
        assert_eq!(test.git(&["show", ":file"]), "both");
        assert_eq!(repository.stopped().unwrap().unwrap().operation, Operation::CherryPick);
    }
    std::fs::remove_file(test.root.join("new/local")).unwrap();
    proceed(&repository, Operation::CherryPick, Continuation::Continue).unwrap();
    assert_eq!(test.read("new/local"), "theirs");
}

#[test]
fn a_stash_or_head_does_not_count_as_a_branch() {
    let (test, ids) = line("only in");
    test.git(&["checkout", "-q", "-b", "gone"]);
    let own = test.commit("own", "x", "own");
    test.write("own", "y");
    test.git(&["stash", "push", "-q"]);
    test.git(&["checkout", "-q", "--detach"]);
    let subjects = |name: &str| test.open().only_in(name).unwrap().iter().map(|commit| commit.subject.to_string()).collect::<Vec<_>>();
    assert_eq!(subjects("refs/heads/gone"), ["own"], "the stash and a detached HEAD are there too");
    test.git(&["tag", "v1", &own.to_string()]);
    assert!(subjects("refs/heads/gone").is_empty());
    assert_eq!(test.head(), own);
    let _ = ids;
}

#[test]
fn a_merge_into_a_renamed_folder_keeps_the_ignored_file_there() {
    let test = TestRepository::new("folder rename");
    test.git(&["config", "merge.directoryRenames", "true"]);
    test.commit(".gitignore", "new/local\n", "ignore");
    test.commit("old/a", "a\na\na\n", "a");
    test.git(&["checkout", "-q", "-b", "side"]);
    test.git(&["mv", "old", "new"]);
    test.commit_staged("rename the folder");
    test.git(&["checkout", "-q", "main"]);
    let tip = test.commit("old/local", "theirs", "a file in the old folder");
    test.write("new/local", "mine");
    refused(test.open().merge("refs/heads/side").map(drop), "new/local");
    assert_eq!((test.read("new/local").as_str(), test.head()), ("mine", tip));
    #[cfg(unix)]
    {
        refused(without_merge_tree(&test).merge("refs/heads/side").map(drop), "merge-tree");
        assert_eq!((test.read("new/local").as_str(), test.head()), ("mine", tip));
    }
}

#[cfg(unix)]
fn without_merge_tree(test: &TestRepository) -> Repository {
    use std::os::unix::fs::PermissionsExt;
    let program = test.sibling("old git");
    std::fs::write(&program, "#!/bin/sh\nif [ \"$1\" = merge-tree ]; then exit 129; fi\nexec git \"$@\"\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    Repository::open(GitRunner::new(program.to_string_lossy(), &test.root, Arc::default())).unwrap()
}

#[cfg(unix)]
#[test]
fn an_older_git_can_squash_neighbors_but_explains_when_it_needs_merge_tree() {
    let (test, ids) = line("old git");
    let repository = without_merge_tree(&test);
    refused(repository.squash(&[ids[3], ids[1]], Some("joined")).map(drop), "2.38");
    assert_eq!(test.head(), ids[3]);
    assert!(test.git(&["status", "--porcelain"]).is_empty());
    repository.squash(&[ids[3], ids[2]], Some("joined")).unwrap();
    assert_eq!(test.subjects(), ["joined", "two", "one"]);
}

#[cfg(unix)]
#[test]
fn replay_without_a_preview_protects_files_outside_the_index() {
    let test = TestRepository::new("older replay");
    test.git(&["config", "merge.directoryRenames", "true"]);
    test.commit(".gitignore", "new/local\n", "ignore");
    test.commit("old/a", "a\na\na\n", "a");
    test.git(&["checkout", "-q", "-b", "side"]);
    let pick = test.commit("old/local", "theirs", "add");
    test.git(&["checkout", "-q", "main"]);
    test.git(&["mv", "old", "new"]);
    let main = test.commit_staged("rename");
    test.write("new/local", "mine");
    let repository = without_merge_tree(&test);
    refused(repository.cherry_pick(&[pick]), "merge-tree");
    assert_eq!((test.read("new/local").as_str(), test.head()), ("mine", main));
    std::fs::remove_file(test.root.join("new/local")).unwrap();
    repository.cherry_pick(&[pick]).unwrap();
    assert_eq!(test.read("new/local"), "theirs");
}

#[test]
fn a_stash_that_held_nothing_is_not_a_stash() {
    let (test, ids) = line("stash");
    test.git(&["init", "-q", "-b", "main", "module"]);
    let module = test.root.join("module");
    let inside = Repository::open(GitRunner::new("git", &module, Arc::default())).unwrap();
    for (key, value) in [("user.name", "Ann"), ("user.email", "ann@example.com"), ("commit.gpgsign", "false")] {
        inside.query(["config", key, value]).unwrap();
    }
    std::fs::write(module.join("m"), "1").unwrap();
    inside.query(["add", "m"]).unwrap();
    inside.run(GitCommand::new(["commit", "-q", "-m", "m"])).unwrap();
    test.git(&["add", "module"]);
    let tip = test.commit_staged("module");
    std::fs::write(module.join("m"), "mine").unwrap();
    let repository = test.open();
    let files = repository.uncommitted().unwrap();
    assert_eq!(files, ["module"]);
    for stash in [true, false] {
        refused(repository.reset_discarding(ids[0], &files, stash).map(drop), "module");
        assert_eq!((std::fs::read_to_string(module.join("m")).unwrap().as_str(), test.head()), ("mine", tip));
    }
}

#[test]
fn a_mixed_reset_keeps_a_staged_version_that_only_the_index_has() {
    let (test, ids) = line("staged");
    test.write("one", "staged");
    test.git(&["add", "one"]);
    test.write("one", "on disk");
    for mode in [ResetMode::Mixed, ResetMode::Keep] {
        refused(test.open().reset(ids[2], mode).map(drop), "one");
        assert_eq!((test.git(&["show", ":one"]).as_str(), test.head()), ("staged", ids[3]));
        assert_eq!(test.read("one"), "on disk");
    }
}

#[test]
fn undo_keeps_unrelated_staged_work_after_a_reset() {
    let (test, ids) = line("undo staged");
    let repository = test.open();
    let point = undo_of(repository.reset(ids[2], ResetMode::Hard).unwrap());
    test.write("one", "staged");
    test.git(&["add", "one"]);
    test.write("one", "on disk");
    refused(repository.undo(&point), "one");
    assert_eq!((test.git(&["show", ":one"]).as_str(), test.head()), ("staged", ids[2]));
    assert_eq!(test.read("one"), "on disk");
    test.git(&["update-index", "--assume-unchanged", "one"]);
    refused(repository.undo(&point), "one");
    assert_eq!(test.git(&["show", ":one"]), "staged");
}

#[test]
fn an_absent_sparse_file_can_have_an_index_only_version() {
    let (test, ids) = line("sparse staged");
    test.write("one", "staged");
    test.git(&["add", "one"]);
    test.git(&["update-index", "--skip-worktree", "one"]);
    std::fs::remove_file(test.root.join("one")).unwrap();
    refused(test.open().reset(ids[2], ResetMode::Mixed), "one");
    assert_eq!((test.git(&["show", ":one"]).as_str(), test.head()), ("staged", ids[3]));
}

#[test]
fn messages_that_start_with_a_hash_stay_whole() {
    let (test, main, side) = conflicting("hash");
    let repository = test.open();
    repository.create_tag("v1", main, "# heading\n\nbody").unwrap();
    assert_eq!(test.git(&["tag", "-l", "--format=%(contents)", "v1"]).trim(), "# heading\n\nbody");
    test.git(&["checkout", "-q", "side"]);
    let side = { test.git(&["commit", "-q", "--amend", "--cleanup=verbatim", "-m", "# side\n\n# more"]); let _ = side; test.head() };
    test.git(&["checkout", "-q", "main"]);
    let resolve = |text: &str| {
        test.write("file", text);
        test.git(&["add", "file"]);
    };
    repository.cherry_pick(&[side]).unwrap();
    resolve("both\n");
    proceed(&repository, Operation::CherryPick, Continuation::Continue).unwrap();
    assert_eq!(test.git(&["log", "-1", "--format=%B"]).trim(), "# side\n\n# more");
    test.git(&["checkout", "-q", "side"]);
    repository.rebase_onto("refs/heads/main").unwrap();
    resolve("all three\n");
    proceed(&repository, Operation::Rebase, Continuation::Continue).unwrap();
    assert_eq!(test.git(&["log", "-1", "--format=%B"]).trim(), "# side\n\n# more");
    test.git(&["checkout", "-q", "-b", "reverted"]);
    test.commit("file", "four\n", "four");
    repository.revert(&[Oid::parse(&test.git(&["rev-parse", "HEAD~1"])).unwrap()]).unwrap();
    resolve("five\n");
    proceed(&repository, Operation::Revert, Continuation::Continue).unwrap();
    let message = test.git(&["log", "-1", "--format=%B"]);
    assert!(message.starts_with("Revert \"# side") && !message.contains("Conflicts:"), "{message}");
}

#[test]
fn a_merge_commits_whatever_the_configuration_says() {
    let (test, _) = line("squash option");
    test.git(&["checkout", "-q", "-b", "side", "HEAD~1"]);
    let side = test.commit("side", "x", "side");
    test.git(&["checkout", "-q", "main"]);
    test.git(&["config", "branch.main.mergeOptions", "--squash"]);
    test.git(&["config", "merge.autoStash", "true"]);
    undo_of(test.open().merge("refs/heads/side").unwrap());
    assert_eq!(test.git(&["rev-parse", "HEAD^2"]), side.to_string());
}

#[test]
fn applying_mail_is_not_a_rebase() {
    let (test, _, side) = conflicting("mail");
    let repository = test.open();
    let patch = repository.create_patch(&[side]).unwrap();
    assert!(repository.run(GitCommand::new(["am"]).input(patch)).is_err());
    let stopped = repository.stopped().unwrap().unwrap();
    assert_eq!(stopped.operation.label(), "Patch");
    let tip = test.head();
    proceed(&repository, stopped.operation, Continuation::Abort).unwrap();
    assert_eq!((repository.stopped().unwrap(), test.head()), (None, tip));
}

#[test]
fn a_branch_name_of_another_case_is_taken() {
    let (test, ids) = line("names");
    if test.git(&["config", "--get", "--default", "false", "core.ignorecase"]) != "true" {
        return;
    }
    test.git(&["branch", "Feature/one"]);
    test.git(&["pack-refs", "--all"]);
    let repository = test.open();
    refused(repository.create_branch("feature/one", ids[0], false, &[]), "Feature/one");
    refused(repository.add_worktree(&test.sibling("case"), "feature/one"), "Feature/one");
    repository.rename_branch("refs/heads/Feature/one", "feature/one").unwrap();
    assert_eq!(test.git(&["branch", "--list", "--format=%(refname:short)", "feature/*"]), "feature/one");
}
