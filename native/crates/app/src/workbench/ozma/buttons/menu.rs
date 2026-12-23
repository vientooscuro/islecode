//! Keep CRM payloads out of the command registry. Menu callbacks resolve the
//! current row and selection only after the original tab and revision match.
use super::{Button, ButtonTicket, Key, Kind, Model, View, Workbench};
use crate::menus::MenuAction;
use crate::workbench::context_menu::ItemRun;
use gpui::{Bounds, ClickEvent, Context, Div, MouseButton, MouseDownEvent, Pixels, Point, Stateful, Window, prelude::*};
use std::{collections::HashMap, rc::Rc};

#[derive(Clone, Copy)]
pub(super) enum Dropdown {
    Group(Key),
    Create,
    More { selection: bool, shown: usize },
    Row { row: usize, shown: usize },
}

struct Menu {
    ticket: ButtonTicket,
    scope: usize,
    can_run: bool,
    selecting: bool,
    in_tab: bool,
    limit: usize,
    runs: HashMap<String, ItemRun>,
}

// ButtonList.vue limits the menu to 60vh. Workbench menus don't scroll, so
// split a long list into contiguous ranges without dropping the last entries.
fn bounded(mut items: Vec<MenuAction>, limit: usize) -> Vec<MenuAction> {
    if items.len() <= limit {
        return items;
    }
    let chunk = limit.max(items.len().div_ceil(limit));
    let mut ranges = Vec::new();
    let mut from = 0;
    let mut drain = items.drain(..);
    while drain.len() > 0 {
        let actions: Vec<_> = drain.by_ref().take(chunk).collect();
        let to = from + actions.len();
        ranges.push(MenuAction::Submenu {
            title: format!("{}–{to}", from + 1),
            actions: bounded(actions, limit),
            checked: false,
        });
        from = to;
    }
    ranges
}

impl Menu {
    fn item(&mut self, model: &Model, key: Key, button: Button<'_>, path: &mut Vec<usize>) -> Option<MenuAction> {
        if !button.visible(self.selecting) {
            return None;
        }
        let title = model.button_title(button).to_owned();
        if button.kind == Kind::Group && button.enabled() {
            let mut actions = Vec::new();
            for child in button.children() {
                path.push(child.index);
                actions.extend(self.item(model, key, child, path));
                path.pop();
            }
            return (!actions.is_empty()).then(|| MenuAction::Submenu { title, actions: bounded(actions, self.limit), checked: false });
        }
        if !button.available_for(self.selecting) || self.in_tab && button.kind != Kind::Query {
            return None;
        }
        let enabled = button.enabled() && (button.kind != Kind::Action || self.can_run);
        let id = if enabled { format!("ozma.button.{}", self.runs.len()) } else { String::new() };
        if enabled {
            let (ticket, scope, in_tab) = (self.ticket, self.scope, self.in_tab);
            let path = path.clone();
            self.runs.insert(id.clone(), Rc::new(move |wb, window, cx| {
                if let Some(view) = wb.ozma_button_view(ticket)
                    && let Some(link) = view.resolve_button(scope, key, &path)
                {
                    wb.ozma_activate_button(scope, key.source, link, in_tab, window, cx);
                }
            }));
        }
        Some(MenuAction::Command { id, title, enabled, checked: false, alt: None })
    }

