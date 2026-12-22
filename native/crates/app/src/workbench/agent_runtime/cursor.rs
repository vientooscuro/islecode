//! Cursor has no flag that turns its tools off, so each request runs on a configuration of its own that denies all of
//! them, in the read-only `ask` mode and in Cursor's sandbox. A tool that runs all the same ends the request. Nothing
//! is resumed: the chat goes along with each question, and what the CLI stored is removed with the folder.
use super::*;
use serde_json::json;

const LIST_TIMEOUT: Duration = Duration::from_secs(20);
/// These only look, and the configuration denies them. Any other tool, also one this list does not know, ends the request.
const LOOKING: [&str; 6] = ["read", "ls", "glob", "grep", "semSearch", "readLints"];
/// These change the agent's own notes alone.
const NOTES: [&str; 3] = ["updateTodos", "readTodos", "todoWrite"];

/// The configuration, the data and the empty workspace of one request.
pub(super) struct Home(PathBuf);

impl Home {
    pub(super) fn new(scratch: &Scratch) -> Result<Self, String> {
        let home = Self(scratch.0.join("cursor"));
        let failed = |_| "Could not prepare the Cursor configuration.".to_owned();
        std::fs::create_dir(&home.0).map_err(failed)?;
        for dir in ["config", "data", "work"] {
            std::fs::create_dir(home.0.join(dir)).map_err(failed)?;
        }
        let config = json!({
            "version": 1,
            "approvalMode": "allowlist",
            "permissions": { "allow": [], "deny": ["Shell(*)", "Read(*)", "Write(*)", "WebFetch(*)", "Mcp(*:*)"] },
            "sandbox": { "mode": "enabled" },
        });
        std::fs::write(home.0.join("config/cli-config.json"), config.to_string()).map_err(failed)?;
        Ok(home)
    }

    pub(super) fn apply(&self, cmd: &mut Command) {
        cmd.current_dir(self.0.join("work"))
            .env("CURSOR_CONFIG_DIR", self.0.join("config"))
            .env("CURSOR_DATA_DIR", self.0.join("data"));
    }

