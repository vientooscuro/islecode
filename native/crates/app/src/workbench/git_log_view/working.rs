//! Working copy at the top of the Git log. A history selection and the staged draft are independent.

use super::*;
use crate::git_commit::{self, Change, ChangeSet, WorkingChanges, one_line};
use crate::git_commit::Kind as FileKind;
use crate::workbench::agent_message::{Material, MessagePlace, Reading, Scope, Source};
use crate::workbench::commit_check::Surface;

mod draw;

#[derive(Clone, Default, PartialEq, Eq)]
struct Layout {
    tree: bool,
    descending: bool,
    folded: HashSet<ChangeSet>,
    closed: HashSet<String>,
}

enum Row {
    Section(ChangeSet),
    Entry { set: ChangeSet, node: Tree },
}

/// The keyboard sees one tree. Each section keeps its own viewport below a fixed header.
#[derive(Default)]
struct Rows {
    items: Vec<Row>,
    sections: Vec<(ChangeSet, Range<usize>)>,
}

impl Layout {
    fn rows(&self, changes: &WorkingChanges) -> Rows {
        let mut rows = Rows::default();
        for set in [ChangeSet::Conflicts, ChangeSet::Unstaged, ChangeSet::Staged] {
            let files = changes.files(set);
            if set == ChangeSet::Conflicts && files.is_empty() {
                continue;
            }
            let header = rows.items.len();
            rows.items.push(Row::Section(set));
            if !self.folded.contains(&set) && !files.is_empty() {
                self.add_files(set, files, header, &mut rows.items);
            }
            rows.sections.push((set, header..rows.items.len()));
        }
        rows
    }

