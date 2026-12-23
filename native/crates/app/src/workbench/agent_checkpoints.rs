//! Turn Checkpoints: the working tree before and after each turn of a coding agent, to see what the turn changed and to
//! take it back. Worktree tasks of the Agents panel record their own turns, `watch.rs` those of agents outside of it.
use super::{
    Workbench,
    agent_chat::PANEL,
    auto_save::SaveReason,
    text_files::SaveOptions,
};
use crate::{
    commands::Outcome,
    editor::uri_value,
    host_sync::FileJob,
    notifications::{Action, Notification, Run, Severity},
    quick_input::{Entry as PickEntry, Item, Kind, QuickInput},
};
use files::{
    Resource,
    operations::{FileEdit, FileEditOptions, new_undo_group},
};
use futures::channel::oneshot;
use gpui::{AsyncWindowContext, Context, WeakEntity, Window, prelude::*};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
};

mod restore;
mod store;
#[cfg(test)]
mod tests;
mod text;
mod watch;

use restore::{Plan, State, Step, Target, editable, step, text_edits};
pub(super) use store::secret;
use store::{Keep, Reason, Skipped, Snapshot, Store, Turn, Who, changed, nonce, now};
pub(super) use text::turn_text;
pub(super) use watch::{Seen, Watcher};

pub(crate) const SCHEME: &str = "islecode-checkpoint";
const SHOW: &str = "islecode.agents.checkpoints";
const UNDO: &str = "islecode.agents.undoTurn";
pub(crate) const COMMANDS: &[(&str, &str)] = &[(SHOW, "Show Turn Checkpoints..."), (UNDO, "Undo Last Turn...")];
pub(super) const SETTINGS: &str = "rscode.agentCheckpoints";
const ENABLED: &str = "rscode.agentCheckpoints.enabled";
/// The files one diff shows.
const SHOWN: usize = 200;
const NO_REPOSITORY: &str = "Turn checkpoints need a Git repository, and this folder has none. Nothing was changed.";

/// A recorded turn, by the working tree it is of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TurnRef {
    root: PathBuf,
    id: String,
}

impl TurnRef {
    pub fn id(&self) -> &str {
        &self.id
    }
}

#[derive(Default)]
pub(super) struct AgentCheckpoints {
    busy: bool,
    /// The last recorded turn of each session, for Agent Activity.
    latest: HashMap<String, TurnRef>,
}

/// Records one turn of a worktree task, on the task's own thread.
pub(super) struct Recorder {
    program: String,
    folder: PathBuf,
    who: Who,
    keep: Keep,
    open: Option<(Store, Turn)>,
    failed: bool,
}

/// What a task's recorder needs from the workbench.
pub(super) struct RecorderSeed {
    program: String,
    session: String,
    agent: &'static str,
    title: String,
    keep: Keep,
}

impl RecorderSeed {
    pub fn recorder(self, folder: &Path) -> Recorder {
        let who = Who { turn: format!("{}@{}", self.session, now()), session: self.session, agent: self.agent.to_owned(), title: self.title, restore: false };
        Recorder { program: self.program, folder: folder.to_owned(), who, keep: self.keep, open: None, failed: false }
    }
}

impl Recorder {
    /// Before the agent's next write; only the turn's first one costs anything.
    pub fn before_write(&mut self) -> Result<(), String> {
        if self.open.is_some() || self.failed {
            return Ok(());
        }
        self.failed = true;
        let store = Store::open(&self.program, &self.folder)?.ok_or(NO_REPOSITORY)?;
        let turn = store.begin(self.who.clone(), store.snapshot()?)?;
        self.open = Some((store, turn));
        Ok(())
    }

    /// After the turn, however it ended. None where it changed nothing.
    pub fn finish(self) -> Result<Option<TurnRef>, String> {
        let Some((store, turn)) = self.open else { return Ok(None) };
        let turn = store.end(turn, store.snapshot()?, false, self.keep)?;
        Ok(turn.map(|turn| TurnRef { root: store.root, id: turn.who.turn }))
    }
}

/// One file of a diff: each side's path with its content, None for a side without the file.
struct DiffFile {
    old: Option<(PathBuf, String, Option<String>)>,
    new: Option<(PathBuf, String, Option<String>)>,
}

/// A turn in a list with the working tree it belongs to, None once that is gone.
struct Listed {
    turn: Turn,
    root: Option<PathBuf>,
}

fn time_text(time: i64) -> String {
    use chrono::TimeZone;
    let Some(time) = chrono::Local.timestamp_millis_opt(time).earliest() else { return String::new() };
    let today = time.date_naive() == chrono::Local::now().date_naive();
    time.format(if today { "%H:%M" } else { "%a %d %b, %H:%M" }).to_string()
}

