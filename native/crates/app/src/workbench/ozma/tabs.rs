//! A tab's resource stays public and stable as it moves between editor groups. Only the
//! connection adapter and its live View know the session that can receive a request.
use super::{PATH, Phase, SCHEME, View, Workbench};
use crate::editor::OpenEditor;
use futures::channel::oneshot;
use gpui::{App, Context, Window};
use serde_json::Value;
use std::{
    cell::{OnceCell, RefCell},
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    rc::{Rc, Weak},
};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct TabId(pub(super) usize);

impl TabId {
    pub(in crate::workbench) fn from_path(path: &Path) -> Option<Self> {
        let id = path.to_str()?.strip_prefix(PATH)?.strip_prefix('-')?;
        if !id.as_bytes().first()?.is_ascii_digit() || id.starts_with('0') {
            return None;
        }
        Some(Self(id.parse().ok()?))
    }

    pub(in crate::workbench) fn of(editor: &OpenEditor) -> Option<Self> {
        let doc = editor.document();
        if doc.scheme != SCHEME {
            return None;
        }
        Self::from_path(&doc.path)
    }

    pub(super) fn path(self) -> PathBuf {
        format!("{PATH}-{}", self.0).into()
    }
}

pub(super) type DraftInput<T> = (usize, Option<usize>, usize, T);

// Confirmation belongs to the exact working copy. Text still in a field (including rich
// text pasted asynchronously) is not part of the model revision until the field is applied.
pub(in crate::workbench) struct Draft {
    ticket: super::Ticket,
    input: Option<DraftInput<Box<str>>>,
}

pub(in crate::workbench) type Drafts = BTreeMap<TabId, Draft>;

impl Draft {
    pub(in crate::workbench) fn current(&self, tabs: &Tabs) -> bool {
        tabs.get(self.ticket.tab).is_some_and(|view| {
            view.ticket() == self.ticket && view.draft_input() == self.input.as_ref().map(|(scope, row, col, text)| (*scope, *row, *col, text.as_ref()))
        })
    }
}

// The shutdown future owns the guard until all hosts have drained. Dropping its last
// reference releases deferred replies even if the future was cancelled.
#[derive(Default)]
pub(in crate::workbench) struct DrainGuard(RefCell<Vec<oneshot::Sender<()>>>);

#[derive(Default)]
pub(in crate::workbench) struct Tabs {
    drain: Weak<DrainGuard>,
    next: usize,
    views: BTreeMap<TabId, Box<View>>,
    // A caption can change on navigation, reload or linked creation. Build once per
    // change, never walk the other tabs for each title drawn in the tab strip.
    captions: OnceCell<BTreeMap<String, usize>>,
    selected: Option<TabId>,
    // A background response or a temporarily drawn group must never change the user's selection.
    target: Option<TabId>,
    pub(in crate::workbench) colors: super::colors::Colors,
}

impl Tabs {
    pub(in crate::workbench) fn pause_for_drain(&mut self) -> Rc<DrainGuard> {
        let guard = self.drain.upgrade().unwrap_or_default();
        self.drain = Rc::downgrade(&guard);
        guard
    }

    pub(in crate::workbench) fn draining(&self) -> bool {
        self.drain.strong_count() != 0
    }

    pub(super) fn wait_for_drain(&self) -> Option<oneshot::Receiver<()>> {
        let guard = self.drain.upgrade()?;
        let (tx, rx) = oneshot::channel();
        guard.0.borrow_mut().push(tx);
        Some(rx)
    }

    pub(super) fn allocate(&mut self) -> TabId {
        self.next += 1;
        TabId(self.next)
    }

    pub(super) fn insert(&mut self, view: View) {
        self.captions.take();
        self.views.insert(view.tab, Box::new(view));
    }

    pub(super) fn session(&self, session: &str) -> Option<TabId> {
        self.views.values().find(|view| view.session == session).map(|view| view.tab)
    }

    pub(in crate::workbench) fn selected(&self, tab: TabId) -> bool {
        self.selected == Some(tab)
    }

    pub(in crate::workbench) fn has_views(&self) -> bool {
        !self.views.is_empty()
    }

    pub(in crate::workbench) fn is_some(&self) -> bool {
        self.selected.is_some()
    }

    pub(in crate::workbench) fn get(&self, tab: TabId) -> Option<&View> {
        self.views.get(&tab).map(Box::as_ref)
    }

    pub(in crate::workbench) fn get_mut(&mut self, tab: TabId) -> Option<&mut View> {
        self.captions.take();
        self.views.get_mut(&tab).map(Box::as_mut)
    }

