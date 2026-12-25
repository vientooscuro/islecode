use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use gpui::{Bounds, Modifiers, MouseButton, Pixels, Refineable as _, Styled as _, TestAppContext, VisualTestContext, px};
use serde_json::{Value, json};

use super::super::list_scroll::ListId;
use super::super::layout::{ISLANDS_GAP, ISLANDS_STRIPE_WIDTH, ISLANDS_TOP_GAP, Part};
use super::super::output_view::OUTPUT_VIEW_ID;
use super::super::part_grid::TOGGLE_FULL_WIDTH_PANEL;
use super::super::part_grid::tests::{Stores, open, stores};
use super::super::themes::HostColorScheme;
use super::{PANEL_STRIPE, PRISM_WAVE, STATUS_BAR_HEIGHT, StripeState, TITLE_BAR_HEIGHT, branch_name, editor_entry_rank, project_color, project_initials};
use crate::commands::Outcome;
use crate::host_sync::HostSync;
use crate::languages::Languages;
use crate::menus::MenuAction;
use crate::workbench::Workbench;

pub(in crate::workbench) struct Folder(pub(in crate::workbench) std::path::PathBuf);

impl Folder {
    pub(in crate::workbench) fn new(name: &str) -> Folder {
        let root = std::env::temp_dir().join(format!("rscode-islands-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("User")).unwrap();
        std::fs::create_dir_all(root.join("OzmaBot/api")).unwrap();
        std::fs::write(root.join("OzmaBot/api/auth.py"), "import os\n\nname = os.name\n").unwrap();
        Folder(root)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A window on the folder with the design's setting written as the user's; the Output view is the panel's, as the
/// Terminal view would start a shell the test scheduler cannot track.
pub(in crate::workbench) fn window<'a>(folder: &Folder, design: &str, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    window_on(folder, design, &stores(), cx)
}

/// `window` on the storage of an earlier one.
pub(in crate::workbench) fn window_on<'a>(folder: &Folder, design: &str, stores: &Stores, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    stores.workspace.lock().unwrap().set("workbench.panelpart.activepanelid", OUTPUT_VIEW_ID.to_string());
    let (workbench, cx) = open(Some(folder.0.join("OzmaBot")), stores, cx);
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let settings = Settings::load(Registry::with_extensions(&[(extension.id.as_str(), &*extension.description)]), folder.0.join("User"), Some(Workspace::folder(folder.0.join("OzmaBot"))));
    workbench.update(cx, |workbench, _| *workbench.settings.lock().unwrap() = settings);
    set(&workbench, "rscode.design", json!(design), cx);
    (workbench, cx)
}

/// A user setting changed as the settings editor does it: the write, then the workbench's listeners.
pub(in crate::workbench) fn set(workbench: &gpui::Entity<Workbench>, key: &str, value: Value, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| {
        let before = workbench.model_creation_options();
        let change = workbench.settings.lock().unwrap().update_value(key, Some(&value), Target::UserLocal, None, &[]).unwrap();
        workbench.configuration_changed(&change, before, cx);
    });
    cx.run_until_parked();
}

pub(in crate::workbench) fn run(workbench: &gpui::Entity<Workbench>, command: &str, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
    cx.run_until_parked();
}

pub(in crate::workbench) fn shown(cx: &mut VisualTestContext, selector: &str) -> Option<Bounds<Pixels>> {
    cx.all_debug_bounds().into_iter().find(|(name, _)| name == selector).map(|(_, bounds)| bounds)
}

pub(in crate::workbench) fn click(selector: &str, cx: &mut VisualTestContext) {
    let bounds = shown(cx, selector).unwrap_or_else(|| panic!("{selector} shows"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    cx.run_until_parked();
}

fn part(workbench: &gpui::Entity<Workbench>, part: Part, cx: &mut VisualTestContext) -> [f32; 4] {
    workbench.read_with(cx, |workbench, _| workbench.part_grid.grid.as_ref().unwrap().part_bounds(part).unwrap())
}

#[test]
fn a_project_has_the_initials_of_its_words_and_one_color() {
    let initials = ["OzmaBot", "rscode", "my-great-app", "web_client", "HTTPServer", "42", "", "проект Бот"].map(project_initials);
    assert_eq!(initials, ["OB", "R", "MG", "WC", "H", "4", "", "ПБ"]);
    assert_eq!(project_color("OzmaBot"), project_color("OzmaBot"));
    let colors: std::collections::HashSet<String> = ["a", "b", "c", "d", "e", "f"].map(|name| format!("{:?}", project_color(name))).into_iter().collect();
    assert!(colors.len() > 2, "names spread over the colors: {colors:?}");
}

#[test]
fn the_branch_is_the_checkout_command_s_title_without_icon_and_marks() {
    assert_eq!(["$(git-branch) main", "$(git-branch) feature/x*+", "$(git-commit) 1a2b3c4d!", "main", "$(sync~spin)"].map(branch_name), ["main", "feature/x", "1a2b3c4d", "main", ""]);
}

#[test]
fn the_editor_entries_go_caret_line_ending_encoding_indentation() {
    let mut ids = ["status.editor.mode", "status.editor.indentation", "status.editor.encoding", "status.editor.eol", "status.editor.selection"];
    ids.sort_by_key(|id| editor_entry_rank(id));
    assert_eq!(ids, ["status.editor.selection", "status.editor.eol", "status.editor.encoding", "status.editor.indentation", "status.editor.mode"]);
}

/// Without the extension that contributes `rscode.design` the window is upstream's; the setting changes it at once,
/// both ways.
#[gpui::test]
fn the_setting_switches_the_whole_window_without_a_restart(cx: &mut TestAppContext) {
    let folder = Folder::new("switch");
    let stores = stores();
    let (bare, bare_cx) = open(Some(folder.0.join("OzmaBot")), &stores, cx);
    assert!(!bare.read_with(bare_cx, |workbench, _| workbench.islands_design()), "a missing setting is the classic design");
    let height = |selector: &str, cx: &mut VisualTestContext| shown(cx, selector).map(|bounds| f32::from(bounds.size.height));
    assert_eq!((height("titlebar", bare_cx), height("islands-stripe", bare_cx), height("islands-backdrop", bare_cx)), (Some(35.), None, None));

    let (workbench, cx) = window(&folder, "islands", cx);
    let radii = |cx: &mut VisualTestContext| workbench.read_with(cx, |wb, _| (wb.card_radius(), wb.ui_radius(4.)));
    assert_eq!(radii(cx), (12., 6.));
    assert_eq!(height("titlebar", cx), Some(TITLE_BAR_HEIGHT));
    assert!(height("islands-stripe", cx).is_some() && height("islands-backdrop", cx).is_some());
    assert_eq!(part(&workbench, Part::ActivityBar, cx)[2], ISLANDS_STRIPE_WIDTH);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.status_bar_height()), STATUS_BAR_HEIGHT);
    let section = part(&workbench, Part::SideBar, cx)[3];
    assert_eq!(section, f32::from(cx.update(|window, _| window.viewport_size().height)) - TITLE_BAR_HEIGHT - STATUS_BAR_HEIGHT);

    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!((height("titlebar", cx), height("islands-stripe", cx), height("islands-backdrop", cx)), (Some(35.), None, None));
    assert_eq!(radii(cx), (8., 4.));
    assert_eq!(part(&workbench, Part::ActivityBar, cx)[2], 48.);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.status_bar_height()), 28.);

    set(&workbench, "rscode.design", json!("islands"), cx);
    assert_eq!(height("titlebar", cx), Some(TITLE_BAR_HEIGHT));
}

#[gpui::test]
fn a_button_is_a_capsule_in_islands_and_upstreams_in_classic(cx: &mut TestAppContext) {
    let folder = Folder::new("capsule");
    let (workbench, cx) = window(&folder, "islands", cx);
    // The radii of a button, of the parts of a split one, and the text's inset at 26px and where it has more already.
    let look = |cx: &mut VisualTestContext| {
        workbench.read_with(cx, |wb, _| {
            let radii = |mut part: gpui::Div| {
                let bounds = gpui::size(px(80.), px(26.));
                let mut style = gpui::Style::default();
                style.refine(part.style());
                let radii = style.corner_radii.to_pixels(px(16.)).clamp_radii_for_quad_size(bounds);
                (f32::from(radii.top_left), f32::from(radii.bottom_right))
            };
            let button = gpui::div().rounded(px(wb.button_radius(4.)));
            ([radii(button), radii(wb.button_part(gpui::div(), true, false)), radii(wb.button_part(gpui::div(), false, true))], wb.button_padding(8., 26.), wb.button_padding(16., 26.))
        })
    };
    assert_eq!(look(cx), ([(13., 13.), (13., 0.), (0., 13.)], 13., 16.));
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(look(cx), ([(4., 4.), (0., 0.), (0., 0.)], 8., 16.));
}

