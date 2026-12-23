//! Frame time of a trackpad scroll on each scrolling surface of a 1440x900 workbench with every built-in extension
//! installed and running: each frame is one 30px pixel wheel event, then the draw. Text is laid out by gpui's
//! NoopTextSystem (CoreText needs the main thread, which libtest never gives) and nothing reaches the GPU.
//! Run in release with `cargo gc test --release -p app -- --ignored scroll_frame_time --nocapture --test-threads=1`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use config::registry::Registry;
use config::service::Settings;
use config::workspace::Workspace;
use exthost::extension_management::UserExtensions;
use gpui::{AppContext, HeadlessAppContext, InputEvent, Modifiers, Pixels, Point, ScrollDelta, ScrollEvent, TouchPhase, WindowHandle, point, px, size};
use serde_json::{Value, json};

use super::Workbench;
use crate::host_sync::HostSync;
use crate::languages::Languages;
use crate::theme::load_theme;

const FRAMES: usize = 600;
const FRAME_BUDGET_MS: f64 = 8.;

fn report_frame_times(label: &str, times: &mut [f64]) -> bool {
    times.sort_by(f64::total_cmp);
    let count = times.len();
    let (median, p95, p99, max) = (times[count / 2], times[count * 95 / 100], times[count * 99 / 100], times[count - 1]);
    eprintln!("{label}: median {median:.2} ms, p95 {p95:.2} ms, p99 {p99:.2} ms, max {max:.2} ms");
    median < FRAME_BUDGET_MS && p95 < FRAME_BUDGET_MS && p99 < FRAME_BUDGET_MS
}

fn check_scroll_frame_times(label: &str, times: &mut [f64]) {
    let count = times.len();
    assert!(report_frame_times(label, times), "{label}: median {:.2} ms, p95 {:.2} ms, p99 {:.2} ms, the gate is {FRAME_BUDGET_MS} ms", times[count / 2], times[count * 95 / 100], times[count * 99 / 100]);
}

#[test]
#[should_panic(expected = "p95 2.00 ms, p99 8.00 ms")]
fn scroll_frame_time_gate_rejects_slow_tail() {
    let mut times = [2.; FRAMES];
    times[..5].fill(9.);
    check_scroll_frame_times("Synthetic scroll", &mut times);

    times[0] = FRAME_BUDGET_MS;
    check_scroll_frame_times("Synthetic scroll", &mut times);
}

struct Fixture {
    dir: PathBuf,
    cx: HeadlessAppContext,
    window: WindowHandle<Workbench>,
}

