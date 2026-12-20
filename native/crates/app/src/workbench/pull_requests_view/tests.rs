use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};

use super::*;
use crate::host_sync::{HostMessage, HostSync};
use crate::pull_requests::tests::{Fake, SECRET, graphql, node, search_answer};
use crate::workbench::layout::Part;
use crate::workspace_trust::{Startup, WorkspaceTrust};

const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// A window of the islands design over `fake`, with one git repository at `/w`.
fn window<'a>(fake: Arc<Fake>, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Receiver<HostMessage>, &'a mut VisualTestContext) {
    let app_root = PathBuf::from(env!("VSCODE_SRC"));
    let theme = crate::theme::load_theme(&[exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()], "Dark Modern").unwrap();
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let user = std::env::temp_dir().join(format!("rscode-pull-requests-view-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let islands = exthost::scan::scan_extension(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions/islands"), true).unwrap();
    let settings = Arc::new(Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[("rscode.islands", &*islands.description)]), user, None)));
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root, None, crate::languages::Languages::new(&[]), settings, HostSync::new(sender), cx));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.pull_requests.connection = fake;
        let input = json!({ "scheme": "vscode-scm", "path": "git/scm0/input" });
        drop(workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), json!({ "scheme": "file", "path": "/w" }), Value::Null, input], window, cx));
    });
    (workbench, receiver, cx)
}

fn run(workbench: &Entity<Workbench>, command: &str, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
    settle(cx);
}

fn settle(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, _| window.refresh());
    cx.run_until_parked();
}

fn click(selector: &'static str, cx: &mut VisualTestContext) {
    let bounds = cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    settle(cx);
}

fn git(args: &[&str]) -> Result<String, String> {
    Ok(match args[0] {
        "remote" => "origin\thttps://github.com/acme/app (fetch)\n".into(),
        "ls-remote" => format!("{HEAD}\trefs/pull/2/head\n{BASE}\trefs/heads/main\n"),
        "merge-base" => format!("{BASE}\n"),
        "diff" => "M\0src/a.rs\0A\0b.rs\0".into(),
        _ => String::new(),
    })
}

/// Three pull requests, 2 to a page, for someone signed in; an author filter other than octocat matches none.
fn signed_in() -> Arc<Fake> {
    Arc::new(Fake::new(
        |program, args, _| if program == "gh" { Ok(SECRET.into()) } else { git(args) },
        |_, body| {
            let variables = body.unwrap()["variables"].clone();
            let query = variables["query"].as_str().unwrap();
            (200, match () {
                _ if query.contains("author:") && !query.contains("author:\"octocat\"") => graphql(vec![], 0, None),
                _ if variables["after"] == "next" => graphql(vec![node(1, "First")], 3, None),
                _ => graphql(vec![node(3, "Third"), node(2, "Second")], 3, Some("next")),
            })
        },
    ))
}

fn signed_out(status: u16, answer: Value) -> Arc<Fake> {
    Arc::new(Fake::new(|program, args, _| if program == "gh" || args[0] == "credential" { Err("no".into()) } else { git(args) }, move |_, _| (status, answer.clone())))
}

fn queries(fake: &Fake) -> Vec<String> {
    fake.requests.lock().unwrap().iter().map(|(_, body, _)| body.as_ref().unwrap()["variables"]["query"].as_str().unwrap().to_owned()).collect()
}

fn numbers(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<u64> {
    workbench.read_with(cx, |workbench, _| workbench.pull_requests.list.items.iter().map(|item| item.number).collect())
}

/// The classic design, which a missing setting means, has upstream's containers alone.
#[gpui::test]
fn only_the_islands_design_has_the_container(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    let ids = |workbench: &Workbench| workbench.activity_bar_containers().into_iter().map(|(id, _)| id).collect::<Vec<_>>();
    workbench.read_with(cx, |workbench, _| assert_eq!(ids(workbench)[..4], ["workbench.view.explorer", "workbench.view.search", "workbench.view.commit", PULL_REQUESTS_CONTAINER]));
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    workbench.update(cx, |workbench, cx| {
        assert_eq!(workbench.side_bar_view, SideBarView::PullRequests);
        workbench.settings.lock().unwrap().update_value("rscode.design", Some(&json!("classic")), config::service::Target::User, None, &[]).unwrap();
        assert!(!ids(workbench).contains(&PULL_REQUESTS_CONTAINER));
        cx.notify();
    });
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.side_bar_view, SideBarView::Explorer));
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.side_bar_view, SideBarView::Explorer));
}

