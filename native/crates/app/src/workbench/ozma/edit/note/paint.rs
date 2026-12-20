//! Build the editable GPUI runs from the same immutable document the input mutates.
//! Caret movement and blinking reuse the input's shaped rows.
use super::{
    Note,
    document::{Document, Kind},
};
use crate::workbench::{
    input_box_view::{InputDocument, InputParagraph, RichInput},
    ozma::palette::Palette,
};
use gpui::{FontStyle, FontWeight, Pixels, StrikethroughStyle, TextRun, UnderlineStyle, px};

impl Note {
    pub(in crate::workbench::ozma::edit) fn styles(&self, palette: &Palette) -> Option<RichInput> {
        Some(RichInput {
            content: self.editor.shared_document()?,
            pictures: self.pictures.clone(),
            link: palette.link,
            muted: palette.muted,
            surface: palette.header,
            border: palette.border,
        })
    }
}

impl InputDocument for Document {
    fn paragraph(&self, row: usize, base: TextRun, size: Pixels, theme: &RichInput) -> InputParagraph {
        let line = &self.lines[row];
        let block = line.block;
        let marker = match block.kind {
            Kind::Bullet => Some("•".to_owned()),
            Kind::Task(done) => Some(if done { "☑" } else { "☐" }.to_owned()),
            Kind::Number(n) => Some(format!("{n}.")),
            _ => None,
        };
        let table = matches!(block.kind, Kind::Table { .. });
        let quote = block.quote > 0;
        let shaded = matches!(block.kind, Kind::Code | Kind::Table { header: true });
        let indent = f32::from(block.depth) * 16.
            + f32::from(block.quote.min(4)) * 12.
            + marker.as_ref().map_or(0., |label| (label.chars().count() as f32 * 9. + 6.).max(22.))
            + if table || shaded { 6. } else { 0. };
        let size = match block.kind {
            Kind::Heading(1) => px(21.),
            Kind::Heading(2) => px(19.),
            Kind::Heading(3) => px(17.),
            Kind::Heading(_) => px(15.),
            _ => size,
        };
        let runs = line
            .runs
            .iter()
            .map(|span| {
                let mut run = TextRun {
                    len: span.text.len(),
                    ..base.clone()
                };
                let marks = &span.marks;
                if marks.code || block.kind == Kind::Code {
                    run.font = gpui::font("Menlo");
                    run.background_color = Some(theme.surface.into());
                }
                if marks.bold || matches!(block.kind, Kind::Heading(_) | Kind::Table { header: true }) {
                    run.font.weight = FontWeight::BOLD;
                }
                if marks.italic || quote {
                    run.font.style = FontStyle::Italic;
                }
                if marks.strike || block.kind == Kind::Task(true) {
                    run.strikethrough = Some(StrikethroughStyle { thickness: px(1.), color: None });
                }
                if block.kind == Kind::Task(true) {
                    run.color = theme.muted.into();
                }
                if let Some(link) = &marks.link {
                    run.color = theme.link.into();
                    run.underline = Some(UnderlineStyle {
                        thickness: px(1.),
                        color: Some(run.color),
                        wavy: false,
                    });
                    if link.image {
                        run.background_color = Some(theme.surface.into());
                        run.font.style = FontStyle::Italic;
                    }
                }
                run
            })
            .collect();
        let mut images = Vec::new();
        for run in &line.runs {
            if let Some(link) = &run.marks.link
                && link.image
                && super::pictures::embedded_source(&link.url)
                && images.last().is_none_or(|last| !std::sync::Arc::ptr_eq(last, &link.url))
            {
                images.push(link.url.clone());
            }
        }
        InputParagraph {
            images,
            runs,
            size,
            marker,
            indent,
            quote,
            shaded,
            rule: block.kind == Kind::Rule,
            table,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_runs_cover_only_visible_utf8_and_leave_task_markers_outside_the_caret() {
        let doc = std::rc::Rc::new(Document::parse("# Заголовок\n\n**📐** _тест_ ~~x~~ `π` [Go](https://example.org)\n\n- [x] Done"));
        let theme = RichInput {
            content: doc.clone(),
            pictures: std::rc::Rc::new(super::super::pictures::Pictures::default()),
            link: gpui::rgb(0x0066cc),
            muted: gpui::rgb(0x666666),
            surface: gpui::rgb(0xf1f1f1),
            border: gpui::rgb(0xaaaaaa),
        };
        let paragraph = |row| doc.paragraph(row, TextRun::default(), px(14.), &theme);
        let heading = paragraph(0);
        assert!(heading.size > px(14.));
        assert_eq!(heading.runs[0].font.weight, FontWeight::BOLD);
        let body = paragraph(2);
        let text = "📐 тест x π Go";
        assert_eq!(body.runs.iter().map(|run| run.len).sum::<usize>(), text.len());
        let mut start = 0;
        for run in &body.runs {
            let content = &text[start..start + run.len];
            match content {
                "📐" => assert_eq!(run.font.weight, FontWeight::BOLD),
                "тест" => assert_eq!(run.font.style, FontStyle::Italic),
                "x" => assert!(run.strikethrough.is_some()),
                "π" => assert_eq!(run.font.family, gpui::font("Menlo").family),
                "Go" => assert!(run.underline.is_some()),
                " " => {}
                unexpected => panic!("unexpected visible run {unexpected:?}"),
            }
            start += run.len;
        }
        let task = paragraph(4);
        assert_eq!(task.marker.as_deref(), Some("☑"));
        assert!(task.indent > 0. && task.runs[0].strikethrough.is_some());
        assert_eq!(task.runs[0].len, "Done".len());
    }
}
