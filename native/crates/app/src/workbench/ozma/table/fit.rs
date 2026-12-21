//! Table.vue::fittedColumnWidths and table/button_width.ts. Cache the estimate when formatting
//! the value. Page append and local filtering only compare cached widths, without shaping text.
use super::super::{Design, widgets::enabled_link};
use super::{Grid, Model, View};
use crate::contextkey::truthy;

const MAX_WIDTH: u16 = 4096;
pub(super) const MANUAL_MAX: u16 = 600;
pub(super) const LABEL_SAMPLE: usize = 16;

fn text_width(s: &str) -> u16 {
    // Count Unicode scalars and stop once a wider label can no longer change the column.
    let mut width = 0;
    for c in s.chars() {
        width += match c {
            ' ' | '.' | ',' | ':' | ';' | 'i' | 'l' | '!' | '|' => 4,
            'M' | 'W' | 'Ж' | 'Ш' | 'Щ' | 'Ю' | 'ж' | 'ш' | 'щ' | 'ю' => 12,
            '\u{300}'..='\u{36f}' | '\u{200d}' | '\u{fe0f}' => 0,
            '\u{2e80}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}' | '\u{1f000}'..='\u{1ffff}' => 15,
            _ if c.is_uppercase() => 10,
            _ => 8,
        };
        if width >= MAX_WIDTH {
            return MAX_WIDTH;
        }
    }
    width
}

// Manual fitting runs on demand on the window thread. Bound the scan even for
// strings made entirely of combining marks and measure the widest preview line.
fn label_width(text: &str) -> u16 {
    let preview = &text[..text.floor_char_boundary(text.len().min(1024))];
    let width = preview.lines().take(14).map(text_width).max().unwrap_or_default();
    width + width.div_ceil(12)
}

fn restricted_width(caption: &str) -> u16 {
    (label_width(caption) + 32).min(MAX_WIDTH)
}

fn single_line(text: &str) -> bool {
    !text.contains(['\r', '\n', '\u{2028}', '\u{2029}'])
        && !text.split('<').skip(1).any(|tag| {
            let Some(head) = tag.get(..2) else { return false };
            head.eq_ignore_ascii_case("br") && tag.as_bytes().get(2).is_some_and(|c| !c.is_ascii_alphanumeric() && *c != b'_') && tag.contains('>')
        })
}

impl Model {
    pub(in crate::workbench::ozma) fn fits_content(&self, col: usize) -> bool {
        self.column_attr(col, "column_fit_content").is_some_and(|v| v == true)
    }

    pub(in crate::workbench::ozma) fn fitted_width(&self, row: usize, col: usize, text: &str) -> u16 {
        if !self.fits_content(col) || !self.column_visible(col) {
            return 0;
        }
        let cell = &self.rows[row][col];
        if !cell.select_allowed {
            return restricted_width(&cell.display);
        }
        if self.control(row, col) == "buttons" {
            return self.button_width(row, col);
        }
        if !text.is_empty() && cell.kind["type"] == "array" && self.value(row, col).is_array() {
            return self.tag_width(row, col, MAX_WIDTH);
        }
        if text.is_empty() || !single_line(text) {
            return 0;
        }
        let decorated = ["link", "option_variant", "status_dot", "status_tone"].iter().any(|key| truthy(Some(self.attr(row, col, key))));
        (text_width(text) + 32 + if decorated { 24 } else { 0 }).min(MAX_WIDTH)
    }

    pub(super) fn content_width(&self, col: usize, rows: impl Iterator<Item = usize>, design: Design) -> f32 {
        // Reserve the sort icon and gap even when this column is currently unsorted.
        let mut width = label_width(self.column_caption(col)) + 24 + 20;
        for row in rows {
            width = width.max(self.cell_width(row, col, design));
            if width >= MANUAL_MAX {
                break;
            }
        }
        width.clamp(72, MANUAL_MAX).into()
    }

    pub(super) fn cell_width(&self, row: usize, col: usize, design: Design) -> u16 {
        let cell = &self.rows[row][col];
        if !cell.select_allowed {
            return restricted_width(&cell.display);
        }
        let control = self.control(row, col);
        if control == "buttons" {
            return self.button_width(row, col);
        }
        if cell.media.is_some() || matches!(control, "iframe" | "user_view") {
            return 180;
        }

        let attr = |key| self.attr(row, col, key);
        let kind = cell.kind["type"].as_str().unwrap_or_default();
        let value = self.value(row, col);
        if kind == "array" && value.is_array() && !cell.display.is_empty() {
            return if cell.fitted_width > 0 { cell.fitted_width } else { self.tag_width(row, col, MANUAL_MAX) };
        }
        let display = if value.is_null() || value.as_str() == Some("") {
            cell.current_pun().or_else(|| self.user_label(attr("placeholder"))).unwrap_or("–")
        } else if design.cards() {
            cell.amount.as_deref().unwrap_or(&cell.display)
        } else {
            &cell.display
        };
        let mut width = 24 + label_width(display);
        if self.inspectable(row, col) {
            // A centered value needs space on both sides for the hover inspector.
            width += if self.column_align(col) == gpui::TextAlign::Center { 40 } else { 24 };
        }
        if attr("icon").as_str().is_some_and(|s| !s.is_empty()) {
            width += 22;
        }
        let link = enabled_link(attr("link")) && attr("link")["display"] != "mobile";
        if cell.editable && link {
            width += 24;
        }
        if kind == "reference" && cell.editable && (attr("select_view").is_object() || attr("extra_select_views").as_array().is_some_and(|v| !v.is_empty())) {
            width += 24;
        }
        if attr("avatar") == true || control == "avatar" || (design.cards() && self.attrs["editorial_avatar_column"] == self.column_info[col]["name"]) {
            width += 32;
        } else if kind == "enum" || attr("status_dot") == true || attr("status_tone").is_string() || !attr("option_variant").is_null() {
            width += 28;
        } else if kind == "reference" && design == Design::OzmaCrm {
            width += 20;
        }
        width
    }

