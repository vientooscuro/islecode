//! Formatting is a projection of the visible rows. Do not overwrite DAP values, run the REPL
//! input, add history, or invalidate the handles an expanded variable is still using.

use std::collections::{HashMap, HashSet};

use gpui::{Context, Window};
use serde_json::json;

use super::value::{self, Format};
use super::{Variable, Workbench, answer};

/// A DAP frame id and its variable references expire on a step. Scope, path and owning function
/// identify the same local at the next stop. A watch is additionally keyed by its expression id.
#[derive(Clone, PartialEq, Eq)]
struct Identity {
    session: String,
    thread: Option<i64>,
    function: String,
    caller_depth: Option<u64>,
    temporary: bool,
    source: String,
    path: String,
    ty: Option<String>,
}

impl Identity {
    fn new(wb: &Workbench, path: String, variable: &Variable) -> Option<Self> {
        let focus = &wb.debug.focus;
        let thread = focus.thread.and_then(|id| wb.debug.focused_session()?.thread(id));
        // Count from the caller end. Stepping into a recursive call inserts a frame at the top
        // and may replace every DAP id, but the original caller keeps its depth.
        let current = thread.and_then(|thread| {
            let total = thread.total_frames.unwrap_or(thread.frames.len() as u64);
            thread.frames.iter().enumerate().find(|(_, frame)| Some(frame.id) == focus.frame)
                .map(|(index, frame)| (frame, total.saturating_sub(index as u64 + 1)))
        });
        let frame = current.map(|(frame, _)| frame);
        Some(Self {
            session: wb.debug.focus.session.clone()?,
            thread: wb.debug.focus.thread,
            function: frame.map(|frame| frame.name.clone()).unwrap_or_else(|| wb.debug.focus.frame.unwrap_or_default().to_string()),
            caller_depth: current.map(|(_, depth)| depth),
            temporary: thread.is_some_and(|thread| {
                thread.total_frames.is_none() && thread.frames.len() >= super::super::debug_service::STACK_PAGE_SIZE
            }),
            source: frame.and_then(|frame| frame.path().or_else(|| frame.source["name"].as_str())).unwrap_or_default().to_owned(),
            path,
            ty: variable.type_name.clone(),
        })
    }
}

#[derive(Default)]
pub(in crate::workbench) struct Formats {
    raw: HashSet<String>,
    choices: HashMap<String, Vec<(Identity, Format)>>,
    // An unavailable format is cached too. A repaint must not cause an endless request loop.
    rendered: HashMap<String, (u64, Option<String>)>,
    pending: HashMap<String, u64>,
    next: u64,
}

impl Formats {
    pub(in crate::workbench) fn invalidate(&mut self) {
        self.next = self.next.wrapping_add(1);
        self.rendered.clear();
        self.pending.clear();
    }

    pub(in crate::workbench) fn invalidate_watches(&mut self, id: Option<&str>) {
        if self.rendered.is_empty() && self.pending.is_empty() {
            return;
        }
        self.next = self.next.wrapping_add(1);
        let keep = |key: &String| key.strip_prefix("watch/").is_none_or(|path| {
            id.is_some_and(|id| path.split('/').next() != Some(id))
        });
        self.rendered.retain(|key, _| keep(key));
        self.pending.retain(|key, _| keep(key));
    }

    // An adapter that omits totalFrames may return the same prefix for distinct recursive
    // calls. Such formats are safe only during this stop, even when frame ids are reused.
    pub(in crate::workbench) fn begin_stop(&mut self, session: &str) {
        self.choices.retain(|_, choices| {
            choices.retain(|(id, _)| !id.temporary || id.session != session);
            !choices.is_empty()
        });
    }

    pub(in crate::workbench) fn end_session(&mut self, session: &str) {
        self.raw.remove(session);
        self.choices.retain(|_, choices| {
            choices.retain(|(id, _)| id.session != session);
            !choices.is_empty()
        });
    }

