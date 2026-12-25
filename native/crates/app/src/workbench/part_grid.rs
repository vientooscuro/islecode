//! The workbench's part grid (browser/layout.ts): part sizes and visibility in `LayoutStateModel`'s storage keys,
//! the sashes between the parts, and the layout commands of layoutActions.ts.

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;

use gpui::{
    AnyElement, Context, CursorStyle, DispatchPhase, Div, ElementId, InteractiveElement, IntoElement, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Pixels, Size,
    StatefulInteractiveElement, Styled, Task, Window, canvas, div, prelude::FluentBuilder, px,
};
use serde_json::{Value, json};

use super::Workbench;
use super::layout::{Alignment, Arrangement, CardStyle, Grid, Part, PartSizes, Position, Sash, Surroundings, card_margins, island_margins};
use super::part_view::CachedPart;
use super::transition::{Transition, ease_out, next_frame, toggle};
use crate::commands::Outcome;
use crate::split_view::SashState;

/// The secondary side bar's first width in the islands design: a quarter of the window within these. A narrower chat
/// cannot name its agent.
const AGENTS_WIDTH: std::ops::RangeInclusive<f32> = 300.0..=380.;
/// The title bar height above the grid's middle row.
const TITLE_BAR_HEIGHT: f32 = 35.;
/// `workbench.sash.hoverDelay` and `workbench.sash.size` defaults.
const SASH_HOVER_DELAY: f64 = 300.;
const SASH_SIZE: f32 = 4.;
/// sash.css `.monaco-sash:before`: `transition: background-color 0.1s ease-out`.
const SASH_HIGHLIGHT_TRANSITION: Duration = Duration::from_millis(100);
/// `LayoutStateModel.STORAGE_PREFIX`.
const STORAGE_PREFIX: &str = "workbench.";
/// `LayoutStateKeys` of the panel's place: position in workspace storage, alignment in profile storage.
const PANEL_POSITION_KEY: &str = "workbench.panel.position";
const PANEL_ALIGNMENT_KEY: &str = "workbench.panel.alignment";
/// Whether a top or bottom panel of the islands design spans the tool windows beside the editor. Missing is off.
const FULL_WIDTH_PANEL_SETTING: &str = "rscode.toolWindows.fullWidthPanel";
pub(crate) const TOGGLE_FULL_WIDTH_PANEL: &str = "rscode.toolWindows.toggleFullWidthPanel";
/// `PANEL_LAST_NON_MAXIMIZED_HEIGHT` and `_WIDTH` (profile, default 300) and `PANEL_WAS_LAST_MAXIMIZED` (workspace).
const PANEL_LAST_HEIGHT_KEY: &str = "workbench.panel.lastNonMaximizedHeight";
const PANEL_LAST_WIDTH_KEY: &str = "workbench.panel.lastNonMaximizedWidth";
const PANEL_WAS_LAST_MAXIMIZED_KEY: &str = "workbench.panel.wasLastMaximized";
/// `AUXILIARYBAR_WAS_LAST_MAXIMIZED` and `_LAST_NON_MAXIMIZED_VISIBILITY` (workspace), `_LAST_NON_MAXIMIZED_SIZE` (profile).
const AUXILIARY_BAR_WAS_LAST_MAXIMIZED_KEY: &str = "workbench.auxiliaryBar.wasLastMaximized";
const AUXILIARY_BAR_LAST_VISIBILITY_KEY: &str = "workbench.auxiliaryBar.lastNonMaximizedVisibility";
const AUXILIARY_BAR_LAST_SIZE_KEY: &str = "workbench.auxiliaryBar.lastNonMaximizedSize";

#[derive(Default)]
pub(super) struct PartGrid {
    /// Laid out on the first render, when the window size the default part sizes come from is known.
    pub(super) grid: Option<Grid>,
    /// The normal layout stays intact while Git fills the area above and beside the panel.
    git_restore: Option<Box<Grid>>,
    hovered: Option<Sash>,
    hover: Option<(Sash, Task<()>)>,
    /// `SASH_GRIPPERS_HIDDEN_ATTRIBUTE`: the grippers receded after `workbench.sash.autoHideGrippersDelay` without
    /// a mouse move; the timer and the last pointer position.
    grippers_hidden: bool,
    grippers_timer: Option<Task<()>>,
    last_pointer: Option<gpui::Point<Pixels>>,
    /// The main part's visible editors (each grid group's active editor) at the last editor change; `None` until the
    /// first one, as layout.ts listens only after `whenRestored`.
    visible_editors: Option<Vec<u32>>,
    /// The highlight opacity of every sash in the window that is active or fading out, by element id.
    sash_highlights: RefCell<HashMap<ElementId, Transition<1>>>,
}

/// `LayoutStateKeys`' visibility key of a part and its default; the side bar defaults to hidden in an empty window.
fn hidden_key(part: Part) -> &'static str {
    match part {
        Part::ActivityBar => "activityBar.hidden",
        Part::SideBar => "sideBar.hidden",
        Part::Editor => "editor.hidden",
        Part::Panel => "panel.hidden",
        Part::AuxiliaryBar => "auxiliaryBar.hidden",
    }
}

