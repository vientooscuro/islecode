//! The Islands Variables and Watch menus reuse the upstream edit, memory, watch and data
//! breakpoint handlers. Only an explicit print enters the REPL.

use gpui::{Bounds, Context, MouseDownEvent, Pixels, PromptLevel, Window};

use super::super::debug_memory::VIEW_MEMORY_ID;
use super::super::debug_variables::SortBy;
use super::value::{self, FORMATS, Format};
use super::{ClipboardItem, LLDB_PRINT, LLDB_RAW, Outcome, Variable, VariableMenuRow, Workbench, WATCH_VIEW};
use crate::main_thread_quick_open::Owner;
use crate::menus::MenuAction;
use crate::nls::localize_key;
use crate::quick_input::{Event, Kind, QuickInput, Severity};

#[cfg(test)]
mod tests;

const COPY: &str = "islecode.debug.copyVariable";
const PATH: &str = "islecode.debug.copyVariablePath";
const COPY_WATCH: &str = "debug.copyWatchExpression";
const EDIT: &str = "islecode.debug.editVariable";
const SUMMARY: &str = "islecode.debug.editSummaryFormat";
const WATCH: &str = "islecode.debug.watchVariable";
const MEMORY: &str = "islecode.debug.viewVariableMemory";
const TYPES: &str = "islecode.debug.showTypes";
const RAW: &str = "islecode.debug.showRawValues";
const HELP: &str = "islecode.debug.variableHelp";
const ADD: &str = "workbench.debug.viewlet.action.addWatchExpression";
const DELETE: &str = "debug.removeWatchExpression";
const RENAME: &str = "debug.renameWatchExpression";
const SORT: &[(&str, &str, SortBy)] = &[
    ("islecode.debug.sort.declaration", "Declaration Order", SortBy::Declaration),
    ("islecode.debug.sort.name", "Name", SortBy::Name),
    ("islecode.debug.sort.type", "Type", SortBy::Type),
    ("islecode.debug.sort.value", "Value", SortBy::Value),
];

fn item(id: &str, label: &str, enabled: bool, checked: bool) -> MenuAction {
    MenuAction::Command { id: id.into(), title: localize_key(None, label).into_owned(), enabled, checked, alt: None }
}

fn submenu(title: &str, actions: Vec<MenuAction>) -> MenuAction {
    MenuAction::Submenu { title: localize_key(None, title).into_owned(), actions, checked: false }
}

fn label(name: &str) -> String {
    let mut short: String = name.chars().take(30).map(|c| if c.is_control() { ' ' } else { c }).collect();
    if name.chars().nth(30).is_some() {
        short.push('…');
    }
    short
}

impl Workbench {
    pub(in crate::workbench) fn islands_variable_menu(&self) -> bool {
        self.debug.focused_session().is_some_and(|s| self.lldb_session(s) && !s.no_debug() && !s.terminated && !s.exited)
    }

    pub(in crate::workbench) fn show_tree_variable_menu(&mut self, key: &str, row: VariableMenuRow, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.islands_variable_menu() {
            cx.stop_propagation();
            self.debug_view.variables.menu_key = Some(key.to_owned());
            self.debug_view.focused_row = Some(key.to_owned());
            cx.notify();
        }
        self.show_variable_menu(row, Bounds::new(event.position, Default::default()), window, cx);
    }

    pub(in crate::workbench) fn show_variable_pane_menu(&mut self, watch: bool, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.islands_variable_menu() {
            return;
        }
        cx.stop_propagation();
        self.debug_view.menu_variable = None;
        self.debug_view.data_breakpoint_info = None;
        let options = &mut self.debug_view.variables;
        options.menu_serial = options.menu_serial.wrapping_add(1);
        options.menu_key = Some(if watch { "watch/" } else { "scope/" }.into());
        let context = self.key_context(window);
        let actions = self.islands_variable_actions(None, Vec::new());
        self.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
    }

    fn row_value<'a>(&'a self, row: &'a VariableMenuRow) -> Option<&'a Variable> {
        match row {
            VariableMenuRow::Variable { variable, session, .. } | VariableMenuRow::WatchVariable { variable, session, .. } => {
                (self.debug.focus.session.as_ref() == Some(session)).then_some(variable)
            }
            VariableMenuRow::WatchExpression { id, name } => self.debug.watch_values.get(id).filter(|v| v.name == *name),
        }
    }

