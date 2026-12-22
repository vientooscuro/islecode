//! Field and record commands. Callbacks carry the initiating view revision, never just a row index.
mod calendar;
pub(super) mod input;
mod note;
mod picker;
mod select;
pub(super) mod source;
pub(super) use select::Selection;

pub(super) use calendar::Calendar;
pub(super) use picker::Picker;

use super::{Layout, Ticket, View, Workbench, model::Model, view::dialog};
use gpui::{Context, Window};
use serde_json::Value;

#[derive(Clone)]
struct FieldEdit {
    ticket: Ticket,
    scope: usize,
    row: Option<usize>,
    col: usize,
}

// Only the field variant can reach insert, patch or a domain-bound lookup.
#[derive(Clone)]
enum Control {
    Field(FieldEdit),
    Argument { ticket: Ticket, scope: usize, index: usize },
}

impl Control {
    fn ticket(&self) -> Ticket {
        match self {
            Self::Field(edit) => edit.ticket,
            Self::Argument { ticket, .. } => *ticket,
        }
    }
}

impl View {
    fn commit_field(&mut self, target: &FieldEdit, value: Value, label: Option<String>, cx: &mut Context<Workbench>) -> Result<(), String> {
        if !self.matches(&target.ticket) {
            return Ok(());
        }
        let scope = target.scope;
        if !self.can_edit_at(scope) {
            return Err("This form is read-only.".into());
        }
        if let Some(row) = target.row {
            self.guard_related(scope, row, target.col)?;
        }
        let layout = self.layout_at(scope);
        let prefill = target.row.is_none().then(|| self.defaults_at(scope).clone());
        let model = self.model_at_mut(scope).ok_or("No view loaded.")?;
        let col = target.col;
        let row = match target.row {
            Some(row) => {
                model.patch(vec![(row, col, value)])?;
                row
            }
            None => {
                if layout == Layout::MultiSelect {
                    if !super::special::can_add_reference(model, col) {
                        return Err("This reference cannot be selected.".into());
                    }
                    // The insert template and individual join rows may have different domains.
                    if model.rows.iter().enumerate().any(|(row, cells)| {
                        cells[col].select_allowed && !model.deleted(row) && model.value(row, col) == &value
                    }) {
                        return Err("This entry is already selected.".into());
                    }
                }
                let mut defaults = if layout == Layout::Timeline {
                    super::special::timeline_defaults(model, model.username.as_deref())
                } else {
                    vec![]
                };
                defaults.push((col, value));
                model.insert(prefill.as_ref().unwrap(), defaults)?
            }
        };
        if let Some(text) = label {
            model.set_label(row, col, text);
        }
        let incomplete = target.row.is_none() && model.incomplete(row);
        self.changed_at(scope, [(row, Some(col))], cx);
        if incomplete {
            self.set_detail(scope, Some(row));
            self.status = "Complete the required fields before saving.".into();
        }
        Ok(())
    }

    pub(super) fn patch_at(
        &mut self, scope: usize, changes: Vec<(usize, usize, Value)>, labels: Vec<(usize, usize, String)>, cx: &mut Context<Workbench>,
    ) -> Result<(), String> {
        if !self.idle() || !self.can_edit_at(scope) {
            return Err("This view is read-only.".into());
        }
        for &(r, c, _) in &changes {
            self.guard_related(scope, r, c)?;
        }
        let cells = changes.iter().map(|(r, c, _)| (*r, Some(*c))).collect::<Vec<_>>();
        let model = self.model_at_mut(scope).ok_or("No view loaded.")?;
        model.patch(changes)?;
        for (row, col, label) in labels {
            model.set_label(row, col, label);
        }
        self.changed_at(scope, cells, cx);
        Ok(())
    }