impl Workbench {
    pub(super) fn register_layout_actions(&mut self) {
        self.commands.register("workbench.action.toggleSidebarVisibility", |workbench, _, window, cx| {
            match workbench.is_part_visible(Part::SideBar) {
                true => workbench.hide_side_bar(window, cx),
                false => workbench.set_part_hidden(Part::SideBar, false, cx),
            }
            Outcome::done()
        });
        self.commands.register("workbench.action.closeSidebar", |workbench, _, window, cx| {
            workbench.hide_side_bar(window, cx);
            Outcome::done()
        });
        self.register_panel_actions();
        for (command, location) in [
            ("workbench.action.activityBarLocation.default", "default"),
            ("workbench.action.activityBarLocation.top", "top"),
            ("workbench.action.activityBarLocation.bottom", "bottom"),
            ("workbench.action.activityBarLocation.hide", "hidden"),
        ] {
            self.commands.register(command, move |workbench, _, _, cx| {
                workbench.update_setting("workbench.activityBar.location", json!(location));
                cx.notify();
                Outcome::done()
            });
        }
        // layoutDensityActions.ts: the Layout Density options write `window.density.layout`.
        for (command, density) in [("workbench.action.setLayoutDensity.default", "default"), ("workbench.action.setLayoutDensity.compact", "compact")] {
            self.commands.register(command, move |workbench, _, _, cx| {
                workbench.update_setting("window.density.layout", json!(density));
                cx.notify();
                Outcome::done()
            });
        }
        // layoutActions.ts `MoveSidebarPositionAction` and `ToggleSidebarPositionAction` write `workbench.sideBar.location`.
        for (command, position) in [("workbench.action.moveSideBarRight", Some("right")), ("workbench.action.moveSideBarLeft", Some("left")), ("workbench.action.toggleSidebarPosition", None)] {
            self.commands.register(command, move |workbench, _, _, cx| {
                let toggled = if workbench.arrangement().side_bar == Position::Left { "right" } else { "left" };
                workbench.update_setting("workbench.sideBar.location", json!(position.unwrap_or(toggled)));
                cx.notify();
                Outcome::done()
            });
        }
        // panelActions.ts `PositionPanelActionConfigs` and `AlignPanelActionConfigs`.
        for (command, position) in [
            ("workbench.action.positionPanelTop", Position::Top),
            ("workbench.action.positionPanelLeft", Position::Left),
            ("workbench.action.positionPanelRight", Position::Right),
            ("workbench.action.positionPanelBottom", Position::Bottom),
        ] {
            self.commands.register(command, move |workbench, _, _, cx| {
                workbench.set_panel_position(position, cx);
                Outcome::done()
            });
        }
        self.commands.register(TOGGLE_FULL_WIDTH_PANEL, |workbench, _, _, cx| {
            if workbench.islands_design() {
                workbench.set_full_width_panel(workbench.arrangement().alignment != Alignment::Justify);
                cx.notify();
            }
            Outcome::done()
        });
        for (command, alignment) in [
            ("workbench.action.alignPanelLeft", Alignment::Left),
            ("workbench.action.alignPanelRight", Alignment::Right),
            ("workbench.action.alignPanelCenter", Alignment::Center),
            ("workbench.action.alignPanelJustify", Alignment::Justify),
        ] {
            self.commands.register(command, move |workbench, _, _, cx| {
                workbench.set_panel_alignment(alignment, cx);
                Outcome::done()
            });
        }
    }

    /// `isVisible(part)`. The activity bar follows `workbench.activityBar.location` (`isActivityBarHidden`); the port
    /// draws only the default location, so `top` and `bottom` hide it as upstream does from the grid.
    pub(super) fn is_part_visible(&self, part: Part) -> bool {
        if part == Part::ActivityBar {
            return !self.zen_mode_hides_activity_bar() && self.setting("workbench.activityBar.location").as_str().is_none_or(|location| location == "default");
        }
        match &self.part_grid.grid {
            Some(grid) => grid.is_visible(part),
            None => !self.stored_part_hidden(part),
        }
    }

    pub(super) fn layout_context(&self, context: &mut crate::contextkey::KeyContext) {
        let arrangement = self.arrangement();
        context.insert("sideBarVisible".into(), json!(self.is_part_visible(Part::SideBar)));
        context.insert("panelVisible".into(), json!(self.is_part_visible(Part::Panel)));
        context.insert("panelMaximized".into(), json!(self.is_panel_maximized()));
        context.insert("panelPosition".into(), json!(arrangement.panel.name()));
        context.insert("panelAlignment".into(), json!(arrangement.alignment.name()));
        context.insert("auxiliaryBarVisible".into(), json!(self.is_part_visible(Part::AuxiliaryBar)));
        // contextkeys.ts `SecondarySideBarVisibleContext`: `isSecondarySideBarVisible`, the auxiliary bar in a window
        // without a chat part.
        context.insert("secondarySideBarVisible".into(), json!(self.is_part_visible(Part::AuxiliaryBar)));
        context.insert("auxiliaryBarMaximized".into(), json!(self.is_auxiliary_bar_maximized()));
        context.insert("mainEditorAreaVisible".into(), json!(self.is_part_visible(Part::Editor)));
        context.insert("inZenMode".into(), json!(self.zen_mode.active));
        context.insert("isCenteredLayout".into(), json!(self.is_main_editor_centered()));
    }

    /// The parts' places: the grid's, or the stored ones before it is laid out.
    pub(super) fn arrangement(&self) -> Arrangement {
        match &self.part_grid.grid {
            Some(grid) => grid.arrangement(),
            None => self.stored_arrangement(),
        }
    }

    /// `LayoutStateModel.load`: the side bar's side from `workbench.sideBar.location`, the panel's position from
    /// workspace storage with `workbench.panel.defaultLocation` as its default, its alignment from profile storage.
    fn stored_arrangement(&self) -> Arrangement {
        let side_bar = self.setting("workbench.sideBar.location").as_str().and_then(Position::from_name).filter(|position| !position.is_horizontal()).unwrap_or(Position::Left);
        let stored_panel = self.workspace_storage.lock().unwrap().get(PANEL_POSITION_KEY).and_then(|value| value.parse::<i64>().ok()).and_then(Position::from_number);
        let panel = stored_panel.or_else(|| self.setting("workbench.panel.defaultLocation").as_str().and_then(Position::from_name)).unwrap_or(Position::Bottom);
        let alignment = self.profile_storage.lock().unwrap().get(PANEL_ALIGNMENT_KEY).as_deref().and_then(Alignment::from_name);
        // In the islands design a setting chooses between the full width and the editor's; Align Panel's one-sided
        // choices stay.
        let alignment = match alignment {
            Some(side @ (Alignment::Left | Alignment::Right)) => side,
            _ if self.islands_design() => if self.setting(FULL_WIDTH_PANEL_SETTING) == true { Alignment::Justify } else { Alignment::Center },
            alignment => alignment.unwrap_or(Alignment::Center),
        };
        Arrangement { side_bar, panel, alignment }
    }

