//! ArgumentEditor.vue and UserView.vue::applyUpdatedArguments.
use super::*;
use gpui::{Entity, VisualTestContext};
use std::time::Duration;

type Request = oneshot::Receiver<Result<Value, Value>>;

fn page(attrs: Value, arguments: Value) -> Value {
    let mut page = model::records::tests::writable();
    page["info"]["arguments"] = arguments;
    page["result"]["attributes"] = attrs;
    page["result"]["rows"] = json!([{"mainId":11,"domainId":1,"entityIds":{"1":{"id":11}},"values":[{"value":"Title"},{"value":"new"},{}]}]);
    page
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, mut data: Value) -> Request {
    data["session"] = "filter".into();
    let Outcome::Pending(rx) = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx)) else {
        panic!("expected a UserView reply channel")
    };
    cx.run_until_parked();
    rx
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, args: Value, view: &Value) -> Request {
    wb.update_in(cx, |wb, w, cx| {
        wb.execute_command(
            "_isle.ozma.userView",
            vec![json!({"session":"filter","open":true,"schema":"crm","args":args})],
            w,
            cx,
        )
    });
    reply(wb, cx, json!({"view":view}))
}

#[track_caller]
fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("missing UserView request").unwrap()
}

fn advance(cx: &mut VisualTestContext, ms: u64) {
    cx.executor().advance_clock(Duration::from_millis(ms));
    cx.run_until_parked();
}

#[gpui::test]
fn filters_debounce_only_the_last_edit_and_reset_to_opening_arguments(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = page(
        json!({"show_argument_button":true}),
        json!([
            {"name":"q","argType":{"type":"string"},"optional":true},
            {"name":"parent","argType":{"type":"int"}}
        ]),
    );
    view["result"]["argumentAttributes"] = json!({"parent":{"visible":false},"q":{"caption":"Query"}});
    let mut request = open(&wb, cx, json!({"parent":3}), &view);
    click(cx, "ozma-filters");
    assert!(cx.debug_bounds("ozma-argument-parent").is_none());
    assert!(cx.debug_bounds("ozma-arguments-apply").is_none());
    click(cx, "ozma-argument-q");
    cx.simulate_input("  Isle");
    advance(cx, 300);
    cx.simulate_input("Code  ");
    click(cx, "ozma-arguments-close");
    advance(cx, 499);
    assert!(request.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        assert!(v.grid.filter.is_empty());
    });
    click(cx, "ozma-filters");
    advance(cx, 1);
    let op = sent(&mut request);
    assert_eq!(op["type"], "load");
    assert_eq!(op["args"], json!({"q":"IsleCode","parent":3}));
    assert_eq!(op["offset"], 0);
    assert!(op.get("search").is_none());
    let mut request = reply(&wb, cx, json!({"view":view}));
    assert!(cx.debug_bounds("ozma-argument-chip-q").is_some());
    click(cx, "ozma-arguments-reset");
    advance(cx, 500);
    assert_eq!(sent(&mut request)["args"], json!({"parent":3}));
}

#[gpui::test]
fn form_modes_and_manual_filters_preserve_query_on_error(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(
        json!({
            "type":"form","show_argument_editor":true,"confirm_argument_changes":true,
            "form_mode_argument":"mode","form_modes":[{"value":"full","caption":"Full"},{"value":"brief","caption":"Brief"}]
        }),
        json!([
            {"name":"mode","argType":{"type":"enum","values":["full","brief"]},"defaultValue":"full"},
            {"name":"limit","argType":{"type":"int"},"optional":true,"defaultValue":10}
        ]),
    );
    let mut request = open(&wb, cx, json!({"limit":9}), &view);
    click(cx, "ozma-form-mode-brief");
    assert_eq!(sent(&mut request)["args"], json!({"mode":"brief","limit":9}));
    let mut request = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-filters");
    assert!(cx.debug_bounds("ozma-argument-mode").is_none());
    click(cx, "ozma-argument-limit");
    cx.simulate_input("abc");
    click(cx, "ozma-arguments-apply");
    assert!(cx.debug_bounds("ozma-argument-error-limit").is_some());
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-argument-clear-limit");
    advance(cx, 600);
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut request)["args"], json!({"mode":"brief","limit":null}));
    let mut retry = reply(&wb, cx, json!({"error":"Unavailable"}));
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        assert_eq!(v.route.args, json!({"mode":"brief","limit":9}));
        assert_eq!(v.model.as_ref().unwrap().value(0, 0), "Title");
    });
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut retry)["args"], json!({"mode":"brief","limit":null}));
    let mut next = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-arguments-reset");
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut next)["args"], json!({"mode":"brief","limit":9}));
}

