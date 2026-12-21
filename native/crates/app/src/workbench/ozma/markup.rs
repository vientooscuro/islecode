//! Keep a bounded native fallback and the source for explicit activation, including
//! script-only documents that do not produce any text for the preview.
use super::{Model, cache, preview::Preview};
use crate::markdown::{Block, Inline, Span};
use quick_xml::{Reader, events::Event};
use serde_json::{Value, json};
use std::sync::Arc;

// Row indices move when drafts are removed. The server identifies markup by
// schema and name, so previews and activations use that same identity.
pub(super) type Cache = std::collections::BTreeMap<String, std::collections::BTreeMap<String, Slot>>;

#[derive(Default)]
pub(super) struct Slot {
    fields: usize,
    result: Option<Resolved>,
    bytes: usize,
}

fn slot_bytes(schema: &str, name: &str) -> usize {
    schema.len() + name.len() + size_of::<Slot>() + 128
}

fn slot<'a>(cache: &'a mut Cache, bytes: &mut usize, schema: &str, name: &str) -> &'a mut Slot {
    cache.entry(schema.into()).or_default().entry(name.into()).or_insert_with(|| {
        *bytes = bytes.saturating_add(slot_bytes(schema, name));
        Slot::default()
    })
}

// Count server fields while parsing each page. A live patch only visits the
// incoming and discarded rows, even if the same document appears many times.
pub(super) fn merge(model: &mut Model, incoming: Cache) {
    for (schema, entries) in incoming {
        for (name, entry) in entries {
            let slot = slot(&mut model.frame_markup, &mut model.cache_bytes, &schema, &name);
            slot.fields += entry.fields;
            if entry.result.is_some() {
                cache::adjust(&mut model.cache_bytes, slot.bytes, entry.bytes);
                slot.bytes = entry.bytes;
                slot.result = entry.result;
            }
        }
    }
}

pub(super) fn release(model: &mut Model, rows: impl Iterator<Item = usize>) {
    if model.frame_markup.is_empty() {
        return;
    }
    let mut cache = std::mem::take(&mut model.frame_markup);
    for row in rows {
        for col in 0..model.rows[row].len() {
            let Some((schema, name)) = preview_ref(model, row, col) else { continue };
            let Some(group) = cache.get_mut(schema) else { continue };
            let Some(entry) = group.get_mut(name) else { continue };
            entry.fields = entry.fields.saturating_sub(1);
            if entry.fields == 0 {
                let bytes = entry.bytes.saturating_add(slot_bytes(schema, name));
                group.remove(name);
                if group.is_empty() {
                    cache.remove(schema);
                }
                cache::adjust(&mut model.cache_bytes, bytes, 0);
            }
        }
    }
    model.frame_markup = cache;
}

type Resolved = Result<Cached, &'static str>;

pub(super) struct Cached {
    source: Arc<str>,
    pub(super) blocks: Option<Arc<Preview>>,
}

impl Cached {
    pub(super) fn read(response: &Value) -> Resolved {
        // Keep backend diagnostics out of both the form and the shared reference cache.
        if !response["error"].is_null() {
            return Err("Could not load markup");
        }
        let source = response["view"]["result"]["rows"][0]["values"][0]["value"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("Markup not found")?;
        if source.len() > super::frame::MAX_MARKUP {
            return Err("Embedded markup exceeds 1 MiB");
        }
        Ok(Self {
            source: source.into(),
            blocks: parse(source).map(Preview::plain).map(Arc::new),
        })
    }
}

pub(super) struct Markup {
    schema: String,
    name: String,
    cells: Vec<(usize, usize)>,
}

pub(super) fn allowed(model: &Model, row: usize, col: usize) -> bool {
    model.rows[row][col].select_allowed && model.visible(row, col) && !model.field_disabled(row, col)
}

fn preview_ref(model: &Model, row: usize, col: usize) -> Option<(&str, &str)> {
    if model.control(row, col) != "iframe" || !allowed(model, row, col) {
        return None;
    }
    reference(model, row, col)
}

impl Markup {
    pub fn pending(model: &mut Model) -> Vec<Self> {
        // Limit eager previews, not the number of controls the user can activate.
        let mut cache = Cache::default();
        let mut bytes = 0;
        let mut out: Vec<Self> = vec![];
        for (row, cells) in model.rows.iter().enumerate() {
            for col in 0..cells.len() {
                let Some((schema, name)) = preview_ref(model, row, col) else { continue };
                slot(&mut cache, &mut bytes, schema, name).fields += 1;
                if let Some(group) = out.iter_mut().find(|g| g.schema == schema && g.name == name) {
                    group.cells.push((row, col));
                } else if out.len() < 6 {
                    out.push(Self {
                        schema: schema.into(),
                        name: name.into(),
                        cells: vec![(row, col)],
                    });
                }
            }
        }
        model.frame_markup = cache;
        model.cache_bytes = model.cache_bytes.saturating_add(bytes);
        out
    }

