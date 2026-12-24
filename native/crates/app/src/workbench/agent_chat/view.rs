use super::super::{HoverContent, HoverOptions, markdown_view::MARKDOWN_TEXTS};
use super::actions::BAR;
use super::answer::Prose;
use super::*;
use gpui::{Div, FontWeight, MouseButton, Role, Stateful};

pub(super) const DETAIL: &str = "isle-agent-detail";
/// The height of every control in the header and of every chip of text.
pub(super) const CONTROL: f32 = 24.;
/// Under this width a query to decide on takes the place of the messages.
pub(super) const NARROW: f32 = 560.;
/// Under this height the messages need the room more than a long draft.
pub(super) const SHORT: f32 = 420.;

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
            .items_center()
            .gap(px(6.))
            .px(px(8.))
            .py(px(4.))
            .text_size(px(12.))
            .line_height(px(CONTROL));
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
        top = top.child(div().flex().flex_1().min_w_0().child(history)).child(buttons);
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
