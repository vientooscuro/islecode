use super::{store::{Change, LARGE, secret}, *};
use crate::{
    git_log::tests::TestRepository,
    workbench::islands::tests::{Folder, click, run, set, shown, window},
};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::fs;

const KEEP: Keep = Keep { days: 7, count: 50 };

fn store(root: &Path) -> Store {
    Store::open("git", root).unwrap().unwrap()
}

fn who(turn: &str) -> Who {
    Who { turn: turn.into(), session: "session".into(), agent: "Codex".into(), title: "Fix it".into(), restore: false }
}

/// A turn that does `work`.
fn turn(root: &Path, id: &str, work: impl FnOnce()) -> Option<Turn> {
    let store = store(root);
    let open = store.begin(who(id), store.snapshot().unwrap()).unwrap();
    work();
    store.end(open, store.snapshot().unwrap(), false, KEEP).unwrap()
}

fn plan_of(root: &Path, turn: &Turn) -> Plan {
    let store = store(root);
    restore::plan(&store, turn, &store.snapshot().unwrap()).unwrap()
}

fn states(plan: &Plan) -> Vec<(&str, State)> {
    let mut states: Vec<_> = plan.targets.iter().map(|target| (target.path.as_str(), target.state)).collect();
    states.sort();
    states
}

/// The restore without an editor.
fn restore_all(plan: &Plan) {
    let targets: Vec<Target> = plan.targets.iter().filter(|target| target.state.restores()).cloned().collect();
    for target in targets.iter().filter(|target| target.new.is_none()) {
        fs::remove_file(plan.root.join(&target.path)).unwrap();
    }
    let targets: Vec<Target> = targets.into_iter().filter(|target| target.new.is_some()).collect();
    restore::finish(&plan.root, &targets, &vec![true; targets.len()]).unwrap();
}

/// What a checkpoint must never touch.
fn person(test: &TestRepository) -> (Vec<u8>, String, String, String) {
    // `status` itself refreshes the index.
    let status = test.git(&["--no-optional-locks", "status", "--porcelain", "--branch"]);
    (fs::read(test.root.join(".git/index")).unwrap(), status, test.git(&["stash", "list"]), test.git(&["reflog"]))
}

#[test]
fn a_turn_is_recorded_and_restored_without_touching_the_person_s_state() {
    let test = TestRepository::new("checkpoint-turn");
    test.write(".gitignore", "ignored.txt\n");
    for (path, text) in [("edited.txt", "one\n"), ("deleted.txt", "gone\n"), ("moved.txt", "a\nb\nc\nd\n"), ("staged.txt", "1\n")] {
        test.write(path, text);
    }
    test.commit("same.txt", "same\n", "first");
    test.write("staged.txt", "2\n");
    test.git(&["add", "staged.txt"]);
    test.write("staged.txt", "3\n");
    test.write("new before.txt", "mine\n");
    test.write("ignored.txt", "x\n");
    let before = person(&test);
    let turn = turn(&test.root, "t1", || {
        assert_eq!(person(&test), before, "the first checkpoint");
        test.write("edited.txt", "two\n");
        test.write("new before.txt", "changed\n");
        test.write("staged.txt", "4\n");
        test.write("ignored.txt", "y\n");
        test.write("папка/created.txt", "new\n");
        fs::remove_file(test.root.join("deleted.txt")).unwrap();
        fs::rename(test.root.join("moved.txt"), test.root.join("moved to.txt")).unwrap();
    })
    .unwrap();
    assert_eq!((fs::read(test.root.join(".git/index")).unwrap(), test.git(&["stash", "list"]), test.git(&["reflog"])), (before.0.clone(), before.2.clone(), before.3.clone()));
    assert_eq!(turn.files, 6);
    let shown = store(&test.root).changes(&turn.before.tree, &turn.after.as_ref().unwrap().tree, true).unwrap();
    assert!(shown.iter().any(|Change { path, from, .. }| path == "moved to.txt" && from.as_deref() == Some("moved.txt")));

    let plan = plan_of(&test.root, &turn);
    assert!(plan.targets.iter().all(|target| target.state == State::Unchanged) && plan.targets.len() == 7, "{:?}", states(&plan));
    restore_all(&plan);
    assert_eq!(person(&test), before);
    assert_eq!(["edited.txt", "deleted.txt", "moved.txt", "staged.txt", "new before.txt", "ignored.txt"].map(|path| test.read(path)), ["one\n", "gone\n", "a\nb\nc\nd\n", "3\n", "mine\n", "y\n"]);
    assert!(!test.root.join("папка/created.txt").exists() && !test.root.join("moved to.txt").exists());
    assert!(plan_of(&test.root, &turn).targets.is_empty());
    assert!(fs::read_dir(test.root.join(".git")).unwrap().flatten().all(|entry| !entry.file_name().to_string_lossy().starts_with("islecode")));
}

