use std::path::Path;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::Settings;
use exthost::scan::scan_extension;
use gpui::{Entity, Hsla, TestAppContext, VisualTestContext};
use serde_json::json;

use super::*;
use crate::editor::{EditReason, Position};
use crate::host_sync::{HostMessage, HostSync};
use crate::languages::Languages;
use crate::theme::load_theme;

const CODE: &str = "import json\n\ndef f(form, args):\n\tbody = json.loads(form)\n\treturn body, args\n";

/// `name` open with `code`; `islands` has the extension's setting defaults, as a run of the app does.
fn open<'a>(cx: &'a mut TestAppContext, name: &str, code: &str, islands: bool) -> (Entity<Workbench>, &'a mut VisualTestContext, Receiver<HostMessage>) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let mut extensions = vec![scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()];
    for language in ["python", "javascript", "go"] {
        extensions.push(scan_extension(&app_root.join("extensions").join(language), true).unwrap());
    }
    let theme = load_theme(&extensions, "Dark Modern").unwrap();
    let manifest: Value = serde_json::from_str(include_str!("../../../../../../port/extensions/islands/package.json")).unwrap();
    let contributed = [("rscode.islands", &manifest)];
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let next = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("rscode-rainbow-{}-{next}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(name), code).unwrap();
    let workspace = config::workspace::Workspace::folder(dir.clone());
    let registry = Registry::with_extensions(if islands { &contributed } else { &[] });
    let settings = Arc::new(Mutex::new(Settings::load(registry, dir.join("User"), Some(workspace.clone()))));
    let (sender, receiver) = std::sync::mpsc::channel();
    let languages = Languages::new(&extensions);
    let (workbench, cx) = cx.add_window_view(|window, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), Some(workspace), languages, settings, HostSync::new(sender), cx);
        workbench.open_file(dir.join(name), true, window, cx);
        workbench
    });
    cx.run_until_parked();
    (workbench, cx, receiver)
}

/// The colored texts of line `index` as drawn.
fn colors(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, index: usize) -> Vec<(String, Hsla)> {
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        let text = crate::editor::expand_tabs(&editor.document().lines[index], 4);
        workbench.overlay_rainbow(Vec::new(), editor, index, 4).into_iter().map(|(range, style)| (text[range].to_owned(), style.color.unwrap())).collect()
    })
}

fn names(colors: &[(String, Hsla)]) -> Vec<&str> {
    colors.iter().map(|(name, _)| name.as_str()).collect()
}

fn set(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, key: &str, value: Value) {
    workbench.update(cx, |workbench, cx| {
        workbench.settings.lock().unwrap().update_value_derived(key, Some(&value)).unwrap();
        workbench.rainbow_settings_changed(cx);
    });
    cx.run_until_parked();
}

fn edit(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, at: Position, text: &str) {
    workbench.update(cx, |workbench, cx| {
        let editor = workbench.editors.active_mut().unwrap();
        editor.execute_edits(vec![(at, at, text.into(), false)], None, EditReason::Unknown("test")).unwrap();
        let (uri, model) = (editor.document().uri_string(), editor.model.clone());
        workbench.semantic_tokens_content_changed(&uri, cx);
        workbench.rainbow_content_changed(&model, cx);
    });
}

#[gpui::test]
fn rainbow_colors_parameters_and_variables_over_the_line_styles(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let parameters = colors(&workbench, cx, 2);
    let body = colors(&workbench, cx, 3);
    assert_eq!(names(&parameters), ["form", "args"]);
    assert_eq!(names(&body), ["body", "form"], "neither the module json nor its attribute");
    assert_eq!(body[1], parameters[0], "one name has one color");
    assert_eq!(std::collections::HashSet::from([parameters[0].1.to_string(), parameters[1].1.to_string(), body[0].1.to_string()]).len(), 3);
    workbench.read_with(cx, |workbench, _| {
        let editor = workbench.editors.active().unwrap();
        let bold = HighlightStyle { color: Some(gpui::red()), font_weight: Some(gpui::FontWeight::BOLD), ..HighlightStyle::default() };
        let drawn = workbench.overlay_rainbow(vec![(0..9, bold)], editor, 3, 4);
        assert_eq!(drawn[1], (4..8, HighlightStyle { color: Some(body[0].1), ..bold }), "only the color changes");
    });
}