    fn remove_rows(&mut self, scope: usize, rows: &[usize], cx: &mut Context<Workbench>) -> Result<(), String> {
        if !self.can_edit_at(scope) || self.dirty_children(scope, rows) {
            return Err("Save or discard the related changes before removing this record.".into());
        }
        let model = self.model_at_mut(scope).ok_or("No view loaded.")?;
        if rows.iter().any(|&row| !model.can_delete(row)) {
            return Err("Selection includes read-only records.".into());
        }
        let mut rows = rows.to_vec();
        rows.sort_unstable();
        rows.dedup();
        let existing = rows.iter().copied().filter(|&r| !model.is_new(r)).collect::<Vec<_>>();
        for &row in rows.iter().rev() {
            model.delete(row)?;
        }
        for &row in rows[existing.len()..].iter().rev() {
            self.nested.remove_draft(scope, row);
        }
        self.nested.reset_creation(scope);
        self.frames.remove_rows(scope, &rows, rows.get(existing.len()).copied());
        if let Some((_, grid)) = self.grid_data(scope) {
            grid.clear_selection();
        }
        self.set_detail(scope, None);
        self.changed_at(scope, existing.into_iter().map(|r| (r, None)), cx);
        Ok(())
    }
}

impl Workbench {
    pub(super) fn ozma_error(&mut self, message: impl Into<String>, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut() {
            view.status = message.into();
            cx.notify();
        }
    }

