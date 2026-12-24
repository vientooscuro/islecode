//! Models on this computer or on the user's servers, over the chat completions API that Ollama, LM Studio, llama.cpp
//! and vLLM share. The system's curl carries the request, so a stop ends it as it ends a CLI. The whole request goes
//! through curl's stdin: a command line is visible to every user of the machine, and a file would outlive a crash.
use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};

const LIST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SERVERS: usize = 16;
/// Enough to say what went wrong.
const MAX_ERROR: usize = 300;

/// A server of the user's settings. The workspace cannot name one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::workbench) struct Server {
    /// The start of its models' IDs.
    id: String,
    pub name: String,
    url: String,
    /// The environment variable with the API key. The settings never hold the key itself.
    key: Option<String>,
}

/// What a request sends. curl takes no line of its configuration over 10 MB, so one with pictures is a file in the
/// request's own folder, which nobody else can read.
#[derive(Clone, Copy)]
enum Body<'a> {
    Text(&'a str),
    File(&'a std::path::Path),
}

/// The file of a request with pictures, for as long as curl may read it.
struct Staged(PathBuf);

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// The servers of the setting: a name with an address, or with an address and the variable of its key.
pub(in crate::workbench) fn servers(setting: &Value) -> Vec<Server> {
    let mut servers: Vec<Server> = Vec::new();
    for (name, value) in setting.as_object().into_iter().flatten().take(MAX_SERVERS) {
        let Some(url) = value.as_str().or_else(|| value["url"].as_str()).and_then(address) else { continue };
        if !name.trim().starts_with(char::is_alphanumeric) {
            continue;
        }
        // Keep the complete Unicode name and endpoint in the identity. Reusing a label for
        // another URL must not redirect a saved conversation.
        let digest = Sha256::new().chain_update(name).chain_update([0]).chain_update(&url).finalize();
        let id = format!("{:032x}", u128::from_be_bytes(digest[..16].try_into().unwrap()));
        let key = value["apiKeyVariable"].as_str().map(str::trim).filter(|key| !key.is_empty()).map(str::to_owned);
        servers.push(Server { id, name: name.clone(), url, key });
    }
    servers
}

/// The API's address: `http://localhost:11434` stands for `http://localhost:11434/v1`.
fn address(url: &str) -> Option<String> {
    let url = url.trim().trim_end_matches('/');
    let rest = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"))?;
    // A login in an address would show in messages, and a query would stand before the API's own path.
    if rest.is_empty() || rest.starts_with('/') || !rest.bytes().all(|b| b.is_ascii_graphic() && !b"\"\\@?#".contains(&b)) {
        return None;
    }
    Some(if rest.contains('/') { url.to_owned() } else { format!("{url}/v1") })
}

pub(super) fn curl() -> Option<PathBuf> {
    let path = if cfg!(windows) {
        PathBuf::from(std::env::var_os("SystemRoot")?).join("System32").join("curl.exe")
    } else {
        "/usr/bin/curl".into()
    };
    path.is_file().then_some(path)
}

impl Server {
    pub(in crate::workbench) fn model_id(&self, model: &str) -> String {
        format!("{}/{model}", self.id)
    }

    /// Whether a model's ID is one of this server.
    pub(in crate::workbench) fn has(&self, model: &str) -> bool {
        model.split_once('/').is_some_and(|(id, _)| id == self.id)
    }

    /// The names of this computer are one.
    pub(super) fn same_address(&self, other: &Self) -> bool {
        let plain = |server: &Self| server.url.replacen("//127.0.0.1", "//localhost", 1).replacen("//[::1]", "//localhost", 1);
        plain(self) == plain(other)
    }

    pub(super) fn port(&self) -> Option<u16> {
        self.url.split_once("://")?.1.split('/').next()?.rsplit_once(':')?.1.parse().ok()
    }

    pub(in crate::workbench) fn entered_model(servers: &[Server], value: &str) -> Option<String> {
        let mut matches = servers.iter().filter_map(|server| {
            let model = value.strip_prefix(&server.name)?.strip_prefix('/')?;
            (!model.is_empty()).then(|| server.model_id(model))
        });
        let id = matches.next()?;
        matches.next().is_none().then_some(id)
    }

    /// What curl reads from its stdin.
    fn config(&self, path: &str, body: Option<Body<'_>>) -> Result<String, String> {
        let quote = |text: &str| text.replace('\\', "\\\\").replace('"', "\\\"");
        let mut config = format!("url = \"{}{path}\"\nproto = \"=http,https\"\nsilent\nno-buffer\nconnect-timeout = 10\n", quote(&self.url));
        // A proxy for the internet does not know this computer.
        if ["localhost", "127.0.0.1", "[::1]"].iter().any(|host| self.host() == *host) {
            config.push_str("noproxy = \"*\"\n");
        }
        if let Some(name) = &self.key {
            let key = std::env::var(name).ok().filter(|key| !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic()));
            let key = key.ok_or_else(|| format!("The environment variable {name} has no API key for {}. Set it in your shell profile and restart IsleCode.", self.name))?;
            config.push_str(&format!("header = \"Authorization: Bearer {}\"\n", quote(&key)));
        }
        if let Some(body) = body {
            // JSON has no line breaks of its own, so the body is one line of the configuration.
            config.push_str("header = \"Content-Type: application/json\"\nheader = \"Expect:\"\n");
            match body {
                Body::Text(text) => config.push_str(&format!("data-raw = \"{}\"\n", quote(text))),
                Body::File(path) => config.push_str(&format!("data-binary = \"@{}\"\n", quote(&path.to_string_lossy()))),
            }
        }
        Ok(config)
    }

    fn host(&self) -> &str {
        let rest = self.url.split_once("://").map_or("", |(_, rest)| rest);
        let host = rest.split('/').next().unwrap_or_default();
        match host.rfind(':') {
            Some(at) if !host[at..].contains(']') => &host[..at],
            _ => host,
        }
    }

    pub(super) fn models(&self) -> Result<Vec<String>, String> {
        let mut cmd = Command::new(curl().ok_or("curl not found.")?);
        cmd.args(["-q", "--config", "-"]);
        crate::git_command::prepare(&mut cmd);
        let config = self.config("/models", None)?;
        let (out, _) = crate::git_command::run_to_end(cmd, "curl", config.into_bytes(), Some(LIST_TIMEOUT), 4 * 1024 * 1024).map_err(|_| self.unreachable())?;
        let list: Value = serde_json::from_slice(&out).map_err(|_| self.foreign())?;
        if let Some(error) = refusal(&list) {
            return Err(format!("{}: {error}", self.name));
        }
        let models = list["data"].as_array().ok_or_else(|| self.foreign())?;
        Ok(models.iter().filter_map(|model| model["id"].as_str()).map(str::to_owned).collect())
    }

    fn unreachable(&self) -> String {
        format!("{} does not answer at {}. Check that the server runs.", self.name, self.url)
    }

    fn foreign(&self) -> String {
        format!("{} did not answer as a chat completions API at {}. Check the address.", self.name, self.url)
    }
}

