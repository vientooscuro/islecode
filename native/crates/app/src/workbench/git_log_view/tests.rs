use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use gpui::{Entity, Modifiers, MouseButton, TestAppContext, VisualTestContext};
use serde_json::{Value, json};

use super::super::git_branches_view::{Tree, TreeItem, tree};
use super::*;
use crate::git_log::tests::TestRepository;
use crate::host_sync::HostSync;
use crate::workbench::agent_message::tests::{Agent, agree};
use crate::workspace_trust::{Startup, WorkspaceTrust};

const TOGGLE: &str = "rscode.toolWindow.git";

/// A window of the islands design with the repository in its source control.
pub(in crate::workbench) fn window<'a>(repository: &TestRepository, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    window_with_keymap(repository, None, cx)
}

fn window_with_keymap<'a>(repository: &TestRepository, keymap: Option<exthost::scan::ScannedExtension>, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    let app_root = PathBuf::from(env!("VSCODE_SRC"));
    let theme = crate::theme::load_theme(&[exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()], "Dark Modern").unwrap();
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let user = std::env::temp_dir().join(format!("rscode-git-log-view-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let islands = exthost::scan::scan_extension(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions/islands"), true).unwrap();
    let mut extensions = vec![("rscode.islands", &*islands.description)];
    if let Some(keymap) = &keymap {
        extensions.push((keymap.id.as_str(), &*keymap.description));
    }
    let keys = user.join("keybindings.json");
    let settings = Arc::new(Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&extensions), user, None)));
    let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root, None, crate::languages::Languages::new(&[]), settings, HostSync::new(std::sync::mpsc::channel().0), cx));
    cx.simulate_resize(gpui::size(px(1800.), px(1000.)));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.skip_dialogs = true;
        if let Some(keymap) = keymap {
            workbench.load_keybindings(crate::keybindings::default_keybindings(&[keymap]), keys);
        }
        let input = json!({ "scheme": "vscode-scm", "path": "git/scm0/input" });
        drop(workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), json!({ "scheme": "file", "path": repository.root }), Value::Null, input], window, cx));
    });
    (workbench, cx)
}

pub(in crate::workbench) fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.run_until_parked();
        cx.executor().advance_clock(Duration::from_millis(500));
        cx.run_until_parked();
        cx.update(|window, _| window.refresh());
    }
    cx.run_until_parked();
}

pub(in crate::workbench) fn run(workbench: &Entity<Workbench>, command: &str, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
    settle(cx);
}

pub(in crate::workbench) fn act(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, run: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>)) {
    workbench.update_in(cx, run);
    settle(cx);
}

pub(in crate::workbench) fn click(selector: &'static str, cx: &mut VisualTestContext) {
    let bounds = cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    settle(cx);
}

/// Opens the context menu at `selector` and runs its item.
fn menu(workbench: &Entity<Workbench>, selector: &'static str, item: &str, cx: &mut VisualTestContext) {
    let bounds = cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws"));
    cx.simulate_mouse_down(bounds.center(), MouseButton::Right, Modifiers::none());
    cx.run_until_parked();
    act(workbench, cx, |workbench, window, cx| {
        let run = workbench.context_menu.as_ref().expect("a menu shows").item_runs.get(&format!("git-menu-{item}")).unwrap_or_else(|| panic!("{item} is in the menu")).clone();
        workbench.hide_context_menu(window, cx);
        run(workbench, window, cx);
    });
}

fn subjects(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| workbench.git.log.commits.iter().map(|commit| commit.subject.to_string()).collect())
}

fn messages(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.text()).collect())
}

fn repository(name: &str) -> TestRepository {
    let test = TestRepository::new(name);
    for file in ["one", "two", "three", "four"] {
        test.commit(&format!("src/{file}.rs"), file, file);
    }
    test
}

#[test]
fn names_become_a_tree() {
    let names: Vec<(usize, &str)> = ["a/b/one", "a/b/two", "c", "d/e/f/three"].into_iter().enumerate().collect();
    let rows = |join: bool, closed: &'static str| tree(&names, join, "", 0, &|key| key != closed).into_iter().map(|row| (row.depth, row.label)).collect::<Vec<_>>();
    let expected = |rows: &[(usize, &str)]| rows.iter().map(|(depth, label)| (*depth, (*label).to_owned())).collect::<Vec<_>>();
    assert_eq!(rows(true, ""), expected(&[(0, "a/b"), (1, "one"), (1, "two"), (0, "d/e/f"), (1, "three"), (0, "c")]));
    assert_eq!(rows(false, "/d"), expected(&[(0, "a"), (1, "b"), (2, "one"), (2, "two"), (0, "d"), (0, "c")]));
}

#[test]
fn days_start_at_local_midnight() {
    let (day, next) = (day_start("2026-01-31", 0).unwrap(), day_start("2026-01-31", 1).unwrap());
    assert!((23 * 3600..=25 * 3600).contains(&(next - day)));
    assert_eq!(date_text(day, "%d.%m.%Y, %H:%M"), "31.01.2026, 00:00");
    assert_eq!((day_start("31.01.2026", 0), day_start("2026-02-30", 0)), (None, None));
}

#[gpui::test]
fn maximizing_the_full_width_git_panel_is_temporary_and_restores_both_side_bars(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("maximize");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, _, cx| {
        for part in [Part::SideBar, Part::AuxiliaryBar] {
            workbench.set_part_hidden(part, false, cx);
        }
        let grid = workbench.part_grid.grid.as_mut().unwrap();
        grid.resize(Part::SideBar, 271.);
        grid.resize(Part::AuxiliaryBar, 313.);
        grid.resize(Part::Panel, 354.);
    });
    let layout = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.parts_layout_state().unwrap());
    let before = layout(cx);
    assert!(before.side_bar.visible && before.auxiliary_bar.visible);
    let maximize = "workbench.action.toggleMaximizedPanel";
    let height = cx.debug_bounds("git-log-list").unwrap().size.height;
    run(&workbench, maximize, cx);
    workbench.read_with(cx, |workbench, _| {
        assert!(workbench.is_panel_maximized());
        let grid = workbench.part_grid.grid.as_ref().unwrap();
        for part in [Part::SideBar, Part::AuxiliaryBar, Part::Editor] {
            assert!(!grid.is_visible(part));
        }
        assert_eq!(grid.part_bounds(Part::Panel).unwrap()[3], grid.dimensions()[1]);
    });
    assert!(cx.debug_bounds("git-log-list").unwrap().size.height > height + px(300.));
    assert_eq!(layout(cx), before);
    run(&workbench, maximize, cx);
    assert_eq!(layout(cx), before);
    assert_eq!(cx.debug_bounds("git-log-list").unwrap().size.height, height);
    run(&workbench, maximize, cx);
    run(&workbench, TOGGLE, cx);
    workbench.read_with(cx, |workbench, _| {
        assert!(!workbench.is_panel_maximized());
        assert!(!workbench.is_part_visible(Part::Panel));
        assert!(workbench.is_part_visible(Part::Editor));
    });
    run(&workbench, TOGGLE, cx);
    assert_eq!(layout(cx), before);
    run(&workbench, maximize, cx);
    run(&workbench, "workbench.action.focusActiveEditorGroup", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::Editor)));
    run(&workbench, maximize, cx);
    run(&workbench, "workbench.action.toggleZenMode", cx);
    run(&workbench, "workbench.action.toggleZenMode", cx);
    assert_eq!(layout(cx), before);
    run(&workbench, maximize, cx);
    run(&workbench, "rscode.toolWindow.structure", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.top_tool_window_shown() && workbench.structure_shown()));
    run(&workbench, maximize, cx);
    run(&workbench, "workbench.debug.action.toggleRepl", cx);
    workbench.read_with(cx, |workbench, _| {
        assert!(!workbench.git_window_visible());
        assert!(workbench.is_part_visible(Part::Editor));
        assert!(workbench.is_part_visible(Part::Panel));
    });
    assert_eq!(layout(cx).side_bar, before.side_bar);
    assert_eq!(layout(cx).auxiliary_bar, before.auxiliary_bar);
}