#[gpui::test]
fn typed_filter_pickers_resolve_their_own_sources_without_patching_rows(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let reference = json!({"type":"reference","entity":{"schema":"crm","name":"tag"}});
    let mut view = page(
        json!({"show_argument_editor":true, "confirm_argument_changes":true}),
        json!([
            {"name":"tags","argType":{"type":"array","subtype":reference},"optional":true},
            {"name":"owner","argType":reference,"optional":true},
            {"name":"active","argType":{"type":"bool"},"optional":true},
            {"name":"level","argType":{"type":"enum","values":["low","high"]},"optional":true,
             "attributeTypes":{"text":{"mapping":{"entries":[{"when":"high","value":"Priority"}]}}}}
        ]),
    );
    view["result"]["argumentAttributes"] = json!({
        "tags":{"options_view":{"ref":{"name":"tags"},"args":{"open":true}}},
        "owner":{"entries_view":{"ref":{"name":"owners"}}}
    });
    let mut request = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-tags");
    let tags = sent(&mut request);
    assert_eq!(tags["type"], "options");
    assert_eq!(tags["source"]["view"]["name"], "tags");
    assert_eq!(tags["source"]["view"]["args"], json!({"open":true}));
    assert!(tags["source"].get("field").is_none());
    let choices = json!({"options":[{"id":1,"label":"First"},{"id":2,"label":"Second"}]});
    let mut request = reply(&wb, cx, choices.clone());
    click(cx, "ozma-option-0");
    click(cx, "ozma-option-1");
    click(cx, "ozma-option-apply");
    click(cx, "ozma-argument-owner");
    let owner = sent(&mut request);
    assert_eq!(owner["type"], "options");
    assert_eq!(owner["source"]["view"]["name"], "owners");
    let mut request = reply(&wb, cx, choices.clone());
    click(cx, "ozma-option-1");
    click(cx, "ozma-argument-active");
    click(cx, "ozma-option-1");
    click(cx, "ozma-argument-level");
    cx.simulate_input("Priority");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-option-0").is_none());
    click(cx, "ozma-option-1");
    click(cx, "ozma-arguments-apply");
    let load = sent(&mut request);
    assert_eq!(load["type"], "load");
    assert_eq!(load["args"], json!({"tags":[1,2],"owner":1,"active":false,"level":"high"}));
    let mut labels = reply(&wb, cx, json!({"view":view}));
    let lookup = sent(&mut labels);
    assert_eq!(lookup["source"], tags["source"]);
    assert_eq!(lookup["ids"], json!([1, 2]));
    let mut labels = reply(&wb, cx, choices);
    let lookup = sent(&mut labels);
    assert_eq!(lookup["source"], owner["source"]);
    assert_eq!(lookup["ids"], json!([1]));
    let mut remove = reply(&wb, cx, json!({"options":[{"id":1,"label":"Other"}]}));
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        let args = v.arguments_at(0).unwrap();
        assert_eq!(args.fields[0].label(&json!([1, 2])), "First, Second");
        assert_eq!(args.fields[1].label(&json!(1)), "Other");
        assert_eq!(v.model.as_ref().unwrap().value(0, 0), "Title");
    });
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().filters_open()));
    click(cx, "ozma-argument-chip-active");
    assert_eq!(sent(&mut remove)["args"], json!({"tags":[1,2],"owner":1,"level":"high"}));
}

#[gpui::test]
fn scoped_filters_keep_the_parent_link_and_reset_the_child_after_paging(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = page(json!({"type":"form","block_sizes":[12]}), json!([]));
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view","caption":false});
    parent["result"]["rows"][0]["values"][2]["value"] = json!({"ref":{"name":"tasks"},"args":{"state":"open","limit":5}});
    let mut first = open(&wb, cx, json!({"root":true}), &parent);
    let link = sent(&mut first)["target"].clone();
    let view = page(
        json!({"type":"table","show_argument_button":true,"lazy_load":{"pagination":{"per_page":10}}}),
        json!([
            {"name":"state","argType":{"type":"enum","values":["open","closed"]}},
            {"name":"limit","argType":{"type":"int"},"optional":true}
        ]),
    );
    let payload = json!({"view":view,"pageSize":10,"more":true});
    let mut search = reply(&wb, cx, payload.clone());
    click(cx, "ozma-child-1-input");
    cx.simulate_input("find");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut search)["search"], "find");
    let mut filters = reply(&wb, cx, payload.clone());
    click(cx, "ozma-child-1-filters");
    click(cx, "ozma-child-1-argument-limit");
    cx.simulate_input("7");
    advance(cx, 500);
    let op = sent(&mut filters);
    assert_eq!(op["scope"], 1);
    assert_eq!(op["args"], json!({"limit":7,"state":"open"}));
    assert_eq!(op["target"]["args"], op["args"]);
    assert_eq!(op["search"], "find");
    assert_eq!(op["autoPage"], true);
    assert_eq!(op["limit"], 20);
    let mut next = reply(&wb, cx, payload.clone());
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-child-1-next");
    let next_op = sent(&mut next);
    assert_eq!(next_op["args"], op["args"]);
    assert_eq!(next_op["offset"], 10);
    assert_eq!(next_op["search"], "find");
    let mut reset = reply(&wb, cx, payload);
    click(cx, "ozma-child-1-filters");
    click(cx, "ozma-child-1-arguments-reset");
    advance(cx, 500);
    let reset_op = sent(&mut reset);
    assert_eq!(reset_op["target"], link);
    assert_eq!(reset_op["offset"], 0);
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.route.args, json!({"root":true}));
        assert!(v.history.is_empty());
        assert_eq!(v.target_at(1), Some(&link));
    });
}