/// A folder of 800 files and a 20000-line TypeScript file, opened with the built-in extensions, as `code <folder>`,
/// `user_settings` the user's settings.json.
fn fixture(name: &str, user_settings: &str) -> Fixture {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let extensions = exthost::scan::scan_builtin_extensions(&app_root.join("extensions")).unwrap();
    let theme = load_theme(&extensions, "Dark Modern").unwrap();
    let described: Vec<(&str, &Value)> = extensions.iter().map(|extension| (extension.id.as_str(), &*extension.description)).collect();
    let dir = std::env::temp_dir().join(format!("code-gpui-scroll-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let folder = dir.join("folder");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(dir.join("User")).unwrap();
    std::fs::write(dir.join("User/settings.json"), user_settings).unwrap();
    for index in 0..800 {
        std::fs::write(folder.join(format!("file{index:03}.ts")), "").unwrap();
    }
    let source: String = (0..20000).map(|line| format!("export function f{line}(value: number): string {{ return `${{value + {line}}}`; }}\n")).collect();
    std::fs::write(folder.join("large.ts"), source).unwrap();
    let settings = Arc::new(Mutex::new(Settings::load(Registry::with_extensions(&described), dir.join("User"), Some(Workspace::folder(folder.clone())))));
    let languages = Languages::new(&extensions);
    let mut cx = HeadlessAppContext::new(Arc::new(gpui::NoopTextSystem));
    let user = UserExtensions::new(dir.join("extensions"), "1.147.0");
    let window = cx
        .open_window(size(px(1440.), px(900.)), |_, cx| {
            cx.new(|cx| {
                let mut workbench = Workbench::new(theme, app_root.clone(), Some(Workspace::folder(folder.clone())), languages, settings, HostSync::new(std::sync::mpsc::channel().0), cx);
                workbench.skip_dialogs = true;
                workbench.load_keybindings(crate::keybindings::default_keybindings(&extensions), dir.join("User/keybindings.json"));
                workbench.host.set_running_extensions(&extensions);
                workbench.extensions = extensions.clone();
                workbench.set_installed_extensions(extensions.clone(), user, Vec::new(), cx);
                workbench
            })
        })
        .unwrap();
    cx.run_until_parked();
    Fixture { dir, cx, window }
}

impl Fixture {
    fn run(&mut self, command: &str, args: Vec<Value>) {
        self.window.update(&mut self.cx, |workbench, window, cx| drop(workbench.execute_command(command, args, window, cx))).unwrap();
        self.cx.run_until_parked();
    }

    fn frame(&mut self, scroll: Option<Point<Pixels>>) -> f64 {
        self.cx
            .update_window(self.window.into(), |_, window, cx| {
                let start = Instant::now();
                if let Some(position) = scroll {
                    let event = ScrollEvent { position, delta: ScrollDelta::Pixels(point(px(0.), px(-30.))), modifiers: Modifiers::none(), touch_phase: TouchPhase::Moved, source: gpui::ScrollSource::Pointer };
                    window.dispatch_event(event.to_platform_input(), cx);
                }
                window.draw(cx).clear(cx);
                start.elapsed().as_secs_f64() * 1000.
            })
            .unwrap()
    }

    /// Scrolls at `position` for `FRAMES` frames and checks the frame times against the gate; `scrolled` reads how
    /// far the surface moved, which must pass `min_scrolled`.
    fn measure(mut self, surface: &str, position: Point<Pixels>, min_scrolled: f32, scrolled: impl Fn(&Workbench) -> f32) {
        self.frame(None);
        let mut times: Vec<f64> = (0..FRAMES).map(|_| self.frame(Some(position))).collect();
        let moved = self.window.update(&mut self.cx, |workbench, _, _| scrolled(workbench)).unwrap();
        std::fs::remove_dir_all(&self.dir).unwrap();
        check_scroll_frame_times(&format!("{surface}, scrolled {moved}"), &mut times);
        assert!(moved > min_scrolled, "{surface} scrolled {moved}");
    }
}

fn expanded_explorer_fixture(name: &str, folders: usize, files_per_folder: usize) -> Fixture {
    let mut fixture = fixture(name, "{}");
    let folder = fixture.dir.join("folder");
    let mut dirs = Vec::with_capacity(folders);
    for index in 0..folders {
        let dir = folder.join(format!("dir{index:02}"));
        std::fs::create_dir(&dir).unwrap();
        for file in 0..files_per_folder {
            std::fs::write(dir.join(format!("file{file:02}.ts")), "").unwrap();
        }
        dirs.push(dir);
    }

    // Wait out the 100 ms window for sub-second mtimes on APFS (`explorer::settled_mtime`).
    std::thread::sleep(std::time::Duration::from_millis(200));

    let root_uri = crate::editor::uri_string("file", &folder);
    let expanded: Vec<_> = dirs.iter().map(|dir| format!("{root_uri}::{}", crate::editor::uri_string("file", dir))).collect();
    fixture
        .window
        .update(&mut fixture.cx, |workbench, _, cx| {
            let tree = workbench.folder.as_mut().unwrap();
            tree.restore_view_state(&json!({ "expanded": expanded }));
            assert!(dirs.iter().all(|dir| tree.is_expanded(dir)));
            cx.notify();
        })
        .unwrap();
    fixture.cx.run_until_parked();
    fixture
}

#[test]
#[ignore]
fn explorer_scroll_frame_time() {
    let mut fixture = fixture("explorer", "{}");
    fixture.run("workbench.view.explorer", Vec::new());
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.explorer.scroll.bounds().center()).unwrap();
    fixture.measure("Explorer, 801 files", position, 5000., |workbench| f32::from(-workbench.explorer.scroll.offset().y));
}

#[test]
#[ignore]
fn expanded_explorer_scroll_frame_time() {
    let mut fixture = expanded_explorer_fixture("expanded-explorer", 80, 150);
    fixture.run("workbench.view.explorer", Vec::new());
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.explorer.scroll.bounds().center()).unwrap();
    fixture.measure("Explorer, 80 expanded folders with 150 files each", position, 15000., |workbench| f32::from(-workbench.explorer.scroll.offset().y));
}

#[test]
#[ignore]
fn extensions_scroll_frame_time() {
    let mut fixture = fixture("extensions", "{}");
    fixture.run("workbench.extensions.search", vec![Value::from("@builtin")]);
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.extensions_viewlet.panes[0].scroll.0.borrow().base_handle.bounds().center()).unwrap();
    fixture.measure("Extensions @builtin", position, 1000., |workbench| f32::from(-workbench.extensions_viewlet.panes[0].scroll.0.borrow().base_handle.offset().y));
}