    fn add_files(&self, set: ChangeSet, files: &[Change], header: usize, rows: &mut Vec<Row>) {
        let mut ordered = (0..files.len()).collect::<Vec<_>>();
        if self.descending {
            ordered.reverse();
        }
        if self.tree {
            let names: Vec<_> = ordered.iter().map(|&index| (index, files[index].path.label())).collect();
            let names: Vec<_> = names.iter().map(|(index, name)| (*index, name.as_ref())).collect();
            let nodes = tree(&names, true, &format!("{set:?}"), 0, &|key| !self.closed.contains(key));
            rows.extend(nodes.into_iter().map(|mut node| {
                node.parent = if node.depth == 0 { header } else { header + 1 + node.parent };
                Row::Entry { set, node }
            }));
        } else {
            rows.extend(ordered.into_iter().map(|index| Row::Entry {
                set, node: Tree { item: TreeItem::Leaf(index), depth: 0, parent: header, label: String::new() },
            }));
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Amend {
    head: String,
    branch: Option<String>,
    original: Option<String>,
}

impl Amend {
    fn matches(&self, changes: &WorkingChanges) -> bool {
        changes.head.as_ref() == Some(&self.head) && self.branch == changes.branch && changes.operation.is_none()
    }
}

/// What a generated message is for: later edits on disk do not touch it.
#[derive(Clone)]
pub(in crate::workbench) struct WorkingScope {
    root: Option<PathBuf>,
    changes: Arc<WorkingChanges>,
    amend: Option<Amend>,
}

impl PartialEq for WorkingScope {
    fn eq(&self, other: &Self) -> bool {
        self.root == other.root && self.amend == other.amend && (Arc::ptr_eq(&self.changes, &other.changes) || self.changes.staged == other.changes.staged)
    }
}

pub(super) struct Pane {
    changes: Option<Arc<WorkingChanges>>,
    loading: Option<Task<()>>,
    error: Option<String>,
    layout: Layout,
    rows: Rows,
    focused: Option<usize>,
    scroll: [UniformListScrollHandle; 3],
    form: gpui::ScrollHandle,
    pub(super) pinned: bool,
    pub(super) summary: Field,
    pub(super) description: Field,
    drafts: HashMap<PathBuf, (InputBox, InputBox, Option<Amend>)>,
    amend: Option<Amend>,
}

impl Pane {
    pub(super) fn has_changes(&self) -> bool {
        self.changes.as_ref().is_some_and(|changes| changes.count != 0)
    }

    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            changes: None,
            loading: None,
            error: None,
            layout: Layout::default(),
            rows: Rows::default(),
            focused: None,
            scroll: std::array::from_fn(|_| UniformListScrollHandle::new()),
            form: gpui::ScrollHandle::default(),
            pinned: false,
            summary: Field::new(cx),
            description: Field::new(cx),
            drafts: HashMap::new(),
            amend: None,
        }
    }

    pub(super) fn switch_root(&mut self, old: Option<&PathBuf>, next: Option<&PathBuf>, cx: &mut gpui::App) {
        let mut drafts = std::mem::take(&mut self.drafts);
        if let Some(root) = old && (!self.message().is_empty() || self.amend.is_some()) {
            drafts.insert(root.clone(), (std::mem::take(&mut self.summary.input), std::mem::take(&mut self.description.input), self.amend.take()));
        }
        let mut pane = Self::new(cx);
        pane.layout.tree = self.layout.tree;
        pane.layout.descending = self.layout.descending;
        if let Some(draft) = next.and_then(|root| drafts.remove(root)) {
            (pane.summary.input, pane.description.input, pane.amend) = draft;
            pane.pinned = true;
        }
        pane.drafts = drafts;
        *self = pane;
    }

    fn message(&self) -> String {
        let summary = self.summary.input.value.trim();
        let body = self.description.input.value.trim();
        if body.is_empty() { summary.to_owned() } else { format!("{summary}\n\n{body}") }
    }

    fn set_message(&mut self, message: &str) {
        let (summary, body) = message.split_once('\n').unwrap_or((message, ""));
        self.summary.input = InputBox::default();
        self.description.input = InputBox::default();
        self.summary.input.set_value(summary.to_owned());
        self.description.input.set_value(body.trim_start_matches('\n').to_owned());
    }

    fn can_commit(&self) -> bool {
        !self.summary.input.value.trim().is_empty() && self.has_commit()
    }

    /// Whether there is something to commit, with a message or still without one.
    fn has_commit(&self) -> bool {
        self.changes.as_ref().is_some_and(|changes| {
            changes.operation.is_none() && changes.conflicts.is_empty()
                && self.amend.as_ref().map_or_else(|| !changes.staged.is_empty(), |amend| amend.matches(changes))
        })
    }

    fn rebuild(&mut self) {
        self.rows = self.changes.as_ref().map(|changes| self.layout.rows(changes)).unwrap_or_default();
        self.focused = None;
    }

    fn page_size(&self, id: &str) -> usize {
        let current = self.focused.unwrap_or(0);
        let mut lists = self.rows.sections.iter().filter(|(_, range)| range.len() > 1);
        let section = match id {
            "list.focusPageDown" => lists.find(|(_, range)| range.end > current + 1),
            "list.focusPageUp" => lists.rfind(|(_, range)| range.start < current),
            _ => None,
        };
        let Some((set, _)) = section else { return 1 };
        let height = self.scroll[*set as usize].0.borrow().base_handle.bounds().size.height;
        (f32::from(height) / TREE_ROW).floor().max(1.) as usize
    }

    fn reveal(&self, row: usize) {
        let mut slot = 0;
        for (set, range) in &self.rows.sections {
            if !range.contains(&row) {
                slot += range.len().min(2);
                continue;
            }
            if range.len() > 1 {
                self.scroll[*set as usize].scroll_to_item(row.saturating_sub(range.start + 1), ScrollStrategy::Nearest);
            }
            slot += usize::from(row != range.start);
            break;
        }
        // When the form overflows each section has just its header and at most one visible file.
        if self.form.max_offset().y > px(0.) {
            let Some(files) = self.form.bounds_for_item(1) else { return };
            let viewport = self.form.bounds();
            if files.size.height <= viewport.size.height {
                self.form.scroll_to_item(1);
            } else {
                let top = files.top() - viewport.top() + px(slot as f32 * TREE_ROW);
                let bottom = top + px(TREE_ROW);
                let offset = self.form.offset();
                self.form.set_offset(point(offset.x, offset.y.max(viewport.size.height - bottom).min(-top)));
            }
        }
    }

    pub(super) fn navigation(&self) -> Option<TreeNavigation> {
        Some(match self.rows.items.get(self.focused?)? {
            Row::Section(set) => {
                let files = self.changes.as_ref()?.files(*set);
                TreeNavigation { open: (!files.is_empty()).then(|| !self.layout.folded.contains(set)), parent: None }
            }
            Row::Entry { node, .. } => TreeNavigation { parent: Some(node.parent), ..node.navigation() },
        })
    }

    fn navigate(&mut self, row: usize, id: &str) {
        match self.navigation().and_then(|navigation| navigation.action(row, id)) {
            Some(TreeAction::Focus(target)) => self.focused = Some(target),
            Some(TreeAction::Toggle) => self.toggle(row),
            None => return,
        }
        if let Some(target) = self.focused {
            self.reveal(target);
        }
    }

    fn toggle(&mut self, row: usize) {
        match self.rows.items.get(row) {
            Some(Row::Section(set)) => {
                if !self.layout.folded.remove(set) {
                    self.layout.folded.insert(*set);
                }
            }
            Some(Row::Entry { node: Tree { item: TreeItem::Folder { key, .. }, .. }, .. }) => {
                if !self.layout.closed.remove(key) {
                    self.layout.closed.insert(key.clone());
                }
            }
            _ => return,
        }
        self.rebuild();
        self.focused = Some(row);
    }
}

impl GitWindow {
    pub(super) fn working_visible(&self) -> bool {
        self.form.is_none() && self.selected.is_empty() && (self.working.pinned || self.working.error.is_some() || self.working.changes.as_ref().is_some_and(|changes| changes.count > 0 || changes.head.is_none()))
    }

