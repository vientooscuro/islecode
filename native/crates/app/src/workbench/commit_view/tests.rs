use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Receiver;

use gpui::{Entity, Modifiers, MouseButton, TestAppContext, VisualTestContext};

use super::*;
use crate::git_command::GitCommand;
use crate::host_sync::{HostMessage, HostSync};
use crate::workbench::agent_message::tests::{Agent, agree};
use crate::workbench::layout::Part;
use crate::workspace_trust::{Startup, WorkspaceTrust};

mod check;

/// A window of the islands design on a repository of the test's own.
struct Fixture<'a> {
    folder: PathBuf,
    workbench: Entity<Workbench>,
    host: Receiver<HostMessage>,
    cx: &'a mut VisualTestContext,
}

impl Drop for Fixture<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

fn git(folder: &Path, arguments: &[&str]) -> String {
    GitRunner::new("git", folder, Arc::default()).text(&GitCommand::new(arguments.iter().copied())).unwrap()
}

/// `files` as committed, then as on disk: `None` is a file that is not there.
fn fixture<'a>(files: &[(&str, Option<&str>, Option<&str>)], cx: &'a mut TestAppContext) -> Fixture<'a> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let folder = std::env::temp_dir().join(format!("rscode-commit-view-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&folder);
    let root = folder.join("work");
    std::fs::create_dir_all(&root).unwrap();
    let folder = folder.canonicalize().unwrap();
    let root = folder.join("work");
    git(&root, &["init", "-q", "-b", "main"]);
    for (name, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false"), ("core.hooksPath", ".git/hooks"), ("core.autocrlf", "false"), ("commit.template", "")] {
        git(&root, &["config", name, value]);
    }
    let write = |name: &str, content: &str| {
        std::fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
        std::fs::write(root.join(name), content).unwrap();
    };
    for (name, before, _) in files {
        before.iter().for_each(|content| write(name, content));
    }
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "--allow-empty", "-m", "first"]);
    for (name, _, after) in files {
        match after {
            Some(content) => write(name, content),
            None => std::fs::remove_file(root.join(name)).unwrap(),
        }
    }

    let app_root = PathBuf::from(env!("VSCODE_SRC"));
    let theme = crate::theme::load_theme(&[exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()], "Dark Modern").unwrap();
    let islands = exthost::scan::scan_extension(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions/islands"), true).unwrap();
    let workspace = config::workspace::Workspace::folder(root.clone());
    let git_extension = exthost::scan::scan_extension(&app_root.join("extensions/git"), true).unwrap();
    let registry = config::registry::Registry::with_extensions(&[("rscode.islands", &*islands.description), ("vscode.git", &*git_extension.description)]);
    let settings = Arc::new(Mutex::new(config::service::Settings::load(registry, folder.join("user"), Some(workspace.clone()))));
    let (sender, host) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root, Some(workspace), crate::languages::Languages::new(&[]), settings, HostSync::new(sender), cx));
    workbench.update(cx, |workbench, _| {
        workbench.commit.use_trash = false;
        workbench.update_setting("window.dialogStyle", json!("custom"));
        // `check.rs` turns it on, with a host that answers.
        workbench.update_setting(crate::workbench::commit_check::SETTING, json!(false));
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), folder.join("keybindings.json"));
    });
    let mut fixture = Fixture { folder, workbench, host, cx };
    fixture.settle();
    fixture
}

impl Fixture<'_> {
    fn root(&self) -> PathBuf {
        self.folder.join("work")
    }

    fn git(&self, arguments: &[&str]) -> String {
        git(&self.root(), arguments)
    }

    fn settle(&mut self) {
        self.cx.run_until_parked();
        self.cx.executor().advance_clock(REFRESH_DELAY * 2);
        self.cx.run_until_parked();
    }

    /// Where the user runs it: in the Commit window while it is open.
    fn run(&mut self, command: &str) {
        let commit = self.workbench.read_with(self.cx, |workbench, _| workbench.commit.window);
        let workbench = self.workbench.clone();
        let run = |window: &mut Window, cx: &mut gpui::App| workbench.update(cx, |workbench, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
        match commit {
            Some(commit) => AnyWindowHandle::from(commit).update(&mut self.cx.cx, |_, window, cx| run(window, cx)).unwrap(),
            None => self.cx.update(run),
        }
        self.settle();
    }

    /// The Commit or the Push window, drawn.
    fn window(&mut self, push: bool) -> VisualTestContext {
        let handle = self.workbench.read_with(self.cx, |workbench, _| if push { workbench.commit.push_window } else { workbench.commit.window }).expect("the window is open");
        let mut cx = VisualTestContext::from_window(handle.into(), &self.cx.cx);
        for _ in 0..2 {
            cx.update(|window, _| window.refresh());
            cx.run_until_parked();
        }
        cx
    }

    fn click(&mut self, selector: &'static str) {
        self.click_in(false, selector);
    }

    fn click_in(&mut self, push: bool, selector: &'static str) {
        let mut window = self.window(push);
        let bounds = window.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws"));
        window.simulate_click(bounds.center(), Modifiers::none());
        self.settle();
    }

    fn keys(&mut self, keys: &str) {
        self.window(false).simulate_keystrokes(keys);
        self.settle();
    }

    fn rows(&mut self) -> Vec<String> {
        self.workbench.read_with(self.cx, |workbench, _| {
            let mark = |check| match check {
                None => "-",
                Some(Check::Off) => "o",
                Some(Check::Mixed) => "~",
                Some(Check::On) => "x",
            };
            workbench.commit.rows.iter().map(|row| format!("{}{} {}", "  ".repeat(row.depth), mark(row.check), row.label)).collect()
        })
    }

    fn select(&mut self, label: &str) {
        self.workbench.update_in(self.cx, |workbench, window, cx| {
            let id = workbench.commit.rows.iter().find(|row| row.label == label).expect("the row shows").id.clone();
            workbench.select_row(id, false, false);
            workbench.preview_focused_file(window, cx);
        });
        self.settle();
    }

    fn message(&mut self, message: &str) {
        self.workbench.update(self.cx, |workbench, _| workbench.commit.message.set_value(message.to_owned()));
    }

    fn error(&mut self) -> Option<String> {
        self.workbench.read_with(self.cx, |workbench, _| workbench.commit.error.clone())
    }

    fn is_open(&mut self) -> bool {
        self.workbench.read_with(self.cx, |workbench, _| workbench.commit.window.is_some())
    }

    /// The window shows the question; its first button answers it.
    fn confirm(&mut self) {
        let mut window = self.window(false);
        window.simulate_keystrokes("enter");
        self.settle();
    }
}

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

