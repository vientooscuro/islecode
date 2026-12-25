//! The message field: what goes along on top, the words, and under them the tools, who answers and Send. In a short panel
//! it is one line, so the messages keep their room.
use super::super::{HoverContent, HoverOptions};
use super::actions::TOOLS;
use super::answer::provider_icon;
use super::models::BUTTON;
use super::view::{CONTROL, NARROW, SHORT};
use super::*;
use gpui::{Div, FontWeight, MouseButton, Rgba, Role, Stateful};

const LINE: f32 = 19.;
const MAX_LINES: usize = 7;
/// The height of the tools, the agent's button and Send.
const TOOL: f32 = 28.;
/// The side of an attached picture.
const TILE: f32 = 56.;

impl Workbench {
    /// A button of the message field.
    fn agent_field_tool(&self, id: &'static str, icon: &str, label: &'static str, cx: &mut Context<Self>, action: fn(&mut Self, &mut Window, &mut Context<Self>)) -> Stateful<Div> {
        let (hover, outline) = (self.color("toolbar.hoverBackground"), self.color("contrastActiveBorder"));
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::Button)
            .aria_label(label)
            .relative()
            .flex_none()
            .rounded(px(8.))
            .cursor_pointer()
            .border_1()
            .border_color(gpui::transparent_black())
            .hover(move |button| button.bg(hover).border_color(outline))
            .child(self.icon(icon, TOOL - 2., 16., self.foreground_or("descriptionForeground")))
            .child(self.hover_target(id, HoverContent::Text(label.into()), HoverOptions::element()))
            .on_click(cx.listener(move |wb, _, window, cx| {
                action(wb, window, cx);
                cx.notify();
            }))
    }

    /// Who answers, with which model and how hard it thinks. Its menu changes all three.
    fn agent_choice_button(&self, roomy: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let session = self.agent_chat.active();
        let provider = session.provider;
        let name = provider_name(provider);
        let model = session.model.is_some().then(|| self.agent_model_label(session));
        let effort = self.agent_effort_label(session);
        let enabled = session.available();
        let picking = self.quick_inputs.current().and_then(|input| input.popover).is_some_and(|popover| popover.anchor == Some(BUTTON));
        let hover = self.color("toolbar.hoverBackground");
        let muted = self.foreground_or("descriptionForeground");
        let label = [Some(name.to_owned()), model.clone(), effort.as_ref().map(|effort| format!("{effort} Reasoning"))].into_iter().flatten().collect::<Vec<_>>().join(" · ");
        // The icon stands for the agent where there is no room for its name and its model.
        let words = match &model {
            Some(model) if !roomy => model.clone(),
            None if !roomy && provider == Provider::Claude => "Claude".into(),
            _ => name.to_owned(),
        };
        self.action_bar_item(
            TOOLS,
            BUTTON.1,
            div()
                .id(BUTTON.1)
                .debug_selector(|| BUTTON.1.into())
                .role(Role::Button)
                .aria_label(format!("Switch Agent or Model · {label}"))
                .aria_expanded(picking)
                .aria_disabled(!enabled)
                .relative()
                .flex()
                .min_w_0()
                .h(px(TOOL))
                .max_w(px(if roomy { 320. } else { 190. }))
                .items_center()
                .gap(px(5.))
                .pl(px(6.))
                .pr(px(3.))
                .rounded(px(8.))
                .text_size(px(12.))
                .line_height(px(16.))
                .when(picking, |button| button.bg(hover))
                .when(!enabled, |button| button.opacity(0.6))
                .when(enabled, |button| button.cursor_pointer().hover(move |button| button.bg(hover)))
                .child(self.icon(provider_icon(provider), 16., 14., self.agent_tint(provider)))
                .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(words))
                .children(model.filter(|_| roomy).map(|model| div().min_w_0().truncate().text_color(muted).child(model)))
                .children(effort.filter(|_| roomy).map(|effort| div().flex_none().text_color(muted).child(effort)))
                .child(self.icon("chevron-down", 16., 12., muted))
                .child(self.hover_target(BUTTON.1, HoverContent::Text(label), HoverOptions::element()))
                .on_click(cx.listener(|wb, _, window, cx| wb.pick_agent_model(window, cx))),
            cx,
        )
    }

    /// Send, or Stop while the agent works. A draft written meanwhile has a Send of its own that waits.
    fn agent_send(&self, has_content: bool, cx: &mut Context<Self>) -> Option<Div> {
        let chat = &self.agent_chat;
        let session = chat.active();
        let busy = session.job.is_some();
        if session.loading || session.reviewing() || (!busy && session.history_status().is_some()) {
            return None;
        }
        let high_contrast = self.theme.kind.is_high_contrast();
        let background = self.color("button.background");
        let (hover, border, outline) = (self.color("button.hoverBackground"), self.color("button.border"), self.color("contrastActiveBorder"));
        let button = |id: &'static str, label: &'static str, tooltip: &'static str, icon: &str, size: f32, enabled: bool, filled: bool| {
            let (fill, ink) = match (enabled, high_contrast) {
                (true, _) if filled => (background, self.foreground_or("button.foreground")),
                (true, _) => (self.agent_fill(0.1), self.foreground_or("foreground")),
                (false, true) => (self.field_fill(false), self.foreground_or("disabledForeground")),
                (false, false) => (Rgba { a: 0.35, ..background }, self.foreground_or("input.foreground")),
            };
            div()
                .id(id)
                .debug_selector(move || id.into())
                .role(Role::Button)
                .aria_label(label)
                .aria_disabled(!enabled)
                .relative()
                .flex_none()
                .size(px(TOOL))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(9.))
                .border_1()
                .border_color(border)
                .bg(fill)
                .when(enabled, |button| button.cursor_pointer().hover(move |button| button.bg(if filled { hover } else { fill }).border_color(if high_contrast { outline } else { border })))
                .child(self.icon(icon, size, size, ink))
                .child(self.hover_target(id, HoverContent::Text(tooltip.into()), HoverOptions::element()))
        };
        let mut row = div().flex().flex_none().items_center().gap(px(4.));
        if busy {
            if has_content && !session.waits {
                row = row.child(
                    button("agents-send-later", "Send After This Answer", "Send After This Answer (Enter)", "send", 16., true, false).on_click(cx.listener(|wb, _, window, cx| {
                        wb.toggle_waiting_draft(cx);
                        wb.focus_agent_chat(window, cx);
                    })),
                );
            }
            let enabled = !session.stopped();
            let stop = button("agents-submit", "Stop", "Stop", "debug-stop", 15., enabled, true);
            return Some(row.child(stop.when(enabled, |stop| stop.on_click(cx.listener(|wb, _, _, cx| wb.stop_active_agent(cx))))));
        }
        let enabled = chat.input_view.marked.is_none() && has_content;
        let send = button("agents-submit", "Send", "Send (Enter) · New Line (Shift+Enter)", "send", 17., enabled, true).aria_keyshortcuts("Enter").aria_description("Shift+Enter for a new line");
        Some(row.child(send.when(enabled, |send| {
            send.on_click(cx.listener(|wb, _, window, cx| {
                if wb.agent_chat.active().available() {
                    wb.submit_agent_draft(window, cx);
                    wb.focus_agent_chat(window, cx);
                }
            }))
        })))
    }

    /// The sources and the attachments over the words: a picture as a picture, everything else as a chip.
    fn agent_attachments(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let session = self.agent_chat.active();
        if session.attachments.is_empty() && session.sources.is_empty() && session.connecting.is_none() {
            return None;
        }
        let short = self.agent_place().1 < SHORT;
        let pictures = session.attachments.iter().any(|item| item.image.is_some()) && !short;
        let (foreground, hover) = (self.foreground_or("foreground"), self.color("toolbar.hoverBackground"));
        let mut row = div()
            .id("agents-attachments")
            // More of them scroll, so the words keep their place.
            .max_h(px(if pictures { TILE * 2. + 8. } else { CONTROL * 3. + 8. }))
            .overflow_y_scroll()
            .min_w_0()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .children(session.sources.iter().enumerate().map(|(index, source)| self.agent_source_chip(index, source, cx)))
            .children(session.connecting.as_ref().map(|connecting| self.agent_connecting_chip(connecting, cx)));
        for (index, item) in session.attachments.iter().enumerate() {
            let size = item.image.as_ref().map_or(item.text.len(), |image| image.full.bytes.len());
            let label: SharedString = match item.path {
                Some(_) => item.label.clone().into(),
                None => format!("{} · {}", item.label, bytes(size)).into(),
            };
            let open = cx.listener(move |wb: &mut Self, _: &gpui::ClickEvent, _, cx| {
                wb.show_agent_attachment(index);
                cx.notify();
            });
            let remove = cx.listener(move |wb: &mut Self, _: &gpui::ClickEvent, _, cx| {
                cx.stop_propagation();
                let session = wb.agent_chat.active_mut();
                session.waits = false;
                if index < session.attachments.len() {
                    session.attachments.remove(index);
                    cx.notify();
                }
            });
            if let Some(image) = item.image.as_ref().filter(|_| pictures) {
                let drawn = image.preview.as_ref().and_then(|preview| self.agent_chat.thumbnails.get(preview, window, cx));
                let picture = match drawn {
                    Some(picture) => gpui::img(picture).size_full().object_fit(gpui::ObjectFit::Cover).rounded(px(8.)).into_any_element(),
                    None => self.icon("file-media", TILE - 2., 20., foreground).into_any_element(),
                };
                let surface = self.color("editorWidget.background");
                row = row.child(
                    div()
                        .id(("agents-attachment", index))
                        .debug_selector(move || format!("agents-picture-{index}"))
                        .group("agents-picture")
                        .role(Role::Button)
                        .aria_label(label.clone())
                        .relative()
                        .flex_none()
                        .size(px(TILE))
                        .rounded(px(9.))
                        .border_1()
                        .border_color(self.agent_line())
                        .cursor_pointer()
                        .child(picture)
                        .child(self.hover_target(("agents-attachment", index), HoverContent::Text(label.to_string()), HoverOptions::element()))
                        .on_click(open)
                        .child(
                            div()
                                .id(("agents-remove", index))
                                .role(Role::Button)
                                .aria_label("Remove Attachment")
                                .absolute()
                                .top(px(2.))
                                .right(px(2.))
                                .rounded_full()
                                .bg(surface)
                                .invisible()
                                .group_hover("agents-picture", |button| button.visible())
                                .child(self.icon("close", 18., 11., foreground))
                                .on_click(remove),
                        ),
                );
                continue;
            }
            let icon = match (item.path, &item.image) {
                (Some(kind), _) => self.agent_path_icon(&item.label, kind, foreground),
                (None, Some(_)) => self.icon("file-media", 18., 14., foreground),
                (None, None) => self.agent_context_icon(&item.label, foreground),
            };
            let title = div().relative().min_w_0().truncate().text_ellipsis_middle().child(label.clone()).map(|title| match item.path {
                Some(_) => title.child(self.hover_target(("agents-attachment", index), HoverContent::Text(item.text.to_string()), HoverOptions::element())),
                None => title.child(self.cut_off_text_hover(("agents-attachment", index), label.clone(), HoverOptions::element())),
            });
            row = row.child(
                self.agent_chip()
                    .child(div().id(("agents-attachment", index)).role(Role::Button).aria_label(label).min_w_0().max_w(px(220.)).cursor_pointer().flex().items_center().gap_1().child(icon).child(title).on_click(open))
                    .child(
                        div()
                            .id(("agents-remove", index))
                            .role(Role::Button)
                            .aria_label("Remove Attachment")
                            .flex_none()
                            .cursor_pointer()
                            .rounded(px(self.ui_radius(3.)))
                            .hover(move |button| button.bg(hover))
                            .child(self.icon("close", 22., 12., foreground))
                            .on_click(remove),
                    ),
            );
        }
        Some(row)
    }

    fn show_agent_attachment(&mut self, index: usize) {
        let session = self.agent_chat.active_mut();
        if let Some(item) = session.attachments.get(index) {
            session.detail = Some(Attachment { label: item.label.clone(), text: item.text.clone(), image: item.image.as_ref().and_then(|image| image.preview.clone()), ..Default::default() });
        }
    }

    /// What the chat has to say before the next message: a notice, who answers next, what waits.
    fn agent_field_rows(&self, cx: &mut Context<Self>) -> Vec<Div> {
        let session = self.agent_chat.active();
        let muted = self.foreground_or("descriptionForeground");
        let mut rows = Vec::new();
        if let Some(message) = &session.notice {
            rows.push(
                div()
                    .debug_selector(|| "agents-notice".into())
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap_1()
                    .text_size(px(12.))
                    .line_height(px(17.))
                    .text_color(muted)
                    .child(self.icon("info", 18., 13., muted))
                    .child(div().min_w_0().flex_1().child(message.clone()))
                    .when(session.can_reconnect(), |row| {
                        row.child(self.chip_button("agents-reconnect", "Reconnect", true, cx, |wb, window, cx| wb.reconnect_agent_source(window, cx)).role(Role::Button).aria_label("Reconnect"))
                    })
                    .child(self.agent_icon("agents-dismiss", "close", "Dismiss", cx, |wb, _, _| wb.agent_chat.active_mut().notice = None)),
            );
        }
        rows.extend(self.agent_withheld_row(cx));
        rows.extend(self.agent_rounds_row(cx));
        rows.extend(self.agent_several_row(cx));
        rows.extend(self.agent_relay_row(cx));
        if session.waits {
            let label = format!("Goes Out When {} Is Done", provider_name(session.job.as_ref().map_or(session.provider, |job| job.provider)));
            rows.push(
                div()
                    .debug_selector(|| "agents-waits".into())
                    .flex()
                    .flex_none()
                    .min_w_0()
                    .items_center()
                    .gap(px(4.))
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(self.icon("watch", 18., 13., muted))
                    .child(div().flex_1().min_w_0().truncate().child(label))
                    .child(self.agent_icon("agents-waits-stop", "close", "Do Not Send It", cx, |wb, _, cx| wb.toggle_waiting_draft(cx))),
            );
        }
        // A turn that runs says so at its end in the feed.
        let turning = session.turns.last().is_some_and(|turn| turn.finished.is_none());
        let busy = session.job.as_ref().filter(|_| !turning);
        let status = match busy {
            _ if session.reviewing() => Some("Review in progress".to_owned()),
            _ if session.loading => Some("Loading…".to_owned()),
            Some(_) if session.stopped() => Some("Stopping…".to_owned()),
            Some(job) => Some(job.label.clone()),
            None => None,
        };
        rows.extend(status.map(|status| div().flex_none().text_color(muted).text_size(px(12.)).truncate().child(status)));
        rows
    }

    pub(super) fn agent_composer(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let chat = &self.agent_chat;
        let session = chat.active();
        let focused = chat.input_focus.is_focused(window);
        let (width, height) = self.agent_place();
        let one_line = height < SHORT && width >= NARROW;
        let resting = self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border"));
        let (lines, has_content) = if session.input.value.is_empty() { (0, false) } else { chat.input_view.agent_draft_layout() };
        // A long draft shows as much of itself as the panel can spare.
        let shown = lines.clamp(1, if height < SHORT { 2 } else { MAX_LINES });
        let placeholder = match (&session.root, session.sources.is_empty(), session.job.is_some()) {
            (.., true) => "Write the next message",
            (Some(_), ..) => "Describe a change, @ calls another agent",
            (None, false, _) => "Ask about your data, @ calls another agent",
            (None, true, _) => "Ask a question, @ calls another agent",
        };
        let text = div()
            .id("agents-input")
            .debug_selector(|| "agents-input".into())
            .flex()
            .flex_1()
            .min_w_0()
            .h(px(shown as f32 * LINE + if one_line { 10. } else { 6. }))
            .px(px(4.))
            .cursor_text()
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| wb.focus_agent_chat(window, cx)))
            .child(self.input_text(InputId::AgentChat, InputLook { password: false, focused, placeholder: Some(placeholder.into()) }, cx));
        let text = self.agent_field_drop(text, self.color("focusBorder"), cx);
        let tools = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(1.))
            .child(self.action_bar_item(TOOLS, "agents-context", self.agent_field_tool("agents-context", "add", "Add Context", cx, Self::pick_agent_context), cx))
            .child(self.action_bar_item(TOOLS, "agents-image", self.agent_field_tool("agents-image", "file-media", "Attach Image", cx, Self::pick_agent_image), cx))
            .child(self.action_bar_item(TOOLS, "agents-call", self.agent_field_tool("agents-call", "mention", "Call Another Agent", cx, Self::call_another_agent), cx));
        #[cfg(target_os = "macos")]
        let tools = tools.child(self.action_bar_item(TOOLS, "agents-dictate", self.agent_field_tool("agents-dictate", "mic", "Start Dictation", cx, Self::dictate_agent_prompt), cx));
        let who = self.agent_choice_button(width >= 380., cx);
        let send = self.agent_send(has_content, cx);
        let bar = self.action_bar(TOOLS, false, div(), cx).flex().flex_none().min_w_0().items_center();
        let field = div()
            .flex()
            .flex_col()
            .flex_none()
            .min_w_0()
            .rounded(px(14.))
            .bg(self.field_fill(focused))
            .border_1()
            .border_color(self.field_border(focused, None, resting))
            .children(self.agent_attachments(window, cx).map(|row| row.px(px(8.)).pt(px(8.))));
        let field = match one_line {
            true => field.child(bar.items_end().gap(px(6.)).p(px(6.)).child(tools).child(text).child(who).children(send)),
            false => field
                .child(div().flex().flex_none().px(px(8.)).pt(px(9.)).child(text))
                .child(bar.gap(px(4.)).px(px(6.)).pb(px(6.)).pt(px(4.)).child(tools).child(div().flex_1()).child(who).children(send)),
        };
        let completions = if focused { self.agent_mention_list(cx) } else { None };
        let rows = div()
            .id("agents-composer")
            .overflow_y_scroll()
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(5.))
            .px(px(8.))
            .pt(px(6.))
            .pb(px(8.))
            .children(self.agent_field_rows(cx))
            .children(completions)
            .children(self.agent_mention_label())
            .child(field);
        div().flex().flex_col().min_h_0().min_w_0().child(rows)
    }
}

