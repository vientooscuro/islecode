//! One edit history for source, formatted text, and format-only commands. The input
//! always exposes exactly the text displayed to the user, including to the platform IME.
use super::document::{BlockEdit, Document, Kind, Link, Mark, Marks};
use crate::input_box::{InputBox, InputChange};
use std::{ops::Range, rc::Rc};

#[derive(Clone)]
enum Value {
    Markdown(Rc<str>),
    Rich(Rc<Document>),
}

impl Value {
    fn markdown(&self) -> &str {
        match self {
            Self::Markdown(raw) => raw,
            Self::Rich(doc) => &doc.markdown,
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

    fn snapshot(&self, input: &InputBox) -> Step {
        Step {
            value: self.value.clone(),
            selection: input.selection,
            visual: self.visual,
            pending: self.pending.clone(),
        }
    }

    fn record(&mut self, step: Step, coalesced: bool) {
        if !coalesced || self.undo.is_empty() {
            self.undo.push(step);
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
        input.value = if visual { doc.text() } else { doc.markdown.clone() };
        input.finish_typing();
        self.visual = visual;
        self.pending = None;
    }

    pub fn undo(&mut self, input: &mut InputBox, redo: bool) {
        let current = self.snapshot(input);
        let (from, to) = if redo { (&mut self.redo, &mut self.undo) } else { (&mut self.undo, &mut self.redo) };
        let Some(step) = from.pop() else { return };
        to.push(current);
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
                self.record(before, composition.unwrap_or(coalesced));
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
                    doc.replace(removed, &text, marks, None);
                } else {
                    self.value = Value::Markdown(Rc::from(input.value.as_str()));
                }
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

    pub fn set_link(&mut self, input: &mut InputBox, range: Range<usize>, caption: &str, link: Option<Rc<Link>>) {
        self.checkpoint(input);
        let doc = self.value.document();
        let unchanged = input.value.chars().skip(range.start).take(range.len()).eq(caption.chars());
        if unchanged {
            doc.format(range, |marks| marks.link.clone_from(&link));
        } else {
            let marks = Marks { link, ..doc.marks(&range) };
            doc.replace(range.clone(), caption, marks, None);
            input.edit_external(|input| input.insert_separate(Some(range), caption));
        }
    }

    pub fn paste(&mut self, input: &mut InputBox, doc: &Document) {
        self.checkpoint(input);
        let text = doc.text();
        self.value.document().replace(input.selected_range(), &text, Marks::default(), Some(doc));
        input.edit_external(|input| input.insert_separate(None, &text));
    }

    pub fn insert_table(&mut self, input: &mut InputBox) {
        let range = input.selected_range();
        let doc = self.value.document();
        let (row, end) = doc.position(range.end);
        let start_break = if doc.position(range.start).1 > 0 { "\n" } else { "" };
        let end_break = if end < doc.lines[row].len { "\n" } else { "" };
        let table = Document::parse(&format!("{start_break}| Column 1 | Column 2 |\n| --- | --- |\n|  |  |{end_break}"));
        self.paste(input, &table);
        let start = range.start + start_break.len();
        input.select(start, start + "Column 1".len());
    }
}
