//! Table.vue::fittedColumnWidths and table/button_width.ts. Cache the estimate when formatting
//! the value. Page append and local filtering only compare cached widths, without shaping text.
use super::{Grid, Model, View};
use crate::contextkey::truthy;

const MAX_WIDTH: u16 = 4096;

fn text_width(s: &str) -> u16 {
    // The page is prepared off the window thread. Count Unicode scalars, not UTF-8 bytes.
    // Stop once a wider label can no longer change the column.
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
        if self.control(row, col) == "buttons" {
            return self.button_width(row, col);
        }
        if text.is_empty() || !single_line(text) {
            return 0;
        }
        let decorated = ["link", "option_variant", "status_dot", "status_tone"].iter().any(|key| truthy(Some(self.attr(row, col, key))));
        (text_width(text) + 32 + if decorated { 24 } else { 0 }).min(MAX_WIDTH)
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
            && model.fits_content(col)
        {
            // Include the inline input's own padding while typing, even before validation.
            return width.max((text_width(text) + 52).min(MAX_WIDTH)).into();
        }
        width.into()
    }
}
