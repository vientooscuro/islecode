//! The native Islands window. Its lists scroll independently of the source editor and its selection.

use gpui::{
    AnyElement, ClickEvent, Div, FontWeight, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Role, Stateful,
    Toggled, div, uniform_list,
};

use super::*;
use crate::git_commit::one_line;
use crate::workbench::{git_log_view::date_text, title_bar_style};

pub(super) const ROW_HEIGHT: f32 = 25.;
const TITLE_HEIGHT: f32 = 30.;
const TOOLBAR_HEIGHT: f32 = 42.;
const CAPTION_HEIGHT: f32 = 30.;
const INSET: f32 = 16.;

impl Render for HistoryWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(owner) = self.owner.upgrade() else { return div().into_any_element() };
        let wb = owner.read(cx);
        let size = window.viewport_size();
        let frame = title_bar_style::draws_window_frame(window);
        let title_height = if cfg!(target_os = "macos") || frame { TITLE_HEIGHT } else { 0. };
        let height = (f32::from(size.height) - title_height).max(1.);
        let top = (self.split * height).clamp(148., (height - 204.).max(148.)).round();
        let columns = Columns::new(f32::from(size.width) - INSET * 2.);
        let title = (title_height > 0.).then(|| {
            let bar = div().flex_none().h(px(TITLE_HEIGHT)).flex().items_center().font_weight(FontWeight::SEMIBOLD);
            if !frame {
                return bar.pl(px(83.)).child(TITLE);
            }
            let label = div().flex_1().h_full().flex().items_center().pl(px(INSET)).child(TITLE);
            let control = |icon: &'static str, label: &'static str| {
                wb.icon(icon, 16., 16., wb.foreground_or("icon.foreground")).id(icon).w(px(46.)).h_full()
                    .role(Role::Button).aria_label(label).hover(|style| style.bg(wb.color("toolbar.hoverBackground")))
            };
            bar.child(title_bar_style::drag_region(label, &wb.title_bar_press))
                .child(control("chrome-minimize", "Minimize").on_click(|_, window, _| window.minimize_window()))
                .child(control(if window.is_maximized() { "chrome-restore" } else { "chrome-maximize" }, "Toggle Maximize")
                    .on_click(|_, window, _| window.zoom_window()))
                .child(control("chrome-close", "Close").on_click(|_, window, _| window.remove_window()))
        });
        let sash = div()
            .id("history-sash")
            .absolute().left_0().right_0().top(px(top + title_height - 3.)).h(px(6.)).cursor_row_resize()
            .hover(|style| style.bg(wb.color("sash.hoverBorder")))
            .on_mouse_down(MouseButton::Left, cx.listener(|view, _: &MouseDownEvent, _, cx| {
                view.resizing = true;
                cx.stop_propagation();
                cx.notify();
            }));
        div()
            .relative().size_full().overflow_hidden().flex().flex_col()
            .bg(wb.color("editor.background")).text_color(wb.color("foreground")).text_size(px(13.))
            .on_key_down(cx.listener(Self::key_down))
            .when(self.resizing, |root| {
                root.cursor_row_resize()
                    .on_mouse_move(cx.listener(move |view, event: &MouseMoveEvent, _, cx| {
                        view.resizing = event.pressed_button == Some(MouseButton::Left);
                        if view.resizing {
                            view.split = ((f32::from(event.position.y) - title_height) / height).clamp(0., 1.);
                        }
                        cx.notify();
                    }))
                    .on_mouse_up(MouseButton::Left, cx.listener(|view, _: &MouseUpEvent, _, cx| {
                        view.resizing = false;
                        cx.notify();
                    }))
            })
            .children(title)
            .child(
                div().h(px(top)).flex_none().flex().flex_col().overflow_hidden()
                    .child(self.toolbar(wb, cx)).child(self.captions(wb)).child(self.diff_view(wb, top - TOOLBAR_HEIGHT - CAPTION_HEIGHT, cx)),
            )
            .child(
                div().flex_1().min_h_0().flex().flex_col().mx(px(INSET)).mb(px(INSET))
                    .child(div().h(px(35.)).flex_none().flex().items_center().child(self.checkbox(wb, Action::ChangesOnly, cx)))
                    .child(self.table(wb, columns, cx))
                    .child(self.message(wb)),
            )
            .child(sash)
            .children(self.settings.then(|| self.settings_menu(wb, title_height, cx)))
            .children(title_bar_style::resize_edges(window))
            .into_any_element()
    }
}

impl Action {
    fn label(self) -> (&'static str, &'static str) {
        match self {
            Self::Previous => ("history-previous", "Previous Difference (Shift+F7)"),
            Self::Next => ("history-next", "Next Difference (F7)"),
            Self::Source => ("history-source", "Jump to Source (F4)"),
            Self::Collapse => ("history-collapse", "Collapse Unchanged Lines"),
            Self::Layout(Layout::Split) => ("history-split", "Side-by-Side Viewer"),
            Self::Layout(Layout::Unified) => ("history-unified", "Unified Viewer"),
            Self::Settings => ("history-settings", "Diff Options"),
            Self::ChangesOnly => ("history-changes-only", "Changes Only"),
            Self::Numbers => ("history-numbers", "Show Line Numbers"),
            Self::Whitespace => ("history-whitespace", "Ignore Leading and Trailing Whitespace"),
        }
    }
}

