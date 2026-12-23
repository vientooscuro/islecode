//! Draws the tab: who works now, the sums of the period with a chart per day, and the period's sessions.
use super::{
    super::{
        HoverContent, HoverOptions,
        links::escape_markdown,
        agent_chat::{ChatRow, ChatState, provider_label},
    },
    model::{Entry, PROVIDERS, Period, State, Status, Sum, Tree, cost_text, count_text, duration_text},
    *,
};
use chrono::TimeZone;
use gpui::{ClickEvent, Div, FontWeight, MouseButton, MouseDownEvent, Rgba, Role, SharedString, Stateful, canvas, div, px};

pub(super) const PAGE: &str = "agent-activity-page";
const BAR: &str = "agent-activity-bar";
const PADDING: f32 = 24.;
const MAX_WIDTH: f32 = 1240.;
/// From this width the chart stands beside the sums and the rows have all their columns.
const WIDE: f32 = 860.;
const SUM_ROW: f32 = 28.;
const CHART: f32 = 148.;
/// The bars' share of the chart; the values and the days take the rest.
const BARS: f32 = 92.;
/// The width of one of a row's actions, of which it has four, and two more for a recorded turn.
const ACTION: f32 = 24.;
const GAP: f32 = 10.;
const GROUP: &str = "agent-activity-row";

/// The parts of the page from top to bottom. Each has a height of its own, so only the ones in view are built.
pub(super) enum Item {
    Header,
    Section(&'static str),
    Note(&'static str),
    Chat(ChatRow),
    /// An entry of the report.
    Now(usize, Status),
    Period,
    Sums { wide: bool },
    Chart,
    Columns,
    /// A session of the period.
    Session(usize),
}

impl Item {
    pub fn height(&self) -> f32 {
        match self {
            Item::Header => 60.,
            Item::Section(_) => 30.,
            Item::Note(_) => 40.,
            Item::Chat(_) | Item::Now(..) => 50.,
            Item::Period => 58.,
            // The columns' names, a row per agent and the total.
            Item::Sums { wide } => (SUM_ROW * (PROVIDERS.len() + 2) as f32).max(if *wide { CHART } else { 0. }) + 20.,
            Item::Chart => CHART + 20.,
            Item::Columns => 28.,
            Item::Session(_) => 30.,
        }
    }
}

pub(super) fn placed(items: &[Item]) -> impl Iterator<Item = (f32, &Item)> {
    items.iter().scan(0., |top, item| {
        let at = *top;
        *top += item.height();
        Some((at, item))
    })
}

/// What one row of either list shows.
struct RowLook {
    id: RowId,
    selector: String,
    aria: String,
    details: String,
    height: f32,
}

pub(in crate::workbench) fn agent_color(provider: Provider) -> &'static str {
    match provider {
        Provider::Claude => "charts.orange",
        Provider::Codex => "charts.blue",
        Provider::Cursor => "charts.purple",
        Provider::Local => "charts.green",
    }
}

fn state_look(state: State) -> (&'static str, &'static str) {
    match state {
        State::Waiting => ("bell-dot", "charts.yellow"),
        State::Stalled => ("warning", "charts.red"),
        State::Working => ("play-circle", "charts.green"),
        State::Idle => ("circle-outline", "descriptionForeground"),
        State::Finished => ("check", "descriptionForeground"),
    }
}

/// `main`, `fix-login`, or `review (fix-login)` where a linked worktree's folder and branch differ.
fn place_text(entry: &Entry, trees: &[Tree]) -> String {
    let tree = entry.place.and_then(|place| trees.get(place));
    let branch = entry.log.branch.as_deref().filter(|branch| *branch != "HEAD").or(tree.and_then(|tree| tree.branch.as_deref()));
    let folder = tree.filter(|tree| !tree.main || branch.is_none()).and_then(|tree| tree.path.file_name()).map(|name| name.to_string_lossy().into_owned());
    match (folder, branch) {
        (Some(folder), Some(branch)) if folder != branch => format!("{folder} ({branch})"),
        (Some(folder), _) => folder,
        (None, branch) => branch.unwrap_or("–").to_owned(),
    }
}

fn title_text(entry: &Entry) -> &str {
    entry.log.title.as_deref().unwrap_or("Untitled Session")
}

/// `14:32` today, `Mon 14:32` before.
fn time_text(time: i64, today: bool) -> String {
    let format = if today { "%H:%M" } else { "%a %H:%M" };
    chrono::Local.timestamp_opt(time, 0).earliest().map(|time| time.format(format).to_string()).unwrap_or_default()
}

fn day_text(day: i32, today: i32) -> String {
    if day == today {
        return "Today".into();
    }
    chrono::NaiveDate::from_num_days_from_ce_opt(day).map(|day| day.format("%a").to_string()).unwrap_or_default()
}

/// A hover of several lines. The text of a log is shown as it is, never as Markdown.
fn tooltip(lines: &str) -> HoverContent {
    let plain = |line: &str| escape_markdown(&line.replace('&', "&amp;")).replace("&nbsp;", " ").replace('<', "&lt;");
    let value = lines.lines().map(plain).collect::<Vec<_>>().join("  \n");
    HoverContent::Markdown(serde_json::json!({ "value": value, "isTrusted": false }))
}

impl Workbench {
    fn activity_period(&self) -> Option<&Period> {
        let board = self.agent_activity.board.as_ref()?;
        Some(if self.agent_activity.week { &board.week } else { &board.today })
    }

