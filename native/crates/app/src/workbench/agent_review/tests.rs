use super::*;
use crate::bulk_edit_preview::Preview;
use crate::workbench::islands::tests::{Folder, run, window};

fn change(path: &str, before: Option<&str>, after: &str) -> Change {
    Change {
        path: path.into(),
        before: before.map(str::to_owned),
        after: Some(after.into()),
    }
}

const ORIGINAL: &str = "import os\n\nname = os.name\n";

#[test]
fn rejects_escape_and_stale_disk_content() {
    let folder = Folder::new("agent-review-paths");
    let root = folder.0.join("OzmaBot");
    for path in ["../file", "/outside", "api/../../file", ".git/config", "c:\\outside"] {
        assert!(prepare(&root, vec![change(path, None, "new")]).is_err());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(folder.0.join("User"), root.join("escape")).unwrap();
        assert!(prepare(&root, vec![change("escape/new", None, "new")]).unwrap()[0].check_disk(&root).is_err());
    }
    let mut targets = prepare(&root, vec![change("api/auth.py", Some(ORIGINAL), "replacement")]).unwrap();
    fs::write(root.join("api/auth.py"), ORIGINAL.replace("os", "io")).unwrap();
    assert!(targets[0].check_disk(&root).is_err());
}

#[gpui::test]
fn applies_only_checked_hunks_and_supports_undo(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-review-hunks");
    let root = folder.0.join("OzmaBot");
    let file = root.join("hunks.txt");
    let before = "first\n1\n2\n3\n4\n5\n6\n7\n8\n9\nlast\n";
    fs::write(&file, before).unwrap();
    let (wb, cx) = window(&folder, "islands", cx);
    let mut targets = prepare(
        &root,
        vec![change("hunks.txt", Some(before), &before.replace("first", "start").replace("last", "end"))],
    )
    .unwrap();
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.enabled = false;
        let mut holds = Vec::new();
        targets[0].bind(wb, &mut holds).unwrap();
        let mut preview = Preview::new(targets[0].edits.clone(), |_| false);
        assert_eq!(preview.edits.len(), 2);
        preview.set_text_edit_checked(&preview.files[0].clone(), 1, false);
        wb.apply_agent_changes(&root, &targets, &json!(preview.checked_edits()), cx).unwrap();
        window.focus(&wb.editor_focus, cx);
    });
    let text = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| wb.editors.model("file", &file).unwrap().document().lines.join("\n"));
    assert_eq!(text(cx), before.replace("first", "start"));
    run(&wb, "undo", cx);
    assert_eq!(text(cx), before);
}

#[gpui::test]
fn review_rechecks_all_files_before_writing_and_opens_new_files_unsaved(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-review-multiple");
    let root = folder.0.join("OzmaBot");
    let existing = root.join("api/auth.py");
    let new = root.join("api/new.py");
    let (wb, cx) = window(&folder, "islands", cx);
    let review = |cx: &mut gpui::VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            wb.workspace_trust.enabled = false;
            let files = vec![change("api/new.py", None, "print(1)\n"), change("api/auth.py", Some(ORIGINAL), "import io\n")];
            wb.start_review(root.clone(), Changes { files, skipped: vec![] }, Source::Fixture, window, cx);
        });
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| {
            assert!(wb.editors.model("file", &existing).is_some());
            assert!(!wb.editors.model("untitled", &new).unwrap().is_dirty());
        });
    };
    review(cx);
    run(&wb, "refactorPreview.discard", cx);
    assert!(!new.exists());
    review(cx);
    fs::write(&existing, "independent edit").unwrap();
    run(&wb, "refactorPreview.apply", cx);
    wb.read_with(cx, |wb, _| assert!(wb.editors.model("untitled", &new).is_none_or(|m| !m.is_dirty())));
    assert_eq!(fs::read_to_string(&existing).unwrap(), "independent edit");
    fs::write(&existing, ORIGINAL).unwrap();
    review(cx);
    run(&wb, "refactorPreview.apply", cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editors.model("file", &existing).unwrap().document().lines[0], "import io");
        let meta = fs::metadata(&existing).unwrap();
        assert_eq!(
            wb.text_files.stats.get(&("file".into(), existing.clone())),
            Some(&(meta.modified().unwrap(), meta.len()))
        );
        let draft = wb.editors.model("untitled", &new).unwrap();
        assert_eq!(draft.document().lines[0], "print(1)");
        assert!(draft.is_dirty() && !draft.text_model().associated_file);
    });
    assert!(!new.exists());
    wb.update_in(cx, |wb, window, cx| {
        wb.settings
            .lock()
            .unwrap()
            .update_value("window.dialogStyle", Some(&json!("custom")), config::service::Target::User, None, &[])
            .unwrap();
        window.focus(&wb.editor_focus, cx);
    });
    run(&wb, "undo", cx);
    wb.update(cx, |wb, cx| {
        assert!(wb.dialogs[0].dialog.message.contains("Agent Changes"));
        wb.close_custom_dialog(0, cx);
    });
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editors.model("file", &existing).unwrap().document().lines.join("\n"), ORIGINAL);
        assert!(!wb.editors.model("untitled", &new).unwrap().is_dirty());
    });
}

