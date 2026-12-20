//! The Commit view's diff: the diff editor over HEAD's version and the real model of the file, so undo, the dirty
//! state and the other editors of the file stay in step. It has a tab of a group of its own (`COMMIT_GROUP`) in the
//! window, and is a preview tab of the editor area when the view is docked.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use gpui::{ClickEvent, Context, Div, Window, div, prelude::*, px};

use super::tree::{Check, FileKey, RowId, transfer_checks};
use super::{COMMIT_SCHEME, Workbench};
use crate::diff_editor::{CommitDiff, DIFF_EDITOR_SCHEME, DiffInput, Side};
use crate::editor::{COMMIT_GROUP, EditReason, OpenEditor, Position, TextDocument};
use crate::git_commit::{Change, Kind, LineChange, Original, Part};
use crate::workbench::editor_view::diff_gutter::block_edit;
use crate::workbench::hover::{HoverContent, HoverOptions};

/// A checkbox and a rollback arrow beside each other.
pub(in crate::workbench) const GUTTER_WIDTH: f32 = 37.;
const MARK_SIZE: f32 = 16.;
/// Larger files are committed whole and not shown.
const SHOWN_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Default)]
pub(super) struct DiffPane {
    /// The shown file and its change as it was loaded.
    pub file: Option<(FileKey, Change)>,
    generation: u64,
    /// Why there is no diff of it.
    pub message: Option<String>,
    focus_when_shown: bool,
    /// The files of the open diffs, by the path of their original side.
    files: HashMap<PathBuf, DiffFile>,
}

struct DiffFile {
    key: FileKey,
    modified: Side,
    splits: bool,
    /// The models' versions `changes` are of.
    versions: Option<(u32, u32)>,
    /// Every change, whitespace too, whatever the view hides: what is checked is exact.
    changes: Vec<LineChange>,
}

enum Loaded {
    Text { original: Original, modified: Option<Vec<u8>> },
    Message(&'static str),
}

fn load(repository: &crate::git_commit::Repository, change: &Change, file: &Path) -> Result<Loaded, String> {
    let too_large = std::fs::metadata(file).is_ok_and(|metadata| metadata.len() > SHOWN_BYTES);
    if too_large {
        return Ok(Loaded::Message("The file is too large to show."));
    }
    let is_link = std::fs::symlink_metadata(file).is_ok_and(|metadata| metadata.is_symlink());
    if is_link {
        return Ok(Loaded::Message("The file is a symbolic link."));
    }
    let original = repository.original(change).map_err(|error| error.message)?;
    let modified = match change.kind {
        Kind::Deleted => None,
        _ => Some(std::fs::read(file).map_err(|error| error.to_string())?),
    };
    let is_binary = |content: &[u8]| content[..content.len().min(8000)].contains(&0);
    if is_binary(&original.content) || modified.as_deref().is_some_and(is_binary) {
        return Ok(Loaded::Message("Binary files cannot be compared."));
    }
    Ok(Loaded::Text { original, modified })
}

impl Workbench {
    /// The diff follows the focused row while the preview is on.
    pub(super) fn preview_focused_file(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if !self.commit.options.preview {
            return;
        }
        if let Some(RowId::File(key)) = self.commit.focused.clone() {
            self.show_commit_file(key, false, cx);
        }
    }

    /// Show Diff: the diff of the focused file takes the focus.
    pub(super) fn show_selected_diff(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        let Some(key) = self.commit.selected_files().into_iter().next() else { return };
        if !self.commit.docked {
            self.commit.options.preview = true;
        }
        self.show_commit_file(key, true, cx);
    }

    /// After a status: the shown file changed on HEAD's side or is gone, or nothing showed yet.
    pub(super) fn commit_diff_follows_status(&mut self, cx: &mut Context<Self>) {
        if self.commit.docked || self.commit.window.is_none() {
            return;
        }
        if let Some((key, change)) = self.commit.diff.file.clone() {
            if self.commit.change(&key) == Some(&change) {
                return;
            }
            self.commit.diff.file = None;
            if self.commit.change(&key).is_some() {
                return self.show_commit_file(key, false, cx);
            }
            self.close_commit_diff(cx);
        }
        if let (true, Some(RowId::File(key))) = (self.commit.options.preview, self.commit.focused.clone()) {
            self.show_commit_file(key, false, cx);
        }
    }

