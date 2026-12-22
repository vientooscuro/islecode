//! HeaderPanel.vue filters and form modes, ArgumentEditor.vue field list.
use super::super::design::{EDGE, SMALL, TIGHT};
use super::{Layout, Model, View, Workbench, model};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, MouseButton, Role, Window, div, prelude::*, px, uniform_list};

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_argument_buttons(&self, header: Div, view: &View, model: &Model, cx: &mut Context<Self>) -> Div {
        self.ozma_argument_controls(header, view, model, None, cx).0
    }

    pub(in crate::workbench::ozma) fn ozma_argument_controls(
        &self,
        mut header: Div,
        view: &View,
        model: &Model,
        mode_limit: Option<f32>,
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
                if let Some(limit) = mode_limit {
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
            let open = move |wb: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
                if let Some(view) = wb.ozma.as_mut()
                    && view.begin_filters(scope, cx)
                {
                    window.focus(&wb.editor_focus, cx);
                    cx.notify();
                }
            };
            if scope == 0 && view.design.native() {
                let filters = self
                    .ozma_tool_icon("ozma-filters", "filter", "Filters", cx, open)
                    .when(!args.chips.is_empty() || view.filters_open(), |d| d.bg(p.selected));
                return (header.child(filters), reserved);
            }
            header = header.child(
                self.ozma_button_control(model.ui_id("ozma-filters"), "Filters", false, cx, open)
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(p.control)
                    .bg(p.surface)
                    .child(self.icon("filter", 15., 14., if args.chips.is_empty() { p.muted } else { p.link })),
            );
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
            .gap(px(TIGHT))
            .flex_none()
            .min_w_0()
            .overflow_x_scroll()
            // A panel has no inset of its own. The page around the root chips already has one.
            .when(scope != 0, |d| d.px(px(EDGE)).pt(px(SMALL)));
        for &i in &args.chips {
            let arg = &args.fields[i];
            let id = model.ui_id(format!("ozma-argument-chip-{}", arg.name));
            let remove = editable && args.allows(i);
            let label = format!("{}: {}", arg.caption, arg.display);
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

    pub(in crate::workbench::ozma) fn ozma_argument_panel(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = view.filters.as_ref().filter(|e| e.open)?;
        let scope = editor.scope;
        let args = view.arguments_at(scope)?;
        let model = view.model_at(scope)?;
        let p = self.ozma_palette();
        let count = args.visible.len();
        let height = (count as f32 * 64.).min((f32::from(window.viewport_size().height) - 255.).clamp(64., 384.));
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
                self.ozma_button(model.ui_id("ozma-arguments-reset"), "Reset", false, cx, move |wb, window, cx| {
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
            footer = footer.child(self.ozma_button(model.ui_id("ozma-arguments-apply"), label, true, cx, move |wb, window, cx| {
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
            .id(model.ui_id("ozma-arguments"))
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
            .w(px(380.))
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
                        self.ozma_icon_button(model.ui_id("ozma-arguments-close"), "close", "Close Filters", cx, |wb, w, cx| {
                            wb.ozma_dismiss_filters(false, w, cx)
                        }),
                    ),
            )
            .child(
                uniform_list(
                    model.ui_id("ozma-arguments-list"),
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
                .child(panel)
                .into_any_element(),
        )
    }

    fn ozma_argument_row(&self, scope: usize, pos: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let view = self.ozma.as_ref().unwrap();
        let Some(editor) = view.filters.as_ref().filter(|e| e.scope == scope) else {
            return div().into_any_element();
        };
        let Some(args) = view.arguments_at(scope) else {
            return div().into_any_element();
        };
        let Some(&index) = args.visible.get(pos) else {
            return div().into_any_element();
        };
        let model = view.model_at(scope).unwrap();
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
            .child(div().flex_1().truncate().child(caption.clone()));
        if let Some((_, msg)) = error {
            let id = model.ui_id(format!("ozma-argument-error-{}", arg.name));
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
        }
        let id = model.ui_id(format!("ozma-argument-{}", arg.name));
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
            let text = if editor.draft.contains_key(&index) {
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
            let placeholder = model::label(&arg.attrs["placeholder"]).filter(|s| !s.is_empty()).unwrap_or("Not Set");
            let label = if text.is_empty() { placeholder.to_owned() } else { text.clone() };
            control = control
                .rounded(px(8.))
                .px(px(10.))
                .gap(px(6.))
                .border_1()
                .border_color(if error.is_some() { self.color("errorForeground") } else { p.control })
                .bg(p.input)
                .text_color(if text.is_empty() || !editable { p.muted } else { p.text })
                .child(div().flex_1().truncate().child(label.clone()))
                .children(icon.map(|i| self.icon(i, 15., 14., p.muted)));
            if editable {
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
        let mut row = div().flex().items_center().gap(px(4.)).child(control);
        if arg.nullable() && editable && !value.is_null() {
            row = row.child(self.ozma_icon_button(
                model.ui_id(format!("ozma-argument-clear-{}", arg.name)),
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