#[gpui::test]
fn a_partial_selection_does_not_expand_when_the_base_changes(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some("one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n"))], cx);
    fixture.run(OPEN);
    fixture.click("commit-change-1");
    assert_eq!(fixture.rows(), ["~ Changes", "  ~ a.txt"]);
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "external"]);
    fixture.run(REFRESH);
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.checked_files().is_empty()));
    fixture.message("part");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "-1", "--format=%s"]), "external");
}

#[gpui::test]
fn stash_respects_a_partial_selection(cx: &mut TestAppContext) {
    let modified = "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n";
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some(modified))], cx);
    fixture.run(OPEN);
    fixture.click("commit-change-1");
    fixture.run(STASH);
    assert_eq!(fixture.git(&["stash", "list"]), "");
    assert_eq!(std::fs::read_to_string(fixture.root().join("a.txt")).unwrap(), modified);
    assert!(fixture.error().is_some());
}

#[gpui::test]
fn amend_never_moves_to_a_different_commit_or_branch(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("original\n"), Some("working\n"))], cx);
    fixture.run(OPEN);
    fixture.click(AMEND);
    fixture.message("edit first");
    fixture.git(&["switch", "-q", "-c", "other"]);
    fixture.run(REFRESH);
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "--format=%s"]), "first");
    fixture.git(&["switch", "-q", "main"]);
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "external"]);
    fixture.run(REFRESH);
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "--format=%s"]), "external\nfirst");
    assert!(fixture.is_open());
    assert!(fixture.error().is_some());
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.value.clone()), "edit first");
}

#[gpui::test]
fn a_new_draft_survives_a_commit_in_flight(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("original\n"), Some("working\n"))], cx);
    fixture.run(OPEN);
    fixture.message("submitted");
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        workbench.commit_checked(false, window, cx);
        workbench.set_commit_message("next draft".into());
    });
    fixture.settle();
    assert_eq!(fixture.git(&["log", "-1", "--format=%s"]), "submitted");
    fixture.workbench.read_with(fixture.cx, |workbench, _| {
        assert_eq!(workbench.commit.message.value, "next draft");
        assert_eq!(workbench.commit.messages, ["submitted"]);
    });
    assert!(fixture.is_open());
}

#[gpui::test]
fn deleting_a_file_never_deletes_the_folder_that_replaced_it(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("junk", None, Some("scratch"))], cx);
    fixture.run(OPEN);
    fixture.select("junk");
    fixture.run(DELETE);
    let file = fixture.root().join("junk");
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    std::fs::write(file.join("mine"), "keep").unwrap();
    fixture.confirm();
    assert_eq!(std::fs::read_to_string(file.join("mine")).unwrap(), "keep");
    assert!(fixture.error().is_some());
}

#[cfg(unix)]
#[gpui::test]
fn deleting_a_file_cannot_follow_a_new_directory_link(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("out/junk", None, Some("scratch"))], cx);
    fixture.run(OPEN);
    fixture.select("junk");
    fixture.run(DELETE);
    let folder = fixture.root().join("out");
    let outside = fixture.folder.join("outside");
    std::fs::rename(&folder, &outside).unwrap();
    std::os::unix::fs::symlink(&outside, &folder).unwrap();
    fixture.confirm();
    assert_eq!(std::fs::read_to_string(outside.join("junk")).unwrap(), "scratch");
    assert!(fixture.error().is_some());
}

#[gpui::test]
fn rollback_does_not_promise_a_backup_with_zero_entries(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("original\n"), Some("working\n"))], cx);
    fixture.run(OPEN);
    let path = fixture.root().join("a.txt");
    fixture.workbench.update(fixture.cx, |workbench, _| {
        assert!(workbench.rollback_limits(&path).is_some());
        workbench.update_setting("workbench.localHistory.maxFileEntries", json!(0));
        assert!(workbench.rollback_limits(&path).is_none());
    });
}

#[gpui::test]
fn a_whole_file_with_separate_staged_content_needs_confirmation(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("base"), Some("staged"))], cx);
    fixture.git(&["add", "a.txt"]);
    std::fs::write(fixture.root().join("a.txt"), "disk").unwrap();
    fixture.run(OPEN);
    fixture.message("worktree");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["show", ":a.txt"]), "staged");
    assert_eq!(fixture.git(&["show", "HEAD:a.txt"]), "base");
    fixture.confirm();
    assert_eq!(fixture.git(&["show", "HEAD:a.txt"]), "disk");
}

#[gpui::test]
fn rollback_confirmation_is_for_the_change_that_was_shown(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("base"), Some("shown"))], cx);
    fixture.run(OPEN);
    fixture.select("a.txt");
    fixture.run(ROLLBACK);
    let file = fixture.root().join("a.txt");
    std::fs::write(&file, "edited elsewhere").unwrap();
    fixture.run(REFRESH);
    fixture.confirm();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "edited elsewhere");
    assert!(fixture.error().is_some());
}

