//! SelectUserView.vue::selectFromView. Keep the parent draft alive while choosing a
//! related record. Resolve the selected ID through the field's own scope before applying it.
use super::super::{Layout, Outcome, Phase, model::label, navigation};
use super::{FieldEdit, Model, View, Workbench};
use crate::input_box::InputBox;
use gpui::{AnyElement, ClickEvent, Context, FontWeight, Role, ScrollHandle, Window, div, prelude::*, px};
use serde_json::{Value, json};

const PAGE: usize = 40;

struct Choice {
    caption: String,
    target: Value,
    defaults: Value,
}

struct Row {
    id: i64,
    cells: Vec<String>,
    search: String,
}

pub(in crate::workbench::ozma) struct Selection {
    field: FieldEdit,
    entity: Value,
    source: Value,
    views: Vec<Choice>,
    index: usize,
    offset: usize,
    more: bool,
    message: String,
    headers: Vec<String>,
    rows: Vec<Row>,
    filtered: Vec<usize>,
    active: usize,
    scroll: ScrollHandle,
}

impl Selection {
    fn new(view: &View, scope: usize, row: usize, col: usize) -> Result<Self, &'static str> {
        let model = view.model_at(scope).filter(|_| view.can_edit_at(scope)).ok_or("Missing UserView.")?;
        let cell = model
            .field_cell(Some(row), col)
            .filter(|c| c.editable && c.kind["type"] == "reference")
            .ok_or("Read-only field.")?;
        let source = model.picker_source(Some(row), col, view.home_at(scope))?;
        let mut views = vec![];
        let mut add = |link: &Value, name: &str| {
            if let Some(target) = navigation::target(link, view.home_at(scope), cell.origin) {
                views.push(Choice {
                    caption: name.to_owned(),
                    target,
                    defaults: link.get("default_values").unwrap_or(&link["defaultValues"]).clone(),
                });
            }
        };
        let primary = model.attr(row, col, "select_view");
        add(primary, if primary["new"] == true { "New Record" } else { "Select Record" });
        for other in model.attr(row, col, "extra_select_views").as_array().into_iter().flatten() {
            if let Some(name) = label(&other["name"]) {
                add(other, name);
            }
        }
        if views.is_empty() {
            return Err("Invalid selection view.");
        }
        Ok(Self {
            field: FieldEdit {
                scope,
                ticket: view.ticket(),
                row: Some(row),
                col,
            },
            entity: cell.kind["entity"].clone(),
            source,
            views,
            index: 0,
            offset: 0,
            more: false,
            message: String::new(),
            headers: vec![],
            rows: vec![],
            filtered: vec![],
            active: 0,
            scroll: ScrollHandle::new(),
        })
    }

    pub fn args(&self) -> &Value {
        &self.views[self.index].target["args"]
    }
    pub fn creating(&self) -> bool {
        self.views[self.index].target["new"] == true
    }

    pub fn creation_error(&mut self, error: String) {
        self.message = error;
    }

    pub fn accept(&mut self, page: Result<Model, String>, more: bool, search: &str) {
        let model = match page {
            Ok(m) => m,
            Err(error) => {
                self.message = error;
                return;
            }
        };
        let columns = (0..model.columns.len()).filter(|&i| model.column_visible(i)).collect::<Vec<_>>();
        self.headers = columns.iter().map(|&i| model.column_caption(i).to_owned()).collect();
        self.more = more;
        for (row, cells) in model.rows.iter().enumerate() {
            let Some(id) = model.selection_id(row, &self.entity) else { continue };
            if model.row_attrs[row]["soft_disabled"] == true {
                continue;
            }
            let cells = columns
                .iter()
                .map(|&i| {
                    if !model.visible(row, i) || !model.control(row, i).is_empty() {
                        return String::new();
                    }
                    cells[i].display.chars().take(256).collect::<String>()
                })
                .collect::<Vec<_>>();
            self.rows.push(Row {
                id,
                search: format!("#{id} {}", cells.join(" ").to_lowercase()),
                cells,
            });
        }
        if !model.rows.is_empty() && self.rows.is_empty() && !(0..model.rows.len()).any(|row| model.selection_id(row, &self.entity).is_some()) {
            self.message = "The selection view belongs to a different entity.".into();
        }
        self.filter(search);
    }

    pub(super) fn filter(&mut self, search: &str) {
        let query = search.trim().to_lowercase();
        self.filtered = (0..self.rows.len()).filter(|&i| self.rows[i].search.contains(&query)).collect();
        self.active = 0;
        self.scroll.scroll_to_item(0);
    }
}

