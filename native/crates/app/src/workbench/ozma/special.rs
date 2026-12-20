//! OzmaCRM components/views/{Menu,MultiSelect,Timeline}.vue share the UserView's pending transaction.
mod menu;
mod timeline;

use super::{View, Workbench, model::Model, variant};
use gpui::{AnyElement, ClickEvent, Context, Role, div, prelude::*, px};
use serde_json::{Value, json};

pub(super) use timeline::{Timeline, timeline_defaults};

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

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_multiselect(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let Some(col) = reference_column(model) else {
            return div().p(px(12.)).child("Mark a reference column with select = true.").into_any_element();
        };
        let muted = self.color("descriptionForeground");
        let border = self.color("panel.border");
        let mut selected = div()
            .id("ozma-multiselect")
            .role(Role::List)
            .aria_label(model.columns[col].clone())
            .flex()
            .flex_wrap()
            .items_center()
            .w_full()
            .p(px(5.))
            .gap(px(4.))
            .bg(self.color("input.background"))
            .border_1()
            .border_color(self.theme.color("input.border").unwrap_or(border))
            .rounded(px(6.));
        for (row, cells) in model.rows.iter().enumerate() {
            if model.deleted(row) {
                continue;
            }
            let name = &cells[col].display;
            let (background, foreground) = variant(model.attr(row, col, "option_variant"));
            let mut chip = div()
                .id(("ozma-chip", row))
                .role(Role::ListItem)
                .flex()
                .items_center()
                .max_w_full()
                .gap(px(4.))
                .h(px(27.))
                .px(px(8.))
                .rounded(px(8.))
                .bg(background.unwrap_or_else(|| self.color("list.inactiveSelectionBackground")))
                .border_1()
                .border_color(if cells[col].dirty || model.is_new(row) { self.color("focusBorder") } else { border })
                .when_some(foreground, |el, color| el.text_color(color))
                .child(div().min_w_0().truncate().child(name.clone()));
            if view.idle()
                && let Some(link) = reference_link(model.attr(row, col, "row_link"), model.value(row, col))
            {
                chip = chip.child(
                    self.icon("link-external", 16., 13., foreground.unwrap_or(muted))
                        .id(("ozma-reference-link", row))
                        .role(Role::Link)
                        .aria_label(format!("Open {name}"))
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|el| el.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_link(link.clone(), None, window, cx))),
                );
            }
            if view.idle() && model.can_delete(row) {
                chip = chip.child(
                    self.icon("close", 16., 14., foreground.unwrap_or(muted))
                        .id(("ozma-remove-reference", row))
                        .role(Role::Button)
                        .aria_label(format!("Remove {name}"))
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|el| el.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_delete(row, window, cx))),
                );
            }
            selected = selected.child(chip);
        }
        if view.idle() && model.can_insert() {
            selected = selected.child(
                div()
                    .id("ozma-add-reference")
                    .role(Role::Button)
                    .aria_label(format!("Add {}", model.columns[col]))
                    .tab_index(0)
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .flex_grow(1.)
                    .justify_between()
                    .gap(px(8.))
                    .h(px(27.))
                    .px(px(6.))
                    .text_color(muted)
                    .child("Select…")
                    .child(self.icon("chevron-down", 16., 14., muted))
                    .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(col, window, cx))),
            );
        }
        div().id("ozma-selected-values").p(px(4.)).min_h_0().overflow_y_scroll().child(selected).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_links_default_to_the_selected_value_without_overriding_explicit_args() {
        let raw = json!({"ref":{"schema":"crm","name":"customer"}, "args":{"mode":"edit"}});
        let link = reference_link(&raw, &json!(7)).unwrap();
        assert_eq!(link["args"], json!({"mode":"edit","id":7}));
        assert_eq!(reference_link(&link, &json!(8)), Some(link));
        assert_eq!(reference_link(&Value::Null, &json!(7)), None);
    }
}
