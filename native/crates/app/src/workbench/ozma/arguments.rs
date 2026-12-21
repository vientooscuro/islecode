//! OzmaCRM ArgumentEditor.vue, form_modes.ts and UserView.vue::applyUpdatedArguments.
//! A filter belongs to a query. It never owns a row binding or a transaction.
mod render;

use super::{Layout, Model, View, Workbench, model, navigation, pages::PageMove};
use crate::contextkey::truthy;
use chrono::{DateTime, SecondsFormat};
use gpui::{Context, Task, UniformListScrollHandle, Window};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

pub(super) struct Argument {
    pub name: String,
    caption: String,
    pub info: Value,
    pub attrs: Value,
    pub value: Option<Value>,
    pub names: BTreeMap<i64, String>,
    display: String,
}

impl Argument {
    pub fn kind(&self) -> &Value {
        &self.info["argType"]
    }

    fn default_value(&self) -> Option<&Value> {
        self.info
            .get("defaultValue")
            .or_else(|| (self.info["optional"] == true).then_some(&Value::Null))
    }

    pub fn nullable(&self) -> bool {
        self.default_value().is_some()
    }

    pub fn source(&self, home: &str) -> Result<Value, &'static str> {
        let field = self.kind();
        let array = field["type"] == "array";
        let kind = if array { &field["subtype"] } else { field };
        if kind["type"] != "reference" || !kind["entity"].is_object() {
            return Err("Missing reference entity.");
        }
        // FormControl.vue::inputType. Arguments are not bound to a referencing field.
        let mut source = json!({"entity":kind["entity"]});
        for key in ["options_view", "entries_view", "constraint_view"].into_iter().take(if array { 1 } else { 3 }) {
            let link = &self.attrs[key];
            if !link.is_null() {
                source["view"] = navigation::target(link, home, None)
                    .filter(|q| q["new"] != true)
                    .ok_or("Invalid options view.")?;
                break;
            }
        }
        Ok(source)
    }

    pub fn label(&self, item: &Value) -> String {
        if item.is_null() {
            return String::new();
        }
        if let Some(items) = item.as_array() {
            return items.iter().map(|item| self.label(item)).collect::<Vec<_>>().join(", ");
        }
        if let Some(text) = item.as_i64().and_then(|id| self.names.get(&id)) {
            return text.clone();
        }
        if let Some(label) = model::mapping(&self.info, "text", item).and_then(model::label) {
            return label.to_owned();
        }
        match item {
            Value::Bool(true) => "Yes".into(),
            Value::Bool(false) => "No".into(),
            Value::String(text) if matches!(self.kind()["type"].as_str(), Some("date" | "datetime" | "localdatetime")) => self
                .calendar()
                .text(self.kind()["type"].as_str().unwrap(), text)
                .unwrap_or_else(|| text.clone()),
            _ => model::display(item),
        }
    }

    pub fn format(&mut self) {
        self.display = self.value.as_ref().map(|value| self.label(value)).unwrap_or_default();
    }

    fn calendar(&self) -> model::CalendarFormat {
        model::CalendarFormat::new(&exthost::language_packs::nls().language, self.attrs["show_seconds"] == true)
    }

    fn scalar(&self, kind: &Value, raw: &Value) -> Result<Value, String> {
        if raw.is_null() {
            return Err("Enter a value.".into());
        }
        if matches!(kind["type"].as_str(), Some("string" | "uuid" | "enum")) && !raw.is_string() {
            return Err("Enter text.".into());
        }
        if kind["type"] == "json" && !raw.is_string() {
            return Ok(raw.clone());
        }
        let text = model::display(raw);
        let text = text.trim();
        if text.is_empty() {
            return Err("Enter a value.".into());
        }
        let mut value = model::parse_value(kind, text).or_else(|message| match kind["type"].as_str() {
            Some(ty @ ("date" | "datetime" | "localdatetime")) => self.calendar().parse(ty, text, self.value.as_ref().and_then(Value::as_str)),
            _ => Err(message),
        })?;
        if kind["type"] == "datetime" {
            let dt = DateTime::parse_from_rfc3339(value.as_str().unwrap()).map_err(|_| "Enter a valid date and time.")?;
            value = dt.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true).into();
        }
        Ok(value)
    }

    // values.ts::valueFromRaw checks optional, even when a default lets the control offer Clear.
    fn serialized(&self, raw: Option<&Value>) -> Result<Value, String> {
        let Some(value) = raw.filter(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty())) else {
            return if self.info["optional"] == true {
                Ok(Value::Null)
            } else {
                Err("A value is required.".into())
            };
        };
        let kind = self.kind();
        if kind["type"] != "array" {
            return self.scalar(kind, value);
        }
        let subtype = &kind["subtype"];
        let items = if let Some(values) = value.as_array() {
            values.iter().map(|v| self.scalar(subtype, v)).collect::<Result<_, _>>()?
        } else if let Some(text) = value.as_str() {
            text.split(',').map(|v| self.scalar(subtype, &Value::from(v))).collect::<Result<_, _>>()?
        } else {
            return Err("Enter a list of values.".into());
        };
        Ok(Value::Array(items))
    }

    fn equal(&self, a: Option<&Value>, b: Option<&Value>) -> bool {
        a == b || matches!((self.serialized(a), self.serialized(b)), (Ok(a), Ok(b)) if a == b)
    }
}

