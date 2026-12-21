//! FormControl.vue Calendar. Local wall times and instants have different wire formats.
use super::{FieldEdit, Model, Workbench};
use chrono::{DateTime, Datelike, Duration, Local, Months, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use gpui::{AnyElement, ClickEvent, Context, Role, div, prelude::*, px};
use serde_json::Value;

#[derive(Clone)]
pub(in crate::workbench::ozma) struct Calendar {
    target: FieldEdit,
    date: NaiveDate,
    month: NaiveDate,
    time: Option<NaiveTime>,
    local: bool,
    nullable: bool,
    step: i64,
    seconds: bool,
}

impl Calendar {
    pub(super) fn new(target: FieldEdit, model: &Model) -> Self {
        let cell = model.field_cell(target.row, target.col).unwrap();
        let value = target.row.and_then(|r| model.value(r, target.col).as_str()).unwrap_or_default();
        let dt = DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|date| date.with_timezone(&Local).naive_local())
            .or_else(|| value.parse::<NaiveDateTime>().ok());
        let date = dt.map(|time| time.date()).or_else(|| value.parse().ok()).unwrap_or_else(|| Local::now().date_naive());
        let attr = |key: &str| target.row.map(|r| model.attr(r, target.col, key)).unwrap_or(&model.column_attrs[target.col][key]);
        let step = attr("time_step").as_i64().unwrap_or(15).clamp(1, 720);
        let seconds = attr("show_seconds") == true;
        let time = (cell.kind["type"] != "date").then(|| {
            dt.map(|d| d.time())
                .or_else(|| {
                    attr("time_default")
                        .as_str()
                        .and_then(|s| NaiveTime::parse_from_str(s, "%H:%M").ok().or_else(|| s.parse().ok()))
                })
                .unwrap_or_default()
        });
        Self {
            target,
            date,
            month: date.with_day(1).unwrap(),
            time,
            local: cell.kind["type"] == "localdatetime",
            nullable: cell.nullable,
            step,
            seconds,
        }
    }

    fn value(&self) -> Result<Value, String> {
        let Some(time) = self.time else { return Ok(self.date.to_string().into()) };
        let dt = self.date.and_time(time);
        if self.local {
            return Ok(dt.format("%Y-%m-%dT%H:%M:%S%.f").to_string().into());
        }
        Local
            .from_local_datetime(&dt)
            .single()
            .map(|time| Value::from(time.to_rfc3339()))
            .ok_or("Choose an unambiguous local time or specify a UTC offset manually.".into())
    }
}

impl Workbench {
    pub(super) fn ozma_calendar_key(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut() else { return false };
        let Some(cal) = &mut view.calendar else { return false };
        let date = match key {
            "escape" => {
                view.calendar = None;
                cx.notify();
                return true;
            }
            "enter" => {
                let target = cal.target.clone();
                match cal.value() {
                    Ok(value) => self.ozma_apply(&target, value, None, cx),
                    Err(message) => self.ozma_error(message, cx),
                }
                return true;
            }
            "pageup" => cal.date.checked_sub_months(Months::new(1)),
            "pagedown" => cal.date.checked_add_months(Months::new(1)),
            "home" => Some(Local::now().date_naive()),
            "up" => cal.date.checked_sub_signed(Duration::days(7)),
            "down" => cal.date.checked_add_signed(Duration::days(7)),
            "left" => cal.date.pred_opt(),
            "right" => cal.date.succ_opt(),
            _ => return false,
        };
        if let Some(date) = date {
            cal.date = date;
            cal.month = date.with_day(1).unwrap();
            cx.notify();
        }
        true
    }

