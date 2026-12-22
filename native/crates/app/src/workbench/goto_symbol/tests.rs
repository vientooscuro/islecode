use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::Settings;
use exthost::scan::scan_extension;
use gpui::{TestAppContext, VisualTestContext};

use super::*;
use crate::commands::Outcome;
use crate::host_sync::{HostMessage, HostSync};
use crate::languages::Languages;
use crate::theme::load_theme;

/// A folder with `a.txt` holding `text`, open with the cursor at the start, and one definition provider.
pub(in crate::workbench) fn open<'a>(cx: &'a mut TestAppContext, name: &str, text: &str) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, Receiver<HostMessage>, PathBuf) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = load_theme(&[themes], "Dark Modern").unwrap();
    let dir = std::env::temp_dir().join(format!("code-gpui-goto-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.txt"), text).unwrap();
    let workspace = config::workspace::Workspace::folder(dir.clone());
    // The user data lives outside the workspace, as the app's does: a setting written would otherwise add a folder
    // the explorer draws, which only a file watcher, absent here, would tell it about.
    let user = std::env::temp_dir().join(format!("code-gpui-goto-{name}-{}-data", std::process::id())).join("User");
    let settings = Arc::new(Mutex::new(Settings::load(Registry::with_extensions(&[]), user, Some(workspace.clone()))));
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|window, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), Some(workspace), Languages::new(&[]), settings, HostSync::new(sender), cx);
        workbench.watch_editor_focus(window, cx);
        workbench.open_file(dir.join("a.txt"), true, window, cx);
        window.focus(&workbench.editor_focus, cx);
        workbench.language_features.register(DEFINITION.register, vec![json!(7), json!("*")]);
        workbench.language_features.register(REFERENCES.register, vec![json!(8), json!("*")]);
        workbench
    });
    cx.update(|window, _| window.activate_window());
    cx.run_until_parked();
    (workbench, cx, receiver, dir)
}

/// Answers every `method` call sent since the last answer with `answer`.
pub(in crate::workbench) fn answer(receiver: &Receiver<HostMessage>, method: &str, answer: Value, cx: &mut VisualTestContext) {
    for message in receiver.try_iter() {
        if message.method == method {
            let _ = message.reply.expect("a call").send(Ok(answer.clone()));
        }
    }
    cx.run_until_parked();
}

pub(in crate::workbench) fn link(dir: &Path, line: usize, start: usize, end: usize) -> Value {
    json!({ "uri": exthost::scan::file_uri(&dir.join("a.txt")), "range": { "startLineNumber": line, "startColumn": start, "endLineNumber": line, "endColumn": end } })
}

pub(in crate::workbench) fn run(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, command: &str) {
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command(command, vec![], window, cx));
    cx.run_until_parked();
}

const DEFINITION_KEY: &str = if cfg!(target_os = "macos") { "cmd-b" } else { "ctrl-b" };
const BACK_KEY: &str = if cfg!(target_os = "macos") { "cmd-[" } else { "ctrl-alt-left" };
const FORWARD_KEY: &str = if cfg!(target_os = "macos") { "cmd-]" } else { "ctrl-alt-right" };

fn idea_editor<'a>(cx: &'a mut TestAppContext, name: &str, language: &str, file: &str, text: &str) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, Receiver<HostMessage>, PathBuf) {
    let (workbench, cx, receiver, dir) = open(cx, name, "");
    let keymap = scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/idea-keymap")), true).unwrap();
    let extension = if language == "typescript" { "typescript-basics" } else { language };
    let grammar = if language == "test-cobalt" {
        exthost::scan::ScannedExtension {
            id: "test.cobalt".into(),
            location: dir.join("extension"),
            description: json!({ "contributes": { "languages": [{ "id": language, "extensions": [".cobalt"], "aliases": ["Cobalt"] }] } }).into(),
        }
    } else {
        scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions").join(extension), true).unwrap()
    };
    std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
    std::fs::write(dir.join(file), text).unwrap();
    workbench.update_in(cx, |wb, window, cx| {
        wb.languages = Languages::new(&[grammar]);
        wb.language_features.unregister(7);
        *wb.settings.lock().unwrap() = Settings::load(Registry::with_extensions(&[(&keymap.id, &*keymap.description)]), dir.join("User"), wb.workspace().cloned());
        wb.load_keybindings(crate::keybindings::default_keybindings(&[keymap]), dir.join("User/keybindings.json"));
        wb.open_file(dir.join(file), true, window, cx);
        assert_eq!(wb.editors.active().unwrap().document().language_id, language);
    });
    cx.run_until_parked();
    (workbench, cx, receiver, dir)
}

fn assert_history_position(wb: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, key: &str, path: &Path, position: Position) {
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().path, path, "{key}");
        assert_eq!(editor.selection().head, position, "{key}");
        assert!(!editor.is_dirty(), "{key} changed the source");
    });
}