    fn island_row(&self) -> Option<(String, VariableMenuRow)> {
        let key = self.debug_view.variables.menu_key.as_ref()?;
        if !self.islands_variable_menu() || self.debug.focus.frame.is_none() {
            return None;
        }
        Some((key.clone(), self.tree_element(key)?))
    }

    fn watch_menu(&self) -> bool {
        self.debug_view.variables.menu_key.as_deref().is_some_and(|key| key.starts_with("watch/"))
    }

    fn editable_value(&self, row: &VariableMenuRow) -> bool {
        let Some(value) = self.row_value(row).filter(|v| !v.error && !v.is_lazy()) else { return false };
        if matches!(row, VariableMenuRow::WatchExpression { .. }) {
            return self.debug.focused_session().is_some_and(|s| s.capabilities["supportsSetExpression"] == true)
                && !value.presentation_hint["attributes"].as_array().is_some_and(|flags| flags.iter().any(|flag| flag == "readOnly"));
        }
        self.can_set_variable_value(value)
    }

    pub(super) fn islands_variable_actions(&self, row: Option<&VariableMenuRow>, extra: Vec<MenuAction>) -> Vec<MenuAction> {
        let state = &self.debug_view.variables;
        let key = state.menu_key.as_deref().unwrap_or_default();
        let watch = self.watch_menu();
        let root = matches!(row, Some(VariableMenuRow::WatchExpression { .. }));
        let variable = row.and_then(|r| self.row_value(r)).filter(|_| self.debug.focus.frame.is_some());
        let name = variable.map(|v| v.name.as_str()).or_else(|| match row {
            Some(VariableMenuRow::WatchExpression { name, .. }) => Some(name.as_str()),
            _ => None,
        }).unwrap_or("variable");
        let name = label(name);
        let path = variable.and_then(|v| self.variable_path(key, v));
        let format = variable.and_then(|v| self.variable_choice(key, v)).unwrap_or(&Format::Automatic);
        let writable = self.repl_writable();
        let trusted = self.workspace_trust.is_trusted();
        let can_read = self.debug.focused_session().is_some_and(|s| s.capabilities["supportsReadMemoryRequest"] == true)
            && variable.is_some_and(|v| v.memory_reference.as_deref().is_some_and(|r| !r.is_empty()));
        let mut actions = vec![
            item(LLDB_PRINT, &format!("Print Description of \"{name}\""), writable && path.is_some(), false),
            item(COPY, "Copy", variable.is_some_and(|v| !state.formats.value(key).unwrap_or(&v.value).is_empty()), false),
        ];
        if root {
            actions.push(item(COPY_WATCH, "Copy Expression", true, false));
        } else if path.is_some() {
            actions.push(item(PATH, "Copy as Expression", true, false));
        }
        if path.is_some() {
            let mut formats = Vec::new();
            for (id, title, option) in FORMATS {
                if matches!(option, Format::Number("d") | Format::Number("B") | Format::Raw) {
                    formats.push(MenuAction::Separator);
                }
                formats.push(item(id, title, writable || *option == Format::Automatic, option == format));
            }
            formats.push(MenuAction::Separator);
            formats.push(item(LLDB_RAW, "Print Raw Value", writable, false));
            actions.push(submenu("View Value As", formats));
        } else {
            actions.push(item("islecode.debug.format.auto", "View Value As", false, false));
        }
        actions.extend([
            MenuAction::Separator,
            item(EDIT, "Edit Value…", trusted && row.is_some_and(|r| self.editable_value(r)), false),
            item(SUMMARY, "Edit Summary Format…", writable && path.is_some(), matches!(format, Format::Summary(_))),
            MenuAction::Separator,
            item(ADD, "Add Expression…", true, false),
        ]);
        if root {
            actions.push(item(RENAME, "Edit Expression…", true, false));
        }
        actions.extend([
            item(DELETE, "Delete Expression", root, false),
            MenuAction::Separator,
            item(WATCH, &format!("Watch \"{name}\""), trusted && !root && path.is_some(), false),
            item(MEMORY, &format!("View Memory of \"{name}\""), can_read, false),
        ]);
        // Keep debugger contributions and the adapter's supported data breakpoint actions.
        let extra = extra.into_iter().filter(|action| match action {
            MenuAction::Command { id, .. } => !matches!(id.as_str(), "debug.setVariable" | "debug.setWatchExpression" | COPY_WATCH |
                "workbench.debug.viewlet.action.copyValue" | "debug.copyEvaluatePath" | "debug.addToWatchExpressions" | ADD | DELETE | RENAME | VIEW_MEMORY_ID),
            MenuAction::Separator => false,
            MenuAction::Submenu { .. } => true,
        }).collect::<Vec<_>>();
        if !extra.is_empty() {
            actions.extend([MenuAction::Separator, submenu("More Actions", extra)]);
        }
        let order = if watch { state.watch_sort } else if self.xcode_split() { state.sort } else { state.sidebar_sort };
        let sort = SORT.iter().map(|(id, title, choice)| {
            let title = if watch && *choice == SortBy::Declaration { "Expression Order" } else { title };
            item(id, title, true, *choice == order)
        }).collect();
        actions.extend([
            MenuAction::Separator,
            item(TYPES, "Show Types", true, state.types),
            item(RAW, "Show Raw Values", writable || self.raw_variables(), self.raw_variables()),
            submenu("Sort By", sort),
            MenuAction::Separator,
            item(HELP, "Debug Area Help", true, false),
        ]);
        actions
    }