impl View {
    pub(in crate::workbench::ozma) fn start_creation(&mut self, page: Result<Model, String>, cx: &mut Context<Workbench>) -> Result<(), String> {
        let mut model = page?;
        let selection = self.selection.as_ref().ok_or("No field selected.")?;
        if !model.accepts_entity(&model.main, &selection.entity) {
            return Err("This form creates records for a different entity.".into());
        }
        if std::iter::successors(self.parent.as_deref(), |p| p.parent.as_deref()).take(8).count() >= 8 {
            return Err("Finish the current linked forms first.".into());
        }
        let choice = &selection.views[selection.index];
        let row = model.insert(&choice.defaults, vec![])?;
        let route = navigation::Route {
            target: Some(choice.target.clone()),
            args: choice.target["args"].clone(),
            defaults: choice.defaults.clone(),
            ..Default::default()
        };
        let name = label(&model.attrs["title"]).or_else(|| choice.target["name"].as_str()).unwrap_or("Related Record");
        let mut child = Self::new(self.tab, self.session.clone(), name.to_owned(), self.schema.clone(), route, cx);
        child.layout = Layout::Form;
        child.design = self.design;
        child.colors = self.colors.clone();
        child.compact = self.compact;
        child.grid.reset(&model);
        child.detail = Some(row);
        child.model = Some(model);
        child.revision = self.revision + 1;
        child.reply = self.reply.take();
        self.live.labels.hide();
        child.live = std::mem::take(&mut self.live);
        child.cache = std::mem::take(&mut self.cache);
        self.frames.clear();
        self.copied_refs = None;
        self.range = None;
        let parent = std::mem::replace(self, child);
        self.parent = Some(Box::new(parent));
        Ok(())
    }

    fn return_to_field(&mut self) {
        if let Some(mut parent) = self.parent.take() {
            parent.reply = self.reply.take();
            parent.live = std::mem::take(&mut self.live);
            let stale = parent.cache.stale;
            parent.cache = std::mem::take(&mut self.cache);
            parent.cache.stale |= stale;
            let closed = matches!(self.phase, Phase::Closed);
            *self = *parent;
            if closed {
                self.disconnect();
            }
        }
    }

    pub(in crate::workbench::ozma) fn cancel_creation(&mut self) {
        self.return_to_field();
        self.selection = None;
        self.reset_input();
    }

    pub(in crate::workbench::ozma) fn resolve_created(&mut self, id: i64) -> Outcome {
        self.return_to_field();
        let Some(selection) = self.selection.as_ref() else { return self.wait_for_request() };
        self.phase = Phase::Resolve(id);
        Outcome::Ready(Ok(json!({"type":"options","source":selection.source,"offset":0,"limit":1,"ids":[id]})))
    }

    fn request_selection(&mut self, index: usize, offset: usize) {
        let Some(selection) = self.selection.as_mut().filter(|s| index < s.views.len()) else {
            return;
        };
        selection.index = index;
        selection.offset = offset;
        selection.message.clear();
        selection.rows.clear();
        selection.filtered.clear();
        selection.headers.clear();
        selection.more = false;
        self.input.input = InputBox::new(String::new());
        self.input.view = Default::default();
        let target = selection.views[index].target.clone();
        self.phase = Phase::Selecting;
        self.send(json!({"type":"load","target":target,"offset":offset,"limit":PAGE}));
    }

