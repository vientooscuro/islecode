//! Islands' Git History for Selection, following IntelliJ's VcsSelectionHistoryDialog. File revisions come
//! from Git as in extensions/git/src/timelineProvider.ts, with the editor snapshot in front of them.

use std::ops::Range;
use std::path::{Component, PathBuf};
use std::sync::Arc;

use futures::future::AbortHandle;
use gpui::{
    AnyWindowHandle, Bounds, Context, FocusHandle, KeyDownEvent, Modifiers, ScrollHandle, ScrollStrategy, Task,
    TitlebarOptions, UniformListScrollHandle, WeakEntity, Window, WindowBounds, WindowOptions, point, prelude::*, px, size,
};
use serde_json::json;

use super::Workbench;
use super::editor_view::{EditorMetrics, LineNumbers};
use crate::commands::Outcome;
use crate::git_command::GitRunner;
use crate::git_commit::selection_history::{self, Revision};
use crate::git_commit::{RepoPath, Repository};
use crate::syntax::Tokenization;

mod comparison;
mod preview;
mod view;
#[cfg(test)]
mod tests;

use comparison::{Comparison, Layout};

pub(crate) const COMMAND: &str = "rscode.git.showHistoryForSelection";
pub(crate) const LABEL: &str = "Show History for Selection...";
// The Git extension may be absent. An unquoted "!= false" would also reject an unset key.
pub(crate) const WHEN: &str = "config.rscode.design == 'islands' && isWorkspaceTrusted && resourceScheme == file && editorHasSelection && !editorHasMultipleSelections && !(config.git.enabled =~ /^false$/)";
const TITLE: &str = "History for Selection";
const OPTIONS_KEY: &str = "rscode.git.selectionHistory";

struct Snapshot {
    git: GitRunner,
    path: PathBuf,
    lines: Vec<String>,
    range: Range<usize>,
    encoding: String,
}

impl Snapshot {
    fn load(self, cancel: &AbortHandle) -> Result<History, String> {
        if cancel.is_aborted() {
            return Err("Git history canceled.".into());
        }
        // Resolve both directories alike for symlink aliases and Windows verbatim prefixes. Keep the
        // file path itself literal, including when the working copy has replaced it with a symlink.
        let root = self.git.root.canonicalize().map_err(|error| error.to_string())?;
        let file = root.join(self.path);
        let repository = Repository::of_folder_cancellable(self.git, Some(cancel.clone())).ok_or("No Git repository was found for this file.")?;
        let top = repository.git.root.canonicalize().map_err(|error| error.to_string())?;
        let path = RepoPath::of(&top, &file).ok_or("The file is outside the Git repository.")?;
        let revisions = selection_history::load(&repository, &path, self.lines, self.range, &self.encoding, cancel).map_err(|error| error.message)?;
        if revisions.is_empty() {
            return Err("This file has no Git history.".into());
        }
        Ok(History::new(revisions))
    }
}

impl Workbench {
    pub(super) fn register_selection_history(&mut self) {
        self.commands.register(COMMAND, |workbench, _, window, cx| {
            workbench.open_selection_history(window, cx);
            Outcome::done()
        });
    }

