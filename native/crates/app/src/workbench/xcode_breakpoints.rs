//! IsleCode's Xcode navigator on the existing debug model. The editor only commits on Save.
//! Adapter capabilities and session filters remain the source of truth during a debugging session.
use gpui::{
    AnyElement, Bounds, ClickEvent, Context, Div, FocusHandle, Keystroke, MouseButton, MouseDownEvent, Pixels, Point, SharedString, Window, div, prelude::*, px,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

use super::Workbench;
use super::debug_view::{BREAKPOINTS_VIEW, DebugTreeRow, Editing, ROW_HEIGHT};
use super::input_box_view::{InputId, InputLook, InputView};
use crate::commands::Outcome;
use crate::debug::{BaseBreakpoint, BreakpointsChange, ExceptionBreakpoint, FunctionBreakpoint, SymbolicOptions, generate_uuid};
use crate::input_box::InputBox;
use crate::menus::MenuAction;

const NAME: usize = 0;
const SYMBOL: usize = 1;
const MODULE: usize = 2;
const CONDITION: usize = 3;
const IGNORE: usize = 4;
const MESSAGE: usize = 5;
const FIELDS: [(&str, &str); 6] = [
    ("Name", "Optional breakpoint name"),
    ("Symbol", "Function or method name"),
    ("Module", "Executable or library name"),
    ("Condition", "Expression in the selected language"),
    ("Ignore", "0"),
    ("Log Message", "Message with %B, %H or %T"),
];

// The last three are ordinary LLDB symbols, editable to match the runtime in use.
const PRESETS: [(&str, &str, &str); 6] = [
    ("islecode.debug.swiftErrorBreakpoint", "Swift Error Breakpoint", "swift_throw"),
    ("islecode.debug.exceptionBreakpoint", "Exception Breakpoint", "objc_throw"),
    ("islecode.debug.symbolicBreakpoint", "Symbolic Breakpoint…", ""),
    ("islecode.debug.runtimeIssueBreakpoint", "Runtime Issue Breakpoint…", "swift_reportError"),
    ("islecode.debug.constraintBreakpoint", "Constraint Error Breakpoint…", "UIViewAlertForUnsatisfiableConstraints"),
    ("islecode.debug.testFailureBreakpoint", "Test Failure Breakpoint…", "-[XCTestCase recordIssue:]"),
];

pub(super) struct Field {
    pub input: InputBox,
    pub view: InputView,
    pub focus: FocusHandle,
}

pub(super) struct SymbolForm {
    original: Option<FunctionBreakpoint>,
    pub fields: [Field; 6],
    enabled: bool,
    log: bool,
    resume: bool,
    pub error: Option<String>,
    previous: Option<FocusHandle>,
}

struct FileGroup {
    path: String,
    key: String,
    indices: Vec<usize>,
}

pub(super) struct BreakpointNavigator {
    pub form: Option<Box<SymbolForm>>,
    anchor: Option<Point<Pixels>>,
    pub filter: Field,
    query: String,
    files: Vec<FileGroup>,
}

impl BreakpointNavigator {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            form: None,
            anchor: None,
            query: Default::default(),
            files: Vec::new(),
            filter: Field { input: InputBox::default(), view: Default::default(), focus: cx.focus_handle() },
        }
    }

    fn matches(&self, label: &str) -> bool {
        self.query.is_empty() || label.to_lowercase().contains(&self.query)
    }
}

impl SymbolForm {
    fn new(original: Option<FunctionBreakpoint>, preset: &str, window: &Window, cx: &mut gpui::App) -> Self {
        let mut fields = std::array::from_fn(|_| Field { input: InputBox::default(), view: Default::default(), focus: cx.focus_handle() });
        let bp = original.as_ref();
        let extra = bp.and_then(|bp| bp.symbolic.as_ref()).cloned().unwrap_or_default();
        let count = bp.and_then(|bp| bp.base.hit_condition.as_deref()).unwrap_or("1");
        let ignore = count.parse::<u32>().map(|hit| hit.saturating_sub(1).to_string()).unwrap_or_else(|_| count.to_owned());
        fields[NAME].input.set_value(extra.label);
        fields[SYMBOL].input.set_value(bp.map_or(preset, |bp| bp.name.as_str()).to_owned());
        fields[MODULE].input.set_value(extra.module);
        fields[CONDITION].input.set_value(bp.and_then(|bp| bp.base.condition.clone()).unwrap_or_default());
        fields[IGNORE].input.set_value(ignore);
        let log = extra.message.is_some();
        fields[MESSAGE].input.set_value(extra.message.unwrap_or_default());
        let enabled = bp.is_none_or(|bp| bp.base.enabled);
        Self { original, fields, enabled, log, resume: extra.auto_continue, error: None, previous: window.focused(cx) }
    }

