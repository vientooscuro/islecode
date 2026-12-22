//! The Debug Console (repl.ts, replViewer.ts): the REPL elements of the focused session's output and evaluations,
//! and the input that evaluates an expression in the focused frame.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;

use gpui::{Bounds, ClickEvent, Context, Div, FocusHandle, MouseButton, MouseDownEvent, Pixels, SharedString, StyledText, Task, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::debug_commands::REPL_VIEW_ID;
use super::debug_console_find::{FIND_PADDING, repl_output_label};
use super::empty_state::{EmptyAction, EmptyState};
use super::input_box_view::{InputId, InputLook, InputView};
use crate::commands::Outcome;
use crate::debug::ansi::AnsiColor;
use crate::debug::session::{ReplElement, Severity, Variable, next_repl_id};
use super::panel::PanelView;
use super::text_selection::TextSurface;
use super::view_filter::ViewFilter;
use crate::history::HistoryNavigator;
use crate::input_box::InputBox;

mod edit;
mod lldb;
#[cfg(test)]
mod lldb_tests;
pub(super) use lldb::{TOOLBAR as LLDB_TOOLBAR, lldb_input_keys};
mod repl_suggest;

/// debug.ts `DEBUG_PANEL_ID`, the panel container of the Debug Console view.
pub const DEBUG_PANEL_ID: &str = "workbench.panel.repl";

/// repl.ts workspace storage keys.
const HISTORY_STORAGE_KEY: &str = "debug.repl.history";
const FILTER_HISTORY_STORAGE_KEY: &str = "debug.repl.filterHistory";
const FILTER_VALUE_STORAGE_KEY: &str = "debug.repl.filterValue";

/// The console's texts in the window's `TextSelection` (repl.css `user-select: text`).
pub(super) const REPL_TEXTS: TextSurface = "repl";

pub struct DebugConsole {
    pub focus: FocusHandle,
    pub input_focus: FocusHandle,
    pub input: InputBox,
    pub input_view: InputView,
    /// The evaluated inputs, newest last, stored in the workspace for the next window.
    history: HistoryNavigator,
    /// Never write an unsent LLDB draft into workspace history.
    lldb_draft: Option<Box<InputBox>>,
    pub filter: InputBox,
    pub filter_view: InputView,
    pub filter_focus: FocusHandle,
    filter_history: HistoryNavigator,
    /// The `ReplFilter` query, applied 300 ms after the filter input changes.
    filter_query: String,
    filtering: Option<Task<()>>,
    filter_menu_bounds: Rc<Cell<Bounds<Pixels>>>,
    session_menu_bounds: Rc<Cell<Bounds<Pixels>>>,
    /// The `workbench.action.debug.selectRepl.<index>` commands registered so far.
    select_commands: usize,
    /// The tree's input while it is not the focused session's console: an inactive session picked, or the ended one.
    pub(super) selected_session: Option<String>,
    /// repl.ts `sessionsToIgnore`: inactive sessions whose console was cleared.
    ignored_sessions: HashSet<String>,
    pub(super) find: super::debug_hover::TreeFind,
    /// The input's suggest widget, and the `completions` request that will fill it.
    suggest: Option<repl_suggest::ReplSuggest>,
    suggest_request: Option<Task<()>>,
    lldb: RefCell<lldb::Cache>,
    trees: lldb::Trees,
}

impl DebugConsole {
    pub fn new(cx: &mut gpui::App) -> Self {
        DebugConsole {
            focus: cx.focus_handle(),
            input_focus: cx.focus_handle(),
            input: InputBox::default(),
            input_view: InputView::default(),
            history: HistoryNavigator::new(Vec::new(), 100),
            lldb_draft: None,
            filter: InputBox::default(),
            filter_view: InputView::default(),
            filter_focus: cx.focus_handle(),
            filter_history: HistoryNavigator::new(Vec::new(), 100),
            filter_query: String::new(),
            filtering: None,
            filter_menu_bounds: Rc::default(),
            session_menu_bounds: Rc::default(),
            select_commands: 0,
            selected_session: None,
            ignored_sessions: HashSet::new(),
            find: super::debug_hover::TreeFind::new(cx),
            suggest: None,
            suggest_request: None,
            lldb: RefCell::default(),
            trees: lldb::Trees::default(),
        }
    }
}

fn lldb_adapter(session: &crate::debug::session::Session) -> bool {
    session.uses_lldb_dap() || matches!(session.session_type(), "lldb" | "sweetpad-lldb" | "rscode-xcode")
}

impl Workbench {
    pub(super) fn lldb_session(&self, session: &crate::debug::session::Session) -> bool {
        lldb_adapter(session) && self.islands_design()
    }

    /// debug.contribution.ts registers the Debug Console container in the panel at order 2, after Output.
    pub(super) fn register_debug_console_panel_view(&mut self) {
        self.register_panel_view(PanelView {
            id: DEBUG_PANEL_ID,
            view_id: REPL_VIEW_ID,
            title: super::tree_view::static_id(&crate::nls::localize_key(Some("vs/workbench/contrib/debug/browser/debug.contribution#debugPanel"), "Debug Console")),
            open: |workbench, window, cx| workbench.open_debug_console(true, window, cx),
            render: |workbench, window, cx| workbench.debug_console_body(window, cx).into_any_element(),
            actions: |workbench, window, cx| {
                let find = workbench.search_action("search", "repl.action.find", true, cx);
                let clear = workbench.search_action("clear-all", "workbench.debug.panel.action.clearReplAction", true, cx);
                div()
                    .flex()
                    .items_center()
                    .when(workbench.xcode_can_split(), |actions| {
                        actions.child(workbench.debug_chip("isle-show-variables", "Variables", !workbench.debug_view.variables.console_only, cx, |wb, _, _| {
                            wb.debug_view.variables.console_only ^= true;
                        }))
                    })
                    .when(workbench.view_filter_in_header(REPL_VIEW_ID), |actions| actions.child(workbench.debug_console_filter_box(window, cx)))
                    .child(workbench.action_bar_item(REPL_VIEW_ID, "find", find, cx).debug_selector(|| "repl-title-find".into()))
                    .when(workbench.repl_sessions().len() > 1, |actions| actions.child(workbench.action_bar_item(REPL_VIEW_ID, "session", workbench.repl_session_select(cx), cx)))
                    .child(workbench.action_bar_item(REPL_VIEW_ID, "clear", clear, cx).debug_selector(|| "repl-title-clear".into()))
                    .into_any_element()
            },
            visible: |_| true,
            badge: |_| None,
        });
    }

    /// The Repl view's constructor: the input history, the filter text and its history from workspace storage.
    pub(super) fn restore_debug_console_state(&mut self) {
        let storage = self.workspace_storage.lock().unwrap();
        let input_history = storage.get(HISTORY_STORAGE_KEY).and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default();
        let filter_text = storage.get(FILTER_VALUE_STORAGE_KEY).unwrap_or_default().to_owned();
        let history = storage.get(FILTER_HISTORY_STORAGE_KEY).and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default();
        drop(storage);
        let console = &mut self.debug_console;
        console.history = HistoryNavigator::new(input_history, 100);
        console.filter = InputBox::default();
        console.filter.set_value(filter_text.clone());
        console.filter_query = filter_text;
        console.filter_history = HistoryNavigator::new(history, 100);
    }

    /// `FilterWidget.onDidChangeFilterText` after its 300 ms delay: the query applies and `saveState` stores it.
    pub(super) fn edit_debug_console_filter(&mut self, edit: impl FnOnce(&mut InputBox), window: &mut Window, cx: &mut Context<Self>) {
        let before = self.debug_console.filter.value.clone();
        edit(&mut self.debug_console.filter);
        cx.notify();
        if self.debug_console.filter.value == before {
            return;
        }
        self.debug_console.filtering = Some(cx.spawn_in(window, async move |workbench, cx| {
            cx.background_executor().timer(std::time::Duration::from_millis(300)).await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.reset_repl_selection();
                let console = &mut workbench.debug_console;
                console.filter_query = console.filter.value.clone();
                console.filter_history.add_to_history(&console.filter_query, false);
                let mut storage = workbench.workspace_storage.lock().unwrap();
                match console.filter_query.is_empty() {
                    true => storage.delete(FILTER_VALUE_STORAGE_KEY),
                    false => storage.set(FILTER_VALUE_STORAGE_KEY, console.filter_query.clone()),
                }
                match console.filter_history.elements().is_empty() {
                    true => storage.delete(FILTER_HISTORY_STORAGE_KEY),
                    false => storage.set(FILTER_HISTORY_STORAGE_KEY, json!(console.filter_history.elements()).to_string()),
                }
                drop(storage);
                cx.notify();
            });
        }));
    }

    /// `history.showPrevious` and `history.showNext` in the filter box.
    pub(super) fn show_debug_console_filter_history_value(&mut self, previous: bool, window: &mut Window, cx: &mut Context<Self>) {
        let console = &mut self.debug_console;
        let value = match previous {
            true => console.filter_history.show_previous_value(&console.filter.value),
            false => Some(console.filter_history.show_next_value(&console.filter.value)),
        };
        if let Some(value) = value {
            self.edit_debug_console_filter(|input| input.set_value(value), window, cx);
        }
    }

    fn debug_console_filter_box(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let console = &self.debug_console;
        let (filtered, total) = if console.filter_query.is_empty() {
            (0, 0)
        } else {
            let shown = self.shown_repl_elements();
            (shown.iter().filter(|element| self.repl_element_visible(element)).count(), shown.len())
        };
        self.view_filter_box(
            ViewFilter {
                container: REPL_VIEW_ID,
                input: InputId::DebugConsoleFilter,
                focused: console.filter_focus.is_focused(window),
                placeholder: &crate::nls::localize_key(Some("vs/workbench/contrib/debug/browser/repl#workbench.debug.filter.placeholder"), "Filter (e.g. text, !exclude, \\escape)"),
                more_filters_checked: false,
                badge: (total != filtered && total != 0).then(|| crate::nls::localize_args("vs/workbench/contrib/debug/browser/repl#showing filtered repl lines", "Showing {0} of {1}", &[&filtered.to_string(), &total.to_string()])),
                menu_bounds: console.filter_menu_bounds.clone(),
                show_menu: None,
            },
            cx,
        )
    }

    /// replFilter.ts `ReplFilter.filter`: inputs, results and variables always show; an output shows unless an
    /// `!exclude` term matches it, and, when include terms exist, only if one of them matches.
    fn repl_element_visible(&self, element: &ReplElement) -> bool {
        if self.debug_console.filter_query.is_empty() {
            return true;
        }
        let text = match element {
            ReplElement::Evaluation { .. } => return true,
            ReplElement::Variable { .. } => return true,
            ReplElement::Output { value, source, count, .. } => repl_output_label(value, source.as_ref().map(|(path, _)| path.as_str()), *count),
        };
        let mut include_present = false;
        let mut include_matched = false;
        for (exclude, query) in parse_repl_filter(&self.debug_console.filter_query) {
            let matched = crate::filters::matches_fuzzy(&query, &text).is_some();
            if exclude && matched {
                return false;
            }
            if !exclude {
                include_present = true;
                include_matched |= matched;
            }
        }
        !include_present || include_matched
    }

    /// repl.ts `selectSession`: the picked or ended session, the focused one, else the first not cleared.
    pub(super) fn shown_repl_session(&self) -> Option<String> {
        let ignored = &self.debug_console.ignored_sessions;
        if let Some(selected) = self.debug_console.selected_session.as_ref().filter(|id| !ignored.contains(*id)) {
            return Some(self.repl_owner(selected).to_owned());
        }
        if let Some(focused) = &self.debug.focus.session {
            return Some(self.repl_owner(focused).to_owned());
        }
        let first = self.debug.sessions_including_inactive().into_iter().find(|session| !ignored.contains(&session.id));
        first.map(|session| self.repl_owner(&session.id)).or_else(|| self.debug.repl.last().map(|element| self.repl_owner(repl_element_session(element)))).map(str::to_owned)
    }

    /// `mapFocusedSessionToSelected`: a session that merges its console with its parent's writes to the parent's.
    fn repl_owner<'a>(&'a self, session_id: &'a str) -> &'a str {
        let mut owner = session_id;
        for _ in 0..self.debug.sessions.len() + self.debug.inactive_sessions.len() {
            let Some(session) = self.debug.sessions.iter().chain(&self.debug.inactive_sessions).find(|session| session.id == owner) else { break };
            match &session.parent {
                Some(parent) if session.options["repl"] == "mergeWithParent" => owner = parent,
                _ => break,
            }
        }
        owner
    }

    /// repl.ts acceptReplInput: an inactive console cannot evaluate through another session.
    /// A focused child with a merged REPL still evaluates in its own stack frame.
    fn repl_matches_focus(&self) -> bool {
        let Some(shown) = self.shown_repl_session() else { return self.debug.focus.session.is_none() };
        self.debug.session(&shown).is_some_and(|session| !session.exited)
            && self.debug.focused_session().is_some_and(|session| !session.exited && self.repl_owner(&session.id) == shown)
    }

    /// Entry points such as Selection to Debug Console and the variable menu bypass the input widget.
    pub(super) fn repl_writable(&self) -> bool {
        self.repl_matches_focus() && self.debug.focused_session().is_none_or(|session| {
            !lldb_adapter(session) || (!session.terminated && self.workspace_trust.is_trusted())
        })
    }

    fn shown_repl_elements(&self) -> Vec<&ReplElement> {
        let shown = self.shown_repl_session();
        self.debug.repl.iter().filter(|element| Some(self.repl_owner(repl_element_session(element))) == shown.as_deref()).collect()
    }

    /// `SelectReplActionViewItem.getSessions`: the sessions with a console of their own.
    fn repl_sessions(&self) -> Vec<&crate::debug::session::Session> {
        let separate = |session: &&crate::debug::session::Session| session.parent.is_none() || session.options["repl"] != "mergeWithParent";
        self.debug.sessions_including_inactive().into_iter().filter(separate).filter(|session| !self.debug_console.ignored_sessions.contains(&session.id)).collect()
    }

    /// `FocusSessionActionViewItem`: the selected console's session, child sessions indented.
    fn repl_session_select(&self, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let shown = self.shown_repl_session();
        let label = self.repl_sessions().into_iter().find(|session| Some(&session.id) == shown.as_ref()).map(|session| session.name.clone()).unwrap_or_default();
        let bounds = self.debug_console.session_menu_bounds.clone();
        let foreground = self.foreground_or("dropdown.foreground");
        div()
            .id("repl-session-select")
            .relative()
            // actionbar.css `.select-container`: `flex: 1` up to 170px. shortcut: fixed 170px, where the reference
            // shrinks to 60px in a panel too narrow for its actions; flex it if a narrow panel matters.
            .w(px(170.))
            .overflow_hidden()
            .h(px(24.))
            .flex()
            .items_center()
            .pl(px(8.))
            .pr(px(23.))
            .border_1()
            .rounded(px(4.))
            .cursor_pointer()
            .text_size(px(11.))
            .whitespace_nowrap()
            .bg(self.field_fill_or(false, self.color("dropdown.background")))
            .border_color(self.field_border(false, None, self.color("dropdown.border")))
            .text_color(foreground)
            .child(label)
            .child(self.icon("chevron-down", 16., 16., foreground).absolute().right(px(4.)))
            .child(super::output_view::bounds_tracker(bounds.clone()))
            .on_mouse_down(gpui::MouseButton::Left, cx.listener({
                let bounds = bounds.clone();
                move |workbench, _: &gpui::MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    workbench.show_repl_session_menu(bounds.get(), window, cx);
                }
            }))
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                if event.is_keyboard() {
                    workbench.show_repl_session_menu(bounds.get(), window, cx);
                }
            }))
    }

    /// The select box's options, each running `workbench.action.debug.selectRepl` for its session.
    fn show_repl_session_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let count = self.repl_sessions().len();
        while self.debug_console.select_commands < count {
            let index = self.debug_console.select_commands;
            self.commands.register(format!("workbench.action.debug.selectRepl.{index}"), move |workbench, _, window, cx| {
                let Some(session) = workbench.repl_sessions().get(index).map(|session| session.id.clone()) else { return Outcome::done() };
                workbench.select_repl(&session, window, cx);
                Outcome::done()
            });
            self.debug_console.select_commands += 1;
        }
        let shown = self.shown_repl_session();
        let mut actions = Vec::new();
        for (index, session) in self.repl_sessions().into_iter().enumerate() {
            let title = match session.parent {
                Some(_) => format!("\u{a0}\u{a0}{}", session.name),
                None => session.name.clone(),
            };
            actions.push(crate::menus::MenuAction::Command { id: format!("workbench.action.debug.selectRepl.{index}"), title, enabled: true, checked: Some(&session.id) == shown.as_ref(), alt: None });
        }
        let context = self.key_context(window);
        self.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
    }

    /// repl.ts `selectRepl`: focus the session, or its stopped or first child (`resolveChildSession`).
    pub(super) fn select_repl(&mut self, session_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.reset_repl_selection();
        self.hide_repl_suggest();
        if self.debug.session(session_id).is_none() {
            self.debug_console.selected_session = Some(session_id.to_owned());
            cx.notify();
            return;
        }
        self.debug_console.selected_session = None;
        let target = self.resolve_child_session(session_id);
        let focus = self.debug.focus_target(Some(&target), None);
        self.set_debug_focus(focus, super::debug_service::Reveal::No, window, cx);
    }

    /// debugUtils.ts `resolveChildSession`: the session's stopped child, else its first child, else the session.
    pub(super) fn resolve_child_session(&self, session_id: &str) -> String {
        let children: Vec<_> = self.debug.sessions.iter().filter(|session| session.parent.as_deref() == Some(session_id)).collect();
        let child = children.iter().find(|session| session.state(None) == crate::debug::session::State::Stopped).or(children.first());
        child.map_or(session_id.to_owned(), |session| session.id.clone())
    }

    /// repl.ts `clearRepl`: empties the shown console; a cleared inactive session leaves the picker.
    pub(super) fn clear_repl(&mut self) {
        let Some(shown) = self.shown_repl_session() else { return };
        self.reset_repl_selection();
        self.debug_console.lldb.take();
        let repl = std::mem::take(&mut self.debug.repl);
        let kept = repl.into_iter().filter(|element| self.repl_owner(repl_element_session(element)) != shown).collect();
        self.debug.repl = kept;
        self.prune_lldb_trees();
        if self.debug.inactive_sessions.iter().any(|session| session.id == shown) {
            self.debug_console.ignored_sessions.insert(shown);
            self.debug_console.selected_session = None;
        }
    }

    /// replModel.ts `removeReplExpressions`: empties the session's console, the parent's when it merges with it.
    pub(super) fn remove_repl_expressions(&mut self, session_id: &str) {
        let owner = self.repl_owner(session_id).to_owned();
        if self.shown_repl_session().as_deref() == Some(owner.as_str()) {
            self.reset_repl_selection();
        }
        self.debug_console.lldb.take();
        let repl = std::mem::take(&mut self.debug.repl);
        self.debug.repl = repl.into_iter().filter(|element| self.repl_owner(repl_element_session(element)) != owner).collect();
        self.prune_lldb_trees();
    }

    /// Inserting, removing or expanding rows invalidates the selectable texts' ordinal positions.
    pub(super) fn reset_repl_selection(&mut self) {
        self.text_selection.collapse_in(REPL_TEXTS);
    }

    pub(super) fn debug_console_visible(&self) -> bool {
        self.panel_view_visible(DEBUG_PANEL_ID)
    }

    /// `viewsService.openView(REPL_VIEW_ID, focus)`.
    pub(crate) fn open_debug_console(&mut self, focus: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.open_panel_view(DEBUG_PANEL_ID, cx);
        if focus {
            window.focus(&self.debug_console.input_focus, cx);
        }
    }

    pub(crate) fn close_debug_console(&mut self, cx: &mut Context<Self>) {
        self.close_panel_view(DEBUG_PANEL_ID, cx);
    }

    pub(super) fn register_debug_console_commands(&mut self) {
        self.register_lldb_actions();
        self.register_lldb_input_commands();
        // The simulator can flush its last output after session_ended has already moved focus.
        self.commands.register("_debug.appendSimulatorOutput", |workbench, args, _, cx| {
            if let [Value::String(id), Value::String(text)] = args.as_slice()
                && !workbench.debug_console.ignored_sessions.contains(id)
                && workbench.debug.sessions.iter().chain(&workbench.debug.inactive_sessions).any(|session| session.id == *id && session.session_type() == "lldb-dap")
            {
                workbench.append_to_repl(id, text, Severity::Info, None, cx);
            }
            Outcome::done()
        });
        // debugViewlet.ts, in the Run and Debug container's Views submenu.
        self.commands.register("debug.toggleReplIgnoreFocus", |workbench, _, window, cx| {
            match workbench.panel_view_visible(DEBUG_PANEL_ID) {
                true => workbench.close_panel_view(DEBUG_PANEL_ID, cx),
                false => workbench.open_debug_console(false, window, cx),
            }
            Outcome::done()
        });
        self.commands.register("repl.action.filter", |workbench, _, window, cx| {
            window.focus(&workbench.debug_console.filter_focus, cx);
            Outcome::done()
        });
        self.commands.register("repl.action.find", |workbench, _, window, cx| {
            workbench.open_repl_find(window, cx);
            Outcome::done()
        });
        for id in ["repl.action.copyAll", "workbench.debug.action.copyAll"] {
            self.commands.register(id, |workbench, _, _, cx| {
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(workbench.repl_visible_content()));
                Outcome::done()
            });
        }
        self.commands.register("debug.replCopy", |workbench, args, window, cx| {
            workbench.copy_repl_row(args, window, cx);
            Outcome::done()
        });
        self.commands.register("debug.replPaste", |workbench, _, window, cx| {
            if !workbench.repl_writable() {
                return Outcome::done();
            }
            let Some(pasted) = cx.read_from_clipboard().and_then(|item| item.text()).filter(|text| !text.is_empty()) else { return Outcome::done() };
            if workbench.lldb_input_active() {
                let pasted = super::find_widget::textarea_value(&pasted);
                workbench.hide_repl_suggest();
                workbench.edit_input_box(InputId::DebugConsole, window, cx, |input| input.insert_separate(None, &pasted));
            } else {
                let value = format!("{}{pasted}", workbench.debug_console.input.value);
                workbench.edit_debug_console_input(|input| input.set_value(value), cx);
            }
            window.focus(&workbench.debug_console.input_focus, cx);
            Outcome::done()
        });
        self.commands.register("debug.collapseRepl", |workbench, _, window, cx| {
            workbench.collapse_lldb_trees();
            cx.notify();
            window.focus(&workbench.debug_console.input_focus, cx);
            Outcome::done()
        });
        self.commands.register("repl.action.acceptInput", |workbench, _, window, cx| {
            workbench.hide_repl_suggest();
            if !workbench.repl_writable() {
                return Outcome::done();
            }
            if workbench.start_lldb_block(window, cx) {
                return Outcome::done();
            }
            let expression = std::mem::take(&mut workbench.debug_console.input).value;
            workbench.debug_console.input_view.reveal_caret();
            if expression.trim().is_empty() {
                return Outcome::done();
            }
            workbench.debug_console.history.add(&expression);
            workbench.debug_console.lldb_draft = None;
            // Upstream stores in `saveState`; the port stores at once, as the app can exit without a shutdown phase.
            let history = json!(workbench.debug_console.history.elements()).to_string();
            workbench.workspace_storage.lock().unwrap().set(HISTORY_STORAGE_KEY, history);
            workbench.evaluate_in_repl(expression, window, cx);
            Outcome::done()
        });
    }

    /// repl.ts `navigateHistory`, through `history.showPrevious` and `history.showNext`.
    pub(super) fn walk_repl_history(&mut self, back: bool, cx: &mut Context<Self>) {
        if !self.repl_writable() {
            return;
        }
        let lldb = self.lldb_input_active();
        let console = &mut self.debug_console;
        console.input_view.reveal_caret();
        if lldb && console.history.is_nowhere() {
            if !back || console.history.elements().is_empty() {
                return;
            }
            console.lldb_draft = Some(Box::new(std::mem::take(&mut console.input)));
        }
        let value = match back {
            true => console.history.previous().or_else(|| console.history.first()),
            false => console.history.next(),
        };
        console.input = InputBox::default();
        if let Some(value) = value {
            console.input.set_value(value);
        } else if lldb && let Some(draft) = console.lldb_draft.take() {
            console.input = *draft;
        }
        self.hide_repl_suggest();
        cx.notify();
    }

    /// `debugService.addReplExpression`: the input as an element, then the `repl` evaluation's result below it.
    pub(crate) fn evaluate_in_repl(&mut self, expression: String, window: &mut Window, cx: &mut Context<Self>) {
        if !self.repl_writable() {
            return;
        }
        let Some(session_id) = self.debug.focus.session.clone() else {
            // The history also works before the first session. There is no REPL tree to append to.
            cx.notify();
            return;
        };
        let inspector = self.debug.focused_session().is_some_and(|session| self.lldb_session(session));
        if inspector {
            self.scroll_lldb_to_bottom();
        }
        let index = self.debug.repl.len();
        let id = next_repl_id();
        self.debug.repl.push(ReplElement::Evaluation { id, session_id: session_id.clone(), input: expression.clone(), result: None });
        cx.notify();
        let revision = self.debug_view.variables.revision;
        let expression = self.repl_expression(expression);
        let reply = self.dap_request(&session_id, "evaluate", json!({ "expression": expression, "frameId": self.debug.focus.frame, "context": "repl" }));
        cx.spawn_in(window, async move |this, cx| {
            let mut result = match reply.await {
                Ok(Ok(body)) => Variable::from_dap(&body),
                Ok(Err(error)) => Variable { value: error["message"].as_str().unwrap_or_default().to_owned(), error: true, ..Variable::default() },
                Err(_) => return,
            };
            // debugModel.ts `evaluateExpression` without `keepLazyVars`.
            // The LLDB tree dereferences lazy variables on expansion, while its pause is still current.
            if !inspector && result.is_lazy() && super::debug_service::current_variables(&this, cx, revision) {
                super::debug_service::evaluate_lazy(&this, cx, &session_id, &mut result).await;
            }
            let _ = this.update_in(cx, |workbench, window, cx| {
                let Some(index) = workbench.repl_row_index(index, id) else { return };
                if (index + 1 < workbench.debug.repl.len() || workbench.debug_console.find.open)
                    && workbench.shown_repl_session().as_deref() == Some(workbench.repl_owner(&session_id))
                {
                    workbench.reset_repl_selection();
                }
                let Some(ReplElement::Evaluation { result: slot, .. }) = workbench.debug.repl.get_mut(index) else { return };
                *slot = Some(result);
                workbench.index_lldb_tree(index);
                cx.notify();
                // An intervening invalidated event already refreshed this frame.
                if revision == workbench.debug_view.variables.revision && workbench.debug.focus.session.as_deref() == Some(&session_id) {
                    workbench.invalidate_debug_variables(window, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn edit_debug_console_input(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        if !self.repl_writable() {
            return;
        }
        self.debug_console.input_view.reveal_caret();
        let before = self.debug_console.input.len();
        edit(&mut self.debug_console.input);
        let input = &self.debug_console.input;
        let typed = (input.len() == before + 1).then(|| input.value.chars().nth(input.selection.1.wrapping_sub(1))).flatten();
        self.update_repl_suggest(typed, cx);
        cx.notify();
    }

    /// The console's body under the tab strip: the elements, then the input (repl.css).
    pub(super) fn debug_console_body(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let font_size = 12.;
        let line_height = (font_size * 1.4_f32).round();
        let padding = if self.debug_console.find.open { FIND_PADDING } else { 0. };
        self.text_selection.begin(REPL_TEXTS);
        let mut rows = div().id("repl-tree").debug_selector(|| "repl-tree".into()).px(px(10.)).pt(px(4. + padding)).pb(px(4.)).flex().flex_col();
        let shown = self.shown_repl_session();
        let lldb = self.lldb_view(shown.as_deref(), window);
        if lldb.is_none() {
            self.debug_console.lldb.borrow_mut().measured.clear();
        }
        let mut row = 0;
        let mut shown_elements = Vec::new();
        for (index, element) in self.debug.repl.iter().enumerate() {
            if Some(self.repl_owner(repl_element_session(element))) != shown.as_deref() || !self.repl_element_visible(element) {
                continue;
            }
            if self.debug_console.find.open {
                shown_elements.push(element);
            }
            if self.repl_find_keeps(element) {
                // `flex_none`: once the rows overflow, a shrinking row would stop at its `min_h` and a wrapped output
                // would draw over the row below (issue #82).
                let output = lldb.as_ref().and_then(|view| self.measured_lldb_output(view, element, index, row))
                    .unwrap_or_else(|| self.repl_element(index, element, line_height, lldb.as_ref(), row, cx));
                rows = rows.child(output.flex_none().debug_selector(move || format!("repl-element-{index}")));
                row += 1;
            }
        }
        if lldb.is_some() {
            self.debug_console.lldb.borrow_mut().measured.truncate(row);
        }
        let list = self
            .text_selection_root(REPL_TEXTS, self.scrollable("repl-tree", None, rows, cx).size_full(), cx)
            .on_mouse_down(MouseButton::Left, cx.listener(|workbench, _, window, cx| window.focus(&workbench.debug_console.focus, cx)))
            // repl.ts `tree.onMouseClick`: the input takes the focus unless the click selected text or find is open.
            .on_mouse_up(MouseButton::Left, cx.listener(|workbench, _, window, cx| {
                if workbench.text_selection.is_collapsed() && !workbench.debug_console.find.open {
                    window.focus(&workbench.debug_console.input_focus, cx);
                }
            }));
        let empty = (row == 0 && lldb.is_none() && !self.debug_console.find.open && self.islands_design()).then(|| self.debug_console_empty(shown.as_deref(), cx));
        let tree = div().relative().flex_1().min_h_0().child(list).children(empty).children(self.repl_find_widget(&shown_elements, window, cx));
        let console = div().flex_1().min_w_0().min_h_0().flex().flex_col().track_focus(&self.debug_console.focus);
        let console = if let Some(lldb) = &lldb {
            let code = div().flex_1().min_w_0().min_h_0().flex().flex_col()
                .font_family(lldb.family).font_features(lldb.features.clone()).text_size(px(font_size)).line_height(px(19.))
                .child(tree).child(self.lldb_input(lldb, window, cx));
            console.on_key_down(cx.listener(|wb, event: &gpui::KeyDownEvent, window, cx| {
                if wb.lldb_tree_key(&event.keystroke, window, cx) {
                    cx.stop_propagation();
                }
            })).child(self.lldb_header(lldb, cx)).child(code)
        } else {
            let focused = self.debug_console.input_focus.is_focused(window);
            let extra = if self.lldb_input_active() { self.lldb_extra_height() } else { 0. };
            let input_height = line_height + 8. + extra;
            let input = div().relative().flex_none().h(px(input_height)).when(extra > 0., |field| field.max_h(gpui::relative(0.55)).min_h(px(25.))).flex().items_center().border_t_1().border_color(self.color("panel.border"))
                .on_mouse_down(MouseButton::Left, cx.listener(|workbench, _, window, cx| window.focus(&workbench.debug_console.input_focus, cx)))
                .child(self.icon("chevron-right", 20., 16., self.color("debugConsoleInputIcon.foreground")))
                .child(div().flex_1().h(px(line_height)).when(extra > 0., |inner| inner.h_full()).flex().child(self.input_text(InputId::DebugConsole, InputLook { password: false, placeholder: None, focused }, cx)))
                .children(self.repl_suggest_widget(20., input_height, window, cx));
            console.font_family("Menlo").text_size(px(font_size)).line_height(px(line_height)).child(tree).child(input)
        };
        let body = div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .children((!self.view_filter_in_header(REPL_VIEW_ID)).then(|| self.debug_console_filter_box(window, cx)))
            .child(console);
        if self.visual_debug_session() && shown == self.debug.focus.session { self.xcode_console_body(body, window, cx) } else { body }
    }

    /// Lies over the empty tree, which keeps the clicks; the input below stays.
    fn debug_console_empty(&self, session: Option<&str>, cx: &mut Context<Self>) -> Div {
        let filtered = self.debug.repl.iter().any(|element| Some(self.repl_owner(repl_element_session(element))) == session);
        let state = if filtered {
            EmptyState::new("debug-console-empty", "filter", "No Matching Output", "The filter hides everything in the console.")
        } else if self.debug.state() == crate::debug::session::State::Inactive {
            EmptyState::new("debug-console-empty", "debug-alt", "No Debug Session", "Start debugging to see the program's output and evaluate expressions.").action(EmptyAction::command("Start Debugging", "workbench.action.debug.start"))
        } else {
            EmptyState::new("debug-console-empty", "debug-console", "No Output Yet", "The program's output will appear here. Type below to evaluate an expression.")
        };
        div().absolute().inset_0().flex().flex_col().child(self.empty_state(state, cx))
    }

    /// debugANSIHandling.ts `handleANSIOutput` with repl.css's `code-*` rules; the theme's ANSI colors keep a
    /// contrast ratio of 4 against the panel, as its theming participant does.
    fn ansi_output(&self, value: &str) -> (String, Vec<(std::ops::Range<usize>, gpui::HighlightStyle)>) {
        if !value.contains('\u{1b}') {
            return (crate::debug::ansi::truncate_long_lines(value, crate::debug::ansi::MAX_LINE_RENDER_LENGTH).into_owned(), Vec::new());
        }
        let palette = crate::terminal::colors::TerminalColors::new(&self.theme).palette;
        let background = self.color("panel.background");
        let resolve = |color: AnsiColor| -> gpui::Hsla {
            match color {
                AnsiColor::Rgb(r, g, b) => gpui::Rgba { r: r as f32 / 255., g: g as f32 / 255., b: b as f32 / 255., a: 1. }.into(),
                AnsiColor::Theme(index) => crate::terminal::colors::ensure_contrast_ratio(background, palette[index], 4.).unwrap_or(palette[index]).into(),
            }
        };
        let mut text = String::new();
        let mut highlights = Vec::new();
        for (run, style) in crate::debug::ansi::parse(value, Some(crate::debug::ansi::MAX_LINE_RENDER_LENGTH)) {
            let start = text.len();
            text.push_str(&run);
            let highlight = gpui::HighlightStyle {
                color: style.foreground.map(resolve),
                background_color: style.background.map(resolve),
                font_weight: style.bold.then_some(gpui::FontWeight::BOLD),
                font_style: style.italic.then_some(gpui::FontStyle::Italic),
                underline: style.underline.then(|| gpui::UnderlineStyle { thickness: px(1.), color: style.underline_color.map(resolve), wavy: false }),
                strikethrough: style.strike_through.then(|| gpui::StrikethroughStyle { thickness: px(1.), color: None }),
                fade_out: if style.hidden { Some(1.) } else { style.dim.then_some(0.6) },
            };
            if highlight != gpui::HighlightStyle::default() {
                highlights.push((start..text.len(), highlight));
            }
        }
        (text, highlights)
    }

    fn repl_element(&self, index: usize, element: &ReplElement, line_height: f32, lldb: Option<&lldb::View>, position: usize, cx: &mut Context<Self>) -> Div {
        let severity_color = |severity: Severity| match severity {
            Severity::Warning => self.color("debugConsole.warningForeground"),
            Severity::Error => self.color("debugConsole.errorForeground"),
            Severity::Info => self.color("debugConsole.infoForeground"),
            Severity::Ignore => self.foreground_or("foreground"),
        };
        match element {
            ReplElement::Output { value, severity, source, count, .. } => {
                let (mut text, mut highlights) = self.ansi_output(value.strip_suffix('\n').unwrap_or(value));
                if lldb.is_some() && self.lldb_folded(index) {
                    text.truncate(text.find('\n').unwrap_or(text.len()));
                    text.push_str(" …");
                    highlights.clear();
                }
                let mut row = self.repl_menu_row(index, false, cx).flex().items_start().min_h(px(line_height));
                if *count > 1 {
                    row = row.child(div().flex_none().mr(px(6.)).px(px(4.)).rounded(px(8.)).bg(self.color("badge.background")).text_color(self.color("badge.foreground")).child(count.to_string()));
                }
                let text = SharedString::from(text);
                let mut color = severity_color(*severity);
                let styled = match lldb {
                    Some(view) if matches!(severity, Severity::Info | Severity::Ignore) || text.starts_with("(lldb)") => {
                        color = self.foreground_or("foreground");
                        self.lldb_output_label(view, index, position, &text, highlights)
                    }
                    _ => StyledText::new(text.clone()).with_highlights(self.repl_output_highlights(&text, highlights)),
                };
                let selection = self.selectable_text(REPL_TEXTS, styled.layout(), text, "\n");
                row = row.child(div().relative().flex_1().min_w_0().text_color(color).whitespace_normal().child(selection).child(styled));
                if let Some((path, line)) = source {
                    let name = path.rsplit('/').next().unwrap_or_default().to_owned();
                    let (path, line) = (std::path::PathBuf::from(path), *line as usize);
                    row = row.child(
                        div()
                            .id(("repl-source", element.id()))
                            .flex_none()
                            .ml(px(8.))
                            .text_color(self.color("debugConsole.sourceForeground"))
                            .cursor_pointer()
                            .hover(|source| source.underline())
                            .child(format!("{name}:{line}"))
                            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                                // replOutputElementRenderer's `e.stopPropagation()`: the input does not take the focus back.
                                cx.stop_propagation();
                                workbench.open_file(path.clone(), true, window, cx);
                                workbench.select_range(&path, crate::anything_quick_access::TextRange { start_line_number: line, start_column: 1, end_line_number: line, end_column: 1 }, cx);
                            })),
                    );
                }
                if let Some(view) = lldb {
                    return self.lldb_row_tools(self.lldb_row(index, false), row, view.visible.contains(&position) || index >= view.tail, cx);
                }
                row
            }
            ReplElement::Variable { variable, severity, .. } => {
                if let Some(view) = lldb {
                    if let Some(object) = self.lldb_object(view, index, cx) {
                        return object;
                    }
                    let (text, ansi) = self.ansi_output(&variable.value);
                    let text = SharedString::from(text);
                    let styled = self.lldb_output_label(view, index, position, &text, ansi);
                    let selection = self.selectable_text(REPL_TEXTS, styled.layout(), text, "\n");
                    let line = self.repl_menu_row(index, false, cx).flex().items_start().min_h(px(line_height))
                        .child(div().relative().flex_1().min_w_0().whitespace_normal().text_color(severity_color(*severity)).child(selection).child(styled));
                    return self.lldb_row_tools(self.lldb_row(index, false), line, view.visible.contains(&position) || index >= view.tail, cx);
                }
                let mut label = self.expression_label_in(variable, &self.repl_find_name_highlights(variable), None, Some(REPL_TEXTS));
                if variable.name.is_empty() {
                    label = label.text_color(severity_color(*severity));
                }
                self.repl_menu_row(index, false, cx).flex().min_h(px(line_height)).child(self.icon(if variable.has_children() { "chevron-right" } else { "blank" }, 16., 16., self.foreground_or("icon.foreground"))).child(label)
            }
            ReplElement::Evaluation { input, result, .. } => {
                if let Some(view) = lldb {
                    return self.lldb_evaluation(view, index, position, input, result.as_ref(), cx);
                }
                let icon = self.foreground_or("icon.foreground");
                let input = crate::debug::ansi::truncate_long_lines(input, crate::debug::ansi::MAX_LINE_RENDER_LENGTH);
                let styled = self.repl_input_label(&input);
                let selection = self.selectable_text(REPL_TEXTS, styled.layout(), input.into_owned().into(), "\n");
                let input_row = self.repl_menu_row(index, false, cx).flex().items_center().min_h(px(line_height))
                    .child(self.icon("arrow-small-right", 16., 16., icon))
                    .child(div().relative().child(selection).child(styled));
                let mut rows = div().flex().flex_col().child(input_row);
                if let Some(result) = result {
                    let shown = Variable { name: String::new(), ..result.clone() };
                    rows = rows.child(self.repl_menu_row(index, true, cx).flex().items_center().min_h(px(line_height))
                        .child(self.icon("chevron-left", 16., 16., icon))
                        .child(self.expression_label_in(&shown, &[], None, Some(REPL_TEXTS))));
                }
                rows
            }
        }
    }

    /// The index is a fast path only. Another session may have been cleared while the menu or a request was open.
    fn repl_row_index(&self, hint: usize, id: u64) -> Option<usize> {
        if self.debug.repl.get(hint).is_some_and(|row| row.id() == id) {
            return Some(hint);
        }
        self.debug.repl.iter().position(|row| row.id() == id)
    }

    fn repl_menu_row(&self, index: usize, result: bool, cx: &mut Context<Self>) -> Div {
        let id = self.debug.repl[index].id();
        div().on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
            workbench.repl_row_menu(lldb::Row { index, id, result, node: None }, event, window, cx);
        }))
    }

    /// The row's `IReplElement.toString()`, and for an evaluation's result the expression it evaluated.
    fn repl_row_text(&self, index: usize, result: bool) -> Option<(String, Option<&str>)> {
        match self.debug.repl.get(index)? {
            ReplElement::Output { value, count, .. } => Some((repl_output_text(value, *count), None)),
            ReplElement::Variable { variable, .. } => Some((variable_text(variable), None)),
            ReplElement::Evaluation { input, result: Some(evaluated), .. } if result => Some((evaluated.value.clone(), Some(input))),
            ReplElement::Evaluation { input, .. } => Some((input.clone(), None)),
        }
    }

    /// repl.ts `getVisibleContent`: the shown elements' text, each trimmed at its end, one per line.
    fn repl_visible_content(&self) -> String {
        let mut content = String::new();
        let mut push = |text: &str| {
            content.push_str(text.trim_end());
            content.push('\n');
        };
        for element in self.shown_repl_elements() {
            if !self.repl_element_visible(element) || !self.repl_find_keeps(element) {
                continue;
            }
            match element {
                ReplElement::Output { value, count, .. } => push(&repl_output_text(value, *count)),
                ReplElement::Variable { variable, .. } => push(&variable_text(variable)),
                ReplElement::Evaluation { input, result, .. } => {
                    push(input);
                    if let Some(result) = result {
                        push(&result.value);
                    }
                }
            }
        }
        content
    }

    /// repl.ts `debug.replCopy`: the selected text, else the row's; an evaluation's result is evaluated again with
    /// the `clipboard` context when the adapter `supportsClipboardContext` (`tryEvaluateAndCopy`).
    fn copy_repl_row(&mut self, args: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        let mut index = args.first().and_then(Value::as_u64).and_then(|index| usize::try_from(index).ok());
        if let Some(id) = args.get(2).and_then(Value::as_u64) {
            let Some(current) = index.and_then(|index| self.repl_row_index(index, id)) else { return };
            if self.shown_repl_session().as_deref() != Some(self.repl_owner(repl_element_session(&self.debug.repl[current]))) {
                return;
            }
            index = Some(current);
        }
        let selected = self.text_selection.to_text();
        if !selected.is_empty() {
            cx.write_to_clipboard(gpui::ClipboardItem::new_string(selected));
            return;
        }
        if self.copy_lldb_child(&args, cx) {
            return;
        }
        let Some(index) = index else { return };
        let result = args.get(1).and_then(Value::as_bool).unwrap_or(false);
        let Some((text, expression)) = self.repl_row_text(index, result) else { return };
        let text = strip_ansi(&text);
        let expression = expression.map(str::to_owned);
        let session_id = self.debug.focus.session.clone();
        let supported = self.repl_writable() && self.debug.focused_session().is_some_and(|session| {
            !lldb_adapter(session) && session.capabilities["supportsClipboardContext"] == true && self.debug.repl.get(index).is_some_and(|row| repl_element_session(row) == session.id)
        });
        let (Some(expression), Some(session_id), Some(frame), true) = (expression, session_id, self.debug.focus.frame, supported) else {
            cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
            return;
        };
        let id = self.debug.repl[index].id();
        let reply = self.dap_request(&session_id, "evaluate", json!({ "expression": expression, "frameId": frame, "context": "clipboard" }));
        cx.spawn_in(window, async move |this, cx| {
            let reply = reply.await;
            let _ = this.update(cx, |wb, cx| {
                if wb.debug.focus.session.as_deref() != Some(&session_id) || !wb.repl_matches_focus() || wb.repl_row_index(index, id).is_none() {
                    return;
                }
                let copied = match reply {
                    Ok(Ok(body)) if wb.repl_writable() => body["result"].as_str().map_or(text, str::to_owned),
                    _ => text,
                };
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(copied));
            });
        })
        .detach();
    }
}

