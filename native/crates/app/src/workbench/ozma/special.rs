//! OzmaCRM components/views/{Menu,MultiSelect,Timeline}.vue share the UserView's pending transaction.
mod menu;
mod timeline;

use super::{View, Workbench, chrome::label, model::Model, palette::Palette, variant};
use crate::theme::{color_mix, contrast_ratio, make_opaque};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, Rgba, Role, Stateful, div, prelude::*, px};
use serde_json::{Value, json};

pub(super) use timeline::{Events, Timeline, needs_author, timeline_defaults};

fn reference_column(model: &Model) -> Option<usize> {
    let col = model.column_attrs.iter().position(|attrs| attrs["select"] == true).unwrap_or(0);
    let field = &model.column_info.get(col)?["mainField"]["field"]["fieldType"];
    (field["type"] == "reference").then_some(col)
}

// links.ts attrToLinkRef: id belongs to the selected entity, while deletion targets the join row.
fn reference_link(raw: &Value, id: &Value) -> Option<Value> {
    if raw.is_string() {
        return Some(raw.clone());
    }
    if !raw.is_object() {
        return None;
    }
    let mut link = raw.clone();
    if link.get("href").is_none() && link["new"] != true && id.is_i64() {
        if link.get("args").is_none() {
            link["args"] = json!({});
        }
        link["args"].as_object_mut()?.entry("id").or_insert_with(|| id.clone());
    }
    Some(link)
}

pub(super) fn can_add_reference(model: &Model, col: usize) -> bool {
    model.field_cell(None, col).is_some_and(|cell| cell.editable && cell.select_allowed && cell.kind["type"] == "reference")
}

fn selected_link(model: &Model, row: usize, col: usize) -> Option<Value> {
    if !model.field_cell(Some(row), col)?.select_allowed || model.field_disabled(row, col) {
        return None;
    }
    let raw = model.attr(row, col, "row_link");
    if !super::table::row_link_enabled(raw) {
        return None;
    }
    reference_link(raw, model.value(row, col))
}

fn chip_colors(p: &Palette, option: &Value, native: bool, high_contrast: bool) -> (Rgba, Rgba, Rgba) {
    if high_contrast {
        return (p.surface, p.text, p.control);
    }
    let (background, foreground) = variant(option);
    if !native {
        return (background.unwrap_or(p.surface), foreground.unwrap_or(p.text), p.border);
    }
    let background = background.filter(|c| c.a > 0.);
    let fill = background.map_or_else(|| color_mix(p.link, 0.08, p.surface), |color| p.status_fill(color));
    let edge = background.map_or(p.border, |color| color_mix(make_opaque(color, p.surface), 0.4, fill));
    let text = foreground.filter(|color| contrast_ratio(make_opaque(*color, fill), fill) >= 4.5).unwrap_or(p.text);
    (fill, text, edge)
}

