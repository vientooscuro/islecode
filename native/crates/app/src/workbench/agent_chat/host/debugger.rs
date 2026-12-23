//! The paused program as text for an agent: its call stack, its exception and its variables. It only reads what the
//! debugger has: no expression is evaluated and no getter opened, because both run code of the program. The Variables
//! and Call Stack views stay as they are.
use super::super::super::agent_tree::{private_path, working_text};
use super::*;
use crate::debug::session::{StackFrame, Thread, Variable};
use regex::Regex;
use std::sync::LazyLock;

/// For everything one action asks the debugger.
const LIMIT: Duration = Duration::from_secs(12);
const MAX_REQUESTS: usize = 24;
/// Children of one variable. The agent can ask for one of the rest by its name.
const PAGE: usize = 50;
/// Children shown under a variable that nobody asked for.
const PEEK: usize = 12;
const MAX_VALUE: usize = 300;
const MAX_TEXT: usize = 16 * 1024;
const MAX_TRACE: usize = 4 * 1024;
/// Frames of the project whose code and variables "Explain This Stop" brings along.
const OWN_FRAMES: usize = 3;
const AROUND: usize = 5;
const RUNS: &str = "The program runs again. Its variables can be read only while it is paused.";
const MOVED: &str = "The program stopped somewhere else since the call stack was read. Ask for the stack again.";
const HIDDEN: &str = "[hidden: the name looks secret]";
/// The summary of an object or a dictionary shows the values in it. Its rows still come one by one, each judged by its name.
const SUMMARY: &str = "[hidden: something in it looks secret]";
const LAZY: &str = "[not read: this would run code of the program]";

static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)pass(?:word|wd|phrase|code)|\bpwd\b|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization|bearer|session[_-]?id|\bjwt\b|\botp\b|\bcvv\b").expect("a fixed pattern")
});
/// An entry of a dictionary as LLDB sums it up: `key = "apiKey", value = "..."`.
static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\bkey = "?([^",)]*)"#).expect("a fixed pattern"));

fn secret(variable: &Variable) -> bool {
    SECRET.is_match(&variable.name) || ENTRY.captures(&variable.value).is_some_and(|key| SECRET.is_match(&key[1]))
}

/// One stop of one thread. The numbers of its frames and variables hold until the thread goes on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Stop {
    session: String,
    thread: i64,
    since: u64,
}

impl Workbench {
    /// The stop the user looks at.
    pub(super) fn agent_stop(&self) -> Option<Stop> {
        let session = self.debug.focused_session()?;
        let focused = self.debug.focus.thread.and_then(|id| session.thread(id)).filter(|thread| thread.stopped);
        let thread = focused.or_else(|| session.threads.iter().find(|thread| thread.stopped))?;
        Some(Stop { session: session.id.clone(), thread: thread.id, since: session.repl_references_from })
    }

    fn stopped_thread(&self, stop: &Stop) -> Option<&Thread> {
        let session = self.debug.session(&stop.session).filter(|session| !session.exited && session.repl_references_from == stop.since)?;
        session.thread(stop.thread).filter(|thread| thread.stopped)
    }

    /// Where a frame is, for a text that leaves the editor: a path only inside of the project.
    fn frame_place(&self, frame: &StackFrame) -> String {
        match self.own_file(frame) {
            Some((_, file)) => format!("{}:{}", file.display(), frame.line),
            None => one_line(&frame.source_name(), 120),
        }
    }

    /// The workspace folder and the path in it, where the frame is in the project and not in a private file.
    fn own_file(&self, frame: &StackFrame) -> Option<(PathBuf, PathBuf)> {
        let path = Path::new(frame.path()?);
        let folder = self.workspace_folders().into_iter().find(|folder| path.starts_with(folder))?;
        let file = path.strip_prefix(&folder).ok()?.to_owned();
        (!private_path(&file)).then_some((folder, file))
    }