#[gpui::test]
fn the_tool_window_opens_on_the_log_and_closes(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("window");
    let (workbench, cx) = window(&test, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.git.repository.is_none()), "nothing runs before it shows");
    run(&workbench, TOGGLE, cx);
    assert_eq!(subjects(&workbench, cx), ["four", "three", "two", "one"]);
    for selector in ["git-tab-Log", "git-tab-Console", "git-tab-Worktrees", "git-branches-search", "git-log-search", "git-commit-3", "git-files-diff"] {
        assert!(cx.debug_bounds(selector).is_some(), "{selector} draws");
    }
    let (branches, log, files) = (cx.debug_bounds("git-branches").unwrap(), cx.debug_bounds("git-log-list").unwrap(), cx.debug_bounds("git-files-diff").unwrap());
    assert!(branches.right() <= log.left() && log.right() <= files.left());
    run(&workbench, TOGGLE, cx);
    assert!(!workbench.read_with(cx, |workbench, _| workbench.git_window_visible()));
    assert!(cx.debug_bounds("git-log-list").is_none());
}

#[gpui::test]
fn the_working_copy_uses_the_real_index_and_keeps_the_draft_across_history(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("working copy");
    test.write("src/one.rs", "staged");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    assert!(cx.debug_bounds("git-working-pane").is_some());
    click("git-working-tree", cx);
    click("git-working-file-1", cx);
    assert!(cx.debug_bounds("git-Unstaged-0").is_none(), "collapsing the folder removes its leaf");
    click("git-working-path", cx);
    click("git-Unstaged-0", cx);
    assert_eq!(test.git(&["show", ":src/one.rs"]), "staged");
    click("git-Staged-0", cx);
    assert_eq!(test.git(&["show", ":src/one.rs"]), "one");
    click("git-stage-all", cx);
    test.write("src/one.rs", "later");
    act(&workbench, cx, |workbench, _, cx| workbench.commit_files_changed(cx));
    for selector in ["git-Unstaged-0", "git-Staged-0"] {
        assert!(cx.debug_bounds(selector).is_some(), "{selector}");
    }
    act(&workbench, cx, |workbench, _, cx| {
        workbench.edit_git_field(GitField::Summary, |input| input.insert(None, "Use the staged version"), cx);
        workbench.edit_git_field(GitField::Description, |input| input.insert(None, "Keep the worktree."), cx);
    });
    click("git-commit-1", cx);
    assert!(cx.debug_bounds("git-files-diff").is_some());
    click("git-working-row", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.git.selected.is_empty()));
    click("git-working-commit", cx);
    assert_eq!(test.git(&["log", "-1", "--format=%B"]), "Use the staged version\n\nKeep the worktree.", "{:?}", messages(&workbench, cx));
    assert_eq!(test.git(&["show", "HEAD:src/one.rs"]), "staged");
    assert_eq!(test.read("src/one.rs"), "later");
    assert_eq!(subjects(&workbench, cx)[0], "Use the staged version");
    assert!(workbench.read_with(cx, |workbench, _| workbench.git.field(GitField::Summary).input.value.is_empty()));
}

fn window_with_idea<'a>(repository: &TestRepository, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    let keymap = exthost::scan::scan_extension(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions/idea-keymap"), true).unwrap();
    window_with_keymap(repository, Some(keymap), cx)
}

#[gpui::test]
fn the_staged_and_unstaged_lists_scroll_independently_with_one_keyboard_focus(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("working lists");
    for index in 0..36 {
        test.write(&format!("ready-{index:02}.rs"), "stage");
        test.write(&format!("draft-{index:02}.rs"), "keep");
    }
    test.git(&["add", "--", "ready-*.rs"]);
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    run(&workbench, "workbench.action.toggleMaximizedPanel", cx);
    let visible = |cx: &mut VisualTestContext, item: &'static str| {
        let bounds = cx.debug_bounds(item).unwrap_or_else(|| panic!("{item} is missing"));
        let files = cx.debug_bounds("git-working-files").unwrap();
        assert!(bounds.top() >= files.top() && bounds.bottom() <= files.bottom(), "{item}: {bounds:?} outside {files:?}");
        bounds
    };
    let first = visible(cx, "git-Unstaged-0");
    let staged = visible(cx, "git-Staged-0");
    assert!(first.bottom() < staged.top());
    assert!(cx.debug_bounds("git-Staged-35").is_none());
    click("git-working-row", cx);
    let press = |cx: &mut VisualTestContext, key| {
        cx.simulate_keystrokes(key);
        settle(cx);
    };
    press(cx, "end");
    visible(cx, "git-Staged-35");
    assert_eq!(visible(cx, "git-Unstaged-0"), first);
    visible(cx, "git-unstage-all");
    press(cx, "home");
    visible(cx, "git-Staged-35");
    press(cx, "left");
    assert!(cx.debug_bounds("git-Unstaged-0").is_none());
    press(cx, "left");
    assert!(cx.debug_bounds("git-Unstaged-0").is_none());
    assert!(visible(cx, "git-unstage-all").bottom() < staged.top());
    press(cx, "right");
    assert_eq!(visible(cx, "git-Unstaged-0"), first);
    click("git-unstage-all", cx);
    assert!(test.git(&["diff", "--cached", "--name-only"]).is_empty());
    assert!(!test.git(&["status", "--porcelain"]).is_empty());
}

