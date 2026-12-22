//! Build the page (including Markdown, image headers and barcode matrices) off the UI thread.
//! A UserView owns a single reply channel. Keep the reply while a page is being prepared.
use super::{arguments::Arguments, failure::Cause, Layout, Model, Outcome, PageRequest, Phase, View, Workbench, pages::PageMove, realtime::{self, Patch}};
use gpui::Context;
use serde_json::Value;
// Board groups and applied arguments precede the first rows. No continuation
// borrows the transaction channel after these initial reads.
const STARTUP_BATCHES: usize = 2;

pub(super) struct Labels {
    model: Model,
    patch: Option<Patch>,
    request: Box<PageRequest>,
    events: Option<super::special::Events>,
    restricted: bool,
    author: bool,
    markup: Vec<super::markup::Markup>,
    pending: Option<super::model::references::Batch>,
    remaining: usize,
}
enum Page {
    Main(Box<Labels>),
    Unchanged(usize, String),
    Invalid(usize),
    Restart(Box<PageRequest>),
    Reload(Box<PageRequest>, String, Cause),
    Error(Box<PageRequest>, Failure),
    Selection(Result<Model, String>, bool),
}

struct Failure {
    message: String,
    // Known only when the first page of a root view was refused.
    arguments: Option<Box<Arguments>>,
    refused: Option<(String, String)>,
    cause: Cause,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self { message, arguments: None, refused: None, cause: Cause::Unknown }
    }
}

impl Failure {
    fn new(message: String, data: &Value, request: &PageRequest) -> Self {
        let parameters = &data["parameters"];
        if request.scope != 0 || request.redirects.pending.is_some() || !parameters.is_object() {
            return Self { cause: Cause::of(data), ..message.into() };
        }
        let refused = parameters["argument"].as_str().map(|name| (name.to_owned(), parameters["reason"].as_str().unwrap_or_default().to_owned()));
        Self { message, arguments: Arguments::unanswered(parameters, &request.args), refused, cause: Cause::of(data) }
    }
}

impl Labels {
    fn prepared(mut self: Box<Self>) -> Page {
        if !self.author && self.markup.is_empty() && self.pending.is_none() {
            match Layout::from_attrs(&self.model.attrs) {
                Layout::Board => {
                    let _ = super::board::Board::get(&self.model);
                }
                Layout::Timeline => self.events = super::special::Events::build(&self.model).ok(),
                _ => {}
            }
        }
        Page::Main(self)
    }
}

impl Phase {
    // Keep the placement known while ownership of the request is on the
    // parsing executor. Other reads (a picker or an iframe) stage no page.
    pub(super) fn page_scope(&self) -> Option<usize> {
        match self {
            Phase::Loading(request) => Some(request.placement_scope()),
            Phase::Labels(page) => Some(page.request.placement_scope()),
            Phase::Preparing(scope) => *scope,
            _ => None,
        }
    }
}

