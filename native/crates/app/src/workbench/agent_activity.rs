//! Agent Activity: one editor tab with every coding agent that works or worked on this project on this machine. It
//! reads the logs Claude Code and Codex keep and the chats of the Agents panel. A background thread follows the logs
//! while the tab shows, or all the time where turn checkpoints are on; nothing of them is stored, sent or logged.
use super::{
    Workbench,
    agent_chat::{ChatRow, log_directories, resume_command},
    agent_checkpoints::TurnRef,
    agent_runtime::Provider,
    git_actions::MenuItem,
    list_scroll::ListId,
};
use crate::{
    commands::Outcome,
    editor::TextDocument,
    quick_input::{Entry as PickEntry, Item as PickItem, Kind, QuickInput},
};
use gpui::{App, Context, FocusHandle, Pixels, Point, Window, prelude::*};
use std::{
    cell::Cell,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};

mod log;
mod model;
mod scan;
#[cfg(test)]
mod tests;
mod view;

use model::{Board, Prices};
pub(super) use view::agent_color;
use scan::Scanner;

pub(crate) const SCHEME: &str = "islecode-agent-activity";
const PATH: &str = "Agent Activity";
pub(super) const TITLE: &str = "Agent Activity";
pub(super) const SHOW: &str = "islecode.agents.activity";
const REFRESH: &str = "islecode.agents.activity.refresh";
pub(crate) const COMMANDS: &[(&str, &str)] = &[(SHOW, "Show Agent Activity"), (REFRESH, "Refresh Agent Activity")];
const PRICES: &str = "rscode.agentActivity.prices";
const EVERY: Duration = Duration::from_secs(2);

/// A row that takes the focus, by what it shows: the order changes with every report.
#[derive(Clone, Debug, PartialEq, Eq)]
enum RowId {
    /// A chat of the Agents panel without a provider log.
    Chat(String),
    Now(String),
    Session(String),
}

/// What a row's actions work on.
#[derive(Clone)]
struct Target {
    provider: Provider,
    title: Option<String>,
    chat: Option<String>,
    /// The provider's session id and the folder it started in.
    session: Option<(String, PathBuf)>,
    /// The worktree, unless it is open in this window.
    folder: Option<PathBuf>,
    /// The folder the files' paths are shown from.
    tree: Option<PathBuf>,
    files: Vec<Arc<Path>>,
}

pub(super) struct AgentActivity {
    focus: FocusHandle,
    focused: Option<RowId>,
    week: bool,
    board: Option<Board>,
    prices: Prices,
    /// The scanner between two times the tab shows; a running one is with its task.
    scanner: Option<Scanner>,
    watching: bool,
    restart: bool,
    /// The width the tab last had, which decides the columns.
    width: Cell<f32>,
    #[cfg(test)]
    directories: Option<(PathBuf, PathBuf)>,
}

impl AgentActivity {
    pub(super) fn new(cx: &mut App) -> Self {
        AgentActivity {
            focus: cx.focus_handle().tab_stop(true),
            focused: None,
            week: false,
            board: None,
            prices: Prices::default(),
            scanner: None,
            watching: false,
            restart: false,
            width: Cell::new(0.),
            #[cfg(test)]
            directories: None,
        }
    }

    fn directories(&self) -> Option<(PathBuf, PathBuf)> {
        #[cfg(test)]
        return self.directories.clone();
        #[cfg(not(test))]
        log_directories()
    }
}

impl Workbench {
    pub(super) fn register_agent_activity(&mut self) {
        self.commands.register(SHOW, |workbench, _, window, cx| {
            workbench.open_agent_activity(window, cx);
            Outcome::done()
        });
        self.commands.register(REFRESH, |workbench, _, window, cx| {
            workbench.agent_activity.restart = true;
            workbench.open_agent_activity(window, cx);
            Outcome::done()
        });
    }

    /// The button in the Agents panel's title.
    pub(super) fn agent_activity_action(&self, cx: &mut Context<Self>) -> gpui::Div {
        const BAR: &str = "agents-title-actions";
        let button = self.git_button(BAR, "agents-activity", "pulse", "Show Agent Activity", (true, false), cx, |workbench, window, cx| workbench.open_agent_activity(window, cx));
        self.action_bar(BAR, false, gpui::div(), cx).child(button)
    }

