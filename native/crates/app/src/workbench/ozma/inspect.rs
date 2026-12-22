//! A read-only accessible view for one visible Ozma field. Keep the full text
//! out of the widget tree and lay out only the part that is on screen.
use super::{Layout, Model, View, Workbench};
use crate::workbench::hover::{HoverContent, HoverOptions};
use gpui::{AnyElement, ClickEvent, ClipboardItem, Context, FocusHandle, FontWeight, KeyDownEvent, Keystroke, ListAlignment, ListState, MouseButton, Role, ScrollHandle, SharedString, Window, div, list, point, prelude::*, px};
use std::ops::Range;

const LINE_HEIGHT: f32 = 21.;

pub(super) struct Inspector {
    title: String,
    text: String,
    code: bool,
    lines: Vec<Range<usize>>,
    scroll: ListState,
    title_scroll: ScrollHandle,
    title_focus: FocusHandle,
    origin: FocusHandle,
    body: FocusHandle,
    copy: FocusHandle,
    close: FocusHandle,
    copied: bool,
}

// A generated file can be a single unbroken line. Bound each GPUI text
// layout as well as the number of visible rows. Copy uses the untouched text.
fn text_ranges(text: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut offset = 0;
    for line in text.lines() {
        let mut start = offset;
        let end = start + line.len();
        while end - start > 1024 {
            let next = text.floor_char_boundary(start + 1024);
            ranges.push(start..next);
            start = next;
        }
        ranges.push(start..end);
        offset = end + 1 + usize::from(text.as_bytes().get(end) == Some(&b'\r'));
    }
    ranges
}

impl View {
    // A stale click must not inspect a column hidden by the user, another form
    // mode, a collapsed section or a different record in a detail view.
    fn shows_field(&self, model: &Model, row: usize, col: usize) -> bool {
        let scope = model.scope;
        if !self.allows_actions_at(scope) || row >= model.rows.len() || col >= model.columns.len() {
            return false;
        }
        let grid = self.grid_at(scope);
        match self.detail_at(scope) {
            Some(detail) if detail != row => return false,
            None if self.layout_at(scope) == Layout::Table => return !model.table_disabled(row, col) && grid.shows_cell(row, col),
            None if self.layout_at(scope) != Layout::Form => return false,
            _ => {}
        }
        self.form_layout(model, row).iter().enumerate().any(|(block, group)| {
            group.sections.iter().enumerate().any(|(index, section)| {
                !grid.collapsed.contains(&(row, block, index))
                    && section.fields.iter().chain(&section.right).chain(&section.inset).any(|field| field.col == col && !field.disabled)
            })
        })
    }
}

const BUTTON: f32 = 20.;
const GAP: f32 = 3.;

impl super::model::Cell {
    fn long(&self) -> bool {
        self.rich.is_some() || self.kind["type"] == "array" || self.display.len() > 48
    }
}

impl Model {
    // Never put the hover target over the range-selection gutter or a cell action.
    fn inspector_over_value(&self, row: usize, col: usize, width: f32, native: bool) -> bool {
        let cell = &self.rows[row][col];
        if native {
            !cell.long() && (self.floats_inspector(row, col) || !cell.editable && !super::widgets::enabled_link(self.attr(row, col, "link")))
        } else {
            !cell.long() || width < 88.
        }
    }

    /// What the button of a table cell takes from its value.
    pub(super) fn inspector_room(&self, view: &View, row: usize, col: usize, width: f32) -> f32 {
        if self.table_disabled(row, col) || !self.inspectable(row, col) {
            return 0.;
        }
        let native = view.design.native();
        match super::table::compact_cell(view, width) {
            true if native => (width - 38.).clamp(12., 16.),
            true => 16.,
            false if self.inspector_over_value(row, col, width, native) => 0.,
            false => BUTTON + GAP,
        }
    }
}