pub(super) struct Arguments {
    pub fields: Vec<Argument>,
    pub visible: Vec<usize>,
    chips: Vec<usize>,
    confirm: bool,
    mode: Option<usize>,
    choices: Vec<(String, String)>,
}

impl Arguments {
    pub fn parse(info: &Value, result: &Value, args: &Value) -> Option<Box<Self>> {
        let parameters = info["arguments"].as_array().filter(|a| !a.is_empty() && args.is_object())?;
        let attrs = &result["attributes"];
        let enabled = truthy(attrs.get("show_argument_editor")) || truthy(attrs.get("show_argument_button"));
        let mode_name = attrs["form_mode_argument"].as_str();
        if !enabled && mode_name.is_none() {
            return None;
        }
        let mut fields = Vec::with_capacity(parameters.len());
        for info in parameters {
            let Some(name) = info["name"].as_str() else { continue };
            let attrs = &result["argumentAttributes"][name];
            let mut field = Argument {
                name: name.into(),
                caption: model::label(&attrs["caption"]).unwrap_or(name).into(),
                info: info.clone(),
                attrs: attrs.clone(),
                value: None,
                names: BTreeMap::new(),
                display: String::new(),
            };
            field.value = args.get(name).or_else(|| field.default_value()).cloned();
            fields.push(field);
        }
        let mut choices: Vec<(String, String)> = vec![];
        let mode = mode_name
            .and_then(|name| {
                fields
                    .iter()
                    .position(|f| f.name == name && matches!(f.kind()["type"].as_str(), Some("string" | "enum")))
            })
            .filter(|&index| {
                let kind = fields[index].kind();
                for choice in attrs["form_modes"].as_array().into_iter().flatten() {
                    let Some(value) = choice["value"].as_str().filter(|s| !s.trim().is_empty()) else {
                        continue;
                    };
                    let Some(caption) = model::label(&choice["caption"]) else { continue };
                    if kind["type"] == "enum" && kind["values"].as_array().is_some_and(|v| !v.iter().any(|v| v == value)) {
                        continue;
                    }
                    if let Some((_, existing)) = choices.iter_mut().find(|(v, _)| v == value) {
                        *existing = caption.into();
                    } else {
                        choices.push((value.into(), caption.into()));
                    }
                }
                choices.len() >= 2
            });
        // ArgumentEditor.vue reserves a configured mode even on a table. Only
        // UserView.vue::formModeButtons for an actual form exposes the switch.
        if mode.is_none() || attrs["type"] != "form" {
            choices.clear();
        }
        let mut visible = vec![];
        let mut chips = vec![];
        if enabled {
            for (i, arg) in fields.iter_mut().enumerate() {
                if mode == Some(i) || arg.attrs["visible"] == false {
                    continue;
                }
                arg.format();
                visible.push(i);
                if arg.info["optional"] == true && args.get(&arg.name).is_some() && !arg.display.is_empty() {
                    chips.push(i);
                }
            }
        }
        if visible.is_empty() && mode.is_none() {
            return None;
        }
        Some(Box::new(Self {
            fields,
            visible,
            chips,
            confirm: truthy(attrs.get("confirm_argument_changes")),
            mode,
            choices,
        }))
    }