#[test]
#[ignore]
fn editor_scroll_frame_time() {
    let mut fixture = fixture("editor", "{}");
    let file = fixture.dir.join("folder/large.ts");
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Editor, 20000 lines", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

/// A UserView of 500 rows. With filters, its toolbar has a badge and three chips stand over the table.
fn user_view_scroll_frame_time(name: &str, filters: bool) {
    let mut fixture = fixture(name, "{}");
    let columns: Vec<Value> = (0..8).map(|column| json!({ "name": format!("Column {column}"), "valueType": { "type": if column % 2 == 0 { "string" } else { "int" } } })).collect();
    let rows: Vec<Value> = (0..500).map(|row| json!({ "mainId": row + 1, "values": (0..8).map(|column| json!({ "value": if column % 2 == 0 { json!(format!("Value {row} {column}")) } else { json!(row * column) } })).collect::<Vec<_>>() })).collect();
    let arguments: Vec<Value> = ["state", "owner", "note"].iter().map(|name| json!({ "name": name, "argType": { "type": "string" }, "optional": true })).collect();
    let args = if filters { json!({ "state": "open", "owner": "Ann", "note": "sent" }) } else { json!({}) };
    let view = json!({ "info": { "arguments": arguments, "columns": columns }, "result": { "attributes": { "type": "table", "title": "Records", "lazy_load": { "pagination": { "per_page": 500 } } }, "rows": rows, "columnAttributes": vec![json!({}); 8] } });
    fixture.run("_isle.ozma.userView", vec![json!({ "session": "scroll", "open": true, "schema": "crm", "name": "records", "connection": "crm", "home": true, "args": args })]);
    let load = |fixture: &mut Fixture| {
        // The pending answer is the page's own channel, so it has to outlive the measurement.
        let reply = fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.execute_command("_isle.ozma.userView", vec![json!({ "session": "scroll", "view": view, "pageSize": 500 })], window, cx)).unwrap();
        fixture.cx.run_until_parked();
        reply
    };
    let _reply = load(&mut fixture);
    fixture.frame(None);
    fixture.measure(&format!("UserView, 500 rows, {} filters", if filters { 3 } else { 0 }), point(px(900.), px(500.)), 300., |workbench| workbench.ozma.as_ref().unwrap().first_shown_row() as f32);
}

#[test]
#[ignore]
fn user_view_table_scroll_frame_time() {
    user_view_scroll_frame_time("user-view", false);
}

#[test]
#[ignore]
fn filtered_user_view_table_scroll_frame_time() {
    user_view_scroll_frame_time("user-view-filters", true);
}

#[test]
#[ignore]
fn non_ascii_editor_scroll_frame_time() {
    let mut fixture = fixture("editor-thai", "{}");
    let file = fixture.dir.join("folder/large_thai.ts");
    let source: String = (0..20000).map(|line| format!("export function f{line}(): string {{ return \"ที่นี่มีน้ำใสๆ {line}\"; }}\n")).collect();
    std::fs::write(&file, source).unwrap();
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Editor, 20000 non-ASCII lines", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

#[test]
#[ignore]
fn editor_among_notebook_tabs_scroll_frame_time() {
    let mut fixture = fixture("editor-notebook-tabs", "{}");
    let folder = fixture.dir.join("folder");
    let cells: Vec<Value> = (0..60)
        .map(|index| match index % 3 {
            0 => json!({ "cellKind": 1, "language": "markdown", "source": format!("## Section {index}\n\nText of section {index}."), "outputs": [], "metadata": {} }),
            _ => json!({ "cellKind": 2, "language": "python", "source": (0..12).map(|line| format!("value_{index}_{line} = compute({line})")).collect::<Vec<_>>().join("\n"), "outputs": [], "metadata": {} }),
        })
        .collect();
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            for notebook in 0..8 {
                let uri = json!({ "scheme": "untitled", "authority": "", "path": format!("Untitled-{notebook}.ipynb"), "query": "", "fragment": "" });
                let key = crate::notebook::uri_string(&uri);
                workbench.host.notebooks.held.push(key.clone());
                workbench.add_notebook(uri.clone(), "jupyter-notebook", &json!({ "cells": cells, "metadata": {} }), false, cx);
                workbench.show_notebook(&key, &json!({}), window, cx).unwrap();
                workbench.host.notebooks.held.clear();
            }
            workbench.open_file(folder.join("large.ts"), true, window, cx);
        })
        .unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Editor among 8 notebook tabs", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

