//! Explicit exports live on the same command channel as edits. The extension
//! owns the save dialog and bytes. No link or iframe can choose a file.
use super::{Model, Phase, View, Workbench, buttons::ButtonTicket, model};
use gpui::Context;
use serde_json::{Value, json};

impl Model {
    pub(super) fn offers_csv(&self) -> bool {
        self.export_to_csv && self.attrs["soft_disabled"] != true
    }

    fn csv_filename(&self) -> String {
        let title = model::label(&self.attrs["title"]).unwrap_or("UserView");
        let mut stem = String::new();
        for c in title.trim().chars() {
            if stem.len() + c.len_utf8() > 160 {
                break;
            }
            stem.push(if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c });
        }
        let stem = stem.trim_matches([' ', '.']);
        if stem.is_empty() { "UserView.csv".into() } else { format!("{stem}.csv") }
    }
}

impl View {
    pub(super) fn allow_csv(&self, model: &Model) -> bool {
        model.offers_csv()
            && self.parent.is_none()
            && !self.route.metadata_only()
            && self.allows_actions_at(model.scope)
            && self.target_at(model.scope).is_none_or(|t| t["new"] != true)
            && self.detail_at(model.scope).is_none()
    }

    fn csv_request(&self, model: &Model, selected: bool) -> Result<Value, &'static str> {
        let scope = model.scope;
        if self.dirty() {
            return Err("Save or discard changes before exporting.");
        }
        let grid = self.grid_at(scope);
        let query = self.query_at(scope);
        if grid.pending_search || grid.filter.trim() != query.search || grid.failed.is_some() {
            return Err("Apply the search or reload the view before exporting.");
        }
        let mut request = json!({
            "type":"export", "format":"csv", "filename":model.csv_filename(), "args":self.args_at(scope)
        });
        if let Some(target) = self.target_at(scope) {
            request["target"] = target.clone();
        }
        if !query.search.is_empty() {
            request["search"] = Value::String(query.search.clone());
        }
        if !query.filters.is_empty() {
            request["filters"] = super::arguments::Filter::request(&query.filters);
        }
        if selected {
            request["selection"] = model.csv_selection(&grid.selected)
                .ok_or("The selected rows need unique, readable IDs. Clear the selection to export all rows.")?;
        }
        Ok(request)
    }

    pub(super) fn export(&mut self, request: Value, reload: bool) -> Value {
        self.phase = Phase::Exporting { ticket: self.ticket(), reload };
        request
    }

    pub(super) fn file_allowed(&self) -> bool {
        matches!(self.phase, Phase::Exporting { ticket, .. } if ticket == self.ticket())
            && self.visible() && !self.uncertain && self.parent.is_none()
    }
}

impl Workbench {
    pub(super) fn ozma_export_csv(&mut self, ticket: ButtonTicket, scope: usize, selected: bool, cx: &mut Context<Self>) {
        let Some(view) = self.ozma_button_view(ticket) else { return };
        let Some(model) = view.model_at(scope).filter(|m| view.allow_csv(m) && view.scope_available(scope)) else { return };
        if selected == view.grid_at(scope).selected.is_empty() {
            return;
        }
        let request = view.csv_request(model, selected);
        let Some(view) = self.ozma.as_mut() else { return };
        match request {
            Ok(request) => {
                view.status.clear();
                let message = view.export(request, false);
                view.send(message);
            }
            Err(error) => view.status = error.into(),
        }
        cx.notify();
    }

    // OzmaCRM links.ts::attrToDocumentLink submits staged changes first.
    // Only a button resolved on this tab may enter this path.
    pub(super) fn ozma_document(&mut self, scope: usize, mut link: Value, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.parent.is_none() && v.allows_actions_at(scope)) else { return };
        if view.route.metadata_only() || view.target_at(scope).is_some_and(|t| t["new"] == true) {
            self.ozma_error("Save the new record before generating a document.", cx);
            return;
        }
        let mut request = json!({
            "type":"export", "format":"document",
            "document_template":link["document_template"].take(),
            "args":link.get_mut("args").map(Value::take).unwrap_or_else(|| json!({})),
        });
        if let Some(name) = link.get_mut("filename") {
            request["filename"] = name.take();
        }
        self.ozma_submit(Some(super::AfterSave::Document(request)), cx);
        cx.notify();
    }
}
