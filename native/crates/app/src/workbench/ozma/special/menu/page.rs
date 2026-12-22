//! The menu page of the IsleCode design. OzmaCRM places each group by twelfths of the page, which
//! leaves thin columns in a split and holes under short groups. Here a group is a card, and the
//! cards fill as many equal columns as the page has room for, in the order of the view.
use super::{Entry, Item, View, Workbench, entries, menu_icon};
use crate::workbench::ozma::{
    chrome::label,
    design::{self, FieldLook as _, States as _, Typeset as _},
    model::Model,
};
use gpui::{AnyElement, Context, Div, Keystroke, Role, ScrollAnchor, ScrollHandle, Window, div, prelude::*, px, rgb};
use std::cell::{Cell, RefCell};

const COLUMN: f32 = 248.;
const COLUMN_MAX: f32 = 460.;
const COLUMNS_MAX: usize = 6;
/// From here on, reading every entry takes longer than typing a part of its name.
const SEARCHABLE: usize = 12;

#[derive(Default)]
pub(in crate::workbench::ozma) struct MenuState {
    pub find: String,
    /// The link the arrow keys are on, by its place in the menu.
    at: Option<usize>,
    /// The links of each drawn column, for Left and Right.
    columns: RefCell<Vec<Vec<usize>>>,
    links: Cell<Option<(u64, usize)>>,
    scroll: ScrollHandle,
    anchor: std::cell::OnceCell<ScrollAnchor>,
}

/// A card: a group of the menu, or the links that stand between two groups.
struct Section<'e, 'a> {
    name: &'a str,
    icon: Option<&'a str>,
    items: Vec<&'e Entry<'a>>,
}

fn is_group(entry: &Entry<'_>) -> bool {
    matches!(entry.item, Item::Group(_))
}

/// A group without a name that only holds groups is a row of the web page, not a card.
fn sections<'e, 'a>(entries: &'e [Entry<'a>], out: &mut Vec<Section<'e, 'a>>) {
    for entry in entries {
        match &entry.item {
            Item::Group(items) if entry.name.trim().is_empty() && items.iter().any(is_group) => sections(items, out),
            Item::Group(items) => {
                if !items.is_empty() {
                    out.push(Section { name: entry.name, icon: entry.icon, items: items.iter().collect() });
                }
            }
            _ => match out.last_mut().filter(|last| last.name.is_empty()) {
                Some(last) => last.items.push(entry),
                None => out.push(Section { name: "", icon: None, items: vec![entry] }),
            },
        }
    }
}

fn links<'e, 'a>(entries: &'e [Entry<'a>], path: &'a str, out: &mut Vec<(&'a str, &'e Entry<'a>)>) {
    for entry in entries {
        match &entry.item {
            Item::Group(items) => links(items, if entry.name.trim().is_empty() { path } else { entry.name }, out),
            Item::Link { .. } => out.push((path, entry)),
            Item::Caption => {}
        }
    }
}

fn rows(items: &[&Entry<'_>]) -> usize {
    items
        .iter()
        .map(|entry| match &entry.item {
            Item::Group(items) => 1 + rows(&items.iter().collect::<Vec<_>>()),
            _ => 1,
        })
        .sum()
}

/// Each card goes to the shortest column so far. The heights are those of the drawn rows.
fn pack(heights: &[usize], count: usize) -> Vec<Vec<usize>> {
    let mut columns = vec![(0, Vec::new()); count.max(1)];
    for (i, height) in heights.iter().enumerate() {
        let shortest = columns.iter_mut().min_by_key(|(total, _)| *total).unwrap();
        shortest.0 += height + 2;
        shortest.1.push(i);
    }
    columns.into_iter().map(|(_, cards)| cards).collect()
}

fn matches(text: &str, words: &[String]) -> bool {
    let text = text.to_lowercase();
    words.iter().all(|word| text.contains(word))
}

struct Draw<'v> {
    view: &'v View,
    enabled: bool,
    serial: usize,
    column: Vec<usize>,
}

impl View {
    /// Whether the toolbar has a search for this menu.
    pub(in crate::workbench::ozma) fn menu_searchable(&self) -> bool {
        let Some(model) = self.model.as_ref().filter(|_| self.design.native()) else { return false };
        let count = match self.menu.links.get() {
            Some((revision, count)) if revision == self.revision => count,
            _ => {
                let count = entries(model).map_or(0, |entries| {
                    let mut found = Vec::new();
                    links(&entries, "", &mut found);
                    found.len()
                });
                self.menu.links.set(Some((self.revision, count)));
                count
            }
        };
        count > SEARCHABLE
    }

