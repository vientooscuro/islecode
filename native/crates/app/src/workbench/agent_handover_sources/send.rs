//! The commands of "Send to Agent" and what they take from the panels.

use std::collections::HashMap;
use std::path::PathBuf;

use gpui::{ClickEvent, Context, Div, MouseButton, SharedString, Stateful, Window, prelude::*, px};
use serde_json::json;

use super::super::Workbench;
use super::super::agent_chat::Handover;
use super::super::agent_tree::{attachment_path_allowed, private_path, working_text};
use super::super::hover::{HoverContent, HoverOptions};
use super::super::scm_view::stop_action_mouse_down;
use super::super::testing_item_menu::test_ids;
use super::*;
use crate::commands::Outcome;
use crate::editor::text_between;
use crate::output::OUTPUT_SCHEME;
use crate::quick_input::path_label;

#[cfg(test)]
mod tests;

pub(crate) const LABEL: &str = "Send to Agent";
pub(crate) const ICON: &str = "comment-discussion";
/// Set as the editor's context menu opens, not with every key.
pub(crate) const PROBLEM_AT_CURSOR: &str = "islecode.problemAtCursor";
/// `{ result, task, test, message }` of a Test Results row, a test of the Test Explorer, or nothing for the last run.
pub(crate) const TESTS_COMMAND: &str = "islecode.agents.sendTests";
pub(crate) const PROBLEMS_COMMAND: &str = "islecode.agents.sendProblems";
pub(crate) const EDITOR_PROBLEM: &str = "islecode.agents.sendProblemAtCursor";
/// A terminal's id, or nothing for the last task that failed.
pub(crate) const TASK_COMMAND: &str = "islecode.agents.sendTask";
pub(crate) const OUTPUT_COMMAND: &str = "islecode.agents.sendOutput";
pub(crate) const EXCEPTION_COMMAND: &str = "islecode.agents.sendException";
/// A terminal's id and the index of a command in it, or nothing for the last one of the active terminal.
pub(crate) const TERMINAL_COMMAND: &str = "islecode.agents.sendTerminal";

/// The Command Palette: each command with its category, as all have one label.
pub(crate) const COMMANDS: &[(&str, &str)] = &[
    (TESTS_COMMAND, "Test Results"),
    (PROBLEMS_COMMAND, "Problems"),
    (EDITOR_PROBLEM, "Problem at Cursor"),
    (TASK_COMMAND, "Tasks"),
    (OUTPUT_COMMAND, "Output"),
    (EXCEPTION_COMMAND, "Exception"),
    (TERMINAL_COMMAND, "Terminal"),
];

/// The code of so many problems. The rest go without.
const MAX_SNIPPETS: usize = 20;
/// The rows of a terminal that is read off its screen.
const TERMINAL_ROWS: usize = 1000;

/// Where the lines around a problem are.
struct Code {
    root: PathBuf,
    path: PathBuf,
    /// What an open editor shows, by the number of the first line. Else the file is read.
    open: Option<(usize, Vec<String>)>,
}

/// The snippets, read from disk where no editor has the file.
fn read_code(found: Vec<(Problem, Option<Code>)>) -> Vec<Problem> {
    let mut files: HashMap<PathBuf, Option<Vec<String>>> = HashMap::new();
    let read = |root: &Path, path: &Path| Some(working_text(root, path.strip_prefix(root).ok()?).ok()??.lines().map(str::to_owned).collect());
    found
        .into_iter()
        .map(|(mut problem, code)| {
            let (start, end) = (problem.marker.start_line, problem.marker.end_line);
            match code {
                Some(Code { root, path, open: Some((first, lines)) }) if attachment_path_allowed(&root, &path) => {
                    problem.code = snippet(|line| line.checked_sub(first).and_then(|index| lines.get(index)).map(String::as_str), start, end);
                }
                Some(Code { root, path, open: None }) => {
                    let lines = files.entry(path).or_insert_with_key(|path| read(&root, path));
                    if let Some(lines) = lines {
                        problem.code = snippet(|line| lines.get(line.checked_sub(1)?).map(String::as_str), start, end);
                    }
                }
                _ => {}
            }
            problem
        })
        .collect()
}