impl View {
    pub(super) fn prepare(&mut self, mut data: Value, window: &gpui::Window, cx: &mut Context<Workbench>) -> Outcome {
        let ticket = self.ticket();
        let scope = self.phase.page_scope();
        let phase = std::mem::replace(&mut self.phase, Phase::Preparing(scope));
        let pending = self.wait_for_request();
        let home = match &phase {
            Phase::Loading(request) => request.home(self).to_owned(),
            _ => String::new(),
        };
        let baseline = self.live.inflight.as_ref().filter(|r| !r.schema()).map(|r| {
            let query = self.query_at(r.scope);
            (r.token.clone(), query.loaded, query.page_size.max(query.loaded))
        });
        let allow_arguments = match &phase {
            Phase::Loading(request) => request.redirects.pending.as_ref()
                .map_or_else(|| self.allows_arguments(request.scope), |next| !next.route.metadata_only()),
            _ => false,
        };
        let selection_args = self.selection.as_ref().map_or(Value::Null, |s| s.args().clone());
        let realtime = baseline.is_some();
        // Phase also owns native dialog state. Only page inputs cross to the worker.
        let (mut loading, labels) = match phase {
            Phase::Loading(request) => (Some(request), None),
            Phase::Labels(page) => (None, Some(page)),
            Phase::Selecting => (None, None),
            _ => unreachable!(),
        };
        let parse = cx.background_executor().spawn(async move {
            if let Some(mut page) = labels {
                if page.author {
                    page.model.cache_bytes = page.model.cache_bytes.saturating_add(super::cache::response_bytes(&data));
                    page.author = false;
                    page.model.username = data["username"].as_str().map(str::to_owned);
                } else if let Some(markup) = page.markup.pop() {
                    markup.apply(&mut page.model, &data);
                } else if let Some(batch) = page.pending.take() {
                    batch.apply(&mut page.model, &data);
                    if page.remaining > 0 && data["options"].is_array() {
                        page.remaining -= 1;
                        page.pending = page.model.startup_labels();
                    }
                }
                return page.prepared();
            }
            let mut patch = None;
            if let Some(request) = &mut loading {
                if data["reload"] == true {
                    let Some(request) = loading else { unreachable!() };
                    return Page::Reload(request, data["error"].as_str().unwrap_or("Reload the view.").to_owned(), Cause::of(&data));
                }
                if data["error"].is_null() {
                    if request.movement.changes_arguments() && (data["unchanged"] == true || !data["rowPatch"].is_null()) {
                        let Some(request) = loading else { unreachable!() };
                        return Page::Error(request, "The server returned an update for a different query.".to_owned().into());
                    }
                    if data["unchanged"] == true {
                        if let Some((token, ..)) = &baseline
                            && data["base"].as_str() == Some(token.as_str())
                            && let Some(next) = realtime::token(&data["pageToken"]).filter(|next| next != token)
                            && data["view"].is_null() && data["rowPatch"].is_null() && data["restricted"] != true
                        {
                            return Page::Unchanged(request.scope, next);
                        }
                        return Page::Invalid(request.scope);
                    }
                    match request.resolve(&mut data) {
                        Ok(true) => {
                            if !data["rowPatch"].is_null() {
                                patch = baseline.and_then(|(token, loaded, max)| {
                                    let next = realtime::token(&data["pageToken"])?;
                                    if token == next {
                                        return None;
                                    }
                                    Patch::parse(data["rowPatch"].take(), &token, loaded, max, request.query.loaded)
                                });
                                let Some(delta) = &patch else {
                                    return Page::Invalid(request.scope);
                                };
                                request.query.loaded = delta.order.len();
                            }
                        }
                        Ok(false) => {
                            let Some(request) = loading else { unreachable!() };
                            return Page::Restart(request);
                        }
                        Err(message) => {
                            let Some(request) = loading else { unreachable!() };
                            return Page::Reload(request, message.into(), Cause::Unknown);
                        }
                    }
                }
            }
            let args = match &loading {
                Some(pending) => &pending.args,
                _ => &selection_args,
            };
            let model = match data["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => Model::parse_page(&data["view"], args, loading.as_ref().filter(|r| allow_arguments && r.scope == 0).map(|r| r.query.filters.as_slice())),
            };
            let more = data["more"] == true;
            match loading {
                Some(request) => match model {
                    Ok(mut model) => {
                        model.scope = request.scope;
                        if !allow_arguments {
                            model.arguments = None;
                        }
                        model.page_token = realtime::token(&data["pageToken"]);
                        model.measure_page(&mut data);
                        // Deltas retain the applied query and its labels in Model::merge_metadata.
                        let full = patch.is_none() && request.movement != PageMove::Append;
                        model.index_labels(&home, full);
                        let pending = if full && !realtime { model.startup_labels() } else { None };
                        Box::new(Labels {
                            patch,
                            events: None,
                            author: super::special::needs_author(&model),
                            markup: super::markup::Markup::pending(&mut model),
                            pending,
                            remaining: STARTUP_BATCHES - 1,
                            model,
                            request,
                            restricted: data["restricted"] == true,
                        })
                        .prepared()
                    }
                    Err(_) if patch.is_some() => Page::Invalid(request.scope),
                    Err(message) if data["error"].is_null() && matches!(request.movement, PageMove::Append | PageMove::Prefix) => Page::Reload(request, message, Cause::Unknown),
                    Err(message) => {
                        let failure = Failure::new(message, &data, &request);
                        Page::Error(request, failure)
                    }
                },
                None => Page::Selection(model, more),
            }
        });
        cx.spawn_in(window, async move |wb, cx| {
            let page = parse.await;
            // A prepared page can start a draft when the route creates a record.
            while let Ok(Some(wait)) = wb.read_with(cx, |wb, _| wb.ozma.wait_for_drain()) {
                let _ = wait.await;
            }
            let _ = wb.update_in(cx, |wb, window, cx| {
                let unchanged = matches!(page, Page::Unchanged(..));
                let updating = wb.ozma.get(ticket.tab).is_some_and(|v| v.live.inflight.is_some());
                let visible = updating && wb.refresh_visible(ticket.tab, window, cx);
                let mut reveal = None;
                let highlight = updating && !unchanged && !wb.is_motion_reduced();
                let Some(view) = wb.ozma.get_mut(ticket.tab).filter(|v| matches!(v.phase, Phase::Preparing(_)) && v.ticket() == ticket) else {
                    return;
                };
                if !wb.workspace_trust.is_trusted() {
                    view.disconnect();
                } else {
                    let windows = view.modals.len();
                    if view.live.inflight.is_some() && !matches!(page, Page::Reload(..)) && (!visible || !view.current_refresh(window)) {
                        // Keep the last accepted model and cursor. Focus or a schema
                        // notification may have changed during parsing or label reads.
                        view.phase = Phase::Idle;
                        view.live.inflight = None;
                        view.range = None;
                        if visible {
                            view.resume_after_refresh(cx);
                        }
                    } else {
                        if updating && view.focused_table_range(window).is_none() {
                            view.range = None;
                        }
                        view.accept_page(page, highlight, cx);
                        view.resume_arguments(cx);
                        reveal = view.filters.as_mut().and_then(|editor| editor.reveal.take());
                    }
                    view.sync_live(&wb.host);
                    if view.modals.len() > windows {
                        // A panel's Load button disappears as its query starts.
                        // Restore keyboard navigation only within the selected editor.
                        let focus = window.focused(cx).is_none() || view.focus.contains_focused(window, cx) || view.input.focus.is_focused(window);
                        if focus && wb.ozma.selected(ticket.tab) {
                            window.focus(&wb.editor_focus, cx);
                        }
                        wb.trim_ozma_cache();
                    }
                    wb.schedule_refresh(ticket.tab, window, cx);
                    if let Some(index) = reveal {
                        wb.ozma_reveal_argument(ticket.tab, index, window, cx);
                    }
                }
                if unchanged { wb.notify_editor_view(cx); } else { cx.notify(); }
            });
        })
        .detach();
        pending
    }

