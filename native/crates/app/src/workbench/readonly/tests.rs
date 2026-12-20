use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::Settings;
use exthost::scan::scan_extension;
use gpui::{TestAppContext, VisualTestContext, size};

use super::Readonly;
use crate::host_sync::HostSync;
use crate::languages::Languages;
use crate::theme::load_theme;
use crate::workbench::Workbench;
use crate::workbench::editor_message::{MessageLayout, layout_in_page};

/// A folder holding `name` with `text` and `.vscode/settings.json` with `settings`, opened in a workbench.
fn open<'a>(cx: &'a mut TestAppContext, name: &str, text: &str, settings_json: &str) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, PathBuf) {
    open_with_host(cx, name, text, settings_json, HostSync::new(std::sync::mpsc::channel().0))
}

fn open_with_host<'a>(cx: &'a mut TestAppContext, name: &str, text: &str, settings_json: &str, host: HostSync) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext, PathBuf) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = load_theme(&[themes], "Dark Modern").unwrap();
    static OPENED: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("code-gpui-readonly-{}-{}", std::process::id(), OPENED.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(dir.join(".vscode")).unwrap();
    std::fs::write(dir.join(".vscode/settings.json"), settings_json).unwrap();
    let file = dir.join(name);
    std::fs::write(&file, text).unwrap();
    let workspace = config::workspace::Workspace::folder(dir.clone());
    let settings = Arc::new(Mutex::new(Settings::load(Registry::with_extensions(&[]), dir.join("User"), Some(workspace.clone()))));
    let (workbench, cx) = cx.add_window_view(|window, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), Some(workspace), Languages::new(&[]), settings, host, cx);
        workbench.watch_editor_focus(window, cx);
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), dir.join("User/keybindings.json"));
        workbench.open_file(file.clone(), true, window, cx);
        workbench
    });
    cx.update(|window, _| window.activate_window());
    cx.run_until_parked();
    (workbench, cx, dir)
}

fn readonly_of(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, path: &Path) -> Option<Readonly> {
    workbench.read_with(cx, |workbench, _| workbench.readonly("file", path))
}

fn run(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, command: &str) {
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command(command, vec![], window, cx));
    cx.run_until_parked();
}

#[gpui::test]
fn the_session_commands_set_toggle_and_reset_the_override(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    let file = dir.join("a.txt");
    assert_eq!(readonly_of(&workbench, cx, &file), None);
    run(&workbench, cx, "workbench.action.files.setActiveEditorReadonlyInSession");
    assert_eq!(readonly_of(&workbench, cx, &file), Some(Readonly::Session));
    run(&workbench, cx, "workbench.action.files.toggleActiveEditorReadonlyInSession");
    assert_eq!(readonly_of(&workbench, cx, &file), None, "toggle sets the opposite of isReadonly as the override");
    run(&workbench, cx, "workbench.action.files.toggleActiveEditorReadonlyInSession");
    assert_eq!(readonly_of(&workbench, cx, &file), Some(Readonly::Session));
    run(&workbench, cx, "workbench.action.files.setActiveEditorWriteableInSession");
    assert_eq!(readonly_of(&workbench, cx, &file), None);
    run(&workbench, cx, "workbench.action.files.resetActiveEditorReadonlyInSession");
    assert_eq!(readonly_of(&workbench, cx, &file), None);
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn include_minus_exclude_then_permissions_decide_and_the_session_wins(cx: &mut TestAppContext) {
    let settings = r#"{"files.readonlyInclude": {"**/*.txt": true}, "files.readonlyExclude": {"keep.txt": true}, "files.readonlyFromPermissions": true}"#;
    let (workbench, cx, dir) = open(cx, "ro.txt", "a", settings);
    std::fs::write(dir.join("keep.txt"), "").unwrap();
    let locked = dir.join("locked.md");
    std::fs::write(&locked, "").unwrap();
    let mut permissions = std::fs::metadata(&locked).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&locked, permissions.clone()).unwrap();
    assert_eq!(readonly_of(&workbench, cx, &dir.join("ro.txt")), Some(Readonly::Configured));
    assert_eq!(readonly_of(&workbench, cx, &dir.join("keep.txt")), None, "readonlyExclude wins over readonlyInclude");
    assert_eq!(readonly_of(&workbench, cx, &dir.join(".vscode/settings.json")), None);
    assert_eq!(readonly_of(&workbench, cx, &locked), Some(Readonly::Locked));
    assert_eq!(readonly_of(&workbench, cx, &dir.join("User/settings.json")), None, "the user data is never read-only");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.readonly("untitled", Path::new("Untitled-1.txt"))), None);
    run(&workbench, cx, "workbench.action.files.setActiveEditorWriteableInSession");
    assert_eq!(readonly_of(&workbench, cx, &dir.join("ro.txt")), None, "the session override wins");
    #[expect(clippy::permissions_set_readonly_false, reason = "the test's own file")]
    permissions.set_readonly(false);
    std::fs::set_permissions(&locked, permissions).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