/// The last of `lines[..end]` that `tail` may need, without those the filter hides.
fn last_lines(lines: &[String], end: usize, shown: impl Fn(usize) -> bool) -> String {
    let (mut picked, mut left) = (Vec::new(), 4 * TEXT);
    for index in (0..end.min(lines.len())).rev().filter(|index| shown(*index)) {
        picked.push(lines[index].as_str());
        let Some(rest) = left.checked_sub(lines[index].len() + 1) else { break };
        left = rest;
    }
    picked.reverse();
    picked.join("\n")
}

impl Workbench {
    pub(in crate::workbench) fn register_agent_handover(&mut self) {
        self.commands.register(TESTS_COMMAND, |workbench, args, window, cx| {
            let source = workbench.tests_for_agent(&args);
            workbench.send_to_agent(source, window, cx)
        });
        self.commands.register(PROBLEMS_COMMAND, |workbench, _, window, cx| {
            let markers = workbench.shown_problem_markers();
            workbench.send_problems_to_agent(markers, "There are no problems to send.", window, cx)
        });
        self.commands.register(EDITOR_PROBLEM, |workbench, _, window, cx| {
            let markers = workbench.markers_at_cursor();
            workbench.send_problems_to_agent(markers, "There is no problem at the cursor.", window, cx)
        });
        self.commands.register(TASK_COMMAND, |workbench, args, window, cx| {
            let terminal = args.first().and_then(Value::as_u64).map(|id| id as u32).or_else(|| workbench.tasks.last_failed(false));
            let source = terminal.and_then(|terminal| workbench.task_for_agent(terminal)).ok_or_else(|| "No task has failed.".to_owned());
            workbench.send_to_agent(source, window, cx)
        });
        self.commands.register(OUTPUT_COMMAND, |workbench, _, window, cx| {
            let source = workbench.output_for_agent();
            workbench.send_to_agent(source, window, cx)
        });
        self.commands.register(EXCEPTION_COMMAND, |workbench, _, window, cx| {
            let source = workbench.exception_for_agent();
            workbench.send_to_agent(source, window, cx)
        });
        self.commands.register(TERMINAL_COMMAND, |workbench, args, window, cx| {
            let source = workbench.terminal_for_agent(&args);
            workbench.send_to_agent(source, window, cx)
        });
    }

    /// Attaches it to a chat, or says why not where the user looks: in a notification.
    fn send_to_agent(&mut self, source: Result<Source, String>, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let roots = self.workspace_folders();
        let sent = source.and_then(|Source { label, text, draft }| self.hand_to_agent(Handover { label, text, draft: draft.into(), roots, image: None }, window, cx));
        if let Err(message) = sent {
            self.notify_error(message);
            cx.notify();
        }
        Outcome::done()
    }