struct ChipStyle {
    palette: Palette,
    native: bool,
    active: bool,
    high_contrast: bool,
    height: f32,
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_multiselect(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let Some(col) = reference_column(model) else {
            return div().p(px(12.)).child("Mark a reference column with select = true.").into_any_element();
        };
        let p = self.ozma_palette();
        let native = view.design.native();
        let compact = native && (scope != 0 || view.compact);
        let heading = native && !compact;
        let caption = model.column_caption(col);
        let edit = view.can_edit_at(scope) && !model.blank;
        let active = view.idle() && view.live.inflight.is_none();
        let add = edit && can_add_reference(model, col);
        let mut clear = edit;
        let mut count = 0;
        let height = if compact { 25. } else if native { 28. } else { 27. };
        let style = ChipStyle { palette: p, native, active, high_contrast: self.theme.kind.is_high_contrast(), height };
        let mut chips = div().flex().flex_wrap().items_center().min_w_0().w_full().gap(px(if heading { 6. } else { 4. }));
        for row in 0..model.rows.len() {
            if model.deleted(row) {
                continue;
            }
            count += 1;
            let removable = edit && model.can_delete(row);
            clear &= removable;
            let link = edit && selected_link(model, row, col).is_some();
            chips = chips.child(self.ozma_reference_chip(model, row, col, link, removable, &style, cx));
        }
        let empty = count == 0;
        if empty && (heading || !add) {
            let text = label("No Selection");
            chips = chips.child(
                div()
                    .id("ozma-empty-selection")
                    .role(Role::Group)
                    .aria_label(text.clone())
                    .min_w_0()
                    .truncate()
                    .text_color(p.muted)
                    .child(text),
            );
        }
        if add && active && !empty {
            chips = chips.child(
                div()
                    .id("ozma-reference-space")
                    .h(px(height))
                    .flex_1()
                    .cursor_pointer()
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(scope, col, window, cx))),
            );
        }
        let mut actions = div().flex().items_center().gap(px(4.)).min_w_0().max_w_full();
        if clear && !empty {
            if active {
                let icon = if native { "clear-all" } else { "close" };
                actions = actions.child(self.ozma_tool_icon(model.ui_id("ozma-clear-references"), icon, "Remove All on Page", cx, move |wb, w, cx| {
                    let Some(model) = wb.ozma.as_ref().and_then(|v| v.model_at(scope)) else { return };
                    let rows = (0..model.rows.len()).filter(|&r| !model.deleted(r)).collect();
                    wb.ozma_delete_at(scope, rows, w, cx);
                }));
            } else {
                actions = actions.child(div().size(px(28.)));
            }
        }
        if add {
            actions = actions.child(self.ozma_add_reference_button(model, col, empty, &style, cx));
        }
        let id = model.ui_id("ozma-multiselect");
        let mut panel = div()
            .id(id.clone())
            .debug_selector(move || id.clone())
            .role(Role::List)
            .aria_label(format!("{caption} · {count}"))
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .when(native, |d| {
                d.bg(p.surface).text_color(p.text).text_size(px(13.))
                    .p(px(if compact { 6. } else { 12. }))
                    .gap(px(8.))
                    .when(scope == 0, |d| d.border_1().border_color(p.card_border).rounded(px(crate::workbench::islands::CARD_RADIUS)))
            })
            .when(!native, |d| d.p(px(9.)).bg(color_mix(p.control, 0.16, p.page)).border_1().border_color(p.control).rounded(px(6.)));
        if heading {
            let title = if caption == "Value" { label("Selection") } else { caption.to_owned() };
            panel = panel.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .min_w_0()
                    .child(div().id("ozma-selection-caption").min_w_0().truncate().font_weight(FontWeight::SEMIBOLD)
                        .tooltip(self.title_tooltip(title.clone())).child(title))
                    .child(div().id("ozma-selection-count").flex_none().text_size(px(12.)).text_color(p.muted)
                        .tooltip(self.title_tooltip(label("Selected on This Page"))).child(count.to_string()))
                    .child(actions.flex_none().ml_auto()),
            );
        } else if add || clear && !empty {
            chips = chips.child(actions.when(!empty, |d| d.ml_auto()).when(empty && !native, |d| d.flex_1()));
        }
        div()
            .id(model.ui_id("ozma-selected-values"))
            .min_w_0()
            .min_h_0()
            .when(!native, |d| d.p(px(4.)))
            .overflow_y_scroll()
            .child(panel.child(chips))
            .into_any_element()
    }

    fn ozma_reference_chip(
        &self, model: &Model, row: usize, col: usize, link: bool, removable: bool, style: &ChipStyle, cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let ChipStyle { palette: p, native, active, high_contrast, height } = *style;
        let scope = model.scope;
        let cell = &model.rows[row][col];
        let name = if cell.display.is_empty() { cell.current_pun().unwrap_or("–") } else { cell.display.as_str() };
        let option = if cell.select_allowed { model.attr(row, col, "option_variant") } else { &Value::Null };
        let (fill, ink, border) = chip_colors(&p, option, native, high_contrast);
        let changed = cell.dirty || model.is_new(row);
        let mut chip = div()
            .id(("ozma-chip", row))
            .debug_selector(move || format!("ozma-chip-{row}"))
            .role(Role::ListItem)
            .aria_label(name.to_owned())
            .flex()
            .items_center()
            .min_w_0()
            .max_w_full()
            .gap(px(if native { 2. } else { 4. }))
            .h(px(height))
            .pl(px(8.))
            .pr(px(if native && (link || removable) { 2. } else { 8. }))
            .rounded(px(if native { 6. } else { 8. }))
            .bg(fill)
            .text_color(ink)
            .border_1()
            .border_color(if changed { p.focus } else { border })
            .when(native, |d| d.text_size(px(13.)).font_weight(if changed { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM }))
            .child(
                div()
                    .id("ozma-chip-name")
                    .min_w_0()
                    .truncate()
                    .tooltip(self.title_tooltip(name.to_owned()))
                    .child(super::model::table_preview(name).into_owned()),
            );
        let icon = |id: &'static str, glyph: &str, title: String| {
            self.icon(glyph, if native { 21. } else { 16. }, 14., ink)
                .id((id, row))
                .debug_selector(move || format!("{id}-{row}"))
                .flex_none()
                .rounded(px(4.))
                .aria_label(title.clone())
                .tooltip(self.title_tooltip(title))
                .aria_disabled(!active)
                .when(!active && !high_contrast, |d| d.opacity(0.55))
                .when(active, |el| {
                    el.tab_index(0)
                        .cursor_pointer()
                        .hover(|d| d.bg(p.selected))
                        .focus_visible(move |d| d.border_1().border_color(p.focus))
                })
        };
        if link {
            let open = icon("ozma-reference-link", "link-external", format!("Open {name}")).role(Role::Link);
            chip = chip.child(open.when(active, |el| {
                self.ozma_link_control(el, scope, None, move |v| selected_link(v.model_at(scope)?, row, col), cx)
            }));
        }
        if removable {
            let remove = icon("ozma-remove-reference", "close", format!("Remove {name}")).role(Role::Button);
            chip = chip.child(remove.when(active, |el| {
                el.on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_delete_at(scope, vec![row], window, cx)))
            }));
        }
        chip
    }

    fn ozma_add_reference_button(&self, model: &Model, col: usize, empty: bool, style: &ChipStyle, cx: &mut Context<Self>) -> Stateful<Div> {
        let ChipStyle { palette: p, native, active, height, .. } = *style;
        let scope = model.scope;
        let caption = model.column_caption(col);
        let title = format!("{} {caption}", label("Add"));
        let id = model.ui_id("ozma-add-reference");
        div()
            .id(id.clone())
            .debug_selector(move || id.clone())
            .role(Role::Button)
            .aria_label(title.clone())
            .tooltip(self.title_tooltip(title))
            .aria_disabled(!active)
            .when(!active && !style.high_contrast, |el| el.opacity(0.55))
            .flex()
            .items_center()
            .min_w_0()
            .h(px(height))
            .when(native, |d| {
                d.px(px(self.button_padding(7., height))).gap(px(4.)).rounded(px(self.button_radius(6.))).border_1().border_color(p.control)
                    .bg(p.surface).text_color(p.text).text_size(px(13.)).font_weight(FontWeight::MEDIUM)
                    .child(self.icon("add", 16., 15., p.link))
                    .child(div().min_w_0().truncate().child(label(if empty { "Select…" } else { "Add" })))
            })
            .when(!native, |d| {
                d.gap(px(8.)).px(px(6.)).text_color(p.muted)
                    .when(empty, |el| el.flex_1().justify_between().child("Select…"))
                    .when(!empty, |el| el.border_l_1().border_color(p.control))
                    .child(self.icon("chevron-down", 16., 14., p.muted))
            })
            .when(active, |el| {
                el.tab_index(0)
                    .cursor_pointer()
                    .hover(|d| d.bg(p.selected))
                    .focus_visible(move |d| d.border_1().border_color(p.focus))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(scope, col, window, cx)))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chip_variants_keep_contrast_and_yield_to_high_contrast_colors() {
        use gpui::rgb;
        for (surface, text) in [(rgb(0xffffff), rgb(0x25272a)), (rgb(0x191a1c), rgb(0xd5d7dd))] {
            let p = Palette {
                surface, text, page: surface, header: surface, hover: surface, border: text, card_border: text, focus: text,
                input: surface, input_focused: surface, field_line: text, focus_line: text, error_line: text, control: text, muted: text, accent: text, link: text, on_accent: surface, selected: surface,
            };
            let option = json!({"background":"#e0234e","foreground":"#e0234e"});
            let (fill, ink, _) = chip_colors(&p, &option, true, false);
            assert!(fill.r > fill.g && contrast_ratio(ink, fill) >= 4.5);
            assert_eq!(chip_colors(&p, &option, true, true), (p.surface, p.text, p.control));
            assert_eq!(chip_colors(&p, &json!("warning"), false, false).0, rgb(0xffc107));
        }
    }

    #[test]
    fn disabled_or_unbindable_links_leave_the_chip_without_an_open_action() {
        for link in [json!({"ref":{"name":"person"},"args":null}), json!({"ref":{"name":"person"},"disabled":true})] {
            let model = Model::parse(&json!({
                "info":{"columns":[{"name":"owner"}]},
                "result":{"attributes":{"type":"multi_select"},"columnAttributes":[{"row_link":link}],
                    "rows":[{"values":[{"value":42,"pun":"Operator"}]}]}
            })).unwrap();
            assert!(selected_link(&model, 0, 0).is_none());
        }
    }

    #[test]
    fn denied_reference_keeps_the_public_chip_without_linking_the_target() {
        let mut page = json!({
            "info":{"columns":[{"name":"owner","mainField":{"field":{"fieldType":{"type":"reference","entity":{"schema":"crm","name":"people"}}}}}]},
            "result":{"attributes":{"type":"multi_select"},"columnAttributes":[{"select":true,"row_link":{"ref":{"name":"person"}}}],
                "rows":[{"values":[{"value":42,"pun":"Operator"}]}]}
        });
        let model = Model::parse(&page).unwrap();
        let col = reference_column(&model).unwrap();
        assert_eq!(selected_link(&model, 0, col).unwrap()["args"]["id"], 42);
        page["permissions"] = json!({"crm.people":{"access":{"select":false}}});
        let model = Model::parse(&page).unwrap();
        assert_eq!(model.rows[0][col].display, "Operator");
        assert!(selected_link(&model, 0, col).is_none());
    }

    #[test]
    fn reference_links_default_to_the_selected_value_without_overriding_explicit_args() {
        let raw = json!({"ref":{"schema":"crm","name":"customer"}, "args":{"mode":"edit"}});
        let link = reference_link(&raw, &json!(7)).unwrap();
        assert_eq!(link["args"], json!({"mode":"edit","id":7}));
        assert_eq!(reference_link(&link, &json!(8)), Some(link));
        assert_eq!(reference_link(&Value::Null, &json!(7)), None);
    }
}
