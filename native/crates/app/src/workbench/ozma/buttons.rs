//! OzmaCRM buttons.ts, BaseUserView.ts and UserViewCommon.vue. A button borrows its
//! metadata. Draw only the current level and resolve the payload on an explicit click.
use super::{Model, Phase, Ticket, View, Workbench, model};
use crate::workbench::database_page::{AskKind, ask_draft};
use indexmap::IndexSet;
use serde_json::{Value, json};

mod menu;
mod render;

const INLINE: usize = 2;
const BUTTON_WIDTH: f32 = 150.;

pub(super) fn row_width(count: usize) -> f32 {
    count.min(INLINE) as f32 * (BUTTON_WIDTH + 10.) + if count > INLINE { 32. } else { 0. }
}

// Cache invalidation can retire the contents of a menu or confirmation
// without changing the editable model revision (schema, auth or write).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct ButtonTicket {
    pub view: Ticket,
    generation: u64,
    expanded: Option<usize>,
}

impl Workbench {
    // UserView.vue::editViewQuery identifies the source by schema and name. The
    // extension owns the catalog and any anonymous draft behind the root route.
    pub(super) fn ozma_edit_source(&mut self, ticket: ButtonTicket, scope: usize, cx: &mut gpui::Context<Self>) {
        let Some(view) = self.ozma_button_view(ticket) else { return };
        if !view.source_available(scope) || !view.model_at(scope).map_or(view.offers_closed_source(), |m| view.offers_source(m)) {
            return;
        }
        let mut message = json!({"type":"editSource","args":view.args_at(scope)});
        if let Some(target) = view.target_at(scope) {
            message["target"] = json!({"schema":view.home_at(scope),"name":target["name"]});
        }
        if let Some(view) = self.ozma.as_mut() {
            view.phase = Phase::OpeningSource { ticket, scope };
            view.status.clear();
            view.send(message);
            cx.notify();
        }
    }

    /// Fills a draft about the view on the page, over the connection it came from. It never sends.
    pub(super) fn ozma_analyze(&mut self, ticket: ButtonTicket, window: &mut gpui::Window, cx: &mut gpui::Context<Self>) {
        let Some(view) = self.ozma_button_view(ticket) else { return };
        let Some((schema, name)) = view.named() else { return };
        let text = ask_draft(AskKind::Slow(None), &format!("{schema}.{name}"), "", None);
        let target = json!({"connection":view.origin.connection,"text":text});
        drop(self.execute_command("_isle.databases.askView", vec![target], window, cx));
    }