    fn stack_text(&self, stop: &Stop, exception: Option<&Value>) -> Option<String> {
        let thread = self.stopped_thread(stop)?;
        let session = self.debug.session(&stop.session)?;
        let mut text = format!("{} in thread {}", one_line(&thread.state_label(), 300), one_line(&thread.name, 120));
        if session.threads.len() > 1 {
            text.push_str(&format!(" (one of {})", session.threads.len()));
        }
        text.push('\n');
        let info = exception.unwrap_or(&Value::Null);
        let parts = [&info["exceptionId"], &info["description"], &thread.stopped_details["text"]];
        let mut said: Vec<&str> = Vec::new();
        for part in parts.into_iter().filter_map(Value::as_str).filter(|part| !part.trim().is_empty()) {
            if !said.iter().any(|known| known.contains(part)) {
                said.push(part);
            }
        }
        if !said.is_empty() {
            text.push_str(&format!("Exception: {}\n", bounded(said.join("\n"), MAX_TRACE)));
        }
        if let Some(trace) = info["details"]["stackTrace"].as_str() {
            text.push_str(&format!("Where it was thrown:\n{}\n", bounded(trace.to_owned(), MAX_TRACE)));
        }
        text.push_str("Call stack:\n");
        for (index, frame) in thread.frames.iter().enumerate() {
            text.push_str(&format!("#{index} {} at {}\n", one_line(&frame.name, 300), self.frame_place(frame)));
        }
        if thread.total_frames.is_some_and(|total| total as usize > thread.frames.len()) {
            text.push_str("[more frames below]\n");
        }
        Some(text)
    }
}

/// Reads the debugger for one action. Its requests share one time limit and one number.
struct Reader<'a> {
    wb: &'a WeakEntity<Workbench>,
    cx: &'a mut AsyncApp,
    stop: Stop,
    limit: gpui::Timer,
    requests: usize,
}

impl<'a> Reader<'a> {
    fn new(wb: &'a WeakEntity<Workbench>, cx: &'a mut AsyncApp, stop: Stop) -> Self {
        let limit = cx.background_executor().timer(LIMIT);
        Self { wb, cx, stop, limit, requests: MAX_REQUESTS }
    }

    fn read<R>(&mut self, read: impl FnOnce(&mut Workbench, &Stop) -> Option<R>) -> Result<R, String> {
        let stop = &self.stop;
        self.wb.update(self.cx, |wb, _| wb.stopped_thread(stop).is_some().then(|| read(wb, stop)).flatten()).ok().flatten().ok_or_else(|| RUNS.into())
    }

    async fn request(&mut self, command: &str, arguments: Value) -> Result<Value, String> {
        self.requests = self.requests.checked_sub(1).ok_or("[too many values to read at once]")?;
        let reply = self.read(|wb, stop| Some(wb.dap_request(&stop.session, command, arguments)))?;
        let answer = match select(reply, &mut self.limit).await {
            Either::Left((Ok(Ok(body)), _)) => Ok(body),
            Either::Left((Ok(Err(error)), _)) => Err(one_line(error["message"].as_str().unwrap_or("The debugger refused."), 300)),
            Either::Left(_) => Err("The debugger ended.".into()),
            Either::Right(_) => Err("The debugger did not answer in time.".into()),
        };
        // The answer may have come after the program went on. Its numbers mean something else then.
        self.read(|_, _| Some(()))?;
        answer
    }

    async fn exception(&mut self) -> Result<Option<Value>, String> {
        let thread = self.read(|wb, stop| {
            let asks = wb.debug.session(&stop.session)?.capabilities["supportsExceptionInfoRequest"] == true;
            Some((asks && wb.stopped_thread(stop)?.stopped_details["reason"] == "exception").then_some(stop.thread))
        })?;
        let Some(thread) = thread else { return Ok(None) };
        let info = self.request("exceptionInfo", json!({ "threadId": thread })).await;
        // Without the details the reason of the stop still helps.
        self.read(|_, _| Some(()))?;
        Ok(info.ok())
    }

    async fn stack(&mut self) -> Result<String, String> {
        let exception = self.exception().await?;
        self.read(|wb, stop| wb.stack_text(stop, exception.as_ref()))
    }

    /// The scopes that cost nothing to read. Registers say little and are many.
    async fn scopes(&mut self, frame: i64) -> Result<Vec<Variable>, String> {
        let body = self.request("scopes", json!({ "frameId": frame })).await?;
        let scopes = body["scopes"].as_array().into_iter().flatten();
        Ok(scopes.filter(|scope| scope["presentationHint"] != "registers" && scope["name"] != "Registers").map(Variable::from_dap).filter(|scope| !scope.expensive).collect())
    }

