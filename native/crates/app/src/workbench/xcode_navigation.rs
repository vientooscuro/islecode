//! Xcode navigator in the Islands side bar. Pages use the existing view containers so
//! focus, contributed view commands and moves to another part follow the workbench.
pub(super) mod icons;
pub(super) mod picker;
mod toolbar;

use gpui::{ClickEvent, Context, Div, Role, Window, div, prelude::*, px};
use serde_json::Value;

use super::Workbench;
use super::debug_view::{BREAKPOINTS_VIEW, DEBUG_CONTAINER};
use super::hover::{HoverContent, HoverOptions};
use super::layout::Part;
use super::view_locations::{EXPLORER_CONTAINER, SEARCH_CONTAINER, TESTING_CONTAINER};
use crate::commands::Outcome;
use crate::theme::color_mix;

const ISSUES: &str = "workbench.view.extension.xcode-issues";
const REPORTS: &str = "workbench.view.extension.xcode-reports";
pub(super) const ISSUE_VIEW: &str = "rscode.xcode.issues";
pub(super) const REPORT_VIEW: &str = "rscode.xcode.reports";
const NAV_BAR: &str = "xcode-navigator";
const HEIGHT: f32 = 39.;

#[derive(Default)]
pub(super) struct Navigation {
    pub(super) breakpoints: bool,
    icons: icons::AppIcons,
    pending: Option<&'static str>,
    request: u64,
}

