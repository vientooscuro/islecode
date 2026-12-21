//! OzmaCRM IframeControl.vue. Each explicitly opened control belongs to one live field.
//! Like mainThreadCodeInsets.ts, keep the browser viewport inside the visible part of its field.
mod bridge;
pub(super) use bridge::MAX_MARKUP;
mod control;
pub(super) use control::Fetch;
mod protocol;

use super::{Model, SCHEME, View, Workbench};
use crate::webview::{self, ClipView, Retained, Webview, WebviewEvent};
use futures::{StreamExt, channel::mpsc::unbounded};
use gpui::{AnyElement, Bounds, Context, Role, Window, canvas, div, prelude::*, px};
use protocol::{Call, Error, Request, Version};
use serde_json::{Value, json};
use std::{cell::Cell, collections::BTreeMap, rc::Rc};

pub(super) enum Source {
    Markup(String),
    Url(String),
}

#[derive(Default)]
pub(super) struct Frames {
    window: Option<gpui::AnyWindowHandle>,
    open: BTreeMap<Address, Box<Frame>>,
}

impl Frames {
    pub(super) fn has_open(&self) -> bool {
        !self.open.is_empty()
    }

    pub(super) fn hide(&self) {
        for frame in self.open.values() {
            frame.hide();
        }
    }

    pub(super) fn clear(&mut self) {
        self.open.clear();
    }

    pub(super) fn remove_scope(&mut self, scope: usize) {
        self.open.retain(|address, _| address.scope != scope);
    }

    pub(super) fn remove_rows(&mut self, scope: usize, rows: &[usize], first_draft: Option<usize>) {
        // Draft deletion compacts the backing array. A live browser must never follow
        // the next draft into its former slot and receive a different record.
        self.open
            .retain(|address, _| address.scope != scope || (!rows.contains(&address.row) && first_draft.is_none_or(|r| address.row < r)));
    }

    pub(super) fn active(&self, scope: usize, row: usize, col: usize) -> bool {
        self.height(scope, row, col).is_some()
    }

    pub(super) fn height(&self, scope: usize, row: usize, col: usize) -> Option<f32> {
        self.open.get(&Address { scope, row, col }).map(|frame| frame.height)
    }
}

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd)]
struct Address {
    scope: usize,
    row: usize,
    col: usize,
}

impl Address {
    fn model(self, view: &View) -> Option<&Model> {
        let Self { scope, row, col } = self;
        let model = view.model_at(scope)?;
        model.rows.get(row)?.get(col)?;
        let table = view.detail_at(scope).is_none() && view.layout_at(scope) == super::Layout::Table;
        (model.control(row, col) == "iframe" && !model.deleted(row) && super::markup::allowed(model, row, col)
            && !(table && model.table_disabled(row, col))).then_some(model)
    }
}

struct Frame {
    id: String,
    session: String,
    title: String,
    webview: Webview,
    clip: Option<Retained<ClipView>>,
    visible: Rc<Cell<bool>>,
    height: f32,
    initial_height: f32,
    version: Option<Version>,
    pending_ready: Option<Call>,
    revision: Option<u64>,
    last_value: Option<Value>,
}

impl Frame {
    fn post(&mut self, message: Value) {
        self.webview.send("message", bridge::outgoing(message, &self.session));
    }

    fn hide(&self) {
        self.visible.set(false);
        self.webview.release_keyboard();
        if let Some(clip) = &self.clip {
            clip.hide();
            // WebView2 keeps the child visible inside a hidden clip. ClipView::place
            // restores only the parent window when the field returns to the viewport.
            #[cfg(not(target_os = "windows"))]
            self.webview.hide();
        }
    }

    fn body(&self, background: gpui::Rgba) -> AnyElement {
        let element = self.webview.element();
        let native = element.clone();
        let fallback = self.clip.clone().map(|clip| (clip, self.webview.view()));
        let visible = self.visible.clone();
        let placement = canvas(
            move |bounds, window, cx| {
                let part = bounds.intersect(&window.content_mask().bounds);
                if part.is_empty() || visible.replace(true) {
                    return;
                }
                if let Some(native) = native {
                    native.set_background(background, cx);
                }
                if let Some((clip, view)) = fallback {
                    let frame = Bounds::new(bounds.origin - part.origin, bounds.size);
                    let hit = Bounds::new(Default::default(), part.size);
                    clip.place(&view, window, part, frame, vec![hit], None, cx);
                    #[cfg(target_os = "macos")]
                    view.setHidden(false);
                }
            },
            |_, _, _, _| {},
        )
        .size_full();
        div()
            .relative()
            .size_full()
            .child(placement)
            .children(element.map(|element| div().key_context("Webview").absolute().top_0().left_0().size_full().child(element)))
            .into_any_element()
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        self.hide();
        if let Some(clip) = &self.clip {
            clip.remove();
        }
    }
}

