//! Review a worktree as text edits in the original window. Only the preview's checked hunks reach
//! bulkTextEdits.ts-style multi-model undo. No provider-supplied URI, range or command is executed.
use gpui::{Context, Window};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    rc::Rc,
};

use super::{
    Workbench,
    agent_chat::ReviewGuard,
    agent_tree::{Change, Changes, Tree, working_text},
    editor_view::diff_gutter::block_edit,
    rename::range_value,
};
use crate::{
    commands::Outcome,
    editor::{TextDocument, split_lines, uri_value},
};

#[cfg(test)]
mod tests;

const CONFLICT: &str = "A review target changed or became read-only. No changes applied. Review again.";
const UNTRUSTED: &str = "Review requires the original trusted workspace.";

enum Source {
    Live(ReviewGuard),
    #[cfg(test)]
    Fixture,
}

impl Source {
    fn current(&self, wb: &Workbench) -> bool {
        match self {
            Self::Live(guard) => wb.agent_review_current(guard),
            #[cfg(test)]
            Self::Fixture => true,
        }
    }
    fn tree(&self) -> Option<Tree> {
        match self {
            Self::Live(guard) => Some(guard.tree.clone()),
            #[cfg(test)]
            Self::Fixture => None,
        }
    }
}

fn check_source(tree: Option<&Tree>, root: &Path, targets: &[Target]) -> Result<(), &'static str> {
    if let Some(tree) = tree {
        tree.verify(root).map_err(|_| CONFLICT)?;
        for target in targets {
            let relative = target.path.strip_prefix(root).map_err(|_| CONFLICT)?;
            if working_text(&tree.path, relative).map_err(|_| CONFLICT)?.as_ref() != Some(&target.after) {
                return Err(CONFLICT);
            }
        }
    }
    Ok(())
}

// Background work owns disk snapshots. Model references stay on the UI thread.
struct Target {
    path: PathBuf,
    canonical_root: PathBuf,
    base: Option<String>,
    locked: bool,
    after: String,
    stat: Option<(std::time::SystemTime, u64)>,
    edits: Vec<Value>,
    model_id: u32,
    version: u32,
}

impl Target {
    fn scheme(&self) -> &'static str {
        if self.base.is_some() { "file" } else { "untitled" }
    }

    fn check_disk(&mut self, root: &Path) -> Result<(), &'static str> {
        if fs::canonicalize(root).map_err(|_| CONFLICT)? != self.canonical_root {
            return Err(CONFLICT);
        }
        let relative = self.path.strip_prefix(root).map_err(|_| CONFLICT)?;
        let mut cursor = root.to_path_buf();
        for component in relative.components() {
            cursor.push(component);
            let metadata = match fs::symlink_metadata(&cursor) {
                Ok(metadata) => metadata,
                Err(err) if self.base.is_none() && err.kind() == ErrorKind::NotFound => {
                    return Ok(());
                }
                Err(_) => return Err(CONFLICT),
            };
            if fs::canonicalize(&cursor).map_err(|_| CONFLICT)? != self.canonical_root.join(cursor.strip_prefix(root).map_err(|_| CONFLICT)?)
                || metadata.is_symlink()
                || (cursor != self.path && !metadata.is_dir())
            {
                return Err(CONFLICT);
            }
            if cursor == self.path {
                let base = self.base.as_ref().ok_or(CONFLICT)?;
                if !metadata.is_file() || metadata.len() != base.len() as u64 {
                    return Err(CONFLICT);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if metadata.nlink() != 1 {
                        return Err(CONFLICT);
                    }
                }
                self.stat = Some((metadata.modified().map_err(|_| CONFLICT)?, metadata.len()));
                self.locked = files::disk::write_locked(&metadata);
                if fs::read(&cursor).map_err(|_| CONFLICT)? != base.as_bytes() {
                    return Err(CONFLICT);
                }
            }
        }
        Ok(())
    }

    fn matches(&self, wb: &Workbench) -> bool {
        let scheme = self.scheme();
        let Some(editor) = wb.editors.model(scheme, &self.path) else {
            return false;
        };
        let doc = editor.document();
        editor.model_id == self.model_id
            && editor.text_model().version_id == self.version
            && !editor.is_dirty()
            && doc.open_error.is_none()
            && wb.readonly_with_lock("file", &self.path, || self.locked).is_none()
            && (self.base.is_some() || wb.editors.model("file", &self.path).is_none())
            && doc.lines.iter().map(String::as_str).eq(self.base.as_deref().unwrap_or_default().split(doc.eol))
    }

    fn bind(&mut self, wb: &mut Workbench, holds: &mut Vec<Rc<()>>) -> Result<(), &'static str> {
        let scheme = self.scheme();
        if wb.editors.all_editors().any(|editor| {
            let doc = editor.document();
            (doc.is_on_disk("file", &self.path) && !doc.is(scheme, &self.path)) || doc.is("untitled", &self.path)
        }) {
            return Err(CONFLICT);
        }
        if wb.editors.model(scheme, &self.path).is_none() {
            let document = {
                let settings = wb.settings.lock().unwrap();
                match self.base.as_deref() {
                    Some(text) => TextDocument::from_bytes("file", &self.path, text.as_bytes(), None, &wb.languages, &settings),
                    None => TextDocument::untitled(&self.path, "", None, &wb.languages, &settings),
                }
            };
            wb.editors.open_model(document);
        }
        let editor = wb.editors.model_mut(scheme, &self.path).expect("opened above");
        self.model_id = editor.model_id;
        self.version = editor.text_model().version_id;
        // Keep unopened models alive across preview and disk revalidation, as run_model_command does.
        let mut model = editor.text_model_mut();
        let hold = model.command_reference.upgrade().unwrap_or_default();
        model.command_reference = Rc::downgrade(&hold);
        holds.push(hold);
        drop(model);
        if !self.matches(wb) {
            return Err(CONFLICT);
        }
        for edit in &mut self.edits {
            edit["versionId"] = json!(self.version);
        }
        Ok(())
    }
}

