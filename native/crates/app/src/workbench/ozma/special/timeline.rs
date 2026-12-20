//! OzmaCRM views/Timeline.vue, views/timeline/Phenom.vue and Avatar.vue.
use super::{Model, View, Workbench};
use crate::workbench::hover::{HoverContent, HoverOptions};
use chrono::{DateTime, Datelike, Local, NaiveDateTime, TimeZone};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, ListAlignment, ListState, Role, div, hsla, list, prelude::*, px, white};
use serde_json::Value;
use std::cell::RefCell;

#[derive(Clone, Copy)]
struct Columns {
    datetime: usize,
    username: Option<usize>,
    kind: Option<usize>,
    message: Option<usize>,
}

impl Columns {
    fn find(model: &Model) -> Result<Self, &'static str> {
        let index = |name: &str| model.column_attrs.iter().position(|attrs| attrs[name] == true);
        let datetime = index("timeline_datetime").ok_or("Mark the timestamp column with timeline_datetime = true.")?;
        if !matches!(model.column_info[datetime]["valueType"]["type"].as_str(), Some("datetime" | "localdatetime")) {
            return Err("The timeline_datetime column must have type datetime or localdatetime.");
        }
        Ok(Self {
            datetime,
            username: index("timeline_username"),
            kind: index("timeline_type"),
            message: index("timeline_message"),
        })
    }

    fn visible(self, model: &Model, row: usize, col: usize) -> bool {
        model
            .attr(row, col, "visible")
            .as_bool()
            .unwrap_or(col != self.datetime && self.username != Some(col) && self.kind != Some(col))
    }
}

pub(in crate::workbench::ozma) fn timeline_defaults(model: &Model, username: Option<&str>) -> Vec<(usize, Value)> {
    let Ok(cols) = Columns::find(model) else { return Vec::new() };
    let mut fields = Vec::new();
    let mut set = |col: usize, value: String| {
        let column = &model.column_info[col];
        if column["mainField"].is_object() && column["mainField"]["field"]["access"]["insert"] != false {
            fields.push((col, Value::String(value)));
        }
    };
    let now = Local::now();
    set(
        cols.datetime,
        if model.column_info[cols.datetime]["valueType"]["type"] == "localdatetime" {
            now.naive_local().format("%Y-%m-%dT%H:%M:%S%.3f").to_string()
        } else {
            now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        },
    );
    if let Some(col) = cols.kind {
        set(col, "message".into());
    }
    if let Some(col) = cols.username
        && (username.is_some() || model.column_info[col]["mainField"]["field"].get("defaultValue").is_none())
    {
        set(col, username.unwrap_or("<noname>").into());
    }
    fields
}

fn datetime(text: &str) -> Option<DateTime<Local>> {
    if let Ok(date) = DateTime::parse_from_rfc3339(text) {
        return Some(date.with_timezone(&Local));
    }
    let local = NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f").ok()?;
    Local.from_local_datetime(&local).earliest()
}

fn ordered_rows(model: &Model, cols: Columns) -> Vec<(usize, DateTime<Local>)> {
    let mut rows: Vec<_> = (0..model.rows.len())
        .filter(|&row| !model.deleted(row))
        .filter_map(|row| Some((row, datetime(model.value(row, cols.datetime).as_str()?)?)))
        .collect();
    rows.sort_by_key(|(_, date)| std::cmp::Reverse(*date));
    rows
}

struct Events {
    revision: u64,
    columns: Columns,
    order: Vec<(usize, DateTime<Local>)>,
}

pub(in crate::workbench::ozma) struct Timeline {
    events: RefCell<Option<Events>>,
    list: ListState,
}

impl Default for Timeline {
    fn default() -> Self {
        Self {
            events: RefCell::new(None),
            list: ListState::new(0, ListAlignment::Top, px(160.)),
        }
    }
}

impl Timeline {
    fn prepare(&self, model: &Model, revision: u64) -> Result<Columns, &'static str> {
        if let Some(events) = self.events.borrow().as_ref().filter(|e| e.revision == revision) {
            return Ok(events.columns);
        }
        let columns = Columns::find(model)?;
        let order = ordered_rows(model, columns);
        if self.list.item_count() != order.len() {
            self.list.reset(order.len());
        } else {
            self.list.remeasure();
        }
        self.events.replace(Some(Events { revision, columns, order }));
        Ok(columns)
    }
}

