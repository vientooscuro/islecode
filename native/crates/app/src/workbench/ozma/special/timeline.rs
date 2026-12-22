//! OzmaCRM views/Timeline.vue, views/timeline/Phenom.vue and Avatar.vue.
use super::super::design::{CARD_RADIUS, EDGE, HAIR, LOOSE, SMALL, TIGHT};
use super::{Model, View, Workbench};
use crate::theme::{color_mix, contrast_ratio, is_lighter};
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::ozma::realtime::Patch;
use chrono::{DateTime, Datelike, Local, NaiveDateTime, TimeZone};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, ListAlignment, ListState, Rgba, Role, Window, div, hsla, list, prelude::*, px, rgb};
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

    fn is_event(self, model: &Model, row: usize) -> bool {
        self.kind.is_some_and(|col| model.rows[row][col].select_allowed && model.value(row, col) == "event")
    }

    fn author(self, model: &Model, row: usize) -> Option<&str> {
        let col = self.username?;
        let cell = &model.rows[row][col];
        if !cell.select_allowed {
            return cell.current_pun();
        }
        (!model.value(row, col).is_null() && !cell.card_text().is_empty()).then(|| cell.card_text())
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

// A restricted timestamp reveals neither its value nor its absence. Keep the
// readable event after dated entries in wire order, including on live replacements.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum EventTime {
    Restricted,
    Known(DateTime<Local>),
}

fn event_date(model: &Model, cols: Columns, row: usize) -> Option<EventTime> {
    if model.deleted(row) {
        return None;
    }
    if !model.rows[row][cols.datetime].select_allowed {
        return Some(EventTime::Restricted);
    }
    datetime(model.value(row, cols.datetime).as_str()?).map(EventTime::Known)
}

fn event_key(&(row, date): &(usize, EventTime)) -> (std::cmp::Reverse<EventTime>, usize) {
    (std::cmp::Reverse(date), row)
}

fn ordered_rows(model: &Model, cols: Columns) -> Vec<(usize, EventTime)> {
    let mut rows: Vec<_> = (0..model.rows.len())
        .filter_map(|row| Some((row, event_date(model, cols, row)?)))
        .collect();
    rows.sort_unstable_by_key(event_key);
    rows
}

pub(in crate::workbench::ozma) struct Events {
    columns: Columns,
    order: Vec<(usize, EventTime)>,
}

impl Events {
    fn position(&self, row: usize, date: EventTime) -> Result<usize, usize> {
        self.order.binary_search_by_key(&event_key(&(row, date)), event_key)
    }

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

const MIN_EVENT_HEIGHT: f32 = 48.;

impl Timeline {
    // A push contains just the supplied rows. Their indices are local to
    // that payload. Sorting it as a new page discards unchanged events.
    pub(in crate::workbench::ozma) fn patched(
        &self, old: &Model, page: &Model, delta: &Patch, supplied: Option<Events>,
    ) -> Option<Self> {
        let mut events = self.events.take()?;
        let list = self.list.clone();
        let top = list.logical_scroll_top();
        let anchor = events.order.get(top.item_ix).copied();
        let cols = events.columns;
        if delta.replacements && delta.indices.len() <= 32 {
            for (index, &row) in delta.indices.iter().enumerate() {
                let before = event_date(old, cols, row);
                let after = event_date(page, cols, index);
                if let Some(date) = before {
                    let pos = events.position(row, date).ok()?;
                    if after == before {
                        list.remeasure_items(pos..pos + 1);
                        continue;
                    }
                    events.order.remove(pos);
                    list.splice(pos..pos + 1, 0);
                }
                if let Some(date) = after {
                    let pos = events.position(row, date).unwrap_or_else(|pos| pos);
                    events.order.insert(pos, (row, date));
                    list.splice(pos..pos, 1);
                }
            }
        } else {
            // Moves remap existing dates without parsing their text again. Equal
            // instants use the new source order, including anonymous rows.
            events.order.retain_mut(|(row, _)| {
                let Some(to) = delta.reverse[*row] else { return false };
                *row = to;
                true
            });
            let supplied = supplied.unwrap_or_else(|| Events { columns: cols, order: ordered_rows(page, cols) });
            events.order.extend(supplied.order.into_iter().map(|(i, date)| (delta.indices[i], date)));
            events.order.sort_unstable_by_key(event_key);
            list.reset(events.order.len());
        }
        let mut restored = top;
        if top != Default::default()
            && let Some((row, time)) = anchor
            && let Some(to) = delta.reverse[row].or_else(|| {
                // A replacement has no reverse edge. When several changes
                // move it, only a unique row identity can disambiguate ties.
                if delta.replacements && delta.indices.len() == 1 {
                    return Some(row);
                }
                if delta.indices.is_empty() {
                    return None;
                }
                let remap = page.restored_rows(old, &std::collections::BTreeSet::from([row]));
                Some(delta.indices[*remap.get(&row)?])
            })
            && let Ok(pos) = events.position(to, time)
        {
            restored.item_ix = pos;
        }
        list.scroll_to(restored);
        Some(Self { events: RefCell::new(Some(events)), list })
    }

