//! Build-specific counterpart to task.contribution.ts's window progress. The title
//! bar reads the running report or task directly, so dismissal needs no timer.

use gpui::{
    BorderStyle, ClickEvent, Context, Div, FontWeight, LineCap, MouseButton, PathBuilder,
    PathStyle, Rgba, Role, StrokeOptions, canvas, container_query, div, outline, point, prelude::*,
    px,
};
use serde_json::Value;

use super::Workbench;
use super::hover::{HoverContent, HoverOptions};
use crate::theme::color_mix;

pub(super) const KEY: &str = "rscode.xcode.buildProgress";
const BUTTON: &str = "build-progress";
const RING: f32 = 20.;
const PAD: f32 = 7.;
pub(super) const MIN_WIDTH: f32 = RING + PAD * 2.;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Destination {
    Report(u64),
    Terminal(u32),
    Notification(u64),
}

impl Destination {
    fn action(self) -> &'static str {
        match self {
            Self::Report(_) => "Open Build Report",
            Self::Terminal(_) => "Show Terminal",
            Self::Notification(_) => "Show Build Notification",
        }
    }
}

struct Build<'a> {
    destination: Destination,
    name: &'a str,
    action: &'static str,
    phase: &'a str,
    counts: Option<(u32, u32)>,
    percent: Option<f64>,
    module: bool,
}

fn single_line(value: &str) -> Option<&str> {
    let value = value.get(..value.floor_char_boundary(384))?.trim();
    (!value.is_empty() && !value.chars().any(char::is_control)).then_some(value)
}

impl<'a> Build<'a> {
    fn report(value: &'a Value) -> Option<Self> {
        let id = value.get("id")?.as_u64()?;
        if !(1..=9_007_199_254_740_991).contains(&id) {
            return None;
        }
        let action = match value.get("action")?.as_str()? {
            "Build" => "Building",
            "Build for Testing" => "Building for Testing",
            "Run" => "Running",
            "Test" => "Testing",
            "Clean" => "Cleaning",
            "Resolve Packages" => "Resolving Packages",
            "Archive" => "Archiving",
            _ => return None,
        };
        let count = |key: &str| u32::try_from(value.get(key)?.as_u64()?).ok();
        Some(Self {
            destination: Destination::Report(id),
            name: single_line(value.get("scheme")?.as_str()?)?,
            action,
            phase: value
                .get("phase")
                .and_then(Value::as_str)
                .and_then(single_line)
                .unwrap_or(""),
            counts: count("completed").zip(count("total")),
            percent: value.get("percent").and_then(Value::as_f64),
            module: false,
        })
    }

    fn status(&self) -> String {
        if self.phase.is_empty() || self.phase == self.action {
            self.action.to_owned()
        } else {
            format!("{} · {}", self.action, self.phase)
        }
    }

    fn label(&self, status: &str, count: Option<&str>) -> String {
        let mut label = format!("{} · {status}", self.name);
        if let Some(count) = count {
            label.push(' ');
            label.push_str(count);
        }
        label
    }

    // The build system can weight steps differently. Keep its percentage for
    // the arc even when the more informative step count is available.
    fn amount(&self) -> (Option<f32>, Option<String>) {
        let counts = self
            .counts
            .filter(|&(done, total)| total > 0 && done <= total);
        let percent = self.percent.filter(|p| (0.0..=100.0).contains(p));
        // Maven announces the current module when it starts, including in parallel builds.
        // The ordinal can reach the last module while the first is still compiling.
        if self.module {
            return (None, counts.map(|(index, total)| format!("Module {index} / {total}")));
        }
        let fraction = percent
            .map(|p| p / 100.)
            .or_else(|| counts.map(|(done, total)| f64::from(done) / f64::from(total)));
        let text = counts
            .map(|(done, total)| format!("{done} / {total}"))
            .or_else(|| percent.map(|p| format!("{}%", p.trunc() as u32)));
        (fraction.map(|f| f as f32), text)
    }
}

pub(super) fn classic_width(viewport: f32) -> f32 {
    // Leave at least 220px to the command center whenever possible.
    let available = viewport * 0.38 - 220.;
    if available < 112. {
        MIN_WIDTH
    } else {
        available.min(264.)
    }
}

