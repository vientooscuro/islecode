//! Form.vue / FormEntry.vue. Field positions use the same twelve-column grid as the CRM.
pub(super) mod geometry;
use super::{Model, View, Workbench};
use geometry::Field;
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, Role, Window, div, list, prelude::*, px, relative};

impl View {
    pub(super) fn writable_form_field(&self, model: &Model, row: usize, col: usize, disabled: bool) -> bool {
        !disabled && model.editable(row, col).is_ok() && self.can_edit_at(model.scope) && model.attr(row, col, "read_only") != true
    }

    pub(super) fn form_layout(&self, model: &Model, row: usize) -> &[geometry::Block] {
        self.grid_at(model.scope).fields[row].get_or_init(|| {
            let cells = model.rows[row].iter().map(|c| &c.attrs).collect::<Vec<_>>();
            geometry::layout(
                &model.attrs,
                &model.column_attrs,
                &model.column_info,
                &model.row_attrs[row],
                &cells,
                model.form_mode.as_deref(),
                self.design.cards(),
            )
        })
    }
}
impl Workbench {
    pub(super) fn ozma_form(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        if let Some(row) = view.detail_at(scope).filter(|r| *r < model.rows.len()) {
            return div()
                .id(("ozma-record", row))
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&view.grid_at(scope).detail_scroll)
                .child(self.ozma_entry(view, model, row, view.grid_at(scope).detail_scroll.bounds().size.width, window, cx))
                .into_any_element();
        }
        if model.rows.is_empty() {
            return div().p(px(20.)).child("No records").into_any_element();
        }
        // ListState is mutably borrowed while GPUI requests visible entries.
        let width = view.grid_at(scope).forms.viewport_bounds().size.width;
        let records = list(
            view.grid_at(scope).forms.clone(),
            self.ozma_processor(cx, move |wb, index: usize, window, cx| {
                let Some(view) = wb.ozma.as_ref() else { return div().into_any_element() };
                let Some(model) = view.model_at(scope).filter(|m| index < m.rows.len()) else {
                    return div().into_any_element();
                };
                wb.ozma_entry(view, model, index, width, window, cx).into_any_element()
            }),
        )
        .size_full();
        div().flex_1().min_h_0().child(records).into_any_element()
    }

    pub(super) fn ozma_entry(&self, view: &View, model: &Model, row: usize, width: gpui::Pixels, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let narrow = width > px(0.) && width < px(640.);
        let wide = width >= px(928.);
        let max_width = model.attrs["max_width"].as_f64().unwrap_or(1280.).clamp(160., 4096.) as f32;
        let scope = model.scope;
        let grid = view.grid_at(scope);
        let blocks = view.form_layout(model, row);
        let title = if model.deleted(row) {
            "Marked for Deletion".to_owned()
        } else if model.is_new(row) {
            "New Record".into()
        } else {
            super::model::label(&model.row_attrs[row]["title"])
                .map(str::to_owned)
                .unwrap_or_else(|| model.main_id(row).map_or_else(|| format!("#{}", row + view.offset_at(scope) + 1), |id| format!("#{id}")))
        };
        let editorial = view.design.cards();
        let selector = model.ui_id(format!("ozma-entry-{row}"));
        let mut card = div()
            .id(selector.clone())
            .debug_selector(move || selector.clone())
            .role(Role::Group)
            .aria_label(title.clone())
            .w_full()
            .max_w(px(max_width))
            .flex()
            .flex_col()
            .gap(px(8.))
            .when(!editorial, |card| card.bg(p.surface).border_1().border_color(p.border).rounded(px(5.)).p(px(12.)));
        let single_child = scope != 0
            && model.rows.len() == 1
            && view.layout_at(scope) == super::Layout::Form
            && !model.deleted(row)
            && !model.is_new(row)
            && super::model::label(&model.row_attrs[row]["title"]).is_none();
        if !single_child && (scope != 0 || model.rows.len() > 1 || model.deleted(row) || model.is_new(row) || view.detail_at(scope).is_some() || !editorial) {
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(10.))
                    .px(px(10.))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if model.is_new(row) { p.link } else { p.muted })
                            .child(title),
                    )
                    .child(self.ozma_row_tools_at(scope, row, cx)),
            );
        }
        let mut layout = div().flex().flex_wrap().items_start().w_full();
        for (block_index, block) in blocks.iter().enumerate() {
            let mut container = div().flex().flex_wrap().items_start().w(relative(if narrow { 1. } else { block.span as f32 / 12. }));
            for (sec, section) in block.sections.iter().enumerate() {
                let key = (row, block_index, sec);
                let collapsed = grid.collapsed.contains(&key);
                let span = if wide { section.span } else { 12 };
                let standalone = editorial
                    && section.title.is_none()
                    && section.fields.len() == 1
                    && section.inset.is_empty()
                    && section.right.is_empty()
                    && matches!(model.control(row, section.fields[0].col), "user_view" | "iframe");
                let embedded = scope != 0 && editorial && section.title.is_none();
                let fill = p.section_fill(section, view.design, self.theme.kind.is_high_contrast());
                let mut section_view = div()
                    .w_full()
                    .when(editorial && !standalone && !embedded, |d| {
                        d.bg(p.surface)
                            .border_1()
                            .border_color(p.card_border)
                            .rounded(px(if view.design.native() { crate::workbench::islands::CARD_RADIUS } else { 12. }))
                            .py(px(if section.title.is_none() { 10. } else { 0. }))
                            .overflow_hidden()
                    })
                    .flex()
                    .flex_col()
                    .min_w_0();
                if let Some(title) = &section.title {
                    let mut heading = div()
                        .id(model.ui_id(format!("ozma-section-{row}-{block_index}-{sec}")))
                        .debug_selector(move || format!("ozma-section-{row}-{block_index}-{sec}"))
                        .flex()
                        .items_center()
                        .gap(px(5.))
                        .when(!editorial, |el| el.p(px(7.)))
                        .when(editorial, |el| {
                            el.when(view.design.native(), |el| el.min_h(px(34.)).py(px(6.)).line_height(px(17.)))
                                .when(!view.design.native(), |el| el.h(px(38.)))
                                .px(px(16.))
                                .border_b_1()
                                .border_color(p.border)
                                .text_size(px(12.))
                        })
                        .when_some(fill, |el, color| el.bg(color))
                        .font_weight(FontWeight::BOLD);
                    if section.collapsible {
                        heading = heading
                            .role(Role::Button)
                            .aria_label(title.clone())
                            .cursor_pointer()
                            .child(self.icon(if collapsed { "chevron-right" } else { "chevron-down" }, 16., 14., p.muted))
                            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                                if let Some(view) = wb.ozma.as_mut()
                                    && view.text_edit.is_none()
                                    && let Some((_, grid)) = view.grid_data(scope)
                                {
                                    if !grid.collapsed.remove(&key) {
                                        grid.collapsed.insert(key);
                                    }
                                    grid.forms.remeasure_items(row..row + 1);
                                    view.remeasure_ancestors(scope);
                                    view.load_visible_row(scope, row);
                                    cx.notify();
                                }
                            }));
                    }
                    let heading = if view.design.native() {
                        heading.child(div().min_w_0().child(title.clone()))
                    } else {
                        heading.child(if editorial { title.to_uppercase() } else { title.clone() })
                    };
                    section_view = section_view.child(heading);
                } else if let Some(stripe) = fill {
                    section_view = section_view.relative().child(div().absolute().left_0().top_0().w_full().h(px(3.)).bg(stripe));
                }
                if !collapsed {
                    let split = !section.right.is_empty() && wide;
                    let mut content = div().w_full().flex().when(!split, |el| el.flex_col()).items_start().when(editorial && !standalone, |d| {
                        d.px(px(if narrow {
                            12.
                        } else if view.design.native() {
                            16.
                        } else {
                            25.
                        }))
                        .pt(px(5.))
                        .pb(px(11.))
                    });
                    for fields in [&section.fields, &section.right] {
                        if fields.is_empty() {
                            continue;
                        }
                        content = content.child(
                            self.ozma_form_fields(view, model, row, fields, narrow, window, cx)
                                .w(relative(if split { 0.5 } else { 1. }))
                                .when(split && view.design.native(), |d| d.px(px(6.))),
                        );
                    }
                    section_view = section_view.child(content);
                    if !section.inset.is_empty() {
                        section_view = section_view.child(
                            self.ozma_form_fields(view, model, row, &section.inset, narrow, window, cx)
                                .bg(p.header)
                                .p(px(10.))
                                .m(px(6.))
                                .rounded(px(10.)),
                        );
                    }
                }
                container = container.child(
                    div()
                        .w(relative(span as f32 / 12.))
                        .min_w_0()
                        .when(editorial, |d| d.px(px(if narrow { 2. } else { 10. })).pb(px(if embedded { 0. } else { 20. })))
                        .child(section_view),
                );
            }
            if !model.deleted(row) && view.allows_actions_at(scope) {
                for &index in &block.button_groups {
                    container = container.child(self.ozma_form_buttons(view, model, row, index, cx));
                }
            }
            layout = layout.child(container);
        }
        card = card.child(layout);
        div().w_full().when(!single_child, |d| d.pb(px(14.))).flex().justify_center().items_start().child(card)
    }

    fn ozma_form_fields(&self, view: &View, model: &Model, row: usize, fields: &[Field], narrow: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let native = view.design.native();
        let mut group = div().flex().flex_wrap().items_start().min_w_0();
        for (index, field) in fields.iter().enumerate() {
            let col = field.col;
            let cell = &model.rows[row][col];
            let control = model.control(row, col);
            let caption = field
                .input_label(control, &model.columns[col])
                .filter(|_| model.attr(row, col, "show_caption") != false && model.attr(row, col, "caption") != false);
            let inline = view.design.cards()
                && !model.is_new(row)
                && caption.is_some()
                && cell.rich.is_none()
                && cell.media.is_none()
                && !matches!(control, "buttons" | "iframe" | "static_text" | "static_image")
                && model.attr(row, col, "text_type") != "multiline";
            let embed = matches!(control, "user_view" | "iframe");
            let mut container = div()
                .w(relative(if narrow || embed && model.attrs["block_sizes"].is_null() {
                    1.
                } else {
                    field.span as f32 / 12.
                }))
                .min_w_0()
                .flex()
                .gap(px(6.))
                .when(!embed && view.grid_at(model.scope).changed.contains(&(row, col)), |d| d.bg(p.selected).rounded(px(4.)))
                .when(native && !narrow && field.span < 12 && !embed, |d| d.px(px(6.)))
                .when(native && inline, |d| d.flex_wrap().items_center().gap(px(8.)).py(px(3.)))
                .when(!native && inline, |d| d.min_h(px(33.)).items_center().when(index > 0, |d| d.border_t_1().border_color(p.border)))
                .when(!inline, |d| {
                    d.flex_col().when(!embed || caption.is_some() || fields.len() > 1, |d| {
                        if native { d.py(px(6.)) } else { d.p(px(7.)) }
                    })
                });
            if let Some(caption) = caption {
                let selector = model.ui_id(format!("ozma-caption-{row}-{col}"));
                let mut label = div()
                    .id(selector.clone())
                    .debug_selector(move || selector.clone())
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .text_color(p.muted)
                    .text_size(px(if inline { 13. } else { 12. }))
                    .when(!inline, |d| d.font_weight(FontWeight::MEDIUM))
                    .when(native && inline, |d| d.w(relative(0.34)).min_w_0().max_w(px(168.)).flex_none().line_height(px(17.)))
                    .when(!native && inline, |d| d.max_w(relative(0.48)).min_w_0())
                    .child(div().min_w_0().child(caption.to_owned()));
                if cell.required || (!cell.nullable && view.writable_form_field(model, row, col, field.disabled)) {
                    label = label.child(div().text_color(self.color("errorForeground")).child("*"));
                }
                container = container.child(label);
            }
            let control = self.ozma_widget(view, model, row, col, None, field.disabled, window, cx);
            // Wrap the control below its caption when a split or nested section leaves too little room for the value and its actions.
            let slot = div().min_w_0().when(inline, |d| d.flex_1()).when(native && inline, |d| d.flex_basis(px(168.)));
            container = container.child(slot.child(control));
            group = group.child(container);
            if let Some(hint) = super::model::label(model.attr(row, col, "description")) {
                group = group.child(div().w_full().pb(px(4.)).text_size(px(12.)).text_color(p.muted).child(hint.to_string()));
            }
        }
        group
    }
}