/// The editor of `editor_scroll_frame_time` with an agent's change of 1500 lines, which the scroll goes through.
#[test]
#[ignore]
fn agent_edit_scroll_frame_time() {
    let mut fixture = fixture("agent-edit", "{}");
    let file = fixture.dir.join("folder/large.ts");
    let answer: String = (0..1500).map(|line| format!("export function g{line}(value: number): string {{ return `${{value + {line}}}`; }}\n")).collect();
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| super::agent_edit::tests::propose(workbench, format!("```\n{answer}```"), window, cx)).unwrap();
    fixture.cx.run_until_parked();
    assert!(fixture.window.read_with(&fixture.cx, |workbench, _| super::agent_edit::tests::proposed(workbench)).unwrap());
    fixture.measure("Editor with an agent's change of 1500 lines", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

/// The editor of `editor_scroll_frame_time` tokenized by VS Code's tree-sitter grammar, its parse done.
#[test]
#[ignore]
fn tree_sitter_editor_scroll_frame_time() {
    let mut fixture = fixture("tree-sitter-editor", r#"{ "editor.experimental.preferTreeSitter.typescript": true }"#);
    let file = fixture.dir.join("folder/large.ts");
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    let tree_sitter = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.editors.active().unwrap().document().tokens.is_tree_sitter()).unwrap();
    assert!(tree_sitter);
    fixture.measure("Editor, 20000 lines, tree-sitter", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

/// The editor of `editor_scroll_frame_time` with an extension's decorations on every line: a blame gutter as
/// IntelliJ-style annotations set it (a `before` per line with CSS appended to `textDecoration`) and a bordered,
/// colored range with a hover message.
#[test]
#[ignore]
fn decorated_editor_scroll_frame_time() {
    let mut fixture = fixture("decorated-editor", "{}");
    let file = fixture.dir.join("folder/large.ts");
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            let id = crate::host_sync::snapshot_id(workbench.editors.active().unwrap());
            let gutter = serde_json::json!({ "before": { "color": { "id": "editorLineNumber.foreground" }, "margin": "0 1.5em 0 0", "fontStyle": "normal", "fontWeight": "normal" } });
            let range = serde_json::json!({ "backgroundColor": "rgb(63 185 80 / 40%)", "borderWidth": "0 0 2px 0", "borderStyle": "solid", "borderColor": "#e5534b", "borderRadius": "6px", "fontWeight": "700" });
            let css = "none; display: inline-block; vertical-align: top; box-sizing: content-box; width: 30ch; padding: 0 1ch; font-size: 90%; background: var(--vscode-editorGutter-background); box-shadow: inset 2px 0 #4078c0; overflow: hidden; white-space: pre";
            let gutters: Vec<Value> = (1..=20000).map(|line| serde_json::json!({ "range": { "startLineNumber": line, "startColumn": 1, "endLineNumber": line, "endColumn": 1 }, "renderOptions": { "before": { "contentText": format!("3f31a22 2026-01-{:02} Author", line % 28 + 1), "textDecoration": css } } })).collect();
            let ranges: Vec<Value> = (1..=20000).map(|line| serde_json::json!({ "range": { "startLineNumber": line, "startColumn": 17, "endLineNumber": line, "endColumn": 22 }, "hoverMessage": "Decoration hover message" })).collect();
            for (key, options, decorations) in [("TextEditorDecorationType1", gutter, gutters), ("TextEditorDecorationType2", range, ranges)] {
                workbench.answer_host_request("MainThreadTextEditors", "$registerTextEditorDecorationType", &[Value::from("test"), Value::from(key), options], window, cx).unwrap();
                workbench.answer_host_request("MainThreadTextEditors", "$trySetDecorations", &[Value::from(id.clone()), Value::from(key), Value::from(decorations)], window, cx).unwrap();
            }
        })
        .unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Decorated editor, 20000 lines", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

#[test]
#[ignore]
fn settings_scroll_frame_time() {
    let mut fixture = fixture("settings", "{}");
    fixture.run("workbench.action.openSettings2", Vec::new());
    fixture.window
        .update(&mut fixture.cx, |workbench, _, cx| {
            // The whole tree, as after a cleared search, not Commonly Used alone.
            workbench.settings_editor.category = None;
            workbench.render_settings(cx);
        })
        .unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Settings, whole tree", point(px(900.), px(500.)), 100., |workbench| workbench.settings_editor.tree.logical_scroll_top().item_ix as f32);
}

#[test]
#[ignore]
fn settings_search_scroll_frame_time() {
    let mut fixture = fixture("settings-search", "{}");
    fixture.run("workbench.action.openSettings2", vec![json!("editor")]);
    fixture.measure("Settings, search for 'editor'", point(px(900.), px(500.)), 100., |workbench| workbench.settings_editor.tree.logical_scroll_top().item_ix as f32);
}

/// Five repositories of 150 changes each, registered as the git extension registers them.
fn register_repositories(fixture: &mut Fixture) {
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            for handle in 0..5u64 {
                let root = format!("/w/repo{handle}");
                let input = json!({ "scheme": "vscode-scm", "path": format!("git/scm{handle}/input") });
                drop(workbench.handle_scm_request("$registerSourceControl", &[json!(handle), Value::Null, json!("git"), json!("Git"), json!({ "scheme": "file", "path": root }), Value::Null, input], window, cx));
                let resources: Vec<Value> = (1..=150).map(|index| json!([index, { "scheme": "file", "path": format!("{root}/src/file{index:03}.ts") }, [null, null], "Modified", false, false, "", null, null, null])).collect();
                drop(workbench.handle_scm_request("$registerGroups", &[json!(handle), json!([[2, "workingTree", "Changes", {}, false]]), json!([[2, [[0, 0, resources]]]])], window, cx));
            }
        })
        .unwrap();
    fixture.cx.run_until_parked();
}