    pub(super) fn activity_items(&self) -> Vec<Item> {
        let wide = self.agent_activity.width.get() >= WIDE;
        let board = self.agent_activity.board.as_ref();
        let mut items = vec![Item::Header];
        items.extend(self.agent_activity_blocked().map(Item::Note));
        items.push(Item::Section("Now"));
        let first = items.len();
        // The panel knows its own chats' state; the log of a shared one adds the rest.
        let mut chats = self.activity_chats();
        let entries = board.map(|board| board.report.entries.as_slice()).unwrap_or_default();
        for (index, status) in board.into_iter().flat_map(|board| &board.current) {
            let entry = &entries[*index];
            let mut status = status.clone();
            if let Some(chat) = chats.iter().position(|chat| shows(chat, entry)).map(|chat| chats.remove(chat))
                && chat.state != ChatState::Idle
            {
                status.state = if chat.state == ChatState::Waiting { State::Waiting } else { State::Working };
                status.reason = "The Agents panel runs this chat.";
                status.step = chat.step.unwrap_or(status.step);
            }
            items.push(Item::Now(*index, status));
        }
        // A finished session's chat is history, not a second row.
        items.extend(chats.into_iter().filter(|chat| chat.state != ChatState::Idle || !entries.iter().any(|entry| shows(chat, entry))).map(Item::Chat));
        let state = |item: &Item| match item {
            Item::Now(_, status) => status.state,
            Item::Chat(chat) => chat_state(chat),
            _ => State::Finished,
        };
        items[first..].sort_by_key(state);
        if items.len() == first {
            items.push(Item::Note(match board {
                None if self.agent_activity_blocked().is_none() => "Reading the agents' logs…",
                Some(board) if board.report.more => "Reading the agents' logs…",
                _ => "No agent works on this project right now.",
            }));
        }
        let Some((board, period)) = board.zip(self.activity_period()) else { return items };
        if board.week.sessions.is_empty() {
            if !board.report.more && matches!(items[first], Item::Note(_)) {
                items[first] = Item::Note("No agent worked on this project in the last 7 days. Start Claude Code or Codex in its folder or a worktree to see it here.");
            }
            return items;
        }
        items.push(Item::Period);
        items.push(Item::Sums { wide });
        if !wide {
            items.push(Item::Chart);
        }
        match period.sessions.len() {
            0 => items.push(Item::Note(if self.agent_activity.week { "No sessions in the last 7 days." } else { "No sessions today." })),
            count => {
                items.push(Item::Columns);
                items.extend((0..count).map(Item::Session));
            }
        }
        items
    }

    pub(super) fn activity_row(&self, item: &Item) -> Option<RowId> {
        let entries = || self.agent_activity.board.as_ref().map(|board| &board.report.entries);
        match item {
            Item::Chat(chat) => Some(RowId::Chat(chat.key.clone())),
            Item::Now(index, _) => Some(RowId::Now(entries()?.get(*index)?.log.id.clone())),
            Item::Session(index) => Some(RowId::Session(entries()?.get(self.activity_period()?.sessions.get(*index)?.0)?.log.id.clone())),
            _ => None,
        }
    }