    pub(super) fn chat_args(&self, cmd: &mut Command, model: Option<&str>) {
        self.apply(cmd);
        cmd.args(["--print", "--mode", "ask", "--sandbox", "enabled", "--trust"]);
        cmd.arg("--workspace").arg(self.0.join("work"));
        cmd.args(["--output-format", "stream-json", "--stream-partial-output"]);
        if let Some(model) = model {
            cmd.args(["--model", model]);
        }
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The new text of an event. Cursor repeats a part it streamed before each tool, with the ID of the model call, and at
/// the end, without a time.
pub(super) fn text(event: &Value) -> Option<&str> {
    (event["type"] == "assistant" && event["timestamp_ms"].is_number() && event["model_call_id"].is_null())
        .then(|| event["message"]["content"][0]["text"].as_str())
        .flatten()
}

/// Refuses an event of a tool that Cursor ran itself.
pub(super) fn check_tool(event: &Value) -> Result<(), String> {
    if event["type"] != "tool_call" {
        return Ok(());
    }
    let calls = event["tool_call"].as_object();
    let call = calls.and_then(|calls| calls.iter().find_map(|(key, call)| Some((key.strip_suffix("ToolCall")?, call))));
    let (name, call) = call.unwrap_or(("unknown", &Value::Null));
    let ran = !call["result"]["success"].is_null();
    if NOTES.contains(&name) || (LOOKING.contains(&name) && !ran) {
        return Ok(());
    }
    let name: String = name.chars().filter(char::is_ascii_alphanumeric).take(40).collect();
    Err(format!("Cursor used a tool of its own ({name}), which this chat does not allow. The request was stopped."))
}

/// `auto - Auto (current)` lines after a title.
fn parse(list: &str) -> Vec<Model> {
    let mut models: Vec<Model> = Vec::new();
    for (id, name) in list.lines().filter_map(|line| line.trim().split_once(" - ")) {
        let id = id.trim();
        if !valid_model(id) || models.iter().any(|known| known.id == id) {
            continue;
        }
        let name = name.trim().trim_end_matches("(current)").trim_end_matches("(default)").trim();
        models.push(Model {
            id: id.to_owned(),
            name: name.chars().filter(|c| !c.is_control()).take(60).collect(),
            description: String::new(),
            generation: Generation::Latest,
            // The level is a part of the model's ID.
            efforts: Vec::new(),
        });
    }
    models
}

/// The models of the account, which the CLI asks its server for.
pub(super) fn models(cli: &Cli) -> Result<Vec<Model>, String> {
    let scratch = Scratch::new(&exthost::main_thread_storage::generate_uuid().replace('-', ""))?;
    let home = Home::new(&scratch)?;
    let mut cmd = Command::new(Provider::Cursor.executable(cli)?.0);
    cmd.arg("--list-models");
    home.apply(&mut cmd);
    crate::git_command::prepare(&mut cmd);
    crate::git_command::run_to_end(cmd, "Cursor CLI", Vec::new(), Some(LIST_TIMEOUT), 512 * 1024)
        .ok()
        .map(|(out, _)| parse(&String::from_utf8_lossy(&out)))
        .filter(|models| !models.is_empty())
        .ok_or_else(|| "Cursor's models are unavailable. Run cursor-agent login in a terminal, or enter a model.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_new_text_counts() {
        let mut event = json!({"type":"assistant","timestamp_ms":1,"message":{"content":[{"type":"text","text":"Hi"}]}});
        assert_eq!(text(&event), Some("Hi"));
        event["model_call_id"] = json!("call");
        assert_eq!(text(&event), None, "the repeated part before a tool");
        let whole = json!({"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]}});
        assert_eq!(text(&whole), None, "the repeated answer at the end");
    }

    #[test]
    fn a_tool_that_runs_ends_the_request() {
        let call = |name: &str, call: Value| json!({"type":"tool_call","tool_call":{"toolCallId":"1", name:call}});
        assert!(check_tool(&json!({"type":"assistant"})).is_ok());
        assert!(check_tool(&call("readToolCall", json!({"args":{}}))).is_ok());
        assert!(check_tool(&call("readToolCall", json!({"result":{"rejected":{}}}))).is_ok());
        assert!(check_tool(&call("updateTodosToolCall", json!({"result":{"success":{}}}))).is_ok());
        assert!(check_tool(&call("readToolCall", json!({"result":{"success":{}}}))).is_err());
        for name in ["editToolCall", "shellToolCall", "mcpToolCall", "newToolCall", "function"] {
            assert!(check_tool(&call(name, json!({"args":{}}))).is_err(), "{name}");
        }
    }

    #[test]
    fn the_configuration_denies_every_tool_and_goes_with_the_request() {
        let scratch = Scratch::new(&exthost::main_thread_storage::generate_uuid().replace('-', "")).unwrap();
        let home = Home::new(&scratch).unwrap();
        let path = home.0.clone();
        let config: Value = serde_json::from_slice(&std::fs::read(path.join("config/cli-config.json")).unwrap()).unwrap();
        assert_eq!(config["permissions"]["allow"], json!([]));
        assert_eq!(config["permissions"]["deny"].as_array().unwrap().len(), 5);
        let mut cmd = Command::new("cursor-agent");
        home.chat_args(&mut cmd, Some("auto"));
        let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert!(args.windows(2).any(|pair| pair == ["--mode", "ask"]) && args.windows(2).any(|pair| pair == ["--sandbox", "enabled"]));
        assert!(!args.iter().any(|arg| ["--force", "--yolo", "--approve-mcps", "--auto-review"].contains(arg)));
        assert_eq!(cmd.get_current_dir(), Some(path.join("work").as_path()));
        assert!(cmd.get_envs().any(|(name, value)| name == "CURSOR_CONFIG_DIR" && value == Some(path.join("config").as_os_str())));
        drop(home);
        assert!(!path.exists());
    }

    #[test]
    fn the_list_of_models_keeps_ids_and_names() {
        let models = parse("Available models\n\nauto - Auto (current)\nsome-model-high - Some Model High\nauto - Twice\n--config - Bad\n");
        let shown: Vec<_> = models.iter().map(|model| (model.id.as_str(), model.name.as_str())).collect();
        assert_eq!(shown, [("auto", "Auto"), ("some-model-high", "Some Model High")]);
    }

    /// One request to a script in place of the CLI.
    #[cfg(unix)]
    fn answer(script: &str) -> (Result<Turn, String>, String, String) {
        use std::os::unix::fs::PermissionsExt;
        let key = || exthost::main_thread_storage::generate_uuid().replace('-', "");
        let (scratch, tools) = (Scratch::new(&key()).unwrap(), Scratch::new(&key()).unwrap());
        let binary = tools.0.join("response.json");
        std::fs::write(&binary, format!("#!/bin/sh\ncat > /dev/null\n{script}\n")).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let request = Request {
            cli: Default::default(),
            images: Vec::new(),
            autonomous: false,
            resume_origin: None,
            provider: Provider::Cursor,
            prompt: "Hi".into(),
            resume: None,
            persist: false,
            session_key: key(),
            model: None,
            effort: None,
            shared_root: None,
            worktree: None,
            replay: None,
            sources: Vec::new(),
            project: None,
        };
        let launch = Launch {
            media: Default::default(),
            cursor: Some(Home::new(&scratch).unwrap()),
            server: None,
            request: &request,
            scratch: &scratch,
            modified: binary.metadata().unwrap().modified().unwrap(),
            binary,
            started: Instant::now(),
        };
        let (mut text, mut thought) = (String::new(), String::new());
        let result = turn(&launch, "Hi".into(), None, &AtomicBool::new(false), &mut |event| match event {
            Event::Text(part) => text.push_str(&part),
            Event::Thinking { text: part, .. } => thought.push_str(&part),
            _ => {}
        });
        (result, text, thought)
    }

    #[cfg(unix)]
    #[test]
    fn a_streamed_answer_comes_once_with_its_thoughts_and_tokens() {
        let (result, text, thought) = answer(
            r#"cat <<'END'
{"type":"system","subtype":"init","session_id":"12345678-1234-1234-1234-123456789abc","model":"Auto"}
{"type":"thinking","subtype":"delta","text":"Hm","timestamp_ms":1}
{"type":"assistant","message":{"content":[{"type":"text","text":"Hel"}]},"timestamp_ms":2}
{"type":"assistant","message":{"content":[{"type":"text","text":"lo"}]},"timestamp_ms":3}
{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}
{"type":"result","subtype":"success","is_error":false,"result":"Hello","usage":{"inputTokens":5,"outputTokens":2,"cacheReadTokens":3}}
END"#,
        );
        let turn = result.unwrap();
        assert_eq!((text.as_str(), thought.as_str()), ("Hello", "Hm"));
        assert_eq!((turn.usage.input, turn.usage.output), (8, 2));
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_command_and_a_missing_login_end_the_request() {
        let (result, ..) = answer(r#"echo '{"type":"tool_call","subtype":"started","tool_call":{"shellToolCall":{"args":{}}}}'; sleep 5"#);
        assert!(result.err().unwrap().contains("(shell)"));
        let (result, ..) = answer("echo 'Error: Authentication required.' >&2; exit 1");
        assert!(result.err().unwrap().contains("cursor-agent login"));
    }
}
