//! The Islands LLDB console. Keep the adapter's REPL model, commands, history, completion,
//! text selection and find widget. Only typed input and explicit presets can enter the draft.

use std::{cell::RefCell, collections::HashMap, ops::Range, rc::Rc};

use gpui::{ClickEvent, Context, Div, FontWeight, HighlightStyle, MouseButton, Rgba, SharedString, StyledText, Window, div, prelude::*, px};

use super::super::hover::{HoverContent, HoverOptions};
use super::super::input_box_view::{InputColors, InputId, InputLook};
use super::{REPL_TEXTS, Workbench};
use crate::debug::session::{Session, State, Variable};
use crate::quick_input::{Entry, Item};
use syntax::{Kind, Source};

mod inspector;
mod snapshot;
mod syntax;
mod tree;
mod tree_view;

pub(super) use inspector::Row;
pub(super) use tree::Trees;

pub(in crate::workbench) const TOOLBAR: &str = "lldb-toolbar";
pub(super) const INSERTIONS: &[(&str, &str)] = &[
    ("po ", "Print Object Description"),
    ("p ", "Print Expression"),
    ("frame variable", "Show Local Variables"),
    ("frame variable -R", "Show Raw Local Variables"),
    ("bt", "Show Backtrace"),
    ("thread backtrace all", "Show All Backtraces"),
    ("thread list", "List Threads"),
    ("breakpoint list", "List Breakpoints"),
    ("register read", "Read Registers"),
    ("disassemble -f", "Disassemble Current Frame"),
    ("image list", "List Loaded Images"),
    ("help ", "Show Command Help"),
];

#[derive(Clone, Copy, PartialEq)]
struct Palette {
    command: Rgba,
    option: Rgba,
    keyword: Rgba,
    variable: Rgba,
    ty: Rgba,
    function: Rgba,
    string: Rgba,
    number: Rgba,
    address: Rgba,
    comment: Rgba,
    error: Rgba,
    warning: Rgba,
}

impl Palette {
    fn new(wb: &Workbench, background: &str) -> Self {
        let bg = wb.color(background);
        let readable = |key| {
            let fg = wb.foreground_or(key);
            crate::terminal::colors::ensure_contrast_ratio(bg, fg, 4.5).unwrap_or(fg)
        };
        Self {
            command: readable("testing.iconPassed"),
            option: readable("symbolIcon.classForeground"),
            keyword: readable("debugTokenExpression.name"),
            variable: readable("symbolIcon.variableForeground"),
            ty: readable("debugTokenExpression.type"),
            function: readable("symbolIcon.functionForeground"),
            string: readable("debugTokenExpression.string"),
            number: readable("debugTokenExpression.number"),
            address: readable("debugTokenExpression.boolean"),
            comment: readable("descriptionForeground"),
            error: readable("debugTokenExpression.error"),
            warning: readable("debugConsole.warningForeground"),
        }
    }

    fn color(&self, kind: Kind) -> Rgba {
        match kind {
            Kind::Command => self.command,
            Kind::Option => self.option,
            Kind::Keyword => self.keyword,
            Kind::Variable => self.variable,
            Kind::Type => self.ty,
            Kind::Function => self.function,
            Kind::String => self.string,
            Kind::Number => self.number,
            Kind::Address => self.address,
            Kind::Comment => self.comment,
            Kind::Error => self.error,
            Kind::Warning => self.warning,
        }
    }
}

#[derive(Default)]
pub(super) struct Cache {
    colors: Option<(Palette, Palette)>,
    lines: HashMap<(u64, Source), (SharedString, InputColors)>,
}

pub(super) struct View<'a> {
    session: &'a Session,
    editable: bool,
    panel: Palette,
    input: Palette,
    pub(super) visible: Range<usize>,
    pub(super) tail: usize,
    cache: &'a RefCell<Cache>,
}

impl View<'_> {
    fn colors(&self, id: u64, source: Source, text: &str) -> InputColors {
        let mut cache = self.cache.borrow_mut();
        let text = &text[..text.floor_char_boundary(syntax::MAX_BYTES)];
        if let Some((previous, colors)) = cache.lines.get(&(id, source))
            && previous.as_ref() == text
        {
            return colors.clone();
        }
        let palette = if id == 0 { self.input } else { self.panel };
        let colors: InputColors = Rc::new(syntax::tokens(text, source).into_iter().map(|(range, kind)| (range, palette.color(kind))).collect());
        cache.lines.insert((id, source), (text.to_owned().into(), colors.clone()));
        colors
    }
}

