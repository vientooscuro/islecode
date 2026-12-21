//! Native equivalents of FormControl.vue and TableCell.vue. Metadata controls presentation;
//! editable fields are still checked against the role's entity permissions.
use super::{
    View, Workbench,
    model::{Model, label},
    variant,
};
use crate::theme::color_mix;
use crate::workbench::markdown_view::MarkdownStyle;
use gpui::{AnyElement, ClickEvent, Context, FontWeight, Role, TextAlign, Window, div, prelude::*, px, rgb};
use serde_json::Value;

impl Model {
    // FormControl.vue::customHeight accepts numbers encoded as strings.
    pub(super) fn control_height(&self, row: usize, col: usize) -> Option<f32> {
        let height = self.attr(row, col, "control_height");
        height.as_f64().or_else(|| height.as_str()?.trim().parse().ok()).filter(|h| h.is_finite()).map(|h| h.clamp(26., 600.) as f32)
    }
}

fn markdown_link(wb: &mut Workbench, href: &str, window: &mut Window, cx: &mut Context<Workbench>) {
    wb.ozma_link(Value::from(href), None, window, cx);
}

impl super::palette::Palette {
    pub(super) fn markdown_style(self, links_enabled: bool) -> MarkdownStyle {
        let p = self;
        MarkdownStyle {
            font_size: 14.,
            line_height: 23.,
            foreground: p.text,
            link_foreground: if links_enabled { p.link } else { p.muted },
            // None delegates to the workbench opener, including for a disabled panel.
            action_handler: Some(if links_enabled { markdown_link } else { |_, _, _, _| {} }),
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

pub(super) fn enabled_link(link: &Value) -> bool {
    (link.is_object() || link.is_string())
        && link["visible"] != false
        && link["disabled"] != true
        && link["soft_disabled"] != true
        && !matches!(link["display"].as_str(), Some("selection_panel" | "selectionPanel"))
}

// Buttons in a table are field data. The panel and fitted width use the same displayed items.
pub(super) fn table_buttons(value: &Value) -> impl Iterator<Item = (usize, &Value)> {
    let buttons = value.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(value));
    buttons.iter().enumerate().filter(|(_, button)| {
        button.is_object() && button["visible"] != false && !matches!(button["display"].as_str(), Some("selection_panel" | "selectionPanel" | "mobile"))
    })
}

pub(super) fn button_icon(button: &Value) -> Option<&str> {
    let name = button["icon"].as_str().filter(|name| !name.is_empty())?;
    Some(match name {
        "arrow_forward" | "arrow_forward_ios" | "east" => "arrow-right",
        "arrow_back" | "west" => "arrow-left",
        "open_in_new" | "north_east" => "arrow-up-right",
        "delete" | "delete_forever" => "trash",
        "done" | "check_circle" => "check",
        "visibility" => "eye",
        "add_circle" => "add",
        _ if name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') => name,
        _ => "circle-outline",
    })
}

impl Model {
    pub(super) fn button_caption<'a>(&'a self, button: &'a Value) -> &'a str {
        self.user_label(button.get("caption").unwrap_or(&button["name"]))
            .or_else(|| button_icon(button).map(|_| ""))
            .or_else(|| label(&button["action"]["name"]))
            .or_else(|| label(&button["ref"]["name"]))
            .unwrap_or("Open")
    }
}

impl Workbench {
    fn ozma_table_buttons(&self, model: &Model, row: usize, value: &Value, id: &str, enabled: bool, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let scope = model.scope;
        let mut bar = div().flex().min_w_0().flex_wrap().items_center().gap(px(8.));
        for (index, button) in table_buttons(value) {
            let key = format!("{id}-{index}");
            let caption = model.button_caption(button);
            let icon = button_icon(button);
            if !enabled || !enabled_link(button) {
                bar = bar.child(
                    div()
                        .flex()
                        .items_center()
                        .max_w_full()
                        .truncate()
                        .gap(px(6.))
                        .px(px(8.))
                        .py(px(4.))
                        .text_color(p.muted)
                        .when_some(icon, |d, i| d.child(self.icon(i, 16., 14., p.muted)))
                        .child(caption.to_owned()),
                );
                continue;
            }
            if button["buttons"].is_array() {
                bar = bar.child(self.ozma_table_buttons(model, row, &button["buttons"], &key, enabled, cx));
                continue;
            }
            let primary = button["variant"] == "primary";
            let link = button.clone();
            let button = self.ozma_button_control(key, caption.to_owned(), primary, cx, move |wb, window, cx| {
                cx.stop_propagation();
                wb.ozma_link_at(scope, link.clone(), Some(row), window, cx)
            })
            .max_w_full()
            .truncate()
            .when(caption.is_empty(), |d| d.aria_label(model.user_label(&button["tooltip"]).unwrap_or("Open").to_owned()))
            .when_some(icon, |d, i| d.flex().flex_row_reverse().items_center().gap(px(6.)).child(self.icon(i, 16., 14., if primary { p.on_accent } else { p.link })));
            bar = bar.child(button);
        }
        bar.into_any_element()
    }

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
        let widget = self.ozma_value(view, model, row, col, form, disabled, window, cx);
        if disabled {
            return widget;
        }
        self.ozma_inspectable_widget(view, model, row, col, form, widget, cx)
    }

    fn ozma_value(&self, view: &View, model: &Model, row: usize, col: usize, form: bool, disabled: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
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
        let allows_actions = view.allows_actions_at(scope);
        let inactive = if form { attr("soft_disabled") == true } else { model.table_disabled(row, col) };
        let enabled = view.idle_except_inspector() && allows_actions && !disabled && !model.deleted(row) && !inactive;
        let text_type = attr("text_type").as_str().unwrap_or("");
        let text_editor = form && kind == "string" && matches!(text_type, "markdown" | "wysiwyg" | "multiline" | "codeeditor");
        // A picker or a related request suspends interaction, not the field's layout.
        let writable = if form {
            view.writable_form_field(model, row, col, disabled)
        } else {
            cell.editable && view.can_edit_at(scope) && !disabled && !model.deleted(row)
        };
        let editable = writable && (enabled || view.text_edit.is_some());
        let show_editor = text_editor && writable;
        let note = show_editor && matches!(text_type, "markdown" | "wysiwyg");
        let id = model.ui_id(format!("ozma-value-{row}-{col}"));
        if !form && !model.deleted(row) && control == "buttons" {
            return self.ozma_table_buttons(model, row, value, &id, enabled, cx);
        }
        // GPUI shapes only a bounded preview for the visible cell. Keep the full value for
        // editing, filtering and form details, even for very long code or JSON fields.
        let display = if form {
            super::model::preview(&cell.display)
        } else {
            super::model::table_preview(&cell.display)
        };
        let selector = id.clone();
        let height = if form && !note { model.control_height(row, col) } else { None };
        let text_area = (show_editor && !note).then(|| height.unwrap_or(if text_type == "multiline" { 80. } else { 160. }));
        // values.ts::valueIsNull checks the raw value. A pun can be empty even for false.
        let empty = value.is_null() || if form { value.as_str() == Some("") } else { cell.display.is_empty() };
        let bool_text = match value.as_bool() {
            Some(true) => "Yes",
            Some(false) => "No",
            None => "",
        };
        let placeholder = if empty { model.user_label(attr("placeholder")).unwrap_or_default() } else { "" };
        let value_label = if empty { placeholder } else if form && kind == "bool" { bool_text } else { display.as_ref() };
        let mut content = div()
            .id(id.clone())
            .debug_selector(move || selector.clone())
            .role(if editable { Role::Button } else { Role::Group })
            .aria_label(format!("{}: {}", model.field_caption(Some(row), col), value_label))
            .flex()
            .w_full()
            .min_w_0()
            .gap(px(6.))
            .items_center();
        if model.deleted(row) {
            return content.line_through().child(div().truncate().child(display.into_owned())).into_any_element();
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
            if allows_actions && control == "static_image"
                && let Some(href) = value.as_str().filter(|s| s.starts_with("https://") || s.starts_with("http://"))
            {
                let link = Value::from(href);
                return self.ozma_button(id, "Open Image", false, cx, move |wb, w, cx| wb.ozma_link_at(scope, link.clone(), None, w, cx));
            }
            return content.overflow_hidden().child(media.render(h)).into_any_element();
        }
        let link = attr("link");
        let link_enabled = enabled && enabled_link(link) && (form || link["display"] != "mobile");
        let array_link = link_enabled && kind == "array" && cell.kind["subtype"]["type"] == "reference" && link.is_object();
        let linked = link_enabled && !array_link && !value.is_null() && (form || !cell.display.is_empty());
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
                .when(writable && empty, |d| {
                    d.px(px(6.)).rounded(px(5.)).border_1().border_color(if cell.nullable { p.control } else { self.color("errorForeground") }).bg(p.input)
                })
                .when(cell.dirty, |d| d.text_color(p.link).border_b_1().border_color(p.accent));
        }
        if form && !static_text && (!inline || show_editor) {
            content = content
                .when(!note, |d| d.px(px(10.)).py(px(6.)))
                .rounded(px(7.))
                .border_1()
                .border_color(if cell.dirty {
                    p.accent
                } else if cell.required && value.is_null() {
                    self.color("errorForeground")
                } else {
                    p.control
                })
                .bg(if editable || show_editor { p.surface } else { p.header })
                .when(!show_editor, |d| d.min_h(px(height.unwrap_or(if multi { 80. } else { 36. }))))
                .when_some(text_area, |d, h| d.h(px(h)).items_start().overflow_y_scroll());
        }
        if editable {
            content = content
                .tab_index(0)
                .cursor_pointer()
                .hover(|el| el.bg(if note { p.surface } else { p.hover }).border_color(p.accent))
                .when(form, |el| el.focus_visible(move |s| s.border_1().border_color(p.focus)))
                .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| wb.ozma_edit_at(scope, row, col, w, cx)));
        } else if linked {
            content = content
                .role(if link["action"].is_object() { Role::Button } else { Role::Link })
                .tab_index(0)
                .cursor_pointer()
                .text_color(p.link)
                .hover(|el| el.underline())
                .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| wb.ozma_cell_link(scope, row, col, w, cx)));
        }
        if form {
            let (bg, fg) = self.ozma_cell_colors(model, row, col, &p);
            content = content.when_some(bg, |el, c| el.bg(c)).when_some(fg, |el, c| el.text_color(c));
        }
        if let Some(icon) = attr("icon").as_str().filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')) {
            content = content.child(self.icon(icon, 16., 14., p.muted));
        }
        let link_button = (linked && editable).then(|| {
            self.ozma_icon_button(
                model.ui_id(format!("ozma-link-{row}-{col}")),
                "arrow-up-right",
                if link["action"].is_object() { "Run Action" } else { "Open Link" },
                cx,
                move |wb, w, cx| wb.ozma_cell_link(scope, row, col, w, cx),
            )
            .size(px(18.))
        });
        if rich && let Some(preview) = &cell.rich {
            let body = if show_editor && cell.display.is_empty() {
                div().text_color(p.muted).child(model.user_label(attr("placeholder")).unwrap_or("Empty").to_owned())
            } else {
                self.ozma_preview(&id, preview, &view.pictures, enabled, cx)
            };
            if note {
                return content
                    .h(px(model.note_control_height(row, col)))
                    .items_stretch()
                    .overflow_hidden()
                    .child(self.ozma_note_preview(model, row, col, body, editable, cx))
                    .children(link_button.map(|button| button.self_center().mr(px(6.))))
                    .into_any_element();
            }
            return content
                .max_h(px(height.unwrap_or(220.)))
                .overflow_y_scroll()
                .child(body.flex_1().min_w_0())
                .children(link_button)
                .into_any_element();
        }
        let numeric = matches!(kind, "int" | "decimal");
        let editorial = view.design.cards() && !form;
        let code = !form && text_type == "codeeditor";
        let multiline = !form && (code || text_type == "multiline" || (kind == "string" && display.contains(['\r', '\n'])));
        let wrap = !form && kind == "string" && attr("nowrap") != true && attr("editorial_wrap_cells") != false
            && (multiline || (!view.compact && !model.fits_content(col)));
        if !form {
            let align = model.column_align(col);
            content = content
                .when(align == TextAlign::Center, |d| d.justify_center())
                .when(align == TextAlign::Right, |d| d.justify_end())
                .when(code, |d| d.font_family("Menlo"));
        }
        let column_name = &model.column_info[col]["name"];
        let has_avatar = attr("avatar") == true || control == "avatar" || (editorial && column_name.is_string() && model.attrs["editorial_avatar_column"] == *column_name);
        let mut text = div()
            .min_w_0()
            .when(wrap, |e| {
                let lines = if multiline { 14 } else { 2 };
                e.line_height(px(16.)).whitespace_normal().line_clamp(lines).max_h(px(lines as f32 * 16.)).overflow_hidden()
            })
            .when(!multi && !wrap, |e| e.truncate())
            .when(form || linked || wrap, |e| e.flex_1());
        if form && numeric && attr("text_align").as_str().is_none_or(|s| s == "right") {
            text = text.text_right();
            content = content.justify_end();
        }
        let tone = attr("status_tone").as_str().and_then(tone);
        match kind {
            _ if form && empty && !placeholder.is_empty() => {
                content = content.child(text.text_color(p.muted).child(placeholder.to_owned()));
            }
            "bool" if !form && value.is_null() => {
                content = content.min_h(px(18.));
            }
            "bool" if view.design.cards() && (plain || (!form && !view.design.native())) => {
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
                    content = content.child(text.child(bool_text));
                }
            }
            "bool" => {
                if !form && model.column_attr(col, "text_align").is_none() {
                    content = content.justify_center();
                }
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
                    content = content.child(text.child(if value.is_null() { "Not Set" } else { bool_text }));
                }
            }
            _ if empty => {
                content = content.child(text.text_color(p.muted).child(if show_editor { "Empty" } else { placeholder }.to_owned()));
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
                    if array_link && link.get("action").is_none() && link["new"] != true && item.is_i64() {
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
            _ if (kind == "enum" || tone.is_some() || attr("status_dot") == true || (!numeric && !attr("option_variant").is_null() && editorial))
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
                        .child(div().min_w_0().truncate().child(display.into_owned())),
                );
            }
            "reference" if editorial && !has_avatar && attr("editorial_plain_cells") != true => {
                content = content.child(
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
                        .child(display.into_owned()),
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
                        display.split_whitespace().filter_map(|w| w.chars().next()).take(2).collect::<String>().to_uppercase()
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
                content = content.child(text.child(display.into_owned()));
            }
        }
        if form && !multi {
            let choice = matches!(kind, "reference" | "enum" | "bool");
            if !writable {
                content = content.aria_description("Read-Only").child(self.icon("lock", 16., 14., p.muted));
            } else {
                if !cell.nullable {
                    content = content.aria_description("Required");
                }
                if choice && cell.nullable && !value.is_null() && enabled {
                    content = content.child(
                        self.ozma_icon_button(model.ui_id(format!("ozma-clear-{row}-{col}")), "close", "Clear", cx, move |wb, _, cx| {
                            wb.ozma_patch(scope, vec![(row, col, Value::Null)], cx)
                        })
                        .aria_label(format!("Clear {}", model.field_caption(Some(row), col)))
                        .size(px(20.))
                        .focus_visible(move |el| el.border_1().border_color(p.focus)),
                    );
                }
                if matches!(kind, "date" | "datetime" | "localdatetime") {
                    content = content.child(self.icon("calendar", 16., 14., p.muted));
                } else if choice || (kind == "array" && matches!(cell.kind["subtype"]["type"].as_str(), Some("enum" | "reference"))) {
                    content = content.child(self.icon("chevron-down", 16., 14., p.muted));
                }
            }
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
        content.children(link_button).into_any_element()
    }
}
