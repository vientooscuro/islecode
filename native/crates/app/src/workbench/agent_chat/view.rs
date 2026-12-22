use super::super::{HoverContent, HoverOptions, list_scroll::ListId, markdown_view::MarkdownStyle};
use super::*;
use gpui::{AnyElement, Div, FontWeight, MouseButton, Role, Stateful, list};

pub(super) const DETAIL: &str = "isle-agent-detail";
/// The height of every control in the header and of every chip.
pub(super) const CONTROL: f32 = 24.;
const ROW_PADDING: f32 = 8.;
const MAX_INLINE: usize = 16 * 1024;

impl Workbench {
    pub(super) fn agent_icon(
        &self,
        id: &'static str,
        icon: &str,
        label: &'static str,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static,
    ) -> Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::Button)
            .aria_label(label)
            .flex_none()
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .child(self.hover_target(id, HoverContent::Text(label.into()), HoverOptions::element()))
            .child(self.icon(icon, CONTROL, 15., self.foreground_or("foreground")))
            .on_click(cx.listener(move |wb, _, window, cx| {
                action(wb, window, cx);
                cx.notify();
            }))
    }

    /// The icon of a dropped file or folder, the file icon theme's for a file.
    fn agent_path_icon(&self, name: &str, kind: PathKind, foreground: gpui::Rgba) -> Div {
        let themed = self.file_icons.as_ref().filter(|_| kind == PathKind::File).and_then(|icons| {
            let path = Path::new(name);
            icons.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 13., 22., foreground)
        });
        themed.unwrap_or_else(|| self.icon(if kind == PathKind::Folder { "folder" } else { "file" }, 22., 14., foreground))
    }

    /// The icon of attached text, by the label its source gave it.
    fn agent_context_icon(&self, label: &str, foreground: gpui::Rgba) -> Div {
        let (kind, name) = label.split_once(" · ").unwrap_or((label, ""));
        let icon = match kind {
            "Editor" | "File" => return self.agent_path_icon(name, PathKind::File, foreground),
            "Problems" => "warning",
            "Output" => "output",
            "Editor Selection" => "list-selection",
            _ if kind.starts_with("Git ") => "diff",
            _ if kind.starts_with("Terminal") => "terminal",
            _ => "note",
        };
        self.icon(icon, 18., 14., foreground)
    }

    fn agent_header(&self, cx: &mut Context<Self>) -> Div {
        let chat = &self.agent_chat;
        let session = chat.active();
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let hover = self.color("toolbar.hoverBackground");
        let radius = px(self.ui_radius(4.));
        // Every control has one height and one text size, so the row has one baseline.
        let mut top = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap_x(px(6.))
            .gap_y(px(4.))
            .px(px(8.))
            .py(px(4.))
            .text_size(px(12.))
            .line_height(px(CONTROL));
        let mut tabs = div()
            .id("agents-providers")
            .role(Role::TabList)
            .aria_label("Agent")
            .flex()
            .items_center()
            .flex_none()
            .h(px(CONTROL))
            .rounded(radius)
            .bg(hover)
            .p(px(2.));
        for (id, provider) in [("agents-codex", Provider::Codex), ("agents-claude", Provider::Claude)] {
            let selected = session.provider == provider;
            let name = provider_name(provider);
            tabs = tabs.child(
                self.debug_chip(id, name, selected, cx, move |wb, window, cx| {
                    wb.select_agent_provider(provider);
                    wb.selected_agent_changed(window, cx);
                })
                .role(Role::Tab)
                .aria_label(name)
                .aria_selected(selected)
                .h(px(CONTROL - 4.))
                .line_height(px(CONTROL - 4.))
                .text_size(px(12.))
                .rounded(px(self.ui_radius(2.)))
                .text_color(if selected { accent } else { muted }),
            );
        }
        let model = session.model.as_deref().unwrap_or("Default");
        top = top.child(tabs).child(
            div()
                .id("agents-model")
                .debug_selector(|| "agents-model".into())
                .role(Role::Button)
                .aria_label(format!("Select Model · {model}"))
                .flex()
                .min_w_0()
                .h(px(CONTROL))
                .items_center()
                .cursor_pointer()
                .pl(px(6.))
                .pr(px(2.))
                .rounded(radius)
                .max_w(px(155.))
                .text_color(muted)
                .hover(move |v| v.bg(hover))
                .child(div().min_w_0().truncate().child(model.to_owned()))
                .child(self.icon("chevron-down", 16., 12., muted))
                .on_click(cx.listener(|wb, _, window, cx| wb.pick_agent_model(window, cx))),
        );
        let current = chat.chats.iter().filter(|s| s.job.is_some() || s.unread).count();
        let untitled = session.turns.is_empty() && session.title.is_none() && session.root.is_none() && session.shared.is_none();
        let browsing = chat.browser.open;
        let (history_label, history_color) = if untitled || browsing {
            ("Chat History".to_owned(), if browsing { self.foreground_or("foreground") } else { muted })
        } else {
            (session.label(), self.foreground_or("foreground"))
        };
        let mut history = div()
            .id("agents-history")
            .debug_selector(|| "agents-history".into())
            .role(Role::Button)
            .aria_label("Switch Chat")
            .aria_expanded(browsing)
            .when(browsing, |button| button.bg(hover))
            .min_w_0()
            .h(px(CONTROL))
            .flex()
            .items_center()
            .gap(px(2.))
            .pl(px(2.))
            .pr(px(6.))
            .cursor_pointer()
            .rounded(radius)
            .text_color(history_color)
            .hover(move |v| v.bg(hover))
            .on_click(cx.listener(|wb, _, window, cx| wb.toggle_agent_history(window, cx)))
            .child(self.icon("history", 20., 14., muted))
            .child(div().min_w_0().truncate().child(history_label));
        if current > 0 {
            history = history.child(
                div()
                    .flex_none()
                    .ml(px(4.))
                    .rounded(px(8.))
                    .px(px(5.))
                    .text_size(px(11.))
                    .line_height(px(16.))
                    .text_color(self.foreground_or("badge.foreground"))
                    .bg(self.color("badge.background"))
                    .child(current.to_string()),
            );
        }
        // In a side bar the chat and its buttons take the next row together.
        let chat_row = div()
            .flex()
            .flex_1()
            .flex_basis(px(200.))
            .min_w_0()
            .items_center()
            .gap(px(2.))
            .child(div().flex().flex_1().min_w_0().child(history))
            .child(self.agent_icon("agents-new", "add", "New Chat", cx, |wb, window, cx| wb.new_agent_chat(window, cx)))
            .child(self.agent_icon("agents-task", "git-branch", "New Worktree Task", cx, |wb, window, cx| {
                wb.new_agent_task(window, cx)
            }))
            .child(self.agent_icon("agents-manage", "ellipsis", "Manage Chat", cx, |wb, window, cx| {
                wb.manage_agent_chat(window, cx)
            }));
        top = top.child(chat_row);
        let mut header = div()
            .flex()
            .flex_col()
            .flex_none()
            .border_b_1()
            .border_color(self.color("panel.border"))
            .child(top);
        if let Some(link) = &session.shared {
            let name = link.root.file_name().unwrap_or_default().to_string_lossy();
            let state = if session.project_preview() { "Preview" } else { "Shared" };
            header = header.child(
                div()
                    .px_2()
                    .pb_1()
                    .truncate()
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(format!("{state} · {} · {name}", provider_name(session.provider))),
            );
        }
        if let Some(root) = &session.root {
            let name = root.file_name().unwrap_or_default().to_string_lossy();
            let branch = session.tree.as_ref().map(|t| &t.base[..8]).unwrap_or(&session.key[..8]);
            let mut task = div()
                .flex()
                .flex_wrap()
                .flex_none()
                .items_center()
                .gap_1()
                .px_2()
                .pb_1()
                .text_size(px(12.))
                .child(
                    div()
                        .id("agent-worktree")
                        .role(Role::Button)
                        .aria_label("Worktree Details")
                        .cursor_pointer()
                        .flex()
                        .min_w_0()
                        .items_center()
                        .text_color(muted)
                        .child(self.icon("git-branch", 18., 13., muted))
                        .child(div().truncate().child(format!("{name} · {branch}")))
                        .on_click(cx.listener(|wb, _, window, cx| wb.agent_tree_info(window, cx))),
                );
            if session.available() {
                task = task
                    .child(self.chip_button("agents-review", "Review Changes", true, cx, |wb, window, cx| wb.review_agent_task(window, cx)))
                    .child(self.chip_button("agents-build", "Build", false, cx, |wb, window, cx| wb.choose_agent_check(false, window, cx)))
                    .child(self.chip_button("agents-test", "Test", false, cx, |wb, window, cx| wb.choose_agent_check(true, window, cx)));
            }
            if let Some(report) = &session.report {
                task = task.child(
                    div()
                        .id("agents-report")
                        .role(Role::Button)
                        .aria_label("Show Last Check Output")
                        .text_color(accent)
                        .child(report.label.clone())
                        .cursor_pointer()
                        .on_click(cx.listener(|wb, _, _, cx| {
                            wb.show_agent_report();
                            cx.notify();
                        })),
                );
            }
            header = header.child(task);
        }
        header
    }

    fn agent_row(&self, index: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let session = self.agent_chat.active();
        let Some(turn) = session.turns.get(index) else {
            return div().into_any_element();
        };
        #[cfg(test)]
        self.agent_chat.drawn.set(self.agent_chat.drawn.get() + 1);
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let hover = self.color("toolbar.hoverBackground");
        let name = provider_name(session.provider);
        let question = turn.question.clone();
        let mut prompt = div().rounded(px(7.)).px_2().py_1().bg(self.color("input.background"));
        if question.len() > 1024 || question.lines().take(7).count() > 6 {
            let summary = question.lines().take(3).collect::<Vec<_>>().join("\n");
            prompt = prompt
                .child(format!("{}…", &summary[..summary.floor_char_boundary(512.min(summary.len()))]))
                .child(
                    div()
                        .id(("agent-question", index))
                        .text_color(accent)
                        .cursor_pointer()
                        .text_size(px(12.))
                        .child("Show Full Message")
                        .on_click(cx.listener(move |wb, _, _, cx| {
                            wb.agent_chat.active_mut().detail = Some(Attachment {
                                label: "Your Message".into(),
                                text: question.clone(),
                                ..Default::default()
                            });
                            cx.notify();
                        })),
                );
        } else {
            prompt = prompt.child(question);
        }
        let mut heading = div()
            .flex()
            .items_center()
            .gap_2()
            .text_size(px(12.))
            .text_color(muted)
            .child(div().text_color(accent).font_weight(FontWeight::SEMIBOLD).child(name));
        if let Some(model) = &turn.model {
            heading = heading.child(div().min_w_0().truncate().child(model.clone()));
        }
        if let Some((input, output)) = turn.usage {
            heading = heading.child(div().truncate().child(format!("{input} in · {output} out")));
        }
        if !turn.actions.is_empty() {
            heading = heading.child(
                div()
                    .id(("agent-steps", index))
                    .cursor_pointer()
                    .text_color(accent)
                    .child(format!("{} steps", turn.actions.len()))
                    .on_click(cx.listener(move |wb, _, _, cx| {
                        let session = wb.agent_chat.active_mut();
                        if let Some(turn) = session.turns.get(index) {
                            session.detail = Some(Attachment {
                                label: "Agent Steps".into(),
                                text: turn.actions.join("\n").into(),
                                ..Default::default()
                            });
                            cx.notify();
                        }
                    })),
            );
        }
        heading = heading.child(div().flex_1());
        if turn.replacement.is_some() {
            heading = heading.child(
                div()
                    .id(("preview-agent", index))
                    .role(Role::Button)
                    .aria_label("Preview in Selection")
                    .cursor_pointer()
                    .text_color(accent)
                    .child("Preview in Selection")
                    .on_click(cx.listener(move |wb, _, window, cx| wb.preview_agent_replacement(index, window, cx))),
            );
        }
        let answer = turn.finished.clone().unwrap_or_else(|| SharedString::from(turn.answer.clone()));
        if !answer.is_empty() {
            let text = answer.clone();
            heading = heading.child(
                div()
                    .id(("open-agent-answer", index))
                    .debug_selector(move || format!("agents-answer-{index}"))
                    .cursor_pointer()
                    .role(Role::Button)
                    .aria_label("Show Full Answer")
                    .hover(move |v| v.bg(hover))
                    .child(self.icon("screen-full", 20., 13., muted))
                    .on_click(cx.listener(move |wb, _, _, cx| {
                        wb.agent_chat.active_mut().detail = Some(Attachment {
                            label: format!("{name} · Answer"),
                            text: text.clone(),
                            ..Default::default()
                        });
                        cx.notify();
                    })),
            );
            let copy = answer.clone();
            heading = heading.child(
                div()
                    .id(("copy-answer", index))
                    .role(Role::Button)
                    .aria_label("Copy Answer")
                    .cursor_pointer()
                    .hover(move |v| v.bg(hover))
                    .child(self.icon("copy", 20., 13., muted))
                    .on_click(cx.listener(move |_, _, _, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(copy.to_string())))),
            );
        }
        let mut row = div().w_full().min_w_0().px_3().py(px(ROW_PADDING)).flex().flex_col().gap_1().child(prompt).child(heading);
        // The cards follow the prompt and the heading.
        if let Some(card) = turn.cards.iter().position(|card| self.agent_chat.reveal.get() == Some(card.id)) {
            row = self.agent_card_reveal(row, index, card + 2);
        }
        for card in &turn.cards {
            row = row.child(self.agent_card(card, super::card_view::Look::Chat, window, cx));
        }
        if turn.complete && answer.len() <= MAX_INLINE {
            let blocks = turn.markdown.get_or_init(|| {
                crate::markdown::parse_labeling_images(&crate::markdown::MarkdownString {
                    value: &answer,
                    is_trusted: &serde_json::Value::Null,
                    support_theme_icons: false,
                    support_html: false,
                })
            });
            let style = MarkdownStyle {
                font_size: 13.,
                line_height: 19.,
                foreground: self.foreground_or("foreground"),
                link_foreground: accent,
                code_foreground: None,
                code_background: Some(self.color("textCodeBlock.background")),
                // The virtual list can measure rows out of order. Full answers
                // have their own selectable surface outside this list.
                selectable: false,
                code_font: None,
                action_handler: Some(|wb, target, window, cx| {
                    if target.starts_with("https://") || target.starts_with("http://") {
                        use super::super::opener::{OpenOptions, Target};
                        drop(wb.open_link(Target::Text(target.to_owned()), OpenOptions::default(), window, cx));
                    }
                }),
            };
            row = row.child(self.markdown_blocks(&format!("agent-{}-{index}", session.key), blocks, style, "", cx));
        } else if answer.len() > MAX_INLINE {
            let limit = answer.floor_char_boundary(MAX_INLINE);
            let preview = if turn.finished.is_some() {
                format!("{}…\nOpen Full Answer to read the rest.", &answer[..limit])
            } else {
                super::attachments::tail(&answer, MAX_INLINE)
            };
            row = row.child(div().child(preview));
        } else if !answer.is_empty() {
            row = row.child(div().child(answer));
        }
        if let Some(checkpoint) = turn.checkpoint.as_ref().filter(|_| turn.finished.is_some()) {
            let (shown, restored) = (checkpoint.clone(), checkpoint.clone());
            let changes = self.chip_button("agents-turn-changes", "Show Changes of This Turn", false, cx, move |wb, window, cx| wb.show_turn_changes(shown.clone(), window, cx));
            let restore = self.chip_button("agents-turn-restore", "Restore...", false, cx, move |wb, window, cx| wb.restore_turn(restored.clone(), window, cx));
            let border = self.color("panel.border");
            let row_id = ("agent-checkpoint", index);
            row = row.child(div().id(row_id).flex().flex_wrap().gap_2().pt_1().children([changes, restore].map(|button| button.border_1().border_color(border))));
        }
        if !turn.complete && turn.finished.is_some() {
            row = row.child(div().text_color(muted).text_size(px(11.)).child("Incomplete · Excluded From Follow-Ups"));
        }
        row.into_any_element()
    }

    /// Keeps the newest card's header in a short panel: the list follows its end, where a tall card shows its foot.
    /// The user's own scroll ends it.
    fn agent_card_reveal(&self, row: Div, turn: usize, child: usize) -> Div {
        let (list, reveal) = (self.agent_chat.list.clone(), self.agent_chat.reveal.clone());
        row.on_children_prepainted(move |children, window, cx| {
            let (Some(first), Some(card)) = (children.first(), children.get(child)) else { return };
            let (row, card) = (first.top() - px(ROW_PADDING), card.top());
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

    fn agent_conversation(&self, window: &Window, cx: &mut Context<Self>) -> Div {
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
        div()
            .relative()
            .flex_1()
            .min_h_0()
            .overflow_hidden()
            .child(rows)
            .child(self.list_scroll_layer(ListId::AgentChat, cx))
    }

    pub(super) fn agent_detail(&self, title: String, text: SharedString, query: &[super::query_view::Block], window: &Window, cx: &mut Context<Self>) -> Div {
        self.text_selection.begin(DETAIL);
        let content = if query.is_empty() {
            let content = gpui::StyledText::new(text.clone());
            let selection = self.selectable_text(DETAIL, content.layout(), text.clone(), "");
            div().relative().child(selection).child(content)
        } else {
            self.agent_query_blocks(DETAIL, query, window)
        };
        let preview = self
            .agent_chat
            .active()
            .attachments
            .iter()
            .find(|item| item.label == title && item.text.as_ptr() == text.as_ptr())
            .and_then(|item| item.image.clone());
        let body = div()
            .id("agents-detail-body")
            .children(preview.map(|image| gpui::img(image).w_full().h(px(220.))))
            .px_3()
            .py_1()
            .text_size(px(12.))
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx))
            .child(content);
        let body = self.text_selection_root(DETAIL, body, cx);
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex_none()
                    .px_2()
                    .py_1()
                    .text_color(self.foreground_or("textLink.foreground"))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(self.scrollable(DETAIL, None, body, cx).flex_1())
    }

    fn agent_permission(&self, permission: &Approval, window: &Window, cx: &mut Context<Self>) -> Div {
        let session = self.agent_chat.active();
        let id = permission.id;
        let key = session.key.clone();
        let mut button = |button_id, label, allow, remember| {
            let key = key.clone();
            self.chip_button(button_id, label, false, cx, move |wb, _, cx| {
                wb.answer_agent_permission(&key, id, allow, remember, cx)
            })
        };
        let mut buttons = div()
            .flex()
            .items_center()
            .flex_wrap()
            .flex_none()
            .gap_1()
            .p_2()
            .child(button("agents-deny", "Deny", false, false))
            .child(button("agents-allow", "Allow Once", true, false));
        if permission.read_only {
            buttons = buttons.child(button("agents-allow-reads", "Allow Reads This Turn", true, true));
        }
        buttons = buttons.child(self.chip_button("agents-stop", "Stop", false, cx, |wb, _, cx| wb.stop_active_agent(cx)));
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(self.agent_detail(format!("Approval Required · {}", permission.title), permission.detail.clone(), &[], window, cx))
            .child(buttons)
    }

    fn agent_composer(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        const HEIGHT: f32 = 40.;
        const TOOL_SIZE: f32 = 28.;
        let chat = &self.agent_chat;
        let session = chat.active();
        let busy = session.job.is_some();
        let focused = chat.input_focus.is_focused(window);
        let muted = self.foreground_or("descriptionForeground");
        let mut footer = div()
            .id("agents-composer")
            .overflow_y_scroll()
            .min_h_0()
            .flex()
            .flex_col()
            .gap_1()
            .px(px(8.))
            .py(px(6.));
        if let Some(message) = &session.notice {
            footer = footer.child(
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap_1()
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(div().min_w_0().flex_1().child(message.clone()))
                    .when(session.can_reconnect(), |row| {
                        row.child(
                            self.chip_button("agents-reconnect", "Reconnect", true, cx, |wb, window, cx| wb.reconnect_agent_source(window, cx))
                                .role(Role::Button)
                                .aria_label("Reconnect"),
                        )
                    })
                    .child(self.agent_icon("agents-dismiss", "close", "Dismiss", cx, |wb, _, _| wb.agent_chat.active_mut().notice = None)),
            );
        }
        let hover = self.color("toolbar.hoverBackground");
        let outline = self.color("contrastActiveBorder");
        let foreground = self.foreground_or("foreground");
        // As in chatInputPart.ts, attachments belong above the editor.
        if !session.attachments.is_empty() || !session.sources.is_empty() || session.connecting.is_some() {
            let mut files = div()
                .id("agents-attachments")
                // Three rows of chips leave the message field in a short panel.
                .max_h(px(CONTROL * 3. + 8.))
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
                let label: SharedString = match item.path {
                    Some(_) => item.label.clone().into(),
                    None => format!("{} · {} B", item.label, item.image.as_ref().map_or(item.text.len(), |image| image.bytes.len())).into(),
                };
                let icon = match item.path {
                    Some(kind) => Some(self.agent_path_icon(&item.label, kind, foreground)),
                    None if item.image.is_some() => None,
                    None => Some(self.agent_context_icon(&item.label, foreground)),
                };
                let title = div()
                    .min_w_0()
                    .truncate()
                    .text_ellipsis_middle()
                    .child(label.clone())
                    .map(|title| match item.path {
                        Some(_) => title.child(self.hover_target(("agents-attachment", index), HoverContent::Text(item.text.to_string()), HoverOptions::element())),
                        None => title.child(self.cut_off_text_hover(("agents-attachment", index), label.clone(), HoverOptions::element())),
                    });
                files = files.child(
                    self.agent_chip()
                        .child(
                            div()
                                .id(("agents-attachment", index))
                                .role(Role::Button)
                                .aria_label(label)
                                .min_w_0()
                                .max_w(px(200.))
                                .cursor_pointer()
                                .flex()
                                .items_center()
                                .gap_1()
                                .children(icon)
                                .children(item.image.iter().map(|image| gpui::img(image.clone()).size(px(18.)).flex_none()))
                                .child(title)
                                .on_click(cx.listener(move |wb, _, _, cx| {
                                    let s = wb.agent_chat.active_mut();
                                    if let Some(item) = s.attachments.get(index) {
                                        s.detail = Some(Attachment {
                                            label: item.label.clone(),
                                            text: item.text.clone(),
                                            ..Default::default()
                                        });
                                    }
                                    cx.notify();
                                })),
                        )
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
                                .on_click(cx.listener(move |wb, _, _, cx| {
                                    let items = &mut wb.agent_chat.active_mut().attachments;
                                    if index < items.len() {
                                        items.remove(index);
                                        cx.notify();
                                    }
                                })),
                        ),
                );
            }
            footer = footer.child(files);
        }
        if session.loading || busy || session.reviewing() {
            let status = if session.reviewing() {
                "Review in progress"
            } else if session.loading {
                "Loading…"
            } else if session.stopped() {
                "Stopping…"
            } else {
                &session.job.as_ref().unwrap().label
            };
            footer = footer.child(div().flex_none().text_color(muted).text_size(px(12.)).truncate().child(status.to_owned()));
        }
        let high_contrast = self.theme.kind.is_high_contrast();
        let background = self.color("input.background");
        let border = self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border"));
        let resting_border = border;
        let border = if !focused {
            border
        } else if high_contrast {
            self.color("focusBorder")
        } else {
            crate::theme::color_mix(self.color("focusBorder"), 0.65, border)
        };
        let (rows, has_content) = if session.input.value.is_empty() {
            (0, false)
        } else {
            chat.input_view.agent_draft_layout()
        };
        let placeholder = match (&session.root, session.sources.is_empty()) {
            (Some(_), _) => "Describe a change",
            (None, false) => "Ask about your data",
            (None, true) => "Ask a question",
        };
        let input = div()
            .id("agents-input")
            .debug_selector(|| "agents-input".into())
            .flex()
            .flex_1()
            .min_w_0()
            .h(px(if rows > 1 { 58. } else { HEIGHT }))
            .rounded(px(HEIGHT / 2.))
            .bg(background)
            .border_1()
            .border_color(border)
            .px(px(14.))
            .py(px(7.))
            .cursor_text()
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| wb.focus_agent_chat(window, cx)))
            .child(self.input_text(
                InputId::AgentChat,
                InputLook {
                    password: false,
                    focused,
                    placeholder: Some(placeholder.into()),
                },
                cx,
            ));
        let input = self.agent_field_drop(input, self.color("focusBorder"), cx);
        let tool = |id: &'static str, icon: &str, label: &'static str, action: fn(&mut Self, &mut Window, &mut Context<Self>)| {
            div()
                .id(id)
                .debug_selector(move || id.into())
                .role(Role::Button)
                .aria_label(label)
                .flex_none()
                .rounded_full()
                .cursor_pointer()
                .border_1()
                .border_color(gpui::transparent_black())
                .hover(move |button| button.bg(hover).border_color(outline))
                .child(self.icon(icon, TOOL_SIZE - 2., 16., foreground))
                .child(self.hover_target(id, HoverContent::Text(label.into()), HoverOptions::element()))
                .on_click(cx.listener(move |wb, _, window, cx| {
                    action(wb, window, cx);
                    cx.notify();
                }))
        };
        let tools = div()
            .flex()
            .flex_none()
            .items_center()
            .h(px(HEIGHT))
            .rounded(px(HEIGHT / 2.))
            .bg(background)
            .border_1()
            .border_color(resting_border)
            .px(px(5.))
            .gap(px(2.))
            .child(tool("agents-context", "attach", "Add Context", Self::pick_agent_context))
            .child(tool("agents-image", "file-media", "Attach Image", Self::pick_agent_image));
        #[cfg(target_os = "macos")]
        let tools = tools.child(tool("agents-dictate", "mic", "Start Dictation", Self::dictate_agent_prompt));
        // Only the tools can wrap to a separate row in a narrow side bar.
        let mut message = div().flex().flex_1().flex_basis(px(240.)).min_w_0().items_end().gap(px(8.)).child(input);
        if !session.loading && !session.reviewing() && (busy || session.history_status().is_none()) {
            let enabled = if busy {
                !session.stopped()
            } else {
                chat.input_view.marked.is_none() && has_content
            };
            let (label, icon, size, tooltip) = if busy {
                ("Stop", "debug-stop", 16., "Stop")
            } else {
                ("Send", "send", 20., "Send (Enter) · New Line (Shift+Enter)")
            };
            let button_background = self.color("button.background");
            let (fill, ink) = if enabled {
                (button_background, self.foreground_or("button.foreground"))
            } else if high_contrast {
                (background, self.foreground_or("disabledForeground"))
            } else {
                (
                    crate::theme::color_mix(button_background, 0.35, background),
                    self.foreground_or("input.foreground"),
                )
            };
            let button_hover = self.color("button.hoverBackground");
            let button_border = self.color("button.border");
            message = message.child(
                div()
                    .id("agents-submit")
                    .debug_selector(|| "agents-submit".into())
                    .role(Role::Button)
                    .aria_label(label)
                    .aria_disabled(!enabled)
                    .when(!busy, |button| button.aria_keyshortcuts("Enter").aria_description("Shift+Enter for a new line"))
                    .flex_none()
                    .size(px(HEIGHT))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .border_1()
                    .border_color(button_border)
                    .bg(fill)
                    .when(enabled, |button| {
                        button
                            .cursor_pointer()
                            .hover(move |button| button.bg(button_hover).border_color(if high_contrast { outline } else { button_border }))
                            .on_click(cx.listener(move |wb, _, window, cx| {
                                if busy {
                                    wb.stop_active_agent(cx);
                                } else if wb.agent_chat.active().available() {
                                    wb.send_agent_message(cx);
                                    wb.focus_agent_chat(window, cx);
                                }
                            }))
                    })
                    .child(self.icon(icon, size, size, ink))
                    .child(self.hover_target("agents-submit", HoverContent::Text(tooltip.into()), HoverOptions::element())),
            );
        }
        let row = div().flex().flex_none().flex_wrap().items_end().gap(px(6.)).child(tools).child(message);
        div().flex().flex_col().min_h_0().min_w_0().child(footer.child(row))
    }

    pub(super) fn agent_panel(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        if self.agent_chat.active().pending_history {
            let entity = cx.weak_entity();
            cx.defer(move |cx| {
                let _ = entity.update(cx, |wb, cx| {
                    wb.load_agent_history();
                    cx.notify();
                });
            });
        }
        let session = self.agent_chat.active();
        let current = session
            .job
            .as_ref()
            .and_then(|job| job.permission.as_ref())
            .map(|p| p.id)
            .or_else(|| session.detail.as_ref().map(|_| 0))
            .map(|id| (session.key.clone(), id));
        if self.agent_chat.detail_page != current {
            self.text_selection.collapse_in(DETAIL);
            self.scrollable_handle(DETAIL).set_offset(gpui::point(px(0.), px(0.)));
            self.agent_chat.detail_page = current;
        }
        let session = self.agent_chat.active();
        let panel = div()
            .size_full()
            .min_w_0()
            .flex()
            .flex_col()
            .text_size(px(13.))
            .line_height(px(19.))
            .child(self.agent_header(cx));
        if self.agent_chat.browser.open {
            return panel.child(self.agent_history(window, cx));
        }
        if let Some(request) = session.job.as_ref().and_then(|j| j.permission.as_ref()) {
            return panel.child(match &request.reply {
                Answer::File(_) => self.agent_permission(request, window, cx),
                Answer::Query(pending) => self.agent_query_permission(request, pending, window, cx),
                Answer::Change(change) => self.agent_change_permission(request, change, window, cx),
            });
        }
        if let Some(detail) = &session.detail {
            let text = detail.text.clone();
            return panel.child(self.agent_detail(detail.label.clone(), text.clone(), &detail.query, window, cx)).child(
                div()
                    .flex()
                    .flex_none()
                    .p_2()
                    .gap_2()
                    .child(self.chip_button("agents-back", "Back to Chat", true, cx, |wb, window, cx| {
                        wb.dismiss_agent_overlay(window, cx);
                    }))
                    .child(self.chip_button("agents-copy-detail", "Copy", false, cx, move |_, _, cx| {
                        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text.to_string()))
                    })),
            );
        }
        let panel = panel.child(self.agent_conversation(window, cx)).child(self.agent_composer(window, cx));
        self.agent_drop_area(panel, cx)
    }
}