fn nonce() -> Option<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).ok()?;
    Some(format!("{:032x}", u128::from_ne_bytes(bytes)))
}

fn initial_height(value: &Value, viewport: f32) -> f32 {
    let height = value.as_f64().map(|h| h as f32).or_else(|| {
        let text = value.as_str()?.trim();
        if let Some(pct) = text.strip_suffix('%') {
            Some(pct.parse::<f32>().ok()? * viewport / 100.)
        } else {
            text.trim_end_matches("px").parse::<f32>().ok()
        }
    });
    height.filter(|h| h.is_finite() && *h > 0.).unwrap_or(240.).clamp(32., 1200.)
}

impl Workbench {
    // A native child view cannot follow an editor to a different platform window.
    pub(super) fn sync_ozma_frame_windows(&mut self) {
        if !self.ozma.iter().any(|view| !view.frames.open.is_empty()) {
            return;
        }
        for group in self.editors.group_ids_mru() {
            let window = self.group_window(group);
            for tab in self.editors.group_tabs(group).0.iter().filter_map(super::TabId::of) {
                let Some(view) = self.ozma.get_mut(tab) else { continue };
                if view.frames.window != window && !view.frames.open.is_empty() {
                    for address in view.frames.open.keys() {
                        view.remeasure_frame(address.scope);
                    }
                    view.frames.clear();
                }
            }
        }
    }

    pub(in crate::workbench) fn restyle_ozma_frames(&mut self, styles: &Value) {
        for view in self.ozma.iter_mut() {
            for frame in view.frames.open.values_mut() {
                frame.webview.send("styles", styles.clone());
            }
        }
    }

    pub(in crate::workbench) fn hide_ozma_frame_for_project_switch(&self) {
        for view in self.ozma.iter() {
            view.frames.hide();
        }
    }

    fn ozma_frame_available(&self, window: &Window, cx: &Context<Self>) -> bool {
        window.is_visible()
            && !self.ozma.draining()
            && !self.editor_groups.drawing_inactive
            && Self::owns_window_focus(window, cx)
            && self.group_window(self.editors.id).is_none_or(|owner| owner == window.window_handle())
            && self.workspace_trust.is_trusted()
            && self.editors.active().is_some_and(|editor| editor.document().scheme == SCHEME)
            && !self.webview_covered()
            && !self.modal_group_open()
            && self.quick_inputs.current().is_none()
            && self.context_menu.is_none()
            && self.dialogs.is_empty()
            && self.ozma.as_ref().is_some_and(|v| self.ozma.selected(v.tab) && v.idle() && v.calendar.is_none())
    }

    pub(super) fn ozma_open_frame(&mut self, scope: usize, row: usize, col: usize, source: Source, window: &mut Window, cx: &mut Context<Self>) {
        if !self.ozma_frame_available(window, cx) {
            return;
        }
        let address = Address { scope, row, col };
        let Some(view) = self.ozma.as_ref() else { return };
        let tab = view.tab;
        let Some(model) = address.model(view) else { return };
        let height = initial_height(model.attr(row, col, "control_height"), f32::from(window.viewport_size().height));
        if !webview::supported() {
            return self.ozma_error("Embedded pages are unavailable on this platform.", cx);
        }
        let (Some(id), Some(session)) = (nonce(), nonce()) else {
            return self.ozma_error("Unable to start an isolated page.", cx);
        };
        let document = match bridge::document(source, &session) {
            Ok(document) => document,
            Err(reason) => return self.ozma_error(reason, cx),
        };
        // Never route this page to a webview panel, the extension host, or the workbench file service.
        let (events, mut receiver) = unbounded();
        cx.spawn_in(window, async move |workbench, cx| {
            while let Some(event) = receiver.next().await {
                if workbench.update_in(cx, |wb, window, cx| wb.with_ozma_tab(tab, |wb| wb.ozma_frame_event(address, event, window, cx))).is_err() {
                    break;
                }
            }
        })
        .detach();
        let pre = self.app_root.join("src/vs/workbench/contrib/webview/browser/pre");
        let mut webview = Webview::new_element(window, cx, &id, &id, "", pre, vec![], events);
        let clip = webview.element().is_none().then(|| ClipView::new(window, &webview));
        webview.send("styles", self.webview_styles());
        webview.send(
            "content",
            json!({
                "contents": document.html, "title": document.title,
                "options":{"allowMultipleAPIAcquire":false,"allowScripts":true,"allowForms":false,"allowFullscreen":false},
                "state": null, "cspSource":"'none'", "confirmBeforeClose":"never"
            }),
        );
        let view = self.ozma.as_mut().expect("checked the current UserView");
        view.frames.window = Some(window.window_handle());
        view.frames.open.insert(
            address,
            Box::new(Frame {
                id,
                session,
                title: document.title,
                webview,
                clip,
                visible: Rc::default(),
                height,
                initial_height: height,
                version: None,
                pending_ready: None,
                revision: None,
                last_value: None,
            }),
        );
        view.remeasure_frame(scope);
        view.status.clear();
        cx.notify();
    }