#[gpui::test]
fn rollback_does_not_save_over_the_disk_version(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("base"), Some("disk"))], cx);
    fixture.run(OPEN);
    fixture.select("a.txt");
    let file = fixture.root().join("a.txt");
    fixture.workbench.update(fixture.cx, |workbench, cx| {
        let model = workbench.editors.model_mut("file", &file).unwrap();
        let start = crate::editor::Position::new(0, 0);
        let change = model.execute_edits(vec![(start, start, "draft".into(), false)], None, crate::editor::EditReason::Unknown("test"));
        workbench.model_content_changed(change, crate::workbench::model_events::Cursor::model_change(), cx);
        cx.notify();
    });
    fixture.run(ROLLBACK);
    assert!(fixture.error().is_some());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "disk");
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.editors.model("file", &file).unwrap().is_dirty()));
}

#[gpui::test]
fn amend_respects_the_repository_protection_patterns(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("base"), Some("edit"))], cx);
    fixture.run(OPEN);
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.update_setting("git.branchProtection", json!(["ma*"])));
    fixture.click(AMEND);
    fixture.message("replace");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "--format=%s"]), "first");
    assert!(fixture.error().unwrap().contains("protected"));
}

#[gpui::test]
fn reopening_commit_keeps_excluded_hunks_and_files_out(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some("one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n")), ("b.txt", Some("base"), Some("later"))], cx);
    fixture.run(OPEN);
    fixture.click("commit-change-1");
    fixture.click("commit-check-2");
    fixture.message("part");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "-1", "--format=%s"]), "part");
    fixture.run(OPEN);
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.checked_files().is_empty()));
}

#[gpui::test]
fn confirmation_does_not_cover_staged_changes_received_later(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a", Some("base"), Some("staged")), ("b", Some("base"), Some("working"))], cx);
    fixture.git(&["add", "a"]);
    std::fs::write(fixture.root().join("a"), "disk").unwrap();
    fixture.run(OPEN);
    fixture.message("both");
    fixture.git(&["add", "b"]);
    std::fs::write(fixture.root().join("b"), "other").unwrap();
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        workbench.refresh_commit(cx);
        workbench.commit_checked(false, window, cx);
    });
    fixture.settle();
    fixture.confirm();
    assert_eq!(fixture.git(&["show", ":b"]), "working");
    assert_eq!(fixture.git(&["log", "--format=%s"]), "first");
    assert!(fixture.error().is_some());
}

#[gpui::test]
fn the_window_shows_the_changes_and_commits_the_checked_ones(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n")), ("b.txt", Some("1\n"), Some("2\n")), ("new.txt", None, Some("1\n"))], cx);
    fixture.run(OPEN);
    assert_eq!(fixture.rows(), ["x Changes", "  x a.txt", "  x b.txt", "o Unversioned Files", "  o new.txt"]);
    let mut window = fixture.window(false);
    for selector in ["commit-tree", "commit-message", "commit-counts", "commit-differences", COMMIT, COMMIT_AND_PUSH] {
        assert!(window.debug_bounds(selector).is_some(), "{selector} draws");
    }
    // The checkboxes by their rows: b off, the new file on.
    fixture.click("commit-check-2");
    fixture.click("commit-check-4");
    assert_eq!(fixture.rows(), ["~ Changes", "  x a.txt", "  o b.txt", "x Unversioned Files", "  x new.txt"]);
    fixture.click(COMMIT);
    assert_eq!(fixture.error().as_deref(), Some("Enter a commit message."));
    fixture.window(false).simulate_input("fix a bug");
    fixture.settle();
    fixture.click(COMMIT);
    assert_eq!(fixture.error(), None);
    assert_eq!(fixture.git(&["show", "--name-status", "--format=%s", "HEAD"]), "fix a bug\n\nM\ta.txt\nA\tnew.txt");
    assert_eq!(fixture.git(&["status", "--porcelain"]), " M b.txt");
    assert!(!fixture.is_open(), "the window closes after the commit");
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.messages.clone()), ["fix a bug"]);
}

#[gpui::test]
fn a_change_of_a_file_is_left_out_by_its_checkbox(cx: &mut TestAppContext) {
    let modified = "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n";
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some(modified))], cx);
    fixture.run(OPEN);
    assert!(fixture.window(false).debug_bounds("commit-change-1").is_some());
    fixture.click("commit-change-1");
    assert_eq!(fixture.rows(), ["~ Changes", "  ~ a.txt"]);
    // An edit between the changes moves the left out one, which stays out.
    fixture.workbench.update(fixture.cx, |workbench, cx| {
        let path = workbench.commit.repositories[0].root.join("a.txt");
        let model = workbench.editors.model_mut("file", &path).expect("the diff edits the file's model");
        let change = model.execute_edits(vec![(crate::editor::Position::new(4, 0), crate::editor::Position::new(4, 0), "new\n".into(), false)], None, crate::editor::EditReason::Unknown("test"));
        assert!(model.is_dirty());
        workbench.model_content_changed(change, crate::workbench::model_events::Cursor::model_change(), cx);
        cx.notify();
    });
    fixture.settle();
    assert_eq!(fixture.rows(), ["~ Changes", "  ~ a.txt"]);
    fixture.message("part");
    fixture.run(COMMIT);
    assert_eq!(fixture.error(), None);
    assert_eq!(fixture.git(&["show", "HEAD:a.txt"]), "one\n2\n3\n4\nnew\n5\n6\n7\n8\n9\n10");
    assert_eq!(std::fs::read_to_string(fixture.root().join("a.txt")).unwrap(), "one\n2\n3\n4\nnew\n5\n6\n7\n8\n9\nten\n", "the edit was saved first");
}

