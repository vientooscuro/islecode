use super::{
    Action, AfterSave, Design, Layout, Phase, View, Workbench,
    links::Origin,
    model::{self, Model},
    design::{self, States},
};
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Entry, Event, Item, Kind, QuickInput};
use crate::workbench::dialog_view::{CustomDialog, DialogButton, DialogInput};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, Role, SharedString, Window, div, prelude::*, px};
use serde_json::Value;

pub(super) fn dialog(message: String, detail: String, input: Option<String>, primary: &str) -> CustomDialog {
    CustomDialog {
        icon: "info",
        inputs: input
            .into_iter()
            .map(|value| DialogInput {
                value,
                password: false,
                placeholder: message.clone(),
            })
            .collect(),
        message,
        detail: Some(detail),
        details: Vec::new(),
        checkbox: None,
        checkbox_checked: false,
        buttons: [primary, "Cancel"]
            .map(|label| DialogButton {
                label: label.into(),
                detail: None,
            })
            .into(),
        cancel: Some(1),
    }
}

fn save_prompt(view: &View) -> Option<(CustomDialog, serde_json::Value)> {
    let mut confirms = Vec::new();
    for model in view.models().filter(|m| m.dirty()) {
        for confirm in model.save_confirms() {
            if !confirms.contains(&confirm) {
                confirms.push(confirm);
            }
        }
    }
    let first = *confirms.first()?;
    use model::confirm_text as text;
    let messages = confirms.iter().filter_map(|c| text(c, "message").or_else(|| text(c, "title"))).collect::<Vec<_>>();
    let mut prompt = dialog(
        text(first, "title").unwrap_or("Confirm Changes").into(),
        if messages.is_empty() {
            "Save changes to this UserView?".into()
        } else {
            messages.join("\n")
        },
        None,
        text(first, "okTitle").unwrap_or("Save"),
    );
    prompt.icon = "warning";
    if let Some(label) = text(first, "cancelTitle") {
        prompt.buttons[1].label = label.into();
    }
    Some((prompt, first.clone()))
}

impl View {
    #[cfg(test)]
    pub(in crate::workbench) fn first_shown_row(&self) -> usize {
        self.grid.list.logical_scroll_top().item_ix
    }

    // An empty title attribute is a title the query could not compute, not a request to hide it.
    pub(super) fn page_title(&self) -> &str {
        self.model
            .as_ref()
            .and_then(|m| model::label(&m.attrs["title"]))
            .filter(|title| !title.trim().is_empty())
            .or_else(|| self.route.target.as_ref()?.get("name")?.as_str())
            .unwrap_or(&self.title)
    }

    // Keep the source field in place while a popover owns input. Mutations still check idle().
    pub(super) fn show_controls(&self) -> bool {
        self.idle_except_inspector() || self.edits_in_place() || self.picker.is_some() || self.live.inflight.is_some()
    }
}

