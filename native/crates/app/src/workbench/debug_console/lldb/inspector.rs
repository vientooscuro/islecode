//! LLDB inspector and context actions. A row's stable id and the adapter's reference
//! lifetime are independent of the active tab, selection, filter and new REPL evaluations.

use gpui::{Bounds, ClipboardItem, Context, MouseDownEvent, Pixels, Window};
use serde_json::{Value, json};

use super::super::{Workbench, lldb_adapter, repl_element_session, strip_ansi};
use super::tree::{Children, Key, Tree};
use super::InputId;
use crate::commands::Outcome;
use crate::debug::session::ReplElement;
use crate::menus::{MenuAction, MenuId, menu_actions};

pub(super) const INSERT: &str = "islecode.lldb.useInInput";
const PATH: &str = "islecode.lldb.copyExpression";
const WATCH: &str = "islecode.lldb.addToWatch";
pub(super) const MODE: &str = "islecode.lldb.toggleRaw";
pub(super) const FOLD: &str = "islecode.lldb.toggleOutput";
pub(super) const COPY_VALUE: &str = "islecode.lldb.copyValue";

/// `index` is only a hint. A pending action can outlive clearing a different session.
#[derive(Clone, Copy)]
pub(in crate::workbench::debug_console) struct Row {
    pub index: usize,
    pub id: u64,
    pub result: bool,
    pub node: Option<usize>,
}

impl Row {
    pub fn args(self) -> Vec<Value> {
        let mut args = vec![json!(self.index), json!(self.result), json!(self.id)];
        if let Some(node) = self.node {
            args.push(json!(node));
        }
        args
    }

    fn read(args: &[Value]) -> Option<Self> {
        Some(Self {
            index: usize::try_from(args.first()?.as_u64()?).ok()?,
            result: args.get(1)?.as_bool()?,
            id: args.get(2)?.as_u64()?,
            node: args.get(3).and_then(Value::as_u64).and_then(|n| usize::try_from(n).ok()),
        })
    }

    pub(super) fn current(mut self, wb: &Workbench) -> Option<Self> {
        self.index = wb.repl_row_index(self.index, self.id)?;
        let element = &wb.debug.repl[self.index];
        if wb.shown_repl_session().as_deref() != Some(wb.repl_owner(repl_element_session(element))) {
            return None;
        }
        if let Some(node) = self.node {
            wb.debug_console.trees.entries.get(&self.id)?.nodes.get(node)?;
        }
        Some(self)
    }

    pub(super) fn key(self) -> Key {
        Key { id: self.id, node: self.node.unwrap_or_default() }
    }

    pub(super) fn command(self, wb: &Workbench) -> bool {
        !self.result && matches!(wb.debug.repl[self.index], ReplElement::Evaluation { .. })
    }

    fn path(self, wb: &Workbench) -> Option<&str> {
        if self.command(wb) {
            return None;
        }
        if let Some(tree) = wb.debug_console.trees.entries.get(&self.id) {
            return tree.nodes.get(self.key().node)?.value.evaluate_name.as_deref().filter(|name| !name.trim().is_empty());
        }
        if let ReplElement::Evaluation { input, result: Some(value), .. } = &wb.debug.repl[self.index] && !value.error {
            return super::tree::expression_path(input);
        }
        None
    }

    fn copy_value(self, wb: &Workbench) -> Option<String> {
        if let Some(number) = self.node {
            let tree = wb.debug_console.trees.entries.get(&self.id)?;
            if number == 0 && !tree.resolved_lazy_root {
                return wb.repl_row_text(self.index, self.result).map(|(text, _)| strip_ansi(&text));
            }
            let node = tree.nodes.get(number)?;
            if let Some(span) = &node.raw {
                let (text, _) = wb.repl_row_text(self.index, self.result)?;
                return strip_ansi(&text).get(span.clone()).map(str::to_owned);
            }
            return Some(strip_ansi(&node.value.value));
        }
        wb.repl_row_text(self.index, self.result).map(|(text, _)| strip_ansi(&text))
    }

    pub(super) fn multiline(self, wb: &Workbench) -> bool {
        let value = match &wb.debug.repl[self.index] {
            ReplElement::Output { value, .. } => value,
            ReplElement::Evaluation { result: Some(value), .. } if self.result => &value.value,
            ReplElement::Variable { variable, .. } => &variable.value,
            _ => return false,
        };
        value.trim_end_matches(['\n', '\r']).contains('\n')
    }
}

impl Workbench {
    pub(in crate::workbench) fn index_lldb_tree(&mut self, index: usize) {
        let element = &self.debug.repl[index];
        let session = repl_element_session(element);
        if self.debug.session(session).is_some_and(lldb_adapter) && let Some(tree) = Tree::new(element) {
            self.debug_console.trees.entries.insert(element.id(), tree);
        }
    }

