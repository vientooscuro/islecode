//! Provider logs are read-only. Only the provider CLI appends turns by UUID.
use super::provider_log::{LogState, LogTurn, chat_title, last_message, read_chat, read_summary, within};
use super::*;
#[cfg(test)]
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    time::{Duration, SystemTime},
};

const SYNC: &str = "islecode.agents.syncLocalHistory";

const READING: &str = "Loading messages…";
const BUSY: &str = "Waiting for the provider to finish this turn.";
const UNVERIFIED: &str = "Some messages outside the project have no Claude session ID. Only verified messages are shown. Start a new chat to continue.";

/// The logs whose messages a scan keeps. The older ones give their title, and are read when opened.
const RECENT: usize = 24;
const MAX_FILES: usize = 4096;
const POLL_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct Imports {
    watcher: Option<Arc<()>>,
    items: Vec<Arc<Snapshot>>,
    #[cfg(test)]
    pub(super) directories: Option<(PathBuf, PathBuf)>,
}

pub(super) struct Snapshot {
    id: String,
    state: LogState,
    path: PathBuf,
    root: PathBuf,
    /// The file's time, which tells a changed log.
    modified: SystemTime,
    /// The time of the last message.
    time: SystemTime,
    size: u64,
    provider: Provider,
    turns: VecDeque<LogTurn>,
}

enum Choice {
    Open(String),
    Provider(Arc<Snapshot>),
    Enable,
}

/// A line of Chat History.
pub(super) struct HistoryRow {
    choice: Choice,
    pub(super) title: String,
    /// What the title, the provider and the time do not tell.
    pub(super) state: Option<String>,
    pub(super) icon: &'static str,
    pub(super) color: Option<&'static str>,
    pub(super) provider: Option<Provider>,
    /// The time of the last message, which only provider logs keep.
    pub(super) time: Option<SystemTime>,
    /// The row's group. None takes the period of `time`.
    pub(super) group: Option<&'static str>,
    pub(super) current: bool,
}

impl HistoryRow {
    pub(super) fn id(&self) -> &str {
        match &self.choice {
            Choice::Open(key) => key,
            Choice::Provider(item) => &item.id,
            Choice::Enable => "enable",
        }
    }
}

impl Snapshot {
    fn status(&self) -> Option<&'static str> {
        match self.state {
            LogState::Indexed(_) => Some(READING),
            LogState::Busy => Some(BUSY),
            LogState::Unverified => Some(UNVERIFIED),
            LogState::Ready => None,
        }
    }

    fn title(&self) -> Option<String> {
        match &self.state {
            LogState::Indexed(title) => Some(title.clone()),
            _ => self.turns.iter().map(|turn| chat_title(self.provider, &turn.question)).find(|title| !title.is_empty()),
        }
    }

    fn row(self: &Arc<Self>) -> HistoryRow {
        let state = match self.state {
            LogState::Indexed(_) | LogState::Ready => None,
            LogState::Unverified => Some("Preview"),
            LogState::Busy => Some("In Progress"),
        };
        HistoryRow {
            title: self.title().unwrap_or_else(|| "Interrupted Chat".into()),
            state: state.map(Into::into),
            icon: "comment-discussion",
            color: None,
            provider: Some(self.provider),
            time: Some(self.time),
            group: None,
            current: false,
            choice: Choice::Provider(self.clone()),
        }
    }
}

impl Workbench {
    pub(super) fn clear_agent_imports(&mut self) {
        let browser = &mut self.agent_chat.browser;
        browser.scan = None;
        browser.note = Some("Reopen Chat History to refresh project access.");
        self.agent_chat.imports = Imports::default();
    }

    pub(super) fn agent_sync_enabled(&self) -> bool {
        self.agent_chat.storage_ready && matches!(self.workspace_storage.lock().unwrap().get(SYNC), None | Some("true"))
    }