/// historyService.test.ts #143833 keeps nearby jumps distinct. Exercise the IDEA shortcuts all the way through
/// goToCommands.ts `_openReference`, including the exact source column that Go Back must restore.
fn definition_round_trip(cx: &mut TestAppContext, name: &str, text: &str, from: Position, destination: &str) {
    let (wb, cx, _host, dir) = idea_editor(cx, name, "swift", "Main.swift", text);
    let main = dir.join("Main.swift");
    let target = dir.join(destination);
    if target != main {
        std::fs::write(&target, "func run() {}").unwrap();
    }
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(from, false));
    let to = Position::new(0, 5);
    for (key, path, position) in [(DEFINITION_KEY, &target, to), (BACK_KEY, &main, from), (FORWARD_KEY, &target, to)] {
        cx.simulate_keystrokes(key);
        assert_history_position(&wb, cx, key, path, position);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn idea_bracket_history_keeps_a_jump_to_the_adjacent_line(cx: &mut TestAppContext) {
    definition_round_trip(cx, "history-near", "func run() {}\nrun()", Position::new(1, 1), "Main.swift");
}

#[gpui::test]
fn idea_bracket_history_keeps_different_columns_on_one_line(cx: &mut TestAppContext) {
    definition_round_trip(cx, "history-inline", "func run() {}; run()", Position::new(0, 16), "Main.swift");
}

#[gpui::test]
fn idea_bracket_history_returns_to_the_call_in_another_file(cx: &mut TestAppContext) {
    definition_round_trip(cx, "history-files", "func start() { run() }", Position::new(0, 16), "Other.swift");
}

#[gpui::test]
fn idea_bracket_history_returns_to_a_nearby_mouse_position(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "history-click", "swift", "Main.swift", "let start = 0\nlet next = start\nlet end = next");
    let path = dir.join("Main.swift");
    for (line, column) in [(1, 5), (2, 11)] {
        wb.update(cx, |wb, cx| wb.click_text(line, column as f32, gpui::Modifiers::none(), false, 1, cx));
        assert_history_position(&wb, cx, "click", &path, Position::new(line, column));
    }
    cx.simulate_keystrokes(BACK_KEY);
    assert_history_position(&wb, cx, BACK_KEY, &path, Position::new(1, 5));
    cx.simulate_keystrokes(FORWARD_KEY);
    assert_history_position(&wb, cx, FORWARD_KEY, &path, Position::new(2, 11));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn idea_bracket_history_clicking_another_group_is_one_step(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "history-group", "swift", "Main.swift", "let start = 0\nlet next = start");
    let other = dir.join("Other.swift");
    std::fs::write(&other, "let value = 2").unwrap();
    wb.update_in(cx, |wb, window, cx| wb.open_file(other.clone(), true, window, cx));
    run(&wb, cx, "workbench.action.moveEditorToNextGroup");
    cx.update(|window, _| window.refresh());
    cx.run_until_parked();
    let (left, right, model, offset) = wb.update_in(cx, |wb, window, _| {
        let groups = wb.groups_in_grid_order();
        assert_eq!(wb.editors.id, groups[1]);
        wb.with_group(groups[0], |wb| {
            let editor = wb.editors.active().unwrap();
            let metrics = wb.editor_metrics(editor, window);
            let offset = gpui::point(gpui::px(metrics.content_left() + 5.25 * metrics.char_width), gpui::px(1.5 * metrics.line_height));
            (groups[0], groups[1], editor.model_id, offset)
        })
    });
    let area = cx.debug_bounds(format!("text-area-{model}").leak()).unwrap();
    cx.simulate_click(area.origin + offset, gpui::Modifiers::none());
    let main = dir.join("Main.swift");
    for (key, group, path, position) in [
        ("click", left, &main, Position::new(1, 5)),
        (BACK_KEY, right, &other, Position::new(0, 0)),
        (FORWARD_KEY, left, &main, Position::new(1, 5)),
    ] {
        if key != "click" {
            cx.simulate_keystrokes(key);
        }
        assert_history_position(&wb, cx, key, path, position);
        assert_eq!(wb.read_with(cx, |wb, _| wb.editors.id), group, "{key}");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn a_definition_jump_refreshes_the_recent_editor_order(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "history-recent", "swift", "Library.swift", "func run() {}");
    for (path, text) in [("Main.swift", "run()"), ("Third.swift", "")] {
        std::fs::write(dir.join(path), text).unwrap();
        wb.update_in(cx, |wb, window, cx| wb.open_file(dir.join(path), true, window, cx));
    }
    let previous = "workbench.action.openPreviousRecentlyUsedEditor";
    run(&wb, cx, previous);
    assert_history_position(&wb, cx, previous, &dir.join("Main.swift"), Position::new(0, 0));
    cx.simulate_keystrokes(DEFINITION_KEY);
    assert_history_position(&wb, cx, DEFINITION_KEY, &dir.join("Library.swift"), Position::new(0, 5));
    run(&wb, cx, previous);
    assert_history_position(&wb, cx, previous, &dir.join("Main.swift"), Position::new(0, 0));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn idea_bracket_history_a_new_provider_jump_discards_the_forward_branch(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "history-branch", "typescript", "main.ts", "run()");
    let main = dir.join("main.ts");
    let barrel = dir.join("barrel.ts");
    let implementation = dir.join("impl.ts");
    let line = "let alt = 0; export { run } from './impl'; use(alt);";
    std::fs::write(&barrel, line).unwrap();
    std::fs::write(&implementation, "export function run() {}").unwrap();
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("typescript")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(0, 2), false);
    });
    let step = |cx: &mut VisualTestContext, key: &str, path: &Path, column: usize| {
        cx.simulate_keystrokes(key);
        if key == DEFINITION_KEY {
            let mut location = link(&dir, 1, column + 1, column + 4);
            location["uri"] = exthost::scan::file_uri(path);
            answer(&host, "$provideDefinition", json!([location]), cx);
        }
        assert_history_position(&wb, cx, key, path, Position::new(0, column));
    };
    let export = line.find("run").unwrap();
    step(cx, DEFINITION_KEY, &barrel, export);
    step(cx, DEFINITION_KEY, &implementation, 16);
    step(cx, BACK_KEY, &barrel, export);
    step(cx, BACK_KEY, &main, 2);
    step(cx, FORWARD_KEY, &barrel, export);
    let use_site = line.rfind("alt").unwrap();
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(Position::new(0, use_site), false));
    wb.read_with(cx, |wb, _| assert!(wb.can_navigate(false)));
    step(cx, DEFINITION_KEY, &barrel, 4);
    wb.read_with(cx, |wb, _| assert!(!wb.can_navigate(false)));
    step(cx, FORWARD_KEY, &barrel, 4);
    step(cx, BACK_KEY, &barrel, use_site);
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_without_provider_finds_gpui_window_method(cx: &mut TestAppContext) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(3).unwrap();
    let view = "native/crates/app/src/workbench/selection_history/view.rs";
    let window = "native/vendor/gpui-fast/crates/gpui/src/window.rs";
    let source = std::fs::read_to_string(root.join(view)).unwrap();
    let target = std::fs::read_to_string(root.join(window)).unwrap();
    let name = "viewport_size";
    let (line, call) = source.lines().enumerate().find(|(_, s)| s.contains("let size = window.viewport_size();")).unwrap();
    let start = Position::new(line, call.find(name).unwrap());
    let end = Position::new(line, start.column + name.len());
    let (line, method) = target.lines().enumerate().find(|(_, s)| s.contains("pub fn viewport_size(&self)")).unwrap();
    let to = Position::new(line, method.find(name).unwrap());
    let (wb, cx, _host, dir) = idea_editor(cx, "rust-gpui", "rust", view, &source);
    let view = dir.join(view);
    let window = dir.join(window);
    std::fs::create_dir_all(window.parent().unwrap()).unwrap();
    std::fs::write(&window, target).unwrap();
    wb.update(cx, |wb, _| {
        let editor = wb.editors.active_mut().unwrap();
        editor.move_to(start, false);
        editor.move_to(end, true);
    });
    for (key, path, position) in [(DEFINITION_KEY, &window, to), (BACK_KEY, &view, end), (FORWARD_KEY, &window, to)] {
        cx.simulate_keystrokes(key);
        assert_history_position(&wb, cx, key, path, position);
        if key == BACK_KEY {
            wb.read_with(cx, |wb, _| assert_eq!(wb.editors.active().unwrap().selection().anchor, start));
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_without_provider_uses_an_extension_language(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "plugin-language", "test-cobalt", "main.cobalt", "compute()");
    let target = dir.join("module.COBALT");
    std::fs::write(&target, "function compute() {}").unwrap();
    std::fs::write(dir.join("unrelated.rs"), "fn compute() {}").unwrap();
    std::fs::write(dir.join("other.cobalt"), "function compute() {}").unwrap();
    wb.update(cx, |wb, _| {
        wb.settings.lock().unwrap().update_value("files.associations", Some(&json!({"other.cobalt":"plaintext"})), config::service::Target::User, None, &[]).unwrap();
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    assert_history_position(&wb, cx, DEFINITION_KEY, &target, Position::new(0, 9));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_without_provider_uses_the_plugins_word_pattern_and_outline(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "plugin-outline", "test-cobalt", "main.cobalt", "draw-panel()\nform draw-panel {}");
    wb.update(cx, |wb, _| {
        wb.languages.configure("test-cobalt", &json!({"wordPattern": "[a-z-]+"}));
        wb.language_features.register(crate::workbench::document_symbols::REGISTER, vec![json!(12), json!("test-cobalt"), json!("Outline")]);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    let range = link(&dir, 2, 6, 16)["range"].clone();
    answer(&host, "$provideDocumentSymbols", json!([{"name":"draw-panel", "kind":11, "range":range, "selectionRange":range, "children":[]}]), cx);
    assert_history_position(&wb, cx, DEFINITION_KEY, &dir.join("main.cobalt"), Position::new(1, 5));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn rust_definition_shortcut_finds_the_method_while_indexing(cx: &mut TestAppContext) {
    let text = "let метод = 1;\n/* fn метод() {} */\nlet s = r#\"fn метод() {}\"#;\nwindow.метод();";
    let (wb, cx, host, dir) = idea_editor(cx, "rust-indexing", "rust", "main.rs", text);
    let target = dir.join("impl.rs");
    std::fs::write(&target, "impl Window { pub fn метод(&self) {} }").unwrap();
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("rust")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(3, 12), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    answer(&host, "$provideDefinition", json!([]), cx);
    assert_history_position(&wb, cx, DEFINITION_KEY, &target, Position::new(0, 21));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn rust_definition_shortcut_retries_a_transient_empty_result_before_showing_multiple_matches(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "rust-reindex", "rust", "main.rs", "window.viewport_size();");
    let target = dir.join("window.rs");
    std::fs::write(&target, "impl Other { fn viewport_size(&self) {} }\nimpl Window {\n    pub fn viewport_size(&self) {}\n}").unwrap();
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("rust")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(0, 10), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    answer(&host, "$provideDefinition", json!([]), cx);
    wb.read_with(cx, |wb, _| assert!(!wb.references_peek_visible()));
    cx.executor().advance_clock(std::time::Duration::from_millis(250));
    cx.run_until_parked();
    let request = host.try_iter().find(|m| m.method == "$provideDefinition").expect("retry the provider");
    assert_eq!(request.args[2], json!({"lineNumber":1,"column":11}));
    request.reply.unwrap().send(Ok(json!([{
        "uri": exthost::scan::file_uri(&target),
        "range": { "startLineNumber": 3, "startColumn": 5, "endLineNumber": 3, "endColumn": 35 },
        "targetSelectionRange": { "startLineNumber": 3, "startColumn": 12, "endLineNumber": 3, "endColumn": 25 }
    }]))).unwrap();
    assert_history_position(&wb, cx, DEFINITION_KEY, &target, Position::new(2, 11));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_keeps_ambiguous_matches_when_the_retry_stalls(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "rust-retry-timeout", "rust", "main.rs", "window.width();\nimpl A { fn width() {} }\nimpl B { fn width() {} }");
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("rust")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(0, 8), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    answer(&host, "$provideDefinition", json!([]), cx);
    cx.executor().advance_clock(std::time::Duration::from_millis(250));
    cx.run_until_parked();
    let pending = host.try_iter().find(|m| m.method == "$provideDefinition").expect("retry the provider");
    wb.read_with(cx, |wb, _| assert!(!wb.references_peek_visible()));
    cx.executor().advance_clock(std::time::Duration::from_millis(500));
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.references_peek_visible()));
    assert!(host.try_iter().all(|m| m.method != "$provideDefinition"));
    drop(pending);
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_before_registration_cannot_override_a_later_semantic_jump(cx: &mut TestAppContext) {
    let text = "run()\ncustom run {}\nexact run {}";
    let (wb, cx, host, dir) = idea_editor(cx, "late-provider", "test-cobalt", "main.cobalt", text);
    wb.update(cx, |wb, _| wb.language_features.register(crate::workbench::document_symbols::REGISTER, vec![json!(12), json!("test-cobalt"), json!("Outline")]));
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    let outline = host.try_iter().find(|m| m.method == "$provideDocumentSymbols").unwrap().reply.unwrap();
    wb.update(cx, |wb, _| wb.language_features.register(DEFINITION.register, vec![json!(11), json!("test-cobalt")]));
    cx.simulate_keystrokes(DEFINITION_KEY);
    let range = link(&dir, 2, 8, 11)["range"].clone();
    let _ = outline.send(Ok(json!([{"name":"run", "kind":11, "range":range, "selectionRange":range, "children":[]}])));
    cx.run_until_parked();
    let source = dir.join("main.cobalt");
    let mut location = link(&dir, 3, 7, 10);
    location["uri"] = exthost::scan::file_uri(&source);
    answer(&host, "$provideDefinition", json!([location]), cx);
    assert_history_position(&wb, cx, DEFINITION_KEY, &source, Position::new(2, 6));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn definition_shortcut_rejects_a_reply_after_language_change(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "switched-language", "rust", "main.rs", "run()\nfn run() {}");
    wb.update(cx, |wb, _| wb.language_features.register(DEFINITION.register, vec![json!(11), json!("rust")]));
    cx.simulate_keystrokes(DEFINITION_KEY);
    wb.update(cx, |wb, cx| wb.set_active_language("plaintext", cx));
    answer(&host, "$provideDefinition", json!([link(&dir, 1, 1, 3)]), cx);
    assert_history_position(&wb, cx, DEFINITION_KEY, &dir.join("main.rs"), Position::new(0, 0));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_uses_the_unsaved_standalone_buffer_without_a_server(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "swift-local", "swift", "Main.swift", "\nprint(\"\\(localName())\")");
    wb.update(cx, |wb, _| wb.folder = None);
    cx.simulate_input("/*🍉*/ func localName() -> String { \"ok\" }");
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(Position::new(1, 11), false));
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editors.active().unwrap().selection().head, Position::new(0, 11));
        assert!(!wb.editor_message_visible());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_offers_ambiguous_members_instead_of_guessing_the_receiver(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "swift-members", "swift", "Main.swift", "struct Other { func render() {} }\nfunc draw(_ child: Child) { child.render() }");
    std::fs::write(dir.join("Child.swift"), "struct Child { func render() {} }").unwrap();
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(Position::new(1, 35), false));
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.references_peek_visible()));
    run(&wb, cx, "goToNextReference");
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().path, dir.join("Child.swift"));
        assert_eq!(editor.selection().head, Position::new(0, 20));
    });
    run(&wb, cx, "closeReferenceSearch");
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_reads_a_renamed_type_from_another_dirty_editor(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = idea_editor(cx, "swift-dirty", "swift", "Main.swift", "Café()");
    let target = dir.join("Models.swift");
    std::fs::write(&target, "struct CaféView {}").unwrap();
    wb.update_in(cx, |wb, window, cx| wb.open_file(target.clone(), true, window, cx));
    cx.simulate_input("struct `Café` {}\n");
    wb.update_in(cx, |wb, window, cx| wb.open_file(dir.join("Main.swift"), true, window, cx));
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert!(editor.is_dirty());
        assert_eq!(editor.document().path, target);
        assert_eq!(editor.selection().head, Position::new(0, 8));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_finds_a_closed_source_when_sourcekit_returns_nothing(cx: &mut TestAppContext) {
    let main = include_str!("../../../../../../port/fixtures/swift/package/Sources/journey-exe/main.swift");
    let (wb, cx, host, dir) = idea_editor(cx, "swift-package", "swift", "main.swift", main);
    let target = dir.join("Sources/Greeter/Greeter.swift");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, include_str!("../../../../../../port/fixtures/swift/package/Sources/Greeter/Greeter.swift")).unwrap();
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!([{"language":"swift","scheme":"file"}])]);
        wb.editors.active_mut().unwrap().move_to(Position::new(4, 17), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    let request = host.try_iter().find(|message| message.method == "$provideDefinition").expect("ask SourceKit first");
    assert_eq!(request.args[2], json!({ "lineNumber": 5, "column": 18 }));
    request.reply.unwrap().send(Ok(json!([]))).unwrap();
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().path, target);
        assert_eq!(editor.selection().head, Position::new(16, 12));
        assert!(!wb.editor_message_visible());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_in_an_xcode_project_without_a_build_server(cx: &mut TestAppContext) {
    let main = include_str!("../../../../../../port/fixtures/swift/ios-app/App/JourneyApp.swift");
    let (wb, cx, _host, dir) = idea_editor(cx, "swift-xcode", "swift", "JourneyApp.swift", main);
    let target = dir.join("ContentView.swift");
    std::fs::write(&target, include_str!("../../../../../../port/fixtures/swift/ios-app/App/ContentView.swift")).unwrap();
    std::fs::write(dir.join("Example.swift"), "// struct ContentView {}\n/* /* nested */\nstruct ContentView {}\n*/\nlet example = \"\"\"\nstruct ContentView {}\n\"\"\"").unwrap();
    std::fs::create_dir(dir.join("DerivedData")).unwrap();
    std::fs::write(dir.join("DerivedData/Copy.swift"), "struct ContentView {}").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.join("DerivedData/Copy.swift"), dir.join("Link.swift")).unwrap();
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(Position::new(6, 15), false));
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().path, target);
        assert_eq!(editor.selection().head, Position::new(2, 7));
        assert!(!wb.references_peek_visible());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_ignores_stale_replies_and_prefers_the_provider(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "swift-provider", "swift", "Main.swift", "func run() {}\nrun()\n");
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("swift")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(1, 1), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    wb.update(cx, |wb, _| wb.editors.active_mut().unwrap().move_to(Position::new(1, 2), false));
    answer(&host, "$provideDefinition", json!([]), cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editors.active().unwrap().selection().head, Position::new(1, 2));
        assert!(!wb.editor_message_visible());
    });
    let target = dir.join("Module.swift");
    std::fs::write(&target, "public func run() {}\n").unwrap();
    cx.simulate_keystrokes(DEFINITION_KEY);
    answer(&host, "$provideDefinition", json!([{
        "uri": exthost::scan::file_uri(&target),
        "range": { "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 21 },
        "targetSelectionRange": { "startLineNumber": 1, "startColumn": 13, "endLineNumber": 1, "endColumn": 16 }
    }]), cx);
    wb.read_with(cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().path, target);
        assert_eq!(editor.selection().head, Position::new(0, 12));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn swift_definition_shortcut_does_not_search_an_untrusted_folder(cx: &mut TestAppContext) {
    use crate::workspace_trust::{Startup, WorkspaceTrust};
    use storage::Storage;

    let (wb, cx, _host, dir) = idea_editor(cx, "swift-restricted", "swift", "Main.swift", "Model()");
    std::fs::write(dir.join("Model.swift"), "struct Model {}").unwrap();
    wb.update(cx, |wb, _| {
        wb.workspace_trust = WorkspaceTrust::new(Arc::new(Mutex::new(Storage::in_memory())), Startup {
            enabled: true, workspace: wb.workspace(), empty_window_trusted: false, workspace_storage: &mut Storage::in_memory(), user_data: &dir.join("User"),
        });
        assert!(!wb.workspace_trust.is_trusted());
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert!(wb.editor_message_visible());
        assert_eq!(wb.editors.active().unwrap().document().path, dir.join("Main.swift"));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn typescript_definition_shortcut_only_uses_its_provider(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = idea_editor(cx, "ts-provider", "typescript", "main.ts", "let name = 1;\nlet value = name;");
    wb.update(cx, |wb, _| {
        wb.language_features.register(DEFINITION.register, vec![json!(11), json!("typescript")]);
        wb.editors.active_mut().unwrap().move_to(Position::new(1, 13), false);
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    answer(&host, "$provideDefinition", json!([]), cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.editor_message_visible());
        assert_eq!(wb.editors.active().unwrap().selection().head, Position::new(1, 13));
    });
    cx.simulate_keystrokes(DEFINITION_KEY);
    let mut target = link(&dir, 1, 5, 9);
    target["uri"] = exthost::scan::file_uri(&dir.join("main.ts"));
    answer(&host, "$provideDefinition", json!([target]), cx);
    wb.read_with(cx, |wb, _| assert_eq!(wb.editors.active().unwrap().selection().head, Position::new(0, 4)));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn execute_definition_provider_sorts_and_drops_duplicates(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "execute", "foo\nbar foo\n");
    let uri = json!({ "scheme": "file", "path": dir.join("a.txt").to_string_lossy() });
    let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("_executeDefinitionProvider", vec![uri, json!({ "lineNumber": 2, "column": 6 })], window, cx));
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 1, 1, 4), link(&dir, 2, 5, 8)]), cx);
    let Outcome::Pending(mut result) = outcome else { panic!("the providers answer later") };
    let links = result.try_recv().unwrap().unwrap().unwrap();
    let lines: Vec<_> = links.as_array().unwrap().iter().map(|link| link["range"]["startLineNumber"].clone()).collect();
    assert_eq!(lines, [json!(1), json!(2)]);
}