    pub(in crate::workbench::ozma) fn label_rows(&self) -> Vec<usize> {
        let events = self.events.borrow();
        let Some(events) = events.as_ref() else { return Vec::new() };
        let top = self.list.logical_scroll_top();
        let height = f32::from(self.list.viewport_bounds().size.height);
        let count = if height > 0. {
            // A partially visible multiline event can add at most one row to the estimate.
            let clipped = f32::from(top.offset_in_item).clamp(0., MIN_EVENT_HEIGHT);
            ((height + clipped) / MIN_EVENT_HEIGHT).ceil() as usize
        } else {
            96
        };
        events.order.iter().skip(top.item_ix).take(count).map(|&(row, _)| row).collect()
    }

    pub(in crate::workbench::ozma) fn remeasure_labels(&self, model: &Model, rows: &std::collections::BTreeSet<usize>) {
        let events = self.events.borrow();
        let Some(events) = events.as_ref() else { return };
        // ordered_rows sorts by descending timestamp, then by source row. Labels
        // cannot change the timestamp, so no sort or full remeasurement is needed.
        for &row in rows {
            let Some(date) = event_date(model, events.columns, row) else { continue };
            if let Ok(i) = events.position(row, date) {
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

fn avatar(name: &str, surface: Option<Rgba>) -> Div {
    // Match JavaScript's UTF-16 units and signed 32-bit shift in Avatar.vue.
    let hash = name
        .encode_utf16()
        .fold(0_i32, |h, u| h.wrapping_shl(8u32.wrapping_sub(h as u32)).wrapping_add(i32::from(u)));
    let initials = name.split(' ').take(2).filter_map(|word| word.chars().next()).collect::<String>().to_uppercase();
    let hue = hash.rem_euclid(360) as f32 / 360.;
    let (bg, ink) = if let Some(surface) = surface {
        let light = is_lighter(surface);
        let tint = hsla(hue, 0.68, 0.52, 1.).into();
        let bg = color_mix(tint, if light { 0.17 } else { 0.26 }, surface);
        (bg, hsla(hue, 0.63, if light { 0.27 } else { 0.78 }, 1.).into())
    } else {
        (hsla(hue, 0.6, 0.6, 1.).into(), rgb(0xffffff))
    };
    let fg = if contrast_ratio(ink, bg) >= 4.5 {
        ink
    } else if contrast_ratio(rgb(0xffffff), bg) >= 4.5 {
        rgb(0xffffff)
    } else {
        rgb(0x000000)
    };
    div()
        .flex()
        .items_center()
        .justify_center()
        .size(px(if surface.is_some() { 28. } else { 30. }))
        .rounded(px(if surface.is_some() { 8. } else { 4. }))
        .bg(bg)
        .text_size(px(if surface.is_some() { 13. } else { 15. }))
        .font_weight(FontWeight::BOLD)
        .text_color(fg)
        .child(initials)
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_timeline(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let native = view.design.native();
        let scope = model.scope;
        let mut body = div()
            .bg(p.surface)
            .text_size(px(if native { 13. } else { 16. }))
            .line_height(px(if native { 19. } else { 24. }))
            .when(native && scope == 0, |el| {
                el.rounded(px(CARD_RADIUS)).border_1().border_color(p.card_border)
            })
            .flex()
            .flex_col()
            .min_w_0()
            .min_h_0()
            .flex_1()
            .p(px(if !native {
                16.
            } else if scope == 0 {
                EDGE
            } else {
                SMALL
            }));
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
                    .mb(px(if native { SMALL } else { LOOSE }))
                    .gap(px(SMALL))
                    .child(self.ozma_input_field(view, window, cx))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(SMALL))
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
                    .gap(px(SMALL))
                    .mb(px(if native { SMALL } else { LOOSE }))
                    .when(native, |el| el.h(px(if writable { 36. } else { 20. })))
                    .when(!native, |el| el.h(px(if writable { 48. } else { 36. })))
                    .when(writable || !native, |el| {
                        el.px(px(if native { EDGE } else { 12. }))
                            .rounded(px(if native { 6. } else { 8. }))
                            .border_1()
                            .bg(if native { self.field_fill(false) } else { color_mix(p.control, 0.16, p.page) })
                            .border_color(if native { self.field_border(false, None, p.control) } else { p.border })
                    })
                    .text_color(p.muted)
                    .when(!writable, |el| el.text_size(px(if native { 12. } else { 13. })).child(self.icon("lock", 16., 14., p.muted)))
                    .child(div().flex_1().min_w_0().truncate().child(if writable { "Write a Comment…" } else { label }))
                    .when(enabled, |el| {
                        el.tab_index(0)
                            .cursor_pointer()
                            .hover(|el| el.border_color(p.focus))
                            .focus_visible(move |el| el.border_color(p.focus))
                            .child(div().font_weight(if native { FontWeight::SEMIBOLD } else { FontWeight::BOLD }).child("Send"))
                            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_add_field(scope, col, window, cx)))
                    }),
            );
        }
        if view.grid_at(scope).timeline.list.item_count() == 0 {
            return body.child(self.ozma_empty(view, false)).into_any_element();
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
                .when(!native, |el| el.px(px(8.)).py(px(4.)))
                .child(events),
        )
        .into_any_element()
    }