    pub(in crate::workbench) fn prune_lldb_trees(&mut self) {
        let trees = &mut self.debug_console.trees;
        if trees.entries.is_empty() && trees.folded.is_empty() {
            return;
        }
        let kept: std::collections::HashSet<_> = self.debug.repl.iter().map(ReplElement::id).collect();
        trees.entries.retain(|id, _| kept.contains(id));
        trees.folded.retain(|id| kept.contains(id));
        trees.focus = trees.focus.filter(|row| kept.contains(&row.id));
    }

    pub(in crate::workbench::debug_console) fn collapse_lldb_trees(&mut self) {
        let Some(shown) = self.shown_repl_session() else { return };
        if self.shown_lldb_session(&shown).is_none() {
            return;
        }
        let ids: Vec<_> = self.debug.repl.iter().filter(|element| self.repl_owner(repl_element_session(element)) == shown).map(ReplElement::id).collect();
        let trees = &mut self.debug_console.trees;
        for id in ids {
            if let Some(tree) = trees.entries.get_mut(&id) {
                tree.raw = false;
                for node in &mut tree.nodes {
                    node.open = false;
                }
            }
        }
        trees.focus = None;
        self.reset_repl_selection();
    }

    fn lldb_repl(&self, session: &str) -> bool {
        self.debug.sessions.iter().chain(&self.debug.inactive_sessions).any(|s| s.id == session && self.lldb_session(s))
    }

    fn lldb_handle_live(&self, session: &str, id: u64) -> bool {
        self.workspace_trust.is_trusted() && self.debug.session(session).is_some_and(|s| {
            !s.terminated && !s.exited && s.initialized && s.repl_references_from <= id && lldb_adapter(s)
        })
    }

    pub(super) fn expand_lldb(&mut self, row: Row, load_more: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(row) = row.current(self) else { return };
        if self.debug_console.find.open {
            return;
        }
        let session = repl_element_session(&self.debug.repl[row.index]).to_owned();
        let live = self.lldb_handle_live(&session, row.id);
        let key = row.key();
        let trees = &mut self.debug_console.trees;
        let Some(tree) = trees.entries.get_mut(&row.id).filter(|tree| !tree.raw) else { return };
        let Some(node) = tree.nodes.get_mut(key.node) else { return };
        trees.focus = Some(key);
        node.open = node.branch() && (load_more || !node.open);
        trees.preserve_scroll.set(true);
        let start = node.children.len();
        if node.open && !load_more && start > 0 {
            trees.reveal.set(Some(start.min(3)));
        }
        let request = (node.open && (load_more || node.state == Children::Fetch)).then(|| tree.request(key.node, live)).flatten();
        self.reset_repl_selection();
        window.focus(&self.debug_console.focus, cx);
        cx.notify();
        let Some(args) = request else { return };
        let scroll = self.scrollable_handle("repl-tree");
        let offset = scroll.offset();
        let reply = self.dap_request(&session, "variables", args);
        cx.spawn_in(window, async move |this, cx| {
            let response = match reply.await {
                Ok(Ok(body)) => Ok(body),
                Ok(Err(error)) => Err(error["message"].as_str().unwrap_or("Unable to load variables").to_owned()),
                Err(_) => Err("LLDB disconnected".to_owned()),
            };
            let _ = this.update_in(cx, |wb, window, cx| {
                let live = wb.lldb_handle_live(&session, key.id);
                let shown = wb.shown_repl_session().as_deref() == Some(wb.repl_owner(&session));
                let console = &mut wb.debug_console;
                let trees = &mut console.trees;
                let Some(tree) = trees.entries.get_mut(&key.id) else { return };
                tree.accept(key.node, response, live);
                if !shown || tree.raw || console.find.open {
                    return;
                }
                // Expanding at the tail is not a request to jump to the last child.
                trees.preserve_scroll.set(true);
                if let Some(node) = tree.nodes.get(key.node).filter(|node| node.open)
                    && let Some(&first) = node.children.get(start)
                    && trees.focus == Some(key) && console.focus.is_focused(window) && scroll.offset() == offset
                {
                    if start > 0 {
                        trees.focus = Some(Key { id: key.id, node: first });
                    }
                    trees.reveal.set(Some(3));
                }
                wb.reset_repl_selection();
                cx.notify();
            });
        }).detach();
    }

    pub(in crate::workbench::debug_console) fn repl_row_menu(&mut self, row: Row, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.repl_actions_menu(row, Bounds::new(event.position, Default::default()), window, cx);
    }

