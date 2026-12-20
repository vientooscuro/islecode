//! FormControl.vue::user_view. Project only a short first page of the visible record's named
//! queries. The nested response is not itself traversed. Open the view to work on the full page.
use super::{Layout, Model, Phase, View, Workbench, model::label, navigation};
use gpui::{AnyElement, Context, FontWeight, Role, div, prelude::*, px, relative};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

const MAX_PREVIEWS: usize = 6;
const ROWS: usize = 5;
const COLS: usize = 5;

#[derive(Default)]
pub(super) struct Nested {
    entries: HashMap<Value, Result<Preview, String>>,
    queue: VecDeque<Value>,
}

pub(super) struct Preview {
    title: Option<String>,
    columns: Vec<String>,
    rows: Vec<Vec<String>>,
    layout: Layout,
    more: bool,
}

impl Preview {
    pub fn new(model: &Model, more: bool) -> Self {
        let columns = (0..model.columns.len())
            .filter(|&c| model.column_attrs[c]["visible"] != false)
            .take(COLS)
            .collect::<Vec<_>>();
        let rows = model
            .rows
            .iter()
            .enumerate()
            .take(ROWS)
            .map(|(r, cells)| {
                columns
                    .iter()
                    .map(|&c| {
                        if model.attr(r, c, "visible") == false || !model.control(r, c).is_empty() {
                            return String::new();
                        }
                        cells[c].display.chars().take(180).collect()
                    })
                    .collect()
            })
            .collect();
        Self {
            title: label(&model.attrs["title"]).map(str::to_owned),
            columns: columns.iter().map(|&c| model.columns[c].clone()).collect(),
            rows,
            layout: Layout::from_attrs(&model.attrs),
            more,
        }
    }
}

impl Nested {
    pub fn complete(&mut self, target: Value, result: Result<Preview, String>) {
        self.entries.insert(target, result);
    }
    fn push(&mut self, target: Value) {
        if target["new"] != true && !self.entries.contains_key(&target) && !self.queue.contains(&target) && self.queue.len() < MAX_PREVIEWS {
            self.queue.push_back(target);
        }
    }
}

impl View {
    fn nested_target(&self, model: &Model, row: usize, col: usize) -> Option<Value> {
        if model.control(row, col) != "user_view" || model.deleted(row) || model.is_new(row) {
            return None;
        }
        let value = model.value(row, col);
        if value["action"].is_object() || value.get("href").is_some() {
            return None;
        }
        navigation::target(value, self.home_schema(), model.main_id(row))
    }

    pub(super) fn preview_visible(&mut self) {
        if !self.idle() || (self.detail.is_none() && self.layout != Layout::Form) {
            return;
        }
        let row = self.detail.unwrap_or(0);
        let Some(model) = self.model.as_ref().filter(|m| row < m.rows.len()) else { return };
        let mut targets = Vec::new();
        for (b, block) in self.form_layout(model, row).iter().enumerate() {
            for (i, section) in block.sections.iter().enumerate() {
                if self.grid.collapsed.contains(&(row, b, i)) {
                    continue;
                }
                for field in section.fields.iter().chain(&section.right).chain(&section.inset) {
                    if !field.disabled
                        && let Some(target) = self.nested_target(model, row, field.col)
                    {
                        targets.push(target);
                    }
                }
            }
        }
        for target in targets {
            self.nested.push(target);
        }
        self.next_preview();
    }

    pub(super) fn next_preview(&mut self) {
        if let Some(target) = self.nested.queue.pop_front() {
            let request = json!({"type":"load","target":target,"offset":0,"limit":ROWS});
            self.phase = Phase::Related(target);
            self.send(request);
        }
    }
}

impl Workbench {
    pub(super) fn ozma_nested(&self, view: &View, model: &Model, row: usize, col: usize, form: bool, disabled: bool, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let value = model.value(row, col);
        let Some(target) = view.nested_target(model, row, col) else {
            return div().text_color(p.muted).child(if value.is_null() { "" } else { "Invalid UserView" }).into_any_element();
        };
        let entry = view.nested.entries.get(&target);
        let ready = entry.and_then(|r| r.as_ref().ok());
        let title = label(&value["caption"])
            .or_else(|| ready?.title.as_deref())
            .or_else(|| target["name"].as_str())
            .unwrap_or("Related Records")
            .to_owned();
        let id = format!("ozma-related-{row}-{col}");
        let open = value.clone();
        let mut header = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(8.))
            .min_h(px(33.))
            .child(div().flex_1().truncate().font_weight(FontWeight::SEMIBOLD).child(title.to_owned()));
        if !disabled && view.idle() {
            if form && ready.is_none() && target["new"] != true {
                header = header.child(
                    self.ozma_button(format!("{id}-load"), if entry.is_some() { "Retry" } else { "Preview" }, false, cx, move |wb, _, cx| {
                        if wb.workspace_trust.is_trusted()
                            && let Some(v) = wb.ozma.as_mut().filter(|v| v.idle())
                        {
                            v.nested.entries.remove(&target);
                            v.nested.push(target.clone());
                            v.next_preview();
                            cx.notify();
                        }
                    }),
                );
            }
            header = header.child(self.ozma_icon_button(format!("{id}-open"), "link-external", "Open UserView", cx, move |wb, w, cx| {
                wb.ozma_link(open.clone(), Some(row), w, cx)
            }));
        }
        if !form {
            return header.w_full().into_any_element();
        }
        let mut card = div()
            .id(id)
            .role(Role::Group)
            .aria_label(title.to_owned())
            .w_full()
            .flex()
            .flex_col()
            .border_1()
            .rounded(px(9.))
            .border_color(p.border)
            .bg(p.surface)
            .overflow_hidden()
            .child(header);
        if let Some(Err(error)) = entry {
            card = card.child(div().p(px(8.)).text_color(self.color("errorForeground")).child(error.clone()));
        }
        if let Some(preview) = ready {
            let line = |values: &[String], head: bool| {
                let mut d = div()
                    .flex()
                    .items_center()
                    .min_h(px(31.))
                    .w_full()
                    .border_t_1()
                    .border_color(p.border)
                    .when(head, |d| d.bg(p.header).text_color(p.muted).text_size(px(12.)).font_weight(FontWeight::MEDIUM));
                for v in values {
                    d = d.child(div().w(relative(1. / values.len() as f32)).px(px(8.)).truncate().child(v.clone()));
                }
                d
            };
            if preview.rows.is_empty() {
                card = card.child(div().p(px(8.)).text_color(p.muted).child("No Records"));
            } else if preview.layout == Layout::Form {
                for (caption, v) in preview.columns.iter().zip(&preview.rows[0]) {
                    card = card.child(line(&[caption.clone(), v.clone()], false));
                }
            } else {
                card = card.child(line(&preview.columns, true));
                for values in &preview.rows {
                    card = card.child(line(values, false));
                }
            }
            if preview.more {
                card = card.child(div().px(px(8.)).text_color(p.muted).child("More Records…"));
            }
        }
        card.into_any_element()
    }
}