fn safe_path(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|s| !s.is_empty() && !s.contains([':', '\\', '?']) && !s.contains(char::is_control))
        && path
            .components()
            .all(|part| matches!(part, Component::Normal(name) if !name.eq_ignore_ascii_case(".git")))
}

fn prepare(root: &Path, files: Vec<Change>) -> Result<Vec<Target>, &'static str> {
    let canonical_root = fs::canonicalize(root).map_err(|_| CONFLICT)?;
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for Change { path, before, after } in files {
        if !safe_path(&path) || !seen.insert(PathBuf::from(path.to_string_lossy().to_lowercase())) {
            return Err("An invalid or duplicate path prevented review.");
        }
        let Some(after) = after else { continue };
        let base = before.as_deref().unwrap_or_default();
        if base == after {
            continue;
        }
        if [base, &after].iter().any(|text| text.contains('\0') || text.starts_with('\u{feff}')) {
            continue;
        }
        let (lines, old_eol) = split_lines(base);
        let (new_lines, new_eol) = split_lines(&after);
        let eol = old_eol.or(new_eol).unwrap_or("\n");
        if lines.join(eol) != base || new_lines.join(eol) != after {
            continue;
        }
        let diff = diff::compute_diff(
            &lines,
            &new_lines,
            diff::DiffOptions {
                max_computation_time_ms: 1000,
                ..Default::default()
            },
        );
        if diff.hit_timeout || diff.changes.is_empty() || diff.changes.len() > 256 {
            continue;
        }
        let mut target = Target {
            path: root.join(&path),
            canonical_root: canonical_root.clone(),
            base: before,
            locked: false,
            after,
            stat: None,
            edits: Vec::new(),
            model_id: 0,
            version: 0,
        };

        let resource = uri_value(target.scheme(), &target.path);
        if !super::host_requests::uri_parts(&resource).is_ok_and(|(scheme, path)| scheme == target.scheme() && path == target.path) {
            return Err(CONFLICT);
        }
        let label = if target.base.is_none() { "New Unsaved File" } else { "Agent Changes" };
        for change in diff.changes {
            let new = &new_lines[change.modified.start - 1..change.modified.end - 1];
            let (start, end, text) = block_edit(&lines, change.original, new, eol);
            target.edits.push(json!({
                "resource":resource, "metadata":{"label":label},
                "textEdit":{"range":range_value(&lines,start,end),"text":text}
            }));
        }
        targets.push(target);
    }
    Ok(targets)
}

impl Workbench {
    pub(super) fn preview_agent_changes(&mut self, root: PathBuf, changes: Changes, guard: ReviewGuard, window: &mut Window, cx: &mut Context<Self>) {
        self.start_review(root, changes, Source::Live(guard), window, cx);
    }

