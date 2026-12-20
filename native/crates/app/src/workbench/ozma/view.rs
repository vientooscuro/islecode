use super::{Action, PAGE, Phase, Workbench};
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Entry, Event, Item, Kind, QuickInput};
use crate::workbench::dialog_view::{CustomDialog, DialogButton, DialogInput};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, SharedString, Window, div, prelude::*, px, uniform_list};
use serde_json::Value;
use std::ops::Range;

const WIDTH: f32 = 190.;

fn dialog(message: String, detail: String, input: Option<String>, primary: &str) -> CustomDialog {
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

impl Workbench {
    fn ozma_cell_dialog(&mut self, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.idle()) else { return };
        let Some(model) = &view.model else { return };
        let cell = &model.rows[row][col];
        if !cell.editable {
            return;
        }
        let mut prompt = dialog(
            model.columns[col].clone(),
            format!("{} · Row {} · {}", view.title, view.offset + row + 1, cell.hint()),
            Some(model.input(row, col)),
            "Apply",
        );
        if cell.nullable {
            prompt.checkbox = Some("Set to NULL".into());
        }
        let session = view.session.clone();
        let revision = view.revision;
        let answer = self.show_input_dialog(prompt, window, cx);
        cx.spawn(async move |wb, cx| {
            let Ok(result) = answer.await else { return };
            if result.button != 0 {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                let Some(view) = wb.ozma.as_mut().filter(|v| v.session == session && v.revision == revision && v.idle()) else {
                    return;
                };
                let Some(model) = &mut view.model else { return };
                let Some(input) = result.values.first() else { return };
                view.status = model.edit(row, col, (!result.checkbox_checked).then_some(input.as_str())).err().unwrap_or_default();
                cx.notify();
            });
        })
        .detach();
    }

    fn ozma_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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
                            caption: name.clone(),
                            schema,
                            name,
                            args: serde_json::json!({}),
                            confirm: None,
                        },
                        window,
                        cx,
                    );
                }
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }

    fn ozma_action_dialog(&mut self, mut action: Action, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.idle()) else { return };
        let session = view.session.clone();
        let revision = view.revision;
        let detail = format!("{}\n{}\nArguments (JSON)", view.title, action.confirm.as_deref().unwrap_or("Run this server action?"));
        let prompt = dialog(
            format!("{}.{}", action.schema, action.name),
            detail,
            Some(action.args.to_string()),
            if view.dirty() { "Save and Run" } else { "Run" },
        );
        let answer = self.show_input_dialog(prompt, window, cx);
        cx.spawn(async move |wb, cx| {
            let Ok(result) = answer.await else { return };
            if result.button != 0 {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                if !wb.workspace_trust.is_trusted() {
                    return;
                }
                let Some(view) = wb.ozma.as_mut().filter(|v| v.session == session && v.revision == revision && v.idle()) else {
                    return;
                };
                match result.values.first().and_then(|s| serde_json::from_str::<Value>(s).ok()).filter(Value::is_object) {
                    Some(args) => {
                        action.args = args;
                        view.submit(Some(action));
                    }
                    None => view.status = "Action arguments must be a JSON object.".into(),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn ozma_button(
        &self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        primary: bool,
        cx: &mut Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        div()
            .id(id.into())
            .flex_none()
            .px(px(11.))
            .py(px(5.))
            .rounded(px(5.))
            .cursor_pointer()
            .text_color(self.color(if primary { "button.foreground" } else { "foreground" }))
            .when(primary, |el| el.bg(self.color("button.background")))
            .hover(|el| el.bg(self.color(if primary { "button.hoverBackground" } else { "toolbar.hoverBackground" })))
            .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| run(wb, window, cx)))
            .child(label.into())
            .into_any_element()
    }

    fn ozma_actions(&self, row: Option<usize>, actions: &[Action], cx: &mut Context<Self>) -> Div {
        let mut bar = div().flex().flex_none().items_center().gap(px(4.));
        for (i, action) in actions.iter().enumerate() {
            let action = action.clone();
            bar = bar.child(
                self.ozma_button(format!("ozma-action-{row:?}-{i}"), action.caption.clone(), false, cx, move |wb, window, cx| {
                    wb.ozma_action_dialog(action.clone(), window, cx)
                }),
            );
        }
        bar
    }

    fn ozma_row(&self, row: usize, cx: &mut Context<Self>) -> Div {
        let Some(view) = &self.ozma else { return div() };
        let Some(model) = &view.model else { return div() };
        let Some(cells) = model.rows.get(row) else { return div() };
        let mut result = div()
            .flex()
            .flex_none()
            .border_b_1()
            .border_color(self.color("panel.border"))
            .when(model.form, |el| el.flex_col().gap(px(8.)).p(px(18.)))
            .when(!model.form, |el| el.h(px(36.)).items_center().hover(|e| e.bg(self.color("list.hoverBackground"))))
            .child(
                div()
                    .w(px(56.))
                    .px(px(10.))
                    .flex_none()
                    .text_color(self.color("descriptionForeground"))
                    .child((row + view.offset + 1).to_string()),
            );
        for (col, cell) in cells.iter().enumerate() {
            let editable = cell.editable && view.idle();
            let value = div()
                .id(("ozma-value", row * model.columns.len() + col))
                .flex()
                .items_center()
                .min_w_0()
                .h(px(32.))
                .px(px(10.))
                .gap(px(6.))
                .flex_none()
                .when(!model.form, |el| el.w(px(WIDTH)))
                .when(model.form, |el| el.flex_1().rounded(px(5.)).bg(self.color("input.background")))
                .when(cell.dirty, |el| {
                    el.bg(self.color("list.inactiveSelectionBackground"))
                        .text_color(self.color("gitDecoration.modifiedResourceForeground"))
                })
                .when(editable, |el| {
                    el.cursor_pointer()
                        .hover(|e| e.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_cell_dialog(row, col, window, cx)))
                })
                .child(div().flex_1().min_w_0().truncate().child(cell.display.clone()))
                .when(editable, |el| {
                    el.child(self.icon(if cell.dirty { "circle-filled" } else { "edit" }, 14., 12., self.color("descriptionForeground")))
                });
            result = if model.form {
                result.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .child(
                            div()
                                .w(px(WIDTH))
                                .truncate()
                                .text_color(self.color("descriptionForeground"))
                                .child(model.columns[col].clone()),
                        )
                        .child(value),
                )
            } else {
                result.child(value)
            };
        }
        result.child(self.ozma_actions(Some(row), &model.row_actions[row], cx))
    }

    fn ozma_page(&mut self, offset: usize, cx: &mut Context<Self>) {
        if let Some(view) = &mut self.ozma
            && view.idle()
            && !view.dirty()
        {
            view.status.clear();
            let request = view.load(offset);
            view.send(request);
            cx.notify();
        }
    }

    pub(in crate::workbench) fn ozma_body(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut body = div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .bg(self.color("editor.background"))
            .text_color(self.color("foreground"))
            .text_size(px(13.))
            .line_height(px(18.));
        let Some(view) = &self.ozma else {
            return body.child("Reopen this UserView from Databases.").into_any_element();
        };
        let offset = view.offset;
        let mut toolbar = div()
            .id("ozma-toolbar")
            .flex()
            .flex_none()
            .items_center()
            .gap(px(6.))
            .overflow_x_scroll()
            .p(px(10.))
            .border_b_1()
            .border_color(self.color("panel.border"))
            .child(self.icon("database", 24., 18., self.color("textLink.foreground")))
            .child(div().flex_none().font_weight(FontWeight::SEMIBOLD).child(view.title.clone()));
        if matches!(view.phase, Phase::Closed) && view.dirty() {
            toolbar = toolbar.child(self.ozma_button("ozma-discard", "Discard", false, cx, |wb, _, cx| wb.discard_ozma(cx)));
        }
        if view.idle() {
            if view.dirty() {
                toolbar = toolbar
                    .child(self.ozma_button("ozma-save", "Save Changes", true, cx, |wb, _, cx| {
                        drop(wb.save_ozma(cx));
                    }))
                    .child(self.ozma_button("ozma-discard", "Discard", false, cx, |wb, _, cx| wb.discard_ozma(cx)));
            } else {
                toolbar = toolbar.child(self.ozma_button("ozma-reload", "Refresh", false, cx, move |wb, _, cx| wb.ozma_page(offset, cx)));
                if offset > 0 {
                    toolbar = toolbar.child(self.ozma_button("ozma-prev", "Previous", false, cx, move |wb, _, cx| wb.ozma_page(offset.saturating_sub(PAGE), cx)));
                }
                if view.more {
                    toolbar = toolbar.child(self.ozma_button("ozma-next", "Next", false, cx, move |wb, _, cx| wb.ozma_page(offset + PAGE, cx)));
                }
            }
            if !view.catalog.is_empty() {
                toolbar = toolbar.child(self.ozma_button("ozma-run", "Run Action…", false, cx, |wb, window, cx| wb.ozma_picker(window, cx)));
            }
            if let Some(model) = &view.model {
                toolbar = toolbar.child(self.ozma_actions(None, &model.actions, cx)).child(self.ozma_button(
                    "ozma-layout",
                    if model.form { "Table" } else { "Form" },
                    false,
                    cx,
                    |wb, _, cx| {
                        if let Some(model) = wb.ozma.as_mut().and_then(|v| v.model.as_mut()) {
                            model.form = !model.form;
                            cx.notify();
                        }
                    },
                ));
            }
        }
        body = body.child(toolbar);
        let status = match view.phase {
            Phase::Loading(_) => "Loading…",
            Phase::Running => "Running action…",
            Phase::Saving(_) => "Saving…",
            _ => view.status.as_str(),
        };
        if !status.is_empty() {
            body = body.child(div().p(px(10.)).max_h(px(100.)).id("ozma-status").overflow_y_scroll().child(status.to_owned()));
        }
        let Some(model) = &view.model else { return body.into_any_element() };
        let count = model.rows.len();
        if count == 0 {
            return body.child(div().p(px(20.)).child("No records")).into_any_element();
        }
        if model.form {
            return body
                .child(
                    div()
                        .id("ozma-forms")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .children((0..count).map(|row| self.ozma_row(row, cx))),
                )
                .into_any_element();
        }
        let header = div()
            .flex()
            .flex_none()
            .bg(self.color("sideBar.background"))
            .font_weight(FontWeight::SEMIBOLD)
            .child(div().w(px(56.)).px(px(10.)).py(px(7.)).child("#"))
            .children(
                model
                    .columns
                    .iter()
                    .map(|title| div().w(px(WIDTH)).flex_none().px(px(10.)).py(px(7.)).truncate().child(title.clone())),
            );
        let rows = uniform_list(
            "ozma-rows",
            count,
            cx.processor(|wb, range: Range<usize>, _, cx| range.map(|i| wb.ozma_row(i, cx)).collect::<Vec<_>>()),
        )
        .size_full();
        let width = 56. + WIDTH * model.columns.len() as f32 + model.row_actions.iter().map(|a| a.len()).max().unwrap_or(0) as f32 * 160.;
        body.child(
            div().id("ozma-table").flex_1().min_h_0().overflow_x_scroll().child(
                div()
                    .flex()
                    .flex_col()
                    .w(px(width))
                    .min_w_full()
                    .h_full()
                    .child(header)
                    .child(div().flex_1().min_h_0().child(rows)),
            ),
        )
        .into_any_element()
    }
}
