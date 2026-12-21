use gpui::TestAppContext;
use serde_json::json;

use super::*;
use crate::workbench::peek_view::PeekSash;
use crate::workbench::goto_symbol::tests::{answer, link, open, run};

/// referencesController.ts `openReference` with `sideBySide`: the reference opens in a group to the side, and the
/// peek stays open in the first group.
#[gpui::test]
fn a_reference_opened_to_the_side_opens_in_a_side_group_and_keeps_the_peek(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-side", "foo\nbar foo\nfoo\n");
    let other = dir.join("b.txt");
    std::fs::write(&other, "\n\n  foo\n").unwrap();
    let source = Position::new(1, 6);
    let target = Selection { anchor: Position::new(2, 2), head: Position::new(2, 5) };
    workbench.update(cx, |workbench, _| workbench.editors.active_mut().unwrap().move_to(source, false));
    run(&workbench, cx, "editor.action.revealDefinition");
    let mut second = link(&dir, 3, 3, 6);
    second["uri"] = exthost::scan::file_uri(&other);
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 1, 4), second]), cx);
    workbench.update(cx, |workbench, cx| workbench.reveal_peek_reference(1, cx));
    run(&workbench, cx, "togglePeekWidgetFocus");
    let first = workbench.read_with(cx, |workbench, _| {
        let preview = workbench.editors.active().unwrap();
        assert!(preview.peek_preview.is_some());
        assert_eq!(preview.document().path, other);
        assert_eq!(preview.selection().head, target.anchor);
        workbench.editors.id
    });
    workbench.update_in(cx, |workbench, window, cx| workbench.peek_reference_selected(1, Selected::Side, window, cx));
    cx.run_until_parked();
    let side = workbench.read_with(cx, |workbench, _| workbench.editors.id);
    assert_ne!(side, first, "the side group is active");
    let pane = |cx: &mut gpui::VisualTestContext| workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.groups_in_grid_order().len(), 2);
        assert!(workbench.references_peek.widget.is_some(), "the peek stays open");
        let editor = workbench.editors.pane_editor().unwrap();
        (workbench.editors.id, editor.document().path.clone(), editor.selection())
    });
    assert_eq!(pane(cx), (side, other.clone(), target));
    run(&workbench, cx, "workbench.action.navigateBack");
    assert_eq!(pane(cx), (first, dir.join("a.txt"), Selection::caret(source)));
    assert!(workbench.read_with(cx, |workbench, _| workbench.references_peek_visible()));
    run(&workbench, cx, "workbench.action.navigateForward");
    assert_eq!(pane(cx), (side, other, target));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn back_from_a_focused_preview_restores_the_pane_and_selection_direction(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = open(cx, "peek-back", "foo\nbar foo\nfoo\n");
    let source = Selection { anchor: Position::new(0, 3), head: Position::new(0, 1) };
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().set_selections(vec![source]));
    run(&wb, cx, "editor.action.revealDefinition");
    answer(&host, "$provideDefinition", json!([link(&dir, 2, 5, 8)]), cx);
    run(&wb, cx, "editor.action.peekDefinition");
    answer(&host, "$provideDefinition", json!([link(&dir, 3, 1, 4)]), cx);
    run(&wb, cx, "togglePeekWidgetFocus");
    assert!(wb.read_with(cx, |wb, _| wb.editors.active().unwrap().peek_preview.is_some()));
    run(&wb, cx, "workbench.action.navigateBack");
    wb.read_with(cx, |wb, _| {
        let active = wb.editors.active().unwrap();
        assert!(active.peek_preview.is_none());
        assert_eq!(active.selection(), source);
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// zoneWidget.ts `_initSash`: the zone grows by whole lines while dragged and stays between 5 and 35 lines; the
/// split view sash keeps the preview at least 200px wide; both are stored as `peekViewLayout` on close.
#[gpui::test]
fn the_sashes_resize_the_zone_and_the_preview_and_the_layout_is_stored(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-sashes", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    workbench.update(cx, |workbench, cx| {
        let line_height = workbench.editors.viewport.line_height;
        let widget = workbench.references_peek.widget.as_mut().unwrap();
        let start = widget.layout.height_in_lines;
        widget.layout.sash_drag = Some((PeekSash::Zone, 100., start, 800.));
        workbench.drag_peek_sash(PeekKind::References, 0., 100. + 2.5 * line_height, cx);
        let widget = workbench.references_peek.widget.as_ref().unwrap();
        assert_eq!(widget.layout.height_in_lines, start + 2.);
        let zone = workbench.editors.active().unwrap().view_zone(widget.layout.zone_id).unwrap();
        assert_eq!(zone.height, (start + 2.) * line_height);
        workbench.drag_peek_sash(PeekKind::References, 0., 100. + 40. * line_height, cx);
        assert_eq!(workbench.references_peek.widget.as_ref().unwrap().layout.height_in_lines, start + 2.);
        workbench.references_peek.widget.as_mut().unwrap().layout.sash_drag = Some((PeekSash::Split, 560., 560., 800.));
        workbench.drag_peek_sash(PeekKind::References, 0., 0., cx);
        assert_eq!(workbench.references_peek.widget.as_ref().unwrap().layout.ratio, 200. / 800.);
    });
    run(&workbench, cx, "closeReferenceSearch");
    workbench.read_with(cx, |workbench, _| {
        let layout: serde_json::Value = serde_json::from_str(&workbench.profile_storage.lock().unwrap().get(LAYOUT.key).unwrap()).unwrap();
        assert_eq!(layout["ratio"], json!(0.25));
    });
}