    /// `setPartHidden`. A shown panel opens maximized per `workbench.panel.opensMaximized` (`panelOpensMaximized`); a
    /// hidden one gives the editor back first, and the focus too when it had an active view; the editor and the panel
    /// never hide together (`setEditorHidden`) unless the secondary side bar is maximized. Showing another part, or
    /// hiding the secondary side bar, leaves its maximized state first; done when that already showed or hid the part.
    pub(super) fn set_part_hidden(&mut self, part: Part, hidden: bool, cx: &mut Context<Self>) {
        if part != Part::ActivityBar && (part != Part::Panel || hidden) {
            self.restore_git_grid(cx);
        }
        let leaves_maximized = match part {
            Part::AuxiliaryBar => hidden,
            Part::ActivityBar => false,
            Part::SideBar | Part::Editor | Part::Panel => !hidden,
        };
        if leaves_maximized && self.set_auxiliary_bar_maximized(false, cx) && self.is_part_visible(part) != hidden {
            return;
        }
        let was_hidden = !self.is_part_visible(part);
        if part == Part::SideBar && !hidden {
            self.side_bar_shown_again();
        }
        if part == Part::Panel && hidden && self.is_panel_maximized() {
            self.toggle_maximized_panel(cx);
        }
        if let Some(grid) = self.part_grid.grid.as_mut() {
            grid.set_visible(part, !hidden);
        }
        self.workspace_storage.lock().unwrap().set(&format!("{STORAGE_PREFIX}{}", hidden_key(part)), hidden.to_string());
        if part == Part::Panel && !hidden && was_hidden && self.panel_opens_maximized() && !self.is_panel_maximized() {
            self.toggle_maximized_panel(cx);
        }
        if part == Part::Editor && hidden && !self.is_part_visible(Part::Panel) && !self.is_auxiliary_bar_maximized() {
            self.set_part_hidden(Part::Panel, false, cx);
        }
        if part == Part::Panel && hidden && !was_hidden && self.active_container_in(Part::Panel).is_some() && !self.is_auxiliary_bar_maximized() {
            self.focus_editor_after_update(cx);
        }
        cx.notify();
    }

    /// `setPanelHidden(true)` passes the focus to the editor group. Deferred to the main window: host messages hide the
    /// panel without a `Window` at hand.
    fn focus_editor_after_update(&mut self, cx: &mut Context<Self>) {
        let Some(handle) = self.auxiliary_windows.main_window else { return };
        let workbench = cx.entity();
        cx.defer(move |cx| {
            let _ = handle.update(cx, |_, window, cx| workbench.update(cx, |workbench, cx| workbench.focus_group(workbench.editors.id, window, cx)));
        });
    }

    /// layout.ts `showEditorIfHidden` on the main part's `onDidVisibleEditorsChange`: an editor to show brings the
    /// hidden editor area back, restoring a maximized secondary side bar, else the maximized panel.
    pub(super) fn show_editor_if_hidden(&mut self, cx: &mut Context<Self>) {
        let visible: Vec<u32> = self.part_groups(super::editor_groups::MAIN_PART).into_iter().filter_map(|group| self.editors.group_active_tab(group).map(|editor| editor.model_id)).collect();
        let Some(before) = self.part_grid.visible_editors.replace(visible.clone()) else { return };
        if before == visible || visible.is_empty() || self.is_part_visible(Part::Editor) {
            return;
        }
        if self.is_auxiliary_bar_maximized() {
            self.set_auxiliary_bar_maximized(false, cx);
        } else {
            self.toggle_maximized_panel(cx);
        }
    }

    pub(super) fn can_maximize_git(&self) -> bool {
        let arrangement = self.arrangement();
        arrangement.panel == Position::Bottom && arrangement.alignment == Alignment::Justify
            && self.active_container_in(Part::Panel) == Some(super::git_log_view::GIT_CONTAINER) && self.git_window_visible()
    }

    pub(super) fn restore_git_grid(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(grid) = self.part_grid.git_restore.take() else { return false };
        self.part_grid.grid = Some(*grid);
        self.part_grid.hovered = None;
        self.part_grid.hover = None;
        cx.notify();
        true
    }

    /// Named layouts and session storage describe the normal arrangement even while Git fills the window.
    fn normal_grid(&self) -> Option<&Grid> {
        self.part_grid.git_restore.as_deref().or(self.part_grid.grid.as_ref())
    }

    pub(super) fn is_panel_maximized(&self) -> bool {
        if self.part_grid.git_restore.is_some() {
            return true;
        }
        let arrangement = self.arrangement();
        (arrangement.alignment == Alignment::Center || !arrangement.panel.is_horizontal()) && !self.is_part_visible(Part::Editor) && !self.is_auxiliary_bar_maximized()
    }

    pub(super) fn is_auxiliary_bar_maximized(&self) -> bool {
        self.workspace_storage.lock().unwrap().get(AUXILIARY_BAR_WAS_LAST_MAXIMIZED_KEY) == Some("true")
    }

    /// `setAuxiliaryBarMaximized`: the side bar, the panel and the editor hide around the shown secondary side bar,
    /// and come back as they were with the bar at its earlier width. False when the state was already `maximized`.
    pub(super) fn set_auxiliary_bar_maximized(&mut self, maximized: bool, cx: &mut Context<Self>) -> bool {
        if maximized {
            self.restore_git_grid(cx);
        }
        if maximized == self.is_auxiliary_bar_maximized() {
            return false;
        }
        if maximized {
            let visible = [Part::SideBar, Part::Editor, Part::Panel, Part::AuxiliaryBar].map(|part| self.is_part_visible(part));
            let [side_bar, editor, panel, auxiliary_bar] = visible;
            self.workspace_storage.lock().unwrap().set(AUXILIARY_BAR_WAS_LAST_MAXIMIZED_KEY, "true".into());
            if !auxiliary_bar {
                self.set_part_hidden(Part::AuxiliaryBar, false, cx);
            }
            if let Some(grid) = self.part_grid.grid.as_ref() {
                self.profile_storage.lock().unwrap().set(AUXILIARY_BAR_LAST_SIZE_KEY, (grid.size(Part::AuxiliaryBar).round() as i64).to_string());
            }
            for (part, shown) in [(Part::SideBar, side_bar), (Part::Panel, panel), (Part::Editor, editor)] {
                if shown {
                    self.set_part_hidden(part, true, cx);
                }
            }
            let state = json!({ "sideBarVisible": side_bar, "editorVisible": editor, "panelVisible": panel, "auxiliaryBarVisible": auxiliary_bar });
            self.workspace_storage.lock().unwrap().set(AUXILIARY_BAR_LAST_VISIBILITY_KEY, state.to_string());
        } else {
            let mut workspace = self.workspace_storage.lock().unwrap();
            let state: Value = workspace.get(AUXILIARY_BAR_LAST_VISIBILITY_KEY).and_then(|state| serde_json::from_str(state).ok()).unwrap_or_default();
            workspace.set(AUXILIARY_BAR_WAS_LAST_MAXIMIZED_KEY, "false".into());
            drop(workspace);
            // layout.ts: this order brings the views back at the sizes they had.
            for (part, key) in [(Part::Editor, "editorVisible"), (Part::Panel, "panelVisible"), (Part::SideBar, "sideBarVisible")] {
                self.set_part_hidden(part, state[key] != true, cx);
            }
            let size = self.profile_storage.lock().unwrap().get(AUXILIARY_BAR_LAST_SIZE_KEY).and_then(|size| size.parse::<f32>().ok()).unwrap_or(300.);
            if let Some(grid) = self.part_grid.grid.as_mut() {
                grid.resize(Part::AuxiliaryBar, size);
            }
        }
        cx.notify();
        true
    }

