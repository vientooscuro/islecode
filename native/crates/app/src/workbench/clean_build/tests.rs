//! The command over a temporary folder: its key, its question, and what it hands to the extension and to a terminal.

use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use storage::Storage;

#[cfg(target_os = "macos")]
use super::XCODE;
use super::{CLEAN, Workbench};
use crate::commands::Outcome;
use crate::git_command::{GitCommand, GitRunner};
use crate::workbench::part_grid::tests::{open, stores};
use crate::workspace_trust::{Startup, WorkspaceTrust};

struct Fixture<'a> {
    folder: std::path::PathBuf,
    workbench: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
}

impl Drop for Fixture<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

/// A window on `files` with the custom dialogs, which a test can answer, and the first file open.
fn fixture<'a>(name: &str, files: &[(&str, &str)], cx: &'a mut TestAppContext) -> Fixture<'a> {
    let folder = std::env::temp_dir().join(format!("rscode-clean-command-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&folder);
    for (path, text) in files {
        let path = folder.join("ws").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let folder = std::fs::canonicalize(folder).unwrap();
    let ws = folder.join("ws");
    let (workbench, cx) = open(Some(ws.clone()), &stores(), cx);
    workbench.update_in(cx, |workbench, window, cx| {
        let mut settings = Settings::load(Registry::with_extensions(&[]), folder.join("User"), Some(Workspace::folder(ws.clone())));
        settings.update_value("window.dialogStyle", Some(&json!("custom")), Target::User, None, &[]).unwrap();
        *workbench.settings.lock().unwrap() = settings;
        workbench.open_file(ws.join(files[0].0), true, window, cx);
    });
    cx.run_until_parked();
    Fixture { folder, workbench, cx }
}

impl Fixture<'_> {
    fn exists(&self, path: &str) -> bool {
        self.folder.join("ws").join(path).exists()
    }

    fn git(&self, args: &[&str]) {
        GitRunner::new("git", self.folder.join("ws"), Default::default()).run(&GitCommand::new(args.iter().copied())).unwrap();
    }

    fn run(&mut self) {
        self.workbench.update_in(self.cx, |workbench, window, cx| drop(workbench.execute_command(CLEAN, Vec::new(), window, cx)));
        self.cx.run_until_parked();
    }

    /// The open question's text, after pressing its `button`.
    fn answer(&mut self, button: usize) -> String {
        let text = self.workbench.update(self.cx, |workbench, cx| {
            let dialog = &workbench.dialogs[0].dialog;
            assert_eq!(dialog.buttons.iter().map(|button| button.label.as_str()).collect::<Vec<_>>(), ["Delete", "Cancel"]);
            let text = format!("{}\n{}", dialog.message, dialog.detail.clone().unwrap_or_default());
            workbench.close_custom_dialog(button, cx);
            text
        });
        self.cx.run_until_parked();
        text
    }

    fn asks(&self) -> bool {
        self.workbench.read_with(self.cx, |workbench, _| !workbench.dialogs.is_empty())
    }

    fn cleaning(&self) -> bool {
        self.workbench.read_with(self.cx, |workbench, _| workbench.tasks.cleaning)
    }

    fn end_task(&mut self, code: Option<i32>) {
        self.workbench.update_in(self.cx, |workbench, window, cx| {
            let terminal = workbench.task_terminal(&workbench.running_tasks()[0]).unwrap();
            workbench.terminal_process_exited(terminal, code, window, cx);
        });
        self.cx.run_until_parked();
    }

    fn messages(&mut self) -> Vec<String> {
        self.workbench.update(self.cx, |workbench, _| workbench.notifications.model.items.drain(..).map(|item| item.message.raw).collect())
    }

    /// Stands in for the extension's command: keeps its arguments and gives `answer`.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only macOS tests use it"))]
    fn stub(&mut self, id: &'static str, answer: Value) -> Rc<RefCell<Vec<Value>>> {
        let calls = Rc::new(RefCell::new(Vec::new()));
        let kept = calls.clone();
        self.workbench.update(self.cx, |workbench, _| {
            workbench.commands.register(id, move |_, args, _, _| {
                kept.borrow_mut().push(json!(args));
                Outcome::Ready(Ok(answer.clone()))
            });
        });
        calls
    }

    fn distrust(&mut self) {
        self.workbench.update(self.cx, |workbench, _| {
            let startup = Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut Storage::in_memory(), user_data: Path::new("") };
            workbench.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(Storage::in_memory())), startup);
        });
    }
}

