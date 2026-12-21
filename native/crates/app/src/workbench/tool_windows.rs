//! The two tool windows of the islands design's side bar: the container at the top, Structure (the Outline) at the
//! bottom. `rscode.toolWindows.split` turns the second one off, the Outline is the Explorer's section then.

use std::cell::RefCell;

use gpui::{ClickEvent, Context, CursorStyle, DispatchPhase, Div, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Window, canvas, div, prelude::*, px};
use serde_json::{Value, json};

use super::hover::HoverOptions;
use super::islands::{HEADER_HEIGHT, StripeState};
use super::layout::{ISLANDS_GAP, ISLANDS_TOP_GAP, Part};
use super::part_navigation::FocusPart;
use super::view_panes::OUTLINE_VIEW;
use super::{FontWeight, Workbench};
use crate::commands::Outcome;

const SPLIT_SETTING: &str = "rscode.toolWindows.split";
/// Workspace storage: which slots are open and Structure's share of the height.
const STORAGE_KEY: &str = "rscode.toolWindows";
const MINIMUM_HEIGHT: f32 = 120.;
pub(super) const STRUCTURE_COMMAND: &str = "rscode.toolWindow.structure";
pub(super) const HIDE_TOP_COMMAND: &str = "rscode.toolWindow.hideTop";

pub(super) struct ToolWindows {
    structure: bool,
    /// The top slot is closed while Structure keeps the side bar open.
    top_closed: bool,
    /// Structure's share of the height while both show.
    share: f32,
    /// The pointer and Structure's height when its sash was pressed.
    drag: Option<(f32, f32)>,
    /// The containers the stripe had no room for when it last drew.
    pub(super) overflow: RefCell<Vec<&'static str>>,
}

impl Default for ToolWindows {
    fn default() -> Self {
        ToolWindows { structure: false, top_closed: false, share: 0.5, drag: None, overflow: RefCell::default() }
    }
}

/// The heights of the top and the bottom card in `total`, the bottom one at `share` but neither under the minimum.
fn split_heights(total: f32, share: f32) -> (f32, f32) {
    let room = (total - ISLANDS_GAP).max(0.);
    let minimum = MINIMUM_HEIGHT.min(room / 2.);
    let bottom = (room * share).clamp(minimum, room - minimum).round();
    (room - bottom, bottom)
}

impl Workbench {
    pub(super) fn register_tool_window_commands(&mut self) {
        self.commands.register(STRUCTURE_COMMAND, |workbench, _, window, cx| {
            match workbench.structure_shown() {
                true => workbench.close_structure(window, cx),
                false => workbench.open_structure(cx),
            }
            Outcome::done()
        });
        self.commands.register(HIDE_TOP_COMMAND, |workbench, _, window, cx| {
            let focused = workbench.focused_part(window, cx) == Some(FocusPart::SideBar) && !workbench.structure_focused(window);
            workbench.close_top_tool_window(cx);
            if focused {
                workbench.focus_group(workbench.editors.id, window, cx);
            }
            Outcome::done()
        });
    }

    /// Structure takes the Outline while the setting is on and the user has not moved the Outline elsewhere.
    pub(super) fn splits_tool_windows(&self) -> bool {
        self.islands_design() && self.setting(SPLIT_SETTING) == true && self.movable_view(OUTLINE_VIEW).is_some_and(|view| self.view_container(&view) == view.default_container)
    }

    pub(super) fn structure_shown(&self) -> bool {
        self.tool_windows.structure && self.is_part_visible(Part::SideBar) && self.splits_tool_windows()
    }

    /// The side bar shows its container: not while Structure has the side bar for itself.
    pub(super) fn top_tool_window_shown(&self) -> bool {
        self.is_part_visible(Part::SideBar) && !(self.tool_windows.top_closed && self.structure_shown())
    }

    pub(super) fn structure_focused(&self, window: &Window) -> bool {
        self.outline_pane.focus.is_focused(window) || self.outline_pane.find.focus.is_focused(window) || self.focused_action_bar(window) == Some(OUTLINE_VIEW)
    }

