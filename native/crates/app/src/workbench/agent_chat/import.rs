//! Provider logs are read-only. Only the provider CLI appends turns by UUID.
use super::provider_log::read_chat;
use super::*;
#[cfg(test)]
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    time::SystemTime,
};

const SYNC: &str = "islecode.agents.syncLocalHistory";

const RECENT: usize = 24;
const MAX_FILES: usize = 4096;

#[derive(Default)]
pub(super) struct Imports {
    watcher: Option<Arc<()>>,
    loading: Option<Arc<()>>,
    items: Vec<Arc<Snapshot>>,
}

struct Snapshot {
    id: String,
    busy: bool,
    path: PathBuf,
    root: PathBuf,
    modified: SystemTime,
    size: u64,
    provider: Provider,
    key: String,
    turns: VecDeque<(String, String)>,
}

impl Workbench {
    pub(super) fn agent_sync_enabled(&self) -> bool {
        self.agent_chat.storage_ready && self.workspace_storage.lock().unwrap().get(SYNC) == Some("true")
    }

    pub(super) fn toggle_agent_sync(&mut self, cx: &mut Context<Self>) {
        if !self.agent_chat.storage_ready {
            self.agent_chat.active_mut().notice = Some("Project storage is unavailable.".into());
        } else if self.agent_sync_enabled() {
            if self.agent_chat.chats.iter().any(|s| s.shared.is_some() && s.job.is_some()) {
                self.agent_chat.active_mut().notice = Some("Stop active shared requests before disabling sync.".into());
                cx.notify();
                return;
            }
            self.workspace_storage.lock().unwrap().delete(SYNC);
            self.agent_chat.imports = Imports::default();
            self.agent_chat.active_mut().notice = Some("Sync off. Shared chats are paused.".into());
        } else if self.workspace_folders().iter().any(|root| self.agent_root_trusted(root)) {
            self.workspace_storage.lock().unwrap().set(SYNC, "true".into());
            self.agent_chat.active_mut().notice = Some("Reading recent local chats…".into());
            self.sync_agent_history(cx);
            self.watch_shared_chat(cx);
        } else {
            self.agent_chat.active_mut().notice = Some("Open a trusted local folder to sync chat history.".into());
        }
        cx.notify();
    }

