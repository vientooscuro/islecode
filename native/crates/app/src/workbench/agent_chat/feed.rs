//! A turn as the reader follows it: the question, what the agent thought and did, the results, the answer.
//! The work folds to one line once the answer is there.
use super::super::{HoverContent, HoverOptions, list_scroll::ListId};
use super::agent_runtime::{Step, StepKind, StepOutcome};
use super::answer::{PATCH_LINES, Prose, provider_icon};
use super::trail::{Entry, Family, Trail, duration, file_name, tokens};
use super::*;
use gpui::{Animation, AnimationExt, AnyElement, Div, FontWeight, Rgba, Role, Stateful, Transformation, list, percentage};
use std::{ops::Range, time::Duration};

/// An answer over this opens in full on its own page.
pub(super) const MAX_INLINE: usize = 16 * 1024;
const TOP: f32 = 12.;
const GAP: f32 = 8.;
const ROW: f32 = 26.;
/// The column of the icons, whose middle the rail runs through.
const RAIL: f32 = 22.;
pub(super) const TEXT: f32 = 13.;
pub(super) const LINE: f32 = 20.;
/// The end of a command's output that shows in the feed.
const OUTPUT_LINES: usize = 40;
/// The last lines of a thought while it is written.
const THOUGHT_HEIGHT: f32 = 76.;

/// What the reader opened or closed in a turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Fold {
    Trail,
    /// A group by its first step.
    Group(usize),
    /// The question over six lines.
    Question,
}

impl Turn {
    /// The answer as far as it came.
    pub(super) fn text(&self) -> &str {
        self.finished.as_deref().unwrap_or(&self.answer)
    }

    pub(super) fn blocks(&self, text: &str) -> std::rc::Rc<Vec<crate::markdown::Block>> {
        let mut kept = self.markdown.borrow_mut();
        // An answer only grows, so its length tells whether these are its blocks.
        if let Some((length, blocks)) = kept.as_ref().filter(|(length, _)| *length == text.len()) {
            debug_assert_eq!(*length, text.len());
            return blocks.clone();
        }
        let blocks = std::rc::Rc::new(crate::markdown::parse_answer(text));
        *kept = Some((text.len(), blocks.clone()));
        blocks
    }
}

impl Workbench {
    fn agent_fold_open(&self, turn: u64, fold: Fold, usual: bool) -> bool {
        self.agent_chat.folds.get(&(turn, fold)).copied().unwrap_or(usual)
    }

    /// A turn of the chat on screen, or one of the answers of several agents.
    fn agent_shown_turn(&self, id: u64) -> Option<&Turn> {
        let own = self.agent_chat.active().turns.iter().find(|turn| turn.trail.id == id);
        own.or_else(|| self.agent_chat.candidate(id).map(|answer| &answer.turn))
    }

    fn toggle_agent_fold(&mut self, turn: u64, fold: Fold, open: bool, cx: &mut Context<Self>) {
        if let Some(index) = self.agent_chat.active().turns.iter().position(|known| known.trail.id == turn) {
            self.agent_chat.list.remeasure_items(index..index + 1);
        } else if let Some(answer) = self.agent_chat.candidate(turn) {
            answer.list.remeasure_items(0..1);
        } else {
            return;
        }
        self.agent_chat.folds.insert((turn, fold), open);
        cx.notify();
    }

