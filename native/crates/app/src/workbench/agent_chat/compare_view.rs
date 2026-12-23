//! The tab with the answers of several agents: side by side where each has room, else one at a time under a row of tabs.
//! Each answer is a list of its blocks, so only what is in sight is drawn.
use super::super::list_scroll::ListId;
use super::answer::{Prose, provider_icon};
use super::compare::{Candidate, Comparison, MOST, answers_path};
use super::feed::{LINE, MAX_INLINE, TEXT};
use super::tab::{ANSWERS_SCHEME, measured};
use super::*;
use gpui::{AnyElement, Div, FontWeight, KeyDownEvent, Rgba, Role, Stateful, list};

/// The least width of one answer beside another.
const COLUMN: f32 = 320.;
const PAD: f32 = 14.;

/// How many answers have room side by side.
pub(super) fn columns(width: f32) -> usize {
    ((width / COLUMN) as usize).min(MOST)
}

/// Tells the elements of an answer from those of the chat's turns, which count from zero.
fn place(trail: u64) -> usize {
    usize::MAX - trail as usize
}

/// How an answer stands, as its tab and the reader of the screen say it.
fn state(answer: &Candidate) -> (&'static str, &'static str) {
    match &answer.job {
        Some(job) if job.cancel.load(Ordering::Acquire) => ("loading", "Stopping"),
        Some(job) if job.permission.is_some() => ("bell-dot", "Waiting for Your Answer"),
        Some(_) => ("loading", "Working"),
        None if answer.answered() => ("check", "Answered"),
        None => ("circle-slash", "No Answer"),
    }
}

impl Candidate {
    /// The blocks that show, and whether more of the text follows. A long answer shows its start, which stays the same
    /// while the rest comes in.
    fn blocks(&self) -> (std::rc::Rc<Vec<crate::markdown::Block>>, bool) {
        let text = self.turn.text();
        let cut = !self.whole && text.len() > MAX_INLINE;
        let shown = if cut { &text[..text.floor_char_boundary(MAX_INLINE)] } else { text };
        (self.turn.blocks(shown), cut)
    }
}

impl Comparison {
    /// `1 of 3 Answered`, or what it waits for.
    fn progress(&self) -> String {
        if self.waiting().is_some() {
            return "Waiting for Your Answer".into();
        }
        let answered = self.answers.iter().filter(|answer| answer.answered()).count();
        let failed = self.answers.iter().filter(|answer| answer.job.is_none() && !answer.answered()).count();
        let failed = if failed > 0 { format!(", {failed} Without an Answer") } else { String::new() };
        format!("{answered} of {} Answered{failed}", self.answers.len())
    }
}

impl AgentChat {
    pub(in crate::workbench) fn answer_list(&self, id: u64) -> ListState {
        self.candidate(id).map_or_else(|| ListState::new(0, ListAlignment::Top, px(0.)), |answer| answer.list.clone())
    }
}

impl Workbench {
    pub(super) fn agent_answers_name(&self, path: &Path) -> String {
        let comparison = self.agent_chat.several.iter().find(|comparison| answers_path(comparison.id) == path);
        let first = comparison.and_then(|comparison| comparison.own().lines().map(str::trim).find(|line| !line.is_empty()));
        first.map_or_else(|| "Answers".into(), |line| format!("Answers · {}", line.chars().take(32).collect::<String>().trim_end()))
    }

    /// The line over the message field that leads to the answers.
    pub(super) fn agent_several_row(&self, cx: &mut Context<Self>) -> Option<Div> {
        let comparison = self.agent_chat.answers_of(self.agent_chat.active())?;
        let id = comparison.id;
        let (muted, accent) = (self.foreground_or("descriptionForeground"), self.foreground_or("textLink.foreground"));
        let waits = comparison.waiting().is_some();
        let icon = if waits { self.icon("bell-dot", 18., 13., accent) } else { self.icon("split-horizontal", 18., 13., muted) };
        let stop = (comparison.running() > 0).then(|| self.agent_icon("agents-several-stop", "debug-stop", "Stop All Answers", cx, move |wb, _, cx| wb.stop_agent_answers(id, None, cx)));
        Some(
            div()
                .debug_selector(|| "agents-several".into())
                .flex()
                .flex_none()
                .min_w_0()
                .items_center()
                .gap(px(4.))
                .text_size(px(12.))
                .text_color(muted)
                .child(icon)
                .child(div().flex_1().min_w_0().truncate().child(format!("{} · {}", comparison.progress(), comparison.names())))
                .child(self.chip_button("agents-several-show", "Show Answers", waits, cx, move |wb, window, cx| wb.open_agent_page(ANSWERS_SCHEME, &answers_path(id), window, cx)))
                .children(stop),
        )
    }

