//! A native UserView editor. One outstanding command reply belongs to the connection that opened
//! the view. Returning a request on that reply avoids exposing a globally callable write command.
mod board;
mod edit;
mod form;
mod frame;
mod loading;
mod markup;
mod media;
mod model;
mod navigation;
mod nested;
mod pages;
mod palette;
mod pictures;
mod preview;
mod special;
mod table;
mod transaction;
mod widgets;
use edit::Calendar;
use navigation::Route;
use pages::{PageQuery, PageRequest, Search};
use palette::{Design, variant};
use table::Grid;
use transaction::Confirmation;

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
    Loading(Box<PageRequest>),
    Selecting,
    Resolve(i64),
    Markup(frame::Fetch),
    Labels(Box<loading::Labels>),
    Preparing,
    Idle,
    Confirming,
    Saving {
        action: Option<Action>,
        operations: Vec<Value>,
        created: Option<usize>,
    },
    Options,
    Running,
    Closed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
enum Layout {
    #[default]
    Table,
    Form,
    Board,
    Menu,
    Timeline,
    MultiSelect,
}

impl Layout {
    fn from_attrs(attrs: &Value) -> Self {
        match attrs["type"].as_str() {
            Some("form") => Self::Form,
            Some("board") => Self::Board,
            Some("menu") => Self::Menu,
            Some("timeline") => Self::Timeline,
            Some("multi_select") => Self::MultiSelect,
            _ => Self::Table,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Ticket {
    session: String,
    revision: u64,
}

pub(super) struct View {
    // A linked creation form borrows the session, never the parent's pending transaction.
    parent: Option<Box<View>>,
    focus: gpui::FocusHandle,
    layout: Layout,
    route: Route,
    history: Vec<navigation::Location>,
    return_to: Option<(Layout, Option<i64>)>,
    nested: nested::Nested,
    frames: frame::Frames,
    pictures: std::rc::Rc<pictures::Pictures>,
    grid: Grid,
    pub(super) input: super::dialog_view::ShownInput,
    text_edit: Option<edit::input::TextEdit>,
    design: Design,
    compact: bool,
    calendar: Option<Calendar>,
    picker: Option<edit::Picker>,
    anchor: gpui::Point<gpui::Pixels>,
    selection: Option<edit::Selection>,
    uncertain: bool,
    detail: Option<usize>,
    schema: String,
    session: String,
    pub(super) title: String,
    catalog: Vec<(String, String)>,
    model: Option<Model>,
    phase: Phase,
    reply: Option<Reply>,
    save_result: Option<oneshot::Sender<bool>>,
    search: Search,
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
    fn new(session: String, title: String, schema: String, route: Route, cx: &mut Context<Workbench>) -> Self {
        Self {
            parent: None,
            focus: cx.focus_handle(),
            layout: Layout::Table,
            route,
            history: Vec::new(),
            return_to: None,
            nested: Default::default(),
            frames: Default::default(),
            pictures: Default::default(),
            schema,
            grid: Grid::default(),
            input: edit::input::new_input(cx),
            text_edit: None,
            design: Design::default(),
            compact: false,
            calendar: None,
            picker: None,
            anchor: Default::default(),
            selection: None,
            uncertain: false,
            detail: None,
            session,
            title,
            catalog: Vec::new(),
            model: None,
            phase: Phase::Idle,
            reply: None,
            save_result: None,
            search: Search::default(),
            status: String::new(),
            revision: 0,
        }
    }

    pub(super) fn dirty(&self) -> bool {
        self.parent.is_some() || self.text_dirty() || self.models().any(Model::dirty)
    }

    fn can_reconcile(&self) -> bool {
        self.uncertain && matches!(self.phase, Phase::Idle) && self.reply.is_some()
    }

    fn idle(&self) -> bool {
        matches!(self.phase, Phase::Idle) && !self.uncertain && self.text_edit.is_none() && self.selection.is_none() && self.picker.is_none()
    }

    fn ticket(&self) -> Ticket {
        Ticket {
            session: self.session.clone(),
            revision: self.revision,
        }
    }

    fn matches(&self, ticket: &Ticket) -> bool {
        self.idle() && self.revision == ticket.revision && self.session == ticket.session
    }

    fn changed(&mut self, cx: &mut Context<Workbench>) {
        self.revision += 1;
        self.calendar = None;
        self.status.clear();
        if let Some(model) = &self.model {
            self.grid.refresh(model);
        }
        self.resume_search(cx);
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

    fn resolving_creation(&self) -> Option<i64> {
        match self.phase {
            Phase::Resolve(id) if self.selection.as_ref().is_some_and(|s| s.creating()) => Some(id),
            _ => None,
        }
    }

    pub(super) fn disconnect(&mut self) {
        let created = self.resolving_creation();
        self.frames.clear();
        self.search = Search::default();
        self.phase = Phase::Closed;
        if self.selection.take().is_some() {
            self.reset_input();
        }
        self.calendar = None;
        self.picker = None;
        self.status = match created {
            Some(id) => format!("Record #{id} was created but could not be linked. Reopen this UserView and check the field options."),
            None => "Disconnected. Reopen this UserView from Databases.".into(),
        };
        self.save_result.take();
        if let Some(reply) = self.reply.take() {
            let _ = reply.send(Ok(Value::Null));
        }
    }

    fn submit(&mut self, action: Option<Action>) {
        if !self.idle() || self.input.view.marked.is_some() {
            return;
        }
        self.status.clear();
        if self.models().any(Model::dirty) {
            if let Err(message) = self.validate_all() {
                if let Some(result) = self.save_result.take() {
                    let _ = result.send(false);
                }
                self.status = message;
                return;
            }
            let (batch, created) = Model::operations_for(self.models());
            let operations = batch.iter().map(|op| json!({"type":op["type"],"id":op["id"]})).collect();
            let mut request = json!({"type":"save"});
            request["operations"] = Value::Array(batch);
            self.phase = Phase::Saving { action, operations, created };
            self.send(request);
        } else if let Some(action) = action {
            let request = self.run(action);
            self.send(request);
        }
    }

    // As in OzmaCRM state/actions.ts, commit pending edits before invoking an action. A failed
    // transaction retains the draft. Once committed, never replay it if the action or reload fails.
    fn accept(&mut self, data: &Value) -> Outcome {
        let error = data["error"].as_str();
        if matches!(self.phase, Phase::Confirming) {
            return Outcome::done();
        }
        let phase = std::mem::replace(&mut self.phase, Phase::Idle);
        match phase {
            Phase::Selecting | Phase::Resolve(_) | Phase::Loading(_) | Phase::Labels(_) | Phase::Markup(_) | Phase::Preparing => {
                unreachable!("handled separately")
            }
            Phase::Saving { action, operations, created } => {
                let confirmation = error.is_none().then(|| transaction::confirm(&operations, data));
                let created_id = created.and_then(|i| data["results"][i]["id"].as_i64());
                if let Some(result) = self.save_result.take() {
                    let _ = result.send(confirmation == Some(Confirmation::Committed));
                }
                match confirmation {
                    None => self.status = error.unwrap_or("Save failed.").into(),
                    Some(Confirmation::Unknown) => {
                        self.uncertain = true;
                        self.status = "The server did not confirm this transaction. Review the draft before reloading. It will not be sent again.".into();
                    }
                    Some(state) if self.parent.is_some() => {
                        if state == Confirmation::Committed
                            && let Some(id) = created_id
                        {
                            return self.resolve_created(id);
                        }
                        if operations.len() > 1 {
                            self.uncertain = true;
                            self.status = "Creation was not confirmed. Other changes may have committed. Return to the parent to check.".into();
                        } else {
                            self.status = "A trigger cancelled creation. Check the fields or cancel.".into();
                        }
                    }
                    Some(state) => {
                        if self.route.create {
                            if state == Confirmation::Committed {
                                self.after_create(created_id);
                            } else {
                                self.restore_location();
                            }
                        } else {
                            self.route.query.filter(&self.grid.filter);
                            self.remember_related();
                        }
                        self.frames.clear();
                        self.nested.clear_pages();
                        self.model = None;
                        self.detail = None;
                        let request = if state == Confirmation::Committed {
                            self.status = "Transaction committed.".into();
                            if let Some(action) = action { self.run(action) } else { self.load() }
                        } else {
                            self.status = "A trigger cancelled an insert. Other changes may have been committed. Reloaded without running the action.".into();
                            self.load()
                        };
                        return Outcome::Ready(Ok(request));
                    }
                }
            }
            Phase::Options => unreachable!("option responses are routed to the native picker"),
            Phase::Running => {
                let result = &data["action"];
                let message = if let Some(error) = error {
                    format!("Action failed: {error}")
                } else if let Some(status) = result["finishInfo"]["status"].as_str() {
                    let prefix = match status {
                        "warning" => "Action warning",
                        "error" => "Action failed",
                        _ => "Action completed",
                    };
                    result["finishInfo"]["message"].as_str().map_or_else(|| prefix.to_owned(), |msg| format!("{prefix}: {msg}"))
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
                if self.model.is_some() {
                    self.route.query.filter(&self.grid.filter);
                    self.remember_related();
                }
                self.frames.clear();
                self.nested.clear_pages();
                self.model = None;
                return Outcome::Ready(Ok(self.load()));
            }
            Phase::Idle | Phase::Closed | Phase::Confirming => return Outcome::done(),
        }
        self.wait_for_request()
    }

    fn wait_for_request(&mut self) -> Outcome {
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
                let mut view = View::new(
                    session.into(),
                    data["title"].as_str().unwrap_or(PATH).to_owned(),
                    data["schema"].as_str().unwrap_or_default().to_owned(),
                    Route {
                        args: data.get("args").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
                        ..Route::default()
                    },
                    cx,
                );
                view.design = wb.ozma_design();
                view.catalog = data["actions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| Some((a["schema"].as_str()?.to_owned(), a["name"].as_str()?.to_owned())))
                    .collect();
                let request = view.load();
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
            if matches!(view.phase, Phase::Markup(_)) {
                return wb.ozma_markup_received(data, window, cx);
            }
            if matches!(view.phase, Phase::Options) {
                return wb.ozma_options_received(&data, window, cx);
            }
            match view.phase {
                Phase::Selecting | Phase::Loading(_) | Phase::Labels(_) => view.prepare(data, cx),
                Phase::Resolve(id) => {
                    let result = view.resolve_selection(id, &data, cx);
                    if view.selection.is_none() && (view.focus.contains_focused(window, cx) || view.input.focus.is_focused(window)) {
                        window.focus(&wb.editor_focus, cx);
                    }
                    result
                }
                Phase::Preparing => Outcome::done(),
                _ => view.accept(&data),
            }
        });
    }

    // A select_view creation commits separately. A generic save/discard prompt can
    // neither save its parent nor express which of the two forms to abandon.
    pub(super) fn veto_linked_ozma_close(&mut self, window: &mut gpui::Window, cx: &mut Context<Self>) -> bool {
        let Some(child) = self.ozma.as_ref() else { return false };
        let Some(parent) = child.parent.as_deref() else { return false };
        if self.dialogs.is_empty() {
            let action = if matches!(child.phase, Phase::Closed) {
                "Choose Cancel"
            } else if child.uncertain {
                "Choose Return to Parent"
            } else {
                "Choose Save and Select or Cancel"
            };
            let mut prompt = view::dialog(
                format!("Finish the linked form \"{}\" first", child.title),
                format!("{action} to return to \"{}\". Its unsaved changes stay in the parent form.", parent.title),
                None,
                "Keep Editing",
            );
            prompt.buttons.truncate(1);
            prompt.cancel = Some(0);
            drop(self.show_input_dialog(prompt, window, cx));
        }
        true
    }

    pub(super) fn save_ozma(&mut self, cx: &mut Context<Self>) -> oneshot::Receiver<bool> {
        let (tx, rx) = oneshot::channel();
        if let Some(view) = &mut self.ozma
            && self.workspace_trust.is_trusted()
            && matches!(view.phase, Phase::Idle)
            && !view.uncertain
            && view.parent.is_none()
            && view.selection.is_none()
            && view.picker.is_none()
            && view.calendar.is_none()
            && view.apply_input(false, cx)
        {
            if view.dirty() {
                view.save_result = Some(tx);
                self.ozma_submit(None, cx);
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
        if let Some(view) = self.ozma.as_mut().filter(|v| v.parent.is_some()) {
            if matches!(view.phase, Phase::Closed) || (matches!(view.phase, Phase::Idle) && !view.uncertain) {
                view.cancel_creation();
                cx.notify();
            }
            return;
        }
        if let Some(view) = &mut self.ozma
            && matches!(view.phase, Phase::Idle | Phase::Closed)
            && let Some(model) = &mut view.model
        {
            if view.uncertain && !matches!(view.phase, Phase::Closed) {
                return;
            }
            view.uncertain = false;
            model.discard();
            view.frames.clear();
            view.nested.discard();
            view.drop_stale_related();
            view.selection = None;
            view.picker = None;
            view.reset_input();
            view.detail = None;
            if view.route.create && view.idle() && view.restore_location() {
                view.model = None;
                let request = view.load();
                view.send(request);
            }
            view.grid.clear_selection();
            view.changed(cx);
            cx.notify();
        }
    }
}

#[cfg(test)]
mod tests;