    fn items(&mut self, view: &View, model: &Model, dropdown: Dropdown) -> Vec<MenuAction> {
        let mut items = Vec::new();
        let mut path = Vec::new();
        let panel = if view.can_edit_at(model.scope) { &model.panel } else { &super::Panel::default() };
        match dropdown {
            Dropdown::Group(key) => {
                if let Some(group) = key.get(model).filter(|b| b.enabled() && b.visible(self.selecting)) {
                    for child in group.children() {
                        path.push(child.index);
                        items.extend(self.item(model, key, child, &mut path));
                        path.pop();
                    }
                }
            }
            Dropdown::Row { row, shown } => {
                let Some(row_buttons) = model.row_actions.get(row) else { return items };
                for index in shown..row_buttons.len() {
                    if let Some(button) = model.row_button(row, index) {
                        items.extend(self.item(model, button.key(), button, &mut path));
                    }
                }
            }
            Dropdown::Create | Dropdown::More { .. } => {
                let mut add = |key: &Key| {
                    if let Some(button) = key.get(model) {
                        items.extend(self.item(model, *key, button, &mut path));
                    }
                };
                if let Dropdown::More { selection, shown } = dropdown {
                    if selection {
                        panel.selection.iter().skip(shown).chain(&panel.desktop).chain(&panel.selection_groups).chain(&panel.more).for_each(add);
                        if let Some(key) = panel.create_link {
                            if let Some(button) = key.get(model)
                                && let Some(mut item) = self.item(model, key, button, &mut path)
                            {
                                if let MenuAction::Command { title, .. } = &mut item {
                                    *title = "New Record".into();
                                }
                                items.push(item);
                            }
                        } else if !panel.creation.is_empty() {
                            let actions = self.items(view, model, Dropdown::Create);
                            if !actions.is_empty() {
                                items.push(MenuAction::Submenu { title: "New Record".into(), actions, checked: false });
                            }
                        }
                    } else {
                        panel.more.iter().for_each(&mut add);
                        panel.desktop.iter().skip(shown).for_each(add);
                    }
                    if !self.in_tab && view.allow_csv(model) {
                        if !items.is_empty() {
                            items.push(MenuAction::Separator);
                        }
                        let (ticket, scope) = (self.ticket, self.scope);
                        let id = "ozma.csv".to_owned();
                        self.runs.insert(id.clone(), Rc::new(move |wb, _, cx| {
                            wb.ozma_export_csv(ticket, scope, selection, cx);
                        }));
                        let title = if selection { "Export Selection to CSV…" } else { "Export to CSV…" };
                        items.push(MenuAction::Command { id, title: title.into(), enabled: true, checked: false, alt: None });
                    }
                    if !selection && !self.in_tab && view.offers_import(model) {
                        if !items.is_empty() && !view.allow_csv(model) {
                            items.push(MenuAction::Separator);
                        }
                        let (ticket, scope) = (self.ticket, self.scope);
                        let id = "ozma.importCsv".to_owned();
                        self.runs.insert(id.clone(), Rc::new(move |wb, _, cx| {
                            if wb.ozma_button_view(ticket).is_some() {
                                wb.ozma_import_csv(scope, cx);
                            }
                        }));
                        let enabled = view.can_import_csv(scope);
                        items.push(MenuAction::Command { id, title: "Import From CSV…".into(), enabled, checked: false, alt: None });
                    }
                    if !self.in_tab && self.scope == 0 && !view.catalog.is_empty() {
                        if !items.is_empty() {
                            items.push(MenuAction::Separator);
                        }
                        let ticket = self.ticket;
                        let id = "ozma.pickAction".to_owned();
                        self.runs.insert(id.clone(), Rc::new(move |wb, window, cx| {
                            if wb.ozma_button_view(ticket).is_some() {
                                wb.ozma_picker(window, cx);
                            }
                        }));
                        items.push(MenuAction::Command { id, title: "Run Action…".into(), enabled: true, checked: false, alt: None });
                    }
                    if !self.in_tab && self.scope == 0 && view.offers_source(model) {
                        if !items.is_empty() && view.catalog.is_empty() {
                            items.push(MenuAction::Separator);
                        }
                        let ticket = self.ticket;
                        let id = "ozma.editSource".to_owned();
                        self.runs.insert(id.clone(), Rc::new(move |wb, _, cx| wb.ozma_edit_source(ticket, 0, cx)));
                        items.push(MenuAction::Command { id, title: "Edit UserView Source".into(), enabled: true, checked: false, alt: None });
                        // A page does not say how long its query took, so the command is there for every view.
                        if view.named().is_some() && !view.origin.connection.is_empty() {
                            let id = "ozma.analyze".to_owned();
                            self.runs.insert(id.clone(), Rc::new(move |wb, window, cx| wb.ozma_analyze(ticket, window, cx)));
                            items.push(MenuAction::Command { id, title: "Analyze with Agent".into(), enabled: true, checked: false, alt: None });
                        }
                    }
                } else {
                    panel.creation.iter().for_each(add);
                }
            }
        }
        bounded(items, self.limit)
    }
}

impl Workbench {
    fn ozma_open_dropdown(&mut self, ticket: ButtonTicket, scope: usize, dropdown: Dropdown, position: Point<Pixels>, in_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma_button_view(ticket).filter(|v| v.allows_actions_at(scope)) else { return };
        let Some(model) = view.model_at(scope) else { return };
        let mut menu = Menu {
            ticket,
            scope,
            can_run: view.can_edit_at(scope) && view.parent.is_none(),
            selecting: view.button_selection(scope),
            in_tab,
            limit: (((f32::from(window.viewport_size().height) * 0.6 - 12.) / 24.) as usize).max(2),
            runs: HashMap::new(),
        };
        let actions = menu.items(view, model, dropdown);
        if actions.is_empty() {
            return;
        }
        let actions = if in_tab {
            vec![MenuAction::Submenu { title: "Open in New Tab".into(), actions, checked: false }]
        } else {
            actions
        };
        self.show_dropdown_menu_actions(actions, &Default::default(), Bounds::new(position, Default::default()), Vec::new(), window, cx);
        if let Some(open) = &mut self.context_menu {
            open.item_runs = menu.runs;
        }
    }

    pub(super) fn ozma_dropdown(&self, face: Stateful<Div>, scope: usize, dropdown: Dropdown, cx: &Context<Self>) -> Stateful<Div> {
        let ticket = self.ozma.as_ref().expect("drawing a UserView").button_ticket();
        face.on_click(self.ozma_listener(cx, move |wb, event: &ClickEvent, window, cx| {
            cx.stop_propagation();
            wb.ozma_open_dropdown(ticket, scope, dropdown, event.position(), false, window, cx);
        }))
        .on_mouse_down(MouseButton::Right, self.ozma_listener(cx, move |wb, event: &MouseDownEvent, window, cx| {
            cx.stop_propagation();
            wb.ozma_open_dropdown(ticket, scope, dropdown, event.position, true, window, cx);
        }))
    }
}