#[gpui::test]
fn a_dirty_second_model_blocks_the_whole_review(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-review-stale");
    let root = folder.0.join("OzmaBot");
    let first = root.join("first.txt");
    let second = root.join("api/auth.py");
    fs::write(&first, "before").unwrap();
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.enabled = false;
        wb.open_file_in_active_group("file", second.clone(), true, window, cx);
    });
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let files = vec![
            change("first.txt", Some("before"), "after"),
            change("api/auth.py", Some(ORIGINAL), "replacement"),
        ];
        wb.start_review(root, Changes { files, skipped: vec![] }, Source::Fixture, window, cx);
    });
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        assert!(wb.editors.model("file", &first).is_some());
        wb.run_on_active_editor(|editor| editor.type_text("local"), cx);
    });
    run(&wb, "refactorPreview.apply", cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.editors.model("file", &first).is_none_or(|m| m.document().lines == ["before"]));
        assert!(wb.editors.model("file", &second).unwrap().document().lines[0].contains("local"));
    });
}

#[gpui::test]
fn repeat_review_skips_applied_and_conflicting_files(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-review-repeat");
    let root = folder.0.join("OzmaBot");
    let remaining = root.join("remaining.txt");
    let existing = root.join("api/auth.py");
    let (wb, cx) = window(&folder, "islands", cx);
    fs::write(&remaining, "old").unwrap();
    fs::write(root.join("conflict.txt"), "local").unwrap();
    for second in [false, true] {
        wb.update_in(cx, |wb, window, cx| {
            wb.workspace_trust.enabled = false;
            let mut files = vec![change("api/auth.py", Some(ORIGINAL), "applied")];
            if second {
                files.push(change("remaining.txt", Some("old"), "new"));
                files.push(change("conflict.txt", Some("base"), "agent"));
            }
            wb.start_review(root.clone(), Changes { files, skipped: vec![] }, Source::Fixture, window, cx);
        });
        cx.run_until_parked();
        run(&wb, "refactorPreview.apply", cx);
        wb.read_with(cx, |wb, _| {
            assert_eq!(wb.editors.model("file", &existing).unwrap().document().lines[0], "applied")
        });
    }
    wb.read_with(cx, |wb, _| assert_eq!(wb.editors.model("file", &remaining).unwrap().document().lines[0], "new"));
    assert_eq!(fs::read_to_string(root.join("conflict.txt")).unwrap(), "local");
}

#[test]
fn unsupported_text_leaves_other_review_targets_available() {
    let folder = Folder::new("agent-review-text");
    let root = folder.0.join("OzmaBot");
    let targets = prepare(
        &root,
        vec![
            change("bom.txt", None, "\u{feff}new"),
            change("mixed.txt", Some("first\r\n"), "first\r\nsecond\n"),
            change("api/auth.py", Some(ORIGINAL), "replacement\n"),
        ],
    )
    .unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].path, root.join("api/auth.py"));
}