/// debugModel.ts `Variable.toString`: `name: value`, the value alone without a name.
fn variable_text(variable: &Variable) -> String {
    match variable.name.is_empty() {
        true => variable.value.clone(),
        false => format!("{}: {}", variable.name, variable.value),
    }
}

/// replModel.ts `SimpleReplElement.toString`: the value once per time it was output in a row.
fn repl_output_text(value: &str, count: u32) -> String {
    let mut text = value.to_owned();
    for _ in 1..count {
        if !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(value);
    }
    text
}

pub(super) fn repl_element_session(element: &ReplElement) -> &str {
    match element {
        ReplElement::Output { session_id, .. } | ReplElement::Variable { session_id, .. } | ReplElement::Evaluation { session_id, .. } => session_id,
    }
}

/// `ReplFilter.filterQuery`: comma separated terms outside globs, `!` excludes, a leading `\\` escapes either.
fn parse_repl_filter(query: &str) -> Vec<(bool, String)> {
    let mut terms = Vec::new();
    for term in files::glob::split_glob_aware(query.trim(), ',') {
        let term = term.trim();
        if let Some(escaped) = term.strip_prefix('\\') {
            terms.push((false, escaped.to_owned()));
        } else if let Some(excluded) = term.strip_prefix('!') {
            terms.push((true, excluded.to_owned()));
        } else if !term.is_empty() {
            terms.push((false, term.to_owned()));
        }
    }
    terms
}