#[gpui::test]
fn dates_clear_distinct_defaults_and_escape_discards_only_filter_input(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(
        json!({"type":"table","show_argument_button":true,
        "form_mode_argument":"state","form_modes":[{"value":"a","caption":"A"},{"value":"b","caption":"B"}]}),
        json!([
            {"name":"date","argType":{"type":"date"},"optional":true,"defaultValue":"2026-06-19"},
            {"name":"time","argType":{"type":"datetime"},"optional":true},
            {"name":"state","argType":{"type":"string"},"optional":true},
            {"name":"flag","argType":{"type":"bool"},"optional":true,"defaultValue":false},
            {"name":"ids","argType":{"type":"array","subtype":{"type":"int"}},"optional":true}
        ]),
    );
    let mut query = open(&wb, cx, json!({"state":"a","date":null}), &view);
    assert!(cx.debug_bounds("ozma-form-mode-b").is_none());
    click(cx, "ozma-filters");
    assert!(cx.debug_bounds("ozma-argument-state").is_none());
    assert!(cx.debug_bounds("ozma-argument-chip-state").is_none());
    click(cx, "ozma-argument-date");
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-argument-date");
    click(cx, "cal-manual");
    cx.simulate_input("2026-06-20");
    cx.simulate_keystrokes("escape");
    advance(cx, 600);
    assert!(query.try_recv().unwrap().is_none());
    click(cx, "ozma-filters");
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_mut().unwrap();
        assert_eq!(v.argument_value(0, 0), Some(&Value::Null));
        v.update_argument(0, "time", json!("2026-06-20T16:00:00+03:00"), cx);
        v.update_argument(0, "ids", json!([]), cx);
    });
    advance(cx, 500);
    assert_eq!(
        sent(&mut query)["args"],
        json!({"date":null,"time":"2026-06-20T13:00:00.000Z","state":"a","ids":[]})
    );
    let mut reset = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-argument-date");
    click(cx, "cal-manual");
    cx.simulate_input("2026-06-19");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut reset)["args"], json!({"time":"2026-06-20T13:00:00.000Z","state":"a","ids":[]}));
    let mut back = reply(&wb, cx, json!({"view":view}));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-back");
    assert_eq!(
        sent(&mut back)["args"],
        json!({"date":null,"time":"2026-06-20T13:00:00.000Z","state":"a","ids":[]})
    );
    let mut pending = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Edited");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-filters").is_none());
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().dirty()));
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn changing_filters_replaces_the_old_live_token_and_rejects_outdated_loads(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let first = "01234567-89ab-4cde-8fab-000000000001";
    let second = "01234567-89ab-4cde-8fab-000000000002";
    let route = "01234567-89ab-4cde-8fab-000000000003";
    let view = page(
        json!({"show_argument_editor":true}),
        json!([{"name":"q","argType":{"type":"string"},"optional":true}]),
    );
    let invoke = |cx: &mut VisualTestContext, payload| {
        wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![payload], w, cx));
        cx.run_until_parked();
    };
    wb.update_in(cx, |_, w, _| w.activate_window());
    invoke(cx, json!({"open":true,"session":"filter","schema":"crm","routingKey":route}));
    let mut pending = reply(&wb, cx, json!({"view":view,"pageToken":first}));
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("X");
    invoke(
        cx,
        json!({"session":"filter","realtime":{"online":true,"pages":[{"token":first,"kind":"patch"}]}}),
    );
    advance(cx, 500);
    let op = sent(&mut pending);
    assert_eq!(op["args"], json!({"q":"X"}));
    assert!(op.get("realtime").is_none());
    let mut retry = reply(
        &wb,
        cx,
        json!({"view":view,"pageToken":second,
        "rowPatch":{"base":first,"length":1,"moves":[],"indices":[0]}}),
    );
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().route.args, json!({})));
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut retry)["args"], json!({"q":"X"}));
    let mut refresh = reply(&wb, cx, json!({"view":view,"pageToken":second}));
    cx.simulate_keystrokes("escape");
    invoke(
        cx,
        json!({"session":"filter","realtime":{"online":true,"pages":[{"token":first,"kind":"patch"}]}}),
    );
    advance(cx, 300);
    assert!(refresh.try_recv().unwrap().is_none());
    invoke(
        cx,
        json!({"session":"filter","realtime":{"online":true,"pages":[{"token":second,"kind":"patch"}]}}),
    );
    advance(cx, 300);
    let op = sent(&mut refresh);
    assert_eq!(op["realtime"], second);
    assert_eq!(op["args"], json!({"q":"X"}));
    let mut change = reply(&wb, cx, json!({"view":view,"pageToken":first}));
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("Y");
    advance(cx, 500);
    assert_eq!(sent(&mut change)["args"], json!({"q":"Y"}));
    invoke(cx, json!({"session":"filter","invalidate":{"generation":2,"reason":"access"}}));
    let _pending = reply(&wb, cx, json!({"view":view,"pageToken":second,"generation":1}));
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.filters_open());
        assert_eq!(v.route.args, json!({"q":"X"}));
    });
    assert!(cx.debug_bounds("ozma-argument-chip-q").is_none());
}

