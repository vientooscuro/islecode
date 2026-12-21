//! Apply the preview's text budget to visible Markdown, never to a partial data URL.
//! The original field value stays available for editing and transactions.
use super::{
    Workbench, model,
    pictures::{self, Pictures},
};
use crate::{markdown::Block, workbench::input_box_view::InputPictures};
use gpui::{Context, Div, FontWeight, canvas, div, prelude::*, px};
use pulldown_cmark::{Alignment, Event, Options, Parser, Tag, TagEnd};
use std::{rc::Rc, sync::Arc};

#[derive(Default)]
pub(super) struct Preview {
    pub blocks: Vec<Block>,
    inserts: Vec<(usize, Insert)>,
}

enum Insert {
    Picture(Arc<str>),
    Task(bool, Vec<Block>),
    Table { alignment: Vec<Alignment>, rows: Vec<Vec<Vec<Block>>> },
}

impl Preview {
    pub fn plain(blocks: Vec<Block>) -> Self {
        Self { blocks, inserts: vec![] }
    }

    fn append(&mut self, text: &str) {
        // The shared hover renderer has neither task markers nor table cells.
        // Parse just these GFM extensions, retaining its inline styles and links.
        let mut start = 0;
        if text.contains('|') || text.contains('[') {
            let mut events = Parser::new_ext(text, Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS).into_offset_iter();
            while let Some((event, range)) = events.next() {
                match event {
                    Event::Start(Tag::Table(alignment)) => {
                        let mut rows = Vec::new();
                        let mut count = 0;
                        for (event, cell) in events.by_ref() {
                            match event {
                                Event::Start(Tag::TableHead | Tag::TableRow) => rows.push(Vec::new()),
                                Event::Start(Tag::TableCell) => {
                                    count += 1;
                                    if count <= 512
                                        && let Some(row) = rows.last_mut()
                                    {
                                        row.push(model::markdown(text[cell].trim()));
                                    }
                                }
                                Event::End(TagEnd::Table) => break,
                                _ => {}
                            }
                        }
                        if count <= 512 && range.start >= start {
                            self.blocks.extend(model::markdown(&text[start..range.start]));
                            self.inserts.push((self.blocks.len(), Insert::Table { alignment, rows }));
                            start = range.end;
                        }
                    }
                    Event::TaskListMarker(checked) if range.start >= start => {
                        let line = text[..range.start].rfind('\n').map_or(0, |i| i + 1);
                        if line < start {
                            continue;
                        }
                        self.blocks.extend(model::markdown(&text[start..line]));
                        let end = text[range.end..].find('\n').map_or(text.len(), |i| range.end + i);
                        let label = model::markdown(text[range.end..end].trim());
                        self.inserts.push((self.blocks.len(), Insert::Task(checked, label)));
                        start = end;
                    }
                    _ => {}
                }
            }
        }
        self.blocks.extend(model::markdown(&text[start..]));
    }

    pub fn note(text: &str) -> (Self, Option<String>) {
        if !text.contains("data:image/") {
            let mut preview = Self::default();
            preview.append(&model::preview(text));
            return (preview, None);
        }
        let mut display = String::new();
        let mut end = 0;
        let mut images = Vec::new();
        for (event, range) in Parser::new(text).into_offset_iter() {
            let Event::Start(Tag::Image { dest_url, .. }) = event else { continue };
            if range.start < end || !dest_url.starts_with("data:image/") {
                continue;
            }
            display.push_str(&text[end..range.start]);
            let caption = text[range.clone()]
                .strip_prefix("![")
                .and_then(|s| s.split_once("]("))
                .map(|(caption, _)| caption)
                .filter(|s| !s.is_empty())
                .unwrap_or("Image");
            display.push_str(caption);
            if display.len() <= 16384 && pictures::embedded_source(&dest_url) {
                images.push((display.len(), Arc::from(dest_url.as_ref())));
            }
            end = range.end;
        }
        if end == 0 {
            let mut preview = Self::default();
            preview.append(&model::preview(text));
            return (preview, None);
        }
        display.push_str(&text[end..]);
        let visible = model::preview(&display);
        let mut preview = Self::default();
        let mut start = 0;
        for (offset, source) in images {
            if offset > visible.len() || !visible.is_char_boundary(offset) {
                break;
            }
            preview.append(&visible[start..offset]);
            preview.inserts.push((preview.blocks.len(), Insert::Picture(source)));
            start = offset;
        }
        preview.append(&visible[start..]);
        (preview, Some(display))
    }
}