/// Git of most Linux systems compares whole seconds.
#[test]
fn an_edit_of_the_same_size_and_time_as_the_index_is_seen() {
    let test = TestRepository::new("checkpoint-racy");
    let time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    let at_once = |path: &str| fs::OpenOptions::new().write(true).open(test.root.join(path)).unwrap().set_modified(time).unwrap();
    test.git(&["config", "core.trustctime", "false"]);
    test.write("a.txt", "one\n");
    at_once("a.txt");
    test.git(&["add", "a.txt"]);
    let staged = test.git(&["write-tree"]);
    test.write("a.txt", "two\n");
    at_once("a.txt");
    at_once(".git/index");
    assert_ne!(store(&test.root).snapshot().unwrap().tree, staged.trim());
}

#[test]
fn later_edits_are_merged_or_left_alone() {
    let test = TestRepository::new("checkpoint-later");
    let lines = |first: &str, last: &str| format!("{first}\n1\n2\n3\n4\n5\n6\n{last}\n");
    for path in ["merges.txt", "overlaps.txt", "deleted since.txt"] {
        test.write(path, &lines("first", "last"));
    }
    test.commit("deleted.txt", "old\n", "first");
    let turn = turn(&test.root, "t1", || {
        for path in ["merges.txt", "overlaps.txt", "deleted since.txt"] {
            test.write(path, &lines("agent", "last"));
        }
        test.write("created.txt", "agent\n");
        test.write("created and gone.txt", "agent\n");
        fs::remove_file(test.root.join("deleted.txt")).unwrap();
    })
    .unwrap();
    test.write("merges.txt", &lines("agent", "mine"));
    test.write("overlaps.txt", &lines("agent and me", "last"));
    test.write("created.txt", "agent\nand me\n");
    test.write("deleted.txt", "written again\n");
    fs::remove_file(test.root.join("deleted since.txt")).unwrap();
    fs::remove_file(test.root.join("created and gone.txt")).unwrap();
    let plan = plan_of(&test.root, &turn);
    assert_eq!(states(&plan), [("created.txt", State::Changed), ("deleted since.txt", State::Gone), ("deleted.txt", State::Changed), ("merges.txt", State::Merges), ("overlaps.txt", State::Changed)]);
    assert_eq!(plan.done, 1);
    restore_all(&plan);
    assert_eq!(test.read("merges.txt"), lines("first", "mine"));
    assert_eq!(test.read("deleted since.txt"), lines("first", "last"));
    assert_eq!((test.read("overlaps.txt"), test.read("created.txt"), test.read("deleted.txt")), (lines("agent and me", "last"), "agent\nand me\n".into(), "written again\n".into()));
}