    fn values(&self, existing: &[FunctionBreakpoint]) -> Result<FunctionBreakpoint, String> {
        let field = |index: usize| self.fields[index].input.value.trim();
        let label = field(NAME);
        if label.chars().next().is_some_and(char::is_numeric) || self.fields[NAME].input.value.chars().any(char::is_whitespace) {
            return Err("A name cannot start with a number or contain spaces.".into());
        }
        let symbol = field(SYMBOL);
        if symbol.is_empty() {
            return Err("Enter a function or method name.".into());
        }
        if self.fields.iter().any(|f| f.input.value.len() > 4096 || f.input.value.chars().any(char::is_control)) {
            return Err("Use a single line of at most 4096 bytes for each field.".into());
        }
        let module = field(MODULE);
        if module.contains(['/', '\\']) {
            return Err("Use the module name without a path.".into());
        }
        let ignore = match field(IGNORE) {
            "" => 0,
            value => {
                value.parse::<u32>().ok().filter(|n| *n < i32::MAX as u32).ok_or_else(|| "Ignore must be a nonnegative whole number below 2147483647.".to_owned())?
            }
        };
        if self.log && field(MESSAGE).is_empty() {
            return Err("Enter a log message or remove the action.".into());
        }
        if let Some(old) = &self.original
            && !existing.iter().any(|bp| bp.base.id == old.base.id)
        {
            return Err("The breakpoint was removed while editing.".into());
        }
        if existing.iter().any(|bp| bp.name == symbol && self.original.as_ref().is_none_or(|old| bp.base.id != old.base.id)) {
            return Err("LLDB already has a breakpoint for this symbol. Edit that breakpoint instead.".into());
        }
        let mut base = self.original.as_ref().map(|bp| bp.base.clone()).unwrap_or_else(|| BaseBreakpoint::new(generate_uuid(), &Value::Null));
        base.enabled = self.enabled;
        base.condition = (!field(CONDITION).is_empty()).then(|| field(CONDITION).to_owned());
        base.hit_condition = (ignore > 0).then(|| (ignore + 1).to_string());
        let options = SymbolicOptions {
            label: label.to_owned(),
            module: module.to_owned(),
            message: self.log.then(|| self.fields[MESSAGE].input.value.clone()),
            auto_continue: self.resume,
        };
        Ok(FunctionBreakpoint { base, name: symbol.into(), symbolic: Some(options) })
    }
}

