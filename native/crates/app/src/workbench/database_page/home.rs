//! The first screen of the Databases panel: what is connected, the project's saved connections and the form of a new one.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, FontWeight, Rgba, Role, SharedString, Stateful, Window, canvas, div, prelude::*, px};

use super::state::{Engine, EngineIcon, FieldSpec, Form, Profile, Workspace};
use super::{ButtonLook, Colors, Page, Workbench, focus_ring};
use crate::workbench::hover::{HoverContent, HoverOptions};

const COLUMN_WIDTH: f32 = 640.;

fn codicon(engine: Engine) -> &'static str {
    match engine.icon() {
        EngineIcon::Database => "database",
        EngineIcon::File => "file",
        EngineIcon::Table => "table",
        EngineIcon::Documents => "json",
        EngineIcon::Code => "code",
    }
}

fn toggled_by_click(check: Stateful<Div>, page: &Page, enabled: bool, change: fn(&mut Form), cx: &mut Context<Workbench>) -> Stateful<Div> {
    let id = page.id;
    check.when(enabled, |check| {
        check.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
            workbench.act_in_workspace(id, window, cx, |workspace, _| {
                change(&mut workspace.form);
                Vec::new()
            });
        }))
    })
}

// Drawing.
impl Workbench {
    pub(super) fn database_home(&self, page: &Page, workspace: &Workspace, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (id, narrow, enabled) = (page.id, page.narrow(), !workspace.home_busy);
        let new = workspace.form.shows_new().then(|| {
            self.database_button("database-new", "New Connection", ButtonLook::Secondary, enabled, colors)
                .track_focus(&page.new_focus)
                .aria_expanded(false)
                .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_in_workspace(id, window, cx, |workspace, _| workspace.toggle_form()))))
        });
        let heading = div()
            .min_h(px(40.))
            .flex()
            .items_center()
            .gap(px(8.))
            .child(self.icon("database", 20., 20., colors.link))
            .child(div().id("database-title").role(Role::Heading).aria_level(1).aria_label("Databases").flex_1().min_w_0().truncate().text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child("Databases"))
            .children(new);
        let islands = self.islands_design() && !self.theme.kind.is_high_contrast();
        let column = div()
            .w_full()
            .max_w(px(COLUMN_WIDTH))
            .flex_none()
            .px(px(if narrow { 8. } else { 16. }))
            .py(px(if narrow { 8. } else { 24. }))
            .flex()
            .flex_col()
            .gap(px(if islands { 5. } else { 0. }))
            .child(heading)
            .children(self.database_connections(page, workspace, true, colors, cx))
            .children(self.database_connections(page, workspace, false, colors, cx))
            .children(workspace.form.open.then(|| self.database_form(page, workspace, colors, window, cx)));
        let content = div().id("database-home-column").flex().flex_col().items_center().child(column);
        self.scrollable("database-home", Some(&page.scroll), content, cx).debug_selector(|| "database-home".into()).flex_1().into_any_element()
    }

    /// An island in that design, else a plain block, outlined in High Contrast.
    fn database_card(&self, page: &Page, colors: Colors) -> Div {
        let narrow = page.narrow();
        let islands = self.islands_design();
        div()
            .flex_none()
            .min_w_0()
            .px(px(if narrow { 8. } else { 16. }))
            .py(px(if narrow { 8. } else { 12. }))
            .border_1()
            .border_color(if islands { self.island_card_border("editor.background") } else { colors.outline })
            .when(islands, |card| card.rounded(px(crate::workbench::islands::CARD_RADIUS)))
            .bg(colors.background)
    }

    fn database_heading(&self, id: &'static str, text: &'static str) -> Stateful<Div> {
        div().id(id).role(Role::Heading).aria_level(2).aria_label(text).font_weight(FontWeight::SEMIBOLD).child(text)
    }

    fn database_connections(&self, page: &Page, workspace: &Workspace, open: bool, colors: Colors, cx: &mut Context<Self>) -> Option<Div> {
        let (connections, id, title) = match open {
            true => (&workspace.roster.sessions, "database-connected", "Connected"),
            false => (&workspace.roster.saved, "database-saved", "Project Connections"),
        };
        if connections.is_empty() {
            return None;
        }
        // Another session is always reachable; a saved one waits for the request that runs.
        let enabled = open || !workspace.home_busy;
        let rows: Vec<_> = connections.iter().map(|connection| self.database_connection(page, connection, open, enabled, colors, cx)).collect();
        let list = div().id(id).debug_selector(move || id.into()).role(Role::List).aria_label(title).flex().flex_col().children(rows);
        Some(self.database_card(page, colors).child(self.database_heading(if open { "database-connected-title" } else { "database-saved-title" }, title).px(px(8.)).pb(px(4.))).child(list))
    }

    fn database_connection(&self, page: &Page, connection: &Profile, open: bool, enabled: bool, colors: Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = page.id;
        let selector = |part: &str| SharedString::from(format!("database-{part}-{}", connection.id));
        let radius = px(if self.islands_layout() { 6. } else { 4. });
        let (row, press, more) = (selector("row"), selector("open"), selector("more"));
        let (press_selector, more_selector) = (press.to_string(), more.to_string());
        let detail = connection.detail();
        let mut label = format!("{}, {detail}", connection.name);
        if connection.production {
            label.push_str(", Production");
        }
        let target = connection.id.clone();
        let button = div()
            .id(press)
            .debug_selector(move || press_selector)
            .role(Role::Button)
            .aria_label(label)
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_1()
            .min_w_0()
            .min_h(px(44.))
            .px(px(8.))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(12.))
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(radius)
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(self.icon(codicon(connection.engine), 16., 16., colors.icon).flex_none())
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(connection.name.clone()))
                    .child(div().truncate().text_size(px(12.)).text_color(colors.muted).child(detail)),
            )
            .children(connection.production.then(|| self.database_badge("Production", colors)))
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button.cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    workbench.act_in_workspace(id, window, cx, |workspace, text| if open { workspace.switch_to(&target, text) } else { workspace.connect_saved(&target) });
                })),
            });
        let bounds = Rc::new(Cell::new(Bounds::default()));
        let measured = bounds.clone();
        let shown = connection.clone();
        let hover = self.theme.color("toolbar.hoverBackground").unwrap_or(colors.hover);
        let more = self
            .icon("ellipsis", 28., 16., colors.icon)
            .id(more.clone())
            .debug_selector(move || more_selector)
            .role(Role::Button)
            .aria_label(format!("More actions for {}", connection.name))
            .aria_disabled(!enabled)
            .tab_index(0)
            .flex_none()
            .mr(px(4.))
            .border_1()
            .border_color(gpui::transparent_black())
            .rounded(radius)
            .focus_visible(move |button| button.border_color(colors.accent))
            .child(self.hover_target(SharedString::from(format!("{more}-hover")), HoverContent::Text("More".into()), HoverOptions::mouse()))
            .child(canvas(move |bounds, _, _| measured.set(bounds), |_, _, _, _| {}).absolute().size_full())
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button.cursor_pointer().hover(move |button| button.bg(hover)).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    let entries = if open { shown.open_menu() } else { shown.saved_menu() };
                    workbench.show_database_menu(id, entries, bounds.get(), window, cx);
                })),
            });
        div().id(row).role(Role::ListItem).aria_label(connection.name.clone()).flex().items_center().gap(px(4.)).rounded(radius).hover(move |row| row.bg(colors.hover)).child(button).child(more)
    }

    pub(super) fn database_badge(&self, text: &'static str, colors: Colors) -> Div {
        let tint = |alpha: f32| Rgba { a: colors.warning.a * alpha, ..colors.warning };
        div()
            .flex_none()
            .px(px(8.))
            .rounded(px(8.))
            .border_1()
            .border_color(tint(0.45))
            .bg(tint(0.14))
            .text_color(colors.warning)
            .text_size(px(11.))
            .line_height(px(16.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(text)
    }

    fn database_engine(&self, page: &Page, workspace: &Workspace, engine: Engine, colors: Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, enabled, chosen) = (page.id, !workspace.home_busy, workspace.form.engine == Some(engine));
        let theme = |key: &str, unset: Rgba| self.theme.color(key).unwrap_or(unset);
        let hover = theme("toolbar.hoverBackground", colors.hover);
        let icon = match chosen {
            true if self.islands_design() => colors.link,
            true => theme("inputOption.activeForeground", colors.foreground),
            false => colors.icon,
        };
        div()
            .id(engine.key())
            .debug_selector(move || format!("database-engine-{}", engine.key()))
            .role(Role::Button)
            .aria_label(engine.label())
            .aria_toggled(if chosen { gpui::Toggled::True } else { gpui::Toggled::False })
            .aria_disabled(!enabled)
            .tab_index(0)
            .min_w_0()
            .h(px(28.))
            .px(px(self.button_padding(8., 28.)))
            // The buttons of a row share what its texts leave.
            .flex_auto()
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .map(|button| match chosen {
                true => button
                    .border_color(theme("contrastActiveBorder", theme("inputOption.activeBorder", colors.accent)))
                    .bg(theme("inputOption.activeBackground", colors.hover))
                    .text_color(theme("inputOption.activeForeground", colors.foreground)),
                false if self.quiet_fields() => button.border_color(gpui::transparent_black()).bg(self.field_fill(false)),
                false => button.border_color(theme("contrastBorder", theme("button.secondaryBorder", colors.line))),
            })
            .focus_visible(move |button| button.shadow(focus_ring(colors)))
            .child(self.icon(codicon(engine), 16., 16., icon).flex_none())
            .child(div().min_w_0().truncate().child(engine.label()))
            .map(|button| match enabled {
                false => button.opacity(0.5),
                true => button
                    .cursor_pointer()
                    .when(!chosen, |button| button.hover(move |button| button.bg(hover)))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_in_workspace(id, window, cx, |workspace, _| workspace.choose(engine)))),
            })
    }

    fn database_form(&self, page: &Page, workspace: &Workspace, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let (id, form, enabled) = (page.id, &workspace.form, !workspace.home_busy);
        let most = match page.narrow() {
            false => 4,
            // As many of 136px as fit, 4px apart, between the paddings of the column and the card.
            true => (((page.width.get() - 34. + 4.) / 140.) as usize).max(1),
        };
        // Rows of nearly the same count, so that the last one is not a single button.
        let (count, lines) = (form.engines.len(), form.engines.len().div_ceil(most).max(1));
        let mut engines = form.engines.iter().map(|&engine| self.database_engine(page, workspace, engine, colors, cx));
        let lines: Vec<_> = (0..lines).map(|line| div().flex().gap(px(4.)).children(engines.by_ref().take(count / lines + usize::from(line < count % lines)))).collect();
        let engines = div().id("database-engines").role(Role::Group).aria_label("Engine").flex().flex_col().gap(px(4.)).children(lines);
        // A wide field has a row of its own, the others share one: halves for Ozma, two thirds and one for a server.
        let mut rows: Vec<Vec<&FieldSpec>> = Vec::new();
        for spec in form.fields() {
            match rows.last_mut() {
                Some(row) if !spec.wide && row.len() == 1 && !row[0].wide => row.push(spec),
                _ => rows.push(vec![spec]),
            }
        }
        let first = if form.engine == Some(Engine::Ozma) { 1. } else { 2. };
        let rows: Vec<_> = rows.into_iter().map(|row| {
            let alone = row.len() == 1 && !row[0].wide;
            let inputs = row.into_iter().enumerate().map(|(index, spec)| {
                let mut input = self.database_labeled_input(page, spec.field.into(), spec.label, spec.placeholder, colors, window, cx).flex_basis(px(0.));
                input.style().flex_grow = Some(if index == 0 { first } else { 1. });
                input
            });
            div().flex().gap(px(8.)).children(inputs).children(alone.then(|| div().flex_1()))
        }).collect();
        let tls = form.shows_tls().then(|| {
            let check = self.database_check("database-tls", "Use TLS (Verified)", form.tls, enabled, colors);
            div().flex().child(toggled_by_click(check, page, enabled, |form| form.tls = !form.tls, cx))
        });
        let save = form.shows_save().then(|| {
            let check = self.database_check("database-save", "Save in This Project", form.save, enabled, colors);
            toggled_by_click(check, page, enabled, |form| form.save = !form.save, cx)
        });
        let remember = form.shows_remember().then(|| {
            let check = self.database_check("database-remember", "Remember Password", form.remember, enabled, colors);
            toggled_by_click(check, page, enabled, |form| form.remember = !form.remember, cx)
        });
        let cancel = form.closable.then(|| {
            self.database_button("database-cancel", "Cancel", ButtonLook::Plain, enabled, colors)
                .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_in_workspace(id, window, cx, |workspace, _| workspace.cancel_form()))))
        });
        let connect = self
            .database_button("database-connect", workspace.connect_label(), ButtonLook::Primary, enabled, colors)
            .when(enabled, |button| button.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.act_in_database_page(id, window, cx, Page::connect))));
        let paragraph = |text: &'static str| div().line_height(px(19.5)).text_color(colors.muted).child(text);
        self.database_card(page, colors)
            .id("database-form")
            .debug_selector(|| "database-form".into())
            .role(Role::Form)
            .aria_label("New Connection")
            .flex()
            .flex_col()
            .child(self.database_heading("database-form-title", "New Connection").pb(px(8.)))
            .children(form.empty_text().map(|text| paragraph(text).pb(px(12.))))
            .child(engines)
            .child(div().pt(px(12.)).pb(px(8.)).flex().flex_col().gap(px(8.)).children(rows).children(tls))
            .child(paragraph(form.hint()))
            .child(
                div()
                    .pt(px(12.))
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.))
                    .children(save)
                    .children(remember)
                    // Pushes the buttons to the right, together when they wrap.
                    .child(div().flex_1().flex().justify_end().gap(px(8.)).children(cancel).child(connect)),
            )
    }
}
