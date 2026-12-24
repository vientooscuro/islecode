//! IsleCode's Xcode presentation of testingExplorerView.ts. Discovery, result history,
//! profiles, exclusions and the controller's opaque IDs still belong to Test Explorer.

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;

use gpui::{
    ClickEvent, Context, Div, FontWeight, MouseButton, MouseDownEvent, Rgba, Role, SharedString,
    Stateful, Window, canvas, div, point, prelude::*, px,
};
use serde_json::{Value, json};

use super::{TESTING_VIEW, TestingView, Workbench, state_icon};
use crate::commands::Outcome;
use crate::testing::{
    GROUP_COVERAGE, GROUP_DEBUG, GROUP_RUN, ResultState, TestItem, default_profile, parent_id,
    root_id,
};
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::islands::TREE_ROW_HEIGHT;
use crate::workbench::testing_service::CAPABILITY_REFRESH;
use crate::workbench::view_locations::TESTING_CONTAINER;
use crate::workbench::view_panes::ViewPane;

mod actions;
#[cfg(test)]
mod tests;

const CONTROLLER: &str = "rscode.xcode.tests";
const RUN: &str = "_testing.xcode.run";
const DEBUG: &str = "_testing.xcode.debug";
const RETRY: &str = "_testing.xcode.retry";
const REFRESH: &str = "_testing.xcode.refresh";
const CANCEL: &str = "_testing.xcode.cancel";
const CANCEL_REFRESH: &str = "_testing.xcode.cancelRefresh";
const SWITCH: &str = "_testing.xcode.switch";
/// The extension looks for tests in the background until Testing shows.
const VISIBLE: &str = "_isle.xcode.testsVisible";

#[derive(Default)]
pub(super) struct Navigator {
    standard: bool,
    refresh: Option<u64>,
    collapse_all: bool,
    projection: RefCell<Option<Rc<Projection>>>,
}

impl TestingView {
    fn xcode_test_open(&self, id: &str, kind: Kind) -> bool {
        !self.collapsed.contains(id)
            && (self.expanded.contains(id) || (!self.navigator.collapse_all && kind != Kind::Test))
    }

    pub(in crate::workbench) fn invalidate_test_navigator(&self) {
        self.navigator.projection.borrow_mut().take();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Project,
    Target,
    Suite,
    Test,
    Argument,
}

impl Kind {
    fn of(item: &TestItem, depth: usize, has_children: bool) -> Self {
        match depth {
            0 => return Self::Project,
            1 => return Self::Target,
            _ => {}
        }
        // extHostTesting.ts namespaces TestTag IDs. Swift Testing functions accept
        // children, so a test cannot be identified by the absence of children.
        for tag in item.item["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            match tag.rsplit('\0').next() {
                Some("suite") => return Self::Suite,
                Some("test") => return Self::Test,
                Some("argument") => return Self::Argument,
                _ => {}
            }
        }
        if has_children {
            Self::Suite
        } else {
            Self::Test
        }
    }
}

#[derive(Default, Clone, Copy)]
struct Summary {
    count: usize,
    state: ResultState,
}

struct Row {
    id: String,
    depth: usize,
    parent: Option<usize>,
    kind: Kind,
    expanded: Option<bool>,
    summary: Summary,
}

#[derive(Default)]
struct Projection {
    rows: Vec<Row>,
    failed: Vec<String>,
    visible: Option<HashSet<String>>,
    documents: Vec<String>,
}

impl Projection {
    fn append(
        &mut self,
        wb: &Workbench,
        id: &str,
        depth: usize,
        parent: Option<usize>,
        shown: bool,
    ) -> Summary {
        let collection = &wb.testing.collection;
        let Some(item) = collection.items.get(id) else {
            return Summary::default();
        };
        if self
            .visible
            .as_ref()
            .is_some_and(|visible| !visible.contains(id))
        {
            return Summary::default();
        }
        let children = collection.children_of(id);
        let kind = Kind::of(item, depth, !children.is_empty());
        let view = &wb.testing_view;
        let open = view.xcode_test_open(id, kind);
        let index = shown.then(|| {
            let index = self.rows.len();
            self.rows.push(Row {
                id: id.to_owned(),
                depth,
                parent,
                kind,
                expanded: None,
                summary: Summary::default(),
            });
            index
        });
        let mut summary = Summary::default();
        let mut expandable = false;
        for child in children {
            let nested = self.append(wb, child, depth + 1, index, shown && open);
            expandable |= self
                .visible
                .as_ref()
                .is_none_or(|visible| visible.contains(child));
            summary.count += nested.count;
            summary.state = summary.state.max(nested.state);
        }
        if matches!(kind, Kind::Test | Kind::Argument) {
            // A partial rerun replaces the function's state but need not report every
            // argument again. Never aggregate a stale argument from an earlier run.
            summary.state = if wb.testing.is_retired(id) {
                ResultState::Unset
            } else {
                wb.testing.state_of(id).unwrap_or_default()
            };
            if summary.state == ResultState::Unset
                && item.item["description"] == "Skipped by the test plan"
            {
                summary.state = ResultState::Skipped;
            }
            if kind == Kind::Test {
                summary.count = 1;
                if matches!(summary.state, ResultState::Failed | ResultState::Errored) {
                    self.failed.push(id.to_owned());
                }
            }
        }
        if let Some(index) = index {
            self.rows[index].summary = summary;
            self.rows[index].expanded = expandable.then_some(open);
        }
        summary
    }
}