impl Workbench {
    pub(super) fn lldb_view(&self, shown: Option<&str>) -> Option<View<'_>> {
        let shown = shown?;
        let session = self.debug.focused_session().filter(|session| self.repl_owner(&session.id) == shown)
            .or_else(|| self.debug.sessions.iter().chain(&self.debug.inactive_sessions).find(|session| session.id == shown))?;
        if !self.lldb_session(session) {
            return None;
        }

        let handle = self.scrollable_handle("repl-tree");
        let following = handle.max_offset().y + handle.offset().y <= px(1.);
        if following && !self.debug_console.find.open && self.text_selection.is_collapsed() {
            handle.scroll_to_bottom();
        }
        // Keep a viewport of overscan. Off-screen rows retain their natural wrapping and selectable
        // text, but typing does not re-tokenize a long history, including after a large output burst.
        let overscan = (f32::from(handle.bounds().size.height) / 17.).ceil().max(48.) as usize;
        let visible = handle.top_item().saturating_sub(overscan)..handle.bottom_item().saturating_add(overscan);
        let tail = if following { self.debug.repl.len().saturating_sub(overscan) } else { usize::MAX };
        let panel = Palette::new(self, "panel.background");
        let input = Palette::new(self, "input.background");
        let cache = &self.debug_console.lldb;
        {
            let mut cache = cache.borrow_mut();
            if cache.colors != Some((panel, input)) {
                cache.colors = Some((panel, input));
                cache.lines.clear();
            }
            if cache.lines.len() > 10 * overscan {
                cache.lines.clear();
            }
        }
        let editable = self.repl_writable();
        Some(View { session, editable, panel, input, visible, tail, cache })
    }

    pub(super) fn lldb_header(&self, view: &View, cx: &mut Context<Self>) -> Div {
        let session = view.session;
        let state = if self.debug.session(&session.id).is_some() { session.state(self.debug.focus.thread) } else { State::Inactive };
        let (label, tint) = match state {
            State::Stopped => ("Paused", view.panel.option),
            State::Running => ("Running", view.panel.command),
            State::Initializing => ("Starting", view.panel.variable),
            State::Inactive => ("Ended", view.panel.comment),
        };
        let context = self.debug.focused_frame().filter(|_| state == State::Stopped && Some(&session.id) == self.debug.focus.session.as_ref())
            .map_or_else(|| session.name.clone(), |frame| match frame.path().and_then(|path| path.rsplit('/').next()).filter(|_| frame.line > 0) {
                Some(file) => format!("{file}:{}  ·  {}", frame.line, frame.name),
                None => frame.name.clone(),
            });

        let mut bar = div().flex().items_center().flex_none().gap(px(1.));
        let scroll = self.scrollable_handle("repl-tree");
        for (id, icon, title, enabled) in [
            ("lldb-commands", "list-selection", "Insert LLDB Command", view.editable),
            ("lldb-history", "history", "Search Command History", view.editable && !self.debug_console.history.elements().is_empty()),
            ("lldb-bottom", "arrow-circle-down", "Scroll to Bottom", scroll.max_offset().y + scroll.offset().y > px(1.)),
        ] {
            let caption = id == "lldb-commands" && scroll.bounds().size.width >= px(460.);
            let button = div().id(id).debug_selector(move || id.into()).relative().flex_none().h(px(24.)).min_w(px(24.)).rounded(px(6.))
                .flex().items_center().justify_center().child(self.icon(icon, 16., 16., self.foreground_or("icon.foreground")))
                .when(caption, |button| button.px(px(6.)).gap(px(4.)).text_size(px(11.)).child("Commands"))
                .child(self.hover_target(SharedString::from(format!("{id}-hover")), HoverContent::Text(title.into()), HoverOptions::mouse()));
            bar = if enabled {
                let action = button.cursor_pointer().hover(|style| style.bg(self.color("toolbar.hoverBackground")))
                    .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                        if id == "lldb-bottom" {
                            wb.scrollable_handle("repl-tree").scroll_to_bottom();
                            cx.notify();
                        } else {
                            wb.pick_lldb_command(id == "lldb-history", window, cx);
                        }
                    }));
                bar.child(self.action_bar_item(TOOLBAR, id, action, cx))
            } else {
                bar.child(button.opacity(0.4))
            };
        }

        div().flex_none().h(px(32.)).flex().items_center().gap(px(6.)).pl(px(10.)).pr(px(7.)).min_w_0().overflow_hidden()
            .border_b_1().border_color(self.color("editorWidget.border")).text_size(px(12.)).whitespace_nowrap()
            .child(self.icon("terminal", 16., 16., view.panel.variable))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("LLDB"))
            .child(div().flex().flex_none().items_center().gap(px(5.)).ml(px(4.)).text_size(px(11.))
                .child(div().size(px(6.)).rounded_full().bg(tint))
                .child(label))
            .child(div().flex_1().min_w_0().overflow_hidden().text_ellipsis().text_size(px(11.)).text_color(view.panel.comment).child(context))
            .child(self.action_bar(TOOLBAR, false, bar, cx))
    }

    // Only the existing Accept Input command sends the draft to the adapter. A quick pick may outlive
    // a session, a change of focus or the draft it was opened for.
    fn pick_lldb_command(&mut self, history: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.debug.focused_session().filter(|session| self.lldb_session(session)) else { return };
        if !self.repl_writable() {
            return;
        }
        let session = (session.id.clone(), session.handle);
        let draft = self.debug_console.input.value.clone();
        let choices: Vec<_> = if history {
            self.debug_console.history.elements().iter().rev().map(|input| (input.clone(), None)).collect()
        } else {
            INSERTIONS.iter().map(|(input, label)| (input.to_string(), Some(label.to_string()))).collect()
        };
        let entries = choices.iter().enumerate().map(|(index, (input, description))| Entry::Item(Item {
            handle: index as i64,
            label: crate::filters::escape_icons(&input.trim_end().replace(['\r', '\n'], " ")).into_owned(),
            description: description.clone(),
            ..Default::default()
        })).collect();
        self.hide_repl_suggest();
        let placeholder = if history { "Search Command History" } else { "Insert LLDB Command" };
        let reply = self.debug_pick(placeholder, entries, window, cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Some(answer)) = reply.await else { return };
            let Some((text, _)) = answer.parse::<usize>().ok().and_then(|index| choices.get(index)) else { return };
            let _ = this.update_in(cx, |wb, window, cx| {
                if !wb.repl_writable() || !wb.debug_console_visible()
                    || !wb.debug.focused_session().is_some_and(|current| current.id == session.0 && current.handle == session.1 && wb.lldb_session(current))
                    || wb.debug_console.input.value != draft
                {
                    return;
                }
                let console = &mut wb.debug_console;
                console.input_view.reset();
                console.input.insert(Some(0..console.input.len()), text);
                window.focus(&console.input_focus, cx);
                wb.blink_caret(InputId::DebugConsole, window, cx);
                cx.notify();
            });
        }).detach();
    }

    pub(super) fn lldb_input(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Div {
        const PROMPT_WIDTH: f32 = 60.;
        let focused = self.debug_console.input_focus.is_focused(window);
        let border = if focused && view.editable {
            self.color("focusBorder")
        } else {
            self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border"))
        };
        let field = div().relative().h(px(26.)).flex().items_center().rounded(px(7.)).border_1().border_color(border)
            .bg(self.color("input.background")).text_color(self.foreground_or("input.foreground")).pr(px(8.))
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| window.focus(&wb.debug_console.input_focus, cx)))
            .child(div().flex_none().w(px(PROMPT_WIDTH)).pl(px(9.)).font_weight(FontWeight::SEMIBOLD)
                .text_color(if view.editable { view.input.command } else { view.input.comment }).child("(lldb)"));
        let field = if view.editable {
            let colors = view.colors(0, Source::Input, &self.debug_console.input.value);
            let look = InputLook { password: false, placeholder: Some("Command or expression".into()), focused };
            field.child(div().flex_1().min_w_0().h(px(19.)).flex().child(self.colored_input_text(InputId::DebugConsole, look, Some(colors), cx)))
                .children(self.repl_suggest_widget(PROMPT_WIDTH, 28., window, cx))
        } else {
            field.child(div().min_w_0().whitespace_nowrap().overflow_hidden().text_ellipsis().text_color(view.input.comment).child("Read Only"))
        };
        div().flex_none().h(px(36.)).px(px(8.)).py(px(5.)).child(field)
    }

    fn lldb_label(
        &self,
        view: &View,
        index: usize,
        row: usize,
        source: Source,
        text: &SharedString,
        ansi: Vec<(Range<usize>, HighlightStyle)>,
    ) -> StyledText {
        let styles = if view.visible.contains(&row) || index >= view.tail {
            let colors = view.colors(self.debug.repl[index].id(), source, text);
            let syntax = colors.iter().filter_map(|(range, color)| {
                // Do not let a token override the foreground explicitly chosen by the debuggee.
                let first = ansi.partition_point(|(run, _)| run.end <= range.start);
                let colored = ansi[first..].iter().take_while(|(run, _)| run.start < range.end).any(|(_, style)| style.color.is_some());
                (!colored).then(|| (range.clone(), HighlightStyle { color: Some((*color).into()), ..Default::default() }))
            });
            if ansi.is_empty() { syntax.collect() } else { gpui::combine_highlights(syntax, ansi.iter().cloned()).collect() }
        } else {
            ansi
        };
        StyledText::new(text.clone()).with_highlights(self.repl_output_highlights(text, styles))
    }

    pub(super) fn lldb_output_label(&self, view: &View, index: usize, row: usize, text: &SharedString, ansi: Vec<(Range<usize>, HighlightStyle)>) -> StyledText {
        self.lldb_label(view, index, row, Source::Output, text, ansi)
    }

    pub(super) fn lldb_evaluation(&self, view: &View, index: usize, row: usize, input: &str, result: Option<&Variable>, cx: &mut Context<Self>) -> Div {
        let line = |source: Source, text: &str, error: bool, cx: &mut Context<Self>| {
            let is_result = source == Source::Result;
            let (mut text, ansi) = self.ansi_output(text);
            let folded = is_result && self.lldb_folded(index);
            if folded {
                text.truncate(text.find('\n').unwrap_or(text.len()));
                text.push_str(" …");
            }
            let text = SharedString::from(text);
            let ansi = if folded { Vec::new() } else { ansi };
            let styled = self.lldb_label(view, index, row, source, &text, ansi);
            let selection = self.selectable_text(REPL_TEXTS, styled.layout(), text, "\n");
            let (icon, color) = if error {
                ("error", view.panel.error)
            } else if is_result {
                ("arrow-small-right", view.panel.comment)
            } else {
                ("chevron-right", view.panel.command)
            };
            let line = self.repl_menu_row(index, is_result, cx).flex().items_start().min_w_0().min_h(px(19.)).gap(px(5.))
                .when(error, |line| line.text_color(view.panel.error))
                .child(div().pt(px(1.)).flex_none().child(self.icon(icon, 16., 16., color)))
                .child(div().relative().flex_1().min_w_0().whitespace_normal().child(selection).child(styled));
            if view.visible.contains(&row) || index >= view.tail {
                self.lldb_row_tools(self.lldb_row(index, is_result), line, cx)
            } else {
                line
            }
        };
        let mut group = div().flex().flex_col().min_w_0().py(px(3.)).gap(px(1.)).child(line(Source::Input, input, false, cx));
        if let Some(result) = result {
            // LLDB appends terminal line endings. Keep the untrimmed response for Copy.
            let text = result.value.trim_end_matches(['\r', '\n']);
            if let Some(object) = self.lldb_object(view, index, cx) {
                group = group.child(object);
            } else if !text.is_empty() {
                group = group.child(line(Source::Result, text, result.error, cx));
            } else if let Some(summary) = empty_result_summary(result) {
                // Metadata is a visual hint only. Never add a synthetic value to Copy or Find.
                let (icon, color) = if result.error { ("error", view.panel.error) } else { ("symbol-object", view.panel.comment) };
                group = group.child(div().flex().items_center().gap(px(5.)).text_color(color)
                    .child(self.icon(icon, 16., 16., color)).child(summary));
            }
        }
        group
    }
}

fn empty_result_summary(result: &Variable) -> Option<String> {
    if result.error {
        return Some("Evaluation failed".into());
    }
    if result.variables_reference <= 0 {
        return None;
    }
    let ty = result.type_name.as_deref().filter(|name| !name.trim().is_empty()).unwrap_or("Object");
    let count = match (result.indexed_variables, result.named_variables) {
        (Some(items), None) | (None, Some(items)) => items,
        (Some(items), Some(named)) => items.saturating_add(named),
        (None, None) => return Some(ty.into()),
    };
    let unit = if count == 1 { "item" } else { "items" };
    Some(format!("{ty} · {count} {unit}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_lldb_containers_keep_their_type_and_child_counts_without_fake_output() {
        let mut result = Variable::default();
        assert_eq!(empty_result_summary(&result), None);
        result.variables_reference = 42;
        assert_eq!(empty_result_summary(&result).as_deref(), Some("Object"));
        result.type_name = Some("[String]".into());
        result.indexed_variables = Some(3);
        assert_eq!(empty_result_summary(&result).as_deref(), Some("[String] · 3 items"));
        assert!(result.value.is_empty());
    }
}
