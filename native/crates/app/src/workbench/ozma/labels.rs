//! OzmaCRM state/entries.ts coalesces reads by picker source. Like VS Code's
//! async.ts::Throttler, keep one active task and sample the next demand on completion.
//! Demand belongs to a rendered scope, so hidden tabs never poll for work.
use super::{Layout, Model, Ticket, View, Workbench, model::references::Batch};
use gpui::{Context, Window};
use serde_json::{Value, json};

#[derive(Default)]
pub(super) enum Read {
    #[default]
    Idle,
    Active,
    Obsolete,
}

impl Read {
    pub fn hide(&mut self) {
        if matches!(self, Self::Active) {
            *self = Self::Obsolete;
        }
    }
}

struct Request {
    ticket: Ticket,
    scope: usize,
    token: Option<String>,
    generation: u64,
    batch: Batch,
}

impl View {
    fn reads_labels(&self) -> bool {
        self.idle() && self.visible() && self.reply.is_some() && !self.cache.stale && self.live.routing_key.is_some()
    }

    fn label_rows(&self, model: &Model, layout: Layout) -> Vec<usize> {
        if let Some(row) = self.detail_at(model.scope) {
            return vec![row];
        }
        let grid = self.grid_at(model.scope);
        match layout {
            Layout::Table => grid.rows.iter().skip(grid.list.logical_scroll_top().item_ix).take(64).copied().collect(),
            Layout::Form => (grid.forms.logical_scroll_top().item_ix..model.rows.len()).take(16).collect(),
            Layout::Board => grid.board_scroll.label_rows(model),
            Layout::Timeline => grid.timeline.label_rows(),
            _ => Vec::new(),
        }
    }

    fn apply_labels(&mut self, request: Request, data: &Value) {
        if !self.reads_labels()
            || self.ticket() != request.ticket
            || self.cache.generation != request.generation
            || data["generation"].as_u64().is_some_and(|g| g < request.generation)
        {
            return;
        }
        let scope = request.scope;
        let Some(model) = self.model_at_mut(scope).filter(|m| m.page_token == request.token) else {
            return;
        };
        let changes = request.batch.apply(model, data);
        if (!changes.cells.is_empty() || changes.board)
            && let Some((model, grid)) = self.grid_data(scope)
        {
            grid.labels_changed(model, changes);
            self.remeasure_ancestors(scope);
        }
    }
}

impl Workbench {
    pub(super) fn resume_labels(&self, view: &View, model: &Model, layout: Layout, window: &Window, cx: &mut Context<Self>) {
        if !model.labels_pending() || !matches!(view.live.labels, Read::Idle) || self.editor_groups.drawing_inactive || !view.reads_labels() {
            return;
        }
        let ticket = view.ticket();
        let scope = model.scope;
        // GPUI borrows virtual list state during measurement. Read offsets after
        // layout, and give visible children first refusal before scanning offscreen IDs.
        cx.defer_in(window, move |wb, window, cx| {
            let Some(view) = wb.ozma.get(ticket.tab).filter(|v| v.matches(&ticket) && matches!(v.live.labels, Read::Idle)) else {
                return;
            };
            let Some(model) = view.model_at(scope) else { return };
            let rows = view.label_rows(model, layout);
            if model.needs_labels(&rows) {
                wb.request_labels(ticket, scope, &rows, window, cx);
            } else {
                cx.defer_in(window, move |wb, window, cx| wb.request_labels(ticket, scope, &[], window, cx));
            }
        });
    }

    fn request_labels(&mut self, ticket: Ticket, scope: usize, rows: &[usize], window: &Window, cx: &mut Context<Self>) {
        let tab = ticket.tab;
        if !self.workspace_trust.is_trusted() || !self.ozma.selected(tab) || self.ozma.draining() || !window.is_visible() {
            return;
        }
        let Some(view) = self
            .ozma
            .get_mut(tab)
            .filter(|v| v.ticket() == ticket && v.reads_labels() && matches!(v.live.labels, Read::Idle))
        else {
            return;
        };
        let Some(model) = view.model_at_mut(scope) else { return };
        if model.delay_label_retry() {
            // Keep the transaction reply and live feed free during backoff. On
            // wake the normal rendering path rechecks the active view and scope.
            view.live.labels = Read::Active;
            let wait = cx.background_executor().timer(std::time::Duration::from_millis(350));
            cx.spawn(async move |wb, cx| {
                wait.await;
                let _ = wb.update(cx, |wb, cx| {
                    if let Some(view) = wb.ozma.get_mut(tab) {
                        view.live.labels = Read::Idle;
                        if wb.ozma.selected(tab) {
                            wb.notify_editor_view(cx);
                        }
                    }
                });
            })
            .detach();
            return;
        }
        let Some(batch) = model.next_labels(rows) else { return };
        let token = model.page_token.clone();
        let request = Request {
            ticket,
            scope,
            token,
            generation: view.cache.generation,
            batch,
        };
        let reply = self.host.call(
            "ExtHostCommands",
            "$executeContributedCommand",
            vec![json!("_isle.ozma.labels"), json!(view.live.routing_key), request.batch.lookup()],
        );
        view.live.labels = Read::Active;
        cx.spawn_in(window, async move |wb, cx| {
            let data = reply.await.ok().and_then(Result::ok).unwrap_or_default();
            let _ = wb.update_in(cx, |wb, window, cx| {
                let selected = wb.workspace_trust.is_trusted() && wb.ozma.selected(tab) && !wb.ozma.draining() && window.is_visible();
                let Some(view) = wb.ozma.get_mut(tab) else { return };
                let state = std::mem::take(&mut view.live.labels);
                if selected {
                    if matches!(state, Read::Active) {
                        view.apply_labels(request, &data);
                    }
                    wb.notify_editor_view(cx);
                }
            });
        })
        .detach();
    }
}