    // Table tags use per-item directory labels even when the whole array has a text mapping.
    // Match ozma_value's 80-tag preview and stop as soon as the column is full.
    fn tag_width(&self, row: usize, col: usize, limit: u16) -> u16 {
        let cell = &self.rows[row][col];
        let link = self.attr(row, col, "link");
        let linked = enabled_link(link) && link["display"] != "mobile";
        let array_link = linked && link.is_object() && cell.kind["subtype"]["type"] == "reference";
        let tag_links = array_link && link.get("action").is_none() && link["new"] != true && link.get("args").is_none_or(|args| args.is_object());
        let mut width = 24 + 24; // Cell padding and inspector.
        if self.attr(row, col, "icon").as_str().is_some_and(|s| !s.is_empty()) {
            width += 22;
        }
        if linked && !array_link && cell.editable {
            width += 24;
        }
        for item in self.value(row, col).as_array().into_iter().flatten().take(80) {
            width += label_width(&self.array_label_text(row, col, item)) + 16;
            if tag_links && item.is_i64() {
                width += 31;
            }
            if width >= limit {
                return limit;
            }
        }
        width
    }

    fn button_width(&self, row: usize, col: usize) -> u16 {
        let mut width = 0;
        for item in self.cell_buttons(row, col).filter(|b| b.available()) {
            let button = item.raw;
            let caption = self.button_caption(button);
            width += if width == 0 { 32 } else { 8 };
            width += 16 + text_width(caption);
            if super::super::widgets::button_icon(button).is_some() {
                width += 24;
            }
            if !caption.is_empty() && item.kind == super::super::buttons::Kind::Group {
                width += 16;
            }
            if width >= MAX_WIDTH {
                return MAX_WIDTH;
            }
        }
        width
    }
}

impl Grid {
    // Only short, readable labels can borrow slack. Sample at page boundaries so scrolling
    // and moving the pointer never scan cells or continually move separators under the user.
    pub(super) fn sample_labels(&mut self, model: &Model) {
        self.label_widths.clear();
        if self.cols.len() > 32 || self.rows.is_empty() || super::super::Layout::from_attrs(&model.attrs) != super::super::Layout::Table {
            return;
        }
        for (position, &col) in self.cols.iter().enumerate() {
            let name = model.column_info[col]["name"].as_str().unwrap_or_default();
            if model.fixed(col) || model.column_attr(col, "column_fit_content").is_some_and(|v| v.is_boolean())
                || model.attrs["editorial_column_widths"][name].is_number()
            {
                continue;
            }
            let min = super::declared_width(model, col, true);
            if min >= 320. {
                continue;
            }
            let padding = if min <= 80. { (min - 32.).min(24.) } else { 32. };
            let mut wanted = 0;
            for &row in self.rows.iter().take(LABEL_SAMPLE) {
                let cell = &model.rows[row][col];
                if !cell.select_allowed || cell.display.len() > 256 || cell.kind["type"] == "array" || cell.rich.is_some()
                    || cell.display.contains(['\n', '\r'])
                {
                    continue;
                }
                // Compact cells leave space for short codes and small numbers beside the action.
                if f32::from(text_width(&cell.display)) <= min - padding || !model.public_field(row, col) {
                    continue;
                }
                wanted = wanted.max(model.cell_width(row, col, Design::IsleCode).min(320));
                if wanted == 320 {
                    break;
                }
            }
            if f32::from(wanted) > min {
                self.label_widths.push((position, wanted));
            }
        }
    }

    pub(super) fn fit_page(&mut self, model: &Model, start: usize) -> bool {
        let mut widened = false;
        for &col in &self.cols {
            if !model.fits_content(col) {
                continue;
            }
            let width = &mut self.fitted[col];
            for row in start..model.rows.len() {
                let next = model.rows[row][col].fitted_width;
                if next > *width && !model.deleted(row) {
                    *width = next;
                    widened = true;
                }
            }
        }
        widened
    }
}

impl View {
    pub(super) fn fitted_width(&self, model: &Model, col: usize) -> f32 {
        let width = self.grid_at(model.scope).fitted[col];
        if let Some((scope, Some(row), editing, text)) = self.draft_input()
            && scope == model.scope
            && col == editing
            && self.editing(scope, row, col)
            && model.rows.get(row).is_some_and(|cells| cells[col].select_allowed)
            && model.fits_content(col)
        {
            // Include the inline input's own padding while typing, even before validation.
            return width.max((text_width(text) + 52).min(MAX_WIDTH)).into();
        }
        width.into()
    }
}