#[gpui::test]
fn the_title_bar_has_the_project_search_and_manage_in_place_of_the_command_center(cx: &mut TestAppContext) {
    let folder = Folder::new("title");
    let (workbench, cx) = window(&folder, "islands", cx);
    let project = shown(cx, "islands-project").expect("the project shows");
    let badge = shown(cx, "islands-project-badge").expect("with its badge");
    assert_eq!((badge.size.width, badge.size.height), (px(20.), px(20.)));
    assert!(project.contains(&badge.center()));
    assert_eq!(shown(cx, "islands-branch"), None, "no repository, no branch");
    assert_eq!((shown(cx, "command-center-label"), shown(cx, "workbench.action.togglePanel")), (None, None));
    let (search, manage) = (shown(cx, "islands-search").unwrap(), shown(cx, "manage-title").unwrap());
    assert!(search.right() < manage.left(), "search comes before Manage");
    assert_eq!((search.center().y, manage.center().y), (px(TITLE_BAR_HEIGHT / 2.), px(TITLE_BAR_HEIGHT / 2.)));

    click("islands-search", cx);
    assert!(workbench.update(cx, |workbench, _| workbench.quick_inputs.current_mut().is_some()), "the search icon opens Quick Open");
    run(&workbench, "workbench.action.closeQuickOpen", cx);

    set(&workbench, "window.commandCenter", json!(false), cx);
    assert_eq!(shown(cx, "islands-search"), None, "the command center's setting hides its icon");

    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!((shown(cx, "islands-project"), shown(cx, "manage-title")), (None, None));
    assert!(shown(cx, "workbench.action.togglePanel").is_some());
}

#[gpui::test]
fn the_branch_of_the_active_repository_shows_beside_the_project(cx: &mut TestAppContext) {
    let folder = Folder::new("branch");
    std::fs::write(folder.0.join("User/settings.json"), r#"{"window.menuBarVisibility":"hidden"}"#).unwrap();
    let (workbench, cx) = xcode_project(&folder, cx);
    cx.simulate_resize(gpui::size(px(1800.), px(900.)));
    workbench.update_in(cx, |workbench, window, cx| {
        let root = json!({ "scheme": "file", "path": folder.0.join("OzmaBot") });
        workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), root], window, cx);
        let report = json!({ "id": 1, "scheme": "RouteKit", "action": "Build", "completed": 8, "total": 12 });
        drop(workbench.execute_command("_setContext", vec![json!(super::super::build_progress::KEY), report], window, cx));
    });
    let branch_label = |cx: &mut VisualTestContext| shown(cx, "islands-branch-label").unwrap().size.width;
    for name in ["route-preview", "feature/route-navigation-with-offline-waypoints-for-the-current-trip"] {
        workbench.update_in(cx, |workbench, window, cx| {
            let checkout = json!({ "id": "git.checkout", "title": format!("$(git-branch) {name}*"), "tooltip": "Checkout Branch/Tag..." });
            workbench.handle_scm_request("$updateSourceControl", &[json!(0), json!({ "statusBarCommands": [checkout] })], window, cx);
            cx.notify();
        });
        cx.run_until_parked();
        let text = cx.update(|window, _| px(super::super::panel::text_width(name, 13., window)));
        assert!(branch_label(cx) + px(1.) >= text, "{name} fits beside the project");
        assert!(shown(cx, "build-progress-caption").is_some());
    }
    let full_width = branch_label(cx);
    cx.simulate_resize(gpui::size(px(720.), px(600.)));
    cx.run_until_parked();
    assert!(branch_label(cx) < full_width);
    let [project, add, branch, build, scheme] = ["islands-project", "islands-project-add", "islands-branch", "build-progress", "xcode-scheme"]
        .map(|id| shown(cx, id).unwrap());
    assert!(project.right() < add.left() && add.right() < branch.left());
    assert!(branch.right() <= build.left() && build.right() <= scheme.left());
}

/// The branch list of the git extension, and the name box that can follow it, open under the branch chip.
#[gpui::test]
fn the_branch_chip_hosts_the_quick_inputs_of_its_command(cx: &mut TestAppContext) {
    let folder = Folder::new("branch-popover");
    let (workbench, cx) = window(&folder, "islands", cx);
    let (sender, receiver) = futures::channel::oneshot::channel();
    let pending = std::cell::RefCell::new(Some(receiver));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.commands.register("git.checkout", move |_, _, _, _| Outcome::Pending(pending.borrow_mut().take().expect("one checkout")));
        let root = json!({ "scheme": "file", "path": folder.0.join("OzmaBot") });
        workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), root], window, cx);
        let checkout = json!({ "id": "git.checkout", "title": "$(git-branch) main*", "tooltip": "Checkout Branch/Tag..." });
        workbench.handle_scm_request("$updateSourceControl", &[json!(0), json!({ "statusBarCommands": [checkout] })], window, cx);
        cx.notify();
    });
    cx.run_until_parked();
    click("islands-branch", cx);
    let show = |session: i64, params: Value, cx: &mut VisualTestContext| {
        let mut params = params;
        params["id"] = json!(session);
        params["visible"] = json!(true);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.handle_quick_open_request(exthost::session::ForwardedRequest { req: 1, proxy: "MainThreadQuickOpen", method: "$createOrUpdate".into(), args: vec![params] }, window, cx);
        });
        cx.run_until_parked();
    };
    let items = json!([
        { "handle": 0, "label": "Create new branch..." },
        { "type": "separator", "label": "branches" },
        { "handle": 1, "label": "$(git-branch) main", "description": "1 minute ago", "detail": "Ana \u{2022} 7c4ed8f \u{2022} Fix the tide table" },
    ]);
    show(1, json!({ "type": "quickPick", "items": items }), cx);
    let (chip, popover) = (shown(cx, "islands-branch").unwrap(), shown(cx, "popover").expect("the list hangs from the chip"));
    assert!(popover.top() >= chip.bottom() && popover.left() <= chip.left() + px(1.));
    assert_eq!(shown(cx, "popover-row-1").unwrap().size.height, px(46.), "a branch shows its last commit");
    show(2, json!({ "type": "inputBox", "placeholder": "Branch name" }), cx);
    assert!(shown(cx, "popover").is_some(), "the name box opens in the same place");

    run(&workbench, "workbench.action.closeQuickOpen", cx);
    sender.send(Ok(Value::Null)).unwrap();
    cx.run_until_parked();
    show(3, json!({ "type": "inputBox" }), cx);
    let (popover, viewport) = (shown(cx, "popover").unwrap(), cx.update(|window, _| window.viewport_size()));
    assert!((popover.center().x - viewport.width / 2.).abs() <= px(1.), "the command ended, so another extension's input is centered");
}

#[gpui::test]
fn the_branch_popover_opens_folders_of_branches(cx: &mut TestAppContext) {
    let folder = Folder::new("branch-folders");
    let (workbench, cx) = window(&folder, "islands", cx);
    let (_sender, receiver) = futures::channel::oneshot::channel();
    let pending = std::cell::RefCell::new(Some(receiver));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.commands.register("git.checkout", move |_, _, _, _| Outcome::Pending(pending.borrow_mut().take().expect("one checkout")));
        let root = json!({ "scheme": "file", "path": folder.0.join("OzmaBot") });
        workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), root], window, cx);
        let checkout = json!({ "id": "git.checkout", "title": "$(git-branch) main*", "tooltip": "Checkout Branch/Tag..." });
        workbench.handle_scm_request("$updateSourceControl", &[json!(0), json!({ "statusBarCommands": [checkout] })], window, cx);
        cx.notify();
    });
    cx.run_until_parked();
    click("islands-branch", cx);
    let branch = |handle: i64, name: &str| json!({ "handle": handle, "label": format!("$(git-branch) {name}"), "description": "1 day ago", "detail": "Ana" });
    let items = json!([{ "type": "separator", "label": "branches" }, branch(1, "team/one"), branch(2, "team/two"), branch(3, "main")]);
    workbench.update_in(cx, |workbench, window, cx| {
        let params = json!({ "id": 1, "visible": true, "type": "quickPick", "items": items });
        workbench.handle_quick_open_request(exthost::session::ForwardedRequest { req: 1, proxy: "MainThreadQuickOpen", method: "$createOrUpdate".into(), args: vec![params] }, window, cx);
    });
    cx.run_until_parked();
    let rows = |cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            let input = workbench.quick_inputs.current().expect("the popover stays open");
            input.order.iter().map(|row| input.rows[*row].item.label.replace("$(git-branch) ", "")).collect::<Vec<_>>()
        })
    };
    assert_eq!(rows(cx), ["main", "team"], "the checked out branch is first");
    assert!(shown(cx, "popover-folder").is_none());
    click("popover-row-1", cx);
    assert_eq!(rows(cx), ["team/one", "team/two"]);
    let (title, first) = (shown(cx, "popover-folder").unwrap(), shown(cx, "popover-row-0").unwrap());
    assert!(title.bottom() <= first.top());
    cx.simulate_keystrokes("backspace");
    assert_eq!(rows(cx), ["main", "team"]);
    cx.simulate_keystrokes("right");
    assert_eq!(rows(cx), ["team/one", "team/two"], "the folder it left is focused");
    click("popover-folder", cx);
    assert_eq!(rows(cx), ["main", "team"]);
    cx.simulate_input("two");
    assert_eq!(rows(cx), ["team/two"]);
    cx.simulate_keystrokes("backspace");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.quick_inputs.current().unwrap().input_box.value.clone()), "tw", "with text the key edits it");
    let chip = shown(cx, "islands-branch").unwrap();
    cx.simulate_mouse_down(chip.center(), MouseButton::Left, Modifiers::default());
    cx.run_until_parked();
    assert!(shown(cx, "popover").is_some(), "the press alone keeps the list");
    cx.simulate_mouse_up(chip.center(), MouseButton::Left, Modifiers::default());
    cx.run_until_parked();
    assert!(workbench.read_with(cx, |workbench, _| workbench.quick_inputs.current().is_none()), "the click on its button closes the list and runs no second checkout");
}

