use gpui::{TestAppContext, VisualTestContext, WindowHandle};

use super::*;
use crate::editor::{Position, Selection};
use crate::git_log::tests::TestRepository;
use crate::menus::MenuAction;
use crate::workbench::git_log_view::tests::{act, click, run, settle, untrusted, window};

fn dialog(cx: &mut VisualTestContext) -> Option<WindowHandle<HistoryWindow>> {
    cx.cx.windows().into_iter().find_map(|handle| handle.downcast::<HistoryWindow>())
}

#[gpui::test]
fn selection_history_opens_from_the_editor_git_submenu(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = TestRepository::new("selection-history");
    let initial = test.commit("sample.txt", "head\none\ntwo\ntail\n", "Initial text");
    let outside = test.commit("sample.txt", "prefix\nhead\none\ntwo\ntail 2\n", "Outside the block");
    let edited = test.commit("sample.txt", "prefix\nhead\none!\nadded\ntwo\ntail 2\n", "Edit the block\n\nDetails");
    test.commit("other", "unrelated", "Unrelated");
    let (workbench, cx) = window(&test, cx);
    let selected = Selection { anchor: Position::new(5, 0), head: Position::new(2, 0) };
    act(&workbench, cx, |wb, window, cx| {
        wb.open_file(test.root.join("sample.txt"), true, window, cx);
        wb.editors.active_mut().unwrap().set_selections(vec![selected]);
        wb.show_editor_context_menu(3, 2., point(px(400.), px(250.)), window, cx);
    });
    act(&workbench, cx, |wb, window, cx| {
        let actions = &wb.context_menu.as_ref().unwrap().levels[0].actions;
        let palette = crate::command_palette::menu(&[]).into_iter().find(|item| item.id == COMMAND).unwrap();
        let when = palette.when.unwrap();
        let mut context = wb.key_context(window);
        assert!(when.evaluate(&context), "palette availability without the Git extension");
        for enabled in [true, false] {
            context.insert("config.git.enabled".to_string(), json!(enabled));
            assert_eq!(when.evaluate(&context), enabled);
        }
        let git = actions.iter().position(|action| matches!(action, MenuAction::Submenu { title, .. } if title == "Git")).expect("Git submenu for a selected block");
        wb.run_context_menu_item(0, git, false, window, cx);
        let commands = &wb.context_menu.as_ref().unwrap().levels[1].actions;
        let history = commands.iter().position(|action| matches!(action, MenuAction::Command { title, enabled: true, .. } if title == "Show History for Selection...")).expect("history command");
        wb.run_context_menu_item(1, history, false, window, cx);
    });
    let handle = dialog(cx).expect("the editor command opened a separate window");
    let ui = &mut VisualTestContext::from_window(handle.into(), &cx.cx);
    settle(ui);
    ui.cx.read(|cx| {
        let view = handle.read(cx).unwrap();
        assert_eq!(view.status, None);
        assert_eq!(view.count(), 2);
        let [Some(left), Some(right)] = view.sides() else { panic!("both revisions") };
        assert_eq!((left.id, right.id), (Some(outside), Some(edited)));
        assert_eq!(&*left.lines, ["one", "two"]);
        assert_eq!(&*right.lines, ["one!", "added", "two"]);
        assert_eq!(right.message, "Edit the block\n\nDetails");
    });
    assert!(ui.debug_bounds("history-differences-1").is_some());
    let message = ui.debug_bounds("history-message").unwrap();
    let selected_row = ui.debug_bounds("history-revision-1").unwrap();
    assert_eq!(selected_row.right(), message.right() - px(1.), "short commit subjects leave the whole row clickable");
    assert!(ui.debug_bounds("history-number-0-3").is_some() && ui.debug_bounds("history-number-1-5").is_some());
    let left = ui.debug_bounds("history-code-0-4").unwrap();
    let right = ui.debug_bounds("history-code-1-4").unwrap();
    assert_eq!(left.top(), right.top(), "the insertion is connected across the gutter without pushing subsequent lines down");
    assert!(left.right() < right.left());
    assert!(ui.debug_bounds("history-code-0-3").is_some() && ui.debug_bounds("history-code-1-5").is_some());
    assert!(ui.debug_bounds("history-code-1-6").is_none());
    assert!(ui.debug_bounds("history-revision-2").is_none());
    click("history-changes-only", ui);
    click("history-unified", ui);
    ui.cx.read(|cx| {
        let view = handle.read(cx).unwrap();
        assert_eq!((view.count(), view.row), (4, 1));
        assert_eq!(view.options.layout, Layout::Unified);
        assert_eq!(view.preview.as_ref().unwrap().rows, 4);
    });
    click("history-revision-2", ui);
    assert!(ui.debug_bounds("history-differences-0").is_some());
    assert!(ui.debug_bounds("history-code-1-3").is_some());
    click("history-split", ui);
    assert!(ui.debug_bounds("history-code-0-2").is_some());
    click("history-revision-3", ui);
    ui.cx.read(|cx| {
        let view = handle.read(cx).unwrap();
        let [None, Some(right)] = view.sides() else { panic!("first revision adds the block") };
        assert_eq!(right.id, Some(initial));
    });
    ui.simulate_keystrokes("shift-up");
    settle(ui);
    ui.cx.read(|cx| assert_eq!(handle.read(cx).unwrap().sides()[1].unwrap().id, Some(outside)));
    cx.update(|window, cx| workbench.update(cx, |wb, cx| wb.open_file(test.root.join("other"), true, window, cx)));
    assert!(workbench.read_with(cx, |wb, _| wb.editors.active().unwrap().document().path.ends_with("other")));
    ui.simulate_keystrokes("f4");
    settle(ui);
    assert!(workbench.read_with(cx, |wb, _| wb.editors.active().unwrap().document().path.ends_with("sample.txt")));
    ui.simulate_keystrokes("escape");
    settle(cx);
    assert!(dialog(cx).is_none());
    assert_eq!(workbench.read_with(cx, |wb, _| wb.editors.active().unwrap().selection()), selected);
}

