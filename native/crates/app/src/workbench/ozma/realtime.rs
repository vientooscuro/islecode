//! The worker owns the authenticated feed. Native notifications only identify an
//! already accepted page. A refresh uses exactly the same reply as a manual read.
use super::{Model, PageQuery, TabId, View, Workbench};
use crate::host_sync::HostSync;
use gpui::{Context, Window};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, BTreeSet}, time::Duration};

pub(super) fn token(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    (value.len() == 36 && value.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
    })).then(|| value.to_owned())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change {
    Patch,
    Reload,
    Schema,
}

pub(super) struct Refresh {
    pub scope: usize,
    pub token: String,
    change: Change,
    pub restart: bool,
}

impl Refresh {
    pub(super) fn schema(&self) -> bool {
        self.change == Change::Schema || self.restart
    }
}

#[derive(Default)]
pub(super) struct Live {
    pub labels: super::labels::Read,
    pub routing_key: Option<String>,
    watched: Vec<String>,
    retained: Vec<String>,
    paused: BTreeSet<String>,
    wake: Option<(gpui::Subscription, gpui::Subscription)>,
    pending: BTreeMap<String, Change>,
    pub inflight: Option<Refresh>,
    scheduled: Option<(Duration, gpui::Task<()>)>,
    failures: u8,
    reread: Option<String>,
    online: Option<bool>,
}

impl Live {
    pub(super) fn cacheable(&self) -> bool {
        self.online != Some(false) && self.inflight.is_none() && self.pending.is_empty()
    }

    pub(super) fn status(&self) -> Option<&'static str> {
        if self.watched.is_empty() {
            return None;
        }
        Some(if self.online == Some(false) {
            "Reconnecting…"
        } else if self.failures > 0 {
            "Retrying…"
        } else if !self.pending.is_empty() {
            "Update Pending"
        } else if self.paused.len() == self.watched.len() {
            "Paused"
        } else if self.online == Some(true) {
            "Live"
        } else {
            "Connecting…"
        })
    }

    pub(super) fn failed(&mut self) {
        self.inflight = None;
        self.failures = self.failures.saturating_add(1);
    }

    fn waiting(&self) -> bool {
        !self.pending.is_empty() && self.inflight.is_none() && self.scheduled.is_none()
    }

    fn receive(&mut self, event: &Value) -> bool {
        if self.routing_key.is_none() || self.watched.is_empty() {
            return false;
        }
        let mut changed = false;
        if let Some(online) = event["online"].as_bool() {
            changed = self.online != Some(online);
            self.online = Some(online);
        }
        for page in event["pages"].as_array().into_iter().flatten().take(4096) {
            let Some(token) = token(&page["token"]).filter(|t| self.watched.contains(t)) else { continue };
            let change = match page["kind"].as_str() {
                Some("schema") => Change::Schema,
                Some("patch") if !self.paused.contains(&token) => Change::Patch,
                Some("reload") if !self.paused.contains(&token) => Change::Reload,
                _ => continue,
            };
            if self.pending.get(&token).is_none_or(|&old| old != change && change == Change::Schema) {
                self.pending.insert(token, change);
                changed = true;
            }
        }
        changed
    }
}

impl View {
    pub(super) fn sync_evictions(&mut self, host: &HostSync) {
        // An empty watch would also drop the staged reply of a page load.
        // Those reads sync on completion, all other phases can release now.
        if self.phase.page_scope().is_none() {
            self.sync_live(host);
        }
    }

    pub(super) fn sync_live(&mut self, host: &HostSync) {
        let Some(key) = self.live.routing_key.as_deref() else { return };
        // A linked creation form temporarily owns the reply and its parent's watches.
        let tokens: Vec<_> = std::iter::successors(Some(&*self), |v| v.parent.as_deref())
            .filter(|v| v.visible()).flat_map(|v| v.models()).filter_map(|m| m.page_token.clone()).collect();
        // Keep the worker subscribed to history, but never schedule a read of a
        // cached token as though it still owned the current placement.
        let retained = self.cache.watch_tokens(tokens.len());
        if tokens.is_empty() && retained.is_empty() && self.phase.page_scope().is_some() && !self.cache.discard_reply {
            // A load can immediately request labels or the next placement. Wait
            // for acceptance before removing its staged tokens with watch([]).
            return;
        }
        if tokens == self.live.watched && retained == self.live.retained {
            return;
        }
        self.live.paused = std::iter::successors(Some(&*self), |v| v.parent.as_deref()).flat_map(|v| v.models())
            .filter(|m| m.attrs["realtime"] == false).filter_map(|m| m.page_token.clone()).collect();
        self.live.pending.retain(|token, _| tokens.contains(token));
        if self.live.reread.as_ref().is_some_and(|token| !tokens.contains(token)) {
            self.live.reread = None;
        }
        if self.live.pending.is_empty() {
            self.live.failures = 0;
            self.live.scheduled = None;
            self.live.wake = None;
        }
        if tokens.is_empty() {
            self.live.online = None;
        }
        let watch = tokens.iter().chain(&retained).collect::<Vec<_>>();
        drop(host.call("ExtHostCommands", "$executeContributedCommand", vec![json!("_isle.ozma.watch"), json!(key), json!(watch)]));
        self.live.watched = tokens;
        self.live.retained = retained;
    }