    pub fn compatible(&self, previous: &Self) -> bool {
        self.mode == previous.mode
            && self.choices == previous.choices
            && self.confirm == previous.confirm
            && self.visible == previous.visible
            && self.fields.len() == previous.fields.len()
            && self
                .fields
                .iter()
                .zip(&previous.fields)
                .all(|(a, b)| a.info == b.info && a.attrs == b.attrs && a.value == b.value)
    }

    pub(super) fn allows(&self, index: usize) -> bool {
        self.visible.contains(&index) && self.fields[index].attrs["soft_disabled"] != true && self.fields[index].attrs["read_only"] != true
    }

    fn build(&self, draft: &BTreeMap<usize, Value>) -> Result<Value, (usize, String)> {
        let mut args = json!({});
        for (i, arg) in self.fields.iter().enumerate() {
            let raw = draft.get(&i).or(arg.value.as_ref());
            let value = arg.serialized(raw).map_err(|message| (i, message))?;
            if !arg.equal(Some(&value), arg.default_value()) {
                args[&arg.name] = value;
            }
        }
        Ok(args)
    }
}

pub(super) struct Editor {
    pub scope: usize,
    pub open: bool,
    pub input: Option<usize>,
    pub typing_history: bool,
    draft: BTreeMap<usize, Value>,
    error: Option<(usize, String)>,
    retry: Option<String>,
    reset: bool,
    timer: Option<Task<()>>,
    scroll: UniformListScrollHandle,
}

impl Editor {
    fn new(scope: usize) -> Self {
        Self {
            scope,
            open: true,
            input: None,
            typing_history: false,
            draft: BTreeMap::new(),
            error: None,
            retry: None,
            reset: false,
            timer: None,
            scroll: UniformListScrollHandle::new(),
        }
    }

    fn value<'a>(&'a self, arg: &'a Argument, index: usize) -> &'a Value {
        self.draft.get(&index).or(arg.value.as_ref()).unwrap_or(&Value::Null)
    }
}

impl View {
    pub(super) fn filters_open(&self) -> bool {
        self.filters.as_ref().is_some_and(|editor| editor.open)
    }

    // A dismissed auto-apply panel still owns the next read until its debounce expires.
    pub(super) fn filters_active(&self) -> bool {
        self.filters.as_ref().is_some_and(|editor| editor.open || editor.timer.is_some())
    }

    pub(super) fn drop_filters(&mut self) {
        if self.filters.take().is_some_and(|editor| editor.open) {
            self.calendar = None;
            self.picker = None;
            self.reset_input();
        }
    }

    pub(super) fn allows_arguments(&self, scope: usize) -> bool {
        self.parent.is_none() && !self.route.metadata_only() && self.target_at(scope).is_none_or(|t| t["new"] != true) && self.allows_actions_at(scope)
    }

    pub(super) fn arguments_at(&self, scope: usize) -> Option<&Arguments> {
        self.model_at(scope)?.arguments.as_deref().filter(|_| self.allows_arguments(scope))
    }

    pub(super) fn can_filter(&self, scope: usize) -> bool {
        self.visible()
            && self.inspector.is_none()
            && self.idle_except_inspector()
            && self.live.inflight.is_none()
            && self.reply.is_some()
            && self.calendar.is_none()
            && self.input.view.marked.is_none()
            && self.arguments_at(scope).is_some()
            && !self.page_dirty(scope)
    }

