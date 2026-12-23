//! The editor tabs of this panel: one result as large as the editor, a board, and the answers of several agents. Each is
//! an empty read-only document whose path names what `AgentChat` holds.
use super::super::part_view::redraw_after_frame;
use super::card::{Card, Figure};
use super::card_view::Command;
use super::data::Place;
use super::query_view::blocks;
use super::*;
use crate::editor::{OpenEditor, TextDocument};
use gpui::{AnyElement, Div, FontWeight, MouseButton, Role, canvas};
use std::{cell::Cell, rc::Rc};

pub(in crate::workbench) const ANSWERS_SCHEME: &str = "isle-answers";
pub(in crate::workbench) const BOARD_SCHEME: &str = "isle-board";
pub(in crate::workbench) const RESULT_SCHEME: &str = "isle-result";
const QUERY: &str = "isle-agent-result-query";
const MAX_TABS: usize = 12;
/// From this width on, the chart stands beside the rows.
const WIDE: f32 = 860.;

pub(in crate::workbench) fn page_scheme(scheme: &str) -> bool {
    matches!(scheme, ANSWERS_SCHEME | BOARD_SCHEME | RESULT_SCHEME)
}

fn result_path(id: u64) -> PathBuf {
    PathBuf::from(format!("/{id}"))
}

/// Reads the width of the box it fills. A width of another class draws the page once more.
pub(super) fn measured(width: Rc<Cell<f32>>, class: fn(f32) -> usize) -> impl IntoElement {
    canvas(
        move |bounds, window, cx| {
            let before = width.replace(f32::from(bounds.size.width));
            if class(before) != class(width.get()) {
                redraw_after_frame(window, cx);
            }
        },
        |_, _, _, _| (),
    )
    .absolute()
    .inset_0()
}

impl Workbench {
    fn agent_page_card(&self, path: &Path) -> Option<&Card> {
        self.agent_chat.tabs.iter().find(|card| result_path(card.id) == path)
    }

    pub(in crate::workbench) fn agent_page_name(&self, editor: &OpenEditor) -> Option<String> {
        let document = editor.document();
        match document.scheme.as_str() {
            RESULT_SCHEME => Some(
                self.agent_page_card(&document.path)
                    .map_or_else(|| "Query Result".into(), |card| card.query.show.title.clone()),
            ),
            BOARD_SCHEME => Some(self.agent_board_name(&document.path)),
            ANSWERS_SCHEME => Some(self.agent_answers_name(&document.path)),
            _ => None,
        }
    }