fn owner_page() -> Value {
    page(
        json!({"show_argument_editor":true}),
        json!([
            {"name":"owner","argType":{"type":"reference","entity":{"schema":"crm","name":"tag"}},"optional":true,"defaultValue":7}
        ]),
    )
}

#[gpui::test]
fn reference_labels_are_not_requested_for_creation_metadata(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = owner_page();
    view["result"]["rows"] = json!([]);
    let target = json!({"schema":"crm","name":"items","args":{},"new":true});
    wb.update_in(cx, |wb, w, cx| {
        wb.execute_command(
            "_isle.ozma.userView",
            vec![json!({
                "open":true,"session":"filter","schema":"crm","target":target,"args":{},"defaults":{"title":"Draft"}
            })],
            w,
            cx,
        )
    });
    let mut create = reply(&wb, cx, json!({"view":view}));
    assert!(create.try_recv().unwrap().is_none(), "metadata must not fetch filter options");
    assert!(cx.debug_bounds("ozma-filters").is_none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), "Draft"));
}

#[gpui::test]
fn reference_labels_survive_appends_without_requesting_the_same_ids(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = owner_page();
    wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"open":true,"session":"filter","schema":"crm"})], w, cx)
    });
    let mut labels = reply(&wb, cx, json!({"view":view,"more":true,"boundary":"short","pageSize":50}));
    assert_eq!(sent(&mut labels)["ids"], json!([7]));
    let mut pending = reply(&wb, cx, json!({"options":[{"id":7,"label":"Group"}]}));
    click(cx, "ozma-load-more");
    assert_eq!(sent(&mut pending)["append"], true);
    view["result"]["rows"][0] = json!({"mainId":12,"domainId":1,"entityIds":{"1":{"id":12}},"values":[{"value":"Next"},{"value":"new"},{}]});
    let mut idle = reply(&wb, cx, json!({"view":view,"offset":1,"more":false,"append":true,"pageSize":50}));
    assert!(idle.try_recv().unwrap().is_none(), "append must keep the labels of applied arguments");
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.model_at(0).unwrap().rows.len(), 2);
        assert_eq!(v.arguments_at(0).unwrap().fields[0].label(&json!(7)), "Group");
    });
}

const LIVE_A: &str = "01234567-89ab-4cde-8fab-000000000011";
const LIVE_B: &str = "01234567-89ab-4cde-8fab-000000000012";

fn live_open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, view: &Value) -> Request {
    wb.update_in(cx, |wb, w, cx| {
        w.activate_window();
        wb.execute_command(
            "_isle.ozma.userView",
            vec![json!({"open":true,"schema":"crm","session":"filter","routingKey":"01234567-89ab-4cde-8fab-000000000013"})],
            w,
            cx,
        )
    });
    reply(wb, cx, json!({"view":view,"pageToken":LIVE_A}))
}

fn live_reload(wb: &Entity<Workbench>, cx: &mut VisualTestContext, token: &str, pending: &mut Request) -> Value {
    let event = json!({"session":"filter","realtime":{"online":true,"pages":[{"token":token,"kind":"reload"}]}});
    wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![event], w, cx));
    cx.run_until_parked();
    advance(cx, 300);
    let op = sent(pending);
    assert_eq!(op["realtime"], token);
    op
}

fn update(wb: &Entity<Workbench>, cx: &mut VisualTestContext, scope: usize, name: &str, value: Value) {
    wb.update(cx, |wb, cx| wb.ozma.as_mut().unwrap().update_argument(scope, name, value, cx));
}

fn query_page() -> Value {
    page(
        json!({"show_argument_editor":true}),
        json!([{"name":"q","argType":{"type":"string"},"optional":true}]),
    )
}