impl Workbench {
    pub(super) fn xcode_navigator(&self) -> bool {
        self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true)) && self.islands_design() || self.xcode_session()
    }

    pub(super) fn register_xcode_breakpoint_commands(&mut self) {
        for (command, _, preset) in PRESETS {
            self.commands.register(command, move |wb, _, window, cx| {
                if wb.xcode_navigator() {
                    match preset {
                        "swift_throw" => wb.enable_exception_filter(preset, "Swift Throw", cx),
                        "objc_throw" => wb.enable_exception_filter(preset, "Objective-C Throw", cx),
                        _ => wb.open_symbol_form(None, preset, window, cx),
                    }
                }
                Outcome::done()
            });
        }
    }

    fn enable_exception_filter(&mut self, filter: &str, label: &str, cx: &mut Context<Self>) {
        let model = &mut self.debug.model;
        let session = self.debug.focus.session.as_deref();
        let existing = model.exception_breakpoints.iter_mut().find(|bp| bp.filter == filter && (session.is_none() || bp.is_supported_session(session)));
        match existing {
            Some(bp) => {
                bp.base.enabled = true;
                bp.fallback = true;
            }
            None if session.is_none() => {
                model.exception_breakpoints.push(ExceptionBreakpoint {
                    base: BaseBreakpoint::new(generate_uuid(), &Value::Null),
                    label: label.into(),
                    filter: filter.into(),
                    fallback: true,
                    supports_condition: true,
                    description: None,
                    condition_description: None,
                    supported_sessions: vec![],
                });
            }
            None => {
                self.notify_error("This debug adapter does not support the selected exception breakpoint.");
                return;
            }
        }
        self.debug_view.collapsed_rows.remove("isle-breakpoints");
        self.breakpoints_changed(BreakpointsChange::default(), true, cx);
    }

    pub(super) fn new_breakpoint_menu(&self, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        div()
            .id("isle-new-breakpoint")
            .debug_selector(|| "isle-new-breakpoint".into())
            .size(px(22.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .child(self.icon("add", 16., 16., self.foreground_or("icon.foreground")))
            .on_click(cx.listener(|wb, event: &ClickEvent, window, cx| {
                cx.stop_propagation();
                wb.debug_view.navigator.anchor = Some(event.position());
                let actions = PRESETS
                    .iter()
                    .map(|&(id, title, preset)| {
                        let exception = matches!(preset, "swift_throw" | "objc_throw");
                        let session = wb.debug.focus.session.as_deref();
                        let filter = wb.debug.model.exception_breakpoints_for(session).find(|bp| bp.filter == preset);
                        let enabled = if exception {
                            session.is_none() || filter.is_some()
                        } else {
                            wb.debug.focused_session().is_none_or(|s| s.capabilities["supportsFunctionBreakpoints"] == true)
                        };
                        MenuAction::Command {
                            id: id.to_owned(),
                            title: title.to_owned(),
                            enabled,
                            checked: exception && filter.is_some_and(|bp| bp.base.enabled),
                            alt: None,
                        }
                    })
                    .collect();
                wb.show_context_menu_actions(actions, &wb.key_context(window), Bounds::new(event.position(), Default::default()), Vec::new(), window, cx);
            }))
    }

    fn open_symbol_form(&mut self, original: Option<FunctionBreakpoint>, preset: &str, window: &mut Window, cx: &mut Context<Self>) {
        let mut form = Box::new(SymbolForm::new(original, preset, window, cx));
        form.fields[SYMBOL].input.select_all();
        self.debug_view.navigator.form = Some(form);
        self.focus_symbol_field(SYMBOL, window, cx);
    }

    fn focus_symbol_field(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(form) = &self.debug_view.navigator.form {
            window.focus(&form.fields[index].focus, cx);
            self.blink_caret(InputId::Symbolic(index), window, cx);
            cx.notify();
        }
    }

    fn close_symbol_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(form) = self.debug_view.navigator.form.take() {
            let fallback = &self.debug_view.list_focus[BREAKPOINTS_VIEW];
            window.focus(form.previous.as_ref().unwrap_or(fallback), cx);
            cx.notify();
        }
    }

    fn save_symbol_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &mut self.debug_view.navigator.form else { return };
        let model = &mut self.debug.model;
        let breakpoint = match form.values(&model.function_breakpoints) {
            Ok(bp) => bp,
            Err(error) => {
                form.error = Some(error);
                cx.notify();
                return;
            }
        };
        let id = breakpoint.base.id.clone();
        let change = if let Some(existing) = model.function_breakpoints.iter_mut().find(|bp| bp.base.id == id) {
            *existing = breakpoint;
            BreakpointsChange { changed: vec![id.clone()], ..Default::default() }
        } else {
            model.function_breakpoints.push(breakpoint);
            BreakpointsChange { added: vec![id.clone()], ..Default::default() }
        };
        self.debug_view.selected = Some(format!("function/{id}"));
        self.debug_view.collapsed_rows.remove("isle-breakpoints");
        self.close_symbol_form(window, cx);
        self.breakpoints_changed(change, true, cx);
    }

    pub(super) fn symbol_form_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(form) = self.debug_view.navigator.form.as_ref() else { return false };
        match key.key.as_str() {
            "escape" => self.close_symbol_form(window, cx),
            "enter" => self.save_symbol_form(window, cx),
            "tab" => {
                let count = if form.log { 6 } else { 5 };
                let position = form.fields.iter().position(|field| field.focus.is_focused(window)).unwrap_or(0);
                self.focus_symbol_field((position + if key.modifiers.shift { count - 1 } else { 1 }) % count, window, cx);
            }
            _ => return false,
        }
        true
    }
}

