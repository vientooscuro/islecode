//! LLDB DAP binds function names and evaluates conditions. The workbench owns module filtering,
//! per-session counts and ordered actions: LLDB ignores `module` and `logMessage` on a function.

use super::{AsyncWindowContext, Context, DebugService, Reply, Session, Severity, Value, WeakEntity, Workbench, answer, json, on_workbench, oneshot};
use crate::debug::{DebugModel, FunctionBreakpoint, SymbolicOptions};
use crate::debug::symbolic::{Action, ActionKind};
use futures::future::{AbortHandle, Abortable, Either, select};
use std::time::Duration;

#[cfg(target_os = "macos")]
mod scripts;

pub(super) fn for_adapter(point: &FunctionBreakpoint, lldb: bool) -> Value {
    let mut dap = point.to_dap();
    // LLDB can skip the first N matching calls itself unless hits in other modules must be excluded.
    if lldb && point.symbolic.as_ref().is_some_and(|options| !options.module.is_empty()) && let Some(fields) = dap.as_object_mut() {
        fields.remove("hitCondition");
    }
    dap
}

impl Workbench {
    /// Retire a timed-out or abandoned action's request on its original adapter, even after a restart.
    fn breakpoint_request(&mut self, id: &str, command: &'static str, args: Value, limit: Duration, cx: &mut Context<Self>) -> Reply {
        let (sender, response) = oneshot::channel();
        let Some((handle, seq)) = self.send_dap_request(id, command, args, sender) else { return response };
        let (mut sender, reply) = oneshot::channel();
        let timer = cx.background_executor().timer(limit);
        cx.spawn(async move |this, cx| {
            let received = match select(response, select(timer, sender.cancellation())).await {
                Either::Left((result, _)) => Some(result),
                Either::Right(_) => None,
            };
            if let Some(result) = received {
                if let Ok(result) = result {
                    let _ = sender.send(result);
                }
                return;
            }
            let _ = this.update(cx, |wb, _| {
                if let Some(session) = wb.debug.sessions.iter_mut().find(|s| s.handle == handle)
                    && let Some(cancel) = session.cancel_request(seq)
                {
                    wb.host.send("ExtHostDebugService", "$sendDAMessage", vec![json!(handle), cancel]);
                }
            });
            let _ = sender.send(Err(json!({ "message": format!("LLDB took too long to answer {command}.") })));
        }).detach();
        reply
    }
}

#[derive(PartialEq)]
pub(super) struct Hit {
    handle: u32,
    stop: u64,
    revision: u64,
    thread: i64,
    adapter_id: i64,
    id: String,
    name: String,
    condition: Option<String>,
    first_hit: u64,
    options: SymbolicOptions,
}

impl Hit {
    pub(super) fn begin(debug: &mut DebugService, id: &str, body: &Value) -> Option<Self> {
        let session = debug.session_mut(id)?;
        if session.session_type() != "lldb-dap" {
            return None;
        }
        session.symbolic.invalidate();
        session.symbolic.stop += 1;
        let already_paused = std::mem::replace(&mut session.symbolic.paused, true);
        if already_paused || session.threads.iter().any(|thread| thread.stopped) {
            return None;
        }
        Self::resolve(debug.session(id)?, &debug.model, body)
    }

    fn resolve(session: &Session, model: &DebugModel, body: &Value) -> Option<Self> {
        if session.session_type() != "lldb-dap" || !session.initialized || session.no_debug() || session.terminated || session.exited
            || !model.breakpoints_activated || session.symbolic.functions_sent != session.symbolic.functions_bound
            || session.capabilities["supportsFunctionBreakpoints"] != true || body["reason"] != "breakpoint"
            || body["allThreadsStopped"] != true || body["threadCausedFocus"] == false || body["text"].as_str().is_some_and(|text| !text.is_empty())
        {
            return None;
        }
        let thread = body["threadId"].as_i64().filter(|id| *id > 0)?;
        // LLDB reports every breakpoint at a shared address, even one whose condition was false.
        let [adapter_id] = body["hitBreakpointIds"].as_array()?.as_slice() else { return None };
        let adapter_id = adapter_id.as_i64()?;
        let matches = |base: &crate::debug::BaseBreakpoint| base.id_from_adapter(&session.id) == Some(adapter_id);
        let point = model.function_breakpoints.iter().find(|point| matches(&point.base))?;
        let options = point.symbolic.as_ref()?;
        if !point.base.enabled || point.name.trim().is_empty() || !point.base.sessions_that_verified().any(|id| id == session.id)
            || (point.base.condition.is_some() && session.capabilities["supportsConditionalBreakpoints"] != true)
            || model.function_breakpoints.iter().filter(|other| matches(&other.base) || (other.base.enabled && other.name == point.name)).count() != 1
            || model.breakpoints.iter().any(|bp| matches(&bp.base))
            || model.data_breakpoints.iter().any(|bp| matches(&bp.base))
            || model.exception_breakpoints.iter().any(|bp| matches(&bp.base))
            || model.instruction_breakpoints.iter().any(|bp| matches(&bp.base))
        {
            return None;
        }
        let first_hit = point.base.hit_condition.as_deref().unwrap_or("1").parse::<u64>().ok().filter(|count| *count > 0)?;
        if first_hit > 1 && options.module.is_empty() && session.capabilities["supportsHitConditionalBreakpoints"] != true {
            return None;
        }
        Some(Self {
            handle: session.handle,
            stop: session.symbolic.stop,
            revision: session.symbolic.revision,
            thread,
            adapter_id,
            id: point.base.id.clone(),
            name: point.name.clone(),
            condition: point.base.condition.clone(),
            first_hit,
            options: options.clone(),
        })
    }

    pub(super) fn current(&self, session: &Session) -> bool {
        session.handle == self.handle && session.symbolic.stop == self.stop && !session.exited && !session.terminated
    }

