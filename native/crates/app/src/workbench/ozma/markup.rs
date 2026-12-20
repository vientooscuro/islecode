//! Keep a bounded native fallback and the source for explicit activation, including
//! script-only documents that do not produce any text for the preview.
use super::Model;
use crate::markdown::{Block, Inline, Span};
use quick_xml::{Reader, events::Event};
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) struct Markup {
    args: Value,
    cells: Vec<(usize, usize)>,
}

impl Markup {
    pub fn pending(model: &Model) -> Vec<Self> {
        let mut out: Vec<Self> = vec![];
        for (row, cells) in model.rows.iter().enumerate() {
            for (col, _) in cells.iter().enumerate() {
                if model.control(row, col) != "iframe" || model.attr(row, col, "visible") == false || model.attr(row, col, "soft_disabled") == true {
                    continue;
                }
                let Some(args) = reference(model, row, col) else { continue };
                if let Some(group) = out.iter_mut().find(|g| g.args == args) {
                    group.cells.push((row, col));
                } else if out.len() < 6 {
                    out.push(Self { args, cells: vec![(row, col)] });
                }
            }
        }
        out
    }

    pub fn request(&self) -> Value {
        json!({"type":"load","offset":0,"limit":1,"target":{"schema":"funapp","name":"iframe_markup_by_name","args":self.args}})
    }

    pub fn apply(&self, model: &mut Model, response: &Value) {
        let Some(source) = response["view"]["result"]["rows"][0]["values"][0]["value"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= super::frame::MAX_MARKUP)
        else {
            return;
        };
        let source = Arc::<str>::from(source);
        let blocks = parse(&source).map(Arc::new);
        for &(row, col) in &self.cells {
            model.frame_markup.insert((row, col), source.clone());
            model.rows[row][col].rich = blocks.clone();
        }
    }
}

fn reference(model: &Model, row: usize, col: usize) -> Option<Value> {
    let markup = model.attr(row, col, "iframe_markup");
    if let (Some(schema), Some(name)) = (markup["schema"].as_str(), markup["name"].as_str()) {
        return Some(json!({"schema":schema,"name":name}));
    }
    let name = model.attr(row, col, "iframe_markup_name").as_str()?;
    Some(json!({"schema":"user","name":name}))
}

pub(super) fn page_url(model: &Model, row: usize, col: usize) -> Option<&str> {
    if reference(model, row, col).is_some() || model.attr(row, col, "iframe_srcdoc").is_string() {
        return None;
    }
    model.attr(row, col, "iframe_src").as_str().filter(|s| !s.trim().is_empty())
}

pub(super) fn document(model: &Model, row: usize, col: usize) -> Option<&str> {
    if reference(model, row, col).is_some() {
        model.frame_markup.get(&(row, col)).map(AsRef::as_ref)
    } else {
        model.attr(row, col, "iframe_srcdoc").as_str().filter(|v| !v.is_empty())
    }
}

pub(super) fn inline(model: &Model, row: usize, col: usize) -> Option<Vec<Block>> {
    if reference(model, row, col).is_some() || model.attr(row, col, "visible") == false {
        return None;
    }
    parse(model.attr(row, col, "iframe_srcdoc").as_str()?)
}

#[derive(Default)]
struct Document {
    out: Vec<Block>,
    line: Inline,
    heading: Option<u8>,
    bold: usize,
    italic: usize,
    code: usize,
    strike: usize,
    space: bool,
}

impl Document {
    fn flush(&mut self) {
        if !self.line.text.is_empty() {
            let line = std::mem::take(&mut self.line);
            self.out.push(if let Some(level) = self.heading {
                Block::Heading(level, line)
            } else {
                Block::Paragraph(line)
            });
        }
        self.heading = None;
        self.space = false;
    }

