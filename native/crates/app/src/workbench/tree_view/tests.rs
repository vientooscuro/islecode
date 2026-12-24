use std::path::Path;
use std::sync::mpsc::Receiver;

use exthost::scan::scan_extension;
use exthost::session::ForwardedRequest;
use gpui::{TestAppContext, VisualTestContext};
use serde_json::{Value, json};

use crate::commands::Outcome;
use crate::host_sync::{HostMessage, HostSync};
use crate::languages::Languages;
use crate::theme::load_theme;
use crate::workbench::Workbench;
use crate::workbench::layout::Part;
use crate::workbench::part_view::CachedPart;

const VIEW: &str = "test.tree";

fn workbench_with<'a>(name: &str, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, Receiver<HostMessage>) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = load_theme(&[themes], "Dark Modern").unwrap();
    let dir = std::env::temp_dir().join(format!("rscode-tree-view-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({ "name": "trees", "publisher": "test", "version": "1.0.0", "engines": { "vscode": "*" },
        "contributes": { "views": { "explorer": [{ "id": VIEW, "name": "Test Tree" }, { "id": "test.hidden", "name": "Hidden", "when": "never" }] } } });
    std::fs::write(dir.join("package.json"), manifest.to_string()).unwrap();
    let extension = scan_extension(&dir, false).unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|_, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), None, Languages::new(&[]), crate::default_settings(), HostSync::new(sender), cx);
        workbench.set_tree_views(&[extension], cx);
        workbench
    });
    drop(workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("workbench.view.explorer", Vec::new(), window, cx)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    (workbench, cx, receiver)
}

fn request(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, method: &str, args: Value) -> Outcome {
    let request = ForwardedRequest { req: 1, proxy: "MainThreadTreeViews", method: method.into(), args: args.as_array().unwrap().clone() };
    let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.handle_host_request(request, window, cx));
    cx.run_until_parked();
    outcome
}

/// The host messages sent since the last call, as `method(args)`; `$getChildren` is answered from `children`.
fn sent(receiver: &Receiver<HostMessage>, cx: &mut VisualTestContext, children: &[(Value, Value)]) -> Vec<String> {
    let answer = |method: &str, args: &[Value]| match method {
        "$getChildren" => children.iter().find(|(parents, _)| args.get(1) == Some(parents)).map_or(Value::Null, |(_, answer)| answer.clone()),
        _ => Value::Null,
    };
    sent_with(receiver, cx, answer).into_iter().map(|(method, args)| format!("{method}({})", Value::Array(args))).collect()
}

/// The host messages sent since the last call, each request answered by `answer`.
fn sent_with(receiver: &Receiver<HostMessage>, cx: &mut VisualTestContext, answer: impl Fn(&str, &[Value]) -> Value) -> Vec<(&'static str, Vec<Value>)> {
    draw(cx);
    let mut sent = Vec::new();
    for message in receiver.try_iter() {
        if let Some(reply) = message.reply {
            let _ = reply.send(Ok(answer(message.method, &message.args)));
        }
        sent.push((message.method, message.args));
    }
    draw(cx);
    sent
}

/// The Explorer lays out its panes and the tree views sync their visibility while the window draws.
fn draw(cx: &mut VisualTestContext) {
    cx.update(|window, cx| drop(window.draw(cx)));
    cx.run_until_parked();
}

fn item(handle: &str, parent: Option<&str>, state: u64) -> Value {
    json!({ "handle": handle, "parentHandle": parent, "label": { "label": handle }, "collapsibleState": state })
}

fn rows(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<(String, usize)> {
    workbench.read_with(cx, |workbench, _| workbench.tree_views.trees[VIEW].rows().into_iter().map(|(item, depth)| (item.handle.clone(), depth)).collect())
}

/// viewContainerModel.ts evaluates a view's `when` against the global context key service, which holds the workbench and
/// trust keys (contextkeys.ts, workspace.contribution.ts) as well as the keys extensions set.
#[gpui::test]
fn a_view_when_reads_the_workbench_and_trust_keys(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = workbench_with("when-keys", cx);
    let dir = std::env::temp_dir().join(format!("rscode-tree-view-{}-when-keys-views", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let views = [("test.state", "workbenchState == empty"), ("test.trusted", "isWorkspaceTrusted"), ("test.never", "workbenchState == folder")];
    let views: Vec<Value> = views.iter().map(|(id, when)| json!({ "id": id, "name": id, "when": when })).collect();
    let manifest = json!({ "name": "when", "publisher": "test", "version": "1.0.0", "engines": { "vscode": "*" }, "contributes": { "views": { "explorer": views } } });
    std::fs::write(dir.join("package.json"), manifest.to_string()).unwrap();
    let extension = scan_extension(&dir, false).unwrap();
    workbench.update(cx, |workbench, cx| workbench.set_tree_views(&[extension], cx));
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.shown_tree_views()), vec!["test.state", "test.trusted"]);
    // Windows cannot remove a folder while the live workbench holds a file in it.
    let _ = std::fs::remove_dir_all(dir);
}

#[gpui::test]
fn a_collapsed_view_fetches_nothing_until_its_pane_expands(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = workbench_with("collapsed", cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.shown_tree_views()), vec![VIEW]);
    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, { "showCollapseAll": false }]));
    assert_eq!(sent(&receiver, cx, &[]), vec![format!("$hasResolve([\"{VIEW}\"])"), format!("$setVisible([\"{VIEW}\",false])")]);
    request(&workbench, cx, "$refresh", json!([VIEW]));
    assert_eq!(sent(&receiver, cx, &[]), Vec::<String>::new(), "treeView.ts: no tree, no fetch");

    workbench.update(cx, |workbench, cx| workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, VIEW, cx));
    let roots = json!([[0, item("a", None, 1), item("b", None, 0)]]);
    let messages = sent(&receiver, cx, &[(Value::Null, roots)]);
    assert!(messages.contains(&format!("$activateByEvent([\"onView:{VIEW}\",0])")), "{messages:?}");
    assert!(messages.contains(&format!("$setVisible([\"{VIEW}\",true])")), "{messages:?}");
    assert!(messages.contains(&format!("$getChildren([\"{VIEW}\",null])")), "{messages:?}");
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0), ("b".into(), 0)]);

    workbench.update(cx, |workbench, cx| workbench.toggle_tree_item(VIEW, "a", cx));
    let messages = sent(&receiver, cx, &[(json!(["a"]), json!([[0, item("a/1", Some("a"), 0)]]))]);
    assert_eq!(messages, vec![format!("$setExpanded([\"{VIEW}\",\"a\",true])"), format!("$getChildren([\"{VIEW}\",[\"a\"]])")]);
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0), ("a/1".into(), 1), ("b".into(), 0)]);

    let renamed = json!([VIEW, { "b": { "handle": "b", "label": { "label": "~~B~~" }, "collapsibleState": 0 } }]);
    request(&workbench, cx, "$refresh", renamed);
    assert_eq!(sent(&receiver, cx, &[]), Vec::<String>::new(), "a changed item with its handle kept is not fetched again");
    assert!(workbench.read_with(cx, |workbench, _| workbench.tree_views.trees[VIEW].items["b"].strikethrough()));
}