impl Workbench {
    pub(super) fn ozma_inspectable_widget(
        &self, view: &View, model: &Model, row: usize, col: usize, width: Option<f32>, disabled: bool, widget: AnyElement, cx: &mut Context<Self>,
    ) -> AnyElement {
        let scope = model.scope;
        let cell = &model.rows[row][col];
        let native = view.design.native();
        let form = width.is_none();
        if disabled || !view.idle_except_inspector() || !view.allows_actions_at(scope) || !form && model.table_disabled(row, col) || !model.inspectable(row, col) {
            return widget;
        }
        let p = self.ozma_palette();
        let long = cell.long();
        let always = self.theme.kind.is_high_contrast() && form || long;
        // Preserve four digits and a 5px selection gutter by taking up to 4px from the compact action.
        let compact = width.filter(|&w| super::table::compact_cell(view, w));
        let narrow = compact.is_some();
        let right_aligned = if native && !form {
            model.column_align(col) == gpui::TextAlign::Right
        } else {
            matches!(cell.kind["type"].as_str(), Some("int" | "bigint" | "decimal"))
        };
        let overlay = !narrow && width.is_some_and(|w| model.inspector_over_value(row, col, w, native));
        let inset = px(if native { -2. } else { -10. });
        // A form field keeps its full width. The button floats over the end of the value, before the field's own icons.
        let float = (native && form).then(|| {
            let kind = &cell.kind["type"];
            let choice = matches!(kind.as_str(), Some("reference" | "enum" | "bool"));
            let own = if !view.writable_form_field(model, row, col, disabled) {
                1
            } else {
                usize::from(choice) + usize::from(choice && cell.nullable && !model.value(row, col).is_null())
                    + usize::from(matches!(kind.as_str(), Some("date" | "datetime" | "localdatetime" | "array")))
                    + usize::from(model.attr(row, col, "select_view").is_object())
                    + usize::from(super::widgets::enabled_link(model.attr(row, col, "link")))
            };
            // Below the toolbar of a note.
            let note = matches!(model.attr(row, col, "text_type").as_str(), Some("markdown" | "wysiwyg")) && own == 0;
            (px(if note { 40. } else { 4. }), px(4. + 24. * own as f32))
        });
        let always = always && float.is_none();
        let button = self.ozma_icon_button(model.ui_id(format!("ozma-inspect-{row}-{col}")), "screen-full", "Show Full Value", cx,
            move |wb, window, cx| {
                wb.ozma_show_value(scope, row, col, window, cx);
            })
            .relative()
            .size(px(BUTTON))
            .when_some(compact, |el, w| el.w(px(if native { (w - 38.).clamp(12., 16.) } else { 16. })))
            .when(overlay, |el| {
                el.absolute().bg(p.surface)
                    .when(right_aligned, |el| el.left(inset))
                    .when(!right_aligned, |el| el.right(inset))
            })
            .when_some(float, |el, (top, right)| el.absolute().top(top).right(right).bg(p.header))
            .aria_description(format!("{} · Alt+Enter", model.field_caption(Some(row), col)))
            // A cell shows its full text on hover, so a table needs no button in every row.
            .when(!always || !form && native, |button| button.opacity(0.).group_hover("ozma-field", |el| el.opacity(1.)))
            .focus_visible(move |el| el.opacity(1.).border_1().border_color(p.focus))
            .child(self.hover_target("ozma-inspect-tip", HoverContent::Text("Show Full Value (Alt+Enter)".into()), HoverOptions::mouse()));
        div()
            .group("ozma-field")
            .relative()
            .flex()
            .w_full()
            .min_w_0()
            .gap(px(if narrow { 0. } else { GAP }))
            .when(right_aligned && (narrow || native && !form && !overlay), |el| el.flex_row_reverse())
            .when(form && long, |el| el.items_start())
            .when(!form || !long, |el| el.items_center())
            .on_key_down(self.ozma_listener(cx, move |wb, event: &KeyDownEvent, window, cx| {
                let mods = event.keystroke.modifiers;
                if event.keystroke.key == "enter" && mods.alt && !mods.shift && !mods.control && !mods.platform {
                    cx.stop_propagation();
                    wb.ozma_show_value(scope, row, col, window, cx);
                }
            }))
            .child(div().flex_1().min_w_0().child(widget))
            .when(width.is_some_and(|w| super::table::may_clip(&cell.display, w, view.compact)), |el| {
                let text = super::model::table_preview(&cell.display).into_owned();
                let id = (SharedString::from("ozma-cell-text"), row * model.columns.len() + col);
                el.child(div().absolute().inset_0().child(self.hover_target(id, HoverContent::Text(text), HoverOptions::mouse())))
            })
            .child(button)
            .into_any_element()
    }

