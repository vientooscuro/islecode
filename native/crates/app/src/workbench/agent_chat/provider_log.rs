use super::{LIMIT, MAX_TURNS, Provider, agent_runtime};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const TAIL: usize = 1024 * 1024;
type ChatLog = (PathBuf, String, VecDeque<(String, String)>, bool);

pub(super) fn read_chat(provider: Provider, path: &Path, roots: &[PathBuf], size: u64) -> Option<ChatLog> {
    read_log(provider, path, roots, size, false)
}

pub(super) fn read_for_resume(provider: Provider, path: &Path, root: &Path, size: u64) -> Option<ChatLog> {
    read_log(provider, path, std::slice::from_ref(&root.to_owned()), size, true)
}

fn read_log(provider: Provider, path: &Path, roots: &[PathBuf], size: u64, verify: bool) -> Option<ChatLog> {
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
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() != size {
        return None;
    }
    let mut bytes = Vec::new();
    (&mut file).take(128 * 1024).read_to_end(&mut bytes).ok()?;
    let (root, id) = bytes
        .split(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
        .find_map(|record| {
            let source = match provider {
                Provider::Codex if record["type"] == "session_meta" => &record["payload"],
                Provider::Claude => &record,
                _ => return None,
            };
            let id = match provider {
                Provider::Codex => source["id"].as_str()?,
                Provider::Claude => source["sessionId"].as_str()?,
            };
            Some((PathBuf::from(source["cwd"].as_str()?), id.to_owned()))
        })?;
    let stem = path.file_stem()?.to_str()?;
    if !roots.contains(&root)
        || !agent_runtime::valid_id(&id)
        || !(stem == id || (provider == Provider::Codex && stem.strip_suffix(&id).is_some_and(|prefix| prefix.ends_with('-'))))
    {
        return None;
    }
    let start = size.saturating_sub(TAIL as u64);
    if verify && start > 0 {
        // Resume loads older context too. Check the prefix without retaining message bodies.
        file.seek(SeekFrom::Start(0)).ok()?;
        verify_prefix(&mut file, start, provider, &root, &id)?;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    bytes.clear();
    (&mut file).take(TAIL as u64).read_to_end(&mut bytes).ok()?;
    let mut turns = VecDeque::new();
    let mut pending = None;
    // The first complete record after a tail seek may belong to another root.
    let mut confirmed = start == 0;
    let mut total = 0;
    let mut aborted = false;
    let mut running = false;
    let mut incomplete = false;
    for line in bytes.split(|b| *b == b'\n').skip(usize::from(start != 0)) {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            incomplete |= !line.is_empty();
            continue;
        };
        match provider {
            Provider::Codex if row["type"] == "session_meta" && row["payload"]["id"] != id => return None,
            Provider::Claude if !row["sessionId"].is_null() && row["sessionId"] != id => return None,
            _ => {}
        }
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
        if provider == Provider::Codex && row["type"] == "event_msg" {
            match row["payload"]["type"].as_str() {
                Some("task_started") => running = true,
                Some("task_complete" | "turn_aborted") => {
                    aborted = row["payload"]["type"] == "turn_aborted";
                    running = false;
                    pending = None;
                }
                _ => {}
            }
        } else if provider == Provider::Claude && row["isSidechain"] != true && row["isMeta"] != true {
            match row["type"].as_str() {
                Some("user") => running = true,
                Some("assistant") => running = row["message"]["stop_reason"] == "tool_use",
                _ => {}
            }
        }
        let Some((is_user, text)) = visible(provider, &row) else { continue };
        if is_user {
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
    if file.metadata().ok()?.len() != size {
        return None;
    }
    (aborted || !turns.is_empty()).then_some((root, id, turns, running || pending.is_some() || incomplete))
}

fn shorten(text: &mut String, max: usize) {
    if text.len() > max {
        text.truncate(text.floor_char_boundary(max - 3));
        text.push('…');
    }
}

fn verify_prefix(file: &mut fs::File, start: u64, provider: Provider, root: &Path, id: &str) -> Option<()> {
    use std::io::{BufRead, BufReader};
    #[derive(serde::Deserialize)]
    struct Record {
        cwd: Option<PathBuf>,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        #[serde(rename = "type")]
        kind: Option<String>,
        payload: Option<serde_json::Value>,
    }
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut offset = 0;
    while offset <= start {
        line.clear();
        let n = (&mut reader).take(16 * 1024 * 1024).read_until(b'\n', &mut line).ok()?;
        if n == 0 || !line.ends_with(b"\n") {
            return None;
        }
        offset += n as u64;
        let record: Record = serde_json::from_slice(&line).ok()?;
        if record.cwd.as_deref().is_some_and(|cwd| cwd != root) {
            return None;
        }
        match provider {
            Provider::Codex if matches!(record.kind.as_deref(), Some("session_meta" | "turn_context")) => {
                let p = record.payload?;
                if Path::new(p["cwd"].as_str()?) != root || (record.kind.as_deref() == Some("session_meta") && p["id"] != id) {
                    return None;
                }
            }
            Provider::Claude if record.session_id.as_deref().is_some_and(|other| other != id) => return None,
            _ => {}
        }
    }
    Some(())
}

fn visible(provider: Provider, row: &Value) -> Option<(bool, String)> {
    let (user, text) = match provider {
        Provider::Codex if row["type"] == "event_msg" => {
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
    (!text.trim().is_empty() && !text.contains('\0')).then_some((user, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::islands::tests::Folder;
    use serde_json::json;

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
        assert!(read(&rows).unwrap().3);
        rows.push(json!({"type":"event_msg","payload":{"type":"turn_aborted"}}));
        assert!(!read(&rows).unwrap().3);
        let interrupted = read(&[rows[0].clone(), rows[1].clone(), rows[4].clone()]).unwrap();
        assert!(interrupted.2.is_empty() && !interrupted.3);
        rows.extend([
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"next"}]}}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","phase":"final_answer","content":[{"type":"Text","text":"done"}]}}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"done"}}),
            json!({"type":"event_msg","payload":{"type":"task_complete"}}),
        ]);
        let (_, _, turns, busy) = read(&rows).unwrap();
        assert!(!busy);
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
                json!({"type":"progress","data":"x".repeat(TAIL)}),
                json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"later"}}),
                json!({"sessionId":id,"cwd":root,"type":"assistant","message":{"content":"中".repeat(LIMIT)}}),
            ];
            let data = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
            fs::write(&path, &data).unwrap();
            let size = data.len() as u64;
            let preview = read_chat(Provider::Claude, &path, std::slice::from_ref(&root), size).unwrap();
            assert!(preview.2[0].1.ends_with('…'));
            assert_eq!(read_for_resume(Provider::Claude, &path, &root, size).is_some(), cwd == root);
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
        assert!(read(&next).unwrap().3);
        next["sessionId"] = json!("12345678-1234-1234-1234-123456789def");
        assert!(read(&next).is_none());
    }
}