/// A second click on the button that opened a list closes it, and a third opens it again.
#[gpui::test]
fn a_title_bar_button_toggles_its_list(cx: &mut TestAppContext) {
    let folder = Folder::new("toggle-list");
    let (workbench, cx) = window(&folder, "islands", cx);
    let open = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.quick_inputs.current().is_some());
    for button in ["islands-project", "islands-project-add"] {
        for expected in [true, false, true] {
            click(button, cx);
            assert_eq!(open(cx), expected, "{button}");
        }
        run(&workbench, "workbench.action.closeQuickOpen", cx);
    }
    click("islands-project", cx);
    click("islands-project-add", cx);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.popover_button()), Some(("islands-title", "islands-project-add")), "another button opens its own list");
}

/// The badge names the project's language once the look at its files ends.
#[gpui::test]
fn the_project_badge_shows_the_language_of_the_project(cx: &mut TestAppContext) {
    let folder = Folder::new("language-badge");
    let (workbench, cx) = window(&folder, "islands", cx);
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let theme = extension.description["contributes"]["iconThemes"][0]["id"].as_str().unwrap().to_owned();
    workbench.update(cx, |workbench, cx| {
        workbench.file_icons = Some(crate::file_icons::FileIconTheme::load(&[extension], &theme).unwrap());
        cx.notify();
    });
    cx.run_until_parked();
    let badge = shown(cx, "islands-project-badge").expect("the badge keeps its place");
    assert_eq!(badge.size.width, px(20.));
    let icon = shown(cx, "project-language-icon").expect("the folder's sources are Python");
    assert!(badge.contains(&icon.center()));
}

/// The tabs move to the workbench of the project shown next, also while a look at a folder is under way.
#[gpui::test]
fn a_project_shown_during_the_look_still_learns_the_language(cx: &mut TestAppContext) {
    let folder = Folder::new("language-switch");
    let (workbench, cx) = window(&folder, "islands", cx);
    let other = folder.0.join("OzmaBot/api");
    let moved = workbench.update(cx, |workbench, cx| {
        assert_eq!(workbench.project_language(&other, cx), None);
        std::mem::take(&mut workbench.project_tabs)
    });
    cx.run_until_parked();
    assert_eq!(moved.marks.borrow().get(&other), Some(&Some("a.py")));
}

#[gpui::test]
fn reveal_in_navigator_focuses_the_active_file_in_the_tree(cx: &mut TestAppContext) {
    let folder = Folder::new("reveal");
    let (workbench, cx) = window(&folder, "islands", cx);
    set(&workbench, "explorer.autoReveal", json!(false), cx);
    let file = folder.0.join("OzmaBot/api/auth.py");
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(file.clone(), true, window, cx));
    run(&workbench, "workbench.action.toggleSidebarVisibility", cx);
    assert!(!workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::SideBar)));
    run(&workbench, super::REVEAL_COMMAND, cx);
    workbench.update_in(cx, |workbench, window, _| {
        assert!(workbench.is_part_visible(Part::SideBar) && workbench.explorer.focus.is_focused(window));
        assert_eq!(workbench.folder.as_ref().unwrap().focused.as_deref(), Some(file.as_path()));
    });
}

#[gpui::test]
fn the_cards_stand_apart_on_the_shell(cx: &mut TestAppContext) {
    let folder = Folder::new("cards");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, "workbench.action.togglePanel", cx);
    let [side_bar, editor, panel] = [Part::SideBar, Part::Editor, Part::Panel].map(|shown| part(&workbench, shown, cx));
    assert_eq!(side_bar[0], ISLANDS_STRIPE_WIDTH);
    let margins = workbench.read_with(cx, |workbench, _| {
        let grid = workbench.part_grid.grid.as_ref().unwrap();
        let ([width, height], parts) = (grid.dimensions(), grid.bounds());
        [(Part::SideBar, side_bar), (Part::Editor, editor), (Part::Panel, panel)].map(|(part, rect)| super::super::layout::island_margins(part, rect, &parts, width, height, true))
    });
    assert_eq!(margins[0], [0., ISLANDS_TOP_GAP, 0., 0.]);
    assert_eq!(margins[1], [ISLANDS_GAP, ISLANDS_TOP_GAP, ISLANDS_GAP, 0.]);
    // It starts at the stripe, as the side bar above it.
    assert_eq!(margins[2], [0., ISLANDS_GAP, ISLANDS_GAP, 0.]);
    // Compact density is the classic design's.
    set(&workbench, "window.density.layout", json!("compact"), cx);
    assert_eq!(part(&workbench, Part::SideBar, cx), side_bar);
}

#[gpui::test]
fn the_stripe_opens_and_closes_tool_windows(cx: &mut TestAppContext) {
    let folder = Folder::new("stripe");
    let (workbench, cx) = window(&folder, "islands", cx);
    let state = |cx: &mut VisualTestContext| workbench.update_in(cx, |workbench, window, cx| workbench.stripe_state(workbench.is_part_visible(Part::SideBar), window, cx));
    let explorer = shown(cx, "workbench.view.explorer").expect("the Explorer is at the top");
    assert_eq!((explorer.size.width, explorer.size.height), (px(30.), px(30.)));
    assert_eq!(state(cx), StripeState::Open);
    run(&workbench, "workbench.files.action.focusFilesExplorer", cx);
    assert_eq!(state(cx), StripeState::Focused);
    click("workbench.view.explorer", cx);
    assert_eq!(state(cx), StripeState::Closed, "a click on the open tool window closes it");

    let problems = shown(cx, "rscode.toolWindow.problems").expect("Problems is at the bottom");
    assert!(problems.top() > explorer.bottom());
    let visible = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.panel_view_visible(super::super::problems_view::MARKERS_CONTAINER_ID));
    click("rscode.toolWindow.problems", cx);
    assert!(visible(cx));
    click("rscode.toolWindow.problems", cx);
    assert!(!visible(cx) && !workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::Panel)));
    // The Git tool window is the panel's own; upstream's Graph stays in Source Control.
    run(&workbench, "rscode.toolWindow.git", cx);
    assert!(shown(cx, "git-tab-Log").is_some() && workbench.read_with(cx, |workbench, _| workbench.panel_view_visible(super::super::git_log_view::GIT_CONTAINER)));
    let graph = workbench.read_with(cx, |workbench, _| {
        let view = workbench.movable_view(super::super::view_panes::SCM_HISTORY_VIEW).unwrap();
        workbench.container_location(workbench.view_container(&view))
    });
    assert_eq!(graph, Part::SideBar);
    // The stripe's bottom is an action bar of its own for the keyboard.
    assert!(workbench.read_with(cx, |workbench, _| workbench.drawn_action_bar_extent(PANEL_STRIPE)).is_some());
    // Its context menu is the activity bar's.
    let stripe = shown(cx, "islands-stripe").unwrap();
    cx.simulate_mouse_down(stripe.center(), MouseButton::Right, Modifiers::none());
    cx.run_until_parked();
    assert!(workbench.read_with(cx, |workbench, _| workbench.context_menu.is_some()));
}