    pub(super) fn toggle_agent_sync(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_chat.storage_ready {
            self.agent_chat.active_mut().notice = Some("Project storage is unavailable.".into());
        } else if self.agent_sync_enabled() {
            if self.agent_chat.chats.iter().any(|s| s.shared.is_some() && s.job.is_some()) {
                self.agent_chat.active_mut().notice = Some("Stop active shared requests before disabling sync.".into());
                cx.notify();
                return;
            }
            self.workspace_storage.lock().unwrap().set(SYNC, "false".into());
            self.clear_agent_imports();
            self.agent_chat.active_mut().notice = Some("Sync off. Shared chats are paused.".into());
        } else if self.workspace_folders().iter().any(|root| self.agent_root_trusted(root)) {
            self.workspace_storage.lock().unwrap().set(SYNC, "true".into());
            self.agent_chat.active_mut().notice = None;
            self.show_agent_history(window, cx);
            self.watch_shared_chat(cx);
        } else {
            self.agent_chat.active_mut().notice = Some("Open a trusted local folder to sync chat history.".into());
        }
        cx.notify();
    }

    pub(super) fn agent_session_visible(&self, session: &Session) -> bool {
        session.shared.as_ref().is_none_or(|link| self.agent_root_trusted(&link.root))
    }

    /// The open chats, the last used first, then the provider sessions that are not open, the newest first.
    pub(super) fn agent_history_rows(&self) -> Vec<HistoryRow> {
        let chats = &self.agent_chat.chats;
        let active = &self.agent_chat.active().key;
        let mut rows: Vec<_> = chats
            .iter()
            .filter(|s| s.listed() && self.agent_session_visible(s))
            .map(|s| s.row(s.key == *active))
            .collect();
        let items = &self.agent_chat.imports.items;
        rows.extend(items.iter().filter(|item| !chats.iter().any(|s| s.matches_log(item))).map(Snapshot::row));
        if self.agent_chat.browser.note.is_none() && !self.agent_sync_enabled() {
            rows.push(HistoryRow {
                choice: Choice::Enable,
                title: "Enable Provider History Sync".into(),
                state: None,
                icon: "sync",
                color: Some("textLink.foreground"),
                provider: None,
                time: None,
                group: Some("Provider History"),
                current: false,
            });
        }
        rows
    }

