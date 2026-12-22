use super::super::design::{EDGE, FieldLook, HAIR, PANEL_HEADER, SMALL, TIGHT};
use super::super::{Workbench, model::label};
use super::{Layout, Model, View, navigation};
use gpui::{AnyElement, Context, FontWeight, Role, Window, div, prelude::*, px};

impl Workbench {
    // GPUI also measures rows outside the viewport. ListState is borrowed until layout ends.
    fn defer_ozma_form_row(view: &View, scope: usize, row: usize, cx: &mut Context<Self>) {
        let ticket = view.ticket();
        let workbench = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = workbench.update(cx, |wb, cx| {
                if !wb.workspace_trust.is_trusted() {
                    return;
                }
                let Some(view) = wb.ozma.as_mut().filter(|v| v.matches(&ticket) && v.model_at(scope).is_some() && v.detail_at(scope).is_none()) else {
                    return;
                };
                let forms = &view.grid_at(scope).forms;
                if forms.bounds_for_item(row).is_some_and(|bounds| bounds.intersects(&forms.viewport_bounds())) {
                    view.load_visible_row(scope, row);
                    if !view.idle() {
                        cx.notify();
                    }
                }
            });
        });
    }

    pub(in crate::workbench::ozma) fn ozma_nested(
        &self,
        view: &View,
        model: &Model,
        row: usize,
        col: usize,
        form: bool,
        disabled: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = self.ozma_palette();
        let link = model.value(row, col);
        // Form.vue::gridBlocks resolves field captions before row and cell attributes.
        let field_attr = |key: &str| model.column_attrs[col].get(key).unwrap_or(&model.attrs[key]);
        let field_caption = model
            .user_label(field_attr("caption"))
            .filter(|s| form && !s.trim().is_empty() && field_attr("show_caption") != false);
        if form && link.is_null() {
            let title = field_caption.or_else(|| model.column_info[col]["name"].as_str()).unwrap_or("Related Records").to_owned();
            let message = "Data will load after save";
            return div()
                .id(model.ui_id(format!("ozma-related-{row}-{col}")))
                .role(Role::Group)
                .aria_label(title.clone())
                .aria_description(message)
                .flex()
                .flex_col()
                .gap(px(TIGHT))
                .px(px(EDGE))
                .py(px(SMALL))
                .when(view.design.native(), |d| d.card_look(&p))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(title))
                .child(div().text_color(p.muted).child(message))
                .into_any_element();
        }
        let link_caption = || model.user_label(&link["caption"]).filter(|s| !s.trim().is_empty());
        let Some(target) = view.nested_target(model, row, col) else {
            let text = if link.is_null() {
                ""
            } else if model.is_new(row) {
                "Save this record to load related records."
            } else {
                "Invalid UserView"
            };
            return div().text_color(p.muted).children(field_caption.or_else(link_caption).map(str::to_owned)).child(text).into_any_element();
        };
        let parent = model.scope;
        let disabled = disabled || model.field_disabled(row, col) || !view.allows_actions_at(parent);
        let limit = view.nested_limit(parent, &target);
        let entry = view
            .nested
            .placements
            .get(&(parent, row, col))
            .and_then(|s| view.nested.entries.get(s))
            .filter(|child| child.matches(&target, link));
        let loaded = entry.and_then(|c| c.model.as_ref());
        let expanded = loaded.is_some_and(|m| view.expanded_scope() == Some(m.scope));
        // UserView.vue emits the source name until it has a title, including after a failed load.
        let title = field_caption
            .or_else(|| {
                loaded
                    .filter(|_| entry.is_some_and(|e| e.error.is_none()))
                    .and_then(|child| child.user_label(&child.attrs["title"]))
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| target["name"].as_str())
            .or_else(link_caption)
            .unwrap_or("Related Records")
            .to_owned();
        let key = model.ui_id(format!("ozma-related-{row}-{col}"));
        let mut header = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(TIGHT))
            .when(form, |d| d.pl(px(EDGE)).pr(px(SMALL)))
            .when(!form, |d| d.px(px(SMALL)))
            .min_h(px(PANEL_HEADER))
            .when(form, |d| d.flex_wrap().py(px(HAIR)))
            .child(div().flex_1().min_w_0()
                .when(form, |d| d.min_w(px(96.)).line_height(px(18.)))
                .when(!form, |d| d.truncate())
                .font_weight(FontWeight::SEMIBOLD).child(title.clone()));
        if let Some(m) = loaded {
            if m.dirty() {
                header = header.child(div().size(px(7.)).rounded_full().bg(self.color("editorWarning.foreground")));
            }
            if !m.blank && !m.rows.is_empty() && (m.rows.len() > 1 || view.layout_at(m.scope) != Layout::Form) {
                let count = m.rows.len();
                let offset = view.offset_at(m.scope);
                header = header.child(div().text_size(px(12.)).text_color(p.muted).child(if offset == 0 {
                    count.to_string()
                } else {
                    format!("{}–{}", offset + 1, offset + count)
                }));
            }
        }
        // show_controls: a panel keeps its shape while a field of the form is edited.
        if view.show_controls() && (!disabled || (form && model.attrs["type"] == "form")) {
            if row != 0 && form && entry.is_none() && limit.is_none() && view.detail_at(parent).is_none() && view.nested.can_auto_load(parent) {
                Self::defer_ozma_form_row(view, parent, row, cx);
            }
            if form && limit.is_none() && (loaded.is_none() || (entry.is_some_and(|e| e.error.is_some()) && loaded.is_some_and(|m| !view.nested.dirty_below(m.scope)))) {
                header = header.child(
                    self.ozma_button(format!("{key}-load"), if entry.is_some() { "Retry" } else { "Load" }, false, cx, move |wb, _, cx| {
                        if wb.workspace_trust.is_trusted()
                            && let Some(v) = wb.ozma.as_mut().filter(|v| v.idle())
                        {
                            v.enqueue(parent, row, col, true);
                            v.next_related();
                            cx.notify();
                        }
                    }),
                );
            }
            if let Some(child) = entry
                && let Some(m) = loaded
            {
                let scope = m.scope;
                if form && !disabled && child.detail.is_none() {
                    header = self.ozma_argument_buttons(header, view, m, cx);
                }
                if form && !disabled && view.offers_source(m) {
                    let ticket = view.button_ticket();
                    header = header.child(self.ozma_icon_button(m.ui_id("ozma-edit-source"), "code", "Edit UserView Source", cx, move |wb, _, cx| {
                        wb.ozma_edit_source(ticket, scope, cx);
                    }));
                }
                if m.rows.len() == 1 && view.layout_at(scope) == Layout::Form && !m.deleted(0) && !m.is_new(0) && label(&m.row_attrs[0]["title"]).is_none() {
                    header = header.child(self.ozma_row_tools_at(scope, 0, cx));
                }
                if child.detail.is_some() && child.target["new"] != true {
                    header = header.child(
                        self.ozma_icon_button(m.ui_id("ozma-close-detail"), "arrow-left", "Back to Related Records", cx, move |wb, window, cx| {
                            if let Some(v) = wb.ozma.as_mut().filter(|v| v.idle()) {
                                if expanded {
                                    window.focus(&v.focus, cx);
                                }
                                v.set_detail(scope, None);
                                cx.notify();
                            }
                        }),
                    );
                } else if !view.nested.dirty_below(scope) {
                    let offset = child.query.offset;
                    let size = child.query.page_size;
                    if child.query.paginated() {
                        header = header.child(self.ozma_size_button(view, m, cx));
                    }
                    if view.layout_at(scope) == Layout::Table || child.query.paginated() || child.query.can_append() {
                        header = header.child(self.ozma_icon_button(m.ui_id("ozma-reload"), "refresh", "Refresh", cx, move |wb, _, cx| {
                            wb.ozma_page(scope, offset, None, cx)
                        }));
                    }
                    if offset > 0 {
                        header = header.child(self.ozma_icon_button(m.ui_id("ozma-prev"), "chevron-left", "Previous Page", cx, move |wb, _, cx| {
                            wb.ozma_page(scope, offset.saturating_sub(size), None, cx)
                        }));
                    }
                    if child.query.can_append() {
                        if child.error.is_none() && !child.grid.pending_search && child.grid.filter.trim() == child.query.search {
                            header = header.child(self.ozma_button(m.ui_id("ozma-load-more"), "Load More", false, cx, move |wb, _, cx| {
                                wb.ozma_load_more(scope, cx)
                            }));
                        }
                    } else if child.query.more {
                        header = header.child(self.ozma_icon_button(m.ui_id("ozma-next"), "chevron-right", "Next Page", cx, move |wb, _, cx| {
                            wb.ozma_page(scope, offset + size, None, cx)
                        }));
                    }
                }
                if form && !disabled && !child.soft_disabled && limit.is_none() {
                    header = self.ozma_expand_header(header, child, m, expanded, cx);
                }
                if view.can_edit_at(scope)
                    && m.can_insert()
                    && (!m.has_creation() || m.blank || view.dirty() || !form)
                    && (m.blank || (child.target["new"] != true && child.detail.is_none() && matches!(view.layout_at(scope), Layout::Table | Layout::Form)))
                {
                    header = header.child(
                        self.ozma_icon_button(m.ui_id("ozma-new"), "add", if m.blank { "Use Defaults" } else { "Add Record" }, cx, move |wb, window, cx| {
                            if expanded && let Some(view) = wb.ozma.as_ref() {
                                window.focus(&view.focus, cx);
                            }
                            wb.ozma_insert_at(scope, vec![], cx)
                        }),
                    );
                }
            }
            if !disabled {
                let open = navigation::with_id(link, model.rows[row][col].origin);
                let icon = self.ozma_icon_face(format!("{key}-open"), "link-external", "Open UserView");
                header = header.child(self.ozma_link_control(icon, parent, Some((row, col)), move |_| Some(open.clone()), cx));
            }
        }
        if !form {
            return header.w_full().into_any_element();
        }
        let height = model.attr(row, col, "control_height").as_f64().map(|h| h.clamp(100., 1200.) as f32);
        let measure = entry.filter(|c| !expanded && loaded.is_some() && c.error.is_none() && view.in_scrolled_detail(parent));
        let mut body = div()
            .when_some(measure, |d, child| {
                // Only measure this panel below its header. A form may grow as its own children load, and a fixed
                // height leaves out the tools above the content.
                let height = child.auto_height.get_or_init(Default::default).clone();
                d.on_children_prepainted(move |bounds, _, _| {
                    if let [header, .., last] = bounds.as_slice() {
                        height.set(last.bottom() - header.bottom());
                    }
                })
            })
            .id(key.clone())
            .debug_selector(|| key.clone())
            .role(Role::Group)
            .aria_label(title)
            .when(expanded, |el| el.flex_1().min_h_0())
            .when(!expanded, |el| el.flex_none())
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .border_1()
            .rounded(px(if view.design.native() { crate::workbench::islands::CARD_RADIUS } else { 9. }))
            .border_color(p.card_border)
            .bg(p.surface)
            .overflow_hidden()
            .child(header.bg(p.header));
        if let Some(message) = entry.and_then(|c| c.error.as_deref()).or(limit) {
            body = body.child(
                div()
                    .text_size(px(12.))
                    .px(px(EDGE))
                    .py(px(SMALL))
                    .text_color(if limit.is_some() { p.muted } else { self.color("errorForeground") })
                    .child(message.to_owned()),
            );
        }
        let (Some(child), Some(m)) = (entry, loaded) else {
            if limit.is_none() && !view.idle() && entry.is_some_and(|c| c.error.is_none() && c.restore.is_none()) {
                return body.child(self.ozma_table_skeleton(view, 3)).into_any_element();
            }
            // Keep the restored panel's space until its read finishes. Otherwise GPUI
            // clamps the parent scroll offset to the temporary header-only height.
            if limit.is_none() && let Some(child) = entry.filter(|c| c.restore.is_some() && c.error.is_none())
                && let Some(h) = child.auto_height.get().map(|h| h.get()).or(height.map(px))
            {
                body = body.child(div().flex_none().h(h));
            }
            return body.into_any_element();
        };
        let scope = m.scope;
        let layout = if child.detail.is_some() { Layout::Form } else { view.layout_at(scope) };
        let chips = if !disabled && child.detail.is_none() { self.ozma_argument_chips(view, m, cx) } else { None };
        let chipped = chips.is_some();
        body = body.children(chips);
        if !disabled && child.detail.is_none() && child.grid.sizes_open && view.show_controls() && !view.page_dirty(scope) {
            body = body.child(self.ozma_sizes(view, m, cx));
        }
        let search = !disabled && layout == Layout::Table && (view.show_controls() || view.search.running == Some(scope));
        let actions = !disabled && view.show_controls() && child.detail.is_none() && (view.can_edit_at(scope) || view.allow_csv(m));
        let selected = !child.grid.selected.is_empty();
        let tools = actions && !selected && (m.has_creation() || m.has_panel() || view.has_view_commands(m, false));
        let shared = view.design.native() && search && tools;
        if chipped && !search && !tools && !(actions && selected) {
            body = body.child(div().flex_none().h(px(SMALL)));
        }
        if search && !shared {
            body = body.child(div().flex().flex_none().min_w_0().px(px(EDGE)).py(px(SMALL)).child(self.ozma_search(view, m, window, cx)));
        }
        if actions && selected {
            body = body.child(div().flex().flex_wrap().items_center().gap(px(TIGHT)).px(px(EDGE)).py(px(SMALL)).child(self.ozma_selected_actions(view, m, cx)));
        } else if tools {
            let mut row = div().flex().flex_wrap().items_center().gap(px(TIGHT)).px(px(EDGE)).py(px(SMALL));
            if shared {
                let field = div().flex().flex_1().flex_basis(px(144.)).min_w_0().child(self.ozma_search(view, m, window, cx));
                row = row.flex_none().min_w_0().gap(px(SMALL)).child(field);
            }
            if m.has_creation() && view.can_edit_at(scope) {
                row = row.child(self.ozma_creation_button(view, m, cx));
            }
            if m.has_panel() || view.has_view_commands(m, false) {
                row = row.child(self.ozma_panel_buttons(view, m, false, cx));
            }
            body = body.child(row);
        }
        if expanded {
            return body.child(self.ozma_content(view, m, layout, window, cx)).into_any_element();
        }
        let record = child.detail.or_else(|| (m.rows.len() == 1).then_some(0));
        if layout == Layout::Form
            && let Some(r) = record.filter(|&r| r < m.rows.len())
            && height.is_none()
        {
            self.resume_labels(view, m, layout, window, cx);
            // An anonymous row cannot restore its children. Keep the measured
            // parent panel open until their reads finish, without moving the scroll.
            let mut form = self.ozma_entry(view, m, r, view.form_width(scope, window), window, cx);
            if view.nested.restoring_heights && let Some(h) = child.auto_height.get() && h.get() > px(0.) {
                form = form.min_h(h.get());
            }
            return body.child(form).into_any_element();
        }
        let h = height.unwrap_or_else(|| match layout {
            Layout::Table => (view.design.row_height(true, view.compact) + m.rows.len().min(7) as f32 * view.design.row_height(false, view.compact) + 14.).max(105.),
            Layout::Form if m.rows.is_empty() => 100.,
            Layout::MultiSelect => 146.,
            _ => 368.,
        });
        let content = self.ozma_content(view, m, layout, window, cx);
        body.child(div().flex().flex_col().flex_none().h(px(h)).w_full().min_w_0().overflow_hidden().child(content))
            .into_any_element()
    }
}
