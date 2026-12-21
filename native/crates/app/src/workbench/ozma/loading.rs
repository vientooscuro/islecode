//! Build the page (including Markdown, image headers and barcode matrices) off the UI thread.
//! A UserView owns a single reply channel. Keep the reply while a page is being prepared.
use super::{Layout, Model, Outcome, PageRequest, Phase, View, Workbench};
use gpui::Context;
use serde_json::Value;
use std::collections::VecDeque;

pub(super) struct Labels {
    model: Model,
    request: Box<PageRequest>,
    events: Option<super::special::Events>,
    restricted: bool,
    author: bool,
    markup: Vec<super::markup::Markup>,
    pending: VecDeque<super::model::references::Batch>,
}
enum Page {
    Main(Box<Labels>),
    Restart(Box<PageRequest>),
    Error(Box<PageRequest>, String),
    Selection(Result<Model, String>, bool),
}

impl Labels {
    fn prepared(mut self: Box<Self>) -> Page {
        if !self.author && self.markup.is_empty() && self.pending.is_empty() {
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

impl View {
    pub(super) fn prepare(&mut self, mut data: Value, cx: &mut Context<Workbench>) -> Outcome {
        let ticket = self.ticket();
        let mut phase = std::mem::replace(&mut self.phase, Phase::Preparing);
        let pending = self.wait_for_request();
        let home = match &phase {
            Phase::Loading(request) => self.home_at(request.scope).to_owned(),
            _ => String::new(),
        };
        let selection_args = self.selection.as_ref().map_or(Value::Null, |s| s.args().clone());
        let parse = cx.background_executor().spawn(async move {
            if let Phase::Labels(mut page) = phase {
                if page.author {
                    page.author = false;
                    page.model.username = data["username"].as_str().map(str::to_owned);
                } else if let Some(markup) = page.markup.pop() {
                    markup.apply(&mut page.model, &data);
                } else if let Some(batch) = page.pending.pop_front() {
                    batch.apply(&mut page.model, &data);
                }
                return page.prepared();
            }
            if let Phase::Loading(request) = &mut phase
                && data["error"].is_null()
                && !request.query.resolve(request.scope, &mut data)
            {
                let Phase::Loading(request) = phase else { unreachable!() };
                return Page::Restart(request);
            }
            let args = match &phase {
                Phase::Loading(pending) => &pending.args,
                _ => &selection_args,
            };
            let model = match data["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => Model::parse_with_args(&data["view"], args),
            };
            let more = data["more"] == true;
            match phase {
                Phase::Loading(request) => match model {
                    Ok(mut model) => {
                        model.scope = request.scope;
                        Box::new(Labels {
                            events: None,
                            author: super::special::needs_author(&model),
                            markup: super::markup::Markup::pending(&model),
                            pending: model.label_batches(&home).into(),
                            model,
                            request,
                            restricted: data["restricted"] == true,
                        })
                        .prepared()
                    }
                    Err(message) => Page::Error(request, message),
                },
                Phase::Selecting => Page::Selection(model, more),
                _ => unreachable!(),
            }
        });
        cx.spawn(async move |wb, cx| {
            let page = parse.await;
            let _ = wb.update(cx, |wb, cx| {
                let Some(view) = wb.ozma.as_mut().filter(|v| matches!(v.phase, Phase::Preparing) && v.ticket() == ticket) else {
                    return;
                };
                if !wb.workspace_trust.is_trusted() {
                    view.disconnect();
                } else {
                    view.accept_page(page, cx);
                }
                cx.notify();
            });
        })
        .detach();
        pending
    }

    fn accept_page(&mut self, page: Page, cx: &mut Context<Workbench>) {
        self.phase = Phase::Idle;
        let request = match &page {
            Page::Main(page) => Some(&page.request),
            Page::Restart(request) | Page::Error(request, _) => Some(request),
            Page::Selection(..) => None,
        };
        if request.is_some_and(|pending| self.obsolete_page(pending)) {
            return;
        }
        let page = match page {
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
                // An initial query has no previous server type, so this can run only once.
                let op = self.start_page(request.scope, super::PageQuery::first(request.scope));
                self.send(op);
                return;
            }
            Page::Error(request, error) => {
                self.finish_page(request.scope, true);
                if request.scope == 0 {
                    self.status.push_str(&format!(" Load failed: {error}"));
                } else {
                    self.accept_related(*request, Err(error), None, cx);
                }
                return;
            }
            Page::Main(page) => page,
        };
        if page.author {
            self.phase = Phase::Labels(page);
            self.send(serde_json::json!({"type":"author"}));
            return;
        }
        if let Some(request) = page.markup.last().map(|m| m.request()).or_else(|| page.pending.front().map(|b| b.request())) {
            self.phase = Phase::Labels(page);
            self.send(request);
            return;
        }
        self.finish_page(page.request.scope, false);
        if page.model.scope != 0 {
            self.accept_related(*page.request, Ok(page.model), page.events, cx);
            return;
        }
        self.revision += 1;
        let Labels { request, mut model, restricted, events, .. } = *page;
        let same_page = self.model.is_some() && self.route.query.same_page(&request.query);
        if same_page && !self.uncertain {
            self.remember_related();
        } else if self.model.is_some() {
            self.nested = Default::default();
        }
        self.frames.clear();
        self.nested.clear_pages();
        if self.model.is_none() || !self.route.query.same_source(&request.query) {
            self.layout = Layout::from_attrs(&model.attrs);
        }
        self.detail = None;
        self.calendar = None;
        self.uncertain = false;
        self.picker = None;
        self.grid.replace(self.model.as_ref(), &model, &request.query, same_page, events);
        self.route.query = request.query;
        if self.search.scope != 0 || self.input.input.value.trim() != self.grid.filter {
            self.search.scope = 0;
            self.reset_input();
        }
        if let Some((layout, id)) = self.return_to.take() {
            self.layout = layout;
            self.detail = id.and_then(|id| (0..model.rows.len()).position(|r| model.main_id(r) == Some(id)));
        }
        if self.route.create {
            match model.insert(&self.route.defaults, vec![]) {
                Ok(row) => {
                    self.detail = Some(row);
                    self.grid.refresh(&model);
                }
                Err(message) => self.status = message,
            }
        }
        self.model = Some(model);
        if restricted {
            self.status.push_str(" Some fields are read-only because permissions could not be loaded.");
        }
        self.load_visible(0);
    }
}
