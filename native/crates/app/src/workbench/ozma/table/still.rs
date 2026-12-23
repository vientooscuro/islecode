//! The rows a window was opened from, drawn once more behind it. Their page moves to the cache or goes away, so this
//! keeps what was on screen: texts, and the attributes the colors come from. Nothing in it answers the mouse.
use super::super::{
    Model, View, Workbench,
    colors::{Paint, Tint},
    design::{self, Typeset},
    model::table_preview,
    navigation::Backdrop,
    palette::Palette,
    widgets,
};
use super::{Column, Projection, TECHNICAL, row_link_enabled};
use crate::theme::{color_mix, make_opaque};
use gpui::{Div, FontWeight, SharedString, TextAlign, div, prelude::*, px};
use serde_json::Value;

const ROWS: usize = 48;
const COLUMNS: usize = 24;
const TAGS: usize = 12;
const TEXT: usize = 400;

pub(in crate::workbench::ozma) struct Still {
    columns: Vec<Heading>,
    rows: Vec<Row>,
    totals: Option<Vec<SharedString>>,
    chips: Vec<(SharedString, SharedString)>,
    selection: bool,
    links: bool,
    fixed: f32,
    scroll: f32,
    // How far the first row is scrolled out.
    hidden: f32,
    header: f32,
    paged: bool,
}

struct Heading {
    caption: SharedString,
    width: f32,
    align: TextAlign,
    pinned: bool,
    order: Option<bool>,
}

struct Row {
    paint: Paint<Value>,
    cells: Vec<Cell>,
    height: f32,
    selected: bool,
    deleted: bool,
    link: bool,
}

struct Cell {
    paint: Paint<Value>,
    face: Face,
    icon: Option<SharedString>,
    dirty: bool,
    // Taken by the button that shows the full value.
    room: f32,
}

enum Face {
    Empty,
    Text { text: SharedString, ink: Ink, lines: usize, avatar: Option<(SharedString, gpui::Rgba)> },
    Check(Option<bool>),
    Tags(Vec<SharedString>),
    Chip { option: Value, tone: Option<SharedString>, dot: Option<bool>, text: SharedString },
    Media(super::super::media::Media, f32),
}

#[derive(Clone, Copy, PartialEq)]
enum Ink {
    Plain,
    Muted,
    /// An empty value, in the text color of a colored cell.
    Placeholder,
    Link,
    Loss,
    Paid(bool),
}

fn short(text: &str) -> SharedString {
    match text.char_indices().nth(TEXT) {
        Some((end, _)) => text[..end].to_owned().into(),
        None => text.to_owned().into(),
    }
}