    pub(in crate::workbench::ozma) fn find_in_menu(&mut self, text: String) {
        if self.menu.find != text {
            self.menu.find = text;
            self.menu.at = None;
            self.menu.scroll.set_offset(Default::default());
        }
    }
}

impl Workbench {
    pub(super) fn ozma_menu_page(&self, view: &View, model: &Model, entries: &[Entry<'_>], cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let words: Vec<_> = view.menu.find.split_whitespace().map(str::to_lowercase).collect();
        let mut draw = Draw { view, enabled: view.idle() && view.allows_actions_at(model.scope), serial: 0, column: Vec::new() };
        let mut drawn = Vec::new();
        let content = if words.is_empty() {
            let mut cards = Vec::new();
            sections(entries, &mut cards);
            if cards.is_empty() {
                return self.ozma_empty(view, false).into_any_element();
            }
            let fits = ((view.width.get() + design::EDGE) / (COLUMN + design::EDGE)) as usize;
            let count = fits.clamp(1, COLUMNS_MAX).min(cards.len());
            let heights: Vec<_> = cards.iter().map(|card| rows(&card.items) + usize::from(!card.name.is_empty())).collect();
            // Links are numbered in the order of the view, so that Down reads like the page.
            let mut first = Vec::with_capacity(cards.len());
            let mut serial = 0;
            for card in &cards {
                first.push(serial);
                let mut found = Vec::new();
                for item in &card.items {
                    links(std::slice::from_ref(*item), "", &mut found);
                }
                serial += found.len();
            }
            let mut page = div().flex().items_start().gap(px(design::EDGE)).w_full();
            for column in pack(&heights, count) {
                let mut stack = div().flex().flex_col().flex_1().flex_basis(px(0.)).min_w_0().max_w(px(COLUMN_MAX)).gap(px(design::EDGE));
                for index in column {
                    draw.serial = first[index];
                    stack = stack.child(self.ozma_menu_card(index, &cards[index], &mut draw, cx));
                }
                drawn.push(std::mem::take(&mut draw.column));
                page = page.child(stack);
            }
            page.into_any_element()
        } else {
            let mut all = Vec::new();
            links(entries, "", &mut all);
            let mut list = div().flex().flex_col().p(px(design::TIGHT));
            let mut any = false;
            for (serial, (path, entry)) in all.iter().enumerate() {
                if !matches(&format!("{path} {}", entry.name), &words) {
                    continue;
                }
                any = true;
                draw.serial = serial;
                list = list.child(self.ozma_menu_link(entry, Some(path), &mut draw, cx));
            }
            drawn.push(draw.column);
            if !any {
                *view.menu.columns.borrow_mut() = drawn;
                return div()
                    .id("ozma-menu-no-matches")
                    .debug_selector(|| "ozma-menu-no-matches".into())
                    .role(Role::Status)
                    .flex()
                    .flex_col()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .gap(px(design::SMALL))
                    .child(self.icon("search", 24., 22., p.muted))
                    .child(div().type_size(design::SUBTITLE).font_weight(design::STRONG).child(label("No Matching Pages")))
                    .child(div().text_color(p.muted).child(label("Change or clear the search.")))
                    .into_any_element();
            }
            div().w_full().max_w(px(720.)).card_look(&p).child(list).into_any_element()
        };
        *view.menu.columns.borrow_mut() = drawn;
        div()
            .id("ozma-menu")
            .debug_selector(|| "ozma-menu".into())
            .role(Role::Navigation)
            .aria_label(label("Menu"))
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&view.menu.scroll)
            .pb(px(design::WIDE))
            .child(content)
            .into_any_element()
    }

    fn ozma_menu_card(&self, index: usize, card: &Section<'_, '_>, draw: &mut Draw<'_>, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let mut section = div().debug_selector(move || format!("ozma-menu-group-{index}")).w_full().min_w_0().flex().flex_col().card_look(&p);
        if !card.name.trim().is_empty() {
            section = section.child(
                div()
                    .id(("ozma-menu-title", index))
                    .role(Role::Heading)
                    .aria_level(2)
                    .aria_label(card.name.to_owned())
                    .flex()
                    .items_center()
                    .gap(px(design::SMALL))
                    .min_h(px(design::PANEL_HEADER))
                    .px(px(design::EDGE))
                    .border_b_1()
                    .border_color(p.border)
                    .bg(p.header)
                    .font_weight(design::STRONG)
                    .children(self.ozma_menu_glyph(card.icon, None))
                    .child(div().min_w_0().child(card.name.to_owned())),
            );
        }
        section.child(self.ozma_menu_items(&card.items, draw, cx).p(px(design::TIGHT)))
    }

