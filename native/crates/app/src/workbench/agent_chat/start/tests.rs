use super::super::super::islands::tests::{Folder, click, run, shown, window};
use super::super::super::layout::Part;
use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};

fn database(name: &str, production: bool) -> Source {
    Source {
        id: format!("id-{name}"),
        name: name.into(),
        engine: "postgres".into(),
        production,
        alias: String::new(),
    }
}

fn chat<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    let (wb, cx) = window(folder, "islands", cx);
    wb.update(cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&wb, "islecode.agents.focus", cx);
    (wb, cx)
}

/// Everything a suggestion can come from.
fn busy_project(wb: &Entity<Workbench>, folder: &Folder, cx: &mut VisualTestContext) {
    let root = folder.0.join("OzmaBot");
    let file = |name: &str| json!({ "scheme": "file", "path": root.join(name) });
    wb.update_in(cx, |wb, window, cx| {
        let mut scm = |method: &str, args: Vec<Value>| drop(wb.handle_scm_request(method, &args, window, cx));
        let repository = json!({ "scheme": "file", "path": root });
        scm("$registerSourceControl", vec![json!(0), Value::Null, json!("git"), json!("Git"), repository]);
        scm(
            "$registerGroups",
            vec![
                json!(0),
                json!([[1, "index", "Staged", {}, false], [2, "workingTree", "Changes", {}, false]]),
                json!([]),
            ],
        );
        let resource = |handle: u64, name: &str, tooltip: &str| json!([handle, file(name), [], tooltip, false, false, "", null, null, null]);
        scm(
            "$spliceResourceStates",
            vec![
                json!(0),
                json!([
                    [1, [[0, 0, [resource(1, "api/auth.py", "Index Modified")]]]],
                    [2, [[0, 0, [resource(2, "api/auth.py", "Modified"), resource(3, "api/b.py", "Deleted"), resource(4, "new.py", "Untracked")]]]]
                ]),
            ],
        );
        let marker = |severity: u32| json!({ "severity": severity, "message": "undefined name", "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 3 });
        wb.change_workbench_markers("test", file("api/auth.py"), &[marker(8), marker(4), marker(4)], cx);
        wb.agent_chat.sources.saved = vec![database("Shop", false)];
        wb.open_file_in_active_group("file", root.join("api/auth.py"), false, window, cx);
        wb.focus_agent_chat(window, cx);
        cx.notify();
    });
    cx.run_until_parked();
}

fn titles(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    wb.read_with(cx, |wb, _| {
        wb.agent_ideas()
            .iter()
            .map(|idea| format!("{} | {}", idea.title(), idea.detail()))
            .collect()
    })
}

#[gpui::test]
fn suggestions_name_only_what_applies(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-start");
    let (wb, cx) = chat(&folder, cx);
    assert!(titles(&wb, cx).is_empty() && shown(cx, "agents-start-0").is_none());
    busy_project(&wb, &folder, cx);
    assert_eq!(
        titles(&wb, cx),
        [
            "Review Changes | 2 changed files",
            "Explain Problems | 1 error, 2 warnings",
            "Ask Shop | PostgreSQL · Not connected",
            "Explain auth.py | Open file",
        ]
    );
    assert!(shown(cx, "agents-start-3").is_some() && shown(cx, "agents-start-4").is_none());
    wb.update(cx, |wb, _| {
        wb.agent_chat.sources = super::super::source::Sources {
            connected: vec![database("Live", true)],
            saved: vec![database("Shop", false)],
            ..Default::default()
        };
        wb.scm.model.providers[0].groups.clear();
        wb.agent_chat.active_mut().root = Some(folder.0.join("OzmaBot"));
    });
    assert_eq!(
        titles(&wb, cx),
        ["Explain Problems | 1 error, 2 warnings", "Ask Live | PostgreSQL · Connected · Production", "Explain auth.py | Open file"],
        "a worktree has neither the changes nor another worktree"
    );
    wb.update(cx, |wb, _| {
        wb.agent_chat.active_mut().root = None;
        wb.editors.active_mut().unwrap().move_to(crate::editor::Position::new(0, 6), true);
    });
    assert_eq!(titles(&wb, cx)[2..], ["Explain Selection | In auth.py", "Start a Worktree Task | Isolated copy"]);
    wb.update(cx, |wb, _| {
        let storage = wb.workspace_storage.clone();
        wb.workspace_trust.enabled = true;
        let workspace = config::workspace::Workspace::folder(folder.0.join("OzmaBot"));
        wb.workspace_trust.set_workspace(&workspace, &mut storage.lock().unwrap(), false);
    });
    assert!(titles(&wb, cx).is_empty(), "an untrusted project offers nothing");
}

#[gpui::test]
fn a_suggestion_attaches_and_fills_the_draft_without_sending(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-start-click");
    let (wb, cx) = chat(&folder, cx);
    busy_project(&wb, &folder, cx);
    let chat = |cx: &mut VisualTestContext| {
        wb.read_with(cx, |wb, _| {
            let session = wb.agent_chat.active();
            assert!(session.job.is_none() && session.turns.is_empty(), "nothing is sent");
            let labels: Vec<_> = session.attachments.iter().map(|item| item.label.clone()).collect();
            (session.input.value.clone(), labels)
        })
    };
    click("agents-start-1", cx);
    let (text, labels) = chat(cx);
    assert!(text.starts_with("Explain these problems") && labels == ["Problems"], "{text} {labels:?}");
    // Another suggestion takes the place of an untouched one.
    click("agents-start-3", cx);
    let (text, labels) = chat(cx);
    assert!(text.starts_with("Explain what auth.py does") && labels == ["Editor · api/auth.py"], "{text} {labels:?}");
    click("agents-start-3", cx);
    assert_eq!(chat(cx).1, ["Editor · api/auth.py"], "the same file is not attached twice");
    // The user's own words stay.
    cx.simulate_input(" Briefly.");
    click("agents-start-1", cx);
    let (text, labels) = chat(cx);
    assert!(text.ends_with("fit together. Briefly.") && labels == ["Editor · api/auth.py", "Problems"], "{text} {labels:?}");
    // No repository is there, so the diff fails and no question about it is left.
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.attachments.clear();
        session.input = InputBox::default();
        cx.notify();
    });
    cx.run_until_parked();
    click("agents-start-0", cx);
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().notice.is_some()));
    assert_eq!(chat(cx), (String::new(), vec![]));
}