#[gpui::test]
fn the_rollback_arrow_edits_the_file_and_undo_brings_it_back(cx: &mut TestAppContext) {
    let modified = "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n";
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some(modified))], cx);
    fixture.run(OPEN);
    fixture.click("commit-rollback-change-0");
    let text = |fixture: &mut Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.editors.model("file", &workbench.commit.repositories[0].root.join("a.txt")).unwrap().document().lines.join("\n"));
    assert_eq!(text(&mut fixture), "1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    assert_eq!(std::fs::read_to_string(fixture.root().join("a.txt")).unwrap(), modified);
    fixture.click("commit-change-0");
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        workbench.activate_group(crate::editor::COMMIT_GROUP);
        drop(workbench.execute_command("undo", Vec::new(), window, cx));
    });
    fixture.settle();
    assert_eq!(text(&mut fixture), modified);
}

#[gpui::test]
fn a_failing_hook_keeps_the_window_and_the_message(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    let hook = fixture.root().join(".git/hooks/pre-commit");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\necho no way >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fixture.run(OPEN);
    fixture.message("fix");
    fixture.run(COMMIT);
    assert_eq!(fixture.error().as_deref(), Some("no way"));
    assert!(fixture.is_open());
    assert!(fixture.window(false).debug_bounds("commit-error").is_some());
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.value.clone()), "fix");
    assert_eq!(fixture.rows(), ["x Changes", "  x a.txt"]);
}

#[gpui::test]
fn amend_takes_the_last_message_and_gives_the_old_one_back(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    fixture.run(OPEN);
    fixture.message("draft");
    let message = |fixture: &mut Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.value.clone());
    fixture.click(AMEND);
    assert_eq!(message(&mut fixture), "first");
    fixture.click(AMEND);
    assert_eq!(message(&mut fixture), "draft");
    fixture.click(AMEND);
    fixture.message("better");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["log", "--format=%s"]), "better");
    assert_eq!(fixture.git(&["status", "--porcelain"]), "");
}

#[gpui::test]
fn rollback_asks_and_keeps_the_content_in_local_history(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("mine\n"))], cx);
    fixture.run(OPEN);
    fixture.select("a.txt");
    fixture.run(ROLLBACK);
    assert_eq!(std::fs::read_to_string(fixture.root().join("a.txt")).unwrap(), "mine\n", "not before the answer");
    fixture.confirm();
    assert_eq!(std::fs::read_to_string(fixture.root().join("a.txt")).unwrap(), "1\n");
    let file = fixture.root().join("a.txt");
    let kept = fixture.workbench.read_with(fixture.cx, |workbench, _| {
        let folder = crate::local_history::entries_folder(&workbench.history_home(), &uri_string("file", &file));
        let entries = crate::local_history::read_entries(&folder).unwrap();
        std::fs::read_to_string(folder.join(&entries.last().expect("an entry").id)).unwrap()
    });
    assert_eq!(kept, "mine\n");
    assert!(fixture.rows().is_empty());
}

#[gpui::test]
fn files_are_deleted_ignored_and_moved_to_a_changelist(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n")), ("b.txt", Some("1\n"), Some("2\n")), ("out/[x].log", None, Some("1\n")), ("junk", None, Some("1\n"))], cx);
    fixture.run(OPEN);
    fixture.select("junk");
    fixture.run(DELETE);
    assert!(fixture.root().join("junk").exists(), "not before the answer");
    fixture.confirm();
    assert!(!fixture.root().join("junk").exists());
    fixture.select("[x].log");
    fixture.run(IGNORE);
    assert_eq!(std::fs::read_to_string(fixture.root().join(".gitignore")).unwrap(), "/out/\\[x].log\n");
    assert_eq!(fixture.rows(), ["x Changes", "  x a.txt", "  x b.txt", "o Unversioned Files", "  o .gitignore"]);
    fixture.select("b.txt");
    fixture.run(NEW_LIST);
    let mut window = fixture.window(false);
    window.simulate_input("Later");
    window.simulate_keystrokes("enter");
    fixture.settle();
    assert_eq!(fixture.rows()[..4], ["x Changes", "  x a.txt", "o Later", "  o b.txt"]);
    fixture.message("only a");
    fixture.run(COMMIT);
    assert_eq!(fixture.git(&["show", "--name-only", "--format=", "HEAD"]), "a.txt");
    // Changelists are there after the window opens again.
    fixture.run(OPEN);
    assert_eq!(fixture.rows()[..3], ["- Changes", "o Later", "  o b.txt"]);
}

#[gpui::test]
fn a_checked_file_that_went_away_stops_the_commit(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n")), ("b.txt", Some("1\n"), Some("2\n"))], cx);
    fixture.run(OPEN);
    fixture.message("both");
    let files = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.checked_files());
    std::fs::write(fixture.root().join("b.txt"), "1\n").unwrap();
    fixture.run(REFRESH);
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| workbench.commit_files(files, false, window, cx));
    fixture.settle();
    assert!(fixture.error().unwrap().starts_with("b.txt has no changes now"));
    assert_eq!(fixture.git(&["log", "--format=%s"]), "first");
}