#[gpui::test]
fn the_list_loads_when_the_view_shows_and_pages(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    settle(cx);
    assert!(fake.commands.lock().unwrap().is_empty() && fake.requests.lock().unwrap().is_empty(), "nothing runs while the view is hidden");
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    assert_eq!(numbers(&workbench, cx), [3, 2, 1], "the rows near the end ask for the next page");
    assert_eq!(fake.requests.lock().unwrap().len(), 2);
    for selector in ["pull-request-3", "pull-request-1", "codicon-git-pull-request", "codicon-error"] {
        assert!(cx.debug_bounds(selector).is_some(), "{selector} draws");
    }
    assert!(cx.debug_bounds("pull-requests-signed-out").is_none());
    settle(cx);
    assert_eq!(fake.requests.lock().unwrap().len(), 2, "drawing again asks nothing");
    run(&workbench, REFRESH, cx);
    assert_eq!(fake.requests.lock().unwrap().len(), 4);
    assert_eq!(fake.commands.lock().unwrap().iter().filter(|command| command.starts_with("gh ")).count(), 2, "a refresh reads the token again");
}

/// A list older than a minute loads again when the view comes back, all its pages, under the same rows.
#[gpui::test]
fn an_old_list_loads_again_in_place_when_the_view_comes_back(cx: &mut TestAppContext) {
    let page = |from: u64, next: Option<&str>| graphql((0..30).map(|row| node(from - row, "Row")).collect(), 60, next);
    let newest = Arc::new(std::sync::atomic::AtomicU64::new(100));
    let state = newest.clone();
    let fake = Arc::new(Fake::new(
        |program, args, _| if program == "gh" { Ok(SECRET.into()) } else { git(args) },
        move |_, body| {
            let newest = state.load(Ordering::Relaxed);
            match newest {
                0 => (500, Value::Null),
                _ if body.unwrap()["variables"]["after"] == "next" => (200, page(newest - 30, None)),
                _ => (200, page(newest, Some("next"))),
            }
        },
    ));
    let (workbench, _host, cx) = window(fake.clone(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    run(&workbench, "workbench.view.explorer", cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    let loaded = fake.requests.lock().unwrap().len();
    workbench.update_in(cx, |workbench, window, cx| {
        window.focus(&workbench.pull_requests.list_focus.clone(), cx);
        drop(workbench.execute_command("list.focusLast", Vec::new(), window, cx));
    });
    settle(cx);
    settle(cx);
    let pages = fake.requests.lock().unwrap().len();
    assert!(loaded <= 2 && pages == 2, "coming back at once asks nothing: {loaded} {pages}");
    workbench.update(cx, |workbench, cx| {
        workbench.pull_requests.focused = Some(72);
        workbench.pull_requests.restore_place(Some((75, 10.)));
        cx.notify();
    });
    settle(cx);
    let state = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.pull_requests.focused, workbench.pull_requests.place()));
    let before = state(cx);
    assert_eq!(before, (Some(72), Some((75, 10.))));

    newest.store(102, Ordering::Relaxed);
    let come_back = |cx: &mut VisualTestContext| {
        run(&workbench, "workbench.view.explorer", cx);
        cx.executor().advance_clock(STALE_AFTER + Duration::from_secs(1));
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.open_pull_requests(window, cx);
            workbench.update_pull_requests(cx);
            assert!(workbench.pull_requests.list.loading && workbench.pull_requests.list.items.len() == 60, "the rows stay while it loads");
        });
        settle(cx);
    };
    come_back(cx);
    assert_eq!(numbers(&workbench, cx)[0], 102);
    assert_eq!((numbers(&workbench, cx).len(), fake.requests.lock().unwrap().len()), (60, 4));
    // Two new rows came on top, and the rows in view are where they were.
    assert_eq!(state(cx), before);

    newest.store(0, Ordering::Relaxed);
    come_back(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!((workbench.pull_requests.list.items.len(), workbench.pull_requests.list.failed), (60, Some(Load::Again)), "a failure keeps the rows"));
}

#[gpui::test]
fn the_command_palette_has_the_commands_in_the_islands_design(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    let labels = |cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, _| {
            let picks = crate::command_palette::enabled_commands(&crate::command_palette::menu(&[]), &workbench.key_context(window), &workbench.commands);
            picks.into_iter().map(|pick| pick.label).filter(|label| label.contains("Pull Requests")).collect::<Vec<_>>()
        })
    };
    assert_eq!(labels(cx), ["View: Show Pull Requests", "View: Refresh Pull Requests"]);
    run(&workbench, REFRESH, cx);
    assert_eq!(numbers(&workbench, cx), [3, 2, 1], "Refresh shows the view first");
    workbench.update(cx, |workbench, _| drop(workbench.settings.lock().unwrap().update_value("rscode.design", Some(&json!("classic")), config::service::Target::User, None, &[]).unwrap()));
    assert!(labels(cx).is_empty());
}

