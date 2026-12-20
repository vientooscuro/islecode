//! The adapter and LLDB variable lookup may finish in either order. The current input
//! owns one task for both, dropped on edits, dismissal, focus changes and acceptance.

use std::rc::Rc;

use gpui::{AsyncWindowContext, Context, WeakEntity, Window};
use serde_json::{Value, json};

use super::{Request, Workbench, adapter_items, lldb::Query, variables};
use crate::debug::repl_completions::completion_position;
use crate::workbench::debug_service::{answer, on_workbench};

impl Workbench {
    pub(super) fn request_repl_completions(&mut self, cx: &mut Context<Self>) {
        self.debug_console.suggest_request = None;
        let previous = self.debug_console.suggest.take();
        let Some(session) = self.repl_completions_session() else { return };
        let Some(window) = self.auxiliary_windows.main_window else { return };
        let input = &self.debug_console.input;
        let adapter = session.capabilities["supportsCompletionsRequest"] == true;
        let lldb = self.lldb_session(session).then(|| Query::new(input, session.configuration["commandEscapePrefix"].as_str().unwrap_or("`")));
        let request = Rc::new(Request {
            focus: self.debug.focus.clone(), handle: session.handle, state: self.debug.state(), revision: self.debug_view.variables.revision,
            text: input.value.clone(), selection: input.selection, lldb,
        });
        let mut pending = None;
        if let Some(query) = &request.lldb {
            let variables = previous.filter(|old| old.request.same_frame(self, session)
                && old.request.lldb.as_ref().is_some_and(|old| old.receiver == query.receiver))
                .map(|old| old.variables).unwrap_or_default();
            let mut local = query.commands();
            let (fields, next) = variables.items(self, query);
            local.extend(fields);
            local.extend(self.repl_history_items(&request));
            self.add_repl_items(&request, local);
            if let Some(fetch) = next {
                pending = Some((variables, fetch));
            } else if let Some(suggest) = &mut self.debug_console.suggest {
                suggest.variables = variables;
            } else if !adapter {
                return;
            }
        }
        self.debug_console.suggest_request = Some(cx.spawn(async move |this, cx| {
            let Ok(mut cx) = window.update(cx, |_, window, cx| window.to_async(cx)) else { return };
            let Some(blur) = request.update(&this, &mut cx, |wb, window, cx| {
                cx.on_blur(&wb.debug_console.input_focus, window, |wb, _, cx| {
                    wb.hide_repl_suggest();
                    wb.notify_repl_suggest(cx);
                })
            }) else {
                let _ = this.update(&mut cx, |wb, _| wb.hide_repl_suggest());
                return;
            };
            let mut variable_cx = cx.clone();
            let targets = async {
                if adapter {
                    request.adapter_targets(&this, &mut cx).await;
                }
            };
            let fields = async {
                if let Some((variables, fetch)) = pending {
                    request.frame_variables(&this, &mut variable_cx, variables, fetch).await;
                }
            };
            futures::join!(targets, fields);
            let _ = on_workbench(&this, &mut cx, |wb, window, cx| {
                wb.debug_console.suggest_request = None;
                if !request.current(wb, window) {
                    if wb.debug_console.suggest.take().is_some() {
                        wb.notify_repl_suggest(cx);
                    }
                } else if let Some(suggest) = &mut wb.debug_console.suggest {
                    suggest._blur = Some(blur);
                }
            });
        }));
    }
}

impl Request {
    fn update<R>(&self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, action: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) -> R) -> Option<R> {
        on_workbench(this, cx, |wb, window, cx| self.current(wb, window).then(|| action(wb, window, cx))).ok().flatten()
    }

    async fn adapter_targets(self: &Rc<Self>, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext) {
        let Some(session) = self.focus.session.as_deref() else { return };
        let (line, column) = completion_position(&self.text, self.caret());
        let mut args = json!({ "text": self.text, "column": column, "line": line });
        if let Some(frame) = self.focus.frame {
            args["frameId"] = json!(frame);
        }
        let Some(reply) = self.update(this, cx, |wb, _, _| wb.dap_request(session, "completions", args)) else { return };
        let body = answer(reply).await.unwrap_or_default();
        self.update(this, cx, |wb, _, cx| {
            let targets = body["targets"].as_array().map_or(&[][..], Vec::as_slice);
            let mut items = adapter_items(self, targets);
            if self.lldb.is_none() {
                items.extend(wb.repl_history_items(self));
            }
            if wb.add_repl_items(self, items) {
                wb.notify_repl_suggest(cx);
            }
        });
    }

    async fn frame_variables(self: &Rc<Self>, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, mut variables: variables::Variables, mut fetch: variables::Fetch) {
        let (Some(query), Some(session)) = (&self.lldb, self.focus.session.as_deref()) else { return };
        for _ in 0..variables::MAX_REQUESTS {
            let (command, args) = fetch.request();
            let Some(reply) = self.update(this, cx, |wb, _, _| wb.dap_request(session, command, args)) else { return };
            let body = answer(reply).await.unwrap_or_default();
            variables.receive(fetch, body);
            let next = self.update(this, cx, |wb, _, cx| {
                let (items, next) = variables.items(wb, query);
                if wb.add_repl_items(self, items) {
                    wb.notify_repl_suggest(cx);
                }
                next
            });
            let Some(Some(next)) = next else { break };
            fetch = next;
        }
        self.update(this, cx, |wb, _, _| {
            if let Some(suggest) = &mut wb.debug_console.suggest {
                suggest.variables = variables;
            }
        });
    }
}
