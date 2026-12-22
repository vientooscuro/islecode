//! Form.vue / FormEntry.vue. Field positions use the same twelve-column grid as the CRM.
pub(super) mod geometry;
pub(super) mod plan;
use super::design::{self, CONTROL, EDGE, Edges, FIELD_RADIUS, HAIR, SMALL, TIGHT, Typeset};
use super::{Model, View, Workbench};
use crate::workbench::part_view::redraw_after_frame;
use geometry::{Field, Section};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, HighlightStyle, Role, StyledText, Window, canvas, div, list, prelude::*, px, relative};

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

    pub(super) fn form_width(&self, scope: usize, window: &Window) -> f32 {
        let measured = f32::from(self.grid_at(scope).form_size.get().width);
        // The first frame has no bounds yet. A wrong guess is redrawn before it is painted twice.
        if measured > 0. { measured } else if scope == 0 { f32::from(window.viewport_size().width) * 0.9 } else { 560. }
    }

    // A window needs a name to tell it from the next one: the first text of the row, else its ID.
    pub(super) fn window_title(&self, model: &Model, row: usize) -> String {
        let titled = model.deleted(row) || model.is_new(row) || super::model::label(&model.row_attrs[row]["title"]).is_some_and(|title| !title.trim().is_empty());
        let text = self.grid_at(model.scope).visible_columns().iter().map(|&col| &model.rows[row][col])
            .find(|cell| !titled && cell.select_allowed && cell.kind["type"] == "string" && !cell.display.trim().is_empty())
            .and_then(|cell| cell.display.trim().lines().next());
        text.map_or_else(|| self.record_title(model, row), |text| text.chars().take(80).collect())
    }

    fn window_height(&self) -> gpui::Pixels {
        let height = self.grid.form_size.get().height;
        if height > px(0.) { height } else { px(440.) }
    }

    pub(super) fn record_title(&self, model: &Model, row: usize) -> String {
        if model.deleted(row) {
            return "Marked for Deletion".into();
        }
        if model.is_new(row) {
            return "New Record".into();
        }
        super::model::label(&model.row_attrs[row]["title"]).filter(|title| !title.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| model.main_id(row).map_or_else(|| format!("#{}", row + self.offset_at(model.scope) + 1), |id| format!("#{id}")))
    }

    // Embedded views get their own panel instead of a label and an input.
    fn embeds(model: &Model, row: usize, col: usize) -> bool {
        matches!(model.control(row, col), "user_view" | "iframe")
    }

    // The editor's own refusal, or what a refused save is waiting for.
    pub(super) fn field_problem(&self, model: &Model, row: usize, col: usize) -> Option<String> {
        if self.edits_field(model.scope, row, col) {
            return (!self.status.is_empty()).then(|| self.status.clone());
        }
        (self.attempted && model.rows[row][col].required && model.value(row, col).is_null())
            .then(|| super::chrome::label("Fill in This Field"))
    }

    // The fields Tab walks through, in the order the form draws them.
    pub(super) fn next_field(&self, (scope, row, col): (usize, usize, usize), back: bool) -> Option<usize> {
        let model = self.model_at(scope)?;
        let mut fields = self.form_layout(model, row).iter().flat_map(|b| &b.sections)
            .flat_map(|s| s.fields.iter().chain(&s.right).chain(&s.inset))
            .filter(|f| {
                f.col == col || self.writable_form_field(model, row, f.col, f.disabled)
                    && !Self::embeds(model, row, f.col) && model.control(row, f.col) != "buttons"
            })
            .map(|f| f.col);
        if back {
            let mut before = None;
            return fields.find_map(|c| if c == col { Some(before) } else { before = Some(c); None })?;
        }
        fields.find(|&c| c == col)?;
        fields.next()
    }

    pub(super) fn form_plan(&self, model: &Model, row: usize, width: f32) -> plan::Plan {
        plan::plan(self.form_layout(model, row), width, |col| Self::embeds(model, row, col))
    }
}

// Form.vue::maxWidth passes any CSS length on. Numbers, pixels and percents are the ones in use.
enum MaxWidth {
    Pixels(f32),
    Part(f32),
}

fn max_width(raw: &serde_json::Value) -> Option<MaxWidth> {
    let pixels = |n: f64| n.is_finite().then(|| MaxWidth::Pixels(n.clamp(160., 4096.) as f32));
    if let Some(n) = raw.as_f64() {
        return pixels(n);
    }
    let text = raw.as_str()?.trim();
    match text.strip_suffix('%') {
        Some(part) => part.trim().parse::<f32>().ok().filter(|n| n.is_finite()).map(|n| MaxWidth::Part((n / 100.).clamp(0.2, 1.))),
        None => pixels(text.strip_suffix("px").unwrap_or(text).trim().parse().ok()?),
    }
}

