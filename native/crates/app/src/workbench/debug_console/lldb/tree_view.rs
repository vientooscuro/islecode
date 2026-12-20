//! REPL rows share the console selection and the adapter's original Copy All text.
//! Find temporarily displays the raw reply, including text hidden by collapsed nodes.

use gpui::{Bounds, ClickEvent, Context, Div, FontWeight, HighlightStyle, MouseButton, MouseDownEvent, Role, SharedString, StyledText, div, prelude::*, px};
use super::inspector::{COPY_VALUE, FOLD, INSERT, MODE, Row};
use super::tree::{Children, Node, Tree};
use super::{HoverContent, HoverOptions, REPL_TEXTS, View, Workbench, syntax};
use crate::debug::session::ReplElement;
use crate::workbench::debug_variables::variable_symbol;

const GROUP: &str = "lldb-console-entry";

impl Workbench {
    pub(in crate::workbench::debug_console) fn lldb_row(&self, index: usize, result: bool) -> Row {
        Row { index, result, id: self.debug.repl[index].id(), node: None }
    }

    pub(in crate::workbench::debug_console) fn lldb_row_tools(&self, row: Row, body: Div, visible: bool, cx: &mut Context<Self>) -> Div {
        let command = row.command(self);
        let tree = self.debug_console.trees.entries.get(&row.id);
        let action = if command {
            Some((INSERT, "arrow-down", "Use Command Again"))
        } else if row.key().node == 0 && !self.debug_console.find.open {
            match tree {
                Some(tree) if tree.raw => Some((MODE, "list-tree", "Show Tree")),
                Some(tree) if tree.has_output => Some((MODE, "code", "Show Raw Output")),
                None if row.multiline(self) => Some((FOLD, "fold", "Collapse or Expand Output")),
                _ => None,
            }
        } else {
            None
        };
        let action = action.filter(|(id, _, _)| *id != INSERT || self.repl_writable());
        if !visible {
            // Keep the same wrap width when a measured row enters or leaves the viewport.
            let buttons = if action.is_some() { 3. } else { 2. };
            return body.child(div().flex_none().w(px(buttons * 19.)).h(px(19.)));
        }
        let mut tools = div().flex().items_center().flex_none().invisible().group_hover(GROUP, |tools| tools.visible());
        let ink = self.foreground_or("descriptionForeground");
        let hover = self.color("toolbar.hoverBackground");
        for (action, icon, label) in action.into_iter().chain([(COPY_VALUE, "copy", "Copy"), ("more", "ellipsis", "More Actions")]) {
            let button = div().id(action).cursor_pointer().flex_none().rounded(px(4.)).hover(|button| button.bg(hover))
                .role(Role::Button).aria_label(label)
                .child(self.icon(icon, 19., 13., ink))
                .child(self.hover_target(SharedString::from(format!("lldb-{}-{}-{action}", row.id, row.key().node)), HoverContent::Text(label.into()), HoverOptions::mouse()))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    if action == "more" {
                        wb.repl_actions_menu(row, Bounds::new(event.position(), Default::default()), window, cx);
                    } else {
                        wb.lldb_action(action, row, window, cx);
                    }
                }));
            tools = tools.child(button);
        }
        let id = if command { "lldb-command" } else { "lldb-value" };
        div().min_w_0().child(body.id((id, row.id)).group(GROUP).rounded(px(5.))
            .hover(|style| style.bg(self.color("list.hoverBackground")))
            .child(tools))
    }

    pub(in crate::workbench::debug_console) fn lldb_folded(&self, index: usize) -> bool {
        !self.debug_console.find.open && self.debug_console.trees.folded.contains(&self.debug.repl[index].id())
    }

    pub(in crate::workbench::debug_console) fn lldb_object(&self, view: &View, index: usize, cx: &mut Context<Self>) -> Option<Div> {
        let id = self.debug.repl[index].id();
        let tree = self.debug_console.trees.entries.get(&id)?;
        if tree.raw || self.debug_console.find.open {
            return None;
        }
        let result = matches!(self.debug.repl[index], ReplElement::Evaluation { .. });
        let mut rows = Vec::new();
        self.lldb_branch(view, tree, Row { index, id, result, node: Some(0) }, 0, &mut rows, cx);
        Some(div().min_w_0().child(div().id(("lldb-object", id)).role(Role::Tree).aria_label("LLDB Result")
            .flex().flex_col().min_w_0().children(rows)))
    }

    fn lldb_branch(&self, view: &View, tree: &Tree, row: Row, depth: usize, rows: &mut Vec<Div>, cx: &mut Context<Self>) {
        let key = row.key();
        let node = &tree.nodes[key.node];
        let (label, text, color, icon) = self.lldb_node_label(view, node);
        let focused = self.debug_console.trees.focus == Some(key);
        let selection = self.selectable_text(REPL_TEXTS, label.layout(), text, "\n");
        let arrow = if node.open { "chevron-down" } else { "chevron-right" };
        let expander = div().id("disclosure").debug_selector(move || format!("lldb-toggle-{}-{}", row.index, key.node))
            .flex_none().pt(px(1.)).child(self.icon(if node.branch() { arrow } else { "blank" }, 16., 14., view.panel.comment));
        let line = div().flex().min_w_0().items_start().pl(px((depth.min(12) * 15) as f32)).min_h(px(20.)).gap(px(4.))
            .child(expander)
            .child(div().pt(px(2.)).flex_none().child(self.icon(icon, 15., 13., color)))
            .child(div().relative().flex_1().min_w_0().whitespace_normal().child(selection).child(label))
            .when(node.branch(), |line| line.cursor_pointer())
            .on_mouse_down(MouseButton::Right, cx.listener(move |wb, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                wb.repl_row_menu(row, event, window, cx);
            }));
        let branch = node.branch();
        let body = self.lldb_row_tools(row, line, true, cx);
        let item = div().id(("lldb-node", key.node)).debug_selector(move || format!("lldb-node-{}-{}", row.index, key.node))
            .role(Role::TreeItem).aria_level(depth + 1).aria_selected(focused)
            .when(branch, |line| line.aria_expanded(node.open))
            .min_w_0().rounded(px(5.)).child(body)
            .when(focused, |line| line.aria_active_descendant().bg(self.color("list.inactiveSelectionBackground")))
            .on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                if event.click_count() == 1 && wb.text_selection.is_collapsed() {
                    cx.stop_propagation();
                    wb.expand_lldb(row, false, window, cx);
                }
            }));
        let mut frame = div().relative().min_w_0().child(item);
        if focused && let Some(below) = self.debug_console.trees.reveal.take() {
            let handle = self.scrollable_handle("repl-tree");
            frame = frame.child(gpui::canvas(move |bounds, window, _| {
                let viewport = handle.bounds();
                let margin = px(20. * below as f32).min((viewport.size.height - bounds.size.height).max(px(0.)));
                let delta = (viewport.top() - bounds.top()).max(px(0.)) - (bounds.bottom() + margin - viewport.bottom()).max(px(0.));
                if delta != px(0.) {
                    window.on_next_frame(move |window, _| {
                        let mut offset = handle.offset();
                        offset.y += delta;
                        handle.set_offset(offset);
                        window.refresh();
                    });
                }
            }, |_, _, _, _| {}).absolute().inset_0());
        }
        rows.push(frame);
        if !node.open {
            return;
        }
        for &child in &node.children {
            self.lldb_branch(view, tree, Row { node: Some(child), ..row }, depth + 1, rows, cx);
        }
        let (caption, retry) = match &node.state {
            Children::Ready | Children::Fetch => return,
            Children::Loading => ("Loading…".to_owned(), false),
            Children::More => ("Load More".to_owned(), true),
            Children::Limit => ("Expansion limit reached".to_owned(), false),
            Children::Expired => ("Value unavailable after resuming".to_owned(), false),
            Children::Retry(error) => (format!("Retry · {error}"), true),
        };
        let status = div().id(("lldb-status", key.node)).debug_selector(move || format!("lldb-status-{}-{}", row.index, key.node))
            .ml(px((depth.min(12) * 15 + 38) as f32)).text_color(view.panel.comment)
            .when(retry, |line| line.cursor_pointer().role(Role::Button).text_color(view.panel.variable)
                .hover(|line| line.underline())
                .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    wb.expand_lldb(row, true, window, cx);
                })))
            .child(caption);
        rows.push(div().min_w_0().child(status));
    }

    fn lldb_node_label(&self, view: &View, node: &Node) -> (StyledText, SharedString, gpui::Rgba, &'static str) {
        let value = &node.value;
        let name = &value.name;
        let mut text = name.clone();
        let mut runs = Vec::new();
        let ink = |color: gpui::Rgba| HighlightStyle { color: Some(color.into()), ..Default::default() };
        if !name.is_empty() {
            runs.push((0..name.len(), HighlightStyle { font_weight: Some(FontWeight::SEMIBOLD), ..ink(view.panel.variable) }));
        }
        if let Some(ty) = value.type_name.as_deref().filter(|ty| !ty.is_empty() && !name.is_empty() && *ty != value.value) {
            let start = text.len();
            text.push_str(": ");
            text.push_str(ty);
            runs.push((start..text.len(), ink(view.panel.ty)));
        }
        let raw = super::super::strip_ansi(&value.value);
        if !text.is_empty() && !raw.is_empty() {
            text.push_str(" = ");
        }
        let start = text.len();
        text.push_str(&raw);
        for (range, kind) in syntax::tokens(&raw, syntax::Source::Result) {
            runs.push((range.start + start..range.end + start, ink(view.panel.color(kind))));
        }
        let icon = if node.branch() && value.type_name.is_none() {
            if value.value.contains(" elements") || value.value.contains(" values") { "symbol-array" } else { "symbol-object" }
        } else {
            variable_symbol(value)
        };
        let color = match icon {
            "symbol-array" | "symbol-object" | "symbol-struct" => view.panel.function,
            "symbol-string" => view.panel.string,
            "symbol-number" => view.panel.number,
            "symbol-boolean" => view.panel.keyword,
            _ => view.panel.variable,
        };
        let text = SharedString::from(text);
        (StyledText::new(text.clone()).with_highlights(runs), text, color, icon)
    }
}