fn files_text(count: usize) -> String {
    format!("{count} file{}", if count == 1 { "" } else { "s" })
}

/// `big.bin (over 5 MB), .env (may hold a secret) and 3 more`.
fn skipped_text(turn: &Turn) -> Option<String> {
    let mut all: Vec<&Skipped> = turn.before.skipped.iter().chain(turn.after.iter().flat_map(|after| &after.skipped)).collect();
    all.sort_by(|a, b| a.path.cmp(&b.path));
    all.dedup_by(|a, b| a.path == b.path);
    // A nested repository keeps its own history, so it is not worth a warning each time.
    all.retain(|skipped| skipped.reason != Reason::Repository);
    if all.is_empty() {
        return None;
    }
    let mut text = all.iter().take(3).map(|skipped| format!("{} ({})", skipped.path, skipped.reason.label())).collect::<Vec<_>>().join(", ");
    if all.len() > 3 {
        text.push_str(&format!(" and {} more", all.len() - 3));
    }
    Some(text)
}

fn open(program: &str, root: &Path) -> Result<Store, String> {
    Store::open(program, root)?.ok_or_else(|| NO_REPOSITORY.into())
}

fn find(program: &str, turn: &TurnRef) -> Result<(Store, Turn), String> {
    let store = open(program, &turn.root)?;
    let found = store.turns()?.into_iter().find(|known| known.who.turn == turn.id).ok_or("This checkpoint is gone: only the newest are kept.")?;
    Ok((store, found))
}

/// The turns of the repositories of `folders`, the newest first; an error only where no folder has one.
fn list(program: &str, folders: &[PathBuf]) -> Result<Vec<Listed>, String> {
    let mut stores: Vec<Store> = Vec::new();
    let mut problem = None;
    for folder in folders {
        match Store::open(program, folder) {
            Ok(Some(store)) if !stores.iter().any(|known| known.same_repository(&store)) => stores.push(store),
            Ok(_) => {}
            Err(error) => problem = Some(error),
        }
    }
    if stores.is_empty() {
        return Err(problem.unwrap_or_else(|| NO_REPOSITORY.into()));
    }
    let mut listed = Vec::new();
    for store in stores {
        let mut roots: HashMap<String, Option<PathBuf>> = HashMap::new();
        for turn in store.turns()? {
            let root = roots.entry(turn.tree.clone()).or_insert_with(|| store.root_of(&turn.tree)).clone();
            listed.push(Listed { turn, root });
        }
    }
    listed.sort_by_key(|listed| std::cmp::Reverse(listed.turn.start));
    Ok(listed)
}

/// What the turn changed, both sides read.
fn turn_diff(program: &str, turn: &TurnRef, root: &Path) -> Result<(Turn, Vec<DiffFile>, usize), String> {
    let (store, turn) = find(program, turn)?;
    let after = match &turn.after {
        Some(after) => after.clone(),
        None => store.snapshot()?,
    };
    let changes = changed(store.changes(&turn.before.tree, &after.tree, true)?, &[&turn.before, &after]);
    let count = changes.len();
    let shown = &changes[..count.min(SHOWN)];
    let old_path = |change: &store::Change| change.from.clone().unwrap_or_else(|| change.path.clone());
    let paths: Vec<String> = shown.iter().map(old_path).collect();
    let entries: Vec<(&store::Entry, &str)> = shown.iter().zip(&paths).flat_map(|(change, old)| [change.before.as_ref().map(|entry| (entry, old.as_str())), change.after.as_ref().map(|entry| (entry, change.path.as_str()))]).flatten().collect();
    let contents = if entries.is_empty() { HashMap::new() } else { store.contents(&entries, false)? };
    let side = |entry: &Option<store::Entry>, path: &str| {
        entry.as_ref().map(|entry| {
            let content = contents.get(&(entry.id.clone(), path.to_owned())).and_then(|bytes| readable(bytes));
            (root.join(path), entry.id.clone(), content)
        })
    };
    let files = shown.iter().zip(&paths).map(|(change, old)| DiffFile { old: side(&change.before, old), new: side(&change.after, &change.path) }).collect();
    Ok((turn, files, count))
}

/// The text of a file for a diff, None for a binary one.
fn readable(bytes: &[u8]) -> Option<String> {
    (!bytes.contains(&0)).then(|| String::from_utf8_lossy(bytes).into_owned())
}

