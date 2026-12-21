use super::*;
use crate::git_log::tests::TestRepository;

const KEY: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn detached_task_recovers_without_inheriting_or_modifying_local_edits() {
    let repo = TestRepository::new("agent-detached");
    let base = repo.commit("dir/a.txt", "base", "base");
    repo.write("dir/a.txt", "staged");
    repo.git(&["add", "dir/a.txt"]);
    repo.write("dir/a.txt", "unstaged");
    assert!(Tree::create(&repo.root.join("dir"), KEY).is_err());
    assert!(Tree::create(&repo.root, "../escape").is_err());
    let tree = Tree::create(&repo.root, KEY).unwrap();
    assert_eq!(registered_path(&repo.root, KEY).as_ref(), Some(&tree.path));
    assert_eq!(tree.base, base.to_string());
    assert_eq!(fs::read_to_string(tree.path.join("dir/a.txt")).unwrap(), "base");
    assert_eq!(tree, Tree::recover(&repo.root, KEY).unwrap());
    assert!(Tree::create(&repo.root, KEY).is_err());
    assert!(Tree { path: repo.root.clone(), ..tree.clone() }.remove(&repo.root).is_err());
    assert!(Tree { base: "0".repeat(40), ..tree.clone() }.verify(&repo.root).is_err());
    #[cfg(unix)]
    assert!(tree.changes(&repo.root).unwrap().files.is_empty());
    tree.remove(&repo.root).unwrap();
    assert!(!tree.path.exists());
    assert!(registered_path(&repo.root, KEY).is_none());
    assert_eq!(repo.read("dir/a.txt"), "unstaged");
    assert_eq!(repo.git(&["show", ":dir/a.txt"]), "staged");
}

#[cfg(unix)]
#[test]
fn review_collects_commits_and_working_files_but_never_removes_local_history() {
    let repo = TestRepository::new("agent-review");
    repo.write("delete.txt", "before");
    repo.commit("edit.txt", "start", "base");
    let tree = Tree::create(&repo.root, KEY).unwrap();
    fs::write(tree.path.join("edit.txt"), "committed").unwrap();
    git(&tree.path, &["commit", "-qam", "detached"], LIST_LIMIT).unwrap();
    assert!(tree.remove(&repo.root).is_err());
    fs::remove_file(tree.path.join("delete.txt")).unwrap();
    fs::write(tree.path.join("new file"), "new").unwrap();
    fs::write(tree.path.join("binary"), b"\0binary").unwrap();
    fs::write(tree.path.join(".env.local"), "private").unwrap();
    let changes = tree.changes(&repo.root).unwrap();
    let pair = |name: &str| {
        let file = changes.files.iter().find(|f| f.path == Path::new(name)).unwrap();
        (file.before.as_deref(), file.after.as_deref())
    };
    assert_eq!(pair("edit.txt"), (Some("start"), Some("committed")));
    assert_eq!(pair("delete.txt"), (Some("before"), None));
    assert_eq!(pair("new file"), (None, Some("new")));
    assert_eq!(changes.files.len(), 3);
    assert_eq!(changes.skipped.len(), 2);
    assert_eq!(repo.read("edit.txt"), "start");
}

#[test]
fn ignored_untracked_and_staged_data_and_foreign_locks_block_cleanup() {
    let repo = TestRepository::new("agent-cleanup");
    repo.commit(".gitignore", "artifact\n", "base");
    let tree = Tree::create(&repo.root, KEY).unwrap();
    for name in ["artifact", "notes"] {
        let path = tree.path.join(name);
        fs::write(&path, "keep").unwrap();
        assert!(tree.remove(&repo.root).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "keep");
        fs::remove_file(path).unwrap();
    }
    fs::write(tree.path.join("staged"), "keep").unwrap();
    git(&tree.path, &["add", "staged"], LIST_LIMIT).unwrap();
    assert!(tree.remove(&repo.root).is_err());
    let path = utf8(&tree.path).unwrap();
    repo.git(&["worktree", "unlock", "--", path]);
    repo.git(&["worktree", "lock", "--reason", "user", "--", path]);
    assert!(Tree::recover(&repo.root, KEY).is_err());
    assert!(tree.verify(&repo.root).is_err());
}