/// treeView.ts puts the tree in a ScrollableElement: the pointer over it shows its scrollbar.
#[gpui::test]
fn the_tree_shows_its_scrollbar_under_the_pointer(cx: &mut TestAppContext) {
    let mut roots = vec![json!(0)];
    roots.extend((0..50).map(|index| item(&format!("i{index}"), None, 0)));
    let children = [(Value::Null, json!([roots]))];
    let (workbench, cx, _) = shown_tree("scrollbar", json!({}), &children, false, cx);
    let list = crate::workbench::list_scroll::ListId::Scrollable(VIEW);
    let bounds = workbench.read_with(cx, |workbench, _| workbench.list_scroller(list).bounds());
    cx.simulate_mouse_move(bounds.center(), None, gpui::Modifiers::none());
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.list_hover(list).map(|(over, _)| over)), Some(true));
}

#[gpui::test]
fn reveal_opens_the_view_expands_the_parents_and_selects_the_item(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = workbench_with("reveal", cx);
    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, {}]));
    sent(&receiver, cx, &[]);
    let info = json!({ "item": item("a/1/file", Some("a/1"), 0), "parentChain": [item("a", None, 1), item("a/1", Some("a"), 1)] });
    let outcome = request(&workbench, cx, "$reveal", json!([VIEW, info, { "select": true, "focus": false, "expand": false }]));
    let answers = [
        (Value::Null, json!([[0, item("a", None, 1)]])),
        (json!(["a"]), json!([[0, item("a/1", Some("a"), 1)]])),
        (json!(["a/1"]), json!([[0, item("a/1/file", Some("a/1"), 0)]])),
    ];
    // Each parent is only known once the previous level has answered.
    let mut messages = sent(&receiver, cx, &answers);
    messages.extend(sent(&receiver, cx, &answers));
    messages.extend(sent(&receiver, cx, &answers));
    messages.extend(sent(&receiver, cx, &answers));
    assert_eq!(messages.iter().filter(|message| message.starts_with("$getChildren")).count(), 3, "{messages:?}");
    assert!(messages.contains(&format!("$setSelectionAndFocus([\"{VIEW}\",[\"a/1/file\"],\"a/1/file\"])")), "{messages:?}");
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0), ("a/1".into(), 1), ("a/1/file".into(), 2)]);
    let Outcome::Pending(mut reply) = outcome else { panic!("$reveal waits for the fetches") };
    assert_eq!(reply.try_recv().unwrap(), Some(Ok(Value::Null)));

    let hidden = request(&workbench, cx, "$reveal", json!(["test.hidden", info, {}]));
    let Outcome::Pending(mut reply) = hidden else { panic!() };
    cx.run_until_parked();
    assert_eq!(reply.try_recv().unwrap(), Some(Ok(Value::Null)), "a view whose when is false has no tree to reveal in");
}

/// The tree view expanded, registered with `options`, its items fetched from `children` (by parents, as `sent`).
fn shown_tree<'a>(name: &str, options: Value, children: &[(Value, Value)], has_resolve: bool, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, Receiver<HostMessage>) {
    let (workbench, cx, receiver) = workbench_with(name, cx);
    workbench.update(cx, |workbench, cx| workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, VIEW, cx));
    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, options]));
    let answer = |method: &str, args: &[Value]| match method {
        "$hasResolve" => json!(has_resolve),
        "$getChildren" => children.iter().find(|(parents, _)| args[1] == *parents).map_or(Value::Null, |(_, answer)| answer.clone()),
        _ => Value::Null,
    };
    for _ in 0..3 {
        sent_with(&receiver, cx, answer);
    }
    (workbench, cx, receiver)
}

fn checkbox_item(handle: &str, parent: Option<&str>, state: u64, checked: bool) -> Value {
    let mut item = item(handle, parent, state);
    item["checkbox"] = json!({ "isChecked": checked });
    item
}