    pub(in crate::workbench) fn agent_activity_body(&self, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        if !self.agent_activity.watching {
            cx.spawn(async move |workbench, cx| workbench.update(cx, |workbench, cx| workbench.watch_agent_activity(cx))).detach();
        }
        let items = self.activity_items();
        let height: f32 = items.iter().map(Item::height).sum();
        let view = self.list_view_range(PAGE, window);
        let mut page = div().relative().w_full().max_w(px(MAX_WIDTH)).h(px(height + PADDING)).id("agent-activity-list").role(Role::List).aria_label(TITLE);
        for (top, item) in placed(&items).filter(|(top, item)| *top < view.end && top + item.height() > view.start) {
            page = page.child(div().absolute().top(px(top)).left(px(PADDING)).right(px(PADDING)).h(px(item.height())).child(self.activity_item(item, window, cx)));
        }
        let workbench = cx.entity().downgrade();
        let known = self.agent_activity.width.get();
        // The columns follow the width the tab has, one frame later when it changes.
        let measure = canvas(
            move |bounds, _, cx| {
                let width = f32::from(bounds.size.width);
                if width != known {
                    let workbench = workbench.clone();
                    cx.defer(move |cx| {
                        let _ = workbench.update(cx, |workbench, cx| {
                            workbench.agent_activity.width.set(width);
                            workbench.notify_editor_view(cx);
                        });
                    });
                }
            },
            |_, _, _, _| {},
        );
        let content = div().id("agent-activity-content").size_full().child(page);
        div()
            .id("agent-activity")
            .debug_selector(|| "agent-activity".into())
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .bg(self.color("editor.background"))
            .text_color(self.color("foreground"))
            .text_size(px(13.))
            .track_focus(&self.agent_activity.focus)
            .child(measure.absolute().inset_0())
            .child(self.dom_scrollable(PAGE, None, content, cx).flex_1())
    }

    fn activity_item(&self, item: &Item, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.color("descriptionForeground");
        match item {
            Item::Header => self.activity_header(cx),
            Item::Section(title) => div().h_full().flex().items_center().font_weight(FontWeight::SEMIBOLD).child(*title),
            Item::Note(text) => div().h_full().flex().items_center().text_color(muted).child(div().flex_1().min_w_0().line_height(px(18.)).child(*text)),
            Item::Chat(chat) => self.activity_chat_row(chat, window, cx),
            Item::Now(index, status) => self.activity_now_row(*index, status, window, cx),
            Item::Period => self.activity_period_bar(cx),
            Item::Sums { wide } => {
                let sums = self.activity_sums();
                match wide {
                    true => div().size_full().flex().gap(px(32.)).child(sums.flex_1().min_w_0()).child(self.activity_chart().w(px(340.)).flex_none()),
                    false => sums,
                }
            }
            Item::Chart => self.activity_chart(),
            Item::Columns => self.activity_columns(),
            Item::Session(index) => self.activity_session_row(*index, window, cx),
        }
    }

    fn activity_header(&self, cx: &mut Context<Self>) -> Div {
        let muted = self.color("descriptionForeground");
        let mut summary = Vec::new();
        if let Some(board) = &self.agent_activity.board {
            for state in [State::Waiting, State::Stalled, State::Working] {
                let count = board.current.iter().filter(|(_, status)| status.state == state).count();
                if count > 0 {
                    summary.push(format!("{count} {}", state.label().to_lowercase()));
                }
            }
            if board.report.more {
                summary.push("reading logs…".into());
            }
        }
        self.action_bar(BAR, false, div(), cx)
            .h_full()
            .pt(px(8.))
            .flex()
            .items_center()
            .gap(px(12.))
            .child(div().flex_none().text_size(px(20.)).font_weight(FontWeight::SEMIBOLD).child(TITLE))
            .child(div().flex_1().min_w_0().truncate().pt(px(4.)).text_color(muted).child(summary.join(" · ")))
            .child(self.git_button(BAR, "agent-activity-refresh", "refresh", "Refresh", (true, false), cx, |workbench, _, cx| {
                workbench.agent_activity.restart = true;
                workbench.watch_agent_activity(cx);
            }))
    }