    pub(super) fn variable_print_command(&self, command: &str) -> Option<String> {
        if !self.repl_writable() {
            return None;
        }
        if self.debug_view.variables.menu_key.is_none() {
            return Some(format!("{command} {}", self.lldb_menu_path()?));
        }
        let (key, row) = self.island_row()?;
        let variable = self.row_value(&row)?;
        let path = self.variable_path(&key, variable)?;
        // A synthetic index in a Swift dictionary is a debugger path, not a Swift subscript.
        let command = if command == "po" && variable.evaluate_name.is_none() && path.contains('[') {
            "frame variable -O --"
        } else {
            command
        };
        Some(format!("{command} {path}"))
    }

    fn copy_variable(&self, key: &str, variable: &Variable, cx: &mut Context<Self>) {
        let value = self.debug_view.variables.formats.value(key).unwrap_or(&variable.value);
        cx.write_to_clipboard(ClipboardItem::new_string(value.to_owned()));
    }

    pub(super) fn copy_selected_variable(&self, window: &Window, cx: &mut Context<Self>) -> bool {
        let Some(row) = self.focused_tree_element(true, window) else { return false };
        if let Some(variable) = self.row_value(&row) {
            self.copy_variable(self.debug_view.selected.as_deref().unwrap_or_default(), variable, cx);
        }
        true
    }