/// editorExtensions.ts `registerModelAndPositionCommand` resolves a closed file for `_executeReferenceProvider`.
/// The extension can read it during each request, without changing the user's tabs or keeping it open afterwards.
#[gpui::test]
fn execute_reference_provider_resolves_a_closed_file_until_the_last_reply(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "closed-references", "foo()\n");
    let path = dir.join("b.txt");
    let uri = exthost::scan::file_uri(&path);
    let position = json!({ "lineNumber": 1, "column": 4 });
    std::fs::write(&path, "old text").unwrap();
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(path.clone(), true, window, cx));
    run(&workbench, cx, "workbench.action.closeActiveEditor");
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.model("file", &path).is_none()));
    std::fs::write(&path, "💬 foo").unwrap();
    receiver.try_iter().for_each(drop);

    let execute = |cx: &mut VisualTestContext| {
        let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("_executeReferenceProvider", vec![uri.clone(), position.clone()], window, cx));
        let Outcome::Pending(result) = outcome else { panic!("references should wait for the provider") };
        cx.run_until_parked();
        result
    };
    let mut first = execute(cx);
    receiver.try_iter().find_map(|message| message.files).expect("the file is read off the UI thread").run(&mut files::disk::Disk);
    cx.run_until_parked();
    let mut events = receiver.try_iter().filter(|message| matches!(message.method, "$acceptDocumentsAndEditorsDelta" | "$provideReferences"));
    let added = events.next().expect("document before provider");
    assert_eq!(added.method, "$acceptDocumentsAndEditorsDelta");
    assert_eq!(added.args[0]["addedDocuments"][0]["lines"], json!(["💬 foo"]));
    assert!(added.args[0].get("addedEditors").is_none());
    let request = events.next().expect("references");
    assert_eq!(request.args, [json!(8), uri.clone(), position.clone(), json!({ "includeDeclaration": true })]);

    let mut second = execute(cx);
    let concurrent = receiver.try_iter().find(|message| message.method == "$provideReferences").expect("the same model is still live");
    workbench.update(cx, |workbench, cx| workbench.release_host_models(cx));
    let locations = json!([link(&dir, 1, 1, 4)]);
    request.reply.unwrap().send(Ok(locations.clone())).unwrap();
    cx.run_until_parked();
    assert_eq!(first.try_recv().unwrap(), Some(Ok(locations)));
    workbench.read_with(cx, |workbench, _| {
        assert!(workbench.editors.model("file", &path).is_some());
        assert_eq!(workbench.editors.editors.len(), 1);
        assert_eq!(workbench.editors.active().unwrap().document().path, dir.join("a.txt"));
    });
    concurrent.reply.unwrap().send(Ok(json!([]))).unwrap();
    cx.run_until_parked();
    assert_eq!(second.try_recv().unwrap(), Some(Ok(json!([]))));
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.model("file", &path).is_none()));
    let removed = receiver.try_iter().find(|message| message.method == "$acceptDocumentsAndEditorsDelta").expect("released after the last request");
    assert_eq!(removed.args[0]["removedDocuments"], json!([uri]));
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn one_definition_moves_the_cursor_and_none_shows_a_message(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "reveal", "foo\nbar foo\n");
    run(&workbench, cx, "cursorDown");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 1, 4)]), cx);
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(0, 0));
        assert!(workbench.goto_symbol.highlight.is_some());
    });
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([]), cx);
    workbench.read_with(cx, |workbench, _| assert!(workbench.editor_message_visible()));
}

