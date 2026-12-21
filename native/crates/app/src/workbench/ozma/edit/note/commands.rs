use super::{
    Panel, Workbench,
    document::{BlockEdit, Document, Kind, Link, Mark},
    editor::Structure,
    source::Format,
};
use crate::workbench::{dialog_view::DialogInput, ozma::view::dialog};
use gpui::{ClipboardItem, Context, Keystroke, Window};
use std::rc::Rc;

#[derive(Clone, Copy)]
pub(super) enum Command {
    Inline(Mark),
    Block(BlockEdit),
    Link(bool),
    Table,
    Structure(Structure),
    Panel(Panel),
    Undo(bool),
}

impl Command {
    fn source(self) -> Option<Format> {
        Some(match self {
            Self::Inline(Mark::Bold) => Format::Wrap("**"),
            Self::Inline(Mark::Italic) => Format::Wrap("_"),
            Self::Inline(Mark::Strike) => Format::Wrap("~~"),
            Self::Inline(Mark::Code) => Format::Wrap("`"),
            Self::Block(BlockEdit::Quote) => Format::Lines("> "),
            Self::Block(BlockEdit::Set(Kind::Bullet)) => Format::Lines("- "),
            Self::Block(BlockEdit::Set(Kind::Number(_))) => Format::Lines("1. "),
            Self::Block(BlockEdit::Set(Kind::Task(_))) => Format::Lines("- [ ] "),
            Self::Block(BlockEdit::Set(Kind::Heading(level))) => Format::Lines(["", "# ", "## ", "### ", "#### ", "##### ", "###### "][level as usize]),
            Self::Link(false) => Format::Link,
            Self::Link(true) => Format::Image,
            Self::Table => Format::Table,
            Self::Structure(Structure::CodeBlock) => Format::CodeBlock,
            Self::Structure(Structure::Rule) => Format::Rule,
            _ => return None,
        })
    }

    pub(super) fn tooltip(self, label: &str) -> String {
        let modifiers = if cfg!(target_os = "macos") { "⌘" } else { "Ctrl+" };
        let key = match self {
            Self::Inline(Mark::Bold) => "B",
            Self::Inline(Mark::Italic) => "I",
            Self::Inline(Mark::Strike) => "Shift+X",
            Self::Inline(Mark::Code) => "E",
            Self::Structure(Structure::CodeBlock) => "Shift+E",
            Self::Structure(Structure::Clear) => "\\",
            Self::Link(false) => "K",
            Self::Block(BlockEdit::Set(Kind::Bullet)) => "Shift+8",
            Self::Block(BlockEdit::Set(Kind::Number(_))) => "Shift+7",
            Self::Block(BlockEdit::Set(Kind::Task(_))) => "Shift+9",
            _ => return label.to_owned(),
        };
        format!("{label}  {modifiers}{key}")
    }
}

