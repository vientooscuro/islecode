//! The Push dialog: each repository's outgoing commits with their files, the target branch, tags, Push, and Force With
//! Lease behind a question. Only its buttons push.

use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

use gpui::{AnyElement, ClickEvent, Context, Div, FocusHandle, FontWeight, KeyDownEvent, Role, ScrollStrategy, Stateful, Toggled, UniformListScrollHandle, Window, div, prelude::*, px, uniform_list};
use serde_json::Value;

use super::{Workbench, draw::ROW_HEIGHT};
use crate::git_command::GitRunner;
use crate::git_commit::{Kind, Outgoing, PushRequest, PushTags, RepoPath, Repository, Target, one_line};
use crate::quick_input::{Entry, Glyph, Item, Kind as InputKind, QuickInput};
use crate::workbench::commit_check::{Stop, Surface};
use crate::workbench::hover::HoverOptions;

pub(super) const RUN: &str = "rscode.push.push";
pub(super) const FORCE: &str = "rscode.push.forceWithLease";
pub(super) const CANCEL: &str = "rscode.push.cancel";
pub(super) const SIZE: (f32, f32) = (860., 520.);
pub(super) const MIN_SIZE: (f32, f32) = (560., 320.);
pub(super) const BUTTON_BAR: &str = "push-buttons";

pub(super) struct PushDialog {
    repositories: Vec<PushRepository>,
    /// A row of `rows`: a repository, or one of its commits.
    selected: Option<(usize, Option<usize>)>,
    tags: PushTags,
    generation: u64,
    busy: Option<&'static str>,
    error: Option<String>,
    pub focus: FocusHandle,
    scroll: UniformListScrollHandle,
    files_scroll: UniformListScrollHandle,
}

struct PushRepository {
    repository: Repository,
    outgoing: Result<Outgoing, String>,
    /// The target the user chose, kept when the commits load again.
    target: Option<(String, String)>,
}

impl PushDialog {
    pub fn new(cx: &mut gpui::App) -> Self {
        PushDialog { repositories: Vec::new(), selected: None, tags: PushTags::None, generation: 0, busy: None, error: None, focus: cx.focus_handle().tab_stop(true), scroll: UniformListScrollHandle::new(), files_scroll: UniformListScrollHandle::new() }
    }

    #[cfg(test)]
    pub fn is_idle(&self) -> bool {
        self.busy.is_none()
    }

    pub fn reset(&mut self) {
        self.repositories.clear();
        self.busy = None;
        self.selected = None;
        self.error = None;
        // An answer on its way is for the closed dialog.
        self.generation += 1;
    }

    fn rows(&self) -> Vec<(usize, Option<usize>)> {
        let commits = |repository: &PushRepository| repository.outgoing.as_ref().map_or(0, |outgoing| outgoing.commits.len());
        self.repositories.iter().enumerate().flat_map(|(index, repository)| std::iter::once((index, None)).chain((0..commits(repository)).map(move |commit| (index, Some(commit))))).collect()
    }

    /// The files of the selected commit, or of all commits of the selected repository, each once.
    fn files(&self) -> Vec<(Kind, RepoPath)> {
        let Some((repository, commit)) = self.selected else { return Vec::new() };
        let Some(Ok(outgoing)) = self.repositories.get(repository).map(|repository| repository.outgoing.as_ref()) else { return Vec::new() };
        if let Some(commit) = commit {
            return outgoing.commits.get(commit).map(|commit| commit.files.clone()).unwrap_or_default();
        }
        let mut files: Vec<(Kind, RepoPath)> = outgoing.commits.iter().flat_map(|commit| commit.files.iter().cloned()).collect();
        files.sort_by(|a, b| a.1.cmp(&b.1));
        files.dedup_by(|a, b| a.1 == b.1);
        files
    }

