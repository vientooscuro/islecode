//! A query's card in the conversation: the header with its actions, then a table, a chart or a few large numbers.
//! The outer list measures a turn once, so a card's height follows from its data alone.
use super::super::{HoverContent, HoverOptions, list_scroll::ListId, panel::text_width};
use super::card::{Card, Figure, Loaded, Plot, State, compact, grouped, one_line};
use super::data::Place;
use super::query_view::{blocks, query_text};
use super::*;
use crate::menus::MenuAction;
use crate::workbench::database_page::{AskKind, ask_draft};
use gpui::{
    Bounds, ClickEvent, DispatchPhase, Div, ElementId, FontFeatureTag, FontFeatures, FontWeight, ListHorizontalSizingBehavior, MouseMoveEvent, PathBuilder,
    Pixels, Rgba, Role, Stateful, TextAlign, TextRun, canvas, fill, point, size, uniform_list,
};
use std::rc::Rc;

const ROW: f32 = 24.;
const TABLE: f32 = 260.;
const CHART: f32 = 168.;
const TEXT: f32 = 12.;
const AXIS_TEXT: f32 = 10.;
/// Before the first layout the table does not know its width.
const FIRST_WIDTH: f32 = 1600.;
const SERIES: [&str; 4] = ["charts.blue", "charts.orange", "charts.green", "charts.purple"];

fn digits() -> FontFeatures {
    FontFeatures::new([(FontFeatureTag::expect_valid(*b"tnum"), 1)])
}

fn seconds(elapsed: f64) -> String {
    if elapsed < 100. {
        "<0.1 s".into()
    } else {
        format!("{:.1} s", elapsed / 1000.)
    }
}

/// Where a card stands. In a chat its height follows from its rows, elsewhere it fills its box.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Look {
    Chat,
    Board,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Command {
    Tab,
    Pin,
    Rename,
    Earlier,
    Later,
    Remove,
    Csv,
    Markdown,
    Query,
    Editor,
    Run,
    Analyze,
}

