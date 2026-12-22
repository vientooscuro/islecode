//! UserView.vue::redirectOnInsert and links.ts::linkHandler. A returned link is data,
//! never a click. Only a named UserView can be followed without a user gesture.
use super::{Action, AfterSave, Confirmation, Model, Outcome, Phase, Route, View, Workbench, model, navigation, widgets::enabled_link as enabled};
use super::pages::{PageMove, PageRequest, PendingRoute, Redirects};
use gpui::{Context, Window};
use serde_json::{Value, json};

const MAX_REDIRECTS: u8 = 3;

// A transaction can retire the child model before the action returns. The
// action schema is not necessarily the schema that owns the source view.
pub(super) struct Source {
    home: String,
    strings: Value,
    depth: u8,
    click: Option<usize>,
    can_run: bool,
}

impl Source {
    pub(super) fn at(view: &View, scope: usize) -> Self {
        Self {
            home: view.home_at(scope).to_owned(),
            depth: 0,
            click: None,
            can_run: view.parent.is_none() && view.can_edit_at(scope),
            strings: view.model_at(scope).map_or(Value::Null, |m| m.user_strings.clone()),
        }
    }

    pub(super) fn clicked(view: &View, scope: usize) -> Self {
        Self { click: Some(scope), ..Self::at(view, scope) }
    }

    pub(super) fn available(&self, view: &View) -> bool {
        self.click.is_none_or(|scope| view.scope_available(scope) && view.allows_actions_at(scope))
    }

    pub(super) fn label<'a>(&'a self, value: &'a Value) -> Option<&'a str> {
        model::user_label(&self.strings, value).filter(|s| !s.is_empty())
    }

    fn prompt(self, link: &Value, id: Option<i64>) -> Option<Prompt> {
        let mut link = navigation::with_id(link, id);
        if !navigation::valid_ref(&link["action"]) {
            return None;
        }
        if let Some(caption) = self.label(&link["caption"]) {
            link["caption"] = Value::from(caption);
        }
        if let Some(confirm) = link["confirm"].as_object_mut() {
            for (key, value) in confirm {
                if ["title", "message", "oktitle", "canceltitle"].iter().any(|name| key.eq_ignore_ascii_case(name))
                    && let Some(label) = self.label(value)
                {
                    *value = Value::from(label);
                }
            }
        }
        Some(Prompt { action: model::action(&link)?, confirm: link["confirm"].take(), source: self })
    }
}

pub(super) enum Origin {
    Click(usize),
    Result(Source),
}

pub(super) struct Prompt {
    source: Source,
    action: Action,
    confirm: Value,
}

pub(super) enum Step {
    Reply(Outcome),
    Request(Value),
    Navigate { route: Box<Route>, blank: bool, replace: bool },
    Confirm(Box<Prompt>),
    Choose(Box<navigation::Choice>),
}

// state/query.ts::attrObjectToQuery starts a fresh search and page. Never
// propagate a cursor or search from the object returned by an action.
fn query(link: &Value, home: &str, id: Option<i64>) -> Option<Route> {
    enabled(link).then(|| named_query(link, home, id))?
}

fn named_query(link: &Value, home: &str, id: Option<i64>) -> Option<Route> {
    if link.get("type").is_some_and(|t| t != "query") {
        return None;
    }
    let (reference, args, new, defaults) = if let Some(query) = link.get("query") {
        let args = &query["args"];
        if args["source"]["type"] != "named" {
            return None;
        }
        let values = args.get("args")?;
        (&args["source"]["ref"], Some(values), values.is_null(), query)
    } else {
        if link.get("new").is_some_and(|v| !v.is_boolean()) {
            return None;
        }
        let reference = if let Some(reference) = link.get("ref") {
            reference
        } else {
            // A status, toast or action can also have a "name" caption.
            if !link.as_object()?.keys().all(|key| matches!(key.as_str(),
                "schema" | "name" | "args" | "new" | "default_values" | "defaultValues" | "type" |
                "replace" | "target" | "page" | "search" | "visible" | "enabled" | "disabled" | "soft_disabled"))
            {
                return None;
            }
            link
        };
        (reference, link.get("args"), link["new"] == true, link)
    };
    let defaults = defaults.get("default_values").unwrap_or(&defaults["defaultValues"]);
    if !defaults.is_null() && !defaults.is_object() {
        return None;
    }
    let mut named = json!({"ref":reference});
    if new {
        named["new"] = true.into();
    } else if let Some(args) = args {
        named["args"] = args.clone();
    }
    let mut route = Route::named(&named, home, id, defaults)?;
    route.window = navigation::WindowTarget::from_link(link);
    Some(route)
}

