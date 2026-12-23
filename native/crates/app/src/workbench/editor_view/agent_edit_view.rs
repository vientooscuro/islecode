//! Edit with Agent in the editor (workbench/agent_edit.rs): the field in its zone above the lines, and the new lines of
//! a change in a zone below the old ones. Both are drawn over the text, as a zone's own body goes with its first row.

use gpui::{AnyElement, Context, Div, KeyDownEvent, Role, Rgba, Stateful, Window, div, prelude::*, px};

use super::{EditorMetrics, Workbench};
use crate::diff_editor::ZoneSide;
use crate::editor::OpenEditor;
use crate::workbench::agent_edit::{ACCEPT, AgentEdit, BAR, LABEL, Phase, Proposal, REJECT, REMARK_LINE};
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::input_box_view::{InputId, InputLook};

/// The space between the field and the ends of its zone, and the height of its first row.
const GAP: f32 = 4.;
const ROW: f32 = 30.;

/// The rows from `first` to `last` of a block at `top` that a viewport of `height` shows.
fn rows_in_view(top: f32, count: usize, line_height: f32, height: f32) -> std::ops::Range<usize> {
    let first = (-top / line_height).floor().max(0.) as usize;
    let last = ((height - top) / line_height).ceil().max(0.) as usize;
    first.min(count)..last.min(count)
}

impl Workbench {
    pub(super) fn agent_edit_widgets(&self, editor: &OpenEditor, metrics: EditorMetrics, window: &Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(edit) = self.agent_edits.edit.as_ref().filter(|edit| edit.editor == editor.model_id) else { return Vec::new() };
        let viewport = self.editors.viewport;
        let mut widgets = Vec::new();
        for block in edit.proposal().into_iter().flat_map(|proposal| &proposal.blocks) {
            let Some(top) = editor.view_zone_top(block.zone, viewport).map(|top| top - editor.scroll.top) else { continue };
            let rows = rows_in_view(top, block.rows.len(), metrics.line_height, viewport.height);
            if rows.is_empty() {
                continue;
            }
            let shown = &block.rows[rows.clone()];
            let lines = shown.iter().enumerate().map(|(index, row)| {
                let marks = row.marks.iter().map(|&(left, width)| self.char_background(ZoneSide::Modified, left * metrics.char_width, width * metrics.char_width));
                let text = div().absolute().top_0().h_full().left(px(-editor.scroll.left)).whitespace_nowrap().children(marks).child(div().relative().child(row.text.clone()));
                let sign_left = metrics.glyph_margin_width() + metrics.line_numbers_width;
                div()
                    .absolute()
                    .top(px(index as f32 * metrics.line_height))
                    .left_0()
                    .right_0()
                    .h(px(metrics.line_height))
                    .children(self.margin_background(ZoneSide::Modified, metrics.content_left()))
                    .child(div().absolute().top_0().left(px(sign_left)).child(self.diff_sign(ZoneSide::Modified, metrics)))
                    .child(div().absolute().top_0().bottom_0().left(px(metrics.content_left())).right_0().overflow_hidden().children(self.line_background(ZoneSide::Modified)).child(text))
            });
            let mut element = div()
                .id(("agent-edit-lines", block.zone))
                .debug_selector(|| "agent-edit-lines".into())
                .role(Role::Group)
                .aria_label("New lines")
                .absolute()
                .left_0()
                .top(px(top + rows.start as f32 * metrics.line_height))
                .w(px(metrics.content_left() + viewport.width - viewport.vertical_scrollbar_width))
                .h(px(rows.len() as f32 * metrics.line_height))
                .overflow_hidden()
                .cursor_default()
                .block_mouse_except_scroll()
                .on_any_mouse_down(|_, _, cx| cx.stop_propagation())
                .bg(self.color("editor.background"))
                .text_color(self.color("editor.foreground"))
                .font_weight(metrics.font_weight)
                .children(lines);
            if window.is_a11y_active() {
                element = element.aria_description(shown.iter().map(|row| row.text.as_ref()).collect::<Vec<_>>().join("\n"));
            }
            widgets.push(element.into_any_element());
        }
        // After the lines: the field stays readable where both are at the edge of the view.
        widgets.extend(self.agent_edit_field(edit, editor, metrics, window, cx));
        widgets
    }

