//! OzmaCRM views/Menu.vue and views/menu/MenuEntry.vue. A JSON cell can hold a tree, while the
//! two-column format groups rows under the first appearance of each category name.
pub(super) mod page;

use super::{Model, View, Workbench};
use super::super::design::Typeset;
use crate::theme::color_mix;
use gpui::{AnyElement, Context, Div, FontWeight, Role, div, prelude::*, px, relative, rgb};
use serde_json::Value;
use std::collections::HashMap;

struct Entry<'a> {
    name: &'a str,
    size: u8,
    icon: Option<&'a str>,
    item: Item<'a>,
}

enum Item<'a> {
    Caption,
    Group(Vec<Entry<'a>>),
    Link { raw: &'a Value, badge: Option<&'a Value> },
}

fn caption(name: &str) -> Entry<'_> {
    Entry { name, size: 12, icon: None, item: Item::Caption }
}

fn has_target(value: &Value) -> bool {
    value.is_string()
        || value["href"].is_string()
        || value["ref"].is_object()
        || (value["name"].is_string() && value["schema"].is_string())
        || ["action", "toast", "question", "popup", "document", "qrcode"]
            .iter()
            .any(|key| value.get(*key).is_some_and(|v| !v.is_null()))
}

fn menu_entry<'a>(model: &'a Model, raw: &'a Value) -> Option<Entry<'a>> {
    let name = model.user_label(&raw["name"])?;
    let size = raw["size"]
        .as_u64()
        .or_else(|| raw["size"].as_str()?.parse().ok())
        .filter(|v| (1..=12).contains(v))
        .unwrap_or(12) as u8;
    let item = if let Some(content) = raw.get("content") {
        Item::Group(content.as_array()?.iter().filter_map(|entry| menu_entry(model, entry)).collect())
    } else if has_target(raw) {
        Item::Link {
            raw,
            badge: raw.get("badge").filter(|badge| badge.get("value").is_some()),
        }
    } else {
        return None;
    };
    Some(Entry {
        name,
        size,
        icon: raw["icon"].as_str(),
        item,
    })
}

fn entries(model: &Model) -> Result<Vec<Entry<'_>>, &'static str> {
    let mut result = Vec::new();
    match model.column_info.as_slice() {
        [col] if col["valueType"]["type"] == "json" => {
            for row in 0..model.rows.len() {
                if model.deleted(row) {
                    continue;
                }
                let cell = &model.rows[row][0];
                if !cell.select_allowed {
                    result.extend(cell.current_pun().map(caption));
                    continue;
                }
                let value = model.value(row, 0);
                if let Some(items) = value.as_array() {
                    result.extend(items.iter().filter_map(|entry| menu_entry(model, entry)));
                } else if let Some(entry) = menu_entry(model, value) {
                    result.push(entry);
                }
            }
        }
        [_, _] => {
            let mut groups = HashMap::new();
            for (row, cells) in model.rows.iter().enumerate() {
                if model.deleted(row) {
                    continue;
                }
                let name = cells[0].display.as_str();
                let index = *groups.entry(name).or_insert_with(|| {
                    result.push(Entry {
                        name,
                        size: 12,
                        icon: model.attr(row, 0, "icon").as_str(),
                        item: Item::Group(Vec::new()),
                    });
                    result.len() - 1
                });
                let Item::Group(content) = &mut result[index].item else { continue };
                if !cells[1].select_allowed {
                    content.extend(cells[1].current_pun().map(caption));
                    continue;
                }
                let raw = model.attr(row, 1, "link");
                if has_target(raw) {
                    content.push(Entry {
                        name: &cells[1].display,
                        size: 12,
                        icon: raw["icon"].as_str().or_else(|| model.attr(row, 1, "icon").as_str()),
                        item: Item::Link { raw, badge: None },
                    });
                }
            }
        }
        [_] => return Err("A single menu column must contain JSON."),
        _ => return Err("A menu needs a JSON column or two columns for categories and links."),
    }
    Ok(result)
}

