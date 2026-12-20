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
        InputParagraph {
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
