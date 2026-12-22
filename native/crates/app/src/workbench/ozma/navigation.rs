//! Only named UserViews and explicit HTTP(S) navigation. A CRM value cannot run an editor command.
use super::{Layout, PageQuery, Phase, View, Workbench, model, pages::PageMove};
use crate::settings_editor::validation::js_string_to_number;
use crate::workbench::opener::{OpenOptions, Target};
use crate::menus::MenuAction;
use gpui::{Bounds, ClickEvent, Context, MouseButton, MouseDownEvent, StatefulInteractiveElement, Window};
use std::{rc::Rc, sync::Arc};
use serde_json::{Value, json};

mod modal;
mod prompts;
pub(super) use modal::{Backdrop, Modal, WindowTarget};
pub(super) use prompts::Choice;

#[derive(Default)]
pub(super) struct Route {
    pub target: Option<Value>,
    pub args: Value,
    pub initial_args: Option<Arc<Value>>,
    pub defaults: Value,
    // target.new asks the worker for metadata. Only the initial visit
    // should also create a local draft from those defaults.
    pub seed_draft: bool,
    pub window: WindowTarget,
    pub deferred_panels: std::collections::BTreeSet<u64>,
    pub query: PageQuery,
}

impl Route {
    pub(super) fn metadata_only(&self) -> bool {
        self.target.as_ref().is_some_and(|target| target["new"] == true)
    }

    pub(super) fn for_open(data: &Value) -> Option<Self> {
        let args = data.get("args").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({}));
        let Some(link) = data.get("target") else { return Some(Self { args, ..Self::default() }) };
        let schema = data["schema"].as_str()?;
        if link["schema"] != schema || link["args"] != args || link.get("ref").is_some() {
            return None;
        }
        Self::named(link, schema, None, &data["defaults"])
    }

    pub(super) fn named(link: &Value, home: &str, id: Option<i64>, defaults: &Value) -> Option<Self> {
        if link.get("href").is_some() || link.get("action").is_some() || link.get("document_template").is_some() || link["disabled"] == true || link["soft_disabled"] == true
            || link["visible"] == false || link.get("new").is_some_and(|v| !v.is_boolean())
        {
            return None;
        }
        let target = target(link, home, id)?;
        if target["args"].get("id").is_some_and(|value| !value.is_string() && !value.is_number()) {
            return None;
        }
        if !valid_ref(&target) {
            return None;
        }
        Some(Self {
            seed_draft: target["new"] == true,
            window: WindowTarget::from_link(link),
            defaults: defaults.clone(),
            args: target["args"].clone(),
            target: Some(target),
            ..Self::default()
        })
    }
}

// Match the path segments accepted by the Ozma driver.
pub(super) fn valid_ref(reference: &Value) -> bool {
    ["schema", "name"].iter().all(|part| reference[*part].as_str().is_some_and(|name| {
        !matches!(name, "" | "." | "..") && !name.contains("__") && !name.contains(['/', '\\', ' ', '\0'])
    }))
}

pub(super) struct Location {
    route: Route,
    layout: Layout,
    grid: Option<Box<super::table::SavedGrid>>,
    related: super::nested::Nested,
    cached: Option<u64>,
}

pub(super) fn with_id(link: &Value, id: Option<impl Into<Value>>) -> Value {
    let mut link = link.clone();
    if let Some(id) = id
        && link.is_object()
        && link["new"] != true
        && link.get("href").is_none()
        && !super::links::interactive(&link)
    {
        if link.get("args").is_none() {
            link["args"] = json!({});
        }
        if let Some(args) = link["args"].as_object_mut() {
            args.entry("id").or_insert(id.into());
        }
    }
    link
}

impl model::Model {
    // Table.vue keeps the first link with an ID, otherwise the last applicable row link.
    pub fn row_link(&self, row: usize) -> Option<Value> {
        self.row_link_source(row).map(|(_, link)| link)
    }

    pub(super) fn row_link_source(&self, row: usize) -> Option<(usize, Value)> {
        let mut link = None;
        for (col, cell) in self.rows[row].iter().enumerate() {
            let attr = self.attr(row, col, "row_link");
            if !attr.is_object() && !attr.is_string() {
                continue;
            }
            let current = with_id(attr, cell.origin);
            if self.is_new(row) && current.is_object() && current["new"] != true && current.get("href").is_none()
                && current.get("action").is_none() && current["args"].get("id").is_none()
            {
                continue;
            }
            if current["args"].get("id").is_some() {
                return Some((col, current));
            }
            link = Some((col, current));
        }
        link
    }
}