    /// Reads the provider logs for the open page. Opening the panel or starting a private chat never does.
    pub(super) fn scan_agent_history(&mut self, cx: &mut Context<Self>) {
        let roots: Vec<_> = self.workspace_folders().into_iter().filter(|root| self.agent_root_trusted(root)).collect();
        let directories = self.agent_chat.imports.directories();
        let enabled = self.agent_sync_enabled();
        let note = if !self.agent_chat.storage_ready {
            Some("Project storage is unavailable.")
        } else if roots.is_empty() {
            Some("Open a trusted folder to see provider history.")
        } else if enabled && directories.is_none() {
            Some("Provider history is unavailable.")
        } else {
            None
        };
        self.agent_chat.browser.note = note;
        self.agent_chat.browser.scan = None;
        let Some((codex, claude)) = directories.filter(|_| enabled && note.is_none()) else { return };
        let scope = Arc::new(());
        let alive = Arc::downgrade(&scope);
        self.agent_chat.browser.scan = Some(scope);
        let old = self.agent_chat.imports.items.clone();
        let reading = alive.clone();
        let scan = cx.background_spawn(async move { scan_dirs(&codex, &claude, &roots, old, || reading.strong_count() == 0) });
        cx.spawn(async move |wb, cx| {
            let mut items = scan.await;
            let _ = wb.update(cx, |wb, cx| {
                // Closing or reopening the page, turning sync off and a change of trust all end this read.
                if alive.strong_count() == 0 || !wb.agent_sync_enabled() {
                    return;
                }
                items.retain(|item| wb.agent_root_trusted(&item.root));
                wb.agent_chat.imports.items = items;
                wb.agent_chat.browser.scan = None;
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn open_history_row(&mut self, row: HistoryRow, window: &mut Window, cx: &mut Context<Self>) {
        match row.choice {
            Choice::Enable if !self.agent_sync_enabled() => self.toggle_agent_sync(window, cx),
            Choice::Open(key) if self.agent_chat.find(&key).is_some_and(|s| self.agent_session_visible(s)) => {
                self.agent_chat.select_key(&key);
                self.selected_agent_changed(window, cx);
            }
            Choice::Provider(item) if self.agent_sync_enabled() && self.agent_root_trusted(&item.root) => {
                self.select_agent_history(&item);
                self.selected_agent_changed(window, cx);
            }
            _ => {}
        }
    }

    fn select_agent_history(&mut self, item: &Arc<Snapshot>) {
        if let Some(key) = self.agent_chat.chats.iter().find(|s| s.matches_log(item)).map(|s| s.key.clone()) {
            self.agent_chat.select_key(&key);
        } else if self.agent_chat.add(item.provider) {
            let s = self.agent_chat.active_mut();
            s.share(item.root.clone());
            s.remote = Some(item.id.clone());
            s.apply_log(item.clone());
            self.agent_chat.reset_view();
        }
    }
}

impl Imports {
    fn directories(&self) -> Option<(PathBuf, PathBuf)> {
        #[cfg(test)]
        { self.directories.clone() }
        #[cfg(not(test))]
        {
            let home = crate::home_dir().filter(|p| p.is_absolute())?;
            Some((
                history_dir(&home, "CODEX_HOME", ".codex").join("sessions"),
                history_dir(&home, "CLAUDE_CONFIG_DIR", ".claude").join("projects"),
            ))
        }
    }
}

pub(super) fn history_dir(home: &Path, env: &str, default: &str) -> PathBuf {
    std::env::var_os(env)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(default))
}

// Codex uses yyyy/mm/dd, Claude uses one folder per project. Ignore nested
// subagents and never descend through directory links.
pub(super) fn candidates(dir: &Path, depth: usize, budget: &mut usize, files: &mut Vec<(SystemTime, PathBuf, u64)>) {
    if *budget == 0 || !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut children = Vec::new();
    for e in entries.flatten().take(*budget) {
        *budget -= 1;
        let Ok(kind) = e.file_type() else { continue };
        let path = e.path();
        if depth > 0 && kind.is_dir() {
            children.push(path);
        } else if depth == 0
            && kind.is_file()
            && path.extension().is_some_and(|ext| ext == "jsonl")
            && let Ok(meta) = e.metadata()
            && let Ok(time) = meta.modified()
        {
            files.push((time, path, meta.len()));
        }
    }
    children.sort_unstable();
    for child in children.into_iter().rev() {
        if *budget == 0 {
            break;
        }
        candidates(&child, depth - 1, budget, files);
    }
}

fn scan_dirs(codex: &Path, claude: &Path, roots: &[PathBuf], old: Vec<Arc<Snapshot>>, cancelled: impl Fn() -> bool) -> Vec<Arc<Snapshot>> {
    let cache: HashMap<_, _> = old.into_iter().map(|s| (s.path.clone(), s)).collect();
    let mut out = Vec::new();
    for (provider, dir, depth) in [(Provider::Codex, codex, 3), (Provider::Claude, claude, 1)] {
        let mut files = Vec::new();
        let mut budget = MAX_FILES;
        candidates(dir, depth, &mut budget, &mut files);
        files.sort_unstable_by(|a, b| b.cmp(a));
        let mut read = 0;
        for (modified, path, size) in files {
            if cancelled() {
                return Vec::new();
            }
            if let Some(previous) = cache.get(&path).filter(|s| s.modified == modified && s.size == size && within(&s.root, roots)) {
                out.push(previous.clone());
            } else if let Some((root, id, turns, state)) = read_summary(provider, &path, roots, size, read >= RECENT) {
                out.push(Arc::new(Snapshot {
                    time: last_message(&path, size).unwrap_or(modified),
                    root,
                    path,
                    provider,
                    modified,
                    size,
                    id,
                    state,
                    turns,
                }));
            } else {
                continue;
            }
            read += 1;
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.time));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::islands::tests::Folder;
    use serde_json::json;

    #[test]
    #[ignore = "requires signed-in provider CLIs and model quota"]
    fn live_shared_provider_history() {
        let folder = Folder::new("agent-shared-live");
        let root = folder.0.canonicalize().unwrap();
        for provider in [Provider::Codex, Provider::Claude] {
            let mut s = Session::new(provider);
            s.share(root.clone());
            for question in ["Remember the word indigo. Reply only OK.", "Repeat only the word I asked you to remember."] {
                s.shared.as_ref().unwrap().check(s.remote.as_deref()).unwrap();
                let request = Request {
                    provider,
                    cli: Cli::default(),
                    images: vec![],
                    autonomous: false,
                    model: None,
                    prompt: s.prompt(question, false),
                    resume: s.remote.clone(),
                    resume_origin: None,
                    shared_root: Some(root.clone()),
                    persist: true,
                    session_key: new_key(),
                    worktree: None,
                    effort: None,
                    replay: None,
                    sources: Vec::new(),
                    project: None,
                    tools: Default::default(),
                };
                let mut announced = None;
                let id = agent_runtime::run(request, Arc::new(AtomicBool::new(false)), |ev| {
                    if let Event::SharedId(id) = ev {
                        announced = Some(id);
                    }
                })
                .unwrap()
                .unwrap();
                assert_eq!(announced.as_ref(), Some(&id));
                if let Some(previous) = &s.remote {
                    assert_eq!(&id, previous);
                }
                let log = s.shared.as_ref().unwrap().refresh(provider, &id).expect("missing updated provider log");
                s.remote = Some(id);
                s.apply_log(log);
                assert_eq!(s.turns.last().unwrap().question.as_str(), question);
            }
            assert_eq!(s.turns.len(), 2);
            assert!(s.turns[1].finished.as_deref().unwrap().to_ascii_lowercase().contains("indigo"));
        }
    }

    #[test]
    fn provider_history_lists_every_chat_by_its_last_message() {
        let folder = Folder::new("agent-provider-times");
        let root = folder.0.canonicalize().unwrap();
        let project = root.join("projects/project");
        fs::create_dir_all(&project).unwrap();
        // The logs are written in the order of their age: the oldest chat has the newest file.
        for i in (0..RECENT + 6).rev() {
            let id = format!("12345678-1234-1234-1234-{i:012}");
            let time = |second: usize| format!("2026-12-{:02}T10:00:{second:02}.000Z", 1 + i % 30);
            let row = |kind: &str, content: Value, second: usize| json!({"type":kind,"sessionId":id,"cwd":root,"timestamp":time(second),"message":{"stop_reason":"end_turn","content":content}});
            let mut data = vec![row("user", json!(format!("question {i}")), 1), row("assistant", json!("answer"), 2)];
            if i == 29 {
                // Claude writes the pictures of a first message before the row that names the session.
                data.insert(0, json!({"type":"queue-operation","content":"x".repeat(300 * 1024)}));
            }
            data.push(json!({"type":"custom-title","sessionId":id,"timestamp":"2026-12-31T00:00:00.000Z"}));
            fs::write(project.join(format!("{id}.jsonl")), data.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        }
        let items = scan_dirs(&root.join("sessions"), &root.join("projects"), &[root.clone()], vec![], || false);
        let titles: Vec<_> = items.iter().map(|item| item.title().unwrap()).collect();
        assert_eq!(titles, (0..RECENT + 6).rev().map(|i| format!("question {i}")).collect::<Vec<_>>());
        let last = chrono::DateTime::<chrono::Utc>::from(items[0].time).to_rfc3339();
        assert_eq!(last, "2026-12-30T10:00:02+00:00");
        assert_eq!(items.iter().filter(|item| matches!(item.state, LogState::Indexed(_))).count(), 6, "only the recent ones keep their messages");
    }

    #[test]
    fn provider_history_skips_codex_subagents_before_limiting_project_results() {
        let folder = Folder::new("agent-provider-scan");
        let root = folder.0.canonicalize().unwrap();
        let codex = root.join("sessions");
        let day = codex.join("2026/12/12");
        fs::create_dir_all(&day).unwrap();
        let write = |index: usize, source: Value| {
            let id = format!("12345678-1234-1234-1234-{index:012}");
            let data = [
                json!({"type":"session_meta","payload":{"id":id,"cwd":root,"source":source}}),
                json!({"type":"event_msg","payload":{"type":"user_message","message":"question"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"answer"}}),
            ];
            fs::write(day.join(format!("rollout-{id}.jsonl")), data.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        };
        write(0, json!("cli"));
        for i in 1..=256 {
            write(i, json!({"subagent":{"thread_spawn":{}}}));
        }
        let items = scan_dirs(&codex, &root.join("projects"), &[root.clone()], vec![], || false);
        assert_eq!(items.len(), 1);
        assert!(items[0].id.ends_with("000000000000"));
    }

    #[test]
    fn local_history_sync_limits_roles_and_workspace_and_tracks_updates() {
        let folder = Folder::new("local-agent-sync");
        let dir = folder.0.canonicalize().unwrap();
        let root = dir.join("OzmaBot");
        let roots = vec![root.clone()];
        let codex = dir.join("sessions");
        let claude = dir.join("projects");
        let c = codex.join("2026/12/12/rollout-12345678-1234-1234-1234-123456789abc.jsonl");
        let a = claude.join("dummy/12345678-1234-1234-1234-123456789abc.jsonl");
        let write = |path: &Path, rows: Vec<Value>| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        };
        write(
            &c,
            vec![
                json!({"type":"session_meta","payload":{"cwd":root,"id":"12345678-1234-1234-1234-123456789abc"}}),
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","phase":"commentary","message":"not final"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"world"}}),
            ],
        );
        write(
            &a,
            vec![
                json!({"cwd":root,"sessionId":"12345678-1234-1234-1234-123456789abc","type":"user","message":{"content":"test"}}),
                json!({"type":"assistant","message":{"content":[{"type":"tool_use","input":"internal"}]}}),
                json!({"type":"user","message":{"content":[{"type":"tool_result","content":"internal"}]}}),
                json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"internal"},{"type":"text","text":"ok"}]}}),
            ],
        );
        let items = scan_dirs(&codex, &claude, &roots, vec![], || false);
        assert_eq!(items.len(), 2);
        for s in &items {
            let LogTurn { question: q, answer: r, .. } = s.turns.front().unwrap();
            assert_eq!(
                (q.as_str(), r.as_str()),
                match s.provider {
                    Provider::Codex => ("hello", "world"),
                    Provider::Claude => ("test", "ok"),
                    Provider::Cursor | Provider::Local => unreachable!("they leave no logs"),
                }
            );
        }
        assert!(scan_dirs(&codex, &claude, &[dir.join("other")], items.clone(), || false).is_empty());
        let old = items.iter().find(|s| s.provider == Provider::Codex).unwrap().clone();
        let mut session = Session::new(Provider::Codex);
        session.share(root.clone());
        session.remote = Some(old.id.clone());
        session.apply_log(old.clone());
        session.input.set_value("draft".into());
        session.turns.push(Turn::default());
        session.finish(Err("stopped".into()));
        assert_eq!(session.prompt("next", false), "next");
        let link = session.shared.as_ref().unwrap();
        link.check(session.remote.as_deref()).unwrap();
        let data = fs::read_to_string(&c).unwrap();
        fs::write(
            &c,
            format!(
                "{data}\n{}\n{}",
                json!({"type":"event_msg","payload":{"type":"user_message","message":"second"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"answer"}})
            ),
        )
        .unwrap();
        assert!(link.check(session.remote.as_deref()).is_err());
        let updated = link.refresh(Provider::Codex, &old.id).unwrap();
        session.apply_log(updated.clone());
        assert_eq!(session.input.value, "draft");
        assert_eq!(session.turns[1].question.as_str(), "second");
        let items = vec![updated.clone()];
        let old = updated;
        write(
            &a,
            vec![json!({"cwd":root,"sessionId":"12345678-1234-1234-1234-123456789abc","type":"user","message":{"content":"in progress"}})],
        );
        let refreshed = scan_dirs(&codex, &claude, &roots, items, || false);
        assert_eq!(refreshed.len(), 1);
        assert!(Arc::ptr_eq(&refreshed[0], &old));
        write(
            &c,
            vec![
                json!({"type":"session_meta","payload":{"cwd":root,"id":"12345678-1234-1234-1234-123456789abc"}}),
                json!({"type":"turn_context","payload":{"cwd":dir.join("other")}}),
                json!({"type":"event_msg","payload":{"type":"user_message","message":"foreign"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"reply"}}),
            ],
        );
        assert!(scan_dirs(&codex, &claude, &roots, vec![], || false).is_empty());
        fs::remove_file(&c).unwrap();
        assert!(scan_dirs(&codex, &claude, &roots, refreshed, || false).is_empty());
    }