#[gpui::test]
fn working_copy_pages_past_empty_sections(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("page changes");
    for index in 0..36 {
        test.write(&format!("ready-{index:02}.rs"), "stage");
    }
    test.git(&["add", "--", "ready-*.rs"]);
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    run(&workbench, "workbench.action.toggleMaximizedPanel", cx);
    click("git-working-row", cx);
    cx.simulate_keystrokes("home pagedown");
    settle(cx);
    run(&workbench, "list.collapse", cx);
    assert!(cx.debug_bounds("git-Staged-0").is_some(), "Page Down must pass the Staged header");
    click("git-unstage-all", cx);
    click("git-working-row", cx);
    cx.simulate_keystrokes("end pageup");
    settle(cx);
    assert!(cx.debug_bounds("git-Unstaged-35").is_none(), "Page Up must move beyond the last file");
    cx.simulate_keystrokes("end up");
    settle(cx);
    assert!(cx.debug_bounds("git-Unstaged-35").is_some());
}

#[gpui::test]
fn working_copy_arrows_navigate_folders_and_sections(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("working folders");
    test.write("src/one.rs", "later");
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    click("git-working-tree", cx);
    click("git-working-row", cx);
    cx.simulate_keystrokes("home right right left left");
    settle(cx);
    assert!(cx.debug_bounds("git-working-file-2").is_some(), "the Staged header must stay below the src folder");
    assert!(cx.debug_bounds("git-Unstaged-0").is_none());
    cx.simulate_keystrokes("right");
    settle(cx);
    assert!(cx.debug_bounds("git-Unstaged-0").is_some());
    cx.simulate_keystrokes("left left left");
    settle(cx);
    assert!(cx.debug_bounds("git-working-file-2").is_none(), "the section should collapse");
}

#[gpui::test]
fn working_copy_home_reveals_the_file_list_in_a_short_panel(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("short changes");
    test.write("staged.rs", "stage");
    test.git(&["add", "--", "staged.rs"]);
    test.write("later.rs", "keep");
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, _, cx| {
        workbench.part_grid.grid.as_mut().unwrap().resize(Part::Panel, 178.);
        cx.notify();
    });
    click("git-working-row", cx);
    let top = cx.debug_bounds("git-working-pane").unwrap().top();
    let header = "git-stage-all";
    let position = cx.debug_bounds(header).unwrap().center();
    cx.simulate_event(gpui::ScrollEvent { position, delta: gpui::ScrollDelta::Pixels(point(px(0.), px(-400.))), ..Default::default() });
    settle(cx);
    assert!(cx.debug_bounds(header).unwrap().top() < top);
    cx.simulate_keystrokes("home");
    settle(cx);
    assert!(cx.debug_bounds(header).unwrap().top() >= top);
    assert!(cx.debug_bounds("git-Unstaged-0").unwrap().bottom() <= cx.debug_bounds("git-working-pane").unwrap().bottom());
    act(&workbench, cx, |workbench, _, cx| {
        workbench.part_grid.grid.as_mut().unwrap().resize(Part::Panel, 88.);
        cx.notify();
    });
    cx.simulate_keystrokes("end");
    settle(cx);
    let staged = cx.debug_bounds("git-Staged-0").unwrap();
    let pane = cx.debug_bounds("git-working-pane").unwrap();
    assert!(staged.top() >= pane.top() && staged.bottom() <= pane.bottom(), "{staged:?} outside {pane:?}");
}

#[gpui::test]
fn working_copy_amend_is_pinned_to_the_displayed_branch_and_head(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("amend head");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    click("git-working-row", cx);
    click("git-working-amend", cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.field(GitField::Summary).input.value.clone()), "four");
    test.git(&["switch", "-q", "-c", "another"]);
    act(&workbench, cx, |workbench, _, cx| {
        workbench.edit_git_field(GitField::Summary, |input| input.set_value("A new title".into()), cx);
        workbench.refresh_git_window(Reload::IfChanged, cx);
    });
    click("git-working-commit", cx);
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "four");
    click("git-working-amend", cx);
    click("git-working-amend", cx);
    click("git-working-commit", cx);
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "A new title", "{:?}", messages(&workbench, cx));
    assert_eq!(test.git(&["rev-list", "--count", "HEAD"]), "4");
    assert_eq!(test.git(&["log", "-1", "--format=%s", "main"]), "four");
}

/// The staged tree, not the file on disk, is what the check gets. The host of `window` is gone, which is no check.
#[gpui::test]
fn working_copy_commits_only_a_checked_tree(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("checked index");
    test.write("new.rs", "staged");
    test.git(&["add", "new.rs"]);
    test.write("new.rs", "on disk");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    click("git-working-row", cx);
    let (sender, host) = std::sync::mpsc::channel();
    let gone = workbench.update(cx, |workbench, _| {
        workbench.skip_dialogs = false;
        std::mem::replace(&mut workbench.host, HostSync::new(sender))
    });
    let commit = |cx: &mut VisualTestContext| {
        act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Summary, |input| input.set_value("Reviewed".into()), cx));
        let bounds = cx.debug_bounds("git-working-commit").unwrap();
        cx.simulate_click(bounds.center(), Modifiers::none());
        cx.run_until_parked();
    };
    commit(cx);
    let asked = host.try_iter().find(|message| message.method == "$activateByEvent" && message.args[0] == "onCommand:_isle.secrets.check").unwrap();
    let _ = asked.reply.unwrap().send(Ok(Value::Null));
    cx.run_until_parked();
    let asked = host.try_iter().find(|message| message.method == "$executeContributedCommand").unwrap();
    assert_eq!(test.git(&["show", &format!("{}:new.rs", asked.args[1]["tree"].as_str().unwrap())]), "staged");
    cx.executor().advance_clock(Duration::from_millis(350));
    cx.run_until_parked();
    assert_eq!(messages(&workbench, cx), ["Checking for secrets..."]);
    let _ = asked.reply.unwrap().send(Ok(json!({ "findings": [{ "severity": "block", "message": "GitHub token", "path": "new.rs", "line": 1 }] })));
    settle(cx);
    assert_eq!(messages(&workbench, cx), Vec::<String>::new());
    workbench.update(cx, |workbench, cx| workbench.close_custom_dialog(2, cx));
    settle(cx);
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "four");
    workbench.update(cx, |workbench, _| workbench.host = gone);
    commit(cx);
    settle(cx);
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "Reviewed");
    assert!(messages(&workbench, cx).iter().any(|message| message.starts_with("Secrets were not checked: Secret Guard did not answer. Committed")));
}

#[gpui::test]
fn working_copy_refuses_new_staged_files_and_keeps_the_summary(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("changed index");
    test.write("src/new.rs", "pending");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    click("git-stage-all", cx);
    click("git-unstage-all", cx);
    assert_eq!(test.git(&["status", "--porcelain"]), "?? src/new.rs");
    click("git-stage-all", cx);
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Summary, |input| input.insert(None, "Reviewed"), cx));
    test.write("unseen", "keep");
    test.git(&["add", "unseen"]);
    click("git-working-commit", cx);
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "four");
    assert_eq!(test.git(&["show", ":unseen"]), "keep");
    assert!(messages(&workbench, cx).iter().any(|message| message.contains("no longer match")));
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.field(GitField::Summary).input.value.clone()), "Reviewed");
}