#[cfg(unix)]
#[test]
fn modes_links_line_ends_and_bytes_come_back() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
    let test = TestRepository::new("checkpoint-kinds");
    let mode = |path: &str, mode: u32| fs::set_permissions(test.root.join(path), fs::Permissions::from_mode(mode)).unwrap();
    test.write("run.sh", "#!/bin/sh\n");
    mode("run.sh", 0o755);
    test.write("crlf.txt", "a\r\nb\r\n");
    test.write("mixed.txt", "a\r\nb\n");
    fs::write(test.root.join("image.bin"), [0, 1, 2, 255]).unwrap();
    symlink("run.sh", test.root.join("link")).unwrap();
    test.commit("plain.txt", "x\n", "first");
    let turn = turn(&test.root, "t1", || {
        mode("run.sh", 0o644);
        mode("plain.txt", 0o755);
        test.write("crlf.txt", "a\nb\n");
        test.write("mixed.txt", "a\nb\n");
        fs::write(test.root.join("image.bin"), [0, 9]).unwrap();
        fs::remove_file(test.root.join("link")).unwrap();
        symlink("/etc/hosts", test.root.join("link")).unwrap();
        symlink("plain.txt", test.root.join("new link")).unwrap();
    })
    .unwrap();
    let plan = plan_of(&test.root, &turn);
    let step_of = |path: &str| step(plan.targets.iter().find(|target| target.path == path).unwrap());
    assert_eq!(["crlf.txt", "mixed.txt", "image.bin", "link"].map(step_of), [Step::Edit, Step::Direct, Step::Direct, Step::Direct]);
    restore_all(&plan);
    let executable = |path: &str| test.root.join(path).metadata().unwrap().mode() & 0o111 != 0;
    assert!(executable("run.sh") && !executable("plain.txt"));
    assert_eq!((test.read("crlf.txt"), test.read("mixed.txt")), ("a\r\nb\r\n".into(), "a\r\nb\n".into()));
    assert_eq!(fs::read(test.root.join("image.bin")).unwrap(), [0, 1, 2, 255]);
    assert_eq!(fs::read_link(test.root.join("link")).unwrap(), Path::new("run.sh"));
    assert!(test.root.join("new link").symlink_metadata().is_err());

    // A folder that became a link leads out of the repository.
    test.write("inner/file.txt", "1\n");
    let turn = super::tests::turn(&test.root, "t2", || test.write("inner/file.txt", "2\n")).unwrap();
    let outside = test.sibling("outside");
    fs::rename(test.root.join("inner"), &outside).unwrap();
    symlink(&outside, test.root.join("inner")).unwrap();
    let plan = plan_of(&test.root, &turn);
    assert!(matches!(plan.targets[0].state, State::Blocked(_)), "{:?}", states(&plan));
}

/// With `core.autocrlf` git stores LF and writes CRLF.
#[test]
fn converted_line_ends_are_written_as_git_would() {
    let test = TestRepository::new("checkpoint-autocrlf");
    test.git(&["config", "core.autocrlf", "true"]);
    test.commit("a.txt", "one\r\ntwo\r\n", "first");
    let turn = turn(&test.root, "t1", || test.write("a.txt", "one\r\nthree\r\n")).unwrap();
    let plan = plan_of(&test.root, &turn);
    assert_eq!(plan.targets[0].old.as_deref(), Some(b"one\r\nthree\r\n".as_slice()));
    restore_all(&plan);
    assert_eq!(test.read("a.txt"), "one\r\ntwo\r\n");
}

#[test]
fn secrets_large_files_and_filtered_ones_are_left_out_and_named() {
    let test = TestRepository::new("checkpoint-skipped");
    test.write(".gitattributes", "*.psd filter=lfs\n");
    test.write("nested/.git/HEAD", "ref: refs/heads/main\n");
    test.commit("config/.env", "OLD=1\n", "first");
    let turn = turn(&test.root, "t1", || {
        test.write("config/.env", "KEY=1\n");
        test.write(".env.example", "KEY=\n");
        test.write("art.psd", "pixels\n");
        fs::write(test.root.join("big.bin"), vec![b'x'; LARGE as usize + 1]).unwrap();
    })
    .unwrap();
    assert_eq!(turn.files, 1);
    let text = skipped_text(&turn).unwrap();
    assert_eq!(text, "art.psd (stored by a Git filter), big.bin (over 5 MB), config/.env (may hold a secret)");
    assert_eq!(states(&plan_of(&test.root, &turn)), [(".env.example", State::Unchanged)]);
    let objects = test.git(&["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"]);
    let blobs = objects.lines().filter_map(|line| line.strip_prefix("blob "));
    assert!(blobs.into_iter().all(|id| !test.git(&["cat-file", "blob", id]).contains("KEY=1")), "the secret is not stored");

    for path in [".env", "a/.env.local", "server.pem", "id_rsa", "credentials.json", "deploy.key", ".npmrc"] {
        assert!(secret(path), "{path}");
    }
    for path in [".env.example", "src/keys.rs", "secrets.rs", "environment.ts", "docs/credentials.md", "key.txt"] {
        assert!(!secret(path), "{path}");
    }
}

#[test]
fn a_repository_without_commits_and_a_folder_without_one() {
    let test = TestRepository::new("checkpoint-empty");
    test.write("a.txt", "1\n");
    let turn = turn(&test.root, "t1", || test.write("a.txt", "2\n")).unwrap();
    restore_all(&plan_of(&test.root, &turn));
    assert_eq!(test.read("a.txt"), "1\n");
    assert!(!test.root.join(".git/index").exists() && test.try_git(&["rev-parse", "--verify", "HEAD"]).is_err());

    let folder = test.sibling("plain");
    fs::create_dir_all(&folder).unwrap();
    assert!(Store::open("git", &folder).unwrap().is_none());
    assert_eq!(list("git", &[folder]).err().as_deref(), Some(NO_REPOSITORY));
}

