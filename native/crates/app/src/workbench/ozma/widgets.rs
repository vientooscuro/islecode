//! Native equivalents of FormControl.vue and TableCell.vue. Metadata controls presentation;
//! editable fields are still checked against the role's entity permissions.
use super::{
    View, Workbench,
    model::{Model, label},
};
use super::design::{CAPTION, FIELD_RADIUS, SMALL, Typeset};
use crate::theme::color_mix;
use crate::workbench::markdown_view::MarkdownStyle;
use gpui::{AnyElement, ClickEvent, Context, FontWeight, Role, TextAlign, Window, div, prelude::*, px, rgb};
use serde_json::Value;

// One shape for options, statuses and tags. It leaves 5px over and under it in a compact row.
const CHIP_HEIGHT: f32 = 20.;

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

// TableCell.vue::paymentDirection.
fn direction(value: &str) -> Option<bool> {
    match value.trim().to_lowercase().as_str() {
        "incoming" | "in" | "income" | "credit" | "входящее" | "приход" | "поступление" => Some(true),
        "outgoing" | "out" | "outcome" | "expense" | "debit" | "исходящее" | "расход" | "списание" => Some(false),
        _ => None,
    }
}

pub(super) fn enabled_link(link: &Value) -> bool {
    (link.is_object() || link.is_string())
        && link["visible"] != false
        && link["enabled"] != false
        && link["disabled"] != true
        && link["soft_disabled"] != true
        && !matches!(link["display"].as_str(), Some("selection_panel" | "selectionPanel"))
}

pub(super) fn button_icon(button: &Value) -> Option<&str> {
    Some(icon_name(button["icon"].as_str().filter(|name| !name.is_empty())?))
}

