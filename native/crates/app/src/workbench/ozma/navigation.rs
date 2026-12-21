//! Only named UserViews and explicit HTTP(S) navigation. A CRM value cannot run an editor command.
use super::{Layout, PageQuery, View, Workbench, model};
use crate::settings_editor::validation::js_string_to_number;
use crate::workbench::opener::{OpenOptions, Target};
use gpui::{Context, Window};
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Route {
    pub target: Option<Value>,
    pub args: Value,
    pub defaults: Value,
    pub create: bool,
    pub query: PageQuery,
}

pub(super) struct Location {
    route: Route,
    layout: Layout,
    grid: Option<Box<super::table::SavedGrid>>,
    related: super::nested::Nested,
}

pub(super) fn with_id(link: &Value, id: Option<impl Into<Value>>) -> Value {
    let mut link = link.clone();
    if let Some(id) = id
        && link.is_object()
        && link["new"] != true
        && link.get("href").is_none()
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
    pub(super) fn home_schema(&self) -> &str {
        self.route.target.as_ref().and_then(|target| target["schema"].as_str()).unwrap_or(&self.schema)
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
        let Some(place) = self.history.pop() else { return false };
        self.grid.columns = Default::default();
        self.route = place.route;
        self.nested = place.related;
        self.return_to = Some((place.layout, place.grid));
        true
    }

    // UserView.vue::redirectOnInsert applies only to a creation route and a single insert.
    pub(super) fn after_create(&mut self, created: Option<i64>) {
        let Some(id) = created else {
            self.restore_location();
            return;
        };
        let custom = self.model.as_ref().and_then(|m| m.attrs.get("post_create_link"));
        let redirect = custom
            .filter(|l| l["new"] != true && l.get("action").is_none() && l.get("href").is_none())
            .and_then(|link| target(link, self.home_schema(), Some(id)));
        if let Some(target) = redirect.or_else(|| {
            let current = self.route.target.as_ref()?;
            Some(json!({"schema":current["schema"],"name":current["name"],"args":{"id":id}}))
        }) {
            self.route = Route {
                args: target["args"].clone(),
                target: Some(target),
                ..Route::default()
            };
        } else {
            self.restore_location();
        }
    }

    fn navigate(&mut self) {
        self.frames.clear();
        self.search = Default::default();
        self.grid.filter.clone_from(&self.route.query.search);
        self.reset_input();
        if self.return_to.is_none() {
            self.nested = Default::default();
        }
        self.model = None;
        self.grid.columns = Default::default();
        self.calendar = None;
        self.detail = None;
        self.status.clear();
        self.revision += 1;
        let request = self.load();
        self.send(request);
    }
}

impl Workbench {
    pub(super) fn ozma_back(&mut self, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && !v.dirty())
            && view.restore_location()
        {
            view.navigate();
            cx.notify();
        }
    }

    // TableCell.vue resolves attrToLinkRef against currentValue, including pending edits.
    pub(super) fn ozma_cell_link(&mut self, scope: usize, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(model) = self
            .ozma
            .as_ref()
            .and_then(|view| view.model_at(scope))
            .filter(|model| row < model.rows.len() && col < model.columns.len())
        else {
            return;
        };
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
        let link = with_id(model.attr(row, col, "link"), id);
        self.ozma_link_at(scope, link, None, window, cx);
    }

    pub(super) fn ozma_link(&mut self, link: Value, row: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_link_at(0, link, row, window, cx);
    }

    pub(super) fn ozma_link_at(&mut self, scope: usize, link: Value, row: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.allows_actions_at(scope)) else { return };
        if let Some(href) = link["href"].as_str().or_else(|| link.as_str()) {
            if url::Url::parse(href).is_ok_and(|url| matches!(url.scheme(), "https" | "http") && url.username().is_empty() && url.password().is_none()) {
                drop(self.open_link(Target::Text(href.into()), OpenOptions::default(), window, cx));
            } else {
                self.ozma_error("Only HTTP and HTTPS links are supported.", cx);
            }
            return;
        }
        if link["action"].is_object() {
            let mut actions = Vec::new();
            model::buttons(&link, None, &mut actions);
            if let Some(action) = actions.pop() {
                self.ozma_action_dialog(action, window, cx);
            }
            return;
        }
        if view.dirty() {
            self.ozma_error("Save or discard changes before opening another view.", cx);
            return;
        }
        let args_id = row.and_then(|r| view.model_at(scope)?.main_id(r));
        let Some(target) = target(&link, view.home_at(scope), args_id) else {
            self.ozma_error("Unsupported UserView link.", cx);
            return;
        };
        let route = Route {
            create: target["new"] == true,
            query: PageQuery::default(),
            defaults: link.get("default_values").unwrap_or(&link["defaultValues"]).clone(),
            args: target["args"].clone(),
            target: Some(target),
        };
        let grid = view.model.as_ref().map(|m| view.grid.remember(m, view.detail));
        view.remember_related();
        let mut related = std::mem::take(&mut view.nested);
        related.clear_pages();
        view.history.push(Location {
            route: std::mem::replace(&mut view.route, route),
            layout: view.layout,
            grid,
            related,
        });
        view.return_to = None;
        view.navigate();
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
                    if view.route.create {
                        view.restore_location();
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
