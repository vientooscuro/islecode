//! CRM field options retain typed values and selected labels across server-side searches.
use super::super::design::{FIELD_RADIUS, PANEL_RADIUS, SMALL, TIGHT};
use super::super::{
    Phase,
    model::{display, mapping},
};
use super::{Control, View, Workbench};
use crate::{commands::Outcome, input_box::InputBox};
use gpui::{AnyElement, ClickEvent, Context, Keystroke, Role, ScrollStrategy, UniformListScrollHandle, Window, div, prelude::*, px, uniform_list};
use serde_json::{Value, json};

#[derive(Clone)]
struct Choice {
    value: Value,
    label: String,
    // Selected IDs can be placeholders. Only a received option can supply a new name.
    fetched: bool,
}

pub(in crate::workbench::ozma) struct Picker {
    active: Option<usize>,
    filtered: Vec<usize>,
    scroll: UniformListScrollHandle,
    pub(super) error: Option<String>,
    current_matches: std::collections::BTreeSet<i64>,
    entity: Option<Value>,
    pending_id: Option<i64>,
    target: Control,
    nullable: bool,
    choices: Vec<Choice>,
    selected: Vec<Value>,
    multiple: bool,
    source: Option<Value>,
    search: String,
    more: bool,
    loaded: usize,
}

impl Picker {
    fn make(view: &View, target: Control) -> Result<Self, String> {
        let (field, nullable, value) = match &target {
            Control::Field(edit) => {
                let model = view.model_at(edit.scope).ok_or("Missing view.")?;
                let cell = model.field_cell(edit.row, edit.col).ok_or("Field no longer available.")?;
                (&cell.kind, cell.nullable && edit.row.is_some(), edit.row.map(|r| model.value(r, edit.col)).unwrap_or(&Value::Null))
            }
            Control::Argument { scope, index, .. } => {
                let arg = view.arguments_at(*scope).and_then(|a| a.fields.get(*index)).ok_or("Missing filter.")?;
                (arg.kind(), arg.nullable(), view.argument_value(*scope, *index).ok_or("Missing filter.")?)
            }
        };
        let mut choices = Vec::new();
        let multiple = field["type"] == "array";
        let kind = if multiple { &field["subtype"] } else { field };
        let label = |item: &Value| match &target {
            Control::Field(edit) => {
                let model = view.model_at(edit.scope).unwrap();
                if multiple && kind["type"] == "reference" {
                    edit.row.map_or_else(|| display(item), |r| model.array_label(r, edit.col, item))
                } else {
                    model.enum_label(edit.col, item)
                }
            }
            Control::Argument { scope, index, .. } => view.arguments_at(*scope).unwrap().fields[*index].label(item),
        };
        let selected = if multiple { value.as_array().cloned().unwrap_or_default() } else { vec![value.clone()] };
        let mut source = None;
        match kind["type"].as_str() {
            Some("reference") => {
                source = Some(match &target {
                    Control::Field(edit) => view.model_at(edit.scope).unwrap().picker_source(edit.row, edit.col, view.home_at(edit.scope))?,
                    Control::Argument { scope, index, .. } => view.arguments_at(*scope).unwrap().fields[*index].source(view.home_at(*scope))?,
                });
                // Keep checked values even when they are not among this page of search results.
                if multiple {
                    for item in &selected {
                        choices.push(Choice {
                            fetched: false,
                            value: item.clone(),
                            label: label(item),
                        });
                    }
                }
            }
            Some("bool") => {
                choices.push(Choice {
                    fetched: false,
                    value: true.into(),
                    label: "Yes".into(),
                });
                choices.push(Choice {
                    fetched: false,
                    value: false.into(),
                    label: "No".into(),
                });
            }
            Some("enum") => {
                for value in kind["values"].as_array().into_iter().flatten() {
                    choices.push(Choice {
                        fetched: false,
                        value: value.clone(),
                        label: label(value),
                    });
                }
            }
            _ => return Err("This field has no choices.".into()),
        }
        if nullable && !multiple {
            choices.push(Choice {
                fetched: false,
                value: Value::Null,
                label: "Not Set".into(),
            });
        }
        Ok(Self {
            active: None,
            filtered: Vec::new(),
            scroll: UniformListScrollHandle::new(),
            error: None,
            current_matches: Default::default(),
            entity: source.as_ref().map(|_| kind["entity"].clone()),
            pending_id: None,
            target,
            nullable,
            choices,
            selected,
            multiple,
            source,
            search: String::new(),
            more: false,
            loaded: 0,
        })
    }

