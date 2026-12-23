//! OzmaCRM kanban/{Board,Column,Card}.vue and views/board/RowCard.vue.
use super::super::{Rule, View, Workbench, colors::Tint, design};
use super::{Board, MIN_CARD_HEIGHT, Model, scroll};

const TITLE_LINE: f32 = 20.;
use crate::theme::{color_mix, contrast_ratio};
use gpui::{
    AnyElement, ClickEvent, Context, EntityId, FontWeight, KeyDownEvent, Render, Rgba, Role, SharedString, Window, div, list, prelude::*, px, rgb,
};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
struct DraggedCard {
    workbench: EntityId,
    generation: Arc<()>,
    row: usize,
    label: SharedString,
    colors: Colors,
}

impl Render for DraggedCard {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(design::LOOSE))
            .py(px(design::EDGE))
            .max_w(px(300.))
            .text_size(px(16.))
            .rounded(px(design::PANEL_RADIUS))
            .shadow_lg()
            .bg(self.colors.bg)
            .text_color(self.colors.fg)
            .truncate()
            .child(self.label.clone())
    }
}

#[derive(Clone, Copy)]
struct Colors {
    bg: Rgba,
    fg: Rgba,
    // The text a tint without its own color was checked against.
    ink: Rgba,
}

impl Colors {
    fn secondary(self) -> Rgba {
        let muted = color_mix(self.fg, 0.73, self.bg);
        if contrast_ratio(muted, self.bg) >= 4.5 { muted } else { self.fg }
    }

    fn resolve(self, tint: Tint, darker: bool) -> Self {
        let bg = tint.fill.unwrap_or(self.bg);
        let fg = tint.ink.or(tint.fill.is_some().then_some(self.ink)).unwrap_or(self.fg);
        Self { bg: if darker { color_mix(fg, 0.05, bg) } else { bg }, fg, ..self }
    }
}

impl Colors {
    fn over(self, bg: Rgba, tint: Tint) -> Self {
        let fg = [Some(self.ink), tint.ink].into_iter().flatten().find(|ink| contrast_ratio(*ink, bg) >= 4.5).unwrap_or(self.fg);
        Self { bg, fg, ..self }
    }
}

impl Board {
    fn can_rank(&self, view: &View, scope: usize) -> bool {
        let query = view.query_at(scope);
        self.order.is_none() || (!query.more && query.offset == 0 && query.search.is_empty())
    }
}

impl Workbench {
    fn board_tint(&self, variant: &Value, color: &Value) -> Tint {
        if variant.is_null() { self.ozma_tint(Rule::Color, color) } else { self.ozma_tint(Rule::Variant, variant) }
    }