    /// The button of a row or a bar.
    pub(in crate::workbench) fn agent_button(&self, id: impl Into<SharedString>, cx: &mut Context<Self>, send: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> Stateful<Div> {
        let id = id.into();
        let hover = self.color("toolbar.hoverBackground");
        self.icon(ICON, 22., 16., self.foreground_or("icon.foreground"))
            .id(id.clone())
            .debug_selector({
                let id = id.clone();
                move || id.to_string()
            })
            .role(gpui::Role::Button)
            .aria_label(LABEL)
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .on_mouse_down(MouseButton::Left, stop_action_mouse_down)
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                send(workbench, window, cx);
            }))
            .child(self.hover_target(id, HoverContent::Text(LABEL.into()), HoverOptions::action_item()))
    }

    /// `agent_button` of a command without arguments.
    pub(in crate::workbench) fn agent_command_button(&self, command: &'static str, cx: &mut Context<Self>) -> Stateful<Div> {
        self.agent_button(command, cx, move |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)))
    }

    fn tests_for_agent(&self, args: &[Value]) -> Result<Source, String> {
        let results = &self.testing.results;
        let row = args.first().filter(|row| row["result"].is_string());
        let ids = test_ids(args);
        let (result, only) = if let Some(row) = row {
            let index = |key: &str| row[key].as_u64().map(|index| index as usize);
            let result = results.iter().find(|result| row["result"] == result.id.as_str());
            (result.ok_or("The results of this run are gone.")?, Failures { task: index("task"), test: row["test"].as_str(), message: index("message") })
        } else if let Some(id) = ids.first() {
            let result = results.iter().find(|result| result.items.contains_key(id));
            (result.ok_or("This test has not run yet.")?, Failures { test: Some(id), ..Default::default() })
        } else {
            (results.iter().find(|result| !result.tasks.is_empty()).ok_or("No test has run yet.")?, Failures::default())
        };
        let workspace = self.workspace();
        failed_tests(result, &only, &|path| path_label(path, workspace)).ok_or_else(|| "No test failed in this run.".into())
    }

    /// The problem without its code, and where that is. `None` for a file that never goes to an agent.
    fn problem_for_agent(&self, marker: &Arc<Marker>, with_code: bool) -> Option<(Problem, Option<Code>)> {
        let workspace = self.workspace();
        let path = crate::editor_history::file_path(&marker.resource);
        let mut code = None;
        if let Some(path) = &path {
            let root = workspace.and_then(|workspace| workspace.folder_of(path)?.local_path());
            // Outside of the project only the name counts, as every absolute path has a hidden part.
            let inside = root.and_then(|root| path.strip_prefix(root).ok()).or_else(|| path.file_name().map(Path::new));
            if inside.is_none_or(private_path) {
                return None;
            }
            if let Some(root) = root.filter(|_| with_code) {
                let open = self.editors.model("file", path).map(|editor| {
                    let first = marker.start_line.saturating_sub(AROUND).max(1);
                    let lines = editor.document().lines.iter().skip(first - 1).take(2 * AROUND + MAX_COVERED).cloned().collect();
                    (first, lines)
                });
                code = Some(Code { root: root.to_owned(), path: path.clone(), open });
            }
        }
        let place = |path: &Path| path_label(path, workspace);
        let related = marker.related_information.as_array().map_or(&[][..], Vec::as_slice).iter().take(MAX_RELATED);
        let related = related.filter_map(|related| Some(format!("{}: {}", position(&related["resource"], &related["startLineNumber"], &related["startColumn"], &place)?, related["message"].as_str()?))).collect();
        let place = path.as_deref().map_or_else(|| marker.resource.clone(), place);
        Some((Problem { place, marker: marker.clone(), code: String::new(), related }, code))
    }

    /// The files are read in the background. A second press takes the place of the first.
    pub(in crate::workbench) fn send_problems_to_agent(&mut self, mut markers: Vec<Arc<Marker>>, none: &str, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if markers.is_empty() {
            return self.send_to_agent(Err(none.into()), window, cx);
        }
        markers.sort_by_key(|marker| Reverse(marker.severity));
        let count = markers.len();
        // Nothing is read for a workspace that `hand_to_agent` refuses.
        let trusted = self.workspace_trust.is_trusted();
        let found: Vec<_> = markers.iter().enumerate().filter_map(|(index, marker)| self.problem_for_agent(marker, trusted && index < MAX_SNIPPETS)).collect();
        let left_out = count - found.len();
        let folders = self.workspace_folders();
        let read = cx.background_spawn(async move { read_code(found) });
        self.problems.sending = Some(cx.spawn_in(window, async move |workbench, cx| {
            let found = read.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                // Another project took the window meanwhile.
                if workbench.workspace_folders() != folders {
                    return;
                }
                let source = problems(found, left_out).ok_or_else(|| "The problems are in private files, which are not sent to agents.".to_owned());
                workbench.send_to_agent(source, window, cx);
            });
        }));
        Outcome::done()
    }

    /// A terminal's task: the one that ended there or still runs.
    fn task_for_agent(&self, terminal: u32) -> Option<Source> {
        let (ended, owners) = self.tasks.task_in(terminal)?;
        let output = self.terminal_view.instance(terminal)?.buffer_tail(TERMINAL_ROWS);
        let markers = owners.iter().flat_map(|owner| self.diagnostics.service.read(crate::markers::ReadOptions { owner: Some(owner), take: Some(MAX_PROBLEMS), ..Default::default() }));
        let problems = markers.filter_map(|marker| Some(self.problem_for_agent(&marker, false)?.0)).collect();
        Some(task(&ended, problems, &output))
    }

    fn terminal_for_agent(&self, args: &[Value]) -> Result<Source, String> {
        let number = |index: usize| args.get(index).and_then(Value::as_u64);
        let id = number(0).map(|id| id as u32).or_else(|| self.terminal_view.active_instance_id()).ok_or("Open a terminal first.")?;
        let instance = self.terminal_view.instance(id).ok_or("This terminal is closed.")?;
        let place = |cwd: &str| path_label(Path::new(cwd), None);
        if let Some(index) = number(1) {
            let ran = instance.commands.get(index as usize).ok_or("This command is gone.")?;
            return Ok(command(&Ran { command: &ran.command, cwd: ran.cwd.as_deref().map(place), exit_code: ran.exit_code, running: false, output: &ran.output }));
        }
        if let Some(source) = self.task_for_agent(id) {
            return Ok(source);
        }
        if let Some(running) = instance.running_command() {
            return Ok(command(&Ran { command: &running.command, cwd: instance.cwd.as_deref().map(place), exit_code: None, running: true, output: &running.output }));
        }
        if let Some(ran) = instance.commands.iter().rev().find(|ran| !ran.command.is_empty()) {
            return Ok(command(&Ran { command: &ran.command, cwd: ran.cwd.as_deref().map(place), exit_code: ran.exit_code, running: false, output: &ran.output }));
        }
        terminal(&instance.title(), &instance.buffer_tail(TERMINAL_ROWS)).ok_or_else(|| "This terminal has no output yet.".into())
    }

    fn output_for_agent(&self) -> Result<Source, String> {
        // A channel can also be open in the editor area.
        let editor = self.editors.active().filter(|editor| editor.document().scheme == OUTPUT_SCHEME).or_else(|| self.output_editor()).ok_or("Open an output channel first.")?;
        let document = editor.document();
        let selection = editor.selection();
        let (start, end) = (selection.start(), selection.end());
        let selected = start != end;
        let text = match selected {
            true => {
                let mut left = 4 * TEXT;
                let first = (start.line..end.line).rev().take_while(|line| {
                    left = left.saturating_sub(document.lines[*line].len() + 1);
                    left > 0
                });
                let first = first.last().unwrap_or(end.line);
                text_between(&document.lines, start.max(crate::editor::Position::new(first, 0)), end)
            }
            false => last_lines(&document.lines, document.lines.len(), |line| !editor.folding.is_hidden(line)),
        };
        let channel = document.path.to_str().and_then(|id| self.output.channel(id)).map_or("Output", |channel| channel.label.as_str());
        output(channel, &text, selected).ok_or_else(|| "There is no output to send.".into())
    }

    fn exception_for_agent(&self) -> Result<Source, String> {
        let widget = self.debug_view.exception.as_ref().ok_or("The debugger has not stopped on an exception.")?;
        let path = crate::editor_history::file_path(&widget.model_uri);
        let at = path.map(|path| format!("{}:{}", path_label(&path, self.workspace()), widget.line));
        Ok(exception(&widget.info, at.as_deref()))
    }

    /// The names a terminal's selection goes under: its command, where the shell reports them.
    pub(in crate::workbench) fn selected_command_name(&self) -> Option<String> {
        let instance = self.terminal_view.instance(self.terminal_view.active_instance_id()?)?;
        let line = instance.selection_line()?;
        let ran = instance.commands.iter().rev().find(|ran| ran.prompt_line.or(ran.command_line).is_some_and(|start| start <= line))?;
        (!ran.command.is_empty() && ran.end_line.is_none_or(|end| line <= end)).then(|| command_name(&ran.command, ran.exit_code))
    }
}

/// The argument of `TESTS_COMMAND` for a row of the Test Results.
pub(in crate::workbench) fn tests_argument(result: &str, task: Option<usize>, test: Option<&str>, message: Option<usize>) -> Vec<Value> {
    vec![json!({ "result": result, "task": task, "test": test, "message": message })]
}