impl Workbench {
    pub(super) fn ozma_note_mode(&mut self, visual: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|view| view.input.view.marked.is_none()) else {
            return;
        };
        let Some(edit) = &mut view.text_edit else { return };
        let Some(note) = &mut edit.note else { return };
        note.panel = None;
        note.editor.switch(&mut view.input.input, visual);
        note.refresh();
        if !visual && let Some(source) = &mut edit.source {
            source.update(&view.input.input.value, &self.theme);
        }
        view.input.view.reset();
        view.remeasure_note();
        window.focus(&view.input.focus, cx);
        cx.notify();
    }

    pub(super) fn ozma_format_note(&mut self, command: Command, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.input.view.marked.is_none()) else {
            return;
        };
        let Some(note) = view.text_edit.as_mut().and_then(|edit| edit.note.as_mut()) else {
            return;
        };
        window.focus(&view.input.focus, cx);
        view.input.view.reveal_caret();
        if let Command::Panel(panel) = command {
            note.panel = (note.panel != Some(panel)).then_some(panel);
            view.remeasure_note();
            cx.notify();
            return;
        }
        if note.panel.take().is_some() {
            view.remeasure_note();
        }
        let note = view.text_edit.as_mut().unwrap().note.as_mut().unwrap();
        if let Command::Undo(redo) = command {
            self.edit_ozma_input(|input| input.undo(redo), cx);
            return;
        }
        if !note.visual() {
            if let Some(format) = command.source() {
                self.edit_ozma_input(|input| format.apply(input), cx);
            }
            return;
        }
        let input = &mut view.input.input;
        match command {
            Command::Inline(mark) => note.editor.toggle(input, mark),
            Command::Block(edit) => note.editor.block(input, edit),
            Command::Link(image) => self.ozma_note_link(image, window, cx),
            Command::Table => note.editor.insert_table(input),
            Command::Structure(op) => {
                if !note.editor.structure(input, op) {
                    view.status = match op {
                        Structure::DeleteRow | Structure::DeleteColumn => "Use Delete Table to remove the last row or column.",
                        Structure::Clear => "",
                        _ => "Select text in one block or place the cursor in a table cell.",
                    }
                    .to_owned();
                } else {
                    view.status.clear();
                }
            }
            Command::Undo(_) | Command::Panel(_) => unreachable!(),
        }
        cx.notify();
    }

    pub(in crate::workbench::ozma::edit) fn ozma_note_shortcut(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_ref().filter(|v| v.input.focus.is_focused(window) && v.input.view.marked.is_none()) else {
            return false;
        };
        let Some(note) = view.text_edit.as_ref().and_then(|edit| edit.note.as_ref()) else {
            return false;
        };
        let m = key.modifiers;
        let shortcut = if cfg!(target_os = "macos") {
            m.platform && !m.control
        } else {
            m.control && !m.platform
        };
        let command = if key.key == "escape"
            && let Some(panel) = note.panel
        {
            Command::Panel(panel)
        } else if shortcut {
            match (key.key.as_str(), m.shift, m.alt) {
                ("b", false, false) => Command::Inline(Mark::Bold),
                ("i", false, false) => Command::Inline(Mark::Italic),
                ("x", true, false) => Command::Inline(Mark::Strike),
                ("e", false, false) => Command::Inline(Mark::Code),
                ("e", true, false) => Command::Structure(Structure::CodeBlock),
                ("\\", false, false) if note.visual() => Command::Structure(Structure::Clear),
                ("k", false, false) => Command::Link(false),
                ("z", redo, false) => Command::Undo(redo),
                ("y", false, false) => Command::Undo(true),
                ("7", true, false) => Command::Block(BlockEdit::Set(Kind::Number(1))),
                ("8", true, false) => Command::Block(BlockEdit::Set(Kind::Bullet)),
                ("9", true, false) => Command::Block(BlockEdit::Set(Kind::Task(false))),
                (">" | ".", true, false) => Command::Block(BlockEdit::Quote),
                (level @ ("1" | "2" | "3" | "4" | "5" | "6"), false, true) => Command::Block(BlockEdit::Set(Kind::Heading(level.as_bytes()[0] - b'0'))),
                ("0", false, true) if note.visual() => Command::Block(BlockEdit::Clear),
                _ => return false,
            }
        } else if !m.platform
            && !m.control
            && !m.alt
            && let Some(doc) = note.editor.document()
        {
            let input = &view.input.input;
            let selection = input.selected_range();
            let (row, col) = doc.position(selection.start);
            let line = &doc.lines[row];
            match key.key.as_str() {
                "tab" if line.block.list() => Command::Block(BlockEdit::Indent(!m.shift)),
                "tab" if !m.shift && matches!(line.block.kind, Kind::Table { .. }) && doc.last_table_cell(&selection) => Command::Structure(Structure::RowBelow),
                "tab" if matches!(line.block.kind, Kind::Table { .. }) => {
                    let target = doc.table_cell(selection, m.shift);
                    self.edit_ozma_input(|i| i.select(target.start, target.end), cx);
                    return true;
                }
                "backspace" if selection.is_empty() && col == 0 && (line.block.list() || line.block.quote > 0 || matches!(line.block.kind, Kind::Heading(_))) => {
                    Command::Block(BlockEdit::Indent(false))
                }
                "enter" if !m.shift && selection.is_empty() && line.len == 0 && (line.block.list() || line.block.quote > 0 || matches!(line.block.kind, Kind::Heading(_))) => {
                    Command::Block(BlockEdit::Clear)
                }
                _ => return false,
            }
        } else {
            return false;
        };
        self.ozma_format_note(command, window, cx);
        true
    }

    pub(in crate::workbench) fn ozma_check_note_task(&mut self, index: usize, cx: &mut Context<Self>) -> bool {
        if let Some(view) = self.ozma.as_mut().filter(|v| v.input.view.marked.is_none())
            && let Some(note) = view.text_edit.as_mut().and_then(|edit| edit.note.as_mut())
            && note.editor.check_task(&mut view.input.input, index)
        {
            cx.notify();
            return true;
        }
        false
    }

    fn ozma_note_link(&mut self, image: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref() else { return };
        let Some(note) = view.text_edit.as_ref().and_then(|edit| edit.note.as_ref()) else {
            return;
        };
        let session = Rc::downgrade(&note.session);
        let input = &view.input.input;
        let (range, old) = note.editor.link(input);
        let caption = input.value.chars().skip(range.start).take(range.len()).collect::<String>();
        let embedded = old.as_ref().is_some_and(|link| link.image && link.url.starts_with("data:image/"));
        let address = if embedded {
            "Embedded Image"
        } else {
            old.as_ref().map_or("https://", |link| &link.url)
        }
        .to_owned();
        let mut prompt = dialog(
            if image { "Image URL" } else { "Link URL" }.to_owned(),
            if old.is_some() {
                "Clear the URL to remove the link and keep the text."
            } else {
                "Enter a URL and an optional label."
            }
            .to_owned(),
            Some(address),
            if old.is_some() { "Update" } else { "Insert" },
        );
        prompt.inputs.push(DialogInput {
            placeholder: if image { "Alternative Text" } else { "Link Text" }.to_owned(),
            value: caption.clone(),
            password: false,
        });
        let answer = self.show_input_dialog(prompt, window, cx);
        cx.spawn(async move |wb, cx| {
            let Ok(result) = answer.await else { return };
            if result.button != 0 {
                return;
            }
            let [url, label] = result.values.as_slice() else { return };
            let _ = wb.update(cx, |wb, cx| {
                if !wb.workspace_trust.is_trusted() {
                    return;
                }
                let Some(view) = wb.ozma.as_mut().filter(|v| v.visible()) else { return };
                let Some(note) = view
                    .text_edit
                    .as_mut()
                    .and_then(|edit| edit.note.as_mut())
                    .filter(|note| session.ptr_eq(&Rc::downgrade(&note.session)))
                else {
                    return;
                };
                let url = url.trim();
                let remove = url.is_empty() && old.is_some();
                let retained = embedded && image && url == "Embedded Image";
                if !retained && !remove && !valid_address(url, image) {
                    view.status = if image {
                        "Use an HTTP or HTTPS image URL."
                    } else {
                        "Use an HTTP, HTTPS or mailto link."
                    }
                    .to_owned();
                } else {
                    let mut text = if remove { caption.as_str() } else { label.as_str() };
                    if text.is_empty() {
                        text = url;
                    }
                    let title = old.as_ref().map(|link| link.title.clone()).unwrap_or_default();
                    let link = (!remove).then(|| {
                        Rc::new(Link {
                            url: if retained { old.as_ref().unwrap().url.clone() } else { url.into() },
                            title,
                            image,
                        })
                    });
                    note.editor.set_link(&mut view.input.input, range, text, link);
                    view.status.clear();
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(in crate::workbench) fn ozma_note_clipboard(&self, text: &str) -> Option<ClipboardItem> {
        let view = self.ozma.as_ref()?;
        let note = view.text_edit.as_ref()?.note.as_ref()?;
        let doc = note.editor.document()?;
        let markdown = doc.clipboard(view.input.input.selected_range());
        Some(ClipboardItem::new_string_with_json_metadata(
            text.to_owned(),
            serde_json::json!({"isle.note.markdown": markdown}),
        ))
    }

    pub(in crate::workbench) fn ozma_select_composition(&mut self, selection: std::ops::Range<usize>) {
        use crate::workbench::input_box_view::utf16_to_chars;
        let Some(view) = self.ozma.as_mut().filter(|v| v.text_edit.as_ref().is_some_and(|e| e.note.is_some())) else {
            return;
        };
        let Some(mark) = view.input.view.marked.as_ref() else { return };
        // GPUI supplies UTF-16 offsets relative to the marked run, including for non-BMP text.
        let input = &mut view.input.input;
        let position = |offset: usize| utf16_to_chars(&input.value, mark.start + offset.min(mark.len()));
        input.selection = (position(selection.start), position(selection.end));
        view.input.view.reveal_caret();
    }

    pub(in crate::workbench) fn ozma_compose_note(&mut self, continuing: bool) {
        if let Some(note) = self.ozma.as_mut().and_then(|v| v.text_edit.as_mut()?.note.as_mut()) {
            note.editor.compose(continuing);
        }
    }

    pub(in crate::workbench) fn ozma_paste_note(&mut self, text: &str, item: Option<&ClipboardItem>, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut().filter(|v| v.input.view.marked.is_none()) else {
            return false;
        };
        let Some(note) = view.text_edit.as_mut().and_then(|edit| edit.note.as_mut()) else {
            return false;
        };
        if text.is_empty()
            && let Some([gpui::ClipboardEntry::Image(image)]) = item.map(ClipboardItem::entries)
        {
            self.paste_ozma_picture(image, cx);
        } else if note.visual()
            && let Some(doc) = item.and_then(|item| item.metadata()).and_then(|m| clipboard_document(text, m))
        {
            note.editor.paste(&mut view.input.input, &doc);
            view.input.view.reveal_caret();
            cx.notify();
        } else if !text.is_empty() {
            let text = crate::workbench::find_widget::textarea_value(text);
            self.edit_ozma_input(|i| i.insert_separate(None, &text), cx);
        }
        true
    }
}

fn valid_address(raw: &str, image: bool) -> bool {
    if image && raw.starts_with("data:image/") {
        return super::pictures::embedded_source(raw);
    }
    !raw.chars().any(char::is_control)
        && url::Url::parse(raw).is_ok_and(|u| {
            (matches!(u.scheme(), "http" | "https") && u.username().is_empty() && u.password().is_none()) || (!image && u.scheme() == "mailto" && !u.path().is_empty())
        })
}

fn clipboard_document(text: &str, metadata: &str) -> Option<Document> {
    if metadata.len() > super::pictures::MAX_SOURCE + 65536 || text.is_empty() {
        return None;
    }
    let metadata: serde_json::Value = serde_json::from_str(metadata).ok()?;
    let doc = Document::parse(metadata.get("isle.note.markdown")?.as_str()?);
    (doc.text() == text
        && doc
            .lines
            .iter()
            .flat_map(|line| &line.runs)
            .all(|run| run.marks.link.as_ref().is_none_or(|link| valid_address(&link.url, link.image))))
    .then_some(doc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_formatting_has_to_match_the_pasted_text_and_only_use_public_link_schemes() {
        let parse = |md: &str| clipboard_document("Plan", &serde_json::json!({"isle.note.markdown": md}).to_string());
        assert!(parse("**Plan**").is_some());
        assert!(parse("[Plan](https://example.org/plan)").is_some());
        assert!(parse("[Plan](command:run)").is_none());
        assert!(parse("[Plan](file:///example)").is_none());
        assert!(parse("**Other**").is_none());
    }
}