    pub fn for_field(model: &Model, row: usize, col: usize) -> Option<Self> {
        let (schema, name) = preview_ref(model, row, col)?;
        Some(Self {
            schema: schema.into(),
            name: name.into(),
            cells: vec![(row, col)],
        })
    }

    pub fn resolved(&self, model: &Model) -> bool {
        model.frame_markup.get(&self.schema).and_then(|g| g.get(&self.name)).is_some_and(|entry| entry.result.is_some())
    }

    pub fn matches(&self, model: &Model, row: usize, col: usize) -> bool {
        reference(model, row, col) == Some((&self.schema, &self.name))
    }

    pub fn request(&self) -> Value {
        json!({"type":"load","offset":0,"limit":1,"target":{"schema":"funapp","name":"iframe_markup_by_name","args":{"schema":self.schema,"name":self.name}}})
    }

    pub fn apply(self, model: &mut Model, response: &Value) {
        self.store(model, Cached::read(response), cache::response_bytes(response));
    }

    pub fn store(self, model: &mut Model, result: Resolved, bytes: usize) {
        for (row, col) in self.cells {
            model.rows[row][col].rich = result.as_ref().ok().and_then(|doc| doc.blocks.clone());
        }
        let slot = slot(&mut model.frame_markup, &mut model.cache_bytes, &self.schema, &self.name);
        cache::adjust(&mut model.cache_bytes, slot.bytes, bytes);
        slot.bytes = bytes;
        slot.result = Some(result);
    }
}

pub(super) fn reference(model: &Model, row: usize, col: usize) -> Option<(&str, &str)> {
    let markup = model.attr(row, col, "iframe_markup");
    if let (Some(schema), Some(name)) = (markup["schema"].as_str(), markup["name"].as_str()) {
        return Some((schema, name));
    }
    Some(("user", model.attr(row, col, "iframe_markup_name").as_str()?))
}

pub(super) fn cached(model: &Model, row: usize, col: usize) -> Option<&Resolved> {
    let (schema, name) = preview_ref(model, row, col)?;
    model.frame_markup.get(schema)?.get(name)?.result.as_ref()
}

pub(super) fn page_url(model: &Model, row: usize, col: usize) -> Option<&str> {
    if !allowed(model, row, col) || reference(model, row, col).is_some() || model.attr(row, col, "iframe_srcdoc").is_string() {
        return None;
    }
    model.attr(row, col, "iframe_src").as_str().filter(|s| !s.trim().is_empty())
}

pub(super) fn document(model: &Model, row: usize, col: usize) -> Option<&str> {
    if reference(model, row, col).is_some() {
        Some(&cached(model, row, col)?.as_ref().ok()?.source)
    } else if allowed(model, row, col) {
        model.attr(row, col, "iframe_srcdoc").as_str().filter(|v| !v.is_empty())
    } else {
        None
    }
}

pub(super) fn preview(model: &Model, row: usize, col: usize) -> Option<Arc<Preview>> {
    if !allowed(model, row, col) {
        return None;
    }
    if reference(model, row, col).is_some() {
        return cached(model, row, col)?.as_ref().ok()?.blocks.clone();
    }
    parse(model.attr(row, col, "iframe_srcdoc").as_str()?).map(Preview::plain).map(Arc::new)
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