#[gpui::test]
fn changing_paging_modes_keeps_the_same_limit_as_the_live_projection(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    let mut request = live_open(&wb, cx, &view);
    for (i, (kind, mode, size, rows)) in [
        ("table", "pages", 10, 15),
        ("table", "infinite", 50, 1),
        ("table", "pages", 10, 3),
        ("menu", "eager", 250, 1),
    ]
    .into_iter()
    .enumerate()
    {
        click(cx, "ozma-filters");
        update(&wb, cx, 0, "q", json!(i.to_string()));
        advance(cx, 500);
        let op = sent(&mut request);
        assert_eq!(op["pageMode"], "auto");
        assert_eq!(op["autoPage"], true);
        assert_eq!(op["limit"], 50);
        let token = if i % 2 == 0 { LIVE_B } else { LIVE_A };
        view["result"]["attributes"] = json!({"type":kind,"show_argument_button":true});
        if mode == "pages" {
            view["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":size}});
        }
        view["result"]["rows"] = Value::Array(
            (0..rows.min(size))
                .map(|r| json!({"mainId":r+1,"domainId":1,"entityIds":{"1":{"id":r+1}},"values":[{"value":"Item"},{"value":"new"},{}]}))
                .collect(),
        );
        let mut refresh = reply(&wb, cx, json!({"view":view,"more":rows>size,"pageToken":token,"pageSize":size}));
        cx.simulate_keystrokes("escape");
        let op = live_reload(&wb, cx, token, &mut refresh);
        assert_eq!(op["args"], json!({"q":i.to_string()}));
        assert_eq!(op["limit"], size);
        assert_eq!(op["pageMode"], mode);
        request = reply(
            &wb,
            cx,
            json!({"view":view,"more":rows>size,"pageToken":if i%2==0 { LIVE_A } else { LIVE_B },"pageSize":size}),
        );
    }
}

#[gpui::test]
fn incompatible_live_metadata_cannot_transfer_a_dismissed_draft_to_another_field(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["result"]["attributes"]["confirm_argument_changes"] = true.into();
    view["info"]["arguments"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"other","argType":{"type":"string"},"optional":true}));
    let mut request = live_open(&wb, cx, &view);
    click(cx, "ozma-filters");
    update(&wb, cx, 0, "q", json!("A"));
    click(cx, "ozma-arguments-close");
    live_reload(&wb, cx, LIVE_A, &mut request);
    let mut next = reply(&wb, cx, json!({"view":view,"pageToken":LIVE_B}));
    click(cx, "ozma-filters");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().argument_value(0, 0), Some(&json!("A"))));
    click(cx, "ozma-arguments-close");
    live_reload(&wb, cx, LIVE_B, &mut next);
    view["info"]["arguments"].as_array_mut().unwrap().reverse();
    view["result"]["argumentAttributes"] = json!({"q":{"visible":false}});
    let mut apply = reply(&wb, cx, json!({"view":view,"pageToken":LIVE_A}));
    click(cx, "ozma-filters");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().argument_value(0, 0), Some(&Value::Null)));
    update(&wb, cx, 0, "other", json!("B"));
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut apply)["args"], json!({"other":"B"}));
}

fn parent_form() -> Value {
    let mut parent = page(json!({"type":"form","block_sizes":[12]}), json!([]));
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view","caption":false});
    parent["result"]["rows"][0]["values"][2]["value"] = json!({"ref":{"name":"tasks"},"args":{"q":"link"}});
    parent
}

#[gpui::test]
fn disabled_related_views_keep_only_the_link_arguments_on_parent_refresh(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = parent_form();
    let child = query_page();
    let mut first = open(&wb, cx, json!({}), &parent);
    let target = sent(&mut first)["target"].clone();
    let mut pending = reply(&wb, cx, json!({"view":child}));
    click(cx, "ozma-child-1-filters");
    update(&wb, cx, 1, "q", json!("edited"));
    advance(cx, 500);
    assert_eq!(sent(&mut pending)["args"], json!({"q":"edited"}));
    let mut reload = reply(&wb, cx, json!({"view":child}));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut reload)["scope"], 0);
    parent["result"]["columnAttributes"][2]["soft_disabled"] = true.into();
    let mut next = reply(&wb, cx, json!({"view":parent}));
    let op = sent(&mut next);
    assert_eq!(op["target"], target);
    assert_eq!(op["args"], json!({"q":"link"}));
}

#[gpui::test]
fn automatic_typing_has_one_back_step_and_omits_unchanged_queries(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = query_page();
    let mut pending = open(&wb, cx, json!({"q":"initial"}), &view);
    click(cx, "ozma-filters");
    for text in ["A", "AB", "ABC"] {
        update(&wb, cx, 0, "q", json!(text));
        advance(cx, 500);
        assert_eq!(sent(&mut pending)["args"], json!({"q":text}));
        pending = reply(&wb, cx, json!({"view":view}));
        wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().history.len(), 1));
    }
    update(&wb, cx, 0, "q", json!("ABC  "));
    advance(cx, 500);
    assert!(pending.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-back");
    assert_eq!(sent(&mut pending)["args"], json!({"q":"initial"}));
}

