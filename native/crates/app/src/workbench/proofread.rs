//! Local spelling and grammar decorations for the active viewport. They are not build errors.
use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

use gpui::{AppContext, Context, Task};

use super::Workbench;
use crate::editor::{OpenEditor, char_column};

mod macos;

pub(super) struct Mark {
    pub columns: Range<usize>,
    pub grammar: bool,
}

type Lines = HashMap<usize, Vec<Mark>>;

#[derive(Default)]
pub(super) struct Proofread {
    current: RefCell<Option<Request>>,
}

struct Request {
    model: u32,
    version: u32,
    language: String,
    view: Range<usize>,
    marks: Option<Rc<Lines>>,
    _task: Task<()>,
}

impl Workbench {
    pub(super) fn proofread_viewport(&self, editor: &OpenEditor, view: Range<usize>, cx: &mut Context<Self>) -> Option<Rc<Lines>> {
        if view.is_empty() || self.editor_groups.drawing_inactive || !std::ptr::eq(self.editors.active()?, editor) {
            return None;
        }
        let doc = editor.document();
        if !matches!(doc.scheme.as_str(), "file" | "untitled") || doc.too_large_for_tokenization {
            return None;
        }
        let model = editor.model_id;
        let version = editor.text_model().version_id;
        let mut current = self.proofread.current.borrow_mut();
        if let Some(last) = current.as_ref()
            && last.model == model && last.version == version && last.language == doc.language_id && last.view == view
        {
            return last.marks.clone();
        }
        let rows = view.clone();
        let task = cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(Duration::from_millis(350)).await;
            let Ok(Some(parts)) = workbench.read_with(cx, |wb, _| {
                let editor = wb.editors.active()?;
                if editor.model_id != model || editor.text_model().version_id != version {
                    return None;
                }
                let doc = editor.document();
                let plain = matches!(doc.language_id.as_str(), "plaintext" | "markdown" | "git-commit" | "restructuredtext");
                let mut parts = Vec::new();
                let mut previous = None;
                for row in rows.take(256).take_while(|row| *row < editor.view_line_count()) {
                    let line = editor.model_line(row);
                    if previous == Some(line) {
                        continue;
                    }
                    previous = Some(line);
                    let text = &doc.lines[line];
                    if text.is_empty() || text.len() > 8192 {
                        continue;
                    }
                    if plain {
                        parts.push((line, 0, text.clone()));
                    } else {
                        for range in doc.tokens.prose_ranges(&doc.lines, line) {
                            if let Some(part) = text.get(range.clone()) {
                                parts.push((line, text[..range.start].chars().count(), part.to_owned()));
                            }
                        }
                    }
                }
                Some(parts)
            }) else { return };
            if parts.is_empty() {
                return;
            }
            let marks = cx.background_spawn(async move { check_parts(parts) }).await;
            let _ = workbench.update(cx, |wb, cx| {
                if let Some(request) = wb.proofread.current.borrow_mut().as_mut() {
                    request.marks = Some(Rc::new(marks));
                }
                wb.notify_editor_view(cx);
            });
        });
        *current = Some(Request { model, version, language: doc.language_id.clone(), view, marks: None, _task: task });
        None
    }
}

fn check_parts(parts: Vec<(usize, usize, String)>) -> Lines {
    let mut lines = Lines::new();
    for (line, offset, text) in parts {
        if !text.chars().any(char::is_alphabetic) {
            continue;
        }
        for (range, grammar) in macos::check(&text) {
            let columns = offset + char_column(&text, range.start)..offset + char_column(&text, range.end);
            lines.entry(line).or_default().push(Mark { columns, grammar });
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proofread_python_skips_code_and_keeps_comments_and_strings() {
        let root = std::path::Path::new(env!("VSCODE_SRC")).join("extensions/python");
        let python = exthost::scan::scan_extension(&root, true).unwrap();
        let languages = crate::languages::Languages::new(&[python]);
        let tokens = crate::syntax::Tokenization::new(languages.grammars.grammar("python"));
        let lines = vec![r#"variable = "ghbdtn"  # превет"#.to_string()];
        tokens.tokenize_viewport(&lines, 0, 0);
        let parts = tokens.prose_ranges(&lines, 0).into_iter().map(|range| &lines[0][range]).collect::<String>();
        assert!(!parts.contains("variable"));
        assert!(parts.contains("ghbdtn") && parts.contains("превет"));
    }

    #[test]
    fn proofread_handles_russian_english_and_utf16_offsets() {
        let marks = check_parts(vec![(0, 4, "😀 ghbdtn".into()), (1, 0, "превет мир".into()), (2, 0, "Привет мир".into())]);
        assert!(marks[&0].iter().any(|mark| mark.columns == (6..12) && !mark.grammar));
        assert!(marks[&1].iter().any(|mark| mark.columns == (0..6)));
        assert!(!marks.contains_key(&2));
    }
}