impl HistoryWindow {
    fn control(&self, wb: &Workbench, action: Action, button: Div, role: Role, cx: &Context<Self>) -> Stateful<Div> {
        let (id, label) = action.label();
        let enabled = self.enabled(action);
        button.id(id).debug_selector(move || id.to_owned()).role(role).aria_label(label).aria_disabled(!enabled)
            .when_some(self.toggled(action), |item, on| item.aria_toggled(if on { Toggled::True } else { Toggled::False }))
            .when(enabled, |item| {
                item.cursor_pointer().focusable().tab_stop(true)
                    .hover(|style| style.bg(wb.color("toolbar.hoverBackground")))
                    .focus(|style| style.border_1().border_color(wb.color("focusBorder")))
                    .on_click(cx.listener(move |view, event: &ClickEvent, window, cx| {
                        view.action(action, window, cx);
                        // An arrow can become disabled while it has focus.
                        if !view.enabled(action) || (!event.is_keyboard() && action != Action::Settings) {
                            window.focus(&view.table_focus, cx);
                        }
                    }))
            })
    }

    fn toolbar(&self, wb: &Workbench, cx: &Context<Self>) -> Div {
        let border = wb.color("editorGroup.border");
        let tool = |action, icon| {
            let color = if self.enabled(action) { wb.foreground_or("icon.foreground") } else { wb.color("disabledForeground") };
            let width = if matches!(action, Action::Layout(_)) { 48. } else { 26. };
            let item = wb.icon(icon, 16., 16., color).w(px(width)).h(px(28.)).rounded(px(4.))
                .when(self.toggled(action) == Some(true), |item| item.border_1().border_color(color));
            self.control(wb, action, item, Role::Button, cx).tooltip(wb.title_tooltip(action.label().1.to_owned()))
        };
        let separator = || div().w(px(1.)).h(px(20.)).mx(px(2.)).bg(border);
        let count = self.preview.as_ref().map(|preview| {
            let count = preview.changes.len();
            div().mr(px(12.)).debug_selector(move || format!("history-differences-{count}"))
                .child(if count == 1 { "1 difference".into() } else { format!("{count} differences") })
        });
        div().h(px(TOOLBAR_HEIGHT - 2.)).flex_none().mx(px(6.)).mt(px(2.)).px(px(8.)).flex().items_center().gap(px(2.))
            .rounded(px(6.)).bg(wb.color("diffEditor.unchangedRegionBackground"))
            .child(tool(Action::Previous, "arrow-up"))
            .child(tool(Action::Next, "arrow-down"))
            .child(separator())
            .child(tool(Action::Source, "edit"))
            .child(separator())
            .child(tool(Action::Collapse, "fold"))
            .child(div().flex_1())
            .children(count)
            .child(div().flex().border_1().border_color(border).rounded(px(4.))
                .child(tool(Action::Layout(Layout::Split), "split-horizontal"))
                .child(tool(Action::Layout(Layout::Unified), "chrome-maximize")))
            .child(div().w(px(6.)))
            .child(tool(Action::Settings, "settings-gear"))
    }

    fn checkbox(&self, wb: &Workbench, action: Action, cx: &Context<Self>) -> Stateful<Div> {
        let checked = self.toggled(action) == Some(true);
        let mut mark = wb.checkbox(false, false).size(px(16.));
        if checked {
            let blue = wb.color("button.background");
            mark = mark.bg(blue).border_color(blue).child(wb.icon("check", 14., 13., wb.color("button.foreground")));
        }
        let item = div().flex().items_center().gap(px(8.)).px(px(4.)).h(px(26.)).rounded(px(3.)).child(mark).child(action.label().1);
        self.control(wb, action, item, Role::CheckBox, cx)
    }

    fn settings_menu(&self, wb: &Workbench, title_height: f32, cx: &Context<Self>) -> Div {
        div().absolute().top(px(title_height + TOOLBAR_HEIGHT)).right(px(6.)).occlude().flex().flex_col()
            .bg(wb.color("menu.background")).text_color(wb.foreground_or("menu.foreground"))
            .border_1().border_color(wb.color("menu.border")).rounded(px(6.)).p(px(5.)).shadow_lg()
            .on_mouse_down_out(cx.listener(move |view, event: &MouseDownEvent, window, cx| {
                // The gear toggles the popup itself.
                if event.position.y < px(title_height + TOOLBAR_HEIGHT) && event.position.x > window.viewport_size().width - px(44.) {
                    return;
                }
                view.settings = false;
                window.focus(&view.table_focus, cx);
                cx.notify();
            }))
            .child(self.checkbox(wb, Action::Numbers, cx))
            .child(self.checkbox(wb, Action::Whitespace, cx))
    }

