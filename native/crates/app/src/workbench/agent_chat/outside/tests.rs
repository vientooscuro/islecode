use super::super::data::tests::{Host, asked, chat, respond, rows};
use super::super::project::tests::login;
use super::*;
use crate::workbench::islands::tests::Folder;
use gpui::{Entity, TestAppContext, VisualTestContext};

fn project<'a>(folder: &Folder, production: bool, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Host, &'a mut VisualTestContext) {
    let (wb, host, cx) = chat(folder, cx);
    wb.update(cx, |wb, cx| {
        wb.database_project = true;
        wb.agent_project_sources(&login("login-1", production), cx);
    });
    cx.run_until_parked();
    let _ = asked(&host);
    (wb, host, cx)
}

fn allow(wb: &Entity<Workbench>, allowed: bool, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, _| {
        let sources = wb.agent_chat.active().sources.clone();
        wb.set_agent_reads(&sources, allowed);
    });
}

fn query(wb: &Entity<Workbench>, arguments: Value, cx: &mut VisualTestContext) -> Result<Task<Answer>, String> {
    let task = wb.update(cx, |wb, cx| wb.outside_query(&arguments, cx));
    cx.run_until_parked();
    task
}

#[gpui::test]
fn only_a_database_the_user_opened_is_named(cx: &mut TestAppContext) {
    let folder = Folder::new("outside-data-named");
    let (wb, _host, cx) = project(&folder, false, cx);
    let names = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.outside_sources().iter().map(|source| source.name.clone()).collect::<Vec<_>>());
    assert!(names(cx).is_empty(), "connected is not opened to agents");
    allow(&wb, true, cx);
    assert_eq!(names(cx), ["Shop"]);
    wb.update(cx, |wb, cx| wb.agent_project_sources(&login("login-1", true), cx));
    assert!(names(cx).is_empty(), "never a production one, whatever was allowed before");
}

#[gpui::test]
async fn a_query_passes_every_guard(cx: &mut TestAppContext) {
    let folder = Folder::new("outside-data-query");
    let (wb, host, cx) = project(&folder, false, cx);
    allow(&wb, true, cx);
    for text in ["delete from people", "select 1; drop table people", "with x as (insert into people values (1) returning id) select * from x", "pragma writable_schema = 1"] {
        assert!(query(&wb, json!({ "source": "Shop", "query": text }), cx).is_err(), "{text}");
        assert!(asked(&host).is_none(), "{text} stays here");
    }
    let list = query(&wb, json!({}), cx).unwrap().await.unwrap();
    assert!(list.contains("Shop") && list.contains("SQLite") && !list.contains("/data/shop.db"), "{list}");
    let unknown = query(&wb, json!({ "source": "Other", "query": "select 1" }), cx).unwrap().await.unwrap();
    assert!(unknown.contains("databases") && asked(&host).is_none());

    // The only database does not have to be named. The extension checks first, then reads.
    let running = query(&wb, json!({ "query": "select name, total from orders" }), cx).unwrap();
    assert_eq!(respond(&host, "check", json!({}), cx)["text"], "select name, total from orders");
    let request = respond(&host, "query", rows(), cx);
    assert_eq!((request["source"].as_str(), request["limit"].as_u64()), (Some("login-1"), Some(1000)));
    let answer = running.await.unwrap();
    let (_, json) = answer.split_once('\n').unwrap();
    assert_eq!(serde_json::from_str::<Value>(json).unwrap()["rows"][0], json!(["secret-ann", "1200"]));

    let refused = query(&wb, json!({ "query": "select 1" }), cx).unwrap();
    respond(&host, "check", json!({ "error": "Unknown request", "hint": "no" }), cx);
    assert!(refused.await.unwrap_err().contains("Unknown request") && asked(&host).is_none(), "without the check nothing runs");
}

#[gpui::test]
async fn a_grant_taken_back_stops_the_query_at_each_step(cx: &mut TestAppContext) {
    let folder = Folder::new("outside-data-back");
    let (wb, host, cx) = project(&folder, false, cx);
    allow(&wb, true, cx);
    let first = query(&wb, json!({ "query": "select 1" }), cx).unwrap();
    allow(&wb, false, cx);
    respond(&host, "check", json!({}), cx);
    assert_eq!(first.await.unwrap_err(), TAKEN_BACK);
    assert!(asked(&host).is_none());

    allow(&wb, true, cx);
    let second = query(&wb, json!({ "query": "select 1" }), cx).unwrap();
    respond(&host, "check", json!({}), cx);
    allow(&wb, false, cx);
    respond(&host, "query", rows(), cx);
    assert_eq!(second.await.unwrap_err(), TAKEN_BACK, "the rows do not leave");
}