/// checkbox.ts `TreeItemCheckbox`: a click toggles the box, cascades to the parent (`setCascadingCheckboxUpdates`)
/// and tells the host (`$changeCheckboxState`); the row is selected, but neither toggles nor runs its command.
#[gpui::test]
fn a_checkbox_click_sends_the_changed_states_and_selects_the_row(cx: &mut TestAppContext) {
    let children = [(Value::Null, json!([[0, checkbox_item("a", None, 2, false)]])), (json!(["a"]), json!([[0, checkbox_item("a/1", Some("a"), 0, false), checkbox_item("a/2", Some("a"), 0, true)]]))];
    let (workbench, cx, receiver) = shown_tree("checkbox", json!({}), &children, false, cx);
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0), ("a/1".into(), 1), ("a/2".into(), 1)]);

    let checkbox = cx.debug_bounds("tree-checkbox-a/1").expect("a/1 draws its checkbox").center();
    cx.simulate_click(checkbox, gpui::Modifiers::none());
    assert_eq!(sent(&receiver, cx, &[]), vec![
        format!("$changeCheckboxState([\"{VIEW}\",[{{\"treeItemHandle\":\"a/1\",\"newState\":true}},{{\"treeItemHandle\":\"a\",\"newState\":true}}]])"),
        format!("$setSelectionAndFocus([\"{VIEW}\",[\"a/1\"],\"a/1\"])"),
    ]);
    let checked = workbench.read_with(cx, |workbench, _| ["a", "a/1", "a/2"].map(|handle| workbench.tree_views.trees[VIEW].items[handle].checked()));
    assert_eq!(checked, [Some(true); 3]);

    let parent = cx.debug_bounds("tree-row-a").unwrap().center();
    cx.simulate_click(parent, gpui::Modifiers::none());
    assert_eq!(sent(&receiver, cx, &[]), vec![format!("$setSelectionAndFocus([\"{VIEW}\",[\"a\"],\"a\"])")], "an item with a checkbox expands by its twistie only");
}

/// views.ts `ResolvableTreeItem`: the hover of an item without a tooltip shows "Loading..." while `$resolve` runs,
/// then the resolved tooltip; a click on an item without a command resolves it and runs the resolved one.
#[gpui::test]
fn an_item_resolves_its_tooltip_on_hover_and_its_command_on_click(cx: &mut TestAppContext) {
    let roots = [(Value::Null, json!([[0, item("a", None, 0), item("b", None, 0)]]))];
    let (workbench, cx, receiver) = shown_tree("resolve", json!({}), &roots, true, cx);
    let ran = std::rc::Rc::new(std::cell::Cell::new(false));
    let flag = ran.clone();
    workbench.update(cx, |workbench, _| {
        workbench.commands.register("test.resolved", move |_, _, _, _| {
            flag.set(true);
            Outcome::done()
        })
    });
    let shown = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.hovers.shown_text().map(str::to_owned));

    let (a, b) = (cx.debug_bounds("tree-row-a").unwrap().center(), cx.debug_bounds("tree-row-b").unwrap().center());
    cx.simulate_mouse_move(a, None, gpui::Modifiers::none());
    cx.executor().advance_clock(std::time::Duration::from_millis(1500));
    cx.run_until_parked();
    assert_eq!(shown(cx).as_deref(), Some("Loading..."));
    let resolved = sent_with(&receiver, cx, |method, _| if method == "$resolve" { json!({ "handle": "a", "tooltip": "Resolved A" }) } else { Value::Null });
    assert_eq!(resolved, vec![("$resolve", vec![json!(VIEW), json!("a")])]);
    assert_eq!(shown(cx).as_deref(), Some("Resolved A"));

    cx.simulate_click(b, gpui::Modifiers::none());
    let messages = sent_with(&receiver, cx, |method, _| if method == "$resolve" { json!({ "handle": "b", "command": { "id": "test.resolved" } }) } else { Value::Null });
    assert!(messages.contains(&("$resolve", vec![json!(VIEW), json!("b")])), "{messages:?}");
    assert!(ran.get(), "resolveCommand runs the command $resolve gave");
}

/// A tap can bring the pointer to a row and press it between two frames.
#[gpui::test]
fn a_move_and_a_click_within_one_frame_reach_the_row(cx: &mut TestAppContext) {
    let mut command = item("a", None, 0);
    command["command"] = json!({ "id": "test.clicked", "title": "Open" });
    let roots = [(Value::Null, json!([[0, command, item("b", None, 0)]]))];
    let (workbench, cx, _receiver) = shown_tree("tap", json!({}), &roots, false, cx);
    let ran = std::rc::Rc::new(std::cell::Cell::new(0));
    let count = ran.clone();
    workbench.update(cx, |workbench, _| {
        workbench.commands.register("test.clicked", move |_, _, _, _| {
            count.set(count.get() + 1);
            Outcome::done()
        })
    });
    let position = cx.debug_bounds("tree-row-a").unwrap().center();
    cx.update(|window, cx| {
        let (button, modifiers) = (gpui::MouseButton::Left, gpui::Modifiers::none());
        window.dispatch_event(gpui::PlatformInput::MouseMove(gpui::MouseMoveEvent { position, pressed_button: None, modifiers }), cx);
        window.dispatch_event(gpui::PlatformInput::MouseDown(gpui::MouseDownEvent { button, position, modifiers, click_count: 1, first_mouse: false }), cx);
        window.dispatch_event(gpui::PlatformInput::MouseUp(gpui::MouseUpEvent { button, position, modifiers, click_count: 1 }), cx);
    });
    cx.run_until_parked();
    assert_eq!(ran.get(), 1);
}