impl Workbench {
    fn current_build(&self) -> Option<Build<'_>> {
        // The Xcode pickers require Islands, but reports also run in Classic.
        if let Some(report) = self.context_keys.get(KEY).and_then(Build::report)
            && self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true))
            && self.setting("rscode.xcode.titleBar") != false
        {
            return Some(report);
        }
        if let Some((name, key, percent)) = self.debugger_build_progress() {
            return Some(Build {
                destination: Destination::Notification(key),
                name,
                action: "Building",
                phase: "",
                counts: None,
                percent,
                module: false,
            });
        }
        let task = self.tasks.build_progress()?;
        Some(Build {
            destination: Destination::Terminal(task.terminal),
            name: single_line(task.label).unwrap_or("Build Task"),
            action: "Building",
            phase: task.phase,
            counts: task.counts,
            percent: task.percent.map(f64::from),
            module: task.module,
        })
    }

    pub(super) fn build_progress_hover_text(&self) -> Option<String> {
        let build = self.current_build()?;
        let mut text = build.label(&build.status(), build.amount().1.as_deref());
        text.push_str(" · ");
        text.push_str(build.destination.action());
        Some(text)
    }

    pub(super) fn build_progress_title(
        &self,
        foreground: Rgba,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let build = self.current_build()?;
        let destination = build.destination;
        let name = build.name.to_owned();
        let status = build.status();
        let (fraction, count) = build.amount();
        let label = build.label(&status, count.as_deref());
        let accent = self.color("progressBar.background");
        let tint = |amount| color_mix(foreground, amount, gpui::transparent_black().into());
        let secondary = tint(0.78);
        let hover = self.color("toolbar.hoverBackground");
        let ring = match fraction {
            Some(progress) => progress_ring(progress, accent, tint(0.16)),
            None if self.is_motion_reduced() => self.icon("loading", RING, RING, accent),
            None => self.spinning_icon("loading", RING, RING, "build-progress-spin", |icon| {
                icon.text_color(accent)
            }),
        };
        let button = div()
            .id(BUTTON)
            .debug_selector(|| BUTTON.into())
            .role(Role::Button)
            .aria_label(label)
            .aria_description(destination.action())
            .occlude()
            .cursor_pointer()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(
                cx.listener(move |wb, _: &ClickEvent, window, cx| match destination {
                    Destination::Report(id) => drop(wb.execute_command(
                        "rscode.xcode.openReport",
                        vec![Value::from(id)],
                        window,
                        cx,
                    )),
                    Destination::Terminal(terminal) => wb.reveal_build_task(terminal, window, cx),
                    Destination::Notification(key) => {
                        if wb.current_build().is_some_and(|active| active.destination == destination) {
                            drop(wb.execute_command("notifications.showList", Vec::new(), window, cx));
                            wb.notifications.focused = Some(key);
                        }
                    }
                }),
            )
            .flex()
            .items_center()
            .px(px(PAD))
            .rounded(px(8.))
            .hover(move |button| button.bg(hover))
            .child(ring)
            .child(self.hover_target(BUTTON, HoverContent::BuildProgress, HoverOptions::action_item()));
        let button = self.action_bar_item(BUTTON, BUTTON, button, cx);
        // Measure what's left after the actual project tabs, branch and run controls.
        // Only the ring needs reserved space, and blank title space remains draggable.
        let slot = container_query(move |size, _, _| {
            let text_width = f32::from(size.width) - MIN_WIDTH - PAD;
            let number_width = count.as_ref().map_or(0., |text| text.len() as f32 * 8.);
            let button = button.h(size.height.min(px(36.))).when(
                text_width >= number_width.max(64.),
                |button| {
                    let details = div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .text_color(secondary)
                        .when(count.is_none() || text_width >= number_width + 64., |row| {
                            row.child(div().min_w_0().truncate().child(status))
                        })
                        .when_some(count, |row, count| {
                            row.child(div().flex_none().child(count))
                        });
                    button.child(
                        div()
                            .debug_selector(|| "build-progress-caption".into())
                            .ml(px(PAD))
                            .max_w(px(text_width))
                            .flex()
                            .flex_col()
                            .whitespace_nowrap()
                            .child(
                                div()
                                    .truncate()
                                    .text_color(foreground)
                                    .text_size(px(13.))
                                    .line_height(px(16.))
                                    .font_weight(FontWeight::BOLD)
                                    .child(name),
                            )
                            .child(details),
                    )
                },
            );
            div().size_full().flex().items_center().child(button)
        });
        Some(
            self.action_bar(
                BUTTON,
                false,
                div()
                    .flex_1()
                    .min_w(px(MIN_WIDTH))
                    .max_w(px(300.))
                    .h_full()
                    .child(slot),
                cx,
            ),
        )
    }
}

fn progress_ring(progress: f32, accent: Rgba, track: Rgba) -> Div {
    let stroke = px(2.75);
    div()
        .size(px(RING))
        .flex_none()
        .debug_selector(|| "build-progress-ring".into())
        .child(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, _| {
                    let border = if progress >= 1. { accent } else { track };
                    window.paint_quad(
                        outline(bounds, border, BorderStyle::Solid)
                            .corner_radii(px(RING / 2.))
                            .border_widths(stroke),
                    );
                    if progress > 0. && progress < 1. {
                        let center = bounds.center();
                        let radius = (px(RING) - stroke) / 2.;
                        let (sin, cos) = (std::f32::consts::TAU * progress).sin_cos();
                        let mut path = PathBuilder::stroke(stroke).with_style(PathStyle::Stroke(
                            StrokeOptions {
                                line_width: f32::from(stroke),
                                line_cap: LineCap::Round,
                                ..Default::default()
                            },
                        ));
                        path.move_to(point(center.x, center.y - radius));
                        path.arc_to(
                            point(radius, radius),
                            px(0.),
                            progress > 0.5,
                            true,
                            point(center.x + radius * sin, center.y - radius * cos),
                        );
                        if let Ok(path) = path.build() {
                            window.paint_path(path, accent);
                        }
                    }
                },
            )
            .size_full(),
        )
}

#[cfg(test)]
mod tests;