#[gpui::test]
fn chosen_size_survives_filters_until_a_new_mode_requires_a_fresh_live_token(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":10}});
    let mut first = live_open(&wb, cx, &view);
    click(cx, "ozma-page-size");
    click(cx, "ozma-page-size-5");
    assert_eq!(sent(&mut first)["limit"], 5);
    let mut change = reply(&wb, cx, json!({"view":view,"pageSize":5,"pageToken":LIVE_B}));
    click(cx, "ozma-filters");
    update(&wb, cx, 0, "q", json!("same"));
    advance(cx, 500);
    assert_eq!(sent(&mut change)["limit"], 5);
    let mut next = reply(&wb, cx, json!({"view":view,"pageSize":5,"pageToken":LIVE_A}));
    update(&wb, cx, 0, "q", json!("new"));
    advance(cx, 500);
    assert_eq!(sent(&mut next)["limit"], 5);
    let mut restart = reply(&wb, cx, json!({"view":query_page(),"pageSize":5,"pageToken":LIVE_B}));
    let op = sent(&mut restart);
    assert_eq!(op["autoPage"], true);
    assert_eq!(op["limit"], 50);
    assert_eq!(op["args"], json!({"q":"new"}));
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().route.args, json!({"q":"same"})));
    let mut pending = reply(&wb, cx, json!({"view":query_page(),"pageSize":50,"pageToken":LIVE_B}));
    cx.simulate_keystrokes("escape");
    let live = live_reload(&wb, cx, LIVE_B, &mut pending);
    assert_eq!(live["pageMode"], "infinite");
    assert_eq!(live["limit"], 50);
    assert_eq!(live["args"], op["args"]);
}

#[gpui::test]
fn input_auto_apply_keeps_the_cursor_and_text_typed_while_waiting(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = query_page();
    let mut first = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("Ax");
    cx.simulate_keystrokes("left");
    advance(cx, 500);
    assert_eq!(sent(&mut first)["args"], json!({"q":"Ax"}));
    cx.simulate_input("B");
    let mut next = reply(&wb, cx, json!({"view":view}));
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.argument_input().is_some());
        assert_eq!(v.input.input.value, "ABx");
    });
    advance(cx, 500);
    assert_eq!(sent(&mut next)["args"], json!({"q":"ABx"}));
    let mut last = reply(&wb, cx, json!({"view":view}));
    cx.simulate_input("C");
    advance(cx, 500);
    assert_eq!(sent(&mut last)["args"], json!({"q":"ABCx"}));
    let mut changed = view.clone();
    changed["info"]["arguments"][0]["name"] = "different".into();
    let mut idle = reply(&wb, cx, json!({"view":changed}));
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().argument_input().is_none()));
    advance(cx, 600);
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn input_drafts_belong_to_their_parent_or_related_view(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = parent_form();
    let mut child = query_page();
    child["result"]["attributes"]["confirm_argument_changes"] = true.into();
    parent["info"]["arguments"] = child["info"]["arguments"].clone();
    parent["result"]["attributes"]["show_argument_editor"] = true.into();
    parent["result"]["attributes"]["confirm_argument_changes"] = true.into();
    let mut start = open(&wb, cx, json!({}), &parent);
    sent(&mut start);
    let mut child_apply = reply(&wb, cx, json!({"view":child}));
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("parent");
    click(cx, "ozma-arguments-close");
    click(cx, "ozma-child-1-filters");
    click(cx, "ozma-child-1-argument-q");
    cx.simulate_input("child");
    click(cx, "ozma-child-1-arguments-close");
    click(cx, "ozma-filters");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().argument_value(0, 0), Some(&json!("parent"))));
    click(cx, "ozma-arguments-close");
    click(cx, "ozma-child-1-filters");
    click(cx, "ozma-child-1-arguments-apply");
    assert_eq!(sent(&mut child_apply)["args"], json!({"q":"child"}));
    let mut root_apply = reply(&wb, cx, json!({"view":child}));
    cx.simulate_keystrokes("escape");
    click(cx, "ozma-filters");
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut root_apply)["args"], json!({"q":"parent"}));
}

#[gpui::test]
fn input_manual_apply_uses_resumed_composition_without_sending_intermediate_text(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["result"]["attributes"]["confirm_argument_changes"] = true.into();
    let mut request = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("A");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "界", Some(1..1), w, cx));
    advance(cx, 600);
    assert!(request.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"open":true,"session":"second","schema":"crm"})], w, cx)
    });
    let Outcome::Pending(mut second) = wb.update_in(cx, |wb, w, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"second","view":view})], w, cx)
    }) else {
        panic!()
    };
    advance(cx, 600);
    assert!(second.try_recv().unwrap().is_none());
    click(cx, "tab-name-0");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "A界"));
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut request)["args"], json!({"q":"A界"}));
}