    fn open_selection_history(&mut self, window: &Window, cx: &mut Context<Self>) {
        // Also checked here for invocations from keybindings or extensions. Never run git on a URI argument.
        if !self.islands_design() || !self.workspace_trust.is_trusted() || self.setting("git.enabled") == json!(false) {
            return;
        }
        let Some(editor) = self.editors.active() else { return };
        let [selection] = editor.selections.as_slice() else { return };
        let document = editor.document();
        if selection.is_empty() || document.scheme != "file" || document.open_error.is_some() {
            return;
        }
        if document.too_large_for_tokenization || !selection_history::fits(&document.lines) {
            drop(document);
            self.notify_warning("The file is too large to show selection history.");
            return cx.notify();
        }
        let root = self.commit_roots().into_iter().filter(|root| document.path.starts_with(root)).max_by_key(|root| root.components().count());
        let Some(root) = root else {
            drop(document);
            self.notify_warning("No Git repository was found for this file.");
            return cx.notify();
        };
        let path = document.path.strip_prefix(&root).expect("selected the containing root");
        if path.components().any(|part| !matches!(part, Component::Normal(_))) {
            return;
        }
        let lines = crate::editor::cursor::shift_lines(*selection);
        let snapshot = Snapshot {
            git: GitRunner::new(self.git_program(), root, self.git.console.clone()),
            path: path.to_path_buf(),
            lines: document.lines.clone(),
            range: *lines.start()..*lines.end() + 1,
            encoding: document.encoding.clone(),
        };
        let source = Source {
            window: window.window_handle(),
            path: document.path.clone(),
            language: document.language_id.clone(),
            tab_size: document.indentation.tab_size,
            metrics: EditorMetrics::measure(window, self.editor_font(editor, window), document.lines.len(), LineNumbers::Off),
        };
        let owner = cx.entity().downgrade();
        let decorations = super::title_bar_style::window_options_decorations(self.native_title_bar);
        let viewport = window.viewport_size();
        let width = (f32::from(viewport.width) - 20.).clamp(720., 1860.);
        let height = (f32::from(viewport.height) - 28.).clamp(480., 1050.);
        let display = window.display(cx).map(|display| display.id());
        cx.defer(move |cx| {
            let Some(entity) = owner.upgrade() else { return };
            if !entity.read(cx).workspace_trust.is_trusted() {
                return;
            }
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds::centered(display, size(px(width), px(height)), cx))),
                titlebar: Some(TitlebarOptions { title: Some(TITLE.into()), appears_transparent: cfg!(target_os = "macos"), traffic_light_position: Some(point(px(9.), px(8.))) }),
                window_min_size: Some(size(px(660.), px(440.))),
                app_id: crate::app_icon::window_app_id(),
                icon: crate::app_icon::window_icon(),
                window_decorations: decorations,
                ..Default::default()
            };
            let opened = cx.open_window_sync(options, move |window, cx| {
                super::title_bar_style::refresh_on_decorations_change(window);
                cx.new(move |cx| HistoryWindow::new(owner, snapshot, source, window, cx))
            });
            if let Err(error) = opened {
                entity.update(cx, |wb, cx| {
                    wb.notify_error(format!("Could not open selection history. {error}"));
                    cx.notify();
                });
            }
        });
    }

    pub(super) fn close_selection_history(&self, cx: &mut Context<Self>) {
        let owner = cx.entity_id();
        // GPUI may be updating this workbench in the last window that drew it. Its root
        // is not readable until the current update has returned it to the app.
        cx.defer(move |cx| {
            for handle in cx.windows().into_iter().filter_map(|window| window.downcast::<HistoryWindow>()) {
                if let Ok(history) = handle.read(cx) && history.owner.entity_id() == owner {
                    history.cancel.abort();
                    let _ = handle.update(cx, |_, window, _| window.remove_window());
                }
            }
        });
    }
}

struct Source {
    window: AnyWindowHandle,
    path: PathBuf,
    language: String,
    tab_size: usize,
    metrics: EditorMetrics,
}

#[derive(Default)]
struct History {
    revisions: Vec<Revision>,
    changed: Vec<usize>,
}

impl History {
    fn new(revisions: Vec<Revision>) -> Self {
        let changed = (0..revisions.len()).filter(|&index| {
            let lines = &revisions[index].lines;
            match revisions.get(index + 1) {
                Some(older) => !Arc::ptr_eq(lines, &older.lines) && *lines != older.lines,
                None => !lines.is_empty(),
            }
        }).collect();
        Self { revisions, changed }
    }

    fn count(&self, filtered: bool) -> usize {
        if filtered { self.changed.len() } else { self.revisions.len() }
    }

    fn index(&self, row: usize, filtered: bool) -> Option<usize> {
        if filtered { self.changed.get(row).copied() } else { (row < self.revisions.len()).then_some(row) }
    }

    fn row(&self, index: usize, filtered: bool) -> usize {
        if filtered { self.changed.partition_point(|&item| item <= index).saturating_sub(1) } else { index }
    }
}

