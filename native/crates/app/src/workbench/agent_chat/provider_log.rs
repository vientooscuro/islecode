use super::{LIMIT, MAX_TURNS, Provider, agent_runtime};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader, Read, Seek},
    path::{Component, Path, PathBuf},
};

const MIB: usize = 1024 * 1024;
const MAX_RECORD: u64 = 16 * MIB as u64;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum LogState {
    Indexed(String),
    Ready,
    Busy,
    Unverified,
}

type ChatLog = (PathBuf, String, VecDeque<(String, String)>, LogState);

/// Whether `path` is one of `roots` or a folder inside one. A provider records the folder its CLI started in, which
/// is often a subfolder of the opened project, such as an app target under the repository root. Only plain
/// components count: `..` passes a lexical prefix check while naming a folder outside the root.
pub(super) fn within(path: &Path, roots: &[PathBuf]) -> bool {
    plain(path) && roots.iter().any(|root| path.starts_with(root))
}

pub(super) fn plain(path: &Path) -> bool {
    path.components().all(|part| matches!(part, Component::Prefix(_) | Component::RootDir | Component::Normal(_)))
}

pub(super) fn read_summary(provider: Provider, path: &Path, roots: &[PathBuf], size: u64) -> Option<ChatLog> {
    read_log(provider, path, roots, size, true)
}

pub(super) fn read_chat(provider: Provider, path: &Path, roots: &[PathBuf], size: u64) -> Option<ChatLog> {
    read_log(provider, path, roots, size, false)
}

pub(super) fn read_for_resume(provider: Provider, path: &Path, root: &Path, size: u64) -> Option<ChatLog> {
    read_chat(provider, path, std::slice::from_ref(&root.to_owned()), size).filter(|log| log.3 == LogState::Ready)
}

/// Opens a log without following a link to it, in its name or in its folders.
pub(super) fn open_log(path: &Path) -> Option<fs::File> {
    if path.canonicalize().ok()? != path {
        return None;
    }
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags, open};
        use std::os::unix::fs::MetadataExt;
        let file = fs::File::from(open(path, OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW, Mode::empty()).ok()?);
        (file.metadata().ok()?.nlink() == 1).then_some(file)
    }
    #[cfg(not(unix))]
    fs::File::open(path).ok()
}

fn read_log(provider: Provider, path: &Path, roots: &[PathBuf], size: u64, listing: bool) -> Option<ChatLog> {
    let mut file = open_log(path)?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() < size {
        return None;
    }
    let (root, id) = identity(&mut file, provider)?;
    let stem = path.file_stem()?.to_str()?;
    // A subfolder must not be a link: the CLI resumes in it, and a link could lead out of the trusted root.
    if !within(&root, roots)
        || (!roots.contains(&root) && root.canonicalize().ok().as_ref() != Some(&root))
        || !agent_runtime::valid_id(&id)
        || !(stem == id || (provider == Provider::Codex && stem.strip_suffix(&id).is_some_and(|prefix| prefix.ends_with('-'))))
    {
        return None;
    }
    // Large sessions can have hundreds of MiB of tool output between the
    // question and its answer. The picker needs only the first prompt. Opening
    // a chat streams complete records so even a hidden cwd change is detected.
    let title_only = listing && size > MIB as u64;
    let limit = if title_only { size.min(4 * MIB as u64) } else { size };
    file.rewind().ok()?;
    let reader = BufReader::new((&mut file).take(limit));
    let (turns, mut state) = messages(reader, provider, &root, &id, title_only)?;
    // CLI logs are append-only. The captured prefix remains useful for display
    // while the writer runs, but must never authorize resuming a newer log.
    let current = file.metadata().ok()?.len();
    if current < size {
        return None;
    }
    if current != size && state == LogState::Ready {
        state = LogState::Busy;
    }
    if listing && turns.is_empty() && state == LogState::Busy {
        return None;
    }
    Some((root, id, turns, state))
}