/// rscode#1150: a definition in a content provider's document (`jar:` of the Kotlin server) opens once the host gives
/// its text, as `ITextModelService.createModelReference` resolves it, at the definition.
#[gpui::test]
fn a_definition_in_a_content_provider_document_opens_with_its_text(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, _dir) = open(cx, "provider", "foo\nbar foo\n");
    let uri = json!({ "scheme": "jar", "path": "/libs/stdlib-sources.jar!/kotlin/io/Console.kt" });
    let target = json!({ "uri": uri, "range": { "startLineNumber": 2, "startColumn": 5, "endLineNumber": 2, "endColumn": 12 } });
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([target]), cx);
    let asked = receiver.try_iter().find(|message| message.method == "resolveTextContent").expect("asked the host for the text");
    assert_eq!(asked.args, [uri]);
    let _ = asked.reply.expect("a call").send(Ok(json!("package kotlin.io\nfun println() {}\n")));
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert!(editor.document().is("jar", Path::new("/libs/stdlib-sources.jar!/kotlin/io/Console.kt")));
        assert_eq!(editor.document().lines[1], "fun println() {}");
        assert_eq!(editor.selection().head, Position::new(1, 4));
    });
}

/// goToCommands.ts `_openReference` with `openToSide`, and referencesController.ts `openReference` from the peek
/// (Cmd+Enter): both open the result in SIDE_GROUP, a new group beside the active one.
#[gpui::test]
fn open_to_the_side_opens_the_result_in_a_group_beside(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "aside", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "cursorDown");
    run(&workbench, cx, "editor.action.revealDefinitionAside");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 1, 4)]), cx);
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.groups_in_grid_order().len(), 2);
        assert_eq!(workbench.editors.id, workbench.groups_in_grid_order()[1]);
        assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(0, 0));
    });
    run(&workbench, cx, "workbench.action.focusFirstEditorGroup");
    run(&workbench, cx, "editor.action.peekDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 3, 1, 4), link(&dir, 2, 5, 8)]), cx);
    run(&workbench, cx, "openReferenceToSide");
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.groups_in_grid_order().len(), 2, "the side group is reused");
        assert_eq!(workbench.editors.id, workbench.groups_in_grid_order()[1]);
    });
}

