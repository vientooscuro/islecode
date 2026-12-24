use std::sync::mpsc::Receiver;
use std::time::Duration;

use config::registry::Registry;
use config::service::{Settings, Target};
use gpui::{Modifiers, TestAppContext, VisualTestContext};

use super::super::super::goto_symbol::tests::open;
use super::super::super::islands::tests::shown;
use super::*;
use crate::host_sync::HostMessage;

fn location(path: &Path, start: (usize, usize), end: (usize, usize)) -> Value {
    json!({ "uri": exthost::scan::file_uri(path), "range": { "startLineNumber": start.0, "startColumn": start.1, "endLineNumber": end.0, "endColumn": end.1 } })
}

/// The hover of the first word in `a.txt`, its symbol defined at `definition`.
fn hover<'a>(cx: &'a mut TestAppContext, name: &str, design: &str, definition: impl Fn(&Path) -> Value) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, PathBuf) {
    let (workbench, cx, receiver, dir) = open(cx, name, "convert\n");
    std::fs::create_dir_all(dir.join("signbot")).unwrap();
    std::fs::write(dir.join("signbot/__init__.py"), "").unwrap();
    std::fs::write(dir.join("signbot/convert.py"), "\ndef to_pdf(): ...\n").unwrap();
    let islands = exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    workbench.update(cx, |workbench, _| {
        let workspace = workbench.workspace().cloned();
        let user = workbench.settings.lock().unwrap().user_home().to_path_buf();
        let mut settings = Settings::load(Registry::with_extensions(&[(islands.id.as_str(), &*islands.description)]), user, workspace);
        settings.update_value("rscode.design", Some(&json!(design)), Target::UserLocal, None, &[]).unwrap();
        *workbench.settings.lock().unwrap() = settings;
        workbench.language_features.register("$registerHoverProvider", vec![json!(9), json!("*")]);
    });
    workbench.update(cx, |workbench, cx| workbench.show_content_hover_at_cursor(false, cx));
    cx.run_until_parked();
    answer(&receiver, &definition(&dir), cx);
    for _ in 0..3 {
        cx.update(|window, _| window.refresh());
        cx.run_until_parked();
    }
    (workbench, cx, dir)
}

fn answer(receiver: &Receiver<HostMessage>, definition: &Value, cx: &mut VisualTestContext) {
    for message in receiver.try_iter() {
        let answer = match message.method {
            "$provideHover" => json!({ "contents": [{ "value": "def to_pdf()" }], "range": { "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 8 } }),
            "$provideDefinition" => json!([definition]),
            _ => continue,
        };
        let _ = message.reply.expect("a call").send(Ok(answer));
    }
    cx.run_until_parked();
}

#[gpui::test]
fn a_symbol_names_its_module_and_project_and_opens_its_source(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = hover(cx, "documentation-symbol", "islands", |dir| location(&dir.join("signbot/convert.py"), (2, 5), (2, 11)));
    workbench.read_with(cx, |workbench, _| {
        let shown = workbench.content_hover.shown.as_ref().unwrap();
        let documentation = shown.documentation().expect("the card");
        assert_eq!((documentation.container.as_ref(), documentation.in_library, documentation.module.clone()), ("signbot.convert", false, None));
        let project = dir.file_name().unwrap().to_str().unwrap();
        assert_eq!(documentation.owner.as_ref(), project);
        assert_eq!((documentation.title.as_ref(), documentation.place.as_ref()), ("signbot.convert", format!("{project}/signbot").as_str()));
        let stops = workbench.hover_part_stops(0);
        assert_eq!(stops, [PartStop::Copy, PartStop::DocumentationModule, PartStop::DocumentationSource, PartStop::DocumentationMore]);
    });
    let source = shown(cx, "documentation-source").expect("Edit Source is drawn");
    let (card, file) = (shown(cx, "content-hover").unwrap(), shown(cx, "documentation-module").expect("the file is drawn"));
    assert!(card.contains(&file.origin) && file.right() <= source.left() && source.right() < card.right(), "the buttons stand after the file, inside the card");
    cx.simulate_click(source.center(), Modifiers::default());
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert!(editor.document().path.ends_with("signbot/convert.py"));
        assert_eq!((editor.selection().head.line, editor.selection().head.column), (1, 4));
        assert!(workbench.content_hover.shown.is_none());
    });
}

#[gpui::test]
fn a_module_shows_its_files_details(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = hover(cx, "documentation-module", "islands", |dir| location(&dir.join("signbot/convert.py"), (1, 1), (1, 1)));
    workbench.read_with(cx, |workbench, _| {
        let documentation = workbench.content_hover.shown.as_ref().unwrap().documentation().expect("the card");
        let module = documentation.module.as_ref().expect("a module's details");
        assert_eq!(module.size, std::fs::metadata(dir.join("signbot/convert.py")).unwrap().len());
        assert!(module.modified.is_some());
        assert!(!workbench.hover_part_stops(0).contains(&PartStop::DocumentationModule), "the title is no link");
    });
    assert!(shown(cx, "documentation-module").is_none());
    let more = shown(cx, "documentation-more").expect("More Actions is drawn");
    cx.simulate_click(more.center(), Modifiers::default());
    cx.run_until_parked();
    let menu = workbench.read_with(cx, |workbench, _| workbench.context_menu.is_some());
    assert!(menu && workbench.read_with(cx, |workbench, _| workbench.content_hover.shown.is_some()), "the menu opens over its card");
}

#[gpui::test]
fn the_classic_design_asks_for_no_definition(cx: &mut TestAppContext) {
    let (workbench, cx, _) = hover(cx, "documentation-classic", "classic", |dir| location(&dir.join("signbot/convert.py"), (2, 5), (2, 11)));
    workbench.read_with(cx, |workbench, _| assert!(workbench.content_hover.shown.as_ref().unwrap().documentation().is_none()));
    assert!(shown(cx, "documentation-source").is_none());
}

#[test]
fn a_library_symbol_is_owned_by_its_library() {
    let path = std::env::temp_dir().join("p/.venv/lib/python3.12/site-packages/requests/api.py");
    let definition = Location::from_dto(&location(&path, (3, 5), (3, 8))).unwrap();
    let root = std::env::temp_dir().join("p");
    let documentation = describe(definition, &[(root, "p".into())]).unwrap();
    assert_eq!((documentation.owner.as_ref(), documentation.in_library), ("requests", true));
    assert_eq!(documentation.place.as_ref(), "requests", "a library's own folders say nothing");
}