impl Face {
    // The cases of `ozma_value` for a table.
    fn of(view: &View, model: &Model, row: usize, col: usize) -> Self {
        let cell = &model.rows[row][col];
        let attr = |key: &str| model.attr(row, col, key);
        let plain = |text: &str, ink| Self::Text { text: short(&table_preview(text)), ink, lines: 1, avatar: None };
        if !cell.select_allowed {
            return plain(&cell.display, Ink::Muted);
        }
        if model.deleted(row) {
            return plain(&cell.display, Ink::Plain);
        }
        let control = model.control(row, col);
        if matches!(control, "user_view" | "iframe" | "buttons") {
            return Self::Empty;
        }
        if let Some(media) = &cell.media {
            return Self::Media(media.clone(), model.table_media_height(row, col));
        }
        let value = model.value(row, col);
        let pun = cell.current_pun();
        let kind = cell.kind["type"].as_str().unwrap_or_default();
        let (cards, native) = (view.design.cards(), view.design.native());
        if value.is_null() || value.as_str() == Some("") {
            if let Some(pun) = pun {
                return plain(pun, Ink::Plain);
            }
        }
        if kind == "bool" && !cell.display.is_empty() && (pun.is_some() || !matches!(cell.display.as_str(), "true" | "false")) {
            return plain(&cell.display, Ink::Plain);
        }
        if value.is_null() || kind != "bool" && cell.display.is_empty() {
            let given = model.user_label(attr("placeholder")).filter(|s| !s.is_empty());
            return plain(given.unwrap_or(if native && value.is_null() { "–" } else { "" }), Ink::Placeholder);
        }
        let name = &model.column_info[col]["name"];
        let listed = |key: &str| cards && model.attrs[key].as_array().is_some_and(|names| names.contains(name));
        if kind == "bool" {
            return if value != true && listed("editorial_compact_boolean_columns") { Self::Empty } else { Self::Check(value.as_bool()) };
        }
        if kind == "array" {
            return Self::Tags(value.as_array().into_iter().flatten().take(TAGS).map(|item| model.array_label(row, col, item).into()).collect());
        }
        if let Some(amount) = cell.amount.as_ref().filter(|_| cards) {
            let ink = if amount.starts_with('−') { Ink::Loss } else if amount.starts_with('+') { Ink::Link } else { Ink::Muted };
            return plain(amount, ink);
        }
        let tone = attr("status_tone").as_str().filter(|name| super::super::colors::tones(name));
        let paid = listed("editorial_direction_columns")
            .then(|| value.as_str().and_then(widgets::direction).or_else(|| pun.and_then(widgets::direction)).or_else(|| widgets::direction(&cell.display)))
            .flatten();
        let dot = attr("status_dot").as_bool();
        let text = short(&table_preview(&cell.display));
        if (kind == "enum" || tone.is_some() || dot == Some(true) || !attr("option_variant").is_null())
            && paid.is_none()
            && (!cards || attr("editorial_plain_cells") != true)
        {
            let option = model.mapped(col, "option_variant", value).unwrap_or_else(|| attr("option_variant")).clone();
            return Self::Chip { option, tone: tone.map(|tone| tone.to_owned().into()), dot, text };
        }
        let link = attr("link");
        let linked = widgets::enabled_link(link) && link["display"] != "mobile" && !(cell.editable && view.can_edit_at(model.scope)) && !model.table_disabled(row, col);
        let ink = match paid {
            Some(incoming) => Ink::Paid(incoming),
            None if linked => Ink::Link,
            None if cards && name.as_str().is_some_and(|name| model.attrs["editorial_column_styles"][name] == "muted") || model.table_disabled(row, col) => Ink::Muted,
            None => Ink::Plain,
        };
        let multiline = matches!(attr("text_type").as_str(), Some("codeeditor" | "multiline")) || text.contains(['\r', '\n']);
        let wraps = kind == "string" && attr("nowrap") != true && attr("editorial_wrap_cells") != false && (multiline || !view.compact && !model.fits_content(col));
        let lines = if !wraps { 1 } else if multiline { 14 } else { 2 };
        Self::Text { avatar: model.has_avatar(row, col, cards).then(|| model.avatar(row, col, &text)), text, ink, lines }
    }
}

