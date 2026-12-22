//! Islands header for the root UserView. The containing editor group determines
//! how many CRM commands stay inline. Their menus consume the remaining suffix.
use super::{Layout, Model, Phase, View, Workbench};
use crate::workbench::{islands, part_view::redraw_after_frame};
use gpui::{AnyElement, Context, Div, FontWeight, Role, SharedString, Stateful, Window, canvas, div, prelude::*, px};
use std::cell::Cell;

impl View {
    pub(super) fn activity(&self) -> Option<&'static str> {
        Some(match self.phase {
            _ if self.live.inflight.is_some() => return None,
            Phase::Loading(ref request) if request.scope != 0 => "Loading related records…",
            Phase::Loading(_) | Phase::Preparing(_) => "Loading…",
            Phase::Labels(_) => "Loading reference labels…",
            Phase::Markup(_) => "Loading embedded control…",
            Phase::Confirming => "Waiting for confirmation…",
            Phase::OpeningTab { .. } => "Opening tab…",
            Phase::OpeningSource { .. } => "Opening UserView source…",
            Phase::Saving { .. } => "Saving…",
            Phase::Options if self.picker.is_none() => "Loading options…",
            Phase::Running(_) => "Running action…",
            Phase::Exporting { .. } => "Preparing export…",
            _ => return None,
        })
    }

    fn table_count(&self, model: &Model) -> String {
        let query = &self.route.query;
        let count = model.rows.len();
        if self.grid.local_filter {
            format!("{} / {count}", self.grid.rows.len())
        } else if query.offset > 0 && count > 0 && !model.dirty() {
            format!("{}–{}", query.offset + 1, query.offset + count)
        } else {
            format!("{count}{}", if query.more { "+" } else { "" })
        }
    }

    pub(super) fn shows_load_more(&self) -> bool {
        let query = &self.route.query;
        query.can_append() && !self.grid.pending_search && self.grid.filter.trim() == query.search
    }

    fn can_clear_search(&self) -> bool {
        (self.idle() || self.search.running == Some(0))
            && self.calendar.is_none()
            && self.input.view.marked.is_none()
            && !self.filters_active()
            && self.layout == Layout::Table
            && self.detail.is_none()
            && self.model.is_some()
            && !self.grid.filter.is_empty()
    }
}

pub(super) fn label(english: &'static str) -> String {
    crate::nls::localize_key(None, english).into_owned()
}

fn row() -> Div {
    div().flex().flex_none().min_w_0().items_center().gap(px(4.))
}

impl Workbench {
    pub(super) fn ozma_tool_icon(
        &self,
        id: impl Into<SharedString>,
        icon: &'static str,
        title: &'static str,
        cx: &mut Context<Self>,
        run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let text = label(title);
        self.ozma_icon_button(id, icon, title, cx, run)
            .aria_label(text.clone())
            .tooltip(self.title_tooltip(text))
    }

    fn ozma_width(id: &'static str, view: &View, window: &mut Window, cx: &mut Context<Self>) -> (f32, AnyElement) {
        // Measure the group once per resize, including inactive splits and empty
        // forms which have no list viewport. Start compact until the first layout.
        let measured = window.use_keyed_state((id, view.tab.0), cx, |_, _| Cell::new(px(0.)));
        let width = f32::from(measured.read(cx).get());
        let measure = canvas(
            move |bounds, window, cx| {
                if measured.read(cx).replace(bounds.size.width) != bounds.size.width {
                    redraw_after_frame(window, cx);
                }
            },
            |_, _, _, _| (),
        )
        .absolute()
        .inset_0();
        (width, measure.into_any_element())
    }