    pub(super) fn agent_answers(&self, path: &Path, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let page = div().debug_selector(|| "agents-answers".into()).track_focus(&self.agent_chat.page_focus).size_full().flex().flex_col();
        let Some(comparison) = self.agent_chat.several.iter().find(|comparison| answers_path(comparison.id) == path) else {
            return page.p(px(PAD)).text_color(muted).child("These answers are gone. Ask again from the chat.");
        };
        let id = comparison.id;
        let page = page
            .on_key_down(cx.listener(move |wb, event: &KeyDownEvent, window, cx| wb.agent_answers_key(id, event, window, cx)))
            .child(measured(comparison.width.clone(), columns))
            .child(self.agent_answers_header(comparison, cx))
            .children(comparison.notice.as_ref().map(|notice| {
                div()
                    .debug_selector(|| "agents-answers-notice".into())
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap(px(6.))
                    .px(px(PAD))
                    .pb(px(8.))
                    .text_size(px(12.))
                    .child(self.icon("info", 16., 13., muted))
                    .child(div().flex_1().min_w_0().child(notice.clone()))
            }));
        let line = self.agent_line();
        let body = div().flex_1().min_h_0().min_w_0().flex().border_t_1().border_color(line);
        let body = if columns(comparison.width.get()) >= comparison.answers.len() {
            let columns: Vec<_> = (0..comparison.answers.len()).map(|at| self.agent_answer_column(comparison, at, cx).when(at > 0, |column| column.border_l_1().border_color(line))).collect();
            body.children(columns)
        } else {
            let shown = comparison.shown.min(comparison.answers.len() - 1);
            body.flex_col().child(self.agent_answers_tabs(comparison, shown, cx)).child(self.agent_answer_column(comparison, shown, cx))
        };
        page.child(body).children(self.agent_answers_permission(comparison, cx))
    }

    fn agent_answers_header(&self, comparison: &Comparison, cx: &mut Context<Self>) -> Div {
        let id = comparison.id;
        let muted = self.foreground_or("descriptionForeground");
        let attached = match comparison.sending.sent.len() {
            0 => String::new(),
            1 => "1 attachment · ".into(),
            many => format!("{many} attachments · "),
        };
        let mut tools = div().flex().flex_none().items_center().gap(px(6.));
        if comparison.answers.iter().filter(|answer| answer.answered()).count() > 1 {
            tools = tools.child(self.chip_button("agents-answers-diff", "Compare Differences...", false, cx, move |wb, window, cx| wb.compare_agent_answers(id, window, cx)));
        }
        if comparison.running() > 0 {
            tools = tools.child(self.chip_button("agents-answers-stop", "Stop All", false, cx, move |wb, _, cx| wb.stop_agent_answers(id, None, cx)));
        }
        div()
            .flex()
            .flex_none()
            .items_start()
            .gap(px(10.))
            .px(px(PAD))
            .py(px(10.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().font_weight(FontWeight::SEMIBOLD).line_clamp(2).text_ellipsis().child(comparison.own().clone()))
                    .child(div().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(format!("{attached}Kept in memory only, until this tab is closed."))),
            )
            .child(tools)
    }

    fn agent_answers_tabs(&self, comparison: &Comparison, shown: usize, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = comparison.id;
        let (foreground, muted, accent) = (self.foreground_or("foreground"), self.foreground_or("descriptionForeground"), self.foreground_or("textLink.foreground"));
        let (chosen, hover) = (self.agent_fill(0.1), self.color("toolbar.hoverBackground"));
        let outline = self.theme.color("contrastActiveBorder");
        let tabs = comparison.answers.iter().enumerate().map(|(at, answer)| {
            let selected = at == shown;
            let (mark, says) = state(answer);
            let name = provider_name(answer.provider);
            let ink = if selected { foreground } else { muted };
            div()
                .id(("agents-answers-tab", at))
                .debug_selector(move || format!("agents-answers-tab-{at}"))
                .role(Role::Tab)
                .aria_label(format!("{name} · {says}"))
                .aria_selected(selected)
                .flex()
                .min_w_0()
                .items_center()
                .gap(px(5.))
                .h(px(super::view::CONTROL))
                .px(px(8.))
                .rounded(px(self.ui_radius(5.)))
                .cursor_pointer()
                .text_size(px(12.))
                .line_height(px(16.))
                .text_color(ink)
                .when(selected, |tab| tab.bg(chosen).font_weight(FontWeight::SEMIBOLD).when_some(outline, |tab, border| tab.border_1().border_color(border)))
                .when(!selected, |tab| tab.hover(move |tab| tab.bg(hover)))
                .child(self.icon(provider_icon(answer.provider), 14., 13., if selected { self.agent_tint(answer.provider) } else { muted }))
                .child(div().min_w_0().truncate().child(name))
                .child(self.icon(mark, 14., 12., if mark == "bell-dot" { accent } else { muted }))
                .on_click(cx.listener(move |wb, _, _, cx| wb.show_agent_answer_tab(id, at, cx)))
        });
        div().id("agents-answers-tabs").role(Role::TabList).aria_label("Answers").flex().flex_none().gap(px(2.)).px(px(8.)).pt(px(6.)).children(tabs)
    }

