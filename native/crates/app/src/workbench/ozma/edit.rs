//! Field and record commands. Callbacks carry the initiating view revision, never just a row index.
mod calendar;
pub(super) mod input;
mod note;
mod picker;
mod select;
mod source;
pub(super) use select::Selection;

pub(super) use calendar::Calendar;
pub(super) use picker::Picker;

use super::{Layout, Ticket, View, Workbench, model::Model, view::dialog};
use gpui::{Context, Window};
use serde_json::Value;

#[derive(Clone)]
struct FieldEdit {
    ticket: Ticket,
    row: Option<usize>,
    col: usize,
}

impl View {
    fn commit_field(&mut self, target: &FieldEdit, value: Value, label: Option<String>) -> Result<(), String> {
        if !self.matches(&target.ticket) {
            return Ok(());
        }
        let model = self.model.as_mut().ok_or("No view loaded.")?;
        let col = target.col;
        let row = match target.row {
            Some(row) => {
                model.patch(vec![(row, col, value)])?;
                row
            }
            None => {
                if self.layout == Layout::MultiSelect && model.rows.iter().enumerate().any(|(row, _)| !model.deleted(row) && model.value(row, col) == &value) {
                    return Err("This entry is already selected.".into());
                }
                let mut defaults = if self.layout == Layout::Timeline {
                    super::special::timeline_defaults(model, model.username.as_deref())
                } else {
                    vec![]
                };
                defaults.push((col, value));
                model.insert(&self.route.defaults, defaults)?
            }
        };
        if let Some(text) = label {
            model.set_label(row, col, text);
        }
        let incomplete = target.row.is_none() && model.incomplete(row);
        self.changed();
        if incomplete {
            self.detail = Some(row);
            self.status = "Complete the required fields before saving.".into();
        }
        Ok(())
    }

    fn remove_rows(&mut self, rows: &[usize]) -> Result<(), String> {
        let model = self.model.as_mut().ok_or("No view loaded.")?;
        if rows.iter().any(|&row| !model.can_delete(row)) {
            return Err("Selection includes read-only records.".into());
        }
        let mut rows = rows.to_vec();
        rows.sort_unstable();
        rows.dedup();
        for row in rows.into_iter().rev() {
            model.delete(row)?;
        }
        self.grid.selected.clear();
        self.detail = None;
        self.changed();
        Ok(())
    }
}

impl Workbench {
    pub(super) fn ozma_error(&mut self, message: impl Into<String>, cx: &mut Context<Self>) {
        if let Some(view) = &mut self.ozma {
            view.status = message.into();
            cx.notify();
        }
    }

    fn ozma_apply(&mut self, target: &FieldEdit, value: Value, label: Option<String>, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(view) = &mut self.ozma
        {
            if let Err(message) = view.commit_field(target, value, label) {
                view.status = message;
            }
            cx.notify();
        }
    }

    pub(super) fn ozma_patch(&mut self, changes: Vec<(usize, usize, Value)>, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle())
            && let Some(model) = &mut view.model
        {
            match model.patch(changes) {
                Ok(()) => view.changed(),
                Err(message) => view.status = message,
            }
            cx.notify();
        }
    }

    pub(super) fn ozma_insert(&mut self, prefill: Vec<(usize, Value)>, _: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle())
            && let Some(model) = &mut view.model
        {
            match model.insert(&view.route.defaults, prefill) {
                Ok(row) => {
                    view.detail = Some(row);
                    view.changed();
                }
                Err(message) => view.status = message,
            }
            cx.notify();
        }
    }

    pub(super) fn ozma_restore(&mut self, row: usize, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle())
            && let Some(model) = &mut view.model
        {
            model.restore(row);
            view.changed();
            cx.notify();
        }
    }

    pub(super) fn ozma_delete(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_delete_rows(vec![row], window, cx);
    }

    pub(super) fn ozma_delete_rows(&mut self, rows: Vec<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        let Some(model) = &view.model else { return };
        if rows.is_empty() || rows.iter().any(|&r| !model.can_delete(r) || model.deleted(r)) {
            return;
        }
        let ids = rows.iter().filter_map(|&r| model.main_id(r)).collect::<std::collections::BTreeSet<_>>();
        if ids.is_empty() {
            if let Err(message) = view.remove_rows(&rows) {
                view.status = message;
            }
            cx.notify();
            return;
        }
        let name = if ids.len() == 1 {
            format!("Record #{}", ids.first().unwrap())
        } else {
            format!("{} Records", ids.len())
        };
        let ticket = view.ticket();
        let title = view.route.target.as_ref().and_then(|t| t["name"].as_str()).unwrap_or(&view.title);
        let entity = format!("{}.{}", model.main["schema"].as_str().unwrap_or_default(), model.main["name"].as_str().unwrap_or_default());
        let mut records = ids.iter().take(8).map(|id| format!("#{id}")).collect::<Vec<_>>().join(", ");
        if ids.len() > 8 {
            records.push_str("…");
        }
        let mut prompt = dialog(
            format!("Mark {name} for Deletion?"),
            format!("{title} · {entity} · {records}\nChanges are staged until you save. All rows for the same record will be affected."),
            None,
            "Mark for Deletion",
        );
        prompt.icon = "warning";
        let answer = self.show_input_dialog(prompt, window, cx);
        cx.spawn(async move |wb, cx| {
            if !matches!(answer.await,Ok(result) if result.button==0) {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                if wb.workspace_trust.is_trusted()
                    && let Some(view) = wb.ozma.as_mut().filter(|v| v.matches(&ticket))
                {
                    if let Err(message) = view.remove_rows(&rows) {
                        view.status = message;
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn ozma_edit(&mut self, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_start_edit(Some(row), col, window, cx);
    }

    pub(super) fn ozma_add_field(&mut self, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_start_edit(None, col, window, cx);
    }

    fn ozma_start_edit(&mut self, row: Option<usize>, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.text_edit.is_some()) {
            if !view.apply_input(false) {
                window.focus(&view.input.focus, cx);
                cx.notify();
                return;
            }
            window.focus(&self.editor_focus, cx);
            cx.notify();
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        let Some(model) = &view.model else { return };
        let Some(cell) = model.field_cell(row, col).filter(|cell| cell.editable) else { return };
        if row.is_some_and(|r| model.deleted(r)) {
            return;
        }
        view.anchor = window.mouse_position();
        let target = FieldEdit { ticket: view.ticket(), row, col };
        match cell.kind["type"].as_str() {
            Some("bool") if !cell.nullable && row.is_some() => {
                let next = model.value(row.unwrap(), col) != true;
                self.ozma_apply(&target, next.into(), None, cx);
            }
            Some("bool" | "reference" | "enum") => self.ozma_begin_choices(target, window, cx),
            Some("array") if matches!(cell.kind["subtype"]["type"].as_str(), Some("enum" | "reference")) => self.ozma_begin_choices(target, window, cx),
            Some("date" | "datetime" | "localdatetime") => {
                view.calendar = Some(Calendar::new(target, model));
                window.focus(&self.editor_focus, cx);
                cx.notify();
            }
            _ => view.begin_input(target, &self.languages, &self.theme, window, cx),
        }
    }
}
