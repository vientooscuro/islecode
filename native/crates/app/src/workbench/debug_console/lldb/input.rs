//! LLDB's command interpreter reads a command name followed by a space. The editor and
//! history keep the line break after an expression command, only the DAP request changes.

use gpui::{ClickEvent, Context, Div, FontWeight, MouseButton, Role, Window, div, prelude::*, px};
use serde_json::json;

use super::{HoverContent, HoverOptions, InputId, InputLook, Source, View, Workbench};
use super::super::lldb_adapter;
use crate::commands::Outcome;
use crate::contextkey::{Expr, KeyContext};
use crate::debug::session::Session;
use crate::input_box::Motion;
use crate::keybindings::{Item, parse_keybinding};

const NEW_LINE: &str = "islecode.lldb.insertLineBreak";
const FOCUS_RESULT: &str = "islecode.lldb.focusResult";
const LINE: f32 = 19.;

pub(in crate::workbench) fn lldb_input_keys() -> Vec<Item> {
    [
        ("shift+enter", NEW_LINE, "isleLLDBInputFocus"),
        ("alt+up", FOCUS_RESULT, "isleLLDBInputFocus && isleLLDBHasResults && !suggestWidgetVisible"),
    ].into_iter().map(|(keys, command, when)| Item::new(parse_keybinding(keys), command, None, Expr::deserialize(when), true)).collect()
}

fn block_command(session: &Session, head: &str) -> bool {
    let escape = session.configuration["commandEscapePrefix"].as_str().unwrap_or("`");
    let head = head.trim();
    matches!(head.strip_prefix(escape).unwrap_or(head).trim_start(), "po" | "p" | "expr" | "expression")
}

impl Workbench {
    pub(in crate::workbench) fn lldb_input_active(&self) -> bool {
        self.debug.focused_session().is_some_and(|s| lldb_adapter(s) && !s.terminated && !s.exited)
    }

    pub(in crate::workbench) fn lldb_input_context(&self, keys: &mut KeyContext) {
        if !self.lldb_input_active() || !self.repl_writable() || self.debug_console.input_view.marked.is_some() {
            return;
        }
        let console = &self.debug_console;
        keys.insert("isleLLDBInputFocus".into(), json!(true));
        keys.insert("isleLLDBHasResults".into(), json!(self.islands_design() && !console.find.open && !console.trees.entries.is_empty()));
        let (first, last) = console.input_view.at_outer_rows(console.input.selection.1);
        keys.insert("historyNavigationBackwardsEnabled".into(), json!(first));
        keys.insert("historyNavigationForwardsEnabled".into(), json!(last));
    }

    pub(in crate::workbench::debug_console) fn register_lldb_input_commands(&mut self) {
        self.commands.register(NEW_LINE, |wb, _, window, cx| {
            if wb.lldb_input_active() && wb.repl_writable() && wb.debug_console.input_focus.is_focused(window) && wb.debug_console.input_view.marked.is_none() {
                wb.hide_repl_suggest();
                return wb.edit_input_box(InputId::DebugConsole, window, cx, |input| input.insert_separate(None, "\n"));
            }
            Outcome::done()
        });
        self.commands.register(FOCUS_RESULT, |wb, _, window, cx| {
            if wb.debug_console.input_focus.is_focused(window) && wb.debug_console.suggest.is_none() {
                wb.focus_last_lldb_result(window, cx);
            }
            Outcome::done()
        });
    }

    pub(in crate::workbench) fn lldb_edit_key(&mut self, command: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let id = InputId::DebugConsole;
        let action = command.strip_suffix("Select").unwrap_or(command);
        let extend = action != command;
        let motion = match action {
            "cursorUp" | "cursorDown" => {
                if let Some((target, _)) = self.input_vertical_target(id, action == "cursorDown") {
                    self.edit_input_box(id, window, cx, |input| {
                        input.select(if extend { input.selection.0 } else { target }, target);
                    });
                }
                return true;
            }
            "cursorLeft" | "deleteLeft" => Motion::Left,
            "cursorRight" | "deleteRight" => Motion::Right,
            "cursorWordLeft" | "cursorWordPartLeft" | "cursorWordAccessibilityLeft" | "deleteWordLeft" | "deleteWordPartLeft" => Motion::WordLeft,
            "cursorWordEndRight" | "cursorWordRight" | "cursorWordPartRight" | "cursorWordAccessibilityRight" | "deleteWordRight" | "deleteWordPartRight" => Motion::WordRight,
            "cursorHome" | "cursorLineStart" | "deleteAllLeft" => Motion::Home,
            "cursorEnd" | "cursorLineEnd" | "deleteAllRight" => Motion::End,
            "cursorPageUp" | "cursorTop" => Motion::ValueStart,
            "cursorPageDown" | "cursorBottom" => Motion::ValueEnd,
            "lineBreakInsert" => {
                self.edit_input_box(id, window, cx, |input| input.insert_separate(None, "\n"));
                return true;
            }
            "expandLineSelection" | "editor.action.deleteLines" => {
                self.edit_input_box(id, window, cx, |input| {
                    let range = input.selected_range();
                    input.select(range.start, range.start);
                    input.move_caret(Motion::Home, false);
                    input.select(input.selection.0, range.end);
                    input.move_caret(Motion::End, true);
                    if input.selection.1 < input.len() {
                        input.move_caret(Motion::Right, true);
                    } else if action == "editor.action.deleteLines" {
                        input.select(input.selection.0.saturating_sub(1), input.selection.1);
                    }
                    if action == "editor.action.deleteLines" {
                        input.insert_separate(None, "");
                    }
                });
                return true;
            }
            _ => return false,
        };
        self.edit_input_box(id, window, cx, |input| {
            if action.starts_with("delete") {
                input.delete(motion);
            } else {
                input.move_caret(motion, extend);
            }
        });
        true
    }

