//! OzmaCRM MarkdownEditor.vue::mountEditor and FormControl.vue use one Markdown value
//! for both modes. The native field edits a marked document or its original source.
mod commands;
mod document;
mod editor;
mod markdown;
#[cfg(test)]
mod model_tests;
mod paint;
mod source;

use super::super::model;
use super::{View, Workbench};
use crate::{input_box::InputBox, markdown::Block};
use commands::Command;
use document::{BlockEdit, Kind, Mark};
use editor::Editor;
use gpui::{AnyElement, Context, Window, div, prelude::*, px};
use std::rc::Rc;

pub(super) struct Note {
    editor: Editor,
    session: Rc<()>,
    preview: bool,
    rendered: String,
    blocks: Vec<Block>,
}

impl Note {
    pub(super) fn new(input: &mut InputBox, visual: bool) -> Self {
        Self {
            editor: Editor::new(input, visual),
            session: Rc::new(()),
            preview: false,
            rendered: String::new(),
            blocks: Vec::new(),
        }
    }

    pub(super) fn markdown(&self) -> &str {
        self.editor.markdown()
    }

    pub(super) fn visual(&self) -> bool {
        self.editor.visual
    }

    pub(super) fn previewing(&self) -> bool {
        self.preview && !self.visual()
    }

    pub(super) fn edit(&mut self, input: &mut InputBox, edit: impl FnOnce(&mut InputBox)) -> bool {
        let changed = self.editor.edit(input, edit);
        if changed {
            self.refresh();
        }
        changed
    }

    fn refresh(&mut self) {
        if self.visual() || !self.preview {
            return;
        }
        let preview = model::preview(self.editor.markdown());
        if self.rendered != preview {
            self.blocks = model::markdown(&preview);
            self.rendered = preview.into_owned();
        }
    }
}

impl Workbench {
    pub(super) fn ozma_note_editor(&self, view: &View, note: &Note, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let visual = note.visual();
        let selection = view.input.input.selected_range();
        let marks = note.editor.marks(&selection);
        let block = note.editor.document().map(|doc| doc.lines[doc.position(selection.start).0].block).unwrap_or_default();
        let mut tools = div().id("ozma-formatting").flex().flex_1().items_center().min_w_0().overflow_x_scroll().gap(px(2.));
        for (icon, label, command) in [
            ("bold", "Bold", Command::Inline(Mark::Bold)),
            ("italic", "Italic", Command::Inline(Mark::Italic)),
            ("strikethrough", "Strikethrough", Command::Inline(Mark::Strike)),
            ("code", "Inline Code", Command::Inline(Mark::Code)),
            ("link", "Link", Command::Link(false)),
            ("file-media", "Image", Command::Link(true)),
            ("quote", "Quote", Command::Block(BlockEdit::Quote)),
            ("list-unordered", "Bullet List", Command::Block(BlockEdit::Set(Kind::Bullet))),
            ("list-ordered", "Numbered List", Command::Block(BlockEdit::Set(Kind::Number(1)))),
            ("tasklist", "Task List", Command::Block(BlockEdit::Set(Kind::Task(false)))),
            ("table", "Insert Table", Command::Table),
        ] {
            let active = match command {
                Command::Inline(mark) => marks.has(mark),
                Command::Link(image) => marks.link.as_ref().is_some_and(|link| link.image == image),
                Command::Block(BlockEdit::Quote) => block.quote > 0,
                Command::Block(BlockEdit::Set(Kind::Task(_))) => matches!(block.kind, Kind::Task(_)),
                Command::Block(BlockEdit::Set(Kind::Number(_))) => matches!(block.kind, Kind::Number(_)),
                Command::Block(BlockEdit::Set(kind)) => block.kind == kind,
                Command::Table => matches!(block.kind, Kind::Table { .. }),
                _ => false,
            };
            if matches!(icon, "link" | "quote") {
                tools = tools.child(div().flex_none().mx(px(3.)).h(px(16.)).w(px(1.)).bg(p.border));
            }
            tools = tools.child(
                self.ozma_icon_button(format!("ozma-format-{icon}"), icon, label, cx, move |wb, w, cx| wb.ozma_format_note(command, w, cx))
                    .when(active, |d| d.bg(p.selected))
                    .tooltip(self.title_tooltip(command.tooltip(label))),
            );
        }
        for level in 1..=3 {
            tools = tools.child(self.ozma_button(
                format!("ozma-format-heading-{level}"),
                format!("H{level}"),
                block.kind == Kind::Heading(level),
                cx,
                move |wb, w, cx| {
                    wb.ozma_format_note(Command::Block(BlockEdit::Set(Kind::Heading(level))), w, cx);
                },
            ));
        }
        for (redo, label, icon) in [(false, "Undo", "discard"), (true, "Redo", "redo")] {
            tools = tools.child(
                self.ozma_icon_button(format!("ozma-note-{}", label.to_ascii_lowercase()), icon, label, cx, move |wb, w, cx| {
                    wb.ozma_format_note(Command::Undo(redo), w, cx);
                })
                .tooltip(self.title_tooltip(label.to_owned())),
            );
        }
        let mut modes = div()
            .flex()
            .flex_none()
            .items_center()
            .rounded(px(7.))
            .p(px(2.))
            .bg(p.header)
            .child(self.ozma_button("ozma-note-visual", "WYSIWYG", visual, cx, |wb, w, cx| wb.ozma_note_mode(true, w, cx)))
            .child(self.ozma_button("ozma-note-markdown", "Markdown", !visual, cx, |wb, w, cx| wb.ozma_note_mode(false, w, cx)));
        if !visual {
            modes = modes.child(
                self.ozma_button("ozma-note-preview", if note.preview { "Hide Preview" } else { "Preview" }, false, cx, |wb, w, cx| {
                    if let Some(view) = &mut wb.ozma
                        && let Some(note) = view.text_edit.as_mut().and_then(|e| e.note.as_mut())
                    {
                        note.preview = !note.preview;
                        note.refresh();
                        view.remeasure_note();
                        w.focus(&view.input.focus, cx);
                        cx.notify();
                    }
                }),
            );
        }
        let narrow = window.viewport_size().width < px(800.) || view.inline_note();
        let bar = div()
            .flex()
            .min_w_0()
            .gap(px(6.))
            .when(narrow, |d| d.flex_col())
            .when(!narrow, |d| d.items_center())
            .child(tools.when(narrow, |d| d.flex_none().h(px(32.)).w_full()))
            .child(modes.when(narrow, |d| d.self_start()));
        let mut editor = div()
            .flex()
            .gap(px(8.))
            .min_w_0()
            .when(narrow, |d| d.flex_col())
            .child(div().min_w_0().when(!narrow, |d| d.flex_1()).child(self.ozma_input_field(view, window, cx)));
        if note.previewing() {
            editor = editor.child(
                div()
                    .id("ozma-live-preview")
                    .debug_selector(|| "ozma-live-preview".into())
                    .min_w_0()
                    .when(!narrow, |d| d.flex_1())
                    .h(px(if narrow {
                        if view.expanded_note() { view.note_height(window) } else { 154. }
                    } else {
                        view.note_height(window)
                    }))
                    .p(px(10.))
                    .rounded(px(8.))
                    .bg(p.surface)
                    .border_1()
                    .border_color(p.border)
                    .overflow_y_scroll()
                    .child(self.markdown_blocks("ozma-note", &note.blocks, p.markdown_style(), "plaintext", cx)),
            );
        }
        div().flex().w_full().min_w_0().flex_col().gap(px(6.)).child(bar).child(editor).into_any_element()
    }
}
