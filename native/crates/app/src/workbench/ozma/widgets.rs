//! Native equivalents of FormControl.vue and TableCell.vue. Metadata controls presentation;
//! editable fields are still checked against the role's entity permissions.
use super::{
    View, Workbench,
    model::{Model, label},
    variant,
};
use crate::theme::{color_mix, parse_hex};
use crate::workbench::markdown_view::MarkdownStyle;
use gpui::{AnyElement, ClickEvent, Context, FontWeight, Role, Window, div, prelude::*, px, rgb};
use serde_json::Value;

fn markdown_link(wb: &mut Workbench, href: &str, window: &mut Window, cx: &mut Context<Workbench>) {
    wb.ozma_link(Value::from(href), None, window, cx);
}

impl super::palette::Palette {
    pub(super) fn markdown_style(self) -> MarkdownStyle {
        let p = self;
        MarkdownStyle {
            font_size: 14.,
            line_height: 23.,
            foreground: p.text,
            link_foreground: p.link,
            action_handler: Some(markdown_link),
            code_foreground: None,
            code_background: Some(p.header),
            selectable: false,
            code_font: None,
        }
    }
}

fn tone(name: &str) -> Option<gpui::Rgba> {
    Some(rgb(match name {
        "success" => 0x219667,
        "teal" => 0x109689,
        "warning" => 0xd09013,
        "danger" => 0xdc3545,
        "info" => 0x4478c7,
        "purple" => 0x9256c5,
        "violet" => 0x7656d6,
        "clay" => 0xd97757,
        "neutral" => 0x888889,
        _ => return None,
    }))
}

