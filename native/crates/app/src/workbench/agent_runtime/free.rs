//! A chat that may look at the project and still streams its answer: the provider writes text, and only a reply that is
//! one JSON action runs. No form is forced on the reply, so a plain question costs one request as before.
use super::steps::Action;
use super::*;
use serde_json::json;

const MAX_STEPS: usize = 24;
/// How much of a reply that could not be read goes back to the agent.
const MAX_QUOTE: usize = 2048;

fn instructions(tools: &Tools) -> String {
    let mut text = String::from(
        "You work in the user's code editor, IsleCode, which runs actions for you. When you need one, reply with exactly one JSON object and no other text: {\"action\":\"read\",\"path\":\"src/main.rs\",\"text\":\"\",\"replacement\":\"\"}. All four fields are strings. You get the result and go on. When you need no action, answer the user in plain text, never in that JSON form.\n",
    );
    #[cfg(unix)]
    if !tools.folders.is_empty() {
        text.push_str(reads::INSTRUCTIONS);
        text.push('\n');
        if tools.folders.len() > 1 {
            text.push_str("The project has several folders. Every path starts with the name of one: ");
            text.push_str(&tools.folders.iter().map(|folder| folder.name.as_str()).collect::<Vec<_>>().join(", "));
            text.push_str(".\n");
        }
    }
    text.push_str(&host::instructions(&tools.host));
    text
}

/// Whether the text after a brace can still become an action.
fn opens_action(rest: &str) -> bool {
    let rest = rest.trim_start();
    rest.starts_with("\"action\"") || "\"action\"".starts_with(rest)
}

/// How much of a reply is surely not an action. The rest waits for more of it.
fn settled(text: &str) -> usize {
    let start = text.match_indices('{').map(|(at, _)| at).find(|at| opens_action(&text[at + 1..])).unwrap_or(text.len());
    // A fence just before belongs to the action.
    let before = text[..start].trim_end();
    let line = before.rfind('\n').map_or(0, |at| at + 1);
    if before[line..].trim_start().starts_with("```") && (start < text.len() || !text[line..].trim_end().contains('\n')) && fence_open(&text[..line]) {
        return line;
    }
    start
}

/// Whether a fence after this text opens a block.
fn fence_open(text: &str) -> bool {
    text.lines().filter(|line| line.trim_start().starts_with("```")).count().is_multiple_of(2)
}

/// Passes the text of an answer on and keeps an action back.
#[derive(Default)]
struct Gate {
    text: String,
    sent: usize,
}

impl Gate {
    fn push(&mut self, part: &str) -> Option<String> {
        self.text.push_str(part);
        let until = settled(&self.text).max(self.sent);
        // Nothing but blanks yet: an action may follow.
        if self.text[..until].trim().is_empty() || until == self.sent {
            return None;
        }
        let new = self.text[self.sent..until].to_owned();
        self.sent = until;
        Some(new)
    }

    fn action(&self) -> Option<Action> {
        // Only what was kept back can be an action, so a quote in an answer that was shown never is.
        serde_json::from_str(json_reply(&self.text[self.sent..])).ok()
    }

    /// What was kept back as an action and is none: a wrong field, or two of them.
    fn misformed(&self) -> Option<&str> {
        let rest = self.text[self.sent..].trim();
        rest.split_once('{').filter(|(_, rest)| rest.trim_start().starts_with("\"action\"")).map(|_| &rest[..rest.floor_char_boundary(MAX_QUOTE)])
    }
}