// Material names are metadata. Only registered Codicons may reach the icon asset resolver.
fn menu_icon(icon: Option<&str>) -> Option<&str> {
    Some(match icon {
        Some("people" | "groups" | "group") => "organization",
        Some("person" | "account_circle" | "contacts") => "person",
        Some("calendar_today" | "calendar_month" | "date_range" | "event" | "event_note") => "calendar",
        Some("account_tree" | "view_kanban" | "view_column") => "project",
        Some("library_books" | "menu_book" | "school") => "book",
        Some("folder_open" | "folder_shared") => "folder",
        Some("format_list_bulleted" | "view_list") => "list-unordered",
        Some("favorite") => "heart",
        Some("schedule" | "access_time") => "clockface",
        Some("analytics" | "bar_chart" | "insights") => "graph",
        Some("assignment" | "task" | "task_alt") => "checklist",
        Some("edit" | "create") => "edit",
        Some("receipt" | "description") => "file",
        Some("dashboard" | "view_module") => "layout",
        Some("work" | "business_center") => "briefcase",
        Some("settings") => "gear",
        Some("mail" | "email") => "mail",
        Some("open_in_new") => "link-external",
        Some(name) if crate::codicons::is_registered(name) => name,
        _ => return None,
    })
}

struct MenuStyle {
    scope: usize,
    editorial: bool,
    native: bool,
    grid: bool,
    enabled: bool,
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_menu(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let entries = match entries(model) {
            Ok(entries) => entries,
            Err(message) => return div().p(px(12.)).child(message).into_any_element(),
        };
        if view.design.native() && model.scope == 0 {
            return self.ozma_menu_page(view, model, &entries, cx);
        }
        let style = MenuStyle {
            scope: model.scope,
            editorial: view.design.cards(),
            native: view.design.native(),
            grid: view.design.cards() && view.at_home(),
            enabled: view.idle() && view.allows_actions_at(model.scope),
        };
        let centered = model.attrs["menu_centered"] == true && !style.grid;
        let mut serial = 0;
        // Auto margins only divide spare height. Centering the scroll container loses the top of a tall menu.
        let body = self
            .ozma_menu_group(&entries, 0, &style, &mut serial, cx)
            .when(centered, |el| el.my_auto().justify_center().max_w(px(1200.)));
        div()
            .id("ozma-menu")
            .debug_selector(|| "ozma-menu".into())
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_y_scroll()
            .when(centered, |el| el.items_center())
            .when(style.editorial, |el| el.pt(px(8.)).px(px(if style.native { 0. } else { 24. })).pb(px(24.)))
            .when(!style.editorial, |el| el.pt(px(48.)).px(px(64.)).pb(px(39.)))
            .child(body)
            .into_any_element()
    }

