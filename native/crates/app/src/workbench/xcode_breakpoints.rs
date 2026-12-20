//! IsleCode's Xcode navigator on the existing debug model. The editor only commits on Save.
//! Adapter capabilities and session filters remain the source of truth during a debugging session.
use gpui::{
    Bounds, ClickEvent, Context, Div, FocusHandle, MouseButton, MouseDownEvent, Pixels, Point, Role, SharedString, Window, div, prelude::*, px,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

use super::Workbench;
use super::debug_view::{BREAKPOINTS_VIEW, DebugTreeRow, Editing, ROW_HEIGHT};
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook, InputView};
use crate::commands::Outcome;
use crate::debug::{BaseBreakpoint, BreakpointsChange, ExceptionBreakpoint, FunctionBreakpoint, SymbolicOptions, generate_uuid};
use crate::debug::symbolic::{Action, ActionKind, EXCEPTION_FILTERS};
use super::context_menu::ItemRun;
use crate::input_box::InputBox;
use crate::menus::MenuAction;

mod editor;
use editor::Control;

const NAME: usize = 0;
const SYMBOL: usize = 1;
const MODULE: usize = 2;
const CONDITION: usize = 3;
const IGNORE: usize = 4;
const FIELDS: [(&str, &str); 5] = [
    ("Name", "Optional breakpoint name"),
    ("Symbol", "Function or method name"),
    ("Module", "Executable or library name"),
    ("Condition", "Expression in the selected language"),
    ("Ignore", "0"),
];

// The last three are ordinary LLDB symbols, editable to match the runtime in use.
const PRESETS: [(&str, &str, &str); 6] = [
    ("islecode.debug.swiftErrorBreakpoint", "Swift Error Breakpoint", "swift_throw"),
    ("islecode.debug.exceptionBreakpoint", "Exception Breakpoint…", "exception"),
    ("islecode.debug.symbolicBreakpoint", "Symbolic Breakpoint…", ""),
    ("islecode.debug.runtimeIssueBreakpoint", "Runtime Issue Breakpoint…", "swift_reportError"),
    ("islecode.debug.constraintBreakpoint", "Constraint Error Breakpoint", "UIViewAlertForUnsatisfiableConstraints"),
    ("islecode.debug.testFailureBreakpoint", "Test Failure Breakpoint", "-[XCTestCase recordIssue:]"),
];

pub(super) struct Field {
    pub input: InputBox,
    pub view: InputView,
    pub focus: FocusHandle,
    action: Option<ActionKind>,
}

impl Field {
    fn new(cx: &mut gpui::App) -> Self {
        Self { input: InputBox::default(), view: Default::default(), focus: cx.focus_handle(), action: None }
    }

    fn action(kind: ActionKind, value: String, cx: &mut gpui::App) -> Self {
        Self { input: InputBox::new(value), action: Some(kind), ..Self::new(cx) }
    }
}

pub(super) struct SymbolForm {
    original: Option<FunctionBreakpoint>,
    // The fixed fields followed by one draft per action. InputId::Symbolic addresses both.
    pub fields: Vec<Field>,
    enabled: bool,
    buttons: FocusHandle,
    active: Control,
    scroll: gpui::ScrollHandle,
    actions_scroll: gpui::UniformListScrollHandle,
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
    named_only: bool,
    enabled_only: bool,
    files: Vec<FileGroup>,
}

impl BreakpointNavigator {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            form: None,
            anchor: None,
            query: Default::default(),
            named_only: false,
            enabled_only: false,
            files: Vec::new(),
            filter: Field::new(cx),
        }
    }

    fn filtered(&self) -> bool {
        self.named_only || self.enabled_only || !self.query.is_empty()
    }

    // Global deactivation mutes all breakpoints without changing their individual switches.
    fn includes(&self, base: &BaseBreakpoint, name: Option<&str>) -> bool {
        (!self.enabled_only || base.enabled) && (!self.named_only || name.is_some())
    }

    fn matches(&self, label: &str) -> bool {
        self.query.is_empty() || label.to_lowercase().contains(&self.query)
    }
}

