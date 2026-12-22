//! links.ts::attrToQuestionLink, popup.ts and PopupWindow.vue. The dialog belongs
//! to its UserView tab. It does not occupy the workbench's global dialog queue.
use super::super::{Phase, TabId, View, Workbench, buttons::ButtonTicket, links::Source, widgets::enabled_link as enabled};
use gpui::{AnyElement, ClickEvent, Context, FontWeight, Keystroke, Role, ScrollHandle, Window, div, prelude::*, px};
use serde_json::Value;
use std::rc::Rc;

struct Item {
    label: String,
    hint: Option<String>,
    variant: Value,
    link: Value,
    enabled: bool,
    row: usize,
}

enum Row {
    Text(String),
    Heading(String),
    Item(usize),
}

pub(in crate::workbench::ozma) struct Choice {
    source: Source,
    ticket: ButtonTicket,
    session: String,
    token: Rc<()>,
    title: String,
    rows: Vec<Row>,
    items: Vec<Item>,
    active: usize,
    dismiss: Option<usize>,
    scroll: ScrollHandle,
}

fn attr<'a>(value: &'a Value, name: &str) -> &'a Value {
    value.as_object().and_then(|obj| obj.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)))
        .map_or(&Value::Null, |(_, v)| v)
}

fn list(raw: &Value) -> impl Iterator<Item = &Value> {
    raw.as_array().into_iter().flatten().filter(|row| row.is_object() && row["visible"] != false)
}

impl Source {
    pub(in crate::workbench::ozma) fn popup_text(&self, raw: &Value) -> Option<String> {
        if raw.is_boolean() || raw.is_number() {
            return Some(raw.to_string());
        }
        self.label(raw).filter(|v| !v.trim().is_empty()).map(str::to_owned)
    }
}

impl Choice {
    pub(in crate::workbench::ozma) fn new(view: &View, source: Source, link: &Value, question: bool) -> Self {
        let mut choice = Self {
            source, ticket: view.button_ticket(), session: view.session.clone(), token: Rc::new(()),
            title: String::new(), rows: Vec::new(), items: Vec::new(), active: 0, dismiss: None, scroll: ScrollHandle::new(),
        };
        if question {
            choice.question(link);
        } else {
            choice.popup(&link["popup"]);
        }
        choice.active = choice.items.iter().position(|item| item.enabled).unwrap_or(choice.items.len());
        choice
    }

    pub(in crate::workbench::ozma) fn tab(&self) -> TabId {
        self.ticket.view.tab
    }

    fn question(&mut self, link: &Value) {
        let raw = &link["question"];
        let russian = exthost::language_packs::nls().language.split(['-', '_']).next() == Some("ru");
        let (title, yes, no) = if russian { ("Подтвердите действие", "Да", "Нет") } else { ("Confirm Action", "Yes", "No") };
        self.title = self.source.label(attr(raw, "title")).unwrap_or(title).to_owned();
        if let Some(message) = self.source.label(attr(raw, "message")).filter(|s| *s != self.title) {
            self.rows.push(Row::Text(message.to_owned()));
        }
        for (key, title, fallback, style) in [("yes", "okTitle", yes, "okVariant"), ("no", "cancelTitle", no, "cancelVariant")] {
            let next = &link[key];
            if next["visible"] == false {
                continue;
            }
            // Closing a question means "no". A missing branch just ends the chain.
            let enabled = next.is_null() || enabled(next) && self.source.accepts(next);
            if key == "no" && enabled {
                self.dismiss = Some(self.items.len());
            }
            let mut variant = attr(raw, style).clone();
            if key == "yes" && variant.is_null() {
                variant = Value::from("primary");
            }
            self.add(Item {
                label: self.source.label(attr(raw, title)).unwrap_or(fallback).to_owned(),
                hint: None, variant, link: next.clone(), enabled, row: self.rows.len(),
            });
        }
    }

    fn add(&mut self, item: Item) {
        self.rows.push(Row::Item(self.items.len()));
        self.items.push(item);
    }

    fn options(&mut self, raw: &Value, mut heading: Option<String>, available: bool) {
        for item in list(raw) {
            let next = &item["link"];
            let Some(label) = self.source.popup_text(&item["label"]) else { continue };
            if next["visible"] == false || !self.source.accepts(next) {
                continue;
            }
            if let Some(title) = heading.take() {
                self.rows.push(Row::Heading(title));
            }
            self.add(Item {
                label, hint: self.source.popup_text(&item["hint"]), variant: item["variant"].clone(),
                enabled: available && enabled(item) && enabled(next), link: next.clone(), row: self.rows.len(),
            });
        }
    }

    fn popup(&mut self, popup: &Value) {
        self.title = self.source.popup_text(&popup["title"]).expect("validated popup title");
        if let Some(text) = self.source.popup_text(&popup["subtitle"]) {
            self.rows.push(Row::Text(text));
        }
        for field in list(&popup["fields"]) {
            if let (Some(label), Some(value)) = (self.source.popup_text(&field["label"]), self.source.popup_text(&field["value"])) {
                self.rows.push(Row::Text(format!("{label}    {value}")));
            }
        }
        for section in list(&popup["sections"]) {
            self.options(&section["items"], self.source.popup_text(&section["title"]), enabled(section));
        }
        if self.items.is_empty() && let Some(text) = self.source.popup_text(&popup["empty"]) {
            self.rows.push(Row::Text(text));
        }
        self.options(&popup["buttons"], None, true);
    }