#[gpui::test]
fn input_apply_preserves_untouched_arrays(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(
        json!({"show_argument_button":true,"confirm_argument_changes":true}),
        json!([
            {"name":"ids","argType":{"type":"array","subtype":{"type":"int"}},"optional":true},
            {"name":"names","argType":{"type":"array","subtype":{"type":"string"}},"optional":true},
            {"name":"q","argType":{"type":"string"},"optional":true}
        ]),
    );
    let mut request = open(&wb, cx, json!({"ids":[],"names":["a,b"]}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-ids");
    click(cx, "ozma-arguments-apply");
    assert!(request.try_recv().unwrap().is_none(), "focusing an empty array must not remove it");
    update(&wb, cx, 0, "q", json!("new"));
    click(cx, "ozma-argument-names");
    cx.simulate_keystrokes("left");
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut request)["args"], json!({"ids":[],"names":["a,b"],"q":"new"}));
}

#[gpui::test]
fn input_child_form_mode_keeps_a_dismissed_parent_filter(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = parent_form();
    parent["info"]["arguments"] = query_page()["info"]["arguments"].clone();
    parent["result"]["attributes"]["show_argument_editor"] = true.into();
    parent["result"]["attributes"]["confirm_argument_changes"] = true.into();
    let child = page(
        json!({"type":"form","form_mode_argument":"mode","form_modes":[{"value":"full","caption":"Full"},{"value":"brief","caption":"Brief"}]}),
        json!([{"name":"mode","argType":{"type":"string"},"defaultValue":"full"}]),
    );
    let mut start = open(&wb, cx, json!({}), &parent);
    sent(&mut start);
    let mut change = reply(&wb, cx, json!({"view":child}));
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("parent");
    click(cx, "ozma-arguments-close");
    click(cx, "ozma-child-1-form-mode-brief");
    assert_eq!(sent(&mut change)["args"], json!({"q":"link","mode":"brief"}));
    let mut apply = reply(&wb, cx, json!({"view":child}));
    click(cx, "ozma-filters");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().argument_value(0, 0), Some(&json!("parent"))));
    click(cx, "ozma-arguments-apply");
    assert_eq!(sent(&mut apply)["args"], json!({"q":"parent"}));
}

#[gpui::test]
fn input_chips_can_remove_visible_filters_without_enabling_a_hidden_editor(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["result"]["attributes"] = json!({"type":"table"});
    view["info"]["arguments"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"scope","argType":{"type":"int"},"optional":true}));
    view["result"]["argumentAttributes"] = json!({"scope":{"visible":false}});
    let mut request = open(&wb, cx, json!({"q":"A","scope":8}), &view);
    assert!(cx.debug_bounds("ozma-filters").is_none());
    assert!(cx.debug_bounds("ozma-argument-chip-scope").is_none());
    click(cx, "ozma-argument-chip-q");
    assert_eq!(sent(&mut request)["args"], json!({"scope":8}));
    let mut retry = reply(&wb, cx, json!({"error":"Unavailable"}));
    assert!(cx.debug_bounds("ozma-argument-q").is_none());
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.idle());
        assert!(v.status.contains("Unavailable"));
        assert_eq!(v.route.args, json!({"q":"A","scope":8}));
    });
    click(cx, "ozma-argument-chip-q");
    assert_eq!(sent(&mut retry)["args"], json!({"scope":8}));
}

#[gpui::test]
fn input_chips_failed_id_removal_keeps_card_filters_hidden(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(
        json!({"type":"table","show_argument_editor":true}),
        json!([{"name":"id","argType":{"type":"int"},"optional":true}]),
    );
    let mut request = open(&wb, cx, json!({"id":8}), &view);
    assert!(cx.debug_bounds("ozma-filters").is_none());
    click(cx, "ozma-argument-chip-id");
    assert_eq!(sent(&mut request)["args"], json!({}));
    let mut retry = reply(&wb, cx, json!({"error":"Unavailable"}));
    assert!(cx.debug_bounds("ozma-argument-id").is_none());
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.idle());
        assert!(v.status.contains("Unavailable"));
        assert_eq!(v.route.args, json!({"id":8}));
    });
    click(cx, "ozma-argument-chip-id");
    assert_eq!(sent(&mut retry)["args"], json!({}));
}

#[gpui::test]
fn input_chips_validation_errors_do_not_open_a_hidden_editor(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = page(
        json!({"type":"table"}),
        json!([{"name":"q","argType":{"type":"string"},"optional":true},{"name":"scope","argType":{"type":"int"}}]),
    );
    let mut request = open(&wb, cx, json!({"q":"A","scope":"invalid"}), &view);
    click(cx, "ozma-argument-chip-q");
    assert!(request.try_recv().unwrap().is_none());
    assert!(cx.debug_bounds("ozma-argument-q").is_none());
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.idle());
        assert!(v.status.contains("integer"));
    });
}

#[gpui::test]
fn input_reset_restores_an_empty_default_and_clear_sends_null(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["info"]["arguments"][0]["defaultValue"] = "".into();
    let mut change = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("A");
    advance(cx, 500);
    assert_eq!(sent(&mut change)["args"], json!({"q":"A"}));
    let mut reset = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-arguments-reset");
    advance(cx, 500);
    assert_eq!(sent(&mut reset)["args"], json!({}));
    let mut clear = reply(&wb, cx, json!({"view":view}));
    assert!(cx.debug_bounds("ozma-arguments-reset").is_none());
    click(cx, "ozma-argument-clear-q");
    advance(cx, 500);
    assert_eq!(sent(&mut clear)["args"], json!({"q":null}));
}