/// treeView.ts `CustomTreeViewDragAndDrop`: a row dragged onto another asks the host for the drag's data
/// (`$handleDrag`), then drops the tree's own type with the source items and that data on the target (`$handleDrop`).
#[gpui::test]
fn a_row_dragged_onto_another_sends_handle_drag_then_handle_drop(cx: &mut TestAppContext) {
    let roots = [(Value::Null, json!([[0, item("a", None, 0), item("b", None, 0)]]))];
    let tree_mime = format!("application/vnd.code.tree.{VIEW}");
    let options = json!({ "hasHandleDrag": true, "hasHandleDrop": true, "dropMimeTypes": [tree_mime], "dragMimeTypes": ["text/x-test"] });
    let (_workbench, cx, receiver) = shown_tree("drag", options, &roots, false, cx);
    let (a, b) = (cx.debug_bounds("tree-row-a").unwrap().center(), cx.debug_bounds("tree-row-b").unwrap().center());

    cx.simulate_mouse_down(a, gpui::MouseButton::Left, gpui::Modifiers::none());
    cx.simulate_mouse_move(a + gpui::point(gpui::px(0.), gpui::px(5.)), gpui::MouseButton::Left, gpui::Modifiers::none());
    let transfer = json!({ "items": [["text/x-test", { "id": "1", "asString": "payload" }]] });
    let dragged = sent_with(&receiver, cx, |method, _| if method == "$handleDrag" { transfer.clone() } else { Value::Null });
    let [("$handleDrag", args)] = dragged.as_slice() else { panic!("{dragged:?}") };
    assert_eq!(args[..2], [json!(VIEW), json!(["a"])]);
    let uuid = args[2].clone();

    cx.simulate_mouse_move(b, gpui::MouseButton::Left, gpui::Modifiers::none());
    cx.simulate_mouse_up(b, gpui::MouseButton::Left, gpui::Modifiers::none());
    let dropped = sent_with(&receiver, cx, |_, _| Value::Null);
    let [("$handleDrop", args)] = dropped.as_slice() else { panic!("{dropped:?}") };
    let items: Vec<(&str, &str)> = args[2]["items"].as_array().unwrap().iter().map(|item| (item[0].as_str().unwrap(), item[1]["asString"].as_str().unwrap())).collect();
    assert_eq!(items, [(tree_mime.as_str(), format!("{{\"id\":\"{VIEW}\",\"itemHandles\":[\"a\"]}}").as_str()), ("text/x-test", "payload")]);
    assert_eq!([&args[0], &args[3], &args[5], &args[6], &args[7]], [&json!(VIEW), &json!("b"), &uuid, &json!(VIEW), &json!(["a"])]);
}

#[test]
fn a_markdown_message_turns_lone_links_into_buttons() {
    use super::MessageLine::*;
    let lines = super::message_lines("Intro [docs](https://e.com)\n[$(github) Publish](command:a.b \"Tip\")\n[Other](command:c)\n\n[Last](command:d)");
    let button = |label: &str, href: &str, title: Option<&str>, secondary| Button { label: label.into(), href: href.into(), title: title.map(str::to_owned), secondary };
    assert_eq!(lines, vec![Markdown("Intro [docs](https://e.com)"), button("$(github) Publish", "command:a.b", Some("Tip"), false), button("Other", "command:c", None, true), Markdown(""), button("Last", "command:d", None, false)]);
}

/// treeView.ts `TreeViewPane.shouldShowWelcome`: an empty tree without a message shows the view's `viewsWelcome`
/// content in place of the tree and its no-provider message; items or a message hide it.
#[gpui::test]
fn an_empty_tree_without_a_message_shows_its_welcome_content(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = workbench_with("welcome", cx);
    let welcome = json!({ "contributes": { "viewsWelcome": [{ "view": VIEW, "contents": "[$(github) Add Account](command:test.add)" }] } });
    workbench.update(cx, |workbench, cx| {
        workbench.extensions = vec![exthost::scan::ScannedExtension { id: "test.trees".into(), location: "/x".into(), description: welcome.into() }];
        workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, VIEW, cx);
    });
    draw(cx);
    assert!(cx.debug_bounds("codicon-github").is_some());
    assert!(cx.debug_bounds("tree-message-test.tree").is_none(), "viewPane.ts hides the pane body's other children");

    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, {}]));
    sent(&receiver, cx, &[(Value::Null, json!([[0]]))]);
    assert!(cx.debug_bounds("codicon-github").is_some(), "a provider whose tree is empty");
    request(&workbench, cx, "$setMessage", json!([VIEW, "Signed out"]));
    draw(cx);
    assert!(cx.debug_bounds("codicon-github").is_none());
    assert!(cx.debug_bounds("tree-message-test.tree").is_some());
    request(&workbench, cx, "$setMessage", json!([VIEW, ""]));
    request(&workbench, cx, "$refresh", json!([VIEW]));
    sent(&receiver, cx, &[(Value::Null, json!([[0, item("a", None, 0)]]))]);
    assert!(cx.debug_bounds("codicon-github").is_none());
    assert!(cx.debug_bounds("tree-row-a").is_some());
    request(&workbench, cx, "$refresh", json!([VIEW]));
    draw(cx);
    assert!(cx.debug_bounds("codicon-github").is_none(), "a refresh keeps the tree until the new roots arrive");
}

/// treeView.ts `TreeDataSource.getChildren`: a failed `$getChildren` leaves the roots unresolved instead of empty,
/// so the view asks for them again when it shows, rather than staying empty for the rest of the window's life; a
/// redraw on its own asks nothing.
#[gpui::test]
fn a_failed_root_fetch_is_asked_again_when_the_view_shows(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = workbench_with("failed-roots", cx);
    workbench.update(cx, |workbench, cx| workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, VIEW, cx));
    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, {}]));
    // Three draws with every `$getChildren` rejected, as a provider whose account is signed out answers.
    let mut asked: Vec<&'static str> = Vec::new();
    for _ in 0..3 {
        draw(cx);
        for message in receiver.try_iter() {
            if let Some(reply) = message.reply {
                let _ = reply.send(if message.method == "$getChildren" { Err(json!({ "message": "No account" })) } else { Ok(Value::Null) });
            }
            asked.push(message.method);
        }
        draw(cx);
    }
    assert_eq!(asked.iter().filter(|method| **method == "$getChildren").count(), 1, "the failed fetch is not asked again on every frame: {asked:?}");
    let notified = workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect::<Vec<_>>());
    assert_eq!(notified, vec!["No account".to_string()]);
    assert!(workbench.read_with(cx, |workbench, _| workbench.tree_views.trees[VIEW].roots.is_none()), "the failed fetch leaves the roots unresolved");

    workbench.update(cx, |workbench, cx| workbench.set_part_hidden(crate::workbench::layout::Part::SideBar, true, cx));
    draw(cx);
    workbench.update(cx, |workbench, cx| workbench.set_part_hidden(crate::workbench::layout::Part::SideBar, false, cx));
    let messages = sent(&receiver, cx, &[(Value::Null, json!([[0, item("a", None, 0)]]))]);
    assert!(messages.contains(&format!("$getChildren([\"{VIEW}\",null])")), "the view that shows again fetches its roots: {messages:?}");
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0)]);
}