#[gpui::test]
fn the_keys_of_the_tree(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n")), ("dir/b.txt", Some("1\n"), Some("2\n"))], cx);
    fixture.run(OPEN);
    fixture.window(false).update(|window, cx| {
        let workbench = window.root::<CommitWindow>().unwrap().unwrap().read(cx).workbench.upgrade().unwrap();
        let focus = workbench.read(cx).commit.tree_focus.clone();
        window.focus(&focus, cx);
    });
    let focused = |fixture: &mut Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.rows[workbench.commit.focused.as_ref().and_then(|id| workbench.commit.row(id)).unwrap()].label.clone());
    assert_eq!(focused(&mut fixture), "a.txt");
    fixture.keys("down");
    assert_eq!(focused(&mut fixture), "b.txt");
    fixture.keys("space");
    assert_eq!(fixture.rows(), ["~ Changes", "  x a.txt", "  o b.txt"]);
    fixture.keys("shift-up space");
    assert_eq!(fixture.rows(), ["x Changes", "  x a.txt", "  x b.txt"]);
    fixture.keys("left");
    assert_eq!(focused(&mut fixture), "Changes");
    fixture.keys("left");
    assert_eq!(fixture.rows(), ["x Changes"]);
    fixture.keys("right");
    fixture.workbench.update(fixture.cx, |workbench, cx| workbench.change_commit_options(|options| options.by_folder = true, cx));
    assert_eq!(fixture.rows(), ["x Changes", "  x dir", "    x b.txt", "  x a.txt"]);
    fixture.keys("escape");
    assert!(!fixture.is_open());
}

#[gpui::test]
fn docked_commit_keeps_the_file_list_above_structure_with_git_open(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("before\n"), Some("after\n")), ("b.txt", None, Some("new\n"))], cx);
    fixture.cx.simulate_resize(size(px(1660.), px(970.)));
    fixture.run("rscode.toolWindow.structure");
    fixture.run("rscode.toolWindow.git");
    fixture.run(OPEN);
    fixture.run(DOCK);
    fixture.cx.update(|window, _| window.refresh());
    fixture.settle();
    let mut bounds = |id: &'static str| fixture.cx.debug_bounds(id).unwrap_or_else(|| panic!("missing {id}"));
    let (tree, message, button, lower) = (bounds("commit-tree"), bounds("commit-message"), bounds(COMMIT), bounds("structure-title"));
    assert!(tree.size.height >= px(3. * draw::ROW_HEIGHT), "{tree:?}");
    assert!(message.size.height >= px(30.) && tree.bottom() <= message.top());
    assert!(message.bottom() < button.top() && button.bottom() < lower.top());
    fixture.message("keep this draft");
    fixture.run("rscode.toolWindow.structure");
    fixture.settle();
    assert!(fixture.cx.debug_bounds("commit-tree").unwrap().size.height > tree.size.height);
    assert!(fixture.cx.debug_bounds("commit-message").unwrap().size.height > message.size.height);
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.value.clone()), "keep this draft");
}

#[gpui::test]
fn the_view_docks_and_remembers_it(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    fixture.run(OPEN);
    fixture.run(DOCK);
    assert!(!fixture.is_open());
    fixture.workbench.read_with(fixture.cx, |workbench, _| {
        assert_eq!(workbench.side_bar_view, SideBarView::Commit);
        assert!(workbench.is_part_visible(Part::SideBar));
    });
    fixture.cx.update(|window, _| window.refresh());
    fixture.cx.run_until_parked();
    assert!(fixture.cx.debug_bounds("commit-tree").is_some());
    let (toolbar, last) = (fixture.cx.debug_bounds("commit-tree").unwrap(), fixture.cx.debug_bounds(COLLAPSE_ALL).unwrap());
    assert!(last.right() <= toolbar.right(), "the toolbar fits the side bar: {last:?} {toolbar:?}");
    fixture.message("draft");
    fixture.run("workbench.action.closeSidebar");
    fixture.run(OPEN);
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.selected_text()), "draft");
    assert!(!fixture.is_open(), "it opens where it was");
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert!(workbench.is_part_visible(Part::SideBar)));
    // Show Diff opens an editor with the checkboxes.
    fixture.select("a.txt");
    fixture.run(SHOW_DIFF);
    fixture.cx.update(|window, _| window.refresh());
    fixture.cx.run_until_parked();
    assert!(fixture.cx.debug_bounds("commit-change-0").is_some());
    fixture.run(DOCK);
    assert!(fixture.is_open());
    let stored = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.profile_storage.lock().unwrap().get(PROFILE_KEY).map(str::to_owned)).unwrap();
    assert!(stored.contains(r#""docked":false"#), "{stored}");
}

fn restrict_workspace(fixture: &mut Fixture) {
    fixture.workbench.update(fixture.cx, |workbench, cx| {
        let startup = Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage::Storage::in_memory(), user_data: Path::new("") };
        workbench.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(storage::Storage::in_memory())), startup);
        assert!(!workbench.workspace_trust.is_trusted());
        cx.notify();
    });
}

#[gpui::test]
fn close_shortcut_targets_the_focused_commit_or_push_window(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", None, Some("a")), ("b.txt", None, Some("b"))], cx);
    restrict_workspace(&mut fixture);
    let root = fixture.root();
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        for name in ["a.txt", "b.txt"] {
            workbench.open_file(root.join(name), true, window, cx);
        }
    });
    let tabs = |fixture: &Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.editors.editors.len());
    let close = primary_keys("secondary-w");
    fixture.cx.simulate_keystrokes(&primary_keys("secondary-k"));
    fixture.window(false).simulate_input("draft");
    fixture.keys(&close);
    assert_eq!(tabs(&fixture), 2, "the background editor stays open");
    assert!(!fixture.is_open());
    fixture.run(OPEN);
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.selected_text()), "draft");
    fixture.run(PUSH);
    fixture.window(true).simulate_keystrokes(&close);
    fixture.settle();
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.push_window.is_none()));
    assert!(fixture.is_open());
    assert_eq!(tabs(&fixture), 2);
    fixture.cx.simulate_keystrokes(&close);
    fixture.settle();
    assert_eq!(tabs(&fixture), 1, "the main window keeps its own shortcut");
    assert!(fixture.is_open());
}