/// The error of an answer, `{"error":{"message":"…"}}` or `{"error":"…"}`.
fn refusal(answer: &Value) -> Option<String> {
    let error = answer.get("error").filter(|error| !error.is_null())?;
    let text = error["message"].as_str().or_else(|| error.as_str()).unwrap_or("The server refused the request.");
    Some(text.chars().filter(|c| !c.is_control()).take(MAX_ERROR).collect())
}

/// Every server's models. A server that does not answer hides only its own.
pub(super) fn models(servers: &[Server]) -> Result<Vec<Model>, String> {
    if servers.is_empty() {
        return Err(NO_SERVERS.into());
    }
    let lists: Vec<_> = thread::scope(|scope| {
        let asked: Vec<_> = servers.iter().map(|server| scope.spawn(|| server.models())).collect();
        asked.into_iter().map(|list| list.join().unwrap_or_else(|_| Err("Model list unavailable.".into()))).collect()
    });
    let mut models = Vec::new();
    let mut failed = None;
    for (server, list) in servers.iter().zip(lists) {
        match list {
            Ok(names) => models.extend(names.into_iter().filter_map(|name| {
                let id = server.model_id(&name);
                valid_model_for(Provider::Local, &id).then(|| Model {
                    id,
                    name,
                    description: server.name.clone(),
                    generation: Generation::Latest,
                    efforts: Vec::new(),
                    variants: Vec::new(),
                })
            })),
            Err(error) => drop(failed.get_or_insert(error)),
        }
    }
    match failed {
        _ if !models.is_empty() => Ok(models),
        Some(error) => Err(error),
        None => Err("The server has no models yet. Load one there first.".into()),
    }
}

const NO_SERVERS: &str = "No local server runs. Start Ollama or LM Studio, or add a server in the agent menu.";

/// The server and its own name of the chat's model, the first one it lists unless the chat chose one.
pub(super) fn choose(servers: &[Server], model: Option<&str>) -> Result<(Server, String), String> {
    let first;
    let id = match model {
        Some(id) => id,
        None => {
            first = models(servers)?.swap_remove(0).id;
            &first
        }
    };
    let found = id.split_once('/').filter(|(_, model)| !model.is_empty()).and_then(|(server, model)| Some((servers.iter().find(|known| known.id == server)?, model)));
    let (server, model) = found.ok_or("The server of this model is not in Settings and does not run here. Select another model.")?;
    Ok((server.clone(), model.to_owned()))
}

/// What the servers answer, for Provider Status.
pub(super) fn status(servers: &[Server]) -> Result<String, String> {
    if servers.is_empty() {
        return Err(NO_SERVERS.into());
    }
    let lines = servers.iter().map(|server| match server.models() {
        Ok(models) => format!("{} · Available · {} models\n{}", server.name, models.len(), server.url),
        Err(error) => format!("{} · Unavailable\n{error}", server.name),
    });
    Ok(lines.collect::<Vec<_>>().join("\n\n"))
}