#[gpui::test]
fn input_clear_keeps_empty_defaults_distinct_from_null_and_serializes_durations(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["info"]["arguments"][0]["defaultValue"] = "".into();
    view["info"]["arguments"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"duration","argType":{"type":"interval"},"optional":true}));
    let mut request = open(&wb, cx, json!({"q":"abc"}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-clear-q");
    click(cx, "ozma-argument-duration");
    cx.simulate_input("60000");
    advance(cx, 500);
    assert_eq!(sent(&mut request)["args"], json!({"q":null,"duration":"PT1M"}));
    let mut reset = reply(&wb, cx, json!({"view":view}));
    click(cx, "ozma-arguments-reset");
    advance(cx, 500);
    assert_eq!(sent(&mut reset)["args"], json!({"q":"abc"}));
}

#[gpui::test]
fn input_manual_calendar_does_not_strand_a_pending_auto_apply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut view = query_page();
    view["info"]["arguments"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"day","argType":{"type":"date"},"optional":true}));
    let mut request = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("first");
    click(cx, "ozma-argument-day");
    advance(cx, 600);
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "cal-manual");
    click(cx, "ozma-arguments-close");
    advance(cx, 500);
    assert_eq!(sent(&mut request)["args"], json!({"q":"first"}));
    let _idle = reply(&wb, cx, json!({"view":view}));
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().idle()));
}

#[gpui::test]
fn input_close_flushes_only_committed_text_typed_during_an_auto_read(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let view = query_page();
    let mut first = open(&wb, cx, json!({}), &view);
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("A");
    advance(cx, 500);
    assert_eq!(sent(&mut first)["args"], json!({"q":"A"}));
    cx.simulate_input("B");
    click(cx, "ozma-arguments-close");
    let mut second = reply(&wb, cx, json!({"view":view}));
    advance(cx, 500);
    assert_eq!(sent(&mut second)["args"], json!({"q":"AB"}));
    let _idle = reply(&wb, cx, json!({"view":view}));
    wb.read_with(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.idle());
        assert_eq!(v.history.len(), 1);
    });
}

#[gpui::test]
fn input_auto_apply_waits_for_the_ime_to_commit(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, json!({}), &query_page());
    click(cx, "ozma-filters");
    click(cx, "ozma-argument-q");
    cx.simulate_input("A");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "界", Some(1..1), w, cx));
    advance(cx, 700);
    assert!(request.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.replace_text_in_range(None, "世界", w, cx));
    advance(cx, 500);
    assert_eq!(sent(&mut request)["args"], json!({"q":"A世界"}));
}

#[gpui::test]
fn input_auto_apply_ignores_a_redirect_superseded_before_or_during_its_load(cx: &mut gpui::TestAppContext) {
    for stage in ["before", "during", "failed"] {
        let (wb, cx) = fixture(cx);
        let view = query_page();
        let link = page(json!({"type":{"link":{"ref":{"name":"report"}}}}), json!([]));
        let mut first = open(&wb, cx, json!({}), &view);
        click(cx, "ozma-filters");
        click(cx, "ozma-argument-q");
        cx.simulate_input("a");
        advance(cx, 500);
        assert_eq!(sent(&mut first)["args"], json!({"q":"a"}));
        if stage != "before" {
            let mut target = reply(&wb, cx, json!({"view":link}));
            assert_eq!(sent(&mut target)["target"]["name"], "report");
        }
        cx.simulate_input("b");
        let previous = match stage {
            "before" => json!({"view":link}),
            "during" => json!({"view":view}),
            _ => json!({"error":"Old destination failed"}),
        };
        let mut next = reply(&wb, cx, previous);
        wb.read_with(cx, |wb, _| {
            let v = wb.ozma.as_ref().unwrap();
            assert!(v.argument_input().is_some() && v.history.is_empty() && v.route.target.is_none());
            assert_eq!(v.input.input.value, "ab");
            assert_eq!(v.route.args, json!({}));
        });
        advance(cx, 499);
        assert!(next.try_recv().unwrap().is_none(), "superseded redirect at {stage}");
        advance(cx, 1);
        let request = sent(&mut next);
        assert_eq!(request["args"], json!({"q":"ab"}));
        assert!(request["target"].is_null());
        cx.simulate_keystrokes("left");
        let mut current = reply(&wb, cx, json!({"view":link}));
        assert_eq!(sent(&mut current)["target"]["name"], "report");
        cx.simulate_keystrokes("right");
        let mut back = reply(&wb, cx, json!({"view":view}));
        click(cx, "ozma-back");
        assert_eq!(sent(&mut back)["args"], json!({}));
    }
}