    pub(super) fn register_islands_variable_commands(&mut self) {
        for (id, _, sort) in SORT {
            self.commands.register(*id, move |wb, _, _, cx| {
                if wb.islands_variable_menu() && wb.debug_view.variables.menu_key.is_some() {
                    wb.change_variable_sort(wb.watch_menu(), *sort, cx);
                }
                Outcome::done()
            });
        }
        for (id, _, format) in FORMATS {
            self.commands.register(*id, move |wb, _, window, cx| {
                if let Some((key, row)) = wb.island_row() && let Some(value) = wb.row_value(&row).cloned() {
                    wb.set_variable_format(key, &value, format.clone(), window, cx);
                }
                Outcome::done()
            });
        }
        self.commands.register(TYPES, |wb, _, _, cx| {
            if wb.islands_variable_menu() {
                wb.debug_view.variables.types ^= true;
                cx.notify();
            }
            Outcome::done()
        });
        self.commands.register(RAW, |wb, _, _, cx| {
            if wb.islands_variable_menu() && wb.debug_view.variables.menu_key.is_some() && (wb.repl_writable() || wb.raw_variables()) {
                wb.toggle_raw_variables(cx);
            }
            Outcome::done()
        });
        self.commands.register(COPY, |wb, _, _, cx| {
            if let Some((key, row)) = wb.island_row() && let Some(variable) = wb.row_value(&row) {
                wb.copy_variable(&key, variable, cx);
            }
            Outcome::done()
        });
        self.commands.register(PATH, |wb, _, _, cx| {
            let Some((key, row)) = wb.island_row() else { return Outcome::done() };
            if let Some(path) = wb.row_value(&row).and_then(|v| wb.variable_path(&key, v)) {
                cx.write_to_clipboard(ClipboardItem::new_string(path));
            }
            Outcome::done()
        });
        self.commands.register(EDIT, |wb, _, window, cx| {
            if wb.workspace_trust.is_trusted() && let Some((_, row)) = wb.island_row() && wb.editable_value(&row) {
                let id = if matches!(row, VariableMenuRow::Variable { .. }) { "debug.setVariable" } else { "debug.setWatchExpression" };
                return wb.execute_command(id, vec![wb.tree_element_argument(&row)], window, cx);
            }
            Outcome::done()
        });
        self.commands.register(MEMORY, |wb, _, window, cx| {
            if let Some((_, row)) = wb.island_row() && wb.debug.focused_session().is_some_and(|s| s.capabilities["supportsReadMemoryRequest"] == true) {
                return wb.execute_command(VIEW_MEMORY_ID, vec![wb.tree_element_argument(&row)], window, cx);
            }
            Outcome::done()
        });
        self.commands.register(WATCH, |wb, _, window, cx| {
            if !wb.workspace_trust.is_trusted() {
                return Outcome::done();
            }
            let Some((key, row)) = wb.island_row() else { return Outcome::done() };
            let Some(path) = wb.row_value(&row).and_then(|v| wb.variable_path(&key, v)) else { return Outcome::done() };
            if !wb.debug.model.watch_expressions.iter().any(|watch| watch.name == path) {
                wb.debug.model.add_watch_expression(&path);
                wb.store_debug_model();
                wb.refresh_focus(window, cx);
            }
            if wb.xcode_split() {
                wb.debug_view.variables.expressions = true;
                if let Some(focus) = wb.debug_view.list_focus.get(WATCH_VIEW) {
                    window.focus(focus, cx);
                }
                wb.scrollable_handle(WATCH_VIEW).scroll_to_bottom();
            }
            cx.notify();
            Outcome::done()
        });
        self.commands.register(SUMMARY, |wb, _, window, cx| {
            if let Some((key, row)) = wb.island_row() && let Some(variable) = wb.row_value(&row)
                && let Some(path) = wb.variable_path(&key, variable)
            {
                let current = match wb.variable_choice(&key, variable) {
                    Some(Format::Summary(text)) => text.clone(),
                    _ => String::new(),
                };
                wb.edit_summary(path, current, window, cx);
            }
            Outcome::done()
        });
        self.commands.register(HELP, |_, _, window, cx| {
            let detail = localize_key(None, "Pause to inspect a frame. Use View Value As for one variable, or Show Raw Values to bypass summaries. Choose Automatic to reset a format.\n\nIn Edit Summary Format, use ${var.name} for a field, ${var.count%x} for hex or ${svar%#} for the number of children. Clear the field to reset it.\n\nAdd Expression opens Watch. Enter saves and evaluates the expression. Escape cancels.");
            drop(crate::dialog::show_message_box(window, crate::dialog::InTests::Refuse, PromptLevel::Info,
                &localize_key(None, "Debug Area Help"), Some(&detail), &[&localize_key(None, "OK")], None, cx));
            Outcome::done()
        });
    }

    fn edit_summary(&mut self, path: String, current: String, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, Kind::InputBox);
        input.title = Some(format!("Edit Summary Format for \"{}\"", label(&path)));
        input.placeholder = Some("Name: ${var.name} · Count: ${svar%#}".into());
        input.prompt = Some("Use ${var.field}, ${var.field%x} or ${svar%#}. Leave blank to reset.".into());
        input.input_box.set_value(current);
        let serial = self.debug_view.variables.menu_serial;
        let (sender, receiver) = futures::channel::oneshot::channel();
        let id = self.quick_inputs.add(input, Owner::Debug(Some(sender)));
        self.debug_view.variables.summary_input = Some(id);
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let Ok(Some(text)) = receiver.await else { return };
            let _ = wb.update_in(cx, |wb, window, cx| {
                if serial != wb.debug_view.variables.menu_serial {
                    return;
                }
                let Some((key, row)) = wb.island_row() else { return };
                let Some(variable) = wb.row_value(&row).cloned() else { return };
                if wb.variable_path(&key, &variable).as_ref() != Some(&path) || value::validate_summary(&text).is_err() {
                    return;
                }
                let format = if text.trim().is_empty() { Format::Automatic } else { Format::Summary(text) };
                wb.set_variable_format(key, &variable, format, window, cx);
            });
        }).detach();
    }

    pub(in crate::workbench) fn reject_summary_input(&mut self, id: i64, event: &Event, cx: &mut Context<Self>) -> bool {
        if self.debug_view.variables.summary_input != Some(id) {
            return false;
        }
        if matches!(event, Event::Hide) {
            self.debug_view.variables.summary_input = None;
            return false;
        }
        let Some(input) = self.quick_inputs.get_mut(id) else { return false };
        let error = value::validate_summary(&input.input_box.value).err();
        input.validation_message = error.map(str::to_owned);
        input.severity = if error.is_some() { Severity::Error } else { Severity::Ignore };
        cx.notify();
        error.is_some() && matches!(event, Event::Accept(_))
    }
}