#[gpui::test]
fn several_definitions_open_the_peek_and_escape_closes_it(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "peek", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    workbench.read_with(cx, |workbench, _| assert!(workbench.references_peek_visible()));
    run(&workbench, cx, "goToNextReference");
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(2, 0)));
    run(&workbench, cx, "closeReferenceSearch");
    workbench.read_with(cx, |workbench, _| assert!(!workbench.references_peek_visible()));
}

#[gpui::test]
fn goto_preference_walks_the_results_with_f12(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "walk", "foo\nbar foo\nfoo\n");
    workbench.update(cx, |workbench, _| {
        let value = json!("goto");
        workbench.settings.lock().unwrap().update_value("editor.gotoLocation.multipleDefinitions", Some(&value), config::service::Target::User, None, &[]).unwrap();
    });
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(1, 4)));
    run(&workbench, cx, "editor.gotoNextSymbolFromResult");
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(2, 0));
        assert!(workbench.goto_symbol.navigation.is_some());
    });
}

/// Cmd on macOS, Ctrl elsewhere.
fn cmd() -> gpui::Modifiers {
    crate::keybindings::ctrl_cmd_key()
}

/// #937: clickLinkGesture.ts `createOptions` on each OS. Off macOS, GPUI's `platform` is Super, which is no modifier of
/// the gesture.
#[test]
fn the_link_modifiers_follow_the_os() {
    use crate::keybindings::Os::{Linux, Macintosh, Windows};
    use crate::workbench::goto_definition_link::link_modifiers_on;
    let (ctrl, meta, alt) = (gpui::Modifiers::control(), gpui::Modifiers::command(), gpui::Modifiers::alt());
    let on = |os, multi_cursor_is_ctrl_cmd| [ctrl, meta, alt].map(|modifiers| link_modifiers_on(os, multi_cursor_is_ctrl_cmd, modifiers));
    let (trigger, side, none) = ((true, false), (false, true), (false, false));
    assert_eq!(on(Macintosh, false), [none, trigger, side]);
    assert_eq!(on(Macintosh, true), [none, side, trigger]);
    for os in [Linux, Windows] {
        assert_eq!(on(os, false), [trigger, none, side], "{os:?}");
        assert_eq!(on(os, true), [side, none, trigger], "{os:?}");
    }
}