/// readonlyFileSystem.test.ts: a provider registered with `isReadonly` makes its files read-only.
#[gpui::test]
fn a_read_only_extension_file_system_provider_makes_its_files_read_only(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    let readonly = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, scheme: &str| workbench.read_with(cx, |workbench, _| workbench.readonly(scheme, Path::new("/file.txt")));
    workbench.update(cx, |workbench, _| {
        workbench.file_system_providers.insert("ro-fs".into(), true);
        workbench.file_system_providers.insert("rw-fs".into(), false);
    });
    assert_eq!(readonly(&workbench, cx, "ro-fs"), Some(Readonly::Provider));
    assert_eq!(readonly(&workbench, cx, "rw-fs"), None);
    std::fs::remove_dir_all(dir).unwrap();
}

/// mainThreadDocumentsAndEditors.test.ts "propagates initial and dynamic document read-only state": the added
/// document carries `isReadonly`, each change of the session override or the `files.readonly*` settings sends
/// `$acceptReadonlyStateChanged` once, an unchanged state sends nothing.
#[gpui::test]
fn the_host_gets_the_initial_and_changed_read_only_state_of_a_document(cx: &mut TestAppContext) {
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx, dir) = open_with_host(cx, "ro.md", "# Read-only", r#"{"files.readonlyInclude": {"ro.md": true}}"#, HostSync::new(sender));
    workbench.update(cx, |workbench, _| workbench.send_host_changes());
    let added: Vec<_> = receiver.try_iter().filter(|message| message.method == "$acceptDocumentsAndEditorsDelta").flat_map(|message| message.args[0]["addedDocuments"].as_array().cloned().unwrap_or_default()).collect();
    assert_eq!(added.iter().map(|document| document["isReadonly"].clone()).collect::<Vec<_>>(), [serde_json::json!(true)]);

    run(&workbench, cx, "workbench.action.files.setActiveEditorWriteableInSession");
    run(&workbench, cx, "workbench.action.files.setActiveEditorWriteableInSession");
    run(&workbench, cx, "workbench.action.files.resetActiveEditorReadonlyInSession");
    let set = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, key: &str, value: serde_json::Value| {
        workbench.update(cx, |workbench, cx| {
            let before = workbench.model_creation_options();
            let change = workbench.settings.lock().unwrap().update_value(key, Some(&value), config::service::Target::Workspace, None, &[]).unwrap();
            workbench.configuration_changed(&change, before, cx);
        })
    };
    set(&workbench, cx, "files.readonlyExclude", serde_json::json!({"ro.md": true}));
    set(&workbench, cx, "files.readonlyInclude", serde_json::json!({}));
    let changes: Vec<_> = receiver.try_iter().filter(|message| message.method == "$acceptReadonlyStateChanged").map(|message| message.args[1].clone()).collect();
    let [writeable, reset, excluded] = [false, true, false].map(serde_json::Value::Bool);
    assert_eq!(changes, [writeable, reset, excluded], "the second writeable and the include no longer matching change nothing");
    std::fs::remove_dir_all(dir).unwrap();
}