fn preview(plan: &Plan, chosen: &[Target]) -> Vec<DiffFile> {
    let version = nonce();
    let side = |target: &Target, bytes: &Option<Vec<u8>>, name: &str| bytes.as_ref().map(|bytes| (plan.root.join(&target.path), format!("{name}-{version}"), readable(bytes)));
    chosen.iter().take(SHOWN).map(|target| DiffFile { old: side(target, &target.old, "now"), new: side(target, &target.new, "restored") }).collect()
}

/// The present state recorded, once it is still the one the person saw.
fn protect(program: &str, plan: &Plan, chosen: &[Target], title: &str) -> Result<(Store, Turn), String> {
    let store = open(program, &plan.root)?;
    let present = store.snapshot()?;
    let moved = store.changes(&plan.now.tree, &present.tree, false)?;
    let left_out = |path: &str| present.skipped.iter().any(|skipped| skipped.path == path);
    if let Some(target) = chosen.iter().find(|target| left_out(&target.path) || moved.iter().any(|change| change.path == target.path)) {
        return Err(format!("{} changed while you looked at the preview. Nothing was restored. Start again to see its present state.", target.path));
    }
    let who = Who { turn: format!("restore@{}", nonce()), session: String::new(), agent: String::new(), title: format!("Restore: {title}"), restore: true };
    let turn = store.begin(who, present)?;
    Ok((store, turn))
}

type Weak = WeakEntity<Workbench>;

fn gone<E>(_: E) -> String {
    "The project was closed.".into()
}

impl Workbench {
    pub(super) fn register_agent_checkpoints(&mut self) {
        self.commands.register(SHOW, |workbench, _, window, cx| {
            workbench.pick_agent_checkpoint(window, cx);
            Outcome::done()
        });
        self.commands.register(UNDO, |workbench, _, window, cx| {
            workbench.undo_last_agent_turn(window, cx);
            Outcome::done()
        });
    }

    fn checkpoint_keep(&self) -> Keep {
        let number = |key: &str, default: u64| self.setting(&format!("{SETTINGS}.{key}")).as_u64().unwrap_or(default);
        Keep { days: number("maxDays", 7) as i64, count: number("maxCount", 50) as usize }
    }

    pub(super) fn checkpoint_seed(&self, session: &str, agent: &'static str, title: String) -> RecorderSeed {
        RecorderSeed { program: self.git_program(), session: session.to_owned(), agent, title, keep: self.checkpoint_keep() }
    }

    /// Whether turns of agents outside of the Agents panel are recorded.
    pub(super) fn records_agent_turns(&self) -> bool {
        self.setting(ENABLED) == json!(true)
    }

    /// The watcher that goes on with `known`'s open turns, none while the setting is off.
    pub(super) fn checkpoint_watcher(&self, known: Option<Watcher>) -> Option<Watcher> {
        self.records_agent_turns().then(|| Watcher::with_settings(known, self.git_program(), self.checkpoint_keep()))
    }

    /// `root` as the project names it. Git gives it without links, and the editors know their files by the project's path.
    fn shown_root(&self, root: &Path) -> PathBuf {
        let shown = |folder: PathBuf| {
            let inner = folder.canonicalize().ok()?.strip_prefix(root).ok()?.to_owned();
            folder.ends_with(&inner).then(|| folder.ancestors().nth(inner.iter().count()).map(Path::to_owned))?
        };
        self.workspace_folders().into_iter().find_map(shown).unwrap_or_else(|| root.to_owned())
    }