impl Workbench {
    pub(super) fn ozma_submit(&mut self, action: Option<AfterSave>, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.input.view.marked.is_none()) else { return };
        let Some((prompt, confirm)) = view.validate_all().ok().and_then(|()| save_prompt(view)) else {
            view.submit(action);
            return;
        };
        let ticket = view.ticket();
        let button = action.as_ref().map(|_| view.button_ticket());
        view.phase = Phase::Confirming;
        let answer = self.show_custom_dialog(prompt, cx);
        self.ozma_tint_dialog(&confirm);
        cx.spawn(async move |wb, cx| {
            let approved = matches!(answer.await,Ok(r) if r.button==0);
            let _ = wb.update(cx, |wb, cx| {
                let active = !wb.ozma.draining() && wb.ozma.selected(ticket.tab);
                let Some(view) = wb.ozma.get_mut(ticket.tab).filter(|v| v.ticket() == ticket && matches!(v.phase, Phase::Confirming)) else {
                    return;
                };
                view.phase = Phase::Idle;
                if approved && wb.workspace_trust.is_trusted() && button.is_none_or(|b| active && view.button_ticket() == b) {
                    view.submit(action);
                } else if let Some(reply) = view.save_result.take() {
                    let _ = reply.send(false);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn ozma_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.idle()) else { return };
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some("Select an Ozma action".into());
        input.set_items(
            view.catalog
                .iter()
                .enumerate()
                .map(|(i, (schema, name))| {
                    Entry::Item(Item {
                        handle: i as i64,
                        label: format!("{schema}.{name}"),
                        ..Item::default()
                    })
                })
                .collect(),
        );
        let id = self.quick_inputs.add(input, Owner::OzmaAction(view.session.clone()));
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
    }

    pub(crate) fn ozma_picker_event(&mut self, id: i64, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Accept(_) => {
                let Some(handle) = self.quick_inputs.get(id).and_then(|input| input.selected_handles().first().copied()) else {
                    return;
                };
                let Some(Owner::OzmaAction(session)) = self.quick_inputs.owner(id) else { return };
                let selected = self.ozma.as_ref().filter(|v| &v.session == session).and_then(|v| v.catalog.get(handle as usize)).cloned();
                self.hide_quick_input_by_id(id, window, cx);
                if let Some((schema, name)) = selected {
                    self.ozma_action_dialog(
                        Action {
                            scope: 0,
                            caption: name.clone(),
                            schema,
                            name,
                            args: serde_json::json!({}),
                            confirm: None,
                        },
                        &Value::Null,
                        Origin::Click(0),
                        window,
                        cx,
                    );
                }
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }

    pub(super) fn ozma_action_dialog(&mut self, mut action: Action, confirm: &Value, origin: Origin, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.parent.is_none() && v.idle()) else {
            return;
        };
        let ticket = view.button_ticket();
        let session = view.session.clone();
        let target = format!("{}.{}", action.schema, action.name);
        let title = model::confirm_text(confirm, "title").unwrap_or(&target);
        let mut detail = view.title.clone();
        if title != target {
            detail.push_str(&format!("\n{target}"));
        }
        if let Some(message) = action.confirm.as_deref() {
            if message != title {
                detail.push_str(&format!("\n{message}"));
            }
        } else {
            detail.push_str(&format!("\nRun {}?", action.caption));
        }
        detail.push_str("\nArguments (JSON)");
        let mut prompt = dialog(
            title.into(),
            detail,
            Some(action.args.to_string()),
            model::confirm_text(confirm, "okTitle").unwrap_or(if view.dirty() { "Save and Run" } else { "Run" }),
        );
        if let Some(label) = model::confirm_text(confirm, "cancelTitle") {
            prompt.buttons[1].label = label.into();
        }
        if matches!(origin, Origin::Result(_)) {
            self.ozma.as_mut().unwrap().phase = Phase::Confirming;
        }
        let answer = self.show_input_dialog(prompt, window, cx);
        self.ozma_tint_dialog(confirm);
        cx.spawn(async move |wb, cx| {
            let result = answer.await.ok().filter(|r| r.button == 0);
            let _ = wb.update(cx, |wb, cx| {
                let Some(view) = wb.ozma.get_mut(ticket.view.tab).filter(|v| v.session == session) else { return };
                if matches!(origin, Origin::Result(_)) {
                    if !matches!(view.phase, Phase::Confirming) {
                        return;
                    }
                    view.phase = Phase::Idle;
                }
                let active = wb.ozma_button_view(ticket).is_some();
                let args = result.as_ref().and_then(|r| r.values.first()).and_then(|s| serde_json::from_str::<Value>(s).ok()).filter(Value::is_object);
                match origin {
                    Origin::Click(scope) => {
                        if !active || result.is_none() {
                            return;
                        }
                        let Some(view) = wb.ozma.as_mut().filter(|v| v.scope_available(scope) && v.can_edit_at(scope)) else { return };
                        if let Some(args) = args {
                            action.scope = scope;
                            action.args = args;
                            wb.ozma_submit(Some(AfterSave::Action(action)), cx);
                        } else {
                            view.status = "Action arguments must be a JSON object.".into();
                        }
                    }
                    Origin::Result(source) => {
                        if !wb.workspace_trust.is_trusted() || wb.ozma.draining() {
                            return;
                        }
                        let Some(view) = wb.ozma.get_mut(ticket.view.tab).filter(|v| v.visible() && v.idle()) else { return };
                        let request = if active && let Some(args) = args {
                            action.args = args;
                            view.action_request(source, action)
                        } else {
                            if active && result.is_some() {
                                view.status.push_str(" Action arguments must be a JSON object.");
                            }
                            view.load()
                        };
                        view.send(request);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn ozma_button(
        &self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        primary: bool,
        cx: &mut Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        self.ozma_button_control(id, label, primary, cx, run).into_any_element()
    }

    pub(super) fn ozma_button_control(
        &self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        primary: bool,
        cx: &mut Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> gpui::Stateful<Div> {
        self.ozma_button_face(id, label, primary)
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| run(wb, window, cx)))
    }

    pub(super) fn ozma_button_face(&self, id: impl Into<SharedString>, label: impl Into<SharedString>, primary: bool) -> gpui::Stateful<Div> {
        let label = label.into();
        self.ozma_button_box(id.into(), label.clone(), primary).child(label)
    }

    pub(super) fn ozma_button_box(&self, id: SharedString, label: SharedString, primary: bool) -> gpui::Stateful<Div> {
        self.ozma_tinted_box(id, label, primary, None)
    }

    pub(super) fn ozma_tinted_box(&self, id: SharedString, label: SharedString, primary: bool, tint: Option<super::colors::Tint>) -> gpui::Stateful<Div> {
        let p = self.ozma_palette();
        let selector = id.clone();
        let add = matches!(id.as_ref(), "ozma-new" | "ozma-add-bottom") || id.ends_with("-create-link");
        let native = self.ozma.as_ref().is_some_and(|v| v.design.native());
        let root_add = native && matches!(id.as_ref(), "ozma-new" | "ozma-create-link");
        let secondary = add && !root_add || id.as_ref() == "ozma-columns";
        let primary = primary && !secondary;
        div()
            .id(id)
            .debug_selector(move || selector.to_string())
            .role(Role::Button)
            .aria_label(label)
            .tab_index(0)
            .flex_none()
            .whitespace_nowrap()
            .px(px(if native { self.button_padding(9., 28.) } else { self.button_padding(11., 32.) }))
            .py(px(if native { 4. } else { 6. }))
            .rounded(px(self.button_radius(if native { 6. } else { 7. })))
            .cursor_pointer()
            .text_size(px(if add && !native { 14. } else { 13. }))
            .font_weight(if add { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
            .when(secondary, |el| {
                el.flex().items_center().gap(px(6.)).border_1().border_color(p.control).bg(p.surface).child(self.icon(
                    if add { "add" } else { "layout-column" },
                    16.,
                    if add { 16. } else { 13. },
                    p.text,
                ))
            })
            .text_color(if primary { p.on_accent } else { p.text })
            .when(primary, |el| el.bg(p.accent))
            .when(primary && p.accent.a == 0., |el| el.border_1().border_color(p.control))
            .when(native, |el| el.focus_visible(move |d| d.border_1().border_color(p.focus)))
            .when_some(tint, |el, tint| {
                el.border_1().border_color(tint.edge.unwrap_or(p.control)).bg(tint.fill.unwrap_or(p.surface)).map(|el| tint.text(el))
            })
            .hover(|el| el.bg(if primary { crate::theme::color_mix(p.accent, 0.9, p.text) } else { tint.and_then(|t| t.hover).unwrap_or(p.selected) }))
            .active(move |el| el.bg(if primary { crate::theme::color_mix(p.accent, 0.8, p.text) } else { p.pressed() }))
    }

    pub(super) fn ozma_selected_actions(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> Div {
        self.ozma_selection_tools(view, model, usize::MAX, false, cx)
    }

    fn ozma_selection_tools(&self, view: &View, model: &Model, shown: usize, compact: bool, cx: &mut Context<Self>) -> Div {
        let scope = model.scope;
        let grid = view.grid_at(scope);
        let mut bar = self.ozma_panel_buttons_shown(view, model, true, shown, cx);
        if grid.can_delete_selected && view.can_edit_at(scope) {
            let (id, label) = if scope == 0 {
                ("ozma-remove-selected", "Delete Selected…")
            } else {
                ("ozma-delete-selected", "Delete Selected")
            };
            let ticket = view.ticket();
            let remove = move |wb: &mut Self, w: &mut Window, cx: &mut Context<Self>| {
                if let Some(view) = wb.ozma.as_ref().filter(|v| v.matches(&ticket) && v.model_at(scope).is_some()) {
                    let rows = view.grid_at(scope).selected.iter().copied().collect();
                    if scope == 0 {
                        wb.ozma_delete_rows(rows, w, cx);
                    } else {
                        wb.ozma_delete_at(scope, rows, w, cx);
                    }
                }
            };
            bar = bar.child(if compact {
                self.ozma_tool_icon(model.ui_id(id), "trash", label, cx, remove)
            } else {
                self.ozma_button_control(model.ui_id(id), label, false, cx, remove)
            });
        }
        bar
    }

    pub(super) fn ozma_icon_button(
        &self,
        id: impl Into<SharedString>,
        icon: &'static str,
        label: &'static str,
        cx: &mut Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> gpui::Stateful<Div> {
        self.ozma_icon_face(id, icon, label)
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| {
                cx.stop_propagation();
                run(wb, w, cx)
            }))
    }

    pub(super) fn ozma_icon_face(&self, id: impl Into<SharedString>, icon: &'static str, label: &'static str) -> gpui::Stateful<Div> {
        let id = id.into();
        let selector = id.clone();
        let p = self.ozma_palette();
        div()
            .id(id)
            .debug_selector(move || selector.to_string())
            .role(Role::Button)
            .aria_label(label)
            .tab_index(0)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .size(px(28.))
            .rounded(px(6.))
            .pressable(&p)
            .focus_ring(&p)
            .child(self.icon(icon, 16., 15., p.muted))
    }

    pub(super) fn ozma_row_tools_at(&self, scope: usize, row: usize, cx: &mut Context<Self>) -> AnyElement {
        self.ozma_row_tools_shown(scope, row, usize::MAX, cx)
    }

    fn ozma_row_tools_shown(&self, scope: usize, row: usize, shown: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref().filter(|v| v.parent.is_none() && v.show_controls()) else {
            return div().into_any_element();
        };
        let Some(model) = view.model_at(scope).filter(|m| row < m.rows.len() && view.can_edit_at(scope) && !m.blank) else {
            return div().into_any_element();
        };
        if model.deleted(row) {
            return self.ozma_button(model.ui_id(format!("ozma-restore-{row}")), "Undo", false, cx, move |wb, _, cx| {
                wb.ozma_restore(scope, row, cx)
            });
        }
        let board_card = view.layout_at(scope) == Layout::Board && view.detail_at(scope).is_none();
        let table_row = !board_card && view.layout_at(scope) != Layout::Form && view.detail_at(scope).is_none();
        let hide_tools = if board_card { model.row_actions[row].is_empty() } else { table_row && !view.grid_at(scope).selected.contains(&row) };
        let contextual = |button: gpui::Stateful<Div>| {
            button.when(hide_tools && view.design.cards() && !self.theme.kind.is_high_contrast(), |d| {
                d.opacity(0.)
                    .group_hover(if board_card { "ozma-card" } else { "ozma-row" }, |d| d.opacity(1.))
                    .focus_visible(|d| d.opacity(1.).bg(self.color("list.focusBackground")))
            })
        };
        let mut bar = if table_row {
            div().flex().items_center().gap(px(2.))
        } else {
            self.ozma_row_actions_shown(view, model, row, shown, cx)
        };
        if table_row && model.attrs["soft_disabled"] != true && model.row_attrs[row]["soft_disabled"] != true {
            bar = bar.child(contextual(self.ozma_icon_button(
                model.ui_id(format!("ozma-open-{row}")),
                "open-preview",
                "Open Record",
                cx,
                move |wb, w, cx| {
                    if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle() && v.can_edit_at(scope)) {
                        if view.expanded_scope() == Some(scope) || scope == 0 || !view.modals.is_empty() {
                            w.focus(&view.focus, cx);
                        }
                        view.set_detail(scope, Some(row));
                        view.load_visible(scope);
                        cx.notify();
                    }
                },
            )));
        }
        if model.can_delete(row) {
            bar = bar.child(contextual(self.ozma_icon_button(
                model.ui_id(format!("ozma-delete-{row}")),
                "trash",
                if model.is_new(row) { "Remove Draft" } else { "Delete Record" },
                cx,
                move |wb, w, cx| wb.ozma_delete_at(scope, vec![row], w, cx),
            )));
        }
        bar.into_any_element()
    }

    fn ozma_toolbar(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let toolbar = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(4.))
            .min_w_0()
            .flex_wrap()
            .py(px(5.))
            .when(view.design.cards() && view.layout == Layout::Table && view.detail.is_none(), |d| {
                d.px(px(12.)).min_h(px(56.))
            });
        let toolbar = self.ozma_context(toolbar, view, false, cx);
        self.ozma_commands(toolbar, view, model, usize::MAX, false, cx)
            .id("ozma-toolbar")
            .role(Role::Toolbar)
            .into_any_element()
    }

    pub(super) fn ozma_context(&self, mut toolbar: Div, view: &View, compact: bool, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        if view.can_reconcile() {
            return toolbar.child(self.ozma_button(
                "ozma-reconcile",
                if view.parent.is_some() {
                    "Return to Parent…"
                } else {
                    "Reload From Server…"
                },
                true,
                cx,
                |wb, w, cx| wb.ozma_reconcile(w, cx),
            ));
        }
        if !view.show_controls() && !matches!(view.phase, Phase::Closed) {
            return toolbar;
        }
        if let Some(parent) = &view.parent {
            if view.show_controls() {
                toolbar = toolbar.child(self.ozma_button("ozma-save-linked", "Save and Select", true, cx, |wb, _, cx| wb.ozma_save_creation(cx)));
            }
            let source = parent.model.as_ref().and_then(|m| model::label(&m.attrs["title"])).unwrap_or(&parent.title);
            return toolbar
                .child(
                    self.ozma_button_control("ozma-cancel-linked", "Cancel", false, cx, |wb, w, cx| {
                        wb.discard_ozma(cx);
                        w.focus(&wb.editor_focus, cx);
                    })
                    .tooltip(self.title_tooltip(format!("Return to {source}"))),
                )
                .when(!compact, |d| {
                    d.child(
                        div()
                            .text_color(p.muted)
                            .truncate()
                            .when(view.design.native(), |d| d.max_w(px(128.)))
                            .child(format!("For {source}")),
                    )
                });
        }
        if view.dirty() {
            if view.show_controls() {
                let title = if view.design.native() {
                    super::chrome::label("Save")
                } else {
                    "Save Changes".into()
                };
                toolbar = toolbar.child(self.ozma_button_control("ozma-save", title, true, cx, |wb, _, cx| drop(wb.save_ozma(cx))).when(
                    view.design.native(),
                    |d| {
                        d.aria_description(super::chrome::label("Unsaved Changes"))
                            .tooltip(self.title_tooltip(super::chrome::label("Save Changes")))
                    },
                ));
            }
            toolbar = toolbar.child(if compact {
                self.ozma_tool_icon("ozma-discard", "discard", "Discard Changes", cx, |wb, _, cx| wb.discard_ozma(cx))
            } else {
                self.ozma_button_control("ozma-discard", super::chrome::label("Discard"), false, cx, |wb, _, cx| wb.discard_ozma(cx))
            });
        }
        toolbar
    }

    pub(super) fn ozma_commands(&self, mut toolbar: Div, view: &View, model: &Model, shown: usize, compact: bool, cx: &mut Context<Self>) -> Div {
        if !view.show_controls() || view.parent.is_some() || view.expanded_scope().is_some() {
            return toolbar;
        }
        let p = self.ozma_palette();
        if view.detail.is_some() {
            if view.offers_source(model) {
                let ticket = view.button_ticket();
                toolbar = toolbar.child(self.ozma_icon_button("ozma-edit-source", "code", "Edit UserView Source", cx, move |wb, _, cx| {
                    wb.ozma_edit_source(ticket, 0, cx);
                }));
            }
            if !view.catalog.is_empty() {
                toolbar = toolbar.child(self.ozma_button("ozma-run", "Run Action…", false, cx, |wb, w, cx| wb.ozma_picker(w, cx)));
            }
            if view.detail_window() && view.show_controls() {
                return toolbar.child(self.ozma_row_tools_shown(0, view.detail.unwrap_or(0), shown, cx));
            }
            if view.route.metadata_only() && view.saves_in_footer() {
                return toolbar;
            }
            toolbar = toolbar.child(self.ozma_button("ozma-done", "Back to View", false, cx, |wb, _, cx| {
                if let Some(view) = wb.ozma.as_mut() {
                    view.set_detail(0, None);
                    cx.notify();
                }
            }));
        } else if !view.grid.selected.is_empty() && view.layout == Layout::Table {
            let count = view.grid.selected.len();
            let label = format!("{count} selected");
            let clear = |wb: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                if let Some(view) = wb.ozma.as_mut() {
                    view.grid.clear_selection();
                    cx.notify();
                }
            };
            toolbar = toolbar
                .child(
                    div()
                        .id("ozma-selected")
                        .flex_none()
                        .text_color(p.link)
                        .px(px(5.))
                        .when(view.design.native(), |d| {
                            d.rounded(px(6.)).bg(p.selected).py(px(3.)).font_weight(FontWeight::MEDIUM)
                        })
                        .aria_label(label.clone())
                        .tooltip(self.title_tooltip(label.clone()))
                        .child(if compact { count.to_string() } else { label }),
                )
                .child(self.ozma_selection_tools(view, model, shown, compact, cx))
                .child(if compact {
                    self.ozma_tool_icon("ozma-unselect", "close", "Clear Selection", cx, clear)
                } else {
                    self.ozma_button_control("ozma-unselect", "Clear Selection", false, cx, clear)
                });
        } else {
            let local_creation = view.route.metadata_only() && model.can_insert();
            if model.has_creation() {
                toolbar = toolbar.child(self.ozma_creation_control(view, model, compact, cx));
            }
            if (local_creation || !model.has_creation() || view.dirty())
                && model.can_insert()
                && !matches!(view.layout, Layout::MultiSelect | Layout::Timeline | Layout::Board)
            {
                let insert = |wb: &mut Self, w: &mut Window, cx: &mut Context<Self>| wb.ozma_insert(Vec::new(), w, cx);
                toolbar = toolbar.child(if view.design.native() {
                    let (title, icon) = if model.has_creation() { ("Add Entry", "insert") } else { ("New Record", "add") };
                    self.ozma_new_face("ozma-new".into(), title, icon, !view.dirty() && !view.saves_in_footer(), compact)
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| insert(wb, w, cx)))
                } else {
                    self.ozma_button_control(
                        "ozma-new",
                        if view.layout == Layout::Table { "Add Entry" } else { "New Record" },
                        !view.dirty(),
                        cx,
                        insert,
                    )
                });
            }
            if model.has_panel() || view.has_view_commands(model, false) {
                toolbar = toolbar.child(self.ozma_panel_buttons_shown(view, model, false, shown, cx));
            }
        }
        if view.layout == Layout::Form && view.detail.is_none() && model.rows.len() == 1 && !model.is_new(0) && !model.deleted(0) && view.design.cards() {
            toolbar = toolbar.child(self.ozma_row_tools_shown(0, 0, shown.saturating_sub(model.ozma_desktop_count()), cx));
        }
        toolbar
    }

    fn ozma_layout_bar(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut bar = div()
            .id("ozma-views")
            .debug_selector(|| "ozma-views".into())
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .overflow_x_scroll()
            .flex_none()
            .text_size(px(12.))
            .py(px(4.));
        if view.detail.is_none() && view.parent.is_none() {
            let original = Layout::from_attrs(&model.attrs);
            for (layout, title) in [
                (Layout::Table, "Table"),
                (Layout::Form, "Form"),
                (Layout::Board, "Board"),
                (Layout::Menu, "Menu"),
                (Layout::Timeline, "Timeline"),
                (Layout::MultiSelect, "Selection"),
            ] {
                if !matches!(layout, Layout::Table | Layout::Form) && layout != original {
                    continue;
                }
                let selected = view.layout == layout;
                bar = bar.child(
                    div()
                        .id(format!("ozma-layout-{title}"))
                        .debug_selector(move || format!("ozma-layout-{title}"))
                        .role(Role::Button)
                        .aria_label(title)
                        .tab_index(0)
                        .cursor_pointer()
                        .px(px(10.))
                        .py(px(5.))
                        .rounded(px(7.))
                        .text_color(if selected { p.link } else { p.muted })
                        .when(selected, |el| el.bg(p.selected))
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                            if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle()) {
                                view.layout = layout;
                                view.range = None;
                                view.grid.columns.layouts = false;
                                view.grid.columns.open = false;
                                view.calendar = None;
                                view.grid.clear_selection();
                                view.load_visible(0);
                                cx.notify();
                            }
                        }))
                        .child(title),
                );
            }
            if view.layout == Layout::Table {
                if view.design.native() && view.width.get() < 640. {
                    bar = bar.child(self.ozma_button("ozma-columns", super::chrome::label("Columns…"), false, cx, |wb, _, cx| {
                        if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle()) {
                            view.grid.columns.open = true;
                            view.grid.columns.layouts = false;
                            cx.notify();
                        }
                    }));
                }
                bar = bar.child(
                    self.ozma_button("ozma-density", if view.compact { "Comfortable" } else { "Compact" }, false, cx, |wb, _, cx| {
                        if let Some(view) = wb.ozma.as_mut() {
                            view.compact = !view.compact;
                            view.grid.list.remeasure();
                            cx.notify();
                        }
                    }),
                );
            }
        }
        let mut styles = div()
            .id("ozma-designs")
            .role(Role::Group)
            .aria_label("Design")
            .flex()
            .items_center()
            .gap(px(2.))
            .p(px(3.))
            .bg(p.header)
            .rounded(px(8.))
            .border_1()
            .border_color(p.border);
        for (design, name) in Design::ALL {
            let selected = view.design == design;
            let id = format!("ozma-design-{}", design.key());
            let focus = self.color("focusBorder");
            styles = styles.child(
                div()
                    .id(id.clone())
                    .debug_selector(move || id.clone())
                    .role(Role::Button)
                    .aria_label(name)
                    .aria_selected(selected)
                    .tab_index(0)
                    .cursor_pointer()
                    .rounded(px(6.))
                    .border_1()
                    .border_color(if selected { p.control } else { gpui::transparent_black().into() })
                    .focus_visible(move |d| d.border_color(focus))
                    .flex()
                    .items_center()
                    .gap(px(design::TIGHT))
                    .px(px(10.))
                    .py(px(3.))
                    .text_color(if selected { p.text } else { p.muted })
                    .when(selected, |d| d.bg(p.surface).font_weight(FontWeight::SEMIBOLD).child(self.icon("check", 14., 13., p.text)))
                    .when(!selected, |d| d.hover(|d| d.bg(p.hover)))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| {
                        wb.ozma_switch_design(design);
                        window.focus(&wb.editor_focus, cx);
                        cx.notify();
                    }))
                    .child(name),
            );
        }
        let web = self.ozma_web_colors();
        let title = super::chrome::label("Use Ozma Web Colors");
        let check = div()
            .id("ozma-web-colors")
            .debug_selector(|| "ozma-web-colors".into())
            .role(Role::CheckBox)
            .aria_label(title.clone())
            .aria_toggled(if web { gpui::Toggled::True } else { gpui::Toggled::False })
            .tooltip(self.title_tooltip(super::chrome::label("Draw every UserView in the colors of the web client's theme. High contrast themes keep their own.")))
            .tab_index(0)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(6.))
            .py(px(4.))
            .rounded(px(6.))
            .border_1()
            .border_color(gpui::transparent_black())
            .focus_visible(move |d| d.border_color(p.focus))
            .hover(|d| d.bg(p.hover))
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                wb.ozma_set_web_colors(!web);
                cx.notify();
            }))
            .child(
                div().size(px(15.)).flex().items_center().justify_center().rounded(px(4.)).border_1()
                    .border_color(if web { p.accent } else { p.control })
                    .when(web, |d| d.bg(p.accent).child(self.icon("check", 13., 12., p.on_accent))),
            )
            .child(title);
        bar = bar.child(
            div()
                .flex()
                .items_center()
                .gap(px(9.))
                .ml_auto()
                .pl(px(8.))
                .child(check)
                .child(div().text_color(p.muted).child("Design"))
                .child(styles),
        );
        bar.into_any_element()
    }

    pub(super) fn ozma_content(&self, view: &View, model: &Model, layout: Layout, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        self.resume_labels(view, model, layout, window, cx);
        match layout {
            Layout::Table => self.ozma_table(view, model, window, cx),
            Layout::Form => self.ozma_form(view, model, window, cx),
            Layout::Board => self.ozma_board(view, model, cx),
            Layout::Timeline => self.ozma_timeline(view, model, window, cx),
            Layout::Menu => self.ozma_menu(view, model, cx),
            Layout::MultiSelect => self.ozma_multiselect(view, model, cx),
        }
    }

    fn ozma_legacy_header(&self, view: &View, layout: Layout, title: &str, window: &Window, cx: &mut Context<Self>) -> (Div, bool) {
        let p = self.ozma_palette();
        let expanded = view.expanded_scope().is_some();
        let mut header = div().flex().items_center().gap(px(8.)).flex_none().min_h(px(36.));
        header = header.children(self.ozma_home_button(view, cx).filter(|_| !expanded));
        if !expanded && view.can_go_back() {
            header = header.child(self.ozma_icon_button("ozma-back", "arrow-left", "Back", cx, |wb, _, cx| wb.ozma_back(cx)));
        }
        if !expanded && !view.dirty() && view.show_controls() && view.model.is_some() {
            let offset = view.route.query.offset;
            header = header.child(self.ozma_icon_button("ozma-reload", "refresh", "Refresh", cx, move |wb, _, cx| wb.ozma_page(0, offset, None, cx)));
        }
        let form = layout == Layout::Form;
        if view.design.cards() && matches!(layout, Layout::Board | Layout::Timeline | Layout::MultiSelect) {
            header = header.child(
                div()
                    .size(px(36.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(10.))
                    .bg(p.selected)
                    .child(self.icon("table", 22., 19., p.accent)),
            );
        }
        let mut heading = div().flex().min_w_0().items_center().gap(px(8.)).child(
            div()
                .min_w_0()
                .truncate()
                .text_size(px(match layout {
                    Layout::Form => 18.,
                    Layout::Timeline | Layout::Board | Layout::MultiSelect => 24.,
                    _ => 20.,
                }))
                .line_height(px(25.))
                .font_weight(FontWeight::BOLD)
                .child(title.to_owned()),
        );
        if let Some(m) = &view.model
            && layout == Layout::Table
        {
            heading = heading.child(
                div()
                    .text_color(p.muted)
                    .font_weight(FontWeight::MEDIUM)
                    .child(format!("{}{}", m.rows.len(), if view.route.query.more { "+" } else { "" })),
            );
        }
        let mut title_area = div().flex().flex_col().flex_1().min_w_0().child(heading);
        if form && view.model.is_some() && view.show_controls() {
            title_area = title_area.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .text_size(px(12.))
                    .text_color(p.muted)
                    .child(
                        div()
                            .size(px(7.))
                            .rounded_full()
                            .bg(if view.dirty() { self.color("editorWarning.foreground") } else { p.accent }),
                    )
                    .child(if view.dirty() { "Unsaved Changes" } else { "All Changes Saved" }),
            );
        }
        header = header.child(title_area);
        let status = if view.cache.stale && view.model.is_some() { Some("Refresh") } else { view.live.status() };
        if let Some(status) = status {
            let compact = window.viewport_size().width < px(580.);
            let live = status == "Live";
            header = header.child(
                div()
                    .id("ozma-realtime")
                    .role(Role::Status)
                    .aria_label(status)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(5.))
                    .w(px(if compact { 12. } else { 110. }))
                    .text_color(p.muted)
                    .text_size(px(12.))
                    .child(div().size(px(7.)).rounded_full().bg(if live { p.link } else { self.color("editorWarning.foreground") }))
                    .when(!compact, |el| el.child(status)),
            );
        }
        if !expanded && let Some(model) = &view.model && view.show_controls() {
            if view.detail.is_none() {
                header = self.ozma_argument_buttons(header, view, model, cx);
            }
            header = header.child(self.ozma_view_options(view, cx));
        }
        let inline_tools = !expanded && layout == Layout::Form
            && view.design.cards()
            && !view.dirty()
            && view.detail.is_none()
            && view.show_controls()
            && window.viewport_size().width > px(820.)
            && view.model.is_some();
        if inline_tools && let Some(model) = &view.model {
            header = header.child(div().max_w(gpui::relative(0.6)).min_w_0().child(self.ozma_toolbar(view, model, cx)));
        }
        (header, inline_tools)
    }

    pub(in crate::workbench) fn ozma_body(&self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref().filter(|v| self.workspace_trust.is_trusted() && self.editors.active_tab().and_then(super::TabId::of) == Some(v.tab)) else {
            return div().p(px(16.)).child("Reopen this UserView from Databases.").into_any_element();
        };
        if view.hidden_until_reload {
            let mut body = div().flex().flex_col().p(px(16.)).gap(px(8.)).child(view.status.clone());
            if view.can_reconcile() && let Some(model) = &view.model {
                body = body.child(self.ozma_toolbar(view, model, cx));
            }
            return body.into_any_element();
        }
        if !self.editor_groups.drawing_inactive {
            self.resume_live(view, window, cx);
            self.place_ozma_frames(view, window, cx);
        }
        self.ozma_refresh_palette();
        let title = match &view.model {
            Some(model) if view.detail_window() => view.window_title(model, view.detail.unwrap_or(0)),
            _ => view.page_title().to_owned(),
        };
        let body = self.ozma_view_body(view, &title, window, cx);
        if view.windowed() {
            self.ozma_modal(view, &title, body, window, cx)
        } else {
            body
        }
    }

    fn ozma_view_body(&self, view: &View, title: &str, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut body = div()
            .id(("ozma-body", view.tab.0))
            .debug_selector(|| "ozma-body".into())
            .when(!view.windowed(), |d| d.track_focus(&view.focus))
            .relative()
            .role(Role::Group)
            .aria_label(title.to_owned())
            .flex()
            .flex_col()
            .when(!view.fits_window(), |d| d.flex_1())
            .min_h_0()
            .min_w_0()
            .overflow_hidden()
            .bg(p.page)
            .text_color(p.text)
            .text_size(px(13.))
            .line_height(px(18.))
            .px(px(if view.design.native() { design::EDGE } else { 22. }))
            .map(|d| if view.design.native() { d.pt(px(design::TIGHT)).pb(px(design::EDGE)) } else { d.py(px(10.)) })
            .gap(px(if view.design.native() { design::SMALL } else { 6. }));
        let layout = if view.detail.is_some() { Layout::Form } else { view.layout };
        let expanded = view.expanded_scope().is_some();
        let native = view.design.native();
        let (header, inline_tools) = if native {
            (self.ozma_chrome(view, layout, title, window, cx), true)
        } else {
            self.ozma_legacy_header(view, layout, title, window, cx)
        };
        body = body.child(header);
        if !expanded && let Some(model) = &view.model
            && view.grid.columns.layouts
            && view.show_controls()
        {
            body = body.child(self.ozma_layout_bar(view, model, cx));
        }
        if (native || view.arguments_at(0).is_some()) && view.model.is_none() && !matches!(view.phase, Phase::Choosing(_)) {
            let body = body.child(self.ozma_unavailable(view, window, cx));
            return self.ozma_overlays(body, view, window, cx);
        }
        let status = if native { &view.status } else { view.activity().unwrap_or(&view.status) };
        // A refused value explains itself next to its field, a window in its footer.
        if !status.is_empty() && !view.edits_in_place() && !view.saves_in_footer() {
            body = body.child(self.ozma_status(view, status, cx));
        }
        if let Phase::Choosing(choice) = &view.phase {
            return body.child(self.ozma_choice_panel(choice, cx)).into_any_element();
        }
        let Some(model) = &view.model else {
            if view.show_controls() {
                if view.offers_closed_source() {
                    let ticket = view.button_ticket();
                    body = body.child(self.ozma_button("ozma-edit-source", "Edit Source", false, cx, move |wb, _, cx| wb.ozma_edit_source(ticket, 0, cx)));
                }
                let offset = view.route.query.offset;
                body = body.child(self.ozma_button("ozma-retry", "Retry", false, cx, move |wb, _, cx| wb.ozma_page(0, offset, None, cx)));
            }
            return body.into_any_element();
        };
        if !expanded && view.detail.is_none() {
            body = body.children(self.ozma_argument_chips(view, model, cx));
        }
        let table_card = view.design.cards() && layout == Layout::Table;
        let mut frame = div()
            .flex()
            .flex_col()
            .when(!view.fits_window(), |d| d.flex_1())
            .min_w_0()
            .min_h_0()
            .when(table_card, |d| {
                d.rounded(px(if view.design.native() { crate::workbench::islands::CARD_RADIUS } else { 14. }))
                    .border_1()
                    .border_color(p.card_border)
                    .bg(p.surface)
                    .overflow_hidden()
            })
            .when(!table_card, |d| d.gap(px(6.)));
        if view.text_edit.is_some() {
            if !view.composing_comment() {
                body = body.children(self.ozma_input(view, window, cx));
                if view.expanded_note() {
                    return body.into_any_element();
                }
            }
        } else if !expanded {
            if layout == Layout::Table && (view.show_controls() || view.search.running == Some(0)) {
                if !native {
                    body = body.child(
                        div()
                            .flex()
                            .flex_none()
                            .items_center()
                            .justify_between()
                            .min_w_0()
                            .gap(px(10.))
                            .child(self.ozma_search(view, model, window, cx))
                            .child(self.ozma_column_options(view, cx)),
                    );
                }
                if view.grid.columns.open {
                    body = body.child(self.ozma_columns(view, model, cx));
                }
            }
            if !inline_tools
                && (view.dirty()
                    || view.uncertain
                    || view.detail.is_some()
                    || model.has_panel()
                    || view.has_view_commands(model, false)
                    || model.has_creation()
                    || layout == Layout::Table && (model.can_insert() || !view.grid.selected.is_empty())
                    || layout == Layout::Form && (model.can_insert() || model.rows.len() == 1))
            {
                frame = frame.child(self.ozma_toolbar(view, model, cx));
            }
        }
        if let Some(panel) = self.ozma_expanded_panel(view, window, cx) {
            if !native && view.text_edit.is_none() && (view.dirty() || view.uncertain) {
                body = body.child(self.ozma_toolbar(view, model, cx));
            }
            return self.ozma_overlays(body.child(panel), view, window, cx);
        }
        let content = if native && layout == Layout::Form && model.rows.is_empty() {
            self.ozma_empty(view, false).into_any_element()
        } else {
            self.ozma_content(view, model, layout, window, cx)
        };
        frame = frame.child(content);
        let query = &view.route.query;
        let table_footer = layout == Layout::Table && (!native || view.grid.pending_search && view.dirty());
        if view.detail.is_none() && (table_footer || query.paginated() || query.more || query.offset > 0) {
            let offset = query.offset;
            let size = query.page_size;
            let count = if model.dirty() { model.rows.len() } else { query.loaded };
            let mut footer = div()
                .id("ozma-footer")
                .flex_none()
                .flex()
                .items_center()
                .min_h(px(if view.design.native() {
                    38.
                } else if view.design.cards() {
                    46.
                } else {
                    31.
                }))
                .when(view.design.cards() && layout == Layout::Table, |d| {
                    d.px(px(14.)).border_t_1().border_color(p.border).bg(p.header)
                })
                .gap(px(8.))
                .text_color(p.muted)
                .text_size(px(12.))
                .when(
                    !native && layout == Layout::Table && view.show_controls() && model.can_insert() && view.grid.selected.is_empty() && !model.has_creation(),
                    |d| d.child(self.ozma_button("ozma-add-bottom", "Add Entry", false, cx, |wb, w, cx| wb.ozma_insert(Vec::new(), w, cx))),
                )
                .child(div().flex_1().truncate().text_right().child(if count == 0 {
                    String::new()
                } else {
                    if view.grid.pending_search && !view.grid.local_filter && layout == Layout::Table && view.dirty() {
                        "Save Changes to Apply Search".to_owned()
                    } else if view.grid.local_filter && layout == Layout::Table {
                        format!("{} of {} Rows on This Page", view.grid.rows.len(), count)
                    } else if offset == 0 && !query.more {
                        format!("Total Rows: {count}")
                    } else {
                        format!("{}–{}  ·  {}", offset + 1, offset + count, view.title)
                    }
                }));
            if !view.dirty() && view.show_controls() {
                if query.paginated() {
                    footer = footer.child(self.ozma_size_button(view, model, cx));
                    if view.grid.sizes_open {
                        frame = frame.child(self.ozma_sizes(view, model, cx));
                    }
                }
                if offset > 0 {
                    footer = footer.child(self.ozma_button("ozma-prev", "Previous", false, cx, move |wb, _, cx| wb.ozma_page(0, offset.saturating_sub(size), None, cx)));
                }
                if view.shows_load_more() {
                    let label = if view.grid.failed.is_some() { "Retry" } else { "Load More" };
                    footer = footer.child(self.ozma_button("ozma-load-more", label, false, cx, |wb, _, cx| wb.ozma_load_more(0, cx)));
                } else if query.more && !query.can_append() {
                    footer = footer.child(self.ozma_button("ozma-next", "Next", false, cx, move |wb, _, cx| wb.ozma_page(0, offset + size, None, cx)));
                }
            }
            frame = frame.child(footer);
        }
        self.ozma_overlays(body.child(frame), view, window, cx)
    }

    fn ozma_overlays(&self, mut body: gpui::Stateful<Div>, view: &View, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        body = body.children(self.ozma_argument_panel(view, window, cx));
        if let Some(inspector) = &view.inspector {
            body = body.child(self.ozma_inspector(inspector, cx));
        } else if let Some(select) = &view.selection {
            body = body.child(self.ozma_overlay(self.ozma_selection(view, select, window, cx), cx));
        } else if let Some(picker) = &view.picker {
            body = body.child(self.ozma_popover(view, self.ozma_choices(view, picker, window, cx), cx));
        } else if let Some(cal) = &view.calendar {
            body = body.child(self.ozma_popover(view, self.ozma_calendar(cal, cx), cx));
        }
        body.into_any_element()
    }

    fn ozma_popover(&self, view: &View, content: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        use gpui::{Anchor, Bounds, MouseButton, anchored, deferred, point, size};
        let origin = point((view.anchor.x - px(65.)).max(px(8.)), (view.anchor.y - px(14.)).max(px(8.)));
        let target = Bounds::new(origin, size(px(1.), px(28.)));
        let panel = div().id("ozma-flyout").occlude().on_click(|_, _, cx| cx.stop_propagation()).child(content);
        div()
            .id("ozma-dismiss")
            .absolute()
            .inset_0()
            .occlude()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(self.ozma_listener(cx, |wb, _: &ClickEvent, w, cx| {
                cx.stop_propagation();
                wb.ozma_close_overlay(w, cx);
            }))
            .child(deferred(anchored().attach(target, Anchor::BottomLeft).offset(point(px(0.), px(4.))).child(panel)).with_priority(2))
            .into_any_element()
    }

    fn ozma_overlay(&self, content: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        div()
            .id("ozma-overlay")
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .items_start()
            .justify_center()
            .pt(px(54.))
            .pb(px(12.))
            .bg(gpui::rgba(0x10152033))
            .overflow_y_scroll()
            .on_mouse_down(gpui::MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(self.ozma_listener(cx, |wb, _: &ClickEvent, w, cx| {
                cx.stop_propagation();
                wb.ozma_close_overlay(w, cx);
            }))
            .child(div().id("ozma-popup").on_click(|_, _, cx| cx.stop_propagation()).child(content))
            .into_any_element()
    }
}