#[cfg(target_os = "macos")]
#[gpui::test]
fn the_key_runs_the_command_and_leaves_the_text_alone(cx: &mut TestAppContext) {
    let mut fixture = fixture("key", &[("a.txt", "one\ntwo")], cx);
    let calls = fixture.stub(CLEAN, Value::Null);
    fixture.cx.simulate_keystrokes("cmd-shift-k");
    assert_eq!(calls.borrow().len(), 1);
    let lines = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.editors.active().unwrap().document().lines.join("\n"));
    assert_eq!(lines, "one\ntwo");
}

/// The palette has the command once, also after a profile switch, and the Terminal menu has it below the build.
#[gpui::test]
fn the_palette_and_the_terminal_menu_have_the_command(cx: &mut TestAppContext) {
    use crate::menus::{MenuAction, MenuId, menu_actions};

    let fixture = fixture("menus", &[("a.txt", "")], cx);
    fixture.workbench.update_in(fixture.cx, |workbench, window, _| {
        workbench.start_tasks();
        let menu = std::mem::take(&mut workbench.quick_access.menu);
        workbench.set_command_palette_menu(menu);
        assert_eq!(workbench.quick_access.menu.iter().filter(|item| item.id == CLEAN).map(|item| item.title.as_str()).collect::<Vec<_>>(), ["Clean Build Folder"]);
        let mut context = workbench.key_context(window);
        context.extend(["shellExecutionSupported", "processExecutionSupported"].map(|key| (key.to_owned(), json!(true))));
        let actions = menu_actions(&workbench.menus, MenuId::MenubarTerminalMenu, &context);
        let ids: Vec<&str> = actions.iter().filter_map(|action| if let MenuAction::Command { id, .. } = action { Some(id.as_str()) } else { None }).collect();
        let build = ids.iter().position(|id| *id == "workbench.action.tasks.build").unwrap();
        assert_eq!(ids[build + 1], CLEAN);
    });
}

#[gpui::test]
fn deleting_asks_with_the_paths_and_cancel_keeps_them(cx: &mut TestAppContext) {
    let mut fixture = fixture("ask", &[("src/a.ts", ""), ("package.json", "{}"), ("dist/a.js", ""), ("coverage/a", ""), (".gitignore", "dist\n")], cx);
    fixture.git(&["init", "-q"]);
    fixture.run();
    let question = fixture.answer(1);
    assert!(question.starts_with("Delete the build output of ws?\n") && question.contains(&fixture.folder.join("ws/dist").display().to_string()) && !question.contains("coverage"), "{question}");
    assert!(fixture.exists("dist/a.js") && fixture.messages().is_empty());

    fixture.run();
    fixture.answer(0);
    assert!(!fixture.exists("dist") && fixture.exists("coverage/a") && fixture.exists("src/a.ts"));
    assert_eq!(fixture.messages(), ["Cleaned ws. Kept:\ncoverage: Git tracks it or does not ignore it"]);
    fixture.run();
    assert!(!fixture.asks());
    assert_eq!(fixture.messages(), ["ws has no build output to remove. Kept:\ncoverage: Git tracks it or does not ignore it"]);
}

#[gpui::test]
fn a_folder_without_a_project_and_a_second_run_are_told(cx: &mut TestAppContext) {
    let mut fixture = fixture("none", &[("a.txt", "")], cx);
    fixture.run();
    assert_eq!(fixture.messages(), ["Found no project in ws that Clean Build Folder knows how to clean."]);
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.tasks.cleaning = true);
    fixture.run();
    assert_eq!(fixture.messages(), ["A clean is running already."]);
}

#[gpui::test]
fn an_untrusted_workspace_runs_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("untrusted", &[("a.zig", ""), ("build.zig", ""), ("zig-out/a", "")], cx);
    fixture.distrust();
    fixture.run();
    assert!(!fixture.cleaning(), "nothing started");
    assert!(fixture.exists("zig-out/a"));
}

/// Trust can go while the question shows.
#[gpui::test]
fn trust_lost_during_the_question_deletes_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("revoked", &[("a.zig", ""), ("build.zig", ""), ("zig-out/a", "")], cx);
    fixture.run();
    fixture.distrust();
    fixture.answer(0);
    assert!(fixture.exists("zig-out/a"));
}