pub(super) fn target(link: &Value, home: &str, id: Option<i64>) -> Option<Value> {
    let reference = link.get("ref").unwrap_or(link);
    let schema = reference.get("schema").map_or(Some(home), Value::as_str)?;
    let name = reference["name"].as_str()?;
    if schema.is_empty() || name.is_empty() {
        return None;
    }
    let mut args = link.get("args").cloned().unwrap_or_else(|| json!({}));
    let dict = args.as_object_mut()?;
    if link["new"] != true
        && let Some(id) = id
    {
        dict.entry("id").or_insert(id.into());
    }
    let mut out = json!({"schema":schema,"name":name,"args":args});
    if link["new"] == true {
        out["new"] = true.into();
    }
    Some(out)
}

impl View {
    // TableCell.vue resolves attrToLinkRef against currentValue, including pending edits.
    pub(super) fn cell_link(&self, scope: usize, row: usize, col: usize) -> Option<Value> {
        let model = self.model_at(scope)?;
        model.rows.get(row)?.get(col)?;
        let id = match model.value(row, col) {
            Value::Number(n) => Some(Value::Number(n.clone())),
            Value::Bool(b) => Some(Value::from(i64::from(*b))),
            Value::String(text) => js_string_to_number(text).filter(|n| n.is_finite()).map(|n| {
                if n.fract() == 0. && n.abs() < i64::MAX as f64 {
                    Value::from(n as i64)
                } else {
                    Value::from(n)
                }
            }),
            _ => None,
        };
        Some(with_id(model.attr(row, col, "link"), id))
    }

    pub(super) fn link_route(&self, scope: usize, link: &Value, field: Option<(usize, usize)>) -> Option<Route> {
        if !self.idle() || !self.visible() || !self.allows_actions_at(scope) || self.input.view.marked.is_some() || self.calendar.is_some()
            || super::links::interactive(link) || link["enabled"] == false
        {
            return None;
        }
        let model = self.model_at(scope)?;
        if let Some((row, col)) = field {
            model.rows.get(row)?.get(col)?;
            if model.deleted(row) || model.field_disabled(row, col) {
                return None;
            }
            if model.control(row, col) == "buttons" && model.is_new(row) && link["new"] != true && link["args"].get("id").is_none() {
                return None;
            }
        } else if model.attrs["soft_disabled"] == true {
            return None;
        }
        // TableCell.vue and FormControl.vue pass the value to attrToButtons without
        // a record ID. Other links resolve their own source ID before reaching here.
        let defaults = link.get("default_values").unwrap_or(&link["defaultValues"]);
        let mut route = Route::named(link, self.home_at(scope), None, defaults)?;
        self.click_target(scope, link, &mut route.window);
        Some(route)
    }

    pub(super) fn tab_request(&mut self, route: &Route, reload: bool) -> Value {
        self.phase = Phase::OpeningTab { ticket: self.ticket(), reload };
        json!({"type":"openTab","target":route.target,"defaults":route.defaults})
    }

    fn open_tab(&mut self, route: &Route) {
        let request = self.tab_request(route, false);
        self.send(request);
    }

    pub(super) fn home_schema(&self) -> &str {
        self.route.target.as_ref().and_then(|target| target["schema"].as_str()).unwrap_or(&self.schema)
    }

    // UserView.vue::watchState retains the first successful query across changes
    // to the same source. The previous read stays in history, without its live token.
    pub(super) fn accept_arguments(&mut self, args: Value, movement: PageMove) {
        let initial = self.route.initial_args.clone().unwrap_or_else(|| Arc::new(self.route.args.clone()));
        // As in query.ts::replaceHistory, keep Back anchored at the start of a
        // typing session. Intermediate reads need neither a grid nor a child snapshot.
        let mut typing = matches!(movement, PageMove::AutoFilters { .. });
        if matches!(movement, PageMove::AutoFilters { replace: true }) {
            if !self.at_modal_start() && self.history.last().is_some_and(|place| {
                place.route.args == args && place.route.query.offset == 0 && place.route.query.search.is_empty()
            }) {
                self.pop_location();
                typing = false;
            }
        } else if movement.filters() {
            let grid = self.model.as_ref().map(|m| self.grid.remember(m, self.detail));
            self.remember_related();
            let related = self.nested.take_saved();
            let route = Route { target: self.route.target.clone(), ..Default::default() };
            self.history.push(Location {
                route: std::mem::replace(&mut self.route, route), layout: self.layout, grid, related, cached: None,
            });
        }
        if let Some(editor) = &mut self.filters {
            editor.typing_history = typing;
        }
        self.route.initial_args = Some(initial);
        if let Some(target) = &mut self.route.target {
            target["args"] = args.clone();
        }
        self.route.args = args;
    }