    /// Whether the field has a value to show.
    pub(super) fn ozma_show_value(&mut self, scope: usize, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut().filter(|v| v.visible() && v.idle() && v.calendar.is_none()) else { return false };
        let Some(model) = view.model_at(scope).filter(|m| view.shows_field(m, row, col)) else { return false };
        let Some(text) = model.inspection_text(row, col).filter(|s| !s.is_empty()) else { return false };
        let code = model.rows[row][col].kind["type"] == "json" || model.attr(row, col, "text_type") == "codeeditor" || model.control(row, col) == "codeeditor";
        let title = model.field_caption(Some(row), col).to_string();
        let lines = text_ranges(&text);
        let inspector = Inspector {
            title, text, code,
            scroll: ListState::new(lines.len(), ListAlignment::Top, px(LINE_HEIGHT)).with_uniform_item_height(px(LINE_HEIGHT)),
            lines,
            title_scroll: ScrollHandle::new(),
            title_focus: cx.focus_handle(),
            origin: window.focused(cx).unwrap_or_else(|| self.editor_focus.clone()),
            body: cx.focus_handle(),
            copy: cx.focus_handle().tab_stop(true),
            close: cx.focus_handle().tab_stop(true),
            copied: false,
        };
        window.focus(&inspector.body, cx);
        view.inspector = Some(inspector);
        cx.notify();
        true
    }

    fn ozma_close_value(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(inspector) = self.ozma.as_mut().and_then(|v| v.inspector.take()) {
            window.focus(&inspector.origin, cx);
            cx.notify();
        }
    }

    fn ozma_copy_value(&mut self, cx: &mut Context<Self>) {
        if let Some(inspector) = self.ozma.as_mut().and_then(|v| v.inspector.as_mut()) {
            cx.write_to_clipboard(ClipboardItem::new_string(inspector.text.clone()));
            inspector.copied = true;
            cx.notify();
        }
    }

