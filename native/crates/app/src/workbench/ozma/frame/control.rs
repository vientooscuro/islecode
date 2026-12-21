//! No page is loaded merely by painting a cell. Only an explicit activation can
//! share one field with a document, and changing a value never saves it.
use super::super::{Outcome, Phase, markup, navigation, view::dialog};
use super::{Address, Model, Source, View, Workbench, bridge};
use gpui::{AnyElement, Context, Role, Window, div, prelude::*, px};
use serde_json::Value;

pub(in crate::workbench::ozma) struct Fetch {
    // A preview retry has no permission to activate a browser or share the field.
    activate_in: Option<gpui::AnyWindowHandle>,
    address: Address,
    markup: markup::Markup,
}

impl View {
    fn fetch_markup(&mut self, address: Address, markup: markup::Markup, activate_in: Option<gpui::AnyWindowHandle>) {
        let request = markup.request();
        self.phase = Phase::Markup(Fetch { activate_in, address, markup });
        self.send(request);
    }

    pub(super) fn remeasure_frame(&self, scope: usize) {
        if self.model_at(scope).is_some() {
            self.grid_at(scope).forms.remeasure();
            self.grid_at(scope).list.remeasure();
            self.remeasure_ancestors(scope);
        }
    }
}

impl Model {
    pub(in crate::workbench::ozma) fn patch_embedded(&mut self, row: usize, col: usize, raw: Value) -> Result<bool, String> {
        let cell = self
            .rows
            .get(row)
            .and_then(|cells| cells.get(col))
            .filter(|cell| cell.editable && self.control(row, col) == "iframe" && markup::allowed(self, row, col))
            .ok_or("The embedded field is read-only.")?;
        if !matches!(cell.kind["type"].as_str(), Some("json" | "array")) && (raw.is_object() || raw.is_array()) {
            return Err("Expected a scalar field value.".into());
        }
        if raw == *self.value(row, col) {
            return Ok(false);
        }
        self.patch(vec![(row, col, raw)])?;
        Ok(true)
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_frame_control(
        &self,
        view: &View,
        model: &Model,
        row: usize,
        col: usize,
        form: bool,
        enabled: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scope = model.scope;
        if !markup::allowed(model, row, col) || !form && model.table_disabled(row, col) {
            return div()
                .id(model.ui_id(format!("ozma-frame-disabled-{row}-{col}")))
                .role(Role::Group)
                .text_color(self.ozma_palette().muted)
                .text_size(px(12.))
                .child("Unavailable")
                .into_any_element();
        }
        if let Some(frame) = self.ozma_frame(view, scope, row, col, window, cx) {
            return frame;
        }
        let p = self.ozma_palette();
        let id = model.ui_id(format!("ozma-frame-open-{row}-{col}"));
        let cached = markup::cached(model, row, col);
        let named = cached.is_some() || markup::reference(model, row, col).is_some();
        let inline = named || markup::document(model, row, col).is_some();
        let url = markup::page_url(model, row, col);
        let mut body = div()
            .id(model.ui_id(format!("ozma-embedded-{row}-{col}")))
            .role(Role::Group)
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .when(form, |d| {
                d.rounded(px(if view.design.native() { crate::workbench::islands::CARD_RADIUS } else { 7. }))
                    .bg(p.surface)
                    .border_1()
                    .border_color(p.card_border)
            });
        let mut bar = div().w_full().flex().items_center().gap(px(6.)).when(form, |d| d.bg(p.header).px(px(7.)).py(px(3.)));
        if let Some(Err(message)) = cached {
            let message = *message;
            bar = bar
                .child(self.icon("warning", 16., 14., self.color("editorWarning.foreground")))
                .child(
                    div()
                        .id("ozma-frame-error")
                        .role(Role::Status)
                        .aria_label(message)
                        .flex_1()
                        .min_w_0()
                        .text_size(px(12.))
                        .text_color(p.text)
                        .when(!form, |d| d.truncate())
                        .child(message),
                );
            if enabled {
                let address = Address { scope, row, col };
                let retry = self.ozma_button_control(model.ui_id(format!("ozma-frame-retry-{row}-{col}")), "Retry", false, cx, move |wb, w, cx| {
                    wb.retry_ozma_markup(address, w, cx);
                });
                bar = bar.child(retry.aria_description(message).focus_visible(move |d| d.border_1().border_color(p.focus)));
            }
            return body.child(bar).into_any_element();
        }
        // A sibling may have retried the same reference since this cell was formatted.
        let preview = if named { cached.and_then(|entry| entry.as_ref().ok()?.blocks.as_ref()) } else { model.rows[row][col].rich.as_ref() };
        if form && let Some(preview) = preview {
            let selector = model.ui_id(format!("ozma-frame-preview-{row}-{col}"));
            body = body.child(
                div()
                    .id("ozma-embedded-preview")
                    .debug_selector(move || selector.clone())
                    .px(px(10.))
                    .py(px(8.))
                    .max_h(px(200.))
                    .overflow_y_scroll()
                    .child(self.markdown_blocks(&id, &preview.blocks, p.markdown_style(enabled), "plaintext", cx)),
            );
        }
        let page = url.and_then(|url| bridge::page_url(url).ok());
        let external = page.as_ref().is_some_and(|url| !bridge::interactive_url(url));
        let origin = page.map(|url| url.origin().ascii_serialization());
        if form {
            let caption = if inline {
                "Embedded Control".to_owned()
            } else {
                origin.unwrap_or_else(|| "Embedded Page".into())
            };
            bar = bar
                .child(self.icon("browser", 16., 14., p.muted))
                .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(p.muted).child(caption));
        }
        if !inline && url.is_none() {
            bar = bar.child(div().text_size(px(12.)).text_color(p.muted).child("No Document"));
        } else if enabled {
            let address = Address { scope, row, col };
            bar = bar.child(self.ozma_button(
                id,
                if inline {
                    "Activate With Field Value"
                } else if external {
                    "Open in Browser…"
                } else {
                    "Open Here…"
                },
                false,
                cx,
                move |wb, w, cx| wb.activate_ozma_frame(address, w, cx),
            ));
        }
        body.child(bar).into_any_element()
    }

