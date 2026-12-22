//! HeaderPanel.vue filters and form modes, ArgumentEditor.vue field list.
use super::{FINDABLE, Layout, Model, View, Workbench, model};
use crate::{menus::MenuAction, workbench::ozma::{TabId, nested::scoped_id}};
use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, FontWeight, MouseButton, Role, Window, div, prelude::*, px, uniform_list};

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_argument_buttons(&self, header: Div, view: &View, model: &Model, cx: &mut Context<Self>) -> Div {
        self.ozma_argument_controls(header, view, model, None, cx).0
    }

    pub(in crate::workbench::ozma) fn ozma_argument_controls(
        &self,
        mut header: Div,
        view: &View,
        model: &Model,
        // The widest form mode and whether the bar is short of room.
        root: Option<(f32, bool)>,
        cx: &mut Context<Self>,
    ) -> (Div, f32) {
        let scope = model.scope;
        let Some(args) = view.arguments_at(scope).filter(|_| !view.page_dirty(scope)) else {
            return (header, 0.);
        };
        let mut reserved = 0.;
        if view.layout_at(scope) == Layout::Form && !args.choices.is_empty() {
            let mut modes = div().flex().flex_none().items_center().gap(px(4.));
            for (value, caption) in &args.choices {
                if model.form_mode.as_deref() == Some(value) {
                    continue;
                }
                let value = value.clone();
                let mode = self.ozma_button_control(model.ui_id(format!("ozma-form-mode-{value}")), caption.clone(), false, cx, move |wb, _, cx| {
                    if let Some(view) = wb.ozma.as_mut() {
                        view.change_form_mode(scope, &value, cx);
                    }
                });
                if let Some((limit, _)) = root {
                    reserved = limit;
                    modes = modes.child(mode.max_w(px(limit)).truncate().tooltip(self.title_tooltip(caption.clone())));
                } else {
                    header = header.child(mode);
                }
            }
            if reserved > 0. {
                // Only the mode choices scroll. Filters and mutations stay reachable.
                header = header.child(modes.id("ozma-form-modes").max_w(px(reserved)).overflow_x_scroll());
            }
        }
        if args.has_editor(view.design) {
            let p = self.ozma_palette();
            let count = args.set(view.args_at(scope)).count();
            let short = root.is_some_and(|(_, short)| short);
            let title = super::super::chrome::label("Filters");
            let hint = if count == 0 { title.clone() } else { args.summary(view.args_at(scope)) };
            let button = self
                .ozma_button_box(model.ui_id("ozma-filters").into(), title.clone().into(), false)
                .aria_description(hint.clone())
                .tooltip(self.title_tooltip(hint))
                .flex()
                .items_center()
                .gap(px(6.))
                .border_1()
                .border_color(p.control)
                .bg(if view.filters_open() { p.selected } else { p.surface })
                .child(self.icon("filter", 15., 14., if count == 0 { p.muted } else { p.link }))
                .when(!short, |d| d.child(title))
                .when(count > 0, |d| {
                    d.child(
                        div()
                            .debug_selector(|| "ozma-filters-count".into())
                            .min_w(px(17.))
                            .px(px(4.))
                            .rounded_full()
                            .text_center()
                            .text_size(px(11.))
                            .line_height(px(17.))
                            .bg(p.accent)
                            .text_color(p.on_accent)
                            .child(count.to_string()),
                    )
                })
                .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_open_filters(scope, window, cx)));
            header = header.child(button);
        }
        (header, reserved)
    }

    pub(in crate::workbench::ozma) fn ozma_argument_chips(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> Option<AnyElement> {
        let scope = model.scope;
        let args = view
            .arguments_at(scope)
            .filter(|a| !a.chips.is_empty() && (a.show_button || view.design.cards()))?;
        let p = self.ozma_palette();
        let editable = !view.page_dirty(scope);
        let mut bar = div()
            .id(model.ui_id("ozma-argument-chips"))
            .flex()
            .items_center()
            .gap(px(5.))
            .flex_none()
            .min_w_0()
            .overflow_x_scroll()
            .px(px(5.))
            .py(px(2.));
        for &i in &args.chips {
            let arg = &args.fields[i];
            let id = model.ui_id(format!("ozma-argument-chip-{}", arg.name));
            let remove = editable && args.allows(i);
            let label = args.chip_label(i);
            let mut chip = div()
                .id(id.clone())
                .debug_selector(move || id.clone())
                .flex()
                .items_center()
                .flex_none()
                .rounded_full()
                .bg(p.selected)
                .border_1()
                .border_color(p.control)
                .gap(px(5.))
                .px(px(8.))
                .h(px(25.))
                .max_w(px(254.))
                .text_size(px(12.))
                .child(div().min_w_0().truncate().child(label.clone()))
                .tooltip(self.title_tooltip(label.clone()));
            if remove {
                chip = chip
                    .role(Role::Button)
                    .aria_label(format!("Remove Filter {label}"))
                    .tab_index(0)
                    .cursor_pointer()
                    .hover(|el| el.border_color(p.focus))
                    .child(self.icon("close", 13., 12., p.muted))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| wb.ozma_remove_filter(scope, i, cx)));
            }
            bar = bar.child(chip);
        }
        Some(bar.into_any_element())
    }

    pub(in crate::workbench::ozma) fn ozma_open_filters(&mut self, scope: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        if !view.begin_filters(scope, cx) {
            return;
        }
        // A long list starts at its search, so that a filter is a few keys away.
        let long = view.arguments_at(scope).is_some_and(|args| args.visible.len() > FINDABLE);
        window.focus(if long { &view.input.focus } else { &self.editor_focus }, cx);
        cx.notify();
    }

    /// Focuses the value that a view waits for, unless the person is somewhere else by now.
    pub(in crate::workbench::ozma) fn ozma_reveal_argument(&mut self, tab: TabId, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let free = window.focused(cx).is_none() || self.editor_focus.is_focused(window);
        let selected = self.ozma.selected(tab);
        let Some(view) = self.ozma.get_mut(tab).filter(|v| selected && (free || v.focus.contains_focused(window, cx) || v.input.focus.is_focused(window))) else { return };
        let Some(arg) = view.arguments_at(0).filter(|args| args.allows(index)).map(|args| &args.fields[index]) else { return };
        if matches!(arg.kind()["type"].as_str(), Some("string" | "int" | "decimal" | "uuid" | "json" | "interval")) {
            view.type_argument(0, index, window, cx);
        }
    }

    fn ozma_choose_op(&mut self, scope: usize, index: usize, position: gpui::Point<gpui::Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.can_filter(scope) && v.filters_open()) else { return };
        let Some(column) = view.arguments_at(scope).and_then(|args| args.fields.get(index)?.column.as_deref()) else { return };
        let (ticket, ops) = (view.ticket(), column.ops);
        let actions = ops
            .iter()
            .enumerate()
            .map(|(i, &op)| MenuAction::Command { id: format!("ozma.filterOperator.{i}"), title: column.title(op).into(), enabled: true, checked: op == column.op, alt: None })
            .collect();
        self.show_dropdown_menu_actions(actions, &Default::default(), Bounds::new(position, Default::default()), Vec::new(), window, cx);
        if let Some(menu) = &mut self.context_menu {
            menu.item_runs = ops
                .iter()
                .enumerate()
                .map(|(i, &op)| {
                    let run: std::rc::Rc<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)> = std::rc::Rc::new(move |wb, _, cx| {
                        if let Some(view) = wb.ozma.as_mut().filter(|v| v.ticket() == ticket) {
                            view.choose_op(scope, index, op, cx);
                            cx.notify();
                        }
                    });
                    (format!("ozma.filterOperator.{i}"), run)
                })
                .collect();
        }
    }

    /// The form over the page it filters.
    pub(in crate::workbench::ozma) fn ozma_argument_panel(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let scope = view.filters.as_ref().filter(|e| e.open)?.scope;
        view.model_at(scope)?;
        let card = self.ozma_argument_card(view, window, cx)?;
        Some(
            div()
                .id("ozma-arguments-dismiss")
                .absolute()
                .inset_0()
                .occlude()
                .flex()
                .items_start()
                .justify_end()
                .pt(px(48.))
                .px(px(10.))
                .pb(px(10.))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(self.ozma_listener(cx, |wb, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    wb.ozma_dismiss_filters(false, window, cx);
                }))
                .child(card)
                .into_any_element(),
        )
    }

    pub(in crate::workbench::ozma) fn ozma_argument_card(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = view.filters.as_ref().filter(|e| e.open)?;
        let scope = editor.scope;
        let args = view.arguments_at(scope)?;
        let p = self.ozma_palette();
        let ui_id = |id: &str| scoped_id(scope, id);
        let count = editor.shown(args).len();
        // The list keeps its height while a search narrows it, so nothing under the pointer moves.
        let height = (args.visible.len() as f32 * 64.).min((f32::from(window.viewport_size().height) - 300.).clamp(64., 512.));
        let find = args.visible.len() > FINDABLE;
        let busy = !matches!(view.phase, super::super::Phase::Idle | super::super::Phase::Options);
        let mut footer = div()
            .flex_none()
            .flex()
            .items_center()
            .border_t_1()
            .border_color(p.border)
            .pt(px(8.))
            .gap(px(6.));
        if editor.reset && !busy {
            footer = footer.child(
                self.ozma_button(ui_id("ozma-arguments-reset"), "Reset", false, cx, move |wb, window, cx| {
                    if let Some(view) = wb.ozma.as_mut() {
                        view.reset_arguments(scope, cx);
                        window.focus(&wb.editor_focus, cx);
                        cx.notify();
                    }
                }),
            );
        }
        footer = footer.child(div().flex_1());
        if !busy && (args.confirm || editor.retry.is_some()) {
            let label = if editor.retry.is_some() { "Retry" } else { "Apply" };
            footer = footer.child(self.ozma_button(ui_id("ozma-arguments-apply"), label, true, cx, move |wb, window, cx| {
                if let Some(view) = wb.ozma.as_mut() {
                    view.apply_arguments(scope, cx);
                    if view.argument_input().is_none() {
                        window.focus(&wb.editor_focus, cx);
                    }
                }
            }));
        } else {
            footer = footer.child(
                div()
                    .id("ozma-argument-status")
                    .role(Role::Status)
                    .text_size(px(12.))
                    .text_color(p.muted)
                    .child(if busy { "Applying…" } else { "Applies automatically" }),
            );
        }
        let error = editor.retry.clone().or_else(|| {
            let (index, message) = editor.error.as_ref()?;
            (!args.visible.contains(index)).then(|| format!("{}: {message}", args.fields[*index].caption))
        });
        let panel = div()
            .id(ui_id("ozma-arguments"))
            .role(Role::Group)
            .aria_label("Filters")
            .occlude()
            .on_click(|_, _, cx| cx.stop_propagation())
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(12.))
            .rounded(px(crate::workbench::islands::CARD_RADIUS))
            .shadow_lg()
            .border_1()
            .border_color(p.control)
            .w(px(420.))
            .min_w_0()
            .max_w_full()
            .max_h_full()
            .bg(p.surface)
            .text_color(p.text)
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(self.icon("filter", 17., 16., p.link))
                    .child(div().flex_1().text_size(px(14.)).font_weight(FontWeight::SEMIBOLD).child("Filters"))
                    .child(
                        self.ozma_icon_button(ui_id("ozma-arguments-close"), "close", "Close Filters", cx, |wb, w, cx| {
                            wb.ozma_dismiss_filters(false, w, cx)
                        }),
                    ),
            )
            .when(find, |d| {
                // One field takes text at a time: a value that is being typed or the search.
                d.child(if editor.input.is_none() && view.picker.is_none() {
                    div().flex_none().flex().min_w_0().child(self.ozma_input_field(view, window, cx)).into_any_element()
                } else {
                    self.ozma_button_control(ui_id("ozma-arguments-find"), if editor.find.is_empty() { "Find a Filter".to_owned() } else { editor.find.clone() }, false, cx, |wb, window, cx| {
                        if let Some(view) = wb.ozma.as_mut() {
                            view.leave_argument_input();
                            window.focus(&view.input.focus, cx);
                            cx.notify();
                        }
                    })
                    .h(px(32.))
                    .border_1()
                    .border_color(p.control)
                    .text_color(p.muted)
                    .into_any_element()
                })
            })
            .child(
                uniform_list(
                    ui_id("ozma-arguments-list"),
                    count,
                    self.ozma_processor(cx, move |wb, range: std::ops::Range<usize>, window, cx| {
                        range.map(|pos| wb.ozma_argument_row(scope, pos, window, cx)).collect::<Vec<_>>()
                    }),
                )
                .track_scroll(&editor.scroll)
                .w_full()
                .h(px(height))
                .min_h_0(),
            )
            .children(error.map(|message| {
                div()
                    .id("ozma-filter-error")
                    .role(Role::Status)
                    .max_h(px(68.))
                    .overflow_y_scroll()
                    .text_color(self.color("errorForeground"))
                    .child(message)
            }))
            .child(footer);
        Some(panel.into_any_element())
    }

    fn ozma_argument_row(&self, scope: usize, pos: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let view = self.ozma.as_ref().unwrap();
        let Some(editor) = view.filters.as_ref().filter(|e| e.scope == scope) else {
            return div().into_any_element();
        };
        let Some(args) = view.arguments_at(scope) else {
            return div().into_any_element();
        };
        let Some(&index) = editor.shown(args).get(pos) else {
            return div().into_any_element();
        };
        let ui_id = |id: String| scoped_id(scope, id);
        let arg = &args.fields[index];
        let value = editor.value(arg, index);
        let p = self.ozma_palette();
        let editable = args.allows(index) && matches!(view.phase, super::super::Phase::Idle);
        let error = editor.error.as_ref().filter(|(i, _)| *i == index);
        let caption = if arg.nullable() { arg.caption.clone() } else { format!("{} *", arg.caption) };
        let mut heading = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .text_size(px(12.))
            .font_weight(FontWeight::MEDIUM)
            .children(arg.column.is_some().then(|| self.icon("symbol-field", 13., 12., p.muted)))
            .child(div().flex_1().truncate().child(caption.clone()));
        if let Some((_, msg)) = error {
            let id = ui_id(format!("ozma-argument-error-{}", arg.name));
            heading = heading.child(
                div()
                    .id(id.clone())
                    .debug_selector(move || id.clone())
                    .role(Role::Status)
                    .text_color(self.color("errorForeground"))
                    .max_w(gpui::relative(0.72))
                    .truncate()
                    .child(msg.clone())
                    .tooltip(self.title_tooltip(msg.clone())),
            );
        } else if value.is_null() && !arg.nullable() {
            let id = ui_id(format!("ozma-argument-missing-{}", arg.name));
            heading = heading.child(div().debug_selector(move || id.clone()).flex_none().text_color(self.color("errorForeground")).child("Required"));
        }
        let unary = arg.column.as_ref().is_some_and(|c| c.op.unary());
        let id = ui_id(format!("ozma-argument-{}", arg.name));
        let mut control = div()
            .id(id.clone())
            .debug_selector(move || id.clone())
            .flex()
            .items_center()
            .flex_1()
            .min_w_0()
            .h(px(32.));
        if editor.input == Some(index) {
            control = control.child(self.ozma_input_field(view, window, cx));
        } else {
            let text = if unary {
                String::new()
            } else if editor.draft.contains_key(&index) {
                arg.label(value)
            } else {
                arg.display.clone()
            };
            let kind = arg.kind()["type"].as_str().unwrap_or_default();
            let icon = match kind {
                "date" | "datetime" | "localdatetime" => Some("calendar"),
                "bool" | "enum" | "reference" | "array" => Some("chevron-down"),
                _ => None,
            };
            let placeholder = model::label(&arg.attrs["placeholder"]).filter(|s| !s.is_empty()).unwrap_or(if unary { "No Value" } else { "Not Set" });
            let label = if text.is_empty() { placeholder.to_owned() } else { text.clone() };
            control = control
                .rounded(px(8.))
                .px(px(10.))
                .gap(px(6.))
                .border_1()
                .border_color(if error.is_some() || value.is_null() && !arg.nullable() { self.color("errorForeground") } else { p.control })
                .bg(p.input)
                .text_color(if text.is_empty() || !editable { p.muted } else { p.text })
                .child(div().flex_1().truncate().child(label.clone()))
                .children(icon.map(|i| self.icon(i, 15., 14., p.muted)));
            if editable && !unary {
                control = control
                    .role(Role::Button)
                    .aria_label(format!("{caption}: {label}"))
                    .tab_index(0)
                    .cursor_pointer()
                    .hover(|d| d.border_color(p.focus))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| {
                        wb.ozma_edit_argument(scope, index, w, cx);
                    }));
            }
        }
        let mut row = div().flex().items_center().gap(px(4.));
        if let Some(column) = &arg.column {
            let title = column.title(column.op);
            row = row.child(
                self.ozma_button_box(ui_id(format!("ozma-argument-op-{}", arg.name)).into(), format!("{caption}: {title}").into(), false)
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(4.))
                    .w(px(138.))
                    .h(px(32.))
                    .border_1()
                    .border_color(p.control)
                    .child(div().min_w_0().truncate().child(title))
                    .child(self.icon("chevron-down", 13., 12., p.muted))
                    .when(editable, |d| {
                        d.on_click(self.ozma_listener(cx, move |wb, event: &ClickEvent, window, cx| {
                            wb.ozma_choose_op(scope, index, event.position(), window, cx);
                        }))
                    }),
            );
        }
        row = row.child(control);
        if arg.nullable() && editable && !unary && !value.is_null() {
            row = row.child(self.ozma_icon_button(
                ui_id(format!("ozma-argument-clear-{}", arg.name)),
                "close",
                "Clear Filter",
                cx,
                move |wb, w, cx| wb.ozma_clear_argument(scope, index, w, cx),
            ));
        }
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .w_full()
            .min_w_0()
            .h(px(64.))
            .child(heading)
            .child(row)
            .into_any_element()
    }
}