    pub(in crate::workbench::ozma) fn ozma_board(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let board = match Board::get(model) {
            Ok(board) => board,
            Err(error) => return div().p(px(design::WIDE)).text_color(self.color("errorForeground")).child(error).into_any_element(),
        };
        let p = self.ozma_palette();
        let palette = Colors { bg: p.surface, fg: p.text, ink: p.text };
        let colors = if self.theme.kind.is_high_contrast() {
            palette
        } else {
            palette.resolve(self.board_tint(&model.attrs["kanban_variant"], &model.attrs["background_color"]), false)
        };
        let padding = if view.design.native() { 0. } else if view.design.cards() { 16. } else { 36. };
        let state = &view.grid_at(scope).board_scroll;
        let width = if view.design.native() { state.lane_width(board) } else { board.width };
        let scroll = state.viewport(model, board, padding, width);
        let mut container = div()
            .id(model.ui_id("ozma-board"))
            .flex()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .items_start()
            .overflow_x_scroll()
            .restrict_scroll_to_axis()
            .track_scroll(&scroll.horizontal)
            .when(view.design.native(), |d| {
                let before = scroll.horizontal.bounds().size.width;
                d.child(gpui::canvas(
                    move |bounds, window, cx| if (bounds.size.width - before).abs() > px(0.5) { crate::workbench::part_view::redraw_after_frame(window, cx) },
                    |_, _, _, _| (),
                ).absolute().inset_0())
            })
            .relative()
            .gap(px(scroll::GAP))
            .px(px(padding))
            .py(px(if view.design.native() { design::TIGHT } else { 30. }))
            .text_size(px(if view.design.native() { 14. } else { 16. }))
            .line_height(px(24.));
        if !view.design.cards() && self.theme.kind.is_light() && !self.theme.kind.is_high_contrast() {
            container = container.bg(rgb(0xf2f4f7));
        }
        let editable = view.idle() && view.can_edit_at(scope) && board.can_rank(view, scope) && model.attrs["soft_disabled"] != true;
        let create = &model.attrs["card_create_view"];
        let add = editable && (model.can_insert() || create.get("ref").unwrap_or(create)["name"].is_string());
        let native = view.design.native();
        let hc = self.theme.kind.is_high_contrast();
        let count_bg = if native && !hc { color_mix(colors.fg, 0.07, colors.bg) } else { colors.bg };
        let muted = if hc {
            colors.fg
        } else if native {
            Colors { bg: count_bg, ..colors }.secondary()
        } else {
            color_mix(colors.fg, 0.5, colors.bg)
        };
        let focus = p.focus;
        for (lane_index, lane) in board.lanes.iter().enumerate() {
            let title = SharedString::from(lane.title.clone());
            let mut header = div()
                .debug_selector(move || format!("ozma-board-header-{lane_index}"))
                .flex()
                .flex_none()
                .items_center()
                .h(px(24.))
                .px(px(if native { design::TIGHT } else { 8. }))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_weight(if native { FontWeight::SEMIBOLD } else { FontWeight::BOLD })
                        .child(title.clone()),
                );
            if !lane.cards.is_empty() {
                header = header.child(
                    div()
                        .debug_selector(move || format!("ozma-board-count-{lane_index}"))
                        .ml(px(design::SMALL))
                        .flex_none()
                        .text_color(muted)
                        .text_size(px(12.))
                        .when(native, |el| {
                            el.flex()
                                .items_center()
                                .justify_center()
                                .min_w(px(20.))
                                .h(px(20.))
                                .px(px(6.))
                                .rounded(px(10.))
                                .line_height(px(16.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .bg(count_bg)
                        })
                        .when(!native, |el| el.relative().bottom(px(4.)))
                        .child(lane.cards.len().to_string()),
                );
            }
            if add && !lane.value.is_null() {
                let icon = self.icon("add", 24., 20., colors.fg)
                    .id(("ozma-card-add", lane_index))
                    .debug_selector(move || format!("ozma-card-add-{lane_index}"))
                    .ml_auto()
                    .role(Role::Button)
                    .aria_label(format!("Add Card to {title}"))
                    .tab_index(0)
                    .rounded(px(4.))
                    .cursor_pointer()
                    .hover(|el| el.bg(color_mix(colors.fg, 0.10, colors.bg)))
                    .focus_visible(move |s| s.border_1().border_color(focus));
                header = header.child(if create.get("ref").unwrap_or(create)["name"].is_string() && board.create_defaults(lane).is_ok() {
                    self.ozma_link_control(icon, scope, None, move |view| {
                        let model = view.model_at(scope)?;
                        let board = Board::get(model).ok()?;
                        let lane = board.lanes.get(lane_index)?;
                        board.create_link(model, &board.create_defaults(lane).ok()?)
                    }, cx)
                } else {
                    icon.on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| wb.create_board_card(scope, lane_index, cx)))
                });
            }
            let count = lane.cards.len();
            let mut column = div()
                .id(("ozma-board-column", lane_index))
                .debug_selector(move || format!("ozma-board-column-{lane_index}"))
                .role(Role::List)
                .aria_label(title)
                .flex()
                .flex_col()
                .flex_none()
                .gap(px(if native { design::SMALL } else { 12. }))
                .pt(px(if native { design::SMALL } else { 20. }))
                .px(px(design::SMALL))
                .pb(px(design::TIGHT))
                .w(px(width))
                .max_h_full()
                .rounded(px(if view.design.native() { design::CARD_RADIUS } else { 12. }))
                .when(view.design.native(), |d| d.border_1().border_color(p.card_border))
                .bg(colors.bg)
                .text_color(colors.fg)
                .when(self.theme.kind.is_high_contrast(), |v| v.border_1().border_color(self.color("contrastBorder")))
                .child(header);
            if editable && !lane.value.is_null() {
                column = column
                    .drag_over::<DraggedCard>(move |s, _, _, _| {
                        let s = s.border_1().border_color(focus);
                        if native && !hc { s.bg(color_mix(focus, 0.08, colors.bg)) } else { s }
                    })
                    .on_drop(self.ozma_listener(cx, move |wb, card: &DraggedCard, _, cx| wb.drop_board_card(scope, card, lane_index, count, cx)));
            }
            if let Some(state) = scroll.list(lane_index) {
                let cards = list(state, self.ozma_processor(cx, move |wb, pos, _, cx| wb.board_card(scope, lane_index, pos, colors, cx)));
                column = column.child(div().h(px((lane.height + lane.long_titles(width) as f32 * TITLE_LINE).max(100.))).min_h_0().flex_shrink(1.).child(cards.size_full()));
            } else if native {
                column = column.child(
                    div()
                        .mb(px(8.))
                        .h(px(80.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(design::PANEL_RADIUS))
                        .text_size(px(13.))
                        .text_color(muted)
                        .when(!hc, |d| d.bg(color_mix(colors.fg, 0.025, colors.bg)))
                        .when(editable || hc, |d| {
                            d.border_1()
                                .border_dashed()
                                .border_color(if hc { p.control } else { color_mix(colors.fg, 0.19, colors.bg) })
                        })
                        .child("Empty"),
                );
            } else {
                column = column.child(
                    div().h(px(100.)).child(
                        div()
                            .py(px(32.))
                            .border_1()
                            .border_dashed()
                            .border_color(muted)
                            .text_color(muted)
                            .rounded(px(4.))
                            .text_center()
                            .child("Empty"),
                    ),
                );
            }
            container = container.child(column);
        }
        if !board.can_rank(view, scope) {
            return div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .child(
                    div()
                        .px(px(16.))
                        .text_color(p.muted)
                        .child("Only part of the board is loaded. Narrow the view to add or reorder ranked cards."),
                )
                .child(container)
                .into_any_element();
        }
        container.into_any_element()
    }