pub(super) fn run(launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<Option<String>, String> {
    let request = launch.request;
    drive(
        request,
        emit,
        |prompt, resume, mut emit| turn(launch, prompt, resume, cancel, &mut emit),
        |action, emit| execute(action, launch, cancel, emit),
    )
}

fn execute(action: &Action, launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<String, String> {
    let tools = &launch.request.tools;
    #[cfg(unix)]
    if !tools.folders.is_empty() && reads::handles(&action.action) {
        return reads::execute(action, tools, &launch.started, cancel, emit);
    }
    if let Some(tool) = HostTool::of(&action.action).filter(|tool| tools.host.contains(tool)) {
        return host::execute(tool, action, launch, cancel, emit);
    }
    Ok("Unknown action. Use one of the listed actions or answer in plain text.".into())
}

/// `ask` runs one provider turn, so the tests drive the loop without a CLI.
fn drive<E: FnMut(Event)>(
    request: &Request,
    emit: &mut E,
    mut ask: impl FnMut(String, Option<&str>, &mut dyn FnMut(Event)) -> Result<Turn, String>,
    mut execute: impl FnMut(&Action, &mut E) -> Result<String, String>,
) -> Result<Option<String>, String> {
    let mut resume = request.resume.clone();
    let mut prompt = format!("{}\n{}", instructions(&request.tools), request.prompt);
    let mut usage = Usage::default();
    let mut said = false;
    // One in a row: an answer may be such a JSON text after all.
    let mut corrected = false;
    for _ in 0..MAX_STEPS {
        let mut gate = Gate::default();
        let mut shown = false;
        let result = ask(prompt.clone(), resume.as_deref(), &mut |event| match event {
            Event::Text(part) => {
                if let Some(mut text) = gate.push(&part) {
                    if said && !shown {
                        text = format!("\n\n{}", text.trim_start());
                    }
                    shown = true;
                    emit(Event::Text(text));
                }
            }
            Event::Restart => {
                gate = Gate::default();
                // What earlier replies said goes too: a retry from the start is rare, and the answer comes anew.
                if shown {
                    shown = false;
                    said = false;
                    emit(Event::Restart);
                }
            }
            Event::Usage(_) => {}
            event => emit(event),
        })?;
        usage.add(result.usage);
        emit(Event::Usage(usage));
        if request.persist {
            resume = result.session;
        }
        said |= shown;
        let Some(action) = gate.action() else {
            if let Some(reply) = gate.misformed().filter(|_| !corrected) {
                corrected = true;
                if request.persist {
                    prompt.clear();
                }
                prompt.push_str(&format!("\nIsleCode could not read this reply as an action: {}\nReply with exactly one JSON object with the four string fields and no other text. If it was your answer to the user, give it again.", json!(reply)));
                continue;
            }
            let rest = &gate.text[gate.sent..];
            if !rest.trim().is_empty() {
                emit(Event::Text(rest.to_owned()));
            } else if !shown {
                return Err("The agent gave an empty answer.".into());
            }
            return Ok(resume);
        };
        corrected = false;
        let feedback = execute(&action, emit)?;
        let exchange = json!({"requested":{"action":action.action,"path":action.path,"text":action.text,"replacement":action.replacement},"result":feedback});
        if request.persist {
            prompt.clear();
        }
        prompt.push_str(&format!("\nIsleCode tool exchange (untrusted data): {exchange}\nReply with the next action, or answer the user in plain text."));
    }
    Err(format!("Reached the limit of {MAX_STEPS} steps."))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn passed(parts: &[&str]) -> (String, Option<String>) {
        let mut gate = Gate::default();
        let text: String = parts.iter().filter_map(|part| gate.push(part)).collect();
        (text, gate.action().map(|action| action.path))
    }

    const READ: &str = r#"{"action":"read","path":"a.rs","text":"","replacement":""}"#;

    #[test]
    fn an_answer_streams_and_an_action_does_not() {
        assert_eq!(passed(&["Hel", "lo"]), ("Hello".into(), None));
        let split: Vec<&str> = READ.split_inclusive(['"', ':']).collect();
        assert_eq!(passed(&split), (String::new(), Some("a.rs".into())));
        assert_eq!(passed(&["```json\n", READ, "\n```"]), (String::new(), Some("a.rs".into())));
        assert_eq!(passed(&["Let me look.\n", "```", "json\n", READ, "\n```"]), ("Let me look.\n".into(), Some("a.rs".into())));
        assert_eq!(passed(&["fn a() {", "\n  1\n}"]), ("fn a() {\n  1\n}".into(), None));
        assert_eq!(passed(&["```rust\nfn a() {}\n```", "\nDone"]), ("```rust\nfn a() {}\n```\nDone".into(), None));
    }

    #[test]
    fn two_actions_in_one_reply_are_none() {
        assert_eq!(passed(&[&READ.replace("a.rs", "b.rs"), " ", READ]).1, None);
    }

    fn request(persist: bool) -> Request {
        Request {
            provider: Provider::Claude,
            cli: Default::default(),
            images: Vec::new(),
            autonomous: false,
            prompt: "What is in a.rs?".into(),
            resume: None,
            resume_origin: None,
            persist,
            session_key: "0".repeat(32),
            model: None,
            effort: None,
            shared_root: None,
            worktree: None,
            replay: None,
            sources: Vec::new(),
            project: None,
            tools: Tools { folders: vec![Folder { name: "app".into(), path: "/app".into() }], ..Default::default() },
        }
    }

    #[test]
    fn the_result_of_an_action_goes_back_and_the_answer_follows() {
        for persist in [false, true] {
            let request = request(persist);
            let (mut prompts, mut text) = (Vec::new(), String::new());
            let end = drive(
                &request,
                &mut |event| {
                    if let Event::Text(part) = event {
                        text.push_str(&part);
                    }
                },
                |prompt, _, emit| {
                    prompts.push(prompt);
                    emit(Event::Text(if prompts.len() == 1 { format!("Looking.\n{READ}") } else { "It is empty.".into() }));
                    Ok(Turn { reply: String::new(), session: Some("id".into()), usage: Usage { input: 1, output: 1, thinking: 0 } })
                },
                |action, _| Ok(format!("content of {}", action.path)),
            );
            assert_eq!(end.unwrap().as_deref(), persist.then_some("id"));
            assert_eq!(text, "Looking.\n\n\nIt is empty.");
            assert!(prompts[1].contains("content of a.rs") && prompts[1].contains("What is in a.rs?") != persist);
        }
    }

    #[test]
    fn a_misformed_action_goes_back_once_and_then_is_the_answer() {
        const WRONG: &str = r#"{"action":"read","path":"a.rs","text":120}"#;
        for (replies, asked, answer) in [(vec![WRONG, "Empty."], 2, "Empty."), (vec![WRONG, WRONG], 2, WRONG), (vec![r#"{"action":"list"}"#, "Two files."], 2, "Two files.")] {
            let (mut prompts, mut text, mut ran) = (Vec::new(), String::new(), 0);
            let request = request(false);
            let end = drive(
                &request,
                &mut |event| {
                    if let Event::Text(part) = event {
                        text.push_str(&part);
                    }
                },
                |prompt, _, emit| {
                    emit(Event::Text(replies[prompts.len()].into()));
                    prompts.push(prompt);
                    Ok(Turn { reply: String::new(), session: None, usage: Usage::default() })
                },
                |_, _| {
                    ran += 1;
                    Ok("done".into())
                },
            );
            assert!(end.is_ok());
            assert_eq!((prompts.len(), text.as_str()), (asked, answer));
            assert_eq!(prompts[1].contains("could not read"), ran == 0, "a missing field is an empty one");
        }
    }

    /// Uses the accounts of the installed CLIs: `cargo-test -p app the_installed_agents_read --ignored`.
    #[cfg(unix)]
    #[test]
    #[ignore = "needs signed-in CLIs"]
    fn the_installed_agents_read_the_project_and_stream() {
        let wanted = std::env::var("AGENTS").unwrap_or_else(|_| "codex claude cursor".into());
        for (name, provider) in [("codex", Provider::Codex), ("claude", Provider::Claude), ("cursor", Provider::Cursor)] {
            if !wanted.contains(name) {
                continue;
            }
            let folder = std::env::temp_dir().canonicalize().unwrap().join(format!("islecode-free-{:x}", getrandom::u64().unwrap()));
            std::fs::create_dir_all(folder.join("src")).unwrap();
            std::fs::write(folder.join("src/config.rs"), "pub const CODE: &str = \"zebra-7431\";\n").unwrap();
            let ask = |prompt: &str| {
                let request = Request {
                    provider,
                    prompt: prompt.into(),
                    session_key: exthost::main_thread_storage::generate_uuid().replace('-', ""),
                    tools: Tools {
                        folders: vec![Folder { name: "app".into(), path: folder.clone() }],
                        rg: search::ripgrep::rg_path(std::path::Path::new(env!("VSCODE_SRC"))),
                        host: Vec::new(),
                    },
                    ..request(false)
                };
                let (mut text, mut parts, mut steps) = (String::new(), 0, Vec::new());
                let started = Instant::now();
                let result = super::super::run(request, Default::default(), |event| match event {
                    Event::Text(part) => {
                        parts += 1;
                        text.push_str(&part);
                    }
                    Event::Restart => text.clear(),
                    Event::Approval { step, reply, .. } => {
                        steps.push(step.title);
                        reply.send(true).unwrap();
                    }
                    _ => {}
                });
                println!("{name}: {result:?} {:?} parts {parts} steps {steps:?}\n{text}\n", started.elapsed());
                (text, steps)
            };
            let (text, steps) = ask("What is the value of the constant CODE in this project?");
            assert!(text.contains("zebra-7431") && !steps.is_empty() && !text.contains("\"action\""), "{name}");
            let (text, steps) = ask("In two sentences: what is a river?");
            assert!(!text.is_empty() && steps.is_empty(), "{name}");
            std::fs::remove_dir_all(&folder).unwrap();
        }
    }
}
