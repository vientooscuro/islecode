//! OzmaCRM MarkdownEditor.vue::mountEditor and FormControl.vue use one Markdown value
//! for both modes. The native field edits a marked document or its original source.
mod clipboard;
mod commands;
mod document;
mod editor;
mod markdown;
#[cfg(test)]
mod model_tests;
mod paint;
mod source;

use super::super::{pictures, preview::Preview};
use super::{View, Workbench};
use crate::input_box::InputBox;
use commands::Command;
use document::{BlockEdit, Kind, Mark};
use editor::{Editor, Structure};
use gpui::{AnyElement, Context, Window, div, prelude::*, px};
use std::rc::Rc;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Panel {
    Headings,
    Table,
}

pub(super) struct Note {
    editor: Editor,
    pictures: Rc<pictures::Pictures>,
    session: Rc<()>,
    preview: bool,
    panel: Option<Panel>,
    preview_body: Preview,
}

impl Note {
    pub(super) fn new(input: &mut InputBox, visual: bool) -> Self {
        Self {
            editor: Editor::new(input, visual),
            pictures: Rc::default(),
            session: Rc::new(()),
            preview: false,
            panel: None,
            preview_body: Preview::default(),
        }
    }

    pub(super) fn markdown(&self) -> &str {
        self.editor.markdown()
    }

    pub(super) fn differs_from_initial(&self, initial: &str) -> bool {
        self.editor.differs_from_initial(initial)
    }

    pub(super) fn visual(&self) -> bool {
        self.editor.visual
    }

    pub(super) fn accessory_height(&self) -> f32 {
        if self.panel.is_some() { 38. } else { 0. }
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
        self.preview_body = Preview::note(self.editor.markdown()).0;
    }
}