    pub(super) fn structure_state(&self, window: &Window) -> StripeState {
        match self.structure_shown() {
            true if self.structure_focused(window) => StripeState::Focused,
            true => StripeState::Open,
            false => StripeState::Closed,
        }
    }

    pub(super) fn open_structure(&mut self, cx: &mut Context<Self>) {
        self.restore_git_grid(cx);
        let alone = !self.is_part_visible(Part::SideBar);
        self.tool_windows.structure = true;
        if alone {
            self.set_part_hidden(Part::SideBar, false, cx);
            self.tool_windows.top_closed = true;
        }
        self.store_tool_windows();
        cx.notify();
    }

    fn close_structure(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let focused = self.structure_focused(window);
        let alone = !self.top_tool_window_shown();
        self.tool_windows.structure = false;
        self.tool_windows.top_closed = false;
        if alone {
            self.set_part_hidden(Part::SideBar, true, cx);
        }
        self.store_tool_windows();
        if focused {
            self.focus_group(self.editors.id, window, cx);
        }
        cx.notify();
    }

    /// Closes the container's slot: the side bar goes with it unless Structure shows.
    pub(super) fn close_top_tool_window(&mut self, cx: &mut Context<Self>) {
        match self.structure_shown() {
            true => self.tool_windows.top_closed = true,
            false => self.set_part_hidden(Part::SideBar, true, cx),
        }
        self.store_tool_windows();
        cx.notify();
    }

    /// A container opens in the side bar, or the side bar comes back: its slot shows.
    pub(super) fn side_bar_shown_again(&mut self) {
        if std::mem::take(&mut self.tool_windows.top_closed) {
            self.store_tool_windows();
        }
    }

    pub(super) fn restore_tool_windows(&mut self) {
        let stored = self.workspace_storage.lock().unwrap().get(STORAGE_KEY).and_then(|raw| serde_json::from_str::<Value>(raw).ok()).unwrap_or_default();
        self.tool_windows = ToolWindows {
            structure: stored["structure"] == true,
            top_closed: stored["topClosed"] == true,
            share: stored["share"].as_f64().map_or(0.5, |share| share.clamp(0., 1.)) as f32,
            ..ToolWindows::default()
        };
    }

    fn store_tool_windows(&self) {
        let ToolWindows { structure, top_closed, share, .. } = self.tool_windows;
        let state = json!({ "structure": structure, "topClosed": top_closed, "share": share });
        self.workspace_storage.lock().unwrap().set(STORAGE_KEY, state.to_string());
    }

    /// The height of the container's card in a side bar whose cards have `total`.
    pub(super) fn top_tool_window_height(&self, total: f32) -> f32 {
        if self.structure_shown() { split_heights(total, self.tool_windows.share).0 } else { total }
    }

    /// The height the side bar's cards share, less the gaps around them (`island_margins`).
    fn tool_windows_height(&self) -> f32 {
        let part = self.part_grid.grid.as_ref().and_then(|grid| grid.part_bounds(Part::SideBar)).map_or(0., |[_, _, _, height]| height);
        part - ISLANDS_TOP_GAP - if self.is_status_bar_visible() { 0. } else { ISLANDS_GAP }
    }

    /// The side bar of the design: the container's card, Structure's, and the sash between them.
    pub(super) fn tool_window_cards(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let structure = self.structure_shown();
        let top = self.top_tool_window_shown().then(|| self.top_tool_window_card(window, cx));
        let column = div().flex_1().min_w_0().flex().flex_col();
        if !structure {
            return column.children(top);
        }
        let bottom = self.structure_card(window, cx);
        let Some(top) = top else { return column.child(bottom) };
        let (_, bottom_height) = split_heights(self.tool_windows_height(), self.tool_windows.share);
        let slot = || div().w_full().flex();
        column.child(slot().flex_1().min_h_0().child(top)).child(self.tool_window_sash(cx)).child(slot().h(px(bottom_height)).flex_none().child(bottom))
    }