    pub(in crate::workbench::ozma) fn resolve_selection(&mut self, id: i64, reply: &Value, cx: &mut Context<Workbench>) -> Outcome {
        self.phase = Phase::Idle;
        if let Some(mut selection) = self.selection.take() {
            let option = reply["options"].as_array().into_iter().flatten().find(|item| item["id"] == id);
            if let Some(item) = option {
                self.reset_input();
                if let Err(msg) = self.commit_field(&selection.field, id.into(), item["label"].as_str().map(str::to_owned), cx) {
                    self.status = msg;
                }
            } else if selection.creating() {
                self.reset_input();
                self.status = format!("Record #{id} was saved but is unavailable for this field. Check the reference options.");
            } else {
                selection.message = reply["error"].as_str().unwrap_or("This record is not available for the current field.").to_owned();
                self.selection = Some(selection);
            }
        }
        self.wait_for_request()
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_save_creation(&mut self, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(view) = self.ozma.as_mut()
            && view.parent.is_some()
            && matches!(view.phase, Phase::Idle)
            && !view.uncertain
            && view.selection.is_none()
            && view.picker.is_none()
            && view.calendar.is_none()
            && view.apply_input(false, cx)
        {
            self.ozma_submit(None, cx);
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_select_view(&mut self, scope: usize, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        match Selection::new(view, scope, row, col) {
            Ok(s) => {
                // An immediate creation form would hide the tabs for all alternative views.
                let first = if s.views.len() == 1 {
                    Some(0)
                } else {
                    s.views.iter().position(|c| c.target["new"] != true)
                };
                view.selection = Some(s);
                if let Some(index) = first {
                    view.request_selection(index, 0);
                    window.focus(&view.input.focus, cx);
                } else {
                    window.focus(&self.editor_focus, cx);
                }
            }
            Err(msg) => view.status = msg.into(),
        }
        cx.notify();
    }

    pub(in crate::workbench::ozma) fn ozma_close_overlay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut() {
            if view.resolving_creation().is_some() {
                return;
            }
            view.calendar = None;
            if view.selection.take().is_some() || view.picker.take().is_some() {
                view.reset_input()
            }
            view.resume_arguments(cx);
            self.ozma_focus_field(window, cx);
            cx.notify();
        }
    }

    fn ozma_selection_page(&mut self, index: usize, offset: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(v) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle) && v.selection.is_some())
        {
            v.request_selection(index, offset);
            window.focus(&v.input.focus, cx);
            cx.notify();
        }
    }