#[gpui::test]
fn the_status_bar_shows_the_path_and_the_caret_and_no_breadcrumbs_row(cx: &mut TestAppContext) {
    let folder = Folder::new("status");
    let (workbench, cx) = window(&folder, "islands", cx);
    let file = folder.0.join("OzmaBot/api/auth.py");
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file_in_active_group("file", file, false, window, cx));
    cx.run_until_parked();
    let segments = |cx: &mut VisualTestContext| (0..4).filter_map(|index| shown(cx, &format!("islands-path-{index}"))).collect::<Vec<_>>();
    let path = segments(cx);
    assert_eq!(path.len(), 2, "api > auth.py");
    assert!(path[0].right() < path[1].left());
    let entry = |id: &str, cx: &mut VisualTestContext| shown(cx, &format!("status-bar-entry-{id}")).map(|bounds| bounds.left());
    let order = ["status.rscode.path", "status.editor.selection", "status.editor.eol", "status.editor.encoding", "status.editor.indentation"].map(|id| entry(id, cx).unwrap_or_else(|| panic!("{id} shows")));
    assert!(order.is_sorted(), "{order:?}");
    assert_eq!(entry("status.problems", cx), None, "the stripe counts the problems");
    let breadcrumbs = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.breadcrumbs_visible(workbench.editors.active().unwrap()));
    assert!(!breadcrumbs(cx));
    let tab = shown(cx, "tab-pill-0").map(|bounds| f32::from(bounds.size.height));

    set(&workbench, "rscode.design", json!("classic"), cx);
    assert!(breadcrumbs(cx) && segments(cx).is_empty() && entry("status.problems", cx).is_some());
    set(&workbench, "workbench.experimental.modernUIEditorTabStyle", json!("pill"), cx);
    assert_eq!(shown(cx, "tab-pill-0").map(|bounds| f32::from(bounds.size.height)), Some(24.));
    set(&workbench, "rscode.design", json!("islands"), cx);
    assert_eq!(shown(cx, "tab-pill-0").map(|bounds| f32::from(bounds.size.height)), Some(28.));
    assert!(tab.is_none_or(|height| height == 28.));
}

/// A fresh profile uses Glass unless the user chooses a theme or lets the system pick the variant.
#[gpui::test]
fn the_extension_s_defaults_choose_its_theme_until_the_user_does(cx: &mut TestAppContext) {
    let folder = Folder::new("theme");
    let extensions = crate::scan_system_extensions(std::path::Path::new(env!("VSCODE_SRC"))).unwrap();
    let load = |user: Value| {
        std::fs::write(folder.0.join("User/settings.json"), user.to_string()).unwrap();
        let described: Vec<(&str, &Value)> = extensions.iter().map(|extension| (extension.id.as_str(), &*extension.description)).collect();
        Settings::load(Registry::with_extensions(&described), folder.0.join("User"), None)
    };
    let explicit = load(json!({
        "workbench.colorTheme": "Dark Modern",
        "editor.semanticHighlighting.enabled": false,
        "rscode.semanticHighlighting.enabled": false
    }));
    let host = HostColorScheme::default();
    assert_eq!(crate::settings_theme(&extensions, &explicit, host).unwrap().settings_id, "Dark Modern");
    let fresh = load(json!({}));
    for key in ["editor.semanticHighlighting.enabled", "rscode.semanticHighlighting.enabled"] {
        assert_eq!(fresh.get_value(Some(key), &Default::default()), Some(json!(true)), "{key}");
        assert_eq!(explicit.get_value(Some(key), &Default::default()), Some(json!(false)), "{key}");
    }

    let app_root = std::path::Path::new(env!("VSCODE_SRC")).to_path_buf();
    let theme = crate::settings_theme(&extensions, &fresh, host).unwrap();
    assert_eq!(theme.settings_id, "IsleCode Glass");
    let (workbench, cx) = cx.add_window_view(|_, cx| {
        let mut workbench = Workbench::new(theme, app_root, None, Languages::new(&[]), Arc::new(Mutex::new(fresh)), HostSync::new(std::sync::mpsc::channel().0), cx);
        workbench.host_colors = host;
        workbench.color_themes = crate::theme::color_themes(&extensions).unwrap();
        workbench
    });
    assert!(workbench.read_with(cx, |workbench, _| workbench.islands_design()), "the extension turns the design on");
    let detected = |dark, high_contrast, cx: &mut VisualTestContext| {
        workbench.update(cx, |workbench, cx| {
            workbench.host_colors = HostColorScheme { dark, high_contrast };
            workbench.restore_color_theme(cx);
            workbench.theme.settings_id.clone()
        })
    };
    assert_eq!(detected(true, false, cx), "IsleCode Glass");
    assert_eq!(detected(false, false, cx), "IsleCode Glass");
    set(&workbench, "window.autoDetectColorScheme", json!(true), cx);
    assert_eq!(detected(false, false, cx), "IsleCode Glass Light");
    assert_eq!(detected(true, false, cx), "IsleCode Glass");
    assert_eq!(detected(true, true, cx), "Default High Contrast");
    assert_eq!(detected(false, true, cx), "Default High Contrast Light");
    set(&workbench, "workbench.preferredLightColorTheme", json!("Islands Light"), cx);
    assert_eq!(detected(false, false, cx), "Islands Light");
    set(&workbench, "workbench.preferredDarkColorTheme", json!("Islands Dark"), cx);
    assert_eq!(detected(true, false, cx), "Islands Dark");
}

#[gpui::test]
fn previewing_islecode_glass_lights_the_edges_without_moving_the_controls(cx: &mut TestAppContext) {
    let folder = Folder::new("glass");
    let (workbench, cx) = window(&folder, "islands", cx);
    set(&workbench, "workbench.experimental.modernUIEditorTabStyle", json!("pill"), cx);
    let islands = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.host_colors = HostColorScheme::default();
        workbench.color_themes = crate::theme::color_themes(&[islands]).unwrap();
        workbench.open_file_in_active_group("file", folder.0.join("OzmaBot/api/auth.py"), false, window, cx);
    });
    let layout = |id: &str, cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            assert_eq!(workbench.theme.settings_id, id);
            let border = workbench.island_card_border("sideBar.background");
            assert_eq!(border.a, 1.);
            let glass = matches!(id, "IsleCode Glass" | "IsleCode Glass Light" | "IsleCode Prism");
            assert_eq!(border != workbench.color("sideBar.background"), glass, "{id}");
            if glass {
                assert_eq!(workbench.theme.kind.is_light(), id == "IsleCode Glass Light");
                for (fill, text) in [("tab.activeBackground", "tab.activeForeground"), ("button.background", "button.foreground")] {
                    let base = workbench.color(fill);
                    let top = workbench.glass_highlight_top(base);
                    assert!(crate::theme::relative_luminance(top) > crate::theme::relative_luminance(base), "{id} {fill}");
                    assert!(crate::theme::contrast_ratio(top, workbench.color(text)) >= 4.5, "{id} {text}");
                }
            }
        });
        ["islands-project", "islands-stripe", "tab-pill-0"].map(|key| shown(cx, key).unwrap_or_else(|| panic!("{key} in {id}")))
    };
    let preview = |id: &str, cx: &mut VisualTestContext| {
        workbench.update(cx, |workbench, cx| workbench.set_color_theme(id, super::super::themes::SettingTarget::Preview, cx));
        cx.run_until_parked();
        layout(id, cx)
    };
    let original = preview("Islands Dark", cx);
    assert_eq!(preview("IsleCode Glass", cx), original);
    for id in ["IsleCode Glass Light", "IsleCode Prism"] {
        run(&workbench, "workbench.action.selectTheme", cx);
        workbench.read_with(cx, |workbench, _| {
            let input = workbench.quick_inputs.current().unwrap();
            let defaults = input.order.iter()
                .map(|row| &input.rows[*row])
                .filter(|row| row.separator.is_some())
                .map(|row| (row.item.label.as_str(), row.item.description.as_deref()))
                .collect::<Vec<_>>();
            assert_eq!(defaults, [("IsleCode Glass Light", Some("Default Light")), ("IsleCode Glass", Some("Default Dark"))]);
        });
        cx.simulate_input(id);
        cx.executor().advance_clock(std::time::Duration::from_millis(200));
        cx.run_until_parked();
        assert_eq!(layout(id, cx), original);
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert_eq!(layout("IsleCode Glass", cx), original);
    }
    assert_eq!(shown(cx, "prism-glint"), None);
    assert_eq!(shown(cx, "prism-wave"), None);
    set(&workbench, "workbench.reduceTransparency", json!("on"), cx);
    assert_eq!(shown(cx, "islands-backdrop"), None);
    assert_eq!(preview("IsleCode Glass Light", cx), original);
    assert_eq!(shown(cx, "islands-backdrop"), None);
    assert_eq!(preview("IsleCode Prism", cx), original);
    assert_eq!(shown(cx, "islands-backdrop"), None);
    assert_eq!(shown(cx, "prism-glint"), None);
    assert_eq!(shown(cx, "prism-wave"), None);
    assert_eq!(preview("Islands Dark", cx), original);
}