/// `9.1 MB` as a person reads a size.
fn bytes(count: usize) -> String {
    match count {
        0..1000 => format!("{count} B"),
        1000..1_000_000 => format!("{} KB", count / 1000),
        _ => format!("{:.1} MB", count as f64 / 1e6),
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::islands::tests::{Folder, click, shown};
    use super::super::review::tests::{answer, asked, chat, done, last, says};
    use super::*;

    #[test]
    fn a_size_reads_short() {
        assert_eq!([12, 48_300, 9_140_000].map(bytes), ["12 B", "48 KB", "9.1 MB"]);
    }

    #[gpui::test]
    fn a_message_written_meanwhile_goes_out_after_the_answer(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-waits");
        let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Hello", "Hi", None)], cx);
        let waits = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().waits);
        cx.simulate_input("first");
        cx.simulate_keystrokes("enter");
        cx.simulate_input("second");
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(waits(cx) && asked(&wb, cx) == 1 && shown(cx, "agents-waits").is_some());
        cx.simulate_input("!");
        assert!(!waits(cx), "the words changed");
        click("agents-send-later", cx);
        assert!(waits(cx));
        answer(&wb, says("One"), Ok(()), cx);
        assert_eq!(asked(&wb, cx), 2);
        last(&wb, cx, |request| assert!(request.prompt.contains("One") && request.prompt.ends_with("second!")));
        assert!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.is_empty()));
        // What failed is looked at first.
        cx.simulate_input("third");
        cx.simulate_keystrokes("enter");
        answer(&wb, Vec::new(), Err("Codex: no"), cx);
        assert!(!waits(cx) && asked(&wb, cx) == 2 && wb.read_with(cx, |wb, _| wb.agent_chat.input().value == "third"));
    }

    #[gpui::test]
    fn a_waiting_message_lets_every_named_agent_answer_first(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-waits-relay");
        let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
        for text in ["@claude @codex hi", "next"] {
            cx.simulate_input(text);
            cx.simulate_keystrokes("enter");
            cx.run_until_parked();
        }
        answer(&wb, says("One"), Ok(()), cx);
        assert_eq!(asked(&wb, cx), 2);
        last(&wb, cx, |request| assert!(request.prompt.contains("Give your own view")));
        answer(&wb, says("Two"), Ok(()), cx);
        assert_eq!(asked(&wb, cx), 3);
        last(&wb, cx, |request| assert!(request.prompt.ends_with("User: next")));
        // A failure on the way keeps it for the user.
        answer(&wb, says("Fine"), Ok(()), cx);
        for text in ["@claude @codex again", "after"] {
            cx.simulate_input(text);
            cx.simulate_keystrokes("enter");
            cx.run_until_parked();
        }
        answer(&wb, Vec::new(), Err("Claude Code: no"), cx);
        wb.update(cx, |wb, cx| {
            let session = wb.agent_chat.active_mut();
            assert!(!session.waits && session.relay.is_some() && session.input.value == "after");
            session.input = InputBox::default();
            session.relay = None;
            cx.notify();
        });
        let count = asked(&wb, cx);
        cx.simulate_input("now");
        cx.simulate_keystrokes("enter");
        // Under an open page nothing goes out unseen.
        cx.simulate_input("later");
        cx.simulate_keystrokes("enter");
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().detail = Some(Attachment::default()));
        answer(&wb, says("Three"), Ok(()), cx);
        assert!(asked(&wb, cx) == count + 1 && super::super::review::tests::notice(&wb, cx).starts_with("The answer is there"));
    }
}
