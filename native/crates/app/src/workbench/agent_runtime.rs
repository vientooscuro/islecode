//! One chat turn on a worker thread. The prompt goes only to stdin, never to argv or a shell.
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::Value;

#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub(super) enum Provider {
    Codex,
    Claude,
}

const MAX_LINE: usize = 2 * 1024 * 1024;
const MAX_REPLY: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(600);

impl Provider {
    fn command(self) -> Result<Command, String> {
        let (name, args): (_, &[&str]) = match self {
            Self::Codex => (
                "codex",
                &[
                    "exec",
                    "--ignore-user-config",
                    "--ignore-rules",
                    "--disable",
                    "hooks",
                    "--disable",
                    "shell_tool",
                    "--no-subagents",
                    "--sandbox",
                    "read-only",
                    "--skip-git-repo-check",
                    "--ephemeral",
                    "--json",
                    "-",
                ],
            ),
            Self::Claude => (
                "claude",
                &[
                    "-p",
                    "--safe-mode",
                    "--tools",
                    "",
                    "--disable-slash-commands",
                    "--strict-mcp-config",
                    "--permission-mode",
                    "dontAsk",
                    "--no-session-persistence",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--include-partial-messages",
                ],
            ),
        };
        // GUI launches on macOS often lack Homebrew and the user's local bin directory on PATH.
        let mut dirs = Vec::new();
        if let Some(home) = crate::home_dir().filter(|dir| dir.is_absolute()) {
            dirs.push(home.join(".local/bin"));
            #[cfg(windows)]
            dirs.push(home.join("AppData/Local/Microsoft/WinGet/Links"));
        }
        #[cfg(unix)]
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        let binary = dirs
            .iter()
            .map(|dir| dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
            .find(|path| path.is_file())
            .ok_or_else(|| format!("{self:?} CLI not found. Install {name} in ~/.local/bin and sign in."))?;
        let mut command = Command::new(binary);
        command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        exthost::hide_console(&mut command);
        Ok(command)
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Result<Self, String> {
        let nonce = getrandom::u64().map_err(|e| e.to_string())?;
        let path = std::env::temp_dir().join(format!("islecode-chat-{nonce:x}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Running(Child, bool);

impl Drop for Running {
    fn drop(&mut self) {
        if !self.1 {
            crate::git_command::stop_process_group(&mut self.0);
        }
    }
}

pub(super) fn run(provider: Provider, prompt: String, cancel: Arc<AtomicBool>, mut emit: impl FnMut(String)) -> Result<(), String> {
    if prompt.len() > 1024 * 1024 {
        return Err("Prompt exceeds 1 MiB. Start a new chat or shorten the selection.".into());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("Stopped".into());
    }
    let scratch = Scratch::new()?;
    let mut child = Running(
        provider
            .command()?
            .current_dir(&scratch.0)
            .spawn()
            .map_err(|e| format!("Could not start {provider:?}: {e}"))?,
        false,
    );
    let mut input = child.0.stdin.take().unwrap();
    let output = child.0.stdout.take().unwrap();
    // Neither pipe may block cancellation, including when a CLI stalls before consuming stdin.
    let (tx, rx) = mpsc::sync_channel(8);
    let errors = tx.clone();
    thread::Builder::new()
        .spawn(move || {
            if input.write_all(prompt.as_bytes()).is_err() {
                let _ = errors.send(Err("Could not deliver the prompt. Check the installed CLI version."));
            }
        })
        .map_err(|e| e.to_string())?;
    thread::Builder::new()
        .spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut line = String::new();
                match reader.by_ref().take(MAX_LINE as u64 + 1).read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) if line.len() <= MAX_LINE => {
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    _ => {
                        let _ = tx.send(Err("Invalid or oversized CLI event"));
                        break;
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;

    let started = Instant::now();
    let mut completed = false;
    let mut bytes = 0;
    let tick = Duration::from_millis(50);
    let failed = || format!("{provider:?} request failed. Check the CLI version and sign-in status.");
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Stopped".into());
        }
        if started.elapsed() > TIMEOUT {
            return Err(format!("{provider:?} request timed out."));
        }
        match rx.recv_timeout(tick) {
            Ok(line) => {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let event: Value = serde_json::from_str(&line).map_err(|_| format!("Unexpected {provider:?} CLI output."))?;
                completed |= match provider {
                    Provider::Codex => event["type"] == "turn.completed",
                    Provider::Claude => event["type"] == "result" && event["is_error"] == false,
                };
                if let Some(text) = delta(provider, &event, bytes > 0).map_err(|_| failed())?.filter(|s| !s.is_empty()) {
                    bytes += text.len();
                    if bytes > MAX_REPLY {
                        return Err("Reply exceeds 512 KiB.".into());
                    }
                    emit(text.to_owned());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => match child.0.try_wait().map_err(|e| e.to_string())? {
                Some(status) => {
                    child.1 = true;
                    return if status.success() && completed && bytes > 0 { Ok(()) } else { Err(failed()) };
                }
                None => thread::sleep(tick),
            },
        }
    }
}

fn delta(provider: Provider, event: &Value, emitted: bool) -> Result<Option<&str>, ()> {
    match (provider, event["type"].as_str().unwrap_or_default()) {
        (Provider::Codex, "turn.failed") => Err(()),
        (Provider::Codex, "item.completed") if event["item"]["type"] == "agent_message" => Ok(event["item"]["text"].as_str()),
        (Provider::Claude, "stream_event") if event["event"]["delta"]["type"] == "text_delta" => Ok(event["event"]["delta"]["text"].as_str()),
        (Provider::Claude, "result") if event["is_error"] == true => Err(()),
        // Claude repeats the full response after streaming, but some models only supply this final result.
        (Provider::Claude, "result") if !emitted => Ok(event["result"].as_str()),
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_only_emits_completed_agent_messages() {
        let mut event = json!({"type":"item.started","item":{"type":"agent_message","text":"answer"}});
        assert_eq!(delta(Provider::Codex, &event, false), Ok(None));
        event["type"] = json!("item.completed");
        assert_eq!(delta(Provider::Codex, &event, false), Ok(Some("answer")));
        event["item"]["type"] = json!("reasoning");
        assert_eq!(delta(Provider::Codex, &event, false), Ok(None));
        assert!(delta(Provider::Codex, &json!({"type":"turn.failed"}), true).is_err());
    }

    #[test]
    fn claude_result_falls_back_without_repeating_streamed_text() {
        let event = json!({"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hello"}}});
        assert_eq!(delta(Provider::Claude, &event, false), Ok(Some("hello")));
        let result = json!({"type":"result","result":"hello"});
        assert_eq!(delta(Provider::Claude, &result, true), Ok(None));
        assert_eq!(delta(Provider::Claude, &result, false), Ok(Some("hello")));
        assert!(delta(Provider::Claude, &json!({"type":"result","is_error":true,"result":"error"}), false).is_err());
    }
}