    fn ozma_event_time(&self, model: &Model, row: usize, col: usize, date: EventTime, native: Option<Rgba>) -> Div {
        let timestamp = div()
            .relative()
            .flex_none()
            .max_w_full()
            .text_size(px(if native.is_some() { 12. } else { 12.8 }))
            .text_color(native.unwrap_or_else(|| self.color("descriptionForeground")));
        let EventTime::Known(date) = date else {
            return timestamp.children(model.rows[row][col].current_pun().map(str::to_owned));
        };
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
            let format = if date.year() == now.year() { "%b at" } else { "%b %y at" };
            let time = if super::super::model::Region::of(model.locale()).half_day { "%-I:%M %p" } else { "%H:%M" };
            format!("{}{suffix} {} {}", date.day(), date.format(format), date.format(time))
        } else {
            crate::local_history::format_date(date.timestamp_millis())
        };
        timestamp
            .child(label)
            .child(self.hover_target(
                ("ozma-time", row),
                HoverContent::Text(crate::local_history::format_date(date.timestamp_millis())),
                HoverOptions::mouse(),
            ))
    }

    fn ozma_event(&self, scope: usize, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.ozma.as_ref() else { return div().into_any_element() };
        let Some(model) = view.model_at(scope) else { return div().into_any_element() };
        let p = self.ozma_palette();
        let native = view.design.native();
        let cache = view.grid_at(scope).timeline.events.borrow();
        let Some(events) = cache.as_ref() else {
            return div().into_any_element();
        };
        let Some(&(row, date)) = events.order.get(index) else { return div().into_any_element() };
        let cols = events.columns;
        let event = cols.is_event(model, row);
        let username = cols.author(model, row);
        let timestamp = self.ozma_event_time(model, row, cols.datetime, date, native.then_some(p.muted));
        let mut heading = div()
            .flex()
            .items_center()
            .flex_wrap()
            .min_w_0()
            .gap(px(SMALL))
            .when(native, |el| el.gap_y(px(1.)))
            .when_some(username, |el, text| {
                el.child(
                    div()
                        .min_w_0()
                        .max_w_full()
                        .font_weight(if native { FontWeight::SEMIBOLD } else { FontWeight::BOLD })
                        .child(text.to_owned()),
                )
            });
        let mut content = div()
            .min_w_0()
            .max_w_full()
            .flex()
            .when(event, |el| el.flex_wrap().gap(px(TIGHT)))
            .when(!event, |el| el.flex_col().mt(px(if native { HAIR } else { TIGHT })))
            .when(!event && !native, |el| {
                el.py(px(TIGHT)).px(px(SMALL)).border_1().border_color(p.border).rounded(px(4.)).bg(p.surface)
            });
        for (col, cell) in model.rows[row].iter().enumerate() {
            if !cols.visible(model, row, col) {
                continue;
            }
            let text = div()
                .debug_selector(move || format!("ozma-event-cell-{scope}-{row}-{col}"))
                .min_w_0()
                .max_w_full()
                .whitespace_normal()
                .child(cell.card_text().to_owned());
            content = if cell.select_allowed && cell.editable && view.idle() && view.can_edit_at(scope) {
                content.child(
                    text.id(("ozma-event-cell", row * model.columns.len() + col))
                        .role(Role::Button)
                        .aria_label(format!("Edit {}", model.columns[col]))
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|el| el.bg(p.hover))
                        .focus_visible(move |el| el.bg(p.selected))
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| wb.ozma_edit_at(scope, row, col, window, cx))),
                )
            } else {
                content.child(text)
            };
        }
        let tools = self.ozma_row_tools_at(scope, row, cx);
        let item = div().flex_1().min_w_0().flex().flex_col();
        let row = div()
            .id(("ozma-event", row))
            .group("ozma-row")
            .debug_selector(move || format!("ozma-event-{row}"))
            .role(Role::ListItem)
            .flex()
            .items_start()
            .w_full()
            .min_h(px(if native { MIN_EVENT_HEIGHT } else { 56. }))
            .pb(px(if native { EDGE } else { SMALL }))
            .when(username.is_some() || !native, |el| {
                el.child(div().w(px(if native { 36. } else { 40. })).flex_none().children(username.map(|name| {
                    avatar(name, native.then_some(p.surface)).when(self.theme.kind.is_high_contrast(), |el| {
                        el.bg(p.surface).text_color(p.text).border_1().border_color(p.control)
                    })
                })))
            });
        if event {
            heading = heading.child(content);
            row.child(item.child(heading).child(timestamp)).child(tools)
        } else if native {
            // Row controls share the byline so the comment can use the full width of a narrow form panel.
            let byline = div().flex().items_center().child(heading.flex_1().child(timestamp)).child(tools);
            row.child(item.child(byline).child(content))
        } else {
            row.child(item.child(heading.child(timestamp)).child(content)).child(tools)
        }
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_special_avatar_initials_contrast_even_on_lime() {
        for surface in [Some(rgb(0xffffff)), Some(rgb(0x191a1c)), None] {
            for name in ["Ирина", "Марк", "Анна", "Максим"] {
                let mut avatar = avatar(name, surface);
                let style = avatar.style();
                let bg = style.background.as_ref().unwrap().color().unwrap().as_solid().unwrap();
                assert!(contrast_ratio(bg.into(), style.text.color.unwrap().into()) >= 4.5, "{surface:?} {name}");
            }
        }
    }

    #[test]
    fn denied_author_and_kind_use_only_the_public_caption() {
        let model = Model::parse(&json!({
            "info":{"columns":[{"name":"when","valueType":{"type":"datetime"}},{"name":"author","access":{"select":false}},
                {"name":"kind","access":{"select":false}}]},
            "result":{"attributes":{"type":"timeline"},"columnAttributes":[{"timeline_datetime":true},{"timeline_username":true},{"timeline_type":true}],"rows":[
                {"values":[{"value":"2026-01-01T10:00:00Z"},{"value":null,"pun":"Operator"},{"value":"event"}]},
                {"values":[{"value":"2026-01-01T11:00:00Z"},{"value":"Hidden"},{"value":"message"}]}
            ]}
        })).unwrap();
        let cols = Columns::find(&model).unwrap();
        assert!(!cols.is_event(&model, 0));
        assert_eq!(cols.author(&model, 0), Some("Operator"));
        assert_eq!(cols.author(&model, 1), None);
    }

    #[test]
    fn denied_dates_preserve_public_rows_and_match_a_fresh_load_after_a_domain_change() {
        let page = |entries: &[(i64, Option<&str>)]| {
            let rows = entries.iter().map(|(domain, time)| json!({
                "domainId":domain,"values":[{"value":time,"pun":"Published"},{"value":"Public message"}]
            })).collect::<Vec<_>>();
            Model::parse(&json!({
                "info":{"columns":[{"name":"when","valueType":{"type":"datetime"}},{"name":"text"}],
                    "domains":{"2":{"when":{"field":{"access":{"select":false}}}}}},
                "result":{"attributes":{"type":"timeline"},"columnAttributes":[{"timeline_datetime":true},{}],"rows":rows}
            })).unwrap()
        };
        let recent = Some("2026-09-01T11:00:00Z");
        let old = Some("2025-01-01T10:00:00Z");
        let original = page(&[(1, recent), (1, old), (2, None), (1, None)]);
        let timeline = Timeline::default();
        timeline.prepare(&original).unwrap();
        let incoming = page(&[(2, recent)]);
        let patch = Patch::parse(json!({"base":"a","length":4,"indices":[0],"moves":[]}), "a", 4, 4, 1).unwrap();
        let patched = timeline.patched(&original, &incoming, &patch, None).unwrap();
        let fresh = page(&[(2, recent), (1, old), (2, None), (1, None)]);
        let expected = Events::build(&fresh).unwrap();
        assert_eq!(expected.order.iter().map(|&(row, _)| row).collect::<Vec<_>>(), [1, 0, 2]);
        assert!(patched.events.borrow().as_ref().unwrap().order == expected.order);
        assert_eq!(fresh.rows[0][0].card_text(), "Published");
        assert_eq!(fresh.rows[2][0].card_text(), "Published");
        assert_eq!(fresh.rows[2][1].card_text(), "Public message");
    }

    #[test]
    fn timeline_keeps_a_replaced_anchor_when_the_wire_row_moves() {
        use gpui::ListOffset;
        let page = |entries: &[(i64, u8, &str)]| {
            let rows = entries.iter().map(|(id, hour, body)| {
                json!({"mainId":id,"values":[{"value":format!("2025-01-01T{hour:02}:00:00Z")},{"value":body}]})
            }).collect::<Vec<_>>();
            Model::parse(&json!({
                "info":{"mainEntity":{"entity":{"schema":"crm","name":"log"}},
                    "columns":[{"name":"when","valueType":{"type":"datetime"}},{"name":"body"}]},
                "result":{"columnAttributes":[{"timeline_datetime":true},{}],"rows":rows}
            })).unwrap()
        };
        let old = page(&[(71, 10, "First"), (72, 9, "Here"), (73, 8, "Last")]);
        let timeline = Timeline::default();
        timeline.prepare(&old).unwrap();
        let top = ListOffset { item_ix: 1, offset_in_item: px(12.) };
        timeline.list.scroll_to(top);
        let incoming = page(&[(72, 9, "Updated"), (74, 11, "Earlier")]);
        let patch = Patch::parse(json!({"base":"a","length":4,"indices":[0,2],"moves":[[1,0],[3,2]]}), "a", 3, 4, 2).unwrap();
        let timeline = timeline.patched(&old, &incoming, &patch, Events::build(&incoming).ok()).unwrap();
        assert_eq!(timeline.list.logical_scroll_top(), ListOffset { item_ix: 2, ..top });
    }

    #[test]
    fn timeline_anchor_survives_a_newer_event_and_a_batch_with_duplicate_times() {
        use gpui::ListOffset;
        let page = |hours: &[usize]| {
            let rows = hours.iter().map(|hour| {
                json!({"values":[{"value":format!("2025-01-01T{hour:02}:00:00Z")}]})
            }).collect::<Vec<_>>();
            Model::parse(&json!({
                "info":{"columns":[{"name":"when","valueType":{"type":"datetime"}}]},
                "result":{"columnAttributes":[{"timeline_datetime":true}],"rows":rows}
            })).unwrap()
        };
        let old = page(&[8, 9, 7, 6]);
        let timeline = Timeline::default();
        timeline.prepare(&old).unwrap();
        let top = ListOffset { item_ix: 1, offset_in_item: px(12.) };
        timeline.list.scroll_to(top);
        let newer = page(&[10]);
        let delta = Patch::parse(json!({"base":"first","length":4,"indices":[3],"moves":[]}), "first", 4, 4, 1).unwrap();
        let timeline = timeline.patched(&old, &newer, &delta, None).unwrap();
        assert_eq!(timeline.list.logical_scroll_top(), ListOffset { item_ix: 2, ..top });

        let old = page(&[8, 9, 7, 10]);
        let inserted = page(&[9, 10]);
        let delta = Patch::parse(json!({"base":"next","length":6,"indices":[2,4],"moves":[[1,0],[0,1],[5,2]]}), "next", 4, 6, 2).unwrap();
        let timeline = timeline.patched(&old, &inserted, &delta, Events::build(&inserted).ok()).unwrap();
        assert_eq!(timeline.list.logical_scroll_top(), ListOffset { item_ix: 4, ..top });
        assert!(timeline.events.borrow().as_ref().unwrap().order.iter().map(|(row, _)| *row).eq([3, 4, 0, 2, 1, 5]));
    }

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

    #[gpui::test]
    fn timeline_label_priority_covers_a_tall_viewport_after_partial_scroll(cx: &mut gpui::TestAppContext) {
        let cx = cx.add_empty_window();
        let rows: Vec<_> = (0..200)
            .map(|i| json!({"values":[{"value":format!("2026-01-01T12:{:02}:{:02}Z", i / 60, i % 60)}]}))
            .collect();
        let model = Model::parse(&json!({
            "info":{"columns":[{"name":"created","valueType":{"type":"datetime"}}]},
            "result":{"columnAttributes":[{"timeline_datetime":true}],"rows":rows}
        }))
        .unwrap();
        let timeline = Timeline::default();
        timeline.prepare(&model).unwrap();
        let initial = timeline.label_rows();
        timeline.list.scroll_to(gpui::ListOffset {
            item_ix: 13,
            offset_in_item: px(34.),
        });
        struct Viewport(ListState);
        impl gpui::Render for Viewport {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                list(self.0.clone(), |_, _, _| div().h(px(48.)).w_full().into_any_element()).size_full()
            }
        }
        let mut draw = |height| {
            cx.draw(gpui::point(px(0.), px(0.)), gpui::size(px(400.), px(height)), |_, cx| {
                cx.new(|_| Viewport(timeline.list.clone())).into_any_element()
            });
            timeline.label_rows()
        };
        // 14px of the first event, 35 complete events and 6px of the last event.
        let visible = draw(1700.);
        assert_eq!(visible, (150..=186).rev().collect::<Vec<_>>());
        assert_eq!(draw(96.), vec![186, 185, 184]);
        assert!((37..=96).contains(&initial.len()));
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