#[test]
#[ignore]
fn scm_scroll_frame_time() {
    let mut fixture = fixture("scm", "{}");
    register_repositories(&mut fixture);
    fixture.run("workbench.view.scm", Vec::new());
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.scrollable_handle("scm-list").bounds().center()).unwrap();
    fixture.measure("Source Control, 750 changes", position, 5000., |workbench| f32::from(-workbench.scrollable_handle("scm-list").offset().y));
}

/// The focused Explorer scrolled beside Source Control in the secondary side bar, which must not draw again.
#[test]
#[ignore]
fn explorer_beside_scm_scroll_frame_time() {
    let mut fixture = fixture("explorer-beside-scm", "{}");
    register_repositories(&mut fixture);
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.move_view_container("workbench.view.scm", super::layout::Part::AuxiliaryBar, window, cx)).unwrap();
    fixture.run("workbench.view.explorer", Vec::new());
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| window.focus(&workbench.explorer.focus.clone(), cx)).unwrap();
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.explorer.scroll.bounds().center()).unwrap();
    fixture.measure("Explorer beside Source Control, 801 files", position, 5000., |workbench| f32::from(-workbench.explorer.scroll.offset().y));
}

#[test]
#[ignore]
fn problems_scroll_frame_time() {
    let mut fixture = fixture("problems", "{}");
    let file = fixture.dir.join("folder/large.ts");
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            workbench.open_file(file, true, window, cx);
            let resource = workbench.editors.active().unwrap().document().uri_string();
            let markers: Vec<Value> = (1..=3000).map(|line| json!({ "severity": 8, "message": format!("Cannot find name 'f{line}'."), "source": "ts", "code": "2304", "startLineNumber": line, "startColumn": 1, "endLineNumber": line, "endColumn": 7 })).collect();
            workbench.diagnostics.service.change_one("typescript", &resource, &markers, false);
        })
        .unwrap();
    fixture.run("workbench.actions.view.problems", Vec::new());
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.scrollable_handle("problems-tree").bounds().center()).unwrap();
    fixture.measure("Problems, 3000 markers", position, 5000., |workbench| f32::from(-workbench.scrollable_handle("problems-tree").offset().y));
}

fn notebook_cells(count: usize) -> Value {
    let markdown = |index: usize| format!("## Section {index}\n\nThe model compares **{index} runs** of the simulation on the same seeds and reports the peak, its spread and the day of the peak.\n\n1. Write the prediction before the runs.\n2. Rank the options on the same seeds, $R_0 = 2.5$.\n\n$$H = \\frac{{\\log (R/S)}}{{\\log n}}$$\n");
    let code = |index: usize| (0..12).map(|line| format!("value_{index}_{line} = np.asarray(results['option_{index}'])[{line}::2].mean() * {line} + offset  # {line}")).collect::<Vec<_>>().join("\n");
    let stdout = |text: String| json!({ "mime": "application/vnd.code.notebook.stdout", "valueBytes": text.into_bytes() });
    let cells = (0..count).map(|index| match index % 3 {
        0 => json!({ "cellKind": 1, "language": "markdown", "source": markdown(index), "outputs": [], "metadata": {} }),
        _ => {
            let mut outputs = vec![json!({ "outputId": format!("out-{index}-text"), "items": [stdout(format!("peak {index}: 112.9 (91-136), day 61\n"))] })];
            if index % 6 == 2 {
                outputs.push(json!({ "outputId": format!("out-{index}-image"), "items": [{ "mime": "image/png", "valueBytes": [137, 80, 78, 71, 13, 10, 26, 10] }] }));
            }
            json!({ "cellKind": 2, "language": "python", "source": code(index), "outputs": outputs, "metadata": {} })
        }
    });
    Value::Array(cells.collect())
}

