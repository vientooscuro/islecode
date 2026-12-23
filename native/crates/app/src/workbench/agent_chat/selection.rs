use super::*;

/// The text of the only fenced block of an answer, without its last line break. More marks around a block let it hold
/// fences of its own (CommonMark). `None` for no block, for several, and for one that does not close.
fn fenced_block(answer: &str) -> Option<std::ops::Range<usize>> {
    let mut open: Option<(u8, usize, usize)> = None;
    let mut block = None;
    let mut next = 0;
    for line in answer.split_inclusive('\n') {
        let start = next;
        next += line.len();
        let line = line.trim();
        let Some(mark) = line.bytes().next().filter(|mark| matches!(mark, b'`' | b'~')) else { continue };
        let count = line.bytes().take_while(|byte| *byte == mark).count();
        let rest = &line[count..];
        match open {
            Some((fence, length, from)) => {
                if mark == fence && count >= length && rest.is_empty() {
                    block = Some(from..start);
                    open = None;
                }
            }
            // Three marks and more marks after them are code within a line.
            None if count >= 3 && !(mark == b'`' && rest.contains('`')) => {
                if block.is_some() {
                    return None;
                }
                open = Some((mark, count, next));
            }
            None => {}
        }
    }
    let block = block.filter(|_| open.is_none())?;
    let code = &answer[block.clone()];
    let code = code.strip_suffix('\n').unwrap_or(code);
    Some(block.start..block.start + code.strip_suffix('\r').unwrap_or(code).len())
}

// Only one unambiguous fenced block can be offered as a selection replacement.
pub(super) fn replacement_range(answer: &str) -> Option<std::ops::Range<usize>> {
    fenced_block(answer).filter(|range| !answer[range.clone()].trim().is_empty())
}

impl Workbench {
    /// Where the code is in an answer to a question outside of a chat.
    pub(in crate::workbench) fn agent_code_block(answer: &str) -> Option<std::ops::Range<usize>> {
        fenced_block(answer)
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    fn block(answer: &str) -> Option<&str> {
        fenced_block(answer).map(|range| &answer[range])
    }

    #[test]
    fn only_one_closed_block_is_a_replacement() {
        assert_eq!(block("Try this:\n```python\nfrom\n```"), Some("from"));
        assert_eq!(block("```\r\na\r\nb\r\n```\r\nDone."), Some("a\r\nb"));
        assert_eq!(block("  ~~~\n  a\n  ~~~"), Some("  a"));
        assert_eq!(block("```\n```"), Some(""));
        for answer in ["", "No block.", "```\na", "```\na\n```\n```\nb\n```", "a ``` b", "```\na\n```\n```"] {
            assert_eq!(block(answer), None, "{answer:?}");
        }
        assert_eq!(replacement_range("```\n\n```"), None);
    }

    #[test]
    fn a_longer_fence_holds_fences() {
        assert_eq!(block("````md\n```rust\nfn a() {}\n```\n````"), Some("```rust\nfn a() {}\n```"));
        assert_eq!(block("```rust\nlet open = \"```\";\n/// ```\n```"), Some("let open = \"```\";\n/// ```"));
        assert_eq!(block("```md\n```rust\nfn a() {}\n```\n```"), None);
    }
}