    pub(super) fn repl_actions_menu(&mut self, row: Row, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(row) = row.current(self) else { return };
        let context = self.key_context(window);
        let mut actions = menu_actions(&self.menus, MenuId::DebugConsoleContext, &context);
        let session = repl_element_session(&self.debug.repl[row.index]);
        if self.lldb_repl(session) {
            let mut tools = Vec::new();
            let mut item = |command: &str, label: &str| tools.push(MenuAction::Command {
                id: command.into(), title: label.into(), enabled: true, checked: false, alt: None,
            });
            let command = row.command(self);
            let path = row.path(self).is_some();
            let writable = self.repl_writable() && self.debug.focus.session.as_deref() == Some(session);
            if !command {
                item(COPY_VALUE, "Copy Value");
            }
            if path {
                item(PATH, "Copy Expression Path");
            }
            if writable {
                item(INSERT, if command { "Use Command Again" } else if path { "Insert Expression in Console" } else { "Insert Value in Console" });
                if path {
                    item(WATCH, "Add to Watch");
                }
            }
            if !command && !self.debug_console.find.open {
                if let Some(tree) = self.debug_console.trees.entries.get(&row.id).filter(|tree| tree.has_output) {
                    item(MODE, if tree.raw { "Show Tree" } else { "Show Raw Output" });
                } else if row.multiline(self) {
                    item(FOLD, if self.debug_console.trees.folded.contains(&row.id) { "Expand Output" } else { "Collapse Output" });
                }
            }
            if !tools.is_empty() {
                tools.push(MenuAction::Separator);
                tools.append(&mut actions);
                actions = tools;
            }
        }
        self.show_context_menu_actions(actions, &context, anchor, row.args(), window, cx);
    }

    pub(in crate::workbench::debug_console) fn register_lldb_actions(&mut self) {
        for command in [COPY_VALUE, PATH, WATCH, INSERT, MODE, FOLD] {
            self.commands.register(command, move |wb, args, window, cx| {
                if let Some(row) = Row::read(&args).and_then(|row| row.current(wb)) {
                    wb.lldb_action(command, row, window, cx);
                }
                Outcome::done()
            });
        }
    }

    pub(in crate::workbench::debug_console) fn copy_lldb_child(&self, args: &[Value], cx: &mut Context<Self>) -> bool {
        let Some(row) = Row::read(args).filter(|row| row.node.is_some()) else { return false };
        if let Some(text) = row.current(self).and_then(|row| row.copy_value(self)) {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        }
        true
    }

    pub(super) fn lldb_action(&mut self, command: &str, row: Row, window: &mut Window, cx: &mut Context<Self>) {
        let Some(row) = row.current(self) else { return };
        let session = repl_element_session(&self.debug.repl[row.index]);
        if !self.lldb_repl(session) {
            return;
        }
        match command {
            COPY_VALUE | PATH => {
                let text = if command == PATH { row.path(self).map(str::to_owned) } else { row.copy_value(self) };
                if let Some(text) = text {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                }
            }
            MODE | FOLD if !self.debug_console.find.open => {
                let multiline = row.multiline(self);
                let trees = &mut self.debug_console.trees;
                if command == MODE && let Some(tree) = trees.entries.get_mut(&row.id).filter(|tree| tree.has_output) {
                    tree.raw = !tree.raw;
                }
                if command == FOLD && multiline && !trees.folded.remove(&row.id) {
                    trees.folded.insert(row.id);
                }
                trees.focus = None;
                trees.preserve_scroll.set(true);
                self.reset_repl_selection();
                cx.notify();
            }
            INSERT | WATCH if self.repl_writable() && self.debug.focus.session.as_deref() == Some(session) => {
                let path = row.path(self).map(str::to_owned);
                if command == WATCH {
                    let Some(path) = path else { return };
                    self.debug.model.add_watch_expression(&path);
                    self.store_debug_model();
                    if self.xcode_can_split() {
                        self.debug_view.variables.console_only = false;
                        self.debug_view.variables.expressions = true;
                        self.scrollable_handle(super::super::super::debug_view::WATCH_VIEW).scroll_to_bottom();
                    } else {
                        self.show_debug_view(cx);
                    }
                    self.refresh_focus(window, cx);
                    cx.notify();
                    return;
                }
                let Some(text) = path.or_else(|| row.copy_value(self)) else { return };
                let replace = row.command(self);
                self.hide_repl_suggest();
                let console = &mut self.debug_console;
                console.input_view.reset();
                let range = replace.then(|| 0..console.input.len());
                console.input.insert(range, text.trim_end_matches(['\n', '\r']));
                window.focus(&console.input_focus, cx);
                self.blink_caret(InputId::DebugConsole, window, cx);
                cx.notify();
            }
            _ => {}
        }
    }