    /// Why there is nothing to list or restore, if so.
    fn checkpoints_blocked(&self) -> Option<&'static str> {
        if self.workspace_folders().is_empty() {
            Some("Open a folder to use turn checkpoints.")
        } else if !self.workspace_trust.is_trusted() {
            Some("Trust this folder to use turn checkpoints.")
        } else {
            None
        }
    }

    /// Reads which sessions have a checkpoint, for the rows of Agent Activity.
    pub(super) fn refresh_agent_checkpoints(&mut self, cx: &mut Context<Self>) {
        if self.checkpoints_blocked().is_some() {
            return self.agent_checkpoints.latest.clear();
        }
        let (program, folders) = (self.git_program(), self.workspace_folders());
        let listed = cx.background_spawn(async move { list(&program, &folders).unwrap_or_default() });
        cx.spawn(async move |workbench, cx| {
            let listed = listed.await;
            let _ = workbench.update(cx, |workbench, cx| {
                let mut latest = HashMap::new();
                for Listed { turn, root } in listed {
                    if let Some(root) = root.filter(|_| turn.after.is_some() && !turn.who.restore) {
                        latest.entry(turn.who.session).or_insert(TurnRef { root, id: turn.who.turn });
                    }
                }
                if workbench.agent_checkpoints.latest != latest {
                    workbench.agent_checkpoints.latest = latest;
                    workbench.notify_editor_view(cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn session_checkpoint(&self, session: &str) -> Option<&TurnRef> {
        self.agent_checkpoints.latest.get(session)
    }

    pub(super) fn any_session_checkpoint(&self) -> bool {
        !self.agent_checkpoints.latest.is_empty()
    }

    fn pick_agent_checkpoint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(reason) = self.checkpoints_blocked() {
            self.notify_warning(reason);
            return cx.notify();
        }
        let (program, folders, keep) = (self.git_program(), self.workspace_folders(), self.checkpoint_keep());
        let listed = cx.background_spawn(async move {
            // The limits hold for a repository without new turns too.
            for folder in &folders {
                if let Ok(Some(store)) = Store::open(&program, folder) {
                    store.prune(keep)?;
                }
            }
            list(&program, &folders)
        });
        cx.spawn_in(window, async move |workbench, cx| {
            let listed = listed.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                match listed {
                    Err(error) => workbench.notify_warning(error),
                    Ok(listed) if listed.is_empty() => workbench.explain_agent_checkpoints(window, cx),
                    Ok(listed) => workbench.show_agent_checkpoints(listed, window, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn explain_agent_checkpoints(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = match self.records_agent_turns() {
            true => "No turn checkpoints yet. The next turn of an agent that changes a file makes one.",
            false => "No turn checkpoints yet. Worktree tasks of the Agents panel make them. For Claude Code and Codex in a terminal, turn them on in Settings.",
        };
        let reply = self.prompt_notification(Severity::Info, message, &["Open Settings"]);
        cx.spawn_in(window, async move |workbench, cx| {
            if reply.await.ok().and_then(Result::ok).is_some_and(|choice| choice == 0) {
                let _ = workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.action.openSettings", vec![json!(ENABLED)], window, cx)));
            }
        })
        .detach();
    }

    /// The turn's name for the person. A private chat's question is in memory only, so its checkpoint does not have it.
    fn checkpoint_title(&self, turn: &Turn) -> String {
        self.agent_turn_question(&turn.who.session, &turn.who.turn).unwrap_or_else(|| turn.who.title.clone())
    }

    fn show_agent_checkpoints(&mut self, listed: Vec<Listed>, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some("Turn Checkpoints".into());
        input.placeholder = Some("Select a turn to see its changes or to restore files".into());
        (input.match_on_description, input.match_on_detail) = (true, true);
        let mains: Vec<PathBuf> = self.workspace_folders();
        let entry = |(index, Listed { turn, root }): (usize, &Listed)| {
            let mut facts = vec![time_text(turn.start)];
            facts.extend((!turn.who.agent.is_empty()).then(|| turn.who.agent.clone()));
            facts.push(if turn.after.is_some() { files_text(turn.files) } else { "Not Finished".into() });
            let place = match root {
                None => Some("Its worktree is gone".to_owned()),
                Some(root) if mains.iter().any(|folder| folder.starts_with(self.shown_root(root))) => None,
                Some(root) => root.file_name().map(|name| {
                    let name = name.to_string_lossy();
                    // A task's folder is named by its key, which the Agents panel shortens too.
                    let key = name.len() == 32 && name.bytes().all(|byte| byte.is_ascii_hexdigit());
                    format!("Worktree {}", if key { &name[..8] } else { &name })
                }),
            };
            let overlap = turn.overlaps.then(|| "Another agent worked here at the same time".to_owned());
            let notes: Vec<String> = [place, overlap].into_iter().flatten().collect();
            PickEntry::Item(Item {
                handle: index as i64,
                label: self.checkpoint_title(turn),
                description: Some(facts.join(" · ")),
                detail: (!notes.is_empty()).then(|| notes.join(" · ")),
                icon: Some(if turn.who.restore { "discard" } else { "history" }.into()),
                ..Default::default()
            })
        };
        input.set_items(listed.iter().enumerate().map(entry).collect());
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(Listed { turn, root: Some(root) }) = picked.await.ok().and_then(Result::ok).and_then(|index| listed.into_iter().nth(index.as_u64()? as usize)) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.pick_checkpoint_action(turn, root, window, cx));
        })
        .detach();
    }

    fn pick_checkpoint_action(&mut self, turn: Turn, root: PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some(self.checkpoint_title(&turn));
        input.placeholder = Some("Select an action".into());
        let actions = [("diff", "Show Changes of This Turn", files_text(turn.files)), ("discard", "Restore...", "Choose the files that go back to before this turn".into()), ("trash", "Remove Checkpoint", "The files stay as they are".into())];
        let actions = actions.into_iter().enumerate().map(|(index, (icon, label, description))| PickEntry::Item(Item { handle: index as i64, label: label.into(), description: Some(description), icon: Some(icon.into()), ..Default::default() }));
        input.set_items(actions.collect());
        let picked = self.choose(input, window, cx);
        let program = self.git_program();
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(action) = picked.await.ok().and_then(Result::ok).and_then(|index| index.as_u64()) else { return };
            let reference = TurnRef { root, id: turn.who.turn.clone() };
            if action == 2 {
                let removed = cx.background_spawn(async move { open(&program, &reference.root)?.remove(&turn) }).await;
                let _ = workbench.update(cx, |workbench, cx| {
                    if let Err(error) = removed {
                        workbench.notify_warning(error);
                    }
                    workbench.refresh_agent_checkpoints(cx);
                    cx.notify();
                });
                return;
            }
            let _ = workbench.update_in(cx, |workbench, window, cx| match action {
                0 => workbench.show_turn_changes(reference, window, cx),
                _ => workbench.restore_turn(reference, window, cx),
            });
        })
        .detach();
    }

    /// The multi diff editor on what the turn changed.
    pub(super) fn show_turn_changes(&mut self, turn: TurnRef, window: &mut Window, cx: &mut Context<Self>) {
        let program = self.git_program();
        let (source, root) = (turn.id.clone(), self.shown_root(&turn.root));
        let read = cx.background_spawn(async move { turn_diff(&program, &turn, &root) });
        cx.spawn_in(window, async move |workbench, cx| {
            let read = read.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                match read {
                    Ok((turn, files, count)) => {
                        if count > SHOWN {
                            workbench.notify_warning(format!("The turn changed {count} files. The first {SHOWN} are shown."));
                        }
                        if let Some(skipped) = skipped_text(&turn) {
                            workbench.notify(Notification::new(Severity::Info, format!("Not in the checkpoint: {skipped}.")));
                        }
                        workbench.show_checkpoint_diff(format!("Turn: {}", workbench.checkpoint_title(&turn)), &source, files, window, cx);
                    }
                    Err(error) => workbench.notify_warning(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The models are made here, so the diff needs no file system provider. A binary side has none and shows as binary.
    fn show_checkpoint_diff(&mut self, title: String, source: &str, files: Vec<DiffFile>, window: &mut Window, cx: &mut Context<Self>) {
        let mut side = |side: Option<(PathBuf, String, Option<String>)>| {
            let Some((path, version, content)) = side else { return Value::Null };
            let uri = json!({ "scheme": SCHEME, "path": uri_value("file", &path)["path"], "query": version });
            if let Some(content) = content {
                let _ = self.try_open_document(&uri, &Value::Null, &Value::String(content), false, cx);
            }
            uri
        };
        let resources: Vec<Value> = files.into_iter().map(|file| json!({ "originalUri": side(file.old), "modifiedUri": side(file.new) })).collect();
        let options = json!({ "multiDiffSourceUri": { "scheme": SCHEME, "path": format!("/{source}") }, "title": title, "resources": resources });
        let outcome = self.execute_command("_workbench.openMultiDiffEditor", vec![options], window, cx);
        super::quick_access::show_failure("_workbench.openMultiDiffEditor".to_owned(), outcome, window, cx);
    }

    fn undo_last_agent_turn(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(reason) = self.checkpoints_blocked() {
            self.notify_warning(reason);
            return cx.notify();
        }
        // In front of a worktree task "the last turn" is that task's.
        let session = self.active_agent_task().filter(|_| self.panel_view_visible(PANEL));
        let (program, folders) = (self.git_program(), self.workspace_folders());
        let found = cx.background_spawn(async move {
            let mut listed = list(&program, &folders)?;
            listed.retain(|listed| listed.turn.after.is_some() && !listed.turn.who.restore && listed.root.is_some());
            let session = session.filter(|session| listed.iter().any(|listed| listed.turn.who.session == *session));
            let done = match session {
                Some(_) => "Every recorded turn of this task is taken back already. Show Turn Checkpoints lists the turns of other agents.",
                None => "Every recorded turn is taken back already.",
            };
            if let Some(session) = session {
                listed.retain(|listed| listed.turn.who.session == session);
            }
            let any = !listed.is_empty();
            let mut present: HashMap<PathBuf, (Store, Snapshot)> = HashMap::new();
            // A turn that was taken back already is not the last one any more.
            for Listed { turn, root } in listed {
                let Some(root) = root else { continue };
                if !present.contains_key(&root) {
                    let store = open(&program, &root)?;
                    let snapshot = store.snapshot()?;
                    present.insert(root.clone(), (store, snapshot));
                }
                let (store, snapshot) = &present[&root];
                if !restore::plan(store, &turn, snapshot)?.targets.is_empty() {
                    return Ok(Some(TurnRef { root, id: turn.who.turn }));
                }
            }
            if any { Err(done.to_owned()) } else { Ok(None) }
        });
        cx.spawn_in(window, async move |workbench, cx| {
            let found = found.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                match found {
                    Ok(Some(turn)) => workbench.restore_turn(turn, window, cx),
                    Ok(None) => workbench.explain_agent_checkpoints(window, cx),
                    Err(error) => workbench.notify_warning(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Lists the turn's files, shows what a restore of the chosen ones does, and restores them once the person agrees.
    pub(super) fn restore_turn(&mut self, turn: TurnRef, window: &mut Window, cx: &mut Context<Self>) {
        if self.agent_checkpoints.busy {
            self.notify_warning("Finish the restore that is open first.");
            return cx.notify();
        }
        self.agent_checkpoints.busy = true;
        cx.spawn_in(window, async move |workbench, cx| {
            let result = restore_flow(&workbench, turn, cx).await;
            let again = workbench.update(cx, |workbench, cx| {
                workbench.agent_checkpoints.busy = false;
                workbench.refresh_agent_checkpoints(cx);
                cx.notify();
                match result {
                    Ok(Some((message, undo))) => {
                        let choices: &[&str] = if undo.is_some() { &["Undo Restore..."] } else { &[] };
                        Some((workbench.prompt_notification(Severity::Info, message, choices), undo?))
                    }
                    Ok(None) => None,
                    Err(error) => {
                        workbench.notify_warning(error);
                        None
                    }
                }
            });
            let Ok(Some((reply, undo))) = again else { return };
            if reply.await.ok().and_then(Result::ok).is_some_and(|choice| choice == 0) {
                let _ = workbench.update_in(cx, |workbench, window, cx| workbench.restore_turn(undo, window, cx));
            }
        })
        .detach();
    }

    /// Unsaved text is in no snapshot, so a restore leaves its file alone.
    fn mark_unsaved(&self, plan: &mut Plan) {
        for target in &mut plan.targets {
            let path = plan.root.join(&target.path);
            if target.state.restores() && self.editors.model("file", &path).is_some_and(|model| model.is_dirty()) {
                target.state = State::Blocked("Has Unsaved Changes in the Editor");
            } else if target.state.restores() && target.now.is_some() && self.readonly("file", &path).is_some() {
                target.state = State::Blocked("Read-Only");
            }
        }
    }

    fn pick_restore_files(&mut self, plan: &Plan, turn: &Turn, window: &mut Window, cx: &mut Context<Self>) -> oneshot::Receiver<Result<Value, Value>> {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some(format!("Restore to Before: {}", self.checkpoint_title(turn)));
        input.placeholder = Some(match plan.done {
            0 => "Select the files to restore. A preview follows.".into(),
            done => format!("Select the files to restore. A preview follows. {} as before the turn already.", if done == 1 { "1 more is".into() } else { format!("{done} more are") }),
        });
        (input.can_select_many, input.match_on_description) = (true, true);
        let mut entries = Vec::new();
        let mut group = None;
        for (index, target) in plan.targets.iter().enumerate() {
            let title = match target.state {
                State::Unchanged => "Unchanged Since the Turn",
                State::Merges => "Merged With Later Edits",
                State::Gone => "Gone Since the Turn",
                State::Changed | State::Blocked(_) => "Stay as They Are",
            };
            if group != Some(title) {
                entries.push(PickEntry::Separator(Some(title.into())));
                group = Some(title);
            }
            let path = Path::new(&target.path);
            let folder = path.parent().map(|folder| folder.display().to_string()).filter(|folder| !folder.is_empty());
            entries.push(PickEntry::Item(Item {
                handle: index as i64,
                label: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                description: Some(folder.into_iter().chain([target.label().to_owned()]).collect::<Vec<_>>().join(" · ")),
                file_icon: Some(plan.root.join(path)),
                pickable: target.state.restores(),
                picked: matches!(target.state, State::Unchanged | State::Merges),
                strikethrough: target.state.restores() && target.new.is_none(),
                ..Default::default()
            }));
        }
        input.set_items(entries);
        self.choose(input, window, cx)
    }

    /// Asks beside the preview, which stays usable, until the person answers.
    fn confirm_restore(&mut self, message: String) -> oneshot::Receiver<Result<Value, Value>> {
        let mut notification = Notification::new(Severity::Info, message);
        notification.sticky = true;
        notification.primary = ["Restore Files", "Cancel"].iter().enumerate().map(|(index, label)| Action { id: format!("islecode.checkpoint.{index}"), label: (*label).into(), run: Run::Reply(index as u64) }).collect();
        let (sender, receiver) = oneshot::channel();
        if let Some(key) = self.notify(notification) {
            self.notifications.replies.insert(key, sender);
        }
        receiver
    }

    /// Opens the edited files' models and gives their edits. An error means that nothing was changed yet.
    fn bind_restore(&mut self, plan: &Plan, chosen: &mut [(Target, Step)], holds: &mut Vec<Rc<()>>, cx: &mut Context<Self>) -> Result<Vec<Value>, String> {
        let mut edits = Vec::new();
        for (target, step) in chosen.iter_mut() {
            let path = plan.root.join(&target.path);
            let open = self.editors.model("file", &path).is_some();
            if open && self.editors.model("file", &path).is_some_and(|model| model.is_dirty()) {
                return Err(format!("{} has unsaved changes. Nothing was restored.", target.path));
            }
            if *step != Step::Edit {
                continue;
            }
            let (Some(old), Some(new)) = (&target.old, &target.new) else { continue };
            if !open {
                let document = self.resolve_document("file", &path, &Value::Null).map_err(|error| error["message"].as_str().unwrap_or("A file is not readable.").to_owned())?;
                self.editors.open_model(document);
            }
            let Some(model) = self.editors.model_mut("file", &path) else { continue };
            {
                let mut text = model.text_model_mut();
                let hold = text.command_reference.upgrade().unwrap_or_default();
                text.command_reference = Rc::downgrade(&hold);
                holds.push(hold);
            }
            if model.saved_bytes() != *old {
                if open {
                    return Err(format!("The editor of {} does not show the file's present content yet. Nothing was restored. Try again in a moment.", target.path));
                }
                // Another encoding, which the editor would write differently.
                *step = Step::Direct;
                continue;
            }
            let version = model.text_model().version_id;
            if let (Some(old), Some(new)) = (editable(old), editable(new)) {
                edits.extend(text_edits(&path, version, old, new));
            }
            if let Ok(meta) = path.metadata() && let Ok(modified) = meta.modified() {
                self.text_files.stats.insert(("file".into(), path), (modified, meta.len()));
            }
        }
        self.editors_changed(cx);
        Ok(edits)
    }
}

/// Runs one restore from the list to the end. Gives the closing message and the checkpoint that takes the restore back.
async fn restore_flow(workbench: &Weak, reference: TurnRef, cx: &mut AsyncWindowContext) -> Result<Option<(String, Option<TurnRef>)>, String> {
    let (program, keep) = workbench.read_with(cx, |workbench, _| (workbench.git_program(), workbench.checkpoint_keep())).map_err(gone)?;
    let git = program.clone();
    let (turn, mut plan) = cx
        .background_spawn(async move {
            let (store, turn) = find(&git, &reference)?;
            let present = store.snapshot()?;
            let plan = restore::plan(&store, &turn, &present)?;
            Ok::<_, String>((turn, plan))
        })
        .await?;
    if plan.targets.is_empty() {
        return Err("The files are as they were before this turn already.".into());
    }
    let picked = workbench
        .update_in(cx, |workbench, window, cx| {
            plan.root = workbench.shown_root(&plan.root);
            workbench.mark_unsaved(&mut plan);
            plan.targets.sort_by_key(|target| !target.state.restores());
            workbench.pick_restore_files(&plan, &turn, window, cx)
        })
        .map_err(gone)?;
    let Ok(Ok(Value::Array(handles))) = picked.await else { return Ok(None) };
    let chosen: Vec<Target> = handles.iter().filter_map(|handle| plan.targets.get(handle.as_u64()? as usize)).filter(|target| target.state.restores()).cloned().collect();
    if chosen.is_empty() {
        return Ok(None);
    }
    let merged = chosen.iter().filter(|target| target.state == State::Merges).count();
    let left = plan.targets.len() - chosen.len();
    let mut message = format!("Restore {} to before this turn? The editor shows what changes.", files_text(chosen.len()));
    if merged > 0 {
        message.push_str(&format!(" {} edited since: the later edits stay.", if merged == 1 { "1 was".into() } else { format!("{merged} were") }));
    }
    if left > 0 {
        message.push_str(&format!(" {} left alone.", if left == 1 { "1 file is".into() } else { format!("{left} files are") }));
    }
    if let Some(skipped) = skipped_text(&turn) {
        message.push_str(&format!(" Not in the checkpoint: {skipped}."));
    }
    let title = turn.who.title.clone();
    let answer = workbench
        .update_in(cx, |workbench, window, cx| {
            let shown = workbench.checkpoint_title(&turn);
            workbench.show_checkpoint_diff(format!("Preview of Restore: {shown}"), "restore-preview", preview(&plan, &chosen), window, cx);
            let answer = workbench.confirm_restore(message);
            cx.notify();
            answer
        })
        .map_err(gone)?;
    if !answer.await.ok().and_then(Result::ok).is_some_and(|choice| choice == 0) {
        return Ok(None);
    }

    let (git, seen, wanted, name) = (program.clone(), plan.clone(), chosen.clone(), title.clone());
    let (store, safety) = cx.background_spawn(async move { protect(&git, &seen, &wanted, &name) }).await?;
    let count = chosen.len();
    let written = write_files(workbench, &plan, chosen, cx).await;
    // Also after a failure, so that whatever was written can be taken back.
    let recorded = cx.background_spawn(async move { store.end(safety, store.snapshot()?, false, keep).map(|turn| turn.map(|turn| TurnRef { root: store.root, id: turn.who.turn })) }).await;
    let undo = recorded.unwrap_or_default();
    match written {
        Ok(()) => Ok(Some((format!("Restored {} to before the turn.", files_text(count)), undo))),
        Err(error) if undo.is_some() => Ok(Some((format!("The restore stopped halfway. {error}"), undo))),
        Err(error) => Err(error),
    }
}

/// File edits first, then text edits, in one undo group, then the saves and what no editor can write.
async fn write_files(workbench: &Weak, plan: &Plan, chosen: Vec<Target>, cx: &mut AsyncWindowContext) -> Result<(), String> {
    let mut steps: Vec<(Target, Step)> = chosen.into_iter().map(|target| (target.clone(), step(&target))).collect();
    let mut holds = Vec::new();
    let result = async {
        let edits = workbench.update(cx, |workbench, cx| workbench.bind_restore(plan, &mut steps, &mut holds, cx)).map_err(gone)??;
        let group = new_undo_group();
        let resource = |target: &Target| Resource::from_fs_path(&plan.root.join(&target.path));
        let options = FileEditOptions { skip_trash_bin: Some(true), ..Default::default() };
        let files: Vec<FileEdit> = [Step::Delete, Step::Create]
            .into_iter()
            .flat_map(|kind| steps.iter().filter(move |(_, step)| *step == kind))
            .map(|(target, step)| match step {
                Step::Delete => FileEdit::Delete { old: resource(target), options: options.clone(), undoes_create: false },
                _ => FileEdit::Create { new: resource(target), options: options.clone(), contents: target.new.clone() },
            })
            .collect();
        if !files.is_empty() {
            let receiver = workbench.read_with(cx, |workbench, _| workbench.host.run_files(FileJob::Apply(files, Some(group)))).map_err(gone)?;
            let undo = receiver.await.map_err(gone)?.map_err(|error| error.message)?;
            workbench.update(cx, |workbench, _| workbench.push_file_undo(undo)).map_err(gone)?;
        }
        if !edits.is_empty() {
            let saves = workbench
                .update(cx, |workbench, cx| {
                    workbench.apply_workspace_text_edits(&Value::Array(edits), &Value::Null, group, Some("Restore Turn"), cx).map_err(|error| error["message"].as_str().unwrap_or("The text could not be changed.").to_owned())?;
                    // The person asked for these bytes, so nothing may format them on the way.
                    let options = SaveOptions { skip_participants: true, ..Default::default() };
                    let paths = steps.iter().filter(|(_, step)| *step == Step::Edit).map(|(target, _)| plan.root.join(&target.path));
                    Ok::<_, String>(paths.map(|path| (path.clone(), workbench.save_model_with("file".into(), path, SaveReason::Explicit, options.clone(), cx))).collect::<Vec<_>>())
                })
                .map_err(gone)??;
            for (path, saved) in saves {
                if !saved.await.unwrap_or_default() {
                    return Err(format!("{} is changed in the editor but could not be saved.", path.display()));
                }
            }
        }
        let (root, targets) = (plan.root.clone(), steps.iter().map(|(target, _)| target.clone()).collect::<Vec<_>>());
        let direct: Vec<bool> = steps.iter().map(|(_, step)| *step == Step::Direct).collect();
        cx.background_spawn(async move { restore::finish(&root, &targets, &direct) }).await
    }
    .await;
    let _ = workbench.update(cx, |workbench, cx| {
        for hold in holds {
            workbench.editors.release_command_model(hold);
        }
        if let Some(tree) = &workbench.folder {
            tree.refresh();
        }
        workbench.editors_changed(cx);
        cx.notify();
    });
    result
}