impl Workbench {
    fn ozma_measure_form(grid: &super::Grid, by_height: bool) -> impl IntoElement + use<> {
        let size = grid.form_size.clone();
        canvas(
            move |bounds, window, cx| {
                let old = size.replace(bounds.size);
                if (old.width - bounds.size.width).abs() > px(0.5) || by_height && (old.height - bounds.size.height).abs() > px(0.5) {
                    redraw_after_frame(window, cx);
                }
            },
            |_, _, _, _| (),
        )
        .absolute()
        .inset_0()
    }

    pub(super) fn ozma_form(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        if let Some(row) = view.detail_at(scope).filter(|r| *r < model.rows.len()) {
            let fits = view.fits_window();
            return div()
                .id(("ozma-record", row))
                .when(!fits, |d| d.flex_1())
                .when(fits, |d| d.h(view.window_height()).flex_initial())
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&view.grid_at(scope).detail_scroll)
                .child(self.ozma_entry(view, model, row, view.form_width(scope, window), window, cx))
                .into_any_element();
        }
        if model.rows.is_empty() {
            return div().p(px(20.)).child("No records").into_any_element();
        }
        // ListState is mutably borrowed while GPUI requests visible entries.
        let records = list(
            view.grid_at(scope).forms.clone(),
            self.ozma_processor(cx, move |wb, index: usize, window, cx| {
                let Some(view) = wb.ozma.as_ref() else { return div().into_any_element() };
                let Some(model) = view.model_at(scope).filter(|m| index < m.rows.len()) else {
                    return div().into_any_element();
                };
                wb.ozma_entry(view, model, index, view.form_width(scope, window), window, cx).into_any_element()
            }),
        )
        .size_full();
        // A window follows the height of its only record, up to the space around it.
        if view.fits_window() {
            return div().h(view.window_height()).flex_initial().min_h_0().child(records).into_any_element();
        }
        div().flex_1().min_h_0().child(records).into_any_element()
    }

    pub(super) fn ozma_entry(&self, view: &View, model: &Model, row: usize, width: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let native = view.design.native();
        let narrow = width < 640.;
        let wide = width >= 928.;
        let plan = native.then(|| view.form_plan(model, row, width));
        let limit = max_width(&model.attrs["max_width"]).unwrap_or(MaxWidth::Pixels(plan.as_ref().map_or(1280., |plan| plan.wanted)));
        let scope = model.scope;
        let grid = view.grid_at(scope);
        let blocks = view.form_layout(model, row);
        let title = view.record_title(model, row);
        let editorial = view.design.cards();
        let selector = model.ui_id(format!("ozma-entry-{row}"));
        let mut card = div()
            .id(selector.clone())
            .debug_selector(move || selector.clone())
            .role(Role::Group)
            .aria_label(title.clone())
            .w_full()
            .map(|card| match limit {
                MaxWidth::Pixels(width) => card.max_w(px(width)),
                MaxWidth::Part(part) => card.max_w(relative(part)),
            })
            .flex()
            .flex_col()
            .gap(px(8.))
            .when(!editorial, |card| card.bg(p.surface).border_1().border_color(p.border).rounded(px(5.)).p(px(12.)));
        // The header of the window already says what a new record is, and its footer how to leave it.
        let titled = native && scope == 0
            && (view.detail_window() || view.saves_in_footer() && view.route.metadata_only() && model.rows.len() == 1);
        let single_child = scope != 0
            && model.rows.len() == 1
            && view.layout_at(scope) == super::Layout::Form
            && !model.deleted(row)
            && !model.is_new(row)
            && super::model::label(&model.row_attrs[row]["title"]).is_none();
        if !single_child && !titled && (scope != 0 || model.rows.len() > 1 || model.deleted(row) || model.is_new(row) || view.detail_at(scope).is_some() || !editorial) {
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(SMALL))
                    // The tools leave during a read. The fields below must not follow.
                    .when(native, |d| d.min_h(px(CONTROL)))
                    .px(px(if native { EDGE } else { 10. }))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if model.is_new(row) { p.link } else { p.muted })
                            .child(title),
                    )
                    .child(self.ozma_row_tools_at(scope, row, cx)),
            );
        }
        if let Some(plan) = plan {
            card = card.child(self.ozma_form_blocks(view, model, row, width, &plan, window, cx));
            // The root form starts at the edge of its toolbar, a list of records keeps a gap between them.
            return div().relative().w_full().when(!single_child, |d| d.pb(px(SMALL))).flex().items_start().child(card)
                .child(Self::ozma_measure_form(grid, scope == 0 && view.fits_window()));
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
                            .rounded(px(12.))
                            .py(px(if section.title.is_none() { 10. } else { 0. }))
                            .overflow_hidden()
                    })
                    .flex()
                    .flex_col()
                    .min_w_0();
                if section.title.is_some() {
                    section_view = section_view.child(self.ozma_section_heading(view, model, row, (block_index, sec), section, cx));
                } else if let Some(stripe) = fill {
                    section_view = section_view.relative().child(div().absolute().left_0().top_0().w_full().h(px(3.)).bg(stripe));
                }
                if !collapsed {
                    let split = !section.right.is_empty() && wide;
                    let mut content = div().w_full().flex().when(!split, |el| el.flex_col()).items_start().when(editorial && !standalone, |d| {
                        d.px(px(if narrow { 12. } else { 25. }))
                        .pt(px(5.))
                        .pb(px(11.))
                    });
                    for fields in [&section.fields, &section.right] {
                        if fields.is_empty() {
                            continue;
                        }
                        content = content.child(
                            self.ozma_form_fields(view, model, row, fields, narrow, window, cx)
                                .w(relative(if split { 0.5 } else { 1. })),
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

    fn ozma_section_heading(&self, view: &View, model: &Model, row: usize, (block, sec): (usize, usize), section: &Section, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let scope = model.scope;
        let native = view.design.native();
        let editorial = view.design.cards();
        let key = (row, block, sec);
        let collapsed = view.grid_at(scope).collapsed.contains(&key);
        let title = section.title.clone().unwrap_or_default();
        let mut heading = div()
            .id(model.ui_id(format!("ozma-section-{row}-{block}-{sec}")))
            .debug_selector(move || format!("ozma-section-{row}-{block}-{sec}"))
            .flex()
            .items_center()
            .gap(px(TIGHT))
            .when(!editorial, |el| el.p(px(7.)))
            .when(editorial, |el| {
                el.when(native, |el| el.min_h(px(design::PANEL_HEADER)).py(px(TIGHT)).px(px(EDGE)).line_height(px(17.)))
                    .when(!native, |el| el.h(px(38.)).px(px(16.)))
                    .border_b_1()
                    .border_color(p.border)
                    .text_size(px(12.))
            })
            .when_some(p.section_fill(section, view.design, self.theme.kind.is_high_contrast()), |el, color| el.bg(color))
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
        if native {
            heading.child(div().min_w_0().child(title)).into_any_element()
        } else {
            heading.child(if editorial { title.to_uppercase() } else { title }).into_any_element()
        }
    }

    fn ozma_form_blocks(&self, view: &View, model: &Model, row: usize, width: f32, plan: &plan::Plan, window: &Window, cx: &mut Context<Self>) -> Div {
        let blocks = view.form_layout(model, row);
        let mut layout = div().flex().flex_col().w_full().gap(px(SMALL));
        for line in &plan.lines {
            let total: usize = blocks[line.clone()].iter().map(|b| b.span).sum();
            let mut shelf = div().flex().items_start().w_full().gap(px(SMALL));
            for index in line.clone() {
                let block = &blocks[index];
                let mut column = div().flex().flex_col().flex_1().min_w_0().gap(px(SMALL));
                column.style().flex_grow = Some(block.span as f32);
                let halves = plan::halves(width * block.span as f32 / total as f32);
                let mut sections = block.sections.iter().enumerate().peekable();
                while let Some((sec, section)) = sections.next() {
                    let cards = self.ozma_section(view, model, row, (index, sec), section, halves, plan, window, cx);
                    // Form.vue::form_sub_block_pair puts two consecutive cards side by side.
                    if section.span < 12 && halves && let Some((sec, next)) = sections.next_if(|(_, next)| next.span < 12) {
                        let next = self.ozma_section(view, model, row, (index, sec), next, halves, plan, window, cx);
                        column = column.child(div().flex().items_start().w_full().gap(px(SMALL)).child(cards.flex_1()).child(next.flex_1()));
                    } else {
                        column = column.child(cards);
                    }
                }
                if !model.deleted(row) && view.allows_actions_at(model.scope) {
                    for &index in &block.button_groups {
                        column = column.child(self.ozma_form_buttons(view, model, row, index, cx));
                    }
                }
                shelf = shelf.child(column);
            }
            layout = layout.child(shelf);
        }
        layout
    }

    // One card per titled section. Without a title an embedded view leaves the card and takes
    // the full width of the block, so a table never sits in a frame inside a frame.
    fn ozma_section(&self, view: &View, model: &Model, row: usize, (block, sec): (usize, usize), section: &Section, halves: bool, plan: &plan::Plan, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let mut stack = div().flex().flex_col().min_w_0().gap(px(SMALL));
        let embedded = model.scope != 0 && section.title.is_none();
        let card = || {
            div().flex().flex_col().w_full().min_w_0()
                .when(!embedded, |d| {
                    d.bg(p.surface).border_1().border_color(p.card_border).rounded(px(crate::workbench::islands::CARD_RADIUS)).overflow_hidden()
                })
        };
        let body = || div().w_full().flex().gap(px(SMALL)).items_start().px(px(EDGE)).py(px(SMALL));
        if section.title.is_none() && section.right.is_empty() && section.inset.is_empty() {
            let embeds = |field: &Field| View::embeds(model, row, field.col);
            let fill = p.section_fill(section, view.design, self.theme.kind.is_high_contrast());
            for part in section.fields.chunk_by(|a, b| !embeds(a) && !embeds(b)) {
                let fields = self.ozma_field_rows(view, model, row, part, plan, window, cx);
                if embeds(&part[0]) {
                    stack = stack.child(fields.when(embedded, |d| d.px(px(EDGE)).py(px(TIGHT))));
                    continue;
                }
                stack = stack.child(card()
                    .when_some(fill, |d, stripe| d.relative().child(div().absolute().left_0().top_0().w_full().h(px(3.)).bg(stripe)))
                    .child(body().child(fields.flex_1())));
            }
            return stack;
        }
        let mut content = card();
        if section.title.is_some() {
            content = content.child(self.ozma_section_heading(view, model, row, (block, sec), section, cx));
        }
        if !view.grid_at(model.scope).collapsed.contains(&(row, block, sec)) {
            let split = halves && !section.right.is_empty();
            let mut columns = body().when(!split, |d| d.flex_col());
            for fields in [&section.fields, &section.right] {
                if !fields.is_empty() {
                    columns = columns.child(self.ozma_field_rows(view, model, row, fields, plan, window, cx).when(split, |d| d.flex_1()).when(!split, |d| d.w_full()));
                }
            }
            content = content.child(columns);
            if !section.inset.is_empty() {
                content = content.child(
                    self.ozma_field_rows(view, model, row, &section.inset, plan, window, cx)
                        .bg(p.header)
                        .px(px(TIGHT))
                        .py(px(TIGHT))
                        .mx(px(SMALL))
                        .mb(px(SMALL))
                        .rounded(px(FIELD_RADIUS)),
                );
            }
        }
        stack.child(content)
    }

    fn ozma_field_rows(&self, view: &View, model: &Model, row: usize, fields: &[Field], plan: &plan::Plan, window: &Window, cx: &mut Context<Self>) -> Div {
        let group = plan.label.is_some() && !plan.columns && self.quiet_fields();
        let gap = if group { self.field_gap(TIGHT) } else if plan.label.is_some() { TIGHT } else { SMALL };
        let mut rows = div().flex().flex_col().min_w_0().gap(px(gap));
        // Fields right under each other share a column of fills. A checkbox or a value nobody can change ends the group.
        let filled = |field: Option<&Field>| {
            group && field.is_some_and(|f| {
                let cell = &model.rows[row][f.col];
                cell.kind["type"] != "bool" && cell.select_allowed && !View::embeds(model, row, f.col)
                    && !matches!(model.control(row, f.col), "buttons" | "static_text" | "static_image" | "qrcode" | "barcode")
                    && view.writable_form_field(model, row, f.col, f.disabled)
            })
        };
        let all = fields;
        let mut fields = fields.iter().enumerate().peekable();
        while let Some((index, field)) = fields.next() {
            let edges = Edges {
                top: !filled(index.checked_sub(1).map(|i| &all[i])),
                bottom: !filled(all.get(index + 1)),
            };
            let pairs = |field: &Field| plan.columns && field.span < 12 && !View::embeds(model, row, field.col);
            let first = self.ozma_field_row(view, model, row, field, edges, plan.label, window, cx);
            if !pairs(field) {
                rows = rows.child(first);
                continue;
            }
            let second = fields.next_if(|(_, next)| pairs(next)).map(|(_, field)| self.ozma_field_row(view, model, row, field, Edges::ALONE, plan.label, window, cx));
            rows = rows.child(div().flex().items_start().gap(px(SMALL)).child(first.flex_1()).child(second.unwrap_or_else(div).flex_1()));
        }
        rows
    }

    fn ozma_field_row(&self, view: &View, model: &Model, row: usize, field: &Field, edges: Edges, label: Option<f32>, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let col = field.col;
        let cell = &model.rows[row][col];
        let control = model.control(row, col);
        let caption = field
            .input_label(control, &model.columns[col])
            .filter(|_| model.attr(row, col, "show_caption") != false && model.attr(row, col, "caption") != false);
        let check = cell.kind["type"] == "bool" && cell.select_allowed && !matches!(control, "buttons" | "static_text");
        let widget = self.ozma_field(view, model, row, col, edges, field.disabled, window, cx);
        let mut container = div().min_w_0().when(!View::embeds(model, row, col) && view.grid_at(model.scope).changed.contains(&(row, col)), |d| {
            d.bg(p.selected).rounded(px(FIELD_RADIUS))
        });
        // A message about the field takes the place of its description.
        let problem = view.field_problem(model, row, col).map(|text| (text, self.color("errorForeground")));
        let hint = problem.or_else(|| Some((super::model::label(model.attr(row, col, "description")).filter(|hint| !hint.is_empty())?.to_owned(), p.muted)));
        let selector = model.ui_id(format!("ozma-hint-{row}-{col}"));
        let hint = hint.map(|(text, color)| {
            div().debug_selector(move || selector).pt(px(HAIR)).pb(px(TIGHT)).type_size(design::CAPTION).text_color(color).child(text)
        });
        let Some(caption) = caption else { return container.child(widget).children(hint) };
        let required = cell.required || !cell.nullable && view.writable_form_field(model, row, col, field.disabled);
        // The mark is part of the text, so it stays with the last word when the label wraps.
        let text = if required {
            let text = format!("{caption}\u{a0}*");
            let mark = HighlightStyle { color: Some(self.color("errorForeground").into()), ..Default::default() };
            StyledText::new(text.clone()).with_highlights([(text.len() - 1..text.len(), mark)])
        } else {
            StyledText::new(caption.to_owned())
        };
        let selector = model.ui_id(format!("ozma-caption-{row}-{col}"));
        let caption = div()
            .id(selector.clone())
            .debug_selector(move || selector.clone())
            .min_w_0()
            .text_color(p.muted)
            .type_size(design::BODY)
            .child(text);
        let first_line = px((CONTROL - 18.) / 2.);
        container = match label {
            Some(width) => container.flex().items_start().gap(px(SMALL))
                .child(caption.flex_none().w(px(width)).pt(first_line))
                .child(div().flex_1().min_w_0().child(widget).children(hint)),
            None if check => container.flex().items_start().gap(px(SMALL))
                .child(div().flex_none().child(widget))
                .child(div().flex_1().min_w_0().pt(first_line).child(caption.text_color(p.text)).children(hint)),
            None => container.flex().flex_col().gap(px(HAIR)).child(caption).child(widget).children(hint),
        };
        container
    }

    fn ozma_form_fields(&self, view: &View, model: &Model, row: usize, fields: &[Field], narrow: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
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
                .when(inline, |d| d.min_h(px(33.)).items_center().when(index > 0, |d| d.border_t_1().border_color(p.border)))
                .when(!inline, |d| {
                    d.flex_col().when(!embed || caption.is_some() || fields.len() > 1, |d| d.p(px(7.)))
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
                    .when(inline, |d| d.max_w(relative(0.48)).min_w_0())
                    .child(div().min_w_0().child(caption.to_owned()));
                if cell.required || (!cell.nullable && view.writable_form_field(model, row, col, field.disabled)) {
                    label = label.child(div().text_color(self.color("errorForeground")).child("*"));
                }
                container = container.child(label);
            }
            let control = self.ozma_widget(view, model, row, col, None, field.disabled, window, cx);
            let slot = div().min_w_0().when(inline, |d| d.flex_1());
            container = container.child(slot.child(control));
            group = group.child(container);
            if let Some(hint) = super::model::label(model.attr(row, col, "description")) {
                group = group.child(div().w_full().pb(px(4.)).text_size(px(12.)).text_color(p.muted).child(hint.to_string()));
            }
        }
        group
    }
}