/// The title bar button an Xcode picker hangs from.
pub(super) fn picker_button(
    input: &crate::quick_input::QuickInput,
) -> Option<(&'static str, &'static str)> {
    Some((toolbar::BAR, input.xcode_picker?.button()?))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Page {
    Project,
    Search,
    Issues,
    Tests,
    Debug,
    Breakpoints,
    Reports,
}

const TABS: [(Page, &str, &str); 7] = [
    (Page::Project, "project", "Project"),
    (Page::Search, "search", "Find in Files"),
    (Page::Issues, "issues", "Issues"),
    (Page::Tests, "tests", "Tests"),
    (Page::Debug, "debug", "Run and Debug"),
    (Page::Breakpoints, "breakpoints", "Breakpoints"),
    (Page::Reports, "reports", "Build Reports"),
];

impl Workbench {
    pub(super) fn xcode_active(&self) -> bool {
        self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true))
            && self.islands_design()
    }

    fn xcode_page(&self) -> Option<Page> {
        if !self.xcode_active() {
            return None;
        }
        Some(match self.side_bar_container()? {
            EXPLORER_CONTAINER => Page::Project,
            SEARCH_CONTAINER => Page::Search,
            ISSUES => Page::Issues,
            TESTING_CONTAINER => Page::Tests,
            DEBUG_CONTAINER if self.xcode_navigation.breakpoints => Page::Breakpoints,
            DEBUG_CONTAINER => Page::Debug,
            REPORTS => Page::Reports,
            _ => return None,
        })
    }

    pub(super) fn xcode_tabs_height(&self) -> f32 {
        if self.xcode_page().is_some() {
            HEIGHT
        } else {
            0.
        }
    }

    pub(super) fn xcode_breakpoints_page(&self) -> bool {
        self.xcode_navigation.breakpoints && self.xcode_page() == Some(Page::Breakpoints)
    }

    pub(super) fn xcode_owns_activity_item(&self, id: &str) -> bool {
        matches!(id, ISSUES | REPORTS)
            && self.xcode_active()
            && self.container_location(EXPLORER_CONTAINER) == Part::SideBar
    }

    pub(super) fn register_xcode_navigation(&mut self) {
        self.register_xcode_picker();
        self.register_xcode_app_icon();
        self.commands
            .register("rscode.xcode.focusBreakpoints", |wb, _, window, cx| {
                if wb.xcode_active() {
                    wb.open_xcode_page(Page::Breakpoints, window, cx);
                }
                Outcome::done()
            });
    }

    fn open_xcode_page(&mut self, page: Page, window: &mut Window, cx: &mut Context<Self>) {
        match page {
            Page::Issues => self.open_tree_view(ISSUE_VIEW, true, window, cx),
            Page::Reports => self.open_tree_view(REPORT_VIEW, true, window, cx),
            Page::Tests => self.open_testing_view(true, window, cx),
            Page::Breakpoints => {
                if !self.open_moved_view(BREAKPOINTS_VIEW, cx) {
                    self.show_debug_view(cx);
                    if self.container_location(DEBUG_CONTAINER) == Part::SideBar {
                        self.xcode_navigation.breakpoints = true;
                    } else {
                        self.expand_pane(
                            super::view_panes::PaneContainer::Debug,
                            BREAKPOINTS_VIEW,
                            cx,
                        );
                    }
                }
                window.focus(&self.debug_view.list_focus[BREAKPOINTS_VIEW], cx);
                cx.notify();
            }
            Page::Project | Page::Search | Page::Debug => {
                let id = match page {
                    Page::Project => EXPLORER_CONTAINER,
                    Page::Search => SEARCH_CONTAINER,
                    _ => DEBUG_CONTAINER,
                };
                drop(self.execute_command(id, Vec::new(), window, cx));
            }
        }
    }

    fn xcode_issue_counts(&self) -> (u64, u64) {
        let Some(value) = self.context_keys.get("rscode.xcode.issueCounts") else {
            return (0, 0);
        };
        (
            value["errors"].as_u64().unwrap_or_default(),
            value["warnings"].as_u64().unwrap_or_default(),
        )
    }

    pub(super) fn xcode_tabs(&self, cx: &mut Context<Self>) -> Option<Div> {
        let current = self.xcode_page()?;
        let accent = self.foreground_or("textLink.foreground");
        let foreground = self.foreground_or("icon.foreground");
        let selected = color_mix(accent, 0.19, self.color("sideBar.background"));
        let hover = self.color("toolbar.hoverBackground");
        let (errors, warnings) = self.xcode_issue_counts();
        let icons = TABS.into_iter().filter_map(|(page, key, title)| {
            if page == Page::Tests && !self.testing_container_shown() {
                return None;
            }
            let active = current == page;
            let id = format!("xcode-tab-{key}");
            let selector = id.clone();
            let color = if active { accent } else { foreground };
            let mut tab = div()
                .id(id.clone())
                .debug_selector(move || selector)
                .role(Role::Tab)
                .aria_label(title)
                .aria_selected(active)
                .relative()
                .flex_1()
                .min_w_0()
                .max_w(px(44.))
                .h(px(26.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(8.))
                .cursor_pointer()
                .when(active, |tab| {
                    tab.bg(selected)
                        .when_some(self.theme.color("contrastActiveBorder"), |tab, border| {
                            tab.border_1().border_color(border)
                        })
                })
                .when(!active, |tab| tab.hover(move |tab| tab.bg(hover)))
                .child(icons::symbol(key, 17., color))
                .child(self.hover_target(
                    id,
                    HoverContent::Text(title.into()),
                    HoverOptions::action_item(),
                ))
                .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    wb.open_xcode_page(page, window, cx)
                }));
            if page == Page::Issues && (errors != 0 || warnings != 0) {
                let dot = self.xcode_issue_color(errors != 0);
                tab = tab.child(
                    div()
                        .absolute()
                        .top(px(3.))
                        .right(px(3.))
                        .size(px(6.))
                        .rounded_full()
                        .bg(dot),
                );
            }
            Some(self.action_bar_item(NAV_BAR, key, tab, cx))
        });
        let strip = div()
            .mx(px(7.))
            .h(px(30.))
            .px(px(2.))
            .gap(px(1.))
            .flex()
            .items_center()
            .justify_center()
            .bg(color_mix(
                foreground,
                0.055,
                self.color("sideBar.background"),
            ))
            .rounded(px(10.))
            .children(icons);
        let bar = self
            .action_bar(NAV_BAR, false, strip, cx)
            .id(NAV_BAR)
            .role(Role::TabList)
            .aria_label("Xcode Navigator");
        Some(div().flex_none().h(px(HEIGHT)).pt(px(7.)).child(bar))
    }

    pub(super) fn xcode_breakpoints_view(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let pane = self.debug_view_pane(BREAKPOINTS_VIEW, window, cx);
        let actions = self.action_bar(
            BREAKPOINTS_VIEW,
            false,
            div()
                .flex()
                .items_center()
                .mr(px(4.))
                .children(pane.actions),
            cx,
        );
        let title = self
            .side_bar_title_frame()
            .child(
                div()
                    .flex()
                    .items_center()
                    .pl(px(7.))
                    .min_w_0()
                    .text_size(px(13.))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(self.foreground_or("sideBarTitle.foreground"))
                    .child(pane.title)
                    .children(self.breakpoints_hint()),
            )
            .child(actions);
        self.side_bar_frame()
            .debug_selector(|| "xcode-breakpoints-page".into())
            .text_color(self.foreground_or("sideBar.foreground"))
            .child(title)
            .child(pane.body)
    }
}
