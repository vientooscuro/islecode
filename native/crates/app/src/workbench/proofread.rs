//! Local spelling and grammar decorations for the active viewport. They are not build errors.
use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

use gpui::{AppContext, Context, Task};

use serde_json::{Value, json};

use super::Workbench;
use super::content_hover::encode_uri_component;
use crate::commands::Outcome;
use crate::editor::{OpenEditor, char_column, utf16_column};

mod macos;

pub(super) struct Mark {
    pub columns: Range<usize>,
    pub grammar: bool,
    corrections: std::sync::Arc<[String]>,
}

/// Where a checked text comes from. Code names things in strings, so what counts as a mistake differs.
#[derive(Clone, Copy, PartialEq)]
enum Source {
    Prose,
    Comment,
    String,
}

struct Part {
    line: usize,
    /// The char column the text starts at.
    offset: usize,
    text: String,
    source: Source,
}

const LEARN_COMMAND: &str = "_isle.proofread.learn";
const REPLACE_COMMAND: &str = "_isle.proofread.replace";

/// The starts of words the Russian dictionary lacks and developers write in every second comment.
const DEVELOPER_WORDS: [&str; 46] = [
    "апдейт", "баг", "бэкап", "бэкенд", "билд", "бинд", "валидатор", "воркер", "дебаг", "депло", "дефолт", "докер", "инстанс", "инлайн", "колбэк", "коллбэк", "коммит", "конфиг", "кэш", "логгер", "логин", "мердж", "мёрдж", "парс",
    "плагин", "прод", "промис", "пуш", "рантайм", "редирект", "рендер", "репозитори", "рефактор", "роут", "сабмит", "сериализ", "скрипт", "стейт", "таймаут", "токен", "тултип", "фетч", "фич", "фронтенд", "хук", "эндпоинт",
];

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
    pub(super) fn register_proofread(&mut self) {
        self.commands.register(LEARN_COMMAND, |workbench, args, _, cx| {
            if let Some(word) = args.first().and_then(Value::as_str) {
                macos::learn(word);
                // The next frame checks the viewport again.
                *workbench.proofread.current.borrow_mut() = None;
                workbench.notify_editor_view(cx);
            }
            Outcome::done()
        });
        self.commands.register(REPLACE_COMMAND, |workbench, args, _, cx| {
            if let Some(edit) = args.first() {
                let _ = workbench.apply_workspace_text_edits(&json!([edit]), &json!([]), files::operations::new_undo_group(), None, cx);
            }
            Outcome::done()
        });
    }

    /// What the mark under a hover says: its columns and Markdown with command links.
    pub(super) fn proofread_hover(&self, editor: &OpenEditor, line: usize, columns: Range<usize>) -> Option<(Range<usize>, String)> {
        let current = self.proofread.current.borrow();
        let marks = current.as_ref().filter(|request| request.matches(editor))?.marks.as_ref()?;
        let mark = marks.get(&line)?.iter().find(|mark| mark.columns.start <= columns.start && columns.end <= mark.columns.end)?;
        let resource = json!({ "resource": editor.document().uri(), "versionId": editor.text_model().version_id });
        Some((mark.columns.clone(), explanation(mark, &editor.document().lines[line], line, resource)))
    }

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
        let writable = |scheme: &str| matches!(scheme, "file" | "untitled") || self.file_system_providers.get(scheme) == Some(&false);
        if !writable(&doc.scheme) || doc.too_large_for_tokenization {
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
                        parts.push(Part { line, offset: 0, text: text.clone(), source: Source::Prose });
                    } else {
                        for range in doc.tokens.prose_ranges(&doc.lines, line) {
                            if let Some(part) = text.get(range.clone()) {
                                let comment = doc.tokens.token_type_at(&doc.lines, line, range.start) == textmate::StandardTokenType::Comment;
                                let source = if comment { Source::Comment } else { Source::String };
                                parts.push(Part { line, offset: text[..range.start].chars().count(), text: part.to_owned(), source });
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
                let has_fixes = marks.values().flatten().any(|mark| !mark.grammar || !mark.corrections.is_empty());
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
    let Some(mark) = marks.iter().find(|m| (!m.grammar || !m.corrections.is_empty()) && m.columns.start <= first && last <= m.columns.end) else { return Vec::new() };
    let target = json!({"startLineNumber": row, "endLineNumber": row, "startColumn": utf16_column(text, mark.columns.start) + 1, "endColumn": utf16_column(text, mark.columns.end) + 1});
    let original: String = text.chars().skip(mark.columns.start).take(mark.columns.len()).collect();
    let mut fixes: Vec<Value> = mark.corrections.iter().map(|replacement| {
        let title = if replacement.is_empty() { format!("Remove '{original}'") } else { format!("Replace '{original}' with '{replacement}'") };
        json!({"title": title, "edits": [{"range": target, "text": replacement}]})
    }).collect();
    if !mark.grammar {
        let title = format!("Add '{original}' to Dictionary");
        fixes.push(json!({"title": title, "command": {"id": LEARN_COMMAND, "title": title, "arguments": [original]}}));
    }
    fixes
}

/// The hover text of a mark: what it is, what to write instead and how to stop it.
fn explanation(mark: &Mark, text: &str, line: usize, resource: Value) -> String {
    let original: String = text.chars().skip(mark.columns.start).take(mark.columns.len()).collect();
    let code = |text: &str| format!("`{}`", text.replace('`', "'"));
    let link = |label: &str, command: &str, argument: Value| format!("[{label}](command:{command}?{})", encode_uri_component(&json!([argument]).to_string()));
    let mut message = match mark.grammar {
        true => format!("Grammar: check {}.", code(&original)),
        false => format!("Spelling: {} is not in the dictionary.", code(&original)),
    };
    let range = json!({"startLineNumber": line + 1, "endLineNumber": line + 1, "startColumn": utf16_column(text, mark.columns.start) + 1, "endColumn": utf16_column(text, mark.columns.end) + 1});
    let replacements: Vec<String> = mark.corrections.iter().map(|replacement| {
        let mut edit = resource.clone();
        edit["textEdit"] = json!({"range": range, "text": replacement});
        let label = if replacement.is_empty() { "Remove".to_owned() } else { code(replacement) };
        link(&label, REPLACE_COMMAND, edit)
    }).collect();
    if !replacements.is_empty() {
        message += &format!("\n\nReplace with: {}", replacements.join(", "));
    }
    if !mark.grammar {
        message += &format!("\n\n{}", link("Add to Dictionary", LEARN_COMMAND, json!(original)));
    }
    message
}

/// Whether a stretch between spaces is code rather than a word: a name, a path, a call, a number with a unit.
fn is_code(chunk: &str) -> bool {
    let word = chunk.trim_matches(|c: char| "\"'`«»„“”()[]{},.;:!?…–—-".contains(c));
    // A slash also joins plain words, but not Latin ones: those are paths.
    let slash = word.contains('/') && word.contains(|c: char| c.is_ascii_alphabetic());
    let mut previous = ' ';
    slash || word.chars().any(|c| {
        let camel = previous.is_lowercase() && c.is_uppercase();
        previous = c;
        camel || c.is_ascii_digit() || "_[](){}<>=\\@#$%&*|~^+.:`".contains(c)
    })
}

/// Whether a mark of the bytes `range` of a text is worth showing.
fn is_mistake(text: &str, range: Range<usize>, grammar: bool, source: Source) -> bool {
    let start = text[..range.start].rfind(char::is_whitespace).map_or(0, |at| at + text[at..].chars().next().map_or(1, char::len_utf8));
    let end = text[range.end..].find(char::is_whitespace).map_or(text.len(), |at| range.end + at);
    if source != Source::Prose && text[start..end].split_whitespace().any(is_code) {
        return false;
    }
    if grammar {
        // A string of a program is rarely a sentence.
        return source != Source::String;
    }
    let word = text[range].to_lowercase();
    // One or two letters are an abbreviation: a unit, an initial.
    word.chars().filter(|c| c.is_alphabetic()).count() > 2 && (source == Source::Prose || !DEVELOPER_WORDS.iter().any(|start| word.starts_with(start)))
}

fn check_parts(parts: Vec<Part>) -> Lines {
    let mut lines = Lines::new();
    let mut cache: HashMap<String, std::sync::Arc<[String]>> = HashMap::new();
    let mut known: HashMap<String, bool> = HashMap::new();
    for Part { line, offset, text, source } in parts {
        if !text.chars().any(char::is_alphabetic) {
            continue;
        }
        for macos::Issue { range, grammar, corrections } in macos::check(&text) {
            let (start, end) = (char_column(&text, range.start), char_column(&text, range.end));
            let byte = |column: usize| text.char_indices().nth(column).map_or(text.len(), |(byte, _)| byte);
            if !is_mistake(&text, byte(start)..byte(end), grammar, source) {
                continue;
            }
            if !grammar {
                let word = &text[byte(start)..byte(end)];
                let is_known = known.get(word).copied().unwrap_or_else(|| {
                    let is_known = macos::known(word);
                    known.insert(word.to_owned(), is_known);
                    is_known
                });
                if is_known {
                    continue;
                }
            }
            let columns = offset + start..offset + end;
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

    fn prose(line: usize, offset: usize, text: &str) -> Part {
        Part { line, offset, text: text.into(), source: Source::Prose }
    }

    fn marked(source: Source, text: &str) -> Vec<String> {
        let mut lines = check_parts(vec![Part { line: 0, offset: 0, text: text.into(), source }]);
        lines.remove(&0).unwrap_or_default().into_iter().map(|mark| text.chars().skip(mark.columns.start).take(mark.columns.len()).collect()).collect()
    }

    /// Names and paths inside strings and comments are code, a real misspelling beside them is not.
    #[test]
    fn proofread_leaves_code_in_strings_and_comments_alone() {
        for text in ["\"itemForPerson[0].person: \"", "\"source_other_item: \"", "\"user/smple_selct\"", "'updte.persn'"] {
            assert_eq!(marked(Source::String, text), Vec::<String>::new(), "{text}");
        }
        assert_eq!(marked(Source::Comment, "// MAX(id)+1 на момент деплоя, секунды/мс, до 5 мс"), Vec::<String>::new());
        assert_eq!(marked(Source::Comment, "// Для itemForPerson это превет мир"), ["превет"]);
        assert_eq!(marked(Source::String, "'превет'"), ["превет"]);
    }

    /// macOS takes these short Russian texts for Ukrainian and marks the words Ukrainian lacks.
    #[test]
    fn proofread_keeps_words_of_the_persons_languages_unmarked() {
        for text in ["'Показать статус записи'", "'Сохранить запись'", "'Скрыть статус записи'", "'Удалить'"] {
            assert_eq!(marked(Source::String, text), Vec::<String>::new(), "{text}");
        }
        assert_eq!(marked(Source::String, "'Покозать статус записи'"), ["Покозать"]);
        // The `a` is Latin.
        assert_eq!(marked(Source::String, "'Покaзать статус записи'"), ["Покaзать"]);
        assert_eq!(marked(Source::String, "'Save the documnt'"), ["documnt"]);
    }

    #[test]
    fn a_proofread_mark_explains_itself_and_can_be_learned() {
        let text = "превет";
        let marks = check_parts(vec![prose(0, 0, text)]);
        let message = explanation(&marks[&0][0], text, 0, json!({"resource": {"scheme": "file", "path": "/a"}, "versionId": 1}));
        assert!(message.starts_with("Spelling: `превет` is not in the dictionary."), "{message}");
        assert!(message.contains("`](command:_isle.proofread.replace?") && message.contains("[Add to Dictionary](command:_isle.proofread.learn?"), "{message}");
        let actions = fixes(&marks[&0], text, &json!({"startLineNumber":1,"endLineNumber":1,"startColumn":2,"endColumn":2}));
        assert_eq!(actions.last().unwrap()["command"]["arguments"], json!([text]));
    }

    #[test]
    fn proofread_fixes_use_the_full_utf16_word_at_the_caret() {
        let text = "😀 ghbdtn";
        let marks = check_parts(vec![prose(0, 0, text)]);
        let caret = json!({"startLineNumber":1,"endLineNumber":1,"startColumn":10,"endColumn":10});
        let actions = fixes(&marks[&0], text, &caret);
        assert_eq!(actions[0]["edits"][0], json!({"range":{"startLineNumber":1,"endLineNumber":1,"startColumn":4,"endColumn":10},"text":"привет"}));
        assert!(fixes(&marks[&0], text, &json!({"startLineNumber":1,"endLineNumber":1,"startColumn":1,"endColumn":1})).is_empty());
    }

    #[test]
    fn proofread_grammar_correction_replaces_only_the_detail() {
        let text = "This is is wrong.";
        let marks = check_parts(vec![prose(0, 0, text)]);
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
        let marks = check_parts(vec![prose(0, 4, "😀 ghbdtn"), prose(1, 0, "превет мир"), prose(2, 0, "Привет мир")]);
        assert!(marks[&0].iter().any(|mark| mark.columns == (6..12) && !mark.grammar));
        assert!(marks[&1].iter().any(|mark| mark.columns == (0..6)));
        assert!(!marks.contains_key(&2));
    }
}