    pub(super) fn remember_reload(&mut self) {
        if self.route.query.search == self.grid.filter.trim() {
            let grid = self.model.as_ref().map(|m| self.grid.remember(m, self.detail));
            self.return_to = Some((self.layout, grid));
            self.remember_related();
        } else {
            self.return_to = None;
            self.nested = Default::default();
            self.route.query.filter(&self.grid.filter);
        }
    }

    pub(super) fn restore_location(&mut self) -> bool {
        let Some(place) = self.pop_location() else { return false };
        self.cache.remove(place.cached);
        self.grid.columns = Default::default();
        self.route = place.route;
        self.nested = place.related;
        self.return_to = Some((place.layout, place.grid));
        true
    }

    pub(super) fn leave_creation(&mut self) -> bool {
        if self.restore_location() {
            return true;
        }
        // A standalone form may require an ID for entries. Keep loading
        // metadata and retain defaults for the next explicit New Record.
        self.route.seed_draft = false;
        self.route.query = PageQuery::first(0);
        false
    }

    // A committed write invalidates the model. Keep the return position
    // prepared by remember_reload, never a cache entry containing old rows.
    pub(super) fn result_route(&mut self, mut route: Route, replace: bool) {
        let Some(replace) = self.window_navigation(&mut route, replace) else { return };
        let previous = std::mem::replace(&mut self.route, route);
        let (layout, grid) = self.return_to.take().unwrap_or((self.layout, None));
        if !replace {
            self.history.push(Location { route: previous, layout, grid, related: self.nested.take_saved(), cached: None });
        }
        self.reset_navigation();
    }

    fn push_route(&mut self, route: Route, cx: &mut Context<Workbench>) -> bool {
        let grid = self.model.as_ref().map(|m| self.grid.remember(m, self.detail));
        self.remember_related();
        let related = self.nested.take_saved();
        let cached = self.cache_page(cx);
        self.history.push(Location {
            route: std::mem::replace(&mut self.route, route),
            layout: self.layout,
            grid,
            related,
            cached,
        });
        self.return_to = None;
        cached.is_some()
    }

    fn reset_navigation(&mut self) {
        self.filters = None;
        self.field = None;
        self.attempted = false;
        self.frames.clear();
        self.search = Default::default();
        self.copied_refs = None;
        self.range = None;
        self.grid.filter.clone_from(&self.route.query.search);
        self.reset_input();
        if self.return_to.is_none() {
            self.nested = Default::default();
        }
        self.model = None;
        self.grid.columns = Default::default();
        self.calendar = None;
        self.detail = None;
        self.revision += 1;
    }

    fn navigate(&mut self) {
        self.reset_navigation();
        self.status.clear();
        let request = self.load();
        self.send(request);
    }
}

