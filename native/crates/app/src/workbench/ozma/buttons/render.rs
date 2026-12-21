//! UserViewCommon.vue and Form.vue. Keep projected controls in their Islands
//! surface. Only an explicit user gesture can dispatch a button.
use super::{BUTTON_WIDTH, Button, ButtonTicket, INLINE, Key, Kind, Model, Source, View, menu::Dropdown};
use super::super::{Workbench, model, view, widgets};
use crate::workbench::hover::{HoverContent, HoverOptions};
use gpui::{AnyElement, Context, Div, Stateful, Window, div, prelude::*, px};
use serde_json::Value;

impl Model {
    pub(super) fn button_title<'a>(&'a self, button: Button<'a>) -> &'a str {
        let caption = self.button_caption(button.raw);
        if !caption.is_empty() {
            return caption;
        }
        self.user_label(&button.raw["tooltip"])
            .or_else(|| self.user_label(&button.raw["action"]["name"]))
            .or_else(|| self.user_label(&button.raw["ref"]["name"]))
            .unwrap_or(if button.kind == Kind::Group { "Actions" } else { "Open" })
    }
}

impl View {
    fn create_in_tab(&self, scope: usize) -> bool {
        self.dirty() || scope == 0 && self.route.metadata_only() && self.model.as_ref().is_some_and(Model::can_insert)
    }
}