#[gpui::test]
fn a_message_of_the_working_copy_is_about_the_index(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("working message");
    test.write("src/one.rs", "staged\n");
    test.git(&["add", "-A"]);
    test.write("src/one.rs", "on disk\n");
    let (workbench, cx) = window(&test, cx);
    let agent = workbench.update(cx, |workbench, _| {
        agree(workbench);
        Agent::install(workbench)
    });
    run(&workbench, TOGGLE, cx);
    click("git-working-row", cx);
    let field = |cx: &mut VisualTestContext, field| workbench.read_with(cx, |workbench, _| workbench.git.field(field).input.value.clone());
    let wish = |cx: &mut VisualTestContext| act(&workbench, cx, |workbench, _, cx| {
        workbench.edit_git_field(GitField::Summary, |input| input.insert_separate(Some(0..input.len()), "wish"), cx);
        workbench.edit_git_field(GitField::Description, |input| input.insert_separate(Some(0..input.len()), "details"), cx);
    });
    wish(cx);
    click("git-working-generate", cx);
    let prompt = agent.prompt();
    assert!(prompt.contains("+staged") && !prompt.contains("on disk") && prompt.contains("wish\n\ndetails") && prompt.contains("four\nthree\n"), "{prompt}");
    assert!(!test.root.join(".git/index.lock").exists());
    // An edit on disk is not a part of the commit, so the message still fits.
    test.write("src/two.rs", "later\n");
    act(&workbench, cx, |workbench, _, cx| workbench.commit_files_changed(cx));
    assert!(agent.answer(Ok("Stage one\n\nThe reason.")));
    settle(cx);
    assert_eq!((field(cx, GitField::Summary), field(cx, GitField::Description)), ("Stage one".into(), "The reason.".into()));
    act(&workbench, cx, |workbench, _, cx| {
        workbench.edit_git_field(GitField::Summary, |input| input.undo(false), cx);
        workbench.edit_git_field(GitField::Description, |input| input.undo(false), cx);
    });
    assert_eq!((field(cx, GitField::Summary), field(cx, GitField::Description)), ("wish".into(), "details".into()));

    // The index changes meanwhile: the message waits.
    click("git-working-generate", cx);
    click("git-stage-all", cx);
    assert!(agent.answer(Ok("About one file")));
    settle(cx);
    assert_eq!(field(cx, GitField::Summary), "wish");
    click("agent-message-use", cx);
    assert_eq!((field(cx, GitField::Summary), field(cx, GitField::Description)), ("About one file".into(), String::new()));

    // The reason shows in the editor, and the pane of another repository gets nothing.
    click("git-working-generate", cx);
    assert!(agent.answer(Err("Codex is not signed in.")));
    settle(cx);
    assert!(cx.debug_bounds("agent-message-line").is_some());
    click("agent-message-close", cx);
    assert!(cx.debug_bounds("agent-message-line").is_none());
    click("git-working-generate", cx);
    act(&workbench, cx, |workbench, _, cx| workbench.switch_git_root(None, cx));
    assert!(!agent.answer(Ok("late")));
    assert_eq!(test.git(&["log", "-1", "--format=%s"]), "four");
}

#[gpui::test]
fn no_git_runs_in_an_untrusted_workspace(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("untrusted");
    let (workbench, cx) = window(&test, cx);
    workbench.update(cx, |workbench, _| workbench.workspace_trust = untrusted());
    run(&workbench, TOGGLE, cx);
    assert!(cx.debug_bounds("git-window-message").is_some());
    act(&workbench, cx, |workbench, window, cx| {
        workbench.refresh_git_window(Reload::Log, cx);
        workbench.load_worktrees(cx);
        workbench.create_git_worktree(test.sibling("tree"), "tree".into(), cx);
        workbench.run_git(window, cx, "Fetch", |_| -> Result<(), _> { panic!("git ran") }, |_, (), _, _| {});
    });
    assert!(workbench.read_with(cx, |workbench, _| workbench.git.repository.is_none() && workbench.git.console.last_id() == 0));
}

pub(in crate::workbench) fn untrusted() -> WorkspaceTrust {
    let startup = Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage::Storage::in_memory(), user_data: std::path::Path::new("") };
    WorkspaceTrust::new(Arc::new(Mutex::new(storage::Storage::in_memory())), startup)
}

#[gpui::test]
fn a_selected_commit_shows_its_files_and_message(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("selection");
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    click("git-commit-1", cx);
    workbench.read_with(cx, |workbench, _| {
        let git = &workbench.git;
        assert_eq!(git.details[0].message, "three");
        assert_eq!(git.file_rows.iter().map(|row| row.label.as_str()).collect::<Vec<_>>(), ["src", "three.rs"]);
        assert_eq!(git.containing.as_deref(), Some(&["main".to_owned()][..]));
    });
    let third = cx.debug_bounds("git-commit-3").unwrap();
    cx.simulate_click(third.center(), Modifiers::shift());
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!((workbench.git.selected.len(), workbench.git.files.len(), workbench.git.details.len()), (3, 3, 3)));
    run(&workbench, "list.focusUp", cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.git.selected, BTreeSet::from([2])));
    // Collapsing the folder hides its file.
    click("git-file-0", cx);
    assert!(workbench.read_with(cx, |workbench, _| matches!(workbench.git.file_rows[..], [Tree { item: TreeItem::Folder { open: false, .. }, .. }])));
    cx.simulate_keystrokes("right right");
    settle(cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.file_focused), Some(1));
    cx.simulate_keystrokes("left left");
    settle(cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.file_rows.len()), 1);
}

#[gpui::test]
fn the_search_filters_after_a_pause_and_clears(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("search");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Log, |input| input.insert(None, "thr"), cx));
    assert_eq!(subjects(&workbench, cx), ["three"]);
    act(&workbench, cx, |workbench, _, cx| workbench.filter_git_log(|filter| filter.user = Some("nobody".into()), cx));
    assert!(cx.debug_bounds("git-window-message").is_some() && cx.debug_bounds("git-filter-clear-User").is_some());
    click("git-log-clear", cx);
    assert_eq!(subjects(&workbench, cx).len(), 4);
}