    /// The first children of a row, and whether there are more.
    async fn children(&mut self, parent: &Variable, page: usize) -> Result<(Vec<Variable>, bool), String> {
        let indexed = parent.indexed_variables.unwrap_or_default() as usize;
        let mut arguments = json!({ "variablesReference": parent.variables_reference });
        if indexed > page {
            // Without a page the debugger would send every element of the array.
            for (name, value) in [("filter", json!("indexed")), ("start", json!(0)), ("count", json!(page))] {
                arguments[name] = value;
            }
        }
        let body = self.request("variables", arguments).await?;
        let mut rows: Vec<Variable> = body["variables"].as_array().into_iter().flatten().take(page + 1).map(Variable::from_dap).collect();
        let more = rows.len() > page || indexed > page;
        // A dictionary can give an entry as two rows. Here every way to the value passes.
        if rows.iter().any(|row| row.name == "key" && SECRET.is_match(&row.value)) {
            for row in rows.iter_mut().filter(|row| row.name == "value") {
                (row.value, row.variables_reference) = (HIDDEN.into(), 0);
            }
        }
        rows.truncate(page);
        Ok((rows, more))
    }

    /// Follows the names down from the scopes of the frame. It never evaluates them.
    async fn find(&mut self, frame: i64, names: &[String]) -> Result<Variable, String> {
        let missing = |name: &str| format!("There is no variable {}.", one_line(name, 100));
        let (first, rest) = names.split_first().ok_or("Name a variable.")?;
        let mut found = None;
        for scope in self.scopes(frame).await? {
            let (rows, _) = self.children(&scope, 10 * PAGE).await?;
            found = rows.into_iter().find(|row| row.name == *first);
            if found.is_some() {
                break;
            }
        }
        let mut variable = found.ok_or_else(|| missing(first))?;
        for name in rest {
            if secret(&variable) {
                break;
            }
            if variable.is_lazy() {
                return Err(LAZY.into());
            }
            let index = name.strip_prefix('[').and_then(|name| name.strip_suffix(']')).and_then(|index| index.parse::<u64>().ok());
            let indexed = variable.indexed_variables.unwrap_or_default();
            variable = match index.filter(|index| *index < indexed) {
                Some(index) => {
                    let body = self.request("variables", json!({ "variablesReference": variable.variables_reference, "filter": "indexed", "start": index, "count": 1 })).await?;
                    body["variables"].get(0).map(Variable::from_dap)
                }
                None if variable.variables_reference > 0 => self.children(&variable, 10 * PAGE).await?.0.into_iter().find(|row| row.name == *name),
                None => None,
            }
            .ok_or_else(|| missing(name))?;
        }
        Ok(variable)
    }

    /// The children of a row with a look into each, as far as the requests last.
    async fn rows(&mut self, parent: &Variable, indent: usize, page: usize, peek: bool, text: &mut String) -> Result<(), String> {
        let (rows, more) = self.children(parent, page).await?;
        for row in rows {
            if text.len() > MAX_TEXT {
                break;
            }
            text.push_str(&row_text(&row, indent));
            // Two requests stay for the rows after this one.
            if peek && row.has_children() && !secret(&row) && self.requests > 2 {
                let mut inner = String::new();
                match Box::pin(self.rows(&row, indent + 1, PEEK, false, &mut inner)).await {
                    Ok(()) => text.push_str(&inner),
                    Err(error) if error == RUNS => return Err(error),
                    Err(error) => text.push_str(&format!("{}{error}\n", "  ".repeat(indent + 1))),
                }
            }
        }
        if more {
            text.push_str(&format!("{}[more]\n", "  ".repeat(indent)));
        }
        Ok(())
    }

