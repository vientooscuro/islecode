//! The islands design (`rscode.design`), RSCode's own look after PyCharm's Islands themes: rounded cards on a tinted
//! window, a tool window stripe, and the project and branch in the title bar. Sizes are points measured on PyCharm.

use gpui::{Animation, AnimationExt, AnyElement, ClickEvent, Context, Div, MouseButton, Rgba, Stateful, Window, canvas, div, linear_color_stop, linear_gradient, point, prelude::*, px, relative, rgb};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use super::activity::BadgeContent;
use super::hover::{HoverContent, HoverOptions, HoverPosition};
use super::layout::{ISLANDS_STRIPE_WIDTH, ISLANDS_TOP_GAP, Part, Position};
use super::panel::DraggedComposite;
use super::part_navigation::FocusPart;
use super::tool_windows::STRUCTURE_COMMAND;
use super::{ACTIVITY_ITEM_GROUP, Workbench};
use crate::commands::Outcome;
use crate::menus::MenuAction;
use crate::quick_input::{Look, Popover};
use crate::theme::{color_mix, is_lighter, make_opaque};

const DESIGN_SETTING: &str = "rscode.design";
const PRISM: &str = "IsleCode Prism";
static PRISM_WAVE: LazyLock<Arc<gpui::Image>> = LazyLock::new(|| Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Svg, include_bytes!("islands/prism-wave.svg").to_vec())));
pub(super) const TITLE_BAR_HEIGHT: f32 = 40.;
pub(super) const STATUS_BAR_HEIGHT: f32 = 30.;
pub(super) const CARD_RADIUS: f32 = 12.;
pub(super) const TAB_STRIP_HEIGHT: f32 = 40.;
pub(super) const TAB_HEIGHT: f32 = 28.;
/// A tool window's header: the side bar's and the panel's title.
/// More than half of any button.
const CAPSULE: f32 = 999.;
pub(super) const HEADER_HEIGHT: f32 = 40.;
/// The Explorer's rows, the selection's distance from the card and the first twistie's from the selection.
pub(super) const TREE_ROW_HEIGHT: f32 = 24.;
pub(super) const TREE_ROW_INSET: f32 = 12.;
pub(super) const TREE_TWISTIE_LEFT: f32 = 18.;
/// Expand All reads no more folders than this: a tree longer than that is no help.
const EXPAND_ALL_FOLDERS: usize = 1000;
const MORE_COMMAND: &str = "rscode.toolWindow.more";
const EXPAND_ALL_COMMAND: &str = "rscode.explorer.expandAll";
pub(crate) const REVEAL_COMMAND: &str = "rscode.revealInNavigator";
/// The action bar of the Project title.
const PROJECT_TITLE: &str = "islands-project-title";
pub(super) const XCODE_VIEW: &str = "rscode.xcode.project";
const PROJECT_VIEW_KEY: &str = "islecode.explorer.projectView";
const CELL_SIZE: f32 = 30.;
const PROJECT_MIN: f32 = 52.;
const TITLE_GAP: f32 = 4.;
/// Project badge and chevron, the add button and both gaps when a branch is present.
pub(super) const PROJECT_CONTROLS_MIN: f32 = PROJECT_MIN + CELL_SIZE + 2. * TITLE_GAP;
pub(super) const CELL_RADIUS: f32 = 8.;
const GLASS_CELL_RADIUS: f32 = 13.;
pub(super) const GLASS_TAB_RADIUS: f32 = 12.;
const CELL_GAP: f32 = 10.;
const ICON_SIZE: f32 = 18.;
/// Where the project's color is strongest, the right end of its glow and how far it runs down the stripe.
const GLOW_PEAK: f32 = 110.;
const GLOW_END: f32 = 650.;
const GLOW_DEPTH: f32 = 160.;
/// The bar of the stripe's panel buttons.
pub(super) const PANEL_STRIPE: &str = "islands-panel-stripe";

/// editorStatus.ts's entries: text, tooltip, command and status bar id.
type EditorStatusItem = (String, &'static str, &'static str, &'static str);

/// The badge colors of projects; the white initials read on each.
const PROJECT_COLORS: [u32; 9] = [0x5a9148, 0x2f9080, 0x3b87b8, 0x5b7bdb, 0x8564d1, 0xb354b0, 0xbf5a7c, 0xbf6a45, 0x9a7b2e];

/// Whether a stripe button's tool window shows, and whether it has the focus.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StripeState {
    Closed,
    Open,
    Focused,
}

/// A button of the tool window stripe. A click runs `command`; the tooltip shows the keybinding of `keybinding`.
pub(super) struct StripeButton {
    pub icon: &'static str,
    pub title: &'static str,
    pub command: &'static str,
    pub keybinding: &'static str,
    pub state: StripeState,
    pub badge: Option<BadgeContent>,
}

/// The stripe's bottom buttons: command, icon, title, panel container and the command whose keybinding shows.
const PANEL_BUTTONS: [(&str, &str, &str, &str, &str); 5] = [
    ("rscode.toolWindow.run", "run", "Run", super::debug_console::DEBUG_PANEL_ID, "workbench.debug.action.toggleRepl"),
    ("rscode.toolWindow.terminal", "terminal", "Terminal", super::terminal_view::TERMINAL_VIEW_ID, "workbench.action.terminal.toggleTerminal"),
    ("rscode.toolWindow.problems", "warning", "Problems", super::problems_view::MARKERS_CONTAINER_ID, "workbench.actions.view.problems"),
    ("islecode.toolWindow.agents", "comment-discussion", "Agents", super::agent_chat::PANEL, "islecode.toolWindow.agents"),
    ("rscode.toolWindow.git", "git-branch", "Git", super::git_log_view::GIT_CONTAINER, "rscode.toolWindow.git"),
];

/// FNV-1a: the same name has the same color in every window and version.
pub(super) fn project_color(name: &str) -> Rgba {
    let hash = name.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3));
    rgb(PROJECT_COLORS[(hash % PROJECT_COLORS.len() as u64) as usize])
}

/// The first letters of the name's first two words; a capital after a lowercase letter starts a word too.
pub(super) fn project_initials(name: &str) -> String {
    let mut initials = String::new();
    let mut previous: Option<char> = None;
    for letter in name.chars() {
        let starts = match previous {
            Some(before) if before.is_alphanumeric() => letter.is_uppercase() && before.is_lowercase(),
            _ => true,
        };
        if letter.is_alphanumeric() && starts {
            initials.extend(letter.to_uppercase());
            if initials.chars().count() >= 2 {
                break;
            }
        }
        previous = Some(letter);
    }
    initials
}