#[gpui::test]
fn the_filters_change_the_query(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    assert!(queries(&fake)[0].starts_with("repo:acme/app is:pr is:open sort:created-desc"));

    click("pull-requests-clear-State", cx);
    assert_eq!(queries(&fake).last().unwrap(), "repo:acme/app is:pr sort:created-desc");
    assert!(cx.debug_bounds("pull-requests-clear-State").is_none());

    click("pull-requests-filter-State", cx);
    workbench.read_with(cx, |workbench, _| {
        let MenuAction::Command { title, .. } = &workbench.context_menu.as_ref().expect("the chip opens its menu").levels[0].actions[2] else { panic!() };
        assert_eq!(title, "Merged");
    });
    cx.simulate_keystrokes("down down down enter");
    settle(cx);
    assert_eq!(queries(&fake).last().unwrap(), "repo:acme/app is:pr is:merged sort:created-desc");

    // The author is picked among the repository's people and the rows' authors.
    click("pull-requests-filter-Author", cx);
    cx.simulate_input("octo");
    settle(cx);
    run(&workbench, "quickInput.accept", cx);
    assert!(queries(&fake).last().unwrap().contains("author:\"octocat\""));

    // Typing asks once, after the pause.
    let before = queries(&fake).len();
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.pull_requests.search_focus.clone(), cx));
    cx.simulate_input("fix");
    settle(cx);
    assert_eq!(queries(&fake).len(), before);
    cx.executor().advance_clock(SEARCH_DELAY);
    settle(cx);
    assert!(queries(&fake)[before].contains("\"fix\""));
}

#[gpui::test]
fn no_match_offers_to_clear_the_filters(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    workbench.update(cx, |workbench, cx| workbench.filter_pull_requests(|filters| filters.author = Some("nobody".into()), cx));
    settle(cx);
    assert!(numbers(&workbench, cx).is_empty() && cx.debug_bounds("pull-requests-message").is_some());
    click("pull-requests-link", cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.pull_requests.filters, Filters::default()));
    assert_eq!(numbers(&workbench, cx), [3, 2, 1]);
}