#[gpui::test]
fn prism_reflects_once_in_the_title_bar_without_redrawing_the_editor(cx: &mut TestAppContext) {
    use super::super::part_view::CachedPart;

    let folder = Folder::new("prism");
    let (workbench, cx) = window(&folder, "islands", cx);
    let islands = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    workbench.update(cx, |workbench, _| {
        workbench.host_colors = HostColorScheme::default();
        workbench.color_themes = crate::theme::color_themes(&[islands]).unwrap();
    });
    set(&workbench, "workbench.reduceMotion", json!("off"), cx);
    set(&workbench, "workbench.colorTheme", json!("IsleCode Prism"), cx);
    let glass = workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.theme.settings_id, "IsleCode Prism");
        let background = workbench.color("editor.background");
        for key in ["editor.foreground", "editorLineNumber.foreground", "editorInlayHint.foreground", "focusBorder"] {
            assert!(crate::theme::contrast_ratio(workbench.color(key), background) >= 4.5, "{key}");
        }
        workbench.frosted_glass_enabled()
    });
    if !glass {
        assert_eq!(shown(cx, "prism-glint"), None, "the system can disable transparency");
        return;
    }
    let wave = shown(cx, "prism-wave").unwrap();
    let backdrop = shown(cx, "islands-backdrop").unwrap();
    assert!((wave.center().x - backdrop.center().x).abs() <= px(1.));
    assert!(wave.bottom() <= px(TITLE_BAR_HEIGHT + ISLANDS_TOP_GAP));
    let image = cx.update(|window, cx| PRISM_WAVE.clone().get_render_image(window, cx)).expect("the wave decoded");
    let row_bytes = usize::from(image.size(0).width) * 4;
    let pixels = image.as_bytes(0).unwrap();
    assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] > 0), "the wave is visible");
    assert!(pixels.chunks_exact(row_bytes).all(|row| row[3] == 0 && row[row_bytes - 1] == 0), "both ends fade into the title bar");
    let renders = |part, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, cx| workbench.part_view_entity(part).unwrap().read(cx).renders);
    let frame = |ms, cx: &mut VisualTestContext| {
        cx.executor().advance_clock(std::time::Duration::from_millis(ms));
        // Settle timers separately from the frame callback that advances the reflection.
        cx.run_until_parked();
        let editor = renders(CachedPart::Grid(Part::Editor), cx);
        cx.update(|window, cx| window.simulate_next_frame(cx));
        cx.run_until_parked();
        assert_eq!(renders(CachedPart::Grid(Part::Editor), cx), editor, "the title bar's frame after {ms} ms");
        shown(cx, "prism-glint").unwrap().left()
    };
    let start = shown(cx, "prism-glint").unwrap().left();
    let middle = frame(200, cx);
    let end = frame(400, cx);
    if !cx.update(|_, cx| cx.reduce_motion()) {
        assert!(start < middle && middle < end);
    }
    let title = renders(CachedPart::TitleBar, cx);
    assert_eq!(frame(50, cx), end);
    assert_eq!(renders(CachedPart::TitleBar, cx), title, "no frames after the reflection settles");
    set(&workbench, "workbench.colorTheme", json!("IsleCode Glass"), cx);
    set(&workbench, "workbench.reduceMotion", json!("on"), cx);
    set(&workbench, "workbench.colorTheme", json!("IsleCode Prism"), cx);
    assert_eq!(shown(cx, "prism-wave"), Some(wave));
    assert_eq!(shown(cx, "prism-glint").unwrap().left(), end, "reduced motion starts on the final frame");
    let title = renders(CachedPart::TitleBar, cx);
    assert_eq!(frame(100, cx), end);
    assert_eq!(renders(CachedPart::TitleBar, cx), title);
}

/// Every design draws in light and high contrast themes.
#[gpui::test]
fn light_and_high_contrast_themes_draw_the_design(cx: &mut TestAppContext) {
    let folder = Folder::new("kinds");
    let (workbench, cx) = window(&folder, "islands", cx);
    let app_root = std::path::Path::new(env!("VSCODE_SRC"));
    let themes = [exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()];
    for (id, glow) in [("Light Modern", true), ("Default High Contrast", false), ("Default High Contrast Light", false), ("Dark 2026", true)] {
        let theme = crate::theme::load_theme(&themes, id).unwrap();
        workbench.update(cx, |workbench, cx| {
            workbench.theme = theme;
            cx.notify();
        });
        cx.run_until_parked();
        assert_eq!(shown(cx, "islands-backdrop").is_some(), glow, "{id}");
        let seen = workbench.read_with(cx, |workbench, _| {
            let border = workbench.island_card_border("sideBar.background");
            let distance = |a: gpui::Rgba, b: gpui::Rgba| (a.r - b.r).abs().max((a.g - b.g).abs()).max((a.b - b.b).abs());
            let shell = workbench.shell_background(true);
            distance(border, shell) > 0.01
        });
        assert!(seen, "{id}: the cards stand out from the shell");
    }
}

#[gpui::test]
fn the_explorer_is_the_project_with_its_path_and_24px_rows(cx: &mut TestAppContext) {
    let folder = Folder::new("project");
    std::fs::create_dir_all(folder.0.join("OzmaBot/api/v1/.cache")).unwrap();
    std::fs::write(folder.0.join("OzmaBot/api/v1/users.py"), "").unwrap();
    std::fs::write(folder.0.join("OzmaBot/api/v1/.cache/x"), "").unwrap();
    let (workbench, cx) = window(&folder, "islands", cx);
    let rows = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.folder.as_ref().unwrap().rows().into_iter().map(|row| row.name).collect::<Vec<_>>());
    assert_eq!(rows(cx), ["api"]);
    for button in ["workbench.files.action.createFileFromExplorer", "workbench.files.action.showActiveFileInExplorer", super::EXPAND_ALL_COMMAND, "workbench.files.action.collapseExplorerFolders", "explorer-more", "rscode.toolWindow.hideTop"] {
        assert!(shown(cx, button).is_some(), "{button} is in the title");
    }
    assert!(shown(cx, "pane-header-workbench.explorer.fileView").is_some(), "the root row");
    let path = workbench.update_in(cx, |workbench, window, cx| workbench.folder_view_pane(window, cx).description);
    assert!(path.is_some_and(|path| path.ends_with("OzmaBot")));
    // The path after the name is cut, not the name.
    let name = |cx: &mut VisualTestContext| shown(cx, "pane-title-workbench.explorer.fileView").expect("the root's name").size.width;
    let roomy = name(cx);
    workbench.update(cx, |workbench, cx| {
        workbench.part_grid.grid.as_mut().unwrap().resize(Part::SideBar, 170.);
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(name(cx), roomy, "a narrow side bar keeps the name");
    let edge = part(&workbench, Part::SideBar, cx);
    assert!(f32::from(shown(cx, "rscode.toolWindow.hideTop").unwrap().right()) <= edge[0] + edge[2], "and the Hide button");

    click(super::EXPAND_ALL_COMMAND, cx);
    let expanded = rows(cx);
    assert!(expanded.iter().any(|name| name == "auth.py") && expanded.iter().any(|name| name == "users.py"), "{expanded:?}");
    assert!(!expanded.iter().any(|name| name == "x"), "hidden folders stay closed");
    let height = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.tree_row_height(ListId::Explorer), workbench.tree_row_height(ListId::Outline), workbench.list_indent(ListId::Explorer)));
    assert_eq!(height(cx), (24., 24., 19.));
    click("workbench.files.action.collapseExplorerFolders", cx);
    assert_eq!(rows(cx), ["api"]);
    click("rscode.toolWindow.hideTop", cx);
    assert!(!workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::SideBar)));

    run(&workbench, "workbench.view.explorer", cx);
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!((height(cx), shown(cx, "islands-project-menu")), ((22., 22., 8.), None));
}

