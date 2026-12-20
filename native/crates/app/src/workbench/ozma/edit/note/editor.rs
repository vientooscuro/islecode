//! One edit history for source, formatted text, and format-only commands. The input
//! always exposes exactly the text displayed to the user, including to the platform IME.
use super::document::{BlockEdit, Document, Kind, Link, Mark, Marks};
use crate::input_box::{InputBox, InputChange};
use std::{ops::Range, rc::Rc};

#[path = "model_commands.rs"]
mod model_commands;

#[derive(Clone, Copy)]
pub(super) enum Structure {
    CodeBlock,
    Rule,
    Clear,
    RowAbove,
    RowBelow,
    ColumnBefore,
    ColumnAfter,
    DeleteRow,
    DeleteColumn,
    DeleteTable,
}

#[derive(Clone)]
enum Value {
    Markdown(Rc<str>),
    Rich(Rc<Document>),
}

impl Value {
    fn markdown(&self) -> &str {
        match self {
            Self::Markdown(raw) => raw,
            Self::Rich(doc) => doc.markdown(),
        }
    }

    fn source_len(&self) -> usize {
        match self {
            Self::Markdown(raw) => raw.len(),
            Self::Rich(doc) => doc.source_len,
        }
    }

    fn document(&mut self) -> &mut Document {
        if let Self::Markdown(raw) = self {
            *self = Self::Rich(Rc::new(Document::parse(raw)));
        }
        let Self::Rich(doc) = self else { unreachable!() };
        Rc::make_mut(doc)
    }
}

struct Step {
    value: Value,
    selection: (usize, usize),
    visual: bool,
    pending: Option<Marks>,
}

pub(super) struct Editor {
    value: Value,
    dirty: std::cell::Cell<Option<bool>>,
    pub visual: bool,
    pending: Option<Marks>,
    undo: Vec<Step>,
    redo: Vec<Step>,
    /// Some(false) starts a composition, Some(true) replaces the preceding candidate.
    composing: Option<bool>,
}

impl Editor {
    pub fn new(input: &mut InputBox, visual: bool) -> Self {
        let mut editor = Self {
            value: Value::Markdown(Rc::from(input.value.as_str())),
            visual: false,
            dirty: std::cell::Cell::new(Some(false)),
            pending: None,
            undo: Vec::new(),
            redo: Vec::new(),
            composing: None,
        };
        if visual {
            editor.switch(input, true);
        }
        editor
    }

    pub fn markdown(&self) -> &str {
        self.value.markdown()
    }

    pub fn differs_from_initial(&self, initial: &str) -> bool {
        if let Some(dirty) = self.dirty.get() {
            return dirty;
        }
        let changed = match &self.value {
            Value::Rich(doc) => !doc.matches_source(initial),
            Value::Markdown(raw) => raw.as_ref() != initial,
        };
        self.dirty.set(Some(changed));
        changed
    }

    pub fn document(&self) -> Option<&Document> {
        match &self.value {
            Value::Rich(doc) if self.visual => Some(doc),
            _ => None,
        }
    }

    pub fn shared_document(&self) -> Option<Rc<Document>> {
        match &self.value {
            Value::Rich(doc) if self.visual => Some(doc.clone()),
            _ => None,
        }
    }

    /// An asynchronous paste is valid only for the original value, editor mode and selection.
    pub fn paste_target(&self, input: &InputBox) -> impl FnOnce(&Self, &InputBox) -> bool + use<> {
        let snapshot = self.snapshot(input);
        move |editor, input| {
            snapshot.visual == editor.visual
                && snapshot.selection == input.selection
                && match (&snapshot.value, &editor.value) {
                    (Value::Markdown(old), Value::Markdown(now)) => Rc::ptr_eq(old, now),
                    (Value::Rich(old), Value::Rich(now)) => Rc::ptr_eq(old, now),
                    _ => false,
                }
        }
    }

    fn snapshot(&self, input: &InputBox) -> Step {
        Step {
            value: self.value.clone(),
            selection: input.selection,
            visual: self.visual,
            pending: self.pending.clone(),
        }
    }

    fn record(&mut self, step: Step, coalesced: bool) {
        self.dirty.set(None);
        if !coalesced || self.undo.is_empty() {
            self.undo.push(step);
            // A single source transition may retain an entire embedded image.
            let mut bytes = 0;
            let keep = self
                .undo
                .iter()
                .rev()
                .take(256)
                .take_while(|step| {
                    bytes += step.value.source_len();
                    bytes <= 24 * 1024 * 1024
                })
                .count()
                .max(1);
            self.undo.drain(..self.undo.len() - keep);
        }
        self.redo.clear();
    }