    pub(in crate::workbench) fn agent_page_icon(scheme: &str) -> Option<&'static str> {
        match scheme {
            RESULT_SCHEME => Some("graph"),
            BOARD_SCHEME => Some("dashboard"),
            ANSWERS_SCHEME => Some("split-horizontal"),
            _ => None,
        }
    }

    pub(in crate::workbench) fn agent_page(&self, editor: &OpenEditor, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let (scheme, path) = {
            let document = editor.document();
            (document.scheme.clone(), document.path.clone())
        };
        let page = div()
            .id("agents-page")
            .flex_1()
            .min_h_0()
            .min_w_0()
            .relative()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(self.color("editor.background"))
            .text_color(self.foreground_or("foreground"))
            .text_size(px(13.))
            .line_height(px(19.));
        if scheme == BOARD_SCHEME {
            return page.child(self.agent_board(&path, window, cx)).into_any_element();
        }
        if scheme == ANSWERS_SCHEME {
            return page.child(self.agent_answers(&path, cx)).into_any_element();
        }
        match self.agent_page_card(&path) {
            Some(card) => page.child(self.agent_result(card, window, cx)),
            None => page.child(
                div()
                    .p(px(16.))
                    .text_color(self.foreground_or("descriptionForeground"))
                    .child("The rows of this result are gone. Run its query again from the chat or a board."),
            ),
        }
        .into_any_element()
    }

    /// Opens the page of `scheme` and `path`, or shows the tab that has it.
    pub(super) fn open_agent_page(&mut self, scheme: &str, path: &Path, window: &mut Window, cx: &mut Context<Self>) {
        self.leave_panel_group();
        self.leave_locked_group(scheme, path);
        match self.editors.editors.iter().position(|editor| editor.document().is(scheme, path)) {
            Some(index) => self.editors.activate(index),
            None => {
                let document = self.agent_page_document(scheme, path);
                self.editors.open(document, false);
            }
        }
        self.editors_changed(cx);
        window.focus(&self.agent_chat.page_focus.clone(), cx);
        cx.notify();
    }

    pub(in crate::workbench) fn agent_page_document(&self, scheme: &str, path: &Path) -> TextDocument {
        TextDocument::from_text(scheme, path, "", "utf8".into(), None, &self.languages, &self.settings.lock().unwrap())
    }

    /// Lets go of the rows and the answers whose tab is closed.
    pub(in crate::workbench) fn release_agent_pages(&mut self) {
        let AgentChat { tabs, boards, .. } = &mut *self.agent_chat;
        let editors = &self.editors;
        tabs.retain(|card| editors.model(RESULT_SCHEME, &result_path(card.id)).is_some());
        boards.retain(|board| editors.model(BOARD_SCHEME, &board.path).is_some());
        self.agent_chat.release_several(|id| self.editors.model(ANSWERS_SCHEME, &super::compare::answers_path(id)).is_some());
    }

    pub(super) fn open_agent_card(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((place, card)) = self.agent_card_mut(id) else { return };
        // A tab runs its query without the board's question, so the question comes first.
        match place {
            Place::Tab => return,
            Place::Board(path) if !card.approved => return self.refresh_board(&path, Some(id), cx),
            _ => (),
        }
        let card = card.copy();
        let path = result_path(card.id);
        self.agent_chat.tabs.push(card);
        // The oldest tab says that its rows are gone.
        if self.agent_chat.tabs.len() > MAX_TABS {
            self.agent_chat.tabs.remove(0);
        }
        self.open_agent_page(RESULT_SCHEME, &path, window, cx);
        self.agent_place_changed(&Place::Tab, cx);
    }

    fn agent_result(&self, card: &Card, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let border = self.color("editorWidget.border");
        let mut tools = div().flex().flex_none().items_center().gap(px(2.));
        for (name, icon, label, command) in [
            ("agents-result-pin", "pin", "Pin to Board...", Command::Pin),
            ("agents-result-copy", "copy", "Copy as CSV", Command::Csv),
            ("agents-result-run", "refresh", "Run Again", Command::Run),
        ] {
            let enabled = match command {
                Command::Csv => card.loaded().is_some(),
                Command::Run => !card.running,
                _ => true,
            };
            if enabled {
                tools = tools.child(self.agent_card_button(card, name, icon, label, cx, move |wb, id, _, window, cx| {
                    wb.agent_card_command(id, command, window, cx)
                }));
            }
        }
        tools = tools.child(
            self.agent_card_button(card, "agents-result-more", "ellipsis", "More", cx, |wb, id, event, window, cx| {
                wb.agent_card_menu(id, event, window, cx)
            }),
        );
        let header = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .pl(px(16.))
            .pr(px(10.))
            .py(px(10.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_size(px(15.))
                            .line_height(px(21.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(card.query.show.title.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .text_color(muted)
                            .child(div().min_w_0().truncate().child(self.agent_card_summary(card, false)))
                            .children(card.production().then(|| self.agent_production_label("agents-result-production"))),
                    ),
            )
            .child(tools);
        let width = self.agent_chat.page_width.clone();
        let wide = width.get() >= WIDE;
        let body = card.loaded().map(|loaded| {
            // The first column starts under the title.
            let table = div()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .pl(px(6.))
                .flex()
                .flex_col()
                .child(self.agent_card_table(card, loaded, true, window, cx));
            let body = div().flex_1().min_h_0().min_w_0().flex();
            match &loaded.figure {
                Some(Figure::Plot(plot)) => {
                    let chart = self.agent_card_chart(card, loaded, plot, true).pt(px(8.)).px(px(6.));
                    if wide {
                        let rows = div().flex_1().flex_basis(px(0.)).min_w_0().flex().flex_col().child(table);
                        body.child(rows)
                            .child(chart.flex_basis(px(0.)).min_w_0().h_full().border_l_1().border_t_1().border_color(border))
                    } else {
                        // A chart needs less height than a thousand rows.
                        body.flex_col().child(chart.flex_none().h(gpui::relative(0.42)).min_h(px(150.))).child(table)
                    }
                }
                Some(Figure::Stat(entries)) => body.flex_col().child(self.agent_card_numbers(entries).flex_none().px(px(16.))).child(table),
                None => body.flex_col().child(table),
            }
        });
        let empty = card.loaded().is_none().then(|| {
            let text = if card.running {
                "Reading…"
            } else {
                "Run the query again to read its rows."
            };
            div().flex_1().flex().items_center().justify_center().text_color(muted).child(text)
        });
        div()
            .debug_selector(|| "agents-result".into())
            .track_focus(&self.agent_chat.page_focus)
            .size_full()
            .flex()
            .flex_col()
            .child(measured(width, |width| usize::from(width >= WIDE)))
            .child(header)
            .children(
                card.loaded()
                    .and_then(|loaded| loaded.warning())
                    .map(|warning| self.agent_card_warning(warning).px(px(16.))),
            )
            .children(self.agent_card_trouble(card, cx).map(|row| row.px(px(16.))))
            .children(body)
            .children(empty)
            .child(self.agent_result_query(card, window, cx))
    }

    fn agent_result_query(&self, card: &Card, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let hover = self.color("list.hoverBackground");
        let open = !self.agent_chat.query_hidden;
        let header = div()
            .id("agents-result-query-toggle")
            .debug_selector(|| "agents-result-query-toggle".into())
            .role(Role::Button)
            .aria_label("Query")
            .aria_expanded(open)
            .flex()
            .items_center()
            .gap_1()
            .h(px(28.))
            .px(px(10.))
            .cursor_pointer()
            .text_size(px(12.))
            .hover(move |row| row.bg(hover))
            .child(self.icon(if open { "chevron-down" } else { "chevron-right" }, 16., 14., muted))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("Query"))
            .on_click(cx.listener(|wb, _, _, cx| {
                wb.agent_chat.query_hidden = !wb.agent_chat.query_hidden;
                cx.notify();
            }));
        let section = div().flex_none().border_t_1().border_color(self.color("editorWidget.border")).child(header);
        if !open {
            return section;
        }
        self.text_selection.begin(QUERY);
        let query = div()
            .id("agents-result-query")
            .px(px(16.))
            .pb(px(12.))
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx))
            .child(self.agent_query_blocks(QUERY, &blocks(&card.query, &card.sources), window));
        let query = self.text_selection_root(QUERY, query, cx);
        section.child(self.scrollable(QUERY, None, query, cx).max_h(px(190.)))
    }
}
