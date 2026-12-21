//! OzmaCRM views/Timeline.vue, views/timeline/Phenom.vue and Avatar.vue.
use super::{Model, View, Workbench};
use crate::workbench::hover::{HoverContent, HoverOptions};
use chrono::{DateTime, Datelike, Local, NaiveDateTime, TimeZone};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, ListAlignment, ListState, Role, Window, div, hsla, list, prelude::*, px, white};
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

pub(in crate::workbench::ozma) fn needs_author(model: &Model) -> bool {
    model.attrs["type"] == "timeline"
        && Columns::find(model).is_ok_and(|cols| {
            cols.message.is_some_and(|col| model.field_cell(None, col).is_some_and(|cell| cell.editable))
                && cols
                    .username
                    .is_some_and(|col| !model.has_default(col) && model.field_cell(None, col).is_some_and(|cell| cell.editable && cell.kind["type"] == "string"))
        })
}

pub(in crate::workbench::ozma) fn timeline_defaults(model: &Model, username: Option<&str>) -> Vec<(usize, Value)> {
    let Ok(cols) = Columns::find(model) else { return Vec::new() };
    let mut fields = Vec::new();
    let mut set = |col: usize, value: String| {
        if !model.has_default(col) && model.field_cell(None, col).is_some_and(|cell| cell.editable) {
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
        && let Some(username) = username
    {
        set(col, username.into());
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

pub(in crate::workbench::ozma) struct Events {
    columns: Columns,
    order: Vec<(usize, DateTime<Local>)>,
}

impl Events {
    pub(in crate::workbench::ozma) fn build(model: &Model) -> Result<Self, &'static str> {
        let columns = Columns::find(model)?;
        Ok(Self { columns, order: ordered_rows(model, columns) })
    }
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
    pub(in crate::workbench::ozma) fn label_rows(&self) -> Vec<usize> {
        let events = self.events.borrow();
        let Some(events) = events.as_ref() else { return Vec::new() };
        events.order.iter().skip(self.list.logical_scroll_top().item_ix).take(32).map(|&(row, _)| row).collect()
    }

    pub(in crate::workbench::ozma) fn remeasure_labels(&self, model: &Model, rows: &std::collections::BTreeSet<usize>) {
        let events = self.events.borrow();
        let Some(events) = events.as_ref() else { return };
        // ordered_rows sorts by descending timestamp, then by source row. Labels
        // cannot change the timestamp, so no sort or full remeasurement is needed.
        for &row in rows {
            let Some(date) = model.value(row, events.columns.datetime).as_str().and_then(datetime) else { continue };
            if let Ok(i) = events.order.binary_search_by(|(other, time)| date.cmp(time).then(other.cmp(&row))) {
                self.list.remeasure_items(i..i + 1);
            }
        }
    }

    pub(in crate::workbench::ozma) fn invalidate(&mut self) {
        *self.events.get_mut() = None;
    }

    pub(in crate::workbench::ozma) fn install(&self, events: Events) {
        if self.list.item_count() != events.order.len() {
            self.list.reset(events.order.len());
        } else {
            self.list.remeasure();
        }
        self.events.replace(Some(events));
    }

    fn prepare(&self, model: &Model) -> Result<Columns, &'static str> {
        if let Some(events) = self.events.borrow().as_ref() {
            return Ok(events.columns);
        }
        let events = Events::build(model)?;
        let columns = events.columns;
        self.install(events);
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
    pub(in crate::workbench::ozma) fn ozma_timeline(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut body = div()
            .bg(p.surface)
            .text_size(px(16.))
            .line_height(px(24.))
            .flex()
            .flex_col()
            .min_w_0()
            .min_h_0()
            .flex_1()
            .p(px(16.));
        let scope = model.scope;
        let cols = match view.grid_at(scope).timeline.prepare(model) {
            Ok(cols) => cols,
            Err(message) => return body.child(message).into_any_element(),
        };
        if view.composing_in(scope) {
            body = body.child(
                div()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .mb(px(16.))
                    .gap(px(6.))
                    .child(self.ozma_input_field(view, window, cx))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.))
                            .child(self.ozma_button("ozma-comment-cancel", "Cancel", false, cx, |wb, w, cx| wb.ozma_finish_input(None, w, cx)))
                            .child(self.ozma_button(
                                "ozma-send",
                                if scope != 0 || view.models().any(Model::dirty) { "Add to Changes" } else { "Send" },
                                true,
                                cx,
                                |wb, w, cx| wb.ozma_send_comment(w, cx),
                            )),
                    ),
            );
        } else if let Some(col) = cols.message {
            let writable = view.can_edit_at(scope) && model.can_insert() && model.field_cell(None, col).is_some_and(|cell| cell.editable);
            let enabled = writable && view.idle();
            let id = model.ui_id(if enabled { "ozma-compose" } else if writable { "ozma-compose-busy" } else { "ozma-compose-readonly" });
            let label = if writable { "Write a Comment" } else { "Comments Are Read-Only" };
            body = body.child(
                div()
                    .id(id.clone())
                    .debug_selector(move || id.clone())
                    .role(if enabled { Role::Button } else { Role::Group })
                    .aria_label(label)
                    .aria_disabled(!enabled)
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .mb(px(16.))
                    .h(px(if writable { 48. } else { 36. }))
                    .px(px(12.))
                    .rounded(px(8.))
                    .border_1()
                    .bg(crate::theme::color_mix(p.control, 0.16, p.page))
                    .border_color(p.border)
                    .text_color(p.muted)
                    .when(!writable, |el| el.text_size(px(13.)).child(self.icon("lock", 16., 14., p.muted)))
                    .child(div().flex_1().min_w_0().truncate().child(if writable { "Write a Comment…" } else { label }))
                    .when(enabled, |el| {
                        el.tab_index(0)
                            .cursor_pointer()
                            .hover(|el| el.border_color(p.focus))
                            .focus_visible(move |el| el.border_color(p.focus))
                            .child(div().font_weight(FontWeight::BOLD).child("Send"))
                            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(scope, col, window, cx)))
                    }),
            );
        }
        if view.grid_at(scope).timeline.list.item_count() == 0 {
            return body.child(div().text_color(self.color("descriptionForeground")).child("No Events")).into_any_element();
        }
        let events = list(
            view.grid_at(scope).timeline.list.clone(),
            self.ozma_processor(cx, move |wb: &mut Workbench, index: usize, _, cx| wb.ozma_event(scope, index, cx)),
        )
        .size_full();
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

    fn ozma_event(&self, scope: usize, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref() else { return div().into_any_element() };
        let Some(model) = view.model_at(scope) else { return div().into_any_element() };
        let p = self.ozma_palette();
        let cache = view.grid_at(scope).timeline.events.borrow();
        let Some(events) = cache.as_ref() else {
            return div().into_any_element();
        };
        let Some(&(row, date)) = events.order.get(index) else { return div().into_any_element() };
        let cols = events.columns;
        let event = cols.kind.is_some_and(|col| model.value(row, col) == "event");
        let username = cols
            .username
            .filter(|&col| !model.value(row, col).is_null())
            .map(|col| model.rows[row][col].card_text())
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
                .border_color(p.border)
                .rounded(px(4.))
                .bg(p.surface)
        });
        for (col, cell) in model.rows[row].iter().enumerate() {
            if !cols.visible(model, row, col) {
                continue;
            }
            let text = div().min_w_0().child(cell.card_text().to_owned());
            content = if cell.editable && view.idle() {
                content.child(
                    text.id(("ozma-event-cell", row * model.columns.len() + col))
                        .role(Role::Button)
                        .aria_label(format!("Edit {}", model.columns[col]))
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|el| el.bg(self.color("toolbar.hoverBackground")))
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_edit_at(scope, row, col, window, cx))),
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
            .child(self.ozma_row_tools_at(scope, row, cx))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn comment_prefills_skip_computed_and_noninsertable_metadata() {
        let mut page = crate::workbench::ozma::model::records::tests::writable();
        page["info"]["columns"][0]["valueType"] = json!({"type":"localdatetime"});
        page["permissions"]["crm.deals"]["columnFields"]["stage"]["access"]["insert"] = false.into();
        page["result"]["columnAttributes"] = json!([{"timeline_datetime":true},{"timeline_type":true},{"timeline_username":true}]);
        let model = Model::parse(&page).unwrap();
        let defaults = timeline_defaults(&model, Some("Operator"));
        assert_eq!(defaults.len(), 1);
        assert_eq!(defaults[0].0, 0);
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
