//! OzmaCRM ArgumentEditor.vue, form_modes.ts and UserView.vue::applyUpdatedArguments.
//! A filter belongs to a query. It never owns a row binding or a transaction.
mod render;

use super::{Design, Layout, Model, View, Workbench, model, navigation, pages::PageMove};
use crate::contextkey::truthy;
use chrono::{DateTime, SecondsFormat};
use gpui::{Context, Task, UniformListScrollHandle, Window};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::BTreeMap, time::Duration};

// values.ts::serializeValue uses moment.duration(milliseconds).toISOString().
// Milliseconds are elapsed time, so whole days stay in the hours component.
fn interval(millis: i64) -> String {
    use std::fmt::Write;
    if millis == 0 {
        return "P0D".into();
    }
    let mut out = String::from(if millis < 0 { "-PT" } else { "PT" });
    let n = millis.unsigned_abs();
    if n >= 3_600_000 {
        write!(out, "{}H", n / 3_600_000).unwrap();
    }
    let minutes = n / 60_000 % 60;
    if minutes > 0 {
        write!(out, "{minutes}M").unwrap();
    }
    if n % 60_000 > 0 {
        write!(out, "{}", n / 1000 % 60).unwrap();
        if !n.is_multiple_of(1000) {
            out.push_str(format!(".{:03}", n % 1000).trim_end_matches('0'));
        }
        out.push('S');
    }
    out
}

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

    fn input_text<'a>(&self, value: &'a Value) -> Cow<'a, str> {
        match value {
            Value::Null => "".into(),
            Value::Array(items) => items.iter().map(model::display).collect::<Vec<_>>().join(", ").into(),
            Value::String(_) if matches!(self.kind()["type"].as_str(), Some("date" | "datetime" | "localdatetime")) => self.label(value).into(),
            Value::String(text) => text.as_str().into(),
            _ => model::display(value).into(),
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
        if kind["type"] == "interval"
            && let Ok(ms) = text.parse::<i64>()
        {
            return Ok(interval(ms).into());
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
        // String defaults have already been deserialized. Parsing "" again
        // would turn it into null and incorrectly omit an explicit Clear.
        a == b
            || (!matches!(self.kind()["type"].as_str(), Some("string" | "enum" | "uuid"))
                && matches!((self.serialized(a), self.serialized(b)), (Ok(a), Ok(b)) if a == b))
    }
}

pub(super) struct Arguments {
    pub fields: Vec<Argument>,
    pub visible: Vec<usize>,
    chips: Vec<usize>,
    show_button: bool,
    suspended: Option<Box<Suspended>>,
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
        // HeaderPanel.vue::tableFilterChips is independent of the editor button.
        let table_chips = Layout::from_attrs(attrs) == Layout::Table && args.as_object().is_some_and(|a| !a.is_empty());
        if !enabled && !table_chips && mode_name.is_none() {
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
        if enabled || table_chips {
            for (i, arg) in fields.iter_mut().enumerate() {
                if mode == Some(i) || arg.attrs["visible"] == false {
                    continue;
                }
                let chip = arg.info["optional"] == true && args.get(&arg.name).is_some_and(|value| !value.is_null());
                if enabled || chip {
                    arg.format();
                    if enabled || !arg.display.is_empty() {
                        visible.push(i);
                    }
                    if chip && !arg.display.is_empty() {
                        chips.push(i);
                    }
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
            show_button: enabled,
            suspended: None,
            confirm: truthy(attrs.get("confirm_argument_changes")),
            mode,
            choices,
        }))
    }

    pub fn compatible(&self, previous: &Self) -> bool {
        self.same_fields(previous) && self.fields.iter().zip(&previous.fields).all(|(a, b)| a.value == b.value)
    }

    fn same_fields(&self, previous: &Self) -> bool {
        self.mode == previous.mode
            && self.show_button == previous.show_button
            && self.choices == previous.choices
            && self.confirm == previous.confirm
            && self.visible == previous.visible
            && self.fields.len() == previous.fields.len()
            && self.fields.iter().zip(&previous.fields).all(|(a, b)| a.info == b.info && a.attrs == b.attrs)
    }

    fn has_editor(&self, design: Design) -> bool {
        self.show_button && self.visible.iter().any(|&i| !design.cards() || self.fields[i].name != "id")
    }

    pub(super) fn allows(&self, index: usize) -> bool {
        self.visible.contains(&index) && self.fields[index].attrs["soft_disabled"] != true && self.fields[index].attrs["read_only"] != true
    }

    fn build(&self, draft: &BTreeMap<usize, Value>) -> Result<Value, (usize, String)> {
        let mut args = json!({});
        for (i, arg) in self.fields.iter().enumerate() {
            let raw = draft.get(&i).or(arg.value.as_ref());
            // Reset restores a typed default. Parsing an empty string as input
            // would turn it into the explicit null reserved for Clear.
            let default = arg.default_value();
            if raw.is_some_and(|v| !v.is_null()) && raw == default {
                continue;
            }
            let value = arg.serialized(raw).map_err(|message| (i, message))?;
            if !arg.equal(Some(&value), default) {
                args[&arg.name] = value;
            }
        }
        Ok(args)
    }
}