/// referencesWidget.ts `_preview`: an embedded code editor of the revealed reference's model with the cursor at the
/// reference and the file's references decorated; `togglePeekWidgetFocus` moves the focus between it and the tree,
/// and typing in it edits the model of the peek's editor.
#[gpui::test]
fn the_preview_is_an_editor_of_the_reference_model_that_takes_the_focus(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-preview", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    workbench.update(cx, |workbench, cx| workbench.reveal_peek_reference(1, cx));
    workbench.read_with(cx, |workbench, _| {
        let preview = workbench.editors.peek_editor(crate::editor::PeekOwner::References).unwrap();
        assert!(std::rc::Rc::ptr_eq(&preview.model, &workbench.editors.pane_editor().unwrap().model));
        assert_eq!(preview.selection().head, Position::new(2, 0));
        let decorated: Vec<_> = preview.text_decorations.iter().map(|decoration| (decoration.start, decoration.end)).collect();
        assert_eq!(decorated, [(Position::new(1, 4), Position::new(1, 7)), (Position::new(2, 0), Position::new(2, 3))]);
    });
    run(&workbench, cx, "togglePeekWidgetFocus");
    workbench.update_in(cx, |workbench, window, _| {
        assert!(workbench.editors.active().unwrap().peek_preview.is_some());
        let context = workbench.key_context(window);
        assert_eq!(context["inReferenceSearchEditor"], json!(true));
        assert_eq!(context["referenceSearchVisible"], json!(true));
    });
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("type", vec![json!({ "text": "x" })], window, cx));
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.pane_editor().unwrap().document().lines[2], "xfoo"));
    run(&workbench, cx, "togglePeekWidgetFocus");
    workbench.update_in(cx, |workbench, window, _| {
        assert!(workbench.references_peek.tree_focus.is_focused(window));
        assert!(workbench.editors.active().unwrap().peek_preview.is_none());
    });
    run(&workbench, cx, "closeReferenceSearch");
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.peek_editor(crate::editor::PeekOwner::References).is_none()));
}

/// mainThreadDocumentsAndEditors.ts `_updateState`: the preview is a text editor of the host without a view column
/// (`_findEditorPosition`), the active one while it has the text focus, addressable by its id, and gone with the peek.
#[gpui::test]
fn the_preview_is_a_text_editor_of_the_host(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-host-editor", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    let deltas = |receiver: &std::sync::mpsc::Receiver<crate::host_sync::HostMessage>| -> Vec<serde_json::Value> {
        receiver.try_iter().filter(|message| message.method == "$acceptDocumentsAndEditorsDelta").map(|message| message.args[0].clone()).collect()
    };
    let (preview, pane) = workbench.read_with(cx, |workbench, _| {
        (crate::host_sync::snapshot_id(workbench.editors.peek_editor(crate::editor::PeekOwner::References).unwrap()), crate::host_sync::snapshot_id(workbench.editors.pane_editor().unwrap()))
    });
    assert_ne!(preview, pane);
    let added = deltas(&receiver);
    let added = added.iter().find(|delta| delta.get("addedEditors").is_some()).expect("the preview is added");
    assert_eq!(added["addedEditors"][0]["id"], json!(preview));
    assert_eq!(added["addedEditors"][0]["editorPosition"], json!(null));

    run(&workbench, cx, "togglePeekWidgetFocus");
    assert!(deltas(&receiver).iter().any(|delta| delta["newActiveEditor"] == json!(preview)));
    let selection = json!([{ "selectionStartLineNumber": 1, "selectionStartColumn": 2, "positionLineNumber": 1, "positionColumn": 2 }]);
    workbench.update_in(cx, |workbench, window, cx| workbench.answer_host_request("MainThreadTextEditors", "$trySetSelections", &[json!(preview), selection], window, cx)).unwrap();
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.peek_editor(crate::editor::PeekOwner::References).unwrap().selection().head, Position::new(0, 1)));

    run(&workbench, cx, "closeReferenceSearch");
    let closed = deltas(&receiver);
    assert!(closed.iter().any(|delta| delta["removedEditors"] == json!([preview]) && delta["newActiveEditor"] == json!(pane)));
}