    fn agent_question(&self, index: usize, turn: &Turn, window: &mut Window, cx: &mut Context<Self>) -> Div {
        const LINES: usize = 6;
        const BYTES: usize = 800;
        let question = turn.own();
        let accent = self.foreground_or("textLink.foreground");
        if turn.automatic() {
            return self.agent_automatic(index, turn, cx);
        }
        let long = question.len() > BYTES + 200 || question.lines().nth(LINES + 1).is_some();
        let id = turn.trail.id;
        let open = self.agent_fold_open(id, Fold::Question, false);
        let shown: SharedString = if long && !open {
            let text = question.lines().take(LINES).collect::<Vec<_>>().join("\n");
            format!("{}…", text[..text.floor_char_boundary(BYTES.min(text.len()))].trim_end()).into()
        } else {
            question.clone()
        };
        let high_contrast = self.theme.kind.is_high_contrast();
        let chips: Vec<_> = turn.sending.sent.iter().enumerate().map(|(at, item)| self.agent_sent(index, at, item, window, cx)).collect();
        let bubble = div()
            .debug_selector(move || format!("agents-question-{index}"))
            .min_w_0()
            .max_w(gpui::relative(0.88))
            .px(px(12.))
            .py(px(7.))
            .rounded(px(14.))
            .rounded_br(px(4.))
            .bg(Rgba { a: if high_contrast { 0. } else { 0.13 }, ..accent })
            .when(high_contrast, |bubble| bubble.border_1().border_color(self.agent_line()))
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(div().min_w_0().line_height(px(LINE)).child(shown))
            .when(long, |bubble| {
                let label = if open { "Show Less" } else { "Show Full Message" };
                bubble.child(
                    div()
                        .id(("agent-question", index))
                        .role(Role::Button)
                        .aria_label(label)
                        .aria_expanded(open)
                        .text_color(accent)
                        .cursor_pointer()
                        .text_size(px(12.))
                        .line_height(px(16.))
                        .child(label)
                        .on_click(cx.listener(move |wb, _, _, cx| wb.toggle_agent_fold(id, Fold::Question, !open, cx))),
                )
            });
        let copy = question.clone();
        let tools = div()
            .flex()
            .flex_none()
            .items_center()
            .invisible()
            .group_hover("agents-question", |tools| tools.visible())
            .child(
                self.agent_tool(("agents-reuse", index), "edit", "Edit as New Message")
                    .on_click(cx.listener(move |wb, _, window, cx| wb.reuse_agent_question(index, window, cx))),
            )
            .child(self.agent_copy(format!("question-{index}"), "Copy Message", move |_| copy.to_string(), cx));
        div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(4.))
            .when(!chips.is_empty(), |side| side.child(div().max_w_full().min_w_0().flex().flex_wrap().justify_end().items_end().gap(px(4.)).children(chips)))
            .when(!question.is_empty(), |side| side.child(div().group("agents-question").w_full().min_w_0().flex().items_end().justify_end().gap(px(4.)).child(tools).child(bubble)))
    }

    /// Puts an earlier message into the draft. Its attachments are snapshots of then and stay behind.
    fn reuse_agent_question(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        let Some(turn) = session.turns.get(index) else { return };
        let text = turn.own().to_string();
        if !session.input.value.trim().is_empty() && session.input.value != text {
            session.notice = Some("Send or clear the draft first.".into());
            cx.notify();
            return;
        }
        // The words can hold text of a folder, so the draft needs the same trust as the message did.
        let roots = session.context_roots.clone();
        session.input.set_value(text);
        session.draft_roots.insert(session.input.undo_depth(), roots);
        session.notice = None;
        self.focus_agent_chat(window, cx);
        cx.notify();
    }

    pub(super) fn agent_heading(&self, turn: &Turn) -> Div {
        let provider = turn.provider(self.agent_chat.active().provider);
        let muted = self.foreground_or("descriptionForeground");
        let tint = self.agent_tint(provider);
        let model = turn.model.as_deref().map(agent_runtime::model_name);
        div()
            .flex()
            .items_center()
            .gap(px(7.))
            .h(px(RAIL))
            .text_size(px(12.))
            .line_height(px(16.))
            .child(
                div()
                    .flex_none()
                    .size(px(RAIL))
                    .rounded(px(7.))
                    .bg(Rgba { a: 0.14, ..tint })
                    .child(self.icon(provider_icon(provider), RAIL, 13., tint)),
            )
            .child(div().flex_none().font_weight(FontWeight::SEMIBOLD).child(provider_name(provider)))
            .when(turn.reviews(), |row| row.child(div().flex_none().text_color(muted).child("Review")))
            .children(model.map(|model| div().min_w_0().truncate().text_color(muted).child(model)))
    }

    /// The work of a turn. One line when it is done, each group on its own line while it goes on or is open. `index` tells
    /// its elements from those of the turns beside it.
    pub(super) fn agent_trail(&self, index: usize, turn: &Turn, window: &Window, cx: &mut Context<Self>) -> Option<Div> {
        let trail = &turn.trail;
        let groups = trail.groups();
        if groups.is_empty() {
            return None;
        }
        let id = trail.id;
        let live = turn.finished.is_none();
        let folded = !live && groups.len() > 1;
        let open = !folded || self.agent_fold_open(id, Fold::Trail, false);
        let mut column = div().w_full().min_w_0().flex().flex_col();
        if folded {
            let header = self
                .agent_fold_row(("agents-trail", index), open, trail.summary().into(), self.agent_trail_facts(index, trail), cx, move |wb, cx| wb.toggle_agent_fold(id, Fold::Trail, !open, cx))
                .debug_selector(move || format!("agents-trail-{index}"));
            let copy = self.agent_copy(format!("trail-{id}"), "Copy Steps", move |wb| wb.agent_shown_turn(id).map(|turn| turn.trail.text()).unwrap_or_default(), cx);
            column = column.child(
                div()
                    .group("agents-trail")
                    .flex()
                    .items_center()
                    .min_w_0()
                    .child(header)
                    .child(div().flex_none().invisible().group_hover("agents-trail", |copy| copy.visible()).child(copy)),
            );
        }
        if open {
            let last = groups.len() - 1;
            for (at, (family, range)) in groups.into_iter().enumerate() {
                // The status line says that it thinks. Without words there is nothing to add.
                if at == last && trail.thinks() && trail.entries[range.clone()].iter().all(|entry| entry.step.detail.trim().is_empty()) {
                    continue;
                }
                column = column.child(self.agent_group(index, trail, family, range, (at > 0, at < last), window, cx));
            }
        }
        Some(column)
    }

    /// A chevron and a muted line, which opens what is under it.
    fn agent_fold_row(&self, id: impl Into<gpui::ElementId>, open: bool, label: SharedString, shown: Div, cx: &mut Context<Self>, toggle: impl Fn(&mut Self, &mut Context<Self>) + 'static) -> Stateful<Div> {
        let muted = self.foreground_or("descriptionForeground");
        let foreground = self.foreground_or("foreground");
        div()
            .id(id)
            .role(Role::Button)
            .aria_label(label)
            .aria_expanded(open)
            .flex()
            .min_w_0()
            .items_center()
            .h(px(ROW))
            .gap(px(6.))
            .cursor_pointer()
            .text_size(px(12.))
            .line_height(px(16.))
            .text_color(muted)
            .hover(move |row| row.text_color(foreground))
            .child(self.icon(if open { "chevron-down" } else { "chevron-right" }, RAIL, 14., muted))
            .child(shown)
            .on_click(cx.listener(move |wb, _, _, cx| toggle(wb, cx)))
    }

    /// The time of a turn and how much of each kind of work it took, which fits the narrowest side bar.
    fn agent_trail_facts(&self, index: usize, trail: &Trail) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let fact = |icon: &str, count: usize, color: Rgba| {
            let count = div().text_size(px(11.5)).text_color(color).child(count.to_string());
            div().flex().flex_none().items_center().gap(px(2.)).child(self.icon(icon, 16., 13., color)).child(count)
        };
        let stopped = trail.stopped();
        div()
            .relative()
            .flex()
            .min_w_0()
            .items_center()
            .gap(px(9.))
            .child(div().flex_none().child(format!("Worked for {}", duration(trail.elapsed()))))
            .children(trail.counts().into_iter().map(|(family, count)| fact(family.icon(), count, muted)))
            .when(stopped > 0, |facts| facts.child(fact("error", stopped, self.foreground_or("errorForeground"))))
            .child(self.hover_target(("agents-trail-facts", index), HoverContent::Text(trail.summary()), HoverOptions::element()))
    }

    #[allow(clippy::too_many_arguments, reason = "what is drawn, and what drawing needs")]
    fn agent_group(&self, index: usize, trail: &Trail, family: Family, range: Range<usize>, (above, below): (bool, bool), window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let foreground = self.foreground_or("foreground");
        let entries = &trail.entries[range.clone()];
        let last = &entries[entries.len() - 1];
        let running = last.step.outcome == StepOutcome::Running;
        let failed = entries.iter().any(|entry| entry.step.outcome == StepOutcome::Failed);
        let denied = entries.iter().any(|entry| entry.step.outcome == StepOutcome::Denied);
        let words = entries.iter().any(|entry| !entry.step.detail.trim().is_empty() || !entry.step.output.trim().is_empty());
        // Files are worth a list only when the title does not name them all.
        let opens = words || (family == Family::Explore && entries.len() > 1);
        let fold = Fold::Group(range.start);
        let open = opens && self.agent_fold_open(trail.id, fold, false);
        let (tint, icon) = match (failed, denied) {
            (true, _) => (self.foreground_or("errorForeground"), "error"),
            (_, true) => (self.color("editorWarning.foreground"), "circle-slash"),
            _ if running => (self.foreground_or("textLink.foreground"), family.icon()),
            _ => (muted, family.icon()),
        };
        let line = self.agent_line();
        let rail = div()
            .relative()
            .flex_none()
            .w(px(RAIL))
            .when(above, |rail| rail.child(div().absolute().left(px(RAIL / 2.)).top_0().h(px(4.)).w(px(1.)).bg(line)))
            .when(below || open, |rail| rail.child(div().absolute().left(px(RAIL / 2.)).top(px(ROW - 4.)).bottom_0().w(px(1.)).bg(line)))
            .child(div().h(px(ROW)).flex().items_center().child(self.icon(icon, RAIL, 14., tint)));
        let title: SharedString = trail.title(family, &range).into();
        let mut heading = div()
            .id(("agents-group", trail.id as usize * 1000 + range.start))
            .debug_selector(move || format!("agents-group-{index}-{}", range.start))
            .flex()
            .min_w_0()
            .items_center()
            .h(px(ROW))
            .gap(px(8.))
            .text_size(px(12.5))
            .line_height(px(16.))
            .text_color(if running { foreground } else { muted })
            .child(div().min_w_0().truncate().child(title.clone()));
        if let [Entry { step, .. }] = entries {
            heading = heading.children(self.agent_step_note(step));
        }
        if denied {
            heading = heading.child(div().flex_none().text_color(tint).child("Denied"));
        }
        let took: Duration = entries.iter().map(|entry| entry.took).sum();
        if family != Family::Thought && took >= Duration::from_secs(2) {
            heading = heading.child(div().flex_none().text_size(px(11.)).child(duration(took)));
        }
        if opens {
            let (turn, group) = (trail.id, range.start);
            heading = heading
                .role(Role::Button)
                .aria_label(title)
                .aria_expanded(open)
                .cursor_pointer()
                .hover(move |row| row.text_color(foreground))
                .child(self.icon(if open { "chevron-down" } else { "chevron-right" }, 14., 12., muted))
                .on_click(cx.listener(move |wb, _, _, cx| wb.toggle_agent_fold(turn, Fold::Group(group), !open, cx)));
        } else if let [Entry { step, .. }] = entries
            && let Some(path) = step.path.clone()
        {
            heading = heading
                .role(Role::Button)
                .aria_label(title)
                .cursor_pointer()
                .hover(move |row| row.text_color(foreground))
                .on_click(cx.listener(move |wb, _, window, cx| wb.open_agent_file(&path, window, cx)));
        }
        let streams = running && family == Family::Thought && words && !open;
        let mut body = div().flex_1().min_w_0().pl(px(6.)).flex().flex_col().when(!streams, |body| body.child(heading));
        if open {
            let id = format!("agents-step-{}", trail.id);
            let single = entries.len() == 1;
            let steps = entries.iter().zip(range.clone()).map(|(entry, at)| self.agent_step_body(&format!("{id}-{at}"), index, at, &entry.step, single, window, cx));
            body = body.child(div().w_full().min_w_0().flex().flex_col().gap(px(if family == Family::Explore { 0. } else { 8. })).pb(px(10.)).children(steps));
        } else if streams {
            // The newest lines stand at the foot of the window, older ones leave over its top.
            let blocks = crate::markdown::parse_answer(tail_lines(&last.step.detail));
            let thought = self.agent_prose(&format!("agents-thinking-{}", trail.id), &blocks, self.agent_thought_look(), window, cx);
            body = body.child(
                div()
                    .debug_selector(|| "agents-thinking".into())
                    .max_h(px(THOUGHT_HEIGHT))
                    .overflow_hidden()
                    .flex()
                    .flex_col()
                    .justify_end()
                    .pt(px(4.))
                    .pb(px(6.))
                    .child(thought.flex_none()),
            );
        } else if let Some(entry) = entries.iter().rev().find(|entry| entry.step.outcome == StepOutcome::Failed && !entry.step.output.trim().is_empty()) {
            let line = entry.step.output.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default().trim().to_owned();
            body = body.child(div().pb(px(6.)).text_size(px(12.)).line_height(px(17.)).text_color(self.foreground_or("errorForeground")).truncate().child(line));
        }
        div().w_full().min_w_0().flex().child(rail).child(body)
    }

    fn agent_thought_look(&self) -> Prose {
        Prose {
            size: 12.,
            line: 18.,
            color: self.foreground_or("descriptionForeground"),
            selectable: false,
            inserts: true,
        }
    }

    /// `+3 −1` in the colors of a diff, `Exit 0` as a badge, other notes as they are.
    pub(super) fn agent_step_note(&self, step: &Step) -> Option<Div> {
        if step.note.is_empty() {
            return None;
        }
        let (green, red) = (self.color("gitDecoration.addedResourceForeground"), self.foreground_or("gitDecoration.deletedResourceForeground"));
        let note = div().flex_none().flex().gap(px(4.)).text_size(px(11.5));
        Some(match step.kind {
            StepKind::Edit | StepKind::Create => note.children(step.note.split(' ').map(|part| div().text_color(if part.starts_with('+') { green } else { red }).child(part.to_owned()))),
            StepKind::Shell => {
                let color = if step.outcome == StepOutcome::Failed { self.foreground_or("errorForeground") } else { self.color("charts.green") };
                note.child(div().px(px(6.)).rounded_full().bg(Rgba { a: 0.14, ..color }).text_color(color).text_size(px(11.)).child(step.note.clone()))
            }
            _ => note.child(step.note.clone()),
        })
    }

    #[allow(clippy::too_many_arguments, reason = "what is drawn, and what drawing needs")]
    fn agent_step_body(&self, id: &str, turn: usize, at: usize, step: &Step, single: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let muted = self.foreground_or("descriptionForeground");
        let error = (step.outcome == StepOutcome::Failed && step.kind != StepKind::Shell && !step.output.trim().is_empty())
            .then(|| div().text_size(px(12.)).line_height(px(17.)).text_color(self.foreground_or("errorForeground")).child(step.output.trim().to_owned()));
        match step.kind {
            StepKind::Read | StepKind::List | StepKind::Search => {
                let icon = match step.kind {
                    StepKind::Read => self.agent_path_icon(file_name(step.path.as_deref().unwrap_or(&step.title)), PathKind::File, muted),
                    StepKind::List => self.icon("folder", 22., 13., muted),
                    _ => self.icon("search", 22., 13., muted),
                };
                let hover = self.color("toolbar.hoverBackground");
                let row = div()
                    .id(SharedString::from(id.to_owned()))
                    .flex()
                    .min_w_0()
                    .items_center()
                    .h(px(22.))
                    .gap(px(4.))
                    .pr(px(6.))
                    .rounded(px(self.ui_radius(4.)))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(muted)
                    .child(icon)
                    .child(div().min_w_0().truncate().text_ellipsis_middle().child(step.title.clone()))
                    .children(self.agent_step_note(step));
                match step.path.clone() {
                    Some(path) => row
                        .role(Role::Button)
                        .aria_label(format!("Open {path}"))
                        .cursor_pointer()
                        .hover(move |row| row.bg(hover))
                        .on_click(cx.listener(move |wb, _, window, cx| wb.open_agent_file(&path, window, cx)))
                        .into_any_element(),
                    None => row.into_any_element(),
                }
            }
            StepKind::Thought => self
                .agent_prose(id, &crate::markdown::parse_answer(&step.detail), self.agent_thought_look(), window, cx)
                .into_any_element(),
            StepKind::Peer => {
                let prose = Prose {
                    color: self.foreground_or("foreground"),
                    ..self.agent_thought_look()
                };
                let text = self.agent_prose(id, &crate::markdown::parse_answer(&step.detail), prose, window, cx);
                let title = (!single).then(|| div().text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).child(step.title.clone()));
                div().flex().flex_col().gap(px(4.)).children(title).child(text).into_any_element()
            }
            StepKind::Edit | StepKind::Create => {
                let path = step.path.clone().unwrap_or_else(|| step.title.clone());
                let language = self.agent_language("", Some(&path));
                let icon = self.agent_path_icon(file_name(&path), PathKind::File, muted).into_any_element();
                let mut buttons: Vec<AnyElement> = self.agent_step_note(step).map(IntoElement::into_any_element).into_iter().collect();
                if step.outcome == StepOutcome::Done {
                    let file = path.clone();
                    let open = SharedString::from(format!("{id}-open"));
                    buttons.push(
                        self.agent_tool(open, "go-to-file", "Open File")
                            .on_click(cx.listener(move |wb, _, window, cx| wb.open_agent_file(&file, window, cx)))
                            .into_any_element(),
                    );
                }
                let frame = self.agent_frame(icon, path.into(), buttons).child(self.agent_patch(id, &step.detail, Some(&language), PATCH_LINES, window));
                div().flex().flex_col().gap(px(4.)).child(frame).children(error).into_any_element()
            }
            StepKind::Shell => {
                let script = step.detail.clone();
                let mut buttons: Vec<AnyElement> = self.agent_step_note(step).map(IntoElement::into_any_element).into_iter().collect();
                buttons.push(self.agent_copy(id.to_owned(), "Copy Command", move |_| script.clone(), cx).into_any_element());
                let icon = self.icon("terminal", 16., 13., muted).into_any_element();
                let (shown, runs) = self.agent_colors(&self.agent_language("sh", None), &step.detail);
                let mut frame = self.agent_frame(icon, "Command".into(), buttons).child(self.agent_mono(format!("{id}-script"), shown, &runs, false, window));
                if !step.output.is_empty() {
                    let count = step.output.lines().count();
                    let end = step.output.lines().skip(count.saturating_sub(OUTPUT_LINES)).collect::<Vec<_>>().join("\n");
                    let output = self.agent_mono(format!("{id}-output"), plain(&end).into(), &Vec::new(), false, window);
                    frame = frame.child(output.border_t_1().border_color(self.agent_line()).text_color(muted));
                    if count > OUTPUT_LINES {
                        let label = format!("Show All {count} Lines");
                        frame = frame.child(
                            div()
                                .id(SharedString::from(format!("{id}-all")))
                                .role(Role::Button)
                                .aria_label(label.clone())
                                .px(px(10.))
                                .pb(px(8.))
                                .cursor_pointer()
                                .text_size(px(12.))
                                .text_color(self.foreground_or("textLink.foreground"))
                                .child(label)
                                .on_click(cx.listener(move |wb, _, _, cx| wb.show_agent_output(turn, at, cx))),
                        );
                    }
                }
                frame.into_any_element()
            }
            StepKind::Data => {
                let query = (!step.detail.trim().is_empty()).then(|| {
                    let text = step.detail.clone();
                    let copy = self.agent_copy(id.to_owned(), "Copy Query", move |_| text.clone(), cx).into_any_element();
                    let (shown, runs) = self.agent_colors("sql", &step.detail);
                    self.agent_frame(self.icon("database", 16., 13., muted).into_any_element(), step.title.clone().into(), vec![copy])
                        .child(self.agent_mono(format!("{id}-query"), shown, &runs, false, window))
                });
                let title = (!single && query.is_none()).then(|| div().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(step.title.clone()));
                div().w_full().min_w_0().flex().flex_col().gap(px(4.)).children(title).children(query).children(error).into_any_element()
            }
            StepKind::Host => {
                let title = (!single).then(|| div().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(step.title.clone()));
                let output = (!step.output.trim().is_empty()).then(|| {
                    let count = step.output.lines().count();
                    let end = step.output.lines().skip(count.saturating_sub(OUTPUT_LINES)).collect::<Vec<_>>().join("\n");
                    let buttons = self.agent_step_note(step).map(IntoElement::into_any_element).into_iter().collect();
                    self.agent_frame(self.icon("tools", 16., 13., muted).into_any_element(), step.title.clone().into(), buttons)
                        .child(self.agent_mono(format!("{id}-output"), plain(&end).into(), &Vec::new(), false, window))
                });
                div().w_full().min_w_0().flex().flex_col().gap(px(4.)).children(title.filter(|_| output.is_none())).children(output).into_any_element()
            }
            StepKind::Note => {
                let text = [step.title.trim(), step.detail.trim()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
                div().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(text).into_any_element()
            }
        }
    }

    fn show_agent_output(&mut self, turn: usize, at: usize, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        let Some(entry) = session.turns.get(turn).and_then(|turn| turn.trail.entries.get(at)) else { return };
        session.detail = Some(Attachment {
            label: format!("Output · {}", entry.step.title),
            text: plain(&entry.step.output).into(),
            ..Default::default()
        });
        cx.notify();
    }

    /// Opens a file of the task's worktree, as the agent left it.
    fn open_agent_file(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        let path = path.to_owned();
        self.load_agent_tree(false, window, cx, move |wb, tree, window, cx| wb.open_file(tree.path.join(path), true, window, cx));
    }

    /// What the agent does right now, with the time and the size of its thought.
    pub(super) fn agent_status(&self, turn: &Turn, job: &Job) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let stopping = job.cancel.load(Ordering::Acquire);
        let asking = job.permission.is_some() && !stopping;
        let label = match (stopping, asking) {
            (true, _) => "Stopping…",
            (_, true) => "Waiting for Your Answer",
            _ => &job.label,
        };
        let mut facts = vec![duration(turn.trail.elapsed())];
        if turn.trail.thinking > 0 {
            facts.push(format!("{} tokens", tokens(turn.trail.thinking)));
        }
        let mark = self.icon(if asking { "bell-dot" } else { "loading" }, RAIL, 14., accent);
        // Ten steps a second turn it smoothly enough and cost a fraction of the display's frames.
        let mark = match asking || self.is_motion_reduced() {
            true => mark.into_any_element(),
            false => {
                let color = accent;
                self.spinning_mark("loading", "agents-working", color)
            }
        };
        div()
            .id("agents-status")
            .debug_selector(|| "agents-status".into())
            .role(Role::Status)
            .aria_label(label.to_owned())
            .flex()
            .min_w_0()
            .items_center()
            .h(px(ROW))
            .gap(px(6.))
            .text_size(px(12.5))
            .line_height(px(16.))
            .child(mark)
            .child(div().min_w_0().truncate().child(label.to_owned()))
            .child(div().flex_none().text_size(px(11.5)).text_color(muted).child(facts.join(" · ")))
            .map(|row| div().child(row))
    }

    fn spinning_mark(&self, name: &str, id: &'static str, color: Rgba) -> AnyElement {
        const STEPS: usize = 10;
        let path = crate::codicons::svg_path(&self.app_root, crate::symbol_icons::svg_name(name)).to_string_lossy().into_owned();
        let icon = gpui::svg()
            .external_path(path)
            .size(px(14.))
            .text_color(color)
            .with_animation(id, Animation::new(Duration::from_secs(1)).repeat().with_steps(STEPS), |icon, delta| {
                icon.with_transformation(Transformation::rotate(percentage(delta)))
            });
        div().size(px(RAIL)).flex_none().flex().items_center().justify_center().child(icon).into_any_element()
    }

    pub(super) fn agent_row(&self, index: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let session = self.agent_chat.active();
        let Some(turn) = session.turns.get(index) else {
            return div().into_any_element();
        };
        #[cfg(test)]
        self.agent_chat.drawn.set(self.agent_chat.drawn.get() + 1);
        let live = turn.finished.is_none();
        let mut children = 2;
        let mut row = div()
            .w_full()
            .min_w_0()
            .px(px(14.))
            .pt(px(TOP))
            .pb(px(TOP + 2.))
            .flex()
            .flex_col()
            .gap(px(GAP))
            // The message stands over the first answer to it.
            .child(if turn.follows { div() } else { self.agent_question(index, turn, window, cx) })
            .child(self.agent_heading(turn));
        if let Some(trail) = self.agent_trail(index, turn, window, cx) {
            row = row.child(trail);
            children += 1;
        }
        if let Some(card) = turn.cards.iter().position(|card| self.agent_chat.reveal.get() == Some(card.id)) {
            row = self.agent_card_reveal(row, index, card + children);
        }
        for card in &turn.cards {
            row = row.child(self.agent_card(card, super::card_view::Look::Chat, window, cx));
        }
        let answer = turn.text();
        if !answer.trim().is_empty() {
            let prose = Prose {
                size: TEXT,
                line: LINE,
                color: self.foreground_or("foreground"),
                selectable: false,
                inserts: true,
            };
            let cut = answer.len() > MAX_INLINE;
            let shown = match (cut, live) {
                (false, _) => answer,
                (true, false) => &answer[..answer.floor_char_boundary(MAX_INLINE)],
                (true, true) => &answer[answer.ceil_char_boundary(answer.len() - MAX_INLINE)..],
            };
            // The end of a long answer that streams keeps its length, so its blocks cannot be kept by it.
            let blocks = if cut && live { std::rc::Rc::new(crate::markdown::parse_answer(shown)) } else { turn.blocks(shown) };
            row = row.child(self.agent_prose(&format!("agent-{}-{}", session.key, turn.trail.id), &blocks, prose, window, cx));
            if cut && !live {
                row = row.child(
                    div().flex().child(
                        self.chip_button("agents-answer-rest", "Show Full Answer", false, cx, move |wb, _, cx| wb.show_agent_answer(index, cx))
                            .border_1()
                            .border_color(self.agent_line()),
                    ),
                );
            }
        }
        if let Some(job) = session.job.as_ref().filter(|_| live && index + 1 == session.turns.len()) {
            row = row.child(self.agent_status(turn, job));
        }
        if let Some(checkpoint) = turn.checkpoint.as_ref().filter(|_| !live) {
            let (shown, restored) = (checkpoint.clone(), checkpoint.clone());
            let changes = self.chip_button("agents-turn-changes", "Show Changes of This Turn", false, cx, move |wb, window, cx| {
                wb.show_turn_changes(shown.clone(), window, cx)
            });
            let restore = self.chip_button("agents-turn-restore", "Restore...", false, cx, move |wb, window, cx| wb.restore_turn(restored.clone(), window, cx));
            let border = self.agent_line();
            let row_id = ("agent-checkpoint", index);
            row = row.child(div().id(row_id).flex().flex_wrap().gap_2().children([changes, restore].map(|button| button.border_1().border_color(border))));
        }
        if turn.reviews() && turn.complete && super::review::verdict(answer) != Some(super::review::Verdict::Approved) {
            let review = turn.trail.id;
            let fix = self.chip_button("agents-fix-review", "Fix by Review", false, cx, move |wb, window, cx| wb.fix_by_agent_review(review, window, cx));
            row = row.child(div().id(("agents-fix", index)).flex().child(fix.border_1().border_color(self.agent_line())));
        }
        if !turn.complete && !live {
            row = row.child(self.agent_trouble(turn, index + 1 == session.turns.len(), cx));
        }
        if !live {
            row = row.children(self.agent_answer_tools(index, turn, cx));
        }
        row.into_any_element()
    }

    /// The tokens and the time of an answer, at the right of its row. None for one that has neither.
    pub(super) fn agent_cost(&self, index: usize, turn: &Turn) -> Option<Div> {
        let mut facts = Vec::new();
        let mut all = Vec::new();
        if let Some((input, output)) = turn.usage {
            facts.push(format!("{} tokens", tokens(output)));
            all.push(format!("Tokens Read: {}", grouped(input)));
            all.push(format!("Tokens Written: {}", grouped(output)));
        }
        if turn.thinking > 0 {
            all.push(format!("Of These for Thinking: {}", grouped(turn.thinking)));
        }
        if let Some(took) = turn.trail.took().map(duration) {
            all.push(format!("Time: {took}"));
            facts.push(took);
        }
        if facts.is_empty() {
            return None;
        }
        let facts = div()
            .id(("agents-cost", index))
            .relative()
            .min_w_0()
            .truncate()
            .text_size(px(11.))
            .line_height(px(16.))
            .text_color(self.foreground_or("descriptionForeground"))
            .child(facts.join(" · "))
            .child(self.hover_target(("agents-cost", index), HoverContent::Text(all.join("\n")), HoverOptions::element()));
        Some(div().flex_1().min_w_0().flex().justify_end().child(facts))
    }

    /// The buttons under an answer, and what it cost.
    fn agent_answer_tools(&self, index: usize, turn: &Turn, cx: &mut Context<Self>) -> Option<Div> {
        let cost = self.agent_cost(index, turn);
        let written = !turn.text().trim().is_empty();
        if !written && cost.is_none() {
            return None;
        }
        let mut tools = div().flex().w_full().min_w_0().items_center().gap(px(2.)).ml(px(-4.));
        if written {
            let answer = move |wb: &Self| wb.agent_chat.active().turns.get(index).map(|turn| turn.text().to_owned()).unwrap_or_default();
            tools = tools.child(self.agent_copy(format!("answer-{index}"), "Copy Answer", answer, cx)).child(
                self.agent_tool(("open-agent-answer", index), "screen-full", "Show Full Answer")
                    .debug_selector(move || format!("agents-answer-{index}"))
                    .on_click(cx.listener(move |wb, _, _, cx| wb.show_agent_answer(index, cx))),
            );
        }
        if written && turn.complete && !turn.reviews() {
            let id = turn.trail.id;
            tools = tools.child(
                self.agent_tool(("agents-review-with", index), "comment-discussion", "Review With...")
                    .debug_selector(move || format!("agents-review-with-{index}"))
                    .on_click(cx.listener(move |wb, _, window, cx| wb.review_agent_answer(id, window, cx))),
            );
            tools = tools.child(
                self.agent_tool(("agents-ask-other", index), "mention", "Ask Another Agent...")
                    .debug_selector(move || format!("agents-ask-other-{index}"))
                    .on_click(cx.listener(move |wb, _, window, cx| wb.ask_other_agent(id, window, cx))),
            );
        }
        if turn.replacement.is_some() {
            tools = tools.child(
                self.agent_tool(("preview-agent", index), "diff", "Preview in Selection")
                    .on_click(cx.listener(move |wb, _, window, cx| wb.preview_agent_replacement(index, window, cx))),
            );
        }
        Some(tools.children(cost))
    }

    fn show_agent_answer(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        let Some(turn) = session.turns.get(index) else { return };
        session.detail = Some(Attachment {
            label: format!("{} · {}", provider_name(turn.provider(session.provider)), if turn.reviews() { "Review" } else { "Answer" }),
            text: turn.finished.clone().unwrap_or_else(|| turn.answer.clone().into()),
            blocks: Some(std::rc::Rc::new(crate::markdown::parse_answer(turn.text()))),
            ..Default::default()
        });
        cx.notify();
    }

    /// Keeps the newest card's header in a short panel: the list follows its end, where a tall card shows its foot.
    /// The user's own scroll ends it.
    fn agent_card_reveal(&self, row: Div, turn: usize, child: usize) -> Div {
        let (list, reveal) = (self.agent_chat.list.clone(), self.agent_chat.reveal.clone());
        row.on_children_prepainted(move |children, window, cx| {
            let (Some(first), Some(card)) = (children.first(), children.get(child)) else { return };
            let (row, card) = (first.top() - px(TOP), card.top());
            let (list, reveal, view) = (list.clone(), reveal.clone(), window.current_view());
            // The list's state is in use while it lays out its rows.
            cx.defer(move |cx| {
                if list.is_scrolled_to_end() == Some(false) {
                    reveal.take();
                } else if card < list.viewport_bounds().top() {
                    reveal.take();
                    list.scroll_to(gpui::ListOffset {
                        item_ix: turn,
                        offset_in_item: card - row - px(4.),
                    });
                    cx.notify(view);
                }
            });
        })
    }

    pub(super) fn agent_conversation(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let chat = &self.agent_chat;
        let session = chat.active();
        if session.turns.is_empty() {
            return self.agent_start(window, cx);
        }
        let rows = list(
            chat.list.clone(),
            cx.processor(|wb: &mut Workbench, index: usize, window, cx| wb.agent_row(index, window, cx)),
        )
        .size_full();
        // Reading back, the way to the newest lines is one press.
        let away = chat.list.is_scrolled_to_end() == Some(false);
        let jump = away.then(|| {
            let (surface, foreground) = (self.color("editorWidget.background"), self.foreground_or("foreground"));
            let hover = self.color("list.hoverBackground");
            div().absolute().bottom(px(10.)).left_0().right_0().flex().justify_center().child(
                div()
                    .id("agents-newest")
                    .debug_selector(|| "agents-newest".into())
                    .role(Role::Button)
                    .aria_label("Scroll to the End")
                    .occlude()
                    .relative()
                    .rounded_full()
                    .border_1()
                    .border_color(self.agent_line())
                    .bg(surface)
                    .shadow(self.popover_shadow())
                    .cursor_pointer()
                    .hover(move |button| button.bg(hover))
                    .child(self.icon("arrow-down", 28., 14., foreground))
                    .child(self.hover_target("agents-newest", HoverContent::Text("Scroll to the End".into()), HoverOptions::element()))
                    .on_click(cx.listener(|wb, _, _, cx| {
                        wb.agent_chat.list.scroll_to_end();
                        cx.notify();
                    })),
            )
        });
        div()
            .relative()
            .flex_1()
            .min_h_0()
            .overflow_hidden()
            .child(rows)
            .children(jump)
            .child(self.list_scroll_layer(ListId::AgentChat, cx))
    }
}