    fn ozma_menu_items(&self, items: &[&Entry<'_>], draw: &mut Draw<'_>, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let mut list = div().flex().flex_col().w_full().min_w_0();
        for entry in items {
            list = match &entry.item {
                Item::Link { .. } => list.child(self.ozma_menu_link(entry, None, draw, cx)),
                Item::Caption => list.child(div().px(px(design::SMALL)).py(px(design::TIGHT)).text_color(p.muted).child(entry.name.to_owned())),
                Item::Group(items) => {
                    let items: Vec<_> = items.iter().collect();
                    let id = ("ozma-menu-heading", draw.serial);
                    list.when(!entry.name.trim().is_empty(), |d| {
                        d.child(
                            div()
                                .id(id)
                                .role(Role::Heading)
                                .px(px(design::SMALL))
                                .pt(px(design::SMALL))
                                .pb(px(design::TIGHT))
                                .type_size(design::CAPTION)
                                .font_weight(design::STRONG)
                                .text_color(p.muted)
                                .child(entry.name.to_owned()),
                        )
                    })
                    .child(self.ozma_menu_items(&items, draw, cx))
                }
            };
        }
        list
    }

    fn ozma_menu_glyph(&self, icon: Option<&str>, fallback: Option<&'static str>) -> Option<AnyElement> {
        let muted = self.ozma_palette().muted;
        match icon.filter(|icon| !icon.is_ascii()) {
            // A color glyph is wider than the icon it stands for.
            Some(emoji) => Some(div().flex_none().w(px(20.)).text_center().child(emoji.to_owned()).into_any_element()),
            None => menu_icon(icon).or(fallback).map(|name| self.icon(name, 20., 15., muted).into_any_element()),
        }
    }

    fn ozma_menu_link(&self, entry: &Entry<'_>, path: Option<&str>, draw: &mut Draw<'_>, cx: &mut Context<Self>) -> AnyElement {
        let Item::Link { raw, badge } = &entry.item else { return div().into_any_element() };
        let p = self.ozma_palette();
        let serial = draw.serial;
        draw.serial += 1;
        draw.column.push(serial);
        let menu = &draw.view.menu;
        let at = menu.at == Some(serial);
        let enabled = draw.enabled && raw["disabled"] != true && raw["soft_disabled"] != true;
        let target = (*raw).clone();
        let kind = if raw["action"].is_object() {
            Some("zap")
        } else {
            raw["href"].as_str().or_else(|| raw.as_str()).is_some().then_some("link-external")
        };
        let mut link = div()
            .id(("ozma-menu-link", serial))
            .debug_selector(move || format!("ozma-menu-link-{serial}"))
            .role(Role::Link)
            .aria_label(entry.name.to_owned())
            .w_full()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(design::SMALL))
            .min_h(px(design::CONTROL))
            .rounded(px(design::FIELD_RADIUS))
            .border_1()
            .border_color(gpui::transparent_black())
            .px(px(design::SMALL))
            .py(px(design::TIGHT))
            .when(!enabled, |d| d.text_color(p.muted))
            .when(at, |d| d.border_color(p.focus).bg(p.selected))
            .when(at, |d| d.anchor_scroll(Some(menu.anchor.get_or_init(|| ScrollAnchor::for_handle(menu.scroll.clone())).clone())))
            .children(self.ozma_menu_glyph(entry.icon, Some("circle-small-filled")))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(entry.name.to_owned())
                    .children(path.filter(|path| !path.is_empty()).map(|path| div().truncate().type_size(design::CAPTION).text_color(p.muted).child(path.to_owned()))),
            );
        if let Some(badge) = badge {
            let high_contrast = self.theme.kind.is_high_contrast();
            let tint = self.ozma_variant(&badge["variant"]);
            let text = badge["value"].as_str().map(str::to_owned).unwrap_or_else(|| badge["value"].to_string());
            link = link.child(
                div()
                    .flex_none()
                    .min_w(px(20.))
                    .text_center()
                    .rounded_full()
                    .px(px(design::TIGHT + design::HAIR))
                    .type_size(design::CAPTION)
                    .map(|d| {
                        if high_contrast {
                            d.border_1().border_color(p.control)
                        } else {
                            d.bg(tint.fill.unwrap_or(rgb(0xdc3545))).text_color(tint.ink.unwrap_or(rgb(0xffffff)))
                        }
                    })
                    .child(text),
            );
        }
        link = link.children(kind.map(|name| self.icon(name, 16., 12., p.muted)));
        if !enabled {
            return link.into_any_element();
        }
        let link = link.tab_index(0).focus_ring(&p).when(!at, |d| d.border_color(gpui::transparent_black())).pressable(&p);
        self.ozma_link_control(link, 0, None, move |_| Some(target.clone()), cx).into_any_element()
    }

    /// Arrows walk the links as they stand on the page, Enter opens one. With text in the search,
    /// Enter opens the first result.
    pub(in crate::workbench::ozma) fn ozma_menu_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut().filter(|v| v.layout == crate::workbench::ozma::Layout::Menu && v.design.native() && v.detail.is_none() && v.idle()) else { return false };
        let typing = view.input.focus.is_focused(window);
        // Enter belongs to the link or button that Tab stopped at.
        if !typing && !self.editor_focus.is_focused(window) && key.key == "enter" {
            return false;
        }
        if key.modifiers != gpui::Modifiers::none() || view.input.view.marked.is_some() || typing && matches!(key.key.as_str(), "left" | "right" | "home" | "end") {
            return false;
        }
        let columns = view.menu.columns.borrow();
        let place = view.menu.at.and_then(|at| columns.iter().enumerate().find_map(|(c, column)| Some((c, column.iter().position(|&i| i == at)?))));
        let first = columns.first().and_then(|column| column.first().copied());
        let next = match (key.key.as_str(), place) {
            ("enter", _) => {
                let chosen = view.menu.at.or(first.filter(|_| typing && !view.menu.find.trim().is_empty()));
                drop(columns);
                let raw = view.model.as_ref().and_then(|model| {
                    let entries = entries(model).ok()?;
                    let mut found = Vec::new();
                    links(&entries, "", &mut found);
                    match &found.get(chosen?)?.1.item {
                        Item::Link { raw, .. } => Some((*raw).clone()),
                        _ => None,
                    }
                });
                let Some(raw) = raw else { return false };
                if raw["disabled"] != true && raw["soft_disabled"] != true {
                    // The next page gets the keys, and Back shows the whole menu again.
                    view.find_in_menu(String::new());
                    view.reset_input();
                    window.focus(&self.editor_focus, cx);
                    self.ozma_link_at(0, raw, None, window, cx);
                }
                return true;
            }
            ("up" | "down" | "left" | "right", None) => first,
            ("home", _) => first,
            ("end", _) => columns.last().and_then(|column| column.last().copied()),
            ("up", Some((_, 0))) if typing => None,
            ("up", Some((c, r))) => r.checked_sub(1).map(|r| columns[c][r]).or(view.menu.at),
            ("down", Some((c, r))) => columns[c].get(r + 1).copied().or(view.menu.at),
            ("left" | "right", Some((c, r))) => {
                let to = if key.key == "left" { c.checked_sub(1) } else { Some(c + 1) };
                to.and_then(|c| columns.get(c)).and_then(|column| column.get(r).or(column.last()).copied()).or(view.menu.at)
            }
            _ => return false,
        };
        drop(columns);
        view.menu.at = next;
        if !typing {
            window.focus(&self.editor_focus, cx);
        }
        cx.notify();
        // The anchor learns its place when the link is drawn, so ask after that.
        if next.is_some() {
            let tab = view.tab;
            cx.defer_in(window, move |wb, window, cx| {
                if let Some(anchor) = wb.ozma.get(tab).and_then(|v| v.menu.anchor.get().cloned()) {
                    anchor.scroll_to(window, cx);
                }
            });
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_fill_the_shortest_column_and_keep_their_order() {
        assert_eq!(pack(&[3, 8, 6, 4, 5], 3), [vec![0, 3], vec![1], vec![2, 4]]);
        assert_eq!(pack(&[3, 8], 1), [vec![0, 1]]);
        assert_eq!(pack(&[], 0), [Vec::<usize>::new()]);
    }
}