pub(super) fn chat_title(provider: Provider, question: &str) -> String {
    // Codex puts attachment paths before the prompt. Keep them in the
    // transcript, but make the user's request searchable in the picker.
    let question = if provider == Provider::Codex && question.trim_start().starts_with("# Files mentioned by the user:") {
        question
            .split_once("\n## My request:")
            .map(|(_, body)| body.trim())
            .filter(|body| !body.is_empty())
            .unwrap_or(question)
    } else {
        question
    };
    question
        .split_whitespace()
        .flat_map(|word| std::iter::once(' ').chain(word.chars()))
        .skip(1)
        .take(72)
        .collect()
}

// Most candidates belong to other projects. Stop at the identity record and
// skip large fields such as base instructions without building a JSON tree.
fn identity(file: &mut fs::File, provider: Provider) -> Option<(PathBuf, String)> {
    #[derive(serde::Deserialize)]
    struct Header {
        #[serde(rename = "type")]
        kind: Option<String>,
        cwd: Option<PathBuf>,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        payload: Option<Meta>,
    }
    #[derive(serde::Deserialize)]
    struct Meta {
        cwd: PathBuf,
        id: String,
        source: Option<Value>,
        thread_source: Option<String>,
    }
    for line in BufReader::new(file.take(128 * 1024)).split(b'\n') {
        let Ok(row) = serde_json::from_slice::<Header>(&line.ok()?) else { continue };
        match provider {
            Provider::Codex if row.kind.as_deref() == Some("session_meta") => {
                let meta = row.payload?;
                if meta.thread_source.as_deref() == Some("subagent") || meta.source.is_some_and(|s| s.get("subagent").is_some()) {
                    return None;
                }
                return Some((meta.cwd, meta.id));
            }
            Provider::Claude => {
                if let (Some(root), Some(id)) = (row.cwd, row.session_id) {
                    return Some((root, id));
                }
            }
            _ => {}
        }
    }
    None
}

fn messages(
    mut reader: impl BufRead,
    provider: Provider,
    root: &Path,
    id: &str,
    title_only: bool,
) -> Option<(VecDeque<(String, String)>, LogState)> {
    let mut turns = VecDeque::new();
    let mut pending = None;
    let mut confirmed = false;
    let mut at_root = false;
    let mut unverified = false;
    let mut total = 0;
    let mut aborted = false;
    let mut running = false;
    let mut incomplete = false;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut reader).take(MAX_RECORD).read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            break;
        }
        if n as u64 == MAX_RECORD && !line.ends_with(b"\n") {
            return None;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else {
            incomplete |= !line.iter().all(u8::is_ascii_whitespace);
            continue;
        };
        match provider {
            Provider::Codex => {
                if row["type"] == "session_meta" && row["payload"]["id"] != id {
                    return None;
                }
                let cwd = if matches!(row["type"].as_str(), Some("turn_context" | "session_meta")) {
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
                if !confirmed || row["type"] != "event_msg" {
                    continue;
                }
                match row["payload"]["type"].as_str() {
                    Some("task_started") => running = true,
                    Some("task_complete" | "turn_aborted") => {
                        aborted = row["payload"]["type"] == "turn_aborted";
                        running = false;
                        pending = None;
                    }
                    _ => {}
                }
            }
            Provider::Claude => {
                let identified = row["sessionId"] == id;
                if !identified && !row["sessionId"].is_null() {
                    return None;
                }
                // The first project and UUID identify the session. Later cwd values
                // track the shell, including temporary directories and worktrees.
                let cwd = row["cwd"].as_str().map(Path::new);
                if !confirmed {
                    if !identified || cwd.is_none() {
                        continue;
                    }
                    if cwd != Some(root) {
                        return None;
                    }
                    confirmed = true;
                    at_root = true;
                }
                if row["isSidechain"] == true || row["isMeta"] == true || row["isCompactSummary"] == true {
                    continue;
                }
                if let Some(cwd) = cwd {
                    at_root = cwd == root;
                }
                if !at_root && !identified && (cwd.is_some() || matches!(row["type"].as_str(), Some("user" | "assistant"))) {
                    unverified = true;
                    pending = None;
                    continue;
                }
                match row["type"].as_str() {
                    Some("user") if row["interruptedByCancel"] == true => {
                        aborted = true;
                        running = false;
                        pending = None;
                        continue;
                    }
                    Some("user") => running = true,
                    Some("assistant") => {
                        let message = &row["message"];
                        // Older completed records omit stop_reason. An explicit null
                        // is a partial reply and cannot finish a pending question.
                        if message["stop_reason"] == "tool_use" || message.get("stop_reason").is_some_and(Value::is_null) {
                            running = true;
                            continue;
                        }
                    }
                    _ => continue,
                }
            }
        }
        let Some((is_user, text)) = visible(provider, &row) else { continue };
        if provider == Provider::Claude && !is_user {
            running = false;
        }
        if is_user {
            if title_only {
                return Some((turns, LogState::Indexed(chat_title(provider, &text))));
            }
            pending = Some(text);
        } else if let Some(question) = pending.take() {
            let mut question = question;
            let mut text = text;
            if question.len() + text.len() > LIMIT {
                shorten(&mut question, LIMIT / 2);
                shorten(&mut text, LIMIT - question.len());
            }
            let size = question.len() + text.len();
            total += size;
            turns.push_back((question, text));
            while total > LIMIT || turns.len() > MAX_TURNS {
                let (q, a) = turns.pop_front()?;
                total -= q.len() + a.len();
            }
        }
    }
    let state = if unverified {
        LogState::Unverified
    } else if running || pending.is_some() || incomplete {
        LogState::Busy
    } else {
        LogState::Ready
    };
    (aborted || !turns.is_empty() || pending.is_some()).then_some((turns, state))
}