impl Workbench {
    pub(super) fn ozma_back(&mut self, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.can_go_back()) else { return };
        let Some(cached) = view.history.last().map(|place| place.cached) else { return };
        if view.restore_cached(cached, cx) {
            let place = view.pop_location().unwrap();
            view.route = place.route;
            view.layout = place.layout;
            view.picture_page();
            view.sync_live(&self.host);
        } else if view.restore_location() {
            view.navigate();
        }
        cx.notify();
    }

    // Use the same resolver for clicks and menus. A menu can outlive the row
    // that opened it, so check both the tab identity and the revision again.
    pub(super) fn ozma_link_control<E: StatefulInteractiveElement>(
        &self,
        control: E,
        scope: usize,
        field: Option<(usize, usize)>,
        resolve: impl Fn(&View) -> Option<Value> + 'static,
        cx: &Context<Self>,
    ) -> E {
        self.ozma_routed_control(control, scope, field, resolve, move |wb, link, in_tab, window, cx| {
            if in_tab {
                if let Some(view) = wb.ozma.as_ref() {
                    wb.ozma_link_in_tab(view.ticket(), scope, &link, field, cx);
                }
            } else {
                wb.ozma_link_at(scope, link, field, window, cx);
            }
        }, cx)
    }

    pub(super) fn ozma_routed_control<E: StatefulInteractiveElement>(
        &self,
        control: E,
        scope: usize,
        field: Option<(usize, usize)>,
        resolve: impl Fn(&View) -> Option<Value> + 'static,
        activate: impl Fn(&mut Self, Value, bool, &mut Window, &mut Context<Self>) + Copy + 'static,
        cx: &Context<Self>,
    ) -> E {
        let ticket = self.ozma.as_ref().expect("drawing a UserView").button_ticket();
        let resolve = Rc::new(resolve);
        let click = resolve.clone();
        control
            .on_click(self.ozma_listener(cx, move |wb, event: &ClickEvent, window, cx| {
                cx.stop_propagation();
                if field.is_some() && wb.ozma.as_ref().is_some_and(|v| v.extending_range(scope, event)) {
                    return;
                }
                if let Some(link) = wb.ozma_button_view(ticket).and_then(|v| click(v)) {
                    activate(wb, link, false, window, cx);
                }
            }))
            .on_mouse_down(MouseButton::Right, self.ozma_listener(cx, move |wb, event: &MouseDownEvent, window, cx| {
                let Some(view) = wb.ozma_button_view(ticket) else { return };
                let Some(link) = resolve(view) else { return };
                if view.link_route(scope, &link, field).is_none() {
                    return;
                }
                let resolve = resolve.clone();
                cx.stop_propagation();
                let id = "ozma.openInNewTab".to_owned();
                let item = MenuAction::Command { id: id.clone(), title: "Open in New Tab".into(), enabled: true, checked: false, alt: None };
                wb.show_context_menu_actions(vec![item], &Default::default(), Bounds::new(event.position, Default::default()), Vec::new(), window, cx);
                if let Some(menu) = &mut wb.context_menu {
                    menu.item_runs.insert(id, Rc::new(move |wb, window, cx| {
                        if let Some(view) = wb.ozma_button_view(ticket)
                            && let Some(link) = resolve(view)
                            && view.link_route(scope, &link, field).is_some()
                        {
                            activate(wb, link, true, window, cx);
                        }
                    }));
                }
            }))
    }

    pub(super) fn ozma_link_in_tab(&mut self, ticket: super::Ticket, scope: usize, link: &Value, field: Option<(usize, usize)>, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted() && self.ozma.selected(ticket.tab)
            && let Some(view) = self.ozma.as_mut().filter(|v| v.matches(&ticket))
            && let Some(route) = view.link_route(scope, link, field)
        {
            view.open_tab(&route);
            cx.notify();
        }
    }

    pub(super) fn ozma_link(&mut self, link: Value, field: Option<(usize, usize)>, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_link_at(0, link, field, window, cx);
    }

    pub(super) fn ozma_link_at(&mut self, scope: usize, link: Value, field: Option<(usize, usize)>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.visible() && v.idle() && v.allows_actions_at(scope)) else { return };
        if let Some(href) = link["href"].as_str().or_else(|| link.as_str()) {
            if url::Url::parse(href).is_ok_and(|url| matches!(url.scheme(), "https" | "http") && url.username().is_empty() && url.password().is_none()) {
                drop(self.open_link(Target::Text(href.into()), OpenOptions::default(), window, cx));
            } else {
                self.ozma_error("Only HTTP and HTTPS links are supported.", cx);
            }
            return;
        }
        if link["action"].is_object() {
            if super::widgets::enabled_link(&link) && let Some(action) = model::action(&link) {
                self.ozma_action_dialog(action, &link["confirm"], super::links::Origin::Click(scope), window, cx);
            }
            return;
        }
        if super::links::interactive(&link) {
            if !super::widgets::enabled_link(&link) || !view.scope_available(scope) || view.input.view.marked.is_some()
                || view.calendar.is_some() || view.live.inflight.is_some() || view.parent.is_some()
                || field.is_some_and(|(row, col)| view.model_at(scope).is_none_or(|model| {
                    model.rows.get(row).and_then(|r| r.get(col)).is_none() || model.deleted(row) || model.field_disabled(row, col)
                }))
            {
                return;
            }
            let source = super::links::Source::clicked(view, scope);
            let step = view.follow_result(source, &link, None);
            self.ozma_result_step(step, window, cx);
            cx.notify();
            return;
        }
        let Some(route) = view.link_route(scope, &link, field) else {
            self.ozma_error("Unsupported UserView link.", cx);
            return;
        };
        self.ozma_open_route(route, link["target"] == "blank", link["target"] == "root" && link["replace"] == true, window, cx);
    }

    pub(super) fn ozma_open_route(&mut self, mut route: Route, blank: bool, replace: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let modifiers = window.modifiers();
        let new_tab = if cfg!(target_os = "macos") { modifiers.platform } else { modifiers.control };
        if new_tab || blank {
            view.open_tab(&route);
            cx.notify();
            return;
        }
        if view.dirty() {
            self.ozma_error("Save or discard changes, or open the link in a new tab.", cx);
            return;
        }
        // The clicked link leaves with its page, and must not take the keyboard along.
        if view.focus.contains_focused(window, cx) {
            window.focus(&self.editor_focus, cx);
        }
        let was_modal = view.windowed();
        let Some(replace) = view.window_navigation(&mut route, replace) else {
            cx.notify();
            return;
        };
        if was_modal || !view.modals.is_empty() {
            window.focus(&self.editor_focus, cx);
        }
        if replace {
            view.return_to = None;
            view.route = route;
            view.navigate();
            cx.notify();
            return;
        }
        let cached = view.push_route(route, cx);
        view.navigate();
        if cached {
            self.trim_ozma_cache();
        }
        cx.notify();
    }

    pub(super) fn ozma_reconcile(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.can_reconcile()) else { return };
        let ticket = view.ticket();
        let prompt = if view.parent.is_some() {
            super::view::dialog(
                "Return to Parent?".into(),
                "The server may have created this record. Check the reference list before creating another. The parent draft will be preserved.".into(),
                None,
                "Return",
            )
        } else {
            super::view::dialog(
                "Reload From Server?".into(),
                "This replaces the local draft with server data. No operation will be retried.".into(),
                None,
                "Reload",
            )
        };
        let answer = self.show_input_dialog(prompt, window, cx);
        cx.spawn(async move |wb, cx| {
            if !matches!(answer.await,Ok(r) if r.button==0) {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                if let Some(view) = wb.ozma.as_mut().filter(|v| v.can_reconcile() && v.ticket() == ticket) {
                    if view.parent.is_some() {
                        view.cancel_creation();
                        view.status = "Check the field's options for the new record before creating another.".into();
                        cx.notify();
                        return;
                    }
                    if view.route.metadata_only() {
                        view.leave_creation();
                    }
                    let request = view.load();
                    view.send(request);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn joined_cells_use_their_own_identity_even_without_update_rights() {
        let mut page = model::tests::response();
        let entity = json!({"schema":"crm","name":"deals"});
        page["info"]["mainEntity"] = json!({"entity":entity});
        page["result"]["rows"][0]["mainId"] = 42.into();
        page["result"]["rows"][0]["entityIds"]["1"]["id"] = 7.into();
        page["permissions"] = json!({});
        page["result"]["columnAttributes"] = json!([{"selectable":true,"row_link":{"action":{"schema":"crm","name":"open"}}},{},{"row_link":{"ref":{"name":"check"}}}]);
        let model = model::Model::parse(&page).unwrap();
        assert_eq!(model.main_id(0), Some(42));
        assert_eq!(model.selection_id(0, &entity), Some(7));
        assert_eq!(model.row_link(0).unwrap()["args"]["id"], 7);
        assert!(!model.rows[0][0].editable);
        page["result"]["columnAttributes"][0]["row_link"]["args"] = json!({"id":81});
        assert_eq!(model::Model::parse(&page).unwrap().row_link(0).unwrap()["args"]["id"], 81);
    }

    #[test]
    fn query_links_keep_explicit_arguments_and_creation_has_no_parent_id() {
        let link = json!({"ref":{"name":"detail"},"args":{"id":2}});
        assert_eq!(target(&link, "crm", Some(7)).unwrap()["args"], json!({"id":2}));
        assert_eq!(
            target(&json!({"ref":{"name":"customer"},"new":true}), "crm", Some(7)).unwrap(),
            json!({"schema":"crm","name":"customer","args":{},"new":true})
        );
    }
}