    pub(in crate::workbench) fn for_path(&self, path: &Path) -> Option<&View> {
        self.get(TabId::from_path(path)?)
    }

    pub(in crate::workbench) fn as_ref(&self) -> Option<&View> {
        self.get(self.target.or(self.selected)?)
    }

    pub(in crate::workbench) fn as_mut(&mut self) -> Option<&mut View> {
        if self.draining() {
            return None;
        }
        self.get_mut(self.target.or(self.selected)?)
    }

    pub(in crate::workbench) fn iter(&self) -> impl Iterator<Item = &View> {
        self.views.values().map(Box::as_ref)
    }

    pub(in crate::workbench) fn iter_mut(&mut self) -> impl Iterator<Item = &mut View> {
        self.captions.take();
        self.views.values_mut().map(Box::as_mut)
    }

    pub(in crate::workbench) fn blocked_tab(&self) -> Option<TabId> {
        self.iter().find(|view| view.blocks_close()).map(|view| view.tab)
    }

    pub(in crate::workbench) fn dirty_tabs(&self) -> Vec<TabId> {
        self.iter().filter(|view| view.dirty()).map(|view| view.tab).collect()
    }

    pub(in crate::workbench) fn drafts(&self) -> Drafts {
        self.iter().filter(|view| view.dirty()).map(|view| (view.tab, view.draft())).collect()
    }

    pub(in crate::workbench) fn can_shutdown(&self, discarded: &Drafts) -> bool {
        self.iter().all(|view| {
            !view.blocks_close() && (!view.dirty() || discarded.get(&view.tab).is_some_and(|draft| draft.current(self)))
        })
    }

    fn name(&self, tab: TabId) -> Option<String> {
        let mut name = self.get(tab)?.caption();
        if self.views.len() > 1 {
            let counts = self.captions.get_or_init(|| {
                let mut counts = BTreeMap::new();
                for view in self.iter() {
                    *counts.entry(view.caption()).or_default() += 1;
                }
                counts
            });
            if counts.get(&name).copied().unwrap_or(0) > 1 {
                name.push_str(&format!(" · #{}", tab.0));
            }
        }
        Some(name)
    }

    pub(super) fn disconnect(&mut self, session: &str, sessions: &Value) -> bool {
        let mut tabs = BTreeSet::new();
        if let Some(tab) = self.session(session) {
            tabs.insert(tab);
        }
        if !sessions.is_null() {
            let Some(sessions) = sessions.as_array() else { return false };
            for session in sessions {
                let Some(session) = session.as_str() else { return false };
                // A tab closed during a read can outlive its editor in the worker until the read finishes.
                if let Some(tab) = self.session(session) {
                    tabs.insert(tab);
                }
            }
        }
        if tabs.iter().any(|tab| {
            let view = &self.views[tab];
            !view.idle_except_inspector() || view.dirty() || view.calendar.is_some() || view.input.view.marked.is_some()
        }) {
            return false;
        }
        for tab in tabs {
            self.get_mut(tab).unwrap().disconnect();
        }
        true
    }
}

impl View {
    pub(in crate::workbench) fn draft(&self) -> Draft {
        Draft {
            ticket: self.ticket(),
            input: self.draft_input().map(|(scope, row, col, text)| (scope, row, col, text.into())),
        }
    }

    fn caption(&self) -> String {
        if !self.visible() {
            return PATH.to_owned();
        }
        // A window belongs to the page behind it, which the tab still names.
        let behind = self.cache.backdrop().map(|page| page.title.as_ref());
        let title = behind.or_else(|| self.model.as_ref().and_then(|model| super::model::label(&model.attrs["title"])))
            .filter(|title| !title.trim().is_empty())
            .or_else(|| self.route.target.as_ref()?.get("name")?.as_str());
        let Some(title) = title else { return self.title.clone() };
        let title = title.trim().lines().next().unwrap_or_default();
        let mut name = match title.char_indices().nth(48) {
            Some((end, _)) => format!("{}…", &title[..end]),
            None => title.to_owned(),
        };
        if !name.ends_with(" · Draft") && std::iter::successors(Some(self), |view| view.parent.as_deref()).any(|view| view.title.ends_with(" · Draft")) {
            name.push_str(" · Draft");
        }
        name
    }

    pub(in crate::workbench) fn visible(&self) -> bool {
        !self.hidden_until_reload
    }

    pub(in crate::workbench) fn blocks_close(&self) -> bool {
        matches!(self.phase, Phase::Saving { .. } | Phase::Running(_) | Phase::Confirming | Phase::OpeningTab { .. } | Phase::OpeningSource { .. })
            || self.resolving_creation().is_some()
            || (self.parent.is_some() && !(self.hidden_until_reload && matches!(self.phase, Phase::Closed)))
    }