#[gpui::test]
fn an_untrusted_workspace_runs_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    restrict_workspace(&mut fixture);
    fixture.run(OPEN);
    for command in [REFRESH, COMMIT, STASH, PUSH] {
        fixture.run(command);
    }
    assert!(fixture.rows().is_empty());
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.git.console.since(0)).is_empty());
    assert!(fixture.window(false).debug_bounds("commit-empty").is_some());
}

/// The extension of the owner binds Cmd+K to `git.commitAll`, and VS Code's chords start with it.
#[gpui::test]
fn cmd_k_wins_over_extensions_and_loses_to_the_user(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    let extension = exthost::scan::ScannedExtension {
        id: "k--kato.intellij-idea-keybindings".into(),
        description: Arc::new(json!({ "contributes": { "keybindings": [{ "key": "ctrl+k", "mac": "cmd+k", "command": "git.commitAll", "when": "!inDebugMode && !terminalFocus" }, { "key": "ctrl+k ctrl+s", "mac": "cmd+k cmd+s", "command": "other.chord" }] } })),
        ..exthost::scan::scan_extension(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions/islands"), true).unwrap()
    };
    let defaults = crate::keybindings::default_keybindings(&[extension]);
    let chord = parse_keybinding(&primary_keys("secondary-k"))[0];
    let resolve = |fixture: &mut Fixture, terminal: bool, accessibility: bool| {
        fixture.workbench.update_in(fixture.cx, |workbench, window, _| {
            let mut context = workbench.key_context(window);
            context.insert("terminalFocus".into(), json!(terminal));
            context.insert("accessibilityModeEnabled".into(), json!(accessibility));
            workbench.keybindings.resolver.resolve(&context, &[], chord)
        })
    };
    let user = fixture.folder.join("keybindings.json");
    let load = |fixture: &mut Fixture| {
        let (defaults, user) = (defaults.clone(), user.clone());
        fixture.workbench.update(fixture.cx, |workbench, _| workbench.load_keybindings(defaults, user));
    };
    load(&mut fixture);
    let found = |command: &str| crate::keybindings::Resolution::KbFound { command: command.into(), args: None, bubble: false };
    assert_eq!(resolve(&mut fixture, false, false), found(OPEN));
    if cfg!(target_os = "macos") {
        assert_eq!(resolve(&mut fixture, true, false), found("workbench.action.terminal.clear"));
        assert_eq!(resolve(&mut fixture, true, true), crate::keybindings::Resolution::MoreChordsNeeded, "screen reader chords stay available");
        // Keyboard Shortcuts writes the exact condition of the original binding when removing it.
        let clear = defaults.iter().find(|item| item.command == "workbench.action.terminal.clear").unwrap();
        let removal = json!([{ "key": "cmd+k", "command": "-workbench.action.terminal.clear", "when": clear.when_text.as_deref().unwrap() }]);
        std::fs::write(&user, removal.to_string()).unwrap();
        load(&mut fixture);
        assert_eq!(resolve(&mut fixture, true, false), crate::keybindings::Resolution::MoreChordsNeeded, "removing Clear frees Cmd+K");
    } else {
        assert_ne!(resolve(&mut fixture, true, false), found(OPEN), "the terminal keeps its key");
    }
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.update_setting("rscode.design", json!("classic")));
    assert_eq!(resolve(&mut fixture, false, false), crate::keybindings::Resolution::MoreChordsNeeded, "classic keeps the chords");
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.update_setting("rscode.design", json!("islands")));
    std::fs::write(&user, r#"[{ "key": "cmd+k", "command": "mine" }, { "key": "ctrl+k", "command": "mine" }]"#).unwrap();
    load(&mut fixture);
    assert_eq!(resolve(&mut fixture, false, false), found("mine"));
    assert_eq!(resolve(&mut fixture, true, false), found("mine"));
}

#[gpui::test]
fn the_classic_design_has_none_of_it(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    let ids = |fixture: &mut Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.activity_bar_containers().into_iter().map(|(id, _)| id).collect::<Vec<_>>());
    let islands = ids(&mut fixture);
    assert!(islands.contains(&COMMIT_CONTAINER) && !islands.contains(&"workbench.view.scm"));
    fixture.run("workbench.view.scm");
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert_eq!(workbench.side_bar_view, SideBarView::Scm, "its command still shows it"));
    fixture.run(OPEN);
    assert!(fixture.is_open());
    fixture.workbench.update(fixture.cx, |workbench, cx| {
        workbench.update_setting("rscode.design", json!("classic"));
        cx.notify();
    });
    fixture.settle();
    assert!(!fixture.is_open());
    let classic = ids(&mut fixture);
    assert!(!classic.contains(&COMMIT_CONTAINER) && classic.contains(&"workbench.view.scm"));
    fixture.run(OPEN);
    assert!(!fixture.is_open());
}

#[gpui::test]
fn a_long_branch_keeps_the_push_target_visible_and_editable(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[], cx);
    let branch = "feature/automatic-import-of-external-events-into-the-scheduling-calendar";
    fixture.git(&["checkout", "-q", "-b", branch]);
    let remote = fixture.folder.join("remote.git").to_string_lossy().into_owned();
    fixture.git(&["init", "-q", "--bare", "-b", "main", &remote]);
    fixture.git(&["remote", "add", "origin", &remote]);
    fixture.run(PUSH);
    let mut window = fixture.window(true);
    let (width, height) = push_dialog::MIN_SIZE;
    window.simulate_resize(size(px(width), px(height)));
    fixture.settle();
    let list = window.debug_bounds("push-list").unwrap();
    let target = window.debug_bounds("push-target-0").unwrap();
    assert!(target.size.width >= px(80.) && list.contains(&target.center()) && target.right() <= list.right(), "{target:?} inside {list:?}");
    window.simulate_mouse_move(target.center(), None, Modifiers::none());
    window.run_until_parked();
    window.executor().advance_clock(Duration::from_millis(1500));
    window.run_until_parked();
    assert!(window.debug_bounds("workbench-hover").is_some());
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert_eq!(workbench.hovers.shown_text(), Some(format!("origin : {branch}").as_str())));
    window.simulate_click(target.center(), Modifiers::none());
    fixture.settle();
    fixture.workbench.read_with(fixture.cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("target opens the branch field");
        assert_eq!(input.input_box.value, branch);
    });
    window.simulate_input("release/next");
    window.simulate_keystrokes("enter");
    fixture.settle();
    assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.push_dialog_states()), ["origin/release/next"]);
    assert_eq!(fixture.git(&["--git-dir", &remote, "for-each-ref"]), "");
}