    fn checkpoint(&mut self, input: &mut InputBox) {
        input.finish_typing();
        self.record(self.snapshot(input), false);
        self.pending = None;
    }

    pub fn switch(&mut self, input: &mut InputBox, visual: bool) {
        if self.visual == visual {
            return;
        }
        let doc = self.value.document();
        input.selection = doc.project(input.selection, visual);
        input.value = if visual { doc.text() } else { doc.markdown().to_owned() };
        input.finish_typing();
        self.visual = visual;
        self.pending = None;
    }

    pub fn undo(&mut self, input: &mut InputBox, redo: bool) {
        let current = self.snapshot(input);
        let (from, to) = if redo { (&mut self.redo, &mut self.undo) } else { (&mut self.undo, &mut self.redo) };
        let Some(step) = from.pop() else { return };
        to.push(current);
        self.dirty.set(None);
        self.value = step.value;
        self.pending = step.pending;
        input.selection = step.selection;
        if self.visual != step.visual {
            self.visual = step.visual;
            self.switch(input, !step.visual);
        } else if let Some(doc) = self.document() {
            input.value = doc.text();
        } else {
            input.value = self.markdown().to_owned();
        }
        input.finish_typing();
    }

    pub fn marks(&self, range: &Range<usize>) -> Marks {
        self.pending.clone().or_else(|| self.document().map(|doc| doc.marks(range))).unwrap_or_default()
    }

    pub fn compose(&mut self, continuing: bool) {
        self.composing = Some(continuing);
    }

    pub fn edit(&mut self, input: &mut InputBox, edit: impl FnOnce(&mut InputBox)) -> bool {
        let before = self.snapshot(input);
        let composition = self.composing.take();
        match input.edit_external(edit) {
            Some(InputChange::Undo { redo }) => self.undo(input, redo),
            Some(InputChange::Replace { removed, inserted, coalesced }) => {
                if removed.is_empty() && inserted == 0 {
                    return false;
                }
                if composition.is_some() {
                    input.finish_typing();
                }
                if self.visual {
                    let text = input.value.chars().skip(removed.start).take(inserted).collect::<String>();
                    let mut marks = self.marks(&removed);
                    if text == "\n" {
                        self.pending = None;
                        input.finish_typing();
                    } else if text.starts_with(char::is_whitespace)
                        && let Some(doc) = self.document()
                        && doc.link_range(removed.start).end == removed.start
                    {
                        marks.link = None;
                    }
                    let doc = self.value.document();
                    let text = if let Some((value, caret)) = doc.table_insertion(&removed, &text) {
                        input.edit_external(|i| i.insert_separate(Some(removed.start..removed.start + inserted), &value));
                        input.select(caret, caret);
                        value
                    } else {
                        text
                    };
                    if !doc.replace(removed, &text, marks, None) {
                        input.value = doc.text();
                        input.selection = before.selection;
                        input.finish_typing();
                        self.pending = before.pending;
                        return false;
                    }
                } else {
                    self.value = Value::Markdown(Rc::from(input.value.as_str()));
                }
                self.record(before, composition.unwrap_or(coalesced));
            }
            None => {
                if before.selection != input.selection {
                    self.pending = None;
                }
                return false;
            }
        }
        true
    }

    pub fn toggle(&mut self, input: &mut InputBox, mark: Mark) {
        let range = input.selected_range();
        let mut marks = self.marks(&range);
        let enabled = !marks.has(mark);
        if range.is_empty() {
            marks.set(mark, enabled);
            self.pending = Some(marks);
            input.finish_typing();
        } else {
            self.checkpoint(input);
            self.value.document().format(range, |m| m.set(mark, enabled));
        }
    }

    pub fn structure(&mut self, input: &mut InputBox, command: Structure) -> bool {
        let Some(doc) = self.document() else { return false };
        let Some((next, selection)) = model_commands::apply(doc, input, command) else {
            if matches!(command, Structure::Clear) && self.pending.as_ref().is_some_and(|m| m != &Marks::default()) {
                self.pending = Some(Marks::default());
                input.finish_typing();
                return true;
            }
            return false;
        };
        self.checkpoint(input);
        input.value = next.text();
        input.selection = selection;
        self.value = Value::Rich(Rc::new(next));
        true
    }