/// markdownEditorBridge.test.ts "propagates document read-only state": an extension's `files.readonlyInclude` write
/// (`$updateConfigurationOption`) runs the workbench's configuration listeners, so the document turns read-only.
#[gpui::test]
fn an_extension_s_configuration_write_reaches_the_workbench_listeners(cx: &mut TestAppContext) {
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx, dir) = open_with_host(cx, "ro.md", "# Read-only", "{}", HostSync::new(sender));
    workbench.update(cx, |workbench, _| workbench.send_host_changes());
    let configuration = exthost::main_thread_configuration::MainThreadConfiguration::new(workbench.read_with(cx, |workbench, _| workbench.settings.clone()), false);
    let json = exthost::rpc::Arg::Json;
    let args = [json(serde_json::json!(5)), json(serde_json::json!("files.readonlyInclude")), json(serde_json::json!({"ro.md": true}))];
    let request = configuration.write_request("$updateConfigurationOption", &args);
    workbench.update_in(cx, |workbench, window, cx| {
        let outcome = workbench.handle_host_request(exthost::session::ForwardedRequest { req: 1, proxy: "workbench", method: "updateConfiguration".into(), args: vec![request] }, window, cx);
        assert!(matches!(outcome, crate::commands::Outcome::Ready(Ok(_))));
    });
    let methods: Vec<_> = receiver.try_iter().filter(|message| message.method != "$acceptDocumentsAndEditorsDelta").map(|message| (message.method, message.args.get(1).cloned())).collect();
    assert_eq!(methods.iter().filter(|(method, _)| *method == "$acceptConfigurationChanged").count(), 1);
    assert!(methods.iter().any(|(method, readonly)| *method == "$acceptReadonlyStateChanged" && *readonly == Some(serde_json::json!(true))), "{methods:?}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn an_edit_in_a_read_only_editor_shows_why_and_escape_closes_it(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "ro.txt", "abc\ndef", r#"{"files.readonlyInclude": {"ro.txt": true}}"#);
    let text = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().document().lines.join("\n"));
    let visible = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.editor_message_visible());
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.editor_focus, cx));
    cx.simulate_keystrokes("x");
    cx.run_until_parked();
    assert_eq!(text(cx), "abc\ndef");
    assert!(visible(cx), "onDidAttemptReadOnlyEdit");
    let alert = workbench.read_with(cx, |workbench, _| workbench.accessibility.alert.clone().unwrap().0);
    let open_settings = "workbench.action.openSettings?%5B%22files.readonly%22%5D";
    assert_eq!(alert, format!("Editor is read-only because the file was set read-only via settings. [Click here](command:{open_settings}) to configure or [toggle for this session](command:workbench.action.files.toggleActiveEditorReadonlyInSession)."));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(!visible(cx), "leaveEditorMessage");

    cx.simulate_keystrokes(&crate::keybindings::primary_keys("secondary-backspace"));
    cx.run_until_parked();
    assert!(!visible(cx), "deleteAllLeft has precondition writable: nothing runs, nothing shows");
    cx.simulate_keystrokes("delete");
    cx.run_until_parked();
    assert_eq!(text(cx), "abc\ndef");
    assert!(visible(cx), "deleteRight is a cursor edit");
    cx.simulate_keystrokes("down");
    cx.run_until_parked();
    assert!(!visible(cx), "onDidChangeCursorPosition");

    run(&workbench, cx, "workbench.action.files.toggleActiveEditorReadonlyInSession");
    cx.simulate_keystrokes("x");
    cx.run_until_parked();
    assert_eq!(text(cx), "abc\nxdef");
    assert!(!visible(cx));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn the_message_goes_above_the_cursor_unless_the_window_top_is_too_close() {
    let editor = gpui::Bounds { origin: gpui::point(300., 80.), size: size(800., 600.) };
    let window = size(1200., 800.);
    // 22px clearance: the 32px tall widget above line 1 at window y 80 starts at 48.
    assert_eq!(layout_in_page(70., 0., 18., size(200., 32.), editor, window), MessageLayout { left: 70., top: -32., below: false });
    let high = gpui::Bounds { origin: gpui::point(300., 40.), ..editor };
    assert_eq!(layout_in_page(70., 0., 18., size(200., 32.), high, window), MessageLayout { left: 70., top: 18., below: true });
    // 15px from the window's right edge: 300 + 1000 + 200 passes 1185.
    assert_eq!(layout_in_page(1000., 100., 18., size(200., 32.), editor, window), MessageLayout { left: 685., top: 68., below: false });
}

/// filesConfigurationService.test.ts: "updateReadonly only notifies when the session override changes" and
/// "multiple single updateReadonly calls fire onDidChangeReadonly multiple times".
#[test]
fn update_readonly_notifies_only_when_the_session_override_changes() {
    let mut overrides = super::SessionOverrides::new();
    let file = |name: &str| ("file".to_owned(), PathBuf::from(format!("/test/{name}")));
    let mut events = 0;
    let mut counts = Vec::new();
    for readonly in [None, Some(true), Some(true), Some(false), Some(false), None, None] {
        events += usize::from(super::apply_readonly(&mut overrides, file("file.txt"), readonly));
        counts.push(events);
    }
    assert_eq!(counts, [0, 1, 1, 2, 2, 3, 3]);

    let changed = ["file1.txt", "file2.txt", "file3.txt"].map(|name| super::apply_readonly(&mut overrides, file(name), Some(true)));
    assert_eq!(changed, [true; 3]);
}

/// A generated interface as sourcekit-lsp names it, whose query holds the path of the file it was asked from.
fn generated_interface() -> serde_json::Value {
    serde_json::json!({ "scheme": "sourcekit-lsp", "authority": "generated-swift-interface", "path": "/UIKit.swiftinterface", "query": "moduleName=UIKit&buildSettingsFrom=file:///project/Sources/App.swift" })
}