    fn retry_ozma_markup(&mut self, address: Address, window: &mut Window, cx: &mut Context<Self>) {
        if !self.ozma_frame_available(window, cx) {
            return;
        }
        let Address { scope, row, col } = address;
        let Some(view) = self.ozma.as_mut().filter(|v| v.allows_actions_at(scope)) else { return };
        let Some(model) = address.model(view) else { return };
        if matches!(markup::cached(model, row, col), Some(Err(_)))
            && let Some(markup) = markup::Markup::for_field(model, row, col)
        {
            window.focus(&view.focus, cx);
            view.fetch_markup(address, markup, None);
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_markup_received(&mut self, data: Value, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let view = self.ozma.as_mut().unwrap();
        let Phase::Markup(Fetch { activate_in, address, markup }) = std::mem::replace(&mut view.phase, Phase::Preparing(None)) else {
            unreachable!("only a markup reply can reach this path");
        };
        let ticket = view.ticket();
        let pending = view.wait_for_request();
        let doc = cx.background_executor().spawn(async move {
            (markup::Cached::read(&data), super::super::cache::response_bytes(&data))
        });
        cx.spawn_in(window, async move |wb, cx| {
            let (result, bytes) = doc.await;
            let _ = wb.update_in(cx, |wb, window, cx| wb.with_ozma_tab(ticket.tab, |wb| {
                let Some(view) = wb.ozma.get_mut(ticket.tab).filter(|v| matches!(v.phase, Phase::Preparing(None)) && v.ticket() == ticket) else {
                    return;
                };
                cx.notify();
                if !wb.workspace_trust.is_trusted() {
                    return view.disconnect();
                }
                view.phase = Phase::Idle;
                if !address.model(view).is_some_and(|m| markup.matches(m, address.row, address.col)) {
                    return;
                }
                let activate = result.is_ok() && activate_in == Some(window.window_handle());
                let model = view.model_at_mut(address.scope).unwrap();
                model.cache_bytes = model.cache_bytes.saturating_add(bytes);
                markup.store(model, result);
                view.remeasure_frame(address.scope);
                if activate {
                    wb.activate_ozma_frame(address, window, cx);
                }
            }));
        })
        .detach();
        pending
    }

    fn activate_ozma_frame(&mut self, address: Address, window: &mut Window, cx: &mut Context<Self>) {
        if !self.ozma_frame_available(window, cx) {
            return;
        }
        let Address { scope, row, col } = address;
        let Some(view) = self.ozma.as_ref() else {
            return;
        };
        let Some(model) = address.model(view) else {
            return;
        };
        if let Some(document) = markup::document(model, row, col) {
            if document.len() > bridge::MAX_MARKUP {
                return self.ozma_error("Embedded markup exceeds 1 MiB.", cx);
            }
            return self.ozma_open_frame(scope, row, col, Source::Markup(document.to_owned()), window, cx);
        }
        if let Some(markup) = markup::Markup::for_field(model, row, col) {
            self.ozma.as_mut().unwrap().fetch_markup(address, markup, Some(window.window_handle()));
            cx.notify();
            return;
        }
        let url = match bridge::page_url(markup::page_url(model, row, col).unwrap_or_default()) {
            Ok(url) => url,
            Err(message) => return self.ozma_error(message, cx),
        };
        let origin = url.origin().ascii_serialization();
        let label = &model.columns[col];
        let interactive = bridge::interactive_url(&url);
        let detail = if interactive {
            let access = if view.can_edit_at(scope) && model.rows[row][col].editable {
                "read and propose changes to"
            } else {
                "read"
            };
            format!("This page can {access} the value of \"{label}\". Changes stay in the form until you save.\n\n{url}")
        } else {
            format!("This HTTP page opens in the browser. The field value stays in IsleCode.\n\n{url}")
        };
        let ticket = view.ticket();
        let answer = self.show_input_dialog(
            dialog(format!("Open {origin}?"), detail, None, if interactive { "Open Here" } else { "Open in Browser" }),
            window,
            cx,
        );
        cx.spawn_in(window, async move |wb, cx| {
            if !matches!(answer.await,Ok(r) if r.button==0) {
                return;
            }
            let _ = wb.update_in(cx, |wb, w, cx| {
                if wb.ozma_frame_available(w, cx) && wb.ozma.as_ref().is_some_and(|v| v.matches(&ticket)) {
                    if interactive {
                        wb.ozma_open_frame(scope, row, col, Source::Url(url.to_string()), w, cx);
                    } else {
                        wb.ozma_link(url.to_string().into(), None, w, cx);
                    }
                }
            });
        })
        .detach();
    }

    pub(super) fn ozma_frame_value(&mut self, scope: usize, row: usize, col: usize, raw: Value, cx: &mut Context<Self>) -> Result<(), String> {
        if !self.workspace_trust.is_trusted() {
            return Err("Trust the workspace to edit this field.".into());
        }
        let view = self
            .ozma
            .as_mut()
            .filter(|v| v.idle() && v.frames.active(scope, row, col) && v.can_edit_at(scope))
            .ok_or("The embedded field is not editable.")?;
        view.guard_related(scope, row, col)?;
        let model = view.model_at_mut(scope).ok_or("Missing UserView.")?;
        if !model.patch_embedded(row, col, raw)? {
            return Ok(());
        }
        view.changed_at(scope, [(row, Some(col))], cx);
        cx.notify();
        Ok(())
    }

    pub(super) fn ozma_frame_goto(&mut self, scope: usize, row: usize, col: usize, link: Value, window: &mut Window, cx: &mut Context<Self>) -> Result<(), String> {
        let view = self
            .ozma
            .as_ref()
            .filter(|v| v.idle() && v.frames.active(scope, row, col))
            .ok_or("The embedded field is no longer active.")?;
        let ticket = view.ticket();
        let address = Address { scope, row, col };
        let id = view.frames.open[&address].id.clone();
        let destination = if let Some(href) = link["href"].as_str() {
            bridge::page_url(href)?.to_string()
        } else {
            if view.dirty() {
                return Err("Save or discard changes before opening another UserView.".into());
            }
            if link.get("action").is_some() {
                return Err("Unsupported link.".into());
            }
            let target = navigation::target(&link, view.home_at(scope), None).ok_or("Invalid UserView link.")?;
            format!("{}.{}", target["schema"].as_str().unwrap_or_default(), target["name"].as_str().unwrap_or_default())
        };
        let answer = self.show_input_dialog(dialog("Follow Link From Embedded Page?".into(), destination, None, "Open"), window, cx);
        cx.spawn_in(window, async move |wb, cx| {
            if !matches!(answer.await,Ok(r) if r.button==0) {
                return;
            }
            let _ = wb.update_in(cx, |wb, w, cx| {
                if wb.ozma_frame_available(w, cx)
                    && wb
                        .ozma
                        .as_ref()
                        .is_some_and(|v| v.matches(&ticket) && v.frames.open.get(&address).is_some_and(|f| f.id == id))
                {
                    wb.ozma_link_at(scope, link, None, w, cx);
                }
            });
        })
        .detach();
        Ok(())
    }
}