    // PopupWindow.vue inside the editor group. A compact path stands in for
    // the background views, so only the current page participates in hit testing.
    pub(super) fn ozma_modal(&self, view: &View, title: &str, body: AnyElement, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let (width, measure) = Self::ozma_width("ozma-modal-width", view, window, cx);
        let wide = width >= 640.;
        let path = view.modal_path();
        let header = row().h(px(islands::HEADER_HEIGHT)).px(px(islands::TREE_ROW_INSET)).gap(px(8.))
            .bg(p.header).border_b_1().border_color(p.card_border)
            .child(self.icon("layers", 16., 15., p.muted))
            .child(div().id("ozma-modal-path").role(Role::Label).aria_label(path.clone()).flex_1().min_w_0().truncate().text_color(p.muted).text_size(px(12.))
                .tooltip(self.title_tooltip(path.clone())).child(path))
            .when(view.can_go_back(), |d| d.child(self.ozma_tool_icon("ozma-modal-close", "close", "Close", cx, Self::ozma_close_modal)));
        let card = div().id(("ozma-modal", view.tab.0)).debug_selector(|| "ozma-modal".into())
            .track_focus(&view.focus).role(Role::Dialog).aria_label(title.to_owned())
            .flex().flex_col().flex_1().min_w_0().min_h_0().w_full().max_w(px(1360.)).overflow_hidden().bg(p.page)
            .when(wide, |d| d.rounded(px(islands::CARD_RADIUS)).border_1().border_color(p.card_border).shadow_lg())
            .child(header).child(body);
        div().relative().flex().flex_col().items_center().flex_1().min_w_0().min_h_0().overflow_hidden()
            .bg(crate::theme::color_mix(p.text, 0.06, p.page))
            .when(wide, |d| d.px(px(width * 0.045)).py(px(islands::TREE_ROW_INSET)))
            .child(measure).child(card).into_any_element()
    }

    pub(super) fn ozma_chrome(&self, view: &View, layout: Layout, title: &str, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let (width, measure) = Self::ozma_width("ozma-chrome-width", view, window, cx);
        let expanded = view.expanded_scope().is_some();
        let table = layout == Layout::Table && !expanded;
        let split = width < if table { 800. } else { 640. };
        let compact = width < 540. || view.dirty() && width < 1050. || !view.grid.selected.is_empty() && width < 1150.;
        let mut first = row().h(px(islands::HEADER_HEIGHT)).child(self.ozma_heading(view, layout, title, width, cx));
        if view.model.is_some() && (view.dirty() || view.can_reconcile()) {
            first = self.ozma_context(first, view, width < 700., cx);
        }

        let mut controls = row();
        if let Some(model) = view.model.as_ref().filter(|_| !expanded) {
            if table && (view.show_controls() || view.search.running == Some(0) || view.text_edit.is_some()) {
                let search = row()
                    .min_w(px(100.))
                    .when(split, |d| d.flex_1())
                    .when(!split, |d| d.w(px((width * 0.20).clamp(154., 300.))))
                    .child(self.ozma_search(view, model, window, cx))
                    .when(view.can_clear_search(), |d| {
                        d.child(self.ozma_tool_icon("ozma-clear-search", "close", "Clear Search", cx, Self::ozma_clear_search))
                    });
                controls = controls.child(search);
            }
            if view.show_controls() {
                let mut modes = 0.;
                if view.detail.is_none() {
                    let limit = (width * 0.20).clamp(68., 240.);
                    (controls, modes) = self.ozma_argument_controls(controls, view, model, Some((limit, compact)), cx);
                }
                if table {
                    controls = controls.child(self.ozma_column_options(view, cx));
                }
                // Reserve room for the title, search, state and fixed actions.
                // Measure no field text or menu contents during a resize.
                let base = match (split, table) {
                    (true, true) => 545.,
                    (true, false) => 380.,
                    (false, true) => 845.,
                    (false, false) => 610.,
                };
                let mut reserve = base + modes;
                if !split {
                    if view.dirty() {
                        reserve += 180.;
                    }
                    if view.live.status().is_some() && width >= 960. {
                        reserve += 110.;
                    }
                }
                if table && !view.grid.selected.is_empty() && !compact {
                    reserve += 220.;
                } else if model.has_creation() && model.can_insert() && (view.dirty() || view.route.metadata_only()) {
                    reserve += if compact { 48. } else { 140. };
                }
                let slots = ((width - reserve) / super::buttons::row_width(1)) as usize;
                controls = self.ozma_commands(controls, view, model, slots, compact, cx);
                if split {
                    first = first.child(self.ozma_view_options(view, cx));
                } else {
                    controls = controls.child(self.ozma_view_options(view, cx));
                }
            }
        }
        let controls = controls
            .id("ozma-toolbar")
            .role(Role::Toolbar)
            .overflow_x_scroll()
            .when(!split, |d| d.flex_initial());
        let header = div().relative().w_full().min_w_0().flex_none().flex().flex_col().child(measure);
        if split {
            header.child(first).child(controls)
        } else {
            header.child(first.child(controls))
        }
    }

