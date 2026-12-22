//! Chat History: a page in the panel with the open chats and the provider sessions of the project.
//! It stands in the conversation's place until a chat is chosen or the message field takes the focus.
use super::super::{HoverOptions, agent_activity::agent_color, list_scroll::ListId};
use super::import::HistoryRow;
use super::*;
use chrono::{DateTime, Local, NaiveDate};
use gpui::{Div, FontWeight, Keystroke, Modifiers, MouseButton, Role, Stateful};
use std::time::SystemTime;

const PAGE: &str = "agents-history-list";
const ROW: f32 = 28.;
const HEADING: f32 = 26.;
/// The rows a page key moves by.
const PAGE_ROWS: usize = 8;
/// Below this width the provider shows as its color alone.
const WIDE: f32 = 420.;
/// Wider, a title and its time stop reading as one row.
const MAX_WIDTH: f32 = 860.;

pub(in crate::workbench) struct Browser {
    pub(super) open: bool,
    pub(in crate::workbench) input: InputBox,
    pub(in crate::workbench) view: InputView,
    pub(in crate::workbench) focus: FocusHandle,
    /// The id of the chosen row. Without one, or when it is gone, the first row is chosen.
    selected: Option<String>,
    /// Held while the provider logs are read. Dropping it ends the read.
    pub(super) scan: Option<Arc<()>>,
    /// Why there is no provider history.
    pub(super) note: Option<&'static str>,
}

impl Browser {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            open: false,
            input: Default::default(),
            view: Default::default(),
            focus: cx.focus_handle(),
            selected: None,
            scan: None,
            note: None,
        }
    }

    pub(super) fn close(&mut self) {
        self.open = false;
        self.scan = None;
    }

    fn chosen(&self, rows: &[HistoryRow]) -> usize {
        self.selected.as_ref().and_then(|id| rows.iter().position(|row| row.id() == id)).unwrap_or(0)
    }
}

enum Item<'a> {
    Heading(&'static str),
    Row(usize, &'a HistoryRow),
}

impl Item<'_> {
    fn height(&self) -> f32 {
        match self {
            Item::Heading(_) => HEADING,
            Item::Row(..) => ROW,
        }
    }
}

/// The rows under their headings, each with its distance from the top.
fn placed(rows: &[HistoryRow], today: NaiveDate) -> Vec<(f32, Item<'_>)> {
    let mut items = Vec::with_capacity(rows.len() + 6);
    let (mut top, mut last) = (0., "");
    for (index, row) in rows.iter().enumerate() {
        let group = row.group.or_else(|| row.time.map(|time| period(time, today))).unwrap_or("Older");
        let heading = (group != last).then_some(Item::Heading(group));
        last = group;
        for item in heading.into_iter().chain([Item::Row(index, row)]) {
            let height = item.height();
            items.push((top, item));
            top += height;
        }
    }
    items
}

fn period(time: SystemTime, today: NaiveDate) -> &'static str {
    match (today - DateTime::<Local>::from(time).date_naive()).num_days() {
        ..=0 => "Today",
        1 => "Yesterday",
        2..=6 => "Last 7 Days",
        7..=29 => "Last 30 Days",
        _ => "Older",
    }
}

fn millis(time: SystemTime) -> i64 {
    DateTime::<Local>::from(time).timestamp_millis()
}