/// viewsExtensionPoint.ts `isValidViewsContainer`, `addViews` and `isValidViewDescriptors` collector messages.
#[test]
fn invalid_views_and_view_containers_are_extension_messages() {
    use crate::notifications::Severity::{Error, Warning};
    let extension = |id: &str, contributes: Value| exthost::scan::ScannedExtension { id: id.into(), location: "/x".into(), description: json!({ "contributes": contributes }).into() };
    let first = extension("test.view-messages", json!({
        "viewsContainers": {
            "activitybar": [{ "id": "good", "title": "Good", "icon": "$(beaker)" }],
            "panel": [{ "id": "bad id", "title": "Bad", "icon": "x.svg" }],
            "secondarySidebar": [{ "id": "untitled", "title": " ", "icon": "x.svg" }],
            "other": {},
        },
        "views": {
            "good": [{ "id": "test.one", "name": "One" }, { "id": "test.one", "name": "Again" }, { "id": "test.web", "name": "Web", "type": "webview" }, { "id": "test.odd", "name": "Odd", "type": "grid" }],
            "untitled": [{ "id": "test.two", "name": "Two" }],
            "missing": [{ "id": "test.moved", "name": "Moved" }],
            "explorer": [{ "id": "outline", "name": "Outline" }],
            "test": [{ "id": "test.three", "name": 3 }],
            "scm": [{ "id": "test.four", "name": "Four", "visibility": "open" }],
            "debug": { "id": "test.five" },
            "remote": [{ "id": "test.remote", "name": "Remote" }],
        },
    }));
    let second = extension("test.view-messages-2", json!({ "views": { "explorer": [{ "id": "test.one", "name": "Elsewhere" }, { "id": "test.seven", "name": "Seven" }], "scm": [{ "id": "test.six", "name": "Six", "when": true }] } }));
    let views = super::contributed_views(&[first, second]);
    let shown: Vec<(&str, &str)> = views.iter().map(|view| (view.id, view.container.as_str())).collect();
    assert_eq!(shown, [("test.one", "good"), ("test.web", "good"), ("test.two", "untitled"), ("test.moved", "explorer"), ("test.seven", "explorer")]);
    let messages = crate::perf::messages;
    let expected = |messages: &[(crate::notifications::Severity, &str)]| messages.iter().map(|(severity, message)| (*severity, message.to_string())).collect::<Vec<_>>();
    assert_eq!(messages("test.view-messages"), expected(&[
        (Error, "property `id` is mandatory and must be of type `string` with non-empty value. Only alphanumeric characters, '_', and '-' are allowed."),
        (Warning, "property `title` is mandatory and must be of type `string` with non-empty value"),
        (Error, "views containers must be an array"),
        (Error, "Cannot register multiple views with same id `test.one`"),
        (Error, "Unknown view type `grid`."),
        (Warning, "View container 'missing' does not exist and all views registered to it will be added to 'Explorer'."),
        (Error, "A view with id `outline` is already registered."),
        (Error, "property `name` is mandatory and must be of type `string`"),
        (Error, "property `visibility` can be omitted or must be one of visible, hidden, collapsed"),
        (Error, "views must be an array"),
        (Warning, "View container 'remote' requires 'enabledApiProposals: [\"contribViewsRemote\"]' to be added to 'Remote'."),
    ]));
    assert_eq!(messages("test.view-messages-2"), expected(&[
        (Error, "Cannot register multiple views with same id `test.one`"),
        (Error, "property `when` can be omitted or must be of type `string`"),
    ]));
}

/// treeView.ts `refresh` and `elementsToRefresh`: a refresh that arrives while the view's tree is hidden is fetched
/// when the tree shows again. Without it a tree whose roots came back empty stays empty, and the view keeps the
/// welcome content `TreeViewPane.shouldShowWelcome` draws over it (rscode#533).
#[gpui::test]
fn a_refresh_that_arrives_while_the_tree_is_hidden_is_fetched_when_it_shows(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = workbench_with("refresh-hidden", cx);
    request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, {}]));
    sent(&receiver, cx, &[]);

    // The first root fetch of the shown view answers with no items: `has_roots` is false, so the view draws its
    // welcome content instead of the tree.
    workbench.update(cx, |workbench, cx| workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, VIEW, cx));
    let messages = sent(&receiver, cx, &[(Value::Null, json!([[0]]))]);
    assert!(messages.contains(&format!("$getChildren([\"{VIEW}\",null])")), "{messages:?}");
    assert!(workbench.read_with(cx, |workbench, _| !workbench.tree_views.trees[VIEW].has_roots), "the tree is empty");
    assert!(rows(&workbench, cx).is_empty());

    // The side bar hides, so the tree hides with it, and the extension's data changes while it is hidden.
    let toggle = |cx: &mut VisualTestContext| {
        drop(workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("workbench.action.toggleSidebarVisibility", Vec::new(), window, cx)));
        draw(cx);
    };
    toggle(cx);
    let messages = sent(&receiver, cx, &[]);
    assert!(messages.contains(&format!("$setVisible([\"{VIEW}\",false])")), "{messages:?}");
    request(&workbench, cx, "$refresh", json!([VIEW]));
    assert_eq!(sent(&receiver, cx, &[]), Vec::<String>::new(), "a hidden tree fetches nothing yet");

    toggle(cx);
    let messages = sent(&receiver, cx, &[(Value::Null, json!([[0, item("a", None, 0)]]))]);
    assert!(messages.contains(&format!("$getChildren([\"{VIEW}\",null])")), "the waiting refresh is fetched when the tree shows: {messages:?}");
    assert_eq!(rows(&workbench, cx), vec![("a".into(), 0)]);
    assert!(workbench.read_with(cx, |workbench, _| workbench.tree_views.trees[VIEW].has_roots), "the tree has items, so the welcome content gives way");
}