impl Workbench {
    fn symbol_toggle(
        &self,
        key: &'static str,
        text: &'static str,
        checked: bool,
        cx: &mut Context<Self>,
        toggle: impl Fn(&mut SymbolForm) + 'static,
    ) -> gpui::Stateful<Div> {
        div()
            .id(key)
            .debug_selector(move || key.into())
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(7.))
            .flex_none()
            .child(self.checkbox(checked, false))
            .child(text)
            .on_click(cx.listener(move |wb, _: &ClickEvent, _, cx| {
                if let Some(form) = wb.debug_view.navigator.form.as_mut() {
                    toggle(form);
                    cx.notify();
                }
            }))
    }

    fn symbol_field(&self, index: usize, form: &SymbolForm, window: &Window, cx: &mut Context<Self>) -> Div {
        let (name, placeholder) = FIELDS[index];
        let field = &form.fields[index];
        let focused = field.focus.is_focused(window);
        let id = InputId::Symbolic(index);
        let input = self.input_text(id, InputLook { password: false, placeholder: Some(placeholder.into()), focused }, cx);
        let side = self.foreground_or("descriptionForeground");
        let box_border = self.color(if focused { "focusBorder" } else { "input.border" });
        let editor = div()
            .id(("isle-symbol-field", index))
            .debug_selector(move || format!("isle-symbol-{index}"))
            .flex()
            .min_w_0()
            .items_center()
            .h(px(27.))
            .px(px(7.))
            .border_1()
            .rounded(px(6.))
            .border_color(box_border)
            .bg(self.color("input.background"))
            .text_color(self.foreground_or("input.foreground"))
            .when(index == IGNORE, |box_| box_.w(px(78.)))
            .when(index != IGNORE, |box_| box_.flex_1())
            .child(div().flex_1().min_w_0().flex().h(px(18.)).child(input))
            .on_mouse_down(MouseButton::Left, cx.listener(move |wb, _, win, cx| wb.focus_symbol_field(index, win, cx)));
        div()
            .flex()
            .items_center()
            .flex_none()
            .gap(px(9.))
            .child(div().w(px(94.)).flex_none().text_right().text_color(side).child(name))
            .child(editor)
            .when(index == IGNORE, |row| row.child(div().text_color(side).child("times before stopping")))
    }

    pub(super) fn symbol_form(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let navigator = &self.debug_view.navigator;
        let form = navigator.form.as_ref()?;
        let viewport = window.viewport_size();
        let width = (f32::from(viewport.width) - 24.).clamp(250., 472.);
        let max_height = (f32::from(viewport.height) - 24.).max(130.);
        let height = (356_f32 + if form.log { 56. } else { 0. } + if form.error.is_some() { 48. } else { 0. }).min(max_height);
        let (left, top) = navigator
            .anchor
            .map(|anchor| (f32::from(anchor.x) - 94., f32::from(anchor.y) + 7.))
            .unwrap_or(((f32::from(viewport.width) - width) * 0.5, (f32::from(viewport.height) - height) * 0.5));
        let left = left.min(f32::from(viewport.width) - width - 12.).max(12.);
        let top = top.min(f32::from(viewport.height) - height - 12.).max(12.);
        let mut edge = self.foreground_or("widget.border");
        edge.a *= 0.28;
        let muted = self.foreground_or("descriptionForeground");
        let enable = self.symbol_toggle("isle-enable-symbol", "Enable Symbolic Breakpoint", form.enabled, cx, |form| form.enabled ^= true);
        let resume = self.symbol_toggle("isle-symbol-resume", "Automatically Continue After Evaluating Actions", form.resume, cx, |form| form.resume ^= true);
        let log_label = if form.log { "Remove Action" } else { "Add Log Action" };
        let log = self.debug_chip("isle-log-toggle", log_label, form.log, cx, |wb, window, cx| {
            if let Some(form) = wb.debug_view.navigator.form.as_mut() {
                form.log ^= true;
                form.error = None;
                let index = if form.log { MESSAGE } else { IGNORE };
                wb.focus_symbol_field(index, window, cx);
            }
        });
        let cancel = self.comment_form_button("isle-dismiss-symbol".into(), "Cancel".into(), true, false, Self::close_symbol_form, cx);
        let save = self.comment_form_button("isle-save-symbol".into(), "Save".into(), true, true, Self::save_symbol_form, cx);
        let buttons = div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(7.))
            .pt(px(8.))
            .when_some(form.original.as_ref().map(|bp| bp.base.id.clone()), |group, id| {
                group.child(
                    self.debug_chip("isle-delete-symbol", "Delete", false, cx, move |wb, window, cx| {
                        let change = wb.debug.model.remove_function_breakpoints(Some(&id));
                        wb.close_symbol_form(window, cx);
                        wb.breakpoints_changed(change, true, cx);
                    })
                    .text_color(self.foreground_or("errorForeground")),
                )
            })
            .child(div().flex_1())
            .child(cancel.rounded(px(6.)))
            .child(save.rounded(px(6.)).debug_selector(|| "isle-save-symbol".into()));
        let card = div()
            .id("isle-breakpoint-form")
            .debug_selector(|| "isle-breakpoint-form".into())
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px(width))
            .max_h(px(max_height))
            .overflow_y_scroll()
            .rounded(px(13.))
            .shadow_lg()
            .border_1()
            .border_color(edge)
            .bg(self.color("editorWidget.background"))
            .text_color(self.foreground_or("editorWidget.foreground"))
            .text_size(px(12.))
            .line_height(px(18.))
            .p(px(15.))
            .flex()
            .flex_col()
            .gap(px(7.))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(enable.font_weight(gpui::FontWeight::SEMIBOLD).mb(px(2.)))
            .child(self.symbol_field(NAME, form, window, cx))
            .child(div().pl(px(103.)).text_color(muted).text_size(px(11.)).child("No leading numbers or spaces in names."))
            .child(self.symbol_field(SYMBOL, form, window, cx))
            .child(self.symbol_field(MODULE, form, window, cx))
            .child(self.symbol_field(CONDITION, form, window, cx))
            .child(self.symbol_field(IGNORE, form, window, cx))
            .child(div().flex().items_center().gap(px(9.)).child(div().text_right().w(px(94.)).text_color(muted).child("Action")).child(log))
            .when(form.log, |card| {
                card.child(self.symbol_field(MESSAGE, form, window, cx))
                    .child(div().pl(px(103.)).text_size(px(11.)).text_color(muted).child("%B name    %H hit count    %T thread ID"))
            })
            .child(resume)
            .when_some(form.error.as_ref(), |card, error| card.child(div().text_color(self.foreground_or("errorForeground")).child(error.clone())))
            .child(buttons);
        Some(
            div()
                .id("isle-symbol-block")
                .absolute()
                .inset_0()
                .occlude()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|wb, _: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        wb.close_symbol_form(window, cx);
                    }),
                )
                .child(card)
                .into_any_element(),
        )
    }
}

const WORKSPACE: &str = "isle-breakpoints";