    fn panel_opens_maximized(&self) -> bool {
        let arrangement = self.arrangement();
        if arrangement.alignment != Alignment::Center && arrangement.panel.is_horizontal() {
            return false;
        }
        match self.setting("workbench.panel.opensMaximized").as_str() {
            Some("always") => true,
            Some("never") => false,
            _ => self.workspace_storage.lock().unwrap().get(PANEL_WAS_LAST_MAXIMIZED_KEY).is_some_and(|value| value == "true"),
        }
    }

    /// `toggleMaximizedPanel`: hides the editor, keeping the panel's size to come back at.
    pub(super) fn toggle_maximized_panel(&mut self, cx: &mut Context<Self>) {
        if self.restore_git_grid(cx) {
            return;
        }
        let Some(grid) = self.part_grid.grid.as_ref() else { return };
        if self.can_maximize_git() {
            let [width, height] = grid.dimensions();
            let sizes = PartSizes { side_bar: grid.size(Part::SideBar), panel: height, auxiliary_bar: grid.size(Part::AuxiliaryBar) };
            let expanded = Grid::new(width, height, sizes, grid.arrangement(), |part| part == Part::Panel || (part == Part::ActivityBar && grid.is_visible(part)));
            self.part_grid.git_restore = self.part_grid.grid.replace(expanded).map(Box::new);
            self.part_grid.hovered = None;
            self.part_grid.hover = None;
            return cx.notify();
        }
        let horizontal = grid.arrangement().panel.is_horizontal();
        let panel_size = grid.is_visible(Part::Panel).then(|| grid.size(Part::Panel));
        let maximize = !self.is_panel_maximized();
        if maximize {
            if let Some(size) = panel_size {
                let key = if horizontal { PANEL_LAST_HEIGHT_KEY } else { PANEL_LAST_WIDTH_KEY };
                self.profile_storage.lock().unwrap().set(key, (size.round() as i64).to_string());
            }
            self.part_grid.grid.as_mut().expect("checked above").set_visible(Part::Editor, false);
        } else {
            let size = self.stored_panel_size(horizontal);
            let grid = self.part_grid.grid.as_mut().expect("checked above");
            grid.set_visible(Part::Editor, true);
            grid.resize(Part::Panel, size);
        }
        let mut workspace = self.workspace_storage.lock().unwrap();
        workspace.set(PANEL_WAS_LAST_MAXIMIZED_KEY, maximize.to_string());
        workspace.set(&format!("{STORAGE_PREFIX}{}", hidden_key(Part::Editor)), maximize.to_string());
        drop(workspace);
        cx.notify();
    }

    /// `PANEL_LAST_NON_MAXIMIZED_HEIGHT` or `_WIDTH`.
    fn stored_panel_size(&self, horizontal: bool) -> f32 {
        let key = if horizontal { PANEL_LAST_HEIGHT_KEY } else { PANEL_LAST_WIDTH_KEY };
        self.profile_storage.lock().unwrap().get(key).and_then(|value| value.parse::<f32>().ok()).unwrap_or(300.)
    }

    /// `setPanelPosition`: the panel shows, keeps its size for the other direction and moves next to the editor.
    pub(super) fn set_panel_position(&mut self, position: Position, cx: &mut Context<Self>) {
        self.restore_git_grid(cx);
        if !self.is_part_visible(Part::Panel) {
            self.set_part_hidden(Part::Panel, false, cx);
        }
        let Some(grid) = self.part_grid.grid.as_ref() else {
            self.workspace_storage.lock().unwrap().set(PANEL_POSITION_KEY, (position as i64).to_string());
            return cx.notify();
        };
        let mut arrangement = grid.arrangement();
        let [_, _, width, height] = grid.part_bounds(Part::Panel).expect("shown above");
        let mut editor_hidden = !grid.is_visible(Part::Editor);
        if position != arrangement.panel && !editor_hidden {
            if position.is_horizontal() {
                self.profile_storage.lock().unwrap().set(PANEL_LAST_WIDTH_KEY, (width.round() as i64).to_string());
            } else if arrangement.panel.is_horizontal() {
                self.profile_storage.lock().unwrap().set(PANEL_LAST_HEIGHT_KEY, (height.round() as i64).to_string());
            }
        }
        if position.is_horizontal() && arrangement.alignment != Alignment::Center && editor_hidden {
            self.toggle_maximized_panel(cx);
            editor_hidden = false;
        }
        self.workspace_storage.lock().unwrap().set(PANEL_POSITION_KEY, (position as i64).to_string());
        let panel_size = match (editor_hidden, position.is_horizontal()) {
            (true, true) => height,
            (true, false) => width,
            (false, horizontal) => self.stored_panel_size(horizontal),
        };
        arrangement.panel = position;
        self.rearrange_parts(arrangement, panel_size);
        cx.notify();
    }

    /// `setPanelAlignment`: only a top or bottom panel aligns, and only a centered one stays maximized.
    pub(super) fn set_panel_alignment(&mut self, alignment: Alignment, cx: &mut Context<Self>) {
        self.restore_git_grid(cx);
        if !self.arrangement().panel.is_horizontal() {
            self.set_panel_position(Position::Bottom, cx);
        }
        if alignment != Alignment::Center && self.is_panel_maximized() {
            self.toggle_maximized_panel(cx);
        }
        match alignment {
            Alignment::Justify | Alignment::Center if self.islands_design() => self.set_full_width_panel(alignment == Alignment::Justify),
            _ => self.profile_storage.lock().unwrap().set(PANEL_ALIGNMENT_KEY, alignment.name().to_string()),
        }
        if let Some(grid) = self.part_grid.grid.as_ref() {
            let arrangement = Arrangement { alignment, ..grid.arrangement() };
            let panel_size = grid.size(Part::Panel);
            self.rearrange_parts(arrangement, panel_size);
        }
        cx.notify();
    }