    #[test]
    fn a_shared_chat_keeps_what_its_guests_said() {
        let log = |turns: &[(&str, &str)]| {
            Arc::new(Snapshot {
                id: "id".into(),
                state: LogState::Ready,
                path: PathBuf::new(),
                root: "/work".into(),
                modified: SystemTime::UNIX_EPOCH,
                time: SystemTime::UNIX_EPOCH,
                size: 0,
                provider: Provider::Codex,
                turns: turns.iter().map(|(question, answer)| LogTurn { question: (*question).into(), answer: (*answer).into(), images: Vec::new() }).collect(),
            })
        };
        let mut session = Session::new(Provider::Codex);
        session.share("/work".into());
        session.remote = Some("id".into());
        session.apply_log(log(&[("Write it", "Done")]));
        let turn = |question: &str, answer: &str, guest: Option<Guest>| {
            let mut turn = Turn { question: question.to_owned().into(), answer: answer.into(), guest, ..Default::default() };
            turn.finish(true);
            turn
        };
        session.turns.push(turn("Review it", "One bug", Some(Guest { provider: Provider::Claude, role: Role::Review })));
        let sent = session.prompt("Fix it", false);
        session.turns.push(turn("Fix it", "Fixed", None));
        session.apply_log(log(&[("Write it", "Done"), (&sent, "Fixed"), ("Typed elsewhere", "Fine")]));
        let shown: Vec<_> = session.turns.iter().map(|turn| (turn.question.as_str(), turn.text())).collect();
        assert_eq!(shown, [("Write it", "Done"), ("Review it", "One bug"), ("Fix it", "Fixed"), ("Typed elsewhere", "Fine")]);
    }