    pub fn block(&mut self, input: &mut InputBox, edit: BlockEdit) {
        self.checkpoint(input);
        let doc = self.value.document();
        doc.block(doc.selected_lines(&input.selected_range()), edit);
    }

    pub fn check_task(&mut self, input: &mut InputBox, index: usize) -> bool {
        let Some(doc) = self.document() else { return false };
        let row = doc.position(index).0;
        if !matches!(doc.lines[row].block.kind, Kind::Task(_)) {
            return false;
        }
        self.checkpoint(input);
        self.value.document().block(row..row + 1, BlockEdit::Check);
        true
    }

    pub fn link(&self, input: &InputBox) -> (Range<usize>, Option<Rc<Link>>) {
        let mut range = input.selected_range();
        if range.is_empty()
            && let Some(doc) = self.document()
        {
            range = doc.link_range(range.start);
        }
        let link = self.marks(&range).link;
        (range, link)
    }

    pub fn insert_image(&mut self, input: &mut InputBox, url: String) -> bool {
        let range = input.selected_range();
        let Some(doc) = self.document() else { return false };
        if matches!(doc.lines[doc.position(range.start).0].block.kind, Kind::Code) {
            return false;
        }
        let image = Link {
            url: url.into(),
            title: String::new(),
            image: true,
        };
        let marks = Marks {
            link: Some(Rc::new(image)),
            ..Marks::default()
        };
        if !self.insert(input, range, "Image", marks, None) {
            return false;
        }
        self.pending = Some(Marks::default());
        true
    }

    pub fn set_link(&mut self, input: &mut InputBox, range: Range<usize>, caption: &str, link: Option<Rc<Link>>) {
        if input.value.chars().skip(range.start).take(range.len()).eq(caption.chars()) {
            self.checkpoint(input);
            self.value.document().format(range, |marks| marks.link.clone_from(&link));
        } else {
            let marks = Marks { link, ..self.marks(&range) };
            self.insert(input, range, caption, marks, None);
        }
    }

    fn insert(&mut self, input: &mut InputBox, range: Range<usize>, text: &str, marks: Marks, paste: Option<&Document>) -> bool {
        let before = self.snapshot(input);
        let doc = self.value.document();
        let adjusted = doc.table_insertion(&range, text);
        let value = adjusted.as_ref().map_or(text, |(s, _)| s.as_str());
        if !doc.replace(range.clone(), value, marks, paste) {
            return false;
        }
        self.record(before, false);
        self.pending = None;
        input.edit_external(|i| i.insert_separate(Some(range), value));
        if let Some((_, caret)) = adjusted {
            input.select(caret, caret);
        }
        true
    }

    pub fn paste(&mut self, input: &mut InputBox, doc: &Document) -> bool {
        let range = input.selected_range();
        let Some(target) = self.document() else { return false };
        let (first, start) = target.position(range.start);
        let (last, end) = target.position(range.end);
        let structural = |kind| matches!(kind, Kind::Code | Kind::Table { .. });
        let prefix = start > 0 && !structural(target.lines[first].block.kind) && structural(doc.lines[0].block.kind);
        let suffix = end < target.lines[last].len && !structural(target.lines[last].block.kind) && structural(doc.lines.last().unwrap().block.kind);
        // A fence or table always starts and ends on a line of its own.
        let padded = (prefix || suffix).then(|| Document::parse(&format!("{}{}{}", if prefix { "\n" } else { "" }, doc.markdown(), if suffix { "\n" } else { "" })));
        let doc = padded.as_ref().unwrap_or(doc);
        self.insert(input, range, &doc.text(), Marks::default(), Some(doc))
    }

    pub fn insert_table(&mut self, input: &mut InputBox) {
        let range = input.selected_range();
        let doc = self.value.document();
        let (row, end) = doc.position(range.end);
        let start_break = if doc.position(range.start).1 > 0 { "\n" } else { "" };
        let end_break = if end < doc.lines[row].len { "\n" } else { "" };
        let table = Document::parse(&format!("{start_break}| Column 1 | Column 2 |\n| --- | --- |\n|  |  |{end_break}"));
        if !self.paste(input, &table) {
            return;
        }
        let start = range.start + start_break.len();
        input.select(start, start + "Column 1".len());
    }
}