// The name of a legacy button may be its caption. Never reinterpret a
// question or a popup as a bare query, including on an Open in New Tab click.
pub(super) fn interactive(link: &Value) -> bool {
    (link.get("question").is_some() || link.get("popup").is_some() || link.get("toast").is_some() || link["type"] == "toast")
        && ["query", "ref", "href", "action", "qrcode", "document_template"].iter().all(|key| link.get(*key).is_none())
}

enum Destination<'a> {
    Query(Route),
    Action,
    Toast(&'a str),
    Question,
    Popup,
}

impl Source {
    // links.ts::attrToLink. Validate the shape separately from interactivity so a
    // disabled option can still be shown without ever executing its continuation.
    fn destination<'a>(&'a self, link: &'a Value, id: Option<i64>, depth: u8) -> Option<Destination<'a>> {
        if depth > MAX_REDIRECTS || !link.is_object() {
            return None;
        }
        if let Some(route) = named_query(link, &self.home, id) {
            return Some(Destination::Query(route));
        }
        if ["ref", "query", "href", "qrcode", "document_template"].iter().any(|key| link.get(key).is_some()) {
            return None;
        }
        let allows = |kind: &str| link.get("type").is_none_or(|t| t == kind);
        if link.get("action").is_some() {
            return (self.can_run && allows("action") && navigation::valid_ref(&link["action"])
                && link.get("args").is_none_or(Value::is_object)).then_some(Destination::Action);
        }
        if link.get("qrcode").is_some() || link.get("document_template").is_some() {
            return None;
        }
        if allows("toast") && let Some(message) = self.label(if link["type"] == "toast" && link.get("toast").is_none() {
            &link["message"]
        } else {
            &link["toast"]
        }) {
            return Some(Destination::Toast(message));
        }
        if allows("question") && link["question"].is_object() && enabled(&link["question"])
            && ["yes", "no"].iter().any(|key| self.destination(&link[*key], None, depth + 1).is_some())
        {
            return Some(Destination::Question);
        }
        if allows("popup") && link["popup"].is_object() && enabled(&link["popup"]) && self.popup_text(&link["popup"]["title"]).is_some() {
            return Some(Destination::Popup);
        }
        None
    }

    pub(super) fn accepts(&self, link: &Value) -> bool {
        self.destination(link, None, self.depth).is_some()
    }
}

impl View {
    pub(super) fn action_request(&mut self, source: Source, action: Action) -> Value {
        self.phase = Phase::Running(source);
        json!({"type":"action","schema":action.schema,"name":action.name,"args":action.args})
    }

    fn clear_written_models(&mut self) {
        self.frames.clear();
        self.attempted = false;
        self.nested.clear_pages();
        self.model = None;
        self.detail = None;
    }

    pub(super) fn note(&mut self, message: &str) {
        if !self.status.is_empty() {
            self.status.push(' ');
        }
        self.status.push_str(message);
    }

    // UserView.vue::redirectOnInsert. Resolve the post-create query even when
    // Save and Run takes priority over loading it. It remains the retry route
    // if that action fails. Never put the unsaved form in history.
    fn after_create(&mut self, id: i64, queued: bool) -> Option<(Source, Value, i64)> {
        let custom = self.model.as_ref()
            .filter(|m| m.attrs["disabled"] != true && m.attrs["soft_disabled"] != true)
            .and_then(|m| m.attrs.get("post_create_link"));
        if let Some(route) = custom.filter(|link| link["target"] != "blank").and_then(|link| query(link, self.home_schema(), Some(id))) {
            if route.window == navigation::WindowTarget::Current {
                self.route = route;
            } else {
                // A modal returns to the committed record, never to the insert form.
                self.saved_record(id);
                self.result_route(route, true);
            }
            return None;
        }
        let follow = custom.filter(|_| !queued).map(|link| (Source::at(self, 0), link.clone(), id));
        self.saved_record(id);
        follow
    }

    // A cancelled confirmation must read the saved record, never reseed a draft.
    fn saved_record(&mut self, id: i64) {
        let target = self.route.target.as_ref().expect("creation route");
        let args = json!({"id":id});
        self.route = Route {
            target: Some(json!({"schema":target["schema"],"name":target["name"],"args":args})),
            args,
            ..Route::default()
        };
    }