impl Workbench {
    /// Tells the Xcode extension when Testing shows or hides, once its controller is there to hear it.
    pub(in crate::workbench) fn sync_xcode_tests_visible(&mut self) {
        let visible = self.testing.controllers.contains_key(CONTROLLER)
            && self.is_view_container_visible(TESTING_CONTAINER);
        if std::mem::replace(&mut self.testing_view.told_visible, visible) != visible {
            drop(self.host.call(
                "ExtHostCommands",
                "$executeContributedCommand",
                vec![json!(VISIBLE), json!(visible)],
            ));
        }
    }

    pub(super) fn has_xcode_tests(&self) -> bool {
        self.islands_design()
            && self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true))
            && self.testing.controllers.contains_key(CONTROLLER)
    }

    pub(in crate::workbench) fn xcode_test_navigator(&self) -> bool {
        !self.testing_view.navigator.standard && self.has_xcode_tests()
    }

    pub(in crate::workbench) fn in_xcode_test_navigator(&self, id: &str) -> bool {
        root_id(id) == CONTROLLER && self.xcode_test_navigator()
    }

    fn xcode_projection(&self) -> Rc<Projection> {
        let filter = &self.testing_view.filter.state;
        let documents =
            if filter.is_filtering_for("@doc") || filter.is_filtering_for("@openedFiles") {
                self.testing_filter_documents()
            } else {
                Vec::new()
            };
        let mut cached = self.testing_view.navigator.projection.borrow_mut();
        if let Some(tree) = cached.as_ref().filter(|tree| tree.documents == documents) {
            return tree.clone();
        }
        let mut tree = Projection {
            visible: self.testing_filtered_tests().map(|(ids, _)| ids),
            documents,
            ..Default::default()
        };
        tree.append(self, CONTROLLER, 0, None, true);
        let tree = Rc::new(tree);
        *cached = Some(tree.clone());
        tree
    }

    fn xcode_test_label<'a>(&'a self, item: &'a TestItem) -> &'a str {
        if item.id == CONTROLLER {
            self.context_keys
                .get("rscode.xcode.testProject")
                .and_then(Value::as_str)
                .filter(|label| !label.is_empty())
                .unwrap_or_else(|| item.label())
        } else {
            item.label()
        }
    }

    pub(super) fn test_navigator_pane(&self, window: &Window, cx: &mut Context<Self>) -> ViewPane {
        let tree = self.xcode_projection();
        let actions = self.xcode_test_actions(&tree, cx);
        let view = &self.testing_view;
        let mut body = div()
            .id("testing-tree")
            .debug_selector(|| "testing-tree".into())
            .track_focus(&view.tree_focus)
            .role(Role::Tree)
            .aria_label("Test Navigator")
            .flex()
            .flex_col();
        if view.reveal_pending.get() {
            let selected = tree
                .rows
                .iter()
                .position(|row| Some(&row.id) == view.selected.as_ref());
            self.reveal_selected_test_row(selected, tree.rows.len(), TREE_ROW_HEIGHT, window);
        }
        // listView.ts render range. Only visible rows allocate elements, listeners and paths.
        let range = self.list_view_range("testing-tree", window);
        let count = tree.rows.len();
        let start = ((range.start / TREE_ROW_HEIGHT).floor() as usize).min(count);
        let end = ((range.end / TREE_ROW_HEIGHT).ceil() as usize)
            .min(count)
            .max(start);
        let spacer = |rows: usize| div().h(px(rows as f32 * TREE_ROW_HEIGHT)).flex_none();
        body = body.child(spacer(start));
        for index in start..end {
            body = body.child(self.xcode_test_row(&tree.rows[index], index, window, cx));
        }
        body = body.child(spacer(count - end));
        if tree.rows.first().is_none_or(|row| row.summary.count == 0) {
            let hint = div()
                .px(px(12.))
                .py(px(6.))
                .text_color(self.foreground_or("descriptionForeground"));
            body = if count == 0 && tree.visible.is_some() {
                body.child(hint.child("No Matching Tests"))
            } else if self.xcode_refresh_id().is_some() || count == 0 {
                body.child(hint.child("Discovering Tests…"))
            } else if self.testing.controllers[CONTROLLER].capabilities & CAPABILITY_REFRESH != 0 {
                body.child(
                    hint.id("xcode-test-discover")
                        .debug_selector(|| "xcode-test-discover".into())
                        .role(Role::Button)
                        .aria_label("Refresh to Discover Tests")
                        .cursor_pointer()
                        .text_color(self.foreground_or("textLink.foreground"))
                        .child("Refresh to Discover Tests")
                        .on_click(cx.listener(|wb, _: &ClickEvent, window, cx| {
                            wb.execute_command(REFRESH, Vec::new(), window, cx);
                        })),
                )
            } else {
                body.child(hint.child("No Tests Found"))
            };
        }
        let mut others = Vec::new();
        for root in &self.testing.collection.roots {
            if root != CONTROLLER {
                self.test_rows(root, 0, tree.visible.as_ref(), &mut others, window, cx);
            }
        }
        let body = body.children(others.into_iter().map(|(_, row)| row));
        let body = div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                self.scrollable("testing-tree", Some(&view.scroll), body, cx)
                    .flex_1(),
            )
            .child(self.testing_filter_box(window, cx))
            .into_any_element();
        ViewPane {
            id: TESTING_VIEW,
            title: "Test Navigator".into(),
            description: None,
            actions: Some(actions.into_any_element()),
            draws_more: false,
            show_actions: true,
            body,
        }
    }
}

