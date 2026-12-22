use std::time::Duration;

use gpui::{ClickEvent, Context, Div, MouseButton, Rgba, Role, Window, div, prelude::*, px};
use serde_json::Value;

use super::super::hover::{HoverContent, HoverOptions};
use super::{Page, Workbench};
use crate::commands::Outcome;
use crate::theme::color_mix;

pub(super) const BAR: &str = "xcode-toolbar";
const SCHEME: &str = "rscode.xcode.chooseScheme";
const DESTINATION: &str = "rscode.xcode.chooseDestination";

impl Workbench {
    pub(in crate::workbench) fn xcode_title_enabled(&self) -> bool {
        self.xcode_active() && self.setting("rscode.xcode.titleBar") != false
    }

    fn request_xcode_choice(
        &mut self,
        command: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.xcode_navigation.pending == Some(command) {
            return;
        }
        let button = if command == SCHEME {
            "xcode-scheme"
        } else {
            "xcode-destination"
        };
        if self.close_popover_of(BAR, button, window, cx) {
            return;
        }
        self.xcode_navigation.request += 1;
        let request = self.xcode_navigation.request;
        self.xcode_navigation.pending = None;
        let Outcome::Pending(reply) = self.execute_command(command, Vec::new(), window, cx) else {
            return;
        };
        let delay = cx.background_executor().timer(Duration::from_millis(220));
        cx.spawn(async move |wb, cx| {
            let futures::future::Either::Right((_, reply)) =
                futures::future::select(reply, delay).await
            else {
                return;
            };
            let _ = wb.update(cx, |wb, cx| {
                if wb.xcode_navigation.request == request && wb.quick_inputs.current().is_none() {
                    wb.xcode_navigation.pending = Some(command);
                    cx.notify();
                }
            });
            let _ = reply.await;
            let _ = wb.update(cx, |wb, cx| {
                if wb.xcode_navigation.request == request
                    && wb.xcode_navigation.pending.take().is_some()
                {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(in crate::workbench) fn xcode_toolbar(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let selection = self
            .context_keys
            .get("rscode.xcode.toolbar")
            .unwrap_or(&Value::Null);
        let foreground = self.foreground_or("titleBar.activeForeground");
        let hover = self.color("toolbar.hoverBackground");
        let width = f32::from(window.viewport_size().width);
        let tint = |amount| color_mix(foreground, amount, gpui::transparent_black().into());
        let segment = |id: &'static str,
                       label: &str,
                       icon: &str,
                       command: &'static str,
                       limit: f32,
                       cx: &mut Context<Self>| {
            let scheme = command == SCHEME;
            let description = if scheme {
                "Choose Scheme"
            } else {
                "Choose Destination"
            };
            let text = format!("{description}: {label}");
            let opened = self
                .quick_inputs
                .current()
                .and_then(|input| input.xcode_picker)
                .is_some_and(|kind| kind.button() == Some(id));
            let loading = self.xcode_navigation.pending == Some(command);
            let glyph = if loading && !self.is_motion_reduced() {
                self.spinning_icon("loading", 16., 14., "xcode-loading", |icon| {
                    icon.text_color(foreground)
                })
            } else {
                self.xcode_symbol(
                    icon,
                    scheme.then(|| selection["appIcon"].as_str()).flatten(),
                    !scheme && selection["simulator"] == true,
                    16.,
                    foreground,
                )
            };
            let button = div()
                .id(id)
                .debug_selector(move || id.into())
                .role(Role::Button)
                .occlude()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .aria_label(text.clone())
                .aria_expanded(opened)
                .flex()
                .items_center()
                .flex_none()
                .gap(px(6.))
                .h(px(26.))
                .px(px(8.))
                .rounded(px(self.ui_radius(9.)))
                .cursor_pointer()
                .text_size(px(13.))
                .text_color(foreground)
                .when(opened || loading, |button| button.bg(tint(0.12)))
                .hover(move |button| button.bg(hover))
                .child(glyph)
                .when(limit > 0., |button| {
                    button.child(
                        div()
                            .min_w_0()
                            .max_w(px(limit))
                            .truncate()
                            .child(label.to_owned()),
                    )
                })
                .child(self.hover_target(id, HoverContent::Text(text), HoverOptions::action_item()))
                .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    wb.request_xcode_choice(command, window, cx)
                }));
            self.action_bar_item(BAR, id, button, cx)
        };
        let available = (width - 654.).max(0.);
        let limit = |share: f32| {
            if available < 125. {
                0.
            } else {
                (available * share).min(420. * share)
            }
        };
        let scheme = segment(
            "xcode-scheme",
            selection["scheme"].as_str().unwrap_or("Choose Scheme"),
            selection["schemeIcon"].as_str().unwrap_or("app"),
            SCHEME,
            limit(0.42),
            cx,
        );
        let destination = segment(
            "xcode-destination",
            selection["destination"]
                .as_str()
                .unwrap_or("Choose Destination"),
            selection["destinationIcon"].as_str().unwrap_or("iphone"),
            DESTINATION,
            limit(0.58),
            cx,
        );
        let frame = div()
            .flex()
            .items_center()
            .flex_none()
            .h(px(31.))
            .rounded(px(self.ui_radius(11.)))
            .border_1()
            .border_color(tint(0.09))
            .bg(tint(0.065))
            .px(px(2.))
            .child(scheme)
            .child(div().w(px(1.)).h(px(14.)).bg(tint(0.17)))
            .child(destination);
        let mut bar = div()
            .flex()
            .items_center()
            .gap(px(5.))
            .mr(px(4.))
            .child(frame);
        let (errors, warnings) = self.xcode_issue_counts();
        if errors != 0 || warnings != 0 {
            let tooltip = format!("Show Issues · {errors} Errors, {warnings} Warnings");
            let button = div()
                .id("xcode-issues-summary")
                .debug_selector(|| "xcode-issues-summary".into())
                .role(Role::Button)
                .occlude()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .aria_label(tooltip.clone())
                .flex()
                .items_center()
                .gap(px(7.))
                .cursor_pointer()
                .px(px(8.))
                .rounded(px(self.ui_radius(10.)))
                .h(px(29.))
                .bg(tint(0.065))
                .hover(move |button| button.bg(hover))
                .when(errors > 0, |button| {
                    button.child(self.xcode_count(errors, true, foreground))
                })
                .when(warnings > 0 && (width >= 920. || errors == 0), |button| {
                    button.child(self.xcode_count(warnings, false, foreground))
                })
                .child(self.hover_target(
                    "xcode-issues-summary",
                    HoverContent::Text(tooltip),
                    HoverOptions::action_item(),
                ))
                .on_click(cx.listener(|wb, _: &ClickEvent, window, cx| {
                    wb.open_xcode_page(Page::Issues, window, cx)
                }));
            bar = bar.child(self.action_bar_item(BAR, "issues", button, cx));
        }
        let buttons = self.project_buttons(BAR, cx);
        let bar = bar.child(div().flex().items_center().gap(px(4.)).children(buttons));
        self.action_bar(BAR, false, bar, cx)
    }

    fn xcode_count(&self, count: u64, error: bool, foreground: Rgba) -> Div {
        let badge = self.xcode_issue_icon(error, 15.);
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .text_size(px(12.))
            .text_color(foreground)
            .child(badge)
            .child(if count > 999 {
                "999+".into()
            } else {
                count.to_string()
            })
    }
}