    fn ozma_choose(&mut self, id: i64, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)) else {
            return;
        };
        let Some(selection) = view.selection.as_ref().filter(|s| s.rows.iter().any(|row| row.id == id) && s.field.ticket == view.ticket()) else {
            return;
        };
        let operation = json!({"type":"options","source":selection.source,"offset":0,"limit":1,"ids":[id]});
        view.phase = Phase::Resolve(id);
        view.send(operation);
        cx.notify();
    }

    pub(super) fn ozma_selection_key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if key == "escape" {
            self.ozma_close_overlay(window, cx);
            return true;
        }
        let Some(selection) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)).and_then(|v| v.selection.as_mut()) else {
            return false;
        };
        match key {
            "enter" => {
                if let Some(&row) = selection.filtered.get(selection.active) {
                    let id = selection.rows[row].id;
                    self.ozma_choose(id, cx);
                }
                return true;
            }
            "up" => selection.active = selection.active.saturating_sub(1),
            "down" => selection.active = (selection.active + 1).min(selection.filtered.len().saturating_sub(1)),
            _ => return false,
        }
        selection.scroll.scroll_to_item(selection.active);
        cx.notify();
        true
    }

    pub(in crate::workbench::ozma) fn ozma_selection(&self, view: &View, s: &Selection, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let width = (f32::from(window.viewport_size().width) - 140.).clamp(248., 810.);
        if let Some(id) = view.resolving_creation() {
            return div()
                .id("ozma-resolving-created")
                .p(px(20.))
                .rounded(px(12.))
                .shadow_md()
                .bg(p.surface)
                .text_color(p.text)
                .role(Role::Status)
                .child(format!("Record #{id} created. Checking the reference…"))
                .into_any_element();
        }
        let offset = s.offset;
        let index = s.index;
        let mut buttons = div().id("ozma-select-tabs").overflow_x_scroll().flex().flex_1().min_w_0().items_center().gap(px(6.));
        for (i, choice) in s.views.iter().enumerate() {
            buttons = buttons.child(self.ozma_button(format!("ozma-select-tab-{i}"), choice.caption.clone(), index == i, cx, move |wb, w, cx| {
                wb.ozma_selection_page(i, 0, w, cx)
            }));
        }
        let mut panel = div()
            .id("ozma-select-view")
            .role(Role::Group)
            .aria_label("Select Record")
            .flex()
            .flex_col()
            .w(px(width))
            .rounded(px(14.))
            .shadow_md()
            .bg(p.surface)
            .text_color(p.text)
            .border_1()
            .border_color(p.border)
            .p(px(16.))
            .gap(px(12.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(buttons)
                    .child(self.ozma_icon_button("ozma-select-close", "close", "Cancel", cx, |wb, w, cx| wb.ozma_close_overlay(w, cx))),
            );
        if !matches!(view.phase, Phase::Idle) {
            return panel.child(div().p(px(18.)).text_color(p.muted).child("Loading…")).into_any_element();
        }
        if s.creating() && s.message.is_empty() {
            return panel
                .child(div().p(px(12.)).text_color(p.muted).child("Choose a form to create a record."))
                .into_any_element();
        }
        panel = panel.child(self.ozma_input_field(view, window, cx));
        if !s.message.is_empty() {
            panel = panel.child(div().text_color(self.color("errorForeground")).child(s.message.clone()));
        }
        let cell_width = ((width - 104.) / s.headers.len().max(1) as f32).max(120.);
        let build_line = |id: String, values: &[String]| {
            let mut row = div()
                .flex()
                .items_center()
                .h(px(38.))
                .border_b_1()
                .border_color(p.border)
                .child(div().w(px(68.)).px(px(8.)).text_color(p.muted).truncate().child(id));
            for value in values {
                row = row.child(div().w(px(cell_width)).px(px(8.)).flex_none().truncate().child(value.clone()));
            }
            row
        };
        let mut rows = div()
            .id("ozma-select-rows")
            .overflow_y_scroll()
            .track_scroll(&s.scroll)
            .max_h(px((f32::from(window.viewport_size().height) - 386.).clamp(114., 365.)));
        for (pos, &i) in s.filtered.iter().enumerate() {
            let row = &s.rows[i];
            let id = row.id;
            rows = rows.child(
                build_line(format!("#{id}"), &row.cells)
                    .id(("ozma-choice", i))
                    .debug_selector(move || format!("ozma-choice-{i}"))
                    .role(Role::Button)
                    .aria_label(format!("Choose Record {id}"))
                    .cursor_pointer()
                    .when(pos == s.active, |d| d.bg(p.selected))
                    .hover(|d| d.bg(p.hover))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| wb.ozma_choose(id, cx))),
            );
        }
        if s.filtered.is_empty() && s.message.is_empty() {
            rows = rows.child(div().p(px(12.)).text_color(p.muted).child("No Records"));
        }
        let mut pagination = div().flex().items_center().justify_end().gap(px(8.));
        if offset > 0 {
            pagination = pagination.child(self.ozma_button("ozma-select-prev", "Previous", false, cx, move |wb, w, cx| {
                wb.ozma_selection_page(index, offset.saturating_sub(PAGE), w, cx)
            }));
        }
        if s.more {
            pagination = pagination.child(self.ozma_button("ozma-select-next", "Next", false, cx, move |wb, w, cx| wb.ozma_selection_page(index, offset + PAGE, w, cx)));
        }
        panel
            .child(
                div().id("ozma-select-columns").overflow_x_scroll().restrict_scroll_to_axis().child(
                    div()
                        .w(px(68. + cell_width * s.headers.len() as f32))
                        .child(build_line("ID".into(), &s.headers).bg(p.header).font_weight(FontWeight::SEMIBOLD))
                        .child(rows),
                ),
            )
            .child(pagination)
            .into_any_element()
    }
}