#[gpui::test]
fn push_sends_only_from_the_dialogs_button(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("1\n"), Some("2\n"))], cx);
    let remote = fixture.folder.join("remote.git").to_string_lossy().into_owned();
    fixture.git(&["init", "-q", "--bare", "-b", "main", &remote]);
    fixture.git(&["remote", "add", "origin", &remote]);
    fixture.git(&["push", "-q", "-u", "origin", "main"]);
    fixture.git(&["checkout", "-q", "-b", "topic"]);
    let pushed = |fixture: &Fixture| fixture.git(&["--git-dir", &remote, "log", "--all", "--topo-order", "--format=%s"]);
    fixture.run(OPEN);
    fixture.message("second");
    fixture.run(COMMIT_AND_PUSH);
    assert_eq!(fixture.git(&["log", "-1", "--format=%s"]), "second");
    assert_eq!(pushed(&fixture), "first", "the commit only opens the dialog");
    let mut window = fixture.window(true);
    for selector in ["push-list", "push-row-0", "push-row-1", "push-target-0", "push-tags", push_dialog::RUN] {
        assert!(window.debug_bounds(selector).is_some(), "{selector} draws");
    }
    fixture.run(push_dialog::FORCE);
    assert_eq!(pushed(&fixture), "first", "force waits for the answer");
    fixture.window(true).simulate_keystrokes("escape");
    fixture.settle();
    fixture.click_in(true, push_dialog::RUN);
    assert_eq!(pushed(&fixture), "second\nfirst");
    assert_eq!(fixture.git(&["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/topic");
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.push_window.is_none()));
    // Without the dialog its commands do nothing.
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "third"]);
    fixture.run(push_dialog::RUN);
    assert_eq!(pushed(&fixture), "second\nfirst");
}

/// The user presses the button, the agent of the test holds the question.
fn generate(fixture: &mut Fixture) -> Agent {
    let agent = fixture.workbench.update(fixture.cx, |workbench, _| {
        agree(workbench);
        Agent::install(workbench)
    });
    fixture.run(OPEN);
    agent
}

fn typed(fixture: &mut Fixture) -> String {
    fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.message.value.clone())
}

fn undo(fixture: &mut Fixture) -> String {
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.commit.message.undo(false));
    typed(fixture)
}

#[gpui::test]
fn a_generated_message_is_about_exactly_what_is_checked(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some("one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n")), ("b.txt", Some("b\n"), Some("unchecked\n"))], cx);
    let agent = generate(&mut fixture);
    fixture.click("commit-change-1");
    fixture.click("commit-check-2");
    fixture.message("про числа");
    fixture.click(GENERATE);
    let prompt = agent.prompt();
    assert!(prompt.contains("+one\n") && !prompt.contains("+ten\n") && !prompt.contains("unchecked"), "{prompt}");
    assert!(prompt.contains("про числа") && prompt.contains("\nfirst\n"));
    // Git is free while the agent works, and the button stops it.
    assert!(!fixture.root().join(".git/index.lock").exists());
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.message_agent.is_writing(MessagePlace::Commit) && workbench.commit.busy.is_none()));
    assert!(agent.answer(Ok("```\nНазвать первое число\n```")));
    fixture.settle();
    assert_eq!(typed(&mut fixture), "Назвать первое число");
    assert_eq!(undo(&mut fixture), "про числа", "one undo brings the user's text back");
    assert_eq!(fixture.git(&["log", "--format=%s"]), "first", "nothing is committed");
    assert_eq!(fixture.git(&["diff", "--cached", "--name-only"]), "");
}

#[gpui::test]
fn the_first_message_of_a_project_asks_where_the_diff_goes(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("a"), Some("b"))], cx);
    let agent = fixture.workbench.update(fixture.cx, |workbench, _| Agent::install(workbench));
    fixture.run(OPEN);
    fixture.click(GENERATE);
    let title = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.dialog_texts()).unwrap().0;
    assert!(title.starts_with("Send the Diff to "), "{title}");
    fixture.window(false).simulate_keystrokes("escape");
    fixture.settle();
    assert_eq!((agent.asked(), fixture.error()), (0, None));
    assert!(!fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.message_agent.is_writing(MessagePlace::Commit)));

    // Send alone is for this time.
    for (remember, asks) in [(false, true), (true, true), (false, false)] {
        fixture.click(GENERATE);
        assert_eq!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.dialog_texts().is_some()), asks);
        if asks {
            fixture.workbench.update(fixture.cx, |workbench, _| workbench.dialogs[0].checked = remember);
            fixture.confirm();
        }
        assert!(agent.answer(Ok("Message")));
        fixture.settle();
    }
}