    fn ozma_heading(&self, view: &View, layout: Layout, title: &str, width: f32, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let expanded = view.expanded_scope().is_some();
        let mut heading = row().flex_1().gap(px(7.)).when(width >= 640., |d| d.min_w(px(185.)));
        heading = heading.children(self.ozma_home_button(view, cx).filter(|_| !expanded));
        if !expanded && view.can_go_back() {
            heading = heading.child(self.ozma_tool_icon("ozma-back", "arrow-left", "Back", cx, |wb, _, cx| wb.ozma_back(cx)));
        }
        let icon = match layout {
            Layout::Table => "table",
            Layout::Form => "note",
            Layout::Board => "layout",
            Layout::Timeline => "history",
            Layout::Menu => "list-tree",
            Layout::MultiSelect => "references",
        };
        heading = heading.when(width >= 400., |d| d.child(self.icon(icon, 18., 16., p.link))).child(
            div()
                .id("ozma-title")
                .debug_selector(|| "ozma-title".into())
                .min_w_0()
                .truncate()
                .text_size(px(16.))
                .line_height(px(21.))
                .font_weight(FontWeight::SEMIBOLD)
                .tooltip(self.title_tooltip(title.to_owned()))
                .child(title.to_owned()),
        );
        if let Some(model) = &view.model
            && layout == Layout::Table
            && !expanded
            && width >= 310.
        {
            let count = view.table_count(model);
            heading = heading.child(
                div()
                    .id("ozma-count")
                    .flex_none()
                    .whitespace_nowrap()
                    .text_size(px(12.))
                    .text_color(p.muted)
                    .max_w(px(94.))
                    .truncate()
                    .tooltip(self.title_tooltip(format!("Rows on This Page: {}", model.rows.len())))
                    .child(count),
            );
        }
        if view.model.is_some() {
            if let Some(activity) = view.activity().or_else(|| view.live.inflight.is_some().then_some("Refreshing…")) {
                heading = heading.child(self.ozma_loading(activity, width >= 960. && view.live.inflight.is_none()));
            } else if !expanded && view.show_controls() && !view.dirty() {
                let offset = view.route.query.offset;
                heading = heading.child(self.ozma_tool_icon("ozma-reload", "refresh", "Refresh", cx, move |wb, _, cx| wb.ozma_page(0, offset, None, cx)));
            }
            if view.cache.stale {
                let reason = if view.dirty() {
                    "Data changed. Save or discard changes before refreshing."
                } else {
                    "Data may be out of date. Refresh to reload."
                };
                heading = heading.child(
                    div()
                        .id("ozma-stale")
                        .debug_selector(|| "ozma-stale".into())
                        .role(Role::Status)
                        .aria_label(label(reason))
                        .tooltip(self.title_tooltip(label(reason)))
                        .child(self.icon("warning", 16., 14., self.color("editorWarning.foreground"))),
                );
            }
            if let Some(status) = self.ozma_live_status(view, width) {
                heading = heading.child(status);
            }
        }
        heading
    }