#[gpui::test]
fn new_commits_do_not_move_the_place_or_the_selection(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = TestRepository::new("place");
    for index in 0..120 {
        test.commit_staged(&format!("commit {index}"));
    }
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, _, cx| {
        workbench.select_commits(BTreeSet::from([62]), cx);
        workbench.git.scroll.0.borrow().base_handle.set_offset(point(px(0.), px(-60. * LOG_ROW)));
    });
    let place = |cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            let top = (-f32::from(workbench.git.scroll.0.borrow().base_handle.offset().y) / LOG_ROW).round() as usize;
            (workbench.git.log.commits[top].subject.to_string(), workbench.git.selection()[0])
        })
    };
    let before = place(cx);
    test.commit_staged("newer");
    test.commit_staged("newest");
    act(&workbench, cx, |workbench, _, cx| workbench.refresh_git_window(Reload::IfChanged, cx));
    assert_eq!(subjects(&workbench, cx).len(), 122);
    assert_eq!(place(cx), before);
}

#[gpui::test]
fn a_late_answer_is_dropped(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("late");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    // Two filters in one turn: only the last one's answer counts.
    act(&workbench, cx, |workbench, _, cx| {
        workbench.filter_git_log(|filter| filter.paths = vec!["src/one.rs".into()], cx);
        workbench.filter_git_log(|filter| filter.paths = vec!["src/two.rs".into()], cx);
    });
    assert_eq!(subjects(&workbench, cx), ["two"]);
}

#[gpui::test]
fn branches_show_as_a_tree_and_filter_the_log(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("tree");
    test.git(&["branch", "codex/one", "HEAD~2"]);
    test.git(&["branch", "codex/two"]);
    test.git(&["tag", "v1"]);
    let (workbench, cx) = window_with_idea(&test, cx);
    run(&workbench, TOGGLE, cx);
    let rows = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.git.branches.labels().into_iter().map(str::to_owned).collect::<Vec<_>>());
    assert_eq!(rows(cx), ["HEAD (Current Branch)", "Local", "main", "codex", "Tags", "v1"], "folders start closed");
    click("git-branch-3", cx);
    assert_eq!(rows(cx), ["HEAD (Current Branch)", "Local", "main", "codex", "one", "two", "Tags", "v1"]);
    click("git-branch-3", cx);
    assert!(!rows(cx).iter().any(|label| label == "one"));
    cx.simulate_keystrokes("right right");
    settle(cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.selected_reference()).as_deref(), Some("refs/heads/codex/one"));
    cx.simulate_keystrokes("left left");
    settle(cx);
    assert!(!rows(cx).iter().any(|label| label == "one"));
    cx.simulate_keystrokes("right");
    settle(cx);
    let one = cx.debug_bounds("git-branch-4").unwrap().center();
    cx.simulate_event(gpui::MouseDownEvent { position: one, button: MouseButton::Left, click_count: 2, ..Default::default() });
    cx.simulate_event(gpui::MouseUpEvent { position: one, button: MouseButton::Left, click_count: 2, ..Default::default() });
    settle(cx);
    assert_eq!(subjects(&workbench, cx), ["two", "one"]);
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Branches, |input| input.insert(None, "TWO"), cx));
    assert_eq!(rows(cx), ["Local", "codex", "two"]);
    menu(&workbench, "git-branch-2", "Checkout", cx);
    assert_eq!(test.git(&["symbolic-ref", "--short", "HEAD"]), "codex/two");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.git.refs.branch.clone()).as_deref(), Some("refs/heads/codex/two"), "the window follows");
}

#[gpui::test]
fn deleting_a_branch_can_be_undone(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("delete");
    test.git(&["checkout", "-q", "-b", "gone"]);
    test.commit("extra", "x", "extra");
    test.git(&["checkout", "-q", "main"]);
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    menu(&workbench, "git-branch-3", "Delete...", cx);
    assert_eq!(test.git(&["branch", "--format=%(refname:short)"]), "main");
    assert_eq!(messages(&workbench, cx), ["Deleted gone."]);
    act(&workbench, cx, |workbench, window, cx| {
        let key = workbench.notifications.model.items[0].key;
        workbench.run_notification_action(key, 0, window, cx);
    });
    assert_eq!(test.git(&["log", "-1", "--format=%s", "gone"]), "extra");
}

#[gpui::test]
fn commits_are_dropped_reworded_and_taken_back(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("commits");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let tip = test.head();
    menu(&workbench, "git-commit-1", "Drop Commits...", cx);
    assert_eq!(subjects(&workbench, cx), ["four", "two", "one"]);
    act(&workbench, cx, |workbench, window, cx| {
        let key = workbench.notifications.model.items[0].key;
        workbench.run_notification_action(key, 0, window, cx);
    });
    assert_eq!(test.head(), tip);

    menu(&workbench, "git-commit-2", "Edit Commit Message...", cx);
    assert!(cx.debug_bounds("git-message").is_some());
    act(&workbench, cx, |workbench, window, _| assert!(workbench.git.message.focus.is_focused(window)));
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Message, |input| input.set_value("second\n\nbody".into()), cx));
    click("git-form-accept", cx);
    assert_eq!(subjects(&workbench, cx), ["four", "three", "second", "one"]);
    assert!(workbench.read_with(cx, |workbench, _| workbench.git.form.is_none()));
}

#[gpui::test]
fn a_rebase_is_planned_in_the_window(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("plan");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    menu(&workbench, "git-commit-2", "Interactively Rebase from Here...", cx);
    assert!(cx.debug_bounds("git-rebase").is_some());
    click("git-step-1", cx);
    click("git-step-fixup", cx);
    click("git-step-2", cx);
    click("git-step-reword", cx);
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Message, |input| input.set_value("fourth".into()), cx));
    click("git-form-accept", cx);
    click("git-form-accept", cx);
    assert_eq!(subjects(&workbench, cx), ["fourth", "two", "one"]);
    assert_eq!(test.read("src/three.rs"), "three");
}

#[gpui::test]
fn a_stopped_merge_shows_its_way_out(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = TestRepository::new("banner");
    test.commit("file", "base", "base");
    test.git(&["checkout", "-q", "-b", "side"]);
    test.commit("file", "side", "side");
    test.git(&["checkout", "-q", "main"]);
    test.commit("file", "main", "main");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    assert!(cx.debug_bounds("git-stopped").is_none());
    act(&workbench, cx, |workbench, window, cx| workbench.merge_git_branch("refs/heads/side".into(), window, cx));
    assert!(cx.debug_bounds("git-stopped").is_some() && cx.debug_bounds("git-continue").is_some() && cx.debug_bounds("git-skip").is_none());
    click("git-abort", cx);
    assert!(cx.debug_bounds("git-stopped").is_none());
    assert_eq!(test.read("file"), "main");
}