// The Material names of the web client on codicons.
fn icon_name(name: &str) -> &str {
    match name {
        "arrow_forward" | "arrow_forward_ios" | "east" => "arrow-right",
        "arrow_back" | "west" => "arrow-left",
        "open_in_new" | "north_east" => "arrow-up-right",
        "delete" | "delete_forever" => "trash",
        "done" | "check_circle" => "check",
        "visibility" => "eye",
        "add_circle" => "add",
        "edit" | "create" => "edit",
        "more_vert" | "more_horiz" => "ellipsis",
        "description" | "receipt" => "file",
        "calendar_today" | "event" => "calendar",
        "download" | "file_download" => "cloud-download",
        _ if crate::codicons::is_registered(name) => name,
        _ => "circle-outline",
    }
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
    pub(super) fn ozma_widget(&self, view: &View, model: &Model, row: usize, col: usize, width: Option<f32>, disabled: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let widget = self.ozma_value(view, model, row, col, width.is_none(), disabled, window, cx);
        self.ozma_inspectable_widget(view, model, row, col, width, disabled, widget, cx)
    }

    fn ozma_value(&self, view: &View, model: &Model, row: usize, col: usize, form: bool, disabled: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let cell = &model.rows[row][col];
        let id = model.ui_id(format!("ozma-value-{row}-{col}"));
        let selector = id.clone();
        let preview = if form { super::model::preview } else { super::model::table_preview };
        let caption_text = |slot: gpui::Div, caption: std::borrow::Cow<'_, str>| {
            slot.debug_selector(|| model.ui_id(format!("ozma-projected-{row}-{col}"))).child(caption.into_owned())
        };
        if !cell.select_allowed {
            // Avoid type-specific controls, media and links that would expose the underlying value.
            let caption = preview(&cell.display);
            return div()
                .id(id)
                .debug_selector(move || selector.clone())
                .role(Role::Group)
                .aria_label(format!("{}: {}", model.field_caption(Some(row), col), caption))
                .w_full()
                .min_w_0()
                .flex()
                .items_center()
                .text_color(p.muted)
                .when(form, |d| d.min_h(px(32.)).px(px(8.)).gap(px(4.)))
                .child(caption_text(div().flex_1().min_w_0().truncate(), caption))
                .when(form, |d| d.child(self.icon("lock", 16., 14., p.muted)))
                .into_any_element();
        }
        let pun = cell.current_pun();
        let value = model.value(row, col);
        let attr = |key: &str| model.attr(row, col, key);
        let control = model.control(row, col);
        let native = view.design.native();
        let kind = cell.kind["type"].as_str().unwrap_or_default();
        let scope = model.scope;
        if form && let Some(note) = self.ozma_note_at(view, scope, row, col, window, cx) {
            return note;
        }
        if view.editing(scope, row, col) {
            return self.ozma_input_field(view, window, cx);
        }
        let allows_actions = view.allows_actions_at(scope);
        let inactive = model.field_disabled(row, col) || !form && model.table_disabled(row, col);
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
        if !model.deleted(row) && control == "buttons" {
            return self.ozma_cell_buttons(model, row, col, &id, enabled, cx);
        }
        // GPUI shapes only a bounded preview for the visible cell. Keep the full value for
        // editing, filtering and form details, even for very long code or JSON fields.
        let missing = value.is_null() || value.as_str() == Some("");
        let projected = if missing {
            pun
        } else if kind == "bool" && !cell.display.is_empty() && (pun.is_some() || !matches!(cell.display.as_str(), "true" | "false")) {
            Some(cell.display.as_str())
        } else {
            None
        };
        let display = preview(projected.unwrap_or(&cell.display));
        let height = if form && !note { model.control_height(row, col) } else { None };
        let text_area = (show_editor && !note).then(|| height.unwrap_or(if text_type == "multiline" { 80. } else { 160. }));
        // values.ts::valueIsNull checks the raw value. A pun can be empty even for false.
        let empty = if form || native && kind == "bool" { missing } else { value.is_null() || cell.display.is_empty() };
        let bool_text = match value.as_bool() {
            Some(true) => crate::nls::localize_key(None, "Yes"),
            Some(false) => crate::nls::localize_key(None, "No"),
            None => std::borrow::Cow::Borrowed(""),
        };
        let placeholder = if empty {
            model.user_label(attr("placeholder")).filter(|s| !s.is_empty()).unwrap_or(if native && !form && value.is_null() { "–" } else { "" })
        } else {
            ""
        };
        let value_label = if projected.is_some() {
            display.as_ref()
        } else if empty {
            placeholder
        } else if (form || native) && kind == "bool" {
            bool_text.as_ref()
        } else {
            display.as_ref()
        };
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
        let select_view = kind == "reference" && editable && enabled
            && (attr("select_view").is_object() || attr("extra_select_views").as_array().is_some_and(|a| !a.is_empty()));
        // A link keeps its color only where it reads on the fill of its cell.
        let around = if form { Default::default() } else { self.ozma_cell_tint(model, row, col) };
        let link_ink = around.link.filter(|_| linked).unwrap_or(p.link);
        let seated = !form && (around.fill.is_some() || view.grid_at(scope).selected.contains(&row));
        let table_actions = native && !form && (select_view || editable && linked);
        let static_text = control == "static_text";
        let rich = form && cell.rich.is_some();
        let multi = form && (rich || text_type == "multiline" || static_text);
        let inline = form && view.design.cards() && !model.is_new(row);
        let plain = inline && !multi;
        let single = native && plain && !show_editor;
        if plain && !native {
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
        if single || form && !static_text && (!inline || show_editor) {
            let border = if cell.dirty {
                p.accent
            } else if cell.required && value.is_null() {
                self.color("errorForeground")
            } else if !native || self.theme.kind.is_high_contrast() {
                p.control
            } else if note {
                p.border
            } else {
                gpui::transparent_black().into()
            };
            let fill = if native { writable && !note } else { !editable && !show_editor };
            content = content
                .rounded(px(if native { 6. } else { 7. }))
                .border_1()
                .border_color(border)
                .when(!single || writable, |d| d.bg(if fill { p.header } else { p.surface }))
                .when(single, |d| d.flex_wrap().gap(px(4.)).px(px(8.)).min_h(px(32.)))
                .when(!single && !note, |d| d.px(px(10.)).py(px(6.)))
                .when(!single && !show_editor, |d| d.min_h(px(height.unwrap_or(if multi { 80. } else { 36. }))))
                .when_some(text_area, |d, h| d.h(px(h)).items_start().overflow_y_scroll());
        }
        if native && !form {
            content = content
                .min_h(px(22.))
                .rounded(px(4.))
                .when(table_actions, |d| d.flex_wrap().gap(px(4.)))
                .when(inactive, |d| d.text_color(p.muted))
                .when(editable || linked, |d| d.focus_visible(move |d| d.bg(p.selected).underline()));
        }
        if editable {
            content = content
                .tab_index(0)
                .cursor_pointer()
                .hover(|el| el.bg(if note { p.surface } else if native && !form { around.selected.unwrap_or(p.selected) } else { p.hover }).border_color(p.accent))
                .when(form, |el| el.focus_visible(move |s| s.border_1().border_color(p.focus)))
                .on_click(self.ozma_listener(cx, move |wb, event: &ClickEvent, w, cx| {
                    if form || !wb.ozma.as_ref().is_some_and(|view| view.extending_range(scope, event)) {
                        wb.ozma_edit_at(scope, row, col, w, cx);
                    }
                }));
        } else if linked {
            content = content
                .role(if link["action"].is_object() { Role::Button } else { Role::Link })
                .tab_index(0)
                .cursor_pointer()
                .text_color(link_ink)
                .when(native && form, |d| d.focus_visible(move |s| s.border_color(p.focus)))
                .hover(|el| el.underline());
            content = self.ozma_link_control(content, scope, Some((row, col)), move |v| v.cell_link(scope, row, col), cx);
        }
        if form {
            let (bg, fg) = self.ozma_cell_colors(model, row, col, &p);
            content = content.when_some(bg, |el, c| el.bg(c)).when_some(fg, |el, c| el.text_color(c));
        }
        if let Some(icon) = attr("icon").as_str().filter(|s| !s.is_empty()) {
            content = content.child(if !icon.is_ascii() {
                div().flex_none().child(icon.to_owned())
            } else {
                self.icon(icon_name(icon), 16., 14., p.muted)
            });
        }
        let link_button = (linked && editable).then(|| {
            let label = if link["action"].is_object() { "Run Action" } else { "Open Link" };
            let icon = self.ozma_icon_face(model.ui_id(format!("ozma-link-{row}-{col}")), "arrow-up-right", label);
            self.ozma_link_control(icon, scope, Some((row, col)), move |v| v.cell_link(scope, row, col), cx).size(px(18.))
        });
        if rich && let Some(preview) = &cell.rich {
            let body = if projected.is_some() {
                caption_text(div(), display)
            } else if show_editor && cell.display.is_empty() {
                div().text_color(p.muted).child(model.user_label(attr("placeholder")).unwrap_or("Empty").to_owned())
            } else {
                self.ozma_preview(&id, preview, &view.pictures, enabled, cx)
            };
            if note {
                // Keep the full editor height on activation and honor every declared control_height.
                let compact = native && cell.display.is_empty() && model.control_height(row, col).is_none();
                return content
                    .h(px(if compact { 144. } else { model.note_control_height(row, col) }))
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
                e.line_height(px(16.)).whitespace_normal().text_ellipsis().line_clamp(lines).max_h(px(lines as f32 * 16.)).overflow_hidden()
            })
            .when(!multi && !wrap, |e| e.truncate())
            .when(form || linked || wrap || table_actions, |e| e.flex_1())
            // Wrap trailing actions before they obscure the value or run into the inspector.
            .when(table_actions || single, |e| e.flex_basis(px(40.)));
        if native && form {
            text = text.text_align(super::table::text_align(attr("text_align").as_str(), numeric));
        } else if form && numeric && attr("text_align").as_str().is_none_or(|s| s == "right") {
            text = text.text_right();
            content = content.justify_end();
        }
        let tone = attr("status_tone").as_str().filter(|name| super::colors::tones(name));
        let listed = |key: &str| editorial && model.attrs[key].as_array().is_some_and(|names| names.contains(column_name));
        let paid = if listed("editorial_direction_columns") {
            value.as_str().and_then(direction).or_else(|| pun.and_then(direction)).or_else(|| direction(&cell.display))
        } else {
            None
        };
        match kind {
            _ if projected.is_some() => {
                content = content.child(caption_text(text, display));
            }
            _ if form && empty && !placeholder.is_empty() || native && !form && value.is_null() => {
                let ink = if around.fill.is_some() { around.ink.unwrap_or(p.text) } else { p.muted };
                content = content.child(text.text_color(ink).child(placeholder.to_owned()));
            }
            "bool" if !form && value.is_null() => {
                content = content.min_h(px(18.));
            }
            "bool" if value != true && listed("editorial_compact_boolean_columns") => {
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
                    content = content.child(text.child(bool_text.into_owned()));
                }
            }
            "bool" => {
                if !form && !native && model.column_attr(col, "text_align").is_none() {
                    content = content.justify_center();
                }
                let check = div()
                    .size(px(16.))
                    .flex_none()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(if value == true { p.check } else { self.ozma_box_line((!form).then_some(around), &p) })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(value == true, |e| e.bg(p.check).child(self.icon("check", 14., 13., p.on_check)))
                    .when(value.is_null(), |el| el.child(self.icon("dash", 14., 10., p.muted)));
                content = content.child(check);
                if form {
                    content = content.child(text.child(if value.is_null() { super::chrome::label("Not Set") } else { bool_text.into_owned() }));
                }
            }
            _ if empty => {
                content = content.child(text.text_color(p.muted).child(if show_editor { "Empty" } else { placeholder }.to_owned()));
            }
            "array" => {
                let mut neutral = self.ozma_chip(&Value::Null, None);
                if seated {
                    neutral = self.ozma_seated_chip(neutral, true);
                }
                let mut tags = div().flex().flex_1().gap(px(4.)).min_w_0().overflow_hidden().when(form, |e| e.flex_wrap());
                for (i, item) in value.as_array().into_iter().flatten().take(80).enumerate() {
                    let name = model.array_label(row, col, item);
                    let tag = div()
                        .flex()
                        .items_center()
                        .min_w_0()
                        .gap(px(3.))
                        .when_some(neutral.fill, |el, color| el.bg(color))
                        .when_some(neutral.ink, |el, color| el.text_color(color))
                        .when_some(neutral.edge.filter(|_| seated || self.theme.kind.is_high_contrast()), |el, color| el.border_1().border_color(color))
                        .rounded(px(FIELD_RADIUS))
                        .px(px(SMALL))
                        .h(px(CHIP_HEIGHT))
                        .type_size(CAPTION)
                        .child(div().truncate().child(name));
                    if array_link && link.get("action").is_none() && link["new"] != true && item.is_i64() {
                        let mut target = link.clone();
                        if target.get("args").is_none() {
                            target["args"] = serde_json::json!({});
                        }
                        if let Some(args) = target["args"].as_object_mut() {
                            args.entry("id").or_insert_with(|| item.clone());
                            let icon = self.ozma_icon_face(model.ui_id(format!("ozma-tag-{row}-{col}-{i}")), "arrow-up-right", "Open Link");
                            tags = tags.child(tag.child(self.ozma_link_control(icon, scope, Some((row, col)), move |_| Some(target.clone()), cx)));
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
            _ if (kind == "enum" || tone.is_some() || attr("status_dot") == true || (!form && !attr("option_variant").is_null()))
                && !plain
                && paid.is_none()
                && (!editorial || attr("editorial_plain_cells") != true) =>
            {
                let option = model.mapped(col, "option_variant", value).unwrap_or_else(|| attr("option_variant"));
                let mut chip = self.ozma_chip(option, tone);
                if seated {
                    chip = self.ozma_seated_chip(chip, false);
                }
                // The web client marks a status with a dot, a plain option only with its color.
                let status = tone.is_some() || attr("status_dot") == true;
                let dot = view.design.cards() && attr("status_dot") != false && (status || !self.ozma_web_look());
                content = content.child(
                    div()
                        .flex()
                        .items_center()
                        .min_w_0()
                        .gap(px(6.))
                        .rounded(px(FIELD_RADIUS))
                        .px(px(SMALL))
                        .h(px(CHIP_HEIGHT))
                        .type_size(CAPTION)
                        .font_weight(FontWeight::MEDIUM)
                        .when_some(chip.fill, |el, color| el.bg(color))
                        .when_some(chip.edge.filter(|_| seated || self.ozma_web_look() || self.theme.kind.is_high_contrast() || option.as_str().is_some_and(|name| name.starts_with("outline-"))), |el, color| el.border_1().border_color(color))
                        .map(|el| chip.text(el))
                        .when(dot, |el| el.child(div().flex_none().size(px(6.)).rounded_full().when_some(chip.ink, |el, color| el.bg(color))))
                        .child(div().min_w_0().truncate().child(display.into_owned())),
                );
            }
            "reference" if editorial && !native && !has_avatar && attr("editorial_plain_cells") != true => {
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
                                if !model.rows[row][col].select_allowed {
                                    return None;
                                }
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
                if let Some(incoming) = paid {
                    let ink = self.ozma_chip(&Value::Null, Some(if incoming { "success" } else { "danger" })).ink.unwrap_or(p.text);
                    text = text.text_color(ink).font_weight(FontWeight::MEDIUM);
                } else if kind == "reference" && linked && (!native || !editable) {
                    text = text.text_color(link_ink);
                } else if editorial && column_name.as_str().is_some_and(|name| model.attrs["editorial_column_styles"][name] == "muted") {
                    text = text.text_color(p.muted);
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
        if select_view {
            let select = self.ozma_icon_button(
                model.ui_id(format!("ozma-select-{row}-{col}")),
                "list-selection",
                "Choose From UserView",
                cx,
                move |wb, w, cx| wb.ozma_select_view(scope, row, col, w, cx),
            );
            content = content.child(select.when(table_actions, |d| d.size(px(18.))));
        }
        content.children(link_button).into_any_element()
    }
}