#[cfg(unix)]
#[test]
fn links_are_never_followed_for_review_or_cleanup() {
    use std::os::unix::fs::symlink;
    let repo = TestRepository::new("agent-links");
    repo.commit("dir/data", "base", "base");
    let tree = Tree::create(&repo.root, KEY).unwrap();
    fs::rename(tree.path.join("dir"), tree.path.join("moved")).unwrap();
    symlink(repo.root.join("dir"), tree.path.join("dir")).unwrap();
    symlink(repo.root.join("dir/data"), tree.path.join("link")).unwrap();
    fs::hard_link(repo.root.join("dir/data"), tree.path.join("hard")).unwrap();
    repo.write("dir/data", "outside");
    let changes = tree.changes(&repo.root).unwrap();
    assert!(changes.files.iter().all(|f| f.path == Path::new("moved/data")));
    assert!(changes.skipped.iter().any(|name| name == "dir/data"));
    let real = tree.path.with_file_name("real");
    fs::rename(&tree.path, &real).unwrap();
    symlink(&real, &tree.path).unwrap();
    assert!(registered_path(&repo.root, KEY).is_none());
    assert!(tree.remove(&repo.root).is_err());
    assert_eq!(repo.read("dir/data"), "outside");
}

#[cfg(unix)]
#[test]
fn explicit_diff_keeps_staged_and_working_changes_separate_and_omits_private_paths() {
    let repo = TestRepository::new("agent-diff");
    repo.write(".env", "private-base\n");
    repo.commit("a file", "one\n", "base");
    repo.write("a file", "two\n");
    repo.write(".env", "private-stage\n");
    repo.git(&["add", "-A"]);
    repo.write("a file", "three\n");
    repo.write(".env", "private-working\n");
    let staged = git_diff(&repo.root, true).unwrap();
    let working = git_diff(&repo.root, false).unwrap();
    assert!(staged.contains("+two") && !staged.contains("+three"));
    assert!(working.contains("+three") && !working.contains("-one"));
    for diff in [staged, working] {
        assert!(!diff.contains("private-") && diff.contains("omitted"));
    }
    repo.write("a file", &"x".repeat(50 * 1024));
    assert!(git_diff(&repo.root, false).is_err());
}

#[test]
fn private_and_ambiguous_names_are_never_eligible_for_attachment() {
    for path in ["", "../outside", "/absolute", "dir/.notes", ".project/config", "a?b", "x\ny", "name\u{2066}.txt", "private.PEM", "dir/secrets.json"] {
        assert!(private_path(Path::new(path)), "{path:?}");
    }
    assert!(!private_path(Path::new("src/main.rs")));
}

#[cfg(unix)]
#[test]
fn snapshot_eligibility_checks_identity_without_loading_or_limiting_large_files() {
    use std::os::unix::fs::symlink;
    let repo = TestRepository::new("agent-snapshot");
    repo.write("src/a", "ok");
    repo.write("src/.hidden", "no");
    let root = &repo.root;
    let file = root.join("src/a");
    fs::File::options().write(true).open(&file).unwrap().set_len(FILE_LIMIT as u64 + 1).unwrap();
    assert!(attachment_path_allowed(root, &file));
    assert!(working_text(root, Path::new("src/a")).is_err());
    symlink(root.join("src"), root.join("alias")).unwrap();
    symlink(&file, root.join("pointer")).unwrap();
    for name in ["src/.hidden", "src", "missing", "alias/a", "pointer", "../work tree/src/a"] {
        assert!(!attachment_path_allowed(root, &root.join(name)), "{name}");
    }
    assert!(!attachment_path_allowed(root, Path::new("src/a")));
    assert!(!attachment_path_allowed(root, root.parent().unwrap()));
    fs::hard_link(&file, root.join("copy")).unwrap();
    assert!(!attachment_path_allowed(root, &file));
    assert!(!attachment_path_allowed(root, &root.join("copy")));
}

#[cfg(unix)]
#[test]
fn staged_and_working_diffs_exclude_hidden_files_and_hard_links() {
    let repo = TestRepository::new("agent-diff-private");
    repo.write(".hidden", "first\n");
    repo.write("alias", "first\n");
    repo.commit("visible", "first\n", "base");
    fs::hard_link(repo.root.join("alias"), repo.root.join("second")).unwrap();
    for value in ["stage", "working"] {
        repo.write(".hidden", &format!("hidden-{value}\n"));
        repo.write("alias", &format!("linked-{value}\n"));
        repo.write("visible", &format!("public-{value}\n"));
        if value == "stage" {
            repo.git(&["add", "-u"]);
        }
    }
    for staged in [true, false] {
        let diff = git_diff(&repo.root, staged).unwrap();
        assert!(diff.contains("public-") && diff.contains("omitted"));
        assert!(!diff.contains("hidden-") && !diff.contains("linked-"));
    }
}