    pub(super) fn show_commit_file(&mut self, key: FileKey, focus: bool, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some((repository, change)) = self.commit.repository(&key).and_then(|repository| Some((repository.repository.clone(), repository.change(&key)?.clone()))) else { return };
        let pane = &mut self.commit.diff;
        if pane.file.as_ref() == Some(&(key.clone(), change.clone())) && !self.commit.docked {
            if focus && pane.message.is_none() {
                self.focus_commit_diff(cx);
            }
            return;
        }
        pane.generation += 1;
        pane.focus_when_shown = focus;
        pane.file = Some((key.clone(), change.clone()));
        let generation = pane.generation;
        let message = match change.kind {
            _ if change.submodule => Some("The submodule is at another commit."),
            Kind::Conflict => Some("The file has conflicts. Resolve them in the editor, then mark it as resolved."),
            Kind::Ignored => Some("The file is ignored."),
            _ => None,
        };
        if let Some(message) = message {
            return self.show_commit_message(message.to_owned(), cx);
        }
        let file = change.path.on_disk(&key.root);
        let loaded = cx.background_executor().spawn({
            let change = change.clone();
            async move { load(&repository, &change, &file) }
        });
        cx.spawn(async move |workbench, cx| {
            let loaded = loaded.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.commit.diff.generation != generation {
                    return;
                }
                match loaded {
                    Ok(Loaded::Text { original, modified }) => workbench.open_commit_diff(key, change, original, modified, cx),
                    Ok(Loaded::Message(message)) => workbench.show_commit_message(message.to_owned(), cx),
                    Err(error) => workbench.show_commit_message(error, cx),
                }
            });
        })
        .detach();
    }

    fn show_commit_message(&mut self, message: String, cx: &mut Context<Self>) {
        self.close_commit_group();
        self.commit.diff.message = Some(message);
        cx.notify();
    }

    fn commit_diff_options(&self) -> CommitDiff {
        let options = &self.commit.options;
        CommitDiff { side_by_side: options.side_by_side, ignore_whitespace: options.ignore_whitespace, hide_unchanged: options.collapse_unchanged }
    }

    fn open_commit_diff(&mut self, key: FileKey, change: Change, original: Original, modified: Option<Vec<u8>>, cx: &mut Context<Self>) {
        let path = change.path.on_disk(&key.root);
        let side = |query: &str| Side { scheme: COMMIT_SCHEME.into(), path: PathBuf::from(format!("{}?{query}", path.display())) };
        let original_side = side(change.head_blob.as_deref().unwrap_or("none"));
        let modified_side = if modified.is_some() { Side { scheme: "file".into(), path: path.clone() } } else { side("deleted") };
        let missing = |workbench: &Self, side: &Side| workbench.editors.model(&side.scheme, &side.path).is_none();
        if missing(self, &modified_side) {
            let document = TextDocument::from_bytes(&modified_side.scheme, &modified_side.path, modified.as_deref().unwrap_or_default(), None, &self.languages, &self.settings.lock().unwrap());
            self.editors.open_model(document);
        }
        if missing(self, &original_side) {
            let encoding = self.editors.model(&modified_side.scheme, &modified_side.path).map(|model| model.document().encoding.clone());
            let document = TextDocument::from_bytes(COMMIT_SCHEME, &original_side.path, &original.content, encoding.as_deref(), &self.languages, &self.settings.lock().unwrap());
            self.editors.open_model(document);
        }
        self.commit.diff.message = None;
        self.commit.diff.files.insert(original_side.path.clone(), DiffFile { key, modified: modified_side.clone(), splits: original.splits, versions: None, changes: Vec::new() });
        let name = change.path.name().into_owned();
        let input = DiffInput { commit: Some(self.commit_diff_options()), ..DiffInput::new(original_side, modified_side, Some(format!("{name} (HEAD \u{2194} Current)"))) };
        let focus = std::mem::take(&mut self.commit.diff.focus_when_shown);
        if self.commit.docked {
            self.in_main_window(cx, move |workbench, window, cx| {
                workbench.leave_panel_group();
                workbench.open_commit_tab(input, true);
                workbench.update_diff_editor();
                workbench.sync_commit_diff();
                workbench.reveal_first_commit_change();
                if focus {
                    window.focus(&workbench.editor_focus, cx);
                }
                workbench.editors_changed(cx);
            });
        } else {
            self.editors.ensure_detached_group(COMMIT_GROUP);
            self.with_group(COMMIT_GROUP, |workbench| {
                let replaced: Vec<u32> = workbench.editors.editors.iter().map(|editor| editor.model_id).collect();
                workbench.open_commit_tab(input, false);
                for id in replaced {
                    if let Some(index) = workbench.editors.editors.iter().position(|editor| editor.model_id == id) {
                        workbench.editors.close(index);
                    }
                }
                workbench.update_commit_diff();
                workbench.reveal_first_commit_change();
            });
            self.sync_commit_diff();
            if focus {
                self.focus_commit_diff(cx);
            }
            self.editors_changed(cx);
        }
        cx.notify();
    }

    fn open_commit_tab(&mut self, input: DiffInput, preview: bool) {
        let same = self.editors.editors.iter().position(|editor| self.editors.diffs.get(&editor.model_id).is_some_and(|open| open.commit.is_some() && open.original == input.original && open.modified == input.modified));
        if let Some(index) = same {
            return self.editors.activate(index);
        }
        let entry = PathBuf::from(format!("/commit{}", input.original.path.display()));
        let entry = TextDocument::from_text(DIFF_EDITOR_SCHEME, &entry, "", "utf8".into(), Some("plaintext"), &self.languages, &self.settings.lock().unwrap());
        self.editors.open_diff(entry, input, preview);
        self.number_commit_lines();
    }

    fn number_commit_lines(&mut self) {
        let line_numbers = if self.commit.options.line_numbers { "on" } else { "off" };
        for input in self.editors.diffs.values_mut().filter(|input| input.commit.is_some()) {
            for editor in [&mut input.original_editor, &mut input.modified_editor].into_iter().flatten() {
                editor.line_numbers_override = Some(line_numbers);
            }
        }
    }

    fn reveal_first_commit_change(&mut self) {
        let Some(first) = self.editors.active_diff().and_then(|diff| diff.diff.as_ref()?.diff.changes.first().map(|change| change.modified.start)) else { return };
        let viewport = self.editors.viewport;
        let Some(editor) = self.editors.active_diff_modified_mut() else { return };
        let line = Position::new(first.saturating_sub(1).min(editor.document().lines.len() - 1), 0);
        editor.move_to(line, false);
        match viewport.height == 0. {
            true => self.editors.reveal_after_layout = Some(line),
            false => editor.reveal_range(line, line, crate::editor::VerticalReveal::CenterIfOutsideViewport, viewport),
        }
    }

    fn focus_commit_diff(&mut self, cx: &mut Context<Self>) {
        let Some(window) = self.commit.window else { return };
        self.activate_group(COMMIT_GROUP);
        let focus = self.editor_focus.clone();
        cx.defer(move |cx| drop(window.update(cx, |_, window, cx| window.focus(&focus, cx))));
    }

    pub(super) fn commit_diff_options_changed(&mut self) {
        let options = self.commit_diff_options();
        for input in self.editors.diffs.values_mut() {
            if let Some(commit) = &mut input.commit {
                *commit = options;
            }
        }
        self.number_commit_lines();
    }

    pub(super) fn close_commit_diff(&mut self, cx: &mut Context<Self>) {
        self.commit.diff.generation += 1;
        self.commit.diff.file = None;
        self.commit.diff.message = None;
        self.close_commit_group();
        self.editors_changed(cx);
    }

    /// The group's tab goes; a dirty file keeps its model as any other does.
    fn close_commit_group(&mut self) {
        if self.editors.id == COMMIT_GROUP {
            self.leave_panel_group();
        }
        if self.editors.group(COMMIT_GROUP).is_some() {
            self.with_group(COMMIT_GROUP, |workbench| {
                while !workbench.editors.editors.is_empty() {
                    workbench.editors.close(0);
                }
            });
        }
        let open: Vec<PathBuf> = self.editors.diffs.values().filter(|input| input.commit.is_some()).map(|input| input.original.path.clone()).collect();
        let view = &mut self.commit;
        view.diff.files.retain(|path, file| open.contains(path) || view.checks.parts.contains_key(&file.key));
    }

    /// Whether the pane has a diff to draw.
    pub(super) fn commit_diff_shows(&self) -> bool {
        (self.editors.id == COMMIT_GROUP || self.editors.group(COMMIT_GROUP).is_some()) && !self.editors.group_tabs(COMMIT_GROUP).0.is_empty()
    }

    /// The changes of every open commit diff at its models' versions, with the checks carried over.
    pub(super) fn sync_commit_diff(&mut self) {
        let mut rebuild = false;
        let mut files = std::mem::take(&mut self.commit.diff.files);
        for (path, file) in &mut files {
            let (Some(original), Some(modified)) = (self.editors.model(COMMIT_SCHEME, path), self.editors.model(&file.modified.scheme, &file.modified.path)) else { continue };
            let versions = (original.text_model().version_id, modified.text_model().version_id);
            if file.versions == Some(versions) {
                continue;
            }
            let computed = self.editors.diffs.values().find(|input| input.original.path == *path).and_then(|input| input.diff.as_ref()).filter(|computed| computed.versions == versions && !computed.options.ignore_trim_whitespace);
            let (original, modified) = (original.document(), modified.document());
            let exact;
            let changes = match computed {
                Some(computed) => &computed.diff.changes,
                None => {
                    let options = diff::DiffOptions { ignore_trim_whitespace: false, ..crate::diff_editor::diff_options(|key| self.setting(key)) };
                    exact = diff::compute_diff(&original.lines, &modified.lines, options);
                    &exact.changes
                }
            };
            let range = |lines: diff::LineRange| lines.start - 1..lines.end - 1;
            file.versions = Some(versions);
            file.changes = changes.iter().map(|change| LineChange { original: range(change.original), modified: range(change.modified), checked: true }).collect();
            if let Some(part) = self.commit.checks.parts.get(&file.key) {
                let mut changes = file.changes.clone();
                transfer_checks(&part.changes, &mut changes);
                let part = Part { original: Arc::new(original.lines.clone()), modified: Arc::new(modified.lines.clone()), changes };
                self.commit.checks.set_part(file.key.clone(), part);
                rebuild = true;
            }
        }
        self.commit.diff.files = files;
        if rebuild {
            self.commit.rebuild_rows();
        }
    }

    /// `sync_commit_diff` before a commit, whose saves may have changed the text.
    pub(super) fn sync_commit_parts(&mut self) {
        self.sync_commit_diff();
    }

    /// The checkbox of the change at `index`.
    fn toggle_commit_change(&mut self, path: &Path, index: usize, cx: &mut Context<Self>) {
        self.sync_commit_diff();
        let view = &self.commit;
        let Some(file) = view.diff.files.get(path).filter(|file| file.splits && index < file.changes.len()) else { return };
        let Some(repository) = view.repository(&file.key) else { return };
        let Some(check) = repository.change(&file.key).and_then(|change| view.checks.of(repository, change)) else { return };
        let mut changes = match view.checks.parts.get(&file.key) {
            Some(part) => part.changes.clone(),
            None => file.changes.iter().map(|change| LineChange { checked: check == Check::On, ..change.clone() }).collect(),
        };
        let Some(change) = changes.get_mut(index) else { return };
        change.checked = !change.checked;
        let (Some(original), Some(modified)) = (self.editors.model(COMMIT_SCHEME, path), self.editors.model(&file.modified.scheme, &file.modified.path)) else { return };
        let part = Part { original: Arc::new(original.document().lines.clone()), modified: Arc::new(modified.document().lines.clone()), changes };
        let key = file.key.clone();
        self.commit.checks.set_part(key, part);
        self.commit.rebuild_rows();
        cx.notify();
    }

    /// The rollback arrow of the change at `index`: an edit of the file's model, so Undo brings it back.
    fn roll_back_commit_change(&mut self, path: &Path, index: usize, cx: &mut Context<Self>) {
        self.sync_commit_diff();
        let Some((file, change)) = self.commit.diff.files.get(path).and_then(|file| Some((file, file.changes.get(index)?.clone()))) else { return };
        let Side { scheme, path: modified } = file.modified.clone();
        if scheme != "file" || self.readonly(&scheme, &modified).is_some() {
            return;
        }
        let Some(original) = self.editors.model(COMMIT_SCHEME, path).map(|model| model.document().lines[change.original.clone()].to_vec()) else { return };
        let Some(model) = self.editors.model_mut(&scheme, &modified) else { return };
        let (start, end, text) = {
            let document = model.document();
            block_edit(&document.lines, diff::LineRange::new(change.modified.start + 1, change.modified.end + 1), &original, document.eol)
        };
        model.push_undo_stop();
        let edited = model.execute_edits(vec![(start, end, text, false)], None, EditReason::Unknown("revert"));
        model.push_undo_stop();
        if let Some(edited) = edited {
            self.model_content_changed(Some(edited), crate::workbench::model_events::Cursor::model_change(), cx);
        }
        cx.notify();
    }

    pub(super) fn go_to_commit_change(&mut self, next: bool, _window: &mut Window, cx: &mut Context<Self>) {
        match self.commit.docked {
            true => self.navigate_diff(next, cx),
            false if self.commit_diff_shows() => self.with_group(COMMIT_GROUP, |workbench| workbench.navigate_diff(next, cx)),
            false => {}
        }
        cx.notify();
    }

    pub(super) fn go_to_commit_file(&mut self, next: bool, window: &mut Window, cx: &mut Context<Self>) {
        let view = &self.commit;
        let files: Vec<&RowId> = view.rows.iter().filter(|row| row.kind.is_some()).map(|row| &row.id).collect();
        let at = view.focused.as_ref().and_then(|focused| files.iter().position(|id| *id == focused));
        let target = match (at, next) {
            (None, _) => 0,
            (Some(at), true) => at + 1,
            (Some(at), false) => at.wrapping_sub(1),
        };
        let Some(id) = files.get(target).map(|id| (*id).clone()) else { return };
        self.select_row(id.clone(), false, false);
        if let Some(row) = self.commit.row(&id) {
            self.commit.scroll.scroll_to_item(row, gpui::ScrollStrategy::Nearest);
        }
        self.preview_focused_file(window, cx);
        cx.notify();
    }

    /// The place of the shown file among the tree's files, and how many there are.
    pub(super) fn commit_file_position(&self) -> Option<(usize, usize)> {
        let (key, _) = self.commit.diff.file.as_ref()?;
        let files = || self.commit.rows.iter().filter(|row| row.kind.is_some());
        Some((files().position(|row| matches!(&row.id, RowId::File(file) if file == key))?, files().count()))
    }

    /// The number of changes the pane shows.
    pub(super) fn commit_difference_count(&self) -> Option<usize> {
        let tab = self.editors.group_active_tab(COMMIT_GROUP).filter(|_| self.commit_diff_shows())?;
        Some(self.editors.diffs.get(&tab.model_id)?.diff.as_ref()?.diff.changes.len())
    }

    pub(super) fn commit_diff_body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let body = |workbench: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            workbench.draw_unfocused_code_editors(window, cx);
            let body = workbench.editors.active_diff().and_then(|diff| Some(workbench.diff_editor_body(diff, workbench.editors.diff_modified(diff)?, window, cx)));
            workbench.unfocused_code_editors_placed();
            div().flex_1().min_h_0().flex().flex_col().children(body)
        };
        match self.editors.id == COMMIT_GROUP {
            true => body(self, window, cx),
            false => self.swapped_group_body(COMMIT_GROUP, body, window, cx),
        }
    }

    /// Beside the lines of each change its checkbox and rollback arrow: under each other when the change is two rows
    /// high, else beside each other.
    pub(in crate::workbench) fn commit_gutter(&self, input: &DiffInput, modified: &OpenEditor, cx: &mut Context<Self>) -> Div {
        let border = self.color("editorGroup.border");
        let mut gutter = div().w(px(GUTTER_WIDTH)).flex_none().h_full().relative().overflow_hidden().bg(self.color("editor.background")).border_r_1().border_color(border);
        let Some(file) = self.commit.diff.files.get(&input.original.path) else { return gutter };
        let viewport = self.editors.viewport;
        let line_count = modified.document().lines.len();
        let top_of = |line: usize| match line {
            line if line < line_count => modified.line_top(modified.view_line(line), viewport),
            _ => modified.line_top(modified.view_line(line_count - 1), viewport) + viewport.line_height,
        };
        let zones_above = |line: usize| match line {
            0 => top_of(0) - viewport.line_top(0),
            line if line < line_count => top_of(line) - top_of(line - 1) - viewport.line_height,
            _ => 0.,
        };
        let repository = self.commit.repository(&file.key);
        let check = repository.and_then(|repository| self.commit.checks.of(repository, repository.change(&file.key)?)).filter(|_| file.splits);
        let part = self.commit.checks.parts.get(&file.key);
        let writable = file.modified.scheme == "file";
        for (index, change) in file.changes.iter().enumerate() {
            // An edit not drawn yet can leave a change past the end.
            if change.modified.end > line_count {
                continue;
            }
            let start = change.modified.start;
            let removed = if change.original.is_empty() { 0. } else { zones_above(start).max(0.) };
            let top = top_of(start) - removed - modified.scroll.top;
            let bottom = top_of(change.modified.end).max(top_of(start)) - modified.scroll.top;
            let added = if change.modified.is_empty() { 0. } else { bottom - top - removed };
            // A deletion side by side has no row of its own on this side.
            let height = (removed + added).max(viewport.line_height);
            if top + height < 0. || top > viewport.height {
                continue;
            }
            let stacked = height >= 2. * viewport.line_height;
            let row_top = (viewport.line_height - MARK_SIZE) / 2.;
            let checked = part.map_or(check == Some(Check::On), |part| part.changes.get(index).is_some_and(|change| change.checked));
            let (toggled, rolled_back) = (input.original.path.clone(), input.original.path.clone());
            let title = "Include This Change in the Commit";
            let checkbox = check.map(|_| {
                self.commit_checkbox(if checked { Check::On } else { Check::Off })
                    .id(("commit-change", index))
                    .debug_selector(move || format!("commit-change-{index}"))
                    .role(gpui::Role::CheckBox)
                    .aria_label(title)
                    .absolute()
                    .left(px(4.))
                    .top(px(if stacked { viewport.line_height + row_top } else { row_top }))
                    .cursor_pointer()
                    .child(self.hover_target(("commit-change-hover", index), HoverContent::Text(title.into()), HoverOptions::mouse()))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.toggle_commit_change(&toggled, index, cx)))
            });
            let arrow = writable.then(|| {
                self.icon("discard", MARK_SIZE, 14., self.foreground_or("icon.foreground"))
                    .id(("commit-rollback-change", index))
                    .debug_selector(move || format!("commit-rollback-change-{index}"))
                    .role(gpui::Role::Button)
                    .aria_label("Rollback This Change")
                    .absolute()
                    .left(px(if stacked { 4. } else { 20. }))
                    .top(px(row_top))
                    .cursor_pointer()
                    .child(self.hover_target(("commit-rollback-hover", index), HoverContent::Text("Rollback This Change".into()), HoverOptions::mouse()))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.roll_back_commit_change(&rolled_back, index, cx)))
            });
            let element = div()
                .absolute()
                .top(px(top))
                .left_0()
                .w_full()
                .h(px(height))
                .when(removed > 0. && input.inline_now, |element| element.child(div().w_full().h(px(removed)).bg(self.color("diffEditor.removedLineBackground"))))
                .when(removed > 0. && !input.inline_now, |element| element.child(div().w_full().h(px(removed))))
                .when(added > 0., |element| element.child(div().w_full().h(px(added)).bg(self.color("diffEditor.insertedLineBackground"))))
                .children(arrow)
                .children(checkbox);
            gutter = gutter.child(element);
        }
        gutter
    }
}