    pub(super) fn ozma_inspector_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(inspector) = self.ozma.as_ref().and_then(|v| v.inspector.as_ref()) else { return false };
        let scroll = &inspector.scroll;
        let page = (scroll.viewport_bounds().size.height - px(LINE_HEIGHT)).max(px(LINE_HEIGHT));
        let primary = key.modifiers.platform || key.modifiers.control;
        let title = &inspector.title_scroll;
        let max_title_scroll = title.max_offset().y;
        if inspector.title_focus.is_focused(window) && max_title_scroll > px(0.) {
            let top = -title.offset().y;
            let next = match key.key.as_str() {
                "up" => Some(top - px(20.)),
                "down" => Some(top + px(20.)),
                "pageup" => Some(top - title.bounds().size.height),
                "pagedown" => Some(top + title.bounds().size.height),
                "home" => Some(px(0.)),
                "end" => Some(max_title_scroll),
                _ => None,
            };
            if let Some(next) = next {
                title.set_offset(point(px(0.), -next.clamp(px(0.), max_title_scroll)));
                cx.notify();
                return true;
            }
        }
        match key.key.as_str() {
            "escape" => self.ozma_close_value(window, cx),
            "enter" | "space" if !key.modifiers.modified() && inspector.copy.is_focused(window) => self.ozma_copy_value(cx),
            "enter" | "space" if !key.modifiers.modified() && inspector.close.is_focused(window) => self.ozma_close_value(window, cx),
            "c" if primary && !key.modifiers.alt && !key.modifiers.shift => self.ozma_copy_value(cx),
            "tab" if !primary && !key.modifiers.alt => {
                let stops = [&inspector.body, &inspector.copy, &inspector.close, &inspector.title_focus];
                let count = if max_title_scroll > px(0.) { 4 } else { 3 };
                let index = stops.iter().position(|f| f.is_focused(window)).unwrap_or(0);
                window.focus(stops[(index + if key.modifiers.shift { count - 1 } else { 1 }) % count], cx);
            }
            "home" => scroll.scroll_to(Default::default()),
            "end" => scroll.scroll_to_end(),
            "up" if primary => scroll.scroll_to(Default::default()),
            "down" if primary => scroll.scroll_to_end(),
            "up" => scroll.scroll_by(-px(LINE_HEIGHT)),
            "down" => scroll.scroll_by(px(LINE_HEIGHT)),
            "pageup" => scroll.scroll_by(-page),
            "pagedown" => scroll.scroll_by(page),
            _ => return false,
        }
        cx.notify();
        true
    }

    pub(super) fn ozma_inspector(&self, inspector: &Inspector, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let copy = self.ozma_icon_button("ozma-inspector-copy", if inspector.copied { "check" } else { "copy" }, "Copy Full Value", cx,
            |wb, _, cx| wb.ozma_copy_value(cx))
            .track_focus(&inspector.copy)
            .focus_visible(move |el| el.border_1().border_color(p.focus));
        let close = self.ozma_icon_button("ozma-inspector-close", "close", "Close", cx, Self::ozma_close_value)
            .track_focus(&inspector.close)
            .focus_visible(move |el| el.border_1().border_color(p.focus));
        let header = div().flex_none().flex().items_center().gap(px(6.)).px(px(14.)).py(px(10.))
            .border_b_1().border_color(p.border).bg(p.header)
            .child(self.icon(if inspector.code { "code" } else { "note" }, 18., 16., p.link))
            .child(div().id("ozma-inspector-caption").debug_selector(|| "ozma-inspector-caption".into()).flex_1().min_w_0().max_h(px(116.)).overflow_y_scroll()
                .track_scroll(&inspector.title_scroll)
                .track_focus(&inspector.title_focus)
                .focus_visible(move |el| el.bg(p.selected))
                .font_weight(FontWeight::SEMIBOLD).text_size(px(14.)).line_height(px(20.))
                .child(div().id("ozma-inspector-title").debug_selector(|| "ozma-inspector-title".into()).child(inspector.title.clone())))
            .when(inspector.copied, |el| el.child(div().text_color(p.muted).text_size(px(12.)).child("Copied")))
            .child(copy)
            .child(close);
        let rows = list(inspector.scroll.clone(), self.ozma_processor(cx, |wb, i: usize, _, _| {
            let Some(inspector) = wb.ozma.as_ref().and_then(|view| view.inspector.as_ref()) else { return div().into_any_element() };
            let Some(range) = inspector.lines.get(i) else { return div().into_any_element() };
            let text = &inspector.text[range.clone()];
            let last = i + 1 == inspector.lines.len();
            div().id(("ozma-inspector-line", i))
                .debug_selector(move || if last { "ozma-inspector-last".into() } else { format!("ozma-inspector-line-{i}") })
                .role(Role::Label)
                .aria_label(text.to_owned())
                .w_full().min_h(px(LINE_HEIGHT))
                .child(crate::editor::expand_tabs(text, 4))
                .into_any_element()
        })).size_full();
        let panel = div()
            .id("ozma-inspector")
            .debug_selector(|| "ozma-inspector".into())
            .role(Role::Dialog)
            .aria_label(inspector.title.clone())
            .aria_description("Read-Only. Press Escape to Close.")
            .track_focus(&inspector.body)
            .size_full().max_w(px(960.)).flex().flex_col().min_w_0().min_h_0().overflow_hidden()
            .rounded(px(crate::workbench::islands::CARD_RADIUS)).shadow_lg()
            .border_1().border_color(p.card_border).bg(p.surface).text_color(p.text)
            .on_click(|_, _, cx| cx.stop_propagation())
            .child(header)
            .child(div().flex_1().min_h_0().min_w_0().p(px(16.)).text_size(px(14.)).line_height(px(LINE_HEIGHT))
                .when(inspector.code, |el| el.font_family("Menlo").text_size(px(13.))).child(rows));
        div().id("ozma-inspector-overlay").absolute().inset_0().occlude().flex().justify_center()
            .p(px(18.)).bg(gpui::rgba(0x10152066))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(self.ozma_listener(cx, |wb, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                wb.ozma_close_value(window, cx);
            }))
            .child(panel).into_any_element()
    }
}