#[test]
fn a_linked_worktree_has_its_own_turns_in_the_shared_repository() {
    let test = TestRepository::new("checkpoint-worktree");
    test.commit("a.txt", "1\n", "first");
    let linked = test.sibling("linked tree");
    test.git(&["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]);
    let linked = linked.canonicalize().unwrap();
    let recorded = turn(&linked, "t1", || fs::write(linked.join("a.txt"), "2\n").unwrap()).unwrap();
    assert_eq!((test.read("a.txt").as_str(), recorded.tree.as_str()), ("1\n", "linked-tree"));
    let listed = list("git", &[test.root.clone(), linked.clone()]).unwrap();
    assert_eq!((listed.len(), listed[0].root.as_deref()), (1, Some(linked.as_path())));
    assert_eq!(store(&linked).root_of("").unwrap(), test.root.canonicalize().unwrap());
    restore_all(&plan_of(&linked, &recorded));
    assert_eq!(fs::read_to_string(linked.join("a.txt")).unwrap(), "1\n");

    fs::remove_dir_all(&linked).unwrap();
    assert_eq!(list("git", std::slice::from_ref(&test.root)).unwrap()[0].root, None);
}

#[test]
fn checkpoints_stay_here_and_go_by_age_and_count() {
    let test = TestRepository::new("checkpoint-prune");
    test.commit("a.txt", "0\n", "first");
    let bare = test.add_remote();
    assert!(turn(&test.root, "nothing", || {}).is_none());
    let refs = |test: &TestRepository| test.git(&["for-each-ref", "--format=%(refname)", "refs/islecode"]).lines().count();
    assert_eq!(refs(&test), 0, "a turn without changes leaves nothing");
    for index in 1..=4 {
        turn(&test.root, &format!("t{index}"), || test.write("a.txt", &format!("{index}\n"))).unwrap();
    }
    test.git(&["push", "-q", "--all", "origin"]);
    test.git(&["push", "-q", "--tags", "origin"]);
    assert_eq!(test.git(&["--git-dir", bare.to_str().unwrap(), "for-each-ref", "--format=%(refname)"]), "refs/heads/main");
    assert!(!test.git(&["log", "--branches", "--tags", "--format=%s"]).contains("IsleCode"));

    let store = store(&test.root);
    let open = store.begin(who("running"), store.snapshot().unwrap()).unwrap();
    // Five references are allowed: the running turn's one and the two newest whole turns.
    store.prune(Keep { days: 7, count: 5 }).unwrap();
    assert_eq!(store.turns().unwrap().iter().map(|turn| turn.who.turn.as_str()).collect::<Vec<_>>(), ["running", "t4", "t3"]);
    std::thread::sleep(std::time::Duration::from_millis(5));
    store.prune(Keep { days: 0, count: 50 }).unwrap();
    assert_eq!(refs(&test), 1, "the running turn is not touched by age");
    store.remove(&open).unwrap();
    assert_eq!(refs(&test), 0);
}

#[test]
fn a_recorder_works_once_before_the_first_write() {
    let test = TestRepository::new("checkpoint-recorder");
    test.commit("a.txt", "1\n", "first");
    let seed = || RecorderSeed { program: "git".into(), session: "chat".into(), agent: "Codex", title: "Worktree Task".into(), keep: KEEP };
    assert_eq!(seed().recorder(&test.root).finish().unwrap(), None, "a turn that only read");
    let mut recorder = seed().recorder(&test.root);
    recorder.before_write().unwrap();
    test.write("a.txt", "2\n");
    recorder.before_write().unwrap();
    let recorded = recorder.finish().unwrap().unwrap();
    let (turn, files, count) = turn_diff("git", &recorded, &test.root).unwrap();
    assert_eq!((count, turn.who.session.as_str()), (1, "chat"));
    let text = |side: &Option<(PathBuf, String, Option<String>)>| side.as_ref().unwrap().2.clone().unwrap();
    assert_eq!((text(&files[0].old), text(&files[0].new)), ("1\n".into(), "2\n".into()));
}

#[test]
fn the_watcher_records_fresh_turns_between_two_reads_of_the_logs() {
    let test = TestRepository::new("checkpoint-watch");
    test.commit("a.txt", "1\n", "first");
    let mut watcher = Watcher::with_settings(None, "git".into(), KEEP);
    let time = now() / 1000;
    let mut see = |session: &str, started: i64, running: bool| {
        let recorded = watcher.observe([Seen { session, agent: "Codex", title: "Fix it", folder: &test.root, started, running }].into_iter());
        assert_eq!(watcher.problems, [""; 0]);
        recorded
    };
    assert!(!see("late", time - 60, true));
    test.write("a.txt", "2\n");
    assert!(!see("late", time - 60, false), "its start was not seen");
    assert!(!see("one", time, true) && !see("two", time, true));
    test.write("a.txt", "3\n");
    // The next message comes before the read that would show the end of the turn.
    assert!(see("one", time + 1, true));
    assert!(see("two", time, false));
    test.write("a.txt", "4\n");
    assert!(see("one", time + 1, false));
    let turns = store(&test.root).turns().unwrap();
    assert_eq!(turns.len(), 3);
    assert!(turns.iter().all(|turn| turn.overlaps), "two agents worked in one folder");
}

/// Agent Activity follows the logs without its tab once the setting is on.
#[gpui::test]
fn a_turn_in_a_terminal_is_recorded_from_its_log(cx: &mut TestAppContext) {
    const ID: &str = "11111111-1111-4111-8111-111111111111";
    let folder = Folder::new("checkpoint-log");
    let (workbench, cx, root, _) = project(&folder, cx);
    let home = folder.0.canonicalize().unwrap();
    let real = root.canonicalize().unwrap();
    let logs = home.join("projects").join(real.to_string_lossy().chars().map(|letter| if letter.is_ascii_alphanumeric() { letter } else { '-' }).collect::<String>());
    fs::create_dir_all(&logs).unwrap();
    let row = |kind: &str, message: Value| json!({ "type": kind, "cwd": real, "sessionId": ID, "timestamp": chrono::Utc::now().to_rfc3339(), "message": message }).to_string() + "\n";
    let log = logs.join(format!("{ID}.jsonl"));
    workbench.update(cx, |workbench, _| workbench.follow_agent_logs_in(home.join("sessions"), home.join("projects")));
    let started = row("user", json!({ "content": "Print two" }));
    fs::write(&log, &started).unwrap();
    set(&workbench, ENABLED, json!(true), cx);
    settle(cx);
    fs::write(root.join("api/new.py"), "print(2)\n").unwrap();
    fs::write(&log, started + &row("assistant", json!({ "id": "m", "stop_reason": "end_turn", "content": [{ "type": "text", "text": "Done." }] }))).unwrap();
    cx.executor().advance_clock(std::time::Duration::from_secs(3));
    settle(cx);
    let turns = store(&root).turns().unwrap();
    assert_eq!((turns.len(), turns[0].who.title.as_str(), turns[0].who.session.as_str(), turns[0].files), (2, "Print two", ID, 1), "{:?}", messages(&workbench, cx));
    assert!(workbench.read_with(cx, |workbench, _| workbench.session_checkpoint(ID).is_some()));

    // The row of the session has the two actions.
    run(&workbench, "islecode.agents.activity", cx);
    settle(cx);
    let button = format!("agent-activity-diff-now-{ID}");
    let row = shown(cx, &format!("agent-activity-now-{ID}")).expect("the session's row");
    cx.simulate_mouse_move(row.center(), None, gpui::Modifiers::none());
    settle(cx);
    assert!(shown(cx, &format!("agent-activity-discard-now-{ID}")).is_some());
    click(&button, cx);
    settle(cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.editors.active_multi_diff().is_some()));
    set(&workbench, ENABLED, json!(false), cx);
}

/// A window on a repository with one recorded turn of two files.
fn project<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext, PathBuf, TurnRef) {
    cx.executor().allow_parking();
    let root = folder.0.join("OzmaBot");
    let git = |args: &[&str]| crate::git_command::GitRunner::new("git", &root, Default::default()).run(&crate::git_command::GitCommand::new(args.iter().copied())).unwrap();
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "core.autocrlf", "false"]);
    let recorded = turn(&root, "session@1", || {
        fs::write(root.join("api/auth.py"), "import sys\n\nname = os.name\n").unwrap();
        fs::write(root.join("api/new.py"), "print(1)\n").unwrap();
    })
    .unwrap();
    let (workbench, cx) = window(folder, "islands", cx);
    workbench.update(cx, |workbench, _| workbench.workspace_trust.enabled = false);
    let real = store(&root).root;
    (workbench, cx, root, TurnRef { root: real, id: recorded.who.turn })
}