    pub(in crate::workbench::debug_console) fn start_lldb_block(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(session) = self.debug.focused_session().filter(|session| lldb_adapter(session)) else { return false };
        let console = &self.debug_console;
        if console.input_view.marked.is_some() || session.terminated || session.exited {
            return true;
        }
        if !block_command(session, &console.input.value) {
            return false;
        }
        self.edit_input_box(InputId::DebugConsole, window, cx, |input| {
            let end = input.len();
            if input.value.contains('\n') {
                input.select(end, end);
            } else {
                input.insert_separate(Some(end..end), "\n");
            }
        });
        true
    }

    pub(in crate::workbench::debug_console) fn repl_expression(&self, expression: String) -> String {
        if let Some((head, body)) = expression.split_once('\n')
            && let Some(session) = self.debug.focused_session().filter(|session| lldb_adapter(session))
            && block_command(session, head)
        {
            // In auto mode lldb-dap treats the abbreviation "expr" as Swift source.
            let command = if head.trim() == "expr" { "expression" } else { head.trim_end() };
            return format!("{command} {body}");
        }
        expression
    }

    pub(in crate::workbench::debug_console) fn lldb_extra_height(&self) -> f32 {
        self.debug_console.input.value.split('\n').skip(1).take(7).count() as f32 * LINE
    }

    pub(in crate::workbench::debug_console) fn lldb_input(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Div {
        const PROMPT_WIDTH: f32 = 60.;
        let focused = self.debug_console.input_focus.is_focused(window);
        let border = if focused && view.editable {
            self.color("focusBorder")
        } else {
            self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border"))
        };
        let extra = if view.editable { self.lldb_extra_height() } else { 0. };
        let field = div().relative().h_full().flex().items_start().rounded(px(7.)).border_1().border_color(border)
            .bg(self.color("input.background")).text_color(self.foreground_or("input.foreground")).pr(px(3.))
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| window.focus(&wb.debug_console.input_focus, cx)))
            .child(div().flex_none().w(px(PROMPT_WIDTH)).pt(px(2.)).pl(px(9.)).font_weight(FontWeight::SEMIBOLD)
                .text_color(if view.editable { view.input.command } else { view.input.comment }).child("(lldb)"));
        let field = if view.editable {
            let value = &self.debug_console.input.value;
            let colors = view.colors(0, Source::Input, value);
            let wide = self.scrollable_handle("repl-tree").bounds().size.width > px(510.);
            let placeholder = if wide { "Command or expression  ·  Shift+Enter for a new line" } else { "Command or expression" };
            let look = InputLook { password: false, placeholder: Some(placeholder.into()), focused };
            let run = div().id("lldb-run").debug_selector(|| "lldb-run".into()).role(Role::Button).aria_label("Run Expression")
                .flex_none().mt(px(2.)).ml(px(4.)).size(px(20.)).rounded(px(5.)).cursor_pointer()
                .bg(self.color("button.background")).hover(|button| button.bg(self.color("button.hoverBackground")))
                .child(self.icon("arrow-up", 20., 15., self.foreground_or("button.foreground")))
                .child(self.hover_target("lldb-run-hover", HoverContent::Text("Run (Enter) · New Line (Shift+Enter)".into()), HoverOptions::mouse()))
                .on_click(cx.listener(|wb, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    drop(wb.execute_command("repl.action.acceptInput", Vec::new(), window, cx));
                }));
            field.child(div().debug_selector(|| "lldb-editor".into()).flex_1().min_w_0().h_full().flex()
                    .child(self.colored_input_text(InputId::DebugConsole, look, Some(colors), cx)))
                .children((!value.trim().is_empty()).then_some(run))
                .children(self.repl_suggest_widget(PROMPT_WIDTH, 28. + extra, window, cx))
        } else {
            field.child(div().pt(px(2.)).min_w_0().whitespace_nowrap().overflow_hidden().text_ellipsis().text_color(view.input.comment).child("Read Only"))
        };
        div().flex_none().h(px(36. + extra)).min_h(px(36.)).max_h(gpui::relative(0.55)).px(px(8.)).py(px(5.)).child(field)
    }
}