#[gpui::test]
fn the_rows_and_recent_chats_work_from_the_keyboard(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-start-keys");
    let (wb, cx) = chat(&folder, cx);
    busy_project(&wb, &folder, cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.move_view_container(PANEL, Part::AuxiliaryBar, window, cx);
        wb.agent_chat.active_mut().title = Some("Older chat".into());
        wb.agent_chat.add(Provider::Claude);
        wb.focus_agent_chat(window, cx);
        cx.notify();
    });
    cx.run_until_parked();
    let on = |cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, _| {
            let start = &wb.agent_chat.start;
            start.focus.is_focused(window).then_some(start.row)
        })
    };
    assert!(shown(cx, "agents-start-4").is_some(), "the recent chat shows below");
    cx.simulate_keystrokes("shift-tab");
    assert_eq!(on(cx), Some(0));
    for (command, row) in [("list.focusDown", 1), ("list.focusLast", 4), ("list.focusUp", 3), ("list.focusFirst", 0)] {
        run(&wb, command, cx);
        assert_eq!(on(cx), Some(row), "{command}");
    }
    cx.simulate_keystrokes("tab");
    assert_eq!(on(cx), None);
    assert!(wb.update_in(cx, |wb, window, _| wb.agent_chat.input_focus.is_focused(window)));
    cx.simulate_keystrokes("up");
    assert_eq!(on(cx), Some(4), "Up from an empty draft takes the nearest row");
    run(&wb, "list.select", cx);
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.active().label()), "Older chat");
    cx.simulate_keystrokes("shift-tab");
    run(&wb, "list.focusDown", cx);
    run(&wb, "list.select", cx);
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.starts_with("Explain these problems")));
    assert_eq!(on(cx), None, "the draft has the focus");
}

#[gpui::test]
fn the_first_screen_fits_a_short_panel_and_a_side_bar(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-start-size");
    let (wb, cx) = chat(&folder, cx);
    busy_project(&wb, &folder, cx);
    let resize = |part: Part, size: f32, cx: &mut VisualTestContext| {
        wb.update(cx, |wb, cx| {
            wb.part_grid.grid.as_mut().unwrap().resize(part, size);
            cx.notify();
        });
        cx.run_until_parked();
    };
    let rows = |cx: &mut VisualTestContext| [0, 1, 2, 3].map(|row| shown(cx, &format!("agents-start-{row}")).unwrap());
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, Part::Panel, window, cx));
    cx.run_until_parked();
    resize(Part::Panel, 240., cx);
    let field = shown(cx, "agents-input").unwrap();
    let wide = rows(cx);
    assert!(wide[0].top() == wide[1].top() && wide[2].top() > wide[0].top(), "two columns");
    assert!(wide[3].bottom() <= field.top(), "{:?} above {field:?}", wide[3]);
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, Part::AuxiliaryBar, window, cx));
    cx.run_until_parked();
    resize(Part::AuxiliaryBar, 320., cx);
    let narrow = rows(cx);
    assert!(narrow.windows(2).all(|pair| pair[1].top() >= pair[0].bottom()), "one column");
    let panel = shown(cx, "agents-panel").unwrap();
    assert!(panel.size.width <= px(321.) && narrow.iter().all(|row| row.left() >= panel.left() && row.right() <= panel.right()));
}