impl SymbolForm {
    fn new(original: Option<FunctionBreakpoint>, preset: &str, window: &Window, cx: &mut gpui::App) -> Self {
        let mut fields: Vec<_> = FIELDS.iter().map(|_| Field::new(cx)).collect();
        let bp = original.as_ref();
        let extra = bp.and_then(|bp| bp.symbolic.as_ref()).cloned().unwrap_or_default();
        let count = bp.and_then(|bp| bp.base.hit_condition.as_deref()).unwrap_or("1");
        let ignore = count.parse::<u32>().map(|hit| hit.saturating_sub(1).to_string()).unwrap_or_else(|_| count.to_owned());
        fields[NAME].input.set_value(extra.label);
        fields[SYMBOL].input.set_value(bp.map_or(preset, |bp| bp.name.as_str()).to_owned());
        fields[MODULE].input.set_value(extra.module);
        fields[CONDITION].input.set_value(bp.and_then(|bp| bp.base.condition.clone()).unwrap_or_default());
        fields[IGNORE].input.set_value(ignore);
        fields.extend(extra.actions.iter().map(|action| Field::action(action.kind, action.value.clone(), cx)));
        let enabled = bp.is_none_or(|bp| bp.base.enabled);
        Self {
            original, fields, enabled, buttons: cx.focus_handle(), active: Control::Input(SYMBOL),
            scroll: Default::default(), actions_scroll: Default::default(),
            resume: extra.auto_continue, error: None, previous: window.focused(cx),
        }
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
        if self.fields[..FIELDS.len()].iter().any(|f| f.input.value.len() > 4096 || f.input.value.chars().any(char::is_control)) {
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
        let mut actions = Vec::with_capacity(self.fields.len() - FIELDS.len());
        for (i, draft) in self.fields[FIELDS.len()..].iter().enumerate() {
            let action = Action::new(draft.action.expect("action draft"), draft.input.value.clone());
            action.validate().map_err(|error| format!("Action {}. {error}", i + 1))?;
            actions.push(action);
        }
        let current = self.original.as_ref().map(|old| {
            existing.iter().find(|bp| bp.base.id == old.base.id).ok_or("The breakpoint was removed while editing.")
        }).transpose()?;
        if existing.iter().any(|bp| bp.name == symbol && self.original.as_ref().is_none_or(|old| bp.base.id != old.base.id)) {
            return Err("LLDB already has a breakpoint for this symbol. Edit that breakpoint instead.".into());
        }
        let mut base = current.map(|bp| bp.base.clone()).unwrap_or_else(|| BaseBreakpoint::new(generate_uuid(), &Value::Null));
        base.enabled = self.enabled;
        base.condition = (!field(CONDITION).is_empty()).then(|| field(CONDITION).to_owned());
        base.hit_condition = (ignore > 0).then(|| (ignore + 1).to_string());
        let options = SymbolicOptions {
            label: label.to_owned(),
            module: module.to_owned(),
            actions: actions.into(),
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
                        "exception" => wb.choose_exception_filter(window, cx),
                        "" => wb.open_symbol_form(None, preset, window, cx),
                        "swift_reportError" => {
                            let existing = wb.debug.model.function_breakpoints.iter().find(|bp| bp.name == preset).cloned();
                            wb.open_symbol_form(existing, preset, window, cx);
                        }
                        _ => wb.add_symbol_preset(preset, cx),
                    }
                }
                Outcome::done()
            });
        }
    }

    fn add_symbol_preset(&mut self, symbol: &str, cx: &mut Context<Self>) {
        let model = &mut self.debug.model;
        let existing = model.function_breakpoints.iter_mut().find(|bp| bp.name == symbol);
        let (id, change) = if let Some(bp) = existing {
            // Re-adding a preset affects this symbol only, even when all breakpoints are deactivated.
            let mut change = BreakpointsChange::default();
            if !bp.base.enabled {
                bp.base.enabled = true;
                change.changed.push(bp.base.id.clone());
            }
            (bp.base.id.clone(), change)
        } else {
            let id = generate_uuid();
            model.function_breakpoints.push(FunctionBreakpoint {
                base: BaseBreakpoint::new(id.clone(), &Value::Null),
                name: symbol.into(),
                symbolic: Some(SymbolicOptions::default()),
            });
            (id.clone(), BreakpointsChange { added: vec![id], ..Default::default() })
        };
        self.debug_view.selected = Some(format!("function/{id}"));
        self.debug_view.collapsed_rows.remove(WORKSPACE);
        if change.is_empty() {
            cx.notify();
        } else {
            self.breakpoints_changed(change, true, cx);
        }
    }

    fn choose_exception_filter(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.debug.focus.session.as_deref();
        let items = EXCEPTION_FILTERS.iter().map(|&(filter, label)| {
            let current = self.debug.model.exception_breakpoints_for(session).find(|bp| bp.filter == filter);
            let run: ItemRun = std::rc::Rc::new(move |wb, _, cx| wb.enable_exception_filter(filter, label, cx));
            (label, session.is_none() || current.is_some(), current.is_some_and(|bp| bp.base.enabled), run)
        }).collect();
        let pos = self.debug_view.navigator.anchor.unwrap_or_else(|| window.mouse_position());
        self.show_breakpoint_choices(items, pos, window, cx);
    }

    // Menu-local callbacks keep drafts private. There is no extension command for injecting an action.
    fn show_breakpoint_choices(&mut self, items: Vec<(&str, bool, bool, ItemRun)>, pos: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let mut runs = std::collections::HashMap::new();
        let actions = items.into_iter().map(|(title, enabled, checked, run)| {
            let id = format!("isle-action-{}", runs.len());
            runs.insert(id.clone(), run);
            MenuAction::Command { id, title: title.into(), enabled, checked, alt: None }
        }).collect();
        self.show_context_menu_actions(actions, &self.key_context(window), Bounds::new(pos, Default::default()), vec![], window, cx);
        if let Some(menu) = self.context_menu.as_mut() {
            menu.item_runs = runs;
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
            .role(Role::Button)
            .aria_label("Add Breakpoint")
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
                        let session = wb.debug.focus.session.as_deref();
                        let (enabled, checked) = if matches!(preset, "swift_throw" | "exception") {
                            let mut filters = wb.debug.model.exception_breakpoints_for(session).filter(|bp| {
                                bp.filter == preset || preset == "exception" && EXCEPTION_FILTERS.iter().any(|(id, _)| bp.filter == *id)
                            }).peekable();
                            (session.is_none() || filters.peek().is_some(), filters.any(|bp| bp.base.enabled))
                        } else {
                            (wb.debug.focused_session().is_none_or(|s| s.capabilities["supportsFunctionBreakpoints"] == true), false)
                        };
                        MenuAction::Command {
                            id: id.to_owned(),
                            title: title.to_owned(),
                            enabled,
                            checked,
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
        self.focus_symbol_control(Control::Input(SYMBOL), window, cx);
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
        if let Some((_, property)) = text.split_once("var ")
            && let Some((property, _)) = property.split_once('{')
            && !property.contains('=')
            && let Some((name, _)) = property.split_once(':')
            && name.trim().chars().all(|ch| ch.is_alphanumeric() || ch == '_')
        {
            return Some(name.trim().to_owned());
        }
        if text.starts_with("init(") || text.starts_with("init?(") || text.contains(" init(") {
            return Some("init()".into());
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
            if !nav.includes(&bp.base, None) {
                continue;
            }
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
            self.refresh_breakpoint_filter();
        }
        cx.notify();
    }

    fn refresh_breakpoint_filter(&mut self) {
        self.index_source_breakpoints();
        self.scrollable_handle(BREAKPOINTS_VIEW).set_offset(Default::default());
    }

    pub(super) fn navigator_footer(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let nav = &self.debug_view.navigator;
        let filter = &nav.filter;
        let hover = self.color("toolbar.hoverBackground");
        let active = self.foreground_or("textLink.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let focused = filter.focus.is_focused(window);
        let input = self.input_text(InputId::BreakpointFilter, InputLook { password: false, placeholder: Some("Filter Breakpoints".to_owned()), focused }, cx);
        let mut field = div()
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
            .child(self.icon("filter", 13., 13., muted))
            .child(div().flex_1().min_w_0().flex().h(px(18.)).text_size(px(12.)).child(input))
            .when(nav.filtered() || !filter.input.value.is_empty(), |field| {
                field.child(self.debug_chip("isle-breakpoint-clear", "×", false, cx, |wb, _, _| {
                    let nav = &mut wb.debug_view.navigator;
                    nav.filter.input.set_value(String::new());
                    nav.query.clear();
                    nav.named_only = false;
                    nav.enabled_only = false;
                    wb.refresh_breakpoint_filter();
                }).role(Role::Button).aria_label("Clear Breakpoint Filters"))
            });
        for (key, title, icon, selected) in [
            ("isle-breakpoint-named", "Named Only", "tag", nav.named_only),
            ("isle-breakpoint-enabled", "Enabled Only", "pass", nav.enabled_only),
        ] {
            let toggle = self.icon(icon, 19., 14., if selected { active } else { muted })
                .id(key).debug_selector(move || key.into()).role(Role::Button).aria_label(title)
                .aria_toggled(if selected { gpui::Toggled::True } else { gpui::Toggled::False })
                .rounded(px(5.)).cursor_pointer()
                .when(selected, |button| {
                    button.bg(crate::theme::color_mix(active, 0.12, gpui::transparent_black().into()))
                        .when_some(self.theme.color("contrastActiveBorder"), |button, color| button.border_1().border_color(color))
                })
                .hover(move |button| button.bg(hover))
                .child(self.hover_target(key, HoverContent::Text(title.into()), HoverOptions::action_item()))
                .on_click(cx.listener(move |wb, _: &ClickEvent, _, cx| {
                    let nav = &mut wb.debug_view.navigator;
                    if key == "isle-breakpoint-named" {
                        nav.named_only ^= true;
                    } else {
                        nav.enabled_only ^= true;
                    }
                    wb.refresh_breakpoint_filter();
                    cx.notify();
                }));
            field = field.child(toggle);
        }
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
            .role(Role::CheckBox)
            .aria_label(if enabled { "Disable Breakpoint" } else { "Enable Breakpoint" })
            .aria_toggled(if enabled { gpui::Toggled::True } else { gpui::Toggled::False })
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
        let (glyph, tint, title) = match badge {
            "Σ" => ("symbol-function", "symbolIcon.functionForeground", "Symbolic Breakpoint"),
            "!" => ("warning", "editorWarning.foreground", "Exception Breakpoint"),
            "D" => ("database", "symbolIcon.variableForeground", "Data Breakpoint"),
            "I" => ("symbol-numeric", "symbolIcon.numberForeground", "Instruction Breakpoint"),
            "L" => ("comment", "testing.iconPassed", "Logpoint"),
            "?" => ("filter", "editorWarning.foreground", "Conditional Breakpoint"),
            "M" => ("symbol-method", "symbolIcon.methodForeground", "Method Breakpoint"),
            _ => ("debug-breakpoint", "textLink.foreground", "Source Breakpoint"),
        };
        let condition = base.condition.as_deref().filter(|s| !s.is_empty()).or(base.hit_condition.as_deref());
        let mut tooltip = format!("{title} · {label}");
        if let Some(condition) = condition {
            tooltip.push_str(" · ");
            tooltip.extend(condition.chars().take(250));
        }
        let active = base.enabled && self.debug.model.breakpoints_activated;
        let color = if active { self.foreground_or(tint) } else { muted };
        self.debug_row(key.to_owned(), depth, None, self.row_selected(key), focused, cx)
            .aria_label(tooltip.clone())
            .gap(px(5.))
            .pr(px(3.))
            .child(self.icon(glyph, 16., 14., color))
            .child(div().min_w_0().truncate().when(!active, |s| s.text_color(muted)).child(label))
            .when_some(condition, |row, condition| row.child(div().min_w_0().text_size(px(11.)).truncate().text_color(muted).child(condition.chars().take(80).collect::<String>())))
            .child(self.hover_target(format!("site-{key}"), HoverContent::Text(tooltip), HoverOptions::mouse()))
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
        } else if bp.base.condition.is_some() || bp.base.hit_condition.is_some() {
            "?"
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
            let count = group.indices.len();
            rows.push(self.breakpoint_group(&group.key, icon, name, Some(count.to_string()), 1, focused, cx));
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
            let name = options.map(|o| o.label.as_str()).filter(|name| !name.is_empty());
            if !nav.includes(&bp.base, name) {
                continue;
            }
            let label = name.unwrap_or(&bp.name);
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
            if nav.includes(bp, None) && nav.matches(&label) {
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
            let text = if nav.filtered() { "No matching breakpoints." } else { "Use + to add a breakpoint." };
            let hint = div().id("isle-breakpoint-empty").debug_selector(|| "isle-breakpoint-empty".into())
                .pl(px(30.)).h(px(ROW_HEIGHT)).text_color(self.foreground_or("descriptionForeground")).child(text);
            rows.push((hint.into_any_element(), 1, false));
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
        click("isle-symbol-add-action", cx);
        wb.read_with(cx, |wb, _| {
            let menu = &wb.context_menu.as_ref().unwrap().levels[0].actions;
            for name in ["Log Message", "Debugger Command", "Evaluate Expression", "Sound", "Pause"] {
                assert!(menu.iter().any(|action| matches!(action, MenuAction::Command { title, enabled: true, .. } if title == name)));
            }
        });
        cx.simulate_keystrokes("down enter");
        wb.update_in(cx, |wb, window, cx| {
            let form = wb.debug_view.navigator.form.as_ref().unwrap();
            assert_eq!(form.fields[SYMBOL].input.value, "run");
            assert!(form.fields[FIELDS.len()].focus.is_focused(window));
            for (index, value) in [(MODULE, "App"), (IGNORE, "2"), (NAME, "Hit"), (CONDITION, "count == 3"), (FIELDS.len(), "%B: %H")] {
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
            assert_eq!((&options.label[..], &options.module[..], options.auto_continue), ("Hit", "App", true));
            assert_eq!(&*options.actions, &[Action::new(ActionKind::Log, "%B: %H")]);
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
    fn xcode_breakpoint_presets_offer_supported_exceptions_and_add_fixed_symbols_once(cx: &mut TestAppContext) {
        let folder = Folder::new("isle-breakpoint-presets");
        let (wb, cx) = window(&folder, "islands", cx);
        wb.update(cx, |wb, cx| {
            wb.context_keys.insert("rscode.xcode.active".to_owned(), json!(true));
            wb.show_debug_view(cx);
            cx.notify();
        });
        cx.update(|window, cx| drop(window.draw(cx)));
        click("isle-new-breakpoint", cx);
        wb.read_with(cx, |wb, _| {
            let titles: Vec<_> = wb.context_menu.as_ref().unwrap().levels[0].actions.iter().map(|item| match item {
                MenuAction::Command { title, .. } => title.as_str(),
                _ => panic!("breakpoint item"),
            }).collect();
            assert_eq!(titles, ["Swift Error Breakpoint", "Exception Breakpoint…", "Symbolic Breakpoint…",
                "Runtime Issue Breakpoint…", "Constraint Error Breakpoint", "Test Failure Breakpoint"]);
        });
        cx.simulate_keystrokes("down down enter down down down enter");
        wb.update(cx, |wb, _| {
            let bp = &wb.debug.model.exception_breakpoints[0];
            assert_eq!(bp.filter, "cpp_throw");
            assert!(bp.base.enabled);
            wb.debug.model.set_exception_breakpoints_for_session("adapter", &[json!({
                "label": "C++ Throw", "filter": "cpp_throw", "description": "C++ Throw",
            })]);
            wb.debug.focus.session = Some("adapter".into());
        });
        run(&wb, "islecode.debug.exceptionBreakpoint", cx);
        wb.read_with(cx, |wb, _| {
            let menu = &wb.context_menu.as_ref().unwrap().levels[0].actions;
            assert!(matches!(menu[0], MenuAction::Command { enabled: false, .. }));
            assert!(matches!(menu[2], MenuAction::Command { enabled: true, checked: true, .. }));
        });
        cx.simulate_keystrokes("escape");
        wb.update(cx, |wb, _| wb.debug.focus.session = None);
        run(&wb, "islecode.debug.constraintBreakpoint", cx);
        run(&wb, "islecode.debug.testFailureBreakpoint", cx);
        wb.update(cx, |wb, _| {
            let model = &mut wb.debug.model;
            model.breakpoints_activated = false;
            model.function_breakpoints[1].base.enabled = false;
        });
        run(&wb, "islecode.debug.constraintBreakpoint", cx);
        wb.read_with(cx, |wb, _| assert!(!wb.debug.model.breakpoints_activated));
        run(&wb, "islecode.debug.testFailureBreakpoint", cx);
        wb.read_with(cx, |wb, _| {
            assert!(!wb.debug.model.breakpoints_activated);
            assert!(wb.debug.model.function_breakpoints[1].base.enabled);
            assert!(wb.debug_view.navigator.form.is_none());
            let names: Vec<_> = wb.debug.model.function_breakpoints.iter().map(|bp| bp.name.as_str()).collect();
            assert_eq!(names, ["UIViewAlertForUnsatisfiableConstraints", "-[XCTestCase recordIssue:]"]);
        });
        run(&wb, "islecode.debug.runtimeIssueBreakpoint", cx);
        wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.navigator.form.as_ref().unwrap().fields[SYMBOL].input.value, "swift_reportError"));
        cx.simulate_keystrokes("escape");
    }

    #[gpui::test]
    fn xcode_symbol_form_edits_reorders_and_reveals_long_action_lists(cx: &mut TestAppContext) {
        let folder = Folder::new("isle-action-list");
        let (wb, cx) = window(&folder, "islands", cx);
        wb.update(cx, |wb, cx| {
            wb.context_keys.insert("rscode.xcode.active".to_owned(), json!(true));
            wb.show_debug_view(cx);
            cx.notify();
        });
        run(&wb, "islecode.debug.symbolicBreakpoint", cx);
        cx.simulate_keystrokes("r u n tab tab tab up up tab enter down down enter b t");
        click("isle-symbol-add-action", cx);
        cx.simulate_keystrokes("down down down enter n alt-up");
        click("isle-symbol-add-action", cx);
        cx.simulate_keystrokes("down down down down enter");
        click("isle-action-sound-2", cx);
        cx.simulate_keystrokes("down down enter");
        click("isle-symbol-add-action", cx);
        cx.simulate_keystrokes("down down down down down enter 0 enter");
        wb.read_with(cx, |wb, _| {
            let form = wb.debug_view.navigator.form.as_ref().unwrap();
            assert!(form.error.as_ref().unwrap().contains("pause"));
            assert!(wb.debug.model.function_breakpoints.is_empty());
        });
        cx.simulate_keystrokes("backspace 1");
        for _ in 0..5 {
            click("isle-symbol-add-action", cx);
            cx.simulate_keystrokes("down enter x");
        }
        let bounds = shown(cx, "isle-symbol-actions").unwrap();
        let field = shown(cx, &format!("isle-symbol-{}", FIELDS.len() + 8)).unwrap();
        assert!(field.size.width >= bounds.size.width - px(12.));
        let last = shown(cx, "isle-action-remove-8").unwrap();
        assert!(bounds.contains(&last.center()));
        assert!(shown(cx, "isle-action-remove-0").is_none());
        click("isle-action-remove-8", cx);
        click("isle-action-kind-7", cx);
        cx.simulate_keystrokes("down down down enter v");
        click("isle-save-symbol", cx);
        let id = wb.read_with(cx, |wb, _| {
            let bp = &wb.debug.model.function_breakpoints[0];
            assert_eq!(bp.name, "run");
            assert_eq!(bp.base.hit_condition.as_deref(), Some("3"));
            let actions = &bp.symbolic.as_ref().unwrap().actions;
            assert_eq!(actions.len(), 8);
            assert_eq!(actions[0], Action::new(ActionKind::Evaluate, "n"));
            assert_eq!(actions[1], Action::new(ActionKind::DebuggerCommand, "bt"));
            assert_eq!(actions[2], Action::new(ActionKind::Sound, "Bell"));
            assert_eq!(actions[3], Action::new(ActionKind::Pause, "1"));
            assert_eq!(actions[7], Action::new(ActionKind::Evaluate, "v"));
            bp.base.id.clone()
        });
        click(&format!("function/{id}"), cx);
        click("isle-action-remove-0", cx);
        cx.simulate_keystrokes("escape");
        wb.read_with(cx, |wb, _| assert_eq!(wb.debug.model.function_breakpoints[0].symbolic.as_ref().unwrap().actions.len(), 8));
    }

    #[gpui::test]
    fn xcode_navigator_filters_combine_and_reset_while_breakpoints_are_deactivated(cx: &mut TestAppContext) {
        let folder = Folder::new("isle-breakpoint-filters");
        let (wb, cx) = window(&folder, "islands", cx);
        let source = wb.update(cx, |wb, cx| {
            wb.context_keys.insert("rscode.xcode.active".to_owned(), json!(true));
            let model = &mut wb.debug.model;
            let change = model.add_breakpoints(&json!({ "scheme": "file", "path": folder.0.join("App.swift") }), vec![crate::debug::BreakpointData::at(1)]);
            let id = change.added[0].clone();
            model.add_function_breakpoint("load", &json!({}), Some("load".into()));
            model.function_breakpoints[0].symbolic = Some(SymbolicOptions { label: "Startup".into(), ..Default::default() });
            model.add_function_breakpoint("stop", &json!({ "enabled": false }), Some("stop".into()));
            model.breakpoints_activated = false;
            wb.breakpoints_changed(change, false, cx);
            wb.show_debug_view(cx);
            cx.notify();
            id
        });
        cx.update(|window, cx| drop(window.draw(cx)));
        click("isle-breakpoint-enabled", cx);
        assert!(shown(cx, &format!("breakpoint/{source}")).is_some());
        assert!(shown(cx, "function/load").is_some());
        assert!(shown(cx, "function/stop").is_none());
        click(&format!("check-{source}"), cx);
        wb.read_with(cx, |wb, _| assert!(wb.debug_view.navigator.files.is_empty()));
        click("isle-breakpoint-enabled", cx);
        assert!(shown(cx, "function/stop").is_some());
        click("isle-breakpoint-named", cx);
        assert!(shown(cx, &format!("breakpoint/{source}")).is_none());
        assert!(shown(cx, "function/stop").is_none());
        assert!(shown(cx, "function/load").is_some());
        click("isle-breakpoint-enabled", cx);
        wb.update(cx, |wb, cx| wb.edit_breakpoint_filter(|input| input.set_value("APP".into()), cx));
        cx.update(|window, cx| drop(window.draw(cx)));
        assert!(shown(cx, "isle-breakpoint-empty").is_some());
        click("isle-breakpoint-clear", cx);
        assert!(shown(cx, "isle-breakpoint-empty").is_none());
        assert!(shown(cx, "isle-breakpoint-clear").is_none());
        assert!(shown(cx, &format!("breakpoint/{source}")).is_some());
        assert!(shown(cx, "function/stop").is_some());
        assert!(shown(cx, "function/load").is_some());
        wb.read_with(cx, |wb, _| {
            let model = &wb.debug.model;
            assert!(!model.breakpoints_activated);
            assert!(model.function_breakpoints[0].base.enabled);
            assert!(!model.function_breakpoints[1].base.enabled);
            assert!(!model.breakpoints[0].base.enabled);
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