#[gpui::test]
fn previewing_glass_light_keeps_variable_names_readable(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let islands = scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
    let before = colors(&workbench, cx, 2);
    let background = workbench.update(cx, |workbench, cx| {
        workbench.color_themes = crate::theme::color_themes(&[islands]).unwrap();
        workbench.set_color_theme("IsleCode Glass Light", crate::workbench::themes::SettingTarget::Preview, cx);
        assert!(workbench.theme.kind.is_light());
        workbench.color("editor.background")
    });
    let after = colors(&workbench, cx, 2);
    assert_eq!(names(&after), ["form", "args"]);
    assert_eq!(names(&before), names(&after));
    assert!(after.iter().all(|(_, color)| crate::theme::contrast_ratio(background, (*color).into()) >= 4.5));
}

#[gpui::test]
fn rainbow_is_off_without_the_islands_settings(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, false);
    assert_eq!(colors(&workbench, cx, 2), []);
    assert!(workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().text_model().rainbow.is_none()), "nothing is kept or parsed");
}

#[gpui::test]
fn rainbow_settings_recolor_open_editors_at_once(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let before = colors(&workbench, cx, 2);
    set(&workbench, cx, COLORS, json!(["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#00ffff"]));
    let recolored = colors(&workbench, cx, 2);
    assert_eq!(names(&recolored), names(&before));
    assert!(recolored.iter().zip(&before).all(|(new, old)| new.1 != old.1));
    set(&workbench, cx, COLORS, json!(["#ff0000", "#0000ff"]));
    assert_eq!(names(&colors(&workbench, cx, 2)), ["form", "args"], "a shorter spectrum");
    set(&workbench, cx, ENABLED, json!(false));
    assert_eq!(colors(&workbench, cx, 2), []);
    set(&workbench, cx, ENABLED, json!(true));
    assert_eq!(names(&colors(&workbench, cx, 2)), ["form", "args"]);
}

#[gpui::test]
fn rainbow_can_be_off_for_one_language(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    workbench.update(cx, |workbench, cx| {
        let overrides = config::configuration::Overrides { resource: None, override_identifier: Some("python") };
        let target = config::service::Target::User;
        workbench.settings.lock().unwrap().update_value("[python]", Some(&json!({ ENABLED: false })), target, None, &[]).unwrap();
        assert_eq!(workbench.settings.lock().unwrap().get_value(Some(ENABLED), &overrides), Some(json!(false)));
        workbench.rainbow_settings_changed(cx);
    });
    cx.run_until_parked();
    assert_eq!(colors(&workbench, cx, 2), []);
}

#[gpui::test]
fn rainbow_moves_with_an_edit_and_colors_the_new_name_after_the_delay(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let before = colors(&workbench, cx, 3);
    edit(&workbench, cx, Position::new(3, 0), "\tnew = 1\n");
    assert_eq!(colors(&workbench, cx, 3), []);
    assert_eq!(colors(&workbench, cx, 4), before);
    cx.executor().advance_clock(DELAY);
    cx.run_until_parked();
    assert_eq!(names(&colors(&workbench, cx, 3)), ["new"]);
    assert_eq!(colors(&workbench, cx, 4), before);
}

/// An edit made while a job runs drops its result, and the next job brings the colors.
#[gpui::test]
fn rainbow_drops_a_result_of_an_older_version(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let model = workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().model.clone());
    edit(&workbench, cx, Position::new(0, 0), "x = 1\n");
    let job = model.borrow_mut().rainbow.as_mut().unwrap().next_job();
    edit(&workbench, cx, Position::new(0, 0), "y = 1\n");
    let result = job.run();
    assert!(model.borrow_mut().rainbow.as_mut().unwrap().accept(result).is_err());
    cx.executor().advance_clock(DELAY);
    cx.run_until_parked();
    assert_eq!(names(&colors(&workbench, cx, 0)), ["y"]);
    assert_eq!(names(&colors(&workbench, cx, 1)), ["x"]);
}

