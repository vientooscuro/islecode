//! MarkdownEditor.vue persists Markdown for both editor modes. Use the same bounded, inert
//! preview as the saved field, without round-tripping the source through an HTML document.
use super::super::model;
use super::{View, Workbench};
use crate::{input_box::InputBox, markdown::Block};
use gpui::{AnyElement, Context, Keystroke, Window, div, prelude::*, px};

pub(super) struct Note {
    visible: bool,
    rendered: String,
    blocks: Vec<Block>,
}

impl Note {
    pub(super) fn new(value: &str, visible: bool) -> Self {
        let mut note = Self {
            visible,
            rendered: String::new(),
            blocks: vec![],
        };
        note.refresh(value);
        note
    }

    pub(super) fn refresh(&mut self, value: &str) {
        if !self.visible {
            return;
        }
        let preview = model::preview(value);
        if self.rendered != preview {
            self.blocks = model::markdown(&preview);
            self.rendered = preview.into_owned();
        }
    }
}

#[derive(Clone, Copy)]
enum Format {
    Wrap(&'static str),
    Lines(&'static str),
    Link,
}

impl Format {
    fn apply(self, input: &mut InputBox) {
        // InputBox selections count Unicode scalars, including in a reversed selection.
        let mut range = input.selected_range();
        let selected = input.selected_text();
        let start = range.start;
        match self {
            Self::Wrap(marker) => {
                let width = marker.len();
                let remove =
                    start >= width && input.value.chars().skip(start - width).take(width).eq(marker.chars()) && input.value.chars().skip(range.end).take(width).eq(marker.chars());
                let delta = if remove {
                    range.start -= width;
                    range.end += width;
                    input.insert_separate(Some(range), &selected);
                    start - width
                } else {
                    input.insert_separate(None, &format!("{marker}{selected}{marker}"));
                    start + width
                };
                input.select(delta, delta + selected.chars().count());
            }
            Self::Lines(prefix) => {
                let before = input.value.chars().take(start).collect::<String>();
                let line = before.rsplit('\n').next().unwrap_or("");
                range.start -= line.chars().count();
                let first = range.start;
                let value = format!("{line}{selected}");
                let remove = value.split('\n').all(|s| s.starts_with(prefix));
                let edited = value
                    .split('\n')
                    .map(|s| if remove { s[prefix.len()..].to_owned() } else { format!("{prefix}{s}") })
                    .collect::<Vec<_>>()
                    .join("\n");
                input.insert_separate(Some(range), &edited);
                if !selected.is_empty() {
                    input.select(first, first + edited.chars().count());
                }
            }
            Self::Link => {
                input.insert_separate(None, &format!("[{selected}](https://)"));
                let url = range.end + 3;
                input.select(url, url + 8);
            }
        }
    }
}

impl Workbench {
    fn ozma_format_note(&mut self, format: Format, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(view) = self
            .ozma
            .as_ref()
            .filter(|v| v.input.view.marked.is_none() && v.text_edit.as_ref().is_some_and(|e| e.note.is_some()))
        {
            window.focus(&view.input.focus, cx);
            self.edit_ozma_input(|input| format.apply(input), cx);
        }
    }

    pub(super) fn ozma_note_shortcut(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let shortcut = if cfg!(target_os = "macos") { key.modifiers.platform } else { key.modifiers.control };
        if !shortcut
            || key.modifiers.alt
            || key.modifiers.shift
            || !self
                .ozma
                .as_ref()
                .is_some_and(|v| v.input.focus.is_focused(window) && v.text_edit.as_ref().is_some_and(|e| e.note.is_some()))
        {
            return false;
        }
        let format = match key.key.as_str() {
            "b" => Format::Wrap("**"),
            "i" => Format::Wrap("_"),
            _ => return false,
        };
        self.ozma_format_note(format, window, cx);
        true
    }

    pub(super) fn ozma_note_editor(&self, view: &View, note: &Note, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut bar = div().id("ozma-formatting").flex().items_center().min_w_0().overflow_x_scroll().gap(px(4.));
        for (icon, label, format) in [
            ("bold", "Bold", Format::Wrap("**")),
            ("italic", "Italic", Format::Wrap("_")),
            ("strikethrough", "Strikethrough", Format::Wrap("~~")),
            ("code", "Inline Code", Format::Wrap("`")),
            ("link", "Link", Format::Link),
            ("quote", "Quote", Format::Lines("> ")),
            ("list-unordered", "Bullet List", Format::Lines("- ")),
            ("list-ordered", "Numbered List", Format::Lines("1. ")),
            ("tasklist", "Task List", Format::Lines("- [ ] ")),
        ] {
            bar = bar.child(self.ozma_icon_button(format!("ozma-format-{icon}"), icon, label, cx, move |wb, w, cx| wb.ozma_format_note(format, w, cx)));
        }
        bar = bar.child(div().flex_1()).child(
            self.ozma_button("ozma-note-preview", if note.visible { "Hide Preview" } else { "Preview" }, false, cx, |wb, w, cx| {
                if let Some(view) = &mut wb.ozma
                    && let Some(note) = view.text_edit.as_mut().and_then(|e| e.note.as_mut())
                {
                    note.visible = !note.visible;
                    note.refresh(&view.input.input.value);
                    w.focus(&view.input.focus, cx);
                    cx.notify();
                }
            }),
        );
        let narrow = window.viewport_size().width < px(800.);
        let mut editor = div()
            .flex()
            .gap(px(8.))
            .min_w_0()
            .when(narrow, |d| d.flex_col())
            .child(div().min_w_0().when(!narrow, |d| d.flex_1()).child(self.ozma_input_field(view, window, cx)));
        if note.visible {
            editor = editor.child(
                div()
                    .id("ozma-live-preview")
                    .debug_selector(|| "ozma-live-preview".into())
                    .min_w_0()
                    .when(!narrow, |d| d.flex_1())
                    .h(px(if narrow { 96. } else { 142. }))
                    .p(px(10.))
                    .rounded(px(8.))
                    .bg(p.surface)
                    .border_1()
                    .border_color(p.border)
                    .overflow_y_scroll()
                    .child(self.markdown_blocks("ozma-note", &note.blocks, p.markdown_style(), "plaintext", cx)),
            );
        }
        div().flex().flex_col().gap(px(4.)).child(bar).child(editor).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formatting_round_trips_unicode_selections_and_has_its_own_undo_step() {
        let mut field = InputBox::new("向 📌 Привет\nвсем".into());
        field.select(10, 4);
        Format::Wrap("**").apply(&mut field);
        assert_eq!(field.value, "向 📌 **Привет**\nвсем");
        assert_eq!(field.selected_text(), "Привет");
        Format::Wrap("**").apply(&mut field);
        assert_eq!(field.value, "向 📌 Привет\nвсем");
        field.select_all();
        Format::Lines("- ").apply(&mut field);
        assert_eq!(field.value, "- 向 📌 Привет\n- всем");
        field.undo(false);
        assert_eq!(field.value, "向 📌 Привет\nвсем");
        Format::Link.apply(&mut field);
        assert_eq!(field.selected_text(), "https://");
    }
}