impl Still {
    pub(in crate::workbench::ozma) fn of(view: &View, model: &Model) -> Self {
        let grid = &view.grid;
        // A record that reloads its page has no newer frame, and its columns can be others.
        let drawn = grid.drawn.borrow().clone().filter(|p| p.columns.iter().map(|c| c.index).eq(grid.cols.iter().copied()));
        let layout = drawn.unwrap_or_else(|| std::rc::Rc::new(Projection::new(view, model, view.design.native(), view.design.cards(), false)));
        let columns: &[Column] = &layout.columns[..layout.columns.len().min(COLUMNS)];
        let top = grid.list.logical_scroll_top();
        let rows = grid.rows.iter().copied().enumerate().skip(top.item_ix).take(ROWS).map(|(index, row)| Row {
            paint: model.row_paint(row).owned(),
            cells: columns
                .iter()
                .map(|column| Cell {
                    paint: model.cell_paint(row, column.index).owned(),
                    face: Face::of(view, model, row, column.index),
                    icon: model.attr(row, column.index, "icon").as_str().filter(|s| !s.is_empty()).map(|s| s.to_owned().into()),
                    dirty: model.rows[row][column.index].dirty,
                    room: model.inspector_room(view, row, column.index, column.width),
                })
                .collect(),
            height: grid.list.bounds_for_item(index).map_or_else(|| view.design.row_height(false, view.compact), |bounds| bounds.size.height.into()),
            selected: grid.selected.contains(&row),
            deleted: model.deleted(row),
            link: layout.links && !model.deleted(row) && !model.is_new(row)
                && model.row_link_source(row).is_some_and(|(col, link)| !model.table_disabled(row, col) && row_link_enabled(&link)),
        });
        let query = &view.route.query;
        Self {
            rows: rows.collect(),
            totals: grid.totals.iter().any(Option::is_some).then(|| columns.iter().map(|column| grid.footer_label(model, column.index).into()).collect()),
            chips: view.arguments_at(0).filter(|_| view.design.cards()).map(|args| args.chip_texts()).unwrap_or_default(),
            selection: layout.selection,
            links: layout.links,
            fixed: layout.fixed,
            scroll: layout.scroll,
            hidden: top.offset_in_item.into(),
            header: view.design.row_height(true, view.compact),
            paged: query.paginated() || query.more || query.offset > 0,
            columns: columns
                .iter()
                .map(|column| Heading {
                    caption: model.column_caption(column.index).to_owned().into(),
                    width: column.width,
                    align: column.align,
                    pinned: column.pinned,
                    order: grid.order.filter(|(col, _)| *col == column.index).map(|(_, desc)| desc),
                })
                .collect(),
        }
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn width(&self, col: usize) -> f32 {
        self.columns[col].width
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn paint(&self, row: usize, col: usize) -> &Paint<Value> {
        &self.rows[row].cells[col].paint
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn chip(&self, row: usize, col: usize) -> bool {
        matches!(self.rows[row].cells[col].face, Face::Chip { .. })
    }

    #[cfg(test)]
    pub(in crate::workbench::ozma) fn shows(&self, wanted: &str) -> bool {
        self.rows.iter().flat_map(|row| &row.cells).any(|cell| matches!(&cell.face, Face::Text { text, .. } | Face::Chip { text, .. } if text == wanted))
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_backdrop(&self, picture: &Backdrop, view: &View) -> Div {
        let p = self.ozma_palette();
        div().absolute().inset_0().flex().flex_col().overflow_hidden().text_color(p.text).text_size(px(13.)).line_height(px(18.))
            .px(px(design::EDGE)).pt(px(design::TIGHT)).pb(px(design::EDGE)).gap(px(design::SMALL))
            .child(
                div().flex().flex_none().items_center().gap(px(design::SMALL)).h(px(design::TOOLBAR))
                    .when(view.origin.home, |d| d.child(self.icon("home", design::MIN_HIT, 16., p.muted)))
                    .when(picture.table.is_some(), |d| d.child(self.icon("table", 20., 16., p.link)))
                    .child(div().type_size(design::TITLE).font_weight(design::STRONG).child(picture.title.clone())),
            )
            .when_some(picture.table.as_ref(), |d, table| {
                d.when(!table.chips.is_empty(), |d| {
                    d.child(div().flex().flex_none().gap(px(design::TIGHT)).children(table.chips.iter().map(|(name, value)| {
                        div().flex().flex_none().items_center().gap(px(design::TIGHT)).h(px(design::CONTROL)).px(px(design::EDGE)).rounded_full().bg(p.raised()).type_size(design::CAPTION)
                            .child(div().text_color(p.muted).child(name.clone()))
                            .child(value.clone())
                    })))
                })
                .child(self.ozma_still(table, view, &p))
            })
    }

    fn ozma_still(&self, table: &Still, view: &View, p: &Palette) -> Div {
        let head = if view.design.native() && !self.theme.kind.is_high_contrast() { color_mix(p.text, 0.07, p.surface) } else { p.header };
        let line = |height: f32, bg| div().flex().flex_none().items_stretch().h(px(height)).bg(bg).border_b_1();
        let headings = table.columns.iter().map(|column| {
            still_cell(view, column).gap(px(6.))
                .child(div().min_w_0().truncate().child(column.caption.clone()))
                .when_some(column.order, |d, desc| d.child(self.icon(if desc { "arrow-down" } else { "arrow-up" }, 14., 13., p.link)))
        });
        let heading = line(table.header, head).border_color(p.border).font_weight(design::STRONG).type_size(design::CAPTION);
        let boxes = |glyph: Option<Div>| table.selection.then(|| slot().children(glyph));
        let heading = self.ozma_still_line(table, heading, head, p, boxes(Some(self.ozma_check_glyph(Some(false), None))).into_iter().chain(table.links.then(slot)), headings);
        let rows = table.rows.iter().map(|row| {
            let tint = self.ozma_paint(&row.paint);
            let plain = if row.selected { make_opaque(p.selected, p.surface) } else { p.surface };
            let mut bg = if row.selected { tint.selected } else { tint.fill }.unwrap_or(plain);
            if row.deleted {
                bg = color_mix(self.color("errorForeground"), 0.08, p.surface);
            }
            let border = if self.theme.kind.is_high_contrast() { p.border } else { color_mix(p.border, 0.6, bg) };
            let check = if row.deleted {
                self.icon("trash", 16., 15., self.color("errorForeground"))
            } else {
                self.ozma_check_glyph(Some(row.selected), Some(tint))
            };
            let leading = boxes(Some(check)).into_iter().chain(table.links.then(|| slot().when(row.link, |d| d.child(self.icon("edit", 16., 14., p.muted)))));
            let cells = row.cells.iter().zip(&table.columns).map(|(cell, column)| {
                let own = if self.theme.kind.is_high_contrast() { Tint::default() } else { self.ozma_paint(&cell.paint) };
                let background = (own.fill != tint.fill && !row.deleted).then(|| if row.selected { own.selected } else { own.fill }.unwrap_or(plain));
                still_cell(view, column)
                    .when_some(background, |d, color| d.bg(color))
                    .map(|d| own.text(d))
                    .when(cell.dirty, |d| d.border_b_2().border_color(p.accent))
                    .when_some(cell.icon.as_ref(), |d, icon| if icon.is_ascii() { d.child(self.icon(widgets::icon_name(icon), 16., 14., p.muted)) } else { d.child(icon.clone()) })
                    .child(
                        div().flex().w_full().min_w_0().items_center()
                            .map(|d| if column.align == TextAlign::Right { d.justify_end().pl(px(cell.room)) } else { d.pr(px(cell.room)) })
                            .when(column.align == TextAlign::Center, |d| d.justify_center())
                            .gap(px(6.))
                            .children(self.ozma_still_face(&cell.face, &own, own.fill.is_some() || row.selected, view, p)),
                    )
            });
            let frame = line(row.height, bg).border_color(border).map(|d| tint.text(d)).when(row.deleted, |d| d.text_color(p.muted).line_through());
            self.ozma_still_line(table, frame, bg, p, leading, cells)
        });
        let body = div().flex_1().min_h_0().overflow_hidden().child(div().flex().flex_col().mt(px(-table.hidden)).children(rows));
        div().flex().flex_col().flex_1().min_h_0().overflow_hidden().rounded(px(design::CARD_RADIUS)).border_1().border_color(p.card_border).bg(p.surface)
            .child(heading)
            .child(body)
            .when_some(table.totals.as_ref(), |d, totals| {
                let cells = totals.iter().zip(&table.columns).map(|(text, column)| still_cell(view, column).child(text.clone()));
                let frame = line(table.header, p.header).border_color(p.border).font_weight(design::STRONG).type_size(design::CAPTION).text_color(p.muted);
                d.child(self.ozma_still_line(table, frame, p.header, p, boxes(None).into_iter().chain(table.links.then(slot)), cells))
            })
            .when(table.paged, |d| d.child(div().flex_none().h(px(38.)).border_t_1().border_color(p.border).bg(p.header)))
    }

    // The leading slots and the pinned columns stay, the other columns move under them.
    fn ozma_still_line(&self, table: &Still, line: Div, bg: gpui::Rgba, p: &Palette, leading: impl Iterator<Item = Div>, cells: impl Iterator<Item = Div>) -> Div {
        let mut fixed = div().flex().flex_none().items_stretch().w(px(table.fixed)).bg(bg).children(leading);
        let mut moving = div().flex().items_stretch().ml(px(table.scroll));
        for (cell, column) in cells.zip(&table.columns) {
            if column.pinned {
                fixed = fixed.child(cell);
            } else {
                moving = moving.child(cell);
            }
        }
        line.when(table.fixed > 0., |d| d.child(fixed.border_r_1().border_color(p.border)))
            .child(div().flex().flex_1().min_w_0().overflow_hidden().child(moving))
    }

    fn ozma_still_face(&self, face: &Face, around: &Tint, seated: bool, view: &View, p: &Palette) -> Vec<Div> {
        vec![match face {
            Face::Empty => return Vec::new(),
            Face::Check(value) => self.ozma_check_glyph(*value, Some(*around)),
            Face::Media(media, height) => div().w_full().overflow_hidden().child(media.render(*height)),
            Face::Tags(tags) => {
                let tint = self.ozma_tag_tint(seated);
                div().flex().flex_1().gap(px(4.)).min_w_0().overflow_hidden().children(tags.iter().map(|tag| self.ozma_tag(&tint, seated, tag.clone())))
            }
            Face::Chip { option, tone, dot, text } => self.ozma_option_chip(option, tone.as_deref(), *dot, view.design.cards(), seated, text.clone()),
            Face::Text { text, ink, lines, avatar } => {
                let color = match ink {
                    Ink::Plain => None,
                    Ink::Muted => Some(p.muted),
                    Ink::Placeholder => Some(if around.fill.is_some() { around.ink.unwrap_or(p.text) } else { p.muted }),
                    Ink::Link => Some(around.link.unwrap_or(p.link)),
                    Ink::Loss => Some(self.color("errorForeground")),
                    Ink::Paid(incoming) => Some(self.ozma_chip(&Value::Null, Some(if *incoming { "success" } else { "danger" })).ink.unwrap_or(p.text)),
                };
                let text = div()
                    .min_w_0()
                    .when_some(color, |d, color| d.text_color(color))
                    .when(matches!(ink, Ink::Loss | Ink::Paid(_)), |d| d.font_weight(FontWeight::MEDIUM))
                    .map(|d| if *lines == 1 { d.truncate() } else { d.flex_1().line_height(px(16.)).whitespace_normal().text_ellipsis().line_clamp(*lines).max_h(px(*lines as f32 * 16.)).overflow_hidden() })
                    .child(text.clone());
                return avatar.as_ref().map(|avatar| self.ozma_avatar(avatar)).into_iter().chain([text]).collect();
            }
        }]
    }
}

fn slot() -> Div {
    div().flex().flex_none().items_center().justify_center().w(px(TECHNICAL))
}

fn still_cell(view: &View, column: &Heading) -> Div {
    let (left, right) = super::cell_padding(view, column.width);
    div()
        .flex()
        .flex_none()
        .items_center()
        .gap(px(6.))
        .w(px(column.width))
        .pl(px(left))
        .pr(px(right))
        .overflow_hidden()
        .text_align(column.align)
        .when(column.align == TextAlign::Right, |d| d.justify_end().font_features(super::tabular()))
        .when(column.align == TextAlign::Center, |d| d.justify_center())
}