/// mainThreadTreeViews.test.ts: a failed group has no children, and other groups keep their indices.
#[gpui::test]
fn get_children_batch_only_fails_the_parents_whose_children_could_not_be_fetched(cx: &mut TestAppContext) {
    let children = [
        (Value::Null, json!([[0, item("p1", None, 2), item("p2", None, 2), item("p3", None, 2), item("canceled", None, 2)]])),
        (json!(["p1", "p2", "p3", "canceled"]), json!([[0, item("child1", Some("p1"), 0)], {"index": 1, "message": "Expected failure"}, [2, item("child3", Some("p3"), 0)]])),
    ];
    let (workbench, cx, _) = shown_tree("batch", json!({}), &children, false, cx);
    workbench.read_with(cx, |workbench, _| {
        let children = &workbench.tree_views.trees[VIEW].children;
        assert_eq!(children["p1"], ["child1"]);
        assert!(children["p2"].is_empty());
        assert_eq!(children["p3"], ["child3"]);
        assert!(children["canceled"].is_empty());
        assert_eq!(workbench.notifications.model.items.iter().map(|item| item.message.raw.as_str()).collect::<Vec<_>>(), ["Expected failure"]);
    });
}

/// treeview.test.ts #307375: show the view before registration, then drop on the empty tree.
#[gpui::test]
fn an_empty_tree_shown_before_its_drop_controller_accepts_drops(cx: &mut TestAppContext) {
    for message in [None, Some("Drop files here")] {
        let (workbench, cx, receiver) = workbench_with(if message.is_some() { "drop-message" } else { "drop-empty" }, cx);
        workbench.update(cx, |workbench, cx| {
            workbench.tree_views.views.iter_mut().find(|view| view.id == "test.hidden").unwrap().when = None;
            cx.notify();
        });
        draw(cx); // Lay out the second pane before expanding it as the drag source.
        workbench.update(cx, |workbench, cx| {
            for view in [VIEW, "test.hidden"] {
                workbench.expand_pane(crate::workbench::view_panes::PaneContainer::Explorer, view, cx);
            }
        });
        draw(cx);
        assert!(cx.debug_bounds("tree-message-test.tree").is_some());
        if let Some(message) = message {
            request(&workbench, cx, "$setMessage", json!([VIEW, message]));
        }
        request(&workbench, cx, "$registerTreeViewDataProvider", json!([VIEW, {"hasHandleDrop": true, "dropMimeTypes": ["text/uri-list"]}]));
        request(&workbench, cx, "$registerTreeViewDataProvider", json!(["test.hidden", {"hasHandleDrag": true, "dragMimeTypes": ["text/uri-list"]}]));
        let fetched = sent_with(&receiver, cx, |method, args| match method {
            "$getChildren" if args[0] == VIEW => json!([[0]]),
            "$getChildren" => json!([[0, item("source", None, 0)]]),
            _ => Value::Null,
        });
        assert_eq!(cx.debug_bounds("tree-message-test.tree").is_some(), message.is_some());
        draw(cx);
        let source = cx.debug_bounds("tree-row-source").unwrap_or_else(|| panic!("{fetched:?}")).center();
        let target = workbench.read_with(cx, |workbench, _| workbench.scrollable_handle(VIEW).bounds().center());
        cx.simulate_mouse_down(source, gpui::MouseButton::Left, gpui::Modifiers::none());
        cx.simulate_mouse_move(source + gpui::point(gpui::px(0.), gpui::px(5.)), gpui::MouseButton::Left, gpui::Modifiers::none());
        sent_with(&receiver, cx, |_, _| Value::Null);
        cx.simulate_mouse_move(target, gpui::MouseButton::Left, gpui::Modifiers::none());
        cx.simulate_mouse_up(target, gpui::MouseButton::Left, gpui::Modifiers::none());
        let dropped = sent_with(&receiver, cx, |_, _| Value::Null);
        let [("$handleDrop", args)] = dropped.as_slice() else { panic!("{dropped:?}") };
        assert_eq!(args[0], VIEW);
        assert!(args[3].is_null());
    }
}

/// treeView.ts `TreeRenderer.renderElement`: the file icon theme draws a `folder`/`file` theme icon only with a resource; without one it is the codicon.
#[gpui::test]
fn a_folder_theme_icon_without_a_resource_draws_the_codicon(cx: &mut TestAppContext) {
    let (workbench, cx, _) = workbench_with("folder-icon", cx);
    let item = |dto: Value| crate::custom_tree::TreeItem { handle: "a".into(), parent: None, collapsible: crate::custom_tree::Collapsible::None, dto, resolved: false };
    let foreground = gpui::rgba(0xffffffff);
    let drawn = |dto: Value, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.tree_item_icon(&item(dto), false, foreground).is_some());
    assert!(drawn(json!({ "themeIcon": { "id": "folder" } }), cx));
    assert!(drawn(json!({ "themeIcon": { "id": "file" } }), cx));
}

/// treeView.ts `URI.revive(icon)`: a file icon URI is opened through its `fsPath`, other schemes keep their `path`.
#[test]
fn a_file_icon_uri_is_opened_through_its_fs_path() {
    let file = json!({ "scheme": "file", "authority": "server", "path": "/share/icon.svg" });
    assert_eq!(super::icon_file_path(&file).unwrap(), crate::uri::json_fs_path(&file));
    assert_ne!(super::icon_file_path(&file).unwrap(), "/share/icon.svg");
    let windows = json!({ "scheme": "file", "path": "/c:/dir/icon.svg" });
    if cfg!(windows) {
        assert_eq!(super::icon_file_path(&windows).unwrap(), "c:\\dir\\icon.svg");
    }
    assert_eq!(super::icon_file_path(&json!({ "scheme": "https", "path": "/icon.svg" })).unwrap(), "/icon.svg");
    assert_eq!(super::icon_file_path(&json!({ "scheme": "file" })), None);
}

