//! HeaderPanel.vue filters and form modes, ArgumentEditor.vue field list.
use super::{FINDABLE, Layout, Model, View, Workbench, model};
use super::super::{TabId, chrome::label as localized, design::{self, FieldLook as _, States as _, Typeset as _}, nested::scoped_id};
use crate::menus::MenuAction;
use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, MouseButton, Role, Window, div, prelude::*, px, uniform_list};

/// A caption line, a field and the space to the next row.
const ROW: f32 = design::CAPTION.1 + design::TIGHT + design::CONTROL + design::EDGE;
const FORM_WIDTH: f32 = 440.;

/// Kinds that are typed in place. The others open a picker or a calendar.
fn typed(arg: &super::Argument) -> bool {
    matches!(arg.kind()["type"].as_str(), Some("string" | "int" | "decimal" | "uuid" | "json" | "interval"))
        || arg.kind()["type"] == "array" && !matches!(arg.kind()["subtype"]["type"].as_str(), Some("reference" | "enum"))
}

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
            let title = localized("Filters");
            let hint = if scope == 0 { self.ozma_hint("Filters") } else { title.clone() };
            let hint = if count == 0 { hint } else { format!("{hint}\n{}", args.summary(view.args_at(scope))) };
            let button = self
                .ozma_button_box(model.ui_id("ozma-filters").into(), title.clone().into(), false)
                .aria_description(hint.clone())
                .tooltip(self.title_tooltip(hint))
                .flex()
                .items_center()
                .justify_center()
                .gap(px(design::TIGHT + design::HAIR))
                .h(px(design::CONTROL))
                .when(short, |d| d.px(px(design::SMALL)))
                .when(view.filters_open() || count > 0, |d| d.bg(p.raised()))
                .child(self.icon("filter", 16., 14., if count == 0 { p.muted } else { p.link }))
                .when(!short, |d| d.child(title))
                .when(count > 0, |d| {
                    d.child(
                        div()
                            .debug_selector(|| "ozma-filters-count".into())
                            .min_w(px(design::CAPTION.1))
                            .px(px(design::TIGHT))
                            .rounded_full()
                            .text_center()
                            .type_size(design::CAPTION)
                            .bg(p.accent)
                            .text_color(p.on_accent)
                            .when(self.theme.kind.is_high_contrast(), |d| d.border_1().border_color(p.control))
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
        let form = args.has_editor(view.design);
        let mut bar = div()
            .id(model.ui_id("ozma-argument-chips"))
            .role(Role::Group)
            .aria_label(localized("Active Filters"))
            .flex()
            .items_center()
            .gap(px(design::TIGHT))
            .flex_none()
            .min_w_0()
            .overflow_x_scroll()
            .restrict_scroll_to_axis()
            // A panel has no inset of its own. The page around the root chips already has one.
            .when(scope != 0, |d| d.px(px(design::EDGE)).pt(px(design::SMALL)));
        let mut removable = 0;
        for &i in &args.chips {
            let arg = &args.fields[i];
            let id = model.ui_id(format!("ozma-argument-chip-{}", arg.name));
            let remove = editable && args.allows(i) && arg.nullable();
            let label = args.chip_label(i);
            let (relation, value) = args.chip_parts(i);
            let selector = id.clone();
            let text = div()
                .id(id)
                .debug_selector(move || selector.clone())
                .flex()
                .items_center()
                .gap(px(design::TIGHT))
                .min_w_0()
                .h_full()
                .pl(px(design::EDGE))
                .pr(px(if remove { design::TIGHT } else { design::EDGE }))
                .rounded_full()
                .child(div().flex_none().max_w(px(150.)).truncate().text_color(p.muted).child(format!("{}{relation}", arg.caption)))
                .when(!value.is_empty(), |d| d.child(div().min_w_0().truncate().child(value.to_owned())))
                .tooltip(self.title_tooltip(label.clone()))
                .when(editable && form && args.allows(i), |d| {
                    d.role(Role::Button)
                        .aria_label(format!("{}: {label}", localized("Edit Filter")))
                        .tab_index(0)
                        .focus_ring(&p)
                        .pressable(&p)
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_edit_filter(scope, i, window, cx)))
                });
            let mut chip = div()
                .flex()
                .items_center()
                .flex_none()
                .h(px(design::CONTROL))
                .max_w(px(320.))
                .rounded_full()
                .bg(p.raised())
                .when(self.theme.kind.is_high_contrast(), |d| d.border_1().border_color(p.control))
                .type_size(design::CAPTION)
                .child(text);
            if remove {
                removable += 1;
                let id = model.ui_id(format!("ozma-argument-remove-{}", arg.name));
                chip = chip.child(
                    self.ozma_icon_button(id, "close", "Remove Filter", cx, move |wb, _, cx| wb.ozma_remove_filter(scope, i, cx))
                        .size(px(design::MIN_HIT))
                        .mr(px(design::HAIR))
                        .rounded_full()
                        .aria_label(format!("{} {label}", localized("Remove Filter")))
                        .tooltip(self.title_tooltip(localized("Remove Filter"))),
                );
            }
            bar = bar.child(chip);
        }
        if removable > 1 && form {
            bar = bar.child(
                self.ozma_button_control(model.ui_id("ozma-arguments-clear"), localized("Clear All"), false, cx, move |wb, _, cx| wb.ozma_clear_filters(scope, cx))
                    .type_size(design::CAPTION)
                    .text_color(p.link),
            );
        }
        Some(bar.into_any_element())
    }

    fn ozma_edit_filter(&mut self, scope: usize, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_open_filters(scope, window, cx);
        if self.ozma.as_ref().is_some_and(|v| v.filters_open()) {
            self.ozma_go_to_argument(index, window, cx);
        }
    }

    /// Moves the keyboard to a field of the form. Text is typed at once, a picker waits for Enter.
    fn ozma_go_to_argument(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let Some(scope) = view.filters.as_ref().filter(|e| e.open).map(|e| e.scope) else { return };
        let Some(args) = view.arguments_at(scope) else { return };
        let Some(arg) = args.fields.get(index) else { return };
        let types = typed(arg) && args.allows(index) && !arg.column.as_ref().is_some_and(|c| c.op.unary());
        view.leave_argument_input();
        let editor = view.filters.as_mut().unwrap();
        editor.at = Some(index);
        let list = editor.scroll.clone();
        let position = view.arguments_at(scope).and_then(|args| view.filters.as_ref()?.shown(args).iter().position(|&i| i == index));
        if let Some(position) = position {
            list.scroll_to_item(position, gpui::ScrollStrategy::Nearest);
        }
        if types {
            view.type_argument(scope, index, window, cx);
        } else {
            window.focus(&self.editor_focus, cx);
        }
        cx.notify();
    }

    /// The keys of the filter form: Tab walks the fields, Enter opens a picker or applies.
    pub(in crate::workbench::ozma) fn ozma_filter_key(&mut self, key: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut() else { return false };
        let Some(editor) = view.filters.as_ref() else { return false };
        let typing = view.input.focus.is_focused(window);
        let (scope, at) = (editor.scope, editor.input.or(editor.at));
        let finding = typing && editor.input.is_none();
        let command = key.modifiers.platform || key.modifiers.control;
        match key.key.as_str() {
            "escape" => self.ozma_dismiss_filters(true, window, cx),
            "enter" if command => view.apply_arguments(scope, cx),
            "tab" | "up" | "down" if key.key == "tab" || !typing || finding => {
                let Some(args) = view.arguments_at(scope) else { return false };
                let shown = editor.shown(args);
                let back = key.key == "up" || key.modifiers.shift;
                let here = at.filter(|_| !finding).and_then(|at| shown.iter().position(|&i| i == at));
                let next = match here {
                    Some(0) if back => None,
                    Some(i) if back => Some(i - 1),
                    Some(i) => (i + 1 < shown.len()).then_some(i + 1),
                    None => if back { shown.len().checked_sub(1) } else { (!shown.is_empty()).then_some(0) },
                };
                let next = next.or_else(|| if back { shown.len().checked_sub(1) } else { (!shown.is_empty()).then_some(0) }).map(|i| shown[i]);
                if let Some(next) = next {
                    self.ozma_go_to_argument(next, window, cx);
                }
            }
            // The first result of a search is one key away.
            "enter" if finding => {
                let first = view.arguments_at(scope).and_then(|args| editor.shown(args).first().copied());
                match first.filter(|_| !editor.find.trim().is_empty()) {
                    Some(first) => self.ozma_go_to_argument(first, window, cx),
                    None => view.apply_arguments(scope, cx),
                }
            }
            "enter" | "space" if !typing && at.is_some_and(|i| view.arguments_at(scope).is_some_and(|args| args.allows(i) && !typed(&args.fields[i]) && !args.fields[i].column.as_ref().is_some_and(|c| c.op.unary()))) => {
                self.ozma_edit_argument(scope, at.unwrap(), window, cx);
            }
            "enter" => view.apply_arguments(scope, cx),
            _ => return false,
        }
        true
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
        if self.ozma.get(tab).is_some_and(|v| selected && (free || v.focus.contains_focused(window, cx) || v.input.focus.is_focused(window))) {
            self.ozma_go_to_argument(index, window, cx);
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
                .pt(px(design::TOOLBAR + design::SMALL))
                .px(px(design::EDGE))
                .pb(px(design::EDGE))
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
        let height = (args.visible.len() as f32 * ROW).min((f32::from(window.viewport_size().height) - 300.).clamp(ROW, ROW * 9.));
        let find = args.visible.len() > FINDABLE;
        let busy = !matches!(view.phase, super::super::Phase::Idle | super::super::Phase::Options);
        let mut footer = div()
            .flex_none()
            .flex()
            .items_center()
            .border_t_1()
            .border_color(p.border)
            .px(px(design::LOOSE))
            .py(px(design::EDGE))
            .gap(px(design::SMALL));
        if editor.reset && !busy {
            footer = footer.child(
                self.ozma_button(ui_id("ozma-arguments-reset"), localized("Reset"), false, cx, move |wb, window, cx| {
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
            let title = localized(if editor.retry.is_some() { "Retry" } else { "Apply" });
            let hint = format!("{title} (Enter)");
            footer = footer.child(self.ozma_button_control(ui_id("ozma-arguments-apply"), title, true, cx, move |wb, window, cx| {
                if let Some(view) = wb.ozma.as_mut() {
                    view.apply_arguments(scope, cx);
                    if view.argument_input().is_none() {
                        window.focus(&wb.editor_focus, cx);
                    }
                }
            }).tooltip(self.title_tooltip(hint)));
        } else {
            footer = footer.child(
                div()
                    .id("ozma-argument-status")
                    .role(Role::Status)
                    .type_size(design::CAPTION)
                    .text_color(p.muted)
                    .child(localized(if busy { "Applying…" } else { "Applies automatically" })),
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
            .card_look(&p)
            .when(view.model_at(scope).is_some(), |d| d.shadow_lg())
            .w(px(FORM_WIDTH))
            .min_w_0()
            .max_w_full()
            .max_h_full()
            .text_color(p.text)
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .h(px(design::TOOLBAR))
                    .pl(px(design::LOOSE))
                    .pr(px(design::SMALL))
                    .gap(px(design::SMALL))
                    .child(self.icon("filter", 16., 14., p.link))
                    .child(div().flex_1().type_size(design::SUBTITLE).font_weight(design::STRONG).child(localized("Filters")))
                    .child(
                        self.ozma_icon_button(ui_id("ozma-arguments-close"), "close", "Close Filters", cx, |wb, w, cx| {
                            wb.ozma_dismiss_filters(false, w, cx)
                        }),
                    ),
            )
            .when(find, |d| {
                // One field takes text at a time: a value that is being typed or the search.
                let field = if editor.input.is_none() && view.picker.is_none() && view.calendar.is_none() {
                    self.ozma_input_field(view, window, cx)
                } else {
                    let text = if editor.find.is_empty() { localized("Find a Filter") } else { editor.find.clone() };
                    div()
                        .id(ui_id("ozma-arguments-find"))
                        .debug_selector(|| "ozma-arguments-find".into())
                        .flex()
                        .items_center()
                        .flex_1()
                        .gap(px(design::SMALL))
                        .field_look(&p)
                        .border_color(self.field_border(false, None, p.control))
                        .text_color(p.muted)
                        .cursor_text()
                        .child(self.icon("search", 16., 14., p.muted))
                        .child(div().min_w_0().truncate().child(text))
                        .on_click(self.ozma_listener(cx, |wb, _: &ClickEvent, window, cx| {
                            if let Some(view) = wb.ozma.as_mut() {
                                view.leave_argument_input();
                                window.focus(&view.input.focus, cx);
                                cx.notify();
                            }
                        }))
                        .into_any_element()
                };
                d.child(div().flex_none().flex().min_w_0().px(px(design::LOOSE)).pb(px(design::EDGE)).child(field))
            })
            .when(count == 0, |d| {
                d.child(div().absolute().top(px(design::TOOLBAR * 2. + design::WIDE)).w_full().text_center().text_color(p.muted).child(localized("No filter has this name.")))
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
                    .flex_none()
                    .px(px(design::LOOSE))
                    .pb(px(design::SMALL))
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
        let missing = value.is_null() && !arg.nullable();
        let danger = self.color("errorForeground");
        let mut heading = div()
            .flex()
            .items_center()
            .gap(px(design::TIGHT))
            .type_size(design::CAPTION)
            .text_color(p.muted)
            .child(div().flex_1().truncate().child(arg.caption.clone()));
        if let Some((_, msg)) = error {
            let id = ui_id(format!("ozma-argument-error-{}", arg.name));
            heading = heading.child(
                div()
                    .id(id.clone())
                    .debug_selector(move || id.clone())
                    .role(Role::Status)
                    .text_color(danger)
                    .max_w(gpui::relative(0.72))
                    .truncate()
                    .child(msg.clone())
                    .tooltip(self.title_tooltip(msg.clone())),
            );
        } else if missing {
            let id = ui_id(format!("ozma-argument-missing-{}", arg.name));
            heading = heading.child(div().debug_selector(move || id.clone()).flex_none().text_color(danger).child(localized("Required")));
        }
        let unary = arg.column.as_ref().is_some_and(|c| c.op.unary());
        let id = ui_id(format!("ozma-argument-{}", arg.name));
        let mut control = div().id(id.clone()).debug_selector(move || id.clone()).flex().items_center().flex_1().min_w_0().h(px(design::CONTROL));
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
            let icon = match arg.kind()["type"].as_str().unwrap_or_default() {
                "date" | "datetime" | "localdatetime" => Some("calendar"),
                "bool" | "enum" | "reference" | "array" if !typed(arg) => Some("chevron-down"),
                _ => None,
            };
            let placeholder = model::label(&arg.attrs["placeholder"]).filter(|s| !s.is_empty()).map(str::to_owned);
            let label = if text.is_empty() { placeholder.unwrap_or_else(|| localized(if unary { "No Value Needed" } else { "Not Set" })) } else { text.clone() };
            control = control
                .field_look(&p)
                .gap(px(design::SMALL))
                .border_color(self.field_border(editor.at == Some(index), (error.is_some() || missing).then_some(danger), p.control))
                .text_color(if text.is_empty() || !editable { p.muted } else { p.text })
                .child(div().flex_1().truncate().child(label.clone()))
                .children(icon.map(|i| self.icon(i, 16., 14., p.muted)));
            if editable && !unary {
                control = control
                    .role(Role::Button)
                    .aria_label(format!("{}: {label}", arg.caption))
                    .tab_index(0)
                    .cursor_pointer()
                    .hover(|d| d.bg(p.hover))
                    .focus_visible(|d| d.border_color(p.focus))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| {
                        if let Some(editor) = wb.ozma.as_mut().and_then(|v| v.filters.as_mut()) {
                            editor.at = Some(index);
                        }
                        wb.ozma_edit_argument(scope, index, w, cx);
                    }));
            }
        }
        let mut row = div().flex().items_center().gap(px(design::TIGHT));
        if let Some(column) = &arg.column {
            let title = localized(column.title(column.op));
            let id = ui_id(format!("ozma-argument-op-{}", arg.name));
            row = row.child(
                div()
                    .id(id.clone())
                    .debug_selector(move || id.clone())
                    .role(Role::Button)
                    .aria_label(format!("{}: {title}", arg.caption))
                    .tab_index(0)
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap(px(design::TIGHT))
                    .w(px(144.))
                    .h(px(design::CONTROL))
                    .field_look(&p)
                    .border_color(self.field_border(false, None, p.control))
                    .focus_visible(|d| d.border_color(p.focus))
                    .child(div().flex_1().min_w_0().truncate().child(title))
                    .child(self.icon("chevron-down", 16., 14., p.muted))
                    .when(editable, |d| {
                        d.cursor_pointer().hover(|d| d.bg(p.hover)).on_click(self.ozma_listener(cx, move |wb, event: &ClickEvent, window, cx| {
                            wb.ozma_choose_op(scope, index, event.position(), window, cx);
                        }))
                    }),
            );
        }
        row = row.child(control);
        let default = arg.default_value().filter(|_| arg.info["optional"] != true);
        if arg.nullable() && editable && !unary && !value.is_null() && default != Some(value) {
            row = row.child(self.ozma_tool_icon(ui_id(format!("ozma-argument-clear-{}", arg.name)), "close", if default.is_some() { "Use Default" } else { "Clear" }, cx, move |wb, w, cx| {
                wb.ozma_clear_argument(scope, index, w, cx)
            }));
        }
        div()
            .flex()
            .flex_col()
            .gap(px(design::TIGHT))
            .w_full()
            .min_w_0()
            .h(px(ROW))
            .px(px(design::LOOSE))
            .child(heading)
            .child(row)
            .into_any_element()
    }
}