impl Workbench {
    fn xcode_test_row(
        &self,
        row: &Row,
        index: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let item = &self.testing.collection.items[&row.id];
        let label = self.xcode_test_label(item);
        let selected = self.testing_view.selected.as_ref() == Some(&row.id);
        let focused = self.testing_view.tree_focus.is_focused(window);
        let group = matches!(row.kind, Kind::Project | Kind::Target);
        let count = row.summary.count;
        let detail = if group {
            Some(format!(
                "{count} {}",
                if count == 1 { "Test" } else { "Tests" }
            ))
        } else {
            item.item["description"].as_str().map(str::to_owned)
        };
        let mut title = label.to_owned();
        if let Some(detail) = &detail {
            title.push_str(&format!(" · {detail}"));
        }
        let state = row.summary.state;
        if state != ResultState::Unset {
            title.push_str(&format!(" · {state:?}"));
        }
        let mut line = div()
            .id(SharedString::from(format!("test:{}", row.id)))
            .debug_selector(move || format!("xcode-test-row-{index}").into())
            .group("xcode-test-row")
            .role(Role::TreeItem)
            .aria_label(title.clone())
            .aria_level(row.depth + 1)
            .aria_selected(selected)
            .when_some(row.expanded, |line, expanded| line.aria_expanded(expanded))
            .when(selected, |line| line.aria_active_descendant())
            .flex()
            .items_center()
            .flex_none()
            .overflow_hidden()
            .mx(px(self.pane_row_inset()))
            .h(px(TREE_ROW_HEIGHT))
            .pl(px(2. + 12. * row.depth as f32))
            .pr(px(3.))
            .rounded(px(4.))
            .cursor_pointer()
            .child(match row.expanded {
                Some(open) => self.icon(
                    if open {
                        "chevron-down"
                    } else {
                        "chevron-right"
                    },
                    16.,
                    14.,
                    self.foreground_or("icon.foreground"),
                ),
                None => div().w(px(16.)).flex_none(),
            })
            .child(self.xcode_test_badge(row.kind))
            .child(
                div()
                    .relative()
                    .ml(px(4.))
                    .min_w_0()
                    .truncate()
                    .when(group, |label| label.font_weight(FontWeight::SEMIBOLD))
                    .child(label.to_owned())
                    .child(self.hover_target(
                        ("xcode-test-label", index),
                        HoverContent::Text(title),
                        HoverOptions::mouse(),
                    )),
            )
            .when_some(detail, |line, text| {
                line.child(
                    div()
                        .ml(px(6.))
                        .text_size(px(11.))
                        .opacity(0.7)
                        .whitespace_nowrap()
                        .when(group, |count| count.flex_none())
                        .when(!group, |desc| desc.min_w_0().truncate())
                        .child(text),
                )
            });
        let mut actions = div().flex().items_center().ml_auto().flex_none();
        if self.testing.excluded.contains(&row.id) {
            line = line.opacity(0.75);
            actions = actions.child(self.icon(
                "eye-closed",
                16.,
                14.,
                self.foreground_or("icon.foreground"),
            ));
        }
        if state != ResultState::Unset {
            let (icon, color) = state_icon(state);
            let status = self.icon(icon, 18., 14., self.foreground_or(color));
            if matches!(state, ResultState::Failed | ResultState::Errored) {
                let id = row.id.clone();
                actions = actions.child(
                    status
                        .id("failure")
                        .role(Role::Button)
                        .aria_label("Peek Error")
                        .debug_selector(move || format!("xcode-test-error-{index}").into())
                        .rounded(px(4.))
                        .hover(|icon| icon.bg(self.color("toolbar.hoverBackground")))
                        .child(self.action_hover(
                            "Peek Error",
                            "vscode.peekTestError",
                            HoverOptions::action_item(),
                        ))
                        .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                            cx.stop_propagation();
                            wb.peek_xcode_error(&id, window, cx);
                        })),
                );
            } else {
                actions = actions.child(status);
            }
        }
        if default_profile(&self.testing.profiles, GROUP_RUN, item).is_some() {
            let id = row.id.clone();
            let color = self.foreground_or("testing.runAction");
            let run = self
                .icon("run", 20., 15., color)
                .id("run")
                .role(Role::Button)
                .aria_label("Run Tests")
                .debug_selector(move || format!("xcode-test-run-{index}").into())
                .rounded(px(4.))
                .hover(|run| run.bg(self.color("toolbar.hoverBackground")))
                .when(!selected, |run| {
                    run.invisible()
                        .group_hover("xcode-test-row", |run| run.visible())
                })
                .child(self.action_hover("Run Tests", RUN, HoverOptions::action_item()))
                .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    wb.execute_command(RUN, vec![json!(id)], window, cx);
                }));
            actions = actions.child(run);
        }
        let menu_id = row.id.clone();
        let id = row.id.clone();
        let open = row.expanded;
        let line = line
            .child(actions)
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |wb, event: &MouseDownEvent, window, cx| {
                    wb.show_test_item_menu(
                        &menu_id,
                        gpui::Bounds::new(event.position, Default::default()),
                        window,
                        cx,
                    );
                }),
            )
            .on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                wb.testing_view.selected = Some(id.clone());
                window.focus(&wb.testing_view.tree_focus.clone(), cx);
                if let Some(expanded) = open.filter(|_| event.click_count() == 1) {
                    wb.toggle_xcode_test(&id, expanded);
                } else {
                    wb.open_xcode_test(&id, window, cx);
                }
                cx.notify();
            }));
        self.list_row_selection(line, selected, selected, focused)
    }

    fn xcode_test_badge(&self, kind: Kind) -> Div {
        let (letter, color) = match kind {
            Kind::Project => ("P", self.foreground_or("charts.blue")),
            Kind::Target => ("", self.foreground_or("charts.blue")),
            Kind::Suite => (
                "S",
                crate::theme::color_mix(
                    self.foreground_or("charts.purple"),
                    0.78,
                    self.foreground_or("charts.blue"),
                ),
            ),
            Kind::Test => ("T", self.foreground_or("charts.blue")),
            Kind::Argument => {
                return self.icon(
                    "symbol-parameter",
                    18.,
                    14.,
                    self.foreground_or("descriptionForeground"),
                );
            }
        };
        div()
            .relative()
            .size(px(18.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .text_color(gpui::white())
            .text_size(px(10.))
            .line_height(px(12.))
            .font_weight(FontWeight::BOLD)
            .child(diamond(kind == Kind::Target, color))
            .child(letter)
    }
}

/// Four small diamonds mark a target. The same rounded contour frames P, S and T.
fn diamond(target: bool, color: Rgba) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let center = bounds.center();
            let mut path = gpui::PathBuilder::fill();
            let mut draw = |x: f32, y: f32, r: f32| {
                let p =
                    |dx: f32, dy: f32| point(center.x + px(x + dx * r), center.y + px(y + dy * r));
                path.move_to(p(-0.2, -0.88));
                path.curve_to(p(0.2, -0.88), p(0., -1.08));
                path.line_to(p(0.88, -0.2));
                path.curve_to(p(0.88, 0.2), p(1.08, 0.));
                path.line_to(p(0.2, 0.88));
                path.curve_to(p(-0.2, 0.88), p(0., 1.08));
                path.line_to(p(-0.88, 0.2));
                path.curve_to(p(-0.88, -0.2), p(-1.08, 0.));
                path.close();
            };
            if target {
                for (x, y) in [(0., -4.5), (4.5, 0.), (0., 4.5), (-4.5, 0.)] {
                    draw(x, y, 3.8);
                }
            } else {
                draw(0., 0., 9.);
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        },
    )
    .absolute()
    .inset_0()
}