    fn save(&mut self, key: &str, identity: Identity, format: Format) {
        let choices = self.choices.entry(key.to_owned()).or_default();
        choices.retain(|(id, _)| *id != identity);
        if format != Format::Automatic {
            choices.push((identity, format));
        } else if choices.is_empty() {
            self.choices.remove(key);
        }
    }

    pub(in crate::workbench) fn value(&self, key: &str) -> Option<&str> {
        self.rendered.get(key)?.1.as_deref()
    }
}

pub(in crate::workbench) struct Request {
    key: String,
    path: String,
    format: Format,
}

impl Workbench {
    fn can_format_variables(&self) -> bool {
        self.debug.focus.frame.is_some() && self.islands_variable_menu() && self.repl_writable()
    }

    pub(in crate::workbench) fn raw_variables(&self) -> bool {
        self.debug.focus.session.as_ref().is_some_and(|s| self.debug_view.variables.formats.raw.contains(s))
    }

    pub(super) fn toggle_raw_variables(&mut self, cx: &mut Context<Self>) {
        let Some(session) = &self.debug.focus.session else { return };
        self.debug_view.variables.evaluations = Default::default();
        let formats = &mut self.debug_view.variables.formats;
        if !formats.raw.remove(session) {
            formats.raw.insert(session.clone());
        }
        formats.invalidate();
        cx.notify();
    }

    pub(super) fn variable_path(&self, key: &str, variable: &Variable) -> Option<String> {
        let watch = key.strip_prefix("watch/").and_then(|path| path.split('/').next())
            .and_then(|id| self.debug.watch_values.get(id)).map(|watch| watch.name.as_str());
        value::path(key, variable, watch)
    }

    pub(super) fn variable_choice(&self, key: &str, variable: &Variable) -> Option<&Format> {
        let choices = self.debug_view.variables.formats.choices.get(key)?;
        let id = Identity::new(self, self.variable_path(key, variable)?, variable)?;
        choices.iter().find(|(candidate, _)| *candidate == id).map(|(_, format)| format)
    }

    /// Only materialized rows enter this queue. A cached result or an in-flight request costs
    /// no path construction or allocation on scroll.
    pub(in crate::workbench) fn collect_variable_format(&self, key: &str, variable: &Variable, batch: &mut Vec<Request>) {
        let formats = &self.debug_view.variables.formats;
        if (formats.raw.is_empty() && formats.choices.is_empty()) || self.debug_view.variables.evaluations.blocked() || formats.rendered.contains_key(key)
            || formats.pending.contains_key(key) || formats.pending.len() + batch.len() >= 64 {
            return;
        }
        let format = if self.raw_variables() {
            Format::Raw
        } else if let Some(format) = self.variable_choice(key, variable) {
            format.clone()
        } else {
            return;
        };
        if let Some(path) = self.variable_path(key, variable) {
            batch.push(Request { key: key.to_owned(), path, format });
        }
    }

    pub(in crate::workbench) fn defer_variable_formats(&self, batch: Vec<Request>, window: &Window, cx: &mut Context<Self>) {
        if batch.is_empty() || !self.can_format_variables() {
            return;
        }
        let revision = self.debug_view.variables.revision;
        let next = self.debug_view.variables.formats.next;
        cx.defer_in(window, move |wb, window, cx| {
            let formats = &wb.debug_view.variables.formats;
            if wb.debug_view.variables.revision != revision || formats.next != next || !wb.can_format_variables() {
                return;
            }
            let mut requests = batch.into_iter().peekable();
            while let Some(request) = requests.next() {
                let mut group = vec![request];
                // Limit one raw dump to a few names even for a very large expanded array.
                while group.len() < 12 && requests.peek().is_some_and(|r| r.format == group[0].format) {
                    group.push(requests.next().unwrap());
                }
                wb.request_variable_format(group, None, window, cx);
            }
        });
    }