#[test]
#[ignore]
fn notebook_scroll_frame_time() {
    let mut fixture = fixture("notebook", "{}");
    let uri = json!({ "scheme": "untitled", "authority": "", "path": "Untitled-1.ipynb", "query": "", "fragment": "" });
    let data = json!({ "cells": notebook_cells(200), "metadata": {} });
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            let key = crate::notebook::uri_string(&uri);
            workbench.host.notebooks.held.push(key.clone());
            workbench.add_notebook(uri.clone(), "jupyter-notebook", &data, false, cx);
            workbench.show_notebook(&key, &json!({}), window, cx).unwrap();
            workbench.host.notebooks.held.clear();
        })
        .unwrap();
    for _ in 0..3 {
        fixture.cx.run_until_parked();
        fixture.frame(None);
    }
    let tab = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.active_notebook_tab().unwrap().0).unwrap();
    let bounds = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.notebook_list_scroller(tab).bounds()).unwrap();
    let position = point(bounds.origin.x + bounds.size.width / 3., bounds.origin.y + bounds.size.height / 2.);
    fixture.measure("Notebook, 200 cells", position, 5000., move |workbench| workbench.notebook_list_scroller(tab).position().y);
}

/// The editor scrolled while the Explorer has its file focused, among 40 expanded folders of 40 files: every
/// `key_context` of the frame reads the focused row's keys.
#[test]
#[ignore]
fn editor_beside_expanded_explorer_scroll_frame_time() {
    let mut fixture = expanded_explorer_fixture("editor-expanded-explorer", 40, 40);
    let file = fixture.dir.join("folder/large.ts");
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            workbench.open_file(file.clone(), true, window, cx);
            let tree = workbench.folder.as_mut().unwrap();
            tree.click_select(&file, false, false);
        })
        .unwrap();
    fixture.cx.run_until_parked();
    fixture.measure("Editor, the Explorer's file focused", point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

/// A key typed in the terminal panel, echoed by the shell, then drawn: each frame is one byte of output through
/// `terminal_data` and the draw, over a full 10000-line scrollback. The gate is 16 ms at p95, a 60 Hz frame.
#[test]
#[ignore]
fn terminal_typing_frame_time() {
    let mut fixture = fixture("terminal", "{}");
    fixture.run("workbench.action.terminal.new", Vec::new());
    let id = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.terminal_view.active_instance_id().unwrap()).unwrap();
    let output = |fixture: &mut Fixture, bytes: &[u8]| {
        fixture.window.update(&mut fixture.cx, |workbench, window, cx| {
            workbench.terminal_data(id, bytes, window, cx);
        })
        .unwrap();
    };
    let history: String = (0..12000).map(|line| format!("\x1b[32m-rw-r--r--\x1b[0m  1 user  staff  {line:>8} \x1b[1;34mfile_{line}.txt\x1b[0m\r\n")).collect();
    output(&mut fixture, history.as_bytes());
    output(&mut fixture, b"$ ");
    fixture.frame(None);
    let mut times = Vec::new();
    for index in 0..FRAMES {
        let start = Instant::now();
        output(&mut fixture, if index % 80 == 79 { b"\r\n$ " } else { b"x" });
        times.push(start.elapsed().as_secs_f64() * 1000. + fixture.frame(None));
    }
    std::fs::remove_dir_all(&fixture.dir).unwrap();
    times.sort_by(f64::total_cmp);
    let (median, p95, max) = (times[times.len() / 2], times[times.len() * 95 / 100], times[times.len() - 1]);
    eprintln!("Terminal typing: median {median:.2} ms, p95 {p95:.2} ms, max {max:.2} ms");
    assert!(p95 < 16., "terminal typing: p95 {p95:.2} ms, the gate is 16 ms");
}

