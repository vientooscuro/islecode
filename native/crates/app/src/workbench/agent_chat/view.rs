use super::super::{HoverContent, HoverOptions, markdown_view::MARKDOWN_TEXTS};
use super::actions::{BAR, TOOLS};
use super::answer::{Prose, provider_icon};
use super::*;
use gpui::{Div, FontWeight, MouseButton, Role, Stateful};

pub(super) const DETAIL: &str = "isle-agent-detail";
/// The height of every control in the header and of every chip.
pub(super) const CONTROL: f32 = 24.;
/// Under this width the header has two rows.
const NARROW: f32 = 560.;
/// Under this height the messages need the room more than a long draft.
const SHORT: f32 = 420.;
const DRAFT_LINE: f32 = 19.;
const MAX_DRAFT_LINES: usize = 7;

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
    pub(super) fn agent_path_icon(&self, name: &str, kind: PathKind, foreground: gpui::Rgba) -> Div {
        let themed = self.file_icons.as_ref().filter(|_| kind == PathKind::File).and_then(|icons| {
            let path = Path::new(name);
            icons.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 13., 22., foreground)
        });
        themed.unwrap_or_else(|| self.icon(if kind == PathKind::Folder { "folder" } else { "file" }, 22., 14., foreground))
    }

    /// The icon of attached text, by the label its source gave it.
    pub(super) fn agent_context_icon(&self, label: &str, foreground: gpui::Rgba) -> Div {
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
        let mut top = self
            .action_bar(BAR, false, div(), cx)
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
        for provider in self.agent_providers() {
            let id = match provider {
                Provider::Codex => "agents-codex",
                Provider::Claude => "agents-claude",
                Provider::Cursor => "agents-cursor",
                Provider::Local => "agents-local",
            };
            let selected = session.provider == provider;
            let name = provider_name(provider);
            tabs = tabs.child(
                div()
                    .id(id)
                    .debug_selector(move || id.into())
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .px(px(8.))
                    .cursor_pointer()
                    .whitespace_nowrap()
                    .when(selected, |tab| tab.bg(self.color("editor.background")).font_weight(FontWeight::SEMIBOLD))
                    .when(!selected, |tab| tab.hover(move |tab| tab.bg(hover)))
                    .on_click(cx.listener(move |wb, _, window, cx| {
                        wb.select_agent_provider(provider);
                        wb.selected_agent_changed(window, cx);
                        cx.notify();
                    }))
                    .child(self.icon(provider_icon(provider), 14., 13., if selected { self.agent_tint(provider) } else { muted }))
                    .child(name)
                .role(Role::Tab)
                .aria_label(name)
                .aria_selected(selected)
                .h(px(CONTROL - 4.))
                .line_height(px(CONTROL - 4.))
                .text_size(px(12.))
                .rounded(px(self.ui_radius(2.)))
                .text_color(if selected { self.foreground_or("foreground") } else { muted }),
            );
        }
        let model = self.agent_model_label(session);
        let effort = self.agent_effort_label(session);
        let enabled = session.available();
        let picking = self.quick_inputs.current().and_then(|input| input.popover).is_some_and(|popover| popover.anchor == Some((BAR, "agents-model")));
        // In a side bar the agents and the buttons take the first row, the model and the chat the second.
        let narrow = self.agent_place().0 < NARROW;
        let model = self.action_bar_item(
            BAR,
            "agents-model",
            div()
                .id("agents-model")
                .debug_selector(|| "agents-model".into())
                .role(Role::Button)
                .aria_label(match &effort {
                    Some(effort) => format!("Select Model · {model} · {effort} Reasoning"),
                    None => format!("Select Model · {model}"),
                })
                .aria_expanded(picking)
                .aria_disabled(!enabled)
                .flex()
                .min_w_0()
                .h(px(CONTROL))
                .items_center()
                .gap(px(5.))
                .pl(px(8.))
                .pr(px(3.))
                .rounded(radius)
                .max_w(px(230.))
                .when(picking, |v| v.bg(hover))
                .when(enabled, |v| v.cursor_pointer().hover(move |v| v.bg(hover)))
                .child(div().min_w_0().truncate().child(model))
                .children(effort.map(|effort| div().flex_none().text_color(muted).child(effort)))
                .child(self.icon("chevron-down", 16., 12., muted))
                .on_click(cx.listener(|wb, _, window, cx| wb.pick_agent_model(window, cx))),
            cx,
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
        let buttons = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(2.))
            .child(self.action_bar_item(
                BAR,
                "agents-new",
                self.agent_icon("agents-new", "add", "New Chat", cx, |wb, window, cx| wb.new_agent_chat(window, cx)),
                cx,
            ))
            .child(self.action_bar_item(
                BAR,
                "agents-task",
                self.agent_icon("agents-task", "git-branch", "New Worktree Task", cx, |wb, window, cx| wb.new_agent_task(window, cx)),
                cx,
            ))
            .child(self.action_bar_item(
                BAR,
                "agents-manage",
                self.agent_icon("agents-manage", "ellipsis", "Manage Chat", cx, |wb, window, cx| wb.manage_agent_chat(window, cx)),
                cx,
            ));
        let chat = div().flex().flex_1().min_w_0().child(history);
        top = match narrow {
            true => top
                .child(div().flex().w_full().min_w_0().items_center().child(tabs).child(div().flex_1()).child(buttons))
                .child(div().flex().w_full().min_w_0().items_center().gap(px(4.)).child(model).child(chat)),
            false => top.child(tabs).child(model).child(chat).child(buttons),
        };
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
                        .flex_1()
                        .min_w_0()
                        .items_center()
                        .text_color(muted)
                        .child(self.icon("git-branch", 18., 13., muted))
                        .child(div().min_w_0().truncate().child(format!("{name} · {branch}")))
                        .on_click(cx.listener(|wb, _, window, cx| wb.agent_tree_info(window, cx))),
                );
            if session.available() {
                task = task
                    .child(self.chip_button("agents-review", "Review Changes", true, cx, |wb, window, cx| wb.review_agent_task(window, cx)))
                    .child(self.agent_icon("agents-build", "tools", "Run Build...", cx, |wb, window, cx| wb.choose_agent_check(false, window, cx)))
                    .child(self.agent_icon("agents-test", "beaker", "Run Tests...", cx, |wb, window, cx| wb.choose_agent_check(true, window, cx)));
            }
            if let Some(report) = &session.report {
                task = task.child(
                    div()
                        .id("agents-report")
                        .role(Role::Button)
                        .aria_label("Show Last Check Output")
                        .min_w_0()
                        .truncate()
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

    pub(super) fn agent_detail(&self, title: String, text: SharedString, query: &[super::query_view::Block], detail: Option<&Attachment>, window: &Window, cx: &mut Context<Self>) -> Div {
        let blocks = detail.and_then(|detail| detail.blocks.as_deref());
        let surface = if blocks.is_some() { MARKDOWN_TEXTS } else { DETAIL };
        self.text_selection.begin(surface);
        let content = if let Some(blocks) = blocks {
            // The texts of Markdown are a surface of their own, which `agent_answer_page` begins.
            let prose = Prose {
                size: 13.5,
                line: 21.,
                color: self.foreground_or("foreground"),
                selectable: true,
                inserts: true,
            };
            self.agent_prose("agents-detail-answer", blocks, prose, window, cx)
        } else if query.is_empty() {
            let content = gpui::StyledText::new(text.clone());
            let selection = self.selectable_text(DETAIL, content.layout(), text.clone(), "");
            div().relative().child(selection).child(content)
        } else {
            self.agent_query_blocks(DETAIL, query, window)
        };
        let body = div()
            .id("agents-detail-body")
            .children(detail.and_then(|detail| detail.image.clone()).map(|image| gpui::img(image).w_full().h(px(360.)).object_fit(gpui::ObjectFit::ScaleDown)))
            .px_3()
            .py_1()
            .text_size(px(12.))
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx))
            .child(content);
        let body = self.text_selection_root(surface, body, cx);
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

    /// An answer to a request of the agent. The one that goes on is filled.
    pub(super) fn agent_answer_button(&self, id: &'static str, label: &'static str, primary: bool, cx: &mut Context<Self>, clicked: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> Stateful<Div> {
        const SIZE: f32 = 28.;
        let (fill, hover, ink) = match primary {
            true => (self.color("button.background"), self.color("button.hoverBackground"), self.foreground_or("button.foreground")),
            false => (self.agent_fill(0.08), self.agent_fill(0.14), self.foreground_or("foreground")),
        };
        let border = self.theme.color("contrastBorder").unwrap_or(gpui::transparent_black().into());
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::Button)
            .aria_label(label)
            .flex_none()
            .h(px(SIZE))
            .px(px(self.button_padding(10., SIZE)))
            .rounded(px(self.button_radius(6.)))
            .border_1()
            .border_color(border)
            .flex()
            .items_center()
            .whitespace_nowrap()
            .cursor_pointer()
            .text_size(px(12.5))
            .line_height(px(16.))
            .font_weight(if primary { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
            .text_color(ink)
            .bg(fill)
            .hover(move |button| button.bg(hover))
            .child(label)
            .on_click(cx.listener(move |wb, _, window, cx| {
                clicked(wb, window, cx);
                cx.notify();
            }))
    }

    /// A file operation to decide on. The text is the escaped one of the request and is there to its last line.
    fn agent_permission(&self, permission: &Approval, height: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        let session = self.agent_chat.active();
        let id = permission.id;
        let key = session.key.clone();
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let mut button = |button_id, label, primary, allow, remember| {
            let key = key.clone();
            self.agent_answer_button(button_id, label, primary, cx, move |wb, _, cx| wb.answer_agent_permission(&key, id, allow, remember, cx))
        };
        let mut buttons = div()
            .flex()
            .items_center()
            .flex_wrap()
            .flex_none()
            .gap(px(6.))
            .p(px(10.))
            .child(button("agents-allow", "Allow Once", true, true, Remember::No))
            .child(button("agents-deny", "Deny", false, false, Remember::No));
        if permission.read_only {
            buttons = buttons
                .child(button("agents-allow-reads", "Allow Reads This Turn", false, true, Remember::Turn))
                .child(button("agents-allow-project", "Always in This Project", false, true, Remember::Project))
                .child(button("agents-allow-everyone", "Always for All Agents", false, true, Remember::Everyone));
        }
        let changed = |line: &str| line.starts_with("- ") || line.starts_with("+ ");
        let facts = permission.detail.lines().take_while(|line| !changed(line)).collect::<Vec<_>>().join("\n");
        let patch: String = permission.detail.lines().skip_while(|line| !changed(line)).map(|line| format!("{}{}\n", &line[..1], line.get(2..).unwrap_or_default())).collect();
        let (icon, note) = match &permission.step {
            Some(step) => (step.kind.icon(), self.agent_step_note(step)),
            None => ("question", None),
        };
        let body = div()
            .id("agents-permission-body")
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(12.))
            .pb(px(2.))
            .text_size(px(12.))
            .line_height(px(17.))
            .child(div().text_color(muted).child(facts))
            .when(!patch.is_empty(), |body| {
                body.child(
                    div()
                        .rounded(px(self.ui_radius(6.)))
                        .border_1()
                        .border_color(self.agent_line())
                        .overflow_hidden()
                        .bg(self.color("textCodeBlock.background"))
                        .child(self.agent_patch("agents-permission", &patch, None, usize::MAX, window)),
                )
            });
        div()
            .flex_none()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap(px(8.))
                    .px(px(12.))
                    .pt(px(10.))
                    .pb(px(6.))
                    .child(self.icon(icon, 20., 15., accent))
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(permission.title.clone()))
                    .children(note)
                    .child(self.agent_icon("agents-stop", "debug-stop", "Stop", cx, |wb, _, cx| wb.stop_active_agent(cx))),
            )
            .child(self.scrollable(DETAIL, None, body, cx).max_h(px(height)))
            .child(buttons)
    }

    /// A request of the agent on its own surface under the conversation, or in place of it where both do not fit.
    fn agent_request(&self, panel: Div, request: &Approval, window: &Window, cx: &mut Context<Self>) -> Div {
        let (width, height) = self.agent_place();
        let filled = matches!(request.reply, Answer::File(_));
        // A query is read as a whole before it runs, so in a side bar it takes the conversation's place.
        let tall = height >= SHORT && (filled || width >= NARROW);
        let room = (height * 0.62).min(520.);
        let content = match &request.reply {
            Answer::File(_) => self.agent_permission(request, if tall { room - 96. } else { (height - 190.).max(60.) }, window, cx),
            Answer::Query(pending) => self.agent_query_permission(request, pending, window, cx),
            Answer::Change(change) => self.agent_change_permission(request, change, window, cx),
        };
        if !tall {
            return panel.child(content);
        }
        panel.child(self.agent_conversation(window, cx)).child(
            div()
                .debug_selector(|| "agents-request".into())
                .flex_none()
                .flex()
                .flex_col()
                .when(!filled, |sheet| sheet.h(px(room)).pt(px(6.)))
                .mx(px(8.))
                .mb(px(8.))
                .rounded(px(self.ui_radius(10.)))
                .border_1()
                .border_color(self.agent_line())
                .bg(self.agent_fill(0.04))
                .overflow_hidden()
                .child(content),
        )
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
        footer = footer.children(self.agent_rounds_row(cx)).children(self.agent_several_row(cx));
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
                                            image: item.image.clone(),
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
        // A turn that runs says so at its end in the feed.
        let turning = session.turns.last().is_some_and(|turn| turn.finished.is_none());
        if session.loading || (busy && !turning) || session.reviewing() {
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
        let resting = self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border"));
        let border = self.field_border(focused, None, resting);
        let resting_border = self.field_border(false, None, resting);
        let background = self.field_fill(focused);
        let resting_background = self.field_fill(false);
        let (rows, has_content) = if session.input.value.is_empty() {
            (0, false)
        } else {
            chat.input_view.agent_draft_layout()
        };
        // A long draft shows as much of itself as the panel can spare.
        let shown = rows.min(if self.agent_place().1 < SHORT { 2 } else { MAX_DRAFT_LINES });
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
            .h(px(if shown > 1 { shown as f32 * DRAFT_LINE + 20. } else { HEIGHT }))
            .rounded(px(if shown > 2 { 16. } else { HEIGHT / 2. }))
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
        let tool_bar = self.action_bar(TOOLS, false, div(), cx);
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
        let tools = tool_bar
            .flex()
            .flex_none()
            .items_center()
            .h(px(HEIGHT))
            .rounded(px(HEIGHT / 2.))
            .bg(resting_background)
            .border_1()
            .border_color(resting_border)
            .px(px(5.))
            .gap(px(2.))
            .child(self.action_bar_item(TOOLS, "agents-context", tool("agents-context", "attach", "Add Context", Self::pick_agent_context), cx))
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
                (gpui::Rgba { a: 0.35, ..button_background }, self.foreground_or("input.foreground"))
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
                                    wb.submit_agent_draft(window, cx);
                                    wb.focus_agent_chat(window, cx);
                                }
                            }))
                    })
                    .child(self.icon(icon, size, size, ink))
                    .child(self.hover_target("agents-submit", HoverContent::Text(tooltip.into()), HoverOptions::element())),
            );
        }
        let row = div().flex().flex_none().flex_wrap().items_end().gap(px(6.)).child(tools).child(message);
        let completions = if focused { self.agent_mention_list(cx) } else { None };
        let footer = footer.children(completions).children(self.agent_mention_label());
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
            return self.agent_request(panel, request, window, cx);
        }
        if let Some(detail) = &session.detail {
            let text = detail.text.clone();
            return panel.child(self.agent_detail(detail.label.clone(), text.clone(), &detail.query, Some(detail), window, cx)).child(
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
