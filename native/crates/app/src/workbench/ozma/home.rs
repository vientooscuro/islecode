//! The main view of an Ozma connection. The web client redirects its root to /views/user/main
//! (src/modules.ts), so a project opens there too, and Home leads back to it from any page.
use super::{Phase, TabId, View, Workbench, model::Model, navigation::Route};
use crate::workbench::welcome_page::is_getting_started_page;
use gpui::{Context, Stateful, Window, prelude::*};
use serde_json::{Value, json};

const MAIN: (&str, &str) = ("user", "main");

/// What a tab was opened with. Its route changes as the person follows links.
#[derive(Default)]
pub(super) struct Origin {
    pub connection: String,
    name: String,
    // The connection has a main view.
    pub(super) home: bool,
}

impl Origin {
    pub fn new(data: &Value) -> Self {
        let text = |key: &str| data[key].as_str().unwrap_or_default().to_owned();
        Self { connection: text("connection"), name: text("name"), home: data["home"] == true }
    }
}

impl View {
    /// The view this tab was opened with.
    fn opened(&self) -> (&str, &str) {
        (&self.schema, &self.origin.name)
    }

    /// The view on the page. A draft is not the view it was made from.
    pub(super) fn named(&self) -> Option<(&str, &str)> {
        match &self.route.target {
            Some(target) => Some((target["schema"].as_str()?, target["name"].as_str()?)),
            None => Some(self.opened()).filter(|(_, name)| !name.is_empty() && !self.title.ends_with(" · Draft")),
        }
    }

    pub(super) fn at_home(&self) -> bool {
        self.named() == Some(MAIN)
    }
}

impl Workbench {
    fn show_ozma_tab(&mut self, tab: TabId, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let find = |editors: &[crate::editor::OpenEditor]| editors.iter().position(|editor| TabId::of(editor) == Some(tab));
        let group = std::iter::once(self.editors.id).chain(self.editors.group_ids_mru()).find(|&group| find(self.editors.group_tabs(group).0).is_some());
        let Some(group) = group else { return false };
        self.activate_group(group);
        let Some(index) = find(&self.editors.editors) else { return false };
        self.editors.activate(index);
        self.editors_changed(cx);
        self.focus_editor_in_its_window(window, cx);
        cx.notify();
        true
    }

    /// Shows a main view of this connection that is already open: the page itself, or the tab it was
    /// opened in once the person followed a link there.
    pub(super) fn show_ozma_home(&mut self, connection: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let open = |view: &&View| view.origin.connection == connection && !matches!(view.phase, Phase::Closed) && view.visible();
        let shown = self.ozma.iter().filter(open).find(|v| v.at_home()).map(|v| v.tab);
        if let Some(tab) = shown {
            return self.show_ozma_tab(tab, window, cx);
        }
        let left = self.ozma.iter().filter(open).find(|v| v.opened() == MAIN && v.idle() && !v.dirty() && v.modals.is_empty() && v.parent.is_none() && v.live.inflight.is_none());
        let Some(tab) = left.map(|v| v.tab) else { return false };
        let link = json!({"schema":MAIN.0,"name":MAIN.1});
        let Some(route) = Route::named(&link, MAIN.0, None, &Value::Null) else { return false };
        if !self.show_ozma_tab(tab, window, cx) {
            return false;
        }
        self.ozma_open_route(route, false, false, window, cx);
        true
    }

    /// A project opens on its main view, but never over something the person works in.
    pub(super) fn ozma_startup_allowed(&self) -> bool {
        self.editors.all_tabs().all(|editor| is_getting_started_page(&editor.document()))
    }

    pub(super) fn close_welcome_for_ozma(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let pages: Vec<_> = self.editors.editors.iter().enumerate().filter(|(_, editor)| is_getting_started_page(&editor.document())).map(|(i, _)| i).collect();
        drop(self.close_editors(pages, window, cx));
    }

    pub(super) fn ozma_go_home(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(connection) = self.ozma.as_ref().filter(|v| v.origin.home).map(|v| v.origin.connection.clone()) else { return };
        if !self.show_ozma_home(&connection, window, cx) {
            drop(self.execute_command("rscode.databases.openMain", vec![connection.into()], window, cx));
        }
    }

    pub(super) fn ozma_home_button(&self, view: &View, cx: &mut Context<Self>) -> Option<Stateful<gpui::Div>> {
        view.origin.home.then(|| {
            self.ozma_tool_icon("ozma-home", "home", "Home", cx, Self::ozma_go_home)
                .when(view.at_home(), |d| d.bg(self.ozma_palette().raised()).aria_selected(true))
        })
    }

    /// The letters of a page that has the focus and no text input, as OzmaCRM has "/" for its search.
    pub(super) fn ozma_page_key(&mut self, key: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if key.modifiers != gpui::Modifiers::none() {
            return false;
        }
        // A click leaves the focus on a button or a link, which only take Enter and Space.
        let Some(view) = self.ozma.as_ref().filter(|v| !v.input.focus.is_focused(window) && (self.editor_focus.is_focused(window) || v.focus.contains_focused(window, cx)) && v.input.view.marked.is_none() && v.text_edit.is_none()) else { return false };
        match key.key.as_str() {
            "h" if view.origin.home => self.ozma_go_home(window, cx),
            "b" if view.can_go_back() => self.ozma_back(cx),
            "f" if view.can_filter(0) => self.ozma_open_filters(0, window, cx),
            "r" if view.idle() && !view.dirty() && view.live.inflight.is_none() => {
                let offset = view.route.query.offset;
                self.ozma_page(0, offset, None, cx);
            }
            _ => return false,
        }
        true
    }

    /// The title of a toolbar control with its key.
    pub(super) fn ozma_hint(&self, title: &'static str) -> String {
        let key = match title {
            "Home" => "H",
            "Back" => "B",
            "Filters" => "F",
            "Refresh" => "R",
            "Search" => "/",
            _ => return super::chrome::label(title),
        };
        format!("{} ({key})", super::chrome::label(title))
    }

    /// Edit Source in the menu of a tab. A page that is busy, closed or was never read has no free
    /// reply channel, so the extension opens the code by the name of the view.
    pub(in crate::workbench) fn ozma_tab_source(&self, tab: TabId) -> Option<impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static> {
        let view = self.ozma.get(tab).filter(|v| v.source_editor && v.visible() && self.workspace_trust.is_trusted())?;
        let named = view.named().map(|(schema, name)| json!({"connection":view.origin.connection,"schema":schema,"name":name}));
        let own = |view: &View| view.idle() && view.live.inflight.is_none() && view.model.as_ref().map_or(view.offers_closed_source(), |m: &Model| view.offers_source(m));
        (named.is_some() || own(view)).then_some(move |wb: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            // The page knows the values it was read with, and its draft.
            if wb.ozma.get(tab).is_some_and(own) && wb.show_ozma_tab(tab, window, cx) {
                if let Some(ticket) = wb.ozma.get(tab).map(View::button_ticket) {
                    wb.ozma_edit_source(ticket, 0, cx);
                }
            } else if let Some(target) = &named {
                drop(wb.execute_command("rscode.databases.editSource", vec![target.clone()], window, cx));
            }
        })
    }
}