    pub(super) fn set_variable_format(&mut self, key: String, variable: &Variable, format: Format, window: &mut Window, cx: &mut Context<Self>) {
        if format != Format::Automatic && !self.can_format_variables() {
            return;
        }
        let Some(path) = self.variable_path(&key, variable) else { return };
        let Some(identity) = Identity::new(self, path.clone(), variable) else { return };
        self.debug_view.variables.evaluations = Default::default();
        let formats = &mut self.debug_view.variables.formats;
        if formats.raw.remove(&identity.session) {
            formats.invalidate();
        }
        formats.pending.remove(&key);
        if format == Format::Automatic {
            formats.next = formats.next.wrapping_add(1);
            formats.rendered.remove(&key);
            formats.save(&key, identity, format);
        } else {
            self.request_variable_format(vec![Request { key, path, format }], Some(identity), window, cx);
        }
        cx.notify();
    }

    fn request_variable_format(&mut self, group: Vec<Request>, mut change: Option<Identity>, window: &mut Window, cx: &mut Context<Self>) {
        // Recheck at dispatch, including deferred batches and a menu left open as trust changed.
        if !self.can_format_variables() || self.debug_view.variables.evaluations.blocked() {
            return;
        }
        let (Some(session), Some(frame)) = (self.debug.focused_session(), self.debug.focus.frame) else { return };
        let session_id = session.id.clone();
        let Some(options) = group[0].format.options() else { return };
        let mut command = format!("frame variable {options} --");
        let formats = &mut self.debug_view.variables.formats;
        formats.next = formats.next.wrapping_add(1);
        let ticket = formats.next;
        for request in &group {
            command.push(' ');
            command.push_str(&request.path);
            formats.pending.insert(request.key.clone(), ticket);
        }
        let revision = self.debug_view.variables.revision;
        self.debug_view.variables.evaluations.sent(1);
        let reply = self.dap_request(&session_id, "evaluate", json!({ "expression": command, "frameId": frame, "context": "repl" }));
        cx.spawn_in(window, async move |wb, cx| {
            let response = answer(reply).await;
            let values = response.as_ref().ok().and_then(|body| body["result"].as_str()).map(dump_values).unwrap_or_default();
            let _ = wb.update_in(cx, |wb, _, cx| {
                if revision != wb.debug_view.variables.revision {
                    return;
                }
                wb.debug_view.variables.evaluations.answered();
                let mut changed = false;
                let writable = wb.can_format_variables();
                for request in group {
                    let formats = &mut wb.debug_view.variables.formats;
                    if formats.pending.get(&request.key) != Some(&ticket) {
                        continue;
                    }
                    formats.pending.remove(&request.key);
                    if !writable {
                        continue;
                    }
                    changed = true;
                    let value = values.get(request.path.as_str()).and_then(|raw| request.format.value(raw));
                    if let Some(identity) = change.take() {
                        if value.is_none() {
                            wb.notify_warning(format!("LLDB could not display {} in this format. The previous value was kept.", request.path));
                            continue;
                        }
                        formats.save(&request.key, identity, request.format);
                    }
                    // Bound the cost of scrolling a large raw array while paused. Keep recent
                    // batches (at most 12 rows each), including failures, to avoid refetching.
                    if formats.rendered.len() >= 512 {
                        formats.rendered.retain(|_, (saved, _)| formats.next.wrapping_sub(*saved) < 32);
                    }
                    formats.rendered.insert(request.key, (ticket, value));
                }
                if changed {
                    cx.notify();
                }
            });
        }).detach();
    }
}

/// LLDB can omit individual paths and append their diagnostics at the end. Never zip a batch
/// of names with its output lines. A raw aggregate keeps the first level of fields on one line.
fn dump_values(output: &str) -> HashMap<&str, String> {
    let mut result = HashMap::new();
    let mut current = None;
    for line in output.lines() {
        if line.starts_with('(') {
            current = None;
            let Some((header, value)) = line.split_once(" = ") else { continue };
            let Some((_, path)) = header.rsplit_once(") ") else { continue };
            result.insert(path, value.to_owned());
            current = Some(path);
        } else if line.starts_with([' ', '}']) {
            if let Some(value) = current.and_then(|path| result.get_mut(path))
                && value.len() < crate::debug::ansi::MAX_LINE_RENDER_LENGTH
            {
                value.push(' ');
                value.push_str(line.trim());
            }
        } else {
            current = None;
        }
    }
    result
}