#[gpui::test]
fn xcode_project_switches_the_explorer_tree_without_adding_a_section(cx: &mut TestAppContext) {
    use super::super::view_panes::{FILE_VIEW, TIMELINE_VIEW};

    let folder = Folder::new("xcode-project");
    let (workbench, cx) = window(&folder, "islands", cx);
    let xcode = "rscode.xcode.project";
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/xcode")), true).unwrap();
    workbench.update(cx, |workbench, cx| workbench.set_tree_views(&[extension], cx));
    let active = |value, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("_setContext", vec![json!("rscode.xcode.active"), json!(value)], window, cx)));
        cx.run_until_parked();
    };
    let panes = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.explorer_panes.view.as_ref().unwrap().ids().to_vec());
    active(false, cx);
    assert_eq!(panes(cx), [FILE_VIEW, TIMELINE_VIEW]);
    active(true, cx);
    assert_eq!(panes(cx), [xcode, TIMELINE_VIEW]);
    assert!(shown(cx, "pane-header-rscode.xcode.project").is_none());
    assert!(workbench.read_with(cx, |workbench, _| workbench.tree_view_body_visible(xcode)));
    assert!(shown(cx, "rscode.xcode.revealActiveFile").is_some());
    let modes = workbench.update(cx, |workbench, _| workbench.project_menu());
    assert!(matches!(&modes[0], MenuAction::Command { title, checked: false, .. } if title == "Project"));
    assert!(matches!(&modes[1], MenuAction::Command { title, checked: true, .. } if title == "Xcode Project"));
    assert!(!modes.iter().any(|action| matches!(action, MenuAction::Command { id, .. } if id == "rscode.xcode.project.toggleVisibility")));
    run(&workbench, "workbench.explorer.fileView.focus", cx);
    assert_eq!(panes(cx), [FILE_VIEW, TIMELINE_VIEW]);
    assert!(!workbench.read_with(cx, |workbench, _| workbench.tree_view_body_visible(xcode)));
    active(false, cx);
    active(true, cx);
    assert_eq!(panes(cx), [FILE_VIEW, TIMELINE_VIEW], "keep the workspace's explicit choice");
    run(&workbench, "rscode.xcode.project.focus", cx);
    assert_eq!(panes(cx), [xcode, TIMELINE_VIEW]);
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert!(panes(cx).contains(&FILE_VIEW) && panes(cx).contains(&xcode));
}

#[test]
fn expand_all_reads_a_bounded_number_of_folders() {
    let folder = Folder::new("bounded");
    let root = folder.0.join("OzmaBot");
    for index in 0..20 {
        std::fs::create_dir_all(root.join(format!("many/{index:02}/deep"))).unwrap();
    }
    std::fs::create_dir_all(root.join("node_modules/a")).unwrap();
    let folders = super::folders_under(vec![root.clone()], 10);
    assert_eq!(folders.len(), 10);
    assert!(!super::folders_under(vec![root], 1000).iter().any(|folder| folder.to_string_lossy().contains("node_modules")));
}

/// The extension's own icons: its default theme, with an icon file for every type it names and a page for the rest.
#[test]
fn the_icon_theme_names_files_that_exist() {
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    assert_eq!(extension.description["contributes"]["configurationDefaults"]["workbench.iconTheme"], "islands-icons");
    let icons = crate::file_icons::FileIconTheme::load(std::slice::from_ref(&extension), "islands-icons").unwrap();
    assert!(icons.has_folder_icons());
    let theme: Value = serde_json::from_str(&std::fs::read_to_string(extension.location.join("icons/islands-icon-theme.json")).unwrap()).unwrap();
    let definitions = theme["iconDefinitions"].as_object().unwrap();
    for definition in definitions.values() {
        assert!(extension.location.join("icons").join(definition["iconPath"].as_str().unwrap()).is_file(), "{definition}");
    }
    for section in ["fileExtensions", "fileNames", "languageIds"] {
        for (key, icon) in theme[section].as_object().unwrap() {
            assert!(definitions.contains_key(icon.as_str().unwrap()), "{section} {key}");
        }
    }
}

#[gpui::test]
fn run_opens_the_run_view_until_a_session_runs(cx: &mut TestAppContext) {
    let folder = Folder::new("run-item");
    let (workbench, cx) = window(&folder, "islands", cx);
    let open = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.run_view_shown(), workbench.panel_view_visible(super::super::debug_console::DEBUG_PANEL_ID)));
    click("rscode.toolWindow.run", cx);
    assert_eq!(open(cx), (true, false));
    click("rscode.toolWindow.run", cx);
    assert_eq!(open(cx), (false, false));
    workbench.update(cx, |workbench, cx| {
        workbench.debug.sessions.push(crate::debug::session::Session::new("s".into(), 1, json!({ "name": "s", "type": "node", "request": "launch" }), json!({}), None, json!({})));
        cx.notify();
    });
    cx.run_until_parked();
    click("rscode.toolWindow.run", cx);
    assert_eq!(open(cx), (false, true));
}

#[gpui::test]
fn more_lists_the_tool_windows_without_room_and_keeps_the_open_one(cx: &mut TestAppContext) {
    let folder = Folder::new("more");
    let (workbench, cx) = window(&folder, "islands", cx);
    let overflow = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.tool_windows.overflow.borrow().clone());
    assert!(overflow(cx).is_empty() && shown(cx, super::MORE_COMMAND).is_some());
    run(&workbench, "workbench.view.extensions", cx);
    cx.simulate_resize(gpui::size(px(1024.), px(420.)));
    cx.run_until_parked();
    let hidden = overflow(cx);
    assert!(!hidden.is_empty() && !hidden.contains(&"workbench.view.extensions"), "{hidden:?}");
    let (more, bottom) = (shown(cx, super::MORE_COMMAND).unwrap(), shown(cx, "rscode.toolWindow.run").unwrap());
    assert!(more.bottom() <= bottom.top(), "the items stay apart: {more:?} {bottom:?}");
    run(&workbench, &format!("{}.none", super::MORE_COMMAND), cx);
    click(super::MORE_COMMAND, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.context_menu.is_some()));
    // Commit opens a window of its own.
    let opened = hidden.iter().find(|id| **id != crate::workbench::commit_view::COMMIT_CONTAINER).unwrap();
    run(&workbench, &format!("{}.{opened}", super::MORE_COMMAND), cx);
    assert!(!overflow(cx).contains(opened), "the opened one takes a place");
}

#[gpui::test]
fn the_stripe_counts_the_problems(cx: &mut TestAppContext) {
    let folder = Folder::new("problems");
    let (workbench, cx) = window(&folder, "islands", cx);
    assert_eq!(shown(cx, "badge-rscode.toolWindow.problems"), None);
    let resource = json!({ "scheme": "file", "path": folder.0.join("OzmaBot/api/auth.py") });
    let marker = |line: u32| json!({ "severity": 8, "message": "no", "startLineNumber": line, "startColumn": 1, "endLineNumber": line, "endColumn": 2 });
    workbench.update(cx, |workbench, cx| {
        workbench.change_many_markers("test", &json!([[resource, [marker(1), marker(2)], false]]), cx);
    });
    cx.run_until_parked();
    assert!(shown(cx, "badge-rscode.toolWindow.problems").is_some());
    let badge = workbench.read_with(cx, |workbench, _| workbench.panel_container_badge(super::super::problems_view::MARKERS_CONTAINER_ID));
    assert_eq!(badge, Some(super::BadgeContent::Text("2".into())));
}

/// The bottom tool windows span the ones at the left and leave the stripe its height. A choice of Align Panel wins, the
/// classic design keeps the panel centered, and one at a side stands beside the editor.
#[gpui::test]
fn the_panel_spans_the_left_tool_windows_until_the_user_aligns_it(cx: &mut TestAppContext) {
    let folder = Folder::new("align");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, "workbench.action.togglePanel", cx);
    let parts = |cx: &mut VisualTestContext| [Part::ActivityBar, Part::SideBar, Part::Editor, Part::Panel].map(|shown| part(&workbench, shown, cx));
    let alignment = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.arrangement().alignment.name());
    let spans = |cx: &mut VisualTestContext| {
        let [stripe, side_bar, editor, panel] = parts(cx);
        assert_eq!((panel[0], panel[2]), (stripe[2], editor[0] + editor[2] - stripe[2]), "from the stripe to the right edge");
        assert_eq!((side_bar[1] + side_bar[3], editor[1] + editor[3]), (panel[1], panel[1]), "both end at the panel");
        assert_eq!(stripe[3], panel[1] + panel[3], "the stripe keeps the full height");
    };
    assert_eq!(alignment(cx), "justify");
    spans(cx);
    // Both left cards end above it.
    run(&workbench, "rscode.toolWindow.structure", cx);
    spans(cx);
    let sashes = workbench.read_with(cx, |workbench, _| workbench.part_grid.grid.as_ref().unwrap().sashes());
    let [_, side_bar, _, panel] = parts(cx);
    assert!(sashes.iter().any(|(sash, _, [_, _, width, _])| !sash.vertical && *width >= panel[2] - ISLANDS_GAP), "one sash over the whole panel: {sashes:?}");
    assert!(sashes.iter().any(|(sash, _, [x, _, _, height])| sash.vertical && (x - side_bar[0] - side_bar[2]).abs() < 12. && *height <= side_bar[3]), "the side bar's stops at the panel: {sashes:?}");

    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(alignment(cx), "center");
    set(&workbench, "rscode.design", json!("islands"), cx);
    assert_eq!(alignment(cx), "justify");

    run(&workbench, "workbench.action.positionPanelRight", cx);
    let [_, side_bar, editor, panel] = parts(cx);
    assert!(panel[0] >= editor[0] + editor[2] && side_bar[3] == editor[3] && panel[3] == editor[3]);
    run(&workbench, "workbench.action.positionPanelBottom", cx);
    spans(cx);

    let full = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.setting("rscode.toolWindows.fullWidthPanel"));
    let beside = |cx: &mut VisualTestContext| {
        let [_, side_bar, editor, panel] = parts(cx);
        assert!(panel[0] == editor[0] && side_bar[3] == editor[3] + panel[3]);
    };
    // Align Panel writes the setting, and the setting moves the panel at once.
    run(&workbench, "workbench.action.alignPanelCenter", cx);
    beside(cx);
    assert_eq!(full(cx), json!(false));
    set(&workbench, "rscode.toolWindows.fullWidthPanel", json!(true), cx);
    spans(cx);
    run(&workbench, TOGGLE_FULL_WIDTH_PANEL, cx);
    beside(cx);
    run(&workbench, "workbench.action.alignPanelJustify", cx);
    spans(cx);
    assert_eq!(full(cx), json!(true));
    // A one-sided choice is not the setting's, until the user toggles it.
    run(&workbench, "workbench.action.alignPanelLeft", cx);
    assert_eq!((alignment(cx), full(cx)), ("left", json!(true)));
    run(&workbench, TOGGLE_FULL_WIDTH_PANEL, cx);
    spans(cx);
}