    pub(in crate::workbench) fn working_message(&self) -> String {
        self.working.message()
    }

    pub(in crate::workbench) fn working_scope(&self) -> Option<WorkingScope> {
        Some(WorkingScope { root: self.shown_root.clone(), changes: self.working.changes.clone()?, amend: self.working.amend.clone() })
    }
}

impl Workbench {
    /// Refresh on the same events as the Commit window. A long status read cannot hold up history paging.
    pub(in crate::workbench) fn load_working_copy(&mut self, debounce: bool, cx: &mut Context<Self>) {
        if self.git.repository.is_none() || !self.git_window_visible() || !self.workspace_trust.is_trusted() {
            return;
        }
        self.git.working.loading = Some(cx.spawn(async move |workbench, cx| {
            if debounce {
                cx.background_executor().timer(CHANGES_DELAY).await;
            }
            let Ok(Some((repository, layout, previous))) = workbench.update(cx, |workbench, _| {
                if !workbench.git_window_visible() || !workbench.workspace_trust.is_trusted() {
                    return None;
                }
                Some((workbench.git.repository.clone()?, workbench.git.working.layout.clone(), workbench.git.working.changes.clone()))
            }) else { return };
            let git = repository.git.clone();
            let loaded = cx.background_executor().spawn(async move {
                let changes = git_commit::Repository::new(git).working_changes()?;
                if previous.as_deref() == Some(&changes) {
                    return Ok::<_, crate::git_command::GitError>(None);
                }
                let rows = layout.rows(&changes);
                Ok(Some((Arc::new(changes), layout, rows)))
            }).await;
            let _ = workbench.update(cx, |workbench, cx| {
                if !workbench.workspace_trust.is_trusted() || !workbench.git.repository.as_ref().is_some_and(|here| Arc::ptr_eq(here, &repository)) {
                    return;
                }
                let pane = &mut workbench.git.working;
                match loaded {
                    Err(error) => {
                        pane.changes = None;
                        pane.error = Some(error.message);
                        pane.rows = Rows::default();
                        pane.focused = None;
                    }
                    Ok(None) => return,
                    Ok(Some((changes, layout, rows))) => {
                        pane.error = None;
                        let old = (pane.changes.replace(changes), std::mem::take(&mut pane.rows));
                        cx.background_executor().spawn(async move { drop(old) }).detach();
                        pane.focused = None;
                        if pane.layout == layout {
                            pane.rows = rows;
                        } else {
                            pane.rebuild();
                        }
                    }
                }
                cx.notify();
            });
        }));
    }

    fn show_working_copy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.git.options.details {
            self.set_git_options(|options| options.details = true, cx);
        }
        self.git.working.pinned = true;
        self.git.focused = None;
        self.git.anchor = None;
        self.select_commits(BTreeSet::new(), cx);
        window.focus(&self.git.files_focus.clone(), cx);
    }