    fn open_agent_activity(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let path = PathBuf::from(PATH);
        self.leave_locked_group(SCHEME, &path);
        if let Some(index) = self.editors.editors.iter().position(|editor| editor.document().is(SCHEME, &path)) {
            self.editors.activate(index);
        } else {
            let document = TextDocument::from_text(SCHEME, &path, "", "utf8".into(), None, &self.languages, &self.settings.lock().unwrap());
            self.editors.open(document, false);
        }
        self.editors_changed(cx);
        window.focus(&self.agent_activity.focus.clone(), cx);
        self.watch_agent_activity(cx);
        self.refresh_agent_checkpoints(cx);
        cx.notify();
    }

    pub(super) fn agent_activity_active(&self) -> bool {
        self.editors.active_tab().is_some_and(|editor| editor.document().scheme == SCHEME)
    }

    fn agent_activity_visible(&self) -> bool {
        self.agent_activity_active() || self.editors.other_groups.iter().any(|group| group.active_index().is_some_and(|index| group.editors[index].document().scheme == SCHEME))
    }

    /// Whether the keys belong to the view. A tab that was switched to has the editor's focus.
    pub(super) fn agent_activity_focused(&self, window: &Window) -> bool {
        self.agent_activity.focus.is_focused(window) || (self.editor_focus.is_focused(window) && self.agent_activity_active())
    }