#[derive(Clone, Copy)]
struct Options {
    changes_only: bool,
    layout: Layout,
    line_numbers: bool,
    collapse: bool,
    diff: diff::DiffOptions,
}

impl Options {
    fn load(wb: &Workbench) -> Self {
        let stored: serde_json::Value = wb.workspace_storage.lock().unwrap().get(OPTIONS_KEY).and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default();
        let diff = crate::diff_editor::diff_options(|key| wb.setting(key));
        Self {
            changes_only: stored["changesOnly"].as_bool().unwrap_or(true),
            layout: if stored["unified"] == true { Layout::Unified } else { Layout::Split },
            line_numbers: stored["lineNumbers"].as_bool().unwrap_or(true),
            collapse: stored["collapse"] == true,
            diff: diff::DiffOptions { ignore_trim_whitespace: stored["ignoreWhitespace"] == true, ..diff },
        }
    }

    fn save(&self, wb: &Workbench) {
        let options = json!({
            "changesOnly": self.changes_only, "unified": self.layout == Layout::Unified, "lineNumbers": self.line_numbers,
            "collapse": self.collapse, "ignoreWhitespace": self.diff.ignore_trim_whitespace,
        });
        wb.workspace_storage.lock().unwrap().set(OPTIONS_KEY, options.to_string());
    }
}

pub(super) struct HistoryWindow {
    owner: WeakEntity<Workbench>,
    source: Source,
    history: History,
    options: Options,
    // Row numbers in the visible list. A shift selection compares the entire range of revisions.
    row: usize,
    anchor: usize,
    preview: Option<Comparison>,
    tokens: [Tokenization; 2],
    change: usize,
    status: Option<String>,
    table_focus: FocusHandle,
    table_scroll: UniformListScrollHandle,
    diff_scroll: UniformListScrollHandle,
    message_scroll: ScrollHandle,
    left: f32,
    settings: bool,
    split: f32,
    resizing: bool,
    cancel: AbortHandle,
    _load: Task<()>,
    comparing: Option<Task<()>>,
}

impl Drop for HistoryWindow {
    fn drop(&mut self) {
        self.cancel.abort();
    }
}

impl HistoryWindow {
    fn new(owner: WeakEntity<Workbench>, snapshot: Snapshot, source: Source, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let table_focus = cx.focus_handle().tab_stop(true);
        window.focus(&table_focus, cx);
        let options = Options::load(owner.upgrade().expect("the opener is alive").read(cx));
        let (cancel, _) = AbortHandle::new_pair();
        let worker = cancel.clone();
        let task = cx.background_executor().spawn(async move { snapshot.load(&worker) });
        let load = cx.spawn(async move |view, cx| {
            let result = task.await;
            let _ = view.update(cx, |view, cx| {
                if view.cancel.is_aborted() || !view.owner.upgrade().is_some_and(|wb| wb.read(cx).workspace_trust.is_trusted()) {
                    return;
                }
                match result {
                    Ok(history) => {
                        view.history = history;
                        view.compare(cx);
                    }
                    Err(error) => view.status = Some(error),
                }
                cx.notify();
            });
        });
        Self {
            owner, source, history: History::default(), options, row: 0, anchor: 0, preview: None,
            tokens: [Tokenization::new(None), Tokenization::new(None)], change: 0, status: Some("Loading History...".into()),
            table_focus, table_scroll: UniformListScrollHandle::new(), diff_scroll: UniformListScrollHandle::new(), message_scroll: ScrollHandle::new(),
            left: 0., settings: false, split: 0.51, resizing: false, cancel, _load: load, comparing: None,
        }
    }

    fn count(&self) -> usize {
        self.history.count(self.options.changes_only)
    }

    fn index(&self, row: usize) -> Option<usize> {
        self.history.index(row, self.options.changes_only)
    }