#[gpui::test]
fn rainbow_follows_the_language_of_the_model(cx: &mut TestAppContext) {
    let (workbench, cx, _receiver) = open(cx, "a.py", CODE, true);
    let change = |language: &str, cx: &mut VisualTestContext| {
        workbench.update(cx, |workbench, cx| {
            let (scheme, path) = {
                let document = workbench.editors.active().unwrap().document();
                (document.scheme.clone(), document.path.clone())
            };
            workbench.set_model_language(&scheme, &path, language, cx);
        });
        cx.run_until_parked();
    };
    change("plaintext", cx);
    assert_eq!(colors(&workbench, cx, 2), []);
    change("python", cx);
    assert_eq!(names(&colors(&workbench, cx, 2)), ["form", "args"]);
}

/// Answers the document provider's requests with `data` (5 numbers per token).
fn answer(receiver: &Receiver<HostMessage>, data: &[u32], cx: &mut VisualTestContext) {
    let values = [1, 1, data.len() as u32];
    let bytes: Vec<u8> = values.iter().chain(data).flat_map(|value| value.to_le_bytes()).collect();
    for message in receiver.try_iter().filter(|message| message.method == "$provideDocumentSemanticTokens") {
        let _ = message.reply.expect("a call").send(Ok(json!(bytes)));
    }
    cx.run_until_parked();
}

fn register_provider(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| {
        workbench.settings.lock().unwrap().update_value_derived("editor.semanticHighlighting.enabled", Some(&json!(true))).unwrap();
        let legend = json!({ "tokenTypes": ["function", "variable", "parameter"], "tokenModifiers": ["readonly", "defaultLibrary"] });
        workbench.language_features.register("$registerDocumentSemanticTokensProvider", vec![json!(7), json!("*"), legend, json!(8)]);
        workbench.semantic_tokens_settings_changed(false, cx);
        workbench.semantic_tokens_providers_changed(cx);
    });
    cx.executor().advance_clock(Duration::from_millis(2000));
    cx.run_until_parked();
}

/// A language without a grammar has the colors of its language server's variables.
#[gpui::test]
fn rainbow_takes_the_variables_of_a_language_server(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = open(cx, "a.go", "func f(a int) {\n\tb := a\n\tprintln(b, os)\n}\n", true);
    assert_eq!(colors(&workbench, cx, 0), []);
    register_provider(&workbench, cx);
    // f is a function, os a variable of the default library.
    answer(&receiver, &[0, 5, 1, 0, 0, 0, 2, 1, 2, 0, 1, 1, 1, 1, 0, 0, 5, 1, 2, 0, 1, 9, 1, 1, 0, 0, 3, 2, 1, 3], cx);
    let (first, second, third) = (colors(&workbench, cx, 0), colors(&workbench, cx, 1), colors(&workbench, cx, 2));
    assert_eq!((names(&first), names(&second), names(&third)), (vec!["a"], vec!["b", "a"], vec!["b"]));
    assert_eq!((first[0].1, third[0].1), (second[1].1, second[0].1));
}

/// With a grammar too, the server says what is a variable and the tree whose it is.
#[gpui::test]
fn rainbow_prefers_the_language_server_over_the_tree(cx: &mut TestAppContext) {
    let (workbench, cx, receiver) = open(cx, "a.py", "from m import r\ndef f(a):\n\tshared(a, r, k=a)\n", true);
    assert_eq!(names(&colors(&workbench, cx, 2)), ["a", "a"]);
    register_provider(&workbench, cx);
    answer(&receiver, &[0, 14, 1, 1, 0, 1, 6, 1, 2, 0, 1, 1, 6, 1, 0, 0, 7, 1, 2, 0, 0, 3, 1, 1, 0, 0, 3, 1, 2, 0, 0, 2, 1, 2, 0], cx);
    assert_eq!(colors(&workbench, cx, 0), []);
    assert_eq!(names(&colors(&workbench, cx, 2)), ["shared", "a", "a"], "a name of another file, but no import and no keyword");
    // The provider answers an edit: until then the colors move and the tree does not take over.
    edit(&workbench, cx, Position::new(0, 0), "\n");
    cx.executor().advance_clock(DELAY);
    cx.run_until_parked();
    assert_eq!(names(&colors(&workbench, cx, 3)), ["shared", "a", "a"]);
}
