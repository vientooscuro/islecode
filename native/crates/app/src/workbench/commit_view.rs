//! The islands design's Commit window, after IntelliJ's: the changes of every git repository with checkboxes, the diff
//! of the chosen file with a checkbox per change, the message, and Commit. It is a window of its own, or docked the
//! Commit container of the side bar; its root view asks the workbench to draw it, as the editor windows do. The model
//! and git are in `git_commit.rs`, called on the background, in a trusted workspace and while the view shows.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui::{AnyWindowHandle, Bounds, Context, FocusHandle, IntoElement, Pixels, PromptLevel, Render, ScrollStrategy, Subscription, Task, TitlebarOptions, UniformListScrollHandle, WeakEntity, Window, WindowBounds, WindowHandle, WindowOptions, div, point, prelude::*, px, size};
use serde_json::{Value, json};

use super::Workbench;
use super::agent_message::{Material, MessagePlace, Reading, Scope, Source};
use super::auto_save::SaveReason;
use super::commit_check::{Stop, Surface};
use super::input_box_view::InputView;
use super::search_view::SideBarView;
use crate::commands::Outcome;
use crate::dialog::InTests;
use crate::editor::uri_string;
use crate::git_command::GitRunner;
use crate::git_commit::{Change, Changelists, CheckedFile, CommitRequest, CommitSummary, Kind, Part, RepoPath, Repository, Status, one_line};
use crate::input_box::InputBox;
use crate::keybindings::{Item as Keybinding, parse_keybinding, primary_keys};
use crate::notifications::{Notification, Severity};
use crate::quick_input::{Entry, Glyph, Item, Kind as InputKind, QuickInput};

mod diff_pane;
mod draw;
mod push_dialog;
#[cfg(test)]
mod tests;
mod tree;

use tree::{Check, Checks, FileKey, Group, RepositoryState, Row, RowId, TreeOptions, build_rows};

pub(super) const COMMIT_CONTAINER: &str = "workbench.view.commit";
/// HEAD's side of a file in the diff, and the missing side of a deleted one.
pub(crate) const COMMIT_SCHEME: &str = "rscode-commit";
pub(super) use diff_pane::GUTTER_WIDTH;

/// The windows as `AuxiliaryWindows::active` names them, beside the editor parts that count from 1.
const COMMIT_PART: u32 = u32::MAX;
const PUSH_PART: u32 = u32::MAX - 1;

const OPEN: &str = "rscode.commit.open";
const PUSH: &str = "rscode.push.open";
const DOCK: &str = "rscode.commit.dock";
const CLOSE: &str = "rscode.commit.close";
const REFRESH: &str = "rscode.commit.refresh";
const ROLLBACK: &str = "rscode.commit.rollback";
const SHOW_DIFF: &str = "rscode.commit.showDiff";
const STASH: &str = "rscode.commit.stashSilently";
const PREVIEW: &str = "rscode.commit.toggleDiffPreview";
const SELECT_OPENED: &str = "rscode.commit.selectOpenedFile";
const EXPAND_ALL: &str = "rscode.commit.expandAll";
const COLLAPSE_ALL: &str = "rscode.commit.collapseAll";
const TOGGLE: &str = "rscode.commit.toggleChecked";
const JUMP: &str = "rscode.commit.jumpToSource";
const DELETE: &str = "rscode.commit.delete";
const HISTORY: &str = "rscode.commit.showHistory";
const IGNORE: &str = "rscode.commit.addToGitignore";
const NEW_LIST: &str = "rscode.commit.newChangelist";
const EDIT_LIST: &str = "rscode.commit.editChangelist";
const DELETE_LIST: &str = "rscode.commit.deleteChangelist";
const ACTIVATE_LIST: &str = "rscode.commit.setActiveChangelist";
const MOVE_TO_LIST: &str = "rscode.commit.moveToChangelist";
const RESOLVED: &str = "rscode.commit.markResolved";
const COMMIT: &str = "rscode.commit.commit";
const COMMIT_AND_PUSH: &str = "rscode.commit.commitAndPush";
const COMMIT_FILE: &str = "rscode.commit.commitFile";
const AMEND: &str = "rscode.commit.toggleAmend";
const MESSAGES: &str = "rscode.commit.showMessageHistory";
const GENERATE: &str = "rscode.commit.generateMessage";
const NEXT_CHANGE: &str = "rscode.commit.nextChange";
const PREVIOUS_CHANGE: &str = "rscode.commit.previousChange";
const NEXT_FILE: &str = "rscode.commit.nextFile";
const PREVIOUS_FILE: &str = "rscode.commit.previousFile";
const COLLAPSE_UNCHANGED: &str = "rscode.commit.toggleCollapseUnchanged";

/// Workspace storage: changelists, messages and the draft. Profile storage: where the window is and how it shows.
const WORKSPACE_KEY: &str = "rscode.commit.state";
const PROFILE_KEY: &str = "rscode.commit.view";
const REFRESH_DELAY: Duration = Duration::from_millis(400);
const DEFAULT_SIZE: (f32, f32) = (1235., 830.);
const MIN_SIZE: (f32, f32) = (640., 420.);
const DEFAULT_LIST_WIDTH: f32 = 371.;
const MESSAGES_KEPT: usize = 25;
/// Local History's name for what Rollback discards.
const ROLLBACK_SOURCE: &str = "Rollback";

/// The islands design's keys: over every extension's, as the caller adds them last, and under the user's.
pub(super) fn keybindings() -> Vec<Keybinding> {
    let commands = [
        ("secondary-k", OPEN, "!terminalFocus"),
        // terminalActions.ts gives Clear priority over chords. Keep its terms separate so removing the default
        // with its original disjunction also unbinds these more specific conditions.
        #[cfg(target_os = "macos")]
        ("cmd-k", "workbench.action.terminal.clear", "terminalFocus && !accessibilityModeEnabled && terminalProcessSupported"),
        #[cfg(target_os = "macos")]
        ("cmd-k", "workbench.action.terminal.clear", "terminalFocus && !accessibilityModeEnabled && terminalHasBeenCreated"),
        // Cmd+Shift+K is Clean Build Folder on macOS.
        ("ctrl-shift-k", PUSH, "!terminalFocus"),
        ("secondary-enter", COMMIT, "commitFocus"),
        ("secondary-alt-k", COMMIT_AND_PUSH, "commitFocus"),
        ("secondary-d", SHOW_DIFF, "commitTreeFocus"),
        ("secondary-alt-z", ROLLBACK, "commitTreeFocus"),
        ("secondary-r", REFRESH, "commitTreeFocus"),
        ("space", TOGGLE, "commitTreeFocus"),
        ("f4", JUMP, "commitTreeFocus"),
        ("delete", DELETE, "commitTreeFocus"),
        ("f7", NEXT_CHANGE, "commitFocus && (config.rscode.keymap != 'idea' || debugState != 'stopped')"),
        ("shift-f7", PREVIOUS_CHANGE, "commitFocus"),
        ("secondary-w", CLOSE, "commitWindowFocus"),
        ("escape", CLOSE, "commitWindowFocus && !commitDiffFocus && !inQuickInput"),
    ];
    commands
        .into_iter()
        .map(|(key, command, when)| {
            let when = format!("config.rscode.design == 'islands' && {when}");
            Keybinding::new(parse_keybinding(&primary_keys(key)), command, None, crate::contextkey::Expr::deserialize(&when), true)
        })
        .collect()
}