    pub(super) fn ozma_frame(&self, view: &View, scope: usize, row: usize, col: usize, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let address = Address { scope, row, col };
        let frame = view.frames.open.get(&address)?;
        let height = frame.height;
        let palette = self.ozma_palette();
        let key = format!("ozma-frame-{scope}-{row}-{col}");
        let id = frame.id.clone();
        let close = self.ozma_icon_button(format!("{key}-close"), "close", "Close Embedded Page", cx, move |wb, window, cx| {
            if let Some(view) = wb.ozma.as_mut()
                && view.frames.open.get(&address).is_some_and(|frame| frame.id == id)
            {
                view.frames.open.remove(&address);
                view.remeasure_frame(scope);
                window.focus(&view.focus, cx);
                cx.notify();
            }
        });
        let title = frame.title.clone();
        let header = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .bg(palette.header)
            .px(px(6.))
            .py(px(2.))
            .child(self.icon("browser", 16., 14., palette.muted))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(palette.muted).child(title.clone()))
            .child(close);
        let mut body = div().w_full().flex_none().h(px(height)).bg(palette.surface);
        if self.ozma_frame_available(window, cx) {
            body = body.child(frame.body(palette.surface));
        } else {
            body = body.flex().items_center().justify_center().text_color(palette.muted).child("Embedded Page Paused");
        }
        Some(
            div()
                .id(key.clone())
                .debug_selector(move || key.clone())
                .role(Role::Group)
                .aria_label(title)
                .w_full()
                .min_w_0()
                .flex()
                .flex_col()
                .rounded(px(if view.design.native() { crate::workbench::islands::CARD_RADIUS } else { 7. }))
                .border_1()
                .border_color(palette.card_border)
                .overflow_hidden()
                .child(header)
                .child(body)
                .into_any_element(),
        )
    }

    pub(in crate::workbench) fn update_ozma_frames(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| !v.frames.open.is_empty() && v.frames.window == Some(window.window_handle())) else { return };
        let show = self.ozma_frame_available(window, cx);
        let trusted = self.workspace_trust.is_trusted();
        let mut stale = Vec::new();
        for (&address, frame) in &view.frames.open {
            if !trusted || address.model(view).is_none() {
                stale.push(address);
                continue;
            }
            if !show {
                frame.hide();
                continue;
            }
            if window.focused(cx).is_some() {
                frame.webview.release_keyboard();
            }
        }
        if !stale.is_empty()
            && let Some(view) = self.ozma.as_mut()
        {
            for address in stale {
                view.frames.open.remove(&address);
                view.remeasure_frame(address.scope);
            }
        }
    }

    // The workbench root can redraw while GPUI reuses the entire editor part.
    // Reset placements only when we are actually about to lay out this UserView.
    pub(super) fn place_ozma_frames(&self, view: &View, window: &mut Window, cx: &mut Context<Self>) {
        for (&address, frame) in &view.frames.open {
            frame.visible.set(false);
            if frame.clip.is_some() || frame.pending_ready.is_some() || frame.version.is_some() && frame.revision != Some(view.revision) {
                let workbench = cx.weak_entity();
                let tab = view.tab;
                window.defer(cx, move |window, cx| {
                    let _ = workbench.update(cx, |wb, cx| {
                        if wb.ozma.selected(tab) {
                            wb.sync_ozma_frame(address, window, cx);
                        }
                    });
                });
            }
        }
    }

    fn sync_ozma_frame(&mut self, address: Address, window: &mut Window, cx: &mut Context<Self>) {
        let available = self.ozma_frame_available(window, cx);
        let Some(frame) = self.ozma.as_mut().and_then(|v| v.frames.open.get_mut(&address)) else {
            return;
        };
        if !available || !frame.visible.get() {
            return frame.hide();
        }
        if let Some(call) = frame.pending_ready.take() {
            self.ozma_frame_request(address, call, window, cx);
        } else {
            let _ = self.ozma_push_frame_value(address, false, cx);
        }
    }

    fn ozma_frame_event(&mut self, address: Address, event: WebviewEvent, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(read) = event.read {
            return (read.respond)(None);
        }
        let available = self.ozma_frame_available(window, cx);
        // Readiness can arrive while input is paused. Only a visible frame may make requests.
        let Some(tab) = self.ozma.as_ref().map(|view| view.tab) else { return };
        let Some(view) = self.ozma.get_mut(tab) else { return };
        let Some(frame) = view.frames.open.get(&address).filter(|frame| frame.id == event.id) else {
            return;
        };
        if !self.workspace_trust.is_trusted() || address.model(view).is_none() {
            return;
        }
        let shown = available && frame.visible.get();
        let frame = view.frames.open.get_mut(&address).unwrap();
        match event.channel.as_str() {
            "webview-ready" => frame.webview.did_become_ready(),
            "did-focus" if shown && frame.clip.is_some() => {
                frame.webview.take_keyboard();
                window.blur(cx);
            }
            "fatal-error" => {
                view.frames.open.remove(&address);
                view.remeasure_frame(address.scope);
                self.ozma_error("Could not load the embedded page.", cx);
            }
            "onmessage" => {
                let Some(message) = bridge::incoming(&event.data, &frame.session) else { return };
                let Some(call) = protocol::decode(&mut frame.version, message) else { return };
                if shown {
                    self.ozma_frame_request(address, call, window, cx);
                } else if call.request == Ok(Request::Ready) {
                    frame.pending_ready = Some(call);
                } else if let Some(id) = call.id {
                    frame.post(protocol::response(id, Err(Error::Bad("Control is not visible"))));
                }
            }
            _ => {}
        }
    }

    fn ozma_frame_request(&mut self, address: Address, call: Call, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = self.ozma.as_ref().and_then(|view| view.frames.open.get(&address)) else {
            return;
        };
        let Address { scope, row, col } = address;
        let id = frame.id.clone();
        let result = call.request.and_then(|request| {
            match request {
                Request::Ready => self.ozma_push_frame_value(address, true, cx)?,
                Request::IdToken => return Ok(Some(json!({}))),
                Request::Resize(height) => {
                    let view = self.ozma.as_mut().unwrap();
                    let frame = view.frames.open.get_mut(&address).unwrap();
                    let height = if height == 0. { frame.initial_height } else { height.max(32.) };
                    if height != frame.height {
                        frame.height = height;
                        view.remeasure_frame(scope);
                        cx.notify();
                    }
                }
                Request::Update(value) => {
                    if let Err(message) = self.ozma_frame_value(scope, row, col, value, cx) {
                        self.ozma_error(message, cx);
                        return Err(Error::Bad("The field rejected this value"));
                    }
                    self.ozma_push_frame_value(address, false, cx)?;
                }
                Request::Goto(link) => {
                    if let Err(message) = self.ozma_frame_goto(scope, row, col, link, window, cx) {
                        self.ozma_error(message, cx);
                        return Err(Error::Bad("The link could not be opened"));
                    }
                }
            }
            Ok(None)
        });
        if let Some(request_id) = call.id
            && let Some(frame) = self.ozma.as_mut().and_then(|view| view.frames.open.get_mut(&address)).filter(|frame| frame.id == id)
        {
            frame.post(protocol::response(request_id, result));
        }
    }

    fn ozma_push_frame_value(&mut self, address: Address, ready: bool, cx: &mut Context<Self>) -> Result<(), Error> {
        let view = self.ozma.as_mut().ok_or(Error::Bad("Missing view"))?;
        let frame = view.frames.open.get(&address).ok_or(Error::Bad("Missing control"))?;
        let Some(version) = frame.version else { return Ok(()) };
        if !ready && frame.revision == Some(view.revision) {
            return Ok(());
        }
        let Address { row, col, .. } = address;
        let value = address.model(view).ok_or(Error::Bad("Missing field"))?.value(row, col);
        if !ready && frame.last_value.as_ref() == Some(value) {
            view.frames.open.get_mut(&address).unwrap().revision = Some(view.revision);
            return Ok(());
        }
        if value.to_string().len() > bridge::MAX_MESSAGE {
            let reason = "The value is too large for the embedded page.";
            view.frames.open.get_mut(&address).unwrap().revision = Some(view.revision);
            self.ozma_error(reason, cx);
            return Err(Error::Bad(reason));
        }
        let value = value.clone();
        let frame = view.frames.open.get_mut(&address).unwrap();
        frame.revision = Some(view.revision);
        frame.post(version.push(&value));
        frame.last_value = Some(value);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_page_height_uses_metadata_with_bounded_viewport_percentages() {
        assert_eq!(initial_height(&json!(187), 600.), 187.);
        assert_eq!(initial_height(&json!("50%"), 720.), 360.);
        assert_eq!(initial_height(&json!("122px"), 600.), 122.);
        assert_eq!(initial_height(&json!("NaN"), 600.), 240.);
        assert_eq!(initial_height(&json!(10000), 600.), 1200.);
    }
}