    pub(super) fn is_reference(&self) -> bool {
        self.source.is_some() && !self.multiple
    }

    pub(super) fn input_changed(&mut self, input: &str) {
        self.error = None;
        self.filter(input);
    }

    // ReferenceMultiSelect.vue::processFilter accepts a scanner value or a pasted record ID.
    fn record_id(&self, input: &str) -> Result<Option<i64>, &'static str> {
        let Some(entity) = &self.entity else { return Ok(None) };
        let input = input.trim();
        let raw = input.strip_prefix('#').unwrap_or(input);
        if let Ok(id) = raw.parse::<i32>() {
            return Ok(Some(id.into()));
        }
        let Some(code) = input.strip_prefix("1/") else { return Ok(None) };
        let mut parts = code.split('/');
        let (Some(schema), Some(name), Some(id), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return Err("Invalid Ozma QR code.");
        };
        if entity["schema"] != schema || entity["name"] != name {
            return Err("This QR code belongs to another entity.");
        }
        id.parse::<i32>().map(|v| Some(v.into())).map_err(|_| "Invalid record ID.")
    }

    fn clear_results(&mut self) {
        self.loaded = 0;
        self.current_matches.clear();
        self.choices.retain(|c| c.value.is_null() || (self.multiple && self.selected.contains(&c.value)));
        self.filtered.clear();
        self.active = None;
    }

    pub(in crate::workbench::ozma) fn interrupted(&mut self) {
        self.clear_results();
        self.more = false;
        self.pending_id = None;
        self.error = Some("Options changed. Retry to refresh the list.".into());
    }

    fn append_on_retry(&self, input: &str) -> bool {
        self.loaded > 0 && self.search == input.trim()
    }

    fn fetch(&mut self, reply: &Value) {
        self.more = reply["more"] == true;
        for item in reply["options"].as_array().into_iter().flatten() {
            let value = item["id"].clone();
            if !value.is_i64() {
                continue;
            }
            if let Some(id) = value.as_i64()
                && !self.search.is_empty()
            {
                self.current_matches.insert(id);
            }
            self.loaded += 1;
            let Some(label) = item["label"].as_str().map(str::to_owned) else { continue };
            if let Some(choice) = self.choices.iter_mut().find(|c| c.value == value) {
                choice.label = label;
                choice.fetched = true;
            } else {
                self.choices.push(Choice { value, label, fetched: true });
            }
        }
    }
    pub(super) fn filter(&mut self, input: &str) {
        let query = input.trim().to_lowercase();
        let server_match = !query.is_empty() && query == self.search.to_lowercase();
        self.filtered = self
            .choices
            .iter()
            .enumerate()
            .filter_map(|(index, choice)| {
                (query.is_empty()
                    || (server_match && choice.value.as_i64().is_some_and(|id| self.current_matches.contains(&id)))
                    || choice.label.to_lowercase().contains(&query)
                    || choice.value.as_i64().is_some_and(|id| id.to_string() == query.trim_start_matches('#')))
                .then_some(index)
            })
            .collect();
        // "Not Set" is a separate clear action in MultiSelect.vue. A missing
        // current ID must not turn Enter into an implicit clear or replacement.
        self.active = if query.is_empty() && !self.multiple {
            let active = self.filtered.iter().position(|&i| self.selected.contains(&self.choices[i].value)).unwrap_or(0);
            self.filtered.get(active).is_some_and(|&i| !self.choices[i].value.is_null()).then_some(active)
        } else {
            self.edge_choice(false)
        };
        self.scroll.scroll_to_item(self.active.unwrap_or(0), ScrollStrategy::Nearest);
    }

    fn edge_choice(&self, last: bool) -> Option<usize> {
        let selectable = |&i: &usize| !self.choices[i].value.is_null();
        if last { self.filtered.iter().rposition(selectable) } else { self.filtered.iter().position(selectable) }
    }
}

