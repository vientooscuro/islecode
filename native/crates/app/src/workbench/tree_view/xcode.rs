//! The two local Xcode lists share their extension provider and command dispatch
//! with the classic trees. Only the rows in the viewport need GPUI elements.

use gpui::{
    AnyElement, ClickEvent, Context, Div, FocusHandle, FontWeight, KeyDownEvent, Role,
    SharedString, Window, div, point, prelude::*, px, rgb,
};
use serde_json::{Value, json};

use super::{Collapsible, CustomTree, HoverOptions, TreeItem, Workbench};
use crate::workbench::xcode_navigation::{ISSUE_VIEW, REPORT_VIEW, icons};

const HEIGHT: f32 = 25.;

pub(super) fn is_history(id: &str) -> bool {
    matches!(id, ISSUE_VIEW | REPORT_VIEW)
}

// Live progress replaces a batch of roots. Keep explicit collapses, allow a new
// project to start open and discard old handles once a report leaves the history.
pub(super) fn preserve_collapsed(tree: &mut CustomTree, roots: &mut [Value]) {
    for dto in roots {
        if let Some(id) = dto["handle"].as_str()
            && dto["collapsibleState"] == 2
            && tree.items.contains_key(id)
            && !tree.expanded.contains(id)
        {
            dto["collapsibleState"] = json!(1);
        }
    }
    tree.expanded.clear();
}