// A dismissed draft follows its model. Never move the GPUI input handler,
// a timer or a selection to another placement.
struct Suspended {
    generation: u64,
    draft: BTreeMap<usize, Value>,
    error: Option<(usize, String)>,
    retry: Option<String>,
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
    deferred: bool,
    queued_text: Option<(usize, String)>,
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
            deferred: false,
            queued_text: None,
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
        self.filters
            .as_ref()
            .is_some_and(|editor| editor.open || editor.timer.is_some() || editor.deferred)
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
            || self.arguments_at(scope).is_none_or(|a| !a.has_editor(self.design))
        {
            return false;
        }
        self.pause_search(cx);
        if let Some(editor) = self.filters.as_mut().filter(|editor| editor.scope == scope) {
            editor.open = true;
        } else {
            let generation = self.cache.generation;
            if let Some(previous) = self.filters.take().filter(|e| !e.draft.is_empty())
                && let Some(args) = self.model_at_mut(previous.scope).and_then(|m| m.arguments.as_mut())
            {
                args.suspended = Some(Box::new(Suspended {
                    generation,
                    draft: previous.draft,
                    error: previous.error,
                    retry: previous.retry,
                }));
            }
            let mut editor = Editor::new(scope);
            if let Some(stored) = self
                .model_at_mut(scope)
                .and_then(|m| m.arguments.as_mut())
                .and_then(|args| args.suspended.take())
                .filter(|s| s.generation == generation)
            {
                editor.draft = stored.draft;
                editor.error = stored.error;
                editor.retry = stored.retry;
            }
            self.filters = Some(editor);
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
            editor.deferred |= editor.timer.is_some();
            editor.timer = None;
            return;
        }
        let scope = editor.scope;
        let Some(index) = editor.input else { return };
        if !matches!(self.phase, super::Phase::Idle) {
            // Only committed text can follow a pending auto-apply. The input box
            // may return to search before the previous reply arrives.
            editor.queued_text = Some((index, self.input.input.value.clone()));
            return;
        }
        let Some(arg) = self.argument_input() else { return };
        let editor = self.filters.as_ref().unwrap();
        // Focus and caret movement must not parse a lossy projection of an array.
        if arg.input_text(editor.value(arg, index)) == self.input.input.value {
            self.resume_arguments(cx);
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
        editor.deferred = false;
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

    pub(super) fn pause_argument_composition(&mut self) {
        // Losing the tab clears the platform mark, but does not commit the
        // candidate. An explicit Apply will synchronize the displayed buffer.
        if let Some(editor) = &mut self.filters {
            editor.timer = None;
            editor.deferred = false;
        }
    }

    pub(super) fn resume_arguments(&mut self, cx: &mut Context<Workbench>) {
        if self.filters.as_ref().is_some_and(|e| e.deferred && self.can_filter(e.scope)) {
            self.debounce_arguments(cx);
        }
    }

    fn debounce_arguments(&mut self, cx: &mut Context<Workbench>) {
        let ticket = self.ticket();
        let generation = self.cache.generation;
        let Some(editor) = &mut self.filters else { return };
        let scope = editor.scope;
        editor.deferred = false;
        let delay = cx.background_executor().timer(Duration::from_millis(500));
        editor.timer = Some(cx.spawn(async move |wb, cx| {
            delay.await;
            while let Ok(Some(wait)) = wb.read_with(cx, |wb, _| wb.ozma.wait_for_drain()) {
                let _ = wait.await;
            }
            let _ = wb.update(cx, |wb, cx| {
                let selected = wb.ozma.selected(ticket.tab) && !wb.ozma.draining();
                let Some(view) = wb.ozma.get_mut(ticket.tab) else { return };
                let current = view.ticket() == ticket && view.cache.generation == generation && wb.workspace_trust.is_trusted();
                let ready = selected && view.can_filter(scope);
                let Some(editor) = view.filters.as_mut().filter(|e| e.scope == scope) else {
                    return;
                };
                // The task has finished even when a calendar, picker or another tab
                // borrowed the input. Resume explicitly when the control returns.
                editor.timer = None;
                editor.deferred = current && !ready;
                if current && ready {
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
        if !auto && self.argument_input().is_some() {
            self.argument_text_changed(cx);
        }
        let Some(editor) = self.filters.as_ref().filter(|e| e.scope == scope) else {
            return;
        };
        let result = self.arguments_at(scope).unwrap().build(&editor.draft);
        let editor = self.filters.as_mut().unwrap();
        editor.timer = None;
        editor.deferred = false;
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
                    if !auto {
                        self.leave_argument_input();
                    }
                    self.change_arguments(scope, args, movement);
                } else if !self.filters_open() {
                    self.resume_search(cx);
                    self.load_visible(scope);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn check_filter_metadata(&mut self, page: &mut Model) {
        if let Some((old, new)) = self.model_at_mut(page.scope).and_then(|m| m.arguments.as_mut()).zip(page.arguments.as_mut())
            && old.compatible(new)
        {
            new.suspended = old.suspended.take();
        } else if self.filters.as_ref().is_some_and(|e| e.scope == page.scope) {
            self.drop_filters();
        }
    }

    pub(super) fn accept_filter_editor(&mut self, model: &Model, movement: PageMove) {
        let Some(editor) = self.filters.as_ref().filter(|e| e.scope == model.scope) else {
            return;
        };
        let keep =
            movement.filters() && (editor.open || editor.queued_text.is_some()) && model.arguments.as_ref().is_some_and(|args| args.has_editor(self.design));
        if keep
            && self
                .arguments_at(model.scope)
                .zip(model.arguments.as_deref())
                .is_some_and(|(old, new)| old.same_fields(new))
        {
            // The pending query owns a snapshot. Preserve the live InputBox, caret and
            // list position if this is still the same control after accepting it.
            let editor = self.filters.as_mut().unwrap();
            editor.draft.clear();
            if let Some((index, text)) = editor.queued_text.take() {
                editor.draft.insert(index, text.into());
                editor.deferred = true;
            }
        } else {
            let reopen = keep && self.filters_open();
            self.drop_filters();
            self.filters = reopen.then(|| Editor::new(model.scope));
        }
    }

    // A redirect has no compatible argument editor of its own. Keep the
    // original model and draft until the most recent input has been applied.
    pub(super) fn superseded_filter_redirect(&mut self, request: &super::PageRequest) -> bool {
        let original = request.redirects.pending.as_ref().map_or(request, |next| &next.origin);
        if !matches!(original.movement, PageMove::AutoFilters { .. }) {
            return false;
        }
        let scope = original.scope;
        let Some(editor) = self.filters.as_ref().filter(|e| e.scope == scope) else { return false };
        let composing = editor.input.is_some() && self.input.view.marked.is_some();
        let changed = editor.queued_text.as_ref().is_some_and(|(index, text)| {
            self.arguments_at(scope).and_then(|args| args.fields.get(*index))
                .is_some_and(|field| field.input_text(editor.value(field, *index)) != text.as_str())
        });
        if !changed && !composing {
            return false;
        }
        let editor = self.filters.as_mut().unwrap();
        if let Some((index, text)) = editor.queued_text.take() {
            editor.draft.insert(index, text.into());
        }
        editor.deferred = true;
        self.sync_argument_reset();
        self.invalidate_filter_cursor(scope);
        true
    }

    fn invalidate_filter_cursor(&mut self, scope: usize) {
        // A read can consume an infinite-scroll receipt even when the new query fails.
        if self.query_at(scope).can_append() && let Some((_, grid)) = self.grid_data(scope) {
            grid.failed = Some(PageMove::Reload);
        }
    }

    pub(super) fn argument_failure(&mut self, request: &super::PageRequest, error: String) {
        self.invalidate_filter_cursor(request.scope);
        if request.movement.filters()
            && self.arguments_at(request.scope).is_some_and(|args| args.has_editor(self.design))
            && let Some(editor) = self.filters.as_mut().filter(|e| e.scope == request.scope)
        {
            if let Some((index, text)) = editor.queued_text.take() {
                editor.draft.insert(index, text.into());
            }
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
        let text = arg.input_text(value).into_owned();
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
        if editor.queued_text.is_none() && editor.timer.is_none() {
            editor.typing_history = false;
        }
        editor.input = None;
        if cancel {
            view.filters = None;
        }
        view.reset_input();
        window.focus(&self.editor_focus, cx);
        view.resume_arguments(cx);
        if view.filters.as_ref().is_none_or(|e| e.timer.is_none()) {
            view.resume_search(cx);
            view.load_visible(scope);
        }
        cx.notify();
    }

    fn ozma_remove_filter(&mut self, scope: usize, index: usize, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let Some(args) = view.arguments_at(scope).filter(|args| args.chips.contains(&index) && args.allows(index)) else {
            return;
        };
        // A chips-only table has no panel to own a draft or show Retry.
        if !args.has_editor(view.design) {
            if view.idle() && view.can_filter(scope) {
                match args.build(&BTreeMap::from([(index, Value::Null)])) {
                    Ok(args) => view.change_arguments(scope, args, PageMove::Filters),
                    Err((_, error)) => view.status = format!("Unable to apply filters: {error}"),
                }
                cx.notify();
            }
            return;
        }
        let name = args.fields[index].name.clone();
        if !view.begin_filters(scope, cx) {
            return;
        }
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