/// The commands that need no row of the tree, for the Command Palette of the islands design.
pub(super) fn add_palette_items(menu: &mut Vec<crate::command_palette::MenuItem>) {
    let commands = [
        (OPEN, "Commit..."),
        (PUSH, "Push..."),
        (DOCK, "Dock or Undock the Commit Window"),
        (STASH, "Stash Silently"),
        (NEW_LIST, "New Changelist..."),
        (AMEND, "Toggle Amend"),
        (MESSAGES, "Commit Message History..."),
        (GENERATE, "Generate Commit Message"),
    ];
    // The menu comes again with each profile.
    menu.retain(|item| commands.iter().all(|(id, _)| item.id != *id));
    menu.extend(commands.map(|(id, title)| crate::command_palette::MenuItem {
        id: id.into(),
        title: title.into(),
        category: Some("Commit".into()),
        description: None,
        when: crate::contextkey::Expr::deserialize("config.rscode.design == 'islands'"),
        precondition: None,
        source: None,
    }));
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AmendTarget {
    root: Arc<Path>,
    head: String,
    branch: Option<String>,
}

impl AmendTarget {
    fn of(repository: &RepositoryState) -> Option<Self> {
        Some(Self { root: repository.root.clone(), head: repository.status.head.clone()?, branch: repository.status.branch.clone() })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
enum Amend {
    #[default]
    Off,
    /// The last commit; `before` is the message to put back when it goes off.
    Last { target: AmendTarget, before: String },
    Fixup(CommitSummary, AmendTarget),
}

impl Amend {
    fn target(&self) -> Option<&AmendTarget> {
        match self {
            Self::Off => None,
            Self::Last { target, .. } | Self::Fixup(_, target) => Some(target),
        }
    }
}

/// What a generated message is for.
#[derive(Clone, PartialEq)]
pub(super) struct CommitScope {
    files: Vec<FileKey>,
    parts: HashMap<FileKey, Part>,
    amend: Amend,
}

/// How the window shows things, kept in the profile.
#[derive(Clone, Debug, PartialEq)]
struct ViewOptions {
    by_folder: bool,
    show_ignored: bool,
    preview: bool,
    side_by_side: bool,
    ignore_whitespace: bool,
    collapse_unchanged: bool,
    line_numbers: bool,
    list_width: f32,
}

pub struct CommitView {
    loaded: bool,
    /// In the side bar, not a window of its own.
    pub(super) docked: bool,
    window: Option<WindowHandle<CommitWindow>>,
    push_window: Option<WindowHandle<CommitWindow>>,
    /// The window's screen bounds when it was last open.
    bounds: Option<Bounds<Pixels>>,
    /// The docked view showed in the last frame.
    was_shown: bool,
    options: ViewOptions,
    repositories: Vec<RepositoryState>,
    /// The stored changelists by repository root, for the repositories not seen yet.
    stored_lists: serde_json::Map<String, Value>,
    /// Rises with each status asked for: an older answer is dropped.
    generation: u64,
    refresh: Option<Task<()>>,
    /// A status has come since the view opened.
    answered: bool,
    checks: Checks,
    rows: Rc<Vec<Row>>,
    collapsed: HashSet<RowId>,
    selected: Vec<RowId>,
    focused: Option<RowId>,
    anchor: Option<RowId>,
    tree_focus: FocusHandle,
    scroll: UniformListScrollHandle,
    diff: diff_pane::DiffPane,
    pub(super) message: InputBox,
    pub(super) message_view: InputView,
    pub(super) message_focus: FocusHandle,
    messages: Vec<String>,
    amend: Amend,
    author: Option<String>,
    sign_off: bool,
    skip_hooks: bool,
    /// What git is doing for the window now, one thing at a time.
    busy: Option<&'static str>,
    error: Option<String>,
    push: push_dialog::PushDialog,
    list_drag: Option<(f32, f32)>,
    /// Off in tests, which must not fill the Trash of the machine.
    use_trash: bool,
}

impl CommitView {
    pub fn new(cx: &mut gpui::App) -> Self {
        CommitView {
            loaded: false,
            docked: false,
            window: None,
            push_window: None,
            bounds: None,
            was_shown: false,
            options: ViewOptions { by_folder: false, show_ignored: false, preview: true, side_by_side: false, ignore_whitespace: false, collapse_unchanged: true, line_numbers: false, list_width: DEFAULT_LIST_WIDTH },
            repositories: Vec::new(),
            stored_lists: Default::default(),
            generation: 0,
            refresh: None,
            answered: false,
            checks: Checks::default(),
            rows: Rc::default(),
            collapsed: HashSet::new(),
            selected: Vec::new(),
            focused: None,
            anchor: None,
            tree_focus: cx.focus_handle().tab_stop(true),
            scroll: UniformListScrollHandle::new(),
            diff: Default::default(),
            message: InputBox::default(),
            message_view: InputView::default(),
            message_focus: cx.focus_handle().tab_stop(true),
            messages: Vec::new(),
            amend: Amend::Off,
            author: None,
            sign_off: false,
            skip_hooks: false,
            busy: None,
            error: None,
            push: push_dialog::PushDialog::new(cx),
            list_drag: None,
            use_trash: true,
        }
    }

    fn repository(&self, key: &FileKey) -> Option<&RepositoryState> {
        self.repositories.iter().find(|repository| repository.root == key.root)
    }

    fn change(&self, key: &FileKey) -> Option<&Change> {
        self.repository(key)?.change(key)
    }

    fn rebuild_rows(&mut self) {
        let options = TreeOptions { by_folder: self.options.by_folder, show_ignored: self.options.show_ignored, collapsed: &self.collapsed };
        self.rows = Rc::new(build_rows(&self.repositories, &self.checks, &options));
    }

    fn row(&self, id: &RowId) -> Option<usize> {
        self.rows.iter().position(|row| row.id == *id)
    }

    /// The files under the selected rows, each once, in the tree's order.
    fn selected_files(&self) -> Vec<FileKey> {
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        for row in self.rows.iter().filter(|row| self.selected.contains(&row.id)) {
            let repository = &self.repositories[row.files.0];
            files.extend(row.files.1.iter().map(|file| repository.key(&repository.status.changes[*file])).filter(|key| seen.insert(key.clone())));
        }
        files
    }

    fn checked_files(&self) -> Vec<FileKey> {
        let mut files = Vec::new();
        for repository in &self.repositories {
            files.extend(repository.status.changes.iter().filter(|change| !matches!(self.checks.of(repository, change), None | Some(Check::Off))).map(|change| repository.key(change)));
        }
        files
    }

    pub(super) fn message_scope(&self) -> CommitScope {
        CommitScope { files: self.checked_files(), parts: self.checks.parts.clone(), amend: self.amend.clone() }
    }

    /// The selected changelist: the row's own, or the one of the selected files.
    fn selected_list(&self) -> Option<(usize, usize)> {
        let id = self.focused.as_ref()?;
        let row = &self.rows[self.row(id)?];
        let repository = &self.repositories[row.files.0];
        let list = match id {
            RowId::Group(_, Group::List(name)) | RowId::Folder(_, Group::List(name), _) => repository.lists.lists().iter().position(|list| list.name == *name)?,
            RowId::File(key) if key.tracked => repository.lists.list_of(&key.path),
            _ => return None,
        };
        Some((row.files.0, list))
    }
}

/// The root view of the Commit window and of the Push dialog: the workbench draws it.
pub(crate) struct CommitWindow {
    pub(super) workbench: WeakEntity<Workbench>,
    push: bool,
    _activation: Subscription,
}

impl Render for CommitWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let push = self.push;
        match self.workbench.upgrade() {
            Some(workbench) => workbench.update(cx, |workbench, cx| workbench.commit_window_contents(push, window, cx)),
            None => div().into_any_element(),
        }
    }
}

impl Workbench {
    pub(super) fn register_commit_commands(&mut self) {
        type Run = fn(&mut Workbench, &mut Window, &mut Context<Workbench>);
        let commands: [(&str, Run); 38] = [
            (OPEN, |workbench, window, cx| workbench.open_commit(window, cx)),
            (COMMIT_CONTAINER, |workbench, window, cx| workbench.open_commit(window, cx)),
            (PUSH, |workbench, _, cx| workbench.open_push(cx)),
            (DOCK, |workbench, _, cx| workbench.toggle_commit_docked(cx)),
            (CLOSE, |workbench, window, cx| workbench.close_commit_window(window, cx)),
            (REFRESH, |workbench, _, cx| workbench.refresh_commit(cx)),
            (ROLLBACK, |workbench, window, cx| workbench.roll_back_selected(window, cx)),
            (SHOW_DIFF, |workbench, window, cx| workbench.show_selected_diff(window, cx)),
            (STASH, |workbench, window, cx| workbench.stash_checked(window, cx)),
            (PREVIEW, |workbench, window, cx| {
                workbench.change_commit_options(|options| options.preview = !options.preview, cx);
                workbench.preview_focused_file(window, cx);
            }),
            (SELECT_OPENED, |workbench, window, cx| workbench.select_opened_file(window, cx)),
            (EXPAND_ALL, |workbench, _, cx| workbench.expand_commit_rows(true, cx)),
            (COLLAPSE_ALL, |workbench, _, cx| workbench.expand_commit_rows(false, cx)),
            (TOGGLE, |workbench, _, cx| workbench.toggle_selected_checks(cx)),
            (JUMP, |workbench, _, cx| workbench.jump_to_selected_source(cx)),
            (DELETE, |workbench, window, cx| workbench.delete_selected_files(window, cx)),
            (HISTORY, |workbench, window, cx| workbench.show_selected_history(window, cx)),
            (IGNORE, |workbench, window, cx| workbench.ignore_selected(window, cx)),
            (NEW_LIST, |workbench, window, cx| workbench.name_changelist(None, window, cx)),
            (EDIT_LIST, |workbench, window, cx| {
                let list = workbench.commit.selected_list();
                workbench.name_changelist(list, window, cx);
            }),
            (DELETE_LIST, |workbench, _, cx| workbench.edit_changelists(|lists, list| _ = lists.delete(list), cx)),
            (ACTIVATE_LIST, |workbench, _, cx| workbench.edit_changelists(|lists, list| lists.set_active(list), cx)),
            (MOVE_TO_LIST, |workbench, window, cx| workbench.move_selected_to_list(window, cx)),
            (RESOLVED, |workbench, window, cx| workbench.mark_selected_resolved(window, cx)),
            (COMMIT, |workbench, window, cx| workbench.commit_checked(false, window, cx)),
            (COMMIT_AND_PUSH, |workbench, window, cx| workbench.commit_checked(true, window, cx)),
            (COMMIT_FILE, |workbench, window, cx| workbench.check_only_selected(window, cx)),
            (AMEND, |workbench, window, cx| workbench.toggle_amend(window, cx)),
            (MESSAGES, |workbench, window, cx| workbench.pick_commit_message(window, cx)),
            (GENERATE, |workbench, window, cx| workbench.generate_commit_message(window, cx)),
            (NEXT_CHANGE, |workbench, window, cx| workbench.go_to_commit_change(true, window, cx)),
            (PREVIOUS_CHANGE, |workbench, window, cx| workbench.go_to_commit_change(false, window, cx)),
            (NEXT_FILE, |workbench, window, cx| workbench.go_to_commit_file(true, window, cx)),
            (PREVIOUS_FILE, |workbench, window, cx| workbench.go_to_commit_file(false, window, cx)),
            (COLLAPSE_UNCHANGED, |workbench, _, cx| workbench.change_commit_options(|options| options.collapse_unchanged = !options.collapse_unchanged, cx)),
            (push_dialog::RUN, |workbench, window, cx| workbench.push_commits(false, window, cx)),
            (push_dialog::FORCE, |workbench, window, cx| workbench.push_commits(true, window, cx)),
            (push_dialog::CANCEL, |workbench, window, cx| workbench.close_commit_window(window, cx)),
        ];
        for (id, run) in commands {
            self.commands.register(id, move |workbench, _, window, cx| {
                if workbench.islands_design() {
                    run(workbench, window, cx);
                }
                Outcome::done()
            });
        }
    }

    // The window and the container.

    /// Cmd+K, the stripe's button and the container's command: the view shows where it was last, the message focused.
    pub(super) fn open_commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.islands_design() {
            return;
        }
        self.load_commit_state();
        // Typing replaces the draft of last time; another key keeps it.
        self.commit.message.select_all();
        if self.commit.docked {
            self.show_view_container(COMMIT_CONTAINER, cx);
            window.focus(&self.commit.message_focus, cx);
            self.refresh_commit(cx);
            return cx.notify();
        }
        self.open_commit_window(false, cx);
        self.refresh_commit(cx);
    }

    /// After this update: the window's first frame reads the workbench.
    fn open_commit_window(&mut self, push: bool, cx: &mut Context<Self>) {
        let open = if push { self.commit.push_window } else { self.commit.window };
        if let Some(open) = open {
            return cx.defer(move |cx| drop(open.update(cx, |_, window, _| window.activate_window())));
        }
        let workbench = cx.entity().downgrade();
        let focus = if push { self.commit.push.focus.clone() } else { self.commit.message_focus.clone() };
        let stored = self.commit.bounds.filter(|_| !push);
        let default = if push { push_dialog::SIZE } else { DEFAULT_SIZE };
        let minimum = if push { push_dialog::MIN_SIZE } else { MIN_SIZE };
        let window_decorations = super::title_bar_style::window_options_decorations(self.native_title_bar);
        cx.defer(move |cx| {
            let bounds = stored.unwrap_or_else(|| Bounds::centered(None, size(px(default.0), px(default.1)), cx));
            let title = if push { "Push Commits" } else { "Commit" };
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions { title: Some(title.into()), appears_transparent: true, traffic_light_position: Some(point(px(9.), px(8.))) }),
                window_min_size: Some(size(px(minimum.0), px(minimum.1))),
                app_id: crate::app_icon::window_app_id(),
                icon: crate::app_icon::window_icon(),
                window_decorations,
                ..Default::default()
            };
            let part = if push { PUSH_PART } else { COMMIT_PART };
            let opened = cx.open_window_sync(options, |window, cx| {
                let closing = workbench.clone();
                window.on_window_should_close(cx, move |window, cx| {
                    let bounds = window.window_bounds().get_bounds();
                    let _ = closing.update(cx, |workbench, cx| workbench.commit_window_closed(push, bounds, cx));
                    true
                });
                super::title_bar_style::refresh_on_decorations_change(window);
                let activated = workbench.clone();
                cx.new(|cx| CommitWindow {
                    workbench: workbench.clone(),
                    push,
                    _activation: cx.observe_window_activation(window, move |_, window, cx| {
                        let active = window.is_window_active();
                        let _ = activated.update(cx, |workbench, cx| {
                            workbench.auxiliary_windows.activate_commit_window(part, active);
                            match active {
                                // What changed meanwhile in another app.
                                true => workbench.commit_files_changed(cx),
                                false => workbench.cancel_keybinding_repeat(),
                            }
                            cx.notify();
                        });
                    }),
                })
            });
            let handle = match opened {
                Ok(handle) => handle,
                Err(error) => return eprintln!("[commit] {error:#}"),
            };
            let _ = workbench.update(cx, |workbench, cx| {
                match push {
                    true => workbench.commit.push_window = Some(handle),
                    false => workbench.commit.window = Some(handle),
                }
                workbench.auxiliary_windows.activate_commit_window(part, true);
                cx.notify();
            });
            let _ = handle.update(cx, |_, window, cx| window.focus(&focus, cx));
        });
    }

    fn commit_window_closed(&mut self, push: bool, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        self.auxiliary_windows.activate_commit_window(if push { PUSH_PART } else { COMMIT_PART }, false);
        match push {
            true => {
                self.commit.push_window = None;
                self.commit.push.reset();
            }
            false => {
                self.commit.window = None;
                self.commit.bounds = Some(bounds);
                self.forget_message(MessagePlace::Commit);
                self.close_commit_diff(cx);
            }
        }
        self.store_commit_state();
        cx.notify();
    }

    /// Escape, the title's minus and Cancel: `window`'s own when it is one of these, else the Commit window.
    fn close_commit_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let is_push = self.commit.push_window.is_some_and(|push| AnyWindowHandle::from(push) == window.window_handle());
        let handle = if is_push { self.commit.push_window } else { self.commit.window };
        match handle {
            Some(handle) if AnyWindowHandle::from(handle) == window.window_handle() => {
                let bounds = window.window_bounds().get_bounds();
                self.commit_window_closed(is_push, bounds, cx);
                window.remove_window();
            }
            Some(handle) => self.remove_commit_window(is_push, handle, cx),
            None if self.side_bar_view == SideBarView::Commit => drop(self.execute_command(super::tool_windows::HIDE_TOP_COMMAND, Vec::new(), window, cx)),
            None => {}
        }
    }

    fn remove_commit_window(&mut self, push: bool, handle: WindowHandle<CommitWindow>, cx: &mut Context<Self>) {
        let workbench = cx.entity().downgrade();
        cx.defer(move |cx| {
            let bounds = handle.update(cx, |_, window, _| {
                window.remove_window();
                window.window_bounds().get_bounds()
            });
            if let Ok(bounds) = bounds {
                let _ = workbench.update(cx, |workbench, cx| workbench.commit_window_closed(push, bounds, cx));
            }
        });
    }

    /// The main window closes or reloads.
    pub(super) fn close_commit_windows(&mut self, cx: &mut Context<Self>) {
        self.store_commit_state();
        for (push, handle) in [(false, self.commit.window.take()), (true, self.commit.push_window.take())] {
            if let Some(handle) = handle {
                self.remove_commit_window(push, handle, cx);
            }
        }
    }

    pub(super) fn revoke_commit_trust(&mut self, cx: &mut Context<Self>) {
        self.commit.generation += 1;
        self.commit.refresh = None;
        self.commit.push.reset();
        self.forget_messages();
        self.close_commit_diff(cx);
        self.apply_commit_status(Vec::new(), cx);
    }

    pub(super) fn commit_window(&self) -> Option<AnyWindowHandle> {
        self.commit.window.map(AnyWindowHandle::from)
    }

    fn toggle_commit_docked(&mut self, cx: &mut Context<Self>) {
        self.commit.docked = !self.commit.docked;
        match self.commit.docked {
            true => {
                if let Some(handle) = self.commit.window {
                    self.remove_commit_window(false, handle, cx);
                }
                self.show_view_container(COMMIT_CONTAINER, cx);
                self.in_main_window(cx, |workbench, window, cx| window.focus(&workbench.commit.message_focus.clone(), cx));
            }
            false => {
                if self.side_bar_view == SideBarView::Commit {
                    self.side_bar_view = SideBarView::Explorer;
                }
                self.open_commit_window(false, cx);
            }
        }
        self.store_commit_state();
        self.refresh_commit(cx);
        cx.notify();
    }

    /// Runs `run` in the workbench's own window, which comes to the front.
    pub(super) fn in_main_window(&self, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        let Some(main) = self.auxiliary_windows.main_window else { return };
        let workbench = cx.entity().downgrade();
        cx.defer(move |cx| {
            let _ = main.update(cx, |_, window, cx| {
                window.activate_window();
                let _ = workbench.update(cx, |workbench, cx| run(workbench, window, cx));
            });
        });
    }

    /// Whether the view shows: nothing runs for it otherwise.
    fn commit_shown(&self) -> bool {
        self.islands_design() && (self.commit.window.is_some() || self.commit.docked && self.side_bar_view == SideBarView::Commit && self.top_tool_window_shown())
    }

    /// Runs on each draw of the workbench's window.
    pub(super) fn update_commit(&mut self, cx: &mut Context<Self>) {
        if !self.islands_design() {
            if self.side_bar_view == SideBarView::Commit {
                self.side_bar_view = SideBarView::Explorer;
            }
            if self.commit.window.is_some() || self.commit.push_window.is_some() {
                self.close_commit_windows(cx);
            }
            return;
        }
        if self.side_bar_view == SideBarView::Commit && !self.commit.docked {
            self.side_bar_view = SideBarView::Explorer;
        }
        let shown = self.commit_shown();
        if shown && !std::mem::replace(&mut self.commit.was_shown, shown) {
            self.load_commit_state();
            self.refresh_commit(cx);
        }
        self.commit.was_shown = shown;
        if shown {
            self.sync_commit_diff();
        }
    }

    // State that stays.

    pub(super) fn load_commit_state(&mut self) {
        if std::mem::replace(&mut self.commit.loaded, true) {
            return;
        }
        let read = |storage: &std::sync::Mutex<storage::Storage>, key: &str| storage.lock().unwrap().get(key).and_then(|value| serde_json::from_str::<Value>(value).ok()).unwrap_or_default();
        let profile = read(&self.profile_storage, PROFILE_KEY);
        let workspace = read(&self.workspace_storage, WORKSPACE_KEY);
        let view = &mut self.commit;
        let flag = |key: &str, default: bool| profile[key].as_bool().unwrap_or(default);
        view.docked = flag("docked", false);
        let defaults = view.options.clone();
        view.options = ViewOptions {
            by_folder: flag("byFolder", defaults.by_folder),
            show_ignored: flag("showIgnored", defaults.show_ignored),
            preview: flag("preview", defaults.preview),
            side_by_side: flag("sideBySide", defaults.side_by_side),
            ignore_whitespace: flag("ignoreWhitespace", defaults.ignore_whitespace),
            collapse_unchanged: flag("collapseUnchanged", defaults.collapse_unchanged),
            line_numbers: flag("lineNumbers", defaults.line_numbers),
            list_width: profile["listWidth"].as_f64().map_or(defaults.list_width, |width| width as f32),
        };
        let number = |key: &str| profile["bounds"][key].as_f64().map(|value| px(value as f32));
        view.bounds = number("x").zip(number("y")).zip(number("width").zip(number("height"))).map(|((x, y), (width, height))| Bounds::new(point(x, y), size(width, height)));
        view.stored_lists = workspace["changelists"].as_object().cloned().unwrap_or_default();
        view.messages = workspace["messages"].as_array().into_iter().flatten().filter_map(|message| message.as_str().map(str::to_owned)).collect();
        if let Some(draft) = workspace["draft"].as_str() {
            view.message.set_value(draft.to_owned());
        }
    }

    fn store_commit_state(&mut self) {
        let view = &mut self.commit;
        if !view.loaded {
            return;
        }
        for repository in &view.repositories {
            view.stored_lists.insert(repository.root.to_string_lossy().into_owned(), repository.lists.to_value());
        }
        let draft = match &view.amend {
            Amend::Last { before, .. } => before,
            _ => &view.message.value,
        };
        let workspace = json!({ "changelists": view.stored_lists, "messages": view.messages, "draft": draft });
        let options = &view.options;
        let mut profile = json!({
            "docked": view.docked, "byFolder": options.by_folder, "showIgnored": options.show_ignored, "preview": options.preview, "sideBySide": options.side_by_side,
            "ignoreWhitespace": options.ignore_whitespace, "collapseUnchanged": options.collapse_unchanged, "lineNumbers": options.line_numbers, "listWidth": options.list_width,
        });
        if let Some(bounds) = view.bounds {
            let value = |pixels: Pixels| f32::from(pixels).round();
            profile["bounds"] = json!({ "x": value(bounds.origin.x), "y": value(bounds.origin.y), "width": value(bounds.size.width), "height": value(bounds.size.height) });
        }
        self.workspace_storage.lock().unwrap().set(WORKSPACE_KEY, workspace.to_string());
        self.profile_storage.lock().unwrap().set(PROFILE_KEY, profile.to_string());
    }

    fn change_commit_options(&mut self, change: impl FnOnce(&mut ViewOptions), cx: &mut Context<Self>) {
        let before = self.commit.options.clone();
        change(&mut self.commit.options);
        if before.show_ignored != self.commit.options.show_ignored {
            self.refresh_commit(cx);
        }
        self.commit.rebuild_rows();
        self.commit_diff_options_changed();
        self.store_commit_state();
        cx.notify();
    }

    // Status.

    /// The repositories the git extension found; without it the workspace folders, which git resolves itself. Empty in
    /// an untrusted workspace, where no program may run.
    pub(super) fn commit_roots(&self) -> Vec<PathBuf> {
        if !self.workspace_trust.is_trusted() {
            return Vec::new();
        }
        let providers = self.scm.model.providers.iter().filter(|provider| provider.id == "git" && provider.root_uri["scheme"] == "file");
        let mut roots: Vec<PathBuf> = providers.filter_map(|provider| Some(super::host_requests::uri_parts(&provider.root_uri).ok()?.1)).collect();
        if roots.is_empty() {
            roots = self.workspace().map(|workspace| workspace.folders.iter().map(|folder| folder.fs_path().to_path_buf()).collect()).unwrap_or_default();
        }
        roots
    }

    /// git, files or the window's activation say something may have changed.
    pub(super) fn commit_files_changed(&mut self, cx: &mut Context<Self>) {
        self.load_working_copy(true, cx);
        if !self.commit_shown() {
            return;
        }
        self.commit.refresh = Some(cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(REFRESH_DELAY).await;
            let _ = workbench.update(cx, |workbench, cx| workbench.refresh_commit(cx));
        }));
    }

    fn refresh_commit(&mut self, cx: &mut Context<Self>) {
        // The work that runs now asks again when it ends.
        if self.commit.busy.is_some() {
            return;
        }
        let roots = self.commit_roots();
        let (program, log, ignored) = (self.git_program(), self.git.console.clone(), self.commit.options.show_ignored);
        let view = &mut self.commit;
        view.generation += 1;
        view.refresh = None;
        let generation = view.generation;
        let prepare = view.message.value.is_empty() && !view.answered;
        let status = cx.background_executor().spawn(async move {
            let mut seen = HashSet::new();
            let mut answers = Vec::new();
            for folder in roots {
                let Some(repository) = Repository::of_folder(GitRunner::new(program.clone(), folder, log.clone())) else { continue };
                if seen.insert(repository.git.root.clone()) {
                    let status = repository.status(ignored);
                    let message = prepare.then(|| repository.prepared_message()).flatten();
                    answers.push((repository, status, message));
                }
            }
            answers
        });
        cx.spawn(async move |workbench, cx| {
            let answers = status.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.commit.generation == generation && workbench.workspace_trust.is_trusted() {
                    workbench.apply_commit_status(answers, cx);
                }
            });
        })
        .detach();
    }

    fn apply_commit_status(&mut self, answers: Vec<(Repository, Result<Status, crate::git_command::GitError>, Option<String>)>, cx: &mut Context<Self>) {
        let view = &mut self.commit;
        // A refresh can start before a confirmation is shown and finish while it is open.
        view.generation += 1;
        view.answered = true;
        let mut before: HashMap<Arc<Path>, RepositoryState> = std::mem::take(&mut view.repositories).into_iter().map(|repository| (repository.root.clone(), repository)).collect();
        for (repository, status, message) in answers {
            let root: Arc<Path> = repository.git.root.as_path().into();
            let old = before.remove(&root);
            let status = match status {
                Ok(status) => status,
                Err(error) => {
                    view.error = Some(error.message);
                    old.as_ref().map(|old| old.status.clone()).unwrap_or_default()
                }
            };
            if old.as_ref().is_some_and(|old| old.status.head != status.head || old.status.branch != status.branch) {
                // Forgetting a partial selection must never turn it into a whole-file selection.
                let partial: Vec<_> = view.checks.parts.keys().filter(|key| key.root == root).cloned().collect();
                for key in partial {
                    view.checks.set(key, false);
                }
            }
            let mut lists = old.map_or_else(|| view.stored_lists.get(root.to_string_lossy().as_ref()).map(Changelists::from_value).unwrap_or_default(), |old| old.lists);
            lists.follow(&status.changes);
            view.repositories.push(RepositoryState { repository, root, status, lists });
            if let Some(message) = message.filter(|_| view.message.value.is_empty()) {
                view.message.set_value(message);
            }
        }
        let repositories = std::mem::take(&mut view.repositories);
        view.checks.retain(|key| repositories.iter().any(|repository| repository.root == key.root && repository.change(key).is_some()));
        view.repositories = repositories;
        view.rebuild_rows();
        let rows = view.rows.clone();
        let present = |id: &RowId| rows.iter().any(|row| row.id == *id);
        view.selected.retain(&present);
        view.focused = view.focused.take().filter(&present);
        view.anchor = view.anchor.take().filter(&present);
        if view.focused.is_none() {
            view.focused = rows.iter().find(|row| row.kind.is_some()).map(|row| row.id.clone());
            view.selected = view.focused.iter().cloned().collect();
            view.anchor = view.focused.clone();
        }
        self.commit_diff_follows_status(cx);
        cx.notify();
    }

    /// Runs `work` on the background with `label` in the window; one at a time, and never in an untrusted workspace.
    fn run_commit_work<T: Send + 'static>(
        &mut self,
        label: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        work: impl FnOnce() -> T + Send + 'static,
        done: impl FnOnce(&mut Workbench, T, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        self.run_commit_task(label, window, cx, |_, cx| cx.background_executor().spawn(async move { work() }), done);
    }

    fn run_commit_task<T: 'static>(
        &mut self,
        label: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        start: impl FnOnce(&mut Workbench, &mut Context<Workbench>) -> Task<T>,
        done: impl FnOnce(&mut Workbench, T, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        if self.commit.busy.is_some() || !self.workspace_trust.is_trusted() {
            return;
        }
        self.commit.busy = Some(label);
        self.commit.error = None;
        // A status asked for before this work is old when it comes.
        self.commit.generation += 1;
        let answer = start(self, cx);
        self.await_in_window(answer, window, cx, move |workbench, answer, window, cx| {
            workbench.commit.busy = None;
            if workbench.workspace_trust.is_trusted() {
                done(workbench, answer, window, cx);
                workbench.refresh_commit(cx);
            }
            cx.notify();
        });
        cx.notify();
    }

    /// `done` runs in `window`, or in the workbench's own when that one closed meanwhile.
    fn await_in_window<T: 'static>(&self, answer: impl Future<Output = T> + 'static, window: &mut Window, cx: &mut Context<Self>, done: impl FnOnce(&mut Workbench, T, &mut Window, &mut Context<Workbench>) + 'static) {
        let (handle, main) = (window.window_handle(), self.auxiliary_windows.main_window);
        cx.spawn(async move |workbench, cx| {
            let answer = answer.await;
            let open = cx.update(|cx| cx.windows().contains(&handle));
            let Some(target) = (if open { Some(handle) } else { main }) else { return };
            let _ = target.update(cx, |_, window, cx| workbench.update(cx, |workbench, cx| done(workbench, answer, window, cx)));
        })
        .detach();
    }

    pub(super) fn commit_error(&mut self, message: impl Into<String>, cx: &mut Context<Self>) {
        let message = message.into();
        self.aria_alert(&message);
        self.commit.error = Some(message);
        cx.notify();
    }

    /// Asks before `then`; `detail` says what is lost.
    fn confirm_commit_action(&mut self, message: String, detail: String, button: &'static str, window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        let answer = crate::dialog::show_message_box(window, InTests::Refuse, PromptLevel::Warning, &message, Some(&detail), &[button, "Cancel"], None, cx);
        self.await_in_window(answer, window, cx, move |workbench, answer, window, cx| {
            if matches!(answer, Ok((0, _))) {
                then(workbench, window, cx);
            }
        });
    }

    // The tree.

    fn select_row(&mut self, id: RowId, extend: bool, toggle: bool) {
        let view = &mut self.commit;
        view.focused = Some(id.clone());
        if toggle {
            match view.selected.iter().position(|selected| *selected == id) {
                Some(index) => drop(view.selected.remove(index)),
                None => view.selected.push(id.clone()),
            }
            view.anchor = Some(id);
            return;
        }
        let range = extend.then(|| view.anchor.as_ref().and_then(|anchor| view.row(anchor)).zip(view.row(&id))).flatten();
        match range {
            Some((from, to)) => view.selected = view.rows[from.min(to)..=from.max(to)].iter().map(|row| row.id.clone()).collect(),
            None => {
                view.selected = vec![id.clone()];
                view.anchor = Some(id);
            }
        }
    }

    /// listCommands.ts on the tree while it has the focus; false for another list's command.
    pub(super) fn commit_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let view = &self.commit;
        if !view.tree_focus.is_focused(window) {
            return false;
        }
        let rows = view.rows.clone();
        if rows.is_empty() {
            return true;
        }
        let at = view.focused.as_ref().and_then(|id| view.row(id));
        let last = rows.len() - 1;
        let page = (f32::from(view.scroll.0.borrow().base_handle.bounds().size.height) / draw::ROW_HEIGHT).floor().max(1.) as usize;
        let extend = id.starts_with("list.expandSelection");
        let target = match id {
            "list.focusDown" | "list.focusAnyDown" | "list.expandSelectionDown" => at.map_or(0, |row| row + 1),
            "list.focusUp" | "list.focusAnyUp" | "list.expandSelectionUp" => at.map_or(last, |row| row.saturating_sub(1)),
            "list.focusPageDown" => at.map_or(0, |row| row + page),
            "list.focusPageUp" => at.map_or(0, |row| row.saturating_sub(page)),
            "list.focusFirst" | "list.focusAnyFirst" => 0,
            "list.focusLast" | "list.focusAnyLast" => last,
            "list.collapse" | "list.expand" => {
                let Some(row) = at.map(|at| &rows[at]) else { return true };
                let expand = id == "list.expand";
                match row.expanded {
                    Some(expanded) if expanded != expand => {
                        self.toggle_commit_row(row.id.clone(), cx);
                        return true;
                    }
                    Some(_) if expand => at.map_or(0, |at| at + 1),
                    // To the row it is in.
                    _ if !expand => at.and_then(|at| rows[..at].iter().rposition(|above| above.depth < row.depth)).or(at).unwrap_or(0),
                    _ => return true,
                }
            }
            "list.selectAll" => {
                self.commit.selected = rows.iter().map(|row| row.id.clone()).collect();
                cx.notify();
                return true;
            }
            "list.select" => {
                match at.map(|at| &rows[at]) {
                    Some(row) if row.expanded.is_some() => self.toggle_commit_row(row.id.clone(), cx),
                    Some(_) => self.show_selected_diff(window, cx),
                    None => {}
                }
                return true;
            }
            _ => return true,
        };
        let target = target.min(last);
        self.select_row(rows[target].id.clone(), extend, false);
        self.commit.scroll.scroll_to_item(target, ScrollStrategy::Nearest);
        self.preview_focused_file(window, cx);
        cx.notify();
        true
    }

    fn toggle_commit_row(&mut self, id: RowId, cx: &mut Context<Self>) {
        if !self.commit.collapsed.remove(&id) {
            self.commit.collapsed.insert(id);
        }
        self.commit.rebuild_rows();
        cx.notify();
    }

    fn expand_commit_rows(&mut self, expand: bool, cx: &mut Context<Self>) {
        let view = &mut self.commit;
        view.collapsed.clear();
        view.rebuild_rows();
        if !expand {
            view.collapsed = view.rows.iter().filter(|row| row.expanded.is_some()).map(|row| row.id.clone()).collect();
            view.rebuild_rows();
        }
        cx.notify();
    }

    /// All files of `row` checked, or none when they all were.
    fn toggle_row_check(&mut self, id: &RowId, cx: &mut Context<Self>) {
        let view = &mut self.commit;
        let Some(row) = view.row(id) else { return };
        let rows = view.rows.clone();
        let Some(check) = rows[row].check else { return };
        self.check_files(&rows[row], check != Check::On);
        self.commit.rebuild_rows();
        cx.notify();
    }

    fn check_files(&mut self, row: &Row, checked: bool) {
        let view = &mut self.commit;
        let repository = &view.repositories[row.files.0];
        for file in &row.files.1 {
            let change = &repository.status.changes[*file];
            if view.checks.of(repository, change).is_some() {
                view.checks.set(repository.key(change), checked);
            }
        }
    }

    fn toggle_selected_checks(&mut self, cx: &mut Context<Self>) {
        let rows = self.commit.rows.clone();
        let selected: Vec<&Row> = rows.iter().filter(|row| self.commit.selected.contains(&row.id) && row.check.is_some()).collect();
        let checked = selected.iter().any(|row| row.check != Some(Check::On));
        for row in selected {
            self.check_files(row, checked);
        }
        self.commit.rebuild_rows();
        cx.notify();
    }

    /// Commit File: the selection alone is checked, and the message takes the focus.
    fn check_only_selected(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selected: HashSet<FileKey> = self.commit.selected_files().into_iter().collect();
        let view = &mut self.commit;
        for repository in &view.repositories {
            for change in &repository.status.changes {
                let key = repository.key(change);
                let checked = selected.contains(&key);
                // A file taken in part stays so.
                if !checked || view.checks.of(repository, change) == Some(Check::Off) {
                    view.checks.set(key, checked);
                }
            }
        }
        view.rebuild_rows();
        window.focus(&self.commit.message_focus, cx);
        cx.notify();
    }

    /// The tree goes to the file of the main window's active editor.
    fn select_opened_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let group = self.part_active_group(super::editor_groups::MAIN_PART);
        let opened = group.and_then(|group| self.editors.group_active_tab(group)).map(|tab| self.editors.editor_model(tab).document()).filter(|document| document.scheme == "file").map(|document| document.path.clone());
        let Some(opened) = opened else { return };
        let key = self.commit.repositories.iter().find_map(|repository| {
            let path = RepoPath::of(&repository.root, &opened)?;
            repository.status.changes.iter().find(|change| change.path == path).map(|change| repository.key(change))
        });
        let Some(key) = key else {
            let name = opened.file_name().unwrap_or_default().to_string_lossy().into_owned();
            return self.commit_error(format!("{name} has no changes."), cx);
        };
        let id = RowId::File(key);
        if self.commit.row(&id).is_none() {
            self.commit.collapsed.clear();
            self.commit.rebuild_rows();
        }
        let Some(row) = self.commit.row(&id) else { return };
        self.select_row(id, false, false);
        self.commit.scroll.scroll_to_item(row, ScrollStrategy::Center);
        self.preview_focused_file(window, cx);
        cx.notify();
    }

    fn jump_to_selected_source(&mut self, cx: &mut Context<Self>) {
        let files: Vec<PathBuf> = self.commit.selected_files().into_iter().filter(|key| self.commit.change(key).is_some_and(|change| change.kind != Kind::Deleted && !change.submodule)).map(|key| key.path.on_disk(&key.root)).take(20).collect();
        self.in_main_window(cx, move |workbench, window, cx| {
            workbench.leave_panel_group();
            for file in files {
                workbench.open_file(file, true, window, cx);
            }
        });
    }

    // Changelists.

    /// A new changelist, or the name of `list`.
    fn name_changelist(&mut self, list: Option<(usize, usize)>, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, InputKind::InputBox);
        input.placeholder = Some("Changelist Name".to_owned());
        if let Some((repository, list)) = list {
            let name = self.commit.repositories[repository].lists.lists()[list].name.clone();
            input.input_box.set_value(name);
            input.input_box.select_all();
        }
        let name = self.ask_input(input, window, cx);
        let moved = if list.is_none() { self.commit.selected_files() } else { Vec::new() };
        self.await_in_window(name, window, cx, move |workbench, name, _, cx| {
            let Some(name) = name.ok().and_then(Result::ok).and_then(|name| name.as_str().map(str::to_owned)) else { return };
            let done = match list {
                Some((repository, list)) => workbench.commit.repositories.get_mut(repository).is_some_and(|repository| {
                    let comment = repository.lists.lists().get(list).map(|list| list.comment.clone()).unwrap_or_default();
                    repository.lists.edit(list, &name, &comment)
                }),
                None => workbench.create_changelist(&name, &moved),
            };
            if !done {
                workbench.commit_error("A changelist needs a name of its own.", cx);
            }
            workbench.changelists_changed(cx);
        });
    }

    /// The list joins the repository of `files`, else the one of the focused row, and takes the files.
    fn create_changelist(&mut self, name: &str, files: &[FileKey]) -> bool {
        let view = &mut self.commit;
        let focused = view.focused.as_ref().and_then(|id| view.row(id)).map_or(0, |row| view.rows[row].files.0);
        let index = files.first().and_then(|key| view.repositories.iter().position(|repository| repository.root == key.root)).unwrap_or(focused);
        let Some(repository) = view.repositories.get_mut(index) else { return false };
        let Some(list) = repository.lists.create(name, "") else { return false };
        repository.lists.move_files(files.iter().filter(|key| key.tracked && key.root == repository.root).map(|key| &key.path), list);
        true
    }

    fn edit_changelists(&mut self, edit: impl FnOnce(&mut Changelists, usize), cx: &mut Context<Self>) {
        let Some((repository, list)) = self.commit.selected_list() else { return };
        edit(&mut self.commit.repositories[repository].lists, list);
        self.changelists_changed(cx);
    }

    fn changelists_changed(&mut self, cx: &mut Context<Self>) {
        self.commit.rebuild_rows();
        self.store_commit_state();
        cx.notify();
    }

    fn move_selected_to_list(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files: Vec<FileKey> = self.commit.selected_files().into_iter().filter(|key| key.tracked).collect();
        let Some(repository) = files.first().and_then(|key| self.commit.repository(key)) else { return };
        let names: Vec<String> = repository.lists.lists().iter().map(|list| list.name.clone()).collect();
        let root = repository.root.clone();
        let mut entries: Vec<Entry> = names.iter().enumerate().map(|(index, name)| Entry::Item(Item { handle: index as i64, label: name.clone(), glyph: Some(Glyph::Icon("list-tree")), ..Item::default() })).collect();
        entries.push(Entry::Item(Item { handle: names.len() as i64, label: "New Changelist...".to_owned(), always_show: true, glyph: Some(Glyph::Icon("add")), ..Item::default() }));
        let mut input = QuickInput::new(0, InputKind::QuickPick);
        input.placeholder = Some("Move to Changelist".to_owned());
        input.set_items(entries);
        let picked = self.choose(input, window, cx);
        self.await_in_window(picked, window, cx, move |workbench, picked, window, cx| {
            let Some(list) = picked.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
            if list as usize == names.len() {
                return workbench.name_changelist(None, window, cx);
            }
            let Some(repository) = workbench.commit.repositories.iter_mut().find(|repository| repository.root == root) else { return };
            repository.lists.move_files(files.iter().filter(|key| key.root == root).map(|key| &key.path), list as usize);
            workbench.changelists_changed(cx);
        });
    }

    // What changes files.

    /// The changes of `files` by repository.
    fn changes_by_repository(&self, files: &[FileKey], keep: impl Fn(&Change) -> bool) -> Vec<(Repository, Vec<Change>)> {
        let of = |repository: &RepositoryState| files.iter().filter(|key| key.root == repository.root).filter_map(|key| repository.change(key)).filter(|change| keep(change)).cloned().collect::<Vec<_>>();
        self.commit.repositories.iter().map(|repository| (repository.repository.clone(), of(repository))).filter(|(_, changes)| !changes.is_empty()).collect()
    }

    /// Saves the open dirty models of `files`, then runs `then`; says so and stops when one cannot be saved.
    fn save_commit_files(&mut self, files: &[FileKey], window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        if !self.workspace_trust.is_trusted() || self.commit.busy.is_some() {
            return;
        }
        let dirty: Vec<PathBuf> = files.iter().map(|key| key.path.on_disk(&key.root)).filter(|path| self.editors.model("file", path).is_some_and(|model| model.is_dirty())).collect();
        if dirty.is_empty() {
            return then(self, window, cx);
        }
        self.commit.generation += 1;
        self.commit.busy = Some("Saving Files...");
        let generation = self.commit.generation;
        let saves: Vec<_> = dirty.into_iter().map(|path| (path.clone(), self.save_model("file".into(), path, SaveReason::Explicit, cx))).collect();
        let executor = cx.background_executor().clone();
        let saved = async move {
            let mut written = Vec::new();
            for (path, saved) in saves {
                if !saved.await.unwrap_or(false) {
                    return Err(path);
                }
                written.push(path);
            }
            executor.spawn(async move {
                written.into_iter().map(|path| match crate::git_commit::DiskVersion::read(&path) {
                    Some(version) => Ok((path, version)),
                    None => Err(path),
                }).collect::<Result<HashMap<_, _>, _>>()
            }).await
        };
        self.await_in_window(saved, window, cx, move |workbench, saved, window, cx| {
            workbench.commit.busy = None;
            if !workbench.workspace_trust.is_trusted() || workbench.commit.generation != generation {
                return;
            }
            let versions = match saved {
                Ok(versions) => versions,
                Err(path) => return workbench.commit_error(format!("{} could not be saved.", path.display()), cx),
            };
            if versions.keys().any(|path| workbench.editors.model("file", path).is_some_and(|model| model.is_dirty())) {
                return workbench.commit_error("A file changed while it was being saved. Review the changes and try again.", cx);
            }
            for repository in &mut workbench.commit.repositories {
                for change in &mut repository.status.changes {
                    if let Some(version) = versions.get(&change.path.on_disk(&repository.root)) {
                        change.disk = Some(version.clone());
                    }
                }
            }
            then(workbench, window, cx);
        });
        cx.notify();
    }

    fn roll_back_selected(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files: Vec<FileKey> = self.commit.selected_files().into_iter().filter(|key| key.tracked).collect();
        if files.is_empty() || self.commit.busy.is_some() {
            return;
        }
        let what = match &files[..] {
            [file] => format!("the changes of {}", one_line(&file.path.name())),
            files => format!("the changes of {} files", files.len()),
        };
        if files.iter().any(|key| self.editors.model("file", &key.path.on_disk(&key.root)).is_some_and(|model| model.is_dirty())) {
            return self.commit_error("Save or revert your unsaved edits before rolling back the file on disk.", cx);
        }
        let unkept = files.iter().filter(|key| self.commit.change(key).is_some_and(|change| !change.submodule && matches!(change.kind, Kind::Modified | Kind::Renamed | Kind::Conflict)) && self.rollback_limits(&key.path.on_disk(&key.root)).is_none()).count();
        let detail = match unkept {
            0 => "The discarded content stays in Local History.".to_owned(),
            count => format!("Local History does not keep {count} of them: their changes will be lost."),
        };
        let generation = self.commit.generation;
        self.confirm_commit_action(format!("Roll back {what}?"), detail, "Roll Back", window, cx, move |workbench, window, cx| {
            if generation != workbench.commit.generation || !workbench.workspace_trust.is_trusted() {
                return workbench.commit_error("The file list changed. Review the changes before rolling back.", cx);
            }
            if files.iter().any(|key| workbench.editors.model("file", &key.path.on_disk(&key.root)).is_some_and(|model| model.is_dirty())) {
                return workbench.commit_error("A file has unsaved edits. Review them before rolling back.", cx);
            }
            let unavailable = files.iter().filter(|key| workbench.commit.change(key).is_some_and(|change| !change.submodule && matches!(change.kind, Kind::Modified | Kind::Renamed | Kind::Conflict)) && workbench.rollback_limits(&key.path.on_disk(&key.root)).is_none()).count();
            if unavailable > unkept {
                return workbench.commit_error("Local History can no longer keep these files. Review the changes and try again.", cx);
            }
            workbench.roll_back(files, window, cx);
        });
    }

    /// Local History's limits for `file`, `None` when it would not keep it.
    fn rollback_limits(&self, file: &Path) -> Option<crate::local_history::Limits> {
        let size = std::fs::symlink_metadata(file).ok().filter(|metadata| metadata.is_file())?.len();
        // Never merged with the last entry: that could be another rollback's only copy.
        crate::local_history::tracked(&self.settings.lock().unwrap(), file, size).filter(|limits| limits.max_entries > 0).map(|limits| crate::local_history::Limits { merge_window: -1., ..limits })
    }

    fn roll_back(&mut self, files: Vec<FileKey>, window: &mut Window, cx: &mut Context<Self>) {
        let work = self.changes_by_repository(&files, |change| change.kind.tracked());
        let mut kept = Vec::new();
        for (repository, changes) in &work {
            for change in changes.iter().filter(|change| !change.submodule && matches!(change.kind, Kind::Modified | Kind::Renamed | Kind::Conflict)) {
                let file = change.path.on_disk(&repository.git.root);
                if let Some(limits) = self.rollback_limits(&file) {
                    // The history of the name the file has after it.
                    let resource = change.original.as_ref().unwrap_or(&change.path).on_disk(&repository.git.root);
                    kept.push((uri_string("file", &resource), file, limits));
                }
            }
        }
        let history = self.history_home();
        let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.as_millis() as i64);
        self.run_commit_work(
            "Rolling Back...",
            window,
            cx,
            move || {
                for (resource, file, limits) in &kept {
                    crate::local_history::add_entry(&history, resource, file, Some(ROLLBACK_SOURCE), None, timestamp, limits).map_err(|error| format!("Nothing was rolled back: {} cannot go to Local History: {error}", file.display()))?;
                }
                for (repository, changes) in &work {
                    repository.roll_back(changes).map_err(|error| error.message)?;
                }
                Ok(())
            },
            |workbench, result: Result<(), String>, _, cx| {
                workbench.local_history_changed(cx);
                if let Err(message) = result {
                    workbench.commit_error(message, cx);
                }
            },
        );
    }

    fn delete_selected_files(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() || self.commit.busy.is_some() {
            return;
        }
        let keys = self.commit.selected_files();
        let work = self.changes_by_repository(&keys, |change| !change.submodule && change.kind != Kind::Deleted);
        let files: Vec<_> = work.iter().flat_map(|(repository, changes)| changes.iter().map(|change| change.path.on_disk(&repository.git.root))).collect();
        let message = match &files[..] {
            [] => return,
            [file] => format!("Delete {}?", one_line(&file.file_name().unwrap_or_default().to_string_lossy())),
            files => format!("Delete {} files?", files.len()),
        };
        let use_trash = self.commit.use_trash;
        let (detail, button) = if use_trash { ("You can restore them from the Trash.", "Move to Trash") } else { ("This permanently deletes the files.", "Delete") };
        self.confirm_commit_action(message, detail.to_owned(), button, window, cx, move |workbench, window, cx| {
            if files.iter().any(|file| workbench.editors.model("file", file).is_some_and(|model| model.is_dirty())) {
                return workbench.commit_error("Review unsaved edits before deleting these files.", cx);
            }
            workbench.run_commit_work(
                "Deleting...",
                window,
                cx,
                move || {
                    for (repository, changes) in &work {
                        repository.check_deletion(changes).map_err(|error| error.message)?;
                    }
                    files.iter().try_for_each(|file| {
                        let path = file.to_str().ok_or("Cannot delete a file with an invalid UTF-8 name.")?;
                        files::delete(&mut files::disk::Disk, &files::Resource::file(path), false, use_trash).map_err(|error| error.message)
                    })
                },
                |workbench, result, _, cx| {
                    if let Err(message) = result {
                        workbench.commit_error(message, cx);
                    }
                },
            );
        });
    }

    fn mark_selected_resolved(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files: Vec<FileKey> = self.commit.selected_files().into_iter().filter(|key| self.commit.change(key).is_some_and(|change| change.kind == Kind::Conflict)).collect();
        if files.is_empty() {
            return;
        }
        let all = files.clone();
        self.save_commit_files(&all, window, cx, move |workbench, window, cx| {
            let work = workbench.changes_by_repository(&files, |change| change.kind == Kind::Conflict);
            workbench.run_commit_work(
                "Resolving...",
                window,
                cx,
                move || {
                    for (repository, changes) in &work {
                        repository.mark_resolved(&changes.iter().map(|change| change.path.clone()).collect::<Vec<_>>()).map_err(|error| error.message)?;
                    }
                    Ok::<(), String>(())
                },
                |workbench, result, _, cx| {
                    if let Err(message) = result {
                        workbench.commit_error(message, cx);
                    }
                },
            );
        });
    }

    /// Resolve with Agent of one conflicted file, which opens in the main window. A file no agent may see says why here.
    fn resolve_selected_with_agent(&mut self, cx: &mut Context<Self>) {
        let [key] = &self.commit.selected_files()[..] else { return };
        let path = key.path.on_disk(&key.root);
        if let Some(reason) = self.merge_refusal(&path) {
            return self.commit_error(reason, cx);
        }
        self.in_main_window(cx, move |workbench, window, cx| workbench.resolve_file_with_agent(path, window, cx));
    }

    /// Stash Silently: the checked files, without a question.
    fn stash_checked(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files = self.commit.checked_files();
        if files.is_empty() {
            return self.commit_error("Check the files to stash.", cx);
        }
        if files.iter().any(|key| self.commit.checks.parts.contains_key(key)) {
            return self.commit_error("Stash takes whole files. Check or uncheck each partial file first.", cx);
        }
        let name = match self.commit.message.value.trim().lines().next() {
            Some(subject) => subject.to_owned(),
            None => self.commit.repositories.first().map_or_else(String::new, |repository| repository.lists.lists()[repository.lists.active()].name.clone()),
        };
        let all = files.clone();
        self.save_commit_files(&all, window, cx, move |workbench, window, cx| {
            let work = workbench.changes_by_repository(&files, |_| true);
            let count = files.len();
            workbench.run_commit_work(
                "Stashing...",
                window,
                cx,
                move || work.iter().try_for_each(|(repository, changes)| repository.stash(changes, &name)),
                move |workbench, result, _, cx| match result {
                    Ok(()) => {
                        let files = if count == 1 { "1 file".to_owned() } else { format!("{count} files") };
                        workbench.notify(Notification::new(Severity::Info, format!("Stashed {files}. Run git stash pop --index to restore the staging selection.")));
                    }
                    Err(error) => workbench.commit_error(error.message, cx),
                },
            );
        });
    }

    /// Add to .gitignore of the repository's root.
    fn ignore_selected(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut chosen: HashMap<Arc<Path>, Vec<(RepoPath, bool)>> = HashMap::new();
        match &self.commit.selected[..] {
            [RowId::Folder(root, Group::Unversioned, folder)] => chosen.entry(root.clone()).or_default().push((RepoPath::new(folder.as_str()), true)),
            _ => {
                for key in self.commit.selected_files().into_iter().filter(|key| self.commit.change(key).is_some_and(|change| change.kind == Kind::Unversioned)) {
                    chosen.entry(key.root.clone()).or_default().push((key.path, false));
                }
            }
        }
        if chosen.is_empty() {
            return;
        }
        if chosen.keys().any(|root| self.editors.model("file", &root.join(".gitignore")).is_some_and(|model| model.is_dirty())) {
            return self.commit_error("Save .gitignore first.", cx);
        }
        let work: Vec<(Repository, Vec<(RepoPath, bool)>)> = self.commit.repositories.iter().filter_map(|repository| Some((repository.repository.clone(), chosen.remove(&repository.root)?))).collect();
        self.run_commit_work(
            "Ignoring...",
            window,
            cx,
            move || work.iter().try_for_each(|(repository, paths)| repository.ignore(paths)),
            |workbench, result, _, cx| {
                if let Err(error) = result {
                    workbench.commit_error(error.message, cx);
                }
            },
        );
    }

    /// Show History: the file's commits, and the chosen one's change of it in the main window.
    fn show_selected_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(key) = self.commit.selected_files().into_iter().find(|key| key.tracked) else { return };
        let Some(change) = self.commit.change(&key).cloned() else { return };
        let Some(repository) = self.commit.repository(&key).map(|repository| repository.repository.clone()) else { return };
        let path = change.original.unwrap_or(change.path);
        let name = one_line(&path.name()).into_owned();
        self.run_commit_work(
            "Reading History...",
            window,
            cx,
            move || repository.file_history(&path, 200),
            move |workbench, history, window, cx| {
                let commits = match history {
                    Ok(commits) if commits.is_empty() => return workbench.commit_error(format!("{name} has no commits."), cx),
                    Ok(commits) => commits,
                    Err(error) => return workbench.commit_error(error.message, cx),
                };
                let picked = workbench.choose_commit(&commits, format!("Commits of {name}"), window, cx);
                let root = key.root.clone();
                workbench.await_in_window(picked, window, cx, move |workbench, picked, _, cx| {
                    let Some(index) = picked.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()).map(|index| index as usize) else { return };
                    let Some(commit) = commits.get(index) else { return };
                    let file = |commit: &CommitSummary| commit.path.as_ref().map_or_else(|| key.path.on_disk(&root), |path| path.on_disk(&root));
                    let short = &commit.hash[..8.min(commit.hash.len())];
                    let label = format!("{name} ({short})");
                    let modified = super::pull_requests_view::git_uri(&file(commit), &commit.hash);
                    let original = commits.get(index + 1).map(|before| super::pull_requests_view::git_uri(&file(before), &before.hash));
                    workbench.in_main_window(cx, move |workbench, window, cx| {
                        workbench.leave_panel_group();
                        let outcome = match original {
                            Some(original) => workbench.execute_command("_workbench.diff", vec![original, modified, json!(label)], window, cx),
                            None => workbench.execute_command("vscode.open", vec![modified], window, cx),
                        };
                        drop(outcome);
                    });
                });
            },
        );
    }

    fn choose_commit(&mut self, commits: &[CommitSummary], placeholder: String, window: &mut Window, cx: &mut Context<Self>) -> futures::channel::oneshot::Receiver<Result<Value, Value>> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.as_millis() as i64);
        let item = |(index, commit): (usize, &CommitSummary)| {
            Entry::Item(Item { handle: index as i64, label: commit.subject.clone(), description: Some(format!("{} {}, {}", &commit.hash[..8.min(commit.hash.len())], commit.author, crate::timeline::from_now_ago(commit.time * 1000, now))), glyph: Some(Glyph::Icon("git-commit")), ..Item::default() })
        };
        let mut input = QuickInput::new(0, InputKind::QuickPick);
        input.placeholder = Some(placeholder);
        input.set_items(commits.iter().enumerate().map(item).collect());
        self.choose(input, window, cx)
    }

    // The message and the commit.

    pub(super) fn edit_commit_message(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        edit(&mut self.commit.message);
        cx.notify();
    }

    fn set_commit_message(&mut self, message: String) {
        self.commit.message.set_value(message);
        self.commit.message.select_all();
    }

    /// The checkbox before Amend: on, the message is the last commit's.
    fn toggle_amend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.commit.busy.is_some() {
            return;
        }
        match std::mem::take(&mut self.commit.amend) {
            Amend::Off => self.amend_last_commit(window, cx),
            Amend::Last { before, .. } => self.set_commit_message(before),
            Amend::Fixup(..) => {}
        }
        cx.notify();
    }

    /// The repository an amend is of: the one of the checked files, else the first.
    fn amended_repository(&self) -> Option<&RepositoryState> {
        self.commit.checked_files().first().and_then(|key| self.commit.repository(key)).or(self.commit.repositories.first())
    }

    fn amend_last_commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((repository, target)) = self.amended_repository().and_then(|repository| Some((repository.repository.clone(), AmendTarget::of(repository)?))) else {
            return self.commit_error("There is no commit to amend.", cx);
        };
        let head = target.head.clone();
        let before = self.commit.message.value.clone();
        self.run_commit_work(
            "Reading the Last Commit...",
            window,
            cx,
            move || repository.message_of(&head),
            move |workbench, message, _, cx| match message {
                Ok(message) => {
                    if workbench.commit.message.value != before || workbench.amended_repository().and_then(AmendTarget::of).as_ref() != Some(&target) {
                        return workbench.commit_error("The selection or message changed. Choose Amend again.", cx);
                    }
                    workbench.commit.amend = Amend::Last { before, target };
                    workbench.set_commit_message(message);
                }
                Err(error) => workbench.commit_error(error.message, cx),
            },
        );
    }

    /// The chevron after "last commit": a commit not pushed yet to make a fixup of.
    fn pick_amended_commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((repository, target)) = self.amended_repository().and_then(|repository| Some((repository.repository.clone(), AmendTarget::of(repository)?))) else { return };
        self.run_commit_work(
            "Reading Commits...",
            window,
            cx,
            move || repository.outgoing(None),
            move |workbench, outgoing, window, cx| {
                let commits: Vec<CommitSummary> = match outgoing {
                    Ok(outgoing) if outgoing.head == target.head => outgoing.commits.into_iter().map(|commit| commit.summary).collect(),
                    Ok(_) => return workbench.commit_error("HEAD changed. Choose Amend again.", cx),
                    Err(error) => return workbench.commit_error(error.message, cx),
                };
                if commits.is_empty() {
                    return workbench.commit_error("All commits are pushed.", cx);
                }
                let picked = workbench.choose_commit(&commits, "Select the Commit to Amend: the Last One, or a Fixup of Another".to_owned(), window, cx);
                workbench.await_in_window(picked, window, cx, move |workbench, picked, window, cx| {
                    let Some(index) = picked.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
                    if workbench.amended_repository().and_then(AmendTarget::of).as_ref() != Some(&target) || workbench.commit.busy.is_some() || !workbench.workspace_trust.is_trusted() {
                        return workbench.commit_error("The repository changed. Choose Amend again.", cx);
                    }
                    if let Amend::Last { before, .. } = std::mem::take(&mut workbench.commit.amend) {
                        workbench.set_commit_message(before);
                    }
                    match index {
                        0 => workbench.amend_last_commit(window, cx),
                        index => workbench.commit.amend = commits.into_iter().nth(index as usize).map_or(Amend::Off, |commit| Amend::Fixup(commit, target)),
                    }
                    cx.notify();
                });
            },
        );
    }

    fn pick_commit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let messages = self.commit.messages.clone();
        if messages.is_empty() {
            return self.commit_error("There are no messages yet.", cx);
        }
        let item = |(index, message): (usize, &String)| Entry::Item(Item { handle: index as i64, label: message.lines().next().unwrap_or_default().to_owned(), ..Item::default() });
        let mut input = QuickInput::new(0, InputKind::QuickPick);
        input.placeholder = Some("Commit Message History".to_owned());
        input.set_items(messages.iter().enumerate().map(item).collect());
        let picked = self.choose(input, window, cx);
        self.await_in_window(picked, window, cx, move |workbench, picked, window, cx| {
            let Some(index) = picked.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
            if let Some(message) = messages.into_iter().nth(index as usize) {
                workbench.set_commit_message(message);
                window.focus(&workbench.commit.message_focus.clone(), cx);
                cx.notify();
            }
        });
    }

    fn ask_commit_author(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, InputKind::InputBox);
        input.placeholder = Some("Name <mail>, or nothing for your own".to_owned());
        input.input_box.set_value(self.commit.author.clone().unwrap_or_default());
        let author = self.ask_input(input, window, cx);
        self.await_in_window(author, window, cx, |workbench, author, _, cx| {
            let Some(author) = author.ok().and_then(Result::ok).and_then(|author| author.as_str().map(|author| author.trim().to_owned())) else { return };
            let valid = author.is_empty() || author.split_once('<').is_some_and(|(name, mail)| !name.trim().is_empty() && mail.ends_with('>') && mail.len() > 1);
            match valid {
                true => workbench.commit.author = Some(author).filter(|author| !author.is_empty()),
                false => workbench.commit_error("The author must be Name <mail>.", cx),
            }
            cx.notify();
        });
    }

    /// Whether Commit can run: something checked, or a message to amend.
    fn can_commit(&self) -> bool {
        let view = &self.commit;
        view.busy.is_none() && (matches!(view.amend, Amend::Last { .. }) || view.repositories.iter().any(|repository| repository.status.changes.iter().any(|change| !matches!(view.checks.of(repository, change), None | Some(Check::Off)))))
    }

    /// Git writes the message of a fixup itself.
    fn can_generate_message(&self) -> bool {
        self.can_commit() && !matches!(self.commit.amend, Amend::Fixup(..))
    }

    fn generate_commit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.commit_shown() {
            // The files to describe are chosen there.
            return self.open_commit(window, cx);
        }
        if self.message_agent.is_writing(MessagePlace::Commit) || self.can_generate_message() {
            self.commit.error = None;
            self.generate_message(MessagePlace::Commit, window, cx);
        }
    }

    /// Saves the checked files as Commit does, then reads the diff of what it would commit.
    pub(super) fn read_commit_diff(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Reading {
        let (sender, reading) = futures::channel::oneshot::channel();
        self.sync_commit_parts();
        let files = self.commit.checked_files();
        self.save_commit_files(&files, window, cx, move |workbench, window, cx| {
            workbench.sync_commit_parts();
            let scope = workbench.commit.message_scope();
            let requests = workbench.commit_requests(&scope.files);
            let amend = matches!(scope.amend, Amend::Last { .. });
            let read = move || {
                let sources = requests.iter().map(|(repository, request)| Ok(Source::prepared(&repository.git, repository.prepare(request)?))).collect::<Result<Vec<_>, crate::git_command::GitError>>()?;
                Material::read(&sources, amend)
            };
            workbench.run_commit_work("Reading Changes...", window, cx, read, move |_, material, _, _| {
                drop(sender.send(material.map(|material| (Scope::Commit(scope), material)).map_err(|error| error.message)));
            });
        });
        reading
    }

    /// Saves the checked files, then makes one commit per repository of exactly what is checked.
    fn commit_checked(&mut self, push: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.commit.busy.is_some() {
            return;
        }
        let files = self.commit.checked_files();
        if files.is_empty() && !matches!(self.commit.amend, Amend::Last { .. }) {
            return self.commit_error("Check the files to commit.", cx);
        }
        if self.commit.message.value.trim().is_empty() && !matches!(self.commit.amend, Amend::Fixup(..)) {
            window.focus(&self.commit.message_focus, cx);
            return self.commit_error("Enter a commit message.", cx);
        }
        self.sync_commit_parts();
        let view = &self.commit;
        let generation = view.generation;
        let parts = view.checks.parts.clone();
        let message = view.message.value.clone();
        let amend = view.amend.clone();
        let author = view.author.clone();
        let options = (view.sign_off, view.skip_hooks);
        let separate: Vec<_> = files.iter().filter(|key| !parts.contains_key(*key) && view.change(key).is_some_and(Change::separate_index)).map(|key| one_line(&key.path.label()).into_owned()).collect();
        let submit = move |workbench: &mut Workbench, window: &mut Window, cx: &mut Context<Workbench>| {
            if generation != workbench.commit.generation || !workbench.workspace_trust.is_trusted() {
                return workbench.commit_error("Changes were refreshed. Review the selection and retry.", cx);
            }
            let all = files.clone();
            workbench.save_commit_files(&all, window, cx, move |workbench, window, cx| {
                workbench.sync_commit_parts();
                let current = &workbench.commit;
                if current.checked_files() != files || current.checks.parts != parts || current.amend != amend || current.message.value != message
                    || current.author != author || (current.sign_off, current.skip_hooks) != options
                {
                    return workbench.commit_error("The selection or message changed. Review them before committing.", cx);
                }
                workbench.commit_files(files, push, window, cx);
            });
        };
        if separate.is_empty() {
            return submit(self, window, cx);
        }
        let detail = format!("The following files have separate staged changes. Committing the working files replaces their staged versions.\n\n{}", separate.join("\n"));
        self.confirm_commit_action("Replace staged changes?".to_owned(), detail, "Commit Working Files", window, cx, submit);
    }

    /// One commit per repository of `files`, as the window has them now.
    fn commit_requests(&self, files: &[FileKey]) -> Vec<(Repository, CommitRequest)> {
        let view = &self.commit;
        let amended = view.amend.target().map(|target| target.root.clone());
        let amends = matches!(view.amend, Amend::Last { .. });
        let mut requests = Vec::new();
        for repository in &view.repositories {
            let checked: Vec<CheckedFile> = files.iter().filter(|key| key.root == repository.root).filter_map(|key| Some(CheckedFile { change: repository.change(key)?.clone(), part: view.checks.parts.get(key).cloned() })).collect();
            let is_amended = amended.as_ref() == Some(&repository.root);
            if checked.is_empty() && !(amends && is_amended) {
                continue;
            }
            let request = CommitRequest {
                head: repository.status.head.clone(),
                branch: repository.status.branch.clone(),
                operation: repository.status.operation,
                files: checked,
                message: view.message.value.clone(),
                amend: amends && is_amended,
                fixup: match &view.amend {
                    Amend::Fixup(commit, _) if is_amended => Some(commit.hash.clone()),
                    _ => None,
                },
                sign_off: view.sign_off,
                skip_hooks: view.skip_hooks,
                author: view.author.clone(),
            };
            requests.push((repository.repository.clone(), request));
        }
        requests
    }

    fn commit_files(&mut self, files: Vec<FileKey>, push: bool, window: &mut Window, cx: &mut Context<Self>) {
        // A status can have come during the saves: a commit without one of the checked files is not the one asked for.
        if let Some(gone) = files.iter().find(|key| self.commit.change(key).is_none()) {
            let name = gone.path.label().into_owned();
            return self.commit_error(format!("{name} has no changes now. Check the files and commit again."), cx);
        }
        let view = &self.commit;
        let amended = view.amend.target().map(|target| target.root.clone());
        if let Some(target) = view.amend.target() {
            if self.amended_repository().and_then(AmendTarget::of).as_ref() != Some(target) || files.iter().any(|key| key.root != target.root) {
                return self.commit_error("The repository, branch or last commit changed. Review the changes and choose Amend again.", cx);
            }
            if target.branch.as_deref().is_some_and(|branch| self.git_branch_protected(&target.root, branch)) {
                return self.commit_error("Amend is disabled for this protected branch.", cx);
            }
        }
        let requests = self.commit_requests(&files);
        let count = files.len();
        let submitted = view.message.value.clone();
        let amend = view.amend.clone();
        let author = view.author.clone();
        self.run_commit_task(
            "Committing...",
            window,
            cx,
            |_, cx| {
                cx.spawn(async move |workbench, cx| {
                    let (mut committed, mut note) = (Vec::new(), None);
                    for (repository, request) in requests {
                        let root = repository.git.root.clone();
                        let made = workbench.update(cx, |workbench, cx| workbench.commit_checked_tree(Surface::Commit, repository, move |repository| repository.prepare(&request), cx));
                        let made = match made {
                            Ok(made) => made.await,
                            Err(_) => Err(Stop::Cancelled),
                        };
                        match made {
                            Ok((commit, unchecked)) => {
                                note = unchecked.or(note);
                                committed.push((root, commit));
                            }
                            Err(stop) => return (committed, note, Some((root, stop))),
                        }
                    }
                    (committed, note, None)
                })
            },
            move |workbench, (committed, note, failed), window, cx| {
                let warnings = committed.iter().filter_map(|(_, commit)| commit.warning.clone());
                for warning in warnings {
                    workbench.notify_warning(warning);
                }
                // A second commit (including a retry in another repository) must not pick up the leftover hunks.
                for key in files.iter().filter(|key| committed.iter().any(|(root, _)| **root == *key.root)) {
                    workbench.commit.checks.set(key.clone(), false);
                }
                if let Some((root, stop)) = failed {
                    if amended.is_some_and(|amended| committed.iter().any(|(root, _)| **root == *amended)) {
                        workbench.commit.amend = Amend::Off;
                    }
                    let name = root.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    if let Some(note) = note {
                        workbench.notify_warning(note);
                    }
                    return match stop {
                        Stop::Cancelled if committed.is_empty() => {}
                        Stop::Cancelled => workbench.commit_error(format!("{name} was not committed."), cx),
                        Stop::Failed(error) if committed.is_empty() => workbench.commit_error(error.message, cx),
                        Stop::Failed(error) => workbench.commit_error(format!("{name} was not committed: {}", error.message), cx),
                    };
                }
                let unchanged = workbench.commit.message.value == submitted && workbench.commit.amend == amend;
                let message = match &amend {
                    Amend::Fixup(commit, _) => format!("fixup! {}", commit.subject),
                    _ => submitted,
                };
                if unchanged {
                    match &amend {
                        Amend::Off => workbench.commit.message.set_value(String::new()),
                        Amend::Last { before, .. } => workbench.commit.message.set_value(before.clone()),
                        Amend::Fixup(..) => {}
                    }
                }
                let subject = message.trim().lines().next().unwrap_or_default().to_owned();
                if !message.trim().is_empty() {
                    let messages = &mut workbench.commit.messages;
                    messages.retain(|kept| *kept != message);
                    messages.insert(0, message);
                    messages.truncate(MESSAGES_KEPT);
                }
                if workbench.commit.amend == amend {
                    workbench.commit.amend = Amend::Off;
                }
                if workbench.commit.author == author {
                    workbench.commit.author = None;
                }
                workbench.commit.answered = false;
                workbench.forget_message(MessagePlace::Commit);
                let what = if count == 1 { "1 file".to_owned() } else { format!("{count} files") };
                workbench.notify_sent(format!("Committed {what}: {subject}"), note);
                workbench.store_commit_state();
                if push {
                    workbench.open_push(cx);
                }
                if unchanged && workbench.commit.window.is_some() {
                    workbench.close_commit_window(window, cx);
                }
            },
        );
    }

    // Keys.

    /// Whether the keyboard focus is in the view.
    pub(super) fn commit_focused(&self, bar: Option<&str>, window: &Window) -> bool {
        bar.is_some_and(|bar| draw::BARS.contains(&bar)) || self.commit.message_focus.is_focused(window) || self.commit.tree_focus.is_focused(window)
    }

    pub(super) fn commit_context(&self, window: &Window, context: &mut crate::contextkey::KeyContext) {
        if !self.islands_design() {
            return;
        }
        let view = &self.commit;
        let in_window = self.commit_window() == Some(window.window_handle());
        let in_push = view.push_window.is_some_and(|push| AnyWindowHandle::from(push) == window.window_handle());
        let (message, tree) = (view.message_focus.is_focused(window), view.tree_focus.is_focused(window));
        let mut set = |key: &str, value: bool| {
            if value {
                context.insert(key.into(), json!(true));
            }
        };
        set("commitFocus", in_window || message || tree);
        set("commitWindowFocus", in_window || in_push);
        set("commitTreeFocus", tree);
        set("commitDiffFocus", in_window && self.editor_focus.is_focused(window));
        set("inputFocus", message);
        set("inputBoxFocus", message);
        set("listFocus", tree);
        // The keys of Left and Right in a tree.
        if let Some(row) = view.focused.as_ref().filter(|_| tree).and_then(|id| view.row(id)).map(|row| &view.rows[row]) {
            set("treeElementCanCollapse", row.expanded == Some(true));
            set("treeElementCanExpand", row.expanded == Some(false));
            set("treeElementHasChild", row.expanded.is_some());
            set("treeElementHasParent", row.depth > 0);
        }
        if self.side_bar_view == SideBarView::Commit {
            set("sideBarFocus", message || tree);
            context.insert("activeViewlet".into(), json!(COMMIT_CONTAINER));
        }
    }
}