    pub(super) fn argument_input(&self) -> Option<&Argument> {
        let editor = self.filters.as_ref().filter(|e| e.open)?;
        self.arguments_at(editor.scope)?.fields.get(editor.input?)
    }

    pub(super) fn argument_value(&self, scope: usize, index: usize) -> Option<&Value> {
        let editor = self.filters.as_ref().filter(|e| e.open && e.scope == scope)?;
        let args = self.arguments_at(scope)?;
        Some(editor.value(args.fields.get(index)?, index))
    }

    fn begin_filters(&mut self, scope: usize, cx: &mut Context<Workbench>) -> bool {
        if !self.can_filter(scope)
            || self.filters.as_ref().is_some_and(|e| e.open || (e.timer.is_some() && e.scope != scope))
            || self.arguments_at(scope).is_none_or(|a| a.visible.is_empty())
        {
            return false;
        }
        self.pause_search(cx);
        if let Some(editor) = self.filters.as_mut().filter(|editor| editor.scope == scope) {
            editor.open = true;
        } else {
            self.filters = Some(Editor::new(scope));
        }
        self.sync_argument_reset();
        true
    }

    pub(super) fn sync_argument_reset(&mut self) {
        let Some(editor) = self.filters.as_ref() else { return };
        let Some(args) = self.arguments_at(editor.scope) else {
            self.drop_filters();
            return;
        };
        let initial = self.opening_args(editor.scope);
        let reset = args.fields.iter().enumerate().any(|(i, field)| {
            args.mode != Some(i)
                && !field.equal(
                    editor.draft.get(&i).or(field.value.as_ref()),
                    initial.get(&field.name).or_else(|| field.default_value()),
                )
        });
        self.filters.as_mut().unwrap().reset = reset;
    }

    fn reset_arguments(&mut self, scope: usize, cx: &mut Context<Workbench>) {
        if !self.can_filter(scope) || !self.filters.as_ref().is_some_and(|e| e.open && e.scope == scope) {
            return;
        }
        let args = self.arguments_at(scope).unwrap();
        let initial = self.opening_args(scope);
        let draft = args
            .fields
            .iter()
            .enumerate()
            .filter(|(i, _)| Some(*i) != args.mode)
            .map(|(i, field)| (i, initial.get(&field.name).or_else(|| field.default_value()).cloned().unwrap_or_default()))
            .collect();
        let editor = self.filters.as_mut().unwrap();
        editor.draft = draft;
        editor.input = None;
        self.reset_input();
        self.schedule_arguments(cx);
    }

    pub(super) fn update_argument(&mut self, scope: usize, name: &str, raw: Value, cx: &mut Context<Workbench>) {
        if !self.can_filter(scope) {
            return;
        }
        let Some(args) = self.arguments_at(scope) else { return };
        let Some(index) = args.fields.iter().position(|a| a.name == name).filter(|&i| args.allows(i)) else {
            return;
        };
        let Some(editor) = self.filters.as_mut().filter(|e| e.open && e.scope == scope) else {
            return;
        };
        editor.draft.insert(index, raw);
        self.schedule_arguments(cx);
    }

    pub(super) fn argument_text_changed(&mut self, cx: &mut Context<Workbench>) {
        let Some(editor) = self.filters.as_mut().filter(|e| e.open) else { return };
        if self.input.view.marked.is_some() {
            editor.timer = None;
            return;
        }
        let scope = editor.scope;
        let Some(index) = editor.input else { return };
        let Some(arg) = self.argument_input() else { return };
        let editor = self.filters.as_ref().unwrap();
        if editor.value(arg, index).as_str() == Some(&self.input.input.value) {
            return;
        }
        let name = arg.name.clone();
        self.update_argument(scope, &name, Value::from(self.input.input.value.clone()), cx);
    }

