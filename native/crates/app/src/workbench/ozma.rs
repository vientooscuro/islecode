//! A native UserView editor. One outstanding command reply belongs to the connection that opened
//! the view. Returning a request on that reply avoids exposing a globally callable write command.
mod arguments;
mod board;
mod buttons;
mod cache;
mod chrome;
mod delimited;
mod edit;
mod export;
mod form;
mod frame;
mod import;
mod inspect;
mod labels;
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
mod realtime;
mod special;
mod table;
mod tabs;
mod transaction;
mod widgets;
use edit::Calendar;
use navigation::Route;
use pages::{PageQuery, PageRequest, Search};
use palette::{Design, variant};
use table::Grid;
pub(super) use tabs::{Draft, Drafts, TabId, Tabs};
use transaction::Confirmation;

mod view;

use super::Workbench;
use crate::commands::Outcome;
use crate::editor::TextDocument;
use futures::channel::oneshot;
use gpui::Context;
use model::{Action, Model};
use serde_json::{Value, json};
#[cfg(test)]
use std::path::Path;

pub(super) const SCHEME: &str = "isle-userview";
const PATH: &str = "UserView";
const PAGE: usize = 50;

type Reply = oneshot::Sender<Result<Value, Value>>;

enum AfterSave {
    Action(Action),
    Document(Value),
}