/// Opens `uri` with what its provider gave: a string from a content provider, bytes from a file system provider.
fn show_provided(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext, uri: &serde_json::Value, content: serde_json::Value) {
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.try_open_document(uri, &serde_json::Value::Null, &content, false, cx).unwrap();
        workbench.try_show_text_document(uri, &serde_json::json!({ "pinned": true }), window, cx).unwrap();
    });
    cx.run_until_parked();
}

fn active_text(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) -> String {
    workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().document().lines.join("\n"))
}

/// textResourceEditorModel.ts: the model of a resource without a file system provider is a `TextResourceEditorModel`,
/// whose `isReadonly` is always true, and textResourceEditor.ts `setInput` gives that to the code editor.
#[gpui::test]
fn no_edit_reaches_a_content_provider_s_document(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    show_provided(&workbench, cx, &generated_interface(), serde_json::json!("open class View {}\nopen class Button {}"));
    let visible = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.editor_message_visible());
    let original = active_text(&workbench, cx);
    for keys in ["x", "delete", "enter"] {
        cx.simulate_keystrokes(keys);
        cx.run_until_parked();
        assert_eq!(active_text(&workbench, cx), original, "{keys}");
        assert!(visible(cx), "{keys} is a cursor edit");
        assert_eq!(workbench.read_with(cx, |workbench, _| workbench.accessibility.alert.clone().unwrap().0), "Cannot edit in read-only editor");
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
    }
    cx.write_to_clipboard(gpui::ClipboardItem::new_string("pasted".into()));
    run(&workbench, cx, "editor.action.clipboardPasteAction");
    assert_eq!(active_text(&workbench, cx), original, "paste");
    assert!(visible(cx), "paste is a cursor edit");
    cx.simulate_keystrokes("escape");
    for command in ["editor.action.deleteLines", "editor.action.insertLineAfter", "editor.action.formatDocument", "undo", "redo"] {
        run(&workbench, cx, command);
        assert_eq!(active_text(&workbench, cx), original, "{command}");
        assert!(!visible(cx), "{command} has the precondition writable");
    }
    // The session override is for files: filesConfigurationService.ts knows nothing of this resource.
    run(&workbench, cx, "workbench.action.files.setActiveEditorWriteableInSession");
    cx.simulate_keystrokes("x");
    cx.run_until_parked();
    assert_eq!(active_text(&workbench, cx), original);
    std::fs::remove_dir_all(dir).unwrap();
}

