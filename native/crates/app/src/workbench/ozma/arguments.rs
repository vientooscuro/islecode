//! OzmaCRM ArgumentEditor.vue, form_modes.ts and UserView.vue::applyUpdatedArguments.
//! A filter belongs to a query. It never owns a row binding or a transaction.
mod columns;
mod render;
pub(super) use columns::{Filter, Op};

use super::{Design, Layout, Model, View, Workbench, model, navigation, pages::PageMove};
use crate::contextkey::truthy;
use chrono::{DateTime, SecondsFormat};
use gpui::{Context, SharedString, Task, UniformListScrollHandle, Window};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::BTreeMap, time::Duration};

pub(super) struct Argument {
    pub name: String,
    caption: String,
    pub info: Value,
    pub attrs: Value,
    pub value: Option<Value>,
    pub names: BTreeMap<i64, String>,
    display: String,
    // A condition on a column of the table, which the view itself does not declare.
    column: Option<Box<columns::Column>>,
    locale: Option<Box<str>>,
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

    // An argument that takes no null only goes back to its default.
    fn empty(&self) -> Value {
        if self.info["optional"] == true { Value::Null } else { self.default_value().cloned().unwrap_or_default() }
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
            Value::String(_) if self.kind()["type"] == "interval" || self.kind()["subtype"]["type"] == "interval" => model::interval_text(item),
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
            Value::Array(items) if self.kind()["subtype"]["type"] == "interval" => items.iter().map(model::interval_text).collect::<Vec<_>>().join(", ").into(),
            Value::Array(items) => items.iter().map(model::display).collect::<Vec<_>>().join(", ").into(),
            Value::String(_) if matches!(self.kind()["type"].as_str(), Some("date" | "datetime" | "localdatetime" | "interval")) => self.label(value).into(),
            Value::String(text) => text.as_str().into(),
            _ => model::display(value).into(),
        }
    }

    pub fn format(&mut self) {
        self.display = self.value.as_ref().map(|value| self.label(value)).unwrap_or_default();
    }

    fn calendar(&self) -> model::CalendarFormat {
        model::CalendarFormat::new(self.locale.as_deref().unwrap_or_else(|| crate::nls::os_region()), self.attrs["show_seconds"] == true)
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
    // The editor was not asked for by the view: IsleCode shows it on every root page.
    inferred: bool,
    root: bool,
    suspended: Option<Box<Suspended>>,
    confirm: bool,
    mode: Option<usize>,
    choices: Vec<(String, String)>,
}

impl Arguments {
    /// The rules of a related view: the view decides whether its filters show.
    pub fn parse(info: &Value, result: &Value, args: &Value) -> Option<Box<Self>> {
        Self::build_for(info, result, args, None)
    }

    /// The root page of a tab. ArgumentEditor.vue shows the editor of every view with arguments in
    /// development mode, and IsleCode is where views are developed. Tables add their columns.
    pub fn root(info: &Value, result: &Value, args: &Value, filters: &[Filter]) -> Option<Box<Self>> {
        Self::build_for(info, result, args, Some(filters))
    }

    /// What `driver.js::parametersOf` knows of a view that did not load.
    pub fn unanswered(parameters: &Value, args: &Value) -> Option<Box<Self>> {
        let mut known = Self::root(&parameters["info"], &json!({"argumentAttributes":parameters["result"]["argumentAttributes"]}), args, &[])?;
        known.confirm = true;
        Some(known)
    }

    /// The values that a closed view waits for, by their captions.
    pub fn wanted(&self) -> String {
        let names: Vec<_> = self.visible.iter().map(|&i| &self.fields[i]).filter(|arg| arg.value.is_none()).map(|arg| arg.caption.as_str()).collect();
        match names.split_last() {
            None => super::chrome::label("The server refused a value. Change it and apply."),
            Some((only, [])) => format!("{} {only}.", super::chrome::label("This view needs a value for")),
            Some((last, rest)) => format!("{} {} {} {last}.", super::chrome::label("This view needs values for"), rest.join(", "), super::chrome::label("and")),
        }
    }

    fn missing(&self) -> Option<usize> {
        self.visible.iter().copied().find(|&i| self.fields[i].value.is_none())
    }

    // A label read takes the reply channel for a round trip. Only an editor that the view asks for
    // may hold back the first page.
    pub fn deferred_label(&self, index: usize) -> bool {
        self.inferred || self.fields[index].column.is_some()
    }