    pub(super) fn schema_pending(&self, scope: usize) -> bool {
        !self.live.pending.is_empty() && self.placement_chain(scope)
            .filter_map(|model| model.page_token.as_ref()).any(|token| self.live.pending.get(token) == Some(&Change::Schema))
    }

    fn protected(&self, window: &Window) -> bool {
        self.uncertain || self.hidden_until_reload || self.selection.is_some() || self.picker.is_some() || self.calendar.is_some()
            || self.text_edit.is_some() || self.input.view.marked.is_some() || self.input.focus.is_focused(window)
            || self.search.running.is_some() || self.frames.has_open() || self.dirty()
            || self.models().any(|model| {
                let grid = self.grid_at(model.scope);
                (model.scope == self.search.scope && grid.pending_search) || grid.sizes_open || grid.columns.open || grid.columns.layouts
            })
    }

    fn can_start_refresh(&self, window: &Window, cx: &gpui::App) -> bool {
        // Starting a read changes the ticket used by a resize. GPUI redraws on
        // mouse-up, which resumes queued updates. Schema invalidation takes priority.
        self.idle() && self.reply.is_some() && !self.protected(window)
            && (!cx.has_active_drag() || self.live.pending.values().any(|change| *change == Change::Schema)
                || !self.models().any(|m| self.grid_at(m.scope).resizing()))
    }

    pub(super) fn current_refresh(&self, window: &Window) -> bool {
        self.live.inflight.as_ref().is_some_and(|r| {
            self.model_at(r.scope).and_then(|model| model.page_token.as_ref()) == Some(&r.token)
                && self.live.pending.get(&r.token) == Some(&r.change) && !self.protected(window)
        })
    }

    // Prefer a schema change, then the parent. A parent may remove or rebind
    // a child, in which case its obsolete token must never be read.
    fn next_refresh(&self) -> Option<(usize, Change, &String)> {
        self.models().filter_map(|model| {
            let token = model.page_token.as_ref()?;
            Some((model.scope, *self.live.pending.get(token)?, token))
        }).min_by_key(|&(scope, change, _)| (change != Change::Schema, scope))
    }

    fn begin_refresh(&mut self) {
        let Some((scope, change, token)) = self.next_refresh() else { return };
        let refresh = Refresh { scope, change, token: token.clone(), restart: false };
        let query = if refresh.schema() { PageQuery::first(scope) } else { self.query_at(scope).clone() };
        self.live.inflight = Some(refresh);
        let mut op = self.start_page(scope, query);
        let active = self.live.inflight.as_ref().unwrap();
        if active.schema() || self.live.reread.as_ref() != Some(&active.token) {
            op["realtime"] = json!(active.token);
        }
        self.send(op);
    }

    pub(super) fn retry_full_read(&mut self, scope: usize) {
        self.live.reread = self.model_at(scope).and_then(|m| m.page_token.clone());
        self.live.failed();
    }

    pub(super) fn highlight(&mut self, scope: usize, cells: BTreeSet<(usize, usize)>, cx: &mut Context<Workbench>) {
        let Some((model, grid)) = self.grid_data(scope) else { return };
        grid.changed = cells;
        if grid.changed.is_empty() {
            return;
        }
        let token = model.page_token.clone();
        grid.changed_token.clone_from(&token);
        let tab = self.tab;
        let delay = cx.background_executor().timer(Duration::from_millis(1200));
        cx.spawn(async move |wb, cx| {
            delay.await;
            let _ = wb.update(cx, |wb, cx| {
                if let Some(view) = wb.ozma.get_mut(tab)
                    && let Some((_, grid)) = view.grid_data(scope)
                    && grid.changed_token == token && !grid.changed.is_empty()
                {
                    grid.changed_token = None;
                    grid.changed.clear();
                    wb.notify_editor_view(cx);
                }
            });
        }).detach();
    }
}

impl Workbench {
    pub(super) fn refresh_visible(&self, tab: TabId, window: &Window, cx: &Context<Self>) -> bool {
        window.is_window_active() && window.is_visible() && Self::owns_window_focus(window, cx)
            && self.ozma.selected(tab) && !self.ozma.draining() && self.workspace_trust.is_trusted()
            && self.group_window(self.editors.id).is_none_or(|owner| owner == window.window_handle())
            && self.dialogs.is_empty() && self.quick_inputs.current().is_none() && self.context_menu.is_none() && !self.modal_group_open()
    }