    fn can_act(&self, debug: &DebugService, id: &str) -> bool {
        let Some(session) = debug.session(id) else { return false };
        let Some(thread) = session.thread(self.thread).filter(|thread| thread.stopped) else { return false };
        self.current(session) && Self::resolve(session, &debug.model, &thread.stopped_details).as_ref() == Some(self)
    }

    /// The stop and its binding must still be ours after every await, including a script confirmation.
    fn while_paused<R>(
        &self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, id: &str,
        step: impl FnOnce(&mut Workbench, &mut Context<Workbench>) -> R,
    ) -> Result<R, String> {
        on_workbench(this, cx, |wb, _, cx| {
            if !self.can_act(&wb.debug, id) || !wb.workspace_trust.is_trusted() {
                return Err("Breakpoint action canceled.".to_owned());
            }
            Ok(step(wb, cx))
        })?
    }

    async fn evaluate(
        &self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, id: &str, frame: i64, action: &Action,
    ) -> Result<String, String> {
        let command = action.kind == ActionKind::DebuggerCommand;
        let reply = self.while_paused(this, cx, id, |wb, cx| {
            let config = &wb.debug.session(id).expect("checked above").configuration;
            let prefix = config["commandEscapePrefix"].as_str().unwrap_or("`");
            let expression = if command && !action.value.starts_with(prefix) {
                format!("{prefix}{}", action.value)
            } else {
                action.value.clone()
            };
            let context = if command { "repl" } else { "watch" };
            let args = json!({ "expression": expression, "frameId": frame, "context": context });
            wb.breakpoint_request(id, "evaluate", args, Duration::from_secs(10), cx)
        })?;
        let body = answer(reply).await?;
        let result = body["result"].as_str().ok_or("LLDB returned no evaluation result.")?;
        // lldb-dap reports some invalid commands as successful replies, sometimes after a note.
        if command && command_failed(result) {
            return Err(result.to_owned());
        }
        Ok(result.to_owned())
    }

    async fn run_actions(
        &self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, id: &str, frame: i64, count: u64,
    ) -> Result<(), String> {
        for action in self.options.actions.iter() {
            let line = match action.kind {
                ActionKind::Log => {
                    let name = if self.options.label.trim().is_empty() { &self.name } else { &self.options.label };
                    format_message(&action.value, name, self.thread, count)
                }
                ActionKind::DebuggerCommand | ActionKind::Evaluate => self.evaluate(this, cx, id, frame, action).await?,
                ActionKind::Sound => {
                    let file = action.sound().ok_or("Unknown breakpoint sound.")?;
                    self.while_paused(this, cx, id, |wb, _| wb.play_signal_sound(file))?;
                    continue;
                }
                ActionKind::Pause => {
                    let delay = action.pause().ok_or("Invalid breakpoint pause.")?;
                    self.while_paused(this, cx, id, |_, cx| cx.notify())?;
                    cx.background_executor().timer(delay).await;
                    continue;
                }
                ActionKind::AppleScript | ActionKind::ShellScript => {
                    #[cfg(target_os = "macos")]
                    { self.confirm_script(this, cx, id, action).await? }
                    #[cfg(not(target_os = "macos"))]
                    return Err("Script actions require macOS.".into());
                }
            };
            if !line.is_empty() {
                self.while_paused(this, cx, id, |wb, cx| {
                    let line = if line.ends_with('\n') { line } else { line + "\n" };
                    wb.append_to_repl(id, &line, Severity::Info, None, cx);
                })?;
            }
        }
        Ok(())
    }

    /// Consult the top frame already fetched by handleStop. Failed or ambiguous lookups keep the regular pause.
    pub(super) async fn handle(&self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, id: &str, frames: &Value) -> bool {
        let Some(frame) = frames["stackFrames"].as_array().and_then(|frames| frames.first()) else { return false };
        let Some(frame_id) = frame["id"].as_i64() else { return false };
        let in_module = if self.options.module.is_empty() {
            true
        } else {
            let module = &frame["moduleId"];
            if !module.is_i64() && module.as_str().is_none_or(str::is_empty) {
                return false;
            }
            let reply = self.while_paused(this, cx, id, |wb, cx| {
                (wb.debug.session(id)?.capabilities["supportsModulesRequest"] == true)
                    .then(|| wb.breakpoint_request(id, "modules", json!({ "startModule": 0 }), Duration::from_secs(3), cx))
            });
            let Ok(Some(reply)) = reply else { return false };
            let Ok(body) = answer(reply).await else { return false };
            let Some(name) = module_name(&body, module) else { return false };
            name == self.options.module
        };
        let record = self.while_paused(this, cx, id, |wb, _| {
            if !in_module {
                return None;
            }
            let state = &mut wb.debug.session_mut(id).expect("checked above").symbolic;
            let skipped = if self.options.module.is_empty() { self.first_hit - 1 } else { 0 };
            let count = state.hits.entry(self.id.clone()).or_insert(skipped);
            *count = count.saturating_add(1);
            (*count >= self.first_hit).then_some(*count)
        });
        let Ok(count) = record else { return false };
        if let Some(count) = count {
            let (abort, registration) = AbortHandle::new_pair();
            let installed = self.while_paused(this, cx, id, |wb, _| {
                wb.debug.session_mut(id).expect("checked above").symbolic.pending_action = Some(abort);
            });
            if installed.is_err() {
                return false;
            }
            let actions = self.run_actions(this, cx, id, frame_id, count);
            let Ok(result) = Abortable::new(actions, registration).await else {
                #[cfg(target_os = "macos")]
                self.dismiss_script(this, cx);
                return false;
            };
            let finished = self.while_paused(this, cx, id, |wb, cx| {
                wb.debug.session_mut(id).expect("checked above").symbolic.pending_action = None;
                if let Err(error) = result {
                    wb.append_to_repl(id, &format!("Breakpoint action stopped: {}\n", error.trim_end()), Severity::Error, None, cx);
                    return false;
                }
                self.options.auto_continue
            });
            if !matches!(finished, Ok(true)) {
                return false;
            }
        }
        let resume = self.while_paused(this, cx, id, |wb, _| wb.dap_request(id, "continue", json!({ "threadId": self.thread })));
        let Ok(resume) = resume else { return false };
        let Ok(response) = answer(resume).await else { return false };
        let _ = on_workbench(this, cx, |workbench, _, cx| {
            if workbench.debug.session(id).is_some_and(|session| self.current(session)) {
                workbench.threads_continued(id, (response["allThreadsContinued"] == false).then_some(self.thread), cx);
            }
        });
        true
    }
}

