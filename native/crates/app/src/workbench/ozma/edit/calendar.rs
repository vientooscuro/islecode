//! FormControl.vue Calendar. Local wall times and instants have different wire formats.
use super::super::model::calendar_value;
use super::{Control, View, Workbench};
use chrono::{DateTime, Datelike, Duration, Local, Months, NaiveDate, NaiveDateTime, NaiveTime};
use gpui::{AnyElement, ClickEvent, Context, Role, div, prelude::*, px};
use serde_json::Value;

#[derive(Clone)]
pub(in crate::workbench::ozma) struct Calendar {
    target: Control,
    date: NaiveDate,
    month: NaiveDate,
    time: Option<NaiveTime>,
    original: Option<(NaiveDateTime, String)>,
    local: bool,
    nullable: bool,
    step: i64,
    seconds: bool,
}

impl Calendar {
    pub(super) fn new(target: Control, view: &View) -> Option<Self> {
        let (kind, nullable, raw, step, seconds, default) = match &target {
            Control::Field(edit) => {
                let model = view.model_at(edit.scope)?;
                let cell = model.field_cell(edit.row, edit.col)?;
                let attr = |key: &str| edit.row.map(|r| model.attr(r, edit.col, key)).unwrap_or(&model.column_attrs[edit.col][key]);
                (&cell.kind, cell.nullable, edit.row.map(|r| model.value(r, edit.col)), attr("time_step"), attr("show_seconds"), attr("time_default"))
            }
            Control::Argument { scope, index, .. } => {
                let arg = view.arguments_at(*scope)?.fields.get(*index)?;
                (arg.kind(), arg.nullable(), view.argument_value(*scope, *index), &arg.attrs["time_step"], &arg.attrs["show_seconds"], &arg.attrs["time_default"])
            }
        };
        let value = raw.and_then(Value::as_str).unwrap_or_default();
        let dt = DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|date| date.with_timezone(&Local).naive_local())
            .or_else(|| value.parse::<NaiveDateTime>().ok());
        let date = dt.map(|time| time.date()).or_else(|| value.parse().ok()).unwrap_or_else(|| Local::now().date_naive());
        let step = step.as_i64().unwrap_or(15).clamp(1, 720);
        let seconds = seconds == true;
        let time = (kind["type"] != "date").then(|| {
            dt.map(|d| d.time())
                .or_else(|| default.as_str().and_then(|s| NaiveTime::parse_from_str(s, "%H:%M").ok()))
                .unwrap_or_else(|| NaiveTime::from_hms_opt(9, 0, 0).unwrap())
        });
        Some(Self {
            target,
            date,
            month: date.with_day(1).unwrap(),
            time,
            original: dt.map(|dt| (dt, value.to_owned())),
            local: kind["type"] == "localdatetime",
            nullable,
            step,
            seconds,
        })
    }

    fn value(&self) -> Result<Value, String> {
        let Some(time) = self.time else { return Ok(self.date.to_string().into()) };
        let dt = self.date.and_time(time);
        if let Some((original, raw)) = &self.original && dt == *original {
            return Ok(Value::from(raw.clone()));
        }
        calendar_value(dt, self.local)
    }
}

impl Workbench {
    pub(super) fn ozma_calendar_key(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.as_mut() else { return false };
        let Some(cal) = &mut view.calendar else { return false };
        let date = match key {
            "escape" => {
                view.calendar = None;
                view.resume_arguments(cx);
                cx.notify();
                return true;
            }
            "enter" => {
                let target = cal.target.clone();
                match cal.value() {
                    Ok(value) => self.ozma_control_value(&target, value, None, cx),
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
            .gap(px(super::super::design::TIGHT))
            .flex_none()
            .w(px(314.))
            .p(px(super::super::design::EDGE))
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
                        .debug_selector(move || format!("ozma-day-{date}"))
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
                                wb.ozma_control_value(&target, Value::from(date.to_string()), None, cx);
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
                        Ok(value) => wb.ozma_control_value(&calendar.target, value, None, cx),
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
                    if let Some(view) = wb.ozma.as_mut().filter(|view| view.ticket() == target.ticket() && view.calendar.is_some()) {
                        view.calendar = None;
                        match &target {
                            Control::Field(edit) if view.matches(&edit.ticket) => view.begin_input(edit.clone(), &wb.languages, &wb.theme, window, cx),
                            Control::Argument { scope, index, .. } => {
                                view.type_argument(*scope, *index, window, cx);
                                view.resume_arguments(cx);
                            }
                            _ => {}
                        }
                    }
                }))
                .when(cal.nullable, |el| {
                    el.child(self.ozma_button("cal-null", "Clear", false, cx, move |wb, _, cx| wb.ozma_control_value(&clear, Value::Null, None, cx)))
                })
                .child(self.ozma_button("cal-cancel", "Cancel", false, cx, |wb, _, cx| {
                    if let Some(view) = wb.ozma.as_mut() {
                        view.calendar = None;
                        view.resume_arguments(cx);
                        cx.notify();
                    }
                })),
        )
        .into_any_element()
    }
}
