use gpui::TestAppContext;
use serde_json::json;

use super::*;
use crate::workbench::islands::tests::{Folder, click, shown, run, window};

#[test]
fn a_name_becomes_a_safe_folder() {
    let cases = [
        ("Sales CRM", Some("Sales CRM")),
        ("  a / b\\c:d  ", Some("a b c d")),
        ("../../etc", Some("etc")),
        ("..", None),
        (" . ", None),
        ("", None),
        ("Клиенты", Some("Клиенты")),
    ];
    for (name, folder) in cases {
        assert_eq!(folder_name(name).as_deref(), folder, "{name:?}");
    }
    assert_eq!(folder_name(&"я".repeat(500)).unwrap().chars().count(), MAX_NAME);
}

#[test]
fn a_taken_name_gets_a_number() {
    let home = Folder::new("database-projects");
    let projects = home.0.join("projects");
    let first = create(&projects, "Shop").unwrap();
    std::fs::write(first.join("mine.txt"), "kept").unwrap();
    let second = create(&projects, "Shop").unwrap();
    assert_eq!([&first, &second], [&projects.join("Shop"), &projects.join("Shop 2")]);
    assert_eq!(std::fs::read_to_string(first.join("mine.txt")).unwrap(), "kept");
    assert!(is_project(&second) && !is_project(&projects));
    let file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(second.join(MARKER)).unwrap()).unwrap();
    assert_eq!(file, json!({ "version": 1, "connections": [] }));
    assert!(create(&projects, "..").is_err());
}

#[gpui::test]
fn a_new_project_opens_trusted_in_its_own_tab(cx: &mut TestAppContext) {
    let folder = Folder::new("database-project-open");
    let (workbench, cx) = window(&folder, "islands", cx);
    let home = folder.0.join("projects");
    workbench.update_in(cx, |workbench, window, cx| workbench.open_new_database_project(&home, "Shop", true, window, cx));
    cx.run_until_parked();
    let root = cx.update(|window, _| window.root::<Workbench>().flatten().unwrap());
    assert_ne!(root.entity_id(), workbench.entity_id());
    root.read_with(cx, |project, _| {
        assert_eq!(project.workspace().unwrap().label(), "Shop");
        assert!(project.database_project);
        assert_eq!(project.project_tabs.entries().len(), 2);
    });
    assert!(!workbench.read_with(cx, |workbench, _| workbench.database_project));
}

#[gpui::test]
fn the_picker_asks_for_the_projects_name(cx: &mut TestAppContext) {
    let folder = Folder::new("database-project-name");
    let (workbench, cx) = window(&folder, "islands", cx);
    click("islands-project-add", cx);
    click("popover-row-1", cx);
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.current().expect("the name is asked");
        assert_eq!((input.kind, input.title.as_deref()), (Kind::InputBox, Some("New Database Project")));
    });
}

#[gpui::test]
fn the_database_tree_takes_the_project_slot(cx: &mut TestAppContext) {
    let folder = Folder::new("database-project-tree");
    let project = folder.0.join("OzmaBot");
    std::fs::create_dir_all(project.join(".islecode")).unwrap();
    std::fs::write(project.join(MARKER), "{}").unwrap();
    let (workbench, cx) = window(&folder, "islands", cx);
    let extension = exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/databases")), true).unwrap();
    workbench.update(cx, |workbench, cx| {
        workbench.set_tree_views(&[extension], cx);
    });
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.project_navigator(), Some(VIEW));
        assert!(workbench.explorer_panes.view.as_ref().unwrap().ids().contains(&VIEW));
    });
    assert!(shown(cx, "pane-header-rscode.databases.project").is_none(), "the title bar of the slot is its header");
    assert!(shown(cx, "rscode.databases.openMain").is_none(), "Home is only for a connection with a main view");
    workbench.update_in(cx, |workbench, window, cx| {
        drop(workbench.execute_command("_setContext", vec!["rscode.databases.mainView".into(), true.into()], window, cx));
        cx.notify();
    });
    cx.run_until_parked();
    assert!(shown(cx, "rscode.databases.openMain").is_some());
    // The files are one choice away.
    run(&workbench, "workbench.explorer.fileView.focus", cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.explorer_panes.view.as_ref().unwrap().ids().contains(&crate::workbench::view_panes::FILE_VIEW)));
}
