//! Islands header for the root UserView. The containing editor group determines
//! how many CRM commands stay inline. Their menus consume the remaining suffix.
use super::{Layout, Model, Phase, View, Workbench, design::{self, Typeset}};
use crate::workbench::part_view::redraw_after_frame;
use gpui::{AnyElement, Context, Div, FontWeight, Role, SharedString, Stateful, Window, canvas, div, prelude::*, px};
use std::cell::Cell;

impl View {
    // A native window over a record the user may change.
    pub(super) fn saves_in_footer(&self) -> bool {
        self.windowed() && self.design.native() && self.parent.is_none() && !self.uncertain && self.can_edit_at(0)
            && self.draws_as_form(0) && self.expanded_scope().is_none()
            && self.models().any(|m| m.dirty() || m.rows.iter().take(8).flatten().any(|cell| cell.editable))
    }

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

    // In a narrow group the search takes the place of the title while it is used.
    fn searching(&self, window: &Window) -> bool {
        self.search.scope == 0
            && !self.filters_open()
            && self.text_edit.is_none()
            && self.picker.is_none()
            && self.selection.is_none()
            && (self.input.focus.is_focused(window) || self.can_clear_search())
    }

    fn can_clear_search(&self) -> bool {
        (self.idle() || self.search.running == Some(0))
            && self.calendar.is_none()
            && self.input.view.marked.is_none()
            && !self.filters_active()
            && self.detail.is_none()
            && self.model.is_some()
            && match self.layout {
                Layout::Table => !self.grid.filter.is_empty(),
                Layout::Menu => !self.menu.find.is_empty(),
                _ => false,
            }
    }
}

/// The widest window over a page, without its insets.
const WINDOW_MAX: f32 = 1240.;

pub(super) fn label(english: &'static str) -> String {
    crate::nls::localize_key(None, english).into_owned()
}