fn shorten(text: &mut String, max: usize) {
    if text.len() > max {
        text.truncate(text.floor_char_boundary(max - 3));
        text.push('…');
    }
}

fn visible(provider: Provider, row: &Value) -> Option<(bool, String)> {
    let (user, text) = match provider {
        Provider::Codex => {
            let p = &row["payload"];
            if p["type"] == "item_completed" {
                let item = &p["item"];
                let user = match item["type"].as_str()? {
                    "UserMessage" => true,
                    "AgentMessage" if item["phase"] != "commentary" => false,
                    _ => return None,
                };
                let text = item["content"]
                    .as_array()?
                    .iter()
                    .filter(|block| matches!(block["type"].as_str(), Some("text" | "Text")))
                    .filter_map(|block| block["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                (user, text)
            } else {
                let user = match p["type"].as_str()? {
                    "user_message" => true,
                    "agent_message" if p["phase"] != "commentary" => false,
                    _ => return None,
                };
                (user, p["message"].as_str()?.to_owned())
            }
        }
        Provider::Claude => {
            let user = row["type"] == "user";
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
    };
    (!text.trim().is_empty() && !text.contains('\0')).then_some((user, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::islands::tests::Folder;
    use serde_json::json;

    #[test]
    fn provider_history_displays_a_growing_log_but_only_resumes_the_current_version() {
        let folder = Folder::new("agent-provider-append");
        let root = folder.0.canonicalize().unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("{id}.jsonl"));
        let rows = [
            json!({"type":"session_meta","payload":{"cwd":root,"id":id}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"one"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"first"}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"two"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"second"}}),
        ];
        let lines = rows.map(|row| row.to_string());
        let captured = lines[..3].join("\n").len() as u64;
        let data = lines.join("\n");
        fs::write(&path, &data).unwrap();
        let roots = std::slice::from_ref(&root);
        let (_, _, turns, state) = read_chat(Provider::Codex, &path, roots, captured).unwrap();
        assert_eq!(turns, [("one".into(), "first".into())]);
        assert_eq!(state, LogState::Busy);
        assert!(read_for_resume(Provider::Codex, &path, &root, captured).is_none());
        let current = data.len() as u64;
        assert_eq!(read_for_resume(Provider::Codex, &path, &root, current).unwrap().2.len(), 2);
        assert!(read_chat(Provider::Codex, &path, roots, current + 1).is_none());
    }

    #[test]
    fn provider_history_recovers_questions_before_large_tool_output() {
        let folder = Folder::new("agent-provider-long");
        let root = folder.0.canonicalize().unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("{id}.jsonl"));
        for provider in [Provider::Claude, Provider::Codex] {
            let rows = match provider {
                Provider::Claude => vec![
                    json!({"type":"user","cwd":root,"sessionId":id,"message":{"content":"question"}}),
                    json!({"type":"assistant","cwd":root,"sessionId":id,"message":{"stop_reason":"tool_use","content":[{"type":"text","text":"working"}]}}),
                    json!({"type":"user","cwd":root,"sessionId":id,"message":{"content":[{"type":"tool_result","content":"x".repeat(MIB)}]}}),
                    json!({"type":"assistant","cwd":root,"sessionId":id,"message":{"stop_reason":"end_turn","content":[{"type":"text","text":"answer"}]}}),
                ],
                Provider::Codex => vec![
                    json!({"type":"session_meta","payload":{"cwd":root,"id":id}}),
                    json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"question"}]}}}),
                    json!({"type":"response_item","payload":{"type":"function_call_output","output":"x".repeat(MIB)}}),
                    json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","phase":"final_answer","content":[{"type":"Text","text":"answer"}]}}}),
                    json!({"type":"event_msg","payload":{"type":"task_complete"}}),
                ],
            };
            let data = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
            fs::write(&path, &data).unwrap();
            let size = data.len() as u64;
            let summary = read_summary(provider, &path, std::slice::from_ref(&root), size).unwrap();
            assert_eq!(summary.3, LogState::Indexed("question".into()));
            assert!(summary.2.is_empty());
            let preview = read_chat(provider, &path, std::slice::from_ref(&root), size).expect("completed turn");
            assert_eq!(preview.2, [("question".into(), "answer".into())]);
            assert_eq!(preview.3, LogState::Ready);
            assert_eq!(read_for_resume(provider, &path, &root, size), Some(preview));
        }
    }

    #[test]
    fn claude_keeps_unidentified_messages_outside_the_project_out_of_resume() {
        let folder = Folder::new("agent-provider-cwd");
        let root = folder.0.canonicalize().unwrap();
        let other = root.join("other");
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("{id}.jsonl"));
        let rows = [
            json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"question"}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"content":"answer"}}),
            json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"interrupted"}}),
            json!({"cwd":other,"type":"assistant","message":{"content":"private"}}),
            json!({"sessionId":id,"cwd":other,"type":"user","message":{"content":"another question"}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","isSidechain":true,"message":{"content":"sidechain"}}),
            json!({"sessionId":id,"cwd":root,"type":"user","isMeta":true,"message":{"content":"metadata"}}),
            json!({"sessionId":id,"cwd":root,"type":"user","isCompactSummary":true,"message":{"content":"summary"}}),
            json!({"type":"assistant","message":{"content":"private"}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"content":"orphan"}}),
            json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"back"}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"content":"local"}}),
        ];
        let data = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        fs::write(&path, &data).unwrap();
        let size = data.len() as u64;
        let preview = read_chat(Provider::Claude, &path, std::slice::from_ref(&root), size).expect("local preview");
        assert_eq!(preview.2, [("question".into(), "answer".into()), ("back".into(), "local".into())]);
        assert_eq!(preview.3, LogState::Unverified);
        assert!(read_for_resume(Provider::Claude, &path, &root, size).is_none());
        assert!(read_chat(Provider::Claude, &path, &[other], size).is_none());
    }

    #[test]
    fn claude_tracks_active_turns_and_cancellation_across_directories() {
        let id = "12345678-1234-1234-1234-123456789abc";
        let root = Path::new("project");
        let mut log = Vec::new();
        let mut append = |row: Value| {
            serde_json::to_writer(&mut log, &row).unwrap();
            log.push(b'\n');
            messages(&log[..], Provider::Claude, root, id, false).unwrap()
        };
        append(json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"first"}}));
        let (turns, state) = append(json!({"sessionId":id,"cwd":"worktree","type":"assistant","message":{"stop_reason":"end_turn","content":"done"}}));
        assert_eq!(state, LogState::Ready);
        assert_eq!(turns, [("first".into(), "done".into())]);
        for row in [
            json!({"sessionId":id,"cwd":"worktree","type":"user","message":{"content":"second"}}),
            json!({"sessionId":id,"cwd":"worktree","type":"assistant","message":{"stop_reason":"tool_use","content":"working"}}),
            json!({"sessionId":id,"cwd":"temporary","type":"user","message":{"content":[{"type":"tool_result","content":"output"}]}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"stop_reason":null,"content":"partial"}}),
            json!({"sessionId":id,"cwd":root,"type":"assistant","isSidechain":true,"message":{"stop_reason":"end_turn","content":"nested"}}),
        ] {
            let (current, state) = append(row);
            assert_eq!(state, LogState::Busy);
            assert_eq!(current, turns);
        }
        let cancel = json!({"sessionId":id,"cwd":root,"type":"user","interruptedByCancel":true,
            "message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}});
        assert_eq!(append(cancel), (turns, LogState::Ready));
        let draft = json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"[Request interrupted by user]"}});
        assert_eq!(append(draft).1, LogState::Busy);
    }

    #[test]
    fn shared_log_checks_identity_and_tracks_unfinished_turns() {
        let folder = Folder::new("agent-provider-log");
        let root = folder.0.canonicalize().unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("rollout-test-{id}.jsonl"));
        let read = |rows: &[Value]| {
            let data = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
            fs::write(&path, &data).unwrap();
            read_chat(Provider::Codex, &path, std::slice::from_ref(&root), data.len() as u64)
        };
        let mut rows = vec![
            json!({"type":"session_meta","payload":{"cwd":root,"id":id}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"q"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"a"}}),
            json!({"type":"event_msg","payload":{"type":"task_started"}}),
        ];
        assert_eq!(read(&rows).unwrap().3, LogState::Busy);
        rows.push(json!({"type":"event_msg","payload":{"type":"turn_aborted"}}));
        assert_eq!(read(&rows).unwrap().3, LogState::Ready);
        let interrupted = read(&[rows[0].clone(), rows[1].clone(), rows[4].clone()]).unwrap();
        assert!(interrupted.2.is_empty() && interrupted.3 == LogState::Ready);
        rows.extend([
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"next"}]}}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","phase":"final_answer","content":[{"type":"Text","text":"done"}]}}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"done"}}),
            json!({"type":"event_msg","payload":{"type":"task_complete"}}),
        ]);
        let (_, _, turns, state) = read(&rows).unwrap();
        assert_eq!(state, LogState::Ready);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[1], ("next".into(), "done".into()));
        rows[0]["payload"]["id"] = json!("12345678-1234-1234-1234-123456789def");
        assert!(read(&rows).is_none());
    }

    #[test]
    fn shared_resume_checks_the_hidden_prefix_and_bounds_large_answers() {
        let folder = Folder::new("agent-provider-prefix");
        let root = folder.0.canonicalize().unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("{id}.jsonl"));
        for cwd in [root.clone(), root.join("other")] {
            let rows = [
                json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"first"}}),
                json!({"sessionId":id,"cwd":cwd,"type":"assistant","message":{"content":"early"}}),
                json!({"type":"progress","data":"x".repeat(MIB)}),
                json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"later"}}),
                json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"content":"中".repeat(LIMIT)}}),
            ];
            let data = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
            fs::write(&path, &data).unwrap();
            let size = data.len() as u64;
            let preview = read_chat(Provider::Claude, &path, std::slice::from_ref(&root), size).unwrap();
            assert!(preview.2[0].1.ends_with('…'));
            assert_eq!(preview.3, LogState::Ready);
            assert_eq!(read_for_resume(Provider::Claude, &path, &root, size), Some(preview));
            assert!(read_for_resume(Provider::Claude, &path, &root.join("other"), size).is_none());
        }
    }

    #[test]
    fn shared_log_rejects_mixed_claude_sessions() {
        let folder = Folder::new("agent-provider-mixed");
        let root = folder.0.canonicalize().unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let path = root.join(format!("{id}.jsonl"));
        let question = json!({"cwd":root,"sessionId":id,"type":"user","message":{"content":"q"}});
        let answer = json!({"sessionId":id,"type":"assistant","message":{"content":"a"}});
        let mut next = question.clone();
        let read = |next: &Value| {
            let data = format!("{question}\n{answer}\n{next}");
            fs::write(&path, &data).unwrap();
            read_chat(Provider::Claude, &path, std::slice::from_ref(&root), data.len() as u64)
        };
        assert_eq!(read(&next).unwrap().3, LogState::Busy);
        next["sessionId"] = json!("12345678-1234-1234-1234-123456789def");
        assert!(read(&next).is_none());
    }
}