    /// Writes the setting; a stored one-sided alignment would win over it. The next draw moves the parts.
    fn set_full_width_panel(&mut self, full: bool) {
        let mut storage = self.profile_storage.lock().unwrap();
        if storage.get(PANEL_ALIGNMENT_KEY).and_then(Alignment::from_name).is_some_and(|stored| matches!(stored, Alignment::Left | Alignment::Right)) {
            storage.delete(PANEL_ALIGNMENT_KEY);
        }
        drop(storage);
        self.update_setting(FULL_WIDTH_PANEL_SETTING, json!(full));
    }

    /// The checked item of the panel's menus in the islands design.
    pub(super) fn full_width_panel_action(&self) -> Option<crate::menus::MenuAction> {
        let arrangement = self.arrangement();
        self.islands_design().then(|| crate::menus::MenuAction::Command { id: TOGGLE_FULL_WIDTH_PANEL.to_owned(), title: "Full Width".to_owned(), enabled: arrangement.panel.is_horizontal(), checked: arrangement.alignment == Alignment::Justify, alt: None })
    }

    /// `adjustPartPositions`: the grid again with the parts where `arrangement` puts them, at their sizes.
    fn rearrange_parts(&mut self, arrangement: Arrangement, panel_size: f32) {
        let grid = self.part_grid.grid.as_ref().expect("a laid out grid");
        let [width, height] = grid.dimensions();
        let sizes = PartSizes { side_bar: grid.size(Part::SideBar), panel: panel_size, auxiliary_bar: grid.size(Part::AuxiliaryBar) };
        let visible: Vec<Part> = [Part::ActivityBar, Part::SideBar, Part::Editor, Part::Panel, Part::AuxiliaryBar].into_iter().filter(|&part| grid.is_visible(part)).collect();
        self.part_grid.grid = Some(Grid::new(width, height, sizes, arrangement, |part| visible.contains(&part)));
        self.part_grid.hovered = None;
        self.part_grid.hover = None;
    }