impl Workbench {
    pub(super) fn ozma_links(&self, scope: usize, value: &Value, row: Option<usize>, id: &str, cx: &mut Context<Self>) -> AnyElement {
        let mut bar = div().flex().flex_wrap().items_center().gap(px(5.));
        let links = value.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(value));
        for (i, link) in links.iter().enumerate() {
            if !link.is_object() || link["visible"] == false || matches!(link["display"].as_str(), Some("selection_panel" | "selectionPanel")) {
                continue;
            }
            let key = format!("{id}-{i}");
            if link["buttons"].is_array() {
                bar = bar.child(self.ozma_links(scope, &link["buttons"], row, &key, cx));
                continue;
            }
            let caption = label(&link["caption"])
                .or_else(|| label(&link["name"]))
                .or_else(|| label(&link["action"]["name"]))
                .or_else(|| label(&link["ref"]["name"]))
                .unwrap_or("Open")
                .to_owned();
            let button = link.clone();
            if link["disabled"] == true || link["soft_disabled"] == true {
                bar = bar.child(div().text_color(self.color("descriptionForeground")).child(caption));
            } else {
                bar = bar.child(self.ozma_button(key, caption, link["variant"] == "primary", cx, move |wb, w, cx| {
                    wb.ozma_link_at(scope, button.clone(), row, w, cx)
                }));
            }
        }
        bar.into_any_element()
    }

    pub(super) fn ozma_widget(&self, view: &View, model: &Model, row: usize, col: usize, form: bool, disabled: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let cell = &model.rows[row][col];
        let value = model.value(row, col);
        let attr = |key: &str| model.attr(row, col, key);
        let control = model.control(row, col);
        let kind = cell.kind["type"].as_str().unwrap_or_default();
        let scope = model.scope;
        if form && let Some(note) = self.ozma_note_at(view, scope, row, col, window, cx) {
            return note;
        }
        if view.editing(scope, row, col) {
            return self.ozma_input_field(view, window, cx);
        }
        let enabled = view.idle() && !disabled && !model.deleted(row) && attr("soft_disabled") != true;
        let editable = cell.editable && view.can_edit_at(scope) && !disabled && !model.deleted(row) && (enabled || view.text_edit.is_some());
        let id = model.ui_id(format!("ozma-value-{row}-{col}"));
        let selector = id.clone();
        let height = attr("control_height").as_f64().map(|h| h.clamp(26., 600.) as f32);
        let mut content = div()
            .id(id.clone())
            .debug_selector(move || selector.clone())
            .role(if editable { Role::Button } else { Role::Group })
            .aria_label(format!("{}: {}", model.columns[col], cell.display))
            .flex()
            .w_full()
            .min_w_0()
            .gap(px(6.))
            .items_center();
        if model.deleted(row) {
            return content.line_through().child(div().truncate().child(cell.display.clone())).into_any_element();
        }
        if control == "buttons" {
            return if enabled {
                self.ozma_links(scope, value, Some(row), &id, cx)
            } else {
                content.into_any_element()
            };
        }
        if control == "user_view" {
            return self.ozma_nested(view, model, row, col, form, disabled, window, cx);
        }
        if control == "iframe" {
            return self.ozma_frame_control(view, model, row, col, form, enabled, window, cx);
        }
        if let Some(media) = &cell.media {
            let h = if form {
                height.unwrap_or(if control == "barcode" { 142. } else { 200. })
            } else {
                model.table_media_height(row, col)
            };
            if control == "static_image"
                && let Some(href) = value.as_str().filter(|s| s.starts_with("https://") || s.starts_with("http://"))
            {
                let link = Value::from(href);
                return self.ozma_button(id, "Open Image", false, cx, move |wb, w, cx| wb.ozma_link_at(scope, link.clone(), None, w, cx));
            }
            return content.overflow_hidden().child(media.render(h)).into_any_element();
        }
        let link = if kind == "reference" {
            value.as_i64().map(|id| super::navigation::with_id(attr("link"), Some(id))).unwrap_or_default()
        } else {
            attr("link").clone()
        };
        let array_link = kind == "array" && cell.kind["subtype"]["type"] == "reference" && link.is_object();
        let linked = !array_link && enabled && !link.is_null() && (kind == "reference" || link["action"].is_null());
        let text_type = attr("text_type").as_str().unwrap_or("");
        let static_text = control == "static_text";
        let rich = form && cell.rich.is_some();
        let multi = form && (rich || text_type == "multiline" || static_text);
        let inline = form && view.design.cards() && !model.is_new(row);
        let plain = inline && !multi;
        if plain {
            content = content
                .min_h(px(31.))
                .justify_end()
                .text_right()
                .text_size(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .when(cell.dirty, |d| d.text_color(p.link).border_b_1().border_color(p.accent));
        }
        if form && !static_text && !inline {
            content = content
                .px(px(10.))
                .py(px(6.))
                .rounded(px(7.))
                .border_1()
                .border_color(if cell.dirty {
                    p.accent
                } else if cell.required && value.is_null() {
                    self.color("errorForeground")
                } else {
                    p.control
                })
                .bg(if editable { p.surface } else { p.header })
                .min_h(px(height.unwrap_or(if multi { 80. } else { 36. })));
        }
        if editable {
            content = content
                .tab_index(0)
                .cursor_pointer()
                .hover(|el| el.bg(p.hover).border_color(p.accent))
                .on_click(cx.listener(move |wb, _: &ClickEvent, w, cx| wb.ozma_edit_at(scope, row, col, w, cx)));
        } else if linked {
            let to = link.clone();
            content = content
                .tab_index(0)
                .cursor_pointer()
                .text_color(p.link)
                .hover(|el| el.underline())
                .on_click(cx.listener(move |wb, _: &ClickEvent, w, cx| wb.ozma_link_at(scope, to.clone(), Some(row), w, cx)));
        }
        let (bg, fg) = variant(attr("cell_variant"));
        if form {
            content = content
                .when_some(bg.or_else(|| attr("cell_color").as_str().and_then(parse_hex)), |el, c| el.bg(c))
                .when_some(fg, |el, c| el.text_color(c));
        }
        if let Some(icon) = attr("icon").as_str().filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')) {
            content = content.child(self.icon(icon, 16., 14., p.muted));
        }
        if rich && let Some(blocks) = &cell.rich {
            let style = p.markdown_style();
            return content
                .max_h(px(height.unwrap_or(220.)))
                .overflow_y_scroll()
                .child(self.markdown_blocks(&id, blocks, style, "plaintext", cx).flex_1().min_w_0())
                .into_any_element();
        }
        let numeric = matches!(kind, "int" | "decimal") && attr("text_align").as_str().is_none_or(|s| s == "right");
        let editorial = view.design.cards() && !form;
        let wrap = editorial && !view.design.native() && !view.compact && kind == "string" && attr("nowrap") != true && attr("editorial_wrap_cells") != false;
        let column_name = &model.column_info[col]["name"];
        let has_avatar = attr("avatar") == true || control == "avatar" || (editorial && column_name.is_string() && model.attrs["editorial_avatar_column"] == *column_name);
        let mut text = div()
            .min_w_0()
            .when(wrap, |e| e.line_height(px(16.)).line_clamp(2))
            .when(!multi && !wrap, |e| e.truncate())
            .when(form || linked, |e| e.flex_1())
            .when(numeric, |e| e.text_right());
        if numeric {
            content = content.justify_end();
        }
        let tone = attr("status_tone").as_str().and_then(tone);
        match kind {
            "bool" if view.design.cards() && (!form || plain) => {
                if value == true && !form {
                    let color = if self.theme.kind.is_light() { rgb(0x047857) } else { rgb(0x67e8b6) };
                    content = content.child(
                        div()
                            .size(px(22.))
                            .flex_none()
                            .rounded_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(color_mix(color, 0.12, p.surface))
                            .child(self.icon("check", 14., 13., color)),
                    );
                } else {
                    content = content.child(text.child(if value.is_null() {
                        ""
                    } else if value == true {
                        "Yes"
                    } else {
                        "No"
                    }));
                }
            }
            "bool" => {
                let check = div()
                    .size(px(16.))
                    .flex_none()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(if value == true { p.accent } else { p.control })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(value == true, |e| e.bg(p.accent).child(self.icon("check", 14., 13., p.on_accent)))
                    .when(value.is_null(), |el| el.child(self.icon("dash", 14., 10., p.muted)));
                content = content.child(check);
                if form {
                    content = content.child(text.child(if value.is_null() {
                        "Not Set"
                    } else if value == true {
                        "Yes"
                    } else {
                        "No"
                    }));
                }
            }
            _ if value.is_null() || cell.display.is_empty() => {
                content = content.child(
                    text.text_color(p.muted).child(
                        label(attr("placeholder"))
                            .unwrap_or(if form && editable { "Select or enter a value" } else { "" })
                            .to_owned(),
                    ),
                );
            }
            "array" => {
                let mut tags = div().flex().flex_1().gap(px(4.)).min_w_0().overflow_hidden().when(form, |e| e.flex_wrap());
                for (i, item) in value.as_array().into_iter().flatten().take(80).enumerate() {
                    let name = model.array_label(row, col, item);
                    let tag = div()
                        .flex()
                        .items_center()
                        .min_w_0()
                        .gap(px(3.))
                        .bg(p.selected)
                        .text_color(p.link)
                        .rounded(px(5.))
                        .px(px(6.))
                        .py(px(2.))
                        .child(div().truncate().child(name));
                    if enabled && array_link && link.get("action").is_none() && link["new"] != true && item.is_i64() {
                        let mut target = link.clone();
                        if target.get("args").is_none() {
                            target["args"] = serde_json::json!({});
                        }
                        if let Some(args) = target["args"].as_object_mut() {
                            args.entry("id").or_insert_with(|| item.clone());
                            tags = tags.child(tag.child(self.ozma_icon_button(
                                model.ui_id(format!("ozma-tag-{row}-{col}-{i}")),
                                "arrow-up-right",
                                "Open Link",
                                cx,
                                move |wb, w, cx| wb.ozma_link_at(scope, target.clone(), None, w, cx),
                            )));
                            continue;
                        }
                    }
                    tags = tags.child(tag);
                }
                content = content.child(tags);
            }
            _ if editorial && cell.amount.is_some() => {
                let amount = cell.amount.as_ref().unwrap();
                let color = if amount.starts_with('−') {
                    self.color("errorForeground")
                } else if amount.starts_with('+') {
                    p.link
                } else {
                    p.muted
                };
                content = content.child(text.text_color(color).font_weight(FontWeight::MEDIUM).child(amount.clone()));
            }
            _ if (kind == "enum" || tone.is_some() || attr("status_dot") == true || (!attr("option_variant").is_null() && editorial))
                && !plain
                && (!editorial || (attr("status_dot") != false && attr("editorial_plain_cells") != true)) =>
            {
                let option = model.mapped(col, "option_variant", value).unwrap_or_else(|| attr("option_variant"));
                let (fill, ink) = variant(option);
                let (back, color) = if view.design.cards() && !option.is_object() {
                    let color = match option.as_str() {
                        Some("primary") if view.design.native() => p.link,
                        Some("secondary" | "light") if view.design.native() => p.muted,
                        Some("success") => rgb(0x047857),
                        Some("primary") => rgb(0x3343a3),
                        Some("secondary" | "light") => rgb(0x605f58),
                        _ => tone.or(fill).unwrap_or(p.link),
                    };
                    let ink = if self.theme.kind.is_light() { color } else { color_mix(color, 0.43, p.text) };
                    (color_mix(ink, 0.10, p.surface), ink)
                } else {
                    (fill.unwrap_or_else(|| color_mix(p.accent, 0.12, p.surface)), tone.or(ink).unwrap_or(p.link))
                };
                content = content.child(
                    div()
                        .flex()
                        .items_center()
                        .min_w_0()
                        .gap(px(6.))
                        .rounded(px(6.))
                        .px(px(8.))
                        .h(px(21.))
                        .text_size(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .bg(back)
                        .text_color(color)
                        .when(view.design.cards(), |el| el.child(div().flex_none().size(px(6.)).rounded_full().bg(color)))
                        .child(div().min_w_0().truncate().child(cell.display.clone())),
                );
            }
            "reference" if editorial && !has_avatar && attr("editorial_plain_cells") != true => {
                content = content.justify_end().child(
                    div()
                        .min_w_0()
                        .truncate()
                        .rounded(px(8.))
                        .border_1()
                        .border_color(p.border)
                        .px(px(9.))
                        .py(px(4.))
                        .font_weight(FontWeight::MEDIUM)
                        .when(linked, |d| d.text_color(p.link))
                        .child(cell.display.clone()),
                );
            }
            _ => {
                if has_avatar {
                    let initials = if let Some(names) = model.attrs["editorial_avatar_initial_columns"].as_array() {
                        names
                            .iter()
                            .filter_map(|name| {
                                let col = model.column_info.iter().position(|c| c["name"] == *name)?;
                                model.value(row, col).as_str()?.trim().chars().next()
                            })
                            .take(3)
                            .collect::<String>()
                            .to_uppercase()
                    } else {
                        cell.display.split_whitespace().filter_map(|w| w.chars().next()).take(2).collect::<String>().to_uppercase()
                    };
                    let hash = cell.display.encode_utf16().take(96).fold(0usize, |acc, ch| (acc * 31 + ch as usize) % 97);
                    let tint = rgb([0x14b8a6, 0x6378c8, 0xa855f7, 0xe0a800, 0xec4899, 0x10b981, 0xd97757, 0x3b82f6][hash % 8]);
                    content = content.child(
                        div()
                            .size(px(26.))
                            .flex_none()
                            .rounded_full()
                            .bg(color_mix(tint, 0.17, p.surface))
                            .text_color(color_mix(tint, 0.54, p.text))
                            .text_size(px(11.))
                            .flex()
                            .justify_center()
                            .items_center()
                            .child(initials),
                    );
                }
                if kind == "reference" && linked {
                    text = text.text_color(p.link);
                }
                content = content.child(text.child(cell.display.clone()));
            }
        }
        if form && !plain && editable && matches!(kind, "date" | "datetime" | "localdatetime" | "reference" | "bool" | "enum" | "array") {
            content = content.child(self.icon(
                if matches!(kind, "date" | "datetime" | "localdatetime") {
                    "calendar"
                } else {
                    "chevron-down"
                },
                16.,
                14.,
                p.muted,
            ));
        }
        if kind == "reference" && editable && enabled && (attr("select_view").is_object() || attr("extra_select_views").as_array().is_some_and(|a| !a.is_empty())) {
            content = content.child(self.ozma_icon_button(
                model.ui_id(format!("ozma-select-{row}-{col}")),
                "list-selection",
                "Choose From UserView",
                cx,
                move |wb, w, cx| wb.ozma_select_view(scope, row, col, w, cx),
            ));
        }
        if linked && editable {
            content = content.child(
                div()
                    .id(("ozma-ref", row * model.columns.len() + col))
                    .role(Role::Button)
                    .aria_label("Open Link")
                    .cursor_pointer()
                    .child(self.icon("arrow-up-right", 18., 14., p.link))
                    .on_click(cx.listener(move |wb, _: &ClickEvent, w, cx| {
                        cx.stop_propagation();
                        wb.ozma_link_at(scope, link.clone(), Some(row), w, cx);
                    })),
            );
        }
        content.into_any_element()
    }
}