    fn create_board_card(&mut self, scope: usize, index: usize, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.idle()) else { return };
        let Some(model) = view.model_at(scope) else { return };
        let Ok(board) = Board::get(model) else { return };
        if !board.can_rank(view, scope) {
            return;
        }
        let Some(lane) = board.lanes.get(index) else { return };
        if model.attrs["soft_disabled"] == true {
            return;
        }
        let defaults = match board.create_defaults(lane) {
            Ok(values) => values,
            Err(error) => return self.ozma_error(error, cx),
        };
        if model.can_insert() {
            self.ozma_insert_row(scope, cx, |model, preselect| model.insert_board_card(preselect, defaults));
        }
    }

    fn drop_board_card(&mut self, scope: usize, card: &DraggedCard, index: usize, gap: usize, cx: &mut Context<Self>) {
        if card.workbench != cx.entity_id() {
            return;
        }
        let Some(view) = self.ozma.as_ref().filter(|v| v.idle()) else { return };
        let Some(model) = view.model_at(scope) else { return };
        let Ok(board) = Board::get(model) else { return };
        if !board.can_rank(view, scope) {
            return;
        }
        if !Arc::ptr_eq(&board.generation, &card.generation) {
            return;
        }
        let Some(lane) = board.lanes.get(index) else { return };
        match board.move_card(model, card.row, lane, gap) {
            Ok(patch) if !patch.is_empty() => self.ozma_patch(scope, patch, cx),
            Err(error) => self.ozma_error(error, cx),
            _ => {}
        }
    }

    fn board_card(&self, scope: usize, index: usize, pos: usize, base: Colors, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref() else { return div().into_any_element() };
        let Some(model) = view.model_at(scope) else { return div().into_any_element() };
        let Ok(board) = Board::get(model) else { return div().into_any_element() };
        let Some(card) = board.lanes.get(index).and_then(|l| l.cards.get(pos)) else {
            return div().into_any_element();
        };
        let row = card.row;
        let attrs = |key: &str| model.row_attrs[row].get(key).unwrap_or(&model.attrs[key]);
        let hc = self.theme.kind.is_high_contrast();
        let native = view.design.native();
        let p = self.ozma_palette();
        let mut outline = None;
        let colors = if hc {
            base
        } else {
            let tint = self.board_tint(attrs("card_variant"), attrs("card_color"));
            // Card.vue draws a plain card in the theme's own card colors, not in the lane's.
            let plain = base.resolve(if self.ozma_web_look() { self.ozma_tint(Rule::Variant, &"kanbanCard".into()) } else { Tint::default() }, true);
            // A whole card in the full color would outweigh a row of the table. The outline carries the rest of it.
            outline = tint.edge.filter(|_| native && tint.fill.is_some());
            match tint.fill.filter(|_| native) {
                Some(fill) => plain.over(color_mix(fill, 0.45, plain.bg), tint),
                None => if tint == Tint::default() { plain } else { base.resolve(tint, true) },
            }
        };
        let secondary = if native && !hc && card.lines.len() > 1 {
            colors.secondary()
        } else {
            colors.fg
        };
        let label: SharedString = card
            .lines
            .first()
            .map(|&col| model.rows[row][col].card_text())
            .or_else(|| model.board_row_title(row))
            .map_or_else(|| format!("Record {}", view.offset_at(scope) + row + 1), str::to_owned)
            .into();
        let focus = p.focus;
        let board_enabled = view.idle() && view.allows_actions_at(scope) && model.attrs["soft_disabled"] != true;
        let can_edit = board_enabled && view.can_edit_at(scope);
        // The gap before this card belongs to the lane. Only the dragged row changes.
        let accepts_drop = can_edit && !board.lanes[index].value.is_null() && board.can_rank(view, scope);
        let enabled = board_enabled && model.row_attrs[row]["soft_disabled"] != true;
        let active = enabled && can_edit;
        let edit = active && card.editable;
        let link = enabled.then(|| model.row_link(row)).flatten();
        let linked = link.is_some();
        let detail = enabled && (edit || !linked);
        let overlay = active && card.tools && model.row_actions[row].is_empty();
        let mut item = div()
            .id(("ozma-board-card", row))
            .relative()
            .group("ozma-card")
            .debug_selector(move || format!("ozma-board-card-{row}"))
            .role(Role::ListItem)
            .aria_label(label.clone())
            .rounded(px(design::PANEL_RADIUS))
            .bg(colors.bg)
            .text_color(colors.fg)
            .when(hc, |v| v.border_1().border_color(self.color("contrastBorder")))
            .when(!hc && native, |v| {
                let edge = outline.map_or_else(|| color_mix(colors.fg, 0.12, colors.bg), |edge| color_mix(edge, 0.7, colors.bg));
                // Over the card, so that the outline takes no room from its lines.
                v.child(div().absolute().inset_0().rounded(px(design::PANEL_RADIUS)).border_1().border_color(edge)
                    .group_hover("ozma-card", |v| v.border_color(color_mix(colors.fg, 0.28, colors.bg))))
            })
            .when(accepts_drop, |item| {
                item.drag_over::<DraggedCard>(move |s, _, _, _| s.border_t_2().border_color(focus))
                    .on_drop(self.ozma_listener(cx, move |wb, drag: &DraggedCard, _, cx| wb.drop_board_card(scope, drag, index, pos, cx)))
            });
        if active && accepts_drop && board.order.is_none_or(|order| model.rows[row][order].select_allowed)
            && (model.rows[row][board.group].editable || board.order.is_some_and(|order| model.rows[row][order].editable))
        {
            let payload = DraggedCard {
                row,
                workbench: cx.entity_id(),
                generation: board.generation.clone(),
                label: label.clone(),
                colors,
            };
            let keyboard = payload.clone();
            let end = board.lanes[index].cards.len();
            item = item
                .tab_index(0)
                .focus_visible(move |s| s.border_1().border_color(focus))
                .aria_description("Move Card With Alt+Arrow Keys")
                .cursor_grab()
                .on_drag(payload, |drag, _, _, cx| cx.new(|_| drag.clone()))
                .on_key_down(self.ozma_listener(cx, move |wb, event: &KeyDownEvent, _, cx| {
                    let mods = event.keystroke.modifiers;
                    if !mods.alt || mods.platform || mods.shift || mods.control {
                        return;
                    }
                    let (lane, gap) = match event.keystroke.key.as_str() {
                        "left" if index > 0 => (index - 1, 0),
                        "right" => (index + 1, 0),
                        "up" if pos > 0 => (index, pos - 1),
                        "down" if pos + 1 < end => (index, pos + 2),
                        _ => return,
                    };
                    cx.stop_propagation();
                    wb.drop_board_card(scope, &keyboard, lane, gap, cx);
                }));
        }
        let inset = if native { design::SMALL } else { 12. };
        let tools_top = if native { 10. } else { 4. };
        // The tools appear on hover, over the end of a title that has the whole width until then.
        let floats = native && !hc && !card.lines.is_empty();
        let reserve = if floats { 0. } else { 28. * f32::from(u8::from(detail) + u8::from(overlay)) };
        let mut body = div()
            .id(("ozma-board-content", row))
            .min_h(px(MIN_CARD_HEIGHT))
            .py(px(design::EDGE))
            .px(px(inset))
            .flex()
            .flex_col()
            .gap(px(design::SMALL));
        if let Some(link) = link {
            body = body
                .tab_index(0)
                .role(Role::Link)
                .aria_label(format!("Open Card {label}"))
                .cursor_pointer()
                .focus_visible(move |s| s.border_1().border_color(focus));
            body = self.ozma_link_control(body, scope, None, move |_| Some(link.clone()), cx);
        }
        if card.lines.is_empty() {
            body = body.child(
                div()
                    .id(("ozma-board-fallback", row))
                    .debug_selector(move || format!("ozma-board-fallback-{row}"))
                    .px(px(4.))
                    .h(px(24.))
                    .mr(px(reserve))
                    .font_weight(FontWeight::SEMIBOLD)
                    .truncate()
                    .child(label),
            );
        }
        for (line_index, &col) in card.lines.iter().enumerate() {
            let cell = &model.rows[row][col];
            let variant_attr = model.attr(row, col, "cell_variant");
            let color = model.attr(row, col, "cell_color");
            let tint = self.ozma_cell_tint(model, row, col);
            let line = if hc || (variant_attr.is_null() && color.is_null()) {
                // The title, the main value, then the rest.
                if line_index > usize::from(native) { Colors { fg: secondary, ..colors } } else { colors }
            } else {
                colors.resolve(tint, tint.fill.is_some())
            };
            let mut field = div()
                .id(("ozma-board-cell", col))
                .debug_selector(move || format!("ozma-board-cell-{row}-{col}"))
                .flex()
                .items_center()
                .gap(px(4.))
                .map(|d| if tint.fill.is_some() && !hc { d.ml(px(4.)).px(px(6.)) } else { d.px(px(4.)) })
                .when(line_index > 0 || !native, |d| d.h(px(24.)))
                .when(line_index == 0 && native, |d| d.min_h(px(24.)).line_height(px(TITLE_LINE)))
                .rounded(px(design::FIELD_RADIUS))
                // The tools of a card stand beside its first line only.
                .when(line_index == 0, |d| d.font_weight(FontWeight::SEMIBOLD).mr(px(reserve)))
                .when(tint.fill.is_some(), |d| d.self_start().max_w_full())
                .when(line_index > 0, |d| d.text_size(px(if native { 13. } else { 14. })))
                .when(line_index == 1 && native, |d| d.font_weight(FontWeight::MEDIUM))
                .text_color(line.fg)
                .bg(line.bg);
            if let Some(icon) = model.attr(row, col, "icon").as_str() {
                if let Some(name) = board_icon(icon) {
                    field = field.child(self.icon(name, 20., 18., line.fg));
                } else if !icon.is_ascii() {
                    field = field.child(div().flex_none().text_size(px(20.)).child(icon.to_owned()));
                }
            }
            let text = div().min_w_0().flex_1().child(cell.card_text().to_owned());
            field = field.child(if line_index == 0 && native { text.whitespace_normal().text_ellipsis().line_clamp(2) } else { text.truncate() });
            if !linked && active && cell.editable && model.control(row, col) != "iframe" {
                field = field
                    .role(Role::Button)
                    .aria_label(format!("{} {}", model.columns[col], cell.card_text()))
                    .tab_index(0)
                    .focus_visible(move |s| s.border_1().border_color(focus))
                    .cursor_pointer()
                    .hover(|s| s.bg(color_mix(line.fg, 0.08, line.bg)))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| {
                        cx.stop_propagation();
                        wb.ozma_edit_at(scope, row, col, window, cx);
                    }));
            }
            body = body.child(field);
        }
        item = item.child(body);
        if detail {
            let generation = board.generation.clone();
            let (id, icon, title) = if edit {
                (format!("ozma-board-edit-{row}"), "edit", "Edit Card")
            } else {
                (format!("ozma-open-{row}"), "open-preview", "Open Record")
            };
            let button = self.ozma_icon_button(model.ui_id(id), icon, title, cx, move |wb, window, cx| {
                let Some(view) = wb.ozma.as_mut().filter(|v| v.idle() && (!edit || v.can_edit_at(scope)) && v.allows_actions_at(scope)) else { return };
                if let Some(board) = view.model_at(scope).and_then(|m| Board::get(m).ok())
                    && Arc::ptr_eq(&generation, &board.generation)
                {
                    if view.expanded_scope() == Some(scope) {
                        window.focus(&view.focus, cx);
                    }
                    view.set_detail(scope, Some(row));
                    view.load_visible(scope);
                    cx.notify();
                }
            });
            item = item.child(
                button
                    .absolute()
                    .right(px(4.))
                    .top(px(tools_top))
                    .when(floats, |d| d.bg(colors.bg))
                    .when(!hc && !card.lines.is_empty() && view.design.cards(), |d| d.opacity(0.).group_hover("ozma-card", |s| s.opacity(1.)))
                    .focus_visible(move |s| s.opacity(1.).border_1().border_color(focus)),
            );
        }
        if card.tools && active {
            item = item.child(
                div()
                    .id("ozma-board-tools")
                    .rounded(px(6.))
                    .when(overlay && floats, |el| el.group_hover("ozma-card", |el| el.bg(colors.bg)))
                    .when(overlay, |el| el.absolute().right(px(if detail { 32. } else { 4. })).top(px(tools_top)))
                    .when(!overlay, |el| el.mx(px(8.)).pb(px(8.)).overflow_x_scroll().restrict_scroll_to_axis())
                    .child(self.ozma_row_tools_at(scope, row, cx)),
            );
        }
        div().pb(px(8.)).child(item).into_any_element()
    }
}

fn board_icon(icon: &str) -> Option<&'static str> {
    Some(match icon {
        "person" | "account_circle" | "user" => "person",
        "people" | "group" => "organization",
        "phone" | "call" => "call-outgoing",
        "mail" | "email" => "mail",
        "schedule" | "access_time" => "clockface",
        "event" | "calendar_today" => "calendar",
        "business" | "work" => "briefcase",
        "priority_high" | "warning" => "warning",
        "star" => "star-full",
        "favorite" => "heart",
        "done" | "check" => "check",
        "attach_money" | "payments" => "credit-card",
        "place" | "location_on" => "location",
        "description" => "file-text",
        "comment" => "comment",
        _ => return None,
    })
}
