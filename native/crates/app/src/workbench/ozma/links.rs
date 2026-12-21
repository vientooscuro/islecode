//! UserView.vue::redirectOnInsert and links.ts::linkHandler. A returned link is data,
//! never a click. Only a named UserView can be followed without a user gesture.
use super::{Action, AfterSave, Confirmation, Model, Outcome, Phase, Route, View, Workbench, model, navigation, widgets};
use super::pages::{PageMove, PageRequest, PendingRoute, Redirects};
use gpui::{Context, Window};
use serde_json::{Value, json};

const MAX_REDIRECTS: u8 = 3;

// A transaction can retire the child model before the action returns. The
// action schema is not necessarily the schema that owns the source view.
pub(super) struct Source {
    home: String,
    strings: Value,
}

impl Source {
    pub(super) fn at(view: &View, scope: usize) -> Self {
        Self {
            home: view.home_at(scope).to_owned(),
            strings: view.model_at(scope).map_or(Value::Null, |m| m.user_strings.clone()),
        }
    }

    fn label<'a>(&'a self, value: &'a Value) -> Option<&'a str> {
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
    Confirm(Box<Prompt>),
}

impl Step {
    fn request(request: Value) -> Self {
        Self::Reply(Outcome::Ready(Ok(request)))
    }
}

// state/query.ts::attrObjectToQuery starts a fresh search and page. Never
// propagate a cursor or search from the object returned by an action.
fn query(link: &Value, home: &str, id: Option<i64>) -> Option<Route> {
    if !widgets::enabled_link(link) || link.get("type").is_some_and(|t| t != "query") {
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
                "replace" | "target" | "page" | "search" | "visible" | "disabled" | "soft_disabled"))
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
    Route::named(&named, home, id, defaults)
}

impl View {
    pub(super) fn action_request(&mut self, source: Source, action: Action) -> Value {
        self.phase = Phase::Running(source);
        json!({"type":"action","schema":action.schema,"name":action.name,"args":action.args})
    }

    fn clear_written_models(&mut self) {
        self.frames.clear();
        self.nested.clear_pages();
        self.model = None;
        self.detail = None;
    }

    fn note(&mut self, message: &str) {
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
            self.route = route;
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
        if let Some(request) = queued {
            return Step::request(request);
        }
        if let Some((source, link, id)) = post_create {
            return self.follow_result(source, &link, Some(id));
        }
        Step::request(self.load())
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
            return Step::request(self.load());
        }
        if let Some(status) = info["status"].as_str() {
            let prefix = match status {
                "warning" => "Action warning",
                "error" => "Action failed",
                _ => "Action completed",
            };
            self.note(&source.label(&info["message"]).map_or_else(|| prefix.to_owned(), |msg| format!("{prefix}: {msg}")));
            if status == "error" {
                return Step::request(self.load());
            }
        } else if let Some(message) = source.label(&info["message"]) {
            self.note(message);
        } else if let Some(text) = result.as_str().or_else(|| source.label(&result["message"])) {
            self.note(text);
        } else if result.is_null() || ["ref", "query", "name", "href", "action", "document_template", "qrcode", "toast", "question", "popup"]
            .iter().any(|key| result.get(*key).is_some())
        {
            // Keep link arguments out of the status, including rejected links.
            self.note("Action completed.");
        } else {
            self.note(&format!("Result: {result}"));
        }
        self.follow_result(source, result, None)
    }

    fn follow_result(&mut self, source: Source, mut link: &Value, mut id: Option<i64>) -> Step {
        for _ in 0..=MAX_REDIRECTS {
            if !link.is_object() || !widgets::enabled_link(link) {
                break;
            }
            if let Some(route) = query(link, &source.home, id) {
                if link["target"] == "blank" {
                    return Step::request(self.tab_request(&route, true));
                }
                let replace = id.is_some() || link["target"] != "top" && link["replace"] == true;
                self.result_route(route, replace);
                break;
            }
            if link.get("href").is_some() || link.get("document_template").is_some() || link.get("query").is_some()
                || link.get("ref").is_some() || link.get("type").is_some_and(|v| v != "action" && v != "toast")
            {
                break;
            }
            if link["action"].is_object() {
                if let Some(prompt) = source.prompt(link, id) {
                    return Step::Confirm(Box::new(prompt));
                }
                break;
            }
            let Some(message) = source.label(&link["toast"]) else { break };
            if let Some(title) = source.label(&link["title"]) {
                self.note(&format!("{title}: {message}"));
            } else {
                self.note(message);
            }
            link = &link["next"];
            id = None;
        }
        Step::request(self.load())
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
        let route = query(link, request.home(self), None).ok_or("Unsupported automatic UserView link.")?;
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
    pub(super) fn ozma_result_dialog(&mut self, prompt: Prompt, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let ticket = self.ozma.as_ref().expect("active reply").button_ticket();
        if self.ozma_button_view(ticket).is_none() {
            return Outcome::Ready(Ok(self.ozma.as_mut().unwrap().load()));
        }
        let pending = self.ozma.as_mut().unwrap().wait_for_request();
        self.ozma_action_dialog(prompt.action, &prompt.confirm, Origin::Result(prompt.source), window, cx);
        pending
    }
}
