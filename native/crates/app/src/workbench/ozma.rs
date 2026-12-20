//! A native UserView editor. One outstanding command reply belongs to the connection that opened
//! the view. Returning a request on that reply avoids exposing a globally callable write command.
mod model;
mod view;

use super::Workbench;
use crate::commands::Outcome;
use crate::editor::TextDocument;
use futures::channel::oneshot;
use gpui::Context;
use model::{Action, Model};
use serde_json::{Value, json};
use std::path::Path;

pub(super) const SCHEME: &str = "isle-userview";
const PATH: &str = "UserView";
const PAGE: usize = 50;

type Reply = oneshot::Sender<Result<Value, Value>>;

enum Phase {
    Loading(usize),
    Idle,
    Saving(Option<Action>),
    Running,
    Closed,
}

pub(super) struct View {
    session: String,
    pub(super) title: String,
    catalog: Vec<(String, String)>,
    model: Option<Model>,
    phase: Phase,
    reply: Option<Reply>,
    save_result: Option<oneshot::Sender<bool>>,
    offset: usize,
    more: bool,
    status: String,
    revision: u64,
}

impl Drop for View {
    fn drop(&mut self) {
        if let Some(reply) = self.reply.take() {
            let _ = reply.send(Ok(Value::Null));
        }
    }
}

impl View {
    pub(super) fn dirty(&self) -> bool {
        self.model.as_ref().is_some_and(Model::dirty)
    }

    fn idle(&self) -> bool {
        matches!(self.phase, Phase::Idle)
    }

    fn load(&mut self, offset: usize) -> Value {
        self.phase = Phase::Loading(offset);
        json!({"type":"load","offset":offset,"limit":PAGE})
    }

    fn run(&mut self, action: Action) -> Value {
        self.phase = Phase::Running;
        json!({"type":"action","schema":action.schema,"name":action.name,"args":action.args})
    }

    fn send(&mut self, request: Value) {
        if !self.reply.take().is_some_and(|reply| reply.send(Ok(request)).is_ok()) {
            self.disconnect();
        }
    }

    pub(super) fn disconnect(&mut self) {
        self.phase = Phase::Closed;
        self.status = "Disconnected. Reopen this UserView from Databases.".into();
        self.save_result.take();
        if let Some(reply) = self.reply.take() {
            let _ = reply.send(Ok(Value::Null));
        }
    }

    fn submit(&mut self, action: Option<Action>) {
        if !self.idle() {
            return;
        }
        self.status.clear();
        if let Some(model) = &self.model
            && model.dirty()
        {
            self.phase = Phase::Saving(action);
            self.send(json!({"type":"save","operations":model.operations()}));
        } else if let Some(action) = action {
            let request = self.run(action);
            self.send(request);
        }
    }

    // As in OzmaCRM state/actions.ts, commit pending edits before invoking an action. A failed
    // transaction retains the draft. Once committed, never replay it if the action or reload fails.
    fn accept(&mut self, data: &Value) -> Outcome {
        let error = data["error"].as_str();
        let phase = std::mem::replace(&mut self.phase, Phase::Idle);
        match phase {
            Phase::Loading(offset) => {
                self.revision += 1;
                match error.map_or_else(|| Model::parse(&data["view"]), |e| Err(e.to_owned())) {
                    Ok(model) => {
                        self.model = Some(model);
                        self.offset = offset;
                        self.more = data["more"] == true;
                        if data["restricted"] == true {
                            self.status.push_str(" Some fields are read-only because permissions could not be loaded.");
                        }
                    }
                    Err(message) => {
                        self.status.push_str(&format!(" Load failed: {message}"));
                    }
                }
            }
            Phase::Saving(action) => {
                let saved = error.is_none() && data["saved"] == true;
                if let Some(result) = self.save_result.take() {
                    let _ = result.send(saved);
                }
                if saved {
                    self.model = None;
                    self.status = "Changes saved.".into();
                    let request = match action {
                        Some(action) => self.run(action),
                        None => self.load(self.offset),
                    };
                    return Outcome::Ready(Ok(request));
                }
                self.status = error.unwrap_or("Save was not confirmed. Check the server before retrying.").into();
            }
            Phase::Running => {
                let result = &data["action"];
                let message = if let Some(error) = error {
                    format!("Action failed: {error}")
                } else if let Some(msg) = result["finishInfo"]["message"].as_str() {
                    msg.to_owned()
                } else if !result["result"].is_null() {
                    format!("Result: {}", result["result"])
                } else {
                    "Action completed.".into()
                };
                if !self.status.is_empty() {
                    self.status.push(' ');
                }
                self.status.push_str(&message);
                self.model = None;
                return Outcome::Ready(Ok(self.load(self.offset)));
            }
            Phase::Idle | Phase::Closed => return Outcome::done(),
        }
        let (sender, receiver) = oneshot::channel();
        self.reply = Some(sender);
        Outcome::Pending(receiver)
    }
}