#[gpui::test]
fn signed_out_a_public_repository_lists_and_a_private_one_says_how_to_sign_in(cx: &mut TestAppContext) {
    let fake = signed_out(200, search_answer(2));
    let (workbench, _host, cx) = window(fake.clone(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    assert_eq!(numbers(&workbench, cx), [1205, 1040]);
    assert!(cx.debug_bounds("pull-requests-signed-out").is_some());
    assert!(fake.requests.lock().unwrap().iter().all(|(url, _, authorization)| url.starts_with("https://api.github.com/search/issues?") && authorization.is_none()));

    workbench.update(cx, |workbench, _| workbench.pull_requests.connection = signed_out(404, json!({ "message": "Not Found" })));
    run(&workbench, REFRESH, cx);
    workbench.read_with(cx, |workbench, _| {
        let problem = workbench.pull_requests.list.problem.as_ref().unwrap();
        assert_eq!((problem, sign_in_help(problem).as_deref()), (&Problem::NotFound { signed_in: false }, Some("To sign in, run gh auth login in a terminal.")));
        assert!(workbench.pull_requests.list.items.is_empty());
    });
    workbench.update(cx, |workbench, _| workbench.pull_requests.connection = fake.clone());
    click("pull-requests-link", cx);
    assert_eq!(numbers(&workbench, cx), [1205, 1040], "Try Again asks again");
}

/// The arrows walk the rows from the search field, Enter opens a pull request's changes from the git file system.
#[gpui::test]
fn the_keyboard_walks_the_rows_and_opens_changes(cx: &mut TestAppContext) {
    let (workbench, _host, cx) = window(signed_in(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    let focused = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.pull_requests.focused);
    cx.simulate_keystrokes("down");
    settle(cx);
    assert_eq!(focused(cx), Some(3));
    workbench.update_in(cx, |workbench, window, cx| assert!(matches!(workbench.focused_part(window, cx), Some(crate::workbench::part_navigation::FocusPart::SideBar))));
    for (command, number) in [("list.focusDown", 2), ("list.focusLast", 1), ("list.focusDown", 1), ("list.focusFirst", 3), ("list.focusUp", 3), ("list.focusPageDown", 1), ("list.focusUp", 2)] {
        run(&workbench, command, cx);
        assert_eq!(focused(cx), Some(number), "{command}");
    }
    workbench.update_in(cx, |workbench, window, _| {
        let context = workbench.key_context(window);
        assert_eq!((&context["listFocus"], &context["activeViewlet"]), (&json!(true), &json!(PULL_REQUESTS_CONTAINER)));
    });
    run(&workbench, "list.select", cx);
    workbench.read_with(cx, |workbench, _| {
        // The host that would read the files never answers here, so the editor is not there yet; nothing is busy.
        assert_eq!(workbench.pull_requests.busy, None);
        assert!(workbench.notifications.model.items.is_empty());
    });
    cx.simulate_keystrokes("shift-f10");
    settle(cx);
    let titles = workbench.read_with(cx, |workbench, _| {
        let menu = workbench.context_menu.as_ref().expect("the row's menu");
        menu.levels[0].actions.iter().filter_map(|action| if let MenuAction::Command { title, .. } = action { Some(title.clone()) } else { None }).collect::<Vec<_>>()
    });
    assert_eq!(titles, ["Open Changes", "Check Out", "Open in Browser", "Copy Link"]);
    cx.simulate_keystrokes("up enter");
    settle(cx);
    assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("https://github.com/acme/app/pull/2"));
}

#[gpui::test]
fn a_click_asks_the_git_file_system_for_both_sides(cx: &mut TestAppContext) {
    let (workbench, host, cx) = window(signed_in(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    host.try_iter().for_each(drop);
    click("pull-request-2", cx);
    let asked: Vec<(Value, HostMessage)> = host.try_iter().filter(|message| message.method == "resolveTextContent").map(|message| (message.args[0].clone(), message)).collect();
    let files: Vec<(String, String)> = asked
        .iter()
        .map(|(uri, _)| {
            let query: Value = serde_json::from_str(uri["query"].as_str().unwrap()).unwrap();
            assert_eq!((&uri["scheme"], &query["path"]), (&json!("git"), &uri["path"]));
            (uri["path"].as_str().unwrap().to_owned(), query["ref"].as_str().unwrap().to_owned())
        })
        .collect();
    let side = |path: &str, commit: &str| (path.to_owned(), commit.to_owned());
    let mut sorted = files.clone();
    sorted.sort();
    assert_eq!(sorted, [side("/w/b.rs", HEAD), side("/w/src/a.rs", BASE), side("/w/src/a.rs", HEAD)]);
    for (_, message) in asked {
        message.reply.unwrap().send(Ok(json!("text"))).unwrap();
    }
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active_multi_diff().expect("the multi diff editor opens").files.len(), 2));
}

#[gpui::test]
fn a_failed_check_out_is_a_notification(cx: &mut TestAppContext) {
    let fake = Arc::new(Fake::new(|program, args, _| if program == "gh" { Ok(SECRET.into()) } else if args[0] == "status" { Ok(" M a.rs\n".into()) } else { git(args) }, |_, _| (200, graphql(vec![node(2, "Second")], 1, None))));
    let (workbench, _host, cx) = window(fake.clone(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.check_out_pull_request(2, window, cx));
    settle(cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.notifications.model.items[0].message.raw, Problem::DirtyTree.to_string()));
    assert!(fake.commands.lock().unwrap().iter().all(|command| !command.contains("switch") && !command.contains("fetch")));
}

/// In Restricted Mode no program runs and no request leaves.
#[gpui::test]
fn an_untrusted_workspace_runs_nothing(cx: &mut TestAppContext) {
    let fake = signed_in();
    let (workbench, _host, cx) = window(fake.clone(), cx);
    workbench.update(cx, |workbench, _| {
        let startup = Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage::Storage::in_memory(), user_data: Path::new("") };
        workbench.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(storage::Storage::in_memory())), startup);
        assert!(!workbench.workspace_trust.is_trusted());
    });
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    run(&workbench, REFRESH, cx);
    assert!(cx.debug_bounds("pull-requests-message").is_some());
    assert!(fake.commands.lock().unwrap().is_empty() && fake.requests.lock().unwrap().is_empty());
}

/// An answer for another repository's list is dropped, and the container comes back after a restart.
#[gpui::test]
fn another_repository_starts_over_and_the_side_bar_remembers_the_view(cx: &mut TestAppContext) {
    let (workbench, _host, cx) = window(signed_in(), cx);
    run(&workbench, PULL_REQUESTS_CONTAINER, cx);
    workbench.update_in(cx, |workbench, window, cx| {
        let (stale, _) = workbench.pull_requests.list.begin(Load::First);
        drop(workbench.handle_scm_request("$unregisterSourceControl", &[json!(0)], window, cx));
        workbench.update_pull_requests(cx);
        assert!(!workbench.pull_requests.list.apply(stale, Load::First, Ok(Default::default())));
        assert_eq!((&workbench.pull_requests.git, &workbench.pull_requests.session), (&None, &None));
        workbench.store_active_side_bar_container();
        workbench.side_bar_view = SideBarView::Explorer;
        workbench.restore_active_side_bar_container();
        assert_eq!(workbench.side_bar_view, SideBarView::PullRequests);
        assert!(workbench.part_shows_container(Part::SideBar, PULL_REQUESTS_CONTAINER));
    });
}