/// Lets the git calls of the background end.
fn settle(cx: &mut VisualTestContext) {
    for _ in 0..40 {
        cx.run_until_parked();
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    cx.run_until_parked();
}

fn messages(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.text()).collect())
}

fn press(workbench: &Entity<Workbench>, text: &str, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| {
        let key = workbench.notifications.model.items.iter().find(|item| item.message.text().contains(text)).unwrap_or_else(|| panic!("no notification with {text}")).key;
        workbench.run_notification_action(key, 0, window, cx);
    });
    settle(cx);
}

const ORIGINAL: &str = "import os\n\nname = os.name\n";

#[gpui::test]
fn a_restore_previews_applies_and_can_be_taken_back(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-restore");
    let (workbench, cx, root, recorded) = project(&folder, cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(root.join("api/auth.py"), false, window, cx));
    settle(cx);
    let read = |path: &str| fs::read_to_string(root.join(path));
    workbench.update_in(cx, |workbench, window, cx| workbench.restore_turn(recorded.clone(), window, cx));
    settle(cx);
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("the list of files");
        assert_eq!((input.title.as_deref(), input.selected_handles().len()), (Some("Restore to Before: Fix it"), 2));
    });
    cx.simulate_keystrokes("enter");
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active_multi_diff().expect("the preview").files.len(), 2));
    assert!(read("api/new.py").is_ok(), "nothing changes before the person agrees");
    press(&workbench, "Restore 2 files", cx);
    assert_eq!(read("api/auth.py").unwrap(), ORIGINAL, "{:?}", messages(&workbench, cx));
    assert!(read("api/new.py").is_err());
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.model("file", &root.join("api/auth.py")).is_none_or(|model| !model.is_dirty())));

    // The restore is a turn of its own.
    let turns = store(&root).turns().unwrap();
    assert!(turns[0].who.restore && turns[0].files == 2 && turns.len() == 2);
    press(&workbench, "Restored 2 files", cx);
    cx.simulate_keystrokes("enter");
    settle(cx);
    press(&workbench, "Restore 2 files", cx);
    assert!(read("api/auth.py").unwrap().starts_with("import sys"));
    assert_eq!(read("api/new.py").unwrap(), "print(1)\n");
}