    fn move_focus(&mut self, backward: bool) {
        // The final position is always Close, even in an empty or disabled popup.
        let count = self.items.len() + 1;
        loop {
            self.active = (self.active + if backward { count - 1 } else { 1 }) % count;
            let Some(item) = self.items.get(self.active) else { break };
            if item.enabled {
                self.scroll.scroll_to_item(item.row);
                break;
            }
        }
    }
}

impl Workbench {
    fn ozma_answer(&mut self, token: &Rc<()>, index: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let Phase::Choosing(choice) = &view.phase else { return };
        if !Rc::ptr_eq(&choice.token, token) || choice.session != view.session || view.button_ticket() != choice.ticket
            || index.is_some_and(|i| choice.items.get(i).is_none_or(|item| !item.enabled))
        {
            return;
        }
        let Phase::Choosing(mut choice) = std::mem::replace(&mut view.phase, Phase::Idle) else { unreachable!() };
        if self.ozma_button_view(choice.ticket).is_none() {
            self.ozma.as_mut().unwrap().phase = Phase::Choosing(choice);
            return;
        }
        window.focus(&self.editor_focus, cx);
        let view = self.ozma.as_mut().unwrap();
        if choice.source.available(view) {
            let link = index.or(choice.dismiss).map_or(Value::Null, |i| choice.items[i].link.take());
            let step = view.follow_result(choice.source, &link, None);
            self.ozma_result_step(step, window, cx);
        }
        cx.notify();
    }

    pub(in crate::workbench::ozma) fn ozma_choice_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if key.modifiers.platform || key.modifiers.control || key.modifiers.alt {
            return false;
        }
        let Some(view) = self.ozma.as_mut() else { return false };
        let Phase::Choosing(choice) = &mut view.phase else { return false };
        match key.key.as_str() {
            "escape" | "enter" | "space" => {
                let index = (key.key != "escape" && choice.active < choice.items.len()).then_some(choice.active);
                let token = choice.token.clone();
                self.ozma_answer(&token, index, window, cx);
            }
            "tab" | "down" | "up" | "left" | "right" => {
                choice.move_focus(matches!(key.key.as_str(), "up" | "left") || key.key == "tab" && key.modifiers.shift);
                cx.notify();
            }
            _ => return false,
        }
        true
    }

    pub(in crate::workbench::ozma) fn ozma_choice_panel(&self, choice: &Choice, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let token = choice.token.clone();
        let close = self.ozma_icon_button("ozma-choice-close", "close", "Close", cx, move |wb, w, cx| wb.ozma_answer(&token, None, w, cx))
            .when(choice.active == choice.items.len(), |d| d.border_1().border_color(p.focus));
        let header = div().flex().items_center().gap(px(8.)).flex_none()
            .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(choice.title.clone()))
            .child(close);
        let mut rows = div().id("ozma-choice-list").track_scroll(&choice.scroll).overflow_y_scroll()
            .flex().flex_col().gap(px(6.)).min_h_0().min_w_0();
        for (row_index, row) in choice.rows.iter().enumerate() {
            let index = match row {
                Row::Text(text) | Row::Heading(text) => {
                    rows = rows.child(div().id(("ozma-choice-text", row_index)).flex_none()
                        .role(Role::Label).aria_label(text.clone()).child(text.clone())
                        .when(matches!(row, Row::Heading(_)), |d| d.pt(px(6.)).font_weight(FontWeight::SEMIBOLD).text_color(p.muted)));
                    continue;
                }
                Row::Item(i) => *i,
            };
            let item = &choice.items[index];
            let token = choice.token.clone();
            let primary = item.enabled && item.variant == "primary";
            let tint = self.ozma_variant(&item.variant).fill.filter(|_| item.enabled && !self.theme.kind.is_high_contrast());
            let fill = if primary { p.accent } else { tint.map_or(p.surface, |color| p.status_fill(color)) };
            let button = div().id(("ozma-choice", index)).debug_selector(move || format!("ozma-choice-{index}"))
                .role(Role::Button).aria_label(item.label.clone()).aria_disabled(!item.enabled).aria_selected(index == choice.active)
                .flex_none().flex().flex_col().min_w_0().px(px(10.)).py(px(7.)).rounded(px(6.))
                .border_1().border_color(if index == choice.active { p.focus } else { p.control })
                .bg(fill).text_color(if primary { p.on_accent } else if item.enabled { p.text } else { p.muted })
                .child(item.label.clone())
                .when_some(item.hint.clone(), |d, hint| d.aria_description(hint.clone()).child(div().text_color(if primary { p.on_accent } else { p.muted }).child(hint)))
                .when(item.enabled, |d| d.cursor_pointer().hover(|s| s.border_color(p.focus))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, w, cx| {
                        cx.stop_propagation();
                        wb.ozma_answer(&token, Some(index), w, cx);
                    })));
            rows = rows.child(button);
        }
        let panel = div().id("ozma-choice-dialog").role(Role::Dialog).aria_label(choice.title.clone())
            .flex().flex_col().gap(px(10.)).p(px(14.)).min_w_0().min_h_0().w_full().max_w(px(640.)).max_h_full()
            .rounded(px(crate::workbench::islands::CARD_RADIUS)).border_1().border_color(p.card_border)
            .bg(p.surface).shadow_lg().child(header).child(rows);
        div().flex().flex_1().min_h_0().min_w_0().items_center().justify_center().child(panel).into_any_element()
    }
}