    /// Why no provider log is read, if so.
    fn agent_activity_blocked(&self) -> Option<&'static str> {
        if self.workspace_folders().is_empty() {
            Some("Open a folder to see the agents that work on it.")
        } else if !self.workspace_trust.is_trusted() {
            Some("Trust this folder to see the agents that work on it.")
        } else if !self.provider_history_enabled() {
            Some("Provider History Sync is off for this project, so only chats of the Agents panel show.")
        } else {
            None
        }
    }

    /// Follows the logs until the tab is hidden or the project's access to them ends. With checkpoints on they are
    /// followed without the tab too.
    pub(crate) fn watch_agent_activity(&mut self, cx: &mut Context<Self>) {
        if self.agent_activity.watching || !(self.agent_activity_visible() || self.records_agent_turns()) {
            return;
        }
        if self.agent_activity_blocked().is_some() {
            (self.agent_activity.board, self.agent_activity.scanner) = (None, None);
            return;
        }
        let folders = self.workspace_folders();
        let kept = self.agent_activity.scanner.take().filter(|scanner| scanner.folders() == folders);
        let made = || self.agent_activity.directories().map(|(codex, claude)| Scanner::new(codex, claude, folders, self.git_program()));
        let Some(mut scanner) = kept.or_else(made) else { return };
        self.agent_activity.watching = true;
        self.prepare_scanner(&mut scanner);
        cx.spawn(async move |workbench, cx| {
            loop {
                let read = cx.background_spawn(async move {
                    let report = scanner.refresh(SystemTime::now());
                    let recorded = scanner.record_turns(&report);
                    (scanner, Board::new(report), recorded)
                });
                let (back, board, (recorded, problems)) = read.await;
                let more = board.report.more;
                let next = workbench.update(cx, |workbench, cx| {
                    for problem in problems {
                        workbench.notify_warning(problem);
                    }
                    if recorded {
                        workbench.refresh_agent_checkpoints(cx);
                    }
                    workbench.agent_activity_read(back, board, cx)
                });
                match next {
                    Ok(Some(next)) => scanner = next,
                    _ => return,
                }
                if !more {
                    cx.background_executor().timer(EVERY).await;
                }
            }
        })
        .detach();
    }

    #[cfg(test)]
    pub(super) fn follow_agent_logs_in(&mut self, codex: PathBuf, claude: PathBuf) {
        self.agent_activity.directories = Some((codex, claude));
    }

    fn prepare_scanner(&self, scanner: &mut Scanner) {
        if self.agent_activity_visible() && !scanner.full {
            scanner.full = true;
            scanner.restart();
        }
        scanner.watcher = self.checkpoint_watcher(scanner.watcher.take());
    }

    /// Takes a report and gives the scanner back for the next one, or keeps it while nobody looks.
    fn agent_activity_read(&mut self, mut scanner: Scanner, board: Board, cx: &mut Context<Self>) -> Option<Scanner> {
        let same_folders = scanner.folders() == self.workspace_folders();
        if self.agent_activity_blocked().is_some() || !same_folders {
            self.agent_activity.watching = false;
            self.agent_activity.board = None;
            self.watch_agent_activity(cx);
            self.notify_editor_view(cx);
            return None;
        }
        let prices = Prices::read(&self.setting(PRICES));
        let activity = &mut self.agent_activity;
        activity.prices = prices;
        // Elapsed times move on while something runs, else once a minute.
        let changed = activity.board.as_ref().is_none_or(|old| {
            !Arc::ptr_eq(&old.report.entries, &board.report.entries) || old.report.more != board.report.more || old.report.trees != board.report.trees || old.report.now / 60 != board.report.now / 60
        });
        activity.board = Some(board);
        if changed {
            self.notify_editor_view(cx);
        }
        if !self.agent_activity_visible() && !self.records_agent_turns() {
            scanner.watcher = None;
            self.agent_activity.watching = false;
            self.agent_activity.scanner = Some(scanner);
            return None;
        }
        if std::mem::take(&mut self.agent_activity.restart) {
            scanner.restart();
        }
        self.prepare_scanner(&mut scanner);
        Some(scanner)
    }

    fn activity_target(&self, row: &RowId) -> Option<Target> {
        let chats = self.activity_chats();
        let id = match row {
            RowId::Chat(key) => {
                let chat = chats.into_iter().find(|chat| chat.key == *key)?;
                return Some(Target { provider: chat.provider, title: None, chat: Some(chat.key), session: None, folder: chat.folder, tree: None, files: Vec::new() });
            }
            RowId::Now(id) | RowId::Session(id) => id,
        };
        let report = &self.agent_activity.board.as_ref()?.report;
        let entry = report.entries.iter().find(|entry| entry.log.id == *id)?;
        Some(Target {
            provider: entry.log.provider,
            title: entry.log.title.clone(),
            chat: chats.into_iter().find(|chat| shows(chat, entry)).map(|chat| chat.key),
            session: Some((id.clone(), entry.log.start.clone())),
            folder: entry.place.and_then(|place| report.trees.get(place)).filter(|tree| !tree.open).map(|tree| tree.path.clone()),
            tree: entry.place.and_then(|place| report.trees.get(place)).map(|tree| if entry.log.place.starts_with(&tree.path) { tree.path.clone() } else { tree.real.clone() }),
            files: model::files(&entry.log.days).into_iter().collect(),
        })
    }

    fn can_open_activity(&self, target: &Target) -> bool {
        target.chat.is_some() || target.session.as_ref().is_some_and(|(_, start)| self.can_open_provider_chat(start))
    }

    fn open_activity(&mut self, row: &RowId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.activity_target(row) else { return };
        match (target.chat, target.session) {
            (Some(key), _) => self.open_chat(&key, window, cx),
            (None, Some((id, start))) => self.open_provider_chat(target.provider, &id, &start, target.title, window, cx),
            _ => {}
        }
    }

    fn copy_activity_command(&mut self, row: &RowId, cx: &mut Context<Self>) {
        let Some(target) = self.activity_target(row) else { return };
        let Some((id, start)) = target.session else { return };
        let here = self.workspace_folders().contains(&start);
        if let Some(command) = resume_command(target.provider, &id).and_then(|command| model::resume_text(&command, &start, here)) {
            cx.write_to_clipboard(gpui::ClipboardItem::new_string(command));
            self.aria_status("Copied the resume command");
        }
    }

    fn open_activity_folder(&mut self, row: &RowId, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(folder) = self.activity_target(row).and_then(|target| target.folder) {
            self.open_git_worktree(&folder, window, cx);
        }
    }

    /// The files the session changed through its tools, as a pick that opens one.
    fn pick_activity_file(&mut self, row: &RowId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.activity_target(row).filter(|target| !target.files.is_empty()) else { return };
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some("Changed Files".into());
        input.placeholder = Some("Select a file to open".into());
        input.match_on_description = true;
        let entry = |(index, path): (usize, &Arc<Path>)| {
            let folder = target.tree.as_ref().and_then(|root| path.strip_prefix(root).ok()).unwrap_or(path).parent();
            PickEntry::Item(PickItem {
                handle: index as i64,
                label: path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
                description: folder.map(|folder| folder.display().to_string()).filter(|folder| !folder.is_empty()),
                file_icon: Some(path.to_path_buf()),
                ..Default::default()
            })
        };
        input.set_items(target.files.iter().enumerate().map(entry).collect());
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(index) = picked.await.ok().and_then(Result::ok).and_then(|value| value.as_u64()) else { return };
            let Some(path) = target.files.get(index as usize).cloned() else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.open_file(path.to_path_buf(), false, window, cx));
        })
        .detach();
    }

    /// The last recorded turn of the row's session.
    fn activity_checkpoint(&self, row: &RowId) -> Option<TurnRef> {
        let (RowId::Chat(id) | RowId::Now(id) | RowId::Session(id)) = row;
        self.session_checkpoint(id).cloned()
    }

    fn show_activity_turn(&mut self, row: &RowId, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(turn) = self.activity_checkpoint(row) {
            self.show_turn_changes(turn, window, cx);
        }
    }

    fn restore_activity_turn(&mut self, row: &RowId, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(turn) = self.activity_checkpoint(row) {
            self.restore_turn(turn, window, cx);
        }
    }

    fn show_activity_menu(&mut self, row: RowId, position: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.activity_target(&row) else { return };
        let item = |title: &str, enabled: bool, run: fn(&mut Workbench, &RowId, &mut Window, &mut Context<Workbench>)| {
            let row = row.clone();
            Some(MenuItem::new(title, move |workbench, window, cx| run(workbench, &row, window, cx)).enabled(enabled))
        };
        let items = vec![
            item("Open in Agents", self.can_open_activity(&target), |workbench, row, window, cx| workbench.open_activity(row, window, cx)),
            item("Copy Resume Command", target.session.is_some(), |workbench, row, _, cx| workbench.copy_activity_command(row, cx)),
            None,
            item("Open Worktree in New Window", target.folder.is_some(), |workbench, row, window, cx| workbench.open_activity_folder(row, window, cx)),
            item("Show Changed Files...", !target.files.is_empty(), |workbench, row, window, cx| workbench.pick_activity_file(row, window, cx)),
            None,
            item("Show Changes of This Turn", self.activity_checkpoint(&row).is_some(), |workbench, row, window, cx| workbench.show_activity_turn(row, window, cx)),
            item("Restore...", self.activity_checkpoint(&row).is_some(), |workbench, row, window, cx| workbench.restore_activity_turn(row, window, cx)),
        ];
        self.show_git_menu(items, gpui::Bounds::new(position, Default::default()), window, cx);
    }

    /// The list commands on the view's rows; Enter opens the focused session.
    pub(super) fn agent_activity_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.agent_activity_focused(window) {
            return false;
        }
        let items = self.activity_items();
        let rows: Vec<(f32, f32, RowId)> = view::placed(&items).filter_map(|(top, item)| Some((top, item.height(), self.activity_row(item)?))).collect();
        let focus = self.agent_activity.focused.as_ref().and_then(|focused| rows.iter().position(|(.., row)| row == focused));
        if let Some(next) = super::git_log_view::list_target(id, focus, rows.len(), 10) {
            let (top, height, row) = rows[next].clone();
            self.agent_activity.focused = Some(row);
            self.reveal_activity(if next == 0 { 0. } else { top }, top + height, cx);
        } else if id == "list.select" {
            if let Some(index) = focus {
                let (top, height, row) = rows[index].clone();
                if self.activity_target(&row).is_some_and(|target| self.can_open_activity(&target)) {
                    self.open_activity(&row, window, cx);
                } else {
                    let handle = self.scrollable_handle(view::PAGE);
                    let position = handle.bounds().origin + gpui::point(gpui::px(48.), handle.offset().y + gpui::px(top + height));
                    self.show_activity_menu(row, position, window, cx);
                }
            }
        } else if id == "list.clear" {
            self.agent_activity.focused = None;
        }
        self.notify_editor_view(cx);
        true
    }

    fn reveal_activity(&mut self, top: f32, bottom: f32, cx: &mut Context<Self>) {
        let handle = self.scrollable_handle(view::PAGE);
        let (scrolled, height) = (-f32::from(handle.offset().y), f32::from(handle.bounds().size.height));
        let target = if top < scrolled { top } else if bottom > scrolled + height { bottom - height } else { return };
        self.set_list_scroll(ListId::Page(view::PAGE), gpui::point(0., target), cx);
    }

    pub(super) fn agent_activity_context(&self, window: &Window, context: &mut crate::contextkey::KeyContext) {
        if self.agent_activity_focused(window) {
            context.insert("listFocus".into(), serde_json::json!(true));
            for key in ["editorTextFocus", "textInputFocus"] {
                context.insert(key.into(), serde_json::json!(false));
            }
        }
    }
}

/// Whether the chat is the session of the log.
fn shows(chat: &ChatRow, entry: &model::Entry) -> bool {
    chat.provider == entry.log.provider && chat.remote.as_deref() == Some(entry.log.id.as_str())
}