    fn append(&mut self, text: &str) {
        let start = self.line.text.len();
        for c in text.chars() {
            if c.is_whitespace() && self.code == 0 {
                self.space = !self.line.text.is_empty();
            } else {
                if self.space {
                    self.line.text.push(' ');
                    self.space = false;
                }
                self.line.text.push(c);
            }
        }
        let end = self.line.text.len();
        if end > start {
            self.line.spans.push(Span {
                range: start..end,
                bold: self.bold > 0,
                italic: self.italic > 0,
                code: self.code > 0,
                strike: self.strike > 0,
                ..Span::default()
            });
        }
    }

    fn tag(&mut self, name: &str, open: bool) {
        let depth = |n: &mut usize| *n = if open { n.saturating_add(1) } else { n.saturating_sub(1) };
        match name {
            "p" | "div" | "section" | "article" | "main" | "footer" | "header" | "br" | "tr" | "blockquote" => self.flush(),
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                self.flush();
                if open {
                    self.heading = Some(name.as_bytes()[1] - b'0');
                }
            }
            "li" => {
                self.flush();
                if open {
                    self.append("• ");
                }
            }
            "td" | "th" if open && !self.line.text.is_empty() => self.append("  ·  "),
            "strong" | "b" => depth(&mut self.bold),
            "i" | "em" => depth(&mut self.italic),
            "pre" | "code" => depth(&mut self.code),
            "s" | "del" => depth(&mut self.strike),
            "hr" if open => {
                self.flush();
                self.out.push(Block::Rule);
            }
            _ => {}
        }
    }
}

fn parse(html: &str) -> Option<Vec<Block>> {
    if html.len() > 256 * 1024 {
        return None;
    }
    let mut reader = Reader::from_str(html);
    reader.config_mut().check_end_names = false;
    reader.config_mut().allow_unmatched_ends = true;
    reader.config_mut().allow_dangling_amp = true;
    let mut doc = Document::default();
    let mut skip = None;
    for _ in 0..4096 {
        if doc.out.len() >= 96 || reader.buffer_position() > 65536 {
            break;
        }
        match reader.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(Event::Start(e)) if skip.is_none() => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if matches!(name.as_str(), "head" | "style" | "script" | "template" | "iframe" | "object" | "svg" | "canvas") {
                    skip = Some(name);
                } else {
                    doc.tag(&name, true);
                }
            }
            Ok(Event::Empty(e)) if skip.is_none() => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if matches!(name.as_str(), "hr" | "br") {
                    doc.tag(&name, true);
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if skip.as_ref() == Some(&name) {
                    skip = None;
                } else if skip.is_none() {
                    doc.tag(&name, false);
                }
            }
            Ok(Event::Text(t)) if skip.is_none() => doc.append(&t.decode().ok()?),
            Ok(Event::GeneralRef(r)) if skip.is_none() => {
                if let Ok(Some(ch)) = r.resolve_char_ref() {
                    doc.append(&ch.to_string());
                } else if let Some(text) = quick_xml::escape::resolve_xml_entity(&r.decode().ok()?) {
                    doc.append(text);
                } else {
                    doc.append(" ");
                }
            }
            _ => {}
        }
    }
    doc.flush();
    (!doc.out.is_empty()).then_some(doc.out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn named_markup_and_inline_html_are_inert_formatted_text() {
        let html = r#"<html><head><title>Skip</title></head><body><h3>Account</h3><script>hidden()</script><p><strong>Order</strong> #42 &amp; <a href="command:test">Info</a></p><img src="file:/data"></body></html>"#;
        let blocks = parse(html).unwrap();
        assert!(matches!(&blocks[0],Block::Heading(3,h) if h.text=="Account"));
        let Block::Paragraph(text) = &blocks[1] else { panic!() };
        assert_eq!(text.text, "Order #42 & Info");
        assert!(text.spans[0].bold);
        assert!(text.spans.iter().all(|s| s.link.is_none()));
        assert_eq!(blocks.len(), 2);
        assert!(parse("<style>div{color:red}</style><script>alert(1)</script>").is_none());
    }
}