    fn page_error(&mut self, request: PageRequest, failure: Failure, cx: &mut Context<Workbench>) {
        let Failure { message: error, arguments, refused, cause } = failure;
        if self.live.inflight.is_some() {
            self.live.failed();
            return;
        }
        let request = request.origin();
        if request.movement.changes_arguments() {
            self.argument_failure(&request, error);
            return;
        }
        self.cache.stale |= self.model.is_some();
        self.finish_page(request.scope, Some(request.movement));
        if request.scope == 0 {
            self.remember_page_retry(request);
            if self.model.is_some() {
                self.status.push_str(&format!(" Load failed: {error}"));
            } else {
                self.failure = cause;
                // Nothing but this text says why the tab is empty.
                self.status = [self.status.trim(), &error].join(" ").trim_start().to_owned();
                self.ask_arguments(arguments, refused.as_ref().map(|(name, reason)| (name.as_str(), reason.as_str())), cx);
            }
        } else {
            self.accept_related(request, Err(error), None, cx);
        }
    }

    // The values that open a closed view are its first ones: Back has no page behind them.
    fn accept_opening(&mut self, args: Value, movement: PageMove) {
        if self.model.is_some() {
            return self.accept_arguments(args, movement);
        }
        if let Some(target) = &mut self.route.target {
            target["args"] = args.clone();
        }
        self.route.args = args;
    }