/// goToDefinitionAtPosition.ts: Cmd over a word with one definition links it with a preview of the definition's
/// source; releasing Cmd removes the link, a Cmd+click goes to the definition.
#[gpui::test]
fn cmd_over_a_word_links_it_and_cmd_click_goes_to_the_definition(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "link", "function foo() {\n  return 1;\n}\nfoo();\n");
    workbench.update(cx, |workbench, cx| workbench.definition_link_mouse_moved(3, 1.2, cmd(), false, cx));
    cx.run_until_parked();
    let definition = json!({ "uri": { "scheme": "file", "path": dir.join("a.txt").to_string_lossy() }, "range": { "startLineNumber": 1, "startColumn": 1, "endLineNumber": 3, "endColumn": 2 } });
    answer(&receiver, "$provideDefinition", json!([definition]), cx);
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!(workbench.definition_link_styles(editor, 3, 4).iter().map(|(range, _)| range.clone()).collect::<Vec<_>>(), [0..3]);
        let anchor = super::super::content_hover::Anchor { model_id: editor.model_id, line: 3, start: 1, end: 2 };
        let parts = workbench.definition_link_hover_parts(editor, anchor);
        let super::super::content_hover::PartContent::Markdown(value) = &parts[0].content else { panic!("a markdown part") };
        assert_eq!(value[0]["value"], "\n```plaintext\nfunction foo() {\n  return 1;\n}\n```\n");
    });
    // The same word asks no provider again.
    workbench.update(cx, |workbench, cx| workbench.definition_link_mouse_moved(3, 2.4, cmd(), false, cx));
    assert!(receiver.try_iter().all(|message| message.method != "$provideDefinition"));
    workbench.update(cx, |workbench, cx| workbench.definition_link_modifiers_changed(gpui::Modifiers::default(), cx));
    workbench.read_with(cx, |workbench, _| assert!(workbench.definition_link_styles(workbench.editors.active().unwrap(), 3, 4).is_empty()));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.definition_link_mouse_down(3, cmd());
        workbench.definition_link_mouse_up(3, 1.2, cmd(), 1, window, cx);
    });
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([definition]), cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(0, 0)));
}

/// inlayHintsLocations.ts `goToDefinitionWithLocation` (sticky scroll's Cmd+click): the providers are asked at the
/// span's start, the cursor stays where it is when nothing is found, and the peek opens over the span
/// (zoneWidget.ts `show` selects it).
#[gpui::test]
fn go_to_definition_with_location_asks_at_the_span_and_keeps_the_cursor(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "with-location", "foo\nbar foo\nfoo\n");
    run(&workbench, cx, "cursorDown");
    let span = Position::new(0, 0)..Position::new(0, 3);
    workbench.update_in(cx, |workbench, window, cx| workbench.go_to_definition_with_location(span.clone(), false, window, cx));
    cx.run_until_parked();
    let asked: Vec<_> = receiver.try_iter().filter(|message| message.method == "$provideDefinition").collect();
    assert!(asked[0].args.contains(&json!({ "lineNumber": 1, "column": 1 })), "asked at {:?}", asked[0].args);
    for message in asked {
        let _ = message.reply.expect("a call").send(Ok(json!([])));
    }
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.editors.active().unwrap().selection().head, Position::new(1, 0));
        assert!(!workbench.editor_message_visible(), "the gesture's action is muted");
    });
    workbench.update_in(cx, |workbench, window, cx| workbench.go_to_definition_with_location(span.clone(), false, window, cx));
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([link(&dir, 2, 5, 8), link(&dir, 3, 1, 4)]), cx);
    workbench.read_with(cx, |workbench, _| {
        assert!(workbench.references_peek_visible());
        let selection = workbench.editors.active().unwrap().selection();
        assert_eq!((selection.anchor, selection.head), (span.start, span.end));
    });
}

/// Several definitions link the word with a count; without Cmd, or past the line's end, nothing is asked.
#[gpui::test]
fn several_definitions_link_the_word_with_a_count(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "link-count", "foo\nbar foo\n");
    workbench.update(cx, |workbench, cx| {
        workbench.definition_link_mouse_moved(1, 5.5, gpui::Modifiers::default(), false, cx);
        workbench.definition_link_mouse_moved(1, 7.5, cmd(), false, cx);
    });
    cx.run_until_parked();
    assert!(receiver.try_iter().all(|message| message.method != "$provideDefinition"));
    workbench.update(cx, |workbench, cx| workbench.definition_link_mouse_moved(1, 5.5, cmd(), false, cx));
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 1, 4), link(&dir, 2, 5, 8)]), cx);
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!(workbench.definition_link_styles(editor, 1, 4).iter().map(|(range, _)| range.clone()).collect::<Vec<_>>(), [4..7]);
        let anchor = super::super::content_hover::Anchor { model_id: editor.model_id, line: 1, start: 5, end: 6 };
        let super::super::content_hover::PartContent::Markdown(value) = &workbench.definition_link_hover_parts(editor, anchor)[0].content else { panic!("a markdown part") };
        assert_eq!(value[0]["value"], "Click to show 2 definitions.");
    });
}

