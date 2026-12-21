//! OzmaCRM FormControl.vue, Calendar.vue and MultiSelect.vue through native field edits.
use super::*;
use chrono::{DateTime, Local, NaiveDateTime, NaiveTime};
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

fn form(kind: &str, value: Value, nullable: bool) -> Value {
    let mut page = model::tests::response();
    let field = &mut page["permissions"]["crm.deals"]["columnFields"]["score"];
    field["fieldType"] = json!({"type":kind});
    field["isNullable"] = nullable.into();
    page["result"]["rows"][0]["values"][0] = json!({"value":value});
    page["result"]["columnAttributes"] = json!([{"caption":"Score"},{},{},{}]);
    page
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Request {
    let Outcome::Pending(rx) = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx)) else {
        panic!("missing request channel")
    };
    cx.run_until_parked();
    rx
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> Request {
    wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![json!({"session":"controls","open":true,"schema":"crm"})], w, cx));
    reply(wb, cx, json!({"session":"controls","view":page}))
}

#[test]
fn localized_dates_round_trip_the_visible_text_and_reject_invalid_input() {
    let mut model = Model::parse(&form("date", json!("2026-06-12"), false)).unwrap();
    assert_eq!(model.rows[0][0].display, "06/12/2026");
    assert_eq!(model.input(0, 0), "06/12/2026");
    assert!(model.edit(0, 0, Some("02/29/2026")).is_err());
    assert!(!model.dirty());
    model.edit(0, 0, Some("06/20/2026")).unwrap();
    assert_eq!(model.operations()[0]["fields"], json!({"score":"2026-06-20"}));
    model.edit(0, 0, Some("2026-06-12")).unwrap();
    assert!(!model.dirty());

    let mut model = Model::parse(&form("localdatetime", json!("2026-06-12T13:07:53.120"), false)).unwrap();
    assert_eq!(model.rows[0][0].display, "06/12/2026 1:07 PM");
    model.edit(0, 0, Some("06/12/2026 1:07 PM")).unwrap();
    assert!(!model.dirty());
    model.edit(0, 0, Some("06/20/2026 12:01 AM")).unwrap();
    assert_eq!(model.value(0, 0), "2026-06-20T00:01:00");
    assert!(model.edit(0, 0, Some("06/20/2026 12:71 AM")).is_err());
    assert!(model.edit(0, 0, Some("2026-06-20T11:30:00Z")).is_err());
    assert_eq!(model.value(0, 0), "2026-06-20T00:01:00");
}

#[test]
fn russian_local_dates_and_seconds_follow_the_display_format() {
    let ru = model::CalendarFormat::new("ru-RU", false);
    assert_eq!(ru.parse("date", "20.06.2026").unwrap(), "2026-06-20");
    assert_eq!(ru.parse("localdatetime", "20.06.2026 14:03").unwrap(), "2026-06-20T14:03:00");
    for (language, text) in [("ru", "20.06.2026 14:03:11"), ("en-US", "06/20/2026 2:03:11 PM")] {
        let format = model::CalendarFormat::new(language, true);
        let raw = "2026-06-20T14:03:11";
        assert_eq!(format.text("localdatetime", raw).as_deref(), Some(text));
        assert_eq!(format.parse("localdatetime", text).unwrap(), raw);
    }
}

#[gpui::test]
fn calendar_uses_nine_for_a_new_local_day_unless_time_default_is_given(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = form("datetime", Value::Null, true);
    page["permissions"]["crm.deals"]["columnFields"]["weight"]["fieldType"] = json!({"type":"localdatetime"});
    page["result"]["rows"][0]["values"][1] = json!({"value":null});
    page["result"]["columnAttributes"][1] = json!({"time_default":"14:25"});
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("right enter");
    click(cx, "ozma-value-0-1");
    click(cx, "cal-apply");
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    let fields = &op["operations"][0]["fields"];
    let instant = DateTime::parse_from_rfc3339(fields["score"].as_str().unwrap()).unwrap().with_timezone(&Local);
    assert_eq!(instant.time(), NaiveTime::from_hms_opt(9, 0, 0).unwrap());
    let local = fields["weight"].as_str().unwrap().parse::<NaiveDateTime>().unwrap();
    assert_eq!(local.time(), NaiveTime::from_hms_opt(14, 25, 0).unwrap());
    assert_eq!(local.date().succ_opt(), Some(instant.date_naive()));
}

#[gpui::test]
fn calendar_and_manual_input_keep_unchanged_seconds_and_offset(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let initial = "2026-10-25T02:30:14.123456+02:00";
    let mut page = form("datetime", json!(initial), false);
    page["result"]["columnAttributes"][0]["time_default"] = "15:33".into();
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.calendar.is_none() && !view.dirty(), "{}", view.status);
        assert_eq!(view.model_at(0).unwrap().value(0, 0), initial);
    });
    click(cx, "ozma-value-0-0");
    click(cx, "cal-manual");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.input.input.value, view.model_at(0).unwrap().rows[0][0].display);
    });
    cx.simulate_keystrokes("enter");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-value-0-0");
    click(cx, "cal-manual");
    cx.simulate_input("06/20/2026 9:00 AM");
    cx.simulate_keystrokes("enter");
    click(cx, "ozma-save");
    let op = request.try_recv().unwrap().unwrap().unwrap();
    let instant = DateTime::parse_from_rfc3339(op["operations"][0]["fields"]["score"].as_str().unwrap()).unwrap();
    assert_eq!(instant.with_timezone(&Local).naive_local(), "2026-06-20T09:00:00".parse::<NaiveDateTime>().unwrap());
}
