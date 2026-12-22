use std::time::Duration;

use gpui::{Modifiers, TestAppContext, VisualTestContext};

use super::super::islands::tests::{Folder, run, set, shown, window};
use super::*;
use crate::project_blocks::ProjectBlocks;

fn click(cx: &mut VisualTestContext, name: &str) {
    let bounds = shown(cx, &format!("project-block-{name}")).unwrap_or_else(|| panic!("{name} is drawn"));
    cx.simulate_click(bounds.center(), Modifiers::default());
    // Two clicks on one row are no double click.
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
}

fn project<'a>(folder: &Folder, design: &str, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    let packages = folder.0.join("OzmaBot/.venv/lib/python3.12/site-packages/requests");
    std::fs::create_dir_all(&packages).unwrap();
    std::fs::write(packages.join("api.py"), "").unwrap();
    std::fs::write(folder.0.join("OzmaBot/.venv/pyvenv.cfg"), "version = 3.12.4\n").unwrap();
    let (workbench, cx) = window(folder, design, cx);
    workbench.update(cx, |workbench, cx| {
        workbench.explorer.blocks = ProjectBlocks::new(folder.0.join("User/scratches"));
        cx.notify();
    });
    cx.run_until_parked();
    (workbench, cx)
}

fn focused(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) -> Option<String> {
    workbench.read_with(cx, |workbench, _| match workbench.focused_block_row() {
        Some(index) => Some(workbench.explorer.blocks.rows()[index].name.clone()),
        None => Some(workbench.folder.as_ref()?.focused.as_ref()?.file_name()?.to_string_lossy().into_owned()),
    })
}

#[gpui::test]
fn the_blocks_follow_the_project_only_in_the_islands_design(cx: &mut TestAppContext) {
    let folder = Folder::new("blocks-design");
    let (workbench, cx) = project(&folder, "islands", cx);
    assert!(shown(cx, "project-block-External Libraries").is_some());
    assert!(shown(cx, "project-block-Scratches and Consoles").is_some());
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert!(shown(cx, "project-block-External Libraries").is_none());
}

#[gpui::test]
fn a_library_opens_level_by_level_down_to_its_file(cx: &mut TestAppContext) {
    let folder = Folder::new("blocks-library");
    let (workbench, cx) = project(&folder, "islands", cx);
    for name in ["External Libraries", "Python 3.12 (.venv)", "requests", "api.py"] {
        click(cx, name);
    }
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.active().unwrap().document().path.ends_with("site-packages/requests/api.py")));
    assert_eq!(focused(&workbench, cx).as_deref(), Some("api.py"));
    click(cx, "External Libraries");
    assert!(shown(cx, "project-block-api.py").is_none(), "the block closes over its rows");
}

#[gpui::test]
fn the_arrows_cross_between_the_tree_and_the_blocks(cx: &mut TestAppContext) {
    let folder = Folder::new("blocks-keys");
    let (workbench, cx) = project(&folder, "islands", cx);
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.explorer.focus.clone(), cx));
    run(&workbench, "list.focusLast", cx);
    assert_eq!(focused(&workbench, cx).as_deref(), Some("Scratches and Consoles"));
    run(&workbench, "list.expand", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.explorer.blocks.rows().iter().any(|row| row.kind == Kind::Note)));
    run(&workbench, "list.focusDown", cx);
    assert_eq!(focused(&workbench, cx).as_deref(), Some("Scratches and Consoles"), "the note takes no focus");
    run(&workbench, "list.focusUp", cx);
    assert_eq!(focused(&workbench, cx).as_deref(), Some("External Libraries"));
    run(&workbench, "list.focusUp", cx);
    let last = workbench.read_with(cx, |workbench, _| workbench.folder.as_ref().unwrap().rows().last().unwrap().name.clone());
    assert_eq!(focused(&workbench, cx), Some(last));
    run(&workbench, "list.focusDown", cx);
    assert_eq!(focused(&workbench, cx).as_deref(), Some("External Libraries"));
    run(&workbench, "list.focusFirst", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.focused_block_row().is_none()));
}

#[gpui::test]
fn a_new_scratch_opens_and_is_listed_and_a_library_file_is_never_deleted(cx: &mut TestAppContext) {
    let folder = Folder::new("blocks-scratch");
    let (workbench, cx) = project(&folder, "islands", cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.new_scratch(".py".into(), window, cx));
    cx.run_until_parked();
    let scratch = folder.0.join("User/scratches/scratch.py");
    assert!(scratch.is_file());
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().document().path, scratch));
    assert_eq!(focused(&workbench, cx).as_deref(), Some("scratch.py"));
    assert!(shown(cx, "project-block-scratch.py").is_some());
    let library = folder.0.join("OzmaBot/.venv/lib/python3.12/site-packages/requests/api.py");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.delete_scratch(library.clone(), false, window, cx);
        workbench.delete_scratch(folder.0.join("User/scratches"), false, window, cx);
    });
    cx.run_until_parked();
    assert!(library.is_file() && scratch.is_file());
}