/// hoverActions.ts ShowDefinitionPreviewHoverAction: the hover at the cursor shows the definition's preview; a cursor
/// move removes the link.
#[gpui::test]
fn show_definition_preview_hover_shows_the_preview_at_the_cursor(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "preview-hover", "const foo = 1;\nfoo;\n");
    run(&workbench, cx, "cursorDown");
    run(&workbench, cx, "editor.action.showDefinitionPreviewHover");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 7, 10)]), cx);
    workbench.read_with(cx, |workbench, _| {
        let shown = workbench.content_hover.shown.as_ref().expect("the hover shows");
        let super::super::content_hover::PartContent::Markdown(value) = &shown.parts[0].content else { panic!("a markdown part") };
        assert_eq!(value[0]["value"], "\n```plaintext\nfoo\n```\n");
    });
    run(&workbench, cx, "cursorRight");
    workbench.read_with(cx, |workbench, _| assert!(workbench.definition_link_styles(workbench.editors.active().unwrap(), 1, 4).is_empty()));
}

/// goToCommands.ts `getPreviewValue` reads the target through `textModelResolverService.createModelReference`, the
/// open model whichever group shows it: a dirty target in another group previews its unsaved text, not the disk's.
#[gpui::test]
fn the_definition_preview_of_a_dirty_file_in_another_group_is_its_unsaved_text(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "preview-other-group", "const foo = 1;\n");
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("type", vec![json!({ "text": "x" })], window, cx)));
    crate::workbench::editor_groups::tests::move_active_editor_to_another_group(&workbench, cx);
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("type", vec![json!({ "text": "foo" })], window, cx)));
    run(&workbench, cx, "cursorHome");
    run(&workbench, cx, "editor.action.showDefinitionPreviewHover");
    answer(&receiver, "$provideDefinition", json!([link(&dir, 1, 1, 5)]), cx);
    workbench.read_with(cx, |workbench, _| {
        let shown = workbench.content_hover.shown.as_ref().expect("the hover shows");
        let super::super::content_hover::PartContent::Markdown(value) = &shown.parts[0].content else { panic!("a markdown part") };
        assert_eq!(value[0]["value"], "\n```plaintext\nxcon\n```\n");
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// A location of sourcekit-lsp in an interface it generated, which the Swift extension serves through a
/// `TextDocumentContentProvider` (rscode#1150).
fn generated(module: &str, line: usize) -> Value {
    json!({
        "uri": { "$mid": 1, "scheme": "sourcekit-lsp", "authority": "generated-swift-interface", "path": format!("/{module}.swiftinterface"), "query": format!("moduleName={module}") },
        "range": { "startLineNumber": line, "startColumn": 12, "endLineNumber": line, "endColumn": 16 },
    })
}

const GENERATED_URI: &str = "sourcekit-lsp://generated-swift-interface/UIKit.swiftinterface?moduleName%3DUIKit";

/// Answers the one `resolveTextContent` call waiting, and returns the resource it asked for.
fn provide_text(receiver: &Receiver<HostMessage>, answer: Result<Value, Value>, cx: &mut VisualTestContext) -> Value {
    let mut asked: Vec<_> = receiver.try_iter().filter(|message| message.method == "resolveTextContent").collect();
    assert_eq!(asked.len(), 1, "the provider is asked once");
    let message = asked.remove(0);
    let _ = message.reply.expect("a call").send(answer);
    cx.run_until_parked();
    message.args[0].clone()
}

#[gpui::test]
fn execute_reference_provider_keeps_a_generated_document_the_user_opened_while_waiting(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "reference-interface", "view\n");
    let uri = generated("UIKit", 1)["uri"].clone();
    let args = vec![uri.clone(), json!({ "lineNumber": 1, "column": 12 })];
    let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("_executeReferenceProvider", args, window, cx));
    let Outcome::Pending(mut result) = outcome else { panic!("the content provider resolves the model") };
    cx.run_until_parked();
    assert_eq!(provide_text(&receiver, Ok(json!("open class View {}")), cx), uri);
    let request = receiver.try_iter().find(|message| message.method == "$provideReferences").unwrap();
    workbench.update_in(cx, |workbench, window, cx| workbench.try_show_text_document(&uri, &json!({}), window, cx).unwrap());
    request.reply.unwrap().send(Err(json!({ "message": "No references" }))).unwrap();
    cx.run_until_parked();
    assert_eq!(result.try_recv().unwrap(), Some(Ok(json!([]))));
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!(editor.document().uri_string(), GENERATED_URI);
        assert!(editor.text_model().content_provided);
    });
    run(&workbench, cx, "workbench.action.closeActiveEditor");
    workbench.read_with(cx, |workbench, _| assert!(workbench.editors.all_editors().all(|editor| editor.document().uri_string() != GENERATED_URI)));
    std::fs::remove_dir_all(dir).unwrap();
}

/// goToCommands.ts `_openReference`: `openCodeEditor` resolves the model (`createModelReference`) through its content
/// provider, then selects and highlights the range; the document has the language of its extension.
#[gpui::test]
fn a_definition_in_a_content_provider_s_document_opens_once_its_text_arrives(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider", "view\n");
    workbench.update(cx, |workbench, _| {
        // The `languages` the Swift extension contributes.
        let description = json!({ "contributes": { "languages": [{ "id": "swift", "aliases": ["Swift"], "extensions": [".swiftinterface", ".swift"] }] } });
        workbench.languages = Languages::new(&[exthost::scan::ScannedExtension { id: "swiftlang.swift-vscode".into(), location: dir.clone(), description: description.into() }]);
    });
    run(&workbench, cx, "editor.action.revealDefinition");
    let definition = generated("UIKit", 2);
    answer(&receiver, "$provideDefinition", json!([definition]), cx);
    assert_eq!(provide_text(&receiver, Ok(json!("import Foundation\nopen class View {}\n")), cx), definition["uri"]);
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!(editor.document().uri_string(), GENERATED_URI);
        assert_eq!(editor.document().language_id, "swift");
        assert_eq!((editor.selection().anchor, editor.selection().head), (Position::new(1, 11), Position::new(1, 11)));
        assert_eq!(workbench.goto_symbol.highlight.map(|highlight| (highlight.0, highlight.1, highlight.2)), Some((editor.model_id, Position::new(1, 11), Position::new(1, 15))));
    });
    // Its model is open now: the provider is not asked again.
    run(&workbench, cx, "workbench.action.previousEditor");
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([definition]), cx);
    assert!(receiver.try_iter().all(|message| message.method != "resolveTextContent"));
    std::fs::remove_dir_all(dir).unwrap();
}