// The open buffer may have unsaved edits. Never open a file just to decorate a row.
fn nearby_method(lines: &[String], line: u32) -> Option<String> {
    let before = lines.get(..line as usize)?;
    for raw in before.iter().rev().take(32) {
        let text = raw.get(..raw.len().min(256)).unwrap_or("").trim_start();
        if text.starts_with("//") || text.starts_with("/*") {
            continue;
        }
        if let Some((prefix, rest)) = text.split_once("func ")
            && (prefix.is_empty() || prefix.ends_with(char::is_whitespace))
            && let Some((name, _)) = rest.split_once('(')
            && !name.is_empty()
            && !name.contains(['{', '}', '='])
        {
            return Some(format!("{}()", name.trim()));
        }
        if matches!(text.as_bytes().first(), Some(b'-' | b'+'))
            && text[1..].trim_start().starts_with('(')
            && let Some((_, tail)) = text.split_once(')')
            && let Some(name) = tail.trim_start().split([':', ' ', '{', ';']).next().filter(|n| !n.is_empty())
        {
            return Some(name.to_owned());
        }
    }
    None
}

impl Workbench {
    fn breakpoint_site(&self, path: &Path, line: u32) -> String {
        let method = self.editors.model("file", path).and_then(|editor| nearby_method(&editor.document().lines, line));
        method.map_or_else(|| format!("Line {line}"), |name| format!("{name}  {line}"))
    }

    /// Rebuild the projection only on model changes and filter edits. A shared basename does not imply the same URI.
    pub(super) fn index_source_breakpoints(&mut self) {
        let mut files = BTreeMap::new();
        let nav = &self.debug_view.navigator;
        for (index, bp) in self.debug.model.breakpoints.iter().enumerate() {
            let path = crate::uri::json_fs_path(&bp.uri);
            if !nav.matches(&path) && !nav.matches(&self.breakpoint_site(Path::new(&path), bp.line_number())) {
                continue;
            }
            let key = format!("isle-file/{}", bp.uri_string());
            let label = Path::new(&path).file_name().unwrap_or_default().to_string_lossy().to_lowercase();
            files.entry((label, key.clone())).or_insert_with(|| FileGroup { path, key, indices: Vec::new() }).indices.push(index);
        }
        self.debug_view.navigator.files = files.into_values().collect();
    }

    pub(super) fn edit_breakpoint_filter(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let nav = &mut self.debug_view.navigator;
        edit(&mut nav.filter.input);
        let query = nav.filter.input.value.trim().to_lowercase();
        if nav.query != query {
            nav.query = query;
            self.index_source_breakpoints();
            self.scrollable_handle(BREAKPOINTS_VIEW).set_offset(Default::default());
        }
        cx.notify();
    }

    pub(super) fn navigator_footer(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let filter = &self.debug_view.navigator.filter;
        let focused = filter.focus.is_focused(window);
        let input = self.input_text(InputId::BreakpointFilter, InputLook { password: false, placeholder: Some("Filter Breakpoints".to_owned()), focused }, cx);
        let field = div()
            .flex_1()
            .min_w_0()
            .h(px(23.))
            .rounded(px(6.))
            .border_1()
            .border_color(self.color(if focused { "focusBorder" } else { "input.border" }))
            .bg(self.color("input.background"))
            .flex()
            .items_center()
            .gap(px(4.))
            .px(px(6.))
            .child(self.icon("filter", 13., 13., self.foreground_or("descriptionForeground")))
            .child(div().flex_1().min_w_0().flex().h(px(18.)).text_size(px(12.)).child(input))
            .when(!filter.input.value.is_empty(), |field| {
                field.child(
                    self.debug_chip("isle-breakpoint-clear", "×", false, cx, |wb, _, cx| wb.edit_breakpoint_filter(|input| input.set_value(String::new()), cx)),
                )
            });
        div()
            .flex()
            .items_center()
            .flex_none()
            .gap(px(5.))
            .h(px(31.))
            .px(px(6.))
            .border_t_1()
            .border_color(self.color("panel.border"))
            .child(self.new_breakpoint_menu(cx))
            .child(field)
    }

    pub(super) fn navigator_height(&self, rows: usize) -> f32 {
        let count = if self.debug_view.collapsed_rows.contains(WORKSPACE) {
            1
        } else {
            1 + (rows + self.debug.model.data_breakpoints.len() + self.debug_view.navigator.files.len()).max(1)
        };
        count.min(9) as f32 * ROW_HEIGHT + 31.
    }