impl Workbench {
    pub(super) fn xcode_history(
        &self,
        id: &'static str,
        tree: &CustomTree,
        focus: &FocusHandle,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let indexed = tree.indexed_rows();
        let count = indexed.len();
        let scroll = self.scrollable_handle(id);
        if tree.scroll_to_focus.get() {
            let viewport = f32::from(scroll.bounds().size.height);
            if viewport > 0. {
                tree.scroll_to_focus.set(false);
                let list = crate::list_tree::ListScroll {
                    count,
                    row_height: HEIGHT,
                    viewport,
                    scroll_top: -f32::from(scroll.offset().y),
                };
                if let Some(index) = indexed
                    .iter()
                    .position(|(handle, _)| Some(handle) == tree.focus.as_ref())
                    && let Some(offset) = crate::list_tree::reveal_scroll_top(list, index, false)
                {
                    scroll.set_offset(point(px(0.), px(-offset)));
                }
            } else {
                window.request_animation_frame();
            }
        }
        let range = self.list_view_range(id, window);
        let start = ((range.start / HEIGHT).floor() as usize).min(count);
        let end = ((range.end / HEIGHT).ceil() as usize).clamp(start, count);
        let spacer = |n: usize| div().h(px(n as f32 * HEIGHT)).flex_none();
        let focused = focus.is_focused(window);
        let mut body = div()
            .id(id)
            .track_focus(focus)
            .flex()
            .flex_col()
            .role(Role::Tree)
            .aria_label(if id == ISSUE_VIEW {
                "Issues"
            } else {
                "Build Reports"
            })
            .on_key_down(cx.listener(move |wb, event: &KeyDownEvent, window, cx| {
                wb.history_key(id, event, window, cx)
            }))
            .child(spacer(start));
        for (handle, depth) in &indexed[start..end] {
            let Some(item) = tree.items.get(handle) else {
                continue;
            };
            let group = item.collapsible != Collapsible::None;
            let selected = tree.selection.contains(handle);
            let active = tree.focus.as_ref() == Some(handle) && focused;
            let expanded = tree.expanded.contains(handle);
            let label = item.label();
            let detail = item.description().filter(|value| !value.is_empty());
            let name = match &detail {
                Some(detail) => format!("{label}, {detail}"),
                None => label.clone(),
            };
            let selector = format!("tree-row-{handle}");
            let row_id = SharedString::from(format!("history-{id}-{handle}"));
            let hover = self.tree_item_hover(id, tree, item);
            let secondary = self.foreground_or("descriptionForeground");
            let mut row = div()
                .id(row_id.clone())
                .debug_selector(move || selector)
                .role(Role::TreeItem)
                .aria_selected(selected)
                .aria_level(*depth + 1)
                .aria_label(name)
                .when(group, |row| row.aria_expanded(expanded))
                .when(active, |row| row.aria_active_descendant())
                .relative()
                .flex_none()
                .flex()
                .items_center()
                .overflow_hidden()
                .h(px(HEIGHT))
                .mx(px(self.pane_row_inset()))
                .pl(px(3. + 13. * *depth as f32))
                .pr(px(7.))
                .rounded(px(6.))
                .text_size(px(13.))
                .cursor_pointer()
                .hover(|row| row.bg(self.color("list.hoverBackground")))
                .when(selected, |row| {
                    if focused {
                        row.bg(self.color("list.activeSelectionBackground"))
                            .text_color(self.foreground_or("list.activeSelectionForeground"))
                    } else {
                        row.bg(self.color("list.inactiveSelectionBackground"))
                    }
                })
                .when_some(
                    self.theme.color("contrastActiveBorder").filter(|_| active),
                    |row, color| row.border_1().border_color(color),
                )
                .when_some(hover, |row, tip| {
                    row.child(self.hover_target(row_id, tip, HoverOptions::mouse()))
                })
                .child(if group {
                    self.icon(
                        if expanded {
                            "chevron-down"
                        } else {
                            "chevron-right"
                        },
                        16.,
                        14.,
                        secondary,
                    )
                } else {
                    div().w(px(16.)).flex_none()
                })
                .child(self.history_icon(item).mx(px(4.)))
                .child(
                    div()
                        .min_w_0()
                        .ml(px(2.))
                        .truncate()
                        .when(group, |name| name.font_weight(FontWeight::SEMIBOLD))
                        .child(label),
                );
            if let Some(detail) = detail {
                row = row.child(
                    div()
                        .min_w_0()
                        .ml(px(6.))
                        .text_size(px(11.5))
                        .text_color(secondary)
                        .truncate()
                        .when(!group && id == ISSUE_VIEW, |hint| hint.max_w(px(105.)))
                        .child(detail),
                );
            }
            let handle = handle.clone();
            body = body.child(
                row.on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    wb.tree_item_clicked(id, &handle, window, cx);
                })),
            );
        }
        self.scrollable(id, Some(&scroll), body.child(spacer(count - end)), cx)
            .size_full()
            .into_any_element()
    }

    fn history_icon(&self, item: &TreeItem) -> Div {
        let icon = item.theme_icon().unwrap_or("circle-outline");
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let frame = div()
            .size(px(16.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center();
        let tint = |dark, light| {
            if self.theme.kind.is_light() {
                rgb(light)
            } else {
                rgb(dark)
            }
        };
        match item.dto["contextValue"].as_str().unwrap_or("") {
            "xcodeReportGroup" | "xcodeIssueGroup.warning" | "xcodeIssueGroup.error" => frame
                .bg(tint(0x409cf6, 0x1472cf))
                .rounded(px(4.))
                .child(icons::symbol("hammer", 14., rgb(0xffffff))),
            "xcodeReport.failed" | "xcodeIssue.error" => frame.child(icons::symbol(
                "error-fill",
                16.,
                self.color("editorError.foreground"),
            )),
            "xcodeIssue.warning" => frame.child(icons::symbol(
                "warning-fill",
                16.,
                self.color("editorWarning.foreground"),
            )),
            "xcodeReport.running" if !self.is_motion_reduced() => self.spinning_icon(
                "loading",
                16.,
                14.,
                format!("report-loading-{}", item.handle),
                |svg| svg.text_color(accent),
            ),
            "xcodeReport.cancelled" => self.icon("circle-slash", 16., 14., muted),
            _ if icon == "pass-filled" => {
                self.icon(icon, 16., 15., self.foreground_or("testing.iconPassed"))
            }
            _ => self.icon(icon.trim_end_matches("~spin"), 16., 15., accent),
        }
    }

    fn history_key(
        &mut self,
        id: &'static str,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if event.keystroke.modifiers.modified() {
            return;
        }
        let Some(tree) = self.tree_views.trees.get(id) else {
            return;
        };
        let rows = tree.indexed_rows();
        let Some(last) = rows.len().checked_sub(1) else {
            return;
        };
        let cursor = rows
            .iter()
            .position(|(handle, _)| Some(handle) == tree.focus.as_ref());
        let index = cursor.unwrap_or_default();
        let handle = &rows[index].0;
        let group = tree.items[handle].collapsible != Collapsible::None;
        let expanded = tree.expanded.contains(handle);
        let key = event.keystroke.key.as_str();
        let next = match key {
            "home" => 0,
            "end" => last,
            "up" => index.saturating_sub(1),
            "down" => cursor.map_or(0, |i| (i + 1).min(last)),
            "left" if !group => rows[..index]
                .iter()
                .rposition(|(_, depth)| *depth == 0)
                .unwrap_or(index),
            "right"
                if group
                    && expanded
                    && rows.get(index + 1).is_some_and(|(_, depth)| *depth > 0) =>
            {
                index + 1
            }
            "enter" | "space" | "left" | "right" => {
                cx.stop_propagation();
                if matches!(key, "enter" | "space") || group && expanded == (key == "left") {
                    self.tree_item_clicked(id, &handle.clone(), window, cx);
                }
                return;
            }
            _ => return,
        };
        let handle = rows[next].0.clone();
        self.select_tree_item(id, &handle, true, true, window, cx);
        cx.stop_propagation();
    }
}