    async fn frame(&mut self, frame: i64, page: usize) -> Result<String, String> {
        let mut text = String::new();
        for scope in self.scopes(frame).await? {
            text.push_str(&format!("{}:\n", one_line(&scope.name, 80)));
            // Globals can be thousands, and rarely explain a stop.
            let local = !scope.name.to_lowercase().contains("global") && !scope.name.to_lowercase().contains("static");
            match self.rows(&scope, 1, if local { page } else { PEEK }, local, &mut text).await {
                Ok(()) => {}
                Err(error) if error == RUNS => return Err(error),
                Err(error) => text.push_str(&format!("  {error}\n")),
            }
        }
        Ok(if text.is_empty() { "This frame has no variables.\n".into() } else { text })
    }
}

fn row_text(row: &Variable, indent: usize) -> String {
    let value = if secret(row) {
        HIDDEN.into()
    } else if row.is_lazy() {
        LAZY.into()
    } else if SECRET.is_match(&row.value) && row.value != HIDDEN && (row.variables_reference > 0 || row.value.contains([':', '='])) {
        SUMMARY.into()
    } else {
        one_line(&row.value, MAX_VALUE)
    };
    let kind = row.type_name.as_deref().filter(|kind| !kind.is_empty()).map(|kind| format!(": {}", one_line(kind, 120))).unwrap_or_default();
    format!("{}{}{kind} = {value}\n", "  ".repeat(indent), one_line(&row.name, 120))
}

/// `user.items[0].name` as the names of the rows: `user`, `items`, `[0]`, `name`.
fn names(path: &str) -> Vec<String> {
    path.replace('[', ".[").split('.').map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned).collect()
}

pub(super) fn plan(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller) -> Result<HostReply, String> {
    let agent = wb.update(cx, |wb, _| wb.agent_stop().is_some().then(|| caller.agent(wb))).ok().flatten().ok_or(RUNS)?.ok_or(GONE)?;
    Ok(HostReply::ask(Question {
        title: format!("Share Variables With {agent}?"),
        detail: format!(
            "The call stack, the exception and variables of the paused program go to {agent}. Values can hold personal data. A value whose name looks secret is hidden, and no code of the program runs.\nA yes holds until this turn ends."
        ),
        grant: "debugger".into(),
        plan: Plan::Debugger,
    }))
}

fn current(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller) -> Result<Stop, String> {
    wb.update(cx, |wb, _| caller.session(wb).is_some().then(|| wb.agent_stop())).ok().flatten().ok_or(GONE)?.ok_or_else(|| RUNS.into())
}

pub(super) async fn stack(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller) -> Result<HostReply, String> {
    let stop = current(wb, cx, caller)?;
    let mut reader = Reader::new(wb, cx, stop);
    let text = reader.stack().await?;
    reader.read(|wb, stop| {
        wb.agent_chat.host.stacks.insert(caller.key.clone(), stop.since);
        Some(())
    })?;
    Ok(HostReply { text: bounded(outgoing(&text), MAX_TEXT), ..Default::default() })
}

pub(super) async fn variables(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, call: &HostCall) -> Result<HostReply, String> {
    let stop = current(wb, cx, caller)?;
    let mut reader = Reader::new(wb, cx, stop);
    let known = reader.read(|wb, stop| Some(wb.agent_chat.host.stacks.get(&caller.key).is_none_or(|since| *since == stop.since)))?;
    if !known {
        return Err(MOVED.into());
    }
    let index = call.path.trim().trim_start_matches('#');
    let index = if index.is_empty() { Some(0) } else { index.parse::<usize>().ok() };
    let (frame, title) = reader
        .read(|wb, stop| {
            let frames = &wb.stopped_thread(stop)?.frames;
            Some(index.and_then(|index| Some((frames.get(index)?, index))).map(|(frame, index)| (frame.id, format!("#{index} {} at {}", one_line(&frame.name, 300), wb.frame_place(frame)))))
        })?
        .ok_or("There is no such frame. path is a frame's number from stack.")?;
    let names = names(&call.text);
    let mut text = format!("{title}\n");
    if names.is_empty() {
        text.push_str(&reader.frame(frame, PAGE).await?);
    } else {
        let variable = reader.find(frame, &names).await?;
        text.push_str(&row_text(&variable, 0));
        if variable.has_children() && !secret(&variable) {
            reader.rows(&variable, 1, PAGE, true, &mut text).await?;
        }
    }
    Ok(HostReply { text: bounded(outgoing(&text), MAX_TEXT), ..Default::default() })
}