fn bar() -> Div {
    div().flex().min_w_0().flex_wrap().items_center().gap(px(4.))
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_panel_buttons(&self, view: &View, model: &Model, selection: bool, cx: &mut Context<Self>) -> Div {
        let scope = model.scope;
        let panel = if view.can_edit_at(scope) { &model.panel } else { &super::Panel::default() };
        let keys = if selection { &panel.selection } else { &panel.desktop };
        let mut controls = bar();
        for (index, key) in keys.iter().take(INLINE).enumerate() {
            if let Some(button) = key.get(model) {
                let id = if selection { format!("ozma-action-None-{index}") } else { format!("ozma-panel-{}", key.index) };
                controls = controls.child(self.ozma_projected_button(model, button, model.ui_id(id), true, cx));
            }
        }
        if keys.len() > INLINE || !panel.more.is_empty() || selection && (!panel.desktop.is_empty() || model.has_creation())
            || view.has_view_commands(model, selection)
        {
            let face = self.ozma_icon_face(model.ui_id("ozma-actions"), "ellipsis", "More Actions");
            controls = controls.child(self.ozma_dropdown(face, scope, Dropdown::More { selection, shown: INLINE }, cx));
        }
        controls
    }

    pub(in crate::workbench::ozma) fn ozma_row_actions(&self, view: &View, model: &Model, row: usize, cx: &mut Context<Self>) -> Div {
        let mut controls = bar();
        let scope = model.scope;
        if !view.can_edit_at(scope) || model.attrs["soft_disabled"] == true || model.row_attrs[row]["soft_disabled"] == true {
            return controls;
        }
        let count = model.row_actions[row].len();
        for index in 0..count.min(INLINE) {
            if let Some(button) = model.row_button(row, index) {
                let id = model.ui_id(format!("ozma-action-Some({row})-{index}"));
                controls = controls.child(self.ozma_projected_button(model, button, id, true, cx));
            }
        }
        if count > INLINE {
            let face = self.ozma_icon_face(model.ui_id(format!("ozma-row-actions-{row}")), "ellipsis", "More Row Actions");
            controls = controls.child(self.ozma_dropdown(face, scope, Dropdown::Row { row, shown: INLINE }, cx));
        }
        controls
    }

    pub(in crate::workbench::ozma) fn ozma_cell_buttons(&self, model: &Model, row: usize, col: usize, id: &str, enabled: bool, cx: &mut Context<Self>) -> AnyElement {
        let mut controls = bar().gap(px(8.));
        for button in model.cell_buttons(row, col).filter(|b| b.available()) {
            controls = controls.child(self.ozma_projected_button(model, button, format!("{id}-{}", button.index), enabled, cx));
        }
        controls.into_any_element()
    }

    pub(in crate::workbench::ozma) fn ozma_form_buttons(&self, view: &View, model: &Model, row: usize, index: usize, cx: &mut Context<Self>) -> Div {
        let enabled = view.idle_except_inspector() && model.attrs["soft_disabled"] != true && model.row_attrs[row]["soft_disabled"] != true
            && widgets::enabled_link(&model.attrs["form_buttons"][index]);
        let mut controls = bar().w_full().gap(px(8.)).py(px(6.));
        for button in model.buttons_from(Source::Form(row, index)).filter(|b| b.available()) {
            let id = model.ui_id(format!("ozma-form-buttons-{row}-{index}-{}", button.index));
            controls = controls.child(self.ozma_projected_button(model, button, id, enabled, cx));
        }
        controls
    }

    pub(in crate::workbench::ozma) fn ozma_creation_button(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let id = model.ui_id("ozma-create-link");
        if let Some(button) = model.panel.create_link.and_then(|key| key.get(model)) {
            let title = if view.create_in_tab(scope) && button.kind == Kind::Query { "New Record in New Tab" } else { "New Record" };
            if !button.enabled() {
                return div().text_color(self.ozma_palette().muted).child(title).into_any_element();
            }
            return self.ozma_button_link(self.ozma_button_face(id, title, true), scope, button.key(), cx).into_any_element();
        }
        let face = self.ozma_button_face(id, "New Record", true).child(self.icon("chevron-down", 14., 12., self.ozma_palette().text));
        self.ozma_dropdown(face, scope, Dropdown::Create, cx).into_any_element()
    }

    fn ozma_projected_button(&self, model: &Model, button: Button<'_>, id: String, enabled: bool, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let caption = model.button_caption(button.raw);
        let icon = widgets::button_icon(button.raw);
        let title = model.button_title(button);
        let compact = matches!(button.source, Source::Panel | Source::Row(..));
        let enabled = enabled && button.enabled() && (button.kind != Kind::Action || self.ozma.as_ref().is_some_and(|v| v.can_edit_at(model.scope) && v.parent.is_none()));
        let primary = button.raw["variant"] == "primary" && enabled;
        let color = if !enabled { p.muted } else if primary { p.on_accent } else { p.link };
        let body = div()
            .flex()
            .items_center()
            .min_w_0()
            .max_w_full()
            .gap(px(5.))
            .when_some(icon, |el, name| el.child(self.icon(name, 16., 14., color)))
            .when(!caption.is_empty(), |el| el.child(div().min_w_0().truncate().child(caption.to_owned())))
            .when(button.kind == Kind::Group, |el| el.child(self.icon("chevron-down", 12., 12., color)));
        if !enabled {
            return body
                .when(compact, |el| el.max_w(px(BUTTON_WIDTH)))
                .px(px(8.)).py(px(4.)).text_color(p.muted).into_any_element();
        }
        let tip = model.user_label(&button.raw["tooltip"]).or_else(|| (compact || caption.is_empty()).then_some(title));
        let face = self.ozma_button_box(id.into(), title.to_owned().into(), primary)
            .flex()
            .max_w_full()
            .when(compact, |el| el.max_w(px(BUTTON_WIDTH)))
            .when(matches!(button.source, Source::Cell(..)), |el| el.px(px(8.)))
            .child(body)
            .when_some(tip, |el, tip| {
                el.relative().child(self.hover_target("ozma-button-tip", HoverContent::Text(tip.to_owned()), HoverOptions::mouse()))
            });
        if button.kind == Kind::Group {
            self.ozma_dropdown(face, model.scope, Dropdown::Group(button.key()), cx).into_any_element()
        } else {
            self.ozma_button_link(face, model.scope, button.key(), cx).into_any_element()
        }
    }

    fn ozma_button_link(&self, face: Stateful<Div>, scope: usize, key: Key, cx: &Context<Self>) -> Stateful<Div> {
        self.ozma_routed_control(
            face,
            scope,
            key.source.field(),
            move |view| view.resolve_button(scope, key, &[]),
            move |wb, link, in_tab, window, cx| wb.ozma_activate_button(scope, key.source, link, in_tab, window, cx),
            cx,
        )
    }

    pub(super) fn ozma_activate_button(&mut self, scope: usize, source: Source, link: Value, in_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref() else { return };
        let ticket = view.button_ticket();
        if self.ozma_button_view(ticket).is_none() {
            return;
        }
        if let Some(action) = model::action(&link) {
            self.ozma_action_dialog(action, &link["confirm"], super::super::links::Origin::Click(scope), window, cx);
            return;
        }
        let modifiers = window.modifiers();
        let modified = if cfg!(target_os = "macos") { modifiers.platform } else { modifiers.control };
        let in_tab = (in_tab || modified || source.creation() && view.create_in_tab(scope)) && view.link_route(scope, &link, source.field()).is_some();
        let confirm = &link["confirm"];
        if !confirm.is_object() && confirm != true {
            self.ozma_follow_button(ticket, scope, source, link, in_tab, window, cx);
            return;
        }
        let mut prompt = view::dialog(
            model::confirm_text(confirm, "title").unwrap_or("Confirm").into(),
            model::confirm_text(confirm, "message").unwrap_or("Continue?").into(),
            None,
            model::confirm_text(confirm, "okTitle").unwrap_or("Continue"),
        );
        if let Some(label) = model::confirm_text(confirm, "cancelTitle") {
            prompt.buttons[1].label = label.into();
        }
        let answer = self.show_custom_dialog(prompt, cx);
        cx.spawn_in(window, async move |wb, cx| {
            if matches!(answer.await, Ok(result) if result.button == 0) {
                let _ = wb.update_in(cx, |wb, window, cx| {
                    wb.ozma_follow_button(ticket, scope, source, link, in_tab, window, cx);
                });
            }
        }).detach();
    }

    fn ozma_follow_button(&mut self, ticket: ButtonTicket, scope: usize, source: Source, link: Value, in_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.ozma_button_view(ticket).is_none() {
            return;
        }
        if link["document_template"].is_object() {
            self.ozma_document(scope, link, cx);
        } else if in_tab {
            self.ozma_link_in_tab(ticket.view, scope, &link, source.field(), cx);
        } else {
            self.ozma_link_at(scope, link, source.field(), window, cx);
        }
    }
}