    pub(super) fn ozma_button_view(&self, ticket: ButtonTicket) -> Option<&View> {
        if self.ozma.draining() || !self.workspace_trust.is_trusted() || !self.ozma.selected(ticket.view.tab) {
            return None;
        }
        self.ozma.as_ref().filter(|view| view.button_ticket() == ticket && view.idle() && view.visible() && view.live.inflight.is_none())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Display {
    Desktop,
    Menu,
    Selection,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Query,
    Action,
    Href,
    Document,
    Interactive,
    Group,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Panel,
    Extra,
    Create,
    CreateLink,
    Cell(usize, usize),
    Row(usize, Option<usize>),
    Form(usize, usize),
}

impl Source {
    fn field(self) -> Option<(usize, usize)> {
        match self {
            Self::Cell(row, col) | Self::Row(row, Some(col)) => Some((row, col)),
            _ => None,
        }
    }

    fn creation(self) -> bool {
        matches!(self, Self::Create | Self::CreateLink)
    }

    fn items(self, raw: &Value) -> &[Value] {
        match self {
            Self::CreateLink => std::slice::from_ref(raw),
            Self::Cell(..) | Self::Row(..) if raw.is_object() => std::slice::from_ref(raw),
            _ => list(raw),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Button<'a> {
    pub raw: &'a Value,
    pub kind: Kind,
    pub display: Display,
    source: Source,
    legacy: bool,
    index: usize,
}

// Stored next to a row so sparse live patches move its buttons with the row. Never
// store the original row index here or copy a server argument into a second model.
pub(super) struct RowButton {
    col: Option<usize>,
    index: usize,
}

fn selection(button: &Value) -> bool {
    matches!(button["display"].as_str(), Some("selectionPanel" | "selection_panel"))
}

fn named(value: &Value) -> bool {
    value["name"].as_str().is_some_and(|s| !s.is_empty()) && value["schema"].as_str().is_some_and(|s| !s.is_empty())
}

fn children(value: &Value, legacy: bool) -> &Value {
    &value[if legacy { "actions" } else { "buttons" }]
}

fn list(raw: &Value) -> &[Value] {
    raw.as_array().map_or(&[], Vec::as_slice)
}

impl<'a> Button<'a> {
    fn parse(raw: &'a Value, source: Source, index: usize, legacy: bool) -> Option<Self> {
        if raw["visible"] == false || !(raw.is_object() || source == Source::CreateLink && raw.is_string()) {
            return None;
        }
        if legacy && model::label(raw.get("caption").unwrap_or(&raw["name"])).is_none() {
            return None;
        }
        if matches!(source, Source::Form(..)) && (!raw["variant"].is_string() || model::label(&raw["name"]).is_none()) {
            return None;
        }
        // links.ts::attrToLink chooses one destination. A bare name is also a
        // native shorthand for a local view, but an action or group can use its
        // name as a caption, and malformed links must not become queries.
        let interactive = super::links::interactive(raw);
        if let Some(kind) = raw.get("type") {
            let expects_interaction = matches!(kind.as_str(), Some("toast" | "question" | "popup"));
            if interactive != expects_interaction {
                return None;
            }
        }
        let allow_query = raw.get("type").is_none_or(|kind| kind == "query");
        let kind = if interactive {
            Kind::Interactive
        } else if allow_query && (raw["ref"]["name"].is_string() || named(raw)) {
            Kind::Query
        } else if raw["href"].is_string() || raw.is_string() {
            Kind::Href
        } else if named(&raw["action"]) {
            Kind::Action
        } else if let Some(template) = raw.get("document_template") {
            if !named(template) || raw.get("filename").is_some_and(|name| !name.is_string()) {
                return None;
            }
            Kind::Document
        } else if children(raw, legacy).is_array() {
            Kind::Group
        } else if allow_query && (source == Source::CreateLink || !legacy && model::label(&raw["caption"]).is_some())
            && raw["name"].as_str().is_some_and(|name| !name.is_empty())
            && ["ref", "action", "href", "schema", "buttons", "actions"].iter().all(|key| raw.get(*key).is_none())
        {
            Kind::Query
        } else {
            return None;
        };
        if matches!(kind, Kind::Query | Kind::Action | Kind::Document) && raw.get("args").is_some_and(|args| !args.is_object()) {
            return None;
        }
        let display = match source {
            Source::Extra => Display::Menu,
            Source::Panel if selection(raw) => Display::Selection,
            Source::Panel => match raw["display"].as_str() {
                Some("all" | "desktop") => Display::Desktop,
                Some("mobile") => Display::Menu,
                _ if legacy => Display::Desktop,
                _ => Display::Menu,
            },
            _ => Display::Desktop,
        };
        Some(Self { raw, kind, display, source, legacy, index })
    }

    pub(super) fn children(self) -> impl Iterator<Item = Self> {
        let nodes = if self.kind == Kind::Group { list(children(self.raw, self.legacy)) } else { &[] };
        nodes.iter().enumerate().filter_map(move |(index, raw)| Self::parse(raw, self.source, index, self.legacy))
    }

    pub(super) fn enabled(self) -> bool {
        self.raw["enabled"] != false && self.raw["disabled"] != true && self.raw["soft_disabled"] != true
    }

    fn visible(self, selecting: bool) -> bool {
        selecting || self.display != Display::Selection
    }

    fn available_for(self, selecting: bool) -> bool {
        self.visible(selecting) && (self.kind != Kind::Group || self.children().any(|child| child.available_for(selecting)))
    }

    pub(super) fn available(self) -> bool {
        self.available_for(true)
    }

    fn key(self) -> Key {
        Key { source: self.source, index: self.index }
    }
}

#[derive(Default)]
pub(super) struct Panel {
    desktop: Vec<Key>,
    more: Vec<Key>,
    selection: Vec<Key>,
    selection_groups: Vec<Key>,
    creation: Vec<Key>,
    create_link: Option<Key>,
}

impl Panel {
    pub(super) fn project(model: &Model) -> Self {
        let mut panel = Self::default();
        if model.attrs["soft_disabled"] == true {
            return panel;
        }
        for button in model.buttons_from(Source::Extra).chain(model.attr_buttons()).filter(|b| b.available()) {
            match button.display {
                Display::Selection => panel.selection.push(button.key()),
                // Keep an ordinary group in More when all of its commands
                // require a selection, without reserving an empty toolbar slot.
                _ if !button.available_for(false) => panel.selection_groups.push(button.key()),
                Display::Desktop => panel.desktop.push(button.key()),
                Display::Menu => panel.more.push(button.key()),
            }
        }
        panel.creation = model.creation_buttons().filter(|b| b.available()).map(Button::key).collect();
        if panel.creation.is_empty() {
            panel.create_link = model.creation_link().map(Button::key);
        }
        panel
    }
}

#[derive(Clone, Copy)]
struct Key {
    source: Source,
    index: usize,
}

impl Key {
    fn get(self, model: &Model) -> Option<Button<'_>> {
        let (raw, legacy) = model.button_source(self.source);
        let item = self.source.items(raw).get(self.index)?;
        Button::parse(item, self.source, self.index, legacy)
    }
}

pub(super) fn form_group(raw: &Value) -> bool {
    raw["visible"] != false && list(&raw["actions"]).iter().enumerate().any(|(i, action)| {
        Button::parse(action, Source::Form(0, 0), i, false).is_some_and(Button::available)
    })
}

impl Model {
    fn button_source(&self, source: Source) -> (&Value, bool) {
        match source {
            // Even [] is truthy in UserViewCommon.vue::attrButtons.
            Source::Panel if self.attrs["panel_buttons"].is_array() => (&self.attrs["panel_buttons"], true),
            Source::Panel => (&self.attrs["buttons"], false),
            Source::Extra => (&self.attrs["extra_actions"], true),
            Source::Create => (&self.attrs["create_buttons"], false),
            Source::CreateLink => (&self.attrs["create_link"], false),
            Source::Cell(row, col) => (self.value(row, col), false),
            Source::Row(row, None) => (&self.row_attrs[row]["buttons"], false),
            Source::Row(row, Some(col)) => (&self.rows[row][col].attrs["buttons"], false),
            Source::Form(_, index) => (&self.attrs["form_buttons"][index]["actions"], false),
        }
    }

    fn buttons_from(&self, source: Source) -> impl Iterator<Item = Button<'_>> {
        let (value, legacy) = self.button_source(source);
        source.items(value).iter().enumerate().filter_map(move |(index, raw)| Button::parse(raw, source, index, legacy))
    }

    pub(super) fn attr_buttons(&self) -> impl Iterator<Item = Button<'_>> {
        self.buttons_from(Source::Panel)
    }

    pub(super) fn creation_buttons(&self) -> impl Iterator<Item = Button<'_>> {
        self.buttons_from(Source::Create)
    }