    pub(super) fn sync_agent_history(&mut self, cx: &mut Context<Self>) {
        if !self.agent_sync_enabled() || self.agent_chat.imports.loading.is_some() {
            return;
        }
        let roots: Vec<_> = self.workspace_folders().into_iter().filter(|root| self.agent_root_trusted(root)).collect();
        if roots.is_empty() {
            self.agent_chat.imports = Imports::default();
            return;
        }
        let Some(home) = crate::home_dir().filter(|p| p.is_absolute()) else { return };
        let stamp = Arc::new(());
        self.agent_chat.imports.loading = Some(stamp.clone());
        let old = self.agent_chat.imports.items.clone();
        let read = cx.background_spawn(async move { scan(&home, &roots, old) });
        cx.spawn(async move |wb, cx| {
            let mut items = read.await;
            let _ = wb.update(cx, |wb, cx| {
                if !wb.agent_chat.imports.loading.as_ref().is_some_and(|token| Arc::ptr_eq(token, &stamp)) {
                    return;
                }
                wb.agent_chat.imports.loading = None;
                if !wb.agent_sync_enabled() {
                    return;
                }
                items.retain(|entry| wb.agent_root_trusted(&entry.root));
                let count = items.len();
                wb.agent_chat.imports.items = items;
                for s in &mut wb.agent_chat.chats {
                    if s.notice.as_deref() == Some("Reading recent local chats…") {
                        s.notice = Some(format!("Found {count} local chats. Use Switch Chat to continue a session."));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn extend_agent_history_rows(&self, rows: &mut Vec<(String, String, String)>) {
        if !self.agent_sync_enabled() {
            return;
        }
        for item in &self.agent_chat.imports.items {
            if self.agent_root_trusted(&item.root) && !self.agent_chat.chats.iter().any(|s| s.matches_log(item)) {
                let label: String = item
                    .turns
                    .front()
                    .map_or("Interrupted Chat", |(q, _)| q.as_str())
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(72)
                    .collect();
                rows.push((
                    label,
                    format!("{} · Shared · {} turns", provider_name(item.provider), item.turns.len()),
                    item.key.clone(),
                ));
            }
        }
    }

    pub(super) fn select_agent_history(&mut self, key: &str) {
        if !key.starts_with("local/") {
            self.agent_chat.select_key(key);
            return;
        }
        let Some(item) = self.agent_chat.imports.items.iter().find(|i| i.key == key).cloned() else {
            self.agent_chat.active_mut().notice = Some("This chat changed. Reopen Switch Chat.".into());
            return;
        };
        if !self.agent_sync_enabled() || !self.agent_root_trusted(&item.root) {
            return;
        }
        if let Some(key) = self.agent_chat.chats.iter().find(|s| s.matches_log(&item)).map(|s| s.key.clone()) {
            self.agent_chat.select_key(&key);
        } else if self.agent_chat.add(item.provider) {
            let s = self.agent_chat.active_mut();
            s.share(item.root.clone());
            s.remote = Some(item.id.clone());
            s.apply_log(item);
            self.agent_chat.reset_view();
        }
    }
}

fn history_dir(home: &Path, env: &str, default: &str) -> PathBuf {
    std::env::var_os(env)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(default))
}

fn scan(home: &Path, roots: &[PathBuf], old: Vec<Arc<Snapshot>>) -> Vec<Arc<Snapshot>> {
    let codex = history_dir(home, "CODEX_HOME", ".codex").join("sessions");
    let claude = history_dir(home, "CLAUDE_CONFIG_DIR", ".claude").join("projects");
    scan_dirs(&codex, &claude, roots, old)
}

// Codex uses yyyy/mm/dd, Claude uses one folder per project. Ignore nested
// subagents and never descend through directory links.
fn candidates(dir: &Path, depth: usize, budget: &mut usize, files: &mut Vec<(SystemTime, PathBuf, u64)>) {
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

fn scan_dirs(codex: &Path, claude: &Path, roots: &[PathBuf], old: Vec<Arc<Snapshot>>) -> Vec<Arc<Snapshot>> {
    let cache: HashMap<_, _> = old.into_iter().map(|s| (s.path.clone(), s)).collect();
    let mut out = Vec::new();
    for (provider, dir, depth) in [(Provider::Codex, codex, 3), (Provider::Claude, claude, 1)] {
        let mut files = Vec::new();
        let mut budget = MAX_FILES;
        candidates(dir, depth, &mut budget, &mut files);
        files.sort_unstable_by(|a, b| b.cmp(a));
        let mut remaining = RECENT;
        for (modified, path, size) in files.into_iter().take(256) {
            if let Some(previous) = cache.get(&path).filter(|s| s.modified == modified && s.size == size && roots.contains(&s.root)) {
                out.push(previous.clone());
            } else if let Some((root, id, turns, busy)) = read_chat(provider, &path, roots, size) {
                out.push(Arc::new(Snapshot {
                    root,
                    path,
                    provider,
                    modified,
                    size,
                    key: format!("local/{provider:?}/{id}"),
                    id,
                    busy,
                    turns,
                }));
            } else {
                continue;
            }
            remaining -= 1;
            if remaining == 0 {
                break;
            }
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.modified));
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
                    prompt: s.prompt(question),
                    resume: s.remote.clone(),
                    resume_origin: None,
                    shared_root: Some(root.clone()),
                    persist: true,
                    session_key: new_key(),
                    worktree: None,
                    replay: None,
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
        let items = scan_dirs(&codex, &claude, &roots, vec![]);
        assert_eq!(items.len(), 2);
        for s in &items {
            let (q, r) = s.turns.front().unwrap();
            assert_eq!(
                (q.as_str(), r.as_str()),
                match s.provider {
                    Provider::Codex => ("hello", "world"),
                    Provider::Claude => ("test", "ok"),
                }
            );
        }
        assert!(scan_dirs(&codex, &claude, &[dir.join("other")], items.clone()).is_empty());
        let old = items.iter().find(|s| s.provider == Provider::Codex).unwrap().clone();
        let mut session = Session::new(Provider::Codex);
        session.share(root.clone());
        session.remote = Some(old.id.clone());
        session.apply_log(old.clone());
        session.input.set_value("draft".into());
        session.turns.push(Turn::default());
        session.finish(Err("stopped".into()));
        assert_eq!(session.prompt("next"), "next");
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
        let refreshed = scan_dirs(&codex, &claude, &roots, items);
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
        assert!(scan_dirs(&codex, &claude, &roots, vec![]).is_empty());
        fs::remove_file(&c).unwrap();
        assert!(scan_dirs(&codex, &claude, &roots, refreshed).is_empty());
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
        if log.busy {
            return Err("A provider turn is still in progress. Wait before restoring your prompt.".into());
        }
        let meta = fs::symlink_metadata(&log.path).map_err(|_| stale)?;
        if log.id != id
            || meta.modified().ok() != Some(log.modified)
            || meta.len() != log.size
            || !matches!(super::provider_log::read_for_resume(log.provider, &log.path, &self.root, log.size),
                Some((_, current, turns, false)) if current == id && turns == log.turns)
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
            if size == old.size && modified == old.modified {
                return None;
            }
            let (root, current, turns, busy) = read_chat(provider, &old.path, roots, size)?;
            return (id == current).then(|| {
                Arc::new(Snapshot {
                    provider,
                    root,
                    path: old.path.clone(),
                    id: current,
                    turns,
                    busy,
                    modified,
                    size,
                    key: old.key.clone(),
                })
            });
        }
        let home = crate::home_dir()?;
        let (dir, depth) = match provider {
            Provider::Codex => (history_dir(&home, "CODEX_HOME", ".codex").join("sessions"), 3),
            Provider::Claude => (history_dir(&home, "CLAUDE_CONFIG_DIR", ".claude").join("projects"), 1),
        };
        let mut files = Vec::new();
        let mut budget = MAX_FILES;
        candidates(&dir, depth, &mut budget, &mut files);
        files.into_iter().find_map(|(modified, path, size)| {
            if !path.file_stem()?.to_str()?.ends_with(id) {
                return None;
            }
            let (root, current, turns, busy) = read_chat(provider, &path, roots, size)?;
            (current == id).then(|| {
                Arc::new(Snapshot {
                    root,
                    id: current,
                    turns,
                    busy,
                    modified,
                    path,
                    size,
                    provider,
                    key: format!("local/{provider:?}/{id}"),
                })
            })
        })
    }
}

impl Session {
    pub(super) fn share(&mut self, root: PathBuf) {
        self.context_roots.push(root.clone());
        self.shared = Some(Shared { root, last: None });
    }

    fn matches_log(&self, item: &Snapshot) -> bool {
        self.provider == item.provider && self.remote.as_ref() == Some(&item.id) && self.shared.as_ref().is_some_and(|s| s.root == item.root)
    }

    fn apply_log(&mut self, item: Arc<Snapshot>) {
        if !self.matches_log(&item) || self.job.is_some() {
            return;
        }
        let shared = self.shared.as_mut().unwrap();
        let same = self.turns.len() == item.turns.len()
            && self
                .turns
                .iter()
                .zip(&item.turns)
                .all(|(t, (q, a))| t.complete && t.question.as_str() == q && t.finished.as_deref() == Some(a.as_str()));
        if !same && shared.last.as_ref().is_none_or(|old| old.turns != item.turns) {
            let interrupted = if self.turns.last().is_some_and(|t| !t.complete) {
                self.turns.pop()
            } else {
                None
            };
            self.turns = item
                .turns
                .iter()
                .map(|(q, a)| {
                    let mut t = Turn {
                        question: q.clone().into(),
                        answer: a.clone(),
                        ..Default::default()
                    };
                    t.finish(true);
                    t
                })
                .collect();
            self.turns.extend(interrupted);
        }
        const BUSY: &str = "Waiting for the provider to finish this turn.";
        if item.busy {
            self.notice = Some(BUSY.into());
        } else if self.notice.as_deref() == Some(BUSY) {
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
                let discovering = link.last.is_none();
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
                cx.background_executor().timer(std::time::Duration::from_secs(2)).await;
            }
        })
        .detach();
    }
}