#[gpui::test]
fn the_console_and_the_worktrees_have_their_tabs(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("tabs");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, window, cx| workbench.check_out_git_reference("refs/heads/main".into(), window, cx));
    click("git-tab-Console", cx);
    let lines: Vec<String> = workbench.read_with(cx, |workbench, _| workbench.git.console_lines.iter().filter(|(command, _)| *command).map(|(_, line)| line.to_string()).collect());
    assert!(matches!(&lines[..], [line] if line.contains("git checkout") && line.contains(" main ")), "only what the user ran: {lines:?}");
    click("git-console-clear", cx);
    assert!(cx.debug_bounds("git-console").is_none());

    click("git-tab-Worktrees", cx);
    assert!(cx.debug_bounds("git-worktree-0").is_some());
    let path = test.sibling("second tree");
    act(&workbench, cx, |workbench, _, cx| workbench.create_git_worktree(path.clone(), "second".into(), cx));
    assert!(path.join("src/one.rs").exists());
    click("git-worktree-1", cx);
    std::fs::write(path.join(".git-ignored"), "mine").unwrap();
    std::fs::write(test.root.join(".git/info/exclude"), ".git-ignored\n").unwrap();
    click("git-worktree-remove", cx);
    let (_, detail) = workbench.read_with(cx, |workbench, _| workbench.dialog_texts().expect("a question shows"));
    assert!(detail.contains(".git-ignored"), "{detail}");
    act(&workbench, cx, |workbench, _, cx| workbench.close_custom_dialog(1, cx));
    assert!(!path.exists() && cx.debug_bounds("git-worktree-1").is_none());
}

/// The user was asked about `main`; a terminal has checked another branch with the same commits out meanwhile.
#[gpui::test]
fn an_answer_does_not_rewrite_another_branch(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("answer");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let tip = test.head();
    test.git(&["checkout", "-q", "-b", "other"]);
    menu(&workbench, "git-commit-1", "Drop Commits...", cx);
    assert_eq!((test.head(), test.git(&["rev-parse", "main"])), (tip, tip.to_string()));
    assert!(messages(&workbench, cx)[0].contains("has changed since the question"));
    // The window has caught up, so the same question now is about the other branch.
    menu(&workbench, "git-commit-1", "Drop Commits...", cx);
    assert_eq!((test.subjects(), test.git(&["rev-parse", "main"])), (["four", "two", "one"].map(str::to_owned).to_vec(), tip.to_string()));
}

#[gpui::test]
fn a_compressed_log_keeps_the_detached_head_and_drags_from_the_visible_sash(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("detached with narrow panes");
    test.git(&["switch", "--detach", "HEAD~1"]);
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    cx.simulate_resize(gpui::size(px(1040.), px(900.)));
    act(&workbench, cx, |workbench, _, cx| {
        workbench.set_git_options(|options| {
            options.branches_width = 600.;
            options.details_width = 396.;
        }, cx);
    });
    for (name, delta) in [("git-sash-Branches", 10.), ("git-sash-Details", -10.)] {
        let from = cx.debug_bounds(name).unwrap().center();
        let to = from + point(px(delta), px(0.));
        cx.simulate_mouse_move(from, None, Modifiers::none());
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
        settle(cx);
        let moved = f32::from(cx.debug_bounds(name).unwrap().center().x - from.x);
        assert!(moved.signum() == delta.signum() && moved.abs() <= delta.abs() + 1., "{name} moved {moved}");
    }
    workbench.read_with(cx, |workbench, _| {
        let git = &workbench.git;
        let head = git.refs.head.unwrap();
        assert!(!git.refs.by_commit().contains_key(&head));
        assert_eq!(git.labels[&head][0].text.as_ref(), "HEAD");
    });
}

#[gpui::test]
fn git_columns_line_up_after_a_merge_and_the_branch_filter_clears_independently(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("history columns");
    test.git(&["switch", "-q", "-c", "topic/ui-patch", "HEAD~1"]);
    test.commit("patch", "fix", "side");
    test.git(&["switch", "-q", "main"]);
    test.git(&["merge", "-q", "--no-ff", "-m", "Join topic", "topic/ui-patch"]);
    test.git(&["tag", "v2.1"]);
    test.git(&["branch", "aaa/demo"]);
    test.write("pending", "new");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    workbench.read_with(cx, |workbench, _| {
        let git = &workbench.git;
        assert!(git.log.walk.lanes >= 2);
        let labels = &git.labels[&git.refs.head.unwrap()];
        assert_eq!(labels[0].text.as_ref(), "main");
        assert_eq!(labels.len(), 3);
    });
    for width in [1000., 1400., 2056.] {
        cx.simulate_resize(gpui::size(px(width), px(980.)));
        settle(cx);
        let mut bounds = |name: &'static str| cx.debug_bounds(name).unwrap_or_else(|| panic!("missing {name}"));
        let (refs, graph, subject) = (bounds("git-header-refs"), bounds("git-header-graph"), bounds("git-header-message"));
        assert!(refs.right() <= graph.left() && graph.right() <= subject.left(), "{width}");
        assert_eq!(bounds("git-labels-0").left(), refs.left());
        assert_eq!(bounds("git-wip-label").left(), subject.left());
        assert_eq!(bounds("git-subject-0").left(), bounds("git-subject-1").left());
        assert!(bounds("git-subject-0").size.width >= px(150.), "{width}");
        assert!(bounds("git-working-summary").right() <= px(width));
        assert!(bounds("git-branches").right() <= refs.left());
    }
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Branches, |input| input.set_value("uipa".into()), cx));
    assert!(cx.debug_bounds("git-branches-matched").is_some());
    let before = subjects(&workbench, cx);
    click("git-branches-clear", cx);
    assert!(cx.debug_bounds("git-branches-matched").is_none());
    assert_eq!(subjects(&workbench, cx), before);
}

/// A drag of a heading's edge resizes the column in every row, the width is kept, and a double click gives it back.
#[gpui::test]
fn a_column_follows_the_drag_of_its_edge(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("column sash");
    let (workbench, cx) = window(&test, cx);
    cx.simulate_resize(gpui::size(px(1800.), px(900.)));
    run(&workbench, TOGGLE, cx);
    let width = |name: &'static str, cx: &mut VisualTestContext| f32::from(cx.debug_bounds(name).unwrap().size.width);
    for (sash, header) in [("git-sash-Refs", "git-header-refs"), ("git-sash-Graph", "git-header-graph")] {
        let before = width(header, cx);
        let from = cx.debug_bounds(sash).unwrap().center();
        let to = from + point(px(60.), px(0.));
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
        settle(cx);
        assert!((width(header, cx) - before - 60.).abs() <= 1., "{header}: {before} to {}", width(header, cx));
        assert_eq!(cx.debug_bounds("git-subject-0").unwrap().left() - px(8.), cx.debug_bounds("git-header-message").unwrap().left(), "the rows follow the heading");
        let stored = workbench.read_with(cx, |workbench, _| workbench.workspace_storage.lock().unwrap().get(OPTIONS_KEY).map(str::to_owned)).unwrap();
        assert_eq!(Options::load(&serde_json::from_str(&stored).unwrap()), workbench.read_with(cx, |workbench, _| workbench.git.options));
        let edge = cx.debug_bounds(sash).unwrap().center();
        cx.simulate_event(MouseDownEvent { position: edge, button: MouseButton::Left, modifiers: Modifiers::none(), click_count: 2, first_mouse: false });
        settle(cx);
        assert_eq!(width(header, cx), before, "a double click takes the width back");
    }
}

