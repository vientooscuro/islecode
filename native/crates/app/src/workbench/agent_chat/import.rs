//! Local CLI transcripts are an opt-in source for the session picker. Their
//! remote IDs, tools, attachments and settings never enter a native request.
use super::*;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{Read, Seek, SeekFrom},
    time::SystemTime,
};

const SYNC: &str = "islecode.agents.syncLocalHistory";
const TAIL: usize = 1024 * 1024;
const RECENT: usize = 24;
const MAX_FILES: usize = 4096;

#[derive(Default)]
pub(super) struct Imports {
    loading: Option<Arc<()>>,
    items: Vec<Arc<Snapshot>>,
}

struct Snapshot {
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
            self.workspace_storage.lock().unwrap().delete(SYNC);
            self.agent_chat.imports = Imports::default();
            self.agent_chat.active_mut().notice = Some("Local history sync off. Saved copies remain in this project.".into());
        } else if self.workspace_folders().iter().any(|root| self.agent_root_trusted(root)) {
            self.workspace_storage.lock().unwrap().set(SYNC, "true".into());
            self.agent_chat.active_mut().notice = Some("Reading recent local chats…".into());
            self.sync_agent_history(cx);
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
                        s.notice = Some(format!("Found {count} local chats. Use Switch Chat to open a copy."));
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
            if self.agent_root_trusted(&item.root) {
                let label: String = item
                    .turns
                    .front()
                    .unwrap()
                    .0
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(72)
                    .collect();
                rows.push((
                    label,
                    format!("{} · Open Local Copy · {} turns", provider_name(item.provider), item.turns.len()),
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
        if !self.agent_sync_enabled() || !self.agent_root_trusted(&item.root) || !self.agent_chat.add(item.provider) {
            return;
        }
        let s = self.agent_chat.active_mut();
        s.context_roots.push(item.root.clone());
        for (q, a) in &item.turns {
            let mut turn = Turn {
                question: q.clone().into(),
                answer: a.clone(),
                ..Default::default()
            };
            turn.finish(true);
            s.turns.push(turn);
        }
        s.notice = Some("Independent copy. Sending replays recent messages in a new thread.".into());
        let key = s.key.clone();
        self.agent_chat.reset_view();
        self.store_agent_turns(&key);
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
            } else if let Some((root, turns)) = read_chat(provider, &path, roots, size) {
                out.push(Arc::new(Snapshot {
                    root,
                    path,
                    provider,
                    modified,
                    size,
                    key: format!("local/{}", new_key()),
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

fn read_chat(provider: Provider, path: &Path, roots: &[PathBuf], size: u64) -> Option<(PathBuf, VecDeque<(String, String)>)> {
    if path.canonicalize().ok()? != path {
        return None;
    }
    #[cfg(unix)]
    let mut file = {
        use rustix::fs::{Mode, OFlags, open};
        use std::os::unix::fs::MetadataExt;
        let file = fs::File::from(open(path, OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW, Mode::empty()).ok()?);
        if file.metadata().ok()?.nlink() != 1 {
            return None;
        }
        file
    };
    #[cfg(not(unix))]
    let mut file = fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    (&mut file).take(128 * 1024).read_to_end(&mut bytes).ok()?;
    let root = bytes
        .split(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
        .find_map(|record| {
            let source = match provider {
                Provider::Codex if record["type"] == "session_meta" => &record["payload"],
                Provider::Claude => &record,
                _ => return None,
            };
            source["cwd"].as_str().map(PathBuf::from)
        })?;
    if !roots.contains(&root) {
        return None;
    }
    let start = size.saturating_sub(TAIL as u64);
    file.seek(SeekFrom::Start(start)).ok()?;
    bytes.clear();
    file.take(TAIL as u64).read_to_end(&mut bytes).ok()?;
    let mut turns = VecDeque::new();
    let mut pending = None;
    // The first complete record after a tail seek may belong to another root.
    let mut confirmed = start == 0;
    let mut total = 0;
    for line in bytes.split(|b| *b == b'\n').skip(usize::from(start != 0)) {
        let Ok(row) = serde_json::from_slice::<Value>(line) else { continue };
        let cwd = if provider == Provider::Codex && matches!(row["type"].as_str(), Some("turn_context" | "session_meta")) {
            Some(row["payload"]["cwd"].as_str()?)
        } else {
            row["cwd"].as_str()
        };
        if let Some(cwd) = cwd {
            if Path::new(cwd) != root {
                return None;
            }
            confirmed = true;
        }
        if !confirmed {
            continue;
        }
        let Some((is_user, text)) = visible(provider, &row) else { continue };
        if is_user {
            pending = Some(text);
        } else if let Some(question) = pending.take() {
            let size = question.len() + text.len();
            if size > LIMIT {
                continue;
            }
            total += size;
            turns.push_back((question, text));
            while total > LIMIT || turns.len() > MAX_TURNS {
                let (q, a) = turns.pop_front()?;
                total -= q.len() + a.len();
            }
        }
    }
    (!turns.is_empty()).then_some((root, turns))
}

fn visible(provider: Provider, row: &Value) -> Option<(bool, String)> {
    let (user, text) = match provider {
        Provider::Codex if row["type"] == "event_msg" => {
            let p = &row["payload"];
            let user = match p["type"].as_str()? {
                "user_message" => true,
                "agent_message" if p["phase"] != "commentary" => false,
                _ => return None,
            };
            (user, p["message"].as_str()?.to_owned())
        }
        Provider::Claude if row["isSidechain"] != true && row["isMeta"] != true && row["isCompactSummary"] != true => {
            let user = match row["type"].as_str()? {
                "user" => true,
                "assistant" => false,
                _ => return None,
            };
            let content = &row["message"]["content"];
            let text = if let Some(s) = content.as_str() {
                s.to_owned()
            } else {
                let parts = content.as_array()?;
                if parts.iter().any(|p| matches!(p["type"].as_str(), Some("tool_use" | "tool_result"))) {
                    return None;
                }
                parts
                    .iter()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            (user, text)
        }
        _ => return None,
    };
    (!text.trim().is_empty() && text.len() <= LIMIT && !text.contains('\0')).then_some((user, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::islands::tests::Folder;
    use serde_json::json;

    #[test]
    fn local_history_sync_limits_roles_and_workspace_and_tracks_updates() {
        let folder = Folder::new("local-agent-sync");
        let dir = folder.0.canonicalize().unwrap();
        let root = dir.join("OzmaBot");
        let roots = vec![root.clone()];
        let codex = dir.join("sessions");
        let claude = dir.join("projects");
        let c = codex.join("2026/12/12/rollout.jsonl");
        let a = claude.join("dummy/chat.jsonl");
        let write = |path: &Path, rows: Vec<Value>| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        };
        write(
            &c,
            vec![
                json!({"type":"session_meta","payload":{"cwd":root}}),
                json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","phase":"commentary","message":"not final"}}),
                json!({"type":"event_msg","payload":{"type":"agent_message","message":"world"}}),
            ],
        );
        write(
            &a,
            vec![
                json!({"cwd":root,"type":"user","message":{"content":"test"}}),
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
        write(&a, vec![json!({"cwd":root,"type":"user","message":{"content":"in progress"}})]);
        let refreshed = scan_dirs(&codex, &claude, &roots, items);
        assert_eq!(refreshed.len(), 1);
        assert!(Arc::ptr_eq(&refreshed[0], &old));
        write(
            &c,
            vec![
                json!({"type":"session_meta","payload":{"cwd":root}}),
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