    fn change_calendar(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut Calendar)) {
        if let Some(cal) = self.ozma.as_mut().and_then(|v| v.calendar.as_mut()) {
            change(cal);
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_calendar(&self, cal: &Calendar, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut grid = div()
            .id("ozma-calendar")
            .debug_selector(|| "ozma-calendar".into())
            .role(Role::Group)
            .aria_label("Calendar")
            .flex()
            .flex_col()
            .gap(px(5.))
            .flex_none()
            .w(px(314.))
            .p(px(12.))
            .rounded(px(12.))
            .shadow_md()
            .border_1()
            .border_color(p.border)
            .bg(p.surface)
            .text_color(p.text)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(self.ozma_button("cal-prev", "‹", false, cx, |wb, _, cx| {
                        wb.change_calendar(cx, |cal| cal.month = cal.month.checked_sub_months(Months::new(1)).unwrap_or(cal.month))
                    }))
                    .child(cal.month.format("%B %Y").to_string())
                    .child(self.ozma_button("cal-next", "›", false, cx, |wb, _, cx| {
                        wb.change_calendar(cx, |cal| cal.month = cal.month.checked_add_months(Months::new(1)).unwrap_or(cal.month))
                    })),
            );
        grid = grid.child(
            div()
                .flex()
                .text_color(p.muted)
                .children(["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map(|name| div().w(px(41.)).text_center().child(name))),
        );
        let start = cal
            .month
            .checked_sub_signed(Duration::days(cal.month.weekday().num_days_from_monday().into()))
            .unwrap_or(cal.month);
        for week in 0..6 {
            let mut days = div().flex();
            for d in 0..7 {
                let Some(date) = start.checked_add_signed(Duration::days(week * 7 + d)) else { continue };
                let selected = date == cal.date;
                let target = cal.target.clone();
                let immediate = cal.time.is_none();
                days = days.child(
                    div()
                        .id(("ozma-day", (week * 7 + d) as usize))
                        .role(Role::Button)
                        .aria_label(date.to_string())
                        .w(px(41.))
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .when(date.month() != cal.month.month(), |el| el.text_color(p.muted))
                        .when(selected, |el| el.bg(p.accent).text_color(p.on_accent))
                        .cursor_pointer()
                        .when(!selected, |el| el.hover(|el| el.bg(p.hover)))
                        .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                            if immediate {
                                wb.ozma_apply(&target, Value::from(date.to_string()), None, cx);
                            } else {
                                wb.change_calendar(cx, |c| {
                                    c.date = date;
                                    c.month = date.with_day(1).unwrap();
                                });
                            }
                        }))
                        .child(date.day().to_string()),
                );
            }
            grid = grid.child(days);
        }
        let target = cal.target.clone();
        if let Some(time) = cal.time {
            let calendar = cal.clone();
            grid = grid.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(self.ozma_button("cal-minus", "−", false, cx, |wb, _, cx| {
                        wb.change_calendar(cx, |c| c.time = c.time.map(|t| t - Duration::minutes(c.step)))
                    }))
                    .child(time.format(if cal.seconds { "%H:%M:%S" } else { "%H:%M" }).to_string())
                    .child(self.ozma_button("cal-plus", "+", false, cx, |wb, _, cx| {
                        wb.change_calendar(cx, |c| c.time = c.time.map(|t| t + Duration::minutes(c.step)))
                    }))
                    .child(self.ozma_button("cal-apply", "Apply", true, cx, move |wb, _, cx| match calendar.value() {
                        Ok(value) => wb.ozma_apply(&calendar.target, value, None, cx),
                        Err(msg) => wb.ozma_error(msg, cx),
                    })),
            );
        }
        let clear = cal.target.clone();
        grid.child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .child(self.ozma_button("cal-today", "Today", false, cx, |wb, _, cx| {
                    wb.ozma_calendar_key("home", cx);
                }))
                .child(self.ozma_button("cal-manual", "Type…", false, cx, move |wb, window, cx| {
                    if let Some(view) = wb.ozma.as_mut().filter(|view| view.matches(&target.ticket)) {
                        view.calendar = None;
                        view.begin_input(target.clone(), &wb.languages, &wb.theme, window, cx);
                    }
                }))
                .when(cal.nullable, |el| {
                    el.child(self.ozma_button("cal-null", "Clear", false, cx, move |wb, _, cx| wb.ozma_apply(&clear, Value::Null, None, cx)))
                })
                .child(self.ozma_button("cal-cancel", "Cancel", false, cx, |wb, _, cx| {
                    if let Some(view) = wb.ozma.as_mut() {
                        view.calendar = None;
                        cx.notify();
                    }
                })),
        )
        .into_any_element()
    }
}