enum Phase {
    Loading(Box<PageRequest>),
    Selecting,
    Resolve(i64),
    Markup(frame::Fetch),
    Labels(Box<loading::Labels>),
    Preparing(Option<usize>),
    Idle,
    Confirming,
    OpeningTab,
    OpeningSource { ticket: buttons::ButtonTicket, scope: usize },
    Saving {
        action: Option<AfterSave>,
        operations: Vec<Value>,
        created: Option<usize>,
    },
    Options,
    Running,
    Exporting { ticket: Ticket, reload: bool },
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

#[derive(Clone, Copy, PartialEq, Eq)]
struct Ticket {
    tab: TabId,
    revision: u64,
}

pub(super) struct View {
    pub(super) tab: TabId,
    // A linked creation form borrows the session, never the parent's pending transaction.
    parent: Option<Box<View>>,
    focus: gpui::FocusHandle,
    layout: Layout,
    route: Route,
    history: Vec<navigation::Location>,
    cache: cache::Cache,
    return_to: Option<(Layout, Option<Box<table::SavedGrid>>)>,
    nested: nested::Nested,
    frames: frame::Frames,
    pictures: std::rc::Rc<pictures::Pictures>,
    grid: Grid,
    range: Option<Box<table::range::Selection>>,
    copied_refs: Option<Box<table::range::References>>,
    pub(super) input: super::dialog_view::ShownInput,
    text_edit: Option<edit::input::TextEdit>,
    design: Design,
    compact: bool,
    inspector: Option<inspect::Inspector>,
    filters: Option<arguments::Editor>,
    calendar: Option<Calendar>,
    picker: Option<edit::Picker>,
    anchor: gpui::Point<gpui::Pixels>,
    selection: Option<edit::Selection>,
    uncertain: bool,
    hidden_until_reload: bool,
    detail: Option<usize>,
    schema: String,
    session: String,
    pub(super) title: String,
    catalog: Vec<(String, String)>,
    source_editor: bool,
    model: Option<Model>,
    phase: Phase,
    reply: Option<Reply>,
    save_result: Option<oneshot::Sender<bool>>,
    search: Search,
    live: realtime::Live,
    status: String,
    csv_import: std::rc::Weak<import::Selection>,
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
    fn new(tab: TabId, session: String, title: String, schema: String, route: Route, cx: &mut Context<Workbench>) -> Self {
        Self {
            tab,
            parent: None,
            focus: cx.focus_handle(),
            layout: Layout::Table,
            route,
            history: Vec::new(),
            cache: Default::default(),
            return_to: None,
            nested: Default::default(),
            frames: Default::default(),
            pictures: Default::default(),
            schema,
            grid: Grid::default(),
            range: None,
            copied_refs: None,
            input: edit::input::new_input(cx),
            text_edit: None,
            design: Design::default(),
            compact: false,
            inspector: None,
            filters: None,
            calendar: None,
            picker: None,
            anchor: Default::default(),
            selection: None,
            uncertain: false,
            hidden_until_reload: false,
            detail: None,
            session,
            title,
            catalog: Vec::new(),
            source_editor: false,
            model: None,
            phase: Phase::Idle,
            reply: None,
            save_result: None,
            search: Search::default(),
            live: Default::default(),
            status: String::new(),
            csv_import: Default::default(),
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
        self.inspector.is_none() && !self.filters_active() && self.idle_except_inspector()
    }

    fn idle_except_inspector(&self) -> bool {
        matches!(self.phase, Phase::Idle) && !self.uncertain && self.text_edit.is_none() && self.selection.is_none() && self.picker.is_none()
    }

    fn ticket(&self) -> Ticket {
        Ticket {
            tab: self.tab,
            revision: self.revision,
        }
    }

    fn matches(&self, ticket: &Ticket) -> bool {
        self.idle() && self.revision == ticket.revision && self.tab == ticket.tab
    }

    fn changed(&mut self, cx: &mut Context<Workbench>) {
        self.revision += 1;
        self.range = None;
        self.inspector = None;
        self.filters = None;
        self.calendar = None;
        self.status.clear();
        if let Some(model) = &self.model {
            self.grid.refresh(model);
        }
        self.resume_search(cx);
    }

    fn run(&mut self, after: AfterSave, saved: bool) -> Value {
        match after {
            AfterSave::Action(action) => {
                self.phase = Phase::Running;
                json!({"type":"action","schema":action.schema,"name":action.name,"args":action.args})
            }
            AfterSave::Document(request) => self.export(request, saved),
        }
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
        if matches!(self.phase, Phase::Closed) {
            return;
        }
        let created = self.resolving_creation();
        self.frames.clear();
        self.search = Search::default();
        self.live = Default::default();
        self.cache = Default::default();
        self.phase = Phase::Closed;
        self.copied_refs = None;
        self.range = None;
        self.nested.expanded.clear();
        self.drop_filters();
        self.inspector = None;
        if self.selection.take().is_some() {
            self.reset_input();
        }
        self.calendar = None;
        self.picker = None;
        self.status = match created {
            Some(id) => format!("Record #{id} was created but could not be linked. Reopen this UserView and check the field options."),
            None => "Disconnected. Reopen this UserView from Databases.".into(),
        };
        if let Some(result) = self.save_result.take() {
            let _ = result.send(false);
        }
        if let Some(reply) = self.reply.take() {
            let _ = reply.send(Ok(Value::Null));
        }
    }

    fn submit(&mut self, action: Option<AfterSave>) {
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
            let request = self.run(action, false);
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
            Phase::Selecting | Phase::Resolve(_) | Phase::Loading(_) | Phase::Labels(_) | Phase::Markup(_) | Phase::Preparing(_) => {
                unreachable!("handled separately")
            }
            Phase::Saving { action, operations, created } => {
                let confirmation = error.is_none().then(|| transaction::confirm(&operations, data));
                let created_id = created.and_then(|i| data["results"][i]["id"].as_i64());
                if let Some(result) = self.save_result.take() {
                    let _ = result.send(confirmation == Some(Confirmation::Committed));
                }
                if self.hidden_until_reload {
                    // A successful write can race a denial on another tab. Never
                    // continue into the queued action using the previous rights.
                    if confirmation == Some(Confirmation::Committed) {
                        if self.parent.is_some() {
                            self.cancel_creation();
                            self.status.push_str(" The record was saved but could not be linked.");
                        } else {
                            self.status.push_str(" Changes were saved.");
                        }
                    }
                    return self.wait_for_request();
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
                        if self.route.metadata_only() {
                            self.after_create(if state == Confirmation::Committed { created_id } else { None });
                        } else {
                            self.remember_reload();
                        }
                        self.frames.clear();
                        self.nested.clear_pages();
                        self.model = None;
                        self.detail = None;
                        let request = if state == Confirmation::Committed {
                            self.status = "Transaction committed.".into();
                            if let Some(action) = action { self.run(action, true) } else { self.load() }
                        } else {
                            self.status = "A trigger cancelled an insert. Other changes may have been committed. Reloaded without running the action.".into();
                            self.load()
                        };
                        return Outcome::Ready(Ok(request));
                    }
                }
            }
            Phase::Options => unreachable!("option responses are routed to the native picker"),
            Phase::Exporting { ticket, reload } => {
                if self.hidden_until_reload || ticket != self.ticket() {
                    return self.wait_for_request();
                }
                if let Some(message) = error.or_else(|| (data["exported"] == true).then_some("File saved.")) {
                    if !self.status.is_empty() {
                        self.status.push(' ');
                    }
                    self.status.push_str(message);
                }
                if reload {
                    return Outcome::Ready(Ok(self.load()));
                }
            }
            Phase::Running => {
                if std::mem::take(&mut self.cache.discard_reply) {
                    // The subsequent write notification cannot restore revoked
                    // rights. Leave the reply idle for an explicit retry.
                    return self.wait_for_request();
                }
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
                    self.remember_reload();
                }
                self.frames.clear();
                self.nested.clear_pages();
                self.model = None;
                return Outcome::Ready(Ok(self.load()));
            }
            Phase::Idle | Phase::Closed | Phase::Confirming | Phase::OpeningTab | Phase::OpeningSource { .. } => return Outcome::done(),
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
                if wb.ozma.draining() {
                    return Outcome::done();
                }
                if !wb.workspace_trust.is_trusted() {
                    return Outcome::error("Trust the workspace to open a UserView.");
                }
                if wb.ozma.session(session).is_some() {
                    return Outcome::error("This UserView session is already open.");
                }
                let Some(route) = Route::for_open(&data) else { return Outcome::error("Invalid UserView link.") };
                let tab = wb.ozma.allocate();
                let mut view = View::new(
                    tab,
                    session.into(),
                    data["title"].as_str().unwrap_or(PATH).to_owned(),
                    data["schema"].as_str().unwrap_or_default().to_owned(),
                    route,
                    cx,
                );
                view.live.routing_key = realtime::token(&data["routingKey"]).filter(|key| key != session);
                view.design = wb.ozma_design();
                view.source_editor = data["editSource"] == true;
                view.catalog = data["actions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| Some((a["schema"].as_str()?.to_owned(), a["name"].as_str()?.to_owned())))
                    .collect();
                let request = view.load();
                let path = tab.path();
                wb.leave_locked_group(SCHEME, &path);
                let document = TextDocument::from_text(SCHEME, &path, "", "utf8".into(), None, &wb.languages, &wb.settings.lock().unwrap());
                wb.editors.open(document, false);
                wb.ozma.insert(view);
                wb.editors_changed(cx);
                window.focus(&wb.editor_focus, cx);
                window.refresh();
                cx.notify();
                return Outcome::Ready(Ok(request));
            }
            if !wb.workspace_trust.is_trusted() {
                wb.revoke_ozma_trust();
                return Outcome::done();
            }
            if data["disconnect"] == true {
                let disconnected = wb.ozma.disconnect(session, &data["sessions"]);
                cx.notify();
                return Outcome::Ready(Ok(Value::Bool(disconnected)));
            }
            let Some(tab) = wb.ozma.session(session) else { return Outcome::done() };
            // A dialog or a file write can outlive a tab. The probe cannot consume
            // the pending request or be mistaken for a completed transaction.
            if data["checkSource"] == true {
                let allowed = wb.workspace_trust.is_trusted() && !wb.ozma.draining() && wb.ozma.selected(tab)
                    && wb.ozma.get(tab).is_some_and(View::source_allowed);
                return Outcome::Ready(Ok(Value::Bool(allowed)));
            }
            if data["checkFile"] == true {
                let allowed = !wb.ozma.draining() && wb.ozma.get(tab).is_some_and(View::file_allowed);
                return Outcome::Ready(Ok(Value::Bool(allowed)));
            }
            if data["closed"] == true {
                if let Some(view) = wb.ozma.get_mut(tab) {
                    view.disconnect();
                    cx.notify();
                }
                return Outcome::done();
            }
            if let Some(event) = data.get("invalidate") {
                if let Some(view) = wb.ozma.get_mut(tab).filter(|v| !matches!(v.phase, Phase::Closed)) {
                    view.invalidate(event, cx);
                    if event["reason"] == "access" {
                        view.sync_live(&wb.host);
                    } else {
                        view.sync_evictions(&wb.host);
                    }
                    cx.notify();
                }
                return Outcome::done();
            }
            if let Some(event) = data.get("realtime") {
                wb.ozma_realtime_event(tab, event, window, cx);
                return Outcome::done();
            }
            // A pending lookup can still commit a selection. Keep its command channel
            // alive in case another window prevents the application from quitting.
            if let Some(wait) = wb.ozma.wait_for_drain() {
                let (tx, rx) = oneshot::channel();
                cx.spawn_in(window, async move |wb, cx| {
                    let _ = wait.await;
                    while let Ok(Some(wait)) = wb.read_with(cx, |wb, _| wb.ozma.wait_for_drain()) {
                        let _ = wait.await;
                    }
                    let Ok(outcome) = wb.update_in(cx, |wb, window, cx| {
                        if !wb.workspace_trust.is_trusted() {
                            return Outcome::done();
                        }
                        wb.with_ozma_tab(tab, |wb| wb.ozma_reply(data, window, cx))
                    }) else { return };
                    let result = match outcome {
                        Outcome::Ready(result) => result,
                        Outcome::Pending(pending) => pending.await.unwrap_or(Ok(Value::Null)),
                    };
                    let _ = tx.send(result);
                })
                .detach();
                return Outcome::Pending(rx);
            }
            wb.with_ozma_tab(tab, |wb| wb.ozma_reply(data, window, cx))
        });
    }

    fn ozma_reply(&mut self, data: Value, window: &mut gpui::Window, cx: &mut Context<Self>) -> Outcome {
        let Some(view) = self.ozma.as_mut().filter(|v| !matches!(v.phase, Phase::Closed)) else {
            return Outcome::done();
        };
        if let Some(pending) = view.reject_outdated_read(&data, cx) {
            view.sync_live(&self.host);
            cx.notify();
            return pending;
        }
        if data["unchanged"] != true {
            cx.notify();
        }
        match view.phase {
            Phase::OpeningTab | Phase::OpeningSource { .. } => {
                if data["resume"] != true {
                    return Outcome::done();
                }
                view.phase = Phase::Idle;
                view.sync_live(&self.host);
                if let Some(error) = data["error"].as_str() {
                    view.status = error.to_owned();
                }
                view.wait_for_request()
            }
            Phase::Markup(_) => self.ozma_markup_received(data, window, cx),
            Phase::Options => self.ozma_options_received(&data, window, cx),
            Phase::Selecting | Phase::Loading(_) | Phase::Labels(_) => view.prepare(data, window, cx),
            Phase::Resolve(id) => {
                let result = view.resolve_selection(id, &data, cx);
                let tab = view.tab;
                if view.selection.is_none() && (view.focus.contains_focused(window, cx) || view.input.focus.is_focused(window)) && self.ozma.selected(tab) {
                    window.focus(&self.editor_focus, cx);
                }
                result
            }
            Phase::Preparing(_) | Phase::Confirming | Phase::Idle | Phase::Closed => Outcome::done(),
            Phase::Exporting { .. } if !data["exported"].is_boolean() => Outcome::done(),
            Phase::Saving { .. } | Phase::Running | Phase::Exporting { .. } => view.accept(&data),
        }
    }

    // A linked form borrows a live parent transaction, and in-flight writes cannot be undone.
    pub(super) fn veto_ozma_close(&mut self, tab: TabId, window: &mut gpui::Window, cx: &mut Context<Self>) -> bool {
        let Some(view) = self.ozma.get(tab).filter(|v| v.blocks_close()) else { return false };
        if self.dialogs.is_empty() {
            let (title, detail) = if let Some(parent) = view.parent.as_deref() {
                let action = if matches!(view.phase, Phase::Closed) {
                    "Choose Cancel"
                } else if view.uncertain {
                    "Choose Return to Parent"
                } else {
                    "Choose Save and Select or Cancel"
                };
                (
                    format!("Finish the linked form \"{}\" first", view.title),
                    format!("{action} to return to \"{}\". Its unsaved changes stay in the parent form.", parent.title),
                )
            } else {
                (format!("Wait for \"{}\" to finish", view.title), "A UserView operation is still in progress.".into())
            };
            let mut prompt = view::dialog(title, detail, None, "Keep Editing");
            prompt.buttons.truncate(1);
            prompt.cancel = Some(0);
            drop(self.show_input_dialog(prompt, window, cx));
        }
        true
    }

    pub(super) fn save_ozma(&mut self, cx: &mut Context<Self>) -> oneshot::Receiver<bool> {
        let (tx, rx) = oneshot::channel();
        if let Some(view) = self.ozma.as_mut()
            && self.workspace_trust.is_trusted()
            && matches!(view.phase, Phase::Idle)
            && !view.uncertain
            && view.parent.is_none()
            && view.selection.is_none()
            && view.picker.is_none()
            && view.calendar.is_none()
            && !view.filters_active()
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
        if let Some(view) = self.ozma.as_mut()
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
            view.filters = None;
            view.reset_input();
            view.detail = None;
            if view.route.metadata_only() && view.idle() && view.leave_creation() {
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