/// The choice is there after a restart, and neither design changes the other's.
#[gpui::test]
fn the_panel_s_width_survives_a_restart_and_classic_ignores_it(cx: &mut TestAppContext) {
    let folder = Folder::new("width");
    let alignment = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.arrangement().alignment.name());
    {
        let (workbench, cx) = window(&folder, "islands", cx);
        run(&workbench, TOGGLE_FULL_WIDTH_PANEL, cx);
        assert_eq!(alignment(&workbench, cx), "center");
    }
    let (workbench, cx) = window(&folder, "islands", cx);
    assert_eq!(alignment(&workbench, cx), "center");
    set(&workbench, "rscode.design", json!("classic"), cx);
    run(&workbench, TOGGLE_FULL_WIDTH_PANEL, cx);
    assert_eq!(alignment(&workbench, cx), "center");
    run(&workbench, "workbench.action.alignPanelJustify", cx);
    assert_eq!(alignment(&workbench, cx), "justify");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.setting("rscode.toolWindows.fullWidthPanel")), json!(false), "classic stores its own");
    set(&workbench, "rscode.design", json!("islands"), cx);
    assert_eq!(alignment(&workbench, cx), "center");
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(alignment(&workbench, cx), "justify");
}

/// An older extension has the design but not this setting: missing is off.
#[gpui::test]
fn a_missing_width_setting_leaves_the_panel_beside_the_tool_windows(cx: &mut TestAppContext) {
    let folder = Folder::new("missing");
    let (workbench, cx) = window(&folder, "islands", cx);
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let mut description = (*extension.description).clone();
    description["contributes"]["configuration"]["properties"].as_object_mut().unwrap().remove("rscode.toolWindows.fullWidthPanel").unwrap();
    let settings = Settings::load(Registry::with_extensions(&[(extension.id.as_str(), &description)]), folder.0.join("User"), None);
    workbench.update(cx, |workbench, cx| {
        *workbench.settings.lock().unwrap() = settings;
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(workbench.read_with(cx, |workbench, _| (workbench.islands_design(), workbench.arrangement().alignment.name())), (true, "center"));
}

#[gpui::test]
fn the_panel_s_menus_have_the_checked_full_width(cx: &mut TestAppContext) {
    let folder = Folder::new("menus");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, "workbench.action.togglePanel", cx);
    let item = |cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| {
            let found = workbench.context_menu.as_ref().expect("a menu shows").levels[0].actions.iter().find_map(|action| match action {
                MenuAction::Command { id, title, enabled, checked, .. } if id == TOGGLE_FULL_WIDTH_PANEL => Some((title.clone(), *enabled, *checked)),
                _ => None,
            });
            workbench.hide_context_menu(window, cx);
            found
        })
    };
    for (selector, checked) in [("rscode.toolWindow.problems", true), ("pane-composite-title", false)] {
        let bounds = shown(cx, selector).unwrap();
        cx.simulate_mouse_down(bounds.center(), MouseButton::Right, Modifiers::none());
        cx.run_until_parked();
        assert_eq!(item(cx), Some(("Full Width".to_owned(), true, checked)), "{selector}");
        run(&workbench, TOGGLE_FULL_WIDTH_PANEL, cx);
    }
    set(&workbench, "rscode.design", json!("classic"), cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.show_bar_context_menu(Part::Panel, Default::default(), window, cx));
    assert_eq!(item(cx), None);
}

/// The classic design can leave a maximized panel; the design's wide one cannot be maximized, so the editor comes back.
#[gpui::test]
fn a_maximized_panel_gives_the_editor_back_to_the_design(cx: &mut TestAppContext) {
    let folder = Folder::new("maximized");
    let (workbench, cx) = window(&folder, "classic", cx);
    run(&workbench, "workbench.action.togglePanel", cx);
    run(&workbench, "workbench.action.toggleMaximizedPanel", cx);
    assert!(!workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::Editor)));
    set(&workbench, "rscode.design", json!("islands"), cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::Editor) && workbench.is_part_visible(Part::Panel)));
    assert!(part(&workbench, Part::Editor, cx)[3] > 100.);
}

#[gpui::test]
fn project_tabs_keep_dirty_editors_and_close_only_the_selected_project(cx: &mut TestAppContext) {
    let folder = Folder::new("project-tabs");
    let (first, cx) = window(&folder, "islands", cx);
    let root = |cx: &mut VisualTestContext| cx.update(|window, _| window.root::<Workbench>().flatten().unwrap());
    run(&first, "workbench.action.files.newUntitledFile", cx);
    cx.simulate_input("unsaved");
    let second_path = folder.0.join("OzmaBot/api");
    let add = |cx: &mut VisualTestContext| {
        click("islands-project-add", cx);
        click("popover-row-0", cx);
        cx.simulate_path_prompt_response(|options| {
            assert!(options.directories && !options.files);
            Some(vec![second_path.clone()])
        });
        cx.run_until_parked();
    };
    add(cx);
    let second = root(cx);
    assert_ne!(first.entity_id(), second.entity_id());
    second.read_with(cx, |workbench, _| {
        assert_eq!(workbench.workspace_location(), Some(second_path.clone()));
        assert!(workbench.editors.active().is_none());
    });
    click("islands-project-tab-0", cx);
    assert_eq!(root(cx).entity_id(), first.entity_id());
    let version = first.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert!(editor.is_dirty());
        editor.text_model().version_id
    });
    cx.simulate_input("!");
    first.read_with(cx, |workbench, _| assert!(workbench.editors.active().unwrap().text_model().version_id > version));
    click("islands-project-add", cx);
    click("popover-row-0", cx);
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    assert_eq!(root(cx).entity_id(), first.entity_id());
    add(cx);
    assert_eq!(root(cx).entity_id(), second.entity_id());
    click("islands-project-close", cx);
    assert_eq!(root(cx).entity_id(), first.entity_id());
    assert!(shown(cx, "islands-project-close").is_none());
    assert_eq!(cx.update(|_, cx| cx.windows().len()), 1);
}

pub(in crate::workbench) fn xcode_project<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    let (wb, cx) = window(folder, "islands", cx);
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/xcode")), true).unwrap();
    wb.update_in(cx, |wb, window, cx| {
        wb.set_tree_views(&[extension], cx);
        drop(wb.execute_command("_setContext", vec![json!("rscode.xcode.active"), json!(true)], window, cx));
        drop(wb.execute_command("_setContext", vec![json!("rscode.xcode.toolbar"), json!({
            "scheme": "RouteKit", "schemeIcon": "app", "destination": "My Mac (Mac Catalyst)", "destinationIcon": "mac"
        })], window, cx));
    });
    cx.run_until_parked();
    (wb, cx)
}