#[gpui::test]
fn the_editor_s_undo_reaches_a_restore(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-undo");
    let (workbench, cx, root, recorded) = project(&folder, cx);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_file(root.join("api/auth.py"), false, window, cx);
        workbench.restore_turn(recorded, window, cx);
    });
    settle(cx);
    cx.simulate_keystrokes("enter");
    settle(cx);
    press(&workbench, "Restore 2 files", cx);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_file(root.join("api/auth.py"), false, window, cx);
        window.focus(&workbench.editor_focus, cx);
    });
    settle(cx);
    run(&workbench, "undo", cx);
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.model("file", &root.join("api/auth.py")).unwrap().document().lines[0], "import sys"));
}

#[gpui::test]
fn a_file_that_changes_during_the_preview_stops_the_restore(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-moved");
    let (workbench, cx, root, recorded) = project(&folder, cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.restore_turn(recorded.clone(), window, cx));
    settle(cx);
    cx.simulate_keystrokes("enter");
    settle(cx);
    fs::write(root.join("api/new.py"), "print(2)\n").unwrap();
    press(&workbench, "Restore 2 files", cx);
    assert!(messages(&workbench, cx).iter().any(|message| message.contains("api/new.py changed while you looked")), "{:?}", messages(&workbench, cx));
    assert!(fs::read_to_string(root.join("api/auth.py")).unwrap().starts_with("import sys"));

    // The edited file is in the list and cannot be chosen, and so is one with unsaved text.
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_file(root.join("api/auth.py"), false, window, cx);
        workbench.run_on_active_editor(|editor| editor.type_text("# "), cx);
        workbench.restore_turn(recorded, window, cx);
    });
    settle(cx);
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("the list of files");
        let items: Vec<(bool, String)> = input.items().iter().filter_map(|entry| match entry {
            PickEntry::Item(item) => Some((item.pickable, item.description.clone().unwrap_or_default())),
            _ => None,
        }).collect();
        assert_eq!(items, [(false, "api · Has Unsaved Changes in the Editor".to_owned()), (false, "api · Created by the Turn, Edited Since".to_owned())]);
    });
}