/// editorPanes.ts `openEditor`: an error opens the ErrorPlaceholderEditor in the place of the editor. Its Try Again, and
/// going to the definition again, ask the provider once more.
#[gpui::test]
fn a_definition_whose_content_provider_fails_opens_the_error_placeholder(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider-fails", "view\n");
    let shown = |cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            assert!(workbench.notifications.model.items.is_empty());
            let editor = workbench.editors.active().unwrap();
            (editor.document().uri_string(), editor.document().open_error.clone(), editor.document().lines.join("\n"), editor.is_dirty())
        })
    };
    let failed = (GENERATED_URI.to_owned(), Some(crate::editor::OpenError::Failed), String::new(), false);
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([generated("UIKit", 2)]), cx);
    provide_text(&receiver, Err(json!({ "message": "no interface" })), cx);
    assert_eq!(shown(cx), failed);
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.editors.editors.len()), 2);

    let retry = |cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| workbench.run_placeholder_action("Try Again", window, cx));
        cx.run_until_parked();
    };
    retry(cx);
    provide_text(&receiver, Err(json!({ "message": "no interface" })), cx);
    assert_eq!(shown(cx), failed);
    retry(cx);
    provide_text(&receiver, Ok(json!("import Foundation\nopen class View {}\n")), cx);
    assert_eq!(shown(cx), (GENERATED_URI.to_owned(), None, "import Foundation\nopen class View {}\n".to_owned(), false));
    std::fs::remove_dir_all(dir).unwrap();
}

/// The placeholder is no model the next Go to Definition can use.
#[gpui::test]
fn going_to_a_definition_again_replaces_its_error_placeholder(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider-recovers", "view\n");
    for text in [Err(json!({ "message": "no interface" })), Ok(json!("import Foundation\nopen class View {}\n"))] {
        workbench.update_in(cx, |workbench, window, cx| workbench.open_file(dir.join("a.txt"), true, window, cx));
        run(&workbench, cx, "editor.action.revealDefinition");
        answer(&receiver, "$provideDefinition", json!([generated("UIKit", 2)]), cx);
        provide_text(&receiver, text, cx);
    }
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!((editor.document().uri_string().as_str(), editor.document().open_error.clone()), (GENERATED_URI, None));
        assert_eq!(editor.selection().head, Position::new(1, 11));
        assert_eq!(workbench.editors.editors.len(), 2);
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// extHostApiCommands.ts `vscode.open` reaches the same editor panes, so the command resolves with the placeholder shown.
#[gpui::test]
fn vscode_open_of_a_failing_content_provider_opens_the_error_placeholder(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider-open-fails", "view\n");
    let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("_workbench.open", vec![generated("UIKit", 1)["uri"].clone()], window, cx));
    let Outcome::Pending(mut opened) = outcome else { panic!("the open waits for the provider") };
    provide_text(&receiver, Err(json!({ "message": "no interface" })), cx);
    assert_eq!(opened.try_recv().unwrap(), Some(Ok(Value::Null)));
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().document().open_error, Some(crate::editor::OpenError::Failed)));
    std::fs::remove_dir_all(dir).unwrap();
}

/// The same error placeholder for a file that cannot be read, whose reason textFileEditor.ts `handleSetInputError` tells.
#[gpui::test]
fn a_definition_in_a_missing_file_opens_the_error_placeholder(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "missing-file", "foo\n");
    let shown = |cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            let document = workbench.editors.active().unwrap().document();
            (document.name(), document.open_error.clone())
        })
    };
    let target = |name: &str| json!({ "uri": exthost::scan::file_uri(&dir.join(name)), "range": { "startLineNumber": 3, "startColumn": 1, "endLineNumber": 3, "endColumn": 2 } });
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([target("gone.txt")]), cx);
    assert_eq!(shown(cx), ("gone.txt".to_owned(), Some(crate::editor::OpenError::NotFound)));
    let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command("_workbench.open", vec![target("lost.txt")["uri"].clone()], window, cx));
    assert!(matches!(outcome, Outcome::Ready(Ok(Value::Null))));
    assert_eq!(shown(cx), ("lost.txt".to_owned(), Some(crate::editor::OpenError::NotFound)));
    std::fs::remove_dir_all(dir).unwrap();
}

/// symbolNavigation.ts `revealNext` across documents of a content provider: the walk knows them by their whole URI.
#[gpui::test]
fn f12_walks_through_the_documents_of_a_content_provider(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider-walk", "view\n");
    workbench.update(cx, |workbench, _| {
        workbench.settings.lock().unwrap().update_value("editor.gotoLocation.multipleDefinitions", Some(&json!("goto")), config::service::Target::User, None, &[]).unwrap();
    });
    run(&workbench, cx, "editor.action.revealDefinition");
    answer(&receiver, "$provideDefinition", json!([generated("UIKit", 1), generated("WebKit", 1)]), cx);
    provide_text(&receiver, Ok(json!("open class View {}")), cx);
    cx.update(|window, _| window.refresh());
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.editors.active().unwrap().document().uri_string(), GENERATED_URI);
        assert!(workbench.goto_symbol.navigation.is_some(), "the cursor is on a result");
    });
    run(&workbench, cx, "editor.gotoNextSymbolFromResult");
    provide_text(&receiver, Ok(json!("open class View {}")), cx);
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.editors.active().unwrap().document().uri_string(), GENERATED_URI.replace("UIKit", "WebKit"));
        assert!(workbench.goto_symbol.navigation.is_some());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// goToDefinitionAtPosition.ts `startFindDefinition`: the target's model is resolved for the preview of the link, and
/// a Cmd+click opens it.
#[gpui::test]
fn cmd_over_a_word_previews_a_content_provider_s_document_and_cmd_click_opens_it(cx: &mut TestAppContext) {
    let (workbench, cx, receiver, dir) = open(cx, "provider-link", "view\n");
    workbench.update(cx, |workbench, cx| workbench.definition_link_mouse_moved(0, 1.2, cmd(), false, cx));
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([generated("UIKit", 1)]), cx);
    provide_text(&receiver, Ok(json!("open class View {}")), cx);
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert_eq!(workbench.definition_link_styles(editor, 0, 4).iter().map(|(range, _)| range.clone()).collect::<Vec<_>>(), [0..4]);
        let anchor = super::super::content_hover::Anchor { model_id: editor.model_id, line: 0, start: 1, end: 2 };
        let parts = workbench.definition_link_hover_parts(editor, anchor);
        let super::super::content_hover::PartContent::Markdown(value) = &parts[0].content else { panic!("a markdown part") };
        assert!(value[0]["value"].as_str().unwrap().contains("View"), "{value:?}");
    });
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.definition_link_mouse_down(0, cmd());
        workbench.definition_link_mouse_up(0, 1.2, cmd(), 1, window, cx);
    });
    cx.run_until_parked();
    answer(&receiver, "$provideDefinition", json!([generated("UIKit", 1)]), cx);
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.editors.active().unwrap().document().uri_string(), GENERATED_URI));
    std::fs::remove_dir_all(dir).unwrap();
}