/// The Git tool window's log of 100,000 commits, every tenth one a merge, so that the graph has lanes to draw.
#[test]
#[ignore]
fn git_log_scroll_frame_time() {
    const COMMITS: usize = 100_000;
    let mut fixture = fixture("git-log", r#"{ "rscode.design": "islands" }"#);
    let folder = fixture.dir.join("folder");
    let mut stream = String::from("blob\nmark :1\ndata 1\nx\n");
    for index in 0..COMMITS {
        let (mark, time) = (index + 2, 1_500_000_000 + index * 60);
        stream.push_str(&format!("commit refs/heads/main\nmark :{mark}\ncommitter Author {} <author@example.com> {time} +0000\ndata <<END\nCommit number {index} changes something worth a line\nEND\n", index % 40));
        if index > 0 {
            stream.push_str(&format!("from :{}\n", mark - 1));
        }
        if index % 10 == 9 {
            stream.push_str(&format!("merge :{}\n", mark - 6));
        }
        stream.push_str("M 100644 :1 file\n\n");
    }
    let git = crate::git_command::GitRunner::new("git", &folder, Arc::default());
    git.run(&crate::git_command::GitCommand::new(["init", "-q", "-b", "main"])).unwrap();
    git.run(&crate::git_command::GitCommand::new(["fast-import", "--quiet"]).input(stream)).unwrap();
    fixture
        .window
        .update(&mut fixture.cx, |workbench, window, cx| {
            let input = json!({ "scheme": "vscode-scm", "path": "git/scm0/input" });
            drop(workbench.handle_scm_request("$registerSourceControl", &[json!(0), Value::Null, json!("git"), json!("Git"), json!({ "scheme": "file", "path": folder }), Value::Null, input], window, cx));
        })
        .unwrap();
    fixture.run("rscode.toolWindow.git", Vec::new());
    let mut loaded = 0;
    for _ in 0..40 {
        fixture.frame(None);
        fixture.cx.run_until_parked();
        loaded = fixture.window.update(&mut fixture.cx, |workbench, _, cx| workbench.load_git_log_to_the_end(cx)).unwrap();
        if loaded == COMMITS {
            break;
        }
    }
    assert_eq!(loaded, COMMITS);
    fixture.cx.run_until_parked();
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.git_log_center()).unwrap();
    fixture.measure("Git log of 100,000 commits", position, 10_000., Workbench::git_log_scrolled);
}


/// Measure painting after a SourceKit response, independently of provider and build-server latency.
fn swift_editor(styled: bool) {
    use crate::semantic_tokens::{SemanticToken, TokenStyle};

    let mut fixture = fixture(if styled { "swift-styled" } else { "swift-plain" }, "{}");
    let file = fixture.dir.join("folder/Large.swift");
    let text: String = (0..20_000).map(|line| format!("let sample{line:05} = RGBColor(red: {line}, green: 128, blue: 32)\n")).collect();
    assert_eq!(text.lines().count(), 20_000);
    std::fs::write(&file, text).unwrap();
    fixture.window.update(&mut fixture.cx, |workbench, window, cx| workbench.open_file(file, true, window, cx)).unwrap();
    fixture.cx.run_until_parked();
    if styled {
        fixture.window.update(&mut fixture.cx, |workbench, _, cx| {
            let editor = workbench.editors.active_mut().unwrap();
            let tokens = (0..20_000).flat_map(|line| [(4, 15, "#9CDCFE"), (18, 26, "#4EC9B0")].map(move |(start, end, color)| {
                SemanticToken { line, start, end, style: TokenStyle { foreground: Some(color.into()), ..Default::default() } }
            })).collect();
            editor.text_model_mut().semantic_tokens.set(tokens, true);
            workbench.install_scroll_fixture_hints((1..=20_000).map(|line| json!({
                "position": {"lineNumber": line, "column": 16}, "label": ": RGBColor", "kind": 1
            })));
            assert_eq!(workbench.semantic_token_styles(workbench.editors.active().unwrap(), 1000, 4).len(), 2);
            assert_eq!(workbench.inlay_hints_for_line(1000).len(), 1);
            cx.notify();
        }).unwrap();
    }
    let label = if styled { "Swift, 40000 semantic tokens and 20000 inlay hints" } else { "Swift, no semantic overlays" };
    fixture.measure(label, point(px(900.), px(500.)), 5000., |workbench| workbench.editors.active().unwrap().scroll.top);
}

#[test]
#[ignore]
fn swift_plain_scroll_frame_time() {
    swift_editor(false);
}

#[test]
#[ignore]
fn swift_styled_scroll_frame_time() {
    swift_editor(true);
}