#[gpui::test]
fn a_generated_message_never_replaces_what_the_user_did_meanwhile(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("a"), Some("b")), ("c.txt", Some("c"), Some("d"))], cx);
    let agent = generate(&mut fixture);
    fixture.click(GENERATE);
    fixture.message("my own words");
    assert!(agent.answer(Ok("Suggested")));
    fixture.settle();
    assert_eq!(typed(&mut fixture), "my own words");
    fixture.click("agent-message-use");
    assert_eq!(typed(&mut fixture), "Suggested");
    assert_eq!(undo(&mut fixture), "my own words");

    // Another selection: the message is about files that the commit does not take any more.
    fixture.click(GENERATE);
    fixture.click("commit-check-2");
    assert!(agent.answer(Ok("Both files")));
    fixture.settle();
    assert_eq!(typed(&mut fixture), "my own words");
    fixture.click("agent-message-close");
    assert!(fixture.window(false).debug_bounds("agent-message-line").is_none());
    assert_eq!(typed(&mut fixture), "my own words");
}

#[gpui::test]
fn a_second_press_or_a_closed_window_stops_the_agent(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("a"), Some("b"))], cx);
    let agent = generate(&mut fixture);
    fixture.click(GENERATE);
    fixture.click(GENERATE);
    assert!(!agent.answer(Ok("late")), "nobody waits for the answer");
    fixture.click(GENERATE);
    fixture.run(CLOSE);
    assert!(!agent.answer(Ok("late")));
    fixture.settle();
    assert_eq!(typed(&mut fixture), "");
    fixture.run(OPEN);
    fixture.click(GENERATE);
    fixture.workbench.update(fixture.cx, |workbench, cx| workbench.revoke_commit_trust(cx));
    fixture.settle();
    assert!(!agent.answer(Ok("late")));
}

#[gpui::test]
fn why_there_is_no_message_shows_in_the_commit_window(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("a"), Some("b"))], cx);
    let agent = generate(&mut fixture);
    fixture.click(GENERATE);
    assert!(agent.answer(Err("Codex is not installed.")));
    fixture.settle();
    assert_eq!(fixture.error().as_deref(), Some("Codex is not installed."));
    // The file changes after the list was read: the diff would be another one than the list shows.
    std::fs::write(fixture.root().join("a.txt"), "changed since").unwrap();
    fixture.click(GENERATE);
    assert_eq!(agent.asked(), 0);
    assert!(fixture.error().unwrap().contains("a.txt has changed since"));
    // Nothing is checked.
    fixture.run(REFRESH);
    fixture.click("commit-check-1");
    fixture.run(GENERATE);
    assert_eq!(agent.asked(), 0);
}

#[gpui::test]
fn an_amended_commit_is_described_whole(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some("original\n"), Some("working\n"))], cx);
    let agent = generate(&mut fixture);
    fixture.click(AMEND);
    fixture.click(GENERATE);
    let prompt = agent.prompt();
    // The commit adds the file, as the amended one did.
    assert!(prompt.contains("+working\n") && !prompt.contains("-original") && prompt.contains("The message so far.") && prompt.contains("\nfirst\n"), "{prompt}");
    assert!(!prompt.contains("The subjects of the last commits"), "the commit that goes is no example");
    assert!(agent.answer(Ok("Add a file")));
    fixture.settle();
    assert_eq!(typed(&mut fixture), "Add a file");
    fixture.run(AMEND);
    assert_eq!(typed(&mut fixture), "");
}

/// The agent for a file of the list: the file opens in the main window and the user is asked there. A file no agent may
/// see says why in this view, and nothing touches git.
#[gpui::test]
fn a_conflicted_file_opens_for_the_agent(cx: &mut TestAppContext) {
    let names = ["a.txt", "Cargo.lock", ".env"];
    let mut fixture = fixture(&names.map(|name| (name, Some("one\n"), Some("one\n"))), cx);
    let root = fixture.root();
    let write = |text: &str| names.iter().for_each(|name| std::fs::write(root.join(name), text).unwrap());
    fixture.git(&["checkout", "-q", "-b", "side"]);
    write("side\n");
    fixture.git(&["commit", "-q", "-a", "-m", "side"]);
    fixture.git(&["checkout", "-q", "main"]);
    write("main\n");
    fixture.git(&["commit", "-q", "-a", "-m", "main"]);
    assert!(GitRunner::new("git", &root, Arc::default()).run(&GitCommand::new(["merge", "side"])).is_err());
    fixture.workbench.update_in(fixture.cx, |workbench, window, _| workbench.auxiliary_windows.main_window = Some(window.window_handle()));
    fixture.run(OPEN);

    for (name, reason) in [("Cargo.lock", "lock file"), (".env", "private file")] {
        fixture.select(name);
        fixture.workbench.update(fixture.cx, |workbench, cx| workbench.resolve_selected_with_agent(cx));
        fixture.settle();
        assert!(fixture.error().is_some_and(|error| error.contains(reason)), "{name}");
    }
    let mut window = fixture.window(false);
    let row = window.debug_bounds("commit-row-a.txt").expect("the row draws").center();
    window.simulate_mouse_down(row, MouseButton::Right, Modifiers::none());
    let menu = fixture.workbench.read_with(fixture.cx, |workbench, _| format!("{:?}", workbench.context_menu.as_ref().expect("the row's menu").levels[0].actions));
    assert!(menu.contains("Mark as Resolved") && menu.contains("Resolve with Agent"), "{menu}");
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| workbench.hide_context_menu(window, cx));

    fixture.select("a.txt");
    fixture.workbench.update(fixture.cx, |workbench, cx| workbench.resolve_selected_with_agent(cx));
    fixture.settle();
    fixture.workbench.read_with(fixture.cx, |workbench, _| {
        assert!(workbench.dialogs.first().expect("the question").dialog.message.starts_with("Send the Conflict to "));
        let editor = workbench.editors.active().expect("the file is open");
        assert_eq!((editor.document().path.clone(), editor.document().lines[0].as_str()), (root.join("a.txt"), "<<<<<<< HEAD"));
    });
    assert!(fixture.git(&["status", "--porcelain"]).lines().all(|line| line.starts_with("UU ") || line.starts_with("??")), "still unresolved");
}