    fn creation_link(&self) -> Option<Button<'_>> {
        Key { source: Source::CreateLink, index: 0 }.get(self).filter(|b| b.available())
    }

    pub(super) fn has_creation(&self) -> bool {
        !self.panel.creation.is_empty() || self.panel.create_link.is_some()
    }

    pub(super) fn has_panel(&self) -> bool {
        !self.panel.desktop.is_empty() || !self.panel.more.is_empty()
    }

    pub(super) fn cell_buttons(&self, row: usize, col: usize) -> impl Iterator<Item = Button<'_>> {
        self.buttons_from(Source::Cell(row, col))
    }

    pub(super) fn row_button(&self, row: usize, at: usize) -> Option<Button<'_>> {
        let item = self.row_actions.get(row)?.get(at)?;
        Key { source: Source::Row(row, item.col), index: item.index }.get(self)
    }

    pub(super) fn button_link(&self, button: Button<'_>, selected: &IndexSet<usize>) -> Option<Value> {
        if !button.enabled() || button.kind == Kind::Group {
            return None;
        }
        let mut link = button.raw.clone();
        // Only pass the destination whose permissions were checked. An action
        // nested inside args is data and must remain untouched.
        if let Some(fields) = link.as_object_mut() {
            for (key, kind) in [("ref", Kind::Query), ("href", Kind::Href), ("action", Kind::Action), ("document_template", Kind::Document)] {
                if kind != button.kind {
                    fields.remove(key);
                }
            }
            if button.kind == Kind::Interactive {
                // resolve_button has already checked the selection panel.
                fields.remove("display");
            } else {
                for key in ["toast", "question", "popup", "yes", "no", "next"] {
                    fields.remove(key);
                }
            }
            fields.remove("buttons");
            fields.remove("actions");
        }
        if button.kind == Kind::Query && button.source.creation() && link.get("new").is_none() {
            link["new"] = true.into();
        }
        if button.kind == Kind::Action {
            if let Some(caption) = self.user_label(button.raw.get("caption").unwrap_or(&button.raw["name"])) {
                link["caption"] = Value::from(caption);
            }
            if button.display == Display::Selection && link["args"].get("ids").is_none() {
                match self.selected_ids(selected) {
                    Ok(Some(ids)) => link["args"]["ids"] = Value::Array(ids),
                    Ok(None) => {}
                    Err(message) => return Some(json!({"toast":super::chrome::label(message)})),
                }
            }
        }
        if let Some(confirm) = link.get_mut("confirm").and_then(Value::as_object_mut) {
            for (key, value) in confirm {
                if ["title", "message", "oktitle", "canceltitle"].iter().any(|k| key.eq_ignore_ascii_case(k))
                    && let Some(text) = self.user_label(value)
                {
                    *value = Value::from(text);
                }
            }
        }
        Some(link)
    }
}