impl Workbench {
    pub(super) fn agent_card_button(
        &self,
        card: &Card,
        name: &'static str,
        icon: &str,
        label: &'static str,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, u64, &ClickEvent, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        let card = card.id;
        let id = ElementId::from((name, card as usize));
        div()
            .id(id.clone())
            .debug_selector(move || name.into())
            .role(Role::Button)
            .aria_label(label)
            .flex_none()
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .child(self.icon(icon, 22., 14., self.foreground_or("descriptionForeground")))
            .child(self.hover_target(id, HoverContent::Text(label.into()), HoverOptions::element()))
            .on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                cx.stop_propagation();
                action(wb, card, event, window, cx);
                cx.notify();
            }))
    }

    pub(super) fn agent_card_command(&mut self, id: u64, command: Command, window: &mut Window, cx: &mut Context<Self>) {
        match command {
            Command::Run => return self.refresh_agent_card(id, cx),
            Command::Tab => return self.open_agent_card(id, window, cx),
            Command::Pin => return self.pin_agent_card(id, window, cx),
            Command::Rename => return self.rename_board_card(id, window, cx),
            Command::Earlier => return self.move_board_card(id, false, cx),
            Command::Later => return self.move_board_card(id, true, cx),
            Command::Remove => return self.remove_board_card(id, cx),
            Command::Analyze => return self.analyze_agent_card(id, window, cx),
            _ => (),
        }
        let Some((place, card)) = self.agent_card_mut(id) else { return };
        if let Command::Query = command {
            let detail = Attachment {
                blocks: None,
                label: format!("Query · {}", card.query.show.title),
                text: query_text(&card.query, &card.sources).into(),
                query: blocks(&card.query, &card.sources),
                image: None,
            };
            match place {
                Place::Chat(_) => self.agent_chat.active_mut().detail = Some(detail),
                Place::Board(path) => self.review_board_card(&path, id),
                Place::Tab => (),
            }
            cx.notify();
            return;
        }
        let Some(loaded) = card.loaded().cloned() else { return };
        match command {
            Command::Csv => cx.write_to_clipboard(gpui::ClipboardItem::new_string(loaded.rows.csv())),
            Command::Markdown => cx.write_to_clipboard(gpui::ClipboardItem::new_string(loaded.rows.markdown())),
            Command::Editor => self.open_untitled_with_contents(&loaded.rows.csv(), window, cx),
            _ => (),
        }
    }

    /// Fills a draft about a card's query in a chat of its own, unless the open one is new. It never sends.
    fn analyze_agent_card(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((_, card)) = self.agent_card_mut(id) else { return };
        let [source] = card.sources.as_slice() else { return };
        let elapsed = card.loaded().map(|loaded| loaded.rows.elapsed as u64);
        let text = ask_draft(AskKind::Slow(elapsed), card.query.item.as_deref().unwrap_or_default(), &card.query.text, None);
        let source = serde_json::json!({ "id": source.id, "name": source.name, "engine": source.engine, "production": source.production });
        let outcome = self.ask_agent_data(Some(&serde_json::json!({ "source": source, "text": text })), window, cx);
        if let Outcome::Ready(Err(error)) = outcome {
            self.agent_chat.active_mut().notice = error["message"].as_str().map(str::to_owned);
        }
    }

    pub(super) fn agent_card_menu(&mut self, id: u64, event: &ClickEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some((place, card)) = self.agent_card_mut(id) else { return };
        let (rows, idle) = (card.loaded().is_some(), !card.running);
        let board = matches!(place, Place::Board(_));
        // The rows of a join meet on this computer, so no database has a plan of it.
        let planned = card.query.inputs.is_empty();
        // The groups between separators.
        let items = [
            (0, "agents.card.tab", "Open in Tab", place != Place::Tab, true, Command::Tab),
            (0, "agents.card.pin", "Pin to Board...", !board, true, Command::Pin),
            (0, "agents.card.query", "Show Query", place != Place::Tab, true, Command::Query),
            (0, "agents.card.run", if board { "Refresh" } else { "Run Again" }, true, idle, Command::Run),
            (0, "agents.card.analyze", "Analyze with Agent", planned, true, Command::Analyze),
            (1, "agents.card.csv", "Copy as CSV", true, rows, Command::Csv),
            (1, "agents.card.markdown", "Copy as Markdown", true, rows, Command::Markdown),
            (1, "agents.card.editor", "Open Rows in Editor", true, rows, Command::Editor),
            (2, "agents.card.rename", "Rename...", board, true, Command::Rename),
            (2, "agents.card.earlier", "Move Earlier", board, true, Command::Earlier),
            (2, "agents.card.later", "Move Later", board, true, Command::Later),
            (3, "agents.card.remove", "Remove from Board", board, true, Command::Remove),
        ];
        let mut actions = Vec::new();
        let mut last = 0;
        for &(group, id, title, _, enabled, _) in items.iter().filter(|item| item.3) {
            if group != last {
                actions.push(MenuAction::Separator);
                last = group;
            }
            actions.push(MenuAction::Command {
                id: id.into(),
                title: title.into(),
                enabled,
                checked: false,
                alt: None,
            });
        }
        self.show_context_menu_actions(
            actions,
            &Default::default(),
            Bounds::new(event.position(), Default::default()),
            Vec::new(),
            window,
            cx,
        );
        if let Some(menu) = &mut self.context_menu {
            for (_, name, _, _, _, command) in items {
                menu.item_runs
                    .insert(name.into(), Rc::new(move |wb, window, cx| wb.agent_card_command(id, command, window, cx)));
            }
        }
    }

    /// The second line of a card. Only a chat says what its agent saw.
    pub(super) fn agent_card_summary(&self, card: &Card, chat: bool) -> String {
        match &card.state {
            _ if card.running => format!("{} · Running…", card.source_names()),
            State::Unread => card.source_names(),
            State::Released => format!("{} · Rows released to save memory", card.source_names()),
            State::Ready(loaded) => {
                let rows = &loaded.rows;
                let count = grouped(&rows.count.to_string());
                let count = match (rows.truncated, rows.count) {
                    (true, _) => format!("First {count} rows"),
                    (false, 1) => "1 row".into(),
                    (false, _) => format!("{count} rows"),
                };
                let access = match (chat, card.shared) {
                    (false, _) => "",
                    (true, true) => " · Shared",
                    (true, false) => " · Private",
                };
                format!("{} · {count} · {}{access}", card.source_names(), seconds(rows.elapsed))
            }
        }
    }

    pub(super) fn agent_card(&self, card: &Card, look: Look, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let muted = self.foreground_or("descriptionForeground");
        let title: SharedString = card.query.show.title.clone().into();
        let fill = look == Look::Board;
        let summary = self.agent_card_summary(card, !fill);
        let name = div().id(("agents-card-title", card.id as usize)).debug_selector(|| "agents-card-title".into());
        let name = if fill { self.draggable_card_title(card, name) } else { name };
        let mut header = div().flex().flex_none().items_center().gap(px(2.)).pl(px(10.)).pr(px(4.)).py(px(5.)).child(
            name.flex_1()
                .min_w_0()
                .child(div().truncate().font_weight(FontWeight::SEMIBOLD).line_height(px(17.)).child(title.clone()))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .text_size(px(11.))
                        .line_height(px(15.))
                        .text_color(muted)
                        .child(div().min_w_0().truncate().child(summary))
                        .children((fill && card.production()).then(|| self.agent_production_label("agents-card-production"))),
                ),
        );
        if let Some(loaded) = card.loaded() {
            if loaded.figure.is_some() {
                let chart = if matches!(loaded.figure, Some(Figure::Stat(_))) {
                    "Show Numbers"
                } else {
                    "Show Chart"
                };
                let (icon, label) = if card.figure { ("table", "Show Table") } else { ("graph", chart) };
                header = header.child(self.agent_card_button(card, "agents-card-view", icon, label, cx, |wb, id, _, _, cx| {
                    let Some((place, card)) = wb.agent_card_mut(id) else { return };
                    card.figure = !card.figure;
                    wb.agent_place_changed(&place, cx);
                }));
            }
            header = header.child(
                self.agent_card_button(card, "agents-card-tab", "screen-full", "Open in Tab", cx, |wb, id, _, window, cx| {
                    wb.agent_card_command(id, Command::Tab, window, cx)
                }),
            );
        }
        if card.loaded().is_some() && !fill {
            header = header.child(
                self.agent_card_button(card, "agents-card-copy", "copy", "Copy as CSV", cx, |wb, id, _, window, cx| {
                    wb.agent_card_command(id, Command::Csv, window, cx)
                }),
            );
        }
        if !card.running {
            header = header.child(self.agent_card_button(
                card,
                "agents-card-run",
                "refresh",
                if fill { "Refresh" } else { "Run Again" },
                cx,
                |wb, id, _, window, cx| wb.agent_card_command(id, Command::Run, window, cx),
            ));
        }
        header = header.child(
            self.agent_card_button(card, "agents-card-more", "ellipsis", "More", cx, |wb, id, event, window, cx| {
                wb.agent_card_menu(id, event, window, cx)
            }),
        );
        let body = card.loaded().map(|loaded| match &loaded.figure {
            Some(Figure::Plot(plot)) if card.figure => self.agent_card_chart(card, loaded, plot, fill).into_any_element(),
            Some(Figure::Stat(entries)) if card.figure => {
                let numbers = self.agent_card_numbers(entries);
                numbers
                    .when(fill, |numbers| numbers.flex_1().items_center().content_center().justify_center().pb(px(28.)))
                    .into_any_element()
            }
            _ => self.agent_card_table(card, loaded, fill, window, cx).into_any_element(),
        });
        let bare = fill && body.is_none();
        let empty = (bare && card.problem.is_none()).then(|| {
            let middle = div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap_2()
                .pb(px(24.))
                .text_size(px(TEXT))
                .text_color(muted);
            match &card.missing {
                Some(missing) => {
                    let text = if card.connecting.is_some() {
                        format!("Connecting to {}…", missing.name)
                    } else {
                        format!("{} is not connected.", missing.name)
                    };
                    middle.child(text).child(self.agent_connect_button(card, missing, cx))
                }
                None => middle.child(if card.running { "Reading…" } else { "Refresh to read the rows." }),
            }
        });
        div()
            .id(("agents-card", card.id as usize))
            .debug_selector(|| "agents-card".into())
            .role(Role::Group)
            .aria_label(title)
            .w_full()
            .min_w_0()
            .map(|card| if fill { card.h_full().flex().flex_col() } else { card.my_1() })
            .overflow_hidden()
            .rounded(px(self.ui_radius(6.)))
            .border_1()
            .border_color(self.color("editorWidget.border"))
            .bg(self.color("editorWidget.background"))
            .child(header)
            .children(
                card.loaded()
                    .and_then(|loaded| loaded.warning())
                    .map(|warning| self.agent_card_warning(warning)),
            )
            .children((!bare || card.problem.is_some()).then(|| self.agent_card_trouble(card, cx)).flatten())
            .children(body)
            .children(empty)
    }

    /// Why a card outside a chat has no fresh rows, with the way out.
    pub(super) fn agent_card_trouble(&self, card: &Card, cx: &mut Context<Self>) -> Option<Div> {
        let row = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .px(px(10.))
            .pb(px(6.))
            .text_size(px(TEXT))
            .line_height(px(16.));
        if let Some(missing) = &card.missing {
            let color = self.foreground_or("descriptionForeground");
            let text = if card.connecting.is_some() {
                format!("Connecting to {}…", missing.name)
            } else {
                format!("{} is not connected.", missing.name)
            };
            return Some(
                row.text_color(color)
                    .child(self.icon("debug-disconnect", 16., 13., color))
                    .child(div().flex_1().min_w_0().truncate().child(text))
                    .child(self.agent_connect_button(card, missing, cx)),
            );
        }
        let problem = card.problem.clone()?;
        let color = self.foreground_or("errorForeground");
        Some(
            row.debug_selector(|| "agents-card-problem".into())
                .text_color(color)
                .child(self.icon("error", 16., 13., color))
                .child(div().min_w_0().max_h(px(64.)).overflow_hidden().child(problem)),
        )
    }

    fn agent_connect_button(&self, card: &Card, missing: &agent_runtime::Source, cx: &mut Context<Self>) -> Stateful<Div> {
        let label: SharedString = match card.connecting {
            Some(_) => "Stop Waiting".into(),
            None => format!("Connect {}", missing.name).into(),
        };
        let (id, hover) = (card.id, self.color("toolbar.hoverBackground"));
        div()
            .id(("agents-card-connect", id as usize))
            .debug_selector(|| "agents-card-connect".into())
            .role(Role::Button)
            .aria_label(label.clone())
            .max_w(px(220.))
            .h(px(22.))
            .px(px(self.button_padding(8., 22.)))
            .rounded(px(self.button_radius(5.)))
            .bg(self.color("list.inactiveSelectionBackground"))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .truncate()
            .line_height(px(22.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(self.foreground_or("foreground"))
            .child(label)
            .on_click(cx.listener(move |wb, _, window, cx| {
                cx.stop_propagation();
                wb.connect_card_source(id, window, cx)
            }))
    }

    pub(super) fn agent_card_warning(&self, warning: String) -> Div {
        let color = self.foreground_or("editorWarning.foreground");
        div()
            .debug_selector(|| "agents-card-warning".into())
            .flex()
            .items_center()
            .gap_1()
            .px(px(8.))
            .pb(px(5.))
            .text_size(px(11.))
            .line_height(px(15.))
            .text_color(color)
            .child(self.icon("warning", 15., 12., color))
            .child(div().min_w_0().child(warning))
    }

    pub(super) fn agent_card_numbers(&self, entries: &[(SharedString, SharedString)]) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let entry = |(label, value): &(SharedString, SharedString)| {
            div()
                .min_w_0()
                .max_w_full()
                .child(
                    div()
                        .truncate()
                        .text_size(px(26.))
                        .line_height(px(32.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .font_features(digits())
                        .child(value.clone()),
                )
                .child(div().truncate().text_size(px(TEXT)).line_height(px(16.)).text_color(muted).child(label.clone()))
        };
        div()
            .flex()
            .flex_wrap()
            .gap_x(px(28.))
            .gap_y(px(8.))
            .px(px(10.))
            .pt(px(2.))
            .pb(px(10.))
            .children(entries.iter().map(entry))
    }

    pub(super) fn agent_card_table(&self, card: &Card, loaded: &Arc<Loaded>, fill: bool, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let rows = &loaded.rows;
        let border = self.color("editorWidget.border");
        let muted = self.foreground_or("descriptionForeground");
        let edges = card.edges.get_or_init(|| {
            let mut edge = 0.;
            let mut edges = vec![0.];
            for column in &rows.columns {
                // Two texts per column, however many rows there are.
                // The cells draw every digit as wide as a zero.
                let sample: String = column.sample.chars().map(|c| if c.is_ascii_digit() { '0' } else { c }).collect();
                let width = text_width(&column.name, TEXT, window).max(text_width(&sample, TEXT, window));
                edge += (width.ceil() + 22.).clamp(48., 260.);
                edges.push(edge);
            }
            Rc::new(edges)
        });
        let total = edges.last().copied().unwrap_or_default();
        let base = card.scroll.0.borrow().base_handle.clone();
        let left = -f32::from(base.offset().x);
        let mut width = f32::from(base.bounds().size.width);
        if width <= 0. {
            width = FIRST_WIDTH;
        }
        let first = edges.partition_point(|&edge| edge <= left).saturating_sub(1);
        let last = edges.partition_point(|&edge| edge < left + width).min(rows.columns.len());
        let shown = first.min(last)..last;
        let place = {
            let edges = edges.clone();
            move |column: usize| {
                div()
                    .absolute()
                    .top_0()
                    .h_full()
                    .left(px(edges[column]))
                    .w(px(edges[column + 1] - edges[column]))
                    .px(px(10.))
            }
        };
        let card_id = card.id as usize;
        let mut headings = div().absolute().top_0().h_full().left(px(-left)).w(px(total));
        for index in shown.clone() {
            let column = &rows.columns[index];
            let hover = column
                .kind
                .as_ref()
                .map_or_else(|| column.name.to_string(), |kind| format!("{} · {kind}", column.name));
            headings = headings.child(
                place(index)
                    .id(("agents-card-heading", index))
                    .role(Role::ColumnHeader)
                    .aria_label(column.name.clone())
                    .child(div().truncate().when(column.numeric, |cell| cell.text_right()).child(column.name.clone()))
                    .child(self.hover_target(
                        ElementId::from(SharedString::from(format!("agents-card-{card_id}-{index}"))),
                        HoverContent::Text(hover),
                        HoverOptions::element(),
                    )),
            );
        }
        let table = div()
            .id(("agents-card-table", card_id))
            .debug_selector(|| "agents-card-table".into())
            .role(Role::Table)
            .aria_label("Query Result")
            .aria_row_count(rows.count + 1)
            .aria_column_count(rows.columns.len())
            .w_full()
            .min_w_0()
            .when(fill, |table| table.flex_1().min_h_0().flex().flex_col())
            .text_size(px(TEXT))
            .line_height(px(ROW))
            .font_features(digits())
            .border_t_1()
            .border_color(border)
            .child(
                div()
                    .relative()
                    .overflow_hidden()
                    .flex_none()
                    .h(px(ROW))
                    .border_b_1()
                    .border_color(border)
                    .text_color(muted)
                    .font_weight(FontWeight::MEDIUM)
                    .child(headings),
            );
        if rows.count == 0 {
            return table.child(div().h(px(40.)).line_height(px(40.)).px(px(10.)).text_color(muted).child("No Rows"));
        }
        let hover = self.color("list.hoverBackground");
        let line = crate::theme::color_mix(border, 0.45, gpui::transparent_black().into());
        let data = loaded.clone();
        let widths = edges.clone();
        let list = uniform_list(
            ("agents-card-rows", card_id),
            rows.count,
            cx.processor(move |wb: &mut Workbench, range: std::ops::Range<usize>, _, _| {
                #[cfg(test)]
                wb.agent_chat.rows_drawn.set(range.len());
                let foreground = wb.foreground_or("foreground");
                range
                    .map(|row| {
                        let mut line = div()
                            .id(row)
                            .role(Role::Row)
                            .aria_row_index(row + 1)
                            .relative()
                            .h(px(ROW))
                            .w(px(total))
                            .min_w_full()
                            .border_b_1()
                            .border_color(line)
                            .hover(move |row| row.bg(hover));
                        for index in shown.clone() {
                            let value = data.rows.cell(row, index);
                            let text = SharedString::from(value.map_or_else(|| "NULL".into(), |value| one_line(value, 200)));
                            // About the text that fits: the hover has the rest.
                            let cut = value
                                .filter(|value| value.contains('\n') || value.chars().take(201).count() as f32 * 5.5 > widths[index + 1] - widths[index] - 20.);
                            line = line.child(
                                place(index)
                                    .id(index)
                                    .role(Role::Cell)
                                    .aria_label(text.clone())
                                    .aria_column_index(index)
                                    .text_color(if value.is_some() { foreground } else { muted })
                                    .child(div().truncate().when(data.rows.columns[index].numeric, |cell| cell.text_right()).child(text))
                                    .children(cut.map(|value| {
                                        let id = SharedString::from(format!("agents-card-{card_id}-{row}-{index}"));
                                        let whole = if value.len() > 2000 {
                                            format!("{}…", &value[..value.floor_char_boundary(2000)])
                                        } else {
                                            value.to_owned()
                                        };
                                        wb.hover_target(ElementId::from(id), HoverContent::Text(whole), HoverOptions::element())
                                    })),
                            );
                        }
                        line.into_any_element()
                    })
                    .collect::<Vec<_>>()
            }),
        )
        .track_scroll(&card.scroll)
        .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
        .size_full();
        let height = (rows.count as f32 * ROW).min(TABLE - ROW);
        table.child(
            div()
                .relative()
                .w_full()
                .map(|rows| if fill { rows.flex_1().min_h_0() } else { rows.h(px(height)) })
                .overflow_hidden()
                .child(list)
                .child(self.list_scroll_layer(ListId::AgentCard(card.id), cx)),
        )
    }

    pub(super) fn agent_card_chart(&self, card: &Card, loaded: &Arc<Loaded>, plot: &Plot, fill: bool) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let colors: Vec<Rgba> = SERIES.iter().map(|key| self.color(key)).collect();
        let hovered = card.hovered.get().filter(|&index| index < plot.labels.len());
        let mut legend = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .h(px(18.))
            .px(px(10.))
            .overflow_hidden()
            .whitespace_nowrap()
            .text_size(px(11.))
            .line_height(px(18.))
            .font_features(digits())
            .text_color(muted);
        if let Some(index) = hovered {
            legend = legend.child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(self.foreground_or("foreground"))
                    .child(plot.labels[index].clone()),
            );
        }
        for (series, color) in plot.series.iter().zip(&colors) {
            let text = match hovered {
                Some(index) => format!("{} {}", series.name, loaded.rows.cell(index, series.column).map_or("–".into(), grouped)),
                None => series.name.to_string(),
            };
            legend = legend.child(
                div()
                    .flex()
                    .min_w_0()
                    .items_center()
                    .gap_1()
                    .child(div().flex_none().size(px(7.)).rounded_full().bg(*color))
                    .child(div().min_w_0().truncate().child(text)),
            );
        }
        let kind = if plot.bars { "Bar Chart" } else { "Line Chart" };
        let label = format!("{kind} · {} · {} points", card.query.show.title, plot.labels.len());
        let paint = ChartPaint {
            data: loaded.clone(),
            colors,
            hovered: card.hovered.clone(),
            text: muted,
            grid: crate::theme::color_mix(self.color("charts.lines"), 0.35, gpui::transparent_black().into()),
            baseline: self.color("charts.lines"),
            band: self.color("list.hoverBackground"),
        };
        div()
            .pb(px(4.))
            .when(fill, |chart| chart.flex_1().min_h_0().flex().flex_col())
            .child(legend)
            .child(
                div()
                    .id(("agents-card-chart", card.id as usize))
                    .debug_selector(|| "agents-card-chart".into())
                    .role(Role::Image)
                    .aria_label(label)
                    .w_full()
                    .map(|chart| if fill { chart.flex_1().min_h_0() } else { chart.h(px(CHART)) })
                    .child(canvas(|_, _, _| (), move |bounds, _, window, cx| paint.paint(bounds, window, cx)).size_full()),
            )
    }
}