    pub(super) fn ozma_realtime_event(&mut self, tab: TabId, event: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.get_mut(tab) else { return };
        view.cache.live_event(event);
        view.sync_evictions(&self.host);
        if view.live.receive(event) {
            view.discard_range_on_schema_change();
            if !view.live.pending.is_empty() && view.live.wake.is_none() {
                view.live.wake = Some((
                    cx.observe_window_activation(window, move |wb, w, cx| wb.schedule_refresh(tab, w, cx)),
                    cx.observe_window_visibility(window, move |wb, _, w, cx| wb.schedule_refresh(tab, w, cx)),
                ));
            }
            self.schedule_refresh(tab, window, cx);
            if self.ozma.selected(tab) {
                self.notify_editor_view(cx);
            }
        }
    }

    // Resume on reveal, focus changes or draft completion. No polling hidden tabs.
    pub(super) fn resume_live(&self, view: &View, window: &Window, cx: &mut Context<Self>) {
        if view.live.waiting() && self.ozma.selected(view.tab) && view.can_start_refresh(window, cx) {
            let tab = view.tab;
            cx.defer_in(window, move |wb, window, cx| wb.schedule_refresh(tab, window, cx));
        }
    }

    pub(super) fn schedule_refresh(&mut self, tab: TabId, window: &Window, cx: &mut Context<Self>) {
        if !self.refresh_visible(tab, window, cx) {
            return;
        }
        let Some(view) = self.ozma.get_mut(tab).filter(|v| v.live.inflight.is_none() && !v.live.pending.is_empty()
            && v.can_start_refresh(window, cx)) else { return };
        let Some((_, change, _)) = view.next_refresh() else { return };
        let interval = Duration::from_millis(match (view.live.failures, change) {
            (0, Change::Patch) => 16,
            (0, _) => 250,
            (failures, _) => 500 << failures.min(5),
        });
        // Keep a single deadline for the burst. A schema upgrade cancels a short patch timer.
        if view.live.scheduled.as_ref().is_some_and(|(delay, _)| *delay == interval) {
            return;
        }
        let delay = cx.background_executor().timer(interval);
        let task = cx.spawn_in(window, async move |wb, cx| {
            delay.await;
            while let Ok(Some(wait)) = wb.read_with(cx, |wb, _| wb.ozma.wait_for_drain()) {
                let _ = wait.await;
            }
            let _ = wb.update_in(cx, |wb, window, cx| {
                let visible = wb.refresh_visible(tab, window, cx);
                let Some(view) = wb.ozma.get_mut(tab) else { return };
                view.live.scheduled = None;
                if visible && view.live.waiting() && view.can_start_refresh(window, cx) {
                    view.begin_refresh();
                }
            });
        });
        view.live.scheduled = Some((interval, task));
    }
}

// Validate and invert the worker's projection on the parsing executor. The old
// rows occupy 0..old and the supplied replacement rows follow them.
#[derive(serde::Deserialize)]
struct Delta {
    base: String,
    length: usize,
    moves: Vec<(usize, usize)>,
    indices: Vec<usize>,
}

pub(super) struct Patch {
    pub replacements: bool,
    pub order: Vec<usize>,
    pub reverse: Vec<Option<usize>>,
    pub indices: Vec<usize>,
}

impl Patch {
    pub(super) fn parse(data: Value, base: &str, old: usize, max: usize, supplied: usize) -> Option<Self> {
        let Delta { base: token, length, moves, indices } = serde_json::from_value(data).ok()?;
        if token != base || length > max || indices.len() != supplied || moves.len() + supplied > length {
            return None;
        }
        let replacements = length == old && moves.is_empty();
        let mut order = (0..length).collect::<Vec<_>>();
        let mut assigned = vec![false; length];
        for (to, from) in moves {
            if from >= old || std::mem::replace(assigned.get_mut(to)?, true) {
                return None;
            }
            order[to] = from;
        }
        for (index, &to) in indices.iter().enumerate() {
            if std::mem::replace(assigned.get_mut(to)?, true) {
                return None;
            }
            order[to] = old + index;
        }
        let mut reverse = vec![None; old + supplied];
        for (to, &from) in order.iter().enumerate() {
            if (from >= old && !assigned[to]) || reverse.get_mut(from)?.replace(to).is_some() {
                return None;
            }
        }
        Some(Self { replacements, order, reverse, indices })
    }

    pub(super) fn compatible(&self, old: &Model, page: &Model) -> bool {
        self.reverse.len() == old.rows.len() + page.rows.len() && old.accepts_more(page)
    }
}