fn command_failed(result: &str) -> bool {
    let plain;
    let text = if result.contains('\x1b') {
        plain = crate::debug::ansi::parse(result, None).into_iter().map(|(text, _)| text).collect::<String>();
        &plain
    } else {
        result
    };
    text.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("error:") || line.starts_with("fatal error:")
    })
}

fn module_name<'a>(body: &'a Value, module: &Value) -> Option<&'a str> {
    let mut entries = body["modules"].as_array()?.iter().filter(|entry| entry["id"] == *module);
    let name = entries.next()?["name"].as_str()?;
    (!name.is_empty() && entries.next().is_none()).then_some(name)
}

/// One pass: percent signs inside a label stay literal. No evaluation or command is sent to the adapter.
fn format_message(message: &str, name: &str, thread: i64, count: u64) -> String {
    let mut line = String::with_capacity(message.len() + 1);
    let mut chars = message.chars().peekable();
    while let Some(ch) = chars.next() {
        match (ch, chars.peek()) {
            ('%', Some('B')) => line.push_str(name),
            ('%', Some('T')) => line.push_str(&thread.to_string()),
            ('%', Some('H')) => line.push_str(&count.to_string()),
            _ => {
                line.push(ch);
                continue;
            }
        }
        chars.next();
    }
    if !line.ends_with('\n') {
        line.push('\n');
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::debug::{BaseBreakpoint, ExceptionBreakpoint, FUNCTION_BREAKPOINTS_KEY};
    use crate::debug::{BreakpointData, BreakpointsChange, uri_from_string};
    use crate::debug::session::ReplElement;
    use crate::host_sync::{HostMessage, HostSync};
    use gpui::{Entity, TestAppContext, VisualTestContext};
    use std::path::Path;
    use std::sync::mpsc::Receiver;

    fn model() -> DebugModel {
        let mut model = DebugModel::default();
        model.add_function_breakpoint("marker_hit", &json!({ "condition": "n > 0", "hitCondition": "2" }), Some("point".into()));
        model.function_breakpoints[0].symbolic = Some(SymbolicOptions {
            label: "Value %T".into(),
            module: "Probe".into(),
            actions: [Action::new(ActionKind::Log, "%B %H thread %T {n} $(x)")].into(),
            auto_continue: true,
        });
        model
    }

    #[test]
    fn only_workspace_storage_carries_symbolic_actions() {
        let mut model = model();
        let entries = model.storage_entries();
        let raw = entries.iter().find(|(key, _)| *key == FUNCTION_BREAKPOINTS_KEY).unwrap().1.as_ref().unwrap();
        let restored = DebugModel::from_storage(|key| (key == FUNCTION_BREAKPOINTS_KEY).then(|| raw.clone()));
        assert_eq!(restored.function_breakpoints, model.function_breakpoints);
        let point = &restored.function_breakpoints[0];
        assert_eq!(for_adapter(point, true), json!({ "name": "marker_hit", "condition": "n > 0" }));
        assert_eq!(for_adapter(point, false), json!({ "name": "marker_hit", "condition": "n > 0", "hitCondition": "2" }));
        assert_eq!(restored.dtos(&restored.all_ids()), [json!({ "type": "function", "id": "point", "enabled": true, "functionName": "marker_hit", "condition": "n > 0", "hitCondition": "2" })]);
        model.add_function_breakpoint("other", &json!({ "symbolic": { "autoContinue": true }, "hitCondition": "3" }), None);
        assert!(model.function_breakpoints[1].symbolic.is_none());
        assert_eq!(for_adapter(&model.function_breakpoints[1], true)["hitCondition"], "3");
    }

    #[test]
    fn selected_throw_presets_adopt_the_adapter_filter_and_keep_enablement() {
        let mut model = DebugModel::default();
        let mut filters = Vec::new();
        for (name, label, enabled) in [("swift_throw", "Swift Throw", true), ("objc_throw", "Objective-C Throw", false), ("swift_catch", "Swift Catch", true)] {
            model.exception_breakpoints.push(ExceptionBreakpoint {
                base: BaseBreakpoint::new(name.into(), &json!({ "enabled": enabled })),
                filter: name.into(),
                label: label.into(),
                supports_condition: true,
                description: None,
                condition_description: None,
                fallback: true,
                supported_sessions: vec![],
            });
            filters.push(json!({ "filter": name, "label": label, "description": label, "conditionDescription": "Adapter condition", "supportsCondition": true, "default": !enabled }));
        }
        assert!(!model.set_exception_breakpoints_for_session("lldb", &filters[..2]));
        assert!(model.set_exception_breakpoints_for_session("lldb", &filters[2..]));
        assert!(!model.set_exception_breakpoints_for_session("other", &filters));
        assert_eq!(model.exception_breakpoints.len(), 4);
        let presets = &model.exception_breakpoints[..2];
        assert!(presets[0].base.enabled);
        assert!(!presets[1].base.enabled);
        for bp in presets {
            assert_eq!(bp.base.id, bp.filter);
            assert_eq!(bp.description.as_ref(), Some(&bp.label));
            assert_eq!(bp.condition_description.as_deref(), Some("Adapter condition"));
            assert_eq!(bp.supported_sessions, ["lldb", "other"]);
        }
        assert!(model.exception_breakpoints[2].supported_sessions.is_empty());
    }

    fn session(id: &str, handle: u32) -> Session {
        let mut session = Session::new(id.into(), handle, json!({ "type": "lldb-dap", "request": "attach" }), json!({}), None, json!({ "suppressDebugView": true }));
        session.initialized = true;
        session.capabilities = json!({ "supportsFunctionBreakpoints": true, "supportsConditionalBreakpoints": true, "supportsHitConditionalBreakpoints": true, "supportsModulesRequest": true });
        session
    }

    fn stopped() -> Value {
        json!({ "reason": "breakpoint", "threadId": 7, "allThreadsStopped": true, "hitBreakpointIds": [41] })
    }

    #[test]
    fn only_an_unambiguous_verified_function_in_its_own_session_can_act() {
        let mut model = model();
        let mut session = session("test", 9);
        let stop = stopped();
        let mapped = [("point".to_owned(), json!({ "id": 41, "verified": true }))];
        model.set_breakpoint_session_data("other", &session.capabilities, Some(&mapped));
        assert!(Hit::resolve(&session, &model, &stop).is_none());
        model.set_breakpoint_session_data("test", &session.capabilities, Some(&mapped));
        assert!(Hit::resolve(&session, &model, &stop).is_some());
        for ids in [Value::Null, json!([]), json!([42]), json!([41, 42]), json!([41, 41])] {
            let mut event = stopped();
            event["hitBreakpointIds"] = ids;
            assert!(Hit::resolve(&session, &model, &event).is_none());
        }
        let mut exception = stopped();
        exception["reason"] = json!("exception");
        assert!(Hit::resolve(&session, &model, &exception).is_none());
        session.symbolic.functions_sent += 1;
        assert!(Hit::resolve(&session, &model, &stop).is_none());
        session.symbolic.functions_bound += 1;
        model.add_function_breakpoint("marker_hit", &json!({}), Some("collision".into()));
        assert!(Hit::resolve(&session, &model, &stop).is_none());
        model.remove_function_breakpoints(Some("collision"));
        let added = model.add_breakpoints(&json!({ "scheme": "file", "path": "/a.c" }), vec![crate::debug::BreakpointData::at(4)]).added;
        model.set_breakpoint_session_data("test", &session.capabilities, Some(&[(added[0].clone(), mapped[0].1.clone())]));
        assert!(Hit::resolve(&session, &model, &stop).is_none());
    }

    /// A second, focused session stays paused while the adapter on handle 9 emits the probed LLDB events.
    struct Adapter<'a> {
        workbench: Entity<Workbench>,
        cx: &'a mut VisualTestContext,
        host: Receiver<HostMessage>,
    }

    impl<'a> Adapter<'a> {
        fn new(cx: &'a mut TestAppContext) -> Self {
            let root = Path::new(env!("VSCODE_SRC")).to_path_buf();
            let themes = exthost::scan::scan_extension(&root.join("extensions/theme-defaults"), true).unwrap();
            let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
            let (sender, host) = std::sync::mpsc::channel();
            let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, root.clone(), None, crate::languages::Languages::new(&[]), crate::default_settings(), HostSync::new(sender), cx));
            workbench.update(cx, |workbench, cx| {
                let mut other = session("focused", 8);
                other.set_threads(&[json!({ "id": 7 })]);
                other.stop_threads(&json!({ "threadId": 7, "reason": "pause" }));
                workbench.debug.focus.session = Some(other.id.clone());
                workbench.debug.focus.thread = Some(7);
                workbench.debug.sessions = vec![other, session("test", 9)];
                workbench.debug.model = model();
                workbench.send_all_breakpoints("test", &[], cx);
            });
            let mut adapter = Self { workbench, cx, host };
            let request = adapter.request("setFunctionBreakpoints");
            assert_eq!(request["arguments"]["breakpoints"], json!([{ "name": "marker_hit", "condition": "n > 0" }]));
            adapter.reply(&request, json!({ "breakpoints": [{ "id": 41, "verified": true }] }));
            adapter
        }

        fn send(&mut self, message: Value) {
            self.workbench.update_in(self.cx, |workbench, window, cx| workbench.accept_adapter_message(9, &message, window, cx));
            self.cx.run_until_parked();
        }

        fn request(&self, expected: &str) -> Value {
            let message = self.host.try_iter().find(|message| message.method == "$sendDAMessage").unwrap_or_else(|| panic!("missing {expected}"));
            assert_eq!(message.args[0], 9);
            assert_eq!(message.args[1]["command"], expected);
            message.args[1].clone()
        }

        fn reply(&mut self, request: &Value, body: Value) {
            self.send(json!({ "type": "response", "success": true, "command": request["command"], "request_seq": request["seq"], "body": body }));
        }

        fn requests(&self) -> Vec<Value> {
            self.host.try_iter().filter(|msg| msg.method == "$sendDAMessage" && msg.args[0] == 9).map(|msg| msg.args[1].clone()).collect()
        }

        fn edit(&mut self, change: impl FnOnce(&mut DebugModel) -> BreakpointsChange) -> Vec<Value> {
            self.workbench.update(self.cx, |wb, cx| {
                let change = change(&mut wb.debug.model);
                wb.breakpoints_changed(change, true, cx);
            });
            self.requests()
        }

        fn stop_at_function(&mut self) {
            self.send(json!({ "type": "event", "event": "stopped", "body": stopped() }));
            let threads = self.request("threads");
            self.reply(&threads, json!({ "threads": [{ "id": 7, "name": "main" }] }));
            let stack = self.request("stackTrace");
            self.reply(&stack, json!({ "stackFrames": [
                { "id": 1, "moduleId": "image", "name": "marker_hit" },
                { "id": 2, "moduleId": "caller", "name": "main" }
            ] }));
        }

        fn stop(&mut self) -> Value {
            self.stop_at_function();
            self.request("modules")
        }

        fn expect_pause(&mut self) {
            assert!(self.host.try_iter().all(|message| message.method != "$sendDAMessage" || message.args[1]["command"] != "continue"));
            self.workbench.read_with(self.cx, |workbench, _| {
                assert!(workbench.debug.session("test").unwrap().thread(7).unwrap().stopped);
                assert!(workbench.debug.repl.is_empty());
            });
        }
    }

    #[gpui::test]
    fn lldb_source_edits_leave_module_ignore_and_hit_counts_intact(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        let modules = json!({ "modules": [{ "id": "image", "name": "Probe" }] });
        let first = adapter.stop();
        adapter.reply(&first, modules.clone());
        let resume = adapter.request("continue");
        adapter.reply(&resume, json!({ "allThreadsContinued": true }));
        let uri = uri_from_string("file:///src/Other.swift");
        let add = adapter.edit(|model| model.add_breakpoints(&uri, vec![BreakpointData::at(12)]));
        assert_eq!(add.iter().map(|r| r["command"].clone()).collect::<Vec<_>>(), [json!("setBreakpoints")]);
        adapter.workbench.update(adapter.cx, |wb, cx| wb.toggle_breakpoint(&uri, 12, None, cx));
        let remove = adapter.requests();
        assert_eq!(remove.len(), 1);
        assert_eq!(remove[0]["command"], "setBreakpoints");
        assert_eq!(remove[0]["arguments"]["breakpoints"], json!([]));
        let second = adapter.stop();
        adapter.reply(&second, modules);
        adapter.request("continue");
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            assert!(matches!(&wb.debug.repl[..], [ReplElement::Output { value, .. }] if value == "Value %T 2 thread 7 {n} $(x)\n"));
        });
    }

    #[gpui::test]
    fn lldb_reinstalls_edited_actions_recreated_and_reactivated_functions_once(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        let check = |requests: Vec<Value>, installed: bool| {
            let [request] = requests.as_slice() else { panic!("one function installation: {requests:?}") };
            assert_eq!(request["command"], "setFunctionBreakpoints");
            let expected = if installed { json!([{ "name": "marker_hit", "condition": "n > 0" }]) } else { json!([]) };
            assert_eq!(request["arguments"]["breakpoints"], expected);
        };
        check(adapter.edit(|model| {
            model.function_breakpoints[0].symbolic.as_mut().unwrap().actions = [Action::new(ActionKind::Log, "Changed %H")].into();
            BreakpointsChange { changed: vec!["point".into()], ..Default::default() }
        }), true);
        assert!(adapter.edit(|_| BreakpointsChange::default()).is_empty(), "do not resend an in-flight binding");
        check(adapter.edit(|model| model.set_enablement("point", false)), false);
        check(adapter.edit(|model| model.set_enablement("point", true)), true);
        for active in [false, true] {
            adapter.workbench.update_in(adapter.cx, |wb, window, cx| {
                drop(wb.execute_command("workbench.debug.viewlet.action.toggleBreakpointsActivatedAction", vec![], window, cx));
            });
            check(adapter.requests(), active);
        }
        check(adapter.edit(|model| {
            let mut removed = model.remove_function_breakpoints(Some("point"));
            removed.added = model.add_function_breakpoint("marker_hit", &json!({ "condition": "n > 0" }), Some("new".into())).added;
            removed
        }), true);
        check(adapter.edit(|model| model.remove_function_breakpoints(Some("new"))), false);
        assert!(adapter.edit(|_| BreakpointsChange::default()).is_empty());
    }

    #[gpui::test]
    fn native_ignore_count_and_newest_binding_apply_without_a_module(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        adapter.workbench.update(adapter.cx, |workbench, cx| {
            workbench.send_all_breakpoints("test", &[], cx);
            let point = &mut workbench.debug.model.function_breakpoints[0];
            point.symbolic = Some(SymbolicOptions { actions: [Action::new(ActionKind::Log, "%B #%H")].into(), ..Default::default() });
            workbench.send_all_breakpoints("test", &[], cx);
        });
        let old = adapter.request("setFunctionBreakpoints");
        let new = adapter.request("setFunctionBreakpoints");
        assert_eq!(new["arguments"]["breakpoints"][0]["hitCondition"], "2");
        adapter.reply(&new, json!({ "breakpoints": [{ "id": 41, "verified": true }] }));
        adapter.reply(&old, json!({ "breakpoints": [{ "id": 42, "verified": true }] }));
        adapter.stop_at_function();
        assert!(adapter.host.try_iter().all(|message| message.method != "$sendDAMessage" || !matches!(message.args[1]["command"].as_str(), Some("continue" | "modules"))));
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        adapter.workbench.update(adapter.cx, |workbench, cx| drop(workbench.send_all_breakpoints("test", &[], cx)));
        let reinstalled = adapter.request("setFunctionBreakpoints");
        adapter.reply(&reinstalled, json!({ "breakpoints": [{ "id": 41, "verified": true }] }));
        adapter.stop_at_function();
        adapter.workbench.read_with(adapter.cx, |workbench, _| {
            assert!(workbench.debug.session("test").unwrap().thread(7).unwrap().stopped);
            let [ReplElement::Output { value, count, .. }] = workbench.debug.repl.as_slice() else { panic!("two identical messages") };
            assert_eq!(value, "marker_hit #2\n");
            assert_eq!(*count, 2, "the first non-ignored hit after reinstall is #2 again");
        });
    }

    #[gpui::test]
    fn counts_only_the_top_module_and_logs_literal_text_to_the_right_session(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        for name in ["ProbeKit", "Probe", "Probe"] {
            let modules = adapter.stop();
            adapter.reply(&modules, json!({ "modules": [{ "id": "caller", "name": "Probe" }, { "id": "image", "name": name }] }));
            let resume = adapter.request("continue");
            assert_eq!(resume["arguments"], json!({ "threadId": 7 }));
            adapter.reply(&resume, json!({ "allThreadsContinued": true }));
        }
        adapter.workbench.read_with(adapter.cx, |workbench, _| {
            let [ReplElement::Output { session_id, value, count, .. }] = workbench.debug.repl.as_slice() else { panic!("one literal message") };
            assert_eq!(session_id, "test");
            assert_eq!(*count, 1);
            assert_eq!(value, "Value %T 2 thread 7 {n} $(x)\n");
            assert!(workbench.debug.session("focused").unwrap().thread(7).unwrap().stopped);
            assert!(!workbench.debug.session("test").unwrap().thread(7).unwrap().stopped);
        });
    }

    #[gpui::test]
    fn an_unresolved_module_or_edited_action_keeps_the_thread_paused(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        let first = adapter.stop();
        adapter.reply(&first, json!({ "modules": [{ "id": "caller", "name": "Probe" }] }));
        adapter.expect_pause();
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        let second = adapter.stop();
        adapter.workbench.update(adapter.cx, |workbench, _| workbench.debug.model.function_breakpoints[0].symbolic.as_mut().unwrap().auto_continue = false);
        adapter.reply(&second, json!({ "modules": [{ "id": "image", "name": "Other" }] }));
        adapter.expect_pause();
    }

    #[gpui::test]
    fn a_late_modules_reply_cannot_resume_a_new_pause_on_the_same_thread(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        let old = adapter.stop();
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        adapter.send(json!({ "type": "event", "event": "stopped", "body": { "threadId": 7, "reason": "exception", "allThreadsStopped": true } }));
        let threads = adapter.request("threads");
        adapter.reply(&threads, json!({ "threads": [{ "id": 7 }] }));
        let stack = adapter.request("stackTrace");
        adapter.reply(&stack, json!({ "stackFrames": [{ "id": 12, "name": "swift_willThrow" }] }));
        adapter.reply(&old, json!({ "modules": [{ "id": "image", "name": "ProbeKit" }] }));
        adapter.expect_pause();
        adapter.workbench.read_with(adapter.cx, |workbench, _| {
            let thread = workbench.debug.session("test").unwrap().thread(7).unwrap();
            assert_eq!(thread.stopped_details["reason"], "exception");
            assert_eq!(thread.frames[0].name, "swift_willThrow");
        });
    }

    #[test]
    fn symbolic_storage_upgrades_literals_and_rejects_unknown_actions_without_resuming() {
        let read = |options: Value| {
            let raw = json!([{ "name": "f", "id": "bp", "symbolic": options }]);
            DebugModel::from_storage(|key| (key == FUNCTION_BREAKPOINTS_KEY).then(|| raw.to_string()))
        };
        let mut options = json!({ "label": "legacy", "module": "", "message": "literal {n} @n@ %H", "autoContinue": true });
        let old = read(options.clone());
        let actions = &old.function_breakpoints[0].symbolic.as_ref().unwrap().actions;
        assert_eq!(&**actions, &[Action::new(ActionKind::Log, "literal {n} @n@ %H")]);
        let invalid = [
            json!([{"kind":"unknown","value":"run"}]),
            json!([{"kind":"pause","value":"NaN"}]),
            json!([{"kind":"sound","value":"../external"}]),
            json!([{"kind":"debuggerCommand","value":"two\nlines"}]),
        ];
        for actions in invalid {
            options["actions"] = actions;
            assert!(read(options.clone()).function_breakpoints[0].symbolic.is_none());
        }
        options["actions"] = json!([
            {"kind":"log","value":"one"}, {"kind":"debuggerCommand","value":"bt"}, {"kind":"evaluate","value":"n"},
            {"kind":"sound","value":"Bell"}, {"kind":"pause","value":"0.25"}, {"kind":"shellScript","value":"echo 42"},
            {"kind":"appleScript","value":"return 42"}
        ]);
        let model = read(options);
        let actions = &model.function_breakpoints[0].symbolic.as_ref().unwrap().actions;
        assert_eq!(actions[3].sound(), Some("terminalBell.mp3"));
        let entries = model.storage_entries();
        let restored = DebugModel::from_storage(|key| entries.iter().find(|item| item.0 == key)?.1.clone());
        assert_eq!(model.function_breakpoints, restored.function_breakpoints);
    }

    impl<'a> Adapter<'a> {
        fn with_actions(cx: &'a mut TestAppContext, actions: Vec<Action>) -> Self {
            let mut adapter = Self::new(cx);
            let requests = adapter.edit(|model| {
                let bp = &mut model.function_breakpoints[0];
                bp.base.hit_condition = None;
                bp.symbolic = Some(SymbolicOptions { actions: actions.into(), auto_continue: true, ..Default::default() });
                BreakpointsChange { changed: vec!["point".into()], ..Default::default() }
            });
            let [request] = requests.as_slice() else { panic!("one function binding") };
            adapter.reply(request, json!({ "breakpoints": [{ "id": 41, "verified": true }] }));
            adapter
        }

        fn transcript(&self) -> Vec<String> {
            self.workbench.read_with(self.cx, |wb, _| wb.debug.repl.iter().map(|line| {
                let ReplElement::Output { session_id, value, .. } = line else { panic!("action output") };
                assert_eq!(session_id, "test");
                value.clone()
            }).collect())
        }
    }

    #[gpui::test]
    fn actions_use_the_stopped_frame_in_order_and_only_continue_after_the_last_reply(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![
            Action::new(ActionKind::Log, "start #%H"),
            Action::new(ActionKind::DebuggerCommand, "frame variable n"),
            Action::new(ActionKind::Pause, "0.25"),
            Action::new(ActionKind::Evaluate, "n + 1"),
            Action::new(ActionKind::Log, "end %B"),
        ]);
        adapter.workbench.update(adapter.cx, |wb, _| wb.debug.session_mut("test").unwrap().configuration["commandEscapePrefix"] = json!("!"));
        adapter.stop_at_function();
        assert_eq!(adapter.transcript(), ["start #1\n"]);
        let command = adapter.request("evaluate");
        assert_eq!(command["arguments"], json!({ "expression": "!frame variable n", "frameId": 1, "context": "repl" }));
        adapter.reply(&command, json!({ "result": "(int) n = 41\n" }));
        adapter.cx.executor().advance_clock(Duration::from_millis(249));
        adapter.cx.run_until_parked();
        assert!(adapter.requests().is_empty());
        adapter.cx.executor().advance_clock(Duration::from_millis(1));
        adapter.cx.run_until_parked();
        let expression = adapter.request("evaluate");
        assert_eq!(expression["arguments"], json!({ "expression": "n + 1", "frameId": 1, "context": "watch" }));
        adapter.reply(&expression, json!({ "result": "42" }));
        assert_eq!(adapter.transcript(), ["start #1\n", "(int) n = 41\n", "42\n", "end marker_hit\n"]);
        assert_eq!(adapter.request("continue")["arguments"], json!({ "threadId": 7 }));
    }

    #[gpui::test]
    fn a_command_diagnostic_in_a_successful_reply_keeps_the_stop(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::DebuggerCommand, "expression missing"), Action::new(ActionKind::Log, "unexpected")]);
        adapter.stop_at_function();
        let request = adapter.request("evaluate");
        let result = "note: using C++\n\x1b[31merror: use of undeclared identifier\x1b[0m\n";
        adapter.reply(&request, json!({ "result": result }));
        assert!(adapter.requests().iter().all(|request| request["command"] != "continue"));
        assert!(matches!(&adapter.transcript()[..], [line] if line.contains("undeclared identifier")));
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            assert_eq!(wb.debug.session("test").unwrap().thread(7).unwrap().frames[0].id, 1);
        });
    }

    #[gpui::test]
    fn symbolic_step_uses_the_breakpoint_thread_during_a_pause(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::Pause, "60"), Action::new(ActionKind::Log, "unexpected")]);
        adapter.workbench.update(adapter.cx, |wb, _| {
            wb.debug.focus.session = Some("test".into());
            wb.debug.focus.thread = Some(1);
            wb.debug.session_mut("test").unwrap().set_threads(&[json!({ "id": 1 }), json!({ "id": 7 })]);
        });
        adapter.send(json!({ "type": "event", "event": "stopped", "body": stopped() }));
        let threads = adapter.request("threads");
        adapter.reply(&threads, json!({ "threads": [{ "id": 1 }, { "id": 7 }] }));
        let stack = adapter.request("stackTrace");
        assert_eq!(stack["arguments"]["threadId"], 7);
        adapter.reply(&stack, json!({ "stackFrames": [{ "id": 42, "name": "marker_hit" }] }));
        adapter.workbench.update_in(adapter.cx, |wb, window, cx| {
            assert_eq!(wb.context_thread(&[]), Some(("test".into(), 7)));
            drop(wb.execute_command("workbench.action.debug.stepOver", vec![], window, cx));
        });
        adapter.cx.run_until_parked();
        assert_eq!(adapter.request("next")["arguments"]["threadId"], 7);
        adapter.cx.executor().advance_clock(Duration::from_secs(61));
        adapter.cx.run_until_parked();
        assert!(adapter.requests().is_empty());
        assert!(adapter.transcript().is_empty());
    }

    #[gpui::test]
    fn symbolic_exited_during_a_pause_discards_the_stop_but_keeps_the_adapter(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::Pause, "60")]);
        adapter.workbench.update(adapter.cx, |wb, _| wb.debug.focus.session = Some("test".into()));
        adapter.stop_at_function();
        adapter.send(json!({ "type": "event", "event": "exited", "body": { "exitCode": 0 } }));
        adapter.cx.executor().advance_clock(Duration::from_secs(61));
        adapter.cx.run_until_parked();
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            let session = wb.debug.session("test").unwrap();
            let thread = session.thread(7).unwrap();
            assert!(thread.frames.is_empty());
            assert!(!thread.stopped);
            assert_eq!(wb.debug.focus.frame, None);
            assert!(!session.exited);
        });
        assert!(adapter.requests().is_empty());
        adapter.send(json!({ "type": "event", "event": "terminated" }));
        adapter.request("disconnect");
    }

    #[gpui::test]
    fn symbolic_evaluation_timeout_cancels_only_the_expired_request(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::Evaluate, "n")]);
        adapter.workbench.update(adapter.cx, |wb, _| wb.debug.session_mut("test").unwrap().capabilities["supportsCancelRequest"] = json!(true));
        adapter.stop_at_function();
        let pending = adapter.request("evaluate");
        adapter.cx.executor().advance_clock(Duration::from_secs(11));
        adapter.cx.run_until_parked();
        let cancel = adapter.request("cancel");
        assert_eq!(cancel["arguments"]["requestId"], pending["seq"]);
        adapter.reply(&pending, json!({ "result": "late" }));
        adapter.reply(&cancel, json!({}));
        assert!(matches!(&adapter.transcript()[..], [line] if line.contains("too long")));
        assert!(adapter.requests().is_empty());
    }

    #[gpui::test]
    fn symbolic_module_timeout_retires_the_request_without_cancel_support(cx: &mut TestAppContext) {
        let mut adapter = Adapter::new(cx);
        let pending = adapter.stop();
        adapter.cx.executor().advance_clock(Duration::from_secs(4));
        adapter.cx.run_until_parked();
        assert!(adapter.requests().is_empty());
        adapter.workbench.update(adapter.cx, |wb, _| {
            let session = wb.debug.session_mut("test").unwrap();
            session.capabilities["supportsCancelRequest"] = json!(true);
            assert!(session.cancel_request(pending["seq"].as_i64().unwrap()).is_none());
        });
        adapter.reply(&pending, json!({ "modules": [{ "id": "image", "name": "ProbeKit" }] }));
        adapter.expect_pause();
    }

    #[gpui::test]
    fn a_changed_breakpoint_aborts_a_long_pause_before_the_next_action(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::Pause, "60"), Action::new(ActionKind::Evaluate, "n")]);
        adapter.stop_at_function();
        adapter.edit(|model| model.set_enablement("point", false));
        adapter.cx.run_until_parked();
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            assert_eq!(wb.debug.session("test").unwrap().thread(7).unwrap().frames[0].id, 1);
        });
        adapter.cx.executor().advance_clock(Duration::from_secs(61));
        adapter.cx.run_until_parked();
        assert!(adapter.requests().iter().all(|request| !matches!(request["command"].as_str(), Some("evaluate" | "continue"))));
    }

    #[gpui::test]
    fn a_late_evaluation_cannot_write_to_a_new_stop_or_resume_it(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::Evaluate, "n")]);
        adapter.workbench.update(adapter.cx, |wb, _| wb.debug.session_mut("test").unwrap().capabilities["supportsCancelRequest"] = json!(true));
        adapter.stop_at_function();
        let pending = adapter.request("evaluate");
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        assert_eq!(adapter.request("cancel")["arguments"]["requestId"], pending["seq"]);
        adapter.send(json!({ "type": "event", "event": "stopped", "body": { "threadId": 7, "reason": "exception", "allThreadsStopped": true } }));
        let threads = adapter.request("threads");
        adapter.reply(&threads, json!({ "threads": [{ "id": 7 }] }));
        let stack = adapter.request("stackTrace");
        adapter.reply(&stack, json!({ "stackFrames": [{ "id": 12, "name": "other" }] }));
        adapter.reply(&pending, json!({ "result": "late" }));
        adapter.expect_pause();
    }

    #[cfg(target_os = "macos")]
    #[gpui::test]
    fn script_confirmation_defaults_to_cancel_and_expires_on_resume(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::ShellScript, "echo 42"), Action::new(ActionKind::Log, "unexpected")]);
        adapter.stop_at_function();
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            assert!(wb.dialog_texts().unwrap().1.ends_with("echo 42"));
        });
        adapter.cx.simulate_keystrokes("enter");
        adapter.cx.run_until_parked();
        assert!(matches!(&adapter.transcript()[..], [line] if line.contains("Script canceled")));
        assert!(adapter.requests().iter().all(|request| request["command"] != "continue"));
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        adapter.stop_at_function();
        assert!(adapter.workbench.read_with(adapter.cx, |wb, _| wb.dialog_texts().is_some()));
        adapter.send(json!({ "type": "event", "event": "continued", "body": { "allThreadsContinued": true } }));
        assert!(adapter.workbench.read_with(adapter.cx, |wb, _| wb.dialog_texts().is_none()));
    }

    #[cfg(target_os = "macos")]
    #[gpui::test]
    fn symbolic_exited_between_confirmation_and_dispatch_cancels_the_script(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::ShellScript, "printf unexpected")]);
        adapter.stop_at_function();
        adapter.workbench.update_in(adapter.cx, |wb, window, cx| {
            assert!(wb.dialog_texts().is_some());
            wb.close_custom_dialog(1, cx);
            wb.accept_adapter_event("test", &json!({ "event": "exited", "body": { "exitCode": 0 } }), window, cx);
        });
        adapter.cx.run_until_parked();
        adapter.workbench.read_with(adapter.cx, |wb, _| {
            assert!(wb.dialog_texts().is_none());
            assert!(wb.debug.session("test").unwrap().thread(7).unwrap().frames.is_empty());
        });
        assert!(adapter.transcript().is_empty());
        assert!(adapter.requests().is_empty());
    }

    #[cfg(target_os = "macos")]
    #[gpui::test]
    fn adapter_exit_dismisses_the_unanswered_script_without_a_resume(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![Action::new(ActionKind::ShellScript, "echo unexpected")]);
        adapter.stop_at_function();
        assert!(adapter.workbench.read_with(adapter.cx, |wb, _| wb.dialog_texts().is_some()));
        adapter.workbench.update_in(adapter.cx, |wb, window, cx| wb.adapter_exited(9, None, window, cx));
        adapter.cx.run_until_parked();
        assert!(adapter.workbench.read_with(adapter.cx, |wb, _| wb.dialog_texts().is_none()));
        assert!(adapter.transcript().is_empty());
        assert!(adapter.requests().iter().all(|request| request["command"] != "continue"));
    }

    #[cfg(target_os = "macos")]
    #[gpui::test]
    fn each_local_script_needs_its_own_confirmation_and_trust_is_rechecked(cx: &mut TestAppContext) {
        let mut adapter = Adapter::with_actions(cx, vec![
            Action::new(ActionKind::ShellScript, "printf 41"),
            Action::new(ActionKind::AppleScript, "return 42"),
            Action::new(ActionKind::ShellScript, "printf unexpected"),
        ]);
        adapter.stop_at_function();
        for expected in ["printf 41", "return 42"] {
            assert!(adapter.workbench.read_with(adapter.cx, |wb, _| wb.dialog_texts().unwrap().1.ends_with(expected)));
            adapter.cx.simulate_keystrokes("tab enter");
            adapter.cx.run_until_parked();
        }
        assert_eq!(adapter.transcript(), ["41\n", "42\n"]);
        adapter.workbench.update(adapter.cx, |wb, _| {
            assert!(wb.dialog_texts().unwrap().1.ends_with("printf unexpected"));
            wb.workspace_trust.enabled = true;
            wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
            assert!(!wb.workspace_trust.is_trusted());
        });
        adapter.cx.simulate_keystrokes("tab enter");
        adapter.cx.run_until_parked();
        assert_eq!(adapter.transcript(), ["41\n", "42\n"]);
        assert!(adapter.requests().iter().all(|request| request["command"] != "continue"));
    }
}
