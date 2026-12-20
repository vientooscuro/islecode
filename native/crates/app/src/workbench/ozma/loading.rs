//! Build the page (including Markdown, image headers and barcode matrices) off the UI thread.
//! A UserView owns a single reply channel. Keep the reply while a page is being prepared.
use super::{Layout, Model, Outcome, Phase, View, Workbench};
use gpui::Context;
use serde_json::Value;

pub(super) struct Labels {
    model: Model,
    offset: usize,
    more: bool,
    restricted: bool,
    author: bool,
    markup: Vec<super::markup::Markup>,
    pending: Vec<super::model::references::Batch>,
}
enum Page {
    Main(Box<Labels>),
    Error(usize, String),
    Selection(Result<Model, String>, bool),
}

impl View {
    pub(super) fn prepare(&mut self, data: Value, cx: &mut Context<Workbench>) -> Outcome {
        let ticket = self.ticket();
        let phase = std::mem::replace(&mut self.phase, Phase::Preparing);
        let pending = self.wait_for_request();
        let scope = match phase {
            Phase::Related(scope) => scope,
            _ => 0,
        };
        let home = self.home_at(scope).to_owned();
        let args = match phase {
            Phase::Selecting => self.selection.as_ref().map_or(Value::Null, |s| s.args().clone()),
            Phase::Loading(_) | Phase::Related(_) => self.args_at(scope).clone(),
            _ => Value::Null,
        };
        let parse = cx.background_executor().spawn(async move {
            if let Phase::Labels(mut page) = phase {
                if page.author {
                    page.author = false;
                    page.model.username = data["username"].as_str().map(str::to_owned);
                } else if let Some(markup) = page.markup.pop() {
                    markup.apply(&mut page.model, &data);
                } else if let Some(batch) = page.pending.pop() {
                    batch.apply(&mut page.model, &data);
                }
                return Page::Main(page);
            }
            let model = match data["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => Model::parse_with_args(&data["view"], &args),
            };
            let more = data["more"] == true;
            match phase {
                Phase::Loading(_) | Phase::Related(_) => match model {
                    Ok(mut model) => {
                        model.scope = scope;
                        Page::Main(Box::new(Labels {
                            author: super::special::needs_author(&model),
                            markup: super::markup::Markup::pending(&model),
                            pending: model.label_batches(&home),
                            model,
                            offset: if let Phase::Loading(offset) = phase { offset } else { 0 },
                            more,
                            restricted: data["restricted"] == true,
                        }))
                    }
                    Err(message) => Page::Error(scope, message),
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
            Page::Error(scope, error) if scope != 0 => {
                self.accept_related(scope, Err(error), false);
                return;
            }
            Page::Error(_, error) => {
                self.status.push_str(&format!(" Load failed: {error}"));
                return;
            }
            Page::Main(page) => page,
        };
        // A new ordered board can require a larger window to see both rank neighbours.
        if page.model.scope == 0
            && page.offset == 0
            && page.more
            && !self.route.large_board
            && Layout::from_attrs(&page.model.attrs) == Layout::Board
            && page.model.column_attrs.iter().any(|a| a["board_order"] == true)
        {
            self.route.large_board = true;
            let request = self.load(0);
            self.send(request);
            return;
        }
        if page.author {
            self.phase = Phase::Labels(page);
            self.send(serde_json::json!({"type":"author"}));
            return;
        }
        if let Some(request) = page.markup.last().map(|m| m.request()).or_else(|| page.pending.last().map(|b| b.request())) {
            self.phase = Phase::Labels(page);
            self.send(request);
            return;
        }
        if page.model.scope != 0 {
            self.accept_related(page.model.scope, Ok(page.model), page.more);
            return;
        }
        self.revision += 1;
        let Labels {
            offset,
            mut model,
            more,
            restricted,
            ..
        } = *page;
        self.layout = Layout::from_attrs(&model.attrs);
        self.detail = None;
        self.calendar = None;
        self.uncertain = false;
        self.picker = None;
        self.nested = Default::default();
        self.grid.reset(&model);
        self.reset_input();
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
        self.offset = offset;
        self.more = more;
        if restricted {
            self.status.push_str(" Some fields are read-only because permissions could not be loaded.");
        }
        self.load_visible(0);
    }
}