    fn sides(&self) -> [Option<&Revision>; 2] {
        // Use the previous file revision even when it is hidden by Changes Only.
        let before = self.index(self.anchor.max(self.row)).and_then(|index| self.history.revisions.get(index + 1));
        let after = self.index(self.anchor.min(self.row)).map(|index| &self.history.revisions[index]);
        [before, after]
    }

    fn compare(&mut self, cx: &mut Context<Self>) {
        self.comparing = None;
        self.preview = None;
        self.change = 0;
        self.left = 0.;
        self.message_scroll.set_offset(Default::default());
        self.diff_scroll = UniformListScrollHandle::new();
        let [before, Some(after)] = self.sides() else {
            self.status = Some("No changes to the selected lines.".into());
            return;
        };
        let (before, after) = (before.map(|r| r.lines.clone()).unwrap_or_default(), after.lines.clone());
        self.status = Some("Comparing...".into());
        let options = self.options.diff;
        let tab_size = self.source.tab_size;
        let task = cx.background_executor().spawn(async move { Comparison::between(&before, &after, tab_size, options) });
        self.comparing = Some(cx.spawn(async move |view, cx| {
            let diff = task.await;
            let _ = view.update(cx, |view, cx| {
                match diff {
                    Ok(preview) => {
                        let Some(wb) = view.owner.upgrade() else { return };
                        let grammar = wb.read(cx).languages.grammars.grammar(&view.source.language);
                        view.tokens = [Tokenization::new(grammar.clone()), Tokenization::new(grammar)];
                        view.preview = Some(preview);
                        view.status = None;
                        view.layout_diff();
                    }
                    Err(error) => view.status = Some(error.to_owned()),
                }
                cx.notify();
            });
        }));
    }

    fn layout_diff(&mut self) {
        let [before, after] = self.sides().map(|revision| revision.map_or(0, |r| r.lines.len()));
        if let Some(preview) = &mut self.preview {
            preview.layout(before, after, self.options.layout, self.options.collapse);
        }
        self.reveal_change();
    }

    fn reveal_change(&self) {
        if let Some(&target) = self.preview.as_ref().and_then(|diff| diff.targets.get(self.change)) {
            self.diff_scroll.scroll_to_item_strict(target, ScrollStrategy::Center);
        }
    }

    fn select(&mut self, row: usize, extend: bool, cx: &mut Context<Self>) {
        if row >= self.count() || (row == self.row && (extend || self.anchor == row)) {
            return;
        }
        self.row = row;
        if !extend {
            self.anchor = row;
        }
        self.table_scroll.scroll_to_item(row, ScrollStrategy::Nearest);
        self.compare(cx);
        cx.notify();
    }

    fn toggle_filter(&mut self, cx: &mut Context<Self>) {
        let old = self.index(self.row).unwrap_or(0);
        let anchor = self.index(self.anchor).unwrap_or(0);
        self.options.changes_only = !self.options.changes_only;
        self.row = self.history.row(old, self.options.changes_only);
        self.anchor = self.history.row(anchor, self.options.changes_only);
        self.table_scroll.scroll_to_item(self.row, ScrollStrategy::Nearest);
        if self.index(self.row) != Some(old) || self.index(self.anchor) != Some(anchor) {
            self.compare(cx);
        }
    }

    fn action(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        if !self.enabled(action) {
            return;
        }
        if self.settings && action != Action::Settings {
            window.focus(&self.table_focus, cx);
        }
        self.settings = action == Action::Settings && !self.settings;
        match action {
            Action::Previous | Action::Next => {
                self.change = if action == Action::Previous { self.change - 1 } else { self.change + 1 };
                self.reveal_change();
            }
            Action::Source => self.jump_to_source(cx),
            Action::Settings => {}
            Action::ChangesOnly => self.toggle_filter(cx),
            Action::Layout(layout) => {
                self.options.layout = layout;
                self.layout_diff();
            }
            Action::Collapse => {
                self.options.collapse = !self.options.collapse;
                self.layout_diff();
            }
            Action::Numbers => self.options.line_numbers = !self.options.line_numbers,
            Action::Whitespace => {
                self.options.diff.ignore_trim_whitespace = !self.options.diff.ignore_trim_whitespace;
                self.compare(cx);
            }
        }
        if self.toggled(action).is_some() && action != Action::Settings && let Some(wb) = self.owner.upgrade() {
            self.options.save(wb.read(cx));
        }
        cx.notify();
    }