    fn show_agent_answer_tab(&mut self, id: u64, at: usize, cx: &mut Context<Self>) {
        if let Some(comparison) = self.agent_chat.comparison_mut(id) {
            comparison.shown = at;
            cx.notify();
        }
    }

    fn agent_answers_key(&mut self, id: u64, event: &KeyDownEvent, window: &Window, cx: &mut Context<Self>) {
        if !self.agent_chat.page_focus.is_focused(window) || event.keystroke.modifiers.modified() {
            return;
        }
        let Some(comparison) = self.agent_chat.comparison(id) else { return };
        let last = comparison.answers.len() - 1;
        let narrow = columns(comparison.width.get()) <= last;
        match event.keystroke.key.as_str() {
            "left" if narrow => self.show_agent_answer_tab(id, comparison.shown.saturating_sub(1), cx),
            "right" if narrow => self.show_agent_answer_tab(id, (comparison.shown + 1).min(last), cx),
            "escape" => {
                let Some(permission) = comparison.waiting().map(|(_, permission)| permission.id) else { return };
                self.answer_several_permission(permission, false, Remember::No, cx);
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    fn agent_answer_column(&self, comparison: &Comparison, at: usize, cx: &mut Context<Self>) -> Stateful<Div> {
        let answer = &comparison.answers[at];
        let (id, trail) = (comparison.id, answer.turn.trail.id);
        answer.sync_rows(answer.blocks().0.len());
        let stops = answer.job.as_ref().is_some_and(|job| !job.cancel.load(Ordering::Acquire));
        let stop = stops.then(|| {
            self.agent_tool(("agents-answer-stop", at), "debug-stop", "Stop")
                .debug_selector(move || format!("agents-answer-stop-{at}"))
                .on_click(cx.listener(move |wb, _, _, cx| wb.stop_agent_answers(id, Some(at), cx)))
        });
        let rows = list(answer.list.clone(), cx.processor(move |wb: &mut Workbench, index: usize, window, cx| wb.agent_answer_part(trail, index, window, cx))).size_full();
        div()
            .id(("agents-several-column", at))
            .debug_selector(move || format!("agents-several-column-{at}"))
            .flex_1()
            .flex_basis(px(0.))
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .child(div().flex().flex_none().items_center().gap(px(6.)).px(px(PAD)).pt(px(8.)).pb(px(4.)).child(self.agent_heading(&answer.turn).flex_1().min_w_0()).children(stop))
            .child(div().relative().flex_1().min_h_0().overflow_hidden().child(rows).child(self.list_scroll_layer(ListId::AgentAnswer(trail), cx)))
            .child(div().flex_none().px(px(PAD)).py(px(6.)).child(self.agent_answer_foot(comparison, at, cx)))
    }

    /// One row of an answer: its work, one block of its text, or what stands under it.
    fn agent_answer_part(&self, trail: u64, index: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(answer) = self.agent_chat.candidate(trail) else { return div().into_any_element() };
        #[cfg(test)]
        self.agent_chat.drawn.set(self.agent_chat.drawn.get() + 1);
        let row = div().w_full().min_w_0().px(px(PAD));
        if index == 0 {
            return row.children(self.agent_trail(place(trail), &answer.turn, window, cx).map(|work| work.pb(px(8.)))).into_any_element();
        }
        let (blocks, cut) = answer.blocks();
        if let Some(block) = blocks.get(index - 1..index) {
            let prose = Prose { size: TEXT, line: LINE, color: self.foreground_or("foreground"), selectable: false, inserts: false };
            return row.pb(px(LINE * 0.5)).child(self.agent_prose(&format!("agent-several-{trail}-{index}"), block, prose, window, cx)).into_any_element();
        }
        let muted = self.foreground_or("descriptionForeground");
        let note = |icon: &str, color: Rgba, text: SharedString| {
            div().flex().gap(px(6.)).pb(px(8.)).text_size(px(12.)).line_height(px(17.)).text_color(color).child(self.icon(icon, 17., 13., color)).child(div().flex_1().min_w_0().child(text))
        };
        let more = match (cut, answer.job.is_some()) {
            (false, _) => None,
            (true, true) => Some(note("ellipsis", muted, "The rest shows when the answer is done.".into()).into_any_element()),
            (true, false) => Some(
                div()
                    .flex()
                    .pb(px(8.))
                    .child(self.chip_button("agents-several-whole", "Show Full Answer", false, cx, move |wb, _, cx| wb.show_whole_answer(trail, cx)).border_1().border_color(self.agent_line()))
                    .into_any_element(),
            ),
        };
        let trouble = answer.trouble.clone().map(|text| match text.as_str() {
            "Stopped" => note("circle-slash", muted, text),
            _ => note("error", self.foreground_or("errorForeground"), text).debug_selector(|| "agents-answer-trouble".into()),
        });
        row.children(more).children(trouble).into_any_element()
    }

    pub(super) fn show_whole_answer(&mut self, trail: u64, cx: &mut Context<Self>) {
        let mut answers = self.agent_chat.several.iter_mut().flat_map(|comparison| &mut comparison.answers);
        if let Some(answer) = answers.find(|answer| answer.turn.trail.id == trail) {
            answer.whole = true;
            cx.notify();
        }
    }

    /// What the agent does now, or what can be done with its answer and what it cost.
    fn agent_answer_foot(&self, comparison: &Comparison, at: usize, cx: &mut Context<Self>) -> Div {
        let answer = &comparison.answers[at];
        if let Some(job) = &answer.job {
            return self.agent_status(&answer.turn, job);
        }
        let (id, trail) = (comparison.id, answer.turn.trail.id);
        let muted = self.foreground_or("descriptionForeground");
        let next = match comparison.continued {
            Some(chosen) if chosen == at => Some(
                div()
                    .debug_selector(|| "agents-answer-continued".into())
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap(px(4.))
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(self.icon("check", 16., 13., muted))
                    .child("Continued in the Chat"),
            ),
            None if answer.answered() => Some(
                div()
                    .debug_selector(move || format!("agents-answer-continue-{at}"))
                    .flex_none()
                    .child(self.agent_answer_button("agents-answer-continue", "Continue This Answer", true, cx, move |wb, window, cx| wb.continue_agent_answer(id, at, window, cx))),
            ),
            _ => None,
        };
        let written = !answer.turn.text().trim().is_empty();
        let copy = written.then(|| self.agent_copy(format!("several-{trail}"), "Copy Answer", move |wb| wb.agent_chat.candidate(trail).map(|answer| answer.turn.text().to_owned()).unwrap_or_default(), cx));
        div().flex().flex_wrap().items_center().min_w_0().gap(px(6.)).children(next).children(copy).children(self.agent_cost(place(trail), &answer.turn))
    }

    /// The first agent that asks to read, by its name. The others wait their turn.
    fn agent_answers_permission(&self, comparison: &Comparison, cx: &mut Context<Self>) -> Option<Div> {
        let (answer, permission) = comparison.waiting()?;
        let id = permission.id;
        let muted = self.foreground_or("descriptionForeground");
        let icon = permission.step.as_ref().map_or("question", |step| step.kind.icon());
        let more = comparison.answers.iter().filter(|answer| answer.job.as_ref().is_some_and(|job| job.permission.is_some())).count() - 1;
        let buttons = [
            ("agents-several-allow", "Allow Once", true, true, Remember::No),
            ("agents-several-deny", "Deny", false, false, Remember::No),
            ("agents-several-allow-reads", "Allow Reads This Turn", false, true, Remember::Turn),
            ("agents-several-allow-project", "Always in This Project", false, true, Remember::Project),
            ("agents-several-allow-everyone", "Always for All Agents", false, true, Remember::Everyone),
        ]
        .map(|(button, label, primary, allow, remember)| self.agent_answer_button(button, label, primary, cx, move |wb, _, cx| wb.answer_several_permission(id, allow, remember, cx)));
        Some(
            div()
                .debug_selector(|| "agents-several-permission".into())
                .flex_none()
                .flex()
                .flex_col()
                .gap(px(6.))
                .mx(px(8.))
                .mb(px(8.))
                .p(px(10.))
                .rounded(px(self.ui_radius(10.)))
                .border_1()
                .border_color(self.agent_line())
                .bg(self.agent_fill(0.04))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(self.icon(icon, 20., 15., self.foreground_or("textLink.foreground")))
                        .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(format!("{} · {}", provider_name(answer.provider), permission.title)))
                        .children((more > 0).then(|| div().flex_none().text_size(px(12.)).text_color(muted).child(if more == 1 { "1 more asks".to_owned() } else { format!("{more} more ask") }))),
                )
                .child(div().id("agents-several-detail").max_h(px(120.)).overflow_y_scroll().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(permission.detail.clone()))
                .child(div().flex().flex_wrap().items_center().gap(px(6.)).children(buttons))
                .child(div().text_size(px(11.)).line_height(px(15.)).text_color(muted).child("Allow Reads This Turn and Always in This Project count for the agents of this tab.")),
        )
    }
}