/// mainThreadEditor.ts `applyEdits`: codeEditorWidget.ts `executeEdits` makes no edit in a read-only editor, and the
/// extension hears true all the same.
#[gpui::test]
fn an_extension_s_editor_edits_leave_a_content_provider_s_document(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    show_provided(&workbench, cx, &generated_interface(), serde_json::json!("open class View {}"));
    let (id, version) = workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        (crate::host_sync::snapshot_id(editor), editor.text_model().version_id)
    });
    let range = serde_json::json!({ "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 5 });
    let edits = serde_json::json!([{ "range": range, "text": "public" }]);
    for (method, args) in [("$tryApplyEdits", vec![id.clone().into(), version.into(), edits, serde_json::json!({})]), ("$tryInsertSnippet", vec![id.into(), version.into(), "public".into(), serde_json::json!([range]), serde_json::json!({})])] {
        let answer = workbench.update_in(cx, |workbench, window, cx| workbench.answer_host_request("MainThreadTextEditors", method, &args, window, cx));
        assert_eq!((answer, active_text(&workbench, cx).as_str()), (Ok(serde_json::json!(true)), "open class View {}"), "{method}");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

/// bulkTextEdits.ts edits the model whatever its editor allows. A `TextResourceEditorModel` is no working copy: the
/// change makes nothing dirty, so nothing is backed up and the editor closes without a question; the provider's next
/// text replaces it.
#[gpui::test]
fn a_content_provider_s_document_is_never_dirty(cx: &mut TestAppContext) {
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx, dir) = open_with_host(cx, "a.txt", "a", "{}", HostSync::new(sender));
    let uri = generated_interface();
    show_provided(&workbench, cx, &uri, serde_json::json!("open class View {}"));
    let edit = serde_json::json!([{ "resource": uri, "textEdit": { "range": { "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 5 }, "text": "public" } }]);
    workbench.update(cx, |workbench, cx| workbench.apply_workspace_text_edits(&edit, &serde_json::Value::Null, 1, None, cx)).unwrap();
    cx.run_until_parked();
    assert_eq!(active_text(&workbench, cx), "public class View {}");
    workbench.read_with(cx, |workbench, _| {
        assert!(!workbench.editors.active().unwrap().is_dirty());
        assert_eq!((workbench.dirty_editors_in_groups(), workbench.editors.all_editors().filter(|editor| editor.is_dirty()).count()), (Vec::new(), 0));
    });
    let dirty: Vec<_> = receiver.try_iter().filter(|message| message.method == "$acceptModelChanged").map(|message| message.args[2].clone()).collect();
    assert_eq!(dirty, [serde_json::json!(false)], "the host hears of a clean document");

    let args = [uri, serde_json::json!("open class View: Responder {}")];
    workbench.update_in(cx, |workbench, window, cx| workbench.answer_host_request("MainThreadDocumentContentProviders", "$onVirtualDocumentChange", &args, window, cx)).unwrap();
    assert_eq!(active_text(&workbench, cx), "open class View: Responder {}");
    run(&workbench, cx, "workbench.action.closeActiveEditor");
    workbench.read_with(cx, |workbench, _| {
        assert!(workbench.dialogs.is_empty());
        assert_eq!(workbench.editors.active().unwrap().document().path, dir.join("a.txt"), "closed at once");
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// resourceEditorInput.ts `capabilities`: without a file system provider the input is `Untitled`, not `Readonly`, so
/// only the code editor is read-only: editorGroupView.ts's keys, and no lock on the tab.
#[gpui::test]
fn the_context_keys_of_a_content_provider_s_editor(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    show_provided(&workbench, cx, &generated_interface(), serde_json::json!("open class View {}"));
    let keys = ["editorReadonly", "activeEditorIsReadonly", "activeEditorCanToggleReadonly", "activeEditorCanRevert", "activeEditor", "resourceFilename", "resourceExtname", "breadcrumbsPossible"];
    let context = workbench.update_in(cx, |workbench, window, _| workbench.key_context(window));
    let expected = serde_json::json!([true, false, false, false, "workbench.editors.textResourceEditor", "UIKit.swiftinterface", ".swiftinterface", false]);
    assert_eq!(serde_json::json!(keys.map(|key| context[key].clone())), expected, "{keys:?}");
    std::fs::remove_dir_all(dir).unwrap();
}

/// textResourceEditorInput.ts `save`: a resource no file system provider serves is saved as another file.
#[gpui::test]
fn saving_a_content_provider_s_document_asks_for_a_file(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    show_provided(&workbench, cx, &generated_interface(), serde_json::json!("open class View {}"));
    run(&workbench, cx, "workbench.action.files.save");
    assert!(cx.did_prompt_for_new_path(), "Save As");
    let target = dir.join("UIKit.swiftinterface");
    cx.simulate_new_path_selection(|_| Some(target.clone()));
    cx.run_until_parked();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "open class View {}");
    std::fs::remove_dir_all(dir).unwrap();
}

/// textEditorService.ts `createTextEditor`: a scheme with a file system provider opens a file editor, as writable as
/// the provider.
#[gpui::test]
fn a_file_system_provider_s_document_stays_writable(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    workbench.update(cx, |workbench, _| _ = workbench.file_system_providers.insert("rw-fs".into(), false));
    show_provided(&workbench, cx, &serde_json::json!({ "scheme": "rw-fs", "path": "/folder/b.txt" }), serde_json::json!(b"b".to_vec()));
    cx.simulate_keystrokes("x");
    cx.run_until_parked();
    assert_eq!(active_text(&workbench, cx), "xb");
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        assert!(editor.is_dirty() && workbench.breadcrumbs_visible(editor));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// breadcrumbsControl.ts `_canShowBreadcrumbsFor`: none for a resource without a file system provider. Shown, they ended
/// in the file of the query's `buildSettingsFrom` (the comment on rscode#1150).
#[gpui::test]
fn a_content_provider_s_document_has_no_breadcrumbs(cx: &mut TestAppContext) {
    let (workbench, cx, dir) = open(cx, "a.txt", "a", "{}");
    assert!(workbench.read_with(cx, |workbench, _| workbench.breadcrumbs_visible(workbench.editors.active().unwrap())), "a file has them");
    show_provided(&workbench, cx, &generated_interface(), serde_json::json!("open class View {}"));
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        let (scheme, path) = workbench.breadcrumbs_resource(editor, None);
        assert!(!workbench.breadcrumbs_visible(editor), "shows {:?}", workbench.breadcrumb_file_segments(&scheme, &path).0);
    });
    std::fs::remove_dir_all(dir).unwrap();
}