/// The text without its escape sequences, for views that draw no ANSI styles.
pub(super) fn strip_ansi(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if next.is_ascii_alphabetic() {
                    break;
                }
            }
            continue;
        }
        result.push(c);
    }
    result
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use gpui::TestAppContext;
    use serde_json::Value;

    use super::*;

    #[gpui::test]
    fn output_draws_its_sgr_styles_with_the_themes_ansi_colors(cx: &mut TestAppContext) {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
        let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
        let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root.clone(), None, crate::languages::Languages::new(&[]), crate::default_settings(), crate::host_sync::HostSync::new(std::sync::mpsc::channel().0), cx));
        // replViewer.test.ts: a huge line renders its first 10,000 characters and an ellipsis; one cut at an escape
        // sequence keeps the sequence whole.
        let huge = workbench.read_with(cx, |workbench, _| workbench.ansi_output(&"A".repeat(100_000)).0);
        assert_eq!(huge.chars().count(), 10_001);
        let cut = workbench.read_with(cx, |workbench, _| workbench.ansi_output(&format!("{}\u{1b}[31m{}\nhello", "a".repeat(9_998), "b".repeat(10))).0);
        assert!(cut.ends_with("aaabb\u{2026}\nhello"), "{}", &cut[9_990..]);
        let (text, highlights) = workbench.read_with(cx, |workbench, _| workbench.ansi_output("ok \u{1b}[1;31mfailed\u{1b}[0m done"));
        assert_eq!(text, "ok failed done");
        assert_eq!(highlights.len(), 1);
        let (range, style) = &highlights[0];
        assert_eq!(&text[range.clone()], "failed");
        assert_eq!(style.font_weight, Some(gpui::FontWeight::BOLD));
        let red = workbench.read_with(cx, |workbench, _| crate::terminal::colors::TerminalColors::new(&workbench.theme).palette[1]);
        let red = workbench.read_with(cx, |workbench, _| crate::terminal::colors::ensure_contrast_ratio(workbench.color("panel.background"), red, 4.).unwrap_or(red));
        assert_eq!(style.color, Some(red.into()));
    }

    fn workbench(cx: &mut TestAppContext) -> (gpui::Entity<Workbench>, &mut gpui::VisualTestContext) {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
        let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
        cx.add_window_view(|_, cx| Workbench::new(theme, app_root.clone(), None, crate::languages::Languages::new(&[]), crate::default_settings(), crate::host_sync::HostSync::new(std::sync::mpsc::channel().0), cx))
    }

    fn output(session_id: &str, value: &str) -> ReplElement {
        ReplElement::Output { id: next_repl_id(), session_id: session_id.into(), value: value.into(), severity: Severity::Info, source: None, count: 1 }
    }

    fn session(id: &str, parent: Option<&str>, repl: &str) -> crate::debug::session::Session {
        let mut session = crate::debug::session::Session::new(id.into(), 1, json!({ "type": "node", "name": id }), json!({}), None, json!({ "repl": repl }));
        session.parent = parent.map(str::to_owned);
        session
    }

    #[gpui::test]
    fn the_filter_keeps_include_matches_drops_exclude_matches_and_always_shows_evaluations(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update(cx, |workbench, _| {
            let elements = [output("s", "server started"), output("s", "request failed"), output("s", "!literal bang"), ReplElement::Evaluation { id: next_repl_id(), session_id: "s".into(), input: "1+1".into(), result: None }];
            let shown = |workbench: &mut Workbench, query: &str| {
                workbench.debug_console.filter_query = query.into();
                elements.iter().map(|element| workbench.repl_element_visible(element)).collect::<Vec<_>>()
            };
            assert_eq!(shown(workbench, ""), [true, true, true, true]);
            assert_eq!(shown(workbench, "server"), [true, false, false, true]);
            assert_eq!(shown(workbench, "STARTED, failed"), [true, true, false, true]);
            assert_eq!(shown(workbench, "!failed"), [true, false, true, true]);
            assert_eq!(shown(workbench, "\\!literal"), [false, false, true, true]);
        });
    }

    #[gpui::test]
    fn the_find_widget_filters_the_console_and_says_when_nothing_matches(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.repl = vec![output("s", "server started"), output("s", "request failed"), ReplElement::Evaluation { id: next_repl_id(), session_id: "s".into(), input: "failures".into(), result: None }];
            workbench.debug_console.selected_session = Some("s".into());
            workbench.open_debug_console(true, window, cx);
            drop(workbench.execute_command("repl.action.find", Vec::new(), window, cx));
            assert!(workbench.debug_console.find.focus.is_focused(window));
            workbench.edit_repl_find_input(|input| input.set_value("fail".into()), cx);
            let keeps = |workbench: &Workbench| workbench.debug.repl.iter().map(|element| workbench.repl_find_keeps(element)).collect::<Vec<_>>();
            assert_eq!(keeps(workbench), [true, true, true], "highlight mode keeps every element");
            workbench.toggle_repl_find(true, cx);
            assert_eq!(keeps(workbench), [false, true, true]);
            let variable = Variable { name: "failed".into(), value: "fail".into(), ..Default::default() };
            assert_eq!(workbench.repl_find_name_highlights(&variable), [0..4], "only the name's match, not the value's");
            let message = |workbench: &Workbench| workbench.repl_find_message(&workbench.debug.repl.iter().collect::<Vec<_>>());
            assert_eq!(message(workbench), None);
            workbench.edit_repl_find_input(|input| input.set_value("zzz".into()), cx);
            assert_eq!(message(workbench).as_deref(), Some("No results found."));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("tree-find-input").is_some());
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.close_repl_find(window, cx);
            assert_eq!(workbench.debug.repl.iter().filter(|element| workbench.repl_find_keeps(element)).count(), 3);
            assert!(workbench.debug_console.focus.is_focused(window));
            drop(workbench.execute_command("repl.action.find", Vec::new(), window, cx));
            assert_eq!(workbench.debug_console.find.input.value, "zzz", "a reopened widget starts with the last pattern");
        });
    }

    #[gpui::test]
    fn the_filter_text_and_history_persist_in_workspace_storage(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |workbench, window, cx| workbench.edit_debug_console_filter(|input| input.set_value("server".into()), window, cx));
        cx.executor().advance_clock(std::time::Duration::from_millis(300));
        cx.run_until_parked();
        workbench.update(cx, |workbench, _| {
            assert_eq!(workbench.debug_console.filter_query, "server");
            let storage = workbench.workspace_storage.lock().unwrap();
            assert_eq!(storage.get(FILTER_VALUE_STORAGE_KEY), Some("server"));
            assert_eq!(storage.get(FILTER_HISTORY_STORAGE_KEY), Some(r#"["server"]"#));
        });
        workbench.update(cx, |workbench, _| {
            workbench.debug_console.filter_query.clear();
            workbench.restore_debug_console_state();
            assert_eq!(workbench.debug_console.filter.value, "server");
            assert_eq!(workbench.debug_console.filter_query, "server");
        });
    }

    #[gpui::test]
    fn the_input_history_is_stored_in_the_workspace_and_walked_after_a_restore(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            for expression in ["a", "b", "a"] {
                workbench.debug_console.input.set_value(expression.into());
                drop(workbench.execute_command("repl.action.acceptInput", Vec::new(), window, cx));
            }
            assert_eq!(workbench.workspace_storage.lock().unwrap().get(HISTORY_STORAGE_KEY), Some(r#"["b","a"]"#));
            workbench.debug_console.history = HistoryNavigator::new(Vec::new(), 100);
            workbench.restore_debug_console_state();
            let mut walked = Vec::new();
            for back in [true, true, true, false, false] {
                workbench.walk_repl_history(back, cx);
                walked.push(workbench.debug_console.input.value.clone());
            }
            assert_eq!(walked, ["a", "b", "b", "a", ""]);
        });
    }

    #[gpui::test]
    fn the_console_shows_the_focused_sessions_elements_with_merged_children_and_the_picker_focuses_another(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update(cx, |workbench, _| {
            workbench.debug.sessions = vec![session("a", None, "separate"), session("a-child", Some("a"), "mergeWithParent"), session("b", None, "separate")];
            workbench.debug.repl = vec![output("a", "from a"), output("a-child", "from a's child"), output("b", "from b")];
            workbench.debug.focus.session = Some("a-child".into());
            let shown: Vec<_> = workbench.shown_repl_elements().into_iter().cloned().collect();
            assert_eq!(shown.len(), 2);
            assert!(matches!(&shown[1], ReplElement::Output { value, .. } if value == "from a's child"));
            let names: Vec<_> = workbench.repl_sessions().iter().map(|session| session.id.clone()).collect();
            assert_eq!(names, ["a", "b"]);
        });
        workbench.update_in(cx, |workbench, window, cx| workbench.select_repl("b", window, cx));
        workbench.update(cx, |workbench, _| {
            assert_eq!(workbench.debug.focus.session.as_deref(), Some("b"));
            assert!(matches!(workbench.shown_repl_elements()[..], [ReplElement::Output { value, .. }] if value == "from b"));
        });
    }

    #[gpui::test]
    fn simulator_output_follows_the_ended_session_until_its_console_is_cleared(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            let app = crate::debug::session::Session::new("sim".into(), 2, json!({ "type": "lldb-dap", "name": "App" }), json!({}), None, json!({}));
            wb.debug.sessions = vec![app, session("other", None, "separate")];
            wb.debug.focus.session = Some("sim".into());
            wb.session_ended("sim", window, cx);
            wb.select_repl("other", window, cx);
            let args = vec![json!("sim"), json!("last words\n")];
            drop(wb.execute_command("_debug.appendSimulatorOutput", args.clone(), window, cx));
            assert!(wb.shown_repl_elements().is_empty());
            wb.select_repl("sim", window, cx);
            assert!(matches!(wb.shown_repl_elements()[..], [ReplElement::Output { value, .. }] if value == "last words\n"));
            drop(wb.execute_command("workbench.debug.panel.action.clearReplAction", Vec::new(), window, cx));
            drop(wb.execute_command("_debug.appendSimulatorOutput", args, window, cx));
            assert!(wb.debug.repl.is_empty());
        });
    }

    #[gpui::test]
    fn an_ended_session_stays_in_the_picker_until_cleared_or_started_again(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        let started = |id: &str, handle: u32| crate::debug::session::Session::new(id.into(), handle, json!({ "type": "node", "name": id.to_uppercase() }), json!({}), None, json!({}));
        let ids = |sessions: Vec<&crate::debug::session::Session>| sessions.iter().map(|session| session.id.clone()).collect::<Vec<_>>();
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.sessions = vec![started("a", 1), started("b", 2), started("c", 3)];
            workbench.debug.repl = vec![output("a", "from a"), output("b", "from b"), output("c", "from c")];
            workbench.debug.focus.session = Some("a".into());
            workbench.session_ended("a", window, cx);
            assert_eq!(ids(workbench.repl_sessions()), ["a", "b", "c"]);
            workbench.select_repl("a", window, cx);
            assert!(matches!(workbench.shown_repl_elements()[..], [ReplElement::Output { value, .. }] if value == "from a"));
            drop(workbench.execute_command("workbench.debug.panel.action.clearReplAction", Vec::new(), window, cx));
            assert_eq!(ids(workbench.repl_sessions()), ["b", "c"]);
            assert_eq!(workbench.debug.repl.len(), 2);
            workbench.session_ended("b", window, cx);
            workbench.debug.add_session(started("b", 4));
            assert_eq!(ids(workbench.repl_sessions()), ["c", "b"]);
            assert!(matches!(workbench.debug.repl[..], [ReplElement::Output { ref value, .. }] if value == "from c"));
        });
    }

    fn workbench_with_host(cx: &mut TestAppContext) -> (gpui::Entity<Workbench>, std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, &mut gpui::VisualTestContext) {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
        let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root.clone(), None, crate::languages::Languages::new(&[]), crate::default_settings(), crate::host_sync::HostSync::new(sender), cx));
        (workbench, receiver, cx)
    }

    fn running(capabilities: Value) -> crate::debug::session::Session {
        let mut session = crate::debug::session::Session::new("a".into(), 7, json!({ "type": "node", "name": "A", "request": "launch" }), json!({}), None, json!({}));
        session.capabilities = capabilities;
        session.initialized = true;
        session
    }

    /// The `$sendDAMessage` requests and `$startDASession` session DTOs sent so far.
    pub(super) fn adapter_traffic(receiver: &std::sync::mpsc::Receiver<crate::host_sync::HostMessage>) -> (Vec<Value>, Vec<(Value, Value)>) {
        let (mut requests, mut starts) = (Vec::new(), Vec::new());
        for message in receiver.try_iter() {
            match message.method {
                "$sendDAMessage" => requests.push(message.args[1].clone()),
                "$startDASession" => starts.push((message.args[0].clone(), message.args[1].clone())),
                _ => {}
            }
        }
        (requests, starts)
    }

    pub(super) fn lldb_workbench(cx: &mut TestAppContext) -> (gpui::Entity<Workbench>, std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, &mut gpui::VisualTestContext) {
        let (workbench, receiver, cx) = workbench_with_host(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            {
                let mut settings = workbench.settings.lock().unwrap();
                settings.configuration.has_workspace = true;
                settings.configuration.workspace.set_value("rscode.design", json!("islands"));
                settings.configuration.layers_changed();
            }
            let mut session = running(json!({}));
            session.configuration["type"] = json!("lldb-dap");
            workbench.debug.sessions.push(session);
            workbench.debug.focus.session = Some("a".into());
            workbench.debug_console.history.add("bt");
            workbench.debug_console.history.add("po café.title");
            workbench.debug_console.input.set_value("p count".into());
            workbench.open_debug_console(true, window, cx);
        });
        cx.run_until_parked();
        (workbench, receiver, cx)
    }

    #[gpui::test]
    fn lldb_history_restores_a_draft_without_evaluating_until_enter(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        let history = cx.debug_bounds("lldb-history").expect("SwiftPM also has the LLDB toolbar");
        cx.simulate_click(history.center(), gpui::Modifiers::none());
        workbench.update_in(cx, |workbench, window, cx| {
            drop(workbench.execute_command("workbench.action.acceptSelectedQuickOpenItem", Vec::new(), window, cx));
        });
        cx.run_until_parked();
        assert!(adapter_traffic(&receiver).0.is_empty());
        workbench.update_in(cx, |workbench, window, cx| {
            assert!(workbench.debug_console.input_focus.is_focused(window));
            let input = &mut workbench.debug_console.input;
            assert_eq!(input.value, "po café.title");
            input.undo(false);
            assert_eq!(input.value, "p count");
            input.undo(true);
            drop(workbench.execute_command("repl.action.acceptInput", Vec::new(), window, cx));
        });
        cx.run_until_parked();
        let requests = adapter_traffic(&receiver).0;
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["command"], "evaluate");
        assert_eq!(requests[0]["arguments"]["expression"], "po café.title");
    }

    #[gpui::test]
    fn lldb_presets_restore_a_draft_and_discard_a_pick_from_an_old_adapter(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        for restart in [true, false] {
            let insert = cx.debug_bounds("lldb-commands").expect("LLDB command catalog");
            cx.simulate_click(insert.center(), gpui::Modifiers::none());
            workbench.update_in(cx, |workbench, window, cx| {
                if restart {
                    workbench.debug.sessions[0].handle += 1;
                }
                drop(workbench.execute_command("quickInput.accept", Vec::new(), window, cx));
            });
            cx.run_until_parked();
            workbench.update(cx, |workbench, _| {
                let draft = &mut workbench.debug_console.input;
                if !restart {
                    assert_eq!(draft.value, "po ");
                    draft.undo(false);
                }
                assert_eq!(draft.value, "p count");
            });
        }
        assert!(adapter_traffic(&receiver).0.is_empty());
    }

    #[gpui::test]
    fn lldb_down_past_history_restores_the_unsent_text_and_selection(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        workbench.update(cx, |wb, cx| {
            wb.debug_console.input.select(2, 7);
            wb.walk_repl_history(true, cx);
            assert_eq!(wb.debug_console.input.value, "po café.title");
            wb.walk_repl_history(false, cx);
            assert_eq!(wb.debug_console.input.value, "p count");
            assert_eq!(wb.debug_console.input.selection, (2, 7));
            assert!(!wb.debug_console.history.has("p count"));
        });
        assert!(adapter_traffic(&receiver).0.is_empty());
    }

    #[gpui::test]
    fn lldb_old_reply_cannot_replace_the_same_command_after_clear(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            wb.evaluate_in_repl("po count".into(), window, cx);
            wb.clear_repl();
            wb.evaluate_in_repl("po count".into(), window, cx);
        });
        let requests = adapter_traffic(&receiver).0;
        assert_eq!(requests.len(), 2);
        for (request, value) in requests.iter().zip(["old", "new"]) {
            workbench.update(cx, |wb, _| {
                wb.debug.sessions[0].accept_response(&json!({
                    "type": "response", "request_seq": request["seq"], "success": true,
                    "command": "evaluate", "body": { "result": value }
                }));
            });
            cx.run_until_parked();
        }
        workbench.update(cx, |wb, _| assert_eq!(wb.repl_visible_content(), "po count\nnew\n"));
    }

    #[gpui::test]
    fn repl_rows_keep_identical_evaluations_when_another_console_is_cleared(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            wb.debug.repl.push(output("other", "finished"));
            wb.evaluate_in_repl("po count".into(), window, cx);
            wb.evaluate_in_repl("po count".into(), window, cx);
            wb.remove_repl_expressions("other");
        });
        let requests = adapter_traffic(&receiver).0;
        assert_eq!(requests.len(), 2);
        for (request, value) in requests.iter().zip(["one", "two"]) {
            workbench.update(cx, |wb, _| {
                wb.debug.sessions[0].accept_response(&json!({
                    "type": "response", "request_seq": request["seq"], "success": true,
                    "command": "evaluate", "body": { "result": value }
                }));
            });
            cx.run_until_parked();
        }
        workbench.update(cx, |wb, _| assert_eq!(wb.repl_visible_content(), "po count\none\npo count\ntwo\n"));
    }

    #[gpui::test]
    fn repl_menu_tracks_the_clicked_row_after_compaction_and_ignores_a_different_console(cx: &mut TestAppContext) {
        let (workbench, _, cx) = lldb_workbench(cx);
        workbench.update(cx, |wb, cx| {
            wb.debug.repl = vec![output("other", "old"), output("a", "target"), output("a", "unrelated")];
            cx.notify();
        });
        cx.run_until_parked();
        let first = cx.debug_bounds("repl-element-1").expect("drawn");
        cx.simulate_mouse_down(first.center(), MouseButton::Right, gpui::Modifiers::none());
        workbench.update_in(cx, |wb, window, cx| {
            let args = wb.context_menu.as_ref().unwrap().args.clone();
            wb.remove_repl_expressions("other");
            wb.copy_repl_row(args.clone(), window, cx);
            assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("target"));
            wb.select_repl("ended", window, cx);
            cx.write_to_clipboard(gpui::ClipboardItem::new_string("untouched".into()));
            wb.copy_repl_row(args, window, cx);
            assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("untouched"));
        });
    }

    #[gpui::test]
    fn repl_late_result_invalidates_selection_before_the_next_paint(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            wb.evaluate_in_repl("p x".into(), window, cx);
            wb.debug.repl.push(output("a", "abcdef"));
        });
        cx.run_until_parked();
        let line = cx.debug_bounds("repl-element-1").unwrap();
        let from = line.origin + gpui::point(px(1.), px(8.));
        let to = line.bottom_right() - gpui::point(px(2.), px(6.));
        let none = gpui::Modifiers::none();
        cx.simulate_mouse_down(from, MouseButton::Left, none);
        cx.simulate_mouse_move(to, MouseButton::Left, none);
        cx.simulate_mouse_up(to, MouseButton::Left, none);
        let request = &adapter_traffic(&receiver).0[0];
        workbench.update(cx, |wb, _| {
            assert_eq!(wb.text_selection.to_text(), "abcdef");
            wb.debug.sessions[0].accept_response(&json!({
                "type": "response", "request_seq": request["seq"], "success": true,
                "command": "evaluate", "body": { "result": "1" }
            }));
        });
        cx.run_until_parked();
        workbench.update(cx, |wb, _| assert!(wb.text_selection.to_text().is_empty()));
    }

    #[gpui::test]
    fn repl_untrusted_lldb_can_only_copy_the_original_result(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            wb.debug.sessions[0].capabilities["supportsClipboardContext"] = json!(true);
            wb.debug.focus.frame = Some(1);
            wb.debug.repl.push(ReplElement::Evaluation {
                id: next_repl_id(), session_id: "a".into(), input: "p x".into(), result: Some(Variable { value: "saved".into(), ..Default::default() }),
            });
            wb.workspace_trust.enabled = true;
            wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
            wb.evaluate_in_repl("selection".into(), window, cx);
            wb.walk_repl_history(true, cx);
            wb.edit_debug_console_input(|input| input.set_value("typed".into()), cx);
            cx.write_to_clipboard(gpui::ClipboardItem::new_string("paste".into()));
            drop(wb.execute_command("debug.replPaste", Vec::new(), window, cx));
            drop(wb.execute_command("repl.action.acceptInput", Vec::new(), window, cx));
            drop(wb.execute_command("debug.replCopy", vec![json!(0), json!(true)], window, cx));
            assert!(adapter_traffic(&receiver).0.is_empty());
            assert_eq!(wb.debug_console.input.value, "p count");
            assert_eq!(wb.debug.repl.len(), 1);
            assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("saved"));
        });
    }

    #[gpui::test]
    fn repl_ansi_filter_and_find_use_visible_text_but_copy_all_retains_escapes(cx: &mut TestAppContext) {
        let (workbench, _, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            let colored = "ca\x1b[31mfé\x1b[0m";
            let mut stderr = output("a", colored);
            if let ReplElement::Output { severity, .. } = &mut stderr {
                *severity = Severity::Error;
            }
            wb.debug.repl.push(stderr);
            wb.open_repl_find(window, cx);
            wb.debug_console.find.filter_mode = Some(true);
            wb.debug_console.find.fuzzy = Some(false);
            for (query, matches) in [("café", true), ("31m", false)] {
                wb.debug_console.filter_query = query.into();
                wb.edit_repl_find_input(|input| input.set_value(query.into()), cx);
                assert_eq!(wb.repl_element_visible(&wb.debug.repl[0]), matches);
                assert_eq!(wb.repl_find_keeps(&wb.debug.repl[0]), matches);
                assert_eq!(wb.repl_visible_content(), if matches { format!("{colored}\n") } else { String::new() });
                let (text, ansi) = wb.ansi_output(colored);
                let styles = wb.repl_output_highlights(&text, ansi);
                let highlighted: String = styles.iter().filter(|(_, style)| style.background_color.is_some()).map(|(range, _)| &text[range.clone()]).collect();
                assert_eq!(highlighted, if matches { "café" } else { "" });
                assert!(styles.iter().any(|(range, style)| &text[range.clone()] == "fé" && style.color.is_some()));
            }
        });
    }

    #[gpui::test]
    fn lldb_follow_stops_while_reading_scrollback_and_keeps_typed_input_shaped(cx: &mut TestAppContext) {
        let (workbench, _, cx) = lldb_workbench(cx);
        let scroll = workbench.update(cx, |wb, cx| {
            wb.debug.repl = (0..120).map(|n| output("a", &format!("step {n}\n"))).collect();
            wb.debug_console.input.set_value("expr -l swift -- self.total + 42".into());
            cx.notify();
            wb.scrollable_handle("repl-tree")
        });
        cx.run_until_parked();
        assert!(scroll.max_offset().y > px(100.));
        assert_eq!(scroll.offset().y, -scroll.max_offset().y);
        scroll.set_offset(gpui::point(px(0.), px(-80.)));
        let shaped = workbench.update(cx, |wb, cx| {
            wb.debug.repl.push(output("a", "another line\n"));
            wb.debug_console.input.select(0, 4);
            cx.notify();
            wb.input_shape_count(InputId::DebugConsole)
        });
        cx.run_until_parked();
        assert_eq!(scroll.offset().y, px(-80.));
        assert!(shaped > 0);
        workbench.update(cx, |wb, _| assert_eq!(wb.input_shape_count(InputId::DebugConsole), shaped));
        let button = cx.debug_bounds("lldb-bottom").unwrap();
        cx.simulate_click(button.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        assert_eq!(scroll.offset().y, -scroll.max_offset().y);
        let row = cx.debug_bounds("repl-element-120").unwrap();
        cx.simulate_mouse_down(row.center(), MouseButton::Right, gpui::Modifiers::none());
        workbench.read_with(cx, |wb, _| assert_eq!(wb.context_menu.as_ref().unwrap().args[0], 120));
    }

    #[gpui::test]
    fn lldb_selection_contains_only_visible_code_and_copy_all_keeps_older_rows(cx: &mut TestAppContext) {
        let (workbench, _, cx) = lldb_workbench(cx);
        workbench.update_in(cx, |wb, window, cx| {
            wb.debug.repl = vec![
                output("a", "first\n"),
                ReplElement::Evaluation {
                    id: next_repl_id(), session_id: "a".into(),
                    input: "po café".into(),
                    result: Some(Variable { value: "\u{1b}[31m42\u{1b}[0m\r\n".into(), ..Default::default() }),
                },
            ];
            wb.open_repl_find(window, cx);
            wb.edit_repl_find_input(|input| input.set_value("42".into()), cx);
            cx.notify();
        });
        cx.run_until_parked();
        let from = cx.debug_bounds("repl-element-0").unwrap().origin + gpui::point(px(1.), px(8.));
        let to = cx.debug_bounds("repl-element-1").unwrap().bottom_right() - gpui::point(px(2.), px(6.));
        let none = gpui::Modifiers::none();
        cx.simulate_mouse_down(from, MouseButton::Left, none);
        cx.simulate_mouse_move(to, MouseButton::Left, none);
        cx.simulate_mouse_up(to, MouseButton::Left, none);
        workbench.update(cx, |wb, _| {
            assert_eq!(wb.text_selection.to_text(), "first\npo café\n42");
            assert_eq!(wb.repl_visible_content(), "first\npo café\n\u{1b}[31m42\u{1b}[0m\n");
            wb.clear_repl();
            assert!(wb.text_selection.to_text().is_empty());
        });
    }

    fn simulator_attach(pid: i64) -> Value {
        json!({ "type": "lldb-dap", "request": "attach", "name": "Debug App", "program": "/App.app/App", "pid": pid })
    }

    /// Drive the actual restart command through the extension host and both adapters.
    fn restart_simulator(cx: &mut TestAppContext, supports_restart: bool, edited: bool, console: bool, provider: Option<Value>) -> Vec<String> {
        let (workbench, host, cx) = workbench_with_host(cx);
        let folder = exthost::scan::file_uri(Path::new("/project"));
        let original = json!({ "type": "rscode-xcode", "request": "launch", "name": "Simulator", "scheme": "App" });
        let mut expected = original.clone();
        let options = json!({ "suppressSaveBeforeStart": true, "suppressDebugView": true, "parentSessionID": "parent" });
        workbench.update_in(cx, |workbench, window, cx| {
            if edited {
                expected["scheme"] = json!("Updated");
                let mut settings = workbench.settings.lock().unwrap();
                settings.configuration.has_workspace = true;
                settings.configuration.workspace.set_value("launch", json!({ "configurations": [expected] }));
                settings.configuration.layers_changed();
            }
            let mut session = crate::debug::session::Session::new("a".into(), 7, simulator_attach(123), original, Some(folder.clone()), options.clone());
            session.initialized = true;
            session.capabilities = json!({ "supportsRestartRequest": supports_restart, "supportsTerminateRequest": true });
            workbench.debug.sessions.push(session);
            workbench.debug.focus.session = Some("a".into());
            workbench.debug.adapter_types.push("lldb-dap".into());
            if console {
                workbench.open_debug_console(false, window, cx);
            }
            if provider.is_some() {
                workbench.debug.providers.push(crate::workbench::debug_service::ConfigurationProvider {
                    debug_type: "rscode-xcode".into(), handle: 42, trigger_kind: 1, has_provide: false, has_resolve: true, has_resolve2: false,
                });
            }
            drop(workbench.execute_command("workbench.action.debug.restart", Vec::new(), window, cx));
        });
        let mut traffic = Vec::new();
        for _ in 0..20 {
            cx.run_until_parked();
            cx.executor().advance_clock(std::time::Duration::from_millis(300));
            cx.run_until_parked();
            for message in host.try_iter() {
                let args = message.args;
                let result = match message.method {
                    "$sendDAMessage" => {
                        let request = &args[1];
                        let command = request["command"].as_str().unwrap();
                        traffic.push(command.to_owned());
                        match command {
                            "disconnect" => {
                                assert_eq!(args[0], 7);
                                assert_eq!(request["arguments"], json!({ "restart": true, "terminateDebuggee": true }));
                            }
                            "attach" => {
                                assert_ne!(args[0], 7);
                                assert_eq!(request["arguments"]["pid"], 456);
                                assert_eq!(request["arguments"]["__sessionId"], "a");
                            }
                            _ => {}
                        }
                        let response = json!({ "type": "response", "request_seq": request["seq"], "command": command, "success": true, "body": {} });
                        let accept = exthost::session::ForwardedRequest { req: 1, proxy: "MainThreadDebugService", method: "$acceptDAMessage".into(), args: vec![args[0].clone(), response] };
                        workbench.update_in(cx, |workbench, window, cx| drop(workbench.handle_debug_request(accept, window, cx)));
                        Value::Null
                    }
                    "$stopDASession" | "$acceptDebugSessionTerminated" | "$acceptDebugSessionStarted" => {
                        traffic.push(message.method.to_owned());
                        Value::Null
                    }
                    "$resolveDebugConfiguration" => {
                        traffic.push("resolve".into());
                        assert_eq!(args, [json!(42), folder.clone(), expected.clone()]);
                        // prepareAttach shows the build channel without stealing keyboard focus.
                        workbench.update(cx, |workbench, cx| workbench.open_panel_view(crate::workbench::output_view::OUTPUT_VIEW_ID, cx));
                        provider.clone().unwrap()
                    }
                    "$substituteVariables" => args[1].clone(),
                    "$startDASession" => {
                        traffic.push("start".into());
                        assert_ne!(args[0], 7);
                        assert_eq!(args[1]["configuration"]["pid"], 456);
                        assert_eq!(args[1]["parent"], "parent");
                        assert_eq!(args[1]["folderUri"], folder);
                        json!(true)
                    }
                    _ => Value::Null,
                };
                if let Some(reply) = message.reply {
                    let _ = reply.send(Ok(result));
                }
            }
        }
        workbench.update(cx, |workbench, _| {
            if let Some(session) = workbench.debug.session("a") {
                assert_eq!(session.options, options);
                assert_eq!(session.unresolved_configuration, expected);
                assert_eq!(workbench.debug_console_visible(), console);
                assert_eq!(workbench.output_view_visible(), !console);
                assert_eq!(workbench.debug.focus.session.as_deref(), Some("a"));
                assert!(workbench.debug.inactive_sessions.is_empty());
            } else {
                assert!(workbench.debug.focus.session.is_none());
            }
        });
        traffic
    }

    #[gpui::test]
    fn simulator_restart_resolves_the_original_launch_after_stopping_even_if_restart_is_supported(cx: &mut TestAppContext) {
        for (supports, edited, console) in [(true, false, true), (false, true, false)] {
            assert_eq!(restart_simulator(cx, supports, edited, console, Some(simulator_attach(456))), [
                "disconnect", "$stopDASession", "$acceptDebugSessionTerminated", "resolve", "start", "initialize", "attach", "$acceptDebugSessionStarted",
            ]);
        }
    }

    #[gpui::test]
    fn simulator_restart_does_not_start_without_a_fresh_provider_attach(cx: &mut TestAppContext) {
        for provider in [Some(Value::Null), Some(simulator_attach(123)), None] {
            let mut expected = vec!["disconnect", "$stopDASession", "$acceptDebugSessionTerminated"];
            if provider.is_some() {
                expected.push("resolve");
            }
            assert_eq!(restart_simulator(cx, false, false, true, provider), expected);
        }
    }

    #[gpui::test]
    fn an_adapter_restart_relaunches_the_same_session_and_keeps_its_console(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = workbench_with_host(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.sessions = vec![running(json!({}))];
            workbench.debug.repl = vec![output("a", "before the restart")];
            workbench.debug.focus.session = Some("a".into());
            drop(workbench.restart_session("a".into(), Some(json!({ "port": 9229 })), window, cx));
        });
        cx.run_until_parked();
        cx.executor().advance_clock(std::time::Duration::from_secs(2));
        cx.run_until_parked();
        cx.executor().advance_clock(std::time::Duration::from_millis(300));
        cx.run_until_parked();
        let (requests, starts) = adapter_traffic(&receiver);
        assert_eq!(requests[0]["command"], "disconnect");
        assert_eq!(requests[0]["arguments"], json!({ "restart": true, "terminateDebuggee": false }));
        let [(handle, dto)] = &starts[..] else { panic!("one relaunch, got {starts:?}") };
        assert_ne!(handle, &json!(7));
        assert_eq!(dto["id"], "a");
        assert_eq!(dto["configuration"]["__restart"], json!({ "port": 9229 }));
        workbench.update(cx, |workbench, _| {
            assert_eq!(workbench.debug.sessions.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), ["a"]);
            assert!(matches!(workbench.debug.repl[..], [ReplElement::Output { ref value, .. }] if value == "before the restart"));
        });
    }

    #[gpui::test]
    fn the_restart_command_clears_the_console_and_sends_restart_when_the_adapter_supports_it(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = workbench_with_host(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.sessions = vec![running(json!({ "supportsRestartRequest": true }))];
            workbench.debug.repl = vec![output("a", "before the restart")];
            workbench.debug.focus.session = Some("a".into());
            drop(workbench.execute_command("workbench.action.debug.restart", Vec::new(), window, cx));
        });
        cx.run_until_parked();
        let (requests, starts) = adapter_traffic(&receiver);
        assert_eq!(requests.iter().map(|request| request["command"].clone()).collect::<Vec<_>>(), [json!("restart")]);
        assert_eq!(requests[0]["arguments"]["arguments"]["name"], "A");
        assert!(starts.is_empty());
        workbench.update(cx, |workbench, _| assert!(workbench.debug.repl.is_empty()));
    }

    /// repl.css `user-select: text`: a drag across the rows selects their text and Copy copies it; a click without a
    /// drag gives the input the focus (repl.ts `tree.onMouseClick`).
    #[gpui::test]
    fn a_drag_selects_the_consoles_text_and_copy_copies_it(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.repl = vec![output("s", "first line\n"), ReplElement::Evaluation { id: next_repl_id(), session_id: "s".into(), input: "1 + 1".into(), result: Some(Variable { value: "2".into(), ..Default::default() }) }];
            workbench.debug_console.selected_session = Some("s".into());
            workbench.open_debug_console(true, window, cx);
        });
        cx.run_until_parked();
        let first = cx.debug_bounds("repl-element-0").expect("drawn");
        let evaluation = cx.debug_bounds("repl-element-1").expect("drawn");
        let none = gpui::Modifiers::none();
        cx.simulate_mouse_down(first.origin + gpui::point(px(1.), px(8.)), gpui::MouseButton::Left, none);
        cx.simulate_mouse_move(evaluation.bottom_right() - gpui::point(px(1.), px(4.)), gpui::MouseButton::Left, none);
        cx.simulate_mouse_up(evaluation.bottom_right() - gpui::point(px(1.), px(4.)), gpui::MouseButton::Left, none);
        workbench.update_in(cx, |workbench, window, _| {
            assert_eq!(workbench.text_selection.to_text(), "first line\n1 + 1\n2");
            assert!(workbench.debug_console.focus.is_focused(window), "a selection keeps the focus off the input");
        });
        // The test workbench loads no keybindings: Cmd+C runs this command.
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("editor.action.clipboardCopyAction", Vec::new(), window, cx)));
        assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("first line\n1 + 1\n2"));
        cx.simulate_click(first.origin + gpui::point(px(30.), px(8.)), none);
        workbench.update_in(cx, |workbench, window, _| {
            assert_eq!(workbench.text_selection.to_text(), "");
            assert!(workbench.debug_console.input_focus.is_focused(window));
        });
    }

    /// repl.ts's `MenuId.DebugConsoleContext` actions: Copy copies the row without its escape sequences when nothing
    /// is selected, Copy All the shown rows (`getVisibleContent`).
    #[gpui::test]
    fn the_context_menu_copies_the_row_or_every_shown_row(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            let repeated = ReplElement::Output { id: next_repl_id(), session_id: "s".into(), value: "again".into(), severity: Severity::Info, source: None, count: 2 };
            workbench.debug.repl = vec![output("s", "\u{1b}[31mred\u{1b}[0m  \n"), output("other", "hidden"), repeated];
            workbench.debug_console.selected_session = Some("s".into());
            workbench.open_debug_console(true, window, cx);
        });
        cx.run_until_parked();
        let first = cx.debug_bounds("repl-element-0").expect("drawn");
        cx.simulate_mouse_down(first.center(), gpui::MouseButton::Right, gpui::Modifiers::none());
        let (titles, args) = workbench.read_with(cx, |workbench, _| {
            let menu = workbench.context_menu.as_ref().expect("a context menu shows");
            let title = |action: &crate::menus::MenuAction| match action {
                crate::menus::MenuAction::Command { title, enabled: true, .. } => title.clone(),
                crate::menus::MenuAction::Command { title, .. } => format!("({title})"),
                _ => "---".into(),
            };
            (menu.levels[0].actions.iter().map(title).collect::<Vec<_>>(), menu.args.clone())
        });
        assert_eq!(titles, ["Copy", "Copy All", "(Paste)", "---", "Collapse All", "Clear Console", "Debug Console: Focus Find"]);
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("debug.replCopy", args, window, cx)));
        assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("red  \n"));
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.debug.action.copyAll", Vec::new(), window, cx)));
        assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("\u{1b}[31mred\u{1b}[0m\nagain\nagain\n"));
    }

    /// repl.ts `tryEvaluateAndCopy`: Copy on an evaluation's result evaluates its expression again with the
    /// `clipboard` context when the adapter supports it.
    #[gpui::test]
    fn copy_on_a_result_evaluates_it_for_the_clipboard(cx: &mut TestAppContext) {
        let (workbench, receiver, cx) = workbench_with_host(cx);
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.sessions = vec![running(json!({ "supportsClipboardContext": true }))];
            workbench.debug.focus = super::super::debug_service::DebugFocus { session: Some("a".into()), thread: Some(1), frame: Some(3) };
            workbench.debug.repl = vec![ReplElement::Evaluation { id: next_repl_id(), session_id: "a".into(), input: "user".into(), result: Some(Variable { value: "{…}".into(), ..Default::default() }) }];
            drop(workbench.execute_command("debug.replCopy", vec![json!(0), json!(true)], window, cx));
        });
        cx.run_until_parked();
        let (requests, _) = adapter_traffic(&receiver);
        let evaluate = requests.iter().find(|request| request["command"] == "evaluate").expect("an evaluate request");
        assert_eq!(evaluate["arguments"], json!({ "expression": "user", "frameId": 3, "context": "clipboard" }));
    }

    /// repl.css `.word-wrap .monaco-tl-contents`: a long output wraps, and the row below starts under its last line,
    /// also once the rows overflow the panel (a flex item shrinks to its `min-height` there).
    #[gpui::test]
    fn a_wrapped_output_pushes_the_next_row_down(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        cx.simulate_resize(gpui::size(px(1024.), px(768.)));
        let long = "Another exception was thrown: Assertion failed: file:///Volumes/Dados/Dev/flutter_bin/flutter/packages/flutter/lib/src/widgets/framework.dart:5940:12\n";
        workbench.update_in(cx, |workbench, window, cx| {
            workbench.debug.repl = [long, "next\n"].repeat(20).into_iter().map(|value| output("s", value)).collect();
            workbench.debug_console.selected_session = Some("s".into());
            workbench.open_debug_console(true, window, cx);
        });
        cx.run_until_parked();
        let long = cx.debug_bounds("repl-element-0").expect("drawn");
        let next = cx.debug_bounds("repl-element-1").expect("drawn");
        assert!(long.size.height >= px(17.) * 2., "the long output wraps: {long:?}");
        assert!(next.top() >= long.bottom(), "{next:?} under {long:?}");
    }
}