    fn build_for(info: &Value, result: &Value, args: &Value, root: Option<&[Filter]>) -> Option<Box<Self>> {
        if !args.is_object() {
            return None;
        }
        let parameters = info["arguments"].as_array().map(Vec::as_slice).unwrap_or_default();
        let attrs = &result["attributes"];
        let table = Layout::from_attrs(attrs) == Layout::Table;
        let columns = root.filter(|_| table).zip(info["columns"].as_array());
        if parameters.is_empty() && columns.is_none() {
            return None;
        }
        let declared = truthy(attrs.get("show_argument_editor")) || truthy(attrs.get("show_argument_button"));
        let enabled = declared || root.is_some();
        let mode_name = attrs["form_mode_argument"].as_str();
        // HeaderPanel.vue::tableFilterChips is independent of the editor button.
        let table_chips = table && args.as_object().is_some_and(|a| !a.is_empty());
        if !enabled && !table_chips && mode_name.is_none() {
            return None;
        }
        let mut fields = Vec::with_capacity(parameters.len());
        let locale: Option<Box<str>> = info["locale"].as_str().map(Into::into);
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
                column: None,
                locale: locale.clone(),
            };
            field.value = args.get(name).or_else(|| field.default_value()).cloned();
            fields.push(field);
        }
        if let Some((filters, columns)) = columns {
            fields.extend(columns.iter().enumerate().filter_map(|(i, info)| Argument::for_column(info, &result["columnAttributes"][i], attrs, filters, &locale)));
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
                // A hidden argument without a value would leave the view closed for good.
                let needed = root.is_some() && arg.value.is_none();
                if !needed && (mode == Some(i) || arg.attrs["visible"] == false) {
                    continue;
                }
                let chip = match &arg.column {
                    Some(column) => column.applied.is_some(),
                    // A record form gets its record this way. Its title already says which one.
                    None => (arg.info["optional"] == true || root.is_some() && Layout::from_attrs(attrs) != Layout::Form) && args.get(&arg.name).is_some_and(|value| !value.is_null()),
                };
                if enabled || chip {
                    arg.format();
                    if enabled || !arg.display.is_empty() {
                        visible.push(i);
                    }
                    if chip && (!arg.display.is_empty() || arg.column.is_some()) {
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
            inferred: !declared,
            root: root.is_some(),
            suspended: None,
            confirm: !declared || truthy(attrs.get("confirm_argument_changes")),
            mode,
            choices,
        }))
    }

    pub fn compatible(&self, previous: &Self) -> bool {
        self.same_fields(previous) && self.fields.iter().zip(&previous.fields).all(|(a, b)| match (&a.column, &b.column) {
            (Some(a), Some(b)) => a.applied == b.applied,
            _ => a.value == b.value,
        })
    }

    fn same_fields(&self, previous: &Self) -> bool {
        self.mode == previous.mode
            && self.show_button == previous.show_button
            && self.choices == previous.choices
            && self.confirm == previous.confirm
            && self.visible == previous.visible
            && self.fields.len() == previous.fields.len()
            // The operator of a column is part of the draft and changes what can be typed.
            && self.fields.iter().zip(&previous.fields).all(|(a, b)| a.name == b.name && a.attrs == b.attrs && (a.column.is_some() && b.column.is_some() || a.info == b.info))
    }

    fn has_editor(&self, design: Design) -> bool {
        self.show_button && self.visible.iter().any(|&i| self.root || !design.cards() || self.fields[i].name != "id")
    }

    // How a value relates to its caption: "Name:" for an argument, "Name contains" for a column.
    fn chip_parts(&self, index: usize) -> (String, &str) {
        let arg = &self.fields[index];
        match arg.column.as_ref().and_then(|c| Some(c.title(c.applied.as_ref()?.op()))) {
            Some(op) => (format!(" {}", super::chrome::label(op).to_lowercase()), &arg.display),
            None => (":".into(), &arg.display),
        }
    }

    pub(super) fn chip_texts(&self) -> Vec<(SharedString, SharedString)> {
        self.chips.iter().map(|&i| {
            let (relation, value) = self.chip_parts(i);
            (format!("{}{relation}", self.fields[i].caption).into(), value.to_owned().into())
        }).collect()
    }

    fn chip_label(&self, index: usize) -> String {
        let (relation, value) = self.chip_parts(index);
        format!("{}{relation} {value}", self.fields[index].caption).trim_end().to_owned()
    }

    // The values that narrow this page, also the ones a view requires and so has no chip for.
    fn set<'a>(&'a self, args: &'a Value) -> impl Iterator<Item = usize> + 'a {
        self.visible.iter().copied().filter(|&i| match &self.fields[i].column {
            Some(column) => column.applied.is_some(),
            None => args.get(&self.fields[i].name).is_some_and(|v| !v.is_null()),
        })
    }

    fn summary(&self, args: &Value) -> String {
        self.set(args).map(|i| self.chip_label(i)).collect::<Vec<_>>().join("\n")
    }

    fn conditions(&self, draft: &BTreeMap<usize, Value>) -> Result<Vec<Filter>, (usize, String)> {
        self.fields
            .iter()
            .enumerate()
            .filter(|(_, arg)| arg.column.is_some())
            .filter_map(|(i, arg)| arg.condition(draft.get(&i).or(arg.value.as_ref())).map_err(|message| (i, message)).transpose())
            .collect()
    }

    // The names a picker already showed. The next page reads them again only if one is missing.
    pub fn adopt_names(&mut self, previous: &Self) {
        for arg in &mut self.fields {
            if let Some(old) = previous.fields.iter().find(|old| old.name == arg.name && !old.names.is_empty()) {
                // A label the server just answered with is newer.
                for (id, name) in &old.names {
                    arg.names.entry(*id).or_insert_with(|| name.clone());
                }
                arg.format();
            }
        }
    }

    pub(super) fn allows(&self, index: usize) -> bool {
        self.visible.contains(&index) && self.fields[index].attrs["soft_disabled"] != true && self.fields[index].attrs["read_only"] != true
    }

    fn build(&self, draft: &BTreeMap<usize, Value>) -> Result<Value, (usize, String)> {
        let mut args = json!({});
        for (i, arg) in self.fields.iter().enumerate().filter(|(_, arg)| arg.column.is_none()) {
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
    // The text that narrows a long list, and the fields it leaves.
    pub find: String,
    found: Option<Vec<usize>>,
    // The first value a closed view waits for gets the focus once.
    pub reveal: Option<usize>,
    // The field the keyboard is on.
    at: Option<usize>,
    scroll: UniformListScrollHandle,
}

/// A list shorter than this is read at a glance.
const FINDABLE: usize = 8;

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
            find: String::new(),
            found: None,
            reveal: None,
            at: None,
            scroll: UniformListScrollHandle::new(),
        }
    }

    fn value<'a>(&'a self, arg: &'a Argument, index: usize) -> &'a Value {
        self.draft.get(&index).or(arg.value.as_ref()).unwrap_or(&Value::Null)
    }

    fn shown<'a>(&'a self, args: &'a Arguments) -> &'a [usize] {
        self.found.as_deref().unwrap_or(&args.visible)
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
        let args = match self.model_at(scope) {
            Some(model) => model.arguments.as_deref(),
            None if scope == 0 => self.parameters.as_deref(),
            None => None,
        };
        args.filter(|_| self.allows_arguments(scope))
    }

    pub(super) fn arguments_mut(&mut self, scope: usize) -> Option<&mut Arguments> {
        if scope == 0 && self.model.is_none() {
            return self.parameters.as_deref_mut();
        }
        self.model_at_mut(scope)?.arguments.as_deref_mut()
    }

    /// Why the view has no page yet, with the editor open on what it waits for.
    pub(super) fn ask_arguments(&mut self, known: Option<Box<Arguments>>, refused: Option<(&str, &str)>, cx: &mut Context<Workbench>) {
        self.drop_filters();
        self.parameters = known;
        let Some(args) = self.arguments_at(0) else { return };
        let refused = refused.and_then(|(name, reason)| Some((args.fields.iter().position(|arg| arg.name == name)?, reason != "required")));
        let Some(index) = args.missing().or(refused.map(|(i, _)| i)) else { return };
        if self.begin_filters(0, cx) {
            let editor = self.filters.as_mut().unwrap();
            editor.reveal = Some(index);
            editor.error = refused.filter(|(_, wrong)| *wrong).map(|(i, _)| (i, "Check this value.".into()));
        }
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

    pub(super) fn begin_filters(&mut self, scope: usize, cx: &mut Context<Workbench>) -> bool {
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
                && let Some(args) = self.arguments_mut(previous.scope)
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
                .arguments_mut(scope)
                .and_then(|args| args.suspended.take())
                .filter(|s| s.generation == generation)
            {
                editor.draft = stored.draft;
                editor.error = stored.error;
                editor.retry = stored.retry;
            } else if let Some(args) = self.arguments_mut(scope) {
                args.fields.iter_mut().for_each(Argument::restore_op);
            }
            self.filters = Some(editor);
        }
        self.reset_input();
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
            field.column.as_ref().is_some_and(|c| c.op.unary()) || args.mode != Some(i)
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
        for arg in &mut self.arguments_mut(scope).unwrap().fields {
            if let Some(op) = arg.column.as_ref().map(|c| c.ops[0]) {
                arg.set_op(op);
            }
        }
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
        let Some(index) = editor.input else { return self.find_argument() };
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

    fn find_argument(&mut self) {
        let text = self.input.input.value.clone();
        let Some(scope) = self.filters.as_ref().filter(|e| e.find != text).map(|e| e.scope) else { return };
        let needle = text.trim().to_lowercase();
        let Some(args) = self.arguments_at(scope) else { return };
        let found = (!needle.is_empty()).then(|| {
            let has = |text: &str| text.to_lowercase().contains(&needle);
            args.visible.iter().copied().filter(|&i| has(&args.fields[i].caption) || has(&args.fields[i].name)).collect()
        });
        let editor = self.filters.as_mut().unwrap();
        editor.find = text;
        editor.found = found;
        editor.scroll.scroll_to_item(0, gpui::ScrollStrategy::Top);
    }

    pub(super) fn choose_op(&mut self, scope: usize, index: usize, op: Op, cx: &mut Context<Workbench>) {
        if !self.can_filter(scope) || !self.filters.as_ref().is_some_and(|e| e.open && e.scope == scope) {
            return;
        }
        let Some(arg) = self.arguments_mut(scope).and_then(|a| a.fields.get_mut(index)) else { return };
        let keep = arg.set_op(op);
        let editor = self.filters.as_mut().unwrap();
        if !keep {
            editor.draft.insert(index, Value::Null);
        }
        if editor.input == Some(index) && (!keep || op.unary()) {
            self.leave_argument_input();
        }
        self.schedule_arguments(cx);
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
        let args = self.arguments_at(scope).unwrap();
        let result = args.build(&editor.draft).and_then(|next| Ok((next, args.conditions(&editor.draft)?)));
        let editor = self.filters.as_mut().unwrap();
        editor.timer = None;
        editor.deferred = false;
        editor.retry = None;
        match result {
            Err((index, error)) => {
                editor.open = true;
                editor.error = Some((index, error));
                let args = self.arguments_at(scope).unwrap();
                let editor = self.filters.as_ref().unwrap();
                if let Some(pos) = editor.shown(args).iter().position(|&i| i == index) {
                    editor.scroll.scroll_to_item(pos, gpui::ScrollStrategy::Nearest);
                }
            }
            Ok((args, conditions)) => {
                editor.error = None;
                let movement = if auto {
                    PageMove::AutoFilters {
                        replace: editor.typing_history,
                    }
                } else {
                    PageMove::Filters
                };
                let query = self.query_at(scope);
                if self.args_at(scope) != &args || query.filters != conditions || query.offset != 0 || (scope == 0 && (self.model.is_none() || !query.search.is_empty())) {
                    if !auto {
                        self.leave_argument_input();
                    }
                    self.change_query(scope, args, conditions, movement);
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
        if self.model_at(model.scope).is_none() {
            // The form of a closed view has done its work.
            return self.drop_filters();
        }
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
        let empty = args.fields[index].empty();
        if !view.begin_filters(scope, cx) {
            return;
        }
        view.filters = Some(Editor::new(scope));
        if let Some(arg) = view.arguments_mut(scope).and_then(|a| a.fields.get_mut(index))
            && let Some(op) = arg.column.as_ref().map(|c| c.ops[0])
        {
            arg.set_op(op);
        }
        view.update_argument(scope, &name, empty, cx);
        view.filters.as_mut().unwrap().open = false;
        view.apply_arguments(scope, cx);
    }

    fn ozma_clear_filters(&mut self, scope: usize, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        if !view.begin_filters(scope, cx) {
            return;
        }
        let mut editor = Editor::new(scope);
        let args = view.arguments_mut(scope).unwrap();
        for i in args.chips.clone() {
            if !args.allows(i) || !args.fields[i].nullable() {
                continue;
            }
            let arg = &mut args.fields[i];
            if let Some(op) = arg.column.as_ref().map(|c| c.ops[0]) {
                arg.set_op(op);
            }
            editor.draft.insert(i, arg.empty());
        }
        editor.open = false;
        view.filters = Some(editor);
        view.reset_input();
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
        let empty = arg.empty();
        view.filters.as_mut().unwrap().input = None;
        view.reset_input();
        view.update_argument(scope, &name, empty, cx);
        window.focus(&self.editor_focus, cx);
        cx.notify();
    }
}