fn navigator_title(id: &str) -> &'static str {
    if id == super::database_project::VIEW { "Database" } else { "Xcode Project" }
}

/// The branch of a checkout command's title, `$(git-branch) main*`, without its icon and dirty marks.
pub(super) fn branch_name(title: &str) -> &str {
    let name = title.trim_start();
    let name = name.strip_prefix("$(").and_then(|rest| rest.split_once(')')).map_or(name, |(_, name)| name);
    name.trim().trim_end_matches(['*', '+', '!'])
}

/// Structure's round badge of a symbol: the first letter of what it is, in its color.
pub(super) fn symbol_badge(kind: u64, color: Rgba) -> Div {
    let codicon = crate::symbol_icons::codicon(kind);
    let letter = match codicon.trim_start_matches("symbol-") {
        "method" | "function" | "constructor" => "f",
        "enum-member" => "e",
        name => name.get(..1).unwrap_or("s"),
    };
    let badge = div().size(px(14.)).flex_none().rounded_full().border_1().border_color(color).bg(Rgba { a: 0.15, ..color }).text_color(color);
    div().size(px(16.)).flex().items_center().justify_center().child(badge.flex().items_center().justify_center().text_size(px(9.)).line_height(px(12.)).child(letter.to_owned()))
}

/// The folders under `roots` breadth first, at most `limit`. Hidden folders, `node_modules` and links stay closed.
fn folders_under(roots: Vec<PathBuf>, limit: usize) -> Vec<PathBuf> {
    let mut folders = roots;
    let mut next = 0;
    while next < folders.len() && folders.len() < limit {
        let mut children: Vec<PathBuf> = std::fs::read_dir(&folders[next])
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.') && entry.file_name() != "node_modules")
            .map(|entry| entry.path())
            .collect();
        children.sort();
        children.truncate(limit - folders.len());
        folders.extend(children);
        next += 1;
    }
    folders
}

impl Workbench {
    /// `rscode.design` is `islands`. The setting comes from a built-in extension: without it the look is upstream's.
    /// The only reader of the setting. One lookup in the merged settings, never stale, so nothing caches it.
    pub(super) fn islands_design(&self) -> bool {
        self.setting(DESIGN_SETTING) == "islands"
    }

    /// Use the laid-out style so rows never lock settings to paint their corners.
    pub(super) fn ui_radius(&self, classic: f32) -> f32 {
        if self.islands_layout() { classic + 2. } else { classic }
    }

    /// A button's corners: a capsule in the Islands design, `classic` in upstream's. GPUI clamps a radius to half of the
    /// shorter side, so the border, the fill and a focus ring around them stay concentric at any height.
    pub(super) fn button_radius(&self, classic: f32) -> f32 {
        if self.islands_layout() { CAPSULE } else { classic }
    }

    /// The space at the sides of a button's text, which in a capsule of `height` starts past the curve.
    pub(super) fn button_padding(&self, classic: f32, height: f32) -> f32 {
        if self.islands_layout() { classic.max(height / 2.) } else { classic }
    }

    /// Rounds the outer ends of one part of a split button: GPUI clips a child to its parent's rectangle, so a part's
    /// hover fill would show outside the capsule.
    pub(super) fn button_part<E: gpui::Styled>(&self, part: E, first: bool, last: bool) -> E {
        let end = |outer: bool| px(if outer && self.islands_layout() { CAPSULE } else { 0. });
        part.rounded_l(end(first)).rounded_r(end(last))
    }

    /// `islands_design` as laid out: rows ask it without locking the settings.
    pub(super) fn islands_layout(&self) -> bool {
        self.part_grid.grid.as_ref().is_some_and(super::layout::Grid::is_islands)
    }

    /// The picker previews a theme before its settings id is written to disk.
    pub(super) fn islecode_glass_theme(&self) -> bool {
        matches!(self.theme.settings_id.as_str(), "IsleCode Glass" | "IsleCode Glass Light" | PRISM) && !self.theme.kind.is_high_contrast()
    }

    fn glass_highlight_top(&self, base: Rgba) -> Rgba {
        if self.theme.kind.is_light() {
            // The focused stripe uses a dark accent with a white glyph, unlike the pale tabs and chips.
            color_mix(rgb(0xffffff), if is_lighter(base) { 0.42 } else { 0.075 }, base)
        } else {
            color_mix(self.color("foreground"), 0.075, base)
        }
    }

    /// Fixed controls sit on the shell. Use an opaque highlight here and reserve backdrop blur for overlays.
    pub(super) fn glass_highlight(&self, base: Rgba) -> gpui::Background {
        let top = self.glass_highlight_top(base);
        let angle = if self.theme.settings_id == PRISM { 135. } else { 180. };
        linear_gradient(angle, linear_color_stop(top, 0.), linear_color_stop(base, 1.))
    }

    pub(super) fn register_islands_commands(&mut self) {
        for (command, _, _, container, _) in PANEL_BUTTONS {
            self.commands.register(command, move |workbench, _, window, cx| {
                if workbench.run_opens_side_bar(container) {
                    if workbench.run_view_shown() {
                        workbench.close_top_tool_window(cx);
                        return Outcome::done();
                    }
                    return workbench.execute_command(super::debug_view::DEBUG_CONTAINER, Vec::new(), window, cx);
                }
                match workbench.panel_view_visible(container) {
                    true => workbench.close_panel_view(container, cx),
                    false => {
                        let open = workbench.panel.views.iter().find(|view| view.id == container).map(|view| view.open);
                        match open {
                            Some(open) => open(workbench, window, cx),
                            None => workbench.show_view_container(container, cx),
                        }
                    }
                }
                Outcome::done()
            });
        }
        self.commands.register(MORE_COMMAND, |workbench, _, window, cx| {
            workbench.show_more_tool_windows(window, cx);
            Outcome::done()
        });
        self.commands.register(REVEAL_COMMAND, |workbench, _, window, cx| workbench.reveal_in_navigator(window, cx));
        self.commands.register(EXPAND_ALL_COMMAND, |workbench, _, _, cx| {
            let Some(tree) = &workbench.folder else { return Outcome::done() };
            let roots: Vec<PathBuf> = tree.workspace.folders.iter().filter_map(|folder| folder.local_path().map(Path::to_path_buf)).collect();
            let read = cx.background_executor().spawn(async move { folders_under(roots, EXPAND_ALL_FOLDERS) });
            cx.spawn(async move |workbench, cx| {
                let folders = read.await;
                let _ = workbench.update(cx, |workbench, cx| {
                    if let Some(tree) = &mut workbench.folder {
                        tree.expand_all(folders);
                        cx.notify();
                    }
                });
            })
            .detach();
            Outcome::done()
        });
    }

