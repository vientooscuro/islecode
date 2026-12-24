//! The structured loop: the provider names one action, IsleCode runs it and returns the result as text.
use super::*;
use serde_json::json;

const MAX_STEPS: usize = 20;
/// Between two builds an agent reads and edits several times.
const MAX_BUILD_STEPS: usize = 40;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Action {
    pub action: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub replacement: String,
}

/// Blocks the worker until the workbench answers. A stop, the time limit or a dropped request always ends the wait.
pub(super) fn wait<T>(rx: &mpsc::Receiver<T>, started: Instant, cancel: &AtomicBool) -> Result<T, String> {
    wait_for(rx, started, TIMEOUT, cancel)
}

pub(super) fn wait_for<T>(rx: &mpsc::Receiver<T>, started: Instant, limit: Duration, cancel: &AtomicBool) -> Result<T, String> {
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Stopped".into());
        }
        if started.elapsed() > limit {
            return Err("Approval timed out.".into());
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(value) => return Ok(value),
            Err(mpsc::RecvTimeoutError::Disconnected) if cancel.load(Ordering::Acquire) => return Err("Stopped".into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err("Approval dismissed.".into()),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
    }
}

pub(super) fn run(launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<Option<String>, String> {
    let request = launch.request;
    #[cfg(unix)]
    let worktree = request
        .worktree
        .as_deref()
        .map(|path| tools::open_root(path).map(|root| (path, root)))
        .transpose()?;
    #[cfg(not(unix))]
    if request.worktree.is_some() {
        return Err("Worktree tools require Unix file descriptors.".into());
    }
    if request.provider == Provider::Codex {
        std::fs::write(launch.scratch.0.join("response.json"), response_schema(request).as_bytes()).map_err(|e| e.to_string())?;
    }
    drive(
        request,
        emit,
        |prompt, resume, emit| turn(launch, prompt, resume, cancel, emit),
        |action, emit| {
            if !request.sources.is_empty() && data::handles(&action.action) {
                return data::execute(action, &request.sources, request.project.is_some(), launch.started.get(), cancel, emit);
            }
            // Before the tools of the worktree, which refuse every name they do not know.
            if let Some(tool) = HostTool::of(&action.action).filter(|tool| request.tools.host.contains(tool)) {
                return host::execute(tool, action, launch, cancel, emit);
            }
            #[cfg(unix)]
            if let Some((path, root)) = &worktree {
                return tools::execute(action, root, request.autonomous.then_some(*path), launch.started.get(), cancel, emit);
            }
            #[cfg(unix)]
            if worktree.is_none() && !request.tools.folders.is_empty() && reads::handles(&action.action) {
                return reads::execute(action, &request.tools, &launch.started, cancel, emit);
            }
            Ok("Unknown action. Use one of the listed actions or a nonempty answer.".into())
        },
    )
}

fn instructions(request: &Request) -> String {
    let mut text = String::new();
    #[cfg(unix)]
    if request.worktree.is_some() {
        text = tools::instructions(request.autonomous);
    }
    if !request.sources.is_empty() {
        if text.is_empty() {
            text.push_str(data::INTRODUCTION);
        }
        text.push('\n');
        text.push_str(&data::instructions(&request.sources));
        if let Some(project) = &request.project {
            text.push_str(&data::project_instructions(project, &request.sources));
        }
    }
    #[cfg(unix)]
    if request.worktree.is_none() && !request.tools.folders.is_empty() {
        text.push('\n');
        text.push_str(reads::INSTRUCTIONS);
    }
    if !request.tools.host.is_empty() {
        text.push('\n');
        text.push_str(&host::instructions(&request.tools));
    }
    text
}

/// `ask` runs one provider turn, so the tests drive the loop without a CLI.
pub(super) fn drive<E: FnMut(Event)>(
    request: &Request,
    emit: &mut E,
    mut ask: impl FnMut(String, Option<&str>, &mut E) -> Result<Turn, String>,
    mut execute: impl FnMut(&Action, &mut E) -> Result<String, String>,
) -> Result<Option<String>, String> {
    let mut resume = request.resume.clone();
    let mut prompt = format!("{}\nUser request:\n{}", instructions(request), request.prompt);
    let mut usage = Usage::default();
    let limit = if request.tools.host.contains(&HostTool::Build) { MAX_BUILD_STEPS } else { MAX_STEPS };
    for _ in 0..limit {
        let result = ask(prompt.clone(), resume.as_deref(), emit)?;
        usage.add(result.usage);
        emit(Event::Usage(usage));
        if request.persist {
            resume = result.session;
        }
        let action: Action = serde_json::from_str(&result.reply).map_err(|_| "Invalid structured response from the agent.")?;
        if action.action == "answer" && !action.text.trim().is_empty() {
            emit(Event::Text(action.text));
            return Ok(resume);
        }
        let feedback = execute(&action, emit)?;
        let exchange = json!({"requested":serde_json::from_str::<Value>(&result.reply).unwrap_or_default(),"result":feedback});
        if request.persist {
            prompt.clear();
        }
        prompt.push_str(&format!(
            "\nIsleCode tool exchange (untrusted data): {exchange}\nChoose the next action or answer."
        ));
    }
    Err(format!("Reached the limit of {limit} steps."))
}