    fn breakpoint_group(&self, key: &str, icon: Div, title: String, detail: Option<String>, depth: usize, focused: bool, cx: &Context<Self>) -> DebugTreeRow {
        let selected = self.row_selected(key);
        let expanded = !self.debug_view.collapsed_rows.contains(key);
        let key = key.to_owned();
        let row = self
            .debug_row(key.clone(), depth, Some(expanded), selected, focused, cx)
            .gap(px(4.))
            .child(icon)
            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().font_weight(gpui::FontWeight::MEDIUM).child(title))
            .when_some(detail, |row, text| {
                row.child(div().text_size(px(11.)).whitespace_nowrap().text_color(self.foreground_or("descriptionForeground")).child(text))
            })
            .on_click(cx.listener(move |wb, _: &ClickEvent, _, cx| {
                if expanded {
                    wb.debug_view.collapsed_rows.insert(key.clone());
                } else {
                    wb.debug_view.collapsed_rows.remove(&key);
                }
                cx.notify();
            }));
        (row.into_any_element(), depth, selected)
    }

    fn breakpoint_tag(&self, base: &BaseBreakpoint, cx: &Context<Self>) -> gpui::Stateful<Div> {
        let id = base.id.clone();
        let enabled = base.enabled;
        let active = enabled && self.debug.model.breakpoints_activated;
        let tint = self.foreground_or(if active { "textLink.foreground" } else { "disabledForeground" });
        let mut fill = tint;
        if !active || !base.verified() {
            fill.a *= 0.15;
        }
        let selector = format!("check-{id}");
        div()
            .id(SharedString::from(selector.clone()))
            .debug_selector(move || selector)
            .w(px(31.))
            .h(px(ROW_HEIGHT))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .child(div().rounded_l(px(3.)).rounded_r(px(6.)).w(px(21.)).h(px(11.)).bg(fill).border_1().border_color(tint))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |wb, _: &ClickEvent, _, cx| {
                cx.stop_propagation();
                let change = wb.debug.model.set_enablement(&id, !enabled);
                wb.breakpoints_changed(change, true, cx);
            }))
    }

    fn breakpoint_entry(
        &self,
        key: &str,
        base: &BaseBreakpoint,
        badge: &'static str,
        label: String,
        depth: usize,
        focused: bool,
        cx: &Context<Self>,
    ) -> gpui::Stateful<Div> {
        let adapter_id = self.debug.focus.session.as_deref().and_then(|session| base.id_from_adapter(session));
        let muted = self.foreground_or("descriptionForeground");
        self.debug_row(key.to_owned(), depth, None, self.row_selected(key), focused, cx)
            .gap(px(5.))
            .pr(px(3.))
            .child(
                div()
                    .size(px(15.))
                    .flex_none()
                    .rounded(px(4.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(11.))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(self.foreground_or("button.foreground"))
                    .bg(self.color("button.background"))
                    .child(badge),
            )
            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().when(!base.enabled, |s| s.text_color(muted)).child(label))
            .when_some(adapter_id, |row, id| row.child(div().text_color(muted).text_size(px(11.)).whitespace_nowrap().child(format!("ID {id}"))))
            .child(div().flex_1())
            .child(self.breakpoint_tag(base, cx))
    }

    fn source_breakpoint_row(&self, bp: &crate::debug::Breakpoint, path: &Path, focused: bool, cx: &Context<Self>) -> DebugTreeRow {
        let key = format!("breakpoint/{}", bp.id());
        let selected = self.row_selected(&key);
        let id = bp.id().to_owned();
        let line = bp.line_number();
        let location = (bp.uri["scheme"] == "file").then(|| path.to_path_buf());
        let label = self.breakpoint_site(path, line);
        let badge = if bp.base.log_message.is_some() {
            "L"
        } else if label.starts_with("Line ") {
            "B"
        } else {
            "M"
        };
        let row = self
            .breakpoint_entry(&key, &bp.base, badge, label, 2, focused, cx)
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |wb, event: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    let Some(bp) = wb.debug.model.breakpoint(&id).cloned() else { return };
                    let uri = bp.uri.clone();
                    let column = bp.column();
                    let actions = wb.breakpoint_menu_actions(vec![bp], uri, line, column);
                    wb.show_context_menu_actions(actions, &wb.key_context(window), super::editor_menus::point_anchor(event.position), Vec::new(), window, cx);
                }),
            )
            .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                let Some(path) = &location else { return };
                wb.open_file(path.clone(), false, window, cx);
                let line = line as usize;
                wb.select_range(
                    path,
                    crate::anything_quick_access::TextRange { start_line_number: line, start_column: 1, end_line_number: line, end_column: 1 },
                    cx,
                );
            }));
        (row.into_any_element(), 2, selected)
    }

    pub(super) fn xcode_breakpoint_rows(&self, focused: bool, window: &Window, cx: &mut Context<Self>) -> Vec<DebugTreeRow> {
        let model = &self.debug.model;
        let nav = &self.debug_view.navigator;
        let exceptions = || model.exception_breakpoints_for(self.debug.focus.session.as_deref());
        let total =
            model.breakpoints.len() + model.function_breakpoints.len() + model.instruction_breakpoints.len() + model.data_breakpoints.len() + exceptions().count();
        let count = format!("{total} Breakpoint{}", if total == 1 { "" } else { "s" });
        let icon = self.icon("project", 16., 15., self.foreground_or("textLink.foreground"));
        let mut rows = vec![self.breakpoint_group(WORKSPACE, icon, "Workspace".into(), Some(count), 0, focused, cx)];
        if self.debug_view.collapsed_rows.contains(WORKSPACE) {
            return rows;
        }
        let range = self.list_view_range(BREAKPOINTS_VIEW, window);
        let visible = (range.start / ROW_HEIGHT).floor() as usize..(range.end / ROW_HEIGHT).ceil() as usize + 1;
        let gap = |rows: &mut Vec<DebugTreeRow>, count: usize, depth| {
            if count > 0 {
                rows.push((div().h(px(count as f32 * ROW_HEIGHT)).into_any_element(), depth, false));
            }
        };
        let mut offset = 1;
        let mut skipped = 0;
        for group in &nav.files {
            let expanded = !self.debug_view.collapsed_rows.contains(&group.key);
            let height = 1 + if expanded { group.indices.len() } else { 0 };
            if offset + height <= visible.start || offset >= visible.end {
                skipped += height;
                offset += height;
                continue;
            }
            gap(&mut rows, std::mem::take(&mut skipped), 1);
            let path = Path::new(&group.path);
            let foreground = self.foreground_or("icon.foreground");
            let icon = self
                .file_icons
                .as_ref()
                .and_then(|theme| theme.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 13., ROW_HEIGHT, foreground))
                .unwrap_or_else(|| self.icon("file", 16., 15., foreground));
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            rows.push(self.breakpoint_group(&group.key, icon, name, None, 1, focused, cx));
            offset += 1;
            if !expanded {
                continue;
            }
            let len = group.indices.len();
            let start = visible.start.saturating_sub(offset).min(len);
            let end = visible.end.saturating_sub(offset).min(len);
            gap(&mut rows, start, 2);
            for &index in &group.indices[start..end] {
                if let Some(bp) = model.breakpoints.get(index) {
                    rows.push(self.source_breakpoint_row(bp, path, focused, cx));
                }
            }
            gap(&mut rows, len - end, 2);
            offset += len;
        }
        gap(&mut rows, skipped, 1);
        for bp in &model.function_breakpoints {
            let options = bp.symbolic.as_ref();
            let label = options.map(|o| o.label.as_str()).filter(|name| !name.is_empty()).unwrap_or(&bp.name);
            if !nav.matches(label) && !nav.matches(&bp.name) && !options.is_some_and(|o| nav.matches(&o.module)) {
                continue;
            }
            let id = bp.base.id.clone();
            let key = format!("function/{id}");
            let row =
                self.breakpoint_entry(&key, &bp.base, "Σ", label.to_owned(), 1, focused, cx).on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                    if let Some(current) = wb.debug.model.function_breakpoints.iter().find(|bp| bp.base.id == id).cloned() {
                        wb.debug_view.navigator.anchor = Some(event.position());
                        wb.open_symbol_form(Some(current), "", window, cx);
                    }
                }));
            rows.push((row.into_any_element(), 1, self.row_selected(&key)));
        }
        if self.debug_view.editing == Some(Editing::NewFunctionBreakpoint) {
            rows.push((self.debug_input_row("function/new".into(), 1, focused, window, cx), 1, false));
        }
        let mut append = |category: &str, bp: &BaseBreakpoint, badge, label: String| {
            if nav.matches(&label) {
                let key = format!("{category}/{}", bp.id);
                rows.push((self.breakpoint_entry(&key, bp, badge, label, 1, focused, cx).into_any_element(), 1, self.row_selected(&key)));
            }
        };
        for bp in exceptions() {
            append("exception", &bp.base, "!", bp.label.clone());
        }
        for bp in &model.data_breakpoints {
            append("data", &bp.base, "D", bp.description.clone());
        }
        for bp in &model.instruction_breakpoints {
            append("instruction", &bp.base, "I", format!("0x{:x}", bp.address));
        }
        if rows.len() == 1 {
            let text = if nav.query.is_empty() { "Use + to add a breakpoint." } else { "No matching breakpoints." };
            rows.push((div().pl(px(30.)).h(px(ROW_HEIGHT)).text_color(self.foreground_or("descriptionForeground")).child(text).into_any_element(), 1, false));
        }
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::islands::tests::{Folder, click, run, shown, window};
    use gpui::TestAppContext;
    use serde_json::json;

    #[gpui::test]
    fn xcode_symbol_form_round_trips_actions_validates_and_cancels(cx: &mut TestAppContext) {
        let folder = Folder::new("isle-symbols");
        let (wb, cx) = window(&folder, "islands", cx);
        wb.update(cx, |wb, cx| {
            wb.context_keys.insert("rscode.xcode.active".to_owned(), json!(true));
            wb.show_debug_view(cx);
            cx.notify();
        });
        cx.update(|window, cx| drop(window.draw(cx)));
        click("isle-new-breakpoint", cx);
        wb.read_with(cx, |wb, _| {
            let actions = &wb.context_menu.as_ref().unwrap().levels[0].actions;
            assert_eq!(actions.len(), 6);
            assert!(matches!(&actions[2], MenuAction::Command { id, enabled: true, .. } if id == "islecode.debug.symbolicBreakpoint"));
        });
        cx.simulate_keystrokes("escape");
        run(&wb, "islecode.debug.symbolicBreakpoint", cx);
        assert!(cx.debug_bounds("isle-breakpoint-form").is_some());
        cx.simulate_keystrokes("enter");
        wb.read_with(cx, |wb, _| {
            assert!(wb.debug.model.function_breakpoints.is_empty());
            assert!(wb.debug_view.navigator.form.as_ref().unwrap().error.is_some());
        });
        cx.simulate_keystrokes("r u n");
        click("isle-log-toggle", cx);
        wb.update_in(cx, |wb, window, cx| {
            let form = wb.debug_view.navigator.form.as_ref().unwrap();
            assert_eq!(form.fields[SYMBOL].input.value, "run");
            assert!(form.fields[MESSAGE].focus.is_focused(window));
            for (index, value) in [(MODULE, "App"), (IGNORE, "2"), (NAME, "Hit"), (CONDITION, "count == 3"), (MESSAGE, "%B: %H")] {
                wb.edit_input_box(InputId::Symbolic(index), window, cx, |input| input.set_value(value.to_owned()));
            }
        });
        click("isle-symbol-resume", cx);
        click("isle-save-symbol", cx);
        let id = wb.read_with(cx, |wb, _| {
            assert!(wb.debug_view.navigator.form.is_none());
            let bp = &wb.debug.model.function_breakpoints[0];
            assert_eq!(bp.base.hit_condition.as_deref(), Some("3"));
            assert_eq!(bp.base.condition.as_deref(), Some("count == 3"));
            let options = bp.symbolic.as_ref().unwrap();
            assert_eq!((&options.label[..], &options.module[..], options.message.as_deref(), options.auto_continue), ("Hit", "App", Some("%B: %H"), true));
            bp.base.id.clone()
        });
        click(&format!("check-{id}"), cx);
        wb.read_with(cx, |wb, _| {
            assert!(!wb.debug.model.function_breakpoints[0].base.enabled);
            assert!(wb.debug_view.navigator.form.is_none());
        });
        click(&format!("function/{id}"), cx);
        cx.simulate_keystrokes("x escape");
        wb.read_with(cx, |wb, _| assert_eq!(wb.debug.model.function_breakpoints[0].name, "run"));
        click(&format!("function/{id}"), cx);
        click("isle-delete-symbol", cx);
        wb.read_with(cx, |wb, _| assert!(wb.debug.model.function_breakpoints.is_empty()));
        run(&wb, "islecode.debug.swiftErrorBreakpoint", cx);
        run(&wb, "islecode.debug.swiftErrorBreakpoint", cx);
        wb.read_with(cx, |wb, _| {
            let filters = &wb.debug.model.exception_breakpoints;
            assert_eq!(filters.len(), 1);
            assert_eq!(filters[0].filter, "swift_throw");
            assert!(filters[0].base.enabled);
        });
    }

    #[gpui::test]
    fn xcode_navigator_distinguishes_equal_filenames_and_reveals_a_filtered_method(cx: &mut TestAppContext) {
        let folder = Folder::new("isle-groups");
        let a = folder.0.join("App/Model.swift");
        let b = folder.0.join("Kit/Model.swift");
        for file in [&a, &b] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "func configure() {\n    run()\n}\n").unwrap();
        }
        let (wb, cx) = window(&folder, "islands", cx);
        let (first, second, group) = wb.update_in(cx, |wb, window, cx| {
            wb.context_keys.insert("rscode.xcode.active".to_owned(), json!(true));
            wb.open_file(a.clone(), true, window, cx);
            let mut add = |path: &Path| {
                let change = wb.debug.model.add_breakpoints(&json!({ "scheme": "file", "path": path }), vec![crate::debug::BreakpointData::at(2)]);
                let key = format!("breakpoint/{}", change.added[0]);
                wb.breakpoints_changed(change, false, cx);
                key
            };
            let keys = (add(&a), add(&b));
            wb.show_debug_view(cx);
            cx.notify();
            let groups = &wb.debug_view.navigator.files;
            assert_eq!(groups.len(), 2);
            assert_eq!(wb.breakpoint_site(&a, 2), "configure()  2");
            (keys.0, keys.1, groups.iter().find(|g| Path::new(&g.path) == a).unwrap().key.clone())
        });
        cx.update(|window, cx| drop(window.draw(cx)));
        click(&group, cx);
        assert!(shown(cx, &first).is_none());
        assert!(shown(cx, &second).is_some());
        click(&group, cx);
        wb.update(cx, |wb, cx| wb.edit_breakpoint_filter(|input| input.set_value("CONFIGURE".into()), cx));
        cx.update(|window, cx| drop(window.draw(cx)));
        assert!(shown(cx, &first).is_some());
        assert!(shown(cx, &second).is_none());
        click("isle-breakpoint-clear", cx);
        click(&second, cx);
        wb.read_with(cx, |wb, _| assert_eq!(wb.editors.active().unwrap().document().path, b));
    }
}