#[gpui::test]
fn navigate_visible_changes_and_scroll_long_lines_without_moving_vertically(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = TestRepository::new("selection-history-navigation");
    let mut lines: Vec<_> = (0..70).map(|n| format!("Line {n} {}", "text ".repeat(40))).collect();
    test.commit("sample", &lines.join("\n"), "Initial");
    lines[1].push('!');
    lines[9].push('!');
    test.commit("sample", &lines.join("\n"), "Two changes");
    let (workbench, cx) = window(&test, cx);
    act(&workbench, cx, |wb, window, cx| {
        wb.open_file(test.root.join("sample"), true, window, cx);
        wb.editors.active_mut().unwrap().set_selections(vec![Selection { anchor: Position::new(0, 0), head: Position::new(69, 0) }]);
    });
    run(&workbench, COMMAND, cx);
    let handle = dialog(cx).unwrap();
    let ui = &mut VisualTestContext::from_window(handle.into(), &cx.cx);
    settle(ui);
    assert!(ui.debug_bounds("history-differences-2").is_some());
    let first = ui.debug_bounds("history-current-difference").unwrap().top();
    click("history-next", ui);
    assert!(ui.debug_bounds("history-current-difference").unwrap().top() > first);
    ui.simulate_keystrokes("shift-f7");
    settle(ui);
    assert_eq!(ui.debug_bounds("history-current-difference").unwrap().top(), first);
    let position = ui.debug_bounds("history-diff-body").unwrap().center();
    ui.simulate_event(gpui::ScrollEvent { position, delta: gpui::ScrollDelta::Pixels(point(px(-120.), px(0.))), ..Default::default() });
    settle(ui);
    ui.cx.read(|cx| {
        let view = handle.read(cx).unwrap();
        assert!(view.left > 0.);
        assert_eq!(view.diff_scroll.0.borrow().base_handle.offset().y, px(0.));
    });
    click("history-settings", ui);
    click("history-numbers", ui);
    assert!(ui.debug_bounds("history-number-1-2").is_none());
    assert!(ui.debug_bounds("history-code-1-2").is_some());
    ui.simulate_keystrokes("down");
    settle(ui);
    ui.cx.read(|cx| assert_eq!(handle.read(cx).unwrap().row, 1, "closing Diff Options returns keyboard focus to revisions"));
    act(&workbench, cx, |wb, _, cx| wb.close_selection_history(cx));
    assert!(dialog(cx).is_none());
}

#[test]
fn close_before_the_initial_repository_lookup() {
    let snapshot = Snapshot {
        git: GitRunner::new("nonexistent", "", Arc::default()), path: "sample".into(),
        lines: vec!["sample".into()], range: 0..1, encoding: "utf8".into(),
    };
    let cancel = AbortHandle::new_pair().0;
    cancel.abort();
    assert_eq!(snapshot.load(&cancel).err().as_deref(), Some("Git history canceled."));
}

#[gpui::test]
fn selection_history_checks_the_selection_and_trust_even_for_direct_commands(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let test = TestRepository::new("selection-history-guard");
    test.commit("sample", "first\nsecond", "Initial");
    let (workbench, cx) = window(&test, cx);
    act(&workbench, cx, |wb, window, cx| wb.open_file(test.root.join("sample"), true, window, cx));
    run(&workbench, COMMAND, cx);
    assert!(dialog(cx).is_none());
    let selected = Selection { anchor: Position::new(0, 0), head: Position::new(0, 2) };
    act(&workbench, cx, |wb, _, _| {
        let other = Selection { anchor: Position::new(1, 0), head: Position::new(1, 2) };
        wb.editors.active_mut().unwrap().set_selections(vec![selected, other]);
    });
    run(&workbench, COMMAND, cx);
    assert!(dialog(cx).is_none());
    act(&workbench, cx, |wb, _, _| {
        wb.editors.active_mut().unwrap().set_selections(vec![selected]);
        wb.workspace_trust = untrusted();
    });
    run(&workbench, COMMAND, cx);
    assert!(dialog(cx).is_none());
}