/// referencesModel.ts `FileReferences.resolve` asks `ITextModelService` for the model, which holds it while any group
/// shows it: a peek previews a file shown only in another group from its open model, edits included.
#[gpui::test]
fn the_preview_of_a_file_in_another_group_is_its_open_model(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver, dir) = open(cx, "peek-other-group", "foo\n");
    run(&workbench, cx, "cursorEnd");
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("type", vec![json!({ "text": "bar" })], window, cx));
    crate::workbench::editor_groups::tests::move_active_editor_to_another_group(&workbench, cx);
    let uri = crate::editor::uri_string("file", &dir.join("a.txt"));
    let previewed = workbench.read_with(cx, |workbench, _| match workbench.peek_document(&uri, &[]) {
        Some(crate::workbench::peek_view::PeekDocument::Open(document)) => Some(document.lines[0].clone()),
        _ => None,
    });
    assert_eq!(previewed.as_deref(), Some("foobar"));
}

/// peekView.ts `PeekViewWidget.dispose` removes its zone from the editor it lives in, whichever group shows it: a peek
/// closed from another group leaves no empty zone behind.
#[gpui::test]
fn closing_a_peek_from_another_group_removes_its_zone(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-close-other-group", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    let peek_editor = workbench.read_with(cx, |workbench, _| workbench.references_peek.widget.as_ref().unwrap().layout.model_id);
    workbench.update_in(cx, |workbench, window, cx| workbench.peek_reference_selected(1, Selected::Side, window, cx));
    cx.run_until_parked();
    assert!(workbench.read_with(cx, |workbench, _| workbench.references_peek.widget.is_some()), "the peek stays open in the first group");
    run(&workbench, cx, "closeReferenceSearch");
    let zones = workbench.read_with(cx, |workbench, _| workbench.editors.all_tabs().find(|editor| editor.model_id == peek_editor).unwrap().view_zones.len());
    assert_eq!(zones, 0);
}

/// referencesWidget.ts `_revealReference`: the preview's model comes from the content provider of the reference's scheme,
/// and a reference past the end of the text it gave shows at its last line (`validateRange`).
#[gpui::test]
fn the_preview_of_a_content_provider_s_document_shows_once_its_text_arrives(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek-provider", "view\n");
    let uri = json!({ "scheme": "sourcekit-lsp", "authority": "generated-swift-interface", "path": "/UIKit.swiftinterface", "query": "moduleName=UIKit" });
    let reference = |line: usize| json!({ "uri": uri, "range": { "startLineNumber": line, "startColumn": 6, "endLineNumber": line, "endColumn": 10 } });
    run(&workbench, cx, "editor.action.peekDefinition");
    answer(&receiver, "$provideDefinition", json!([reference(1), reference(9)]), cx);
    let shown = |cx: &mut gpui::VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.editors.peek_editor(PeekOwner::References).map(|preview| (preview.document().lines[0].clone(), preview.selection().head)));
    assert!(workbench.read_with(cx, |workbench, _| workbench.references_peek_visible()), "the peek opens at once");
    assert_eq!(shown(cx), None, "no text yet");
    answer(&receiver, "resolveTextContent", json!("open class View {}"), cx);
    assert_eq!(shown(cx), Some(("open class View {}".into(), Position::new(0, 5))));
    let preview = |index: usize, cx: &mut gpui::VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.peek_reference_preview(&workbench.references_peek.widget.as_ref().unwrap().model.references[index].location));
    assert_eq!(preview(0, cx).map(|parts| parts.1), Some("clas".into()), "the tree row shows the line");
    workbench.update(cx, |workbench, cx| workbench.reveal_peek_reference(1, cx));
    assert_eq!(shown(cx).unwrap().1.line, 0);
    workbench.update_in(cx, |workbench, window, cx| workbench.open_peek_reference(0, false, true, window, cx));
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().document().uri(), json!({ "$mid": 1, "scheme": "sourcekit-lsp", "authority": "generated-swift-interface", "path": "/UIKit.swiftinterface", "query": "moduleName=UIKit", "fragment": "" })));
    std::fs::remove_dir_all(dir).unwrap();
}