    fn revoke_trust(&mut self) {
        if let Some(parent) = &mut self.parent {
            parent.revoke_trust();
        }
        self.disconnect();
        self.input.view.reset();
        self.hidden_until_reload = true;
        self.status = "Workspace trust was revoked. Reopen this UserView from Databases.".into();
    }
}

impl Workbench {
    // A single press can move focus from a menu to a question, then to Run or Save.
    // The next prompt needs a fresh activation, even if the first control lost key-up.
    pub(in crate::workbench) fn ozma_repeats_answer(&self, key: &gpui::Keystroke, window: &Window) -> bool {
        if !self.ozma.is_some() {
            return false;
        }
        if !self.dialogs.is_empty() {
            return self.dialog_activation(key, window);
        }
        matches!(key.key.as_str(), "enter" | "escape" | "space")
            && (self.context_menu.is_some() || self.ozma.as_ref().is_some_and(|v| matches!(v.phase, Phase::Choosing(_))))
    }

    /// The schema and the name of the UserView in the active editor, then its connection.
    pub(in crate::workbench) fn open_user_view(&self) -> Option<(String, String)> {
        let tab = TabId::of(self.editors.active()?)?;
        let (name, connection) = self.ozma.get(tab)?.title.split_once(" · ")?;
        Some((name.to_owned(), connection.trim_end_matches(" · Draft").to_owned()))
    }

    pub(in crate::workbench) fn ozma_tab_name(&self, tab: TabId) -> String {
        if self.workspace_trust.is_trusted() && let Some(name) = self.ozma.name(tab) {
            return name;
        }
        PATH.to_owned()
    }

    pub(in crate::workbench) fn revoke_ozma_trust(&mut self) {
        for view in self.ozma.iter_mut() {
            view.revoke_trust();
        }
    }

    pub(in crate::workbench) fn sync_ozma_tabs(&mut self, cx: &mut Context<Self>) {
        if self.ozma.views.is_empty() {
            return;
        }
        let open: BTreeSet<_> = self.editors.all_tabs().filter_map(TabId::of).collect();
        let previous = self.ozma.views.len();
        self.ozma.views.retain(|tab, _| open.contains(tab));
        if self.ozma.views.len() != previous {
            self.ozma.captions.take();
        }
        self.sync_ozma_frame_windows();
        let selected = self.editors.active_tab().and_then(TabId::of).filter(|tab| self.ozma.views.contains_key(tab));
        if self.ozma.selected == selected {
            return;
        }
        if let Some(tab) = self.ozma.selected
            && let Some(view) = self.ozma.get_mut(tab)
        {
            view.frames.hide();
            view.live.labels.hide();
            view.inspector = None;
            view.range = None;
            view.pause_search(cx);
        }
        self.ozma.selected = selected;
        if let Some(tab) = selected
            && let Some(view) = self.ozma.get_mut(tab).filter(|v| !matches!(v.phase, Phase::Closed))
        {
            view.resume_search(cx);
            view.resume_arguments(cx);
        }
    }

    pub(in crate::workbench) fn with_ozma_tab<R>(&mut self, tab: TabId, run: impl FnOnce(&mut Self) -> R) -> R {
        let previous = self.ozma.target.replace(tab);
        let result = run(self);
        self.ozma.target = previous;
        result
    }

    // GPUI requests visible rows after swapped_group_body has restored the active group.
    pub(super) fn ozma_processor<E, R>(
        &self,
        cx: &Context<Self>,
        draw: impl Fn(&mut Self, E, &mut Window, &mut Context<Self>) -> R + 'static,
    ) -> impl Fn(E, &mut Window, &mut App) -> R + 'static {
        let tab = self.ozma.as_ref().expect("drawing a UserView").tab;
        cx.processor(move |wb, event, window, cx| wb.with_ozma_tab(tab, |wb| draw(wb, event, window, cx)))
    }

    // A press activates the group in capture phase. Discard events from a stale placement.
    pub(super) fn ozma_listener<E: ?Sized>(
        &self,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &E, &mut Window, &mut Context<Self>) + 'static,
    ) -> impl Fn(&E, &mut Window, &mut App) + 'static {
        let ticket = self.ozma.as_ref().expect("drawing a UserView").ticket();
        cx.listener(move |wb, event, window, cx| {
            if !wb.ozma.draining() && wb.ozma.selected(ticket.tab) && wb.workspace_trust.is_trusted() && wb.ozma.get(ticket.tab).is_some_and(|v| v.ticket() == ticket && v.live.inflight.is_none()) {
                run(wb, event, window, cx);
            }
        })
    }
}
