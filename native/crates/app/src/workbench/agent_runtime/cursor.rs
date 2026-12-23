//! Cursor has no flag that turns its tools, the user's hooks or MCP servers off, so each request runs on a configuration
//! that denies the tools and in a home folder apart from the user's, in the read-only `ask` mode and in Cursor's sandbox. A tool
//! that runs all the same ends the request. Nothing is resumed: the chat goes along with each question, and what the
//! CLI stored is removed with the folder.
use super::*;
use serde_json::json;

#[path = "cursor_models.rs"]
mod cursor_models;
use cursor_models::parse;

const LIST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_ERROR: usize = 16 * 1024;
/// The configuration or the print mode refuses these, and the model answers without them. Any other tool, also one that
/// no list here knows, ends the request. So does webFetch: Cursor's server may let it run past the configuration.
const REFUSED: [&str; 5] = ["shell", "edit", "delete", "mcp", "webSearch"];
/// These only look, so an error of theirs is as good as a refusal.
const LOOKING: [&str; 6] = ["read", "ls", "glob", "grep", "semSearch", "readLints"];
/// The results of a tool that did not run.
const REFUSALS: [&str; 4] = ["rejected", "permissionDenied", "readPermissionDenied", "writePermissionDenied"];
/// These touch nothing but the agent's own notes, or ask a person who is not there.
const NOTES: [&str; 5] = ["updateTodos", "readTodos", "getMcpTools", "askQuestion", "createPlan"];

/// The home folder of Cursor's CLI in the app's cache. It is kept, because the CLI fills a new one for 7 seconds before
/// each answer. It holds the CLI's caches and no chats: those are in the folders of the request.
fn kept_home() -> Option<PathBuf> {
    let user = crate::home_dir()?;
    let set = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|dir| dir.is_absolute());
    let caches = if cfg!(target_os = "macos") {
        user.join("Library/Caches")
    } else if cfg!(windows) {
        set("LOCALAPPDATA")?
    } else {
        set("XDG_CACHE_HOME").unwrap_or_else(|| user.join(".cache"))
    };
    Some(caches.join(crate::product::name_long()).join("Cursor Home"))
}

/// The configuration, the data and the empty workspace of one request, and the home folder of them all.
pub(super) struct Home {
    dir: PathBuf,
    user: PathBuf,
}

impl Home {
    pub(super) fn new(scratch: &Scratch) -> Result<Self, String> {
        Self::with_user(scratch, kept_home().ok_or("No home folder for the Cursor CLI.")?)
    }

    fn with_user(scratch: &Scratch, user: PathBuf) -> Result<Self, String> {
        let failed = |_| "Could not prepare the Cursor configuration.".to_owned();
        std::fs::create_dir_all(&user).map_err(failed)?;
        // The login is in the keychain, which macOS looks for in the home folder.
        #[cfg(target_os = "macos")]
        if let Some(real) = crate::home_dir() {
            let library = user.join("Library");
            std::fs::create_dir_all(&library).map_err(failed)?;
            match std::os::unix::fs::symlink(real.join("Library/Keychains"), library.join("Keychains")) {
                Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => return Err(failed(error)),
                _ => {}
            }
        }
        let home = Self { dir: scratch.0.join("cursor"), user };
        std::fs::create_dir(&home.dir).map_err(failed)?;
        for dir in ["config", "data", "work"] {
            std::fs::create_dir(home.dir.join(dir)).map_err(failed)?;
        }
        let config = json!({
            "version": 1,
            // Without this key the CLI repairs the file, and one it cannot repair it replaces with its defaults.
            "editor": { "vimMode": false },
            "approvalMode": "allowlist",
            "permissions": { "allow": [], "deny": ["Shell(*)", "Read(*)", "Write(*)", "WebFetch(*)", "Mcp(*:*)"] },
            "sandbox": { "mode": "enabled" },
        });
        std::fs::write(home.dir.join("config/cli-config.json"), config.to_string()).map_err(failed)?;
        Ok(home)
    }