/// The subject keeps room in a small window, and the toolbar's parts do not lie on each other.
#[gpui::test]
fn a_narrow_window_keeps_the_subjects(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("narrow");
    test.git(&["tag", "a-long-name-that-does-not-fit-beside-the-others"]);
    test.git(&["tag", "v1.0"]);
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    // Saved column choices from the previous log keep their layout and spacing.
    act(&workbench, cx, |workbench, _, cx| workbench.set_git_options(|options| {
        options.labels_left = false;
        options.author = true;
        options.date = true;
    }, cx));
    for width in [1000., 1400., 2000.] {
        cx.simulate_resize(gpui::size(px(width), px(800.)));
        settle(cx);
        let subject = cx.debug_bounds("git-subject-0").unwrap();
        assert!(subject.size.width >= px(150.), "{width}: {subject:?}");
        let (search, branch, refresh) = (cx.debug_bounds("git-log-search").unwrap(), cx.debug_bounds("git-filter-Branch").unwrap(), cx.debug_bounds("git-log-refresh").unwrap());
        assert!(search.right() <= branch.left() && search.right() <= refresh.left(), "{width}: {search:?} {branch:?} {refresh:?}");
        assert!(refresh.right() <= cx.debug_bounds("git-files-diff").unwrap().left());
        let (labels, date) = (cx.debug_bounds("git-labels-0").unwrap(), cx.debug_bounds("git-date-0"));
        let author = cx.debug_bounds("git-author-0");
        assert!(subject.right() < labels.left());
        if let Some(next) = author.or(date) {
            assert!(labels.right() + px(8.) <= next.left(), "{width}: {labels:?} {next:?}");
        }
        assert!(width < 1400. || author.is_some(), "{width}");
        let mut chips = ["git-filter-Branch", "git-filter-User", "git-filter-Date", "git-filter-Paths"].map(|chip| cx.debug_bounds(chip).unwrap()).into_iter();
        let first = chips.next().unwrap();
        chips.fold(first, |before, chip| {
            // A chip without room is whole on the line below, which does not show.
            assert!(before.right() <= chip.left() || before.bottom() <= chip.top(), "{width}");
            chip
        });
    }
}

#[gpui::test]
fn a_broken_expression_stays_an_error_until_it_is_mended(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("expression");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let failed = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.git.problem.is_some());
    act(&workbench, cx, |workbench, _, cx| {
        workbench.git.search.input.set_value("(".into());
        workbench.filter_git_log(|filter| filter.regex = true, cx);
    });
    assert!(failed(cx));
    act(&workbench, cx, |workbench, _, cx| workbench.refresh_git_window(Reload::IfChanged, cx));
    assert!(failed(cx), "an unchanged repository does not hide it");
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Log, |input| input.set_value("(two|one)".into()), cx));
    assert_eq!((subjects(&workbench, cx), failed(cx)), (vec!["two".to_owned(), "one".to_owned()], false));
}

/// What an earlier version stored, and what the user does after it.
#[gpui::test]
fn the_graph_goes_back_to_source_control_once(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("graph");
    let (workbench, cx) = window(&test, cx);
    let place = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.container_location(workbench.view_container(&workbench.movable_view(SCM_HISTORY_VIEW).unwrap())));
    act(&workbench, cx, |workbench, _, cx| {
        workbench.drop_view_on_location(SCM_HISTORY_VIEW, Part::Panel, None, cx);
        workbench.profile_storage.lock().unwrap().delete(GRAPH_BACK_KEY);
        workbench.git.graph_checked = false;
    });
    assert_eq!(place(cx), Part::SideBar);
    assert!(workbench.read_with(cx, |workbench, _| workbench.view_customizations()["viewLocations"].as_object().unwrap().is_empty()));
    act(&workbench, cx, |workbench, _, cx| {
        workbench.drop_view_on_location(SCM_HISTORY_VIEW, Part::Panel, None, cx);
        workbench.git.graph_checked = false;
    });
    assert_eq!(place(cx), Part::Panel, "the user's own move stays");
}

/// Return on the question about uncommitted changes keeps them; the other buttons stash or discard.
#[gpui::test]
fn a_hard_reset_asks_about_uncommitted_changes_and_cancels_by_default(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("discard");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let tip = test.head();
    let target = Oid::parse(&test.git(&["rev-parse", "HEAD~1"])).unwrap();
    let ask = |cx: &mut VisualTestContext| {
        test.write("src/one.rs", "mine");
        act(&workbench, cx, |workbench, window, cx| workbench.reset_git_branch_as(target, crate::git_log::actions::ResetMode::Hard, window, cx));
        workbench.read_with(cx, |workbench, _| workbench.dialog_texts().expect("a question shows"))
    };
    let (message, detail) = ask(cx);
    assert!(message.contains("discard your changes") && detail.contains("src/one.rs") && detail.contains("four"), "{message} {detail}");
    for key in ["enter", "escape"] {
        if workbench.read_with(cx, |workbench, _| workbench.dialog_texts().is_none()) {
            ask(cx);
        }
        cx.simulate_keystrokes(key);
        settle(cx);
        assert_eq!((test.head(), test.read("src/one.rs").as_str()), (tip, "mine"), "{key}");
    }
    ask(cx);
    act(&workbench, cx, |workbench, _, cx| workbench.close_custom_dialog(1, cx));
    assert_eq!((test.head(), test.read("src/one.rs").as_str(), test.git(&["stash", "list"]).lines().count()), (target, "one", 1));
    ask(cx);
    act(&workbench, cx, |workbench, _, cx| workbench.close_custom_dialog(2, cx));
    assert_eq!((test.read("src/one.rs").as_str(), test.git(&["stash", "list"]).lines().count()), ("one", 1));
}

#[gpui::test]
fn a_tag_with_a_message_is_annotated(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("tag");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    for (name, message, kind) in [("light", "", "commit"), ("heavy", "The first release", "tag")] {
        menu(&workbench, "git-commit-1", "New Tag...", cx);
        cx.simulate_input(name);
        cx.simulate_keystrokes("tab");
        cx.simulate_input(message);
        cx.simulate_keystrokes("enter");
        settle(cx);
        assert_eq!(test.git(&["cat-file", "-t", name]), kind);
        assert_eq!(test.git(&["log", "-1", "--format=%s", name]), "three");
    }
}