#[gpui::test]
fn xcode_navigation_tabs_keep_the_project_mode_and_route_focus(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-tabs");
    let (wb, cx) = xcode_project(&folder, cx);
    run(&wb, "workbench.explorer.fileView.focus", cx);
    assert!(!wb.read_with(cx, |wb, _| wb.prefers_project_navigator()));
    for (key, id) in [("issues", "rscode.xcode.issues"), ("reports", "rscode.xcode.reports")] {
        click(&format!("xcode-tab-{key}"), cx);
        assert!(wb.read_with(cx, |wb, _| wb.tree_view_body_visible(id)));
        assert!(!wb.read_with(cx, |wb, _| wb.tree_view_body_visible("rscode.xcode.project")));
        assert!(wb.update_in(cx, |wb, window, _| wb.tree_views.focus[id].is_focused(window)));
    }
    click("xcode-tab-breakpoints", cx);
    assert!(shown(cx, "xcode-breakpoints-page").is_some());
    click("xcode-tab-debug", cx);
    assert!(shown(cx, "xcode-breakpoints-page").is_none());
    click("xcode-tab-project", cx);
    assert!(shown(cx, "islands-project-menu").is_some());
    assert!(!wb.read_with(cx, |wb, _| wb.prefers_project_navigator()));
    wb.update_in(cx, |wb, window, cx| drop(wb.execute_command("_setContext", vec![json!("rscode.xcode.active"), json!(false)], window, cx)));
    cx.run_until_parked();
    assert!(shown(cx, "xcode-tab-project").is_none());
    assert!(shown(cx, "xcode-destination").is_none());
}

#[gpui::test]
fn xcode_navigation_picker_keeps_original_indices_after_filtering_and_esc_cancels(cx: &mut TestAppContext) {
    let folder = Folder::new("xcode-picker");
    let (wb, cx) = xcode_project(&folder, cx);
    let open = |kind, cx: &mut VisualTestContext| {
        let options = json!({ "kind": kind, "title": "Choose", "items": [
            { "separator": true, "label": "Recent" },
            { "label": "My Mac", "icon": "mac" },
            { "separator": true, "label": "Simulators" },
            { "label": "iPad Air", "icon": "ipad", "active": true },
            { "label": "iPhone", "icon": "iphone", "description": "27.3" }
        ] });
        let result = wb.update_in(cx, |wb, window, cx| wb.execute_command("_islecode.xcode.pick", vec![options], window, cx));
        cx.run_until_parked();
        let crate::commands::Outcome::Pending(reply) = result else { panic!("the picker must wait for its choice") };
        reply
    };
    let mut first = open("destination", cx);
    let picker = shown(cx, "xcode-picker").unwrap();
    let button = shown(cx, "xcode-destination").unwrap();
    assert!(shown(cx, "xcode-choice-1").unwrap().size.width >= picker.size.width - px(20.));
    assert!(picker.top() >= button.bottom());
    assert!(picker.left() < button.right() && picker.right() > button.left());
    assert_eq!(wb.read_with(cx, |wb, _| wb.quick_inputs.current().unwrap().active_handles()), [3]);
    cx.simulate_keystrokes("p h o n e enter");
    cx.run_until_parked();
    assert_eq!(first.try_recv().unwrap(), Some(Ok(json!(4))));
    let mut second = open("scheme", cx);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(second.try_recv().unwrap(), Some(Ok(json!(-1))));
    assert!(shown(cx, "xcode-picker").is_none());
    run(&wb, "workbench.action.showCommands", cx);
    assert!(shown(cx, "xcode-picker").is_none());
    assert!(wb.read_with(cx, |wb, _| wb.quick_inputs.current().is_some()));
}

/// Agents opens at the right, wide enough for an answer with code, and the panel stays closed. The bottom is a choice
/// that a new window keeps.
#[gpui::test]
fn agents_opens_in_the_secondary_side_bar(cx: &mut TestAppContext) {
    let folder = Folder::new("agents-right");
    let (workbench, cx) = window(&folder, "islands", cx);
    const AGENTS: &str = super::super::agent_chat::PANEL;
    let visible = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| [Part::Panel, Part::AuxiliaryBar].map(|part| workbench.is_part_visible(part)));
    // As a window that starts in the design.
    workbench.update(cx, |workbench, cx| {
        workbench.part_grid.grid = None;
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(visible(cx), [false, false]);
    run(&workbench, "islecode.toolWindow.agents", cx);
    assert_eq!(visible(cx), [false, true]);
    let (editor, chat) = (shown(cx, "editor-part").unwrap(), shown(cx, "agents-panel").unwrap());
    assert!(chat.left() >= editor.right(), "{chat:?} beside {editor:?}");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.part_grid.grid.as_ref().unwrap().size(Part::AuxiliaryBar)), 380.);
    run(&workbench, "islecode.toolWindow.agents", cx);
    assert_eq!(visible(cx), [false, false]);

    workbench.update_in(cx, |workbench, window, cx| workbench.move_view_container(AGENTS, Part::Panel, window, cx));
    cx.run_until_parked();
    assert_eq!(workbench.read_with(cx, |workbench, _| (workbench.container_location(AGENTS), workbench.view_customizations()["viewContainerLocations"][AGENTS].as_u64())), (Part::Panel, Some(1)));
}

/// The stripe's Agents button drags its tool window from the panel to the hidden secondary side bar, and a drop on the
/// stripe's own buttons leaves it where it is.
#[gpui::test]
fn a_panel_stripe_button_drags_its_tool_window_to_the_right(cx: &mut TestAppContext) {
    let folder = Folder::new("stripe-drag");
    let (workbench, cx) = window(&folder, "islands", cx);
    const AGENTS: &str = super::super::agent_chat::PANEL;
    let location = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.container_location(AGENTS));
    let drag = |from: gpui::Point<Pixels>, to: gpui::Point<Pixels>, cx: &mut VisualTestContext| {
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(from + gpui::point(px(0.), px(6.)), MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
        cx.executor().advance_clock(std::time::Duration::from_millis(200));
        cx.run_until_parked();
    };
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.move_view_container(AGENTS, Part::Panel, window, cx);
        workbench.hide_panel(cx);
    });
    cx.run_until_parked();
    let button = shown(cx, "islecode.toolWindow.agents").unwrap().center();
    let problems = shown(cx, "rscode.toolWindow.problems").unwrap().center();
    drag(button, problems, cx);
    cx.simulate_mouse_up(problems, MouseButton::Left, Modifiers::none());
    assert_eq!(location(cx), Part::Panel);

    let editor = shown(cx, "editor-part").unwrap();
    let edge = gpui::point(editor.right() - px(20.), editor.center().y);
    drag(button, edge, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_part_visible(Part::AuxiliaryBar)));
    // The bar opened under the pointer.
    cx.simulate_mouse_move(edge, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_up(edge, MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    assert_eq!(location(cx), Part::AuxiliaryBar);
    assert!(shown(cx, "agents-history").is_some(), "the chat draws in the secondary side bar");
    assert!(shown(cx, "islecode.toolWindow.agents").is_some(), "the stripe keeps its button");
}

/// Search and Replace share both edges and leave 8px to the view's, at any width.
#[gpui::test]
fn the_search_fields_line_up(cx: &mut TestAppContext) {
    let folder = Folder::new("search-fields");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, "workbench.view.search", cx);
    for width in [220., 400.] {
        workbench.update(cx, |workbench, cx| {
            workbench.part_grid.grid.as_mut().unwrap().resize(Part::SideBar, width);
            cx.notify();
        });
        cx.run_until_parked();
        let [query, replace, details, view] = ["search-query-box", "search-replace-box", "search-details", "search-empty"].map(|selector| shown(cx, selector).unwrap_or_else(|| panic!("{selector} shows")));
        assert_eq!((query.left(), query.right(), query.size.height), (replace.left(), replace.right(), replace.size.height), "{width}");
        assert_eq!((view.right() - query.right(), details.left() - view.left(), details.right()), (px(8.), px(8.), query.right()), "{width}");
    }
}

/// An open tool window's button has one look; only its icon says that the focus is in it.
#[gpui::test]
fn the_focused_tool_window_differs_by_its_icon(cx: &mut TestAppContext) {
    let folder = Folder::new("stripe-highlight");
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.read_with(cx, |workbench, _| {
        let fill = |state| gpui::Styled::style(&mut workbench.stripe_cell(state, gpui::div())).background.clone();
        assert_eq!(fill(StripeState::Focused), fill(StripeState::Open));
        assert_ne!(workbench.stripe_foreground(StripeState::Focused), workbench.stripe_foreground(StripeState::Open));
    });
}

#[gpui::test]
fn a_views_title_keeps_its_short_words_small(cx: &mut TestAppContext) {
    let folder = Folder::new("title-case");
    let (workbench, cx) = window(&folder, "islands", cx);
    let title = |text: &str, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.view_header_text(text, false));
    assert_eq!(title("Run and Debug", cx), "Run and Debug");
    assert_eq!(title("the pull requests of a team", cx), "The Pull Requests of a Team");
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(title("Run and Debug", cx), "Run And Debug", "upstream's text-transform");
}