#[gpui::test]
fn the_changes_of_a_turn_open_as_one_read_only_diff(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-diff");
    let (workbench, cx, _, recorded) = project(&folder, cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.show_turn_changes(recorded, window, cx));
    settle(cx);
    workbench.read_with(cx, |workbench, _| {
        let diff = workbench.editors.active_multi_diff().expect("the diff");
        assert_eq!(diff.label.as_deref(), Some("Turn: Fix it"));
        assert_eq!(diff.files.iter().map(|file| (file.original.is_some(), file.unloadable)).collect::<Vec<_>>(), [(true, false), (false, false)]);
        let side = diff.files[0].modified.as_ref().unwrap();
        assert!(workbench.readonly(&side.scheme, &side.path).is_some());
    });
}

#[gpui::test]
fn the_commands_say_why_there_is_nothing_to_do(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-none");
    cx.executor().allow_parking();
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.update(cx, |workbench, _| workbench.workspace_trust.enabled = false);
    for command in [SHOW, UNDO] {
        run(&workbench, command, cx);
        settle(cx);
        assert!(messages(&workbench, cx).iter().any(|message| message.contains("this folder has none")), "{:?}", messages(&workbench, cx));
    }
}

#[gpui::test]
fn undo_last_turn_walks_back_and_the_list_names_the_turns(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-last");
    let (workbench, cx, root, _) = project(&folder, cx);
    let last = turn(&root, "session@2", || fs::write(root.join("api/new.py"), "print(2)\n").unwrap()).unwrap();
    run(&workbench, SHOW, cx);
    settle(cx);
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("the turns");
        let descriptions: Vec<_> = input.items().iter().filter_map(|entry| if let PickEntry::Item(item) = entry { item.description.clone() } else { None }).collect();
        assert!(descriptions.len() == 2 && descriptions[0].ends_with("Codex · 1 file") && descriptions[1].ends_with("Codex · 2 files"), "{descriptions:?}");
    });
    cx.simulate_keystrokes("escape");
    restore_all(&plan_of(&root, &last));
    // The last turn is taken back, so the one before it is next.
    run(&workbench, UNDO, cx);
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.quick_inputs.current().expect("the files").selected_handles().len(), 2));
}

#[gpui::test]
fn a_finished_turn_of_a_task_offers_its_changes(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-chat");
    let (workbench, cx, _, recorded) = project(&folder, cx);
    run(&workbench, "islecode.agents.focus", cx);
    workbench.update(cx, |workbench, cx| {
        workbench.fake_agent_turn(Some(recorded));
        cx.notify();
    });
    settle(cx);
    assert!(shown(cx, "agents-turn-restore").is_some());
    click("agents-turn-changes", cx);
    settle(cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.editors.active_multi_diff().is_some()));
}

#[gpui::test]
fn the_limits_and_the_switch_are_settings(cx: &mut TestAppContext) {
    let folder = Folder::new("checkpoint-settings");
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.read_with(cx, |workbench, _| assert!(!workbench.records_agent_turns() && workbench.checkpoint_watcher(None).is_none()));
    set(&workbench, "rscode.agentCheckpoints.maxCount", json!(10), cx);
    set(&workbench, ENABLED, json!(true), cx);
    workbench.read_with(cx, |workbench, _| {
        let keep = workbench.checkpoint_keep();
        assert_eq!((keep.days, keep.count, workbench.checkpoint_watcher(None).is_some()), (7, 10, true));
    });
}

#[test]
#[ignore = "measures the snapshot of a real repository"]
fn live_snapshot_time() {
    let folder = std::env::var_os("CHECKPOINT_FOLDER").map(PathBuf::from).expect("CHECKPOINT_FOLDER");
    let store = store(&folder);
    for _ in 0..5 {
        let started = std::time::Instant::now();
        let snapshot = store.snapshot().unwrap();
        println!("{:?}, {} left out", started.elapsed(), snapshot.skipped.len());
    }
}