fn row() -> Div {
    div().flex().flex_none().min_w_0().items_center().gap(px(design::TIGHT))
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
            .aria_label(text)
            .tooltip(self.title_tooltip(self.ozma_hint(title)))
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

    // PopupWindow.vue inside the editor group. The table behind the window is a still picture of
    // its rows, so only the current page participates in hit testing.
    pub(super) fn ozma_modal(&self, view: &View, title: &str, body: AnyElement, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let (width, measure) = Self::ozma_width("ozma-modal-width", view, window, cx);
        // The first frame already needs the insets: a taller card would clamp a restored scroll position.
        let width = if width > 0. { width } else { f32::from(window.viewport_size().width) };
        let wide = width >= 640.;
        let native = view.design.native();
        let fits = view.fits_window();
        let wanted = match &view.model {
            Some(model) if fits => view.form_plan(model, view.detail.unwrap_or(0), WINDOW_MAX).wanted.min(WINDOW_MAX) + design::EDGE * 2.,
            None if native => 760.,
            _ => WINDOW_MAX + design::EDGE * 2.,
        };
        // The native design has the path and these two buttons in its own header.
        let header = (!native).then(|| {
            row().h(px(design::TOOLBAR)).px(px(design::EDGE)).gap(px(design::SMALL))
                .bg(p.header).border_b_1().border_color(p.card_border)
                .child(self.icon("layers", 16., 15., p.muted))
                .child(self.ozma_modal_path(view).flex_1())
                .child(self.ozma_window_buttons(view, cx))
        });
        let card = div().id(("ozma-modal", view.tab.0)).debug_selector(|| "ozma-modal".into())
            .track_focus(&view.focus).role(Role::Dialog).aria_label(title.to_owned())
            .occlude()
            .on_click(|_, _, cx| cx.stop_propagation())
            .flex().flex_col().min_w_0().min_h_0().w_full().max_w(px(wanted)).overflow_hidden().bg(p.page)
            .map(|d| if fits { d.flex_initial() } else if view.model.is_none() && native { d.h(px(260.)).flex_initial() } else { d.flex_1() })
            .when(wide, |d| d.rounded(px(design::CARD_RADIUS)).border_1().border_color(p.card_border).shadow_lg())
            .children(header).child(body).children(self.ozma_window_footer(view, cx));
        let scrim = gpui::rgba(if self.theme.kind.is_light() { 0x1018202e } else { 0x0000006b });
        div().id("ozma-modal-scrim").relative().flex().flex_col().items_center().justify_center().flex_1().min_w_0().min_h_0().overflow_hidden()
            .bg(p.page)
            .children(view.cache.backdrop().map(|b| self.ozma_backdrop(b, view.design)))
            .child(div().absolute().inset_0().bg(scrim))
            .when(wide, |d| d.px(px(width * 0.045)).py(px(design::WIDE)))
            .on_click(self.ozma_listener(cx, |wb, _: &gpui::ClickEvent, window, cx| wb.ozma_close_modal(window, cx)))
            .child(measure).child(card).into_any_element()
    }

    // The primary action of a window stays in one place while the record scrolls above it.
    fn ozma_window_footer(&self, view: &View, cx: &mut Context<Self>) -> Option<Div> {
        if !view.saves_in_footer() {
            return None;
        }
        let p = self.ozma_palette();
        let saving = matches!(view.phase, Phase::Saving { .. } | Phase::Confirming);
        let dirty = view.dirty();
        let new = view.route.metadata_only();
        let note = if saving {
            label("Saving…")
        } else if !view.status.is_empty() && !view.edits_in_place() {
            view.status.clone()
        } else if dirty {
            label("Unsaved Changes")
        } else {
            String::new()
        };
        let color = if view.attempted && !saving { self.color("errorForeground") } else { p.muted };
        let title = label(if new { "Create" } else { "Save" });
        // Present and quiet without changes, so the footer keeps its shape.
        let save = if dirty && !saving {
            self.ozma_button_control("ozma-save", title, true, cx, |wb, _, cx| drop(wb.save_ozma(cx)))
                .min_w(px(72.)).text_center().tooltip(self.title_tooltip(label("Save Changes"))).into_any_element()
        } else {
            div().flex_none().min_w(px(72.)).text_center().py(px(design::TIGHT)).px(px(design::EDGE))
                .rounded(px(self.button_radius(design::FIELD_RADIUS))).bg(p.accent).text_color(p.on_accent).font_weight(FontWeight::MEDIUM)
                .when(p.accent.a == 0., |d| d.border_1().border_color(p.control))
                .opacity(design::DISABLED_OPACITY).child(title).into_any_element()
        };
        Some(div().flex().flex_none().items_center().gap(px(design::SMALL)).px(px(design::EDGE)).py(px(design::SMALL))
            .bg(p.header).border_t_1().border_color(p.card_border).type_size(design::BODY).text_color(p.text)
            .child(div().id("ozma-window-note").role(Role::Status).flex_1().min_w_0().line_clamp(2).type_size(design::CAPTION).text_color(color).child(note))
            .when(dirty && !saving, |d| {
                d.child(self.ozma_button_control("ozma-discard", label(if new { "Cancel" } else { "Discard" }), false, cx, |wb, _, cx| wb.discard_ozma(cx)))
            })
            .child(save))
    }

    fn ozma_modal_path(&self, view: &View) -> Stateful<Div> {
        let path = view.modal_path();
        div().id("ozma-modal-path").role(Role::Label).aria_label(path.clone()).min_w_0().truncate()
            .text_color(self.ozma_palette().muted).text_size(px(12.))
            .tooltip(self.title_tooltip(path.clone())).child(path)
    }

    fn ozma_window_buttons(&self, view: &View, cx: &mut Context<Self>) -> Div {
        row().when(view.parent.is_none(), |d| {
            d.child(self.ozma_tool_icon("ozma-modal-expand", "screen-full", "Expand to Tab", cx, Self::ozma_expand_modal))
                .child(self.ozma_tool_icon("ozma-modal-close", "close", "Close", cx, Self::ozma_close_modal))
        })
    }

    fn ozma_backdrop(&self, picture: &super::navigation::Backdrop, design: super::Design) -> Div {
        let p = self.ozma_palette();
        let cells = |texts: Vec<SharedString>| {
            let mut line = div().flex().flex_none().items_center().border_b_1().border_color(p.border).child(div().flex_none().w(px(picture.leading)));
            for (text, (_, width, align)) in texts.into_iter().zip(&picture.columns) {
                line = line.child(div().flex_none().w(px(*width)).px(px(design::EDGE)).truncate().text_align(*align).child(text));
            }
            line
        };
        div().absolute().inset_0().flex().flex_col().overflow_hidden().text_color(p.text).text_size(px(13.)).line_height(px(18.))
            .px(px(design::EDGE)).pt(px(design::TIGHT)).pb(px(design::EDGE)).gap(px(design::SMALL))
            .child(row().h(px(design::TOOLBAR)).text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child(picture.title.clone()))
            .when(!picture.columns.is_empty(), |d| {
                d.child(div().flex().flex_col().flex_1().min_h_0().overflow_hidden().rounded(px(design::CARD_RADIUS)).border_1().border_color(p.card_border).bg(p.surface)
                    .child(cells(picture.columns.iter().map(|c| c.0.clone()).collect()).h(px(design.row_height(true, false))).bg(p.header).font_weight(FontWeight::SEMIBOLD).text_size(px(12.)))
                    .children(picture.rows.iter().map(|texts| cells(texts.clone()).h(px(picture.row_height)))))
            })
    }

    pub(super) fn ozma_chrome(&self, view: &View, layout: Layout, title: &str, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let (width, measure) = Self::ozma_width("ozma-chrome-width", view, window, cx);
        view.width.set(width);
        let expanded = view.expanded_scope().is_some();
        let table = layout == Layout::Table && !expanded;
        let searchable = !expanded && (table || layout == Layout::Menu && view.menu_searchable());
        // One row at any width. What does not fit folds: labels first, then the search and the
        // column chooser, then the commands of the view into their menu.
        let narrow = width < 640.;
        let unsaved = view.dirty() && !view.saves_in_footer();
        let compact = width < 860. || unsaved && width < 1050. || !view.grid.selected.is_empty() && width < 1150.;
        let searching = narrow && searchable && view.searching(window);
        let mut bar = row().h(px(design::TOOLBAR)).child(self.ozma_heading(view, layout, title, width, searching, cx));
        if view.model.is_some() && (view.dirty() || view.can_reconcile()) && !view.saves_in_footer() {
            bar = self.ozma_context(bar, view, width < 700., cx);
        }

        let mut controls = row();
        if let Some(model) = view.model.as_ref().filter(|_| !expanded) {
            if searchable && (view.show_controls() || view.search.running == Some(0) || view.text_edit.is_some()) {
                controls = controls.child(if narrow && !searching {
                    self.ozma_tool_icon("ozma-search-open", "search", "Search", cx, |wb, window, cx| {
                        if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle()) {
                            view.search.scope = 0;
                            view.reset_input();
                            window.focus(&view.input.focus, cx);
                            cx.notify();
                        }
                    })
                    .into_any_element()
                } else {
                    row()
                        .when(searching, |d| d.flex_1())
                        .when(!searching, |d| d.w(px((width * 0.22).clamp(150., 320.))))
                        .child(self.ozma_search(view, model, window, cx))
                        .when(view.can_clear_search(), |d| {
                            d.child(self.ozma_tool_icon("ozma-clear-search", "close", "Clear Search", cx, Self::ozma_clear_search))
                        })
                        .into_any_element()
                });
            }
            if view.show_controls() {
                let mut modes = 0.;
                if view.detail.is_none() {
                    let limit = (width * 0.20).clamp(68., 240.);
                    (controls, modes) = self.ozma_argument_controls(controls, view, model, Some((limit, compact)), cx);
                }
                // Reserve room for the title, search, state and fixed actions.
                // Measure no field text or menu contents during a resize.
                let mut reserve = if table { 780. } else { 560. } + modes + if view.windowed() { 24. } else { 0. };
                if unsaved {
                    reserve += 180.;
                }
                if view.live.status().is_some() && width >= 960. {
                    reserve += 110.;
                }
                if table && !view.grid.selected.is_empty() && !compact {
                    reserve += 220.;
                } else if model.has_creation() && model.can_insert() && (view.dirty() || view.route.metadata_only()) {
                    reserve += if compact { 48. } else { 140. };
                }
                let slots = ((width - reserve).max(0.) / super::buttons::row_width(1)) as usize;
                controls = self.ozma_commands(controls, view, model, slots, compact, cx);
                if table && !narrow {
                    controls = controls.child(self.ozma_column_options(view, cx));
                }
                controls = controls.child(self.ozma_view_options(view, cx));
            }
        }
        let controls = controls
            .id("ozma-toolbar")
            .role(Role::Toolbar)
            .overflow_x_scroll()
            .map(|d| if searching { d.flex_1() } else { d.flex_initial() });
        let buttons = view.windowed().then(|| self.ozma_window_buttons(view, cx));
        div().relative().w_full().min_w_0().flex_none().child(measure).child(bar.child(controls).children(buttons))
    }

    fn ozma_heading(&self, view: &View, layout: Layout, title: &str, width: f32, searching: bool, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let expanded = view.expanded_scope().is_some();
        let mut heading = row().map(|d| if searching { d } else { d.flex_1() }).when(width >= 640., |d| d.min_w(px(240.)));
        // A window stands over its page. Home and the way out belong to the page and to Close.
        heading = heading.children(self.ozma_home_button(view, cx).filter(|_| !expanded && !view.windowed()));
        let inside = !view.windowed() || !view.detail_window() && !view.at_modal_start();
        if !expanded && inside && view.can_go_back() {
            heading = heading.child(self.ozma_tool_icon("ozma-back", "arrow-left", "Back", cx, |wb, _, cx| wb.ozma_back(cx)));
        }
        if searching {
            return heading;
        }
        let icon = match layout {
            Layout::Table => "table",
            Layout::Form => "note",
            Layout::Board => "layout",
            Layout::Timeline => "history",
            Layout::Menu => "list-tree",
            Layout::MultiSelect => "references",
        };
        // The path of a window stands where a page has its layout icon.
        if view.windowed() {
            if width >= 480. {
                heading = heading.child(self.ozma_modal_path(view).flex_initial().max_w(gpui::relative(0.4)))
                    .child(self.icon("chevron-right", 14., 12., p.muted));
            }
        } else if width >= 560. && view.model.is_some() {
            heading = heading.child(self.icon(icon, 20., 16., p.link));
        }
        heading = heading.child(
            div()
                .id("ozma-title")
                .debug_selector(|| "ozma-title".into())
                .min_w_0()
                .truncate()
                .type_size(design::TITLE)
                .font_weight(design::STRONG)
                .tooltip(self.title_tooltip(title.to_owned()))
                .child(title.to_owned()),
        );
        if let Some(model) = &view.model
            && layout == Layout::Table
            && !expanded
            && width >= 480.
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
                heading = heading.child(self.ozma_tool_icon("ozma-reload", "refresh", "Refresh", cx, move |wb, window, cx| {
                    // This button gives way to the progress.
                    window.focus(&wb.editor_focus, cx);
                    wb.ozma_page(0, offset, None, cx);
                }));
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
                .when(width >= 960., |d| {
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

    pub(super) fn ozma_loading(&self, activity: &'static str, labelled: bool) -> Stateful<Div> {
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
            .px(px(design::EDGE)).py(px(design::SMALL))
            .bg(p.surface)
            .rounded(px(design::PANEL_RADIUS))
            .child(status.to_owned());
        if let Some(reopen) = self.ozma_reopen_button(view, false, cx) {
            return row().bg(p.surface).rounded(px(design::FIELD_RADIUS)).pr(px(design::TIGHT)).child(message.min_w_0().flex_1()).child(reopen).into_any_element();
        }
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
                    .child(div().type_size(design::SUBTITLE).font_weight(design::STRONG).child(label(text)))
                    .when(searched, |d| d.child(div().text_color(p.muted).child(label(if filtered { "Change or clear the filters." } else { "Change or clear the search." })))),
            )
    }
}