    fn jump_to_source(&self, cx: &mut Context<Self>) {
        let Some(owner) = self.owner.upgrade() else { return };
        // The detached editor may have closed since the snapshot was taken.
        let target = if cx.windows().contains(&self.source.window) {
            self.source.window
        } else if let Some(main) = owner.read(cx).auxiliary_windows.main_window {
            main
        } else {
            return;
        };
        let _ = target.update(cx, |_, window, cx| {
            if let Some(Some(active)) = window.root::<Workbench>() && active.entity_id() != owner.entity_id() {
                active.update(cx, |wb, cx| wb.activate_project_tab(owner.entity_id(), window, cx));
            }
            if super::auxiliary_windows::window_workbench(window, cx).is_none_or(|wb| wb.entity_id() != owner.entity_id()) {
                return;
            }
            window.activate_window();
            owner.update(cx, |wb, cx| {
                if wb.editors.active().is_none_or(|editor| !editor.document().is("file", &self.source.path)) {
                    wb.open_file(self.source.path.clone(), true, window, cx);
                }
                window.focus(&wb.editor_focus, cx);
            });
        });
    }

    fn enabled(&self, action: Action) -> bool {
        match action {
            Action::Previous => self.change > 0,
            Action::Next => self.preview.as_ref().is_some_and(|preview| self.change + 1 < preview.targets.len()),
            Action::Settings | Action::Source => true,
            _ => !self.history.revisions.is_empty(),
        }
    }

    fn toggled(&self, action: Action) -> Option<bool> {
        Some(match action {
            Action::ChangesOnly => self.options.changes_only,
            Action::Collapse => self.options.collapse,
            Action::Layout(layout) => self.options.layout == layout,
            Action::Settings => self.settings,
            Action::Numbers => self.options.line_numbers,
            Action::Whitespace => self.options.diff.ignore_trim_whitespace,
            _ => return None,
        })
    }

    fn key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = &event.keystroke;
        let primary = super::explorer_actions::list_multi_select_key();
        let plain = !key.modifiers.modified();
        let shift = key.modifiers == Modifiers { shift: true, ..Default::default() };
        match key.key.as_str() {
            "escape" if plain && self.settings => {
                self.settings = false;
                window.focus(&self.table_focus, cx);
            }
            "escape" if plain => window.remove_window(),
            "w" if key.modifiers == primary => window.remove_window(),
            "tab" if plain => window.focus_next(cx),
            "tab" if shift => window.focus_prev(cx),
            "f7" if plain || shift => self.action(if shift { Action::Previous } else { Action::Next }, window, cx),
            "f4" if plain => self.action(Action::Source, window, cx),
            "c" if key.modifiers == primary => {
                if let Some(index) = self.index(self.row) && let Some(id) = self.history.revisions[index].id {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(id.to_string()));
                }
            }
            _ if !self.table_focus.is_focused(window) || !(plain || shift) => return,
            "space" if plain => self.action(Action::ChangesOnly, window, cx),
            _ => {
                let last = self.count().saturating_sub(1);
                let height = self.table_scroll.0.borrow().base_handle.bounds().size.height;
                let page = (f32::from(height) / view::ROW_HEIGHT).floor().max(2.) as usize - 1;
                let row = match key.key.as_str() {
                    "down" => (self.row + 1).min(last),
                    "up" => self.row.saturating_sub(1),
                    "pagedown" => (self.row + page).min(last),
                    "pageup" => self.row.saturating_sub(page),
                    "home" => 0,
                    "end" => last,
                    _ => return,
                };
                self.select(row, shift, cx);
            }
        }
        cx.stop_propagation();
        cx.notify();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Previous,
    Next,
    Source,
    Collapse,
    Layout(Layout),
    Settings,
    ChangesOnly,
    Numbers,
    Whitespace,
}