    pub(super) fn outdated_save(&mut self, committed: bool, id: Option<i64>, cx: &mut Context<Workbench>) -> Step {
        let saved = if !committed {
            "A trigger cancelled an insert. Other changes may have been saved.".into()
        } else if let Some(id) = id {
            format!("Record #{id} was saved.")
        } else {
            "Changes were saved.".into()
        };
        if self.parent.is_some() {
            self.cancel_creation();
            self.status = format!("{saved} Account or schema changed. Check the field options before linking the record.");
        } else {
            if self.route.metadata_only() {
                if let Some(id) = id.filter(|_| committed) {
                    self.saved_record(id);
                } else {
                    self.leave_creation();
                }
            }
            self.clear_written_models();
            self.require_reload(0, format!("{saved} Account or schema changed. Reload to continue. No operation will be repeated."), cx);
        }
        Step::Reply(self.wait_for_request())
    }

    pub(super) fn after_save(&mut self, state: Confirmation, created: Option<i64>, action: Option<AfterSave>) -> Step {
        let committed = state == Confirmation::Committed;
        self.status = if committed {
            "Transaction committed.".into()
        } else {
            "A trigger cancelled an insert. Other changes may have been committed. Reloaded without running the action.".into()
        };
        let queued = action.filter(|_| committed).map(|action| self.run(action, true));
        let mut post_create = None;
        if !self.route.metadata_only() {
            self.remember_reload();
        } else if let Some(id) = created.filter(|_| committed) {
            post_create = self.after_create(id, queued.is_some());
        } else {
            self.leave_creation();
        }
        self.clear_written_models();
        if committed && queued.is_none() && self.close_saved_window() {
            return Step::Request(self.load());
        }
        if let Some(request) = queued {
            return Step::Request(request);
        }
        if let Some((source, link, id)) = post_create {
            return self.follow_result(source, &link, Some(id));
        }
        Step::Request(self.load())
    }

    pub(super) fn after_action(&mut self, mut source: Source, mut data: Value) -> Step {
        if let Some(labels) = data.get_mut("userStrings") {
            model::merge_user_strings(&mut source.strings, labels.take());
        }
        if self.model.is_some() {
            self.remember_reload();
        }
        self.clear_written_models();
        let action = &data["action"];
        let info = &action["finishInfo"];
        let result = &action["result"];
        if let Some(error) = data["error"].as_str() {
            self.note(&format!("Action failed: {error}"));
            return Step::Request(self.load());
        }
        if let Some(status) = info["status"].as_str() {
            let prefix = match status {
                "warning" => "Action warning",
                "error" => "Action failed",
                _ => "Action completed",
            };
            self.note(&source.label(&info["message"]).map_or_else(|| prefix.to_owned(), |msg| format!("{prefix}: {msg}")));
            if status == "error" {
                return Step::Request(self.load());
            }
        } else if let Some(message) = source.label(&info["message"]) {
            self.note(message);
        } else if result["type"] != "toast" && let Some(text) = result.as_str().or_else(|| source.label(&result["message"])) {
            self.note(text);
        } else if result.is_null() || result["type"] == "toast" || ["ref", "query", "name", "href", "action", "document_template", "qrcode", "toast", "question", "popup"]
            .iter().any(|key| result.get(*key).is_some())
        {
            // Keep link arguments out of the status, including rejected links.
            self.note("Action completed.");
        } else {
            self.note(&format!("Result: {result}"));
        }
        self.follow_result(source, result, None)
    }

    pub(super) fn follow_result(&mut self, mut source: Source, mut link: &Value, mut id: Option<i64>) -> Step {
        let click = source.click.is_some();
        while enabled(link) {
            let depth = source.depth;
            source.depth += 1;
            let Some(destination) = source.destination(link, id, depth) else { break };
            if click && depth == 0 {
                self.status.clear();
            }
            match destination {
                Destination::Query(mut route) => {
                    if click {
                        self.click_target(source.click.unwrap_or_default(), link, &mut route.window);
                        return Step::Navigate {
                            route: Box::new(route), blank: link["target"] == "blank",
                            replace: link["target"] == "root" && link["replace"] == true,
                        };
                    }
                    if link["target"] == "blank" {
                        return Step::Request(self.tab_request(&route, true));
                    }
                    // modal-auto inside a window honors replaceOnGoto (post-create)
                    // but ignores the root-only link.replace flag.
                    let replace = id.is_some() || route.window == navigation::WindowTarget::Current && link["replace"] == true;
                    self.result_route(route, replace);
                    break;
                }
                Destination::Action => {
                    if let Some(prompt) = source.prompt(link, id) {
                        return Step::Confirm(Box::new(prompt));
                    }
                    break;
                }
                Destination::Toast(message) => {
                    if let Some(title) = source.label(&link["title"]) {
                        self.note(&format!("{title}: {message}"));
                    } else {
                        self.note(message);
                    }
                    link = &link["next"];
                    id = None;
                }
                Destination::Question | Destination::Popup => {
                    let question = matches!(destination, Destination::Question);
                    return Step::Choose(Box::new(navigation::Choice::new(self, source, link, question)));
                }
            }
        }
        // A direct click still has its editable model and its waiting worker.
        if click { Step::Reply(Outcome::done()) } else { Step::Request(self.load()) }
    }