    pub(super) fn ozma_edit_argument(&mut self, scope: usize, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.can_filter(scope) && v.filters_open()) else { return };
        let Some(args) = view.arguments_at(scope).filter(|args| args.allows(index)) else { return };
        let kind = args.fields[index].kind();
        let picker = matches!(kind["type"].as_str(), Some("reference" | "enum" | "bool"))
            || (kind["type"] == "array" && matches!(kind["subtype"]["type"].as_str(), Some("reference" | "enum")));
        let calendar = matches!(kind["type"].as_str(), Some("date" | "datetime" | "localdatetime"));
        view.anchor = window.mouse_position();
        let target = Control::Argument { ticket: view.ticket(), scope, index };
        if picker || calendar {
            view.leave_argument_input();
        }
        if picker {
            self.ozma_begin_choices(target, window, cx);
        } else if calendar {
            view.calendar = Calendar::new(target, view);
            window.focus(&self.editor_focus, cx);
            cx.notify();
        } else {
            view.type_argument(scope, index, window, cx);
        }
    }

    fn ozma_control_value(&mut self, target: &Control, value: Value, label: Option<String>, cx: &mut Context<Self>) {
        match target {
            Control::Field(field) => self.ozma_apply(field, value, label, cx),
            Control::Argument { ticket, scope, index } => {
                if self.workspace_trust.is_trusted()
                    && let Some(view) = self.ozma.as_mut().filter(|v| v.ticket() == *ticket && v.filters_open())
                    && let Some(arg) = view.model_at_mut(*scope).and_then(|m| m.arguments.as_mut()).and_then(|a| a.fields.get_mut(*index))
                {
                    let name = arg.name.clone();
                    if let (Some(id), Some(label)) = (value.as_i64(), label) {
                        arg.names.insert(id, label);
                    }
                    view.calendar = None;
                    view.update_argument(*scope, &name, value, cx);
                    cx.notify();
                }
            }
        }
    }

    fn ozma_apply(&mut self, target: &FieldEdit, value: Value, label: Option<String>, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(view) = self.ozma.as_mut()
        {
            if let Err(message) = view.commit_field(target, value, label, cx) {
                view.status = message;
            }
            cx.notify();
        }
    }

    pub(super) fn ozma_patch(&mut self, scope: usize, changes: Vec<(usize, usize, Value)>, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle())
            && view.can_edit_at(scope)
        {
            if let Err(message) = view.patch_at(scope, changes, Vec::new(), cx) {
                view.status = message;
            }
            cx.notify();
        }
    }

    pub(super) fn ozma_insert(&mut self, prefill: Vec<(usize, Value)>, _: &mut Window, cx: &mut Context<Self>) {
        self.ozma_insert_at(0, prefill, cx);
    }

    pub(super) fn ozma_insert_at(&mut self, scope: usize, prefill: Vec<(usize, Value)>, cx: &mut Context<Self>) {
        self.ozma_insert_row(scope, cx, |model, defaults| model.insert(&defaults, prefill));
    }

    pub(super) fn ozma_insert_row(&mut self, scope: usize, cx: &mut Context<Self>, insert: impl FnOnce(&mut Model, Value) -> Result<usize, String>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.can_edit_at(scope)) else {
            return;
        };
        let defaults = view.defaults_at(scope).clone();
        let Some(model) = view.model_at_mut(scope) else { return };
        let result = if model.blank {
            model.blank = false;
            Ok(0)
        } else {
            insert(model, defaults)
        };
        match result {
            Ok(row) => {
                view.set_detail(scope, Some(row));
                view.changed_at(scope, [], cx);
            }
            Err(message) => view.status = message,
        }
        cx.notify();
    }

    pub(super) fn ozma_restore(&mut self, scope: usize, row: usize, cx: &mut Context<Self>) {
        if self.workspace_trust.is_trusted()
            && let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.can_edit_at(scope))
            && let Some(model) = view.model_at_mut(scope)
        {
            model.restore(row);
            view.changed_at(scope, [(row, None)], cx);
            cx.notify();
        }
    }

    pub(super) fn ozma_delete_rows(&mut self, rows: Vec<usize>, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_delete_at(0, rows, window, cx);
    }

    pub(super) fn ozma_delete_at(&mut self, scope: usize, rows: Vec<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        let Some(model) = view.model_at(scope).filter(|m| view.can_edit_at(scope) && !m.blank) else {
            return;
        };
        if rows.is_empty() || rows.iter().any(|&r| !model.can_delete(r) || model.deleted(r)) {
            return;
        }
        let ids = rows.iter().filter_map(|&r| model.main_id(r)).collect::<std::collections::BTreeSet<_>>();
        if ids.is_empty() {
            if let Err(message) = view.remove_rows(scope, &rows, cx) {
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
        let title = super::model::label(&model.attrs["title"])
            .or_else(|| view.route.target.as_ref().and_then(|t| t["name"].as_str()))
            .unwrap_or(&view.title);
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
                    if let Err(message) = view.remove_rows(scope, &rows, cx) {
                        view.status = message;
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn ozma_edit_at(&mut self, scope: usize, row: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_start_edit(scope, Some(row), col, window, cx);
    }

    pub(super) fn ozma_add_field(&mut self, scope: usize, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.ozma_start_edit(scope, None, col, window, cx);
    }

    fn ozma_start_edit(&mut self, scope: usize, row: Option<usize>, col: usize, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.text_edit.is_some()) {
            if !view.apply_input(false, cx) {
                window.focus(&view.input.focus, cx);
                cx.notify();
                return;
            }
            view.follow_edited_cell(scope, row, col, cx);
            window.focus(&self.editor_focus, cx);
            cx.notify();
        }
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        view.anchor = window.mouse_position();
        let Some(model) = view.model_at(scope).filter(|_| view.can_edit_at(scope)) else {
            return;
        };
        if model.field_cell(row, col).is_none_or(|cell| !cell.editable) {
            return;
        }
        if row.is_none() && view.layout_at(scope) == Layout::MultiSelect && !super::special::can_add_reference(model, col) {
            return;
        }
        if row.is_some_and(|r| model.deleted(r) || model.control(r, col) == "iframe") {
            return;
        }
        view.field = row.map(|row| (scope, row, col));
        let Some(model) = view.model_at(scope) else { return };
        let Some(cell) = model.field_cell(row, col) else { return };
        let target = FieldEdit {
            scope,
            ticket: view.ticket(),
            row,
            col,
        };
        let form = view.layout_at(scope) == Layout::Form || view.detail_at(scope).is_some();
        match cell.kind["type"].as_str() {
            // A form's checkbox toggles as well. Its Clear button brings the empty value back.
            Some("bool") if row.is_some() && if form { view.design.native() } else { !cell.nullable } => {
                let next = model.value(row.unwrap(), col) != true;
                self.ozma_apply(&target, next.into(), None, cx);
            }
            Some("bool" | "reference" | "enum") => self.ozma_begin_choices(Control::Field(target), window, cx),
            Some("array") if matches!(cell.kind["subtype"]["type"].as_str(), Some("enum" | "reference")) => self.ozma_begin_choices(Control::Field(target), window, cx),
            Some("date" | "datetime" | "localdatetime") => {
                view.calendar = Calendar::new(Control::Field(target), view);
                window.focus(&self.editor_focus, cx);
                cx.notify();
            }
            _ => view.begin_input(target, &self.languages, &self.theme, window, cx),
        }
    }
}