    fn lldb_tree_visible(&self, shown: &str, index: usize) -> bool {
        let element = &self.debug.repl[index];
        self.debug_console.trees.entries.get(&element.id()).is_some_and(|tree| !tree.raw)
            && self.repl_owner(repl_element_session(element)) == shown && self.repl_element_visible(element)
    }

    pub(super) fn focus_last_lldb_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shown) = self.shown_repl_session() else { return };
        if self.debug_console.find.open || self.shown_lldb_session(&shown).is_none() {
            return;
        }
        if let Some(index) = (0..self.debug.repl.len()).rev().find(|index| self.lldb_tree_visible(&shown, *index)) {
            self.focus_lldb_node(Key { id: self.debug.repl[index].id(), node: 0 }, window, cx);
        } else if self.debug_console.input_view.at_outer_rows(self.debug_console.input.selection.1).0 {
            self.walk_repl_history(true, cx);
        }
    }

    fn focus_lldb_node(&mut self, key: Key, window: &mut Window, cx: &mut Context<Self>) {
        self.debug_console.trees.focus = Some(key);
        self.debug_console.trees.reveal.set(Some(0));
        self.hide_repl_suggest();
        window.focus(&self.debug_console.focus, cx);
        cx.notify();
    }

    /// The copy command's key and menu item reach the workbench before the tree's own keys.
    pub(in crate::workbench) fn copy_focused_lldb_value(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let copy = gpui::Keystroke { key: "c".into(), modifiers: gpui::Modifiers::command(), ..Default::default() };
        self.lldb_tree_key(&copy, window, cx);
    }

    pub(in crate::workbench::debug_console) fn lldb_tree_key(&mut self, key: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let console = &self.debug_console;
        if console.find.open || console.trees.entries.is_empty() || !self.text_selection.is_collapsed() {
            return false;
        }
        if !console.focus.is_focused(window) {
            return false;
        }
        let copy = key.key == "c" && (key.modifiers == gpui::Modifiers::command() || key.modifiers == gpui::Modifiers::control());
        let more = key.key == "right" && key.modifiers == gpui::Modifiers::alt();
        if !copy && !more && (key.modifiers.modified() || !matches!(key.key.as_str(), "left" | "right" | "up" | "down" | "enter" | "space" | "home" | "end" | "escape")) {
            return false;
        }
        let Some(shown) = self.shown_repl_session() else { return false };
        let current = console.trees.focus;
        let row_at = |index: usize, node: usize| {
            let element = &self.debug.repl[index];
            Row { index, id: element.id(), node: Some(node), result: matches!(element, ReplElement::Evaluation { .. }) }
        };
        let available = |index: &usize| self.lldb_tree_visible(&shown, *index);
        let Some(key_id) = current else { return false };
        let Some(index) = self.repl_row_index(usize::MAX, key_id.id).filter(available) else { return false };
        let mut next = row_at(index, key_id.node);
        let tree = &console.trees.entries[&next.id];
        let Some(node) = tree.nodes.get(next.key().node) else { return false };
        if copy {
            self.lldb_action(COPY_VALUE, next, window, cx);
            return true;
        }
        if more || node.open && matches!(node.state, Children::Retry(_)) && key.key == "right" {
            self.expand_lldb(next, true, window, cx);
            return true;
        }
        match key.key.as_str() {
            "escape" => {
                self.debug_console.trees.focus = None;
                window.focus(&self.debug_console.input_focus, cx);
                cx.notify();
                return true;
            }
            "enter" if !node.branch() => {
                self.lldb_action(INSERT, next, window, cx);
                return true;
            }
            "left" if !node.open => next.node = Some(node.parent.unwrap_or(next.key().node)),
            "right" if node.open => next.node = Some(node.children.first().copied().unwrap_or(next.key().node)),
            "left" | "right" | "space" | "enter" => {
                self.expand_lldb(next, false, window, cx);
                return true;
            }
            "up" | "down" | "home" | "end" => {
                let visible = tree.visible();
                let Some(index) = visible.iter().position(|row| row.0 == next.key().node) else { return false };
                match key.key.as_str() {
                    "up" if index == 0 => {
                        if let Some(previous) = (0..next.index).rev().find(available) {
                            let previous_tree = &console.trees.entries[&self.debug.repl[previous].id()];
                            next = row_at(previous, previous_tree.visible().last().unwrap().0);
                        }
                    }
                    "down" if index + 1 == visible.len() => {
                        if let Some(after) = (next.index + 1..self.debug.repl.len()).find(available) {
                            next = row_at(after, 0);
                        }
                    }
                    "up" => next.node = Some(visible[index - 1].0),
                    "down" => next.node = Some(visible[index + 1].0),
                    "home" => next.node = Some(0),
                    _ => next.node = Some(visible.last().unwrap().0),
                }
            }
            _ => return false,
        }
        self.focus_lldb_node(next.key(), window, cx);
        true
    }
}