    /// The repositories a push sends something of: commits, a new branch, or tags.
    fn pushable(&self) -> impl Iterator<Item = (usize, &PushRepository, &Outgoing)> {
        self.repositories.iter().enumerate().filter_map(|(index, repository)| Some((index, repository, repository.outgoing.as_ref().ok()?))).filter(|(_, _, outgoing)| {
            outgoing.target.as_ref().is_some_and(|target| !outgoing.commits.is_empty() || target.known.is_none() || outgoing.missing > 0 || self.tags != PushTags::None)
        })
    }
}

/// Whether a pattern of `git.branchProtection` names the branch; a star stands for anything.
fn matches_branch(pattern: &str, branch: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == branch,
        Some((start, rest)) => branch.strip_prefix(start).is_some_and(|branch| (0..=branch.len()).filter(|at| branch.is_char_boundary(*at)).any(|at| matches_branch(rest, &branch[at..]))),
    }
}

impl Workbench {
    fn empty_push_message(&self) -> &'static str {
        if !self.workspace_trust.is_trusted() {
            return "Pushing is not available in Restricted Mode.";
        }
        self.commit.push.busy.unwrap_or("Open a folder with a Git repository to push.")
    }

    #[cfg(test)]
    pub(in crate::workbench) fn push_dialog_states(&self) -> Vec<String> {
        assert!(self.commit.push_window.is_some(), "the Push dialog is open");
        if self.commit.push.repositories.is_empty() {
            return vec![self.empty_push_message().to_owned()];
        }
        let state = |outgoing: &Outgoing| outgoing.target.as_ref().map_or_else(|| "no remote".to_owned(), |target| format!("{}/{}", target.remote, target.branch));
        self.commit.push.repositories.iter().map(|repository| repository.outgoing.as_ref().map_or_else(Clone::clone, state)).collect()
    }

    /// Ctrl+Shift+K, and what follows Commit and Push.
    pub(in crate::workbench) fn open_push(&mut self, cx: &mut Context<Self>) {
        self.load_commit_state();
        self.commit.push.tags = PushTags::None;
        self.open_commit_window(true, cx);
        self.load_outgoing(cx);
    }

    fn load_outgoing(&mut self, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            self.commit.push.reset();
            return cx.notify();
        }
        let roots = self.commit_roots();
        let (program, log) = (self.git_program(), self.git.console.clone());
        let dialog = &mut self.commit.push;
        let targets: Vec<(Arc<Path>, Option<(String, String)>)> = dialog.repositories.iter().map(|repository| (repository.repository.git.root.as_path().into(), repository.target.clone())).collect();
        dialog.generation += 1;
        dialog.busy = Some("Reading Commits...");
        let generation = dialog.generation;
        let loaded = cx.background_executor().spawn(async move {
            let mut repositories: Vec<PushRepository> = Vec::new();
            for folder in roots {
                let Some(repository) = Repository::of_folder(GitRunner::new(program.clone(), folder, log.clone())) else { continue };
                if repositories.iter().any(|known| known.repository.git.root == repository.git.root) {
                    continue;
                }
                let target = targets.iter().find(|(known, _)| **known == *repository.git.root).and_then(|(_, target)| target.clone());
                let outgoing = repository.outgoing(target.clone()).map_err(|error| error.message);
                repositories.push(PushRepository { repository, outgoing, target });
            }
            repositories
        });
        cx.spawn(async move |workbench, cx| {
            let repositories = loaded.await;
            let _ = workbench.update(cx, |workbench, cx| {
                let dialog = &mut workbench.commit.push;
                if dialog.generation != generation || !workbench.workspace_trust.is_trusted() || workbench.commit.push_window.is_none() {
                    return;
                }
                dialog.busy = None;
                dialog.repositories = repositories;
                let rows = dialog.rows();
                if dialog.selected.is_none_or(|selected| !rows.contains(&selected)) {
                    dialog.selected = rows.iter().find(|row| row.1.is_some()).or(rows.first()).copied();
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(in crate::workbench) fn git_branch_protected(&self, root: &Path, branch: &str) -> bool {
        let overrides = config::configuration::Overrides { resource: Some(root), ..Default::default() };
        let setting = self.settings.lock().unwrap().get_value(Some("git.branchProtection"), &overrides).unwrap_or(Value::Null);
        setting.as_array().into_iter().flatten().filter_map(Value::as_str).any(|pattern| matches_branch(pattern, branch))
    }

    fn is_protected_target(&self, repository: &PushRepository, target: &Target) -> bool {
        target.protected || self.git_branch_protected(&repository.repository.git.root, &target.branch)
    }

    /// The dialog's buttons. Force With Lease asks first and names the commits the remote loses.
    pub(super) fn push_commits(&mut self, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        let dialog = &self.commit.push;
        // The commands are in the palette and can be bound: they act only on a dialog that shows what they send.
        if dialog.busy.is_some() || self.commit.push_window.is_none() {
            return;
        }
        let protected = dialog.pushable().find_map(|(_, repository, outgoing)| outgoing.target.clone().filter(|target| force && self.is_protected_target(repository, target)));
        if let Some(Target { branch, .. }) = protected {
            self.commit.push.error = Some(format!("{branch} is a protected branch: its commits cannot be replaced."));
            return cx.notify();
        }
        let mut requests = Vec::new();
        let mut lost = Vec::new();
        for (_, repository, outgoing) in dialog.pushable() {
            let target = outgoing.target.clone().expect("a pushable one has a target");
            lost.push(format!("{}/{} loses {} of its commits.", target.remote, target.branch, outgoing.missing));
            requests.push((
                repository.repository.clone(),
                PushRequest { branch: outgoing.branch.clone(), head: outgoing.head.clone(), set_upstream: !outgoing.has_upstream, target, tags: dialog.tags, force_with_lease: force },
            ));
        }
        if requests.is_empty() {
            return;
        }
        if !force {
            return self.run_push(requests, window, cx);
        }
        let generation = dialog.generation;
        let tags = dialog.tags;
        self.confirm_commit_action("Force push with lease?".to_owned(), lost.join("\n"), "Force Push", window, cx, move |workbench, window, cx| {
            if workbench.commit.push.generation == generation && workbench.commit.push.tags == tags {
                workbench.run_push(requests, window, cx);
            }
        });
    }

    fn run_push(&mut self, requests: Vec<(Repository, PushRequest)>, window: &mut Window, cx: &mut Context<Self>) {
        if self.commit.push.busy.is_some() || self.commit.push_window.is_none() || !self.workspace_trust.is_trusted() {
            return;
        }
        if requests.iter().any(|(repository, request)| request.force_with_lease && self.git_branch_protected(&repository.git.root, &request.target.branch)) {
            self.commit.push.error = Some("Cannot force push to a protected branch.".into());
            return cx.notify();
        }
        let generation = self.commit.push.generation;
        self.commit.push.busy = Some("Pushing...");
        self.commit.push.error = None;
        let sent = requests.clone();
        let leaving = move || sent.into_iter().map(|(repository, request)| repository.leaving(&request).map(|(commits, more)| (repository, commits, more))).collect();
        let checked = self.check_push(Surface::Push, leaving, cx);
        let pushed = cx.spawn(async move |workbench, cx| {
            let note = match checked.await {
                Ok(note) => note,
                Err(Stop::Cancelled) => return None,
                Err(Stop::Failed(error)) => return Some((Vec::new(), Some(error), None)),
            };
            // A closed dialog takes its push back as long as nothing was sent.
            workbench.read_with(cx, |workbench, _| workbench.commit.push.generation == generation && workbench.workspace_trust.is_trusted()).ok().filter(|current| *current)?;
            let push = async move {
                let mut pushed = Vec::new();
                for (repository, request) in requests {
                    match repository.push(&request) {
                        Ok(()) => pushed.push(format!("{} to {}/{}", request.branch, request.target.remote, request.target.branch)),
                        Err(error) => return Some((pushed, Some(error), note)),
                    }
                }
                Some((pushed, None, note))
            };
            cx.background_executor().spawn(push).await
        });
        self.await_in_window(pushed, window, cx, move |workbench, answer, window, cx| {
            let Some((pushed, failed, note)) = answer else {
                if workbench.commit.push.generation == generation {
                    workbench.commit.push.busy = None;
                }
                return cx.notify();
            };
            if workbench.commit.push.generation != generation {
                if let Some(error) = failed {
                    workbench.notify_error(error.message);
                }
                return;
            }
            workbench.commit.push.busy = None;
            if !pushed.is_empty() {
                workbench.notify_sent(format!("Pushed {}.", pushed.join(", ")), note);
            }
            match failed {
                None => workbench.close_push_window(window, cx),
                Some(error) => {
                    let hint = if error.is_push_rejection() { "The remote branch has commits that yours does not. Pull or rebase first, or use Force With Lease.\n\n" } else { "" };
                    let message = format!("{hint}{}", error.message);
                    workbench.aria_alert(&message);
                    workbench.commit.push.error = Some(message);
                    workbench.load_outgoing(cx);
                }
            }
            workbench.commit_files_changed(cx);
            cx.notify();
        });
        cx.notify();
    }

    fn close_push_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // The user can have closed it while git worked.
        if self.commit.push_window.is_some_and(|push| gpui::AnyWindowHandle::from(push) == window.window_handle()) {
            self.close_commit_window(window, cx);
        }
    }

    /// The target after the arrow: the remote among the known ones, then the branch.
    fn choose_push_target(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Ok(outgoing)) = self.commit.push.repositories.get(index).map(|repository| repository.outgoing.as_ref()) else { return };
        let remotes = outgoing.remotes.clone();
        let branch = outgoing.target.as_ref().map_or_else(|| outgoing.branch.clone(), |target| target.branch.clone());
        if let [remote] = &remotes[..] {
            return self.ask_push_branch(index, remote.clone(), branch, window, cx);
        }
        if remotes.is_empty() {
            self.commit.push.error = Some("The repository has no remote. Git: Add Remote adds one.".to_owned());
            return cx.notify();
        }
        let mut input = QuickInput::new(0, InputKind::QuickPick);
        input.placeholder = Some("Remote to Push To".to_owned());
        input.set_items(remotes.iter().enumerate().map(|(index, remote)| Entry::Item(Item { handle: index as i64, label: remote.clone(), glyph: Some(Glyph::Icon("cloud")), ..Item::default() })).collect());
        let picked = self.choose(input, window, cx);
        let generation = self.commit.push.generation;
        self.await_in_window(picked, window, cx, move |workbench, picked, window, cx| {
            if workbench.commit.push.generation != generation {
                return;
            }
            let remote = picked.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()).and_then(|handle| remotes.into_iter().nth(handle as usize));
            if let Some(remote) = remote {
                workbench.ask_push_branch(index, remote, branch, window, cx);
            }
        });
    }

    fn ask_push_branch(&mut self, index: usize, remote: String, branch: String, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, InputKind::InputBox);
        input.placeholder = Some(format!("Branch of {remote}"));
        input.input_box.set_value(branch);
        input.input_box.select_all();
        let name = self.ask_input(input, window, cx);
        let generation = self.commit.push.generation;
        self.await_in_window(name, window, cx, move |workbench, name, _, cx| {
            if workbench.commit.push.generation != generation {
                return;
            }
            let Some(name) = name.ok().and_then(Result::ok).and_then(|name| name.as_str().map(|name| name.trim().to_owned())).filter(|name| !name.is_empty()) else { return };
            if let Some(repository) = workbench.commit.push.repositories.get_mut(index) {
                repository.target = Some((remote, name));
                workbench.load_outgoing(cx);
            }
        });
    }

    fn push_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if event.keystroke.modifiers.modified() {
            return;
        }
        let rows = self.commit.push.rows();
        let at = self.commit.push.selected.and_then(|selected| rows.iter().position(|row| *row == selected));
        let target = match event.keystroke.key.as_str() {
            "down" => at.map_or(0, |at| at + 1),
            "up" => at.map_or(0, |at| at.saturating_sub(1)),
            "home" => 0,
            "end" => rows.len().saturating_sub(1),
            "enter" => {
                cx.stop_propagation();
                return self.push_commits(false, window, cx);
            }
            _ => return,
        };
        cx.stop_propagation();
        let Some(row) = rows.get(target.min(rows.len().saturating_sub(1))) else { return };
        self.commit.push.selected = Some(*row);
        self.commit.push.scroll.scroll_to_item(target.min(rows.len() - 1), ScrollStrategy::Nearest);
        cx.notify();
    }

    pub(super) fn push_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let dialog = &self.commit.push;
        let border = self.color("editorGroup.border");
        let muted = self.color("descriptionForeground");
        let focused = dialog.focus.is_focused(window);
        let rows = Rc::new(dialog.rows());
        let files = Rc::new(dialog.files());
        let message = |text: &str| div().flex_1().pt(px(60.)).text_center().text_color(muted).child(text.to_owned());
        let commits = match rows.is_empty() {
            true => message(self.empty_push_message()),
            false => {
                let list = uniform_list(
                    "push-commits",
                    rows.len(),
                    cx.processor(move |workbench, range: std::ops::Range<usize>, _, cx| range.filter_map(|at| Some(workbench.push_row(at, *rows.get(at)?, focused, cx))).collect::<Vec<AnyElement>>()),
                )
                .track_scroll(&dialog.scroll)
                .size_full();
                let handle = dialog.scroll.0.borrow().base_handle.clone();
                div().flex_1().min_h_0().child(
                    div()
                        .id("push-list")
                        .debug_selector(|| "push-list".into())
                        .role(Role::Tree)
                        .aria_label("Commits to Push")
                        .track_focus(&dialog.focus)
                        .relative()
                        .size_full()
                        .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| workbench.push_key(event, window, cx)))
                        .child(list)
                        .child(self.scrollable_layer("push-list", &handle, cx)),
                )
            }
        };
        let file_rows = uniform_list(
            "push-files",
            files.len(),
            cx.processor(move |workbench, range: std::ops::Range<usize>, _, _| range.filter_map(|at| Some(workbench.push_file_row(at, files.get(at)?))).collect::<Vec<AnyElement>>()),
        )
        .track_scroll(&dialog.files_scroll)
        .size_full();
        let files_handle = dialog.files_scroll.0.borrow().base_handle.clone();
        let error = dialog.error.clone().map(|error| {
            div()
                .id("push-error")
                .debug_selector(|| "push-error".into())
                .role(Role::Alert)
                .aria_label(error.clone())
                .flex_none()
                .mx(px(14.))
                .mt(px(8.))
                .p(px(6.))
                .max_h(px(130.))
                .overflow_y_scroll()
                .rounded(px(4.))
                .border_1()
                .border_color(self.color("inputValidation.errorBorder"))
                .bg(self.color("inputValidation.errorBackground"))
                .child(error)
        });
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .border_t_1()
            .border_color(border)
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .child(div().w(gpui::relative(0.6)).flex_none().min_w_0().flex().flex_col().py(px(6.)).child(commits))
                    .child(div().flex_1().min_w_0().relative().border_l_1().border_color(border).py(px(6.)).child(file_rows).child(self.scrollable_layer("push-files", &files_handle, cx))),
            )
            .children(error)
            .child(self.push_buttons(cx))
    }

    fn push_row(&self, at: usize, row: (usize, Option<usize>), list_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let dialog = &self.commit.push;
        let Some(repository) = dialog.repositories.get(row.0) else { return div().into_any_element() };
        let muted = self.color("descriptionForeground");
        let selected = dialog.selected == Some(row);
        let background = if list_focused { "list.activeSelectionBackground" } else { "list.inactiveSelectionBackground" };
        let content: Div = match (&repository.outgoing, row.1) {
            (Err(error), _) => div().min_w_0().truncate().text_color(self.color("list.errorForeground")).child(error.clone()),
            (Ok(outgoing), Some(commit)) => {
                let commit = &outgoing.commits[commit].summary;
                div().min_w_0().flex_1().pl(px(22.)).flex().items_center().gap(px(8.)).child(div().min_w_0().truncate().child(commit.subject.clone())).child(div().flex_none().text_color(muted).child(commit.author.clone()))
            }
            (Ok(outgoing), None) => {
                let index = row.0;
                // Reserve room for the target and its status even with a repository name at the minimum width.
                let label = |id: &'static str, text: gpui::SharedString, minimum: f32| {
                    div().relative().min_w(px(minimum)).truncate().child(text.clone()).child(self.cut_off_text_hover((id, index), text, HoverOptions::element()))
                };
                let name = (dialog.repositories.len() > 1).then(|| {
                    let name = repository.repository.git.root.file_name().unwrap_or_default().to_string_lossy();
                    label("push-repository-hover", one_line(&name).into_owned().into(), 28.).max_w(gpui::relative(0.2)).text_ellipsis_middle().font_weight(FontWeight::SEMIBOLD)
                });
                let target = match &outgoing.target {
                    Some(target) => format!("{} : {}", target.remote, target.branch),
                    None => "Define Remote".to_owned(),
                };
                let aria = format!("Target: {target}");
                let link = label("push-target-hover", target.into(), 84.)
                    .text_ellipsis_middle()
                    .id(("push-target", index))
                    .debug_selector(move || format!("push-target-{index}"))
                    .role(Role::Link)
                    .aria_label(aria)
                    .cursor_pointer()
                    .text_color(self.color("textLink.foreground"))
                    .hover(|link| link.underline())
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                        cx.stop_propagation();
                        workbench.choose_push_target(index, window, cx);
                    }));
                let is_new = outgoing.target.as_ref().is_some_and(|target| target.known.is_none());
                let count = match (outgoing.commits.len(), outgoing.more) {
                    (0, _) => "nothing to push".to_owned(),
                    (1, _) => "1 commit".to_owned(),
                    (count, false) => format!("{count} commits"),
                    (count, true) => format!("more than {count} commits"),
                };
                let missing = (outgoing.missing > 0).then(|| label("push-behind-hover", format!("{} behind", outgoing.missing).into(), 0.).flex_none().max_w(px(72.)).text_ellipsis_start().text_color(self.color("list.warningForeground")));
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .child(self.icon("git-branch", 16., 14., self.foreground_or("icon.foreground")))
                    .children(name)
                    .child(label("push-source-hover", outgoing.branch.clone().into(), 32.).max_w(gpui::relative(0.32)).text_ellipsis_middle())
                    .child(self.icon("arrow-right", 16., 12., muted))
                    .child(link)
                    .children(is_new.then(|| div().flex_none().text_color(self.color("gitDecoration.addedResourceForeground")).child("New")))
                    .child(label("push-count-hover", count.into(), if outgoing.missing > 0 { 28. } else { 66. }).text_color(muted))
                    .children(missing)
            }
        };
        let row_element: Stateful<Div> = div()
            .id(("push-row", at))
            .debug_selector(move || format!("push-row-{at}"))
            .role(Role::TreeItem)
            .aria_selected(selected)
            .size_full()
            .px(px(8.))
            .flex()
            .items_center()
            .rounded(px(4.))
            .when(selected, |row| row.bg(self.color(background)))
            .when(!selected, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .child(content)
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                window.focus(&workbench.commit.push.focus.clone(), cx);
                workbench.commit.push.selected = Some(row);
                cx.notify();
            }));
        div().w_full().h(px(ROW_HEIGHT)).px(px(6.)).child(row_element).into_any_element()
    }

    fn push_file_row(&self, at: usize, (kind, path): &(Kind, RepoPath)) -> AnyElement {
        let foreground = self.color("foreground");
        let name = one_line(&path.name()).into_owned();
        let on_disk = std::path::PathBuf::from(&name);
        let icon = self.file_icons.as_ref().and_then(|icons| icons.file_icon(&on_disk, self.languages.language_of(&on_disk, ""), self.theme.kind, 13., ROW_HEIGHT, foreground));
        div()
            .id(("push-file", at))
            .w_full()
            .h(px(ROW_HEIGHT))
            .px(px(14.))
            .flex()
            .items_center()
            .role(Role::ListItem)
            .aria_label(format!("{}, {}", path.label(), kind.label()))
            .children(icon.map(|icon| icon.flex_none().mr(px(5.))))
            .child(div().flex_none().max_w_full().truncate().text_color(self.commit_kind_color(*kind)).child(name))
            .child(div().min_w_0().ml(px(6.)).truncate().text_color(self.color("descriptionForeground")).child(one_line(&path.folder()).into_owned()))
            .into_any_element()
    }

    fn push_buttons(&self, cx: &mut Context<Self>) -> Div {
        let dialog = &self.commit.push;
        let enabled = dialog.busy.is_none() && dialog.pushable().next().is_some();
        let tags = div()
            .id("push-tags")
            .debug_selector(|| "push-tags".into())
            .role(Role::CheckBox)
            .aria_label("Push Tags")
            .aria_toggled(if dialog.tags == PushTags::None { Toggled::False } else { Toggled::True })
            .flex()
            .items_center()
            .gap(px(8.))
            .cursor_pointer()
            .child(self.commit_checkbox(if dialog.tags == PushTags::None { super::Check::Off } else { super::Check::On }))
            .child(match dialog.tags {
                PushTags::All => "Push Tags: All",
                PushTags::Following => "Push Tags: Current Branch",
                PushTags::None => "Push Tags",
            })
            // None, the branch's own, all.
            .on_click(cx.listener(|workbench, _: &ClickEvent, _, cx| {
                let tags = &mut workbench.commit.push.tags;
                *tags = match tags {
                    PushTags::None => PushTags::Following,
                    PushTags::Following => PushTags::All,
                    PushTags::All => PushTags::None,
                };
                cx.notify();
            }));
        let force = dialog.pushable().any(|(_, _, outgoing)| outgoing.missing > 0) && !dialog.pushable().any(|(_, repository, outgoing)| outgoing.target.as_ref().is_some_and(|target| self.is_protected_target(repository, target)));
        self.action_bar(BUTTON_BAR, false, div(), cx)
            .h(px(52.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(14.))
            .child(self.action_bar_item(BUTTON_BAR, "push-tags", tags, cx))
            .child(self.busy_text(Surface::Push, dialog.busy, cx))
            .child(self.commit_text_button(BUTTON_BAR, CANCEL, "Cancel", false, true, cx))
            .child(self.commit_text_button(BUTTON_BAR, FORCE, "Force With Lease...", false, enabled && force, cx))
            .child(self.commit_text_button(BUTTON_BAR, RUN, "Push", true, enabled, cx))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn protection_patterns() {
        for (pattern, branch, matches) in [("main", "main", true), ("main", "main2", false), ("release/*", "release/1", true), ("release/*", "rel", false), ("*-x", "a-x", true), ("a*b*c", "a1b2c", true), ("a*b*c", "a1b2", false)] {
            assert_eq!(super::matches_branch(pattern, branch), matches, "{pattern} {branch}");
        }
    }
}