    fn agent_edit_field(&self, edit: &AgentEdit, editor: &OpenEditor, metrics: EditorMetrics, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let viewport = self.editors.viewport;
        let height = editor.view_zone(edit.zone)?.height;
        let top = editor.view_zone_top(edit.zone, viewport)? - editor.scroll.top;
        let focused = self.agent_edits.focus.is_focused(window);
        let agent = self.quick_agent_name();
        let placeholder = match edit.phase {
            Phase::Ready(_) => format!("Say what {agent} should do instead"),
            _ => format!("Say what {agent} should do with these lines"),
        };
        let muted = self.foreground_or("descriptionForeground");
        let input = self.input_text(InputId::AgentEdit, InputLook { password: false, placeholder: Some(placeholder), focused }, cx);
        let row = div()
            .h(px(ROW))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(6.))
            .pl(px(8.))
            .pr(px(4.))
            .child(self.icon("sparkle", 16., 14., muted))
            .child(div().id("agent-edit-input").debug_selector(|| "agent-edit-input".into()).role(Role::TextInput).aria_label(LABEL).aria_value(edit.input.value.clone()).flex_1().min_w_0().h(px(22.)).flex().child(input))
            .child(self.agent_edit_state(edit, agent, muted))
            .child(self.agent_edit_buttons(edit, cx));
        let remark = match &edit.phase {
            Phase::Remark(remark) => Some(
                div()
                    .id("agent-edit-remark")
                    .debug_selector(|| "agent-edit-remark".into())
                    .role(Role::Status)
                    .aria_label(remark.clone())
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(8.))
                    .line_height(px(REMARK_LINE))
                    .text_color(self.foreground_or("editorWidget.foreground"))
                    .child(remark.clone()),
            ),
            _ => None,
        };
        let border = ["contrastBorder", "widget.border", "editorWidget.border"].into_iter().find_map(|key| self.theme.color(key)).unwrap_or_else(|| self.color("editorWidget.border"));
        let border: Rgba = if focused { self.color("focusBorder") } else { border };
        let field = div()
            .id("agent-edit")
            .debug_selector(|| "agent-edit".into())
            .role(Role::Group)
            .aria_label(LABEL)
            .absolute()
            .left(px(metrics.content_left()))
            .top(px(top + GAP))
            .w(px((viewport.width - viewport.vertical_scrollbar_width - 2. * GAP).max(0.)))
            .h(px(height - 2. * GAP))
            .overflow_hidden()
            .flex()
            .flex_col()
            .border_1()
            .border_color(border)
            .rounded(px(self.ui_radius(6.)))
            .bg(self.color("editorWidget.background"))
            .text_color(self.foreground_or("editorWidget.foreground"))
            .font_family(".SystemUIFont")
            .text_size(px(13.))
            .line_height(px(18.))
            .cursor_default()
            .block_mouse_except_scroll()
            .on_any_mouse_down(|_, _, cx| cx.stop_propagation())
            // The text area around the field types a line break for an Enter that reaches it.
            .on_key_down(cx.listener(|_, event: &KeyDownEvent, _, cx| {
                if event.keystroke.key == "enter" {
                    cx.stop_propagation();
                }
            }))
            .child(row)
            .children(remark);
        Some(field.into_any_element())
    }

    /// Who works, or how large the change is.
    fn agent_edit_state(&self, edit: &AgentEdit, agent: &str, muted: Rgba) -> Div {
        let state = div().flex_none().flex().gap(px(6.)).text_size(px(11.)).text_color(muted);
        match &edit.phase {
            Phase::Asking | Phase::Remark(_) => state.child(agent.to_owned()),
            Phase::Running { .. } => state.child(format!("{agent} is working")),
            Phase::Ready(proposal) => {
                let (added, removed) = Proposal::counts(proposal);
                state
                    .child(div().text_color(self.foreground_or("gitDecoration.addedResourceForeground")).child(format!("+{added}")))
                    .child(div().text_color(self.foreground_or("gitDecoration.deletedResourceForeground")).child(format!("\u{2212}{removed}")))
            }
        }
    }

    fn agent_edit_buttons(&self, edit: &AgentEdit, cx: &mut Context<Self>) -> Div {
        let empty = edit.input.value.trim().is_empty();
        let bar = self.action_bar(BAR, false, div().flex_none().flex().items_center(), cx);
        let button = |key: &'static str, label: &'static str, command: Option<&str>, enabled: bool, primary: bool, run: fn(&mut Self, &mut Window, &mut Context<Self>), cx: &mut Context<Self>| -> Stateful<Div> {
            let keys = command.and_then(|command| self.keybindings.resolver.lookup_primary_keybinding(command, &self.context_keys)).map(|item| crate::keybindings::label(&item.keybinding));
            let hover = keys.map_or_else(|| label.to_owned(), |keys| format!("{label} ({keys})"));
            let button = self.comment_form_button(key.to_owned(), label.to_owned(), enabled, primary, run, cx).role(Role::Button).aria_label(label);
            self.action_bar_item(BAR, key, button.child(self.hover_target(key, HoverContent::Text(hover), HoverOptions::element())), cx)
        };
        let close = |cx: &mut Context<Self>| button("agent-edit-close", "Cancel", Some(REJECT), true, false, |workbench, window, cx| workbench.reject_agent_edit(window, cx), cx);
        match &edit.phase {
            Phase::Asking => bar.child(button("agent-edit-send", "Send", None, !empty, true, |workbench, _, cx| workbench.send_agent_edit(cx), cx)).child(close(cx)),
            Phase::Remark(_) => bar.child(button("agent-edit-send", "Retry", None, !empty, true, |workbench, _, cx| workbench.send_agent_edit(cx), cx)).child(close(cx)),
            Phase::Running { .. } => bar.child(button("agent-edit-stop", "Stop", None, true, true, |workbench, _, cx| workbench.stop_agent_edit(cx), cx)).child(close(cx)),
            Phase::Ready(_) => bar
                .child(button("agent-edit-accept", "Accept", Some(ACCEPT), true, true, |workbench, window, cx| workbench.accept_agent_edit(window, cx), cx))
                .child(button("agent-edit-reject", "Reject", Some(REJECT), true, false, |workbench, window, cx| workbench.reject_agent_edit(window, cx), cx)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::rows_in_view;

    #[test]
    fn only_the_rows_in_view_are_drawn() {
        assert_eq!(rows_in_view(40., 3, 20., 400.), 0..3);
        assert_eq!(rows_in_view(-1010., 500, 20., 400.), 50..71);
        assert_eq!(rows_in_view(390., 500, 20., 400.), 0..1);
        assert!(rows_in_view(500., 500, 20., 400.).is_empty());
        assert!(rows_in_view(-20_000., 500, 20., 400.).is_empty());
    }
}