    fn ozma_menu_group(&self, entries: &[Entry<'_>], depth: usize, style: &MenuStyle, serial: &mut usize, cx: &mut Context<Self>) -> Div {
        let scope = style.scope;
        let grid = style.grid && depth == 0;
        // Keep all twelve fractional columns on one line by placing horizontal gutters inside the slots.
        let sections = style.native && !grid && entries.iter().any(|e| matches!(e.item, Item::Group(_)));
        let p = self.ozma_palette();
        let mut group = div()
            .flex()
            .flex_wrap()
            .items_start()
            .flex_none()
            .w_full()
            .when(grid, |el| el.gap(px(14.)))
            .when(sections, |el| el.gap_y(px(10.)))
            .when(style.editorial && depth > 0 && !sections, |el| el.p(px(5.)).gap_y(px(2.)));
        for (index, entry) in entries.iter().enumerate() {
            let id = *serial;
            *serial += 1;
            let item = match &entry.item {
                Item::Caption => div()
                    .id(("ozma-menu-caption", id))
                    .role(Role::Group)
                    .aria_label(entry.name.to_owned())
                    .w_full()
                    .min_w_0()
                    .px(px(7.))
                    .py(px(5.))
                    .text_size(px(if style.editorial { 13. } else { 16. }))
                    .text_color(p.muted)
                    .truncate()
                    .child(entry.name.to_owned())
                    .into_any_element(),
                Item::Group(items) => {
                    if depth == 1 && items.is_empty() {
                        continue;
                    }
                    if grid && entry.name.is_empty() {
                        group = group.child(self.ozma_menu_group(items, depth, style, serial, cx));
                        continue;
                    }
                    let named = !entry.name.is_empty();
                    let card = depth > 0 || items.iter().all(|child| !matches!(child.item, Item::Group(_)));
                    let accent = if style.native {
                        p.link
                    } else {
                        rgb([0x4b58c7, 0x00847f, 0xd58e1e, 0x9251c4][index % 4])
                    };
                    let mut section = div()
                        .debug_selector(move || format!("ozma-menu-group-{id}"))
                        .w_full()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .when(if style.editorial { named } else { card }, |el| {
                            el.border_1()
                                .border_color(p.border)
                                .rounded(px(if style.native {
                                    crate::workbench::islands::CARD_RADIUS
                                } else if style.editorial {
                                    14.
                                } else {
                                    8.
                                }))
                                .bg(p.surface)
                        })
                        .when(!style.editorial && card, |el| el.p(px(30.)));
                    if named {
                        let heading = div()
                            .id(("ozma-menu-title", id))
                            .role(Role::Heading)
                            .aria_level((depth + 2).min(6))
                            .aria_label(entry.name.to_owned())
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .when(style.editorial, |el| {
                                el.min_h(px(36.))
                                    .px(px(12.))
                                    .py(px(8.))
                                    .text_size(px(13.))
                                    .border_b_1()
                                    .border_color(p.border)
                                    .bg(if style.native { p.header } else { color_mix(accent, 0.10, p.surface) })
                                    .child(match entry.icon.filter(|_| style.native) {
                                        Some(icon) if !icon.is_ascii() => div().flex_none().child(icon.to_owned()),
                                        icon => match menu_icon(icon) {
                                            Some(name) => self.icon(name, 16., 15., accent),
                                            None => div().size(px(6.)).flex_none().rounded(px(2.)).bg(accent),
                                        },
                                    })
                            })
                            .when(!style.editorial, |el| el.text_size(px((26.0 - depth as f32 * 3.).max(16.))).mb(px(20.)))
                            .child(div().truncate().child(entry.name.to_owned()));
                        section = section.child(heading);
                    }
                    section.child(self.ozma_menu_group(items, depth + 1, style, serial, cx)).into_any_element()
                }
                Item::Link { raw, badge } => {
                    let muted = p.muted;
                    let target = (*raw).clone();
                    let mut button = div()
                        .id(("ozma-menu-link", id))
                        .role(Role::Link)
                        .aria_label(entry.name.to_owned())
                        .w_full()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .min_h(px(33.))
                        .rounded(px(6.))
                        .py(px(5.))
                        .px(px(7.))
                        .text_size(px(if style.editorial { 13. } else { 16. }))
                        .when(style.enabled && raw["disabled"] != true && raw["soft_disabled"] != true, |el| {
                            let link = el.tab_index(0)
                                .cursor_pointer()
                                .hover(|el| el.bg(p.hover))
                                .focus(|el| el.bg(p.selected));
                            self.ozma_link_control(link, scope, None, move |_| Some(target.clone()), cx)
                        });
                    button = if let Some(emoji) = entry.icon.filter(|v| !v.is_ascii()) {
                        button.child(div().w(px(20.)).text_center().child(emoji.to_owned()))
                    } else {
                        let name = menu_icon(entry.icon).unwrap_or(if style.editorial { "table" } else { "chevron-right" });
                        button.child(self.icon(name, 20., 15., muted))
                    };
                    button = button.child(div().flex_1().min_w_0().child(entry.name.to_owned()));
                    if let Some(badge) = badge {
                        let danger = Value::from("danger");
                        let chip = self.ozma_chip(badge.get("variant").filter(|v| v.is_string() || v.is_object()).unwrap_or(&danger), None);
                        let label = badge["value"].as_str().map(str::to_owned).unwrap_or_else(|| badge["value"].to_string());
                        button = button.child(
                            div()
                                .flex_none()
                                .min_w(px(19.))
                                .text_center()
                                .rounded(px(super::super::design::FIELD_RADIUS))
                                .px(px(6.))
                                .py(px(2.))
                                .type_size(super::super::design::CAPTION)
                                .when_some(chip.fill, |el, color| el.bg(color))
                                .map(|el| chip.text(el))
                                .child(label),
                        );
                    }
                    if style.editorial {
                        button = button.child(self.icon("chevron-right", 12., 12., muted));
                    }
                    button.into_any_element()
                }
            };
            group = group.child(
                div()
                    .debug_selector(move || format!("ozma-menu-entry-{id}"))
                    .min_w_0()
                    .when(grid, |el| el.flex_grow(1.).flex_basis(px(286.)).max_w_full())
                    .when(!grid, |el| el.w(relative(f32::from(entry.size) / 12.)))
                    .when(sections, |el| el.px(px(5.)))
                    .when(!grid && depth == 0 && !sections, |el| el.px(px(5.)).mt(px(10.)))
                    .child(item),
            );
        }
        group
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn denied_json_is_only_a_public_caption_and_never_a_menu_tree() {
        let model = Model::parse(&json!({
            "info":{"columns":[{"name":"menu","valueType":{"type":"json"}}],
                "domains":{"1":{"menu":{"field":{"access":{"select":false}}}}}},
            "result":{"attributes":{"type":"menu"},"rows":[
                {"domainId":1,"values":[{"value":{"name":"Private","content":[{"name":"Run","action":{"name":"run"}}]},"pun":"Public"}]},
                {"domainId":1,"values":[{"value":[{"name":"Private","ref":{"name":"hidden"}}]}]},
                {"values":[{"value":{"name":"Allowed","ref":{"name":"open"}}}]}
            ]}
        })).unwrap();
        let items = entries(&model).unwrap();
        assert_eq!(items.iter().map(|entry| entry.name).collect::<Vec<_>>(), ["Public", "Allowed"]);
        assert!(!matches!(items[0].item, Item::Link { .. }));
        assert!(matches!(items[1].item, Item::Link { .. }));
    }

    #[test]
    fn denied_link_caption_does_not_remove_a_readable_sibling_in_the_same_category() {
        let model = Model::parse(&json!({
            "info":{"columns":[{"name":"category","access":{"select":false}},{"name":"entry"}],
                "domains":{"1":{"entry":{"field":{"access":{"select":false}}}}}},
            "result":{"columnAttributes":[{},{"link":{"ref":{"name":"card"}}}],"rows":[
                {"domainId":1,"values":[{"value":"A","pun":"Reports"},{"value":"Private","pun":"Summary"}]},
                {"values":[{"value":"B","pun":"Reports"},{"value":"Available"}]}
            ]}
        })).unwrap();
        let groups = entries(&model).unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].name, "Reports");
        let Item::Group(items) = &groups[0].item else { panic!("missing category") };
        assert_eq!(items[0].name, "Summary");
        assert!(!matches!(items[0].item, Item::Link { .. }));
        assert!(matches!(items[1].item, Item::Link { .. }));
    }