    // A chat started in an app target under the opened repository belongs to that project. A path that only
    // looks inside the root by its prefix, through `..`, a link or a longer sibling name, does not.
    #[test]
    fn history_lists_chats_started_in_a_project_subfolder() {
        let folder = Folder::new("local-agent-sync-subfolder");
        let dir = folder.0.canonicalize().unwrap();
        let root = dir.join("OzmaBot");
        let target = root.join("App");
        let outside = dir.join("outside");
        for path in [&target, &outside, &dir.join("OzmaBot2")] {
            fs::create_dir_all(path).unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let claude = dir.join("projects");
        let chat = |n: usize, cwd: PathBuf| {
            let id = format!("12345678-1234-1234-1234-12345678900{n}");
            let rows = [
                json!({"cwd":cwd,"sessionId":id,"type":"user","message":{"content":format!("question {n}")}}),
                json!({"cwd":cwd,"sessionId":id,"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"answer"}]}}),
            ];
            let path = claude.join(format!("project-{n}/{id}.jsonl"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        };
        chat(1, target.clone());
        chat(2, root.join("App/../../outside"));
        chat(3, root.join("link"));
        chat(4, dir.join("OzmaBot2"));
        let roots = std::slice::from_ref(&root);
        let items = scan_dirs(&dir.join("sessions"), &claude, roots, vec![], || false);
        assert_eq!(items.iter().map(|s| s.root.clone()).collect::<Vec<_>>(), [target.clone()]);
        let cached = scan_dirs(&dir.join("sessions"), &claude, roots, items.clone(), || false);
        assert!(Arc::ptr_eq(&cached[0], &items[0]), "an unchanged subfolder chat stays cached");
        let mut session = Session::new(Provider::Claude);
        session.share(target.clone());
        session.remote = Some(items[0].id.clone());
        assert!(session.matches_log(&items[0]));
    }
}

#[derive(Clone)]
pub(super) struct Shared {
    pub(super) root: PathBuf,
    last: Option<Arc<Snapshot>>,
}

impl Shared {
    pub(super) fn check(&self, resume: Option<&str>) -> Result<(), String> {
        let Some(id) = resume else {
            return if self.last.is_none() {
                Ok(())
            } else {
                Err("Missing shared session ID.".into())
            };
        };
        let stale = "Shared history changed or is unavailable. Check the latest reply before restoring your prompt.";
        let log = self.last.as_ref().ok_or(stale)?;
        if let Some(reason) = log.status() {
            return Err(reason.into());
        }
        let meta = fs::symlink_metadata(&log.path).map_err(|_| stale)?;
        if log.id != id
            || meta.modified().ok() != Some(log.modified)
            || meta.len() != log.size
            || !matches!(super::provider_log::read_for_resume(log.provider, &log.path, &self.root, log.size),
                Some((_, current, turns, LogState::Ready)) if current == id && turns == log.turns)
        {
            return Err(stale.into());
        }
        Ok(())
    }

    fn refresh(&self, provider: Provider, id: &str) -> Option<Arc<Snapshot>> {
        let roots = std::slice::from_ref(&self.root);
        if let Some(old) = &self.last {
            let meta = fs::symlink_metadata(&old.path).ok()?;
            let modified = meta.modified().ok()?;
            let size = meta.len();
            if !matches!(old.state, LogState::Indexed(_)) {
                if size == old.size && modified == old.modified {
                    return None;
                }
                // An active CLI can append tool results many times per second.
                // After the first preview, wait for a quiet poll before rereading a large log.
                if size > 1024 * 1024 && old.status().is_some() && modified.elapsed().is_ok_and(|age| age < POLL_INTERVAL) {
                    return None;
                }
            }
            let (root, current, turns, state) = read_chat(provider, &old.path, roots, size)?;
            return (id == current).then(|| {
                Arc::new(Snapshot {
                    time: last_message(&old.path, size).unwrap_or(modified),
                    provider,
                    root,
                    path: old.path.clone(),
                    id: current,
                    turns,
                    state,
                    modified,
                    size,
                })
            });
        }
        let home = crate::home_dir()?;
        let (dir, depth) = match provider {
            Provider::Codex => (history_dir(&home, "CODEX_HOME", ".codex").join("sessions"), 3),
            Provider::Claude => (history_dir(&home, "CLAUDE_CONFIG_DIR", ".claude").join("projects"), 1),
            Provider::Cursor | Provider::Local => return None,
        };
        let mut files = Vec::new();
        let mut budget = MAX_FILES;
        candidates(&dir, depth, &mut budget, &mut files);
        files.into_iter().find_map(|(modified, path, size)| {
            if !path.file_stem()?.to_str()?.ends_with(id) {
                return None;
            }
            let (root, current, turns, state) = read_chat(provider, &path, roots, size)?;
            (current == id).then(|| {
                Arc::new(Snapshot {
                    time: last_message(&path, size).unwrap_or(modified),
                    root,
                    id: current,
                    turns,
                    state,
                    modified,
                    path,
                    size,
                    provider,
                })
            })
        })
    }
}

/// Whether the log has this turn. A message can have what guests said before it there.
fn logged(turn: &Turn, log: &LogTurn) -> bool {
    let question = turn.question.as_str();
    turn.complete && turn.finished.as_deref() == Some(log.answer.as_str()) && (log.question == question || (log.question.starts_with(GUESTS_SAID) && log.question.ends_with(question)))
}

impl Session {
    /// Whether the chat holds anything to come back to.
    fn listed(&self) -> bool {
        !self.turns.is_empty() || self.title.is_some() || self.root.is_some() || self.shared.is_some() || self.pending_history || self.job.is_some() || self.drafted()
    }

    fn drafted(&self) -> bool {
        !self.input.value.trim().is_empty() || !self.attachments.is_empty()
    }

    fn row(&self, current: bool) -> HistoryRow {
        let (state, icon, color) = match &self.job {
            Some(job) if job.permission.is_some() => (Some("Approval Needed".into()), "bell-dot", Some("charts.yellow")),
            Some(job) => (Some(job.label.clone()), "play-circle", Some("charts.green")),
            None if self.unread => (Some("Unread".into()), "circle-filled", Some("textLink.foreground")),
            None if self.project_preview() => (Some("Preview".into()), "comment-discussion", None),
            None if self.root.is_some() => (Some("Worktree".into()), "git-branch", None),
            None if self.drafted() => (Some("Draft".into()), "edit", None),
            None => (None, "comment-discussion", None),
        };
        // An unsent message names its chat until there is a sent one.
        let draft = self.input.value.lines().map(str::trim).find(|line| !line.is_empty());
        let draft = draft.filter(|_| self.turns.is_empty() && self.title.is_none());
        HistoryRow {
            choice: Choice::Open(self.key.clone()),
            title: draft.map_or_else(|| self.label(), |line| line.chars().take(60).collect()),
            state,
            icon: if current && color.is_none() { "check" } else { icon },
            color,
            provider: Some(self.provider),
            time: self.shared.as_ref().and_then(|link| link.last.as_ref()).map(|log| log.time),
            group: Some("Open"),
            current,
        }
    }

    pub(super) fn history_status(&self) -> Option<&'static str> {
        self.shared.as_ref()?.last.as_ref()?.status()
    }

    pub(super) fn project_preview(&self) -> bool {
        self.shared.as_ref().and_then(|link| link.last.as_ref()).is_some_and(|log| log.state == LogState::Unverified)
    }

    pub(super) fn share(&mut self, root: PathBuf) {
        self.context_roots.push(root.clone());
        self.shared = Some(Shared { root, last: None });
    }

    fn matches_log(&self, item: &Snapshot) -> bool {
        self.provider == item.provider && self.remote.as_ref() == Some(&item.id) && self.shared.as_ref().is_some_and(|s| s.root == item.root)
    }

    /// The log knows its provider's turns only. Guests stay after the answer they followed.
    fn apply_log(&mut self, item: Arc<Snapshot>) {
        if !self.matches_log(&item) || self.job.is_some() {
            return;
        }
        let shared = self.shared.as_mut().unwrap();
        let own = || self.turns.iter().filter(|turn| turn.guest.is_none());
        let same = own().count() == item.turns.len() && own().zip(&item.turns).all(|(turn, log)| logged(turn, log));
        if !same && shared.last.as_ref().is_none_or(|old| old.turns != item.turns) {
            let interrupted = if self.turns.last().is_some_and(|t| !t.complete) {
                self.turns.pop()
            } else {
                None
            };
            // A turn that ran here keeps its steps and cards, which the log does not give back.
            let (mut known, mut guests) = (Vec::with_capacity(self.turns.len()), Vec::new());
            for turn in std::mem::take(&mut self.turns) {
                if turn.guest.is_some() { guests.push((known.len(), turn)) } else { known.push(turn) }
            }
            self.turns = item
                .turns
                .iter()
                .map(|log| {
                    if let Some(index) = known.iter().position(|turn| logged(turn, log)) {
                        return known.remove(index);
                    }
                    let mut t = Turn {
                        question: log.question.clone().into(),
                        sending: message::Sending::of_log(item.provider, &log.question, &log.images),
                        answer: log.answer.clone(),
                        ..Default::default()
                    };
                    t.finish(true);
                    t
                })
                .collect();
            for (at, guest) in guests.into_iter().rev() {
                self.turns.insert(at.min(self.turns.len()), guest);
            }
            self.turns.extend(interrupted);
        }
        if self.title.is_none() {
            self.title = item.title();
        }
        if let Some(message) = item.status() {
            self.notice = Some(message.into());
        } else if matches!(self.notice.as_deref(), Some(READING | BUSY | UNVERIFIED)) {
            self.notice = None;
        }
        shared.last = Some(item);
    }
}

impl Workbench {
    pub(super) fn watch_shared_chat(&mut self, cx: &mut Context<Self>) {
        self.agent_chat.imports.watcher = None;
        let session = self.agent_chat.active();
        if session.shared.is_none() || session.remote.is_none() || !self.agent_sync_enabled() {
            return;
        }
        let stamp = Arc::new(());
        self.agent_chat.imports.watcher = Some(stamp.clone());
        cx.spawn(async move |wb, cx| {
            let mut misses = 0;
            loop {
                let Ok(Some((link, provider, id))) = wb.update(cx, |wb, _| {
                    let s = wb.agent_chat.active();
                    if !wb.agent_chat.imports.watcher.as_ref().is_some_and(|w| Arc::ptr_eq(w, &stamp))
                        || !wb.panel_view_visible(PANEL)
                        || !wb.agent_sync_enabled()
                        || !wb.agent_can_run(s)
                        || s.job.is_some()
                    {
                        return None;
                    }
                    Some((s.shared.clone()?, s.provider, s.remote.clone()?))
                }) else {
                    break;
                };
                let discovering = link.last.as_ref().is_none_or(|log| matches!(log.state, LogState::Indexed(_)));
                let read = cx.background_executor().spawn(async move { link.refresh(provider, &id) });
                if let Some(item) = read.await {
                    let _ = wb.update(cx, |wb, cx| {
                        if !wb.agent_chat.imports.watcher.as_ref().is_some_and(|w| Arc::ptr_eq(w, &stamp))
                            || !wb.agent_sync_enabled()
                            || !wb.agent_root_trusted(&item.root)
                        {
                            return;
                        }
                        let s = wb.agent_chat.active_mut();
                        if !s.matches_log(&item) || s.job.is_some() {
                            return;
                        }
                        s.apply_log(item);
                        let len = s.turns.len();
                        wb.agent_chat.list.reset(len);
                        wb.agent_chat.list.scroll_to_end();
                        cx.notify();
                    });
                } else if discovering {
                    misses += 1;
                    if misses >= 3 {
                        let _ = wb.update(cx, |wb, cx| {
                            if wb.agent_chat.imports.watcher.as_ref().is_some_and(|w| Arc::ptr_eq(w, &stamp)) {
                                wb.agent_chat.active_mut().notice = Some("Provider log unavailable. Reopen this chat to refresh.".into());
                                cx.notify();
                            }
                        });
                        break;
                    }
                }
                cx.background_executor().timer(POLL_INTERVAL).await;
            }
        })
        .detach();
    }
}