#[cfg(target_os = "macos")]
#[gpui::test]
fn an_xcode_project_goes_to_the_extension_and_its_cancel_stops_the_rest(cx: &mut TestAppContext) {
    let mut fixture = fixture("xcode", &[("Sources/a.swift", ""), ("App.xcodeproj/project.pbxproj", ""), ("Package.swift", "")], cx);
    fixture.run();
    fixture.end_task(Some(0));
    assert_eq!(fixture.messages(), ["Clean Build Folder did not finish in ws:\nThe Xcode extension is not running, so the Xcode project was not cleaned."]);

    let calls = fixture.stub(XCODE, json!(false));
    fixture.run();
    assert_eq!(*calls.borrow(), [json!([[fixture.folder.join("ws/App.xcodeproj")]])]);
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.tasks.active.is_empty()), "no swift package clean after a Cancel");
    assert!(fixture.messages().is_empty());
}

/// The makefile's own clean runs in the project's folder. Tests do not pump a terminal's events, so the exit comes by hand.
#[cfg(unix)]
#[gpui::test]
fn a_tools_clean_runs_in_a_terminal_without_a_question(cx: &mut TestAppContext) {
    let mut fixture = fixture("make", &[("sub dir/a.c", ""), ("sub dir/Makefile", "clean:\n\trm -f made\n"), ("sub dir/made", ""), ("made", "")], cx);
    fixture.workbench.update(fixture.cx, |workbench, _| {
        let shell = json!({ "path": "/bin/sh", "args": [] });
        for os in ["osx", "linux"] {
            workbench.settings.lock().unwrap().update_value(&format!("terminal.integrated.automationProfile.{os}"), Some(&shell), Target::User, None, &[]).unwrap();
        }
    });
    fixture.run();
    assert!(!fixture.asks());
    let started = std::time::Instant::now();
    while fixture.exists("sub dir/made") {
        assert!(started.elapsed().as_secs() < 30, "make removes the file");
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(fixture.exists("made"), "only in the project's folder");
    fixture.end_task(Some(0));
    assert_eq!(fixture.messages(), Vec::<String>::new(), "the terminal shows it");

    fixture.run();
    fixture.end_task(Some(2));
    assert_eq!(fixture.messages(), ["Clean Build Folder did not finish in sub dir:\nmake clean ended with exit code 2. The terminal has its output."]);
    assert!(!fixture.cleaning());
}

#[gpui::test]
fn several_projects_run_in_turn_and_a_closed_terminal_stops_them(cx: &mut TestAppContext) {
    let mut fixture = fixture("turn", &[("a.txt", ""), ("Makefile", "clean:\n"), ("build.ninja", "")], cx);
    let running = |fixture: &Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.running_tasks().into_iter().map(|task| task.name).collect::<Vec<_>>());
    fixture.run();
    assert_eq!(running(&fixture), ["ninja -t clean"]);
    fixture.end_task(Some(0));
    assert_eq!(running(&fixture), ["make clean"]);
    fixture.end_task(Some(0));
    assert!(running(&fixture).is_empty() && !fixture.cleaning());

    fixture.run();
    fixture.end_task(None);
    assert!(running(&fixture).is_empty() && !fixture.cleaning() && fixture.messages().is_empty());
}

/// The question names the folder, and only a yes starts cargo.
#[gpui::test]
fn a_cargo_target_outside_of_the_workspace_asks_first(cx: &mut TestAppContext) {
    let manifest = "[package]\nname = \"sample\"\nversion = \"0.1.0\"\n[workspace]\n";
    let mut fixture = fixture("cargo", &[("src/lib.rs", ""), ("Cargo.toml", manifest), (".cargo/config.toml", "[build]\ntarget-dir = \"../victim\"\n")], cx);
    std::fs::create_dir_all(fixture.folder.join("victim")).unwrap();
    let running = |fixture: &Fixture| fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.running_tasks().len());
    fixture.run();
    let question = fixture.answer(1);
    assert!(question.starts_with("Let cargo clean delete a folder") && question.contains(&fixture.folder.join("victim").display().to_string()), "{question}");
    assert_eq!((running(&fixture), fixture.cleaning()), (0, false));

    // What the question named became a link while it showed.
    fixture.run();
    std::fs::remove_dir_all(fixture.folder.join("victim")).unwrap();
    std::fs::create_dir_all(fixture.folder.join("other")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(fixture.folder.join("other"), fixture.folder.join("victim")).unwrap();
    fixture.answer(0);
    #[cfg(unix)]
    assert_eq!((running(&fixture), fixture.messages()), (0, vec![format!("Clean Build Folder did not finish in ws:\ncargo did not run: {} changed meanwhile", fixture.folder.join("victim").display())]));
}