fn avatar(name: &str) -> Div {
    // Match JavaScript's UTF-16 units and signed 32-bit shift in Avatar.vue.
    let hash = name
        .encode_utf16()
        .fold(0_i32, |h, u| h.wrapping_shl(8u32.wrapping_sub(h as u32)).wrapping_add(i32::from(u)));
    let initials = name.split(' ').take(2).filter_map(|word| word.chars().next()).collect::<String>().to_uppercase();
    div()
        .flex()
        .items_center()
        .justify_center()
        .size(px(30.))
        .rounded(px(4.))
        .bg(hsla(hash.rem_euclid(360) as f32 / 360., 0.6, 0.6, 1.))
        .text_size(px(15.))
        .font_weight(FontWeight::BOLD)
        .text_color(white())
        .child(initials)
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_timeline(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let mut body = div().flex().flex_col().min_w_0().min_h_0().flex_1().p(px(16.));
        let cols = match view.timeline.prepare(model, view.revision) {
            Ok(cols) => cols,
            Err(message) => return body.child(message).into_any_element(),
        };
        if let Some(col) = cols.message
            && view.idle()
            && model.can_insert()
            && model.column_info[col]["mainField"].is_object()
        {
            body = body.child(
                div()
                    .id("ozma-compose")
                    .role(Role::Button)
                    .aria_label("Write a Comment")
                    .tab_index(0)
                    .cursor_pointer()
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_between()
                    .mb(px(16.))
                    .h(px(48.))
                    .px(px(12.))
                    .rounded(px(8.))
                    .border_1()
                    .bg(self.color("input.background"))
                    .border_color(self.color("panel.border"))
                    .hover(|el| el.border_color(self.color("focusBorder")))
                    .child(div().text_color(self.color("descriptionForeground")).child("Write a Comment…"))
                    .child(self.icon("comment-add", 20., 16., self.color("textLink.foreground")))
                    .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(col, window, cx))),
            );
        }
        if view.timeline.list.item_count() == 0 {
            return body.child(div().text_color(self.color("descriptionForeground")).child("No Events")).into_any_element();
        }
        let events = list(view.timeline.list.clone(), cx.processor(|wb: &mut Workbench, index: usize, _, cx| wb.ozma_event(index, cx))).size_full();
        body.child(
            div()
                .id("ozma-events")
                .role(Role::List)
                .aria_label("Timeline")
                .flex_1()
                .min_h_0()
                .px(px(8.))
                .py(px(4.))
                .child(events),
        )
        .into_any_element()
    }

    fn ozma_event(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = &self.ozma else { return div().into_any_element() };
        let Some(model) = &view.model else { return div().into_any_element() };
        let cache = view.timeline.events.borrow();
        let Some(events) = cache.as_ref().filter(|events| events.revision == view.revision) else {
            return div().into_any_element();
        };
        let Some(&(row, date)) = events.order.get(index) else { return div().into_any_element() };
        let cols = events.columns;
        let event = cols.kind.is_some_and(|col| model.value(row, col) == "event");
        let username = cols
            .username
            .filter(|&col| !model.value(row, col).is_null())
            .map(|col| model.rows[row][col].display.as_str())
            .filter(|s| !s.is_empty());
        let now = Local::now();
        let label = if date.date_naive() == now.date_naive() {
            crate::timeline::from_now_ago(date.timestamp_millis(), now.timestamp_millis())
        } else if exthost::language_packs::nls().language == "en" {
            let suffix = match (date.day() % 100, date.day() % 10) {
                (11..=13, _) => "th",
                (_, 1) => "st",
                (_, 2) => "nd",
                (_, 3) => "rd",
                _ => "th",
            };
            let format = if date.year() == now.year() { "%b at %I:%M %p" } else { "%b %y at %I:%M %p" };
            format!("{}{suffix} {}", date.day(), date.format(format))
        } else {
            crate::local_history::format_date(date.timestamp_millis())
        };
        let timestamp = div()
            .relative()
            .flex_none()
            .text_size(px(12.8))
            .text_color(self.color("descriptionForeground"))
            .child(label)
            .child(self.hover_target(
                ("ozma-time", row),
                HoverContent::Text(crate::local_history::format_date(date.timestamp_millis())),
                HoverOptions::mouse(),
            ));
        let mut heading = div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(6.))
            .when_some(username, |el, text| el.child(div().font_weight(FontWeight::BOLD).child(text.to_owned())));
        let mut content = div().min_w_0().flex().when(event, |el| el.flex_wrap().gap(px(4.))).when(!event, |el| {
            el.flex_col()
                .mt(px(4.))
                .p(px(4.))
                .px(px(8.))
                .border_1()
                .border_color(self.color("panel.border"))
                .rounded(px(4.))
                .bg(self.color("editor.background"))
        });
        for (col, cell) in model.rows[row].iter().enumerate() {
            if !cols.visible(model, row, col) {
                continue;
            }
            let text = div().min_w_0().child(cell.display.clone());
            content = if cell.editable && view.idle() {
                content.child(
                    text.id(("ozma-event-cell", row * model.columns.len() + col))
                        .role(Role::Button)
                        .aria_label(format!("Edit {}", model.columns[col]))
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|el| el.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| wb.ozma_edit(row, col, window, cx))),
                )
            } else {
                content.child(text)
            };
        }
        let mut item = div().flex_1().min_w_0().flex().flex_col();
        if event {
            heading = heading.child(content);
            item = item.child(heading).child(timestamp);
        } else {
            item = item.child(heading.child(timestamp)).child(content);
        }
        div()
            .id(("ozma-event", row))
            .role(Role::ListItem)
            .flex()
            .items_start()
            .w_full()
            .min_h(px(56.))
            .pb(px(8.))
            .child(div().w(px(40.)).flex_none().children(username.map(avatar)))
            .child(item)
            .child(self.ozma_row_tools(row, cx))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn comment_prefills_skip_computed_and_noninsertable_metadata() {
        let model = Model::parse(&json!({
            "info":{"columns":[
                {"name":"body","mainField":{"name":"body"}},
                {"name":"created","valueType":{"type":"localdatetime"},"mainField":{"name":"created"}},
                {"name":"author"},
                {"name":"kind","mainField":{"name":"kind","field":{"access":{"insert":false}}}}
            ]},
            "result":{"columnAttributes":[{"timeline_message":true},{"timeline_datetime":true},{"timeline_username":true},{"timeline_type":true}],"rows":[]}
        }))
        .unwrap();
        let defaults = timeline_defaults(&model, Some("Operator"));
        assert_eq!(defaults.len(), 1);
        assert_eq!(defaults[0].0, 1);
        assert!(datetime(defaults[0].1.as_str().unwrap()).is_some());
    }

    #[test]
    fn timeline_uses_datetime_order_and_hidden_metadata_while_preserving_row_identity() {
        let source = json!({
            "info":{"columns":[{"name":"body"},{"name":"created","valueType":{"type":"datetime"}},{"name":"author"}]},
            "result":{"columnAttributes":[{"timeline_message":true},{"timeline_datetime":true},{"timeline_username":true}],"rows":[
                {"values":[{"value":"Before"},{"value":"2025-01-01T11:00:00+02:00"},{"value":"A"}]},
                {"values":[{"value":"After"},{"value":"2025-01-01T10:00:00Z"},{"value":"B","attributes":{"visible":true}}]},
                {"values":[{"value":"No timestamp"},{"value":null},{"value":"C"}]}
            ]}
        });
        let model = Model::parse(&source).unwrap();
        let cols = Columns::find(&model).unwrap();
        assert_eq!(cols.message, Some(0));
        assert_eq!(ordered_rows(&model, cols).iter().map(|(row, _)| *row).collect::<Vec<_>>(), vec![1, 0]);
        assert!(!cols.visible(&model, 0, 2));
        assert!(cols.visible(&model, 1, 2));
    }
}