/// A paused LLDB session after a burst of log messages and repeated REPL evaluations.
#[test]
#[ignore]
fn lldb_console_scroll_frame_time() {
    use super::debug_service::DebugFocus;
    use crate::debug::session::{ReplElement, Session, Severity, Variable, next_repl_id};

    let mut fixture = fixture("lldb-console", r#"{ "rscode.design": "islands" }"#);
    fixture.window.update(&mut fixture.cx, |wb, window, cx| {
        let config = json!({"name": "Itinerary", "type": "lldb-dap", "request": "launch"});
        let mut session = Session::new("swift".into(), 1, config.clone(), config, None, json!({}));
        session.initialized = true;
        wb.debug.sessions.push(session);
        wb.debug.focus = DebugFocus { session: Some("swift".into()), thread: Some(1), frame: Some(9) };
        wb.debug.repl = (0..1000).map(|i| {
            if i % 20 == 0 {
                ReplElement::Evaluation {
                    id: next_repl_id(),
                    session_id: "swift".into(),
                    input: format!("po stops[{i}].name"),
                    result: Some(Variable { value: format!("(String) $R{i} = \"Tórshavn\""), ..Default::default() }),
                }
            } else {
                ReplElement::Output { id: next_repl_id(), session_id: "swift".into(), value: format!("[Route] stop[{i}] = 0x{i:08x}\n"), severity: Severity::Ignore, source: None, count: 1 }
            }
        }).collect();
        wb.open_debug_console(true, window, cx);
    }).unwrap();
    fixture.cx.run_until_parked();
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |wb, _, _| {
        let handle = wb.scrollable_handle("repl-tree");
        handle.set_offset(Default::default());
        handle.bounds().center()
    }).unwrap();
    fixture.frame(None);
    fixture.measure("LLDB, 1000 messages", position, 5000., |wb| f32::from(-wb.scrollable_handle("repl-tree").offset().y));
}

/// Scroll the same Locals tree and redraw it after each new frame's decoded DAP reply.
#[test]
#[ignore]
fn swift_variables_scroll_frame_time() {
    use super::debug_service::DebugFocus;
    use super::debug_view::VARIABLES_VIEW;
    use crate::debug::session::{Session, Variable};

    let mut fixture = fixture("swift-variables", r#"{ "rscode.design": "islands" }"#);
    let children = |step: usize| (0..2000).map(|i| Variable {
        name: format!("entry{i:04}"), value: (i + step).to_string(), type_name: Some("Swift.Int".into()), ..Default::default()
    }).collect::<Vec<_>>();
    fixture.window.update(&mut fixture.cx, |workbench, _, cx| {
        let mut session = Session::new("sim".into(), 1, json!({"name":"Fixture","type":"lldb-dap","request":"attach"}), json!({"type":"rscode-xcode"}), None, json!({}));
        session.initialized = true;
        workbench.debug.sessions.push(session);
        workbench.debug.focus = DebugFocus { session: Some("sim".into()), thread: Some(1), frame: Some(9) };
        workbench.debug.scopes = vec![Variable { name: "Locals".into(), variables_reference: 4, ..Variable::default() }];
        workbench.debug.children.insert(("sim".into(), 4), children(0));
        workbench.debug_view.expanded.insert("scope/Locals".into());
        workbench.show_debug_view(cx);
        cx.notify();
    }).unwrap();
    fixture.cx.run_until_parked();
    fixture.frame(None);
    let position = fixture.window.update(&mut fixture.cx, |workbench, _, _| workbench.scrollable_handle(VARIABLES_VIEW).bounds().center()).unwrap();
    let mut redraw = Vec::with_capacity(FRAMES);
    let mut scroll = Vec::with_capacity(FRAMES);
    for step in 1..=FRAMES {
        let variables = children(step);
        let start = Instant::now();
        fixture.window.update(&mut fixture.cx, |workbench, _, cx| {
            workbench.debug.children.insert(("sim".into(), 4), variables);
            cx.notify();
        }).unwrap();
        fixture.frame(None);
        redraw.push(start.elapsed().as_secs_f64() * 1000.);
        scroll.push(fixture.frame(Some(position)));
    }
    let moved = fixture.window.update(&mut fixture.cx, |workbench, _, _| {
        assert_eq!(workbench.debug.children[&("sim".into(), 4)][1999].value, (FRAMES + 1999).to_string());
        f32::from(-workbench.scrollable_handle(VARIABLES_VIEW).offset().y)
    }).unwrap();
    std::fs::remove_dir_all(&fixture.dir).unwrap();
    assert!(moved > 5000., "Variables scrolled {moved}");
    let scroll_ok = report_frame_times(&format!("Variables, 2000 rows, scrolled {moved}"), &mut scroll);
    let redraw_ok = report_frame_times("Variables, 2000 rows replaced after stepping", &mut redraw);
    assert!(scroll_ok && redraw_ok, "the gate is {FRAME_BUDGET_MS} ms");
}
