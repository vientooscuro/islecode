use super::*;

// Only one unambiguous fenced block can be offered as a selection replacement.
pub(super) fn replacement_range(answer: &str) -> Option<std::ops::Range<usize>> {
    let mut markers = answer.match_indices("```");
    let (open, _) = markers.next()?;
    let (close, _) = markers.next()?;
    if markers.next().is_some() || !answer[..open].rsplit('\n').next()?.trim().is_empty() || !answer[close + 3..].split('\n').next()?.trim().is_empty() {
        return None;
    }
    let start = open + answer[open..close].find('\n')? + 1;
    let code = answer[start..close].strip_suffix('\n')?;
    let code = code.strip_suffix('\r').unwrap_or(code);
    (!code.trim().is_empty()).then_some(start..start + code.len())
}

impl Workbench {
    pub(super) fn preview_agent_replacement(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let origin = self.agent_chat.active().generation.clone();
        let Some(editor) = self.editors.active().filter(|e| {
            e.document().scheme == "file" && e.selections.len() == 1 && e.selection().start() != e.selection().end() && self.active_editor_readonly().is_none()
        }) else {
            self.agent_chat.active_mut().notice = Some("Select a range in an editable file first.".into());
            cx.notify();
            return;
        };
        let Some(turn) = self.agent_chat.active().turns.get(index) else { return };
        let Some(answer) = turn.finished.clone().filter(|_| turn.complete) else {
            return;
        };
        let Some(code) = turn.replacement.clone().and_then(|range| answer.get(range)) else {
            return;
        };
        let model = editor.text_model();
        let path = model.document.path.clone();
        let Some(root) = self.agent_file_root(&path) else {
            self.agent_chat.active_mut().notice = Some("Select an editable file in a trusted workspace.".into());
            cx.notify();
            return;
        };
        let id = editor.model_id;
        let selection = editor.selection();
        let range = super::super::rename::range_value(&model.document.lines, selection.start(), selection.end());
        let dto = serde_json::json!({"edits":[{"resource":model.document.uri(),"versionId":model.version_id,"textEdit":{"range":range,"text":code}}]});
        drop(model);
        // A skipped dialog must never turn Preview into an immediate edit.
        let crate::commands::Outcome::Pending(reply) = self.preview_workspace_edit(&dto, window, cx) else {
            return;
        };
        cx.spawn(async move |wb, cx| {
            let Ok(Ok(checked)) = reply.await else { return };
            if checked["edits"].as_array().is_none_or(Vec::is_empty) {
                return;
            }
            let dir = root.clone();
            let target = path.clone();
            let safe = cx
                .background_executor()
                .spawn(async move { super::super::agent_tree::attachment_path_allowed(&dir, &target) })
                .await;
            let _ = wb.update(cx, |wb, cx| {
                let session = wb.agent_chat.active();
                if !Arc::ptr_eq(&session.generation, &origin)
                    || session.turns.get(index).and_then(|turn| turn.finished.as_ref()) != Some(&answer)
                    || !wb.agent_can_run(session)
                {
                    return;
                }
                let valid =
                    safe && wb.agent_root_trusted(&root) && wb.editors.model("file", &path).is_some_and(|e| e.model_id == id && !wb.document_readonly(e));
                if !valid
                    || wb
                        .apply_workspace_text_edits(
                            &checked["edits"],
                            &serde_json::Value::Null,
                            files::operations::new_undo_group(),
                            Some("Agent Suggestion"),
                            cx,
                        )
                        .is_err()
                {
                    wb.agent_chat.active_mut().notice = Some("The file changed or became read-only. Preview the selection again.".into());
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