    /// `setSideBarHidden(true)`: the hidden view's focus moves to the editor (`focusPanelOrEditor`).
    fn hide_side_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.set_part_hidden(Part::SideBar, true, cx);
        window.focus(&self.editor_focus.clone(), cx);
    }

    /// contrib/sash/browser/sash.ts: `workbench.sash.size` clamped to 4..20 is every sash's size (`setGlobalSashSize`).
    pub(super) fn sash_size(&self) -> f32 {
        self.setting("workbench.sash.size").as_f64().map_or(SASH_SIZE, |size| (size as f32).clamp(4., 20.))
    }

    /// The sash highlight's width, `--vscode-sash-hover-size`: the setting clamped to 1..8.
    pub(super) fn sash_hover_size(&self) -> f32 {
        self.setting("workbench.sash.size").as_f64().map_or(SASH_SIZE, |size| (size as f32).clamp(1., 8.))
    }

    /// The `:before` of a sash as `highlight` with `sash.hoverBorder` fading in as sash `id` turns active (hovered
    /// after the delay, or dragged) and out after it; `None` once it faded out.
    pub(super) fn sash_highlight(&self, id: impl Into<ElementId>, active: bool, highlight: Div) -> Option<Div> {
        let (opacity, moving) = toggle(&self.part_grid.sash_highlights, id.into(), active, SASH_HIGHLIGHT_TRANSITION, ease_out, !self.is_motion_reduced())?;
        let mut color = self.theme.color("sash.hoverBorder").unwrap_or(self.color("focusBorder"));
        color.a *= opacity;
        Some(highlight.bg(color).when(moving, |highlight| highlight.child(next_frame())))
    }

    /// `workbench.sash.hoverDelay` (0..2000 in its schema) before a hovered sash shows its border (`setGlobalHoverDelay`).
    pub(super) fn sash_hover_delay(&self) -> Duration {
        Duration::from_millis(self.setting("workbench.sash.hoverDelay").as_f64().map_or(SASH_HOVER_DELAY, |delay| delay.clamp(0., 2000.)) as u64)
    }

    /// layoutService.ts `isModernUICompact`: `window.density.layout` is `compact` (the modern UI is always on).
    pub(super) fn compact_density(&self) -> bool {
        // The islands design has its own geometry at either density.
        self.setting("window.density.layout") == "compact" && !self.islands_design()
    }

    /// floatingPanels.css `.floating-part-outer-left`: the part meets the window's left edge.
    pub(super) fn part_at_left_edge(&self, part: Part) -> bool {
        self.part_grid.grid.as_ref().and_then(|grid| grid.part_bounds(part)).is_some_and(|[x, ..]| x <= 0.5)
    }

    /// floatingPanels.css `.modern-ui-compact .part`: the card's border stays 1px and transparent, and each edge in
    /// `edges` (top, right, bottom, left) takes a 1px stroke over it, as the part's background gradients do. A card
    /// without a left border (the compact editor) passes `left_border` false.
    pub(super) fn compact_card_strokes(&self, color: &str, [top, right, bottom, left]: [bool; 4], left_border: bool) -> Div {
        let color = self.color(color);
        let stroke = || div().absolute().bg(color);
        div()
            .absolute()
            .top(px(-1.))
            .right(px(-1.))
            .bottom(px(-1.))
            .left(px(if left_border { -1. } else { 0. }))
            .when(top, |card| card.child(stroke().top_0().left_0().right_0().h(px(1.))))
            .when(right, |card| card.child(stroke().top_0().bottom_0().right_0().w(px(1.))))
            .when(bottom, |card| card.child(stroke().bottom_0().left_0().right_0().h(px(1.))))
            .when(left, |card| card.child(stroke().top_0().bottom_0().left_0().w(px(1.))))
    }

    /// statusbarPart.ts: the 22px bar plus `FLOATING_BOTTOM_PADDING`, or `COMPACT_DENSITY_FLOATING_BOTTOM_PADDING`.
    pub(super) fn status_bar_height(&self) -> f32 {
        if self.islands_design() {
            return super::islands::STATUS_BAR_HEIGHT;
        }
        if self.compact_density() { 26. } else { 28. }
    }

    /// floatingPanels.css `--modern-ui-statusbar-inline-inset`: 12px beside the activity bar, 8px beside a compact
    /// one or in compact density, 4px without an activity bar or with a compact one in compact density.
    pub(super) fn status_bar_inline_inset(&self) -> f32 {
        if self.islands_design() {
            return 5.;
        }
        if !self.is_part_visible(Part::ActivityBar) {
            return 4.;
        }
        match (self.compact_density(), self.setting("workbench.activityBar.compact") == true) {
            (true, true) => 4.,
            (false, false) => 12.,
            _ => 8.,
        }
    }

    /// modernUI padding.css: a pane's list rows sit 4px in from its edges, 2px in compact density.
    pub(super) fn pane_row_inset(&self) -> f32 {
        if self.compact_density() { 2. } else { 4. }
    }

    /// A status bar label's margin and padding on each side: statusbarpart.css 3px and 5px, modernUI statusBar.css
    /// 2px and 4px in compact density.
    pub(super) fn status_item_spacing(&self) -> (f32, f32) {
        if self.compact_density() { (2., 4.) } else { (3., 5.) }
    }

    /// A label's (margin, padding) on each side: statusbarpart.css and modernUI statusBar.css drop the margins of the
    /// first left or last right entry (`edge`, 6px padding) and of an entry with a background (8px); 4px in compact density.
    pub(super) fn status_label_spacing(&self, background: bool, edge: bool) -> (f32, f32) {
        if !edge && !background {
            return self.status_item_spacing();
        }
        let padding = if self.compact_density() { 4. } else if edge { 6. } else { 8. };
        (0., padding)
    }

    /// Forgets the laid out grid so the next render reads the folder's stored layout.
    pub(super) fn reset_part_grid(&mut self) {
        self.part_grid.git_restore = None;
        self.part_grid.grid = None;
    }

    fn stored_part_hidden(&self, part: Part) -> bool {
        let stored = self.workspace_storage.lock().unwrap().get(&format!("{STORAGE_PREFIX}{}", hidden_key(part))).map(|value| value == "true");
        stored.unwrap_or(match part {
            Part::SideBar => self.folder.is_none(),
            Part::ActivityBar | Part::Editor => false,
            Part::Panel | Part::AuxiliaryBar => true,
        })
    }

    /// The `InitializationStateKey` sizes in profile storage, upstream's `parseInt` of the stored string.
    fn stored_part_sizes(&self, window_width: f32, window_height: f32, panel: Position) -> PartSizes {
        let storage = self.profile_storage.lock().unwrap();
        let stored = |key: &str, default: f32| storage.get(&format!("{STORAGE_PREFIX}{key}")).and_then(|value| value.parse::<f32>().ok()).unwrap_or(default);
        let mut defaults = PartSizes::defaults(window_width, window_height, panel);
        // Agents opens there, and its answers hold code.
        if self.islands_design() {
            defaults.auxiliary_bar = (window_width / 4.).clamp(*AGENTS_WIDTH.start(), *AGENTS_WIDTH.end());
        }
        PartSizes { side_bar: stored("sideBar.size", defaults.side_bar), panel: stored("panel.size", defaults.panel), auxiliary_bar: stored("auxiliaryBar.size", defaults.auxiliary_bar) }
    }

    /// `saveState`'s part sizes, a hidden part's the size it comes back at, and the visibility a sash snapped
    /// (`onDidVisibilityChange`). Upstream saves the sizes on shutdown only; the port saves them after each sash drag,
    /// as its storage writes synchronously and the app can exit without a shutdown phase.
    pub(super) fn store_part_layout(&self) {
        let grid = self.normal_grid().expect("a sash drags in the grid");
        let mut profile = self.profile_storage.lock().unwrap();
        for (key, part) in [("sideBar.size", Part::SideBar), ("panel.size", Part::Panel), ("auxiliaryBar.size", Part::AuxiliaryBar)] {
            profile.set(&format!("{STORAGE_PREFIX}{key}"), (grid.size(part).round() as i64).to_string());
        }
        let mut workspace = self.workspace_storage.lock().unwrap();
        for part in [Part::SideBar, Part::Panel, Part::AuxiliaryBar] {
            workspace.set(&format!("{STORAGE_PREFIX}{}", hidden_key(part)), (!grid.is_visible(part)).to_string());
        }
    }

    /// layout.ts `resizePart`: a side bar along its width, the panel away from the editor, the editor both ways, where the
    /// active group of several takes the change first.
    pub(super) fn resize_part(&mut self, part: Part, width: f32, height: f32, cx: &mut Context<Self>) {
        let horizontal = self.arrangement().panel.is_horizontal();
        let (mut width, mut height) = match part {
            Part::SideBar | Part::AuxiliaryBar => (width, 0.),
            Part::Panel if horizontal => (0., height),
            Part::Panel => (width, 0.),
            _ => (width, height),
        };
        if part == Part::Editor {
            self.leave_panel_group();
            let group = self.editors.id;
            if let Some(grid) = self.editor_groups.grid.as_mut().filter(|grid| grid.groups().len() > 1) {
                let size = |grid: &crate::editor_grid::EditorGrid| grid.bounds().into_iter().find(|(id, _)| *id == group).map(|(_, rect)| (rect.width, rect.height));
                let before = size(grid);
                grid.resize_by(group, width, height);
                let after = size(grid);
                if before.map(|size| size.0) != after.map(|size| size.0) {
                    width = 0.;
                }
                if before.map(|size| size.1) != after.map(|size| size.1) {
                    height = 0.;
                }
            }
        }
        let Some(grid) = self.part_grid.grid.as_mut().filter(|grid| grid.is_visible(part)) else { return };
        if width != 0. || height != 0. {
            grid.resize_by(part, width, height);
            self.store_part_layout();
        }
        cx.notify();
    }

    /// The grid's middle row for a window of `viewport`: every part where the grid puts it, inside its card margins,
    /// and the sashes. A changed `workbench.sideBar.location` moves the parts (`onDidChangeConfiguration`).
    pub(super) fn middle_section(&mut self, viewport: Size<Pixels>, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let status_bar_height = if self.is_status_bar_visible() { self.status_bar_height() } else { 0. };
        let islands = self.islands_design();
        let above = if islands { super::islands::TITLE_BAR_HEIGHT } else { TITLE_BAR_HEIGHT } + self.banner_height();
        let (width, height) = (f32::from(viewport.width), f32::from(viewport.height) - above - status_bar_height);
        let activity_bar_visible = self.is_part_visible(Part::ActivityBar);
        let stored = self.stored_arrangement();
        if self.part_grid.git_restore.is_some() && (stored != self.arrangement() || !self.can_maximize_git()) {
            self.restore_git_grid(cx);
        }
        if self.part_grid.grid.is_none() {
            let mut sizes = self.stored_part_sizes(width, f32::from(viewport.height), stored.panel);
            let mut hidden: Vec<Part> = [Part::SideBar, Part::Editor, Part::Panel, Part::AuxiliaryBar].into_iter().filter(|&part| self.stored_part_hidden(part)).collect();
            // A panel that was maximized while it was centered: only a centered one can be.
            if stored.alignment != Alignment::Center && stored.panel.is_horizontal() && hidden.contains(&Part::Editor) && !hidden.contains(&Part::Panel) {
                hidden.retain(|part| *part != Part::Editor);
                sizes.panel = self.stored_panel_size(true);
                let mut workspace = self.workspace_storage.lock().unwrap();
                workspace.set(PANEL_WAS_LAST_MAXIMIZED_KEY, "false".to_owned());
                workspace.set(&format!("{STORAGE_PREFIX}{}", hidden_key(Part::Editor)), "false".to_owned());
            }
            self.part_grid.grid = Some(Grid::new(width, height, sizes, stored, |part| if part == Part::ActivityBar { activity_bar_visible } else { !hidden.contains(&part) }));
            self.restore_zen_mode(window, cx);
            self.restore_named_layout(window, cx);
        }
        let grid = self.part_grid.grid.as_ref().expect("laid out above");
        if grid.arrangement().side_bar != stored.side_bar {
            let arrangement = Arrangement { side_bar: stored.side_bar, ..grid.arrangement() };
            let panel_size = grid.size(Part::Panel);
            self.rearrange_parts(arrangement, panel_size);
        }
        // The design or its setting changed.
        if self.arrangement().alignment != stored.alignment {
            if stored.alignment != Alignment::Center && self.arrangement().panel.is_horizontal() && self.is_panel_maximized() {
                self.toggle_maximized_panel(cx);
            }
            let grid = self.part_grid.grid.as_ref().expect("laid out above");
            let arrangement = Arrangement { alignment: stored.alignment, ..grid.arrangement() };
            let panel_size = grid.size(Part::Panel);
            self.rearrange_parts(arrangement, panel_size);
        }
        let activity_bar_visible = self.is_part_visible(Part::ActivityBar);
        let compact = self.compact_density();
        let style = match (islands, compact) {
            (true, _) => CardStyle::Islands,
            (false, true) => CardStyle::Compact,
            (false, false) => CardStyle::Floating,
        };
        let grid = self.part_grid.grid.as_mut().expect("laid out above");
        grid.set_style(style);
        grid.layout(width, height);
        grid.set_surroundings(Surroundings { above, below: status_bar_height, edge_snapping: crate::full_screen::is_full_screen(window) });
        grid.set_visible(Part::ActivityBar, activity_bar_visible);
        let arrangement = grid.arrangement();
        let parts = grid.bounds();
        let sashes = grid.sashes();
        let dragging = grid.dragged_sash().is_some();
        if self.is_part_visible(Part::SideBar) {
            let bottom_gap = match style {
                CardStyle::Compact => 0.,
                CardStyle::Floating => super::layout::CARD_MARGIN,
                // The gaps above and, without a status bar, below the card.
                CardStyle::Islands => super::layout::ISLANDS_TOP_GAP + if status_bar_height > 0. { 0. } else { super::layout::ISLANDS_GAP },
            };
            let cards_height = parts.iter().find(|(part, _)| *part == Part::SideBar).map_or(height, |(_, [_, _, _, h])| *h) - bottom_gap;
            self.layout_view_panes(self.top_tool_window_height(cards_height), cx);
        }
        self.sync_tree_views(cx);
        self.sync_xcode_tests_visible();
        let mut section = div().relative().h(px(height)).flex_none();
        for &(part, rect) in &parts {
            let [left, top, right, bottom] = match style {
                CardStyle::Compact => [0.; 4],
                CardStyle::Floating => card_margins(part, rect, &parts, arrangement, width, height, false),
                CardStyle::Islands => island_margins(part, rect, &parts, width, height, status_bar_height > 0.),
            };
            let content = self.part_view(CachedPart::Grid(part), cx);
            let [x, y, w, h] = rect;
            section = section.child(div().absolute().left(px(x)).top(px(y)).w(px(w)).h(px(h)).flex().pl(px(left)).pt(px(top)).pr(px(right)).pb(px(bottom)).child(content));
        }
        // edgeScrollbar.ts: the margin and the card's 1px right border beside every outer right card, the editor's, a
        // side bar's or the panel's; in compact density only the border (the event target is then the `.part` itself).
        let outer_right = parts.iter().filter(|(_, [x, _, w, _])| x + w >= width - 0.5).map(|(_, [_, y, _, h])| (*y, y + h));
        let span = outer_right.reduce(|(top, bottom), (y, end)| (top.min(y), bottom.max(end)));
        if let Some((top, bottom)) = span {
            let gutter = if compact { 1. } else { style.gap() + 1. };
            section = section.child(self.edge_scrollbar_gutter(width - gutter, top, gutter, bottom - top, cx));
        }
        let section = section
            .children(sashes.into_iter().map(|(sash, state, bounds)| self.part_sash(sash, state, bounds, cx)))
            .when(dragging, |section| section.child(self.part_sash_drag(cx)))
            .child(self.gripper_activity(cx));
        section
    }

    /// contrib/sash `SashGrippersController`: with `workbench.sash.autoHideGrippers`, the grippers show on mouse
    /// movement and recede after the delay; without it they always show.
    fn gripper_activity(&mut self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let auto_hide = self.setting("workbench.sash.autoHideGrippers") != json!(false);
        if !auto_hide {
            self.part_grid.grippers_hidden = false;
            self.part_grid.grippers_timer = None;
        } else if self.part_grid.grippers_timer.is_none() && !self.part_grid.grippers_hidden {
            self.show_grippers(cx);
        }
        let workbench = cx.entity();
        canvas(
            |_, _, _| (),
            move |_, _, window, _| {
                if !auto_hide {
                    return;
                }
                window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    workbench.update(cx, |workbench, cx| {
                        if workbench.part_grid.last_pointer != Some(event.position) {
                            workbench.part_grid.last_pointer = Some(event.position);
                            workbench.show_grippers(cx);
                        }
                    });
                });
            },
        )
        .size_0()
    }

    fn show_grippers(&mut self, cx: &mut Context<Self>) {
        let delay = self.setting("workbench.sash.autoHideGrippersDelay").as_f64().unwrap_or(2000.).max(0.);
        if self.part_grid.grippers_hidden {
            self.part_grid.grippers_hidden = false;
            self.redraw_root(cx);
        }
        self.part_grid.grippers_timer = Some(cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(Duration::from_millis(delay as u64)).await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.part_grid.grippers_hidden = true;
                workbench.redraw_root(cx);
            });
        }));
    }

    /// partGrid.css `.part-grid-gap-sash::after`: three 2px dots across the sash's middle, 5px apart by modernUI
    /// sashHandles.css's more specific `:not(.disabled)` rule, hidden while the sash highlights or the grippers receded.
    fn sash_gripper(&self, vertical: bool, width: f32, height: f32) -> Div {
        let color = self.color("modernSash.gripForeground");
        let (cx, cy) = (width / 2., height / 2.);
        let dot = |dx: f32, dy: f32| div().absolute().left(px(cx + dx - 1.)).top(px(cy + dy - 1.)).size(px(2.)).rounded_full().bg(color);
        let offsets = [-5., 0., 5.];
        div().absolute().inset_0().children(offsets.map(|offset| if vertical { dot(0., offset) } else { dot(offset, 0.) }))
    }

    /// A `.monaco-sash` of the grid (sash.css): mac cursors, `sash.hoverBorder` after the hover delay and while dragged.
    fn part_sash(&self, sash: Sash, state: SashState, [x, y, width, height]: [f32; 4], cx: &mut Context<Self>) -> AnyElement {
        if state == SashState::Disabled {
            return div().into_any_element();
        }
        let vertical = sash.vertical;
        let id = ("part-sash", sash.branch * 16 + sash.index);
        let grid = self.part_grid.grid.as_ref().expect("sashes are drawn with the grid");
        let active = self.part_grid.hovered == Some(sash) || grid.dragged_sash() == Some(sash);
        // floatingPanels.css: a vertical sash's highlight stops `--modern-ui-floating-card-statusbar-margin` above the status bar.
        let compact = grid.is_compact();
        let islands = self.islands_design();
        let highlight_inset = if vertical && !compact && !islands { super::layout::CARD_MARGIN } else { 0. };
        let element = div()
            .id(id)
            .absolute()
            .left(px(x))
            .top(px(y))
            .w(px(width))
            .h(px(height))
            // sashHandles.css: compact cards meet edge to edge, without grips.
            .when(!active && !compact && !islands && !self.part_grid.grippers_hidden, |element| element.child(self.sash_gripper(vertical, width, height)))
            .children(self.sash_highlight(id, active, div().absolute().top_0().left_0().right_0().bottom(px(highlight_inset)).rounded(px(self.sash_hover_size() / 2.))));
        let cursor = match (vertical, state) {
            (true, SashState::AtMinimum) => CursorStyle::ResizeRight,
            (true, SashState::AtMaximum) => CursorStyle::ResizeLeft,
            (true, _) => CursorStyle::ResizeColumn,
            (false, SashState::AtMinimum) => CursorStyle::ResizeDown,
            (false, SashState::AtMaximum) => CursorStyle::ResizeUp,
            (false, _) => CursorStyle::ResizeRow,
        };
        element
            .cursor(cursor)
            .on_hover(cx.listener(move |workbench, hovered: &bool, window, cx| {
                // Sashes report enter and leave in any order within a frame; a leave clears only its own sash.
                if !*hovered {
                    if workbench.part_grid.hovered == Some(sash) {
                        workbench.part_grid.hovered = None;
                    }
                    if workbench.part_grid.hover.as_ref().is_some_and(|(pending, _)| *pending == sash) {
                        workbench.part_grid.hover = None;
                    }
                    workbench.redraw_root(cx);
                    return;
                }
                workbench.part_grid.hovered = None;
                let delay = workbench.sash_hover_delay();
                workbench.part_grid.hover = Some((sash, cx.spawn_in(window, async move |workbench, cx| {
                        cx.background_executor().timer(delay).await;
                        let _ = workbench.update(cx, |workbench, cx| {
                            workbench.part_grid.hovered = Some(sash);
                            workbench.redraw_root(cx);
                        });
                    })));
                workbench.redraw_root(cx);
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |workbench, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let position = if vertical { event.position.x } else { event.position.y };
                    workbench.part_grid.grid.as_mut().expect("sashes are drawn with the grid").start_sash_drag(sash, f32::from(position), event.modifiers.alt);
                    cx.notify();
                }),
            )
            .into_any_element()
    }

    /// Follows the pointer anywhere in the window while a sash drags.
    fn part_sash_drag(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let workbench = cx.entity();
        let vertical = self.part_grid.grid.as_ref().and_then(Grid::dragged_sash).is_some_and(|sash| sash.vertical);
        canvas(
            |_, _, _| (),
            move |_, _, window, _| {
                let moved = workbench.clone();
                window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    moved.update(cx, |workbench, cx| {
                        let position = if vertical { event.position.x } else { event.position.y };
                        let grid = workbench.part_grid.grid.as_mut().expect("a sash drags in the grid");
                        let visibility = |grid: &Grid| [Part::SideBar, Part::Editor, Part::Panel, Part::AuxiliaryBar].map(|part| grid.is_visible(part));
                        let before = visibility(grid);
                        if grid.drag_sash(f32::from(position), event.modifiers.alt) {
                            if visibility(grid) == before {
                                workbench.redraw_root(cx);
                            } else {
                                // Snapping a part also changes the title bar's layout controls.
                                cx.notify();
                            }
                        }
                    });
                });
                let released = workbench.clone();
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    released.update(cx, |workbench, cx| {
                        workbench.part_grid.grid.as_mut().expect("a sash drags in the grid").end_sash_drag();
                        workbench.store_part_layout();
                        cx.notify();
                    });
                });
            },
        )
        .size_0()
    }
}

mod parts_layout_state;
pub(super) use parts_layout_state::PartsLayoutState;

#[cfg(test)]
pub(super) mod tests;