/// Return keeps a detached HEAD with commits of its own; the other buttons make a branch of it or leave them.
#[gpui::test]
fn leaving_a_detached_head_asks_about_its_commits(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("leave");
    test.git(&["checkout", "-q", "--detach"]);
    let own = test.commit("own", "x", "only here");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let check_out = |cx: &mut VisualTestContext| {
        act(&workbench, cx, |workbench, window, cx| workbench.check_out_git_reference("refs/heads/main".into(), window, cx));
        workbench.read_with(cx, |workbench, _| workbench.dialog_texts().expect("a question shows"))
    };
    let (_, detail) = check_out(cx);
    assert!(detail.contains("only here"), "{detail}");
    cx.simulate_keystrokes("enter");
    settle(cx);
    assert_eq!(test.head(), own);
    check_out(cx);
    act(&workbench, cx, |workbench, _, cx| workbench.close_custom_dialog(1, cx));
    cx.simulate_input("kept");
    cx.run_until_parked();
    let typed = workbench.update(cx, |workbench, _| workbench.quick_inputs.current_mut().map(|input| input.input_box.value.clone()));
    assert_eq!(typed.as_deref(), Some("kept"), "it asks for the name");
    run(&workbench, "quickInput.accept", cx);
    assert_eq!((test.git(&["symbolic-ref", "--short", "HEAD"]).as_str(), test.head()), ("kept", own));
    // On a branch there is nothing to ask.
    act(&workbench, cx, |workbench, window, cx| workbench.check_out_git_reference("refs/heads/main".into(), window, cx));
    assert_eq!(test.git(&["symbolic-ref", "--short", "HEAD"]), "main");
}

#[gpui::test]
fn keeping_a_detached_head_preserves_the_proposed_branch_name(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("keep branch name");
    let base = test.head();
    test.git(&["checkout", "-q", "--detach"]);
    let own = test.commit("own", "x", "only here");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    act(&workbench, cx, |workbench, window, cx| workbench.new_git_branch(base, "main", window, cx));
    cx.simulate_input("topic/keep");
    run(&workbench, "quickInput.accept", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.dialog_texts().is_some()));
    act(&workbench, cx, |workbench, _, cx| workbench.close_custom_dialog(1, cx));
    let (prompt, name) = workbench.update(cx, |workbench, _| {
        let input = workbench.quick_inputs.current_mut().expect("confirm the new base");
        (input.prompt.clone(), input.input_box.value.clone())
    });
    assert!(prompt.unwrap().contains("HEAD"));
    assert_eq!(name, "topic/keep");
    run(&workbench, "quickInput.accept", cx);
    assert_eq!((test.git(&["symbolic-ref", "--short", "HEAD"]).as_str(), test.head()), ("topic/keep", own));
    assert_eq!(test.git(&["rev-parse", "main"]), base.to_string());
}

#[gpui::test]
fn a_refused_message_comes_back_to_its_form(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("typed");
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    menu(&workbench, "git-commit-2", "Edit Commit Message...", cx);
    act(&workbench, cx, |workbench, _, cx| workbench.edit_git_field(GitField::Message, |input| input.set_value("typed at length".into()), cx));
    test.write("src/one.rs", "changed meanwhile");
    click("git-form-accept", cx);
    assert!(messages(&workbench, cx)[0].contains("src/one.rs"));
    assert_eq!(workbench.read_with(cx, |workbench, _| (workbench.git.form.is_some(), workbench.git.message.input.value.clone())), (true, "typed at length".to_owned()));
    test.git(&["checkout", "--", "src/one.rs"]);
    click("git-form-accept", cx);
    assert_eq!(subjects(&workbench, cx), ["four", "three", "typed at length", "one"]);
}

/// Push works before the Git window was ever open, and says why when it cannot.
#[gpui::test]
fn push_needs_no_open_git_window_and_says_why_it_cannot(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("push");
    let (workbench, cx) = window(&test, cx);
    let push = |cx: &mut VisualTestContext| {
        run(&workbench, "rscode.git.push", cx);
        workbench.read_with(cx, |workbench, _| {
            assert!(workbench.git.repository.is_none());
            workbench.push_dialog_states()
        })
    };
    assert_eq!(push(cx), ["no remote"]);
    test.add_remote();
    assert_eq!(push(cx), ["origin/main"]);
    test.git(&["checkout", "-q", "--detach"]);
    let detached = push(cx);
    assert!(matches!(&detached[..], [why] if why.contains("HEAD is detached")), "{detached:?}");
    // No repository, and none that may be read: the dialog shows a message in place of the list.
    let trusted = workbench.update(cx, |workbench, _| std::mem::replace(&mut workbench.workspace_trust, untrusted()));
    assert_eq!(push(cx), ["Pushing is not available in Restricted Mode."]);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.workspace_trust = trusted;
        drop(workbench.handle_scm_request("$unregisterSourceControl", &[json!(0)], window, cx));
    });
    assert_eq!(push(cx), ["Open a folder with a Git repository to push."]);
}

#[gpui::test]
fn refresh_opens_the_hidden_window_and_an_action_without_a_repository_says_so(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("hidden");
    let (workbench, cx) = window(&test, cx);
    act(&workbench, cx, |workbench, window, cx| workbench.fetch_git_remotes(window, cx));
    assert!(messages(&workbench, cx)[0].contains("needs an open Git repository"));
    run(&workbench, REFRESH, cx);
    assert_eq!(subjects(&workbench, cx).len(), 4);
    workbench.update(cx, |workbench, _| workbench.workspace_trust = untrusted());
    act(&workbench, cx, |workbench, window, cx| workbench.fetch_git_remotes(window, cx));
    assert!(messages(&workbench, cx)[0].contains("Restricted Mode"));
}

/// Trackpads send a little of the other axis, so the larger one decides.
#[gpui::test]
fn the_wheel_over_the_graph_moves_the_list_down_and_the_lanes_sideways(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = repository("graph-wheel");
    test.git(&["tag", "base"]);
    for branch in 0..git_log::MAX_COLUMNS {
        test.git(&["checkout", "-q", "-b", &format!("side-{branch}"), "base"]);
        test.commit(&format!("src/side-{branch}.rs"), "side", &format!("side {branch}"));
        test.commit(&format!("src/side-{branch}.rs"), "more", &format!("more {branch}"));
    }
    let (workbench, cx) = window(&test, cx);
    run(&workbench, TOGGLE, cx);
    let position = cx.debug_bounds("git-graph-scroll").expect("the lanes do not fit").center();
    let mut wheel = |x: f32, y: f32| {
        cx.simulate_event(gpui::ScrollEvent { position, delta: gpui::ScrollDelta::Pixels(point(px(x), px(y))), ..Default::default() });
        cx.run_until_parked();
        workbench.read_with(cx, |workbench, _| (workbench.git_log_scrolled(), -f32::from(workbench.git.graph_scroll.offset().x)))
    };
    let (down, sideways) = wheel(-3., -60.);
    assert!(down > 0. && sideways == 0., "{down} {sideways}");
    let (still, sideways) = wheel(-60., -3.);
    assert!(still == down && sideways > 0., "{still} {sideways}");
}