    fn ozma_live_status(&self, view: &View, width: f32) -> Option<Stateful<Div>> {
        let p = self.ozma_palette();
        let status = view.live.status()?;
        let detail = match status {
            "Live" => "Listening for changes",
            "Reconnecting…" => "Connection lost. Reconnecting automatically.",
            "Retrying…" => "The last refresh failed. Retrying automatically.",
            "Update Pending" if view.dirty() => "Save or discard changes to receive updates.",
            "Update Pending" => "Waiting to apply changes",
            "Paused" => "Automatic updates are paused",
            _ => "Connecting to live updates",
        };
        let dot = if status == "Live" { p.link } else { self.color("editorWarning.foreground") };
        Some(
            div()
                .id("ozma-realtime")
                .debug_selector(|| "ozma-realtime".into())
                .role(Role::Status)
                .aria_label(label(status))
                .aria_description(label(detail))
                .tooltip(self.title_tooltip(label(detail)))
                .flex_none()
                .flex()
                .items_center()
                .px(px(3.))
                .gap(px(5.))
                .h(px(26.))
                .text_color(p.muted)
                .text_size(px(12.))
                .whitespace_nowrap()
                .child(div().size(px(7.)).rounded_full().bg(dot))
                .when(width >= 960. || (500.0..640.0).contains(&width), |d| {
                    d.child(div().max_w(px(108.)).truncate().child(label(status)))
                }),
        )
    }

    pub(super) fn ozma_view_options(&self, view: &View, cx: &mut Context<Self>) -> Stateful<Div> {
        self.ozma_tool_icon(
            "ozma-more",
            if view.design.native() { "settings-gear" } else { "ellipsis" },
            "View Options",
            cx,
            |wb, _, cx| {
                if let Some(v) = wb.ozma.as_mut() {
                    v.grid.columns.layouts = !v.grid.columns.layouts;
                    v.grid.columns.open = false;
                    cx.notify();
                }
            },
        )
        .when(view.design.native(), |d| {
            d.when(view.grid.columns.layouts, |d| d.bg(self.ozma_palette().selected))
        })
    }