    pub(super) fn working_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let pane = &mut self.git.working;
        if let Some(target) = list_target(id, pane.focused, pane.rows.items.len(), pane.page_size(id)) {
            pane.focused = Some(target);
            pane.reveal(target);
            cx.notify();
        } else if let Some(row) = pane.focused {
            match id {
                "list.select" => self.open_working_row(row, window, cx),
                "list.expand" | "list.collapse" | "list.toggleExpand" => {
                    pane.navigate(row, id);
                    cx.notify();
                }
                _ => return false,
            }
        }
        true
    }

    fn open_working_row(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let pane = &mut self.git.working;
        let Some(Row::Entry { set, node: Tree { item: TreeItem::Leaf(index), .. } }) = pane.rows.items.get(row) else {
            pane.toggle(row);
            cx.notify();
            return;
        };
        let Some((changes, root)) = pane.changes.as_ref().zip(self.git.shown_root.as_deref()) else { return };
        let Some(file) = changes.files(*set).get(*index) else { return };
        if *set == ChangeSet::Conflicts {
            return self.open_commit(window, cx);
        }
        let path = file.path.on_disk(root);
        let before = file.original.as_ref().map(|old| old.on_disk(root));
        if path.to_str().is_none() || before.as_ref().is_some_and(|old| old.to_str().is_none()) {
            return self.notify_warning("This path cannot be represented in a Git URI.");
        }
        // extensions/git/src/repository.ts, getLeftResource and getRightResource.
        let staged = *set == ChangeSet::Staged;
        let original = (!matches!(file.kind, FileKind::Added | FileKind::Unversioned)).then(|| {
            // An explicit index ref avoids the extension's delayed guess based on its last status event.
            let revision = if staged || before.is_some() { changes.head.as_deref().unwrap_or("HEAD") } else { "" };
            super::super::pull_requests_view::git_uri(before.as_deref().unwrap_or(&path), revision)
        });
        let modified = (file.kind != FileKind::Deleted).then(|| {
            if staged { super::super::pull_requests_view::git_uri(&path, "") } else { crate::editor::uri_value("file", &path) }
        });
        let side = if staged { "Staged" } else { "Working Tree" };
        let title = format!("{} ({side})", one_line(&file.path.label()));
        self.open_git_diff(title, vec![json!({ "originalUri": original, "modifiedUri": modified })], window, cx);
    }

    fn update_staging(&mut self, shown: Arc<WorkingChanges>, set: ChangeSet, item: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.git.working_visible() || !self.git.working.changes.as_ref().is_some_and(|changes| Arc::ptr_eq(changes, &shown)) {
            return self.notify_warning("The working copy changed. Review the files again.");
        }
        let files = shown.files(set);
        let files = match item {
            Some(index) => files.get(index).map(std::slice::from_ref).unwrap_or_default(),
            None => files,
        };
        if files.is_empty() || !shown.conflicts.is_empty() || set == ChangeSet::Conflicts {
            return;
        }
        let stage = set == ChangeSet::Unstaged;
        let label = if stage { "Stage" } else { "Unstage" };
        let other = if stage { &shown.staged } else { &shown.unstaged };
        let replaces = files.iter().any(|file| other.binary_search_by(|other| other.path.cmp(&file.path)).is_ok());
        let update = move |workbench: &mut Workbench, window: &mut Window, cx: &mut Context<Workbench>| {
            let Some(root) = workbench.git.shown_root.as_ref() else { return };
            let dirty = |change: &Change| workbench.editors.model("file", &change.path.on_disk(root)).is_some_and(|model| model.is_dirty());
            if stage && item.map_or_else(|| shown.unstaged.iter().any(dirty), |index| dirty(&shown.unstaged[index])) {
                return workbench.notify_warning("Save the selected files before staging them.");
            }
            let work = move |repository: &Repository| git_commit::Repository::new(repository.git.clone()).toggle_stage(&shown, set, item);
            workbench.run_git(window, cx, label, work, |workbench, (), _, cx| {
                workbench.git.working.pinned = true;
                workbench.commit_files_changed(cx);
            });
        };
        if replaces {
            let detail = if stage { "The selected files have both staged and unstaged changes. Staging replaces their current index entries with the versions on disk." }
                else { "These files also changed on disk. Unstaging will discard their separate staged versions and keep the files on disk." };
            self.confirm_git("Replace Staged Changes?", detail, &[label], window, cx, move |workbench, _, window, cx| update(workbench, window, cx));
        } else {
            update(self, window, cx);
        }
    }

    fn working_amend(&mut self, shown: &Arc<WorkingChanges>, window: &mut Window, cx: &mut Context<Self>) {
        let pane = &mut self.git.working;
        if let Some(amend) = pane.amend.take() {
            if amend.original.as_ref().is_some_and(|original| pane.message() == *original) {
                pane.set_message("");
            }
            cx.notify();
            return;
        }
        let Some(changes) = &pane.changes else { return };
        if !Arc::ptr_eq(shown, changes) {
            return self.notify_warning("The working copy changed. Review the latest commit.");
        }
        let Some(head) = changes.head.clone() else { return };
        if changes.operation.is_some() { return; }
        let target = Amend { head: head.clone(), branch: changes.branch.clone(), original: None };
        pane.pinned = true;
        if !pane.message().is_empty() {
            pane.amend = Some(target);
            cx.notify();
            return;
        }
        self.run_git(window, cx, "Amend", move |repository| git_commit::Repository::new(repository.git.clone()).message_of(&head), move |workbench, message, _, _| {
            let pane = &mut workbench.git.working;
            if !workbench.workspace_trust.is_trusted() || !pane.message().is_empty() || !pane.changes.as_ref().is_some_and(|changes| target.matches(changes)) {
                return;
            }
            pane.set_message(&message);
            pane.amend = Some(Amend { original: Some(pane.message()), ..target });
        });
    }

    /// The diff of what Commit would record: the index, and not what changed on disk since.
    pub(in crate::workbench) fn read_working_diff(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Reading {
        let (sender, reading) = futures::channel::oneshot::channel();
        let Some(scope) = self.git.working_scope() else { return reading };
        let (changes, amend) = (scope.changes.clone(), scope.amend.is_some());
        let read = move |repository: &Repository| {
            let repository = git_commit::Repository::new(repository.git.clone());
            // Git gets no message here, it only must not be empty.
            Ok(repository.prepare_staged(&changes, "message", amend).and_then(|prepared| Material::read(&[Source::prepared(&repository.git, prepared)], amend)))
        };
        self.run_git(window, cx, "Generate Commit Message", read, move |_, material, _, _| {
            drop(sender.send(material.map(|material| (Scope::Working(scope), material)).map_err(|error| error.message)));
        });
        reading
    }

    fn commit_working_index(&mut self, shown: &Arc<WorkingChanges>, window: &mut Window, cx: &mut Context<Self>) {
        let pane = &self.git.working;
        if !self.git.working_visible() || !pane.can_commit() || self.git.busy.is_some() {
            return;
        }
        let Some((changes, root)) = pane.changes.clone().zip(self.git.shown_root.as_ref()) else { return };
        if !Arc::ptr_eq(&changes, shown) {
            return self.notify_warning("The staged files changed. Review them again.");
        }
        let amend = pane.amend.is_some();
        if amend && changes.branch.as_deref().is_some_and(|branch| self.git_branch_protected(root, branch)) {
            return self.notify_warning("Cannot amend a commit on a protected branch.");
        }
        let message = pane.message();
        let submitted = message.clone();
        self.run_git_task(window, cx, "Commit", move |workbench, repository, _, cx| {
            workbench.commit_checked_tree(Surface::Log, git_commit::Repository::new(repository.git.clone()), move |repository| repository.prepare_staged(&changes, &message, amend), cx)
        }, move |workbench, (result, note), _, cx| {
            workbench.forget_message(MessagePlace::Working);
            let pane = &mut workbench.git.working;
            if pane.message() == submitted {
                pane.set_message("");
            }
            pane.amend = None;
            pane.pinned = true;
            if let Some(warning) = result.warning {
                workbench.notify_warning(note.map_or(warning.clone(), |note| format!("{note} {warning}")));
            } else {
                workbench.notify_sent(format!("Committed {}.", &result.hash[..8]), note);
            }
            workbench.commit_files_changed(cx);
        });
    }
}