    /// Xcode's Reveal in Project Navigator: the active file, selected and focused in the project tree that shows, its
    /// parents open. A file the Xcode project does not have is shown in the folder tree, a library's file in its library.
    fn reveal_in_navigator(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let Some((scheme, path)) = self.active_editor_primary_path() else { return Outcome::done() };
        self.show_view_container(super::view_locations::EXPLORER_CONTAINER, cx);
        if scheme == "file" && self.reveal_in_libraries(&path, window, cx) {
            return Outcome::done();
        }
        self.reveal_in_project(path, window, cx)
    }

    /// The Xcode project first, when it shows, then the folder tree.
    pub(super) fn reveal_in_project(&mut self, path: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        const SHOW_IN_FOLDERS: &str = "workbench.files.action.showActiveFileInExplorer";
        if !(self.project_selector_available() && self.prefers_project_navigator()) {
            return self.execute_command(SHOW_IN_FOLDERS, Vec::new(), window, cx);
        }
        let Outcome::Pending(found) = self.execute_command("rscode.xcode.revealActiveFile", Vec::new(), window, cx) else { return Outcome::done() };
        cx.spawn_in(window, async move |workbench, cx| {
            if !matches!(found.await, Ok(Ok(found)) if found == false) {
                return;
            }
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                // The user can have moved on while the extension read the project.
                if workbench.active_editor_primary_path().is_some_and(|(_, active)| active == path) {
                    workbench.select_project_view(super::view_panes::FILE_VIEW, cx);
                    drop(workbench.execute_command(SHOW_IN_FOLDERS, Vec::new(), window, cx));
                }
            });
        })
        .detach();
        Outcome::done()
    }

    /// The traffic lights center in the title bar of the design; upstream's sit 10px from the corner.
    #[cfg(target_os = "macos")]
    pub(super) fn sync_traffic_lights(&mut self, window: &Window) {
        let islands = self.islands_design();
        if self.islands_traffic_lights != islands {
            self.islands_traffic_lights = islands;
            let inset = if islands { 13. } else { 10. };
            window.set_traffic_light_position(point(px(inset), px(inset)));
        }
    }

    /// Islands normally separates its cards by the shell alone. Glass keeps a fine rim even on a contrasting shell.
    fn island_border(&self, background: Rgba) -> Rgba {
        if self.theme.kind.is_high_contrast() {
            return self.theme.color("contrastBorder").unwrap_or_else(|| self.color("surface.border"));
        }
        if self.islecode_glass_theme() {
            // The editor redraws this edge over the tabs. Resolve the alpha once so it cannot build up.
            return make_opaque(self.color("surface.border"), background);
        }
        let shell = self.shell_background(true);
        let distance = (shell.r - background.r).abs().max((shell.g - background.g).abs()).max((shell.b - background.b).abs());
        if distance < 3. / 255. { self.color("surface.border") } else { background }
    }

    pub(super) fn island_card_border(&self, background: &str) -> Rgba {
        self.island_border(make_opaque(self.color(background), self.color("editor.background")))
    }

    pub(super) fn island_card(&self, background: &str) -> Div {
        div().flex_1().min_w_0().relative().overflow_hidden().flex().flex_col().border_1().rounded(px(CARD_RADIUS)).bg(self.color(background)).border_color(self.island_card_border(background))
    }

    /// The shell over the content's square bottom corners: GPUI clips to rectangles only. The last child of a card.
    pub(super) fn island_bottom_corners(&self, window: &Window) -> impl IntoElement + use<> {
        let shell = self.shell_background(window.is_window_active());
        canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let radius = px(CARD_RADIUS);
                for (edge, inward) in [(bounds.left(), radius), (bounds.right(), -radius)] {
                    let mut path = gpui::PathBuilder::fill();
                    path.move_to(point(edge, bounds.bottom() - radius));
                    path.line_to(point(edge, bounds.bottom()));
                    path.line_to(point(edge + inward, bounds.bottom()));
                    path.arc_to(point(radius, radius), px(0.), false, inward > px(0.), point(edge, bounds.bottom() - radius));
                    path.close();
                    if let Ok(path) = path.build() {
                        window.paint_path(path, shell);
                    }
                }
            },
        )
        .absolute()
        .inset(px(-1.))
    }

    /// Glass spans the window even before opening a project. Other Islands themes use the project's glow.
    pub(super) fn islands_backdrop(&self, width: f32, window: &Window) -> Option<Div> {
        if !self.islands_design() || self.theme.kind.is_high_contrast() {
            return None;
        }
        let active = window.is_window_active();
        let (color, peak, end_x, edge, strength) = if self.islecode_glass_theme() {
            if !self.frosted_glass_enabled() {
                return None;
            }
            let strength = match (self.theme.kind.is_light(), active) {
                (true, true) => 0.08,
                (true, false) => 0.03,
                (false, true) => 0.16,
                (false, false) => 0.055,
            };
            (self.color("focusBorder"), width * 0.28, width, strength * 0.4, strength)
        } else {
            (project_color(&self.workspace()?.label()), GLOW_PEAK, GLOW_END, 0.05, 0.35)
        };
        let shell = self.shell_background(active);
        let tint = |amount: f32| linear_color_stop(color_mix(color, amount, shell), 0.);
        let end = |amount: f32| linear_color_stop(color_mix(color, amount, shell), 1.);
        let height = TITLE_BAR_HEIGHT + ISLANDS_TOP_GAP;
        let stripe_left = self.arrangement().side_bar == Position::Left && self.is_part_visible(Part::ActivityBar);
        let stripe_tint = tint(f32::min(strength, 0.1));
        let backdrop = div().debug_selector(|| "islands-backdrop".into()).absolute().top_0().left_0().w(px(width)).h(px(height + GLOW_DEPTH));
        let backdrop = if self.theme.settings_id == PRISM {
            // The wave fades into one continuous gradient, with the same color where it meets the stripe.
            let wave_width = (width * 0.72).min(1100.);
            let wave = gpui::img(PRISM_WAVE.clone())
                .debug_selector(|| "prism-wave".into())
                .object_fit(gpui::ObjectFit::Fill)
                .absolute().top_0().left(px((width - wave_width) / 2.)).w(px(wave_width)).h(px(height))
                .opacity(if active { 0.45 } else { 0.14 });
            backdrop
                .child(div().absolute().top_0().left_0().w_full().h(px(height)).bg(linear_gradient(90., stripe_tint, end(0.))))
                .child(wave)
        } else {
            backdrop
                .child(div().absolute().top_0().left_0().w(px(peak)).h(px(height)).bg(linear_gradient(90., tint(edge), end(strength))))
                .child(div().absolute().top_0().left(px(peak)).w(px(end_x - peak)).h(px(height)).bg(linear_gradient(90., tint(strength), end(0.))))
        };
        Some(backdrop.when(stripe_left, |backdrop| {
            backdrop.child(div().absolute().top(px(height)).left_0().w(px(ISLANDS_STRIPE_WIDTH + 1.)).h(px(GLOW_DEPTH)).bg(linear_gradient(180., stripe_tint, end(0.))))
        }))
    }

    pub(super) fn stripe_state(&self, open: bool, window: &Window, cx: &gpui::App) -> StripeState {
        match open {
            true if self.focused_part(window, cx) == Some(FocusPart::SideBar) && !self.structure_focused(window) => StripeState::Focused,
            true => StripeState::Open,
            false => StripeState::Closed,
        }
    }

    /// The color of a stripe icon in `state`.
    pub(super) fn stripe_foreground(&self, state: StripeState) -> Rgba {
        match state {
            StripeState::Focused if !self.theme.kind.is_high_contrast() => self.color("focusBorder"),
            StripeState::Closed => self.color("activityBar.inactiveForeground"),
            _ => self.color("modernActivityBarItem.activeForeground"),
        }
    }

    /// The rounded cell of a stripe button around its 18px icon, inside an `ACTIVITY_ITEM_GROUP` element.
    pub(super) fn stripe_cell(&self, state: StripeState, icon: impl IntoElement) -> Div {
        let glass = self.islecode_glass_theme();
        let cell = div().relative().size(px(CELL_SIZE)).flex_none().rounded(px(if glass { GLASS_CELL_RADIUS } else { CELL_RADIUS })).flex().items_center().justify_center();
        let cell = if self.theme.kind.is_high_contrast() {
            let outline = self.color("contrastActiveBorder");
            match state {
                StripeState::Closed => cell.border_1().border_dashed().border_color(gpui::transparent_black()).group_hover(ACTIVITY_ITEM_GROUP, move |cell| cell.border_color(outline)),
                _ => cell.border_1().border_color(outline),
            }
        } else {
            let hover = self.color("modernActivityBarItem.hoverBackground");
            match state {
                StripeState::Closed => cell.group_hover(ACTIVITY_ITEM_GROUP, move |cell| cell.bg(hover)),
                StripeState::Open | StripeState::Focused => {
                    // One highlight for an open tool window; the icon takes the accent while the focus is in it.
                    let fill = self.color("modernActivityBarItem.activeBackground");
                    if glass {
                        cell.bg(self.glass_highlight(fill)).border_1().border_color(self.color("surface.border"))
                    } else {
                        cell.bg(fill)
                    }
                }
            }
        };
        cell.child(icon)
    }

    pub(super) fn stripe_icon(&self, name: &str, state: StripeState) -> Div {
        // The design's own choice of codicons, which a product icon theme overrules.
        let name = match name {
            _ if self.product_icons.is_some() => name,
            "explorer-view-icon" => "folder",
            "source-control-view-icon" => "git-commit",
            _ => name,
        };
        // The commit lies on a line from left to right.
        let turns = if name == "git-commit" { 0.25 } else { 0. };
        self.stripe_cell(state, self.turned_icon(name, ICON_SIZE, ICON_SIZE, self.stripe_foreground(state), turns))
    }

    /// An item of the action bar `bar`; the caller adds it to the bar's container.
    pub(super) fn stripe_button(&self, bar: &'static str, button: StripeButton, cx: &mut Context<Self>) -> Stateful<Div> {
        let StripeButton { icon, title, command, keybinding, state, badge } = button;
        let side = if self.arrangement().side_bar == Position::Left { HoverPosition::Right } else { HoverPosition::Left };
        let item = self.stripe_icon(icon, state).id(command).debug_selector(move || command.to_owned()).group(ACTIVITY_ITEM_GROUP);
        self.action_bar_item(bar, command, item, cx)
            .role(gpui::Role::Button)
            .aria_label(title)
            .aria_expanded(state != StripeState::Closed)
            .cursor_pointer()
            .children(badge.map(|badge| self.activity_badge(badge, true).debug_selector(move || format!("badge-{command}"))))
            .child(self.hover_target(command, HoverContent::Action { title, command: keybinding }, HoverOptions::composite_bar(side)))
            .on_click(cx.listener(move |workbench, _, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx))))
    }

    /// The activity bar of the design: the side bar's containers at the top, the panel's tool windows at the bottom.
    pub(super) fn islands_stripe(&self, items: Vec<(&'static str, Stateful<Div>)>, window: &Window, cx: &mut Context<Self>) -> Div {
        let column = || div().flex().flex_col().items_center().gap(px(CELL_GAP));
        let focused = self.focused_part(window, cx);
        let state = |open: bool, part: Part| match open {
            true if matches!((part, focused), (Part::Panel, Some(FocusPart::Panel)) | (Part::AuxiliaryBar, Some(FocusPart::AuxiliaryBar))) => StripeState::Focused,
            true => StripeState::Open,
            false => StripeState::Closed,
        };
        let mut buttons = Vec::new();
        for (command, icon, title, container, keybinding) in PANEL_BUTTONS {
            let part = self.container_location(container);
            // Moved to the side bar it is one of the stripe's top items.
            if part == Part::SideBar {
                continue;
            }
            let state = match self.run_opens_side_bar(container) {
                true => self.stripe_state(self.run_view_shown(), window, cx),
                false => state(self.panel_view_visible(container), part),
            };
            let button = StripeButton { icon, title, command, keybinding, state, badge: self.panel_container_badge(container) };
            let foreground = self.color("activityBar.inactiveForeground");
            let dragged = DraggedComposite { id: container, label: title.into(), icon: Some(self.container_drag_icon(icon)), foreground, background: self.color("activityBar.background") };
            buttons.push(self.stripe_button(PANEL_STRIPE, button, cx).on_drag(dragged, |dragged, _, _, cx| cx.new(|_| dragged.clone())).into_any_element());
        }
        let structure = self.splits_tool_windows().then(|| {
            let button = StripeButton { icon: "symbol-structure", title: "Structure", command: STRUCTURE_COMMAND, keybinding: STRUCTURE_COMMAND, state: self.structure_state(window), badge: None };
            self.stripe_button("activity", button, cx)
        });
        let more = StripeButton { icon: "ellipsis", title: "More Tool Windows", command: MORE_COMMAND, keybinding: MORE_COMMAND, state: StripeState::Closed, badge: None };
        let more = self.stripe_button("activity", more, cx);
        let items = self.fit_stripe_items(items, buttons.len(), structure.is_some());
        let separator = structure.is_some().then(|| div().w(px(20.)).h(px(1.)).flex_none().bg(self.color("widget.border")));
        let top = column().children(items.into_iter().map(|(_, item)| item)).children(separator).children(structure).child(more);
        let stripe = div()
            .debug_selector(|| "islands-stripe".into())
            .w(px(ISLANDS_STRIPE_WIDTH))
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .justify_between()
            .pt(px(6.))
            .pb(px(3.))
            .child(self.action_bar("activity", true, top, cx));
        self.with_bar_end_drop("activity", stripe, Part::SideBar, cx)
            .on_mouse_down(MouseButton::Right, cx.listener(|workbench, event: &gpui::MouseDownEvent, window, cx| workbench.show_activity_bar_context_menu(event.position, window, cx)))
            .child(self.action_bar(PANEL_STRIPE, true, column().children(buttons), cx).on_drop(cx.listener(|workbench, dragged: &DraggedComposite, window, cx| {
                // A button dropped back among the panel's keeps its place; the side bar's tool windows move to the panel.
                cx.stop_propagation();
                if workbench.container_location(dragged.id) == Part::SideBar {
                    workbench.drop_composite(dragged.id, Part::Panel, None, window, cx);
                }
            })).on_mouse_down(MouseButton::Right, cx.listener(|workbench, event: &gpui::MouseDownEvent, window, cx| {
                cx.stop_propagation();
                workbench.show_bar_context_menu(Part::Panel, event.position, window, cx);
            })))
    }

    /// Keep the two navigators independent when either view has been moved out of the sidebar.
    pub(super) fn project_selector_available(&self) -> bool {
        self.project_navigator().is_some()
    }

    /// The tree that can take the files' place: the database's in its own project, else Xcode's.
    pub(super) fn project_navigator(&self) -> Option<&'static str> {
        use super::view_locations::EXPLORER_CONTAINER;
        let id = if self.database_project { super::database_project::VIEW } else { XCODE_VIEW };
        (self.islands_design() && self.folder.is_some()
            && self.tree_views.views.iter().any(|view| view.id == id && view.container == "explorer" && view.when.as_ref().is_none_or(|when| when.evaluate(&self.view_when_context())))
            && self.container_location(EXPLORER_CONTAINER) == Part::SideBar
            && self.stays_in(super::view_panes::FILE_VIEW, EXPLORER_CONTAINER) && self.stays_in(id, EXPLORER_CONTAINER)).then_some(id)
    }

    pub(super) fn is_project_navigator(&self, id: &str) -> bool {
        self.project_navigator() == Some(id)
    }

    pub(super) fn project_navigator_shown(&self) -> bool {
        self.project_navigator().is_some_and(|id| self.explorer_panes.view.as_ref().is_some_and(|view| view.ids().contains(&id)))
    }

    pub(super) fn prefers_project_navigator(&self) -> bool {
        self.workspace_storage.lock().unwrap().get(PROJECT_VIEW_KEY) != Some(super::view_panes::FILE_VIEW)
    }

    pub(super) fn select_project_view(&mut self, id: &'static str, cx: &mut Context<Self>) {
        if !self.project_selector_available() {
            return;
        }
        self.workspace_storage.lock().unwrap().set(PROJECT_VIEW_KEY, id.to_owned());
        if let Some(view) = &self.explorer_panes.view {
            self.layout_explorer_panes(view.height(), cx);
            self.sync_tree_views(cx);
        }
        cx.notify();
    }

    fn project_menu(&mut self) -> Vec<MenuAction> {
        let options = self.views_submenu("explorer");
        let Some(navigator) = self.project_navigator() else { return options };
        let shown = self.project_navigator_shown();
        let mut actions = Vec::new();
        for (title, view, checked) in [(if self.database_project { "Files" } else { "Project" }, super::view_panes::FILE_VIEW, !shown), (navigator_title(navigator), navigator, shown)] {
            actions.push(MenuAction::Command { id: format!("{view}.focus"), title: title.into(), enabled: true, checked, alt: None });
        }
        if !options.is_empty() {
            actions.push(MenuAction::Separator);
            actions.extend(options);
        }
        actions
    }

    /// The Explorer's title: the Project with its views' menu, then the tree's actions.
    pub(super) fn islands_project_title(&self, cx: &mut Context<Self>) -> Div {
        let foreground = self.foreground_or("icon.foreground");
        let hover = self.color("toolbar.hoverBackground");
        let navigator = self.project_navigator().filter(|_| self.project_navigator_shown());
        let database = navigator == Some(super::database_project::VIEW);
        // The way back to the main view of an Ozma project (port/extensions/databases/extension.js::offerMain).
        let home = (database && self.context_keys.get("rscode.databases.mainView") == Some(&true.into()))
            .then_some(("home", "Open Main View", "rscode.databases.openMain"));
        let actions: &[_] = if database {
            &[
                ("add", "New Query", "rscode.databases.newQuery"),
                ("refresh", "Refresh Database Objects", "rscode.databases.refreshTree"),
                ("fold", "Collapse All", "workbench.actions.treeView.rscode.databases.project.collapseAll"),
            ]
        } else if navigator.is_some() {
            &[
                ("target", "Select Opened File", "rscode.xcode.revealActiveFile"),
                ("refresh", "Refresh Xcode Project", "rscode.xcode.refreshProjectTree"),
                ("fold", "Collapse All", "workbench.actions.treeView.rscode.xcode.project.collapseAll"),
            ]
        } else {
            &[
                ("add", "New File...", "workbench.files.action.createFileFromExplorer"),
                ("target", "Select Opened File", "workbench.files.action.showActiveFileInExplorer"),
                ("unfold", "Expand All", EXPAND_ALL_COMMAND),
                ("fold", "Collapse All", "workbench.files.action.collapseExplorerFolders"),
            ]
        };
        let button = |icon: &str, title: &'static str, command: &'static str, cx: &mut Context<Self>| {
            let action = self.icon(icon, 22., 16., foreground).id(command).debug_selector(move || command.to_owned()).role(gpui::Role::Button).aria_label(title).rounded(px(6.)).cursor_pointer().hover(move |action| action.bg(hover));
            let action = action.child(self.action_hover(title, command, HoverOptions::instant())).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx))));
            self.action_bar_item(PROJECT_TITLE, command, action, cx)
        };
        let shown: Vec<_> = home.into_iter().chain(actions.iter().copied()).map(|(icon, title, command)| button(icon, title, command, cx)).collect();
        let hide = button("chrome-minimize", "Hide", super::tool_windows::HIDE_TOP_COMMAND, cx);
        let more = self.view_container_more_actions("explorer", cx);
        let more = self.action_bar_item(PROJECT_TITLE, "more", more, cx);
        // In a narrow side bar More and Hide stay, the others give way.
        let shown = div().flex().flex_1().min_w_0().overflow_hidden().justify_end().gap(px(4.)).children(shown.into_iter().map(|action| action.flex_none()));
        let bar = div().ml_auto().mr(px(4.)).min_w_0().flex().items_center().gap(px(4.)).child(shown).child(more.flex_none()).child(hide.flex_none());
        let bar = self.action_bar(PROJECT_TITLE, false, bar, cx);
        let menu = div()
            .id("islands-project-menu")
            .debug_selector(|| "islands-project-menu".into())
            .role(gpui::Role::Button)
            .aria_label("Project Views")
            .flex().min_w_0().items_center().gap(px(2.)).h(px(26.)).px(px(6.)).ml(px(2.))
            .rounded(px(7.))
            .cursor_pointer()
            .hover(move |menu| menu.bg(hover))
            .child(div().debug_selector(|| "side-bar-title-label".into()).truncate().min_w_0().text_size(px(13.)).font_weight(gpui::FontWeight::SEMIBOLD)
                .text_color(self.foreground_or("sideBarTitle.foreground")).child(navigator.map_or("Project", navigator_title)))
            .child(self.icon("chevron-down", 16., 14., foreground))
            .on_click(cx.listener(|workbench, event: &ClickEvent, window, cx| {
                let actions = workbench.project_menu();
                let context = workbench.view_container_context("explorer", window);
                let anchor = gpui::Bounds::new(event.position(), Default::default());
                workbench.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
            }));
        // Leave room for the last two tree actions, More and Hide even in a narrow window.
        let width = self.part_grid.grid.as_ref().map_or(260., |grid| grid.size(Part::SideBar));
        self.side_bar_title_frame().child(menu.flex_none().max_w(px((width - 112.).max(40.)))).child(bar)
    }

    /// The folder icon of the tree's root, in the folder pane's header.
    pub(super) fn islands_root_icon(&self, expanded: bool, foreground: Rgba) -> Option<Div> {
        let folder = self.workspace()?.folders.first().filter(|_| self.islands_design())?;
        let icon = crate::file_icons::FolderIcon { path: folder.fs_path(), is_root: true, expanded };
        Some(self.file_icons.as_ref()?.folder_icon(icon, self.theme.kind, 13., 22., foreground)?.ml(px(2.)).mr(px(4.)))
    }

    /// Without a session to look at, Run opens the Run and Debug view, not its console.
    fn run_opens_side_bar(&self, container: &str) -> bool {
        container == super::debug_console::DEBUG_PANEL_ID && self.debug.state() == crate::debug::session::State::Inactive && self.container_location(super::debug_view::DEBUG_CONTAINER) == Part::SideBar
    }

    fn run_view_shown(&self) -> bool {
        self.side_bar_container() == Some(super::debug_view::DEBUG_CONTAINER) && self.top_tool_window_shown()
    }

    /// The stripe's top items that fit over its `bottom` buttons, the open one always; More lists the others.
    fn fit_stripe_items(&self, mut items: Vec<(&'static str, Stateful<Div>)>, bottom: usize, structure: bool) -> Vec<(&'static str, Stateful<Div>)> {
        let height = self.part_grid.grid.as_ref().map_or(f32::INFINITY, |grid| grid.dimensions()[1]);
        let fixed = 9. + (bottom + 1) as f32 * (CELL_SIZE + CELL_GAP) + if structure { CELL_SIZE + 2. * CELL_GAP + 1. } else { 0. };
        let room = (((height - fixed) / (CELL_SIZE + CELL_GAP)).max(1.) as usize).min(items.len());
        let active = if self.side_bar_view == super::search_view::SideBarView::Extensions { Some(super::extensions_view::VIEWLET_ID) } else { self.side_bar_container() };
        if let Some(open) = items.iter().position(|(id, _)| Some(*id) == active).filter(|open| *open >= room) {
            items.swap(room - 1, open);
        }
        let hidden = items.split_off(room);
        *self.tool_windows.overflow.borrow_mut() = hidden.into_iter().map(|(id, _)| id).collect();
        items
    }

    /// The containers the stripe does not show, hidden by the user or without room, then the stripe's own menu.
    fn show_more_tool_windows(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut hidden = self.unpinned_containers(Part::SideBar);
        hidden.extend(self.tool_windows.overflow.borrow().iter().map(|id| (*id).to_owned()));
        let mut actions = Vec::new();
        for (id, title) in self.activity_bar_containers().into_iter().filter(|(id, _)| hidden.iter().any(|hidden| hidden == id)) {
            let command = format!("{MORE_COMMAND}.{id}");
            self.commands.register(command.clone(), move |workbench, _, window, cx| {
                match workbench.commands.get(id).is_some() {
                    true => workbench.open_bar_composite(id, Part::SideBar, window, cx),
                    false => workbench.show_view_container(id, cx),
                }
                Outcome::done()
            });
            actions.push(MenuAction::Command { id: command, title: title.into(), enabled: true, checked: false, alt: None });
        }
        if !actions.is_empty() {
            actions.push(MenuAction::Separator);
        }
        let context = self.key_context(window);
        let (bar, keybindings) = self.bar_menu_actions(Part::SideBar, &context);
        actions.extend(bar);
        let button = self.drawn_action_bar_item_bounds("activity", MORE_COMMAND, cx);
        let anchor = gpui::Bounds::new(button.top_right(), Default::default());
        self.show_context_menu_with_keybindings(actions, &keybindings, &context, anchor, Vec::new(), window, cx);
    }

    /// The run widget's place in the title bar, before the search icon.
    pub(super) fn islands_title_bar_widget(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.xcode_title_enabled() {
            return Some(self.xcode_toolbar(window, cx).into_any_element());
        }
        self.run_widget(cx).map(IntoElement::into_any_element)
    }

    fn project_chip(&self, index: usize, foreground: Rgba, cx: &mut Context<Self>) -> Stateful<Div> {
        let entry = &self.project_tabs.entries()[index];
        let active = entry.id == cx.entity_id();
        let id = if active { gpui::SharedString::from("islands-project") } else { format!("islands-project-tab-{index}").into() };
        let chip = self.title_widget(id.clone(), entry.label.clone(), cx)
            .role(gpui::Role::Tab)
            .aria_selected(active)
            .aria_description(entry.path.clone())
            .flex_none()
            .max_w_full()
            .pl(px(6.))
            .pr(px(if active { 4. } else { 8. }))
            .child(self.project_badge(&entry.label, Some(Path::new(&entry.path)), 20., cx).when(active, |badge| badge.debug_selector(|| "islands-project-badge".into())))
            .child(div().ml(px(6.)).min_w_0().max_w(px(118.)).truncate().child(entry.label.clone()))
            .child(self.hover_target(id, HoverContent::Text(entry.path.clone()), HoverOptions::instant()));
        if !active {
            return chip.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                drop(workbench.execute_command("workbench.action.switchProjectTab", vec![json!(index)], window, cx));
            }));
        }
        let close = self.title_widget("islands-project-close", "Close Project Tab", cx)
            .ml(px(4.))
            .size(px(20.))
            .flex_none()
            .child(self.icon("close", 20., 14., foreground))
            .child(self.action_hover("Close Project Tab", "workbench.action.closeWindow", HoverOptions::instant()))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                drop(workbench.execute_command("workbench.action.closeWindow", Vec::new(), window, cx));
            }));
        chip.bg(self.color("tab.activeBackground"))
            .child(close)
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.toggle_projects("islands-project", super::project_picker::SHOW, window, cx)))
    }

    fn toggle_projects(&mut self, button: &str, command: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !self.close_popover_of("islands-title", button, window, cx) {
            drop(self.execute_command(command, Vec::new(), window, cx));
        }
    }

    pub(super) fn islands_title_left(&self, foreground: Rgba, cx: &mut Context<Self>) -> Div {
        let chevron = || self.icon("chevron-down", 16., 14., foreground);
        let entries = self.project_tabs.entries();
        let projects = if entries.len() > 1 {
            div().id("islands-project-tabs")
                .role(gpui::Role::TabList)
                .aria_label("Projects")
                .flex_initial()
                .min_w_0()
                .flex()
                .gap(px(4.))
                .overflow_x_scroll()
                .track_scroll(&self.project_tabs.scroll)
                .children((0..entries.len()).map(|index| self.project_chip(index, foreground, cx)))
        } else {
            let name = self.workspace().map(|workspace| workspace.label()).filter(|name| !name.is_empty());
            let location = self.workspace_location();
            // Keep the badge, gap, chevron and padding when a long branch squeezes the project name.
            self.title_widget("islands-project", "Projects", cx).min_w(px(PROJECT_MIN)).pl(px(6.)).pr(px(4.))
                .map(|widget| match name {
                    Some(name) => widget.child(self.project_badge(&name, location.as_deref(), 20., cx).debug_selector(|| "islands-project-badge".into())).child(div().ml(px(6.)).min_w_0().max_w(px(240.)).truncate().child(name)),
                    None => widget.child(div().min_w_0().truncate().child(crate::product::name_long().to_string())),
                })
                .child(chevron())
                .child(self.action_hover("Projects", super::project_picker::SHOW, HoverOptions::instant()))
                .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.toggle_projects("islands-project", super::project_picker::SHOW, window, cx)))
        };
        let add = self.title_widget("islands-project-add", "Open Project in New Tab", cx)
            .flex_none()
            .child(self.icon("add", CELL_SIZE, ICON_SIZE, foreground))
            .child(self.action_hover("Open Project in New Tab", super::project_picker::ADD, HoverOptions::instant()))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.toggle_projects("islands-project-add", super::project_picker::ADD, window, cx)));
        let checkout = self.active_scm_provider().and_then(|provider| provider.status_bar_commands.first()).filter(|command| command["title"].as_str().is_some_and(|title| !branch_name(title).is_empty()));
        let branch = checkout.map(|command| {
            let title = branch_name(command["title"].as_str().unwrap_or_default()).to_owned();
            let tooltip = command["tooltip"].as_str().unwrap_or(&title).to_owned();
            let (id, arguments) = (command["id"].as_str().unwrap_or_default().to_owned(), command["arguments"].as_array().cloned().unwrap_or_default());
            // The group is sized to its content. A percentage of it can truncate even a short branch on a wide screen.
            self.title_widget("islands-branch", "Branch", cx)
                .min_w_0()
                .overflow_hidden()
                .aria_description(title.clone())
                .px(px(6.))
                .child(self.icon("git-branch", 16., 16., foreground))
                .child(div().debug_selector(|| "islands-branch-label".into()).ml(px(6.)).min_w_0().truncate().child(title))
                .child(chevron())
                .child(self.hover_target("islands-branch", HoverContent::Text(tooltip), HoverOptions::instant()))
                // Git empties the command while an operation runs.
                .when(!id.is_empty(), |widget| {
                    widget.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                        if workbench.close_popover_of("islands-title", "islands-branch", window, cx) {
                            return;
                        }
                        let popover = Popover { look: Look::Branches, anchor: Some(("islands-title", "islands-branch")) };
                        workbench.run_in_popover(popover, &id, arguments.clone(), window, cx);
                    }))
                })
        });
        let group = div().h_full().min_w_0().overflow_hidden().flex().items_center().gap(px(TITLE_GAP)).text_size(px(13.)).text_color(foreground);
        self.action_bar("islands-title", false, group.child(projects).child(add).children(branch), cx)
    }

    /// Keep the glint within the straight part of the rim. GPUI clips children to a rectangle.
    fn prism_glint(&self) -> Div {
        let peak = self.color("foreground");
        let edge = Rgba { a: 0., ..self.color("focusBorder") };
        let half = |from, to| div().flex_1().h_full().bg(linear_gradient(90., linear_color_stop(from, 0.), linear_color_stop(to, 1.)));
        let glint = div().debug_selector(|| "prism-glint".into()).absolute().top_0().w(relative(0.5)).h_full().flex().child(half(edge, peak)).child(half(peak, edge));
        let rim = div().absolute().left(px(GLASS_CELL_RADIUS)).right(px(GLASS_CELL_RADIUS)).top_0().h(px(1.));
        if self.is_motion_reduced() {
            return rim.child(glint.left(relative(0.5)));
        }
        let sweep = Animation::new(std::time::Duration::from_millis(520)).with_easing(gpui::ease_in_out);
        rim.child(glint.with_animation("prism-reflection", sweep, |glint, t| glint.left(relative(0.5 * t))))
    }

    /// A 30px button of the title bar's left, which keeps the press from dragging the window.
    fn title_widget(&self, id: impl Into<gpui::SharedString>, label: impl Into<gpui::SharedString>, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = id.into();
        let chip = self.islecode_glass_theme() && matches!(id.as_ref(), "islands-project" | "islands-branch") && self.islands_design();
        let glint = chip && id.as_ref() == "islands-project" && self.theme.settings_id == PRISM && self.frosted_glass_enabled();
        let hover = self.color(if chip { "modernEditorTab.activeHoverBackground" } else { "toolbar.hoverBackground" });
        self.action_bar_item("islands-title", &id, div().id(id.clone()), cx)
            .debug_selector(move || id.to_string())
            .role(gpui::Role::Button)
            .aria_label(label)
            .h(px(CELL_SIZE))
            .flex()
            .items_center()
            .whitespace_nowrap()
            .rounded(px(CELL_RADIUS))
            .when(chip, |widget| {
                // An inset rim leaves the entire width of the chip to its label.
                let rim = gpui::BoxShadow::new(px(0.), px(0.), self.color("surface.border").into()).spread_radius(px(1.)).inset();
                widget.rounded(px(GLASS_CELL_RADIUS)).bg(self.glass_highlight(self.color("tab.activeBackground"))).shadow(vec![rim])
            })
            .when(glint, |widget| widget.relative().child(self.prism_glint()))
            .cursor_pointer()
            .occlude()
            .hover(move |widget| widget.bg(hover))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    }

    /// A button at the title bar's right: an 18px icon in a 30px cell.
    pub(super) fn title_icon_button(&self, id: &'static str, icon: &str, foreground: Rgba) -> Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        self.icon(icon, CELL_SIZE, ICON_SIZE, foreground).id(id).debug_selector(move || id.to_owned()).rounded(px(CELL_RADIUS)).cursor_pointer().hover(move |button| button.bg(hover))
    }

    /// In place of the command center: the search of everything.
    pub(super) fn title_search_button(&self, foreground: Rgba, cx: &mut Context<Self>) -> Stateful<Div> {
        self.title_icon_button("islands-search", "search", foreground)
            .role(gpui::Role::Button)
            .aria_label("Search")
            .child(self.hover_target("islands-search", HoverContent::Text(self.command_center_tooltip()), HoverOptions::instant()))
            .on_mouse_down(MouseButton::Right, cx.listener(super::show_command_center_context_menu))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command("workbench.action.quickOpenWithModes", Vec::new(), window, cx))))
    }

    /// The status bar's left: the project and the active file's path, each part revealed in the Explorer by a click.
    pub(super) fn islands_path(&self, foreground: Rgba, window: &Window, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let label = self.workspace().map(|workspace| workspace.label()).filter(|label| !label.is_empty());
        let editor = self.active_text_editor_control().or(self.editors.active()).filter(|editor| self.editor_has_breadcrumbs(editor));
        let file = editor.map(|editor| {
            let (scheme, path) = self.breadcrumbs_resource(editor, None);
            let (segments, relative, has_root) = self.breadcrumb_file_segments(&scheme, &path);
            (editor, scheme, path, segments, relative && !has_root)
        });
        let in_folder = file.as_ref().is_none_or(|(.., in_folder)| *in_folder);
        let root = label.filter(|_| in_folder);
        if root.is_none() && file.is_none() {
            return None;
        }
        let hover = self.color("statusBarItem.hoverForeground");
        let chevron = || self.icon("chevron-right", 16., 12., foreground);
        let mut items = Vec::new();
        if let Some(label) = root {
            let mark = div().size(px(8.)).flex_none().mr(px(4.)).rounded(px(2.)).border_1().border_color(self.color("textLink.foreground"));
            items.push(div().flex_none().flex().items_center().child(mark).child(label).into_any_element());
        }
        if let Some((editor, scheme, path, segments, _)) = file {
            let last = segments.len().saturating_sub(1);
            for (index, segment) in segments.into_iter().enumerate() {
                if !items.is_empty() {
                    items.push(chevron().into_any_element());
                }
                let target = path.ancestors().nth(last - index).unwrap_or(&path).to_path_buf();
                let scheme = scheme.clone();
                let icon = (index == last).then(|| self.document_icon(editor, 22., foreground)).flatten();
                let item = div()
                    .id(("islands-path", index))
                    .debug_selector(move || format!("islands-path-{index}"))
                    .flex_none()
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .hover(move |item| item.text_color(hover))
                    .children(icon.map(|icon| icon.mr(px(4.))))
                    .child(segment)
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command("revealInExplorer", vec![json!({ "scheme": scheme, "path": target })], window, cx))));
                items.push(item.into_any_element());
            }
        }
        // The end of a path too long for its half of the bar is the part to read.
        let room = window.viewport_size().width * 0.5;
        Some(div().id("islands-path").debug_selector(|| "islands-path".into()).h_full().max_w(room).overflow_hidden().mx(px(3.)).px(px(5.)).flex().items_center().justify_end().whitespace_nowrap().children(items))
    }

    /// The editor's entries in the design's order after the `prominent` ones, the caret as `line:column`.
    pub(super) fn islands_editor_items(&self, mut items: Vec<EditorStatusItem>, prominent: usize) -> Vec<EditorStatusItem> {
        items[prominent..].sort_by_key(|(.., id)| editor_entry_rank(id));
        let caret = self.active_text_editor_control().and_then(|editor| match editor.selections.as_slice() {
            [selection] if selection.is_empty() => {
                let document = editor.document();
                let column = crate::editor::logical_visible_column(&document.lines[selection.head.line], selection.head.column, document.indentation.tab_size);
                Some(format!("{}:{}", selection.head.line + 1, column + 1))
            }
            _ => None,
        });
        if let Some((entry, caret)) = items.iter_mut().find(|(.., id)| *id == "status.editor.selection").zip(caret) {
            entry.0 = caret;
        }
        items
    }

    /// Whether a status entry of the left side has its place elsewhere in the design: the branch in the title bar.
    pub(super) fn islands_moves_entry(entry: &str) -> bool {
        entry == "status.scm.0"
    }
}

/// The order of the editor's status entries in the design: caret, line ending, encoding, indentation.
pub(super) fn editor_entry_rank(id: &str) -> u8 {
    match id {
        "status.editor.selection" => 1,
        "status.editor.eol" => 2,
        "status.editor.encoding" => 3,
        "status.editor.indentation" | "notebook.status.indentation" => 4,
        "status.editor.mode" => 5,
        _ => 6,
    }
}

#[cfg(test)]
pub(super) mod tests;