fn body(request: &Request, model: &str, prompt: &str, images: &[ImageAttachment]) -> Value {
    let mut body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": media::parts(prompt, images) }],
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    if request.structured() {
        let schema: Value = serde_json::from_str(&response_schema(request)).unwrap_or_default();
        body["response_format"] = json!({ "type": "json_schema", "json_schema": { "name": "action", "strict": true, "schema": schema } });
    }
    body
}

pub(super) fn turn(launch: &Launch<'_>, prompt: String, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<Turn, String> {
    if prompt.len() > MAX_PROMPT {
        return Err("Prompt exceeds 1 MiB. Start a new chat or shorten the selection.".into());
    }
    let request = launch.request;
    let (server, model) = launch.server.as_ref().ok_or("Missing server.")?;
    let structured = request.structured();
    let images = launch.media.images(request);
    let text = body(request, model, &if structured { unaided(&prompt, request) } else { prompt }, &images).to_string();
    let staged = (!images.is_empty()).then(|| Staged(launch.scratch.0.join("request.json")));
    if let Some(Staged(path)) = &staged {
        std::fs::write(path, &text).map_err(|_| "Could not stage the images.")?;
    }
    let body = staged.as_ref().map_or(Body::Text(&text), |Staged(path)| Body::File(path));
    let config = server.config("/chat/completions", Some(body))?;
    let mut cmd = cli_command(&launch.binary);
    cmd.args(["-q", "--config", "-"]).current_dir(&launch.scratch.0);
    let mut child = Running(cmd.spawn().map_err(|e| format!("Could not start curl: {e}"))?, false);
    emit(Event::Round);
    emit(Event::Status("Waiting for response…".into()));
    let rx = lines(&mut child, config, MAX_LINE)?;
    let mut turn = Turn {
        reply: String::new(),
        session: None,
        usage: Usage::default(),
    };
    // What came outside of the stream: an error, or the whole answer of a server that does not stream.
    let mut rest = String::new();
    let (mut bytes, mut thought, mut completed) = (0, 0, false);
    let tick = Duration::from_millis(50);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Stopped".into());
        }
        if launch.started.get().elapsed() > TIMEOUT {
            return Err(format!("{} timed out.", server.name));
        }
        let line = match rx.recv_timeout(tick) {
            Ok(line) => line?,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let line = line.trim();
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            let field = ["event:", "id:", "retry:", ":"].iter().any(|field| line.starts_with(field));
            if !field && rest.len() + line.len() <= MAX_REPLY {
                rest.push_str(line);
            }
            continue;
        };
        if data == "[DONE]" {
            completed = true;
            continue;
        }
        let event: Value = serde_json::from_str(data).map_err(|_| server.foreign())?;
        completed |= part(&event, structured, &mut turn, &mut bytes, &mut thought, emit).map_err(|error| format!("{}: {error}", server.name))?;
    }
    let status = child.0.wait().map_err(|e| e.to_string())?;
    child.1 = true;
    if !rest.is_empty() {
        let answer: Value = serde_json::from_str(&rest).map_err(|_| server.foreign())?;
        completed |= part(&answer, structured, &mut turn, &mut bytes, &mut thought, emit).map_err(|error| format!("{}: {error}", server.name))?;
    }
    if bytes == 0 && !completed {
        return Err(if status.success() { server.foreign() } else { server.unreachable() });
    }
    if !status.success() || !completed {
        return Err(format!("{} ended the answer early.", server.name));
    }
    if bytes == 0 {
        return Err(format!("{} sent an empty answer.", server.name));
    }
    if structured {
        turn.reply = json_reply(&turn.reply).to_owned();
    }
    Ok(turn)
}

/// Takes one event of the stream. Whether the answer is complete with it.
fn part(event: &Value, structured: bool, turn: &mut Turn, bytes: &mut usize, thought: &mut usize, emit: &mut impl FnMut(Event)) -> Result<bool, String> {
    if let Some(error) = refusal(event) {
        return Err(error);
    }
    if event["usage"].is_object() {
        turn.usage = step::usage(Provider::Local, &event["usage"]);
    }
    let choice = &event["choices"][0];
    let said = if choice["delta"].is_object() { &choice["delta"] } else { &choice["message"] };
    if let Some(text) = said["reasoning_content"].as_str().or_else(|| said["reasoning"].as_str()).filter(|text| !text.is_empty()) {
        *thought += text.len();
        let text = if *thought <= MAX_THOUGHT { text } else { "" };
        emit(Event::Thinking { text: text.to_owned(), tokens: 0 });
    }
    if let Some(text) = said["content"].as_str().filter(|text| !text.is_empty()) {
        if *bytes == 0 {
            emit(Event::Status("Receiving response…".into()));
        }
        *bytes += text.len();
        if *bytes > MAX_REPLY {
            return Err("Reply exceeds 512 KiB.".into());
        }
        if structured {
            turn.reply.push_str(text);
        } else {
            emit(Event::Text(text.to_owned()));
        }
    }
    if choice["finish_reason"] == "length" {
        emit(Event::Step(Step::new(StepKind::Note, "The model reached its length limit. A larger context on the server allows longer chats.")));
    }
    Ok(choice["finish_reason"].is_string())
}

#[cfg(test)]
#[path = "local_tests.rs"]
mod tests;