    fn start_review(&mut self, root: PathBuf, changes: Changes, source: Source, window: &mut Window, cx: &mut Context<Self>) {
        if !source.current(self) || !self.agent_root_trusted(&root) {
            self.notify_warning(UNTRUSTED);
            cx.notify();
            return;
        }
        let skipped = changes.skipped.len();
        let omitted = changes
            .files
            .iter()
            .filter(|f| f.after.is_none() || (f.before.is_none() && f.after.as_deref() == Some("")))
            .count();
        if skipped + omitted > 0 {
            self.notify_warning(format!(
                "Review skipped {skipped} unsupported paths and {omitted} deletions or empty new files."
            ));
            cx.notify();
        }
        let prepared = cx.background_executor().spawn({
            let root = root.clone();
            let tree = source.tree();
            async move {
                let candidates = changes.files.len() - omitted;
                let mut targets = prepare(&root, changes.files)?;
                let unsupported = candidates.saturating_sub(targets.len());
                check_source(tree.as_ref(), &root, &targets)?;
                let total = targets.len();
                targets.retain_mut(|target| target.check_disk(&root).is_ok());
                Ok::<_, &'static str>((targets, total, unsupported))
            }
        });
        cx.spawn_in(window, async move |wb, cx| {
            let prepared = prepared.await;
            let mut holds = Vec::new();
            let result = async {
                let (mut targets, total, unsupported) = prepared?;
                let outcome = wb
                    .update_in(cx, |wb, window, cx| {
                        if !Self::owns_window_focus(window, cx) || !source.current(wb) || !wb.agent_root_trusted(&root) {
                            return Err(UNTRUSTED);
                        }
                        if unsupported > 0 {
                            wb.notify_warning(format!(
                                "Review skipped {unsupported} files with unsupported text, line endings or diff complexity."
                            ));
                            cx.notify();
                        }
                        targets.retain_mut(|target| target.bind(wb, &mut holds).is_ok());
                        if total > targets.len() {
                            wb.notify_warning(format!("Review skipped {} conflicting or already applied files.", total - targets.len()));
                            cx.notify();
                        }
                        if targets.is_empty() {
                            return Err("No remaining text changes to review.");
                        }
                        wb.send_host_changes();
                        let edits: Vec<_> = targets.iter().flat_map(|t| &t.edits).collect();
                        Ok(wb.preview_workspace_edit(&json!({"edits":edits}), window, cx))
                    })
                    .map_err(|_| UNTRUSTED)??;
                let Outcome::Pending(reply) = outcome else {
                    return Err("Interactive review is unavailable.");
                };
                let Ok(Ok(mut checked)) = reply.await else {
                    return Ok(());
                };
                let edits = checked["edits"].take();
                let Some(selected) = edits.as_array().filter(|edits| !edits.is_empty()) else {
                    return Ok(());
                };
                targets.retain(|target| selected.iter().any(|edit| edit["resource"] == target.edits[0]["resource"]));
                let targets = cx
                    .background_executor()
                    .spawn({
                        let root = root.clone();
                        let tree = source.tree();
                        async move {
                            for target in &mut targets {
                                target.check_disk(&root)?;
                            }
                            check_source(tree.as_ref(), &root, &targets)?;
                            Ok::<_, &'static str>(targets)
                        }
                    })
                    .await?;
                wb.update(cx, |wb, cx| {
                    if !source.current(wb) {
                        return Err(CONFLICT);
                    }
                    wb.apply_agent_changes(&root, &targets, &edits, cx)
                })
                .map_err(|_| UNTRUSTED)?
            }
            .await;
            let _ = wb.update(cx, |wb, cx| {
                for hold in holds {
                    wb.editors.release_command_model(hold);
                }
                wb.send_host_changes();
                if let Err(message) = result {
                    wb.notify_warning(message);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_agent_changes(&mut self, root: &Path, targets: &[Target], edits: &Value, cx: &mut Context<Self>) -> Result<(), &'static str> {
        if !self.agent_root_trusted(root) {
            return Err(UNTRUSTED);
        }
        if targets.is_empty() || !targets.iter().all(|target| target.matches(self)) {
            return Err(CONFLICT);
        }
        // Record the metadata of the bytes just compared, before any model can trigger auto-save.
        for target in targets {
            if let Some(stat) = target.stat {
                self.text_files.stats.insert(("file".into(), target.path.clone()), stat);
            }
        }
        self.apply_workspace_text_edits(edits, &Value::Null, files::operations::new_undo_group(), Some("Agent Changes"), cx)
            .map_err(|_| CONFLICT)?;
        for target in targets {
            if let Some(index) = self.editors.models.iter().position(|editor| editor.model_id == target.model_id) {
                self.editors.show_model(index, false);
            }
        }
        self.editors_changed(cx);
        Ok(())
    }
}