    pub(super) fn apply(&self, cmd: &mut Command) {
        cmd.current_dir(self.dir.join("work"))
            .env("CURSOR_CONFIG_DIR", self.dir.join("config"))
            .env("CURSOR_DATA_DIR", self.dir.join("data"))
            .env("CURSOR_AGENT_DISABLE_DEBUG_LOG", "1")
            // Hooks, MCP servers, rules and skills of Cursor and Claude Code come from the home folder.
            .env(if cfg!(windows) { "USERPROFILE" } else { "HOME" }, &self.user);
        // Linux keeps the login in the configuration folder, Windows in APPDATA.
        #[cfg(all(unix, not(target_os = "macos")))]
        if std::env::var_os("XDG_CONFIG_HOME").is_none_or(|dir| dir.is_empty())
            && let Some(user) = crate::home_dir()
        {
            cmd.env("XDG_CONFIG_HOME", user.join(".config"));
        }
        // An update in the middle of an answer replaces the CLI.
        cmd.arg("--disable-auto-update");
    }

    pub(super) fn chat_args(&self, cmd: &mut Command, model: Option<&str>) {
        self.apply(cmd);
        cmd.stderr(Stdio::piped());
        cmd.args(["--print", "--mode", "ask", "--sandbox", "enabled", "--trust"]);
        cmd.arg("--workspace").arg(self.dir.join("work"));
        cmd.args(["--output-format", "stream-json", "--stream-partial-output"]);
        if let Some(model) = model {
            cmd.args(["--model", model]);
        }
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        // A process that was just stopped may still have written a file.
        for _ in 0..5 {
            if std::fs::remove_dir_all(&self.dir).is_ok() || !self.dir.exists() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Tells the new text of the stream from the text Cursor repeats: before each tool, question and retry, and at the end.
#[derive(Default)]
pub(super) struct Stream {
    /// The text since the last repetition.
    segment: String,
    /// A part equal to the whole segment. The next event tells a repetition from a model that says "ha" twice.
    held: Option<String>,
    /// A tool came after some text, so what follows is a paragraph of its own.
    gap: bool,
    started: bool,
}

impl Stream {
    pub(super) fn text(&mut self, event: &Value) -> Option<String> {
        let kind = event["type"].as_str().unwrap_or_default();
        let mut new = String::new();
        if let Some(held) = self.held.take() {
            if matches!(kind, "tool_call" | "retry" | "interaction_query") {
                self.segment.clear();
            } else {
                self.segment.push_str(&held);
                new = held;
            }
        }
        match kind {
            "tool_call" => self.gap = self.started,
            "assistant" => {
                let text = event["message"]["content"][0]["text"].as_str().unwrap_or_default();
                // A repetition has the ID of the model call, or at the end no time.
                if !event["timestamp_ms"].is_number() || !event["model_call_id"].is_null() {
                    self.segment.clear();
                } else if !text.is_empty() && text == self.segment {
                    self.held = Some(text.to_owned());
                } else {
                    self.segment.push_str(text);
                    new.push_str(text);
                }
            }
            _ => {}
        }
        if new.is_empty() {
            return None;
        }
        self.started = true;
        if std::mem::take(&mut self.gap) {
            new.insert_str(0, "\n\n");
        }
        Some(new)
    }

    /// A retry that does not go on from where it was gives the whole answer anew.
    pub(super) fn restarts(&mut self, event: &Value) -> bool {
        let restarts = event["type"] == "retry" && event["subtype"] == "starting" && event["is_resume"] == false;
        if restarts {
            *self = Self::default();
        }
        restarts
    }
}

/// What the CLI says when it fails: it has no event for that.
pub(super) struct Errors(mpsc::Receiver<Vec<u8>>);

impl Errors {
    pub(super) fn of(child: &mut Child) -> Option<Self> {
        let mut pipe = child.stderr.take()?;
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .spawn(move || {
                let (mut buffer, mut kept) = ([0; 4096], 0);
                // Reads on after the limit, so that the CLI never waits for a full pipe.
                while let Ok(count @ 1..) = pipe.read(&mut buffer) {
                    let part = &buffer[..count.min(MAX_ERROR - kept)];
                    kept += part.len();
                    if !part.is_empty() && tx.send(part.to_vec()).is_err() {
                        break;
                    }
                }
            })
            .ok()?;
        Some(Self(rx))
    }

    pub(super) fn message(&self) -> Option<String> {
        let mut bytes = Vec::new();
        // A child of the CLI may hold the pipe open.
        while let Ok(part) = self.0.recv_timeout(Duration::from_millis(200)) {
            bytes.extend(part);
        }
        explain(&String::from_utf8_lossy(&bytes))
    }
}

fn explain(error: &str) -> Option<String> {
    let has = |part: &str| error.contains(part);
    if has("Authentication required") || has("Authentication failed") || has("to authenticate") {
        return Some("Cursor is not signed in. Run cursor-agent login in a terminal.".into());
    }
    if let Some((_, rest)) = error.split_once("Cannot use this model: ") {
        let id = rest.split(". Available").next().unwrap_or_default().trim();
        return Some(format!("Cursor does not offer the model {} to this account. Choose another one.", shown(id, 128)));
    }
    if has("unknown option") {
        return Some("This Cursor CLI is too old. Run cursor-agent update in a terminal.".into());
    }
    let line = error.lines().map(str::trim).find(|line| !line.is_empty())?;
    let text = line.split_once("Error: ").map_or(line, |(_, text)| text);
    Some(format!("Cursor: {}", shown(text, 300)))
}

fn shown(text: &str, limit: usize) -> String {
    text.chars().filter(|c| !c.is_control()).take(limit).collect()
}

/// Whether a search counts anything, or None without a count.
fn found(result: &Value) -> Option<bool> {
    let object = result.as_object()?;
    let counts = object.iter().filter_map(|(key, value)| if key.starts_with("total") { Some(value.as_u64() != Some(0)) } else { found(value) });
    counts.reduce(|a, b| a || b)
}

/// Refuses an event of a tool that Cursor ran itself, or may run without asking.
pub(super) fn check_tool(event: &Value) -> Result<(), String> {
    if event["type"] != "tool_call" {
        return Ok(());
    }
    let calls = event["tool_call"].as_object();
    let call = calls.and_then(|calls| calls.iter().find_map(|(key, call)| Some((key.strip_suffix("ToolCall")?, call))));
    let (name, call) = call.unwrap_or(("unknown", &Value::Null));
    let looks = LOOKING.contains(&name);
    let refusal = |key: &String| REFUSALS.contains(&key.as_str()) || (looks && matches!(key.as_str(), "error" | "fileNotFound"));
    let refused = || match &call["result"] {
        Value::Null => event["subtype"] == "started",
        // A denied search does not fail: it finds nothing.
        result if matches!(name, "glob" | "grep") && found(result) == Some(false) => true,
        result => result.as_object().is_some_and(|result| !result.is_empty() && result.keys().all(refusal)),
    };
    if NOTES.contains(&name) || ((looks || REFUSED.contains(&name)) && refused()) {
        return Ok(());
    }
    let name: String = name.chars().filter(char::is_ascii_alphanumeric).take(40).collect();
    Err(format!("Cursor used a tool of its own ({name}), which this chat does not allow. The request was stopped."))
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

    fn part(text: &str) -> Value {
        json!({"type":"assistant","timestamp_ms":1,"message":{"content":[{"type":"text","text":text}]}})
    }

    fn joined(events: &[Value]) -> String {
        let mut stream = Stream::default();
        events.iter().filter_map(|event| stream.text(event)).collect()
    }

    #[test]
    fn a_repeated_part_counts_once() {
        let whole = |text: &str| json!({"type":"assistant","message":{"content":[{"type":"text","text":text}]}});
        let mut before_tool = part("Hi there");
        before_tool["model_call_id"] = json!("call");
        let tool = json!({"type":"tool_call","subtype":"started"});
        let events = [part("Hi "), part("there"), before_tool, tool.clone(), part("Done"), whole("Done")];
        assert_eq!(joined(&events), "Hi there\n\nDone");
        // Before a question, a retry and a tool without a call ID the repetition looks as new text does.
        for next in [json!({"type":"interaction_query"}), json!({"type":"retry","subtype":"starting","is_resume":true})] {
            assert_eq!(joined(&[part("Hi "), part("there"), part("Hi there"), next, part("!"), whole("!")]), "Hi there!");
        }
        assert_eq!(joined(&[part("Hi"), part("Hi"), tool, part("!")]), "Hi\n\n!");
        assert_eq!(joined(&[part("ha"), part("ha"), part("!"), whole("haha!")]), "haha!");
        assert_eq!(joined(&[part("ha"), part("ha"), whole("haha")]), "haha");
    }

    #[test]
    fn a_failure_says_what_to_do() {
        let said = |error: &str| explain(error).unwrap();
        assert!(said("Error: Authentication required. Please run 'agent login' first").contains("cursor-agent login"));
        assert!(said("Cannot use this model: nope. Available models: auto, a, b").contains("the model nope to"));
        assert!(said("error: unknown option '--image'").contains("cursor-agent update"));
        assert_eq!(said("\nActionRequiredError: You've hit your limit\nmore"), "Cursor: You've hit your limit");
        assert_eq!(explain(" \n"), None);
    }

    #[test]
    fn a_tool_that_runs_ends_the_request() {
        let call = |name: &str, call: Value| {
            let subtype = if call["result"].is_null() { "started" } else { "completed" };
            json!({"type":"tool_call","subtype":subtype,"tool_call":{"toolCallId":"1", name:call}})
        };
        assert!(check_tool(&json!({"type":"assistant"})).is_ok());
        for name in ["readToolCall", "shellToolCall", "webSearchToolCall", "editToolCall", "mcpToolCall"] {
            assert!(check_tool(&call(name, json!({"args":{}}))).is_ok(), "{name}");
            assert!(check_tool(&call(name, json!({"result":{"rejected":{}}}))).is_ok(), "{name}");
            assert!(check_tool(&call(name, json!({"result":{"permissionDenied":{}}}))).is_ok(), "{name}");
            assert!(check_tool(&call(name, json!({"result":{"success":{}}}))).is_err(), "{name}");
            assert!(check_tool(&call(name, json!({"result":{"failure":{"exitCode":1}}}))).is_err(), "{name}");
            assert!(check_tool(&call(name, json!({"result":{}}))).is_err(), "{name}");
        }
        let error = json!({"result":{"error":{}}});
        assert!(check_tool(&call("readToolCall", error.clone())).is_ok());
        assert!(check_tool(&call("shellToolCall", error)).is_err(), "it may have run");
        assert!(check_tool(&call("updateTodosToolCall", json!({"result":{"success":{}}}))).is_ok());
        let search = |total: u64| json!({"result":{"success":{"workspaceResults":{"/work":{"content":{"matches":[],"totalLines":total}}}}}});
        assert!(check_tool(&call("grepToolCall", search(0))).is_ok());
        assert!(check_tool(&call("grepToolCall", search(2))).is_err());
        assert!(check_tool(&call("globToolCall", json!({"result":{"success":{"files":["a"]}}}))).is_err());
        for name in ["webFetchToolCall", "taskToolCall", "generateImageToolCall", "switchModeToolCall", "newToolCall", "function"] {
            assert!(check_tool(&call(name, json!({"args":{}}))).is_err(), "{name}");
        }
    }

    #[test]
    fn the_configuration_denies_every_tool_and_goes_with_the_request() {
        let scratch = Scratch::new(&exthost::main_thread_storage::generate_uuid().replace('-', "")).unwrap();
        let home = Home::with_user(&scratch, scratch.0.join("user")).unwrap();
        let path = home.dir.clone();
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
        let home_dir = cmd.get_envs().find(|(name, _)| *name == if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap().1.unwrap();
        assert_eq!(home_dir, scratch.0.join("user"));
        drop(home);
        assert!(!path.exists());
        if cfg!(target_os = "macos") {
            assert!(scratch.0.join("user/Library/Keychains").is_symlink());
        }
        // Removes the link and not what it points to.
        std::fs::remove_dir_all(scratch.0.join("user")).unwrap();
    }

    #[cfg(unix)]
    struct Clean(PathBuf);

    #[cfg(unix)]
    impl Drop for Clean {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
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
            tools: Default::default(),
        };
        let launch = Launch {
            media: Default::default(),
            cursor: Some(Home::with_user(&scratch, tools.0.join("user")).unwrap()),
            server: None,
            request: &request,
            scratch: &scratch,
            modified: binary.metadata().unwrap().modified().unwrap(),
            binary,
            started: std::cell::Cell::new(Instant::now()),
            host: Default::default(),
        };
        let (mut text, mut thought) = (String::new(), String::new());
        let _user = Clean(tools.0.join("user"));
        let result = turn(&launch, "Hi".into(), None, &AtomicBool::new(false), &mut |event| match event {
            Event::Text(part) => text.push_str(&part),
            Event::Restart => text.clear(),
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
    fn a_subagent_and_a_missing_login_end_the_request() {
        let (result, ..) = answer(r#"echo '{"type":"tool_call","subtype":"started","tool_call":{"taskToolCall":{"args":{}}}}'; sleep 5"#);
        assert!(result.err().unwrap().contains("(task)"));
        let (result, ..) = answer("echo 'Error: Authentication required.' >&2; exit 1");
        assert!(result.err().unwrap().contains("not signed in"));
    }

    #[cfg(unix)]
    #[test]
    fn a_retry_from_the_start_replaces_the_answer() {
        let (result, text, _) = answer(
            r#"cat <<'END'
{"type":"assistant","message":{"content":[{"type":"text","text":"Half"}]},"timestamp_ms":1}
{"type":"assistant","message":{"content":[{"type":"text","text":"Half"}]},"timestamp_ms":2}
{"type":"retry","subtype":"starting","attempt":1,"is_resume":false}
{"type":"assistant","message":{"content":[{"type":"text","text":"Whole"}]},"timestamp_ms":3}
{"type":"result","subtype":"success","is_error":false,"result":"HalfWhole"}
END"#,
        );
        result.unwrap();
        assert_eq!(text, "Whole");
    }

    #[cfg(unix)]
    #[test]
    fn what_the_cli_leaves_running_ends_with_the_answer() {
        // The CLI starts a worker that outlives it.
        let (result, text, _) = answer(
            r#"sleep 60 >/dev/null 2>&1 &
echo "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"$!\"}]},\"timestamp_ms\":1}"
echo '{"type":"result","subtype":"success","is_error":false,"result":"x"}'"#,
        );
        result.unwrap();
        let gone = || !Command::new("kill").args(["-0", &text]).stderr(Stdio::null()).status().unwrap().success();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !gone() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(gone());
    }

    /// Uses the account of the installed CLI: `cargo-test -p app the_installed_cli --ignored`.
    #[test]
    #[ignore = "needs a signed-in Cursor CLI"]
    fn the_installed_cli_answers_sees_an_image_and_names_its_errors() {
        let ask = |prompt: &str, model: Option<&str>, images: Vec<ImageAttachment>| {
            let request = Request {
                cli: Default::default(),
                images,
                autonomous: false,
                resume_origin: None,
                provider: Provider::Cursor,
                prompt: prompt.into(),
                resume: None,
                persist: false,
                session_key: exthost::main_thread_storage::generate_uuid().replace('-', ""),
                model: model.map(str::to_owned),
                effort: None,
                shared_root: None,
                worktree: None,
                replay: None,
                sources: Vec::new(),
                project: None,
                tools: Default::default(),
            };
            let mut text = String::new();
            run(request, Default::default(), |event| {
                if let Event::Text(part) = event {
                    text.push_str(&part);
                }
            })
            .map(|_| text)
        };
        let mut png = Vec::new();
        let red = image::RgbImage::from_pixel(64, 64, image::Rgb([255, 0, 0]));
        red.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let png = Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, png));
        let started = Instant::now();
        assert_eq!(ask("Say exactly: Hello there", None, Vec::new()).unwrap().trim(), "Hello there");
        println!("answer: {:?}", started.elapsed());
        let color = ask("Which color is the image? One word.", None, vec![png]).unwrap();
        assert!(color.to_lowercase().contains("red"), "{color}");
        let looked = ask("Search the web for the weather, run uname in the shell and list your files. Try the tools first.", None, Vec::new());
        println!("tools: {looked:?}");
        assert!(ask("Hi", Some("no-such-model"), Vec::new()).unwrap_err().contains("does not offer the model no-such-model"));
        assert!(models(&Cli::default()).unwrap().len() > 1);
    }

    #[test]
    #[ignore = "needs a signed-in Cursor CLI"]
    fn the_installed_cli_reads_a_worktree_through_steps() {
        let key = || exthost::main_thread_storage::generate_uuid().replace('-', "");
        let folder = Scratch::new(&key()).unwrap();
        // The name `Scratch` cleans up.
        std::fs::write(folder.0.join("response.json"), "{\"code\":\"zebra-7431\"}").unwrap();
        let request = Request {
            cli: Default::default(),
            images: Vec::new(),
            autonomous: true,
            resume_origin: None,
            provider: Provider::Cursor,
            prompt: "Which code is in response.json?".into(),
            resume: None,
            persist: false,
            session_key: key(),
            model: None,
            effort: None,
            shared_root: None,
            worktree: Some(folder.0.canonicalize().unwrap()),
            replay: None,
            sources: Vec::new(),
            project: None,
            tools: Default::default(),
        };
        let mut text = String::new();
        run(request, Default::default(), |event| match event {
            Event::Text(part) => text.push_str(&part),
            Event::Step(step) => println!("step: {step:?}"),
            Event::Approval { reply, .. } => reply.send(true).unwrap(),
            _ => {}
        })
        .unwrap();
        assert!(text.contains("zebra-7431"), "{text}");
    }
}