#[gpui::test]
fn xcode_navigation_issues_reveal_offscreen_rows_and_collapse_from_keyboard(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, shown, xcode_project};
    let folder = Folder::new("xcode-issues");
    let (wb, cx) = xcode_project(&folder, cx);
    let id = "rscode.xcode.issues";
    wb.update(cx, |wb, _| {
        let tree = wb.tree_views.trees.entry(id.into()).or_default();
        tree.has_provider = true;
        tree.set_children(None, vec![json!({"handle": "app", "label": {"label": "App"}, "collapsibleState": 2, "contextValue": "xcodeIssueGroup.warning"})]);
        let issues = (0..500).map(|i| json!({"handle": format!("issue-{i}"), "label": {"label": format!("Warning {i}")}, "contextValue": "xcodeIssue.warning"})).collect();
        tree.set_children(Some("app"), issues);
    });
    click("xcode-tab-issues", cx);
    assert!(shown(cx, "tree-row-issue-0").is_some());
    assert!(shown(cx, "tree-row-issue-499").is_none());
    cx.simulate_keystrokes("end");
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.tree_views.trees[id].focus.clone()).as_deref(), Some("issue-499"));
    assert!(shown(cx, "tree-row-issue-499").is_some());
    cx.simulate_keystrokes("left left");
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.tree_views.trees[id].indexed_rows().len()), 1);
    assert!(shown(cx, "tree-row-app").is_some());
    cx.simulate_keystrokes("right");
    cx.run_until_parked();
    assert!(shown(cx, "tree-row-issue-0").is_some());
}

/// The files of the Issues list keep an explicit collapse through refreshes, also when the next one comes before the
/// children of the last.
#[test]
fn xcode_issue_files_stay_collapsed_across_refreshes() {
    use super::xcode::preserve_collapsed;
    let mut tree = crate::custom_tree::CustomTree::default();
    let refresh = |tree: &mut crate::custom_tree::CustomTree, parent: Option<&str>, mut items: Vec<Value>| {
        preserve_collapsed(tree, parent, &mut items);
        tree.set_children(parent, items);
    };
    let files = || vec![item("a", Some("app"), 2), item("b", Some("app"), 2)];
    refresh(&mut tree, None, vec![item("app", None, 2)]);
    refresh(&mut tree, Some("app"), files());
    assert!(tree.expanded.contains("a") && tree.expanded.contains("b"));
    tree.expanded.remove("a");
    refresh(&mut tree, None, vec![item("app", None, 2)]);
    refresh(&mut tree, None, vec![item("app", None, 2)]);
    refresh(&mut tree, Some("app"), files());
    assert!(!tree.expanded.contains("a") && tree.expanded.contains("b"));
    tree.expanded.insert("a".into());
    refresh(&mut tree, None, vec![item("app", None, 2)]);
    refresh(&mut tree, Some("app"), files());
    assert!(tree.expanded.contains("a"));
    tree.expanded.remove("a");
    refresh(&mut tree, None, vec![item("other", None, 2)]);
    assert!(tree.collapsed.is_empty());
}

#[gpui::test]
fn xcode_navigation_issue_files_nest_and_move_from_keyboard(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, shown, xcode_project};
    let folder = Folder::new("xcode-issue-files");
    let (wb, cx) = xcode_project(&folder, cx);
    let id = "rscode.xcode.issues";
    wb.update(cx, |wb, _| {
        let tree = wb.tree_views.trees.entry(id.into()).or_default();
        tree.has_provider = true;
        let row = |handle: &str, state: u64, context: &str| json!({"handle": handle, "label": {"label": handle}, "collapsibleState": state, "contextValue": context});
        tree.set_children(None, vec![row("app", 2, "xcodeIssueGroup.warning")]);
        tree.set_children(Some("app"), vec![row("A.swift", 2, "xcodeIssueFile"), row("B.swift", 2, "xcodeIssueFile")]);
        tree.set_children(Some("A.swift"), vec![row("a1", 0, "xcodeIssue.warning")]);
        tree.set_children(Some("B.swift"), vec![row("b1", 0, "xcodeIssue.warning")]);
    });
    click("xcode-tab-issues", cx);
    assert!(shown(cx, "tree-row-a1").is_some());
    let mut press = |keys: &str| {
        cx.simulate_keystrokes(keys);
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| (wb.tree_views.trees[id].focus.clone().unwrap(), wb.tree_views.trees[id].indexed_rows().len()))
    };
    assert_eq!(press("end"), ("b1".into(), 5));
    assert_eq!(press("left"), ("B.swift".into(), 5));
    assert_eq!(press("left"), ("B.swift".into(), 4));
    assert_eq!(press("left"), ("app".into(), 4));
    assert_eq!(press("right"), ("A.swift".into(), 4));
    assert_eq!(press("right"), ("a1".into(), 4));
}