    pub(super) fn ozma_column_options(&self, view: &View, cx: &mut Context<Self>) -> Stateful<Div> {
        let toggle = |wb: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
            if let Some(v) = wb.ozma.as_mut().filter(|v| v.idle()) {
                v.grid.columns.open = !v.grid.columns.open;
                v.grid.columns.layouts = false;
                cx.notify();
            }
        };
        if view.design.native() {
            self.ozma_tool_icon("ozma-columns", "split-horizontal", "Columns", cx, toggle)
                .when(view.grid.columns.open, |d| d.bg(self.ozma_palette().selected))
        } else {
            self.ozma_button_control("ozma-columns", "Columns", false, cx, toggle)
        }
    }

    fn ozma_clear_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.can_clear_search()) else {
            return;
        };
        if view.search.scope != 0 {
            view.search = Default::default();
            view.reset_input();
        }
        view.input.input.set_value(String::new());
        view.search_changed(cx);
        view.submit_search();
        window.focus(&view.input.focus, cx);
        cx.notify();
    }

    fn ozma_loading(&self, activity: &'static str, labelled: bool) -> Stateful<Div> {
        let p = self.ozma_palette();
        let icon = if self.is_motion_reduced() {
            self.icon("loading", 24., 16., p.link)
        } else {
            self.spinning_icon("loading", 24., 16., "ozma-spin", |icon| icon.text_color(p.link))
        };
        row()
            .id("ozma-loading")
            .debug_selector(|| "ozma-loading".into())
            .role(Role::Status)
            .aria_label(label(activity))
            .tooltip(self.title_tooltip(label(activity)))
            .text_color(p.muted)
            .whitespace_nowrap()
            .child(icon)
            .when(labelled, |d| d.child(div().max_w(px(186.)).truncate().child(label(activity))))
    }

    pub(super) fn ozma_status(&self, view: &View, status: &str, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let message = div()
            .id("ozma-status")
            .role(Role::Status)
            .max_h(px(86.))
            .overflow_y_scroll()
            .p(px(9.))
            .bg(p.surface)
            .rounded(px(7.))
            .child(status.to_owned());
        // A failed search can leave an appendable old page on screen. In that
        // case the footer cannot retry the new query using the old boundary.
        if view.design.native() && view.can_retry_page() {
            return row()
                .bg(p.surface)
                .rounded(px(7.))
                .pr(px(6.))
                .child(message.min_w_0().flex_1())
                .child(self.ozma_button("ozma-retry", label("Retry"), false, cx, |wb, _, cx| wb.ozma_retry_page(cx)))
                .into_any_element();
        }
        message.into_any_element()
    }

    pub(super) fn ozma_unavailable(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let content = div().flex().flex_col().flex_1().min_h_0().min_w_0().items_center().justify_center().gap(px(8.));
        if let Some(activity) = view.activity() {
            return content.child(self.ozma_loading(activity, true)).into_any_element();
        }
        let offset = view.route.query.offset;
        let form = self.ozma_argument_card(view, window, cx);
        let asking = form.is_some();
        let live = asking || view.show_controls();
        let mut actions = row().gap(px(8.));
        if !asking && live && view.arguments_at(0).is_some() {
            actions = actions.child(self.ozma_button("ozma-set-filters", label("Set Filters"), true, cx, |wb, window, cx| wb.ozma_open_filters(0, window, cx)));
        }
        if live && view.offers_closed_source() {
            actions = actions.child(self.ozma_button("ozma-edit-source", label("Edit Source"), false, cx, |wb, window, cx| {
                // The form gives the reply channel back first and keeps what was typed.
                wb.ozma_dismiss_filters(false, window, cx);
                if let Some(ticket) = wb.ozma.as_ref().map(|v| v.button_ticket()) {
                    wb.ozma_edit_source(ticket, 0, cx);
                }
            }));
        }
        if !asking && live {
            let primary = view.arguments_at(0).is_none();
            actions = actions.child(self.ozma_button("ozma-retry", label("Retry"), primary, cx, move |wb, _, cx| wb.ozma_page(0, offset, None, cx)));
        }
        content
            .id("ozma-unavailable")
            .debug_selector(|| "ozma-unavailable".into())
            .role(Role::Status)
            .child(self.icon(if asking { "filter" } else { "warning" }, 28., 22., if asking { p.link } else { p.muted }))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(15.))
                    .child(label(if asking { "Set Filters to Open This View" } else { "View Unavailable" })),
            )
            .when(!view.status.is_empty(), |d| {
                d.child(
                    div()
                        .id("ozma-status")
                        .debug_selector(|| "ozma-status".into())
                        .flex_none()
                        .max_h(px(140.))
                        .max_w(px(620.))
                        .min_w_0()
                        .overflow_y_scroll()
                        .text_color(p.muted)
                        .text_center()
                        .child(view.status.clone()),
                )
            })
            .children(form)
            .child(actions)
            .into_any_element()
    }

    pub(super) fn ozma_empty(&self, view: &View, table: bool) -> Div {
        let p = self.ozma_palette();
        let filtered = table && !view.route.query.filters.is_empty();
        let searched = table && !view.grid.filter.trim().is_empty() || filtered;
        let (id, icon, text) = if searched {
            ("ozma-no-matches", "search", "No Matching Records")
        } else {
            ("ozma-empty", if table { "table" } else { "note" }, "No Records")
        };
        div()
            .flex()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .items_center()
            .justify_center()
            .overflow_hidden()
            .child(
                div()
                    .id(id)
                    .debug_selector(move || id.into())
                    .role(Role::Status)
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(7.))
                    .text_center()
                    .child(self.icon(icon, 30., 24., p.muted))
                    .child(div().font_weight(FontWeight::SEMIBOLD).text_size(px(15.)).child(label(text)))
                    .when(searched, |d| d.child(div().text_color(p.muted).child(label(if filtered { "Change or clear the filters." } else { "Change or clear the search." })))),
            )
    }
}