impl Workbench {
    pub(super) fn ozma_preview(&self, id: &str, preview: &Preview, pictures: &Rc<Pictures>, links_enabled: bool, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let style = p.markdown_style(links_enabled);
        if preview.inserts.is_empty() {
            return self.markdown_blocks(id, &preview.blocks, style, "plaintext", cx);
        }
        let mut body = div().w_full().min_w_0().flex().flex_col().gap(px(4.));
        let mut from = 0;
        for (index, (offset, item)) in preview.inserts.iter().enumerate() {
            if from < *offset {
                body = body.child(self.markdown_blocks(&format!("{id}-block-{index}"), &preview.blocks[from..*offset], style, "plaintext", cx));
            }
            let key = format!("{id}-insert-{index}");
            match item {
                Insert::Picture(source) => {
                    let (cache, source) = (pictures.clone(), source.clone());
                    let picture = canvas(
                        |_, _, _| (),
                        move |rect, _, window, cx| {
                            cache.paint(std::slice::from_ref(&source), rect, window, cx);
                        },
                    )
                    .w_full()
                    .h(px(130.))
                    .flex_none();
                    body = body.child(picture);
                }
                Insert::Task(done, blocks) => {
                    let marker = if *done { "pass-filled" } else { "circle-large" };
                    let color = if *done { p.muted } else { p.text };
                    let label = self
                        .markdown_blocks(&key, blocks, crate::workbench::markdown_view::MarkdownStyle { foreground: color, ..style }, "plaintext", cx)
                        .flex_1()
                        .min_w_0()
                        .when(*done, |d| d.line_through());
                    body = body.child(
                        div()
                            .w_full()
                            .flex()
                            .items_start()
                            .gap(px(7.))
                            .child(div().pt(px(4.)).child(self.icon(marker, 16., 14., p.link)))
                            .child(label),
                    );
                }
                Insert::Table { alignment, rows } => {
                    let mut table = div().w_full().flex().flex_col().rounded(px(5.)).overflow_hidden().border_1().border_color(p.border);
                    for (r, cells) in rows.iter().enumerate() {
                        let mut row = div()
                            .flex()
                            .w_full()
                            .items_stretch()
                            .when(r == 0, |d| d.bg(p.header).font_weight(FontWeight::SEMIBOLD))
                            .when(r > 0, |d| d.border_t_1().border_color(p.border));
                        for (c, blocks) in cells.iter().enumerate() {
                            let label = self.markdown_blocks(&format!("{key}-{r}-{c}"), blocks, style, "plaintext", cx);
                            let cell = div()
                                .flex_1()
                                .min_w_0()
                                .px(px(8.))
                                .py(px(3.))
                                .when(c > 0, |d| d.border_l_1().border_color(p.border))
                                .when(alignment.get(c) == Some(&Alignment::Right), |d| d.text_right())
                                .when(alignment.get(c) == Some(&Alignment::Center), |d| d.text_center());
                            row = row.child(cell.child(label));
                        }
                        table = table.child(row);
                    }
                    body = body.child(table);
                }
            }
            from = *offset;
        }
        if from < preview.blocks.len() {
            body = body.child(self.markdown_blocks(id, &preview.blocks[from..], style, "plaintext", cx));
        }
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_cells_and_tasks_use_the_same_text_as_the_visual_document() {
        let (preview, _) = Preview::note("## Plan\n\n- [x] Code\n- [ ] Test\n\n| Stage | Hours |\n| --- | ---: |\n| **Review** | 1 |\n\nNext");
        let [(1, Insert::Task(true, _)), (1, Insert::Task(false, _)), (1, Insert::Table { rows, alignment })] = preview.inserts.as_slice() else {
            panic!("expected two tasks followed by a table")
        };
        assert_eq!(alignment[1], Alignment::Right);
        assert_eq!(rows.len(), 2);
        assert!(matches!(rows[1][0].first(),Some(Block::Paragraph(p)) if p.text=="Review" && p.spans[0].bold));
        assert!(matches!(preview.blocks.last(),Some(Block::Paragraph(p)) if p.text=="Next"));
    }

    #[test]
    fn a_large_image_does_not_consume_the_text_preview_or_replace_the_field_value() {
        let note = format!("Before\n\n![Photo](data:image/png;base64,{})\n\nAfter", "a".repeat(18000));
        let (preview, label) = Preview::note(&note);
        assert_eq!(label.as_deref(), Some("Before\n\nPhoto\n\nAfter"));
        assert_eq!(preview.inserts.len(), 1);
        assert!(matches!(preview.blocks.last(),Some(Block::Paragraph(p)) if p.text=="After"));
        let mut page = model::records::tests::writable();
        page["result"]["columnAttributes"][0] = serde_json::json!({"text_type":"wysiwyg"});
        let mut data = model::Model::parse(&page).unwrap();
        data.insert(&serde_json::json!({}), vec![(0, serde_json::Value::String(note.clone()))]).unwrap();
        assert_eq!(data.rows[0][0].display, "Before\n\nPhoto\n\nAfter");
        assert_eq!(data.input(0, 0), note);
        assert_eq!(data.operations()[0]["fields"]["title"], note);
        let (literal, plain) = Preview::note("`![Photo](data:image/png;base64,aaa)`");
        assert!(literal.inserts.is_empty() && plain.is_none());
    }
}