impl Workbench {
    pub(super) fn register_ozma(&mut self) {
        self.commands.register("_isle.ozma.userView", |wb, mut args, window, cx| {
            let Some(data) = args.pop() else { return Outcome::done() };
            let Some(session) = data["session"].as_str().filter(|id| !id.is_empty()) else {
                return Outcome::done();
            };
            if data["open"] == true {
                if !wb.workspace_trust.is_trusted() {
                    return Outcome::error("Trust the workspace to open a UserView.");
                }
                if wb.ozma.as_ref().is_some_and(|view| view.dirty() || !(view.idle() || matches!(view.phase, Phase::Closed))) {
                    return Outcome::error("Finish the current UserView request or save or discard its changes first.");
                }
                let mut view = View {
                    session: session.into(),
                    title: data["title"].as_str().unwrap_or(PATH).to_owned(),
                    catalog: data["actions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|a| Some((a["schema"].as_str()?.to_owned(), a["name"].as_str()?.to_owned())))
                        .collect(),
                    model: None,
                    phase: Phase::Idle,
                    reply: None,
                    save_result: None,
                    offset: 0,
                    more: false,
                    status: String::new(),
                    revision: 0,
                };
                let request = view.load(0);
                wb.ozma = Some(view);
                let path = Path::new(PATH);
                wb.leave_locked_group(SCHEME, path);
                if let Some(index) = wb.editors.editors.iter().position(|e| e.document().is(SCHEME, path)) {
                    wb.editors.activate(index);
                } else {
                    let document = TextDocument::from_text(SCHEME, path, "", "utf8".into(), None, &wb.languages, &wb.settings.lock().unwrap());
                    wb.editors.open(document, false);
                }
                wb.editors_changed(cx);
                window.refresh();
                cx.notify();
                return Outcome::Ready(Ok(request));
            }
            let Some(view) = wb.ozma.as_mut().filter(|v| v.session == session) else {
                return Outcome::done();
            };
            cx.notify();
            if data["disconnect"] == true {
                if !view.idle() || view.dirty() {
                    return Outcome::Ready(Ok(json!(false)));
                }
                view.disconnect();
                return Outcome::Ready(Ok(json!(true)));
            }
            if data["closed"] == true || !wb.workspace_trust.is_trusted() {
                view.disconnect();
                return Outcome::done();
            }
            view.accept(&data)
        });
    }

    pub(super) fn save_ozma(&mut self, cx: &mut Context<Self>) -> oneshot::Receiver<bool> {
        let (tx, rx) = oneshot::channel();
        if let Some(view) = &mut self.ozma
            && view.idle()
            && self.workspace_trust.is_trusted()
        {
            if view.dirty() {
                view.save_result = Some(tx);
                view.submit(None);
                cx.notify();
            } else {
                let _ = tx.send(true);
            }
        } else {
            let _ = tx.send(false);
        }
        rx
    }

    pub(super) fn discard_ozma(&mut self, cx: &mut Context<Self>) {
        if let Some(view) = &mut self.ozma
            && matches!(view.phase, Phase::Idle | Phase::Closed)
            && let Some(model) = &mut view.model
        {
            model.discard();
            view.revision += 1;
            cx.notify();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[gpui::test]
    fn native_view_saves_before_actions_and_keeps_rejected_edits(cx: &mut gpui::TestAppContext) {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let theme = crate::theme::load_theme(&[exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap()], "Dark Modern").unwrap();
        let (sender, _messages) = std::sync::mpsc::channel();
        let (wb, cx) = cx.add_window_view(|_, cx| {
            Workbench::new(
                theme,
                app_root.clone(),
                None,
                crate::languages::Languages::new(&[]),
                crate::default_settings(),
                crate::host_sync::HostSync::new(sender),
                cx,
            )
        });
        let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
        let Outcome::Ready(Ok(load)) = invoke(cx, json!({"session":"one","open":true})) else {
            panic!("expected load")
        };
        assert_eq!(load["type"], "load");
        let mut response = model::tests::response();
        response["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"submit"}}]);
        let Outcome::Pending(mut request) = invoke(cx, json!({"session":"one","view":response})) else {
            panic!("expected editor")
        };
        cx.run_until_parked();
        let submit = |wb: &mut Workbench, _: &mut Context<Workbench>| {
            let view = wb.ozma.as_mut().unwrap();
            let model = view.model.as_mut().unwrap();
            model.edit(0, 0, Some("12")).unwrap();
            let action = model.actions[0].clone();
            view.submit(Some(action));
        };
        wb.update(cx, submit);
        assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["operations"][0]["fields"], json!({"score":12}));
        invoke(cx, json!({"session":"stale","saved":true}));
        let Outcome::Pending(mut retry) = invoke(cx, json!({"session":"one","error":"denied"})) else {
            panic!("ran action after error")
        };
        assert!(retry.try_recv().unwrap().is_none());
        assert!(matches!(invoke(cx, json!({"session":"one","disconnect":true})), Outcome::Ready(Ok(Value::Bool(false)))));
        wb.update(cx, |wb, cx| {
            assert!(wb.ozma.as_ref().unwrap().dirty());
            submit(wb, cx);
        });
        assert_eq!(retry.try_recv().unwrap().unwrap().unwrap()["type"], "save");
        let Outcome::Ready(Ok(action)) = invoke(cx, json!({"session":"one","saved":true})) else {
            panic!("expected action")
        };
        assert_eq!(action["name"], "submit");
        let Outcome::Ready(Ok(reload)) = invoke(cx, json!({"session":"one","error":"action failed"})) else {
            panic!("expected reload")
        };
        assert_eq!(reload["type"], "load");
        wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
        let Outcome::Pending(mut next) = invoke(cx, json!({"session":"one","view":response})) else {
            panic!("expected reload response")
        };
        let mut saves = wb.update(cx, |wb, cx| {
            wb.ozma.as_mut().unwrap().model.as_mut().unwrap().edit(0, 0, Some("7")).unwrap();
            assert_eq!(wb.dirty_working_copy_count(), 1);
            wb.save_all_editors(true, cx)
        });
        assert_eq!(next.try_recv().unwrap().unwrap().unwrap()["type"], "save");
        invoke(cx, json!({"session":"one","saved":true}));
        assert_eq!(saves[0].try_recv(), Ok(Some(true)));
    }
}