struct ChartPaint {
    data: Arc<Loaded>,
    colors: Vec<Rgba>,
    hovered: Rc<std::cell::Cell<Option<usize>>>,
    text: Rgba,
    grid: Rgba,
    baseline: Rgba,
    band: Rgba,
}

impl ChartPaint {
    fn paint(&self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut gpui::App) {
        let Some(Figure::Plot(plot)) = &self.data.figure else { return };
        let font = window.text_style().font();
        let shape = |text: SharedString, window: &Window| {
            let run = TextRun {
                len: text.len(),
                font: font.clone(),
                color: self.text.into(),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            window.text_system().shape_line(text, px(AXIS_TEXT), &[run], None)
        };
        let ticks = ((plot.max - plot.min) / plot.step).round().clamp(1., 8.) as usize;
        let values: Vec<_> = (0..=ticks)
            .map(|tick| plot.min + tick as f64 * plot.step)
            .map(|value| (value, shape(compact(value).into(), window)))
            .collect();
        let gutter = values.iter().map(|(_, line)| f32::from(line.width)).fold(0., f32::max).ceil() + 16.;
        let (left, right) = (f32::from(bounds.left()) + gutter, f32::from(bounds.right()) - 10.);
        let (top, bottom) = (f32::from(bounds.top()) + 8., f32::from(bounds.bottom()) - 18.);
        let count = plot.labels.len();
        if right - left < 20. || count == 0 {
            return;
        }
        let slot = (right - left) / count as f32;
        let y = |value: f64| bottom - ((value - plot.min) / (plot.max - plot.min)) as f32 * (bottom - top);
        let x = |index: usize| left + (index as f32 + 0.5) * slot;
        let rect = |x: f32, y: f32, width: f32, height: f32| Bounds::new(point(px(x), px(y)), size(px(width), px(height)));

        let hovered = self.hovered.get().filter(|&index| index < count);
        if let Some(index) = hovered {
            let width = slot.max(2.);
            window.paint_quad(fill(rect(x(index) - width / 2., top, width, bottom - top), self.band));
        }
        let zero = 0f64.clamp(plot.min, plot.max);
        for (value, line) in &values {
            let base = (value - zero).abs() < plot.step / 2.;
            window.paint_quad(fill(
                rect(left, y(*value).round(), right - left, 1.),
                if base { self.baseline } else { self.grid },
            ));
            let origin = point(px(left - 6. - f32::from(line.width)), px(y(*value) - 7.));
            let _ = line.paint(origin, px(14.), TextAlign::Left, None, window, cx);
        }
        // Labels keep a distance: every n-th one, by the widest of a bounded sample.
        let label = |index: usize, window: &Window| shape(one_line(&plot.labels[index], 14).into(), window);
        let widest = (0..count)
            .step_by(count.div_ceil(12))
            .map(|index| f32::from(label(index, window).width))
            .fold(0., f32::max);
        for index in (0..count).step_by((((widest + 10.) / slot).ceil() as usize).max(1)) {
            let line = label(index, window);
            let width = f32::from(line.width);
            let start = (x(index) - width / 2.).min(right - width).max(left - gutter + 4.);
            let _ = line.paint(point(px(start), px(bottom + 3.)), px(14.), TextAlign::Left, None, window, cx);
        }
        if plot.bars {
            let width = (slot * 0.72 / plot.series.len() as f32).min(36.);
            for (order, series) in plot.series.iter().enumerate() {
                let offset = (order as f32 - plot.series.len() as f32 / 2.) * width;
                for (index, value) in series.values.iter().enumerate() {
                    let Some(value) = value else { continue };
                    let (from, to) = (y(zero.max(*value)), y(zero.min(*value)));
                    let gap = if width > 4. { 1. } else { 0. };
                    let bar = rect(x(index) + offset, from, (width - gap).max(1.), (to - from).max(1.));
                    window.paint_quad(fill(bar, self.colors[order]).corner_radii(px(if width > 6. { 2. } else { 0. })));
                }
            }
        } else {
            for (series, color) in plot.series.iter().zip(&self.colors) {
                let mut path = PathBuilder::stroke(px(1.75));
                let mut drawing = false;
                for (index, value) in series.values.iter().enumerate() {
                    let Some(value) = value else {
                        drawing = false;
                        continue;
                    };
                    let at = point(px(x(index)), px(y(*value)));
                    if drawing {
                        path.line_to(at)
                    } else {
                        path.move_to(at)
                    }
                    drawing = true;
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, *color);
                }
                // A point between two gaps has no line, so few points show as dots.
                for (index, value) in series.values.iter().enumerate().filter(|(index, _)| count <= 40 || hovered == Some(*index)) {
                    if let Some(value) = value {
                        let radius = if hovered == Some(index) { 3.5 } else { 2.5 };
                        window.paint_quad(fill(rect(x(index) - radius, y(*value) - radius, radius * 2., radius * 2.), *color).corner_radii(px(radius)));
                    }
                }
            }
        }

        let hovered = self.hovered.clone();
        let view = window.current_view();
        let area = rect(left, top, right - left, bottom - top).intersect(&window.content_mask().bounds);
        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
            if phase != DispatchPhase::Bubble {
                return;
            }
            let index = area
                .contains(&event.position)
                .then(|| ((f32::from(event.position.x) - left) / slot) as usize)
                .filter(|&index| index < count);
            if hovered.replace(index) != index {
                cx.notify(view);
            }
        });
    }
}