    fn schedule_arguments(&mut self, cx: &mut Context<Workbench>) {
        self.sync_argument_reset();
        let Some(editor) = &mut self.filters else { return };
        editor.error = None;
        editor.retry = None;
        editor.timer = None;
        let scope = editor.scope;
        if self.arguments_at(scope).is_none_or(|a| a.confirm) {
            return;
        }
        self.debounce_arguments(cx);
    }

    pub(super) fn leave_argument_input(&mut self) {
        if let Some(editor) = self.filters.as_mut() {
            editor.input = None;
            self.reset_input();
        }
    }

    pub(super) fn resume_arguments(&mut self, cx: &mut Context<Workbench>) {
        if self.filters.as_ref().is_some_and(|e| e.timer.is_some()) {
            self.debounce_arguments(cx);
        }
    }

    fn debounce_arguments(&mut self, cx: &mut Context<Workbench>) {
        let ticket = self.ticket();
        let generation = self.cache.generation;
        let Some(editor) = &mut self.filters else { return };
        let scope = editor.scope;
        let delay = cx.background_executor().timer(Duration::from_millis(500));
        editor.timer = Some(cx.spawn(async move |wb, cx| {
            delay.await;
            while let Ok(Some(wait)) = wb.read_with(cx, |wb, _| wb.ozma.wait_for_drain()) {
                let _ = wait.await;
            }
            let _ = wb.update(cx, |wb, cx| {
                if wb.workspace_trust.is_trusted()
                    && !wb.ozma.draining()
                    && wb.ozma.selected(ticket.tab)
                    && let Some(view) = wb.ozma.as_mut().filter(|v| v.ticket() == ticket && v.cache.generation == generation)
                {
                    view.submit_arguments(scope, true, cx);
                }
            });
        }));
    }

    pub(super) fn apply_arguments(&mut self, scope: usize, cx: &mut Context<Workbench>) {
        self.submit_arguments(scope, false, cx);
    }