    fn captions(&self, wb: &Workbench) -> Div {
        let muted = wb.color("descriptionForeground");
        let names = self.sides().into_iter().enumerate().map(|(side, revision)| {
            let title = match revision {
                Some(Revision { id: Some(id), .. }) => format!("Revision {id}"),
                Some(_) => "Local Changes".into(),
                None if self.count() > 0 => "Empty".into(),
                None => String::new(),
            };
            div().id(("history-label", side)).flex_1().min_w_0().flex().items_center().gap(px(3.)).px(px(9.))
                .when(!title.is_empty(), |label| label.child(wb.icon("lock", 12., 12., muted).flex_none()).tooltip(wb.title_tooltip(title.clone())))
                .child(div().min_w_0().truncate().child(title))
        });
        div().h(px(CAPTION_HEIGHT)).flex_none().flex().items_center().text_color(muted).border_b_1().border_color(wb.color("editorGroup.border")).children(names)
    }

    fn table(&self, wb: &Workbench, columns: Columns, cx: &Context<Self>) -> Div {
        let rows = uniform_list(
            "history-revisions", self.count(),
            cx.processor(move |view, range: Range<usize>, _, cx| {
                let Some(owner) = view.owner.upgrade() else { return Vec::new() };
                let wb = owner.read(cx);
                range.filter_map(|row| view.revision_row(row, wb, columns, cx)).collect()
            }),
        ).track_scroll(&self.table_scroll).size_full();
        let border = wb.color("editorGroup.border");
        div().flex_1().min_h_0().flex().flex_col().border_1().border_color(border)
            .child(columns.row(wb, ["Version", "Date", "Author", "Commit Message"].map(String::from)))
            .child(div().id("history-list").role(Role::List).aria_label("File Revisions").track_focus(&self.table_focus)
                .relative().flex_1().min_h_0().overflow_hidden().child(rows))
    }

    fn revision_row(&self, row: usize, wb: &Workbench, columns: Columns, cx: &Context<Self>) -> Option<AnyElement> {
        let index = self.index(row)?;
        let revision = &self.history.revisions[index];
        let selected = (self.anchor.min(self.row)..=self.anchor.max(self.row)).contains(&row);
        let (version, date) = match revision.id {
            Some(id) => (id.short(), date_text(revision.time, "%d.%m.%Y, %H:%M")),
            None => ("Local Changes".into(), String::new()),
        };
        let subject = if revision.id.is_some() { one_line(&revision.subject).into_owned() } else { String::new() };
        let fields = [version, date, one_line(&revision.author).into_owned(), subject];
        let label = fields.join(", ");
        let item = columns.row(wb, fields)
            .id(("history-revision", index)).debug_selector(move || format!("history-revision-{index}"))
            .role(Role::ListItem).aria_label(label).aria_selected(selected).cursor_pointer()
            .when(selected, |item| {
                item.bg(wb.color("list.activeSelectionBackground")).text_color(wb.foreground_or("list.activeSelectionForeground"))
                    .when_some(wb.theme.color("contrastActiveBorder"), |item, border| item.border_1().border_color(border))
            })
            .when(!selected, |item| item.hover(|style| style.bg(wb.color("list.hoverBackground"))))
            .on_click(cx.listener(move |view, event: &ClickEvent, window, cx| {
                window.focus(&view.table_focus, cx);
                view.select(row, event.modifiers().shift, cx);
            }));
        Some(item.into_any_element())
    }

    fn message(&self, wb: &Workbench) -> Div {
        let message = self.index(self.row).filter(|_| self.row == self.anchor).map(|index| self.history.revisions[index].message.clone());
        div().flex_none().mt(px(8.)).flex().flex_col().gap(px(4.))
            .child("Commit Message:")
            .child(div().id("history-message").debug_selector(|| "history-message".into()).role(Role::Document)
                .aria_label("Commit Message").h(px(60.)).p(px(2.)).line_height(px(18.)).border_1().border_color(wb.color("editorGroup.border"))
                .overflow_y_scroll().track_scroll(&self.message_scroll).children(message))
    }
}

#[derive(Clone, Copy)]
struct Columns([f32; 3]);

impl Columns {
    fn new(width: f32) -> Self {
        Self([(width * 0.136).max(104.), (width * 0.134).max(148.), (width * 0.16).max(104.)])
    }

    fn row(self, wb: &Workbench, fields: [String; 4]) -> Div {
        let border = wb.color("editorGroup.border");
        let cells = fields.into_iter().enumerate().map(|(column, text)| {
            let cell = div().h_full().flex().items_center().px(px(7.)).child(div().min_w_0().truncate().child(text));
            match self.0.get(column) {
                Some(&width) => cell.w(px(width)).flex_none().border_r_1().border_color(border),
                None => cell.flex_1().min_w_0(),
            }
        });
        div().w_full().h(px(ROW_HEIGHT)).flex_none().flex().items_center().overflow_hidden().border_b_1().border_color(border).children(cells)
    }
}