    // NestedUserView.vue forwards goto to the containing root. A child may
    // load independently while that root has unsaved edits.
    pub(super) fn redirect_target(&self, request: &PageRequest, model: &Model) -> Result<Route, &'static str> {
        if request.redirects.depth >= MAX_REDIRECTS {
            return Err("Too many UserView redirects.");
        }
        if self.dirty() || self.input.view.marked.is_some() {
            return Err("Save or discard changes before following the UserView link.");
        }
        let link = &model.attrs["type"]["link"];
        if model.attrs["disabled"] == true || model.attrs["soft_disabled"] == true || link["target"] == "blank"
            || request.scope != 0 && !self.placement_available(model)
        {
            return Err("Unsupported automatic UserView link.");
        }
        let mut route = query(link, request.home(self), None).ok_or("Unsupported automatic UserView link.")?;
        if let Some(previous) = request.redirects.pending.as_ref() {
            route.window.inherit(previous.route.window);
        }
        if request.scope != 0 && route.target == self.route.target {
            return Err("The link would reopen the parent UserView.");
        }
        Ok(route)
    }

    pub(super) fn redirect_page(&mut self, request: PageRequest, route: Route) {
        self.finish_page(request.scope, None);
        let args = route.args.clone();
        let query = route.query.clone();
        let redirects = Redirects {
            depth: request.redirects.depth + 1,
            pending: Some(Box::new(PendingRoute { origin: request.origin(), route })),
        };
        let op = self.start_read(0, query, PageMove::Reload, args, redirects);
        self.send(op);
    }
}

impl Workbench {
    // The worker is waiting for one answer. A nested dialog reuses its sender
    // until the user picks a destination or the original tab goes away.
    pub(super) fn ozma_result_step(&mut self, step: Step, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let view = self.ozma.as_mut().expect("active reply");
        match step {
            Step::Request(request) if view.reply.is_some() => {
                view.send(request);
                Outcome::done()
            }
            Step::Request(request) => Outcome::Ready(Ok(request)),
            Step::Reply(reply) => reply,
            Step::Navigate { route, blank, replace } => {
                // Normal navigation clears the old status. Carry the toast from
                // this interaction unless navigation reported a more urgent error.
                let note = std::mem::take(&mut view.status);
                self.ozma_open_route(*route, blank, replace, window, cx);
                if let Some(view) = self.ozma.as_mut().filter(|v| v.status.is_empty()) {
                    view.status = note;
                }
                Outcome::done()
            }
            Step::Choose(choice) => {
                if self.ozma.selected(choice.tab()) {
                    window.focus(&self.editor_focus, cx);
                }
                let view = self.ozma.as_mut().unwrap();
                view.phase = Phase::Choosing(choice);
                if view.reply.is_some() { Outcome::done() } else { view.wait_for_request() }
            }
            Step::Confirm(prompt) => {
                if let Some(scope) = prompt.source.click {
                    if view.scope_available(scope) && view.can_edit_at(scope) {
                        self.ozma_action_dialog(prompt.action, &prompt.confirm, Origin::Click(scope), window, cx);
                    }
                    return Outcome::done();
                }
                let ticket = view.button_ticket();
                if self.ozma_button_view(ticket).is_none() {
                    let request = self.ozma.as_mut().unwrap().load();
                    return self.ozma_result_step(Step::Request(request), window, cx);
                }
                let view = self.ozma.as_mut().unwrap();
                let pending = if view.reply.is_some() { Outcome::done() } else { view.wait_for_request() };
                self.ozma_action_dialog(prompt.action, &prompt.confirm, Origin::Result(prompt.source), window, cx);
                pending
            }
        }
    }
}