pub(super) fn append_row_buttons(actions: &mut Vec<RowButton>, col: Option<usize>, value: &Value) {
    let source = Source::Row(0, col);
    for (index, raw) in source.items(value).iter().enumerate() {
        if let Some(button) = Button::parse(raw, source, index, false)
            && button.enabled() && button.available()
        {
            actions.push(RowButton { col, index });
        }
    }
}

impl View {
    pub(super) fn has_view_commands(&self, model: &Model, selection: bool) -> bool {
        model.scope == 0 && (!self.catalog.is_empty() || self.offers_source(model)) || self.allow_csv(model) || !selection && self.offers_import(model)
    }

    pub(super) fn offers_source(&self, model: &Model) -> bool {
        self.source_editor && self.parent.is_none() && model.attrs["disabled"] != true && model.attrs["soft_disabled"] != true
            && self.allows_actions_at(model.scope)
    }

    pub(super) fn source_allowed(&self) -> bool {
        matches!(self.phase, Phase::OpeningSource { ticket, scope }
            if ticket == self.button_ticket() && self.source_available(scope) && !self.uncertain)
    }

    // The code of a view opens also when the view itself does not.
    fn source_available(&self, scope: usize) -> bool {
        self.scope_available(scope) || scope == 0 && self.model.is_none() && self.visible()
    }

    pub(super) fn offers_closed_source(&self) -> bool {
        self.source_editor && self.parent.is_none() && self.model.is_none()
    }

    pub(super) fn button_ticket(&self) -> ButtonTicket {
        ButtonTicket { view: self.ticket(), generation: self.cache.generation, expanded: self.expanded_scope() }
    }

    fn button_selection(&self, scope: usize) -> bool {
        self.layout_at(scope) == super::Layout::Table && self.detail_at(scope).is_none() && !self.grid_at(scope).selected.is_empty()
    }

    fn resolve_button(&self, scope: usize, key: Key, path: &[usize]) -> Option<Value> {
        if !self.visible() || !self.idle() || self.live.inflight.is_some() || !self.allows_actions_at(scope) {
            return None;
        }
        let model = self.model_at(scope)?;
        let detail = self.detail_at(scope);
        let table = self.layout_at(scope) == super::Layout::Table && detail.is_none();
        if let Some((row, col)) = key.source.field() {
            model.rows.get(row)?.get(col)?;
            if detail.is_some_and(|r| r != row) || model.deleted(row) || model.field_disabled(row, col) || table && model.table_disabled(row, col) {
                return None;
            }
        } else if model.attrs["soft_disabled"] == true {
            return None;
        }
        match key.source {
            Source::Row(row, _) | Source::Form(row, _) if row >= model.rows.len() || detail.is_some_and(|r| r != row)
                || model.deleted(row) || model.row_attrs[row]["soft_disabled"] == true => return None,
            Source::Form(_, index) if !super::widgets::enabled_link(&model.attrs["form_buttons"][index]) => return None,
            Source::Panel | Source::Extra | Source::Create | Source::CreateLink if !self.can_edit_at(scope) || detail.is_some() => return None,
            _ => {}
        }
        let selecting = self.button_selection(scope);
        let allowed = |button: &Button<'_>| button.visible(selecting) && button.enabled();
        let mut button = key.get(model).filter(allowed)?;
        for &index in path {
            if button.kind != Kind::Group {
                return None;
            }
            let child = children(button.raw, button.legacy).get(index)?;
            button = Button::parse(child, button.source, index, button.legacy).filter(allowed)?;
        }
        if button.kind == Kind::Action && (!self.can_edit_at(scope) || self.parent.is_some()) {
            return None;
        }
        model.button_link(button, &self.grid_at(scope).selected)
    }
}