impl Workbench {
    pub(super) fn ozma_note_editor(&self, view: &View, note: &Note, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let visual = note.visual();
        let selection = view.input.input.selected_range();
        let marks = note.editor.marks(&selection);
        let block = note.editor.document().map(|doc| doc.lines[doc.position(selection.start).0].block).unwrap_or_default();
        let in_table = matches!(block.kind, Kind::Table { .. });
        let mut tools = div()
            .id("ozma-formatting")
            .role(gpui::Role::Toolbar)
            .aria_label("Text Formatting")
            .flex()
            .flex_1()
            .items_center()
            .min_w_0()
            .gap(px(2.))
            .when(view.inline_note(), |d| d.flex_wrap())
            .when(!view.inline_note(), |d| d.overflow_x_scroll());
        let heading = match block.kind {
            Kind::Heading(level) => format!("Heading {level}"),
            _ => "Text".to_owned(),
        };
        if !in_table && block.kind != Kind::Code {
            tools = tools.child(
                self.ozma_button_control("ozma-headings", heading, false, cx, |wb, w, cx| wb.ozma_format_note(Command::Panel(Panel::Headings), w, cx))
                    .child(self.icon("chevron-down", 14., 12., p.muted))
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .when(note.panel == Some(Panel::Headings), |d| d.bg(p.selected))
                    .tooltip(self.title_tooltip("Paragraph Style".to_owned())),
            );
        }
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
            (
                "table",
                if in_table { "Edit Table" } else { "Insert Table" },
                if in_table { Command::Panel(Panel::Table) } else { Command::Table },
            ),
            ("horizontal-rule", "Horizontal Rule", Command::Structure(Structure::Rule)),
            ("file-code", "Code Block", Command::Structure(Structure::CodeBlock)),
            ("clear-all", "Clear Formatting", Command::Structure(Structure::Clear)),
        ] {
            if !visual && matches!(command, Command::Structure(Structure::Clear))
                || in_table && matches!(command, Command::Block(_) | Command::Structure(Structure::Rule | Structure::CodeBlock))
                || block.kind == Kind::Code && !matches!(command, Command::Structure(Structure::CodeBlock | Structure::Clear))
            {
                continue;
            }
            let active = match command {
                Command::Inline(mark) => marks.has(mark),
                Command::Link(image) => marks.link.as_ref().is_some_and(|link| link.image == image),
                Command::Block(BlockEdit::Quote) => block.quote > 0,
                Command::Block(BlockEdit::Set(Kind::Task(_))) => matches!(block.kind, Kind::Task(_)),
                Command::Block(BlockEdit::Set(Kind::Number(_))) => matches!(block.kind, Kind::Number(_)),
                Command::Block(BlockEdit::Set(kind)) => block.kind == kind,
                Command::Structure(Structure::CodeBlock) => block.kind == Kind::Code,
                Command::Panel(panel) => note.panel == Some(panel) || (panel == Panel::Table && in_table),
                _ => false,
            };
            if matches!(icon, "bold" | "link" | "quote" | "table") {
                tools = tools.child(div().flex_none().mx(px(3.)).h(px(16.)).w(px(1.)).bg(p.border));
            }
            tools = tools.child(
                self.ozma_icon_button(format!("ozma-format-{icon}"), icon, label, cx, move |wb, w, cx| wb.ozma_format_note(command, w, cx))
                    .when(active, |d| d.bg(p.selected))
                    .tooltip(self.title_tooltip(command.tooltip(label))),
            );
        }
        tools = tools.child(div().flex_none().mx(px(3.)).h(px(16.)).w(px(1.)).bg(p.border));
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
            .child(tools.when(narrow, |d| d.flex_none().min_h(px(32.)).w_full()))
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
                    .child(self.ozma_preview("ozma-note", &note.preview_body, &note.pictures, cx)),
            );
        }
        let mut field = div().flex().w_full().min_w_0().flex_col().gap(px(6.)).child(bar);
        if let Some(panel) = note.panel {
            let mut controls = div()
                .id("ozma-note-commands")
                .role(gpui::Role::Toolbar)
                .flex()
                .items_center()
                .w_full()
                .min_w_0()
                .px(px(4.))
                .gap(px(3.))
                .bg(p.header)
                .rounded(px(6.))
                .min_h(px(32.))
                .when(view.inline_note(), |d| d.flex_wrap())
                .when(!view.inline_note(), |d| d.overflow_x_scroll());
            match panel {
                Panel::Headings => {
                    if visual {
                        controls = controls.child(self.ozma_button("ozma-format-paragraph", "Paragraph", block.kind == Kind::Paragraph, cx, |wb, w, cx| {
                            wb.ozma_format_note(Command::Block(BlockEdit::Clear), w, cx)
                        }));
                    }
                    for level in 1..=6 {
                        controls = controls.child(
                            self.ozma_button_control(
                                format!("ozma-format-heading-{level}"),
                                format!("H{level}"),
                                block.kind == Kind::Heading(level),
                                cx,
                                move |wb, w, cx| {
                                    wb.ozma_format_note(Command::Block(BlockEdit::Set(Kind::Heading(level))), w, cx);
                                },
                            )
                            .tooltip(self.title_tooltip(format!("Heading {level}"))),
                        );
                    }
                }
                Panel::Table => {
                    for (id, label, op) in [
                        ("row-above", "Row Above", Structure::RowAbove),
                        ("row-below", "Row Below", Structure::RowBelow),
                        ("column-before", "Column Left", Structure::ColumnBefore),
                        ("column-after", "Column Right", Structure::ColumnAfter),
                        ("delete-row", "Delete Row", Structure::DeleteRow),
                        ("delete-column", "Delete Column", Structure::DeleteColumn),
                        ("delete-table", "Delete Table", Structure::DeleteTable),
                    ] {
                        controls = controls.child(
                            self.ozma_button_control(format!("ozma-note-{id}"), label, false, cx, move |wb, w, cx| {
                                wb.ozma_format_note(Command::Structure(op), w, cx)
                            })
                            .when(id == "delete-table", |d| d.text_color(self.color("errorForeground"))),
                        );
                    }
                }
            }
            field = field.child(
                controls.child(
                    self.ozma_icon_button("ozma-hide-format", "close", "Close Formatting Options", cx, move |wb, w, cx| {
                        wb.ozma_format_note(Command::Panel(panel), w, cx)
                    })
                    .ml_auto(),
                ),
            );
        }
        field.child(editor).into_any_element()
    }
}