/// A full refresh drops what the expanded items hold: the new roots ask for the children of those among them, level by
/// level, without another event, and the rows draw.
#[gpui::test]
fn expanded_items_get_their_children_again_after_a_full_refresh(cx: &mut TestAppContext) {
    let roots = json!([[0, item("a", None, 2), item("b", None, 0)]]);
    let level = |parent: &str, state: u64| json!([[0, item(&format!("{parent}/1"), Some(parent), state)]]);
    let children = [(Value::Null, roots), (json!(["a"]), level("a", 2)), (json!(["a/1"]), level("a/1", 0))];
    let (workbench, cx, receiver) = shown_tree("full-refresh", json!({}), &children, false, cx);
    for _ in 0..3 {
        sent(&receiver, cx, &children);
    }
    let all = vec![("a".to_owned(), 0), ("a/1".to_owned(), 1), ("a/1/1".to_owned(), 2), ("b".to_owned(), 0)];
    assert_eq!(rows(&workbench, cx), all);

    // A window that does not draw, as one behind the others, asks too: `sync_tree_views` runs only in a draw. The
    // observer sees each change before the draw it leads to.
    let unasked = std::rc::Rc::new(std::cell::Cell::new(0));
    let seen = unasked.clone();
    let _observer = cx.update(|_, cx| {
        cx.observe(&workbench, move |workbench, cx| {
            let trees = &workbench.read(cx).tree_views;
            let pending = trees.fetches.get(VIEW);
            let missing = trees.trees[VIEW].missing_children();
            seen.set(seen.get() + missing.into_iter().filter(|handle| !pending.is_some_and(|fetches| fetches.contains_key(&Some(handle.clone())))).count());
        })
    });
    request(&workbench, cx, "$refresh", json!([VIEW]));
    let renders = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, cx| workbench.part_view_entity(CachedPart::Grid(Part::SideBar)).expect("the side bar draws").read(cx).renders);
    let before = renders(cx);
    let mut asked = Vec::new();
    while let Ok(message) = receiver.try_recv() {
        if message.method != "$getChildren" {
            continue;
        }
        asked.push(message.args[1].clone());
        let answer = children.iter().find(|(parents, _)| *parents == message.args[1]).unwrap().1.clone();
        let _ = message.reply.unwrap().send(Ok(answer));
        cx.run_until_parked();
    }
    assert_eq!(asked, vec![Value::Null, json!(["a"]), json!(["a/1"])]);
    assert_eq!(rows(&workbench, cx), all);
    assert_eq!(unasked.get(), 0, "children no request is under way for");
    assert!(renders(cx) >= before + 3, "each reply draws the side bar");
}

/// A description set by an extension that does not contribute the view itself comes with an empty title. The view keeps
/// its name at its natural width, beside a message and the actions, in a narrow side bar.
#[gpui::test]
fn a_description_without_a_title_keeps_the_views_name(cx: &mut TestAppContext) {
    let children = [(Value::Null, json!([[0, item("a", None, 0)]]))];
    let (workbench, cx, _receiver) = shown_tree("narrow-title", json!({ "showCollapseAll": true }), &children, false, cx);
    workbench.update(cx, |workbench, cx| {
        workbench.part_grid.grid.as_mut().unwrap().resize(Part::SideBar, 250.);
        cx.notify();
    });
    draw(cx);
    let title = cx.debug_bounds("pane-title-test.tree").expect("the title draws").size.width;
    request(&workbench, cx, "$setTitle", json!([VIEW, "", "0 of 10 reviewed · main and the working tree"]));
    request(&workbench, cx, "$setMessage", json!([VIEW, "Ten files changed."]));
    workbench.update_in(cx, |workbench, window, cx| workbench.focus_pane_header(VIEW, window, cx));
    draw(cx);
    let bounds = ["pane-title-test.tree", "pane-description-test.tree", "pane-actions-test.tree", "pane-header-test.tree"];
    let [kept, description, actions, header] = bounds.map(|selector| cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws")));
    assert_eq!(kept.size.width, title);
    assert!(description.left() >= kept.right() && description.right() <= actions.left(), "{description:?} between {kept:?} and {actions:?}");
    assert!(actions.right() <= header.right());
}

/// paneviewlet.css `.description { flex-shrink: 100000 }`: the title keeps its width and the description ellipsizes in
/// what is left of the header.
#[gpui::test]
fn a_long_description_leaves_the_panes_title_whole(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = shown_tree("description", json!({}), &[(Value::Null, json!([[0, item("a", None, 0)]]))], false, cx);
    let mut describe = |description: &str| {
        workbench.update(cx, |workbench, cx| {
            workbench.tree_views.trees.get_mut(VIEW).unwrap().description = Some(description.to_owned());
            cx.notify();
        });
        draw(cx);
        ["pane-title-test.tree", "pane-description-test.tree", "pane-header-test.tree"].map(|selector| cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} draws")))
    };
    let [title, short, _] = describe("1");
    let [cut_title, long, header] = describe(&"0 of 10 files reviewed ".repeat(20));
    assert_eq!(cut_title, title);
    assert!(short.size.width < long.size.width && long.right() <= header.right(), "{long:?} in {header:?}");
}

/// treeView.ts `getResourceContextActions`: the row's context menu leaves out the `inline` groups, which are its buttons.
#[gpui::test]
fn an_items_context_menu_leaves_out_its_inline_actions(cx: &mut TestAppContext) {
    use crate::menus::{Entry, MenuAction, MenuId, MenuItem};
    let roots = [(Value::Null, json!([[0, item("a", None, 0)]]))];
    let (workbench, cx, _receiver) = shown_tree("inline-actions", json!({}), &roots, false, cx);
    workbench.update(cx, |workbench, _| {
        for (id, group) in [("test.inline", "inline"), ("test.open", "navigation")] {
            let entry = Entry::Command { id: id.into(), precondition: None, toggled: None, alt: None };
            workbench.menus.push(MenuItem { menu: MenuId::ViewItemContext, entry, title: id.into(), group: group.into(), order: 1., when: None });
        }
    });
    let row = cx.debug_bounds("tree-row-a").unwrap().center();
    cx.simulate_mouse_down(row, gpui::MouseButton::Right, gpui::Modifiers::none());
    workbench.read_with(cx, |workbench, _| {
        let actions = &workbench.context_menu.as_ref().expect("the menu opens").levels[0].actions;
        assert!(matches!(&actions[..], [MenuAction::Command { id, .. }] if id == "test.open"), "{actions:?}");
    });
}