    fn activity_period_bar(&self, cx: &mut Context<Self>) -> Div {
        let week = self.agent_activity.week;
        let mut tabs = div().flex().flex_none().rounded(px(self.ui_radius(7.))).bg(self.color("toolbar.hoverBackground")).p(px(2.)).gap(px(2.));
        for (id, label, value) in [("agent-activity-today", "Today", false), ("agent-activity-week", "Last 7 Days", true)] {
            let chip = self.debug_chip(id, label, week == value, cx, move |workbench, _, _| workbench.agent_activity.week = value);
            tabs = tabs.child(self.action_bar_item(BAR, id, chip.role(Role::Tab).aria_label(label).aria_selected(week == value), cx));
        }
        div().h_full().pt(px(16.)).flex().items_center().child(tabs)
    }

    fn activity_cost(&self, day: &super::log::Day) -> Option<String> {
        (!self.agent_activity.prices.is_empty()).then(|| cost_text(self.agent_activity.prices.cost(&day.usage)))
    }

    fn activity_sums(&self) -> Div {
        let Some(period) = self.activity_period() else { return div() };
        let muted = self.color("descriptionForeground");
        let priced = !self.agent_activity.prices.is_empty();
        let names = ["Sessions", "Active", "Input", "Output", "Cached", "Files"].into_iter().chain(priced.then_some("Est. Cost"));
        let cell = |text: SharedString| div().flex_1().min_w_0().truncate().text_right().child(text);
        let line = || div().h(px(SUM_ROW)).flex().items_center().gap(px(8.));
        let label = |color: Option<Rgba>, text: &'static str| {
            let mark = div().size(px(8.)).flex_none().rounded(px(2.)).when_some(color, |mark, color| mark.bg(color));
            div().w(px(116.)).flex_none().flex().items_center().gap(px(8.)).child(mark).child(div().truncate().child(text))
        };
        let row = |color: Option<Rgba>, name: &'static str, sum: &Sum| {
            let tokens = sum.day.tokens();
            let values = [sum.sessions.to_string(), duration_text(sum.day.active), count_text(tokens.all_input()), count_text(tokens.output), count_text(tokens.cached), sum.day.files.len().to_string()];
            let aria = format!("{name}: {} sessions, {} active, {} input tokens, {} output tokens, {} cached tokens, {} files changed", values[0], values[1], values[2], values[3], values[4], values[5]);
            let cells = values.into_iter().chain(self.activity_cost(&sum.day)).map(|value| cell(value.into()));
            line().id(SharedString::from(format!("agent-activity-sum-{name}"))).role(Role::ListItem).aria_label(aria).child(label(color, name)).children(cells)
        };
        let mut table = div().flex().flex_col().child(line().text_size(px(11.)).text_color(muted).child(label(None, "")).children(names.map(|name| cell(name.into()))));
        for (provider, sum) in PROVIDERS.into_iter().zip(&period.agents) {
            table = table.child(row(Some(self.color(agent_color(provider))), provider_label(provider), sum));
        }
        table.child(row(None, "Total", &period.total()).font_weight(FontWeight::SEMIBOLD).border_t_1().border_color(self.activity_line()))
    }

    fn activity_line(&self) -> Rgba {
        self.theme.color("editorWidget.border").unwrap_or_else(|| self.color("charts.lines"))
    }

    /// Active time per day, the agents stacked in their colors.
    fn activity_chart(&self) -> Div {
        let Some(board) = &self.agent_activity.board else { return div() };
        let muted = self.color("descriptionForeground");
        let active = |sums: &[Sum; 2]| sums.iter().map(|sum| sum.day.active).sum::<i64>();
        let most = board.chart.iter().map(|(_, sums)| active(sums)).max().unwrap_or_default().max(1) as f32;
        let mut bars = div().flex_1().flex();
        for (day, sums) in &board.chart {
            let (day, sum) = (*day, active(sums));
            let name = day_text(day, board.report.today);
            let mut lines = format!("{name}: {} active", duration_text(sum));
            let mut bar = div().w_full().max_w(px(44.)).mx_auto().flex().flex_col().justify_end().h(px(BARS));
            for (index, provider) in PROVIDERS.into_iter().enumerate().filter(|(index, _)| sums[*index].sessions > 0) {
                let sum = &sums[index];
                lines.push_str(&format!("\n{}: {}, {}, {} output tokens", provider_label(provider), sessions_text(sum.sessions), duration_text(sum.day.active), count_text(sum.day.tokens().output)));
                if sum.day.active > 0 {
                    bar = bar.child(div().w_full().h(px((sum.day.active as f32 / most * BARS).max(2.))).bg(self.color(agent_color(provider))));
                }
            }
            let id = SharedString::from(format!("agent-activity-day-{day}"));
            let tooltip_content = tooltip(&lines);
            let column = div()
                .id(id.clone())
                .role(Role::ListItem)
                .aria_label(lines)
                .relative()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .justify_end()
                .text_size(px(10.))
                .child(div().h(px(16.)).truncate().text_center().text_color(muted).child(if sum > 0 { duration_text(sum) } else { String::new() }))
                .child(div().w_full().border_b_1().border_color(self.activity_line()).child(bar))
                .child(div().h(px(18.)).pt(px(3.)).truncate().text_center().text_color(muted).when(day == board.report.today, |label| label.text_color(self.color("foreground"))).child(name))
                .child(self.hover_target(id, tooltip_content, HoverOptions::element()));
            bars = bars.child(column);
        }
        div().h(px(CHART)).flex().flex_col().child(div().h(px(20.)).text_size(px(11.)).text_color(muted).child("Active Time per Day")).child(bars)
    }

    /// The box both lists' rows share: focus, hover, click, menu and tooltip.
    fn activity_row_box(&self, look: RowLook, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let RowLook { id, selector, aria, details, height } = look;
        let focused = self.agent_activity.focused.as_ref() == Some(&id);
        let keys = focused && self.agent_activity_focused(window);
        let background = if keys { "list.activeSelectionBackground" } else { "list.inactiveSelectionBackground" };
        let foreground = self.theme.color("list.activeSelectionForeground").filter(|_| keys);
        let outline = self.theme.color("list.focusOutline").or(self.theme.color("focusBorder")).filter(|_| keys);
        let element = SharedString::from(selector.clone());
        let (menu, open) = (id.clone(), id);
        div()
            .id(element.clone())
            .debug_selector(move || selector.clone())
            .role(Role::ListItem)
            .aria_label(aria)
            .aria_selected(focused)
            .when(keys, |row| row.aria_active_descendant())
            .group(GROUP)
            .relative()
            .h(px(height))
            .mx(px(-8.))
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(GAP))
            .rounded(px(self.ui_radius(4.)))
            .when(!focused, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .when(focused, |row| row.bg(self.color(background)))
            .when_some(foreground, |row, color| row.text_color(color))
            .when_some(outline, |row, color| row.child(div().absolute().inset_0().rounded(px(self.ui_radius(4.))).border_1().border_color(color)))
            .child(self.hover_target(element, tooltip(&details), HoverOptions::mouse()))
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                workbench.agent_activity.focused = Some(open.clone());
                window.focus(&workbench.agent_activity.focus.clone(), cx);
                if event.click_count() == 2 && workbench.activity_target(&open).is_some_and(|target| workbench.can_open_activity(&target)) {
                    workbench.open_activity(&open, window, cx);
                }
                workbench.notify_editor_view(cx);
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                workbench.agent_activity.focused = Some(menu.clone());
                window.focus(&workbench.agent_activity.focus.clone(), cx);
                workbench.show_activity_menu(menu.clone(), event.position, window, cx);
                workbench.notify_editor_view(cx);
            }))
    }

    /// The width of the widest row of actions, the same for every row so that the columns line up.
    fn activity_actions_width(&self) -> f32 {
        ACTION * if self.any_session_checkpoint() { 6. } else { 4. }
    }

    /// The row's last cells, which give their place to its actions under the pointer and on the focused row.
    fn activity_actions(&self, id: &RowId, entry: Option<&Entry>, cells: Div, cx: &mut Context<Self>) -> Div {
        let focused = self.agent_activity.focused.as_ref() == Some(id);
        let target = Target {
            provider: entry.map_or(Provider::Claude, |entry| entry.log.provider),
            title: None,
            chat: matches!(id, RowId::Chat(_)).then(String::new),
            session: entry.map(|entry| (entry.log.id.clone(), entry.log.start.clone())),
            folder: entry.and_then(|entry| self.agent_activity.board.as_ref()?.report.trees.get(entry.place?)).filter(|tree| !tree.open).map(|tree| tree.path.clone()),
            tree: None,
            files: Vec::new(),
        };
        let has_files = entry.is_some_and(|entry| entry.log.days.values().any(|day| !day.files.is_empty()));
        type Run = fn(&mut Workbench, &RowId, &mut Window, &mut Context<Workbench>);
        let turn = self.activity_checkpoint(id).is_some();
        let actions: [(&str, &str, bool, Run); 6] = [
            ("diff", "Show Changes of This Turn", turn, |workbench, row, window, cx| workbench.show_activity_turn(row, window, cx)),
            ("discard", "Restore...", turn, |workbench, row, window, cx| workbench.restore_activity_turn(row, window, cx)),
            ("comment-discussion", "Open in Agents", self.can_open_activity(&target), |workbench, row, window, cx| workbench.open_activity(row, window, cx)),
            ("copy", "Copy Resume Command", target.session.is_some(), |workbench, row, _, cx| workbench.copy_activity_command(row, cx)),
            ("empty-window", "Open Worktree in New Window", target.folder.is_some(), |workbench, row, window, cx| workbench.open_activity_folder(row, window, cx)),
            ("diff-multiple", "Show Changed Files", has_files, |workbench, row, window, cx| workbench.pick_activity_file(row, window, cx)),
        ];
        let row = match id {
            RowId::Chat(id) => format!("chat-{id}"),
            RowId::Now(id) => format!("now-{id}"),
            RowId::Session(id) => format!("session-{id}"),
        };
        let mut bar = div().absolute().right_0().top_0().bottom_0().flex().items_center().justify_end().when(!focused, |bar| bar.invisible().group_hover(GROUP, |bar| bar.visible()));
        for (icon, title, _, run) in actions.into_iter().filter(|(_, _, enabled, _)| *enabled) {
            let element = SharedString::from(format!("agent-activity-{icon}-{row}"));
            let selector = element.to_string();
            let id = id.clone();
            let button = self
                .icon(icon, 24., 16., self.foreground_or("icon.foreground"))
                .id(element.clone())
                .debug_selector(move || selector.clone())
                .role(Role::Button)
                .aria_label(title)
                .rounded(px(self.ui_radius(5.)))
                .cursor_pointer()
                .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                .child(self.hover_target(element, HoverContent::Text(title.into()), HoverOptions::element()))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    run(workbench, &id, window, cx);
                }));
            bar = bar.child(button);
        }
        let cells = match focused {
            true => cells.invisible(),
            false => cells.group_hover(GROUP, |cells| cells.invisible()),
        };
        div().relative().flex_none().h_full().min_w(px(self.activity_actions_width())).flex().items_center().justify_end().child(cells).child(bar)
    }

    /// Two lines: the title over who works where.
    fn activity_who(&self, title: String, provider: Provider, details: String) -> Div {
        let muted = self.color("descriptionForeground");
        let mark = div().size(px(8.)).flex_none().rounded(px(2.)).bg(self.color(agent_color(provider)));
        let details = div().h(px(18.)).flex().items_center().gap(px(6.)).text_size(px(11.)).text_color(muted).child(mark).child(div().min_w_0().truncate().child(details));
        div().flex_1().min_w_0().child(div().h(px(18.)).truncate().child(title)).child(details)
    }

    /// Two lines: the state with its time over the step.
    fn activity_what(&self, state: State, elapsed: Option<String>, step: String) -> Div {
        let wide = self.agent_activity.width.get() >= WIDE;
        let (_, color) = state_look(state);
        let label = match elapsed {
            Some(elapsed) => format!("{} · {elapsed}", state.label()),
            None => state.label().to_owned(),
        };
        let step = div().h(px(18.)).truncate().text_size(px(11.)).text_color(self.color("descriptionForeground")).child(step);
        div().w(px(if wide { 300. } else { 170. })).flex_none().child(div().h(px(18.)).truncate().text_color(self.color(color)).child(label)).child(step)
    }

    /// Two lines at the right: the fresh tokens over the cached ones.
    fn activity_spent(&self, fresh: u64, details: String) -> Div {
        let muted = self.color("descriptionForeground");
        div().w(px(self.activity_actions_width())).flex_none().text_right().child(div().h(px(18.)).truncate().child(count_text(fresh))).child(div().h(px(18.)).truncate().text_size(px(11.)).text_color(muted).child(details))
    }

    fn activity_chat_row(&self, chat: &ChatRow, window: &Window, cx: &mut Context<Self>) -> Div {
        let state = chat_state(chat);
        let (icon, color) = state_look(state);
        let model = chat.model.as_deref().unwrap_or("Default model");
        let mut details = format!("{} · {model} · Agents panel", provider_label(chat.provider));
        if let Some(name) = chat.folder.as_ref().and_then(|folder| folder.file_name()) {
            details.push_str(&format!(" · {}", name.to_string_lossy()));
        }
        let step = chat.step.clone().unwrap_or_else(|| "Turn finished".into());
        let id = RowId::Chat(chat.key.clone());
        let look = RowLook {
            selector: format!("agent-activity-chat-{}", chat.key),
            aria: format!("{}, {}, {step}, {details}", chat.title, state.label()),
            details: format!("{}\n{details}\n{} input and {} output tokens", chat.title, count_text(chat.input), count_text(chat.output)),
            height: 50.,
            id: id.clone(),
        };
        let row = self
            .activity_row_box(look, window, cx)
            .child(self.icon(icon, 20., 16., self.color(color)))
            .child(self.activity_who(chat.title.clone(), chat.provider, details))
            .child(self.activity_what(state, None, step))
            .child(self.activity_actions(&id, None, self.activity_spent(chat.input + chat.output, "tokens".into()), cx));
        div().child(row)
    }

    fn activity_now_row(&self, index: usize, status: &Status, window: &Window, cx: &mut Context<Self>) -> Div {
        let Some(board) = &self.agent_activity.board else { return div() };
        let entry = &board.report.entries[index];
        let (icon, color) = state_look(status.state);
        let model = entry.log.model.as_deref().unwrap_or("Unknown model");
        let details = format!("{} · {model} · {}", provider_label(entry.log.provider), place_text(entry, &board.report.trees));
        let elapsed = duration_text(board.report.now - status.since);
        let mut whole = super::log::Day::default();
        entry.log.days.values().for_each(|day| whole.merge(day));
        let tokens = whole.tokens();
        let id = RowId::Now(entry.log.id.clone());
        let look = RowLook {
            selector: format!("agent-activity-now-{}", entry.log.id),
            aria: format!("{}, {} for {elapsed}, {}, {details}", title_text(entry), status.state.label(), status.step),
            details: format!("{}\n{}\n{}", title_text(entry), status.reason, self.activity_facts(entry, &whole)),
            height: 50.,
            id: id.clone(),
        };
        let spent = self.activity_cost(&whole).unwrap_or_else(|| format!("+{} cached", count_text(tokens.cached)));
        let row = self
            .activity_row_box(look, window, cx)
            .child(self.icon(icon, 20., 16., self.color(color)))
            .child(self.activity_who(title_text(entry).to_owned(), entry.log.provider, details))
            .child(self.activity_what(status.state, Some(elapsed), status.step.clone()))
            .child(self.activity_actions(&id, Some(entry), self.activity_spent(tokens.all_input() + tokens.output, spent), cx));
        div().child(row)
    }

    /// The tooltip's numbers of a session.
    fn activity_facts(&self, entry: &Entry, day: &super::log::Day) -> String {
        let tokens = day.tokens();
        let mut facts = format!(
            "Folder: {}\nStarted: {}\nActive: {}\nTokens: {} input, {} output, {} cached\nFiles changed through its tools: {}",
            crate::quick_input::path_label(&entry.log.place, None),
            time_text(entry.log.first, false),
            duration_text(day.active),
            count_text(tokens.all_input()),
            count_text(tokens.output),
            count_text(tokens.cached),
            day.files.len(),
        );
        if entry.subagents > 0 {
            facts.push_str(&format!("\nTokens and files include {} subagent{}", entry.subagents, if entry.subagents == 1 { "" } else { "s" }));
        }
        if let Some(cost) = self.activity_cost(day) {
            facts.push_str(&format!("\nEstimated cost: {cost}"));
        }
        facts
    }

    /// The cells right of a session's title, and the last of them, whose place the actions take. A narrow tab leaves some out.
    fn activity_cells(&self, [place, when, active, tokens, cached, files]: [String; 6], cost: Option<String>) -> (Div, Div) {
        let wide = self.agent_activity.width.get() >= WIDE;
        let cell = |width: f32, text: String| (width, div().w(px(width)).flex_none().truncate().text_right().child(text));
        let mut cells = Vec::with_capacity(7);
        if wide {
            cells.push((200., div().w(px(200.)).flex_none().truncate().child(place)));
        }
        cells.extend([cell(76., when), cell(62., active), cell(56., tokens)]);
        if wide {
            cells.extend([cell(56., cached), cell(40., files)]);
        }
        cells.extend(cost.map(|cost| cell(72., cost)));
        let (mut covered, actions) = (0., self.activity_actions_width());
        let split = cells.iter().rposition(|(width, _)| {
            covered += width + GAP;
            covered - GAP >= actions
        });
        let line = || div().flex_none().h_full().flex().items_center().gap(px(GAP));
        let last = cells.split_off(split.unwrap_or_default());
        (line().children(cells.into_iter().map(|(_, cell)| cell)), line().children(last.into_iter().map(|(_, cell)| cell)))
    }

    fn activity_columns(&self) -> Div {
        let names = ["Worktree", "Last Active", "Active", "Tokens", "Cached", "Files"].map(str::to_owned);
        let cost = (!self.agent_activity.prices.is_empty()).then(|| "Est. Cost".to_owned());
        let (cells, last) = self.activity_cells(names, cost);
        div()
            .h_full()
            .flex()
            .items_center()
            .gap(px(GAP))
            .text_size(px(11.))
            .text_color(self.color("descriptionForeground"))
            .border_b_1()
            .border_color(self.activity_line())
            .child(div().flex_1().min_w_0().truncate().child("Session"))
            .child(cells)
            .child(last)
    }

    fn activity_session_row(&self, index: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let (Some(board), Some(period)) = (&self.agent_activity.board, self.activity_period()) else { return div() };
        let (entry_index, day) = &period.sessions[index];
        let entry = &board.report.entries[*entry_index];
        let tokens = day.tokens();
        let place = place_text(entry, &board.report.trees);
        let when = time_text(entry.log.last, !self.agent_activity.week);
        let agent = provider_label(entry.log.provider);
        let id = RowId::Session(entry.log.id.clone());
        let look = RowLook {
            selector: format!("agent-activity-session-{}", entry.log.id),
            aria: format!("{}, {agent}, {place}, {when}, {} active, {} tokens", title_text(entry), duration_text(day.active), count_text(tokens.all_input() + tokens.output)),
            details: format!("{}\n{agent}, {}\n{}", title_text(entry), entry.log.model.as_deref().unwrap_or("unknown model"), self.activity_facts(entry, day)),
            height: 30.,
            id: id.clone(),
        };
        let cells = [place, when, duration_text(day.active), count_text(tokens.all_input() + tokens.output), count_text(tokens.cached), day.files.len().to_string()];
        let (cells, last) = self.activity_cells(cells, self.activity_cost(day));
        let mark = div().size(px(8.)).flex_none().rounded(px(2.)).bg(self.color(agent_color(entry.log.provider)));
        let row = self
            .activity_row_box(look, window, cx)
            .child(mark)
            .child(div().flex_1().min_w_0().truncate().child(title_text(entry).to_owned()))
            .child(cells)
            .child(self.activity_actions(&id, Some(entry), last, cx));
        div().child(row)
    }
}

fn chat_state(chat: &ChatRow) -> State {
    match chat.state {
        ChatState::Waiting => State::Waiting,
        ChatState::Working => State::Working,
        ChatState::Idle => State::Idle,
    }
}

fn sessions_text(count: usize) -> String {
    format!("{count} session{}", if count == 1 { "" } else { "s" })
}