impl Workbench {
    /// Shows the page at once. The provider sessions join it when their logs are read.
    pub(super) fn show_agent_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let browser = &mut self.agent_chat.browser;
        browser.open = true;
        browser.input = InputBox::default();
        browser.view = InputView::default();
        browser.selected = None;
        self.scrollable_handle(PAGE).set_offset(Default::default());
        window.focus(&self.agent_chat.browser.focus, cx);
        self.blink_caret(InputId::AgentHistory, window, cx);
        self.scan_agent_history(cx);
        cx.notify();
    }

    pub(super) fn toggle_agent_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agent_chat.browser.open {
            self.focus_agent_chat(window, cx);
            cx.notify();
        } else {
            self.show_agent_history(window, cx);
        }
    }

    pub(super) fn agent_history_matches(&self) -> Vec<HistoryRow> {
        let query = self.agent_chat.browser.input.value.to_lowercase();
        let words: Vec<_> = query.split_whitespace().collect();
        let mut rows = self.agent_history_rows();
        rows.retain(|row| {
            let text = format!("{} {} {}", row.title, row.provider.map_or("", provider_name), row.state.as_deref().unwrap_or_default()).to_lowercase();
            words.iter().all(|word| text.contains(word))
        });
        rows
    }

    pub(in crate::workbench) fn edit_agent_history_search(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let browser = &mut self.agent_chat.browser;
        let before = browser.input.value.clone();
        edit(&mut browser.input);
        if browser.input.value != before {
            browser.selected = None;
            self.scrollable_handle(PAGE).set_offset(Default::default());
        }
        cx.notify();
    }

    /// The keys of the search field that move in the list. False leaves the key to the field.
    pub(in crate::workbench) fn agent_history_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if keystroke.modifiers != Modifiers::default() || self.agent_chat.browser.view.marked.is_some() {
            return false;
        }
        if keystroke.key == "escape" {
            self.toggle_agent_history(window, cx);
            return true;
        }
        if !matches!(keystroke.key.as_str(), "up" | "down" | "pageup" | "pagedown" | "enter") {
            return false;
        }
        let mut rows = self.agent_history_matches();
        if rows.is_empty() {
            return true;
        }
        let (row, last) = (self.agent_chat.browser.chosen(&rows), rows.len() - 1);
        let target = match keystroke.key.as_str() {
            "enter" => {
                self.open_history_row(rows.swap_remove(row), window, cx);
                return true;
            }
            "up" => row.checked_sub(1).unwrap_or(last),
            "down" if row == last => 0,
            "down" => row + 1,
            "pageup" => row.saturating_sub(PAGE_ROWS),
            _ => (row + PAGE_ROWS).min(last),
        };
        self.agent_chat.browser.selected = Some(rows[target].id().to_owned());
        self.reveal_agent_history(&rows, target, cx);
        cx.notify();
        true
    }

    fn reveal_agent_history(&mut self, rows: &[HistoryRow], target: usize, cx: &mut Context<Self>) {
        let items = placed(rows, Local::now().date_naive());
        let Some(place) = items.iter().position(|(_, item)| matches!(item, Item::Row(index, _) if *index == target)) else { return };
        let bottom = items[place].0 + ROW;
        // The first row of a group brings its heading.
        let top = match place.checked_sub(1).map(|above| &items[above]) {
            Some((top, Item::Heading(_))) => *top,
            _ => items[place].0,
        };
        let handle = self.scrollable_handle(PAGE);
        let (scrolled, height) = (-f32::from(handle.offset().y), f32::from(handle.bounds().size.height));
        let position = if top < scrolled {
            top
        } else if bottom > scrolled + height {
            bottom - height
        } else {
            return;
        };
        self.set_list_scroll(ListId::Page(PAGE), gpui::point(0., position), cx);
    }

    pub(super) fn agent_history(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let browser = &self.agent_chat.browser;
        let muted = self.foreground_or("descriptionForeground");
        let rows = self.agent_history_matches();
        let now = Local::now();
        let items = placed(&rows, now.date_naive());
        let height = items.last().map_or(0., |(top, item)| top + item.height());
        let view = self.list_view_range(PAGE, window);
        let chosen = browser.chosen(&rows);
        let mut list = div().id("agents-history-rows").role(Role::List).aria_label("Chat History").relative().w_full().h(px(height));
        for (top, item) in items.iter().filter(|(top, item)| *top < view.end && top + item.height() > view.start) {
            let place = div().absolute().top(px(*top)).left_0().right_0().h(px(item.height()));
            list = list.child(match item {
                Item::Heading(title) => place
                    .flex()
                    .items_end()
                    .px(px(7.))
                    .pb(px(4.))
                    .text_size(px(11.))
                    .line_height(px(16.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(muted)
                    .child(*title),
                Item::Row(index, row) => place.child(self.agent_history_row(*index, row, *index == chosen, now.timestamp_millis(), cx)),
            });
        }
        let note = if browser.scan.is_some() {
            Some("Loading Codex and Claude Code chats…".to_owned())
        } else if rows.is_empty() && !browser.input.value.trim().is_empty() {
            Some(format!("No chats match \"{}\".", browser.input.value.trim()))
        } else if let Some(note) = browser.note {
            Some(note.to_owned())
        } else {
            rows.is_empty().then(|| "No chats in this project yet.".to_owned())
        };
        let body = div()
            .id("agents-history-body")
            .max_w(px(MAX_WIDTH))
            .px(px(8.))
            .pb(px(8.))
            .child(list)
            .children(note.map(|note| div().px(px(7.)).pt(px(8.)).text_size(px(12.)).line_height(px(16.)).text_color(muted).child(note)));
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(self.agent_history_search(window, cx))
            .child(self.dom_scrollable(PAGE, None, body, cx).flex_1())
    }

    fn agent_history_search(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.agent_chat.browser.focus.is_focused(window);
        let border = match focused {
            true => self.color("focusBorder"),
            false => self.theme.color("input.border").unwrap_or_else(|| self.color("editorWidget.border")),
        };
        let field = div()
            .id("agents-history-search")
            .debug_selector(|| "agents-history-search".into())
            .w_full()
            .max_w(px(MAX_WIDTH - 16.))
            .h(px(ROW))
            .flex()
            .items_center()
            .gap(px(4.))
            .pl(px(6.))
            .pr(px(10.))
            .rounded(px(ROW / 2.))
            .bg(self.color("input.background"))
            .border_1()
            .border_color(border)
            .cursor_text()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|wb, _, window, cx| {
                    window.focus(&wb.agent_chat.browser.focus.clone(), cx);
                    wb.blink_caret(InputId::AgentHistory, window, cx);
                }),
            )
            .child(self.icon("search", 20., 14., self.foreground_or("descriptionForeground")))
            .child(div().flex().flex_1().min_w_0().h(px(19.)).child(self.input_text(
                InputId::AgentHistory,
                InputLook {
                    password: false,
                    focused,
                    placeholder: Some("Search chats".into()),
                },
                cx,
            )));
        div().flex_none().px(px(8.)).pt(px(8.)).pb(px(2.)).child(field)
    }

    fn agent_history_row(&self, index: usize, row: &HistoryRow, selected: bool, now: i64, cx: &mut Context<Self>) -> Stateful<Div> {
        let hover = self.color("list.hoverBackground");
        let chosen = self.foreground_or("list.activeSelectionForeground");
        let foreground = if selected { chosen } else { self.foreground_or("foreground") };
        let muted = if selected { chosen } else { self.foreground_or("descriptionForeground") };
        let color = |name: Option<&str>, normal| name.filter(|_| !selected).map_or(normal, |name| self.color(name));
        let outline = self.theme.color("contrastActiveBorder").filter(|_| selected);
        let time = row.time.map(|time| crate::timeline::from_now(millis(time), now));
        let provider = row.provider.map(provider_name);
        let details = [row.state.as_deref(), provider, time.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(", ");
        let id = SharedString::from(format!("agents-history-{}", row.id()));
        let key = row.id().to_owned();
        let wide = self.agent_place().0 >= WIDE;
        div()
            .id(id)
            .debug_selector(move || format!("agents-history-row-{index}"))
            .role(Role::ListItem)
            .aria_label(format!("{}, {details}", row.title))
            .aria_selected(selected)
            .when(selected, |row| row.aria_active_descendant())
            .size_full()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(6.))
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .border_1()
            .border_color(outline.unwrap_or_else(|| gpui::transparent_black().into()))
            .map(|row| match selected {
                true => row.bg(self.color("list.activeSelectionBackground")),
                false => row.hover(move |row| row.bg(hover)),
            })
            .child(self.icon(row.icon, 20., 15., color(row.color, muted)))
            .child(
                div()
                    .flex_1()
                    .min_w(px(40.))
                    .truncate()
                    .text_color(foreground)
                    .when(row.current, |title| title.font_weight(FontWeight::SEMIBOLD))
                    .child(row.title.clone())
                    .child(self.cut_off_text_hover(("agents-history-title", index), row.title.clone().into(), HoverOptions::element())),
            )
            .children(row.state.clone().map(|state| div().flex_none().max_w(px(140.)).truncate().text_size(px(12.)).text_color(color(row.color, muted)).child(state)))
            .children(row.provider.map(|provider| {
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(div().size(px(8.)).flex_none().rounded(px(2.)).bg(self.color(agent_color(provider))))
                    .when(wide, |label| label.child(div().w(px(76.)).truncate().child(provider_name(provider))))
            }))
            .child(div().flex_none().w(px(52.)).truncate().text_right().text_size(px(12.)).text_color(muted).children(time))
            .on_click(cx.listener(move |wb, _, window, cx| {
                cx.stop_propagation();
                if let Some(row) = wb.agent_history_rows().into_iter().find(|row| row.id() == key) {
                    wb.open_history_row(row, window, cx);
                }
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Days, TimeZone};

    #[test]
    fn a_period_follows_the_calendar_and_not_the_hours() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 22).unwrap();
        let at = |days: u64, hour| {
            let day = today.checked_sub_days(Days::new(days)).unwrap().and_hms_opt(hour, 30, 0).unwrap();
            period(Local.from_local_datetime(&day).unwrap().into(), today)
        };
        assert_eq!([at(0, 0), at(1, 23), at(2, 12), at(6, 12)], ["Today", "Yesterday", "Last 7 Days", "Last 7 Days"]);
        assert_eq!([at(7, 12), at(29, 12), at(30, 12)], ["Last 30 Days", "Last 30 Days", "Older"]);
    }
}