/// `18427` as `18 427`.
fn grouped(number: u64) -> String {
    super::card::grouped(&number.to_string())
}

/// The last part of a thought that can show, from the start of a line.
fn tail_lines(text: &str) -> &str {
    const MOST: usize = 1200;
    let from = text.ceil_char_boundary(text.len().saturating_sub(MOST));
    let from = if from == 0 { 0 } else { text[from..].find('\n').map_or(from, |at| from + at + 1) };
    &text[from..]
}

/// Terminal output without its colors and the lines a progress bar wrote over.
fn plain(output: &str) -> String {
    let mut text = String::with_capacity(output.len());
    for (index, line) in output.lines().enumerate() {
        if index > 0 {
            text.push('\n');
        }
        let mut chars = line.rsplit('\r').find(|part| !part.is_empty()).unwrap_or_default().chars();
        while let Some(c) = chars.next() {
            if c != '\u{1b}' {
                if c == '\t' || !c.is_control() {
                    text.push(c);
                }
                continue;
            }
            match chars.next() {
                Some('[') => drop(chars.find(|c| ('\u{40}'..='\u{7e}').contains(c))),
                Some(']') => drop(chars.find(|c| *c == '\u{7}')),
                _ => {}
            }
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_output_loses_its_colors_and_rewritten_lines() {
        assert_eq!(plain("\u{1b}[31mred\u{1b}[0m\n10%\r100%\r\nend\u{1b}]0;title\u{7}!"), "red\n100%\nend!");
    }

    #[test]
    fn the_tail_of_a_thought_starts_with_a_line() {
        let text = format!("{}\nlast", "я".repeat(900));
        assert_eq!(tail_lines(&text), "last");
        assert_eq!(tail_lines("short"), "short");
    }
}