    fn submit_arguments(&mut self, scope: usize, auto: bool, cx: &mut Context<Workbench>) {
        if !self.can_filter(scope) {
            return;
        }
        let Some(editor) = self.filters.as_ref().filter(|e| e.scope == scope) else {
            return;
        };
        let result = self.arguments_at(scope).unwrap().build(&editor.draft);
        let editor = self.filters.as_mut().unwrap();
        editor.timer = None;
        editor.retry = None;
        match result {
            Err((index, error)) => {
                editor.open = true;
                editor.error = Some((index, error));
                let args = self.arguments_at(scope).unwrap();
                if let Some(pos) = args.visible.iter().position(|&i| i == index) {
                    self.filters.as_ref().unwrap().scroll.scroll_to_item(pos, gpui::ScrollStrategy::Nearest);
                }
            }
            Ok(args) => {
                editor.error = None;
                let movement = if auto {
                    PageMove::AutoFilters {
                        replace: editor.typing_history,
                    }
                } else {
                    PageMove::Filters
                };
                if self.args_at(scope) != &args || self.query_at(scope).offset != 0 || (scope == 0 && !self.route.query.search.is_empty()) {
                    self.leave_argument_input();
                    self.change_arguments(scope, args, movement);
                } else if !self.filters_open() {
                    self.resume_search(cx);
                    self.load_visible(scope);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn check_filter_metadata(&mut self, page: &Model) {
        if self.filters.as_ref().is_some_and(|e| e.scope == page.scope)
            && !self
                .arguments_at(page.scope)
                .zip(page.arguments.as_deref())
                .is_some_and(|(old, new)| old.compatible(new))
        {
            self.drop_filters();
        }
    }

    pub(super) fn accept_filter_editor(&mut self, model: &Model, movement: PageMove) {
        let keep = movement.filters()
            && self.filters.as_ref().is_some_and(|e| e.open && e.scope == model.scope)
            && model.arguments.as_ref().is_some_and(|args| !args.visible.is_empty());
        self.filters = keep.then(|| Editor::new(model.scope));
    }

    pub(super) fn argument_failure(&mut self, request: &super::PageRequest, error: String) {
        // A read can consume an infinite-scroll receipt even when the new query fails.
        if self.query_at(request.scope).can_append()
            && let Some((_, grid)) = self.grid_data(request.scope)
        {
            grid.failed = Some(PageMove::Reload);
        }
        if request.movement.filters()
            && let Some(editor) = self.filters.as_mut().filter(|e| e.scope == request.scope)
        {
            editor.retry = Some(error);
            editor.open = true;
        } else {
            self.status = if request.movement.filters() {
                format!("Unable to apply filters: {error}")
            } else {
                format!("Unable to change the form mode: {error}")
            };
        }
    }

    fn change_form_mode(&mut self, scope: usize, value: &str, cx: &mut Context<Workbench>) {
        if !self.idle() || !self.can_filter(scope) || self.layout_at(scope) != Layout::Form {
            return;
        }
        let Some(args) = self.arguments_at(scope) else { return };
        let Some(mode) = args.mode else { return };
        if !args.choices.iter().any(|(v, _)| v == value) || self.model_at(scope).and_then(|m| m.form_mode.as_deref()) == Some(value) {
            return;
        }
        let mut next = self.args_at(scope).clone();
        next[&args.fields[mode].name] = value.into();
        self.change_arguments(scope, next, PageMove::FormMode);
        cx.notify();
    }

    pub(super) fn type_argument(&mut self, scope: usize, index: usize, window: &mut Window, cx: &mut Context<Workbench>) {
        let Some(arg) = self.arguments_at(scope).and_then(|a| a.fields.get(index)) else {
            return;
        };
        let Some(value) = self.argument_value(scope, index) else { return };
        let text = if value.is_null() {
            String::new()
        } else if let Some(items) = value.as_array() {
            items.iter().map(model::display).collect::<Vec<_>>().join(", ")
        } else if matches!(arg.kind()["type"].as_str(), Some("date" | "datetime" | "localdatetime")) {
            arg.label(value)
        } else {
            model::display(value)
        };
        self.filters.as_mut().unwrap().input = Some(index);
        self.input.input = crate::input_box::InputBox::new(text);
        self.input.input.select_all();
        self.input.view = Default::default();
        window.focus(&self.input.focus, cx);
        cx.notify();
    }
}

impl Workbench {
    pub(super) fn ozma_dismiss_filters(&mut self, cancel: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.filters_open()) else {
            return;
        };
        let editor = view.filters.as_mut().unwrap();
        let scope = editor.scope;
        editor.open = false;
        editor.typing_history = false;
        editor.input = None;
        if cancel {
            view.filters = None;
        }
        view.reset_input();
        window.focus(&self.editor_focus, cx);
        if view.filters.as_ref().is_none_or(|e| e.timer.is_none()) {
            view.resume_search(cx);
            view.load_visible(scope);
        }
        cx.notify();
    }

    fn ozma_remove_filter(&mut self, scope: usize, index: usize, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        if !view.begin_filters(scope, cx) {
            return;
        }
        let Some(args) = view.arguments_at(scope).filter(|args| args.chips.contains(&index) && args.allows(index)) else {
            return;
        };
        let name = args.fields[index].name.clone();
        view.filters = Some(Editor::new(scope));
        view.update_argument(scope, &name, Value::Null, cx);
        view.filters.as_mut().unwrap().open = false;
        view.apply_arguments(scope, cx);
    }

    fn ozma_clear_argument(&mut self, scope: usize, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.filters_open() && v.can_filter(scope)) else {
            return;
        };
        let Some(arg) = view.arguments_at(scope).and_then(|a| a.fields.get(index)).filter(|a| a.nullable()) else {
            return;
        };
        let name = arg.name.clone();
        view.filters.as_mut().unwrap().input = None;
        view.reset_input();
        view.update_argument(scope, &name, Value::Null, cx);
        window.focus(&self.editor_focus, cx);
        cx.notify();
    }
}
