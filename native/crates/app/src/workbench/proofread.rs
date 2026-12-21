//! Local spelling and grammar decorations for the active viewport. They are not build errors.
use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

use gpui::{AppContext, Context, Task};

use serde_json::{Value, json};

use super::Workbench;
use crate::editor::{OpenEditor, char_column, utf16_column};

mod macos;

pub(super) struct Mark {
    pub columns: Range<usize>,
    pub grammar: bool,
    corrections: std::sync::Arc<[String]>,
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
    has_fixes: bool,
    _task: Task<()>,
}

impl Request {
    fn matches(&self, editor: &OpenEditor) -> bool {
        self.model == editor.model_id && self.version == editor.text_model().version_id && self.language == editor.document().language_id
    }
}

impl Workbench {
    pub(super) fn has_proofread_fixes(&self, editor: &OpenEditor) -> bool {
        self.proofread.current.borrow().as_ref().is_some_and(|request| request.has_fixes && request.matches(editor))
    }

    pub(super) fn proofread_fixes(&self, editor: &OpenEditor, range: &Value) -> Vec<Value> {
        let current = self.proofread.current.borrow();
        let Some(marks) = current.as_ref().filter(|request| request.matches(editor)).and_then(|request| request.marks.as_ref()) else { return Vec::new() };
        let Some(row) = range["startLineNumber"].as_u64().and_then(|n| n.checked_sub(1)) else { return Vec::new() };
        let Some(line) = marks.get(&(row as usize)) else { return Vec::new() };
        fixes(line, &editor.document().lines[row as usize], range)
    }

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
            let (marks, has_fixes) = cx.background_spawn(async move {
                let marks = check_parts(parts);
                let has_fixes = marks.values().flatten().any(|mark| !mark.corrections.is_empty());
                (marks, has_fixes)
            }).await;
            let _ = workbench.update(cx, |wb, cx| {
                if let Some(request) = wb.proofread.current.borrow_mut().as_mut() {
                    request.marks = Some(Rc::new(marks));
                    request.has_fixes = has_fixes;
                }
                if has_fixes && let Some(editor) = wb.editors.active().filter(|editor| editor.model_id == model && editor.text_model().version_id == version) {
                    let resource = editor.document().uri_string();
                    wb.code_actions_markers_changed(&[resource], cx);
                }
                wb.notify_editor_view(cx);
            });
        });
        *current = Some(Request { model, version, language: doc.language_id.clone(), view, marks: None, has_fixes: false, _task: task });
        None
    }
}

fn fixes(marks: &[Mark], text: &str, range: &Value) -> Vec<Value> {
    let row = &range["startLineNumber"];
    if *row != range["endLineNumber"] {
        return Vec::new();
    }
    let (Some(start), Some(end)) = (range["startColumn"].as_u64(), range["endColumn"].as_u64()) else { return Vec::new() };
    let first = char_column(text, (start as usize).saturating_sub(1));
    let last = char_column(text, (end as usize).saturating_sub(1));
    let Some(mark) = marks.iter().find(|m| !m.corrections.is_empty() && m.columns.start <= first && last <= m.columns.end) else { return Vec::new() };
    let target = json!({"startLineNumber": row, "endLineNumber": row, "startColumn": utf16_column(text, mark.columns.start) + 1, "endColumn": utf16_column(text, mark.columns.end) + 1});
    let original: String = text.chars().skip(mark.columns.start).take(mark.columns.len()).collect();
    mark.corrections.iter().map(|replacement| {
        let title = if replacement.is_empty() { format!("Remove '{original}'") } else { format!("Replace '{original}' with '{replacement}'") };
        json!({"title": title, "edits": [{"range": target, "text": replacement}]})
    }).collect()
}

fn check_parts(parts: Vec<(usize, usize, String)>) -> Lines {
    let mut lines = Lines::new();
    let mut cache: HashMap<String, std::sync::Arc<[String]>> = HashMap::new();
    for (line, offset, text) in parts {
        if !text.chars().any(char::is_alphabetic) {
            continue;
        }
        for macos::Issue { range, grammar, corrections } in macos::check(&text) {
            let columns = offset + char_column(&text, range.start)..offset + char_column(&text, range.end);
            // Limit dictionary lookups per viewport, including repeats of a misspelled name.
            let corrections = if !grammar && columns.len() <= 64 {
                let word: String = text.chars().skip(columns.start - offset).take(columns.len()).collect();
                if cache.len() < 64 || cache.contains_key(&word) {
                    cache.entry(word).or_insert_with_key(|word| macos::guesses(word).into()).clone()
                } else {
                    Default::default()
                }
            } else {
                corrections.into()
            };
            lines.entry(line).or_default().push(Mark { columns, grammar, corrections });
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proofread_fixes_use_the_full_utf16_word_at_the_caret() {
        let text = "😀 ghbdtn";
        let marks = check_parts(vec![(0, 0, text.into())]);
        let caret = json!({"startLineNumber":1,"endLineNumber":1,"startColumn":10,"endColumn":10});
        let actions = fixes(&marks[&0], text, &caret);
        assert_eq!(actions[0]["edits"][0], json!({"range":{"startLineNumber":1,"endLineNumber":1,"startColumn":4,"endColumn":10},"text":"привет"}));
        assert!(fixes(&marks[&0], text, &json!({"startLineNumber":1,"endLineNumber":1,"startColumn":1,"endColumn":1})).is_empty());
    }

    #[test]
    fn proofread_grammar_correction_replaces_only_the_detail() {
        let text = "This is is wrong.";
        let marks = check_parts(vec![(0, 0, text.into())]);
        let actions = fixes(&marks[&0], text, &json!({"startLineNumber":1,"endLineNumber":1,"startColumn":7,"endColumn":7}));
        assert_eq!(actions[0]["edits"][0], json!({"range":{"startLineNumber":1,"endLineNumber":1,"startColumn":6,"endColumn":11},"text":"is"}));
    }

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