/// The lines around the one a frame stands on.
fn code(text: &str, line: usize) -> String {
    let mut code = String::new();
    for (index, content) in text.lines().enumerate().skip(line.saturating_sub(AROUND + 1)).take(2 * AROUND + 1) {
        let mark = if index + 1 == line { '>' } else { ' ' };
        code.push_str(&format!("{mark} {:>5}  {}\n", index + 1, content.chars().take(400).collect::<String>()));
    }
    code
}

/// The whole stop for a draft: the stack, and the code and the variables of the project's own frames on top.
async fn explanation(reader: &mut Reader<'_>) -> Result<(String, Vec<PathBuf>), String> {
    let mut text = reader.stack().await?;
    let frames = reader.read(|wb, stop| {
        let frames = wb.stopped_thread(stop)?.frames.iter().enumerate().filter(|(_, frame)| !frame.deemphasized());
        Some(frames.filter_map(|(index, frame)| Some((index, frame.id, frame.line as usize, wb.own_file(frame)?))).take(OWN_FRAMES).collect::<Vec<_>>())
    })?;
    let mut roots = Vec::new();
    for (at, (index, frame, line, (root, file))) in frames.into_iter().enumerate() {
        text.push_str(&format!("\nFrame #{index}, {}:{line}\n", file.display()));
        let (dir, path) = (root.clone(), file.clone());
        let source = reader.cx.background_spawn(async move { working_text(&dir, &path).ok().flatten().map(|text| code(&text, line)) }).await;
        text.push_str(&source.unwrap_or_default());
        text.push_str("Variables\n");
        // One frame with many objects leaves something for the next.
        reader.requests = if at == 0 { MAX_REQUESTS } else { MAX_REQUESTS / 4 };
        match reader.frame(frame, if at == 0 { PAGE } else { PEEK }).await {
            Ok(variables) => text.push_str(&variables),
            Err(error) if error == RUNS => return Err(error),
            Err(error) => text.push_str(&format!("{error}\n")),
        }
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    Ok((text, roots))
}

impl Workbench {
    /// "Explain This Stop" of the Call Stack: fills a draft with the stop. The user sends it.
    pub(in crate::workbench::agent_chat) fn explain_stop(&mut self, args: &[Value], window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if !self.workspace_trust.is_trusted() {
            return Outcome::error("Trust the workspace to send this to an agent.");
        }
        let of = |(session, thread): (String, i64)| Some(Stop { since: self.debug.session(&session)?.repl_references_from, session, thread });
        let stop = self.context_thread(args).and_then(of).filter(|stop| self.stopped_thread(stop).is_some()).or_else(|| self.agent_stop());
        let Some(stop) = stop else {
            return Outcome::error("Pause the program first.");
        };
        // A second press while the debugger still answers adds nothing.
        if std::mem::replace(&mut self.agent_chat.host.explaining, true) {
            return Outcome::done();
        }
        let label = self.stopped_thread(&stop).map(|thread| {
            let own = thread.frames.iter().find(|frame| self.own_file(frame).is_some()).or(thread.frames.first());
            own.map_or_else(|| "Paused Program".to_owned(), |frame| format!("Paused Program · {}", self.frame_place(frame)))
        });
        let label = label.unwrap_or_default();
        cx.spawn_in(window, async move |wb, cx| {
            let result = explanation(&mut Reader::new(&wb, cx, stop)).await;
            let _ = wb.update_in(cx, |wb, window, cx| {
                wb.agent_chat.host.explaining = false;
                let handed = result.and_then(|(text, roots)| {
                    let item = Handover {
                        label,
                        text: bounded(outgoing(&text), 2 * MAX_TEXT),
                        draft: "Explain why the program stopped here and how to fix it.".into(),
                        roots: if roots.is_empty() { wb.workspace_folders() } else { roots },
                        image: None,
                    };
                    wb.hand_to_agent(item, window, cx)
                });
                if let Err(error) = handed {
                    wb.notify_error(error);
                }
                cx.notify();
            });
        })
        .detach();
        Outcome::done()
    }
}