impl Workbench {
    pub(super) fn ozma_begin_choices(&mut self, target: Control, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let mut picker = match Picker::make(view, target) {
            Ok(p) => p,
            Err(error) => return self.ozma_error(error, cx),
        };
        picker.filter("");
        let remote = picker.source.is_some();
        view.input.input = InputBox::new(String::new());
        view.input.view = Default::default();
        view.picker = Some(picker);
        if remote {
            self.ozma_fetch_choices(false, window, cx);
        } else {
            window.focus(&view.input.focus, cx);
        }
        cx.notify();
    }

    fn ozma_fetch_choices(&mut self, append: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)) else {
            return;
        };
        let Some(picker) = &mut view.picker else { return };
        if picker.source.is_none() {
            return;
        }
        // The footer button leaves the focus tree as soon as loading starts.
        window.focus(&view.input.focus, cx);
        if !append {
            picker.clear_results();
            picker.search = view.input.input.value.trim().to_owned();
        }
        picker.error = None;
        picker.more = false;
        picker.filtered.clear();
        let operation = json!({"type":"options","source":picker.source,"search":picker.search,"offset":picker.loaded,"limit":100});
        view.phase = Phase::Options;
        view.send(operation);
        cx.notify();
    }

    pub(in crate::workbench::ozma) fn ozma_options_received(&mut self, data: &Value, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let Some(view) = self.ozma.as_mut() else { return Outcome::done() };
        view.phase = Phase::Idle;
        let outcome = view.wait_for_request();
        let ticket = view.ticket();
        if let Some(picker) = view.picker.as_mut().filter(|p| p.target.ticket() == ticket) {
            picker.error = data["error"].as_str().map(str::to_owned);
            if let Some(id) = picker.pending_id.take() {
                if picker.record_id(&view.input.input.value) != Ok(Some(id)) {
                    picker.input_changed(&view.input.input.value);
                } else if picker.error.is_none() {
                    if let Some(item) = data["options"].as_array().into_iter().flatten().find(|v| v["id"] == id) {
                        let label = item["label"].as_str().map(str::to_owned);
                        self.ozma_finish_picker(id.into(), label, window, cx);
                        return outcome;
                    }
                    picker.error = Some("Record unavailable for this field.".into());
                }
            } else if picker.error.is_none() {
                picker.fetch(data);
                picker.filter(&view.input.input.value);
            }
            // A hidden "Not Set" must never become the Enter target under an error message.
            if picker.error.is_some() {
                picker.filtered.clear();
            }
        } else if view.picker.is_none() {
            // Escape can close the picker while the request still owns the reply.
            view.resume_arguments(cx);
        }
        cx.notify();
        outcome
    }

    fn ozma_accept_option(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)) else {
            return;
        };
        let Some(picker) = &mut view.picker else { return };
        if !picker.multiple {
            match picker.record_id(&view.input.input.value) {
                Err(message) => {
                    picker.error = Some(message.into());
                    cx.notify();
                    return;
                }
                Ok(Some(id)) => {
                    if picker.error.is_none()
                        && let Some(index) = picker.choices.iter().position(|choice| choice.value == id)
                    {
                        self.ozma_toggle_option(index, window, cx);
                    } else {
                        window.focus(&view.input.focus, cx);
                        picker.pending_id = Some(id);
                        picker.error = None;
                        let operation = json!({"type":"options","source":picker.source,"ids":[id],"limit":1,"offset":0});
                        view.phase = Phase::Options;
                        view.send(operation);
                        cx.notify();
                    }
                    return;
                }
                Ok(None) => {}
            }
        }
        if picker.error.is_some() {
            let append = picker.append_on_retry(&view.input.input.value);
            self.ozma_fetch_choices(append, window, cx);
        } else if let Some(&index) = picker.active.and_then(|active| picker.filtered.get(active)) {
            self.ozma_toggle_option(index, window, cx);
        } else if picker.source.is_some() && !view.input.input.value.trim().is_empty() {
            self.ozma_fetch_choices(false, window, cx);
        }
    }

    fn ozma_toggle_option(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)).and_then(|v| v.picker.as_mut()) else {
            return;
        };
        if picker.error.is_some() {
            return;
        }
        let Some(choice) = picker.choices.get(index) else { return };
        if !picker.multiple {
            let label = (picker.source.is_some() && !choice.value.is_null()).then(|| choice.label.clone());
            let value = choice.value.clone();
            self.ozma_finish_picker(value, label, window, cx);
            return;
        }
        if let Some(pos) = picker.selected.iter().position(|v| v == &choice.value) {
            picker.selected.remove(pos);
        } else {
            picker.selected.push(choice.value.clone());
        }
        cx.notify();
    }

    fn ozma_finish_picker(&mut self, value: Value, label: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let selected = self.ozma.as_ref().is_some_and(|view| self.ozma.selected(view.tab));
        let Some(view) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle)) else {
            return;
        };
        let Some(picker) = view.picker.take() else { return };
        let focused = selected && (view.input.focus.is_focused(window) || view.focus.contains_focused(window, cx));
        view.reset_input();
        if focused {
            self.ozma_focus_field(window, cx);
        }
        let Some(view) = self.ozma.as_mut() else { return };
        cx.notify();
        if picker.target.ticket() != view.ticket() || !self.workspace_trust.is_trusted() {
            return;
        }
        if picker.multiple && picker.source.is_some() {
            let names = picker.choices.iter().filter(|c| c.fetched && picker.selected.contains(&c.value)).filter_map(|c| Some((c.value.as_i64()?, c.label.clone())));
            match &picker.target {
                Control::Field(edit) if view.matches(&edit.ticket) => {
                    if let Some(row) = edit.row && let Some(model) = view.model_at_mut(edit.scope) {
                        model.remember_array(row, edit.col, names);
                    }
                }
                Control::Argument { scope, index, .. } => {
                    if let Some(arg) = view.model_at_mut(*scope).and_then(|m| m.arguments.as_mut()).and_then(|a| a.fields.get_mut(*index)) {
                        arg.names.extend(names);
                    }
                }
                _ => return,
            }
        }
        self.ozma_control_value(&picker.target, value, label, cx);
    }

    fn ozma_apply_array(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(picker) = self.ozma.as_ref().and_then(|v| v.picker.as_ref()).filter(|p| p.multiple && p.error.is_none()) {
            self.ozma_finish_picker(Value::Array(picker.selected.clone()), None, window, cx);
        }
    }

    pub(super) fn ozma_option_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if key.key == "escape" {
            self.ozma_close_overlay(window, cx);
            return true;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Idle) && v.input.view.marked.is_none()) else {
            return false;
        };
        let Some(picker) = &mut view.picker else { return false };
        match key.key.as_str() {
            "up" | "down" => {
                let Some(end) = picker.filtered.len().checked_sub(1) else { return true };
                let up = key.key == "up";
                let next = match picker.active {
                    // Only an explicit arrow may focus "Not Set" as the sole result.
                    None => picker.edge_choice(up).unwrap_or(0),
                    Some(active) if up => active.checked_sub(1).unwrap_or(end),
                    Some(active) => if active >= end { 0 } else { active + 1 },
                };
                picker.active = Some(next);
                picker.scroll.scroll_to_item(next, ScrollStrategy::Nearest);
                cx.notify();
            }
            "enter" if picker.multiple && (key.modifiers.control || key.modifiers.platform) => self.ozma_apply_array(window, cx),
            "enter" => self.ozma_accept_option(window, cx),
            _ => return false,
        }
        true
    }

    fn ozma_option_row(&self, pos: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref() else { return div().into_any_element() };
        let Some(picker) = &view.picker else { return div().into_any_element() };
        let Some(&i) = picker.filtered.get(pos) else { return div().into_any_element() };
        let choice = &picker.choices[i];
        let p = self.ozma_palette();
        let checked = picker.selected.contains(&choice.value);
        let fill = match &picker.target {
            Control::Field(edit) => view.model_at(edit.scope).and_then(|m| m.mapped(edit.col, "option_variant", &choice.value)),
            Control::Argument { scope, index, .. } => view.arguments_at(*scope).and_then(|a| mapping(&a.fields[*index].info, "option_variant", &choice.value)),
        }.and_then(|v| self.ozma_chip(v, None).edge);
        let mut row = div()
            .id(("ozma-option", i))
            .debug_selector(move || format!("ozma-option-{i}"))
            .role(Role::Button)
            .aria_label(choice.label.clone())
            .flex()
            .items_center()
            .w_full()
            .h(px(32.))
            .gap(px(SMALL))
            .px(px(SMALL))
            .rounded(px(FIELD_RADIUS))
            .cursor_pointer()
            .when(picker.active == Some(pos), |d| d.bg(p.selected))
            .hover(|d| d.bg(p.hover))
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| wb.ozma_toggle_option(i, w, cx)));
        if picker.multiple {
            row = row.child(
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(15.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(p.control)
                    .when(checked, |d| d.border_color(p.accent).bg(p.accent).child(self.icon("check", 14., 13., p.on_accent))),
            );
        }
        if let Some(color) = fill {
            row = row.child(div().size(px(7.)).rounded_full().bg(color));
        }
        row = row.child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .when(choice.value.is_null(), |d| d.text_color(p.muted))
                .child(choice.label.clone()),
        );
        if let Some(id) = choice.value.as_i64() {
            row = row.child(div().text_size(px(12.)).text_color(p.muted).child(format!("#{id}")));
        }
        if checked && !picker.multiple {
            row = row.child(self.icon("check", 16., 15., p.accent));
        }
        row.into_any_element()
    }

    pub(in crate::workbench::ozma) fn ozma_choices(&self, view: &View, picker: &Picker, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let count = picker.filtered.len();
        let loading = matches!(view.phase, Phase::Options);
        let mut popup = div()
            .id("ozma-options")
            .debug_selector(|| "ozma-options".into())
            .role(Role::Group)
            .occlude()
            .w(px((f32::from(window.viewport_size().width) - 40.).clamp(220., 330.)))
            .flex()
            .flex_col()
            .gap(px(TIGHT))
            .bg(p.surface)
            .text_color(p.text)
            .text_size(px(14.))
            .shadow_lg()
            .border_1()
            .border_color(p.border)
            .rounded(px(PANEL_RADIUS))
            .p(px(SMALL))
            .child(div().flex().h(px(32.)).child(self.ozma_input_field(view, window, cx)));
        if loading || count == 0 || picker.error.is_some() {
            let label = picker.error.as_deref().unwrap_or(if loading { "Loading options…" } else { "No matching options" });
            popup = popup.child(div().px(px(SMALL)).py(px(TIGHT)).text_color(p.muted).child(label.to_owned()));
        } else {
            let height = (count as f32 * 33.).min((f32::from(window.viewport_size().height) - 190.).clamp(66., 264.));
            popup = popup.child(
                uniform_list(
                    "ozma-options-list",
                    count,
                    self.ozma_processor(cx, |wb, range: std::ops::Range<usize>, _, cx| range.map(|pos| wb.ozma_option_row(pos, cx)).collect::<Vec<_>>()),
                )
                .track_scroll(&picker.scroll)
                .h(px(height))
                .w_full(),
            );
        }
        if !loading {
            let search = picker.source.is_some() && (view.input.input.value.trim() != picker.search || picker.error.is_some());
            if search || picker.more || picker.multiple {
                let mut footer = div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_end()
                    .border_t_1()
                    .border_color(p.border)
                    .pt(px(TIGHT))
                    .gap(px(TIGHT));
                if !picker.multiple && matches!(picker.record_id(&view.input.input.value), Ok(Some(_))) {
                    footer = footer.child(self.ozma_button("ozma-option-id", "Select by ID", true, cx, |wb, w, cx| wb.ozma_accept_option(w, cx)));
                } else if search || picker.more {
                    let retry = picker.error.is_some();
                    let append = !search || (retry && picker.append_on_retry(&view.input.input.value));
                    let caption = if retry {
                        "Retry"
                    } else if search {
                        "Search Server"
                    } else {
                        "Load More"
                    };
                    footer = footer.child(self.ozma_button("ozma-option-search", caption, false, cx, move |wb, w, cx| wb.ozma_fetch_choices(append, w, cx)));
                }
                if picker.multiple && picker.error.is_none() {
                    if picker.nullable {
                        footer = footer.child(self.ozma_button("ozma-option-unset", "Not Set", false, cx, |wb, w, cx| wb.ozma_finish_picker(Value::Null, None, w, cx)));
                    }
                    footer = footer.child(self.ozma_button("ozma-option-apply", format!("Apply ({})", picker.selected.len()), true, cx, |wb, w, cx| {
                        wb.ozma_apply_array(w, cx)
                    }));
                }
                popup = popup.child(footer);
            }
        }
        popup.into_any_element()
    }
}