    fn top_tool_window_card(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let compact = self.compact_activity_bar_location();
        self.island_card("sideBar.background")
            .when(compact == Some(false), |card| card.child(self.compact_activity_bar(false, cx)))
            .children(self.xcode_tabs(cx))
            .child(self.side_bar_view(window, cx))
            .when(compact == Some(true), |card| card.child(self.compact_activity_bar(true, cx)))
            .child(self.island_bottom_corners(window))
    }

    fn structure_card(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let hover = self.color("toolbar.hoverBackground");
        let hide = self
            .icon("chrome-minimize", 22., 16., self.foreground_or("icon.foreground"))
            .id("structure-hide")
            .debug_selector(|| "structure-hide".into())
            .role(gpui::Role::Button)
            .aria_label("Hide")
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(move |action| action.bg(hover))
            .child(self.action_hover("Hide", STRUCTURE_COMMAND, HoverOptions::instant()))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command(STRUCTURE_COMMAND, Vec::new(), window, cx))));
        let actions = self.outline_title_actions(window, cx).items_center().pr(px(0.)).gap(px(4.));
        let actions = self.action_bar(OUTLINE_VIEW, false, div().ml_auto().flex_none().flex().items_center().gap(px(4.)).child(actions).child(self.action_bar_item(OUTLINE_VIEW, "hide", hide, cx)), cx);
        let title = div()
            .debug_selector(|| "structure-title".into())
            .h(px(HEADER_HEIGHT))
            .flex_none()
            .flex()
            .items_center()
            .pl(px(12.))
            .pr(px(8.))
            .text_color(self.foreground_or("sideBarTitle.foreground"))
            .child(div().text_size(px(13.)).font_weight(FontWeight::SEMIBOLD).child("Structure"))
            .child(actions);
        let body = div().relative().flex_1().min_h_0().flex().flex_col().child(self.outline_pane_body(window, cx));
        self.island_card("sideBar.background").text_color(self.foreground_or("sideBar.foreground")).child(title).child(body).child(self.island_bottom_corners(window))
    }

    /// The gap between the cards moves them; a double click shares the height evenly again.
    fn tool_window_sash(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let dragging = self.tool_windows.drag.is_some();
        let highlight = self.color("sash.hoverBorder");
        let workbench = cx.entity();
        div()
            .id("tool-window-sash")
            .debug_selector(|| "tool-window-sash".into())
            .h(px(ISLANDS_GAP))
            .w_full()
            .flex_none()
            .rounded(px(2.))
            .cursor(CursorStyle::ResizeRow)
            .when(dragging, |sash| sash.bg(highlight))
            .hover(move |sash| sash.bg(highlight))
            .on_mouse_down(MouseButton::Left, cx.listener(|workbench, event: &MouseDownEvent, _, cx| {
                cx.stop_propagation();
                if event.click_count == 2 {
                    workbench.tool_windows.share = 0.5;
                    workbench.store_tool_windows();
                } else {
                    let (_, bottom) = split_heights(workbench.tool_windows_height(), workbench.tool_windows.share);
                    workbench.tool_windows.drag = Some((f32::from(event.position.y), bottom));
                }
                cx.notify();
            }))
            .when(dragging, |sash| {
                sash.child(
                    canvas(
                        |_, _, _| (),
                        move |_, _, window, _| {
                            let moved = workbench.clone();
                            window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                                if phase == DispatchPhase::Capture {
                                    moved.update(cx, |workbench, cx| workbench.drag_tool_window_sash(f32::from(event.position.y), cx));
                                }
                            });
                            window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                                if phase == DispatchPhase::Capture {
                                    workbench.update(cx, |workbench, cx| {
                                        workbench.tool_windows.drag = None;
                                        workbench.store_tool_windows();
                                        cx.notify();
                                    });
                                }
                            });
                        },
                    )
                    .size_0(),
                )
            })
    }

    fn drag_tool_window_sash(&mut self, position: f32, cx: &mut Context<Self>) {
        let Some((start, bottom)) = self.tool_windows.drag else { return };
        let total = self.tool_windows_height();
        let room = (total - ISLANDS_GAP).max(1.);
        let (_, height) = split_heights(total, (bottom + start - position) / room);
        self.tool_windows.share = height / room;
        cx.notify();
    }
}

#[cfg(test)]
mod tests;