    fn accept_page(&mut self, page: Page, highlight: bool, cx: &mut Context<Workbench>) {
        self.phase = Phase::Idle;
        let request = match &page {
            Page::Main(page) => Some(&page.request),
            Page::Restart(request) | Page::Error(request, _) => Some(request),
            // Revocation supersedes even a search queued while this request was in flight.
            Page::Reload(..) | Page::Selection(..) | Page::Unchanged(..) | Page::Invalid(..) => None,
        };
        if request.is_some_and(|pending| self.obsolete_page(pending)) {
            self.live.inflight = None;
            return;
        }
        // UserView.vue::userViewType falls back to a regular table when
        // the type attribute has no link, including an explicit null.
        let redirect = matches!(&page, Page::Main(page) if self.live.inflight.is_none()
            && !matches!(page.request.movement, PageMove::Append | PageMove::Prefix)
            && page.model.attrs["type"].get("link").is_some_and(|link| link.is_string() || link.as_object().is_some_and(|o| !o.is_empty())));
        if request.is_some_and(|r| (redirect || r.redirects.pending.is_some()) && self.superseded_filter_redirect(r)) {
            return;
        }
        let mut page = match page {
            Page::Unchanged(scope, token) => {
                self.live.inflight = None;
                self.copied_refs = None;
                if let Some(model) = self.model_at_mut(scope) {
                    model.page_token = Some(token);
                }
                return;
            }
            Page::Invalid(scope) => {
                if self.live.inflight.is_some() {
                    self.retry_full_read(scope);
                } else {
                    self.finish_page(scope, Some(PageMove::Reload));
                    self.status = "Invalid UserView update.".into();
                }
                return;
            }
            Page::Selection(model, more) => {
                if self.selection.as_ref().is_some_and(|s| s.creating()) {
                    if let Err(error) = self.start_creation(model, cx)
                        && let Some(s) = &mut self.selection
                    {
                        s.creation_error(error);
                    }
                } else if let Some(s) = &mut self.selection {
                    s.accept(model, more, &self.input.input.value);
                }
                return;
            }
            Page::Restart(request) => {
                if let Some(refresh) = &mut self.live.inflight {
                    refresh.restart = true;
                }
                // An initial query has no previous server type, so this can run only once.
                let mut query = super::PageQuery::first(request.scope);
                if request.scope != 0 && request.movement.changes_arguments() {
                    query.search = request.query.search;
                }
                query.filters = request.query.filters;
                let op = self.start_read(request.scope, query, request.movement, request.args, request.redirects);
                self.send(op);
                return;
            }
            Page::Reload(request, message, cause) => {
                self.cache.clear();
                self.live.inflight = None;
                self.parameters = None;
                self.failure = cause;
                self.require_reload(request.scope, message, cx);
                return;
            }
            Page::Error(request, failure) => return self.page_error(*request, failure, cx),
            Page::Main(mut page) => {
                if redirect {
                    match self.redirect_target(&page.request, &page.model) {
                        Ok(route) => self.redirect_page(*page.request, route),
                        Err(message) => self.page_error(*page.request, message.to_owned().into(), cx),
                    }
                    return;
                }
                // Appends and sparse patches join the existing model and keep
                // its resolved references, including errors awaiting Retry.
                if (page.request.movement == PageMove::Append || page.patch.is_some())
                    && let Some(model) = self.model_at(page.request.scope)
                {
                    page.author &= model.username.is_none();
                    page.markup.retain(|item| !item.resolved(model));
                    if page.markup.is_empty() { page.model.reuse_labels(model); }
                }
                page
            }
        };
        if page.author {
            self.phase = Phase::Labels(page);
            self.send(serde_json::json!({"type":"author"}));
            return;
        }
        if let Some(request) = page.markup.last().map(|m| m.request()).or_else(|| page.pending.as_ref().map(|b| b.request())) {
            self.phase = Phase::Labels(page);
            self.send(request);
            return;
        }
        if let Some(pending) = page.request.redirects.pending.take() {
            let mut original = pending.origin;
            if original.scope == 0 && original.movement.filters() {
                self.accept_opening(original.args.take(), original.movement);
            }
            if let Err(error) = self.redirected_route(pending.route, original.scope, cx) {
                self.page_error(original, error.to_owned().into(), cx);
                return;
            }
        }
        self.inspector = None;
        self.copied_refs = None;
        self.finish_page(page.request.scope, None);
        let refresh = self.live.inflight.take();
        let schema = refresh.as_ref().is_some_and(|r| r.schema());
        if refresh.is_some() && !schema && self.query_at(page.request.scope).same_page(&page.request.query) && !self.route.metadata_only()
            && self.target_at(page.request.scope).is_none_or(|t| t["new"] != true)
        {
            if page.restricted {
                self.range = None;
            }
            self.accept_live(*page.request, page.model, page.patch, page.events, highlight, cx);
            return;
        }
        self.range = None;
        if page.patch.is_some() {
            self.retry_full_read(page.request.scope);
            return;
        }
        if matches!(page.request.movement, PageMove::Append | PageMove::Prefix) {
            self.accept_more(*page.request, page.model, cx);
            return;
        }
        // Never install a response under another query's token or placement.
        if page.request.movement.changes_arguments() {
            self.accept_filter_editor(&page.model, page.request.movement);
        } else if self.filters.as_ref().is_some_and(|f| f.scope == page.request.scope || page.request.scope == 0) {
            self.drop_filters();
        }
        if page.model.scope != 0 {
            self.accept_related(*page.request, Ok(page.model), page.events, cx);
            return;
        }
        self.revision += 1;
        self.parameters = None;
        self.failure = Cause::Unknown;
        self.cache.stale = false;
        let Labels { request, mut model, restricted, events, .. } = *page;
        let changed = request.movement.changes_arguments();
        if let Some((old, new)) = self.model.as_ref().and_then(|m| m.arguments.as_deref()).zip(model.arguments.as_deref_mut()) {
            new.adopt_names(old);
        }
        if changed {
            self.accept_opening(request.args, request.movement);
        }
        let compatible = !changed && !schema && self.route.query.same_page(&request.query);
        let same_page = self.model.is_some() && compatible;
        let returning = self.return_to.take().filter(|_| compatible).or_else(|| {
            if same_page && self.detail.is_some() && !self.uncertain {
                Some((self.layout, self.model.as_ref().map(|m| self.grid.remember(m, self.detail))))
            } else {
                None
            }
        });
        if same_page && !self.uncertain {
            self.remember_related();
        } else if self.model.is_some() || !compatible {
            self.nested = Default::default();
        }
        self.frames.clear();
        self.nested.clear_pages();
        self.nested.remap_saved(0, &model);
        if schema || changed || self.model.is_none() || !self.route.query.same_source(&request.query) {
            self.layout = Layout::from_attrs(&model.attrs);
        }
        self.detail = None;
        self.calendar = None;
        self.uncertain = false;
        self.hidden_until_reload = false;
        self.picker = None;
        if let Some((layout, Some(saved))) = returning {
            self.layout = layout;
            self.detail = self.grid.restore(&model, &request.query, events, *saved);
        } else {
            self.grid.replace(self.model.as_ref(), &model, &request.query, same_page, events);
        }
        self.route.query = request.query;
        if self.text_edit.is_some() || self.search.scope != 0 || self.input.input.value.trim() != self.grid.filter {
            self.search.scope = 0;
            if self.argument_input().is_none() {
                self.reset_input();
            }
        }
        if std::mem::take(&mut self.route.seed_draft) {
            match model.insert(&self.route.defaults, vec![]) {
                Ok(row) => {
                    self.detail = Some(row);
                    self.grid.refresh(&model);
                }
                Err(message) => self.status = message,
            }
        }
        self.model = Some(model);
        if self.detail_window() {
            // The rows behind the record may have changed with it.
            self.cache.set_backdrop(None);
            self.picture_page();
        }
        self.sync_argument_reset();
        self.watch_scroll(0, cx);
        if restricted {
            self.status.push_str(" Some fields are read-only because permissions could not be loaded.");
        }
        self.load_visible(0);
        self.inherit_redirects(request.redirects.depth);
    }
}
