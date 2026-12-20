//! Delimiter commands for the separate Markdown source mode.
use crate::input_box::InputBox;

#[derive(Clone, Copy)]
pub(super) enum Format {
    Wrap(&'static str),
    Lines(&'static str),
    Link,
    Image,
    CodeBlock,
    Rule,
    Table,
}

impl Format {
    pub(super) fn apply(self, input: &mut InputBox) {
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
            Self::Rule => {
                let pos = range.end;
                input.insert_separate(Some(pos..pos), "\n\n***\n\n");
            }
            Self::CodeBlock => {
                let leading = start > 0 && input.value.chars().nth(start - 1) != Some('\n');
                let trailing = input.value.chars().nth(range.end).is_some_and(|c| c != '\n');
                let ticks = "`".repeat((selected.split(|c| c != '`').map(str::len).max().unwrap_or_default() + 1).max(3));
                let prefix = if leading { "\n" } else { "" };
                let suffix = if trailing { "\n" } else { "" };
                let source = format!("{prefix}{ticks}\n{selected}\n{ticks}{suffix}");
                let offset = start + prefix.len() + ticks.len() + 1;
                input.insert_separate(Some(range), &source);
                input.select(offset, offset + selected.chars().count());
            }
            Self::Table => input.insert_separate(None, "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |"),
            Self::Link | Self::Image => {
                let prefix = if matches!(self, Self::Image) { "!" } else { "" };
                input.insert_separate(None, &format!("{prefix}[{selected}](https://)"));
                let url = range.end + 3 + prefix.len();
                input.select(url, url + 8);
            }
        }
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