    #[test]
    fn json_menu_keeps_nested_actions_badges_and_translations() {
        let source = json!({"name":{"strings":{"ru":"Продажи"}},"size":"6","content":[
            {"name":{"schema":"crm","message":"Orders"},"ref":{"schema":"crm","name":"orders"},"badge":{"value":0}},
            {"name":"Tools","content":[{"name":"Refresh","action":{"schema":"crm","name":"refresh"}}]},
            {"name":"Missing target"},null
        ]});
        let model = Model::parse(&json!({
            "userStrings":{"crm":{"Orders":"Заказы"}},
            "info":{"columns":[{"name":"menu","valueType":{"type":"json"}}]},
            "result":{"rows":[{"values":[{"value":source}]}]}
        })).unwrap();
        let root = entries(&model).unwrap().pop().unwrap();
        assert_eq!(root.name, "Продажи");
        assert_eq!(root.size, 6);
        let Item::Group(items) = root.item else { panic!("expected a category") };
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "Заказы");
        assert!(matches!(&items[0].item, Item::Link { raw, .. } if raw["name"]["message"] == "Orders" && raw["ref"]["name"] == "orders"));
        assert!(matches!(items[0].item, Item::Link {badge:Some(value),..} if value["value"]==0));
        assert!(matches!(&items[1].item, Item::Group(children) if children.len()==1));
        assert_eq!(menu_icon(Some("../invalid")), None);
    }

    #[test]
    fn two_column_menu_preserves_first_category_order_and_per_row_targets() {
        let source = json!({
            "info":{"columns":[{"name":"category"},{"name":"entry"}]},
            "result":{"rows":[
                {"values":[{"value":"B"},{"value":"One","attributes":{"icon":"calendar_today","link":{"schema":"crm","name":"one"}}}]},
                {"values":[{"value":"A"},{"value":"Two","attributes":{"link":{"schema":"crm","name":"two"}}}]},
                {"values":[{"value":"B"},{"value":"Three","attributes":{"link":{"schema":"crm","name":"three"}}}]}
            ]}
        });
        let model = Model::parse(&source).unwrap();
        let menu = entries(&model).unwrap();
        assert_eq!(menu.iter().map(|entry| entry.name).collect::<Vec<_>>(), vec!["B", "A"]);
        let Item::Group(children) = &menu[0].item else { panic!() };
        assert_eq!(children.len(), 2);
        assert_eq!(children[1].name, "Three");
        assert_eq!(menu_icon(children[0].icon), Some("calendar"));
    }
}
