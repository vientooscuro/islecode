use super::*;
use crate::testing::TestResult;

fn active_xcode_run(result: &TestResult) -> bool {
    result.completed_at.is_none()
        && result.request["targets"].as_array().is_some_and(|targets| {
            !targets.is_empty()
                && targets
                    .iter()
                    .all(|target| target["controllerId"] == CONTROLLER)
        })
}

impl Workbench {
    pub(in crate::workbench::testing_view) fn register_test_navigator_commands(&mut self) {
        self.commands.register(SWITCH, |wb, _, _, cx| {
            if wb.has_xcode_tests() {
                let view = &mut wb.testing_view;
                view.navigator.standard = !view.navigator.standard;
                view.invalidate_test_navigator();
                view.scroll.set_offset(Default::default());
                cx.notify();
            }
            Outcome::done()
        });
        for (command, group) in [
            (RUN, GROUP_RUN),
            (DEBUG, GROUP_DEBUG),
            ("_testing.xcode.coverage", GROUP_COVERAGE),
            (RETRY, GROUP_RUN),
        ] {
            self.commands
                .register(command, move |wb, args, window, cx| {
                    if !wb.xcode_test_navigator() {
                        return Outcome::done();
                    }
                    let tree = wb.xcode_projection();
                    let id = args.first().and_then(Value::as_str).unwrap_or(CONTROLLER);
                    if root_id(id) != CONTROLLER
                        || tree
                            .visible
                            .as_ref()
                            .is_some_and(|visible| !visible.contains(id))
                    {
                        return Outcome::done();
                    }
                    let within = if command == RETRY {
                        // Arguments share a single XCTest selector. Retry the parent function once.
                        tree.failed
                            .iter()
                            .filter(|test| within_test(test, id))
                            .cloned()
                            .collect()
                    } else {
                        vec![id.to_owned()]
                    };
                    let (include, exclude) = wb.testing_include_exclude(group, Some(&within));
                    let run = wb.run_tests(&include, Some(&exclude), group, window, cx);
                    cx.notify();
                    Outcome::Ready(Ok(json!(run)))
                });
        }
        self.commands.register(CANCEL, |wb, args, _, cx| {
            if wb.xcode_test_navigator()
                && let Some(id) = args.first().and_then(Value::as_str)
                && wb
                    .testing
                    .results
                    .iter()
                    .any(|run| run.id == id && active_xcode_run(run))
            {
                wb.cancel_test_run(id, cx);
            }
            Outcome::done()
        });
        self.commands.register(REFRESH, |wb, _, _, cx| {
            if wb.xcode_test_navigator()
                && wb.xcode_refresh_id().is_none()
                && wb.testing.controllers[CONTROLLER].capabilities & CAPABILITY_REFRESH != 0
            {
                let id = wb.refresh_tests(&[CONTROLLER.to_owned()], cx);
                wb.testing_view.navigator.refresh = Some(id);
            }
            Outcome::done()
        });
        self.commands.register(CANCEL_REFRESH, |wb, args, _, cx| {
            if wb.xcode_test_navigator()
                && let Some(id) = wb.xcode_refresh_id()
                && args.first().and_then(Value::as_u64) == Some(id)
            {
                wb.testing.refreshes.remove(&id);
                wb.testing_view.navigator.refresh = None;
                cx.notify();
            }
            Outcome::done()
        });
    }

    pub(super) fn xcode_refresh_id(&self) -> Option<u64> {
        self.testing_view
            .navigator
            .refresh
            .filter(|id| self.testing.refreshes.contains_key(id))
    }

    fn navigator_button(
        &self,
        icon: &str,
        command: &'static str,
        title: &'static str,
        arg: Option<Value>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let item = self
            .icon(icon, 22., 16., self.foreground_or("icon.foreground"))
            .id(command)
            .debug_selector(move || command.into())
            .role(Role::Button)
            .aria_label(title)
            .rounded(px(4.))
            .cursor_pointer()
            .hover(|item| item.bg(self.color("toolbar.hoverBackground")))
            .child(self.action_hover(title, command, HoverOptions::action_item()))
            .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                wb.execute_command(command, arg.clone().into_iter().collect(), window, cx);
            }));
        self.action_bar_item(TESTING_VIEW, command, item, cx)
    }

    pub(in crate::workbench::testing_view) fn test_navigator_switch(
        &self,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        if self.xcode_test_navigator() {
            self.navigator_button("beaker", SWITCH, "Show Standard Test Explorer", None, cx)
        } else {
            self.navigator_button("list-tree", SWITCH, "Show Xcode Test Navigator", None, cx)
        }
    }

    pub(super) fn xcode_test_actions(&self, tree: &Projection, cx: &mut Context<Self>) -> Div {
        let mut actions = div().flex().gap(px(2.)).mr(px(4.));
        if let Some(id) = self.xcode_refresh_id() {
            actions = actions.child(self.navigator_button(
                "close",
                CANCEL_REFRESH,
                "Cancel Test Refresh",
                Some(json!(id)),
                cx,
            ));
        } else if self.testing.controllers[CONTROLLER].capabilities & CAPABILITY_REFRESH != 0 {
            actions =
                actions.child(self.navigator_button("refresh", REFRESH, "Refresh Tests", None, cx));
        }
        if let Some(run) = self
            .testing
            .results
            .iter()
            .find(|run| active_xcode_run(run))
        {
            // Bind the ID at paint time. A stale click cannot stop a newer or mixed-provider run.
            actions = actions.child(self.navigator_button(
                "debug-stop",
                CANCEL,
                "Stop Xcode Test Run",
                Some(json!(run.id)),
                cx,
            ));
        } else if !tree.rows.is_empty() {
            let can = |group| {
                default_profile(
                    &self.testing.profiles,
                    group,
                    &self.testing.collection.items[CONTROLLER],
                )
                .is_some()
            };
            if can(GROUP_RUN) {
                actions = actions.child(self.navigator_button(
                    "run-all",
                    RUN,
                    "Run Visible Xcode Tests",
                    None,
                    cx,
                ));
                if !tree.failed.is_empty() {
                    actions = actions.child(self.navigator_button(
                        "debug-rerun",
                        RETRY,
                        "Rerun Failed Xcode Tests",
                        None,
                        cx,
                    ));
                }
            }
            if can(GROUP_DEBUG) {
                actions = actions.child(self.navigator_button(
                    "debug-alt",
                    DEBUG,
                    "Debug Visible Xcode Tests",
                    None,
                    cx,
                ));
            }
        }
        actions.child(self.test_navigator_switch(cx))
    }

    pub(super) fn toggle_xcode_test(&mut self, id: &str, expanded: bool) {
        let view = &mut self.testing_view;
        if expanded {
            view.expanded.remove(id);
            view.collapsed.insert(id.to_owned());
        } else {
            view.collapsed.remove(id);
            view.expanded.insert(id.to_owned());
        }
        view.invalidate_test_navigator();
    }

    pub(super) fn open_xcode_test(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut current = Some(id);
        while let Some(item) = current.and_then(|id| self.testing.collection.items.get(id)) {
            if item.start_line().is_some() && item.path().is_some() {
                let id = item.id.clone();
                self.reveal_test(&id, window, cx);
                return;
            }
            current = parent_id(&item.id);
        }
        self.peek_xcode_error(id, window, cx);
    }

    pub(super) fn peek_xcode_error(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let tree = self.xcode_projection();
        if let Some(failed) = tree.failed.iter().find(|failed| within_test(failed, id)) {
            self.peek_test_error(failed, window, cx);
        } else {
            self.peek_test_error(id, window, cx);
        }
    }
}

fn within_test(test: &str, parent: &str) -> bool {
    test == parent
        || test
            .strip_prefix(parent)
            .is_some_and(|rest| rest.starts_with('\0'))
}

impl Workbench {
    fn xcode_test_list_focused(&self, window: &Window) -> bool {
        self.testing_view.tree_focus.is_focused(window)
            && self.xcode_test_navigator()
            && self
                .testing_view
                .selected
                .as_deref()
                .is_none_or(|id| root_id(id) == CONTROLLER)
    }

    pub(in crate::workbench) fn xcode_test_list_context(
        &self,
        window: &Window,
        context: &mut crate::contextkey::KeyContext,
    ) {
        if !self.xcode_test_list_focused(window) {
            return;
        }
        context.insert("listFocus".into(), json!(true));
        let view = &self.testing_view;
        let Some(id) = view.selected.as_deref() else {
            return;
        };
        let Some(item) = self.testing.collection.items.get(id) else {
            return;
        };
        let branch = !self.testing.collection.children_of(id).is_empty();
        let kind = Kind::of(item, id.matches('\0').count(), branch);
        let expanded = branch && view.xcode_test_open(id, kind);
        context.insert("listHasSelectionOrFocus".into(), json!(true));
        context.insert("treeElementCanCollapse".into(), json!(expanded));
        context.insert("treeElementCanExpand".into(), json!(branch && !expanded));
        context.insert("treeElementHasChild".into(), json!(expanded));
        context.insert(
            "treeElementHasParent".into(),
            json!(parent_id(id).is_some()),
        );
    }

    /// listCommands.ts on the Xcode rows of Test Explorer.
    pub(in crate::workbench) fn xcode_test_list_command(
        &mut self,
        command: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.xcode_test_list_focused(window) {
            return false;
        }
        let tree = self.xcode_projection();
        let rows = &tree.rows;
        let Some(last) = rows.len().checked_sub(1) else {
            return true;
        };
        let view = &self.testing_view;
        let focus = rows
            .iter()
            .position(|row| Some(&row.id) == view.selected.as_ref());
        let viewport = f32::from(view.scroll.bounds().size.height);
        let page = ((viewport / TREE_ROW_HEIGHT).floor() as usize).max(1);
        let next = match command {
            "list.focusDown" | "list.focusAnyDown" => focus.map_or(0, |i| (i + 1).min(last)),
            "list.focusUp" | "list.focusAnyUp" => focus.map_or(last, |i| i.saturating_sub(1)),
            "list.focusPageDown" => focus.map_or(0, |i| (i + page).min(last)),
            "list.focusPageUp" => focus.map_or(last, |i| i.saturating_sub(page)),
            "list.focusFirst" | "list.focusAnyFirst" => 0,
            "list.focusLast" | "list.focusAnyLast" => last,
            "list.focusParent" => focus.and_then(|i| rows[i].parent).unwrap_or(0),
            "list.collapseAll" => {
                self.collapse_xcode_tests();
                cx.notify();
                return true;
            }
            "list.expand" | "list.collapse" | "list.toggleExpand" => {
                let Some(index) = focus else { return true };
                let row = &rows[index];
                let expand = command == "list.expand";
                if let Some(open) = row
                    .expanded
                    .filter(|open| command == "list.toggleExpand" || *open != expand)
                {
                    self.toggle_xcode_test(&row.id, open);
                    cx.notify();
                    return true;
                }
                if expand
                    && rows
                        .get(index + 1)
                        .is_some_and(|next| next.parent == Some(index))
                {
                    index + 1
                } else if command == "list.collapse" {
                    row.parent.unwrap_or(index)
                } else {
                    return true;
                }
            }
            "list.select" | "list.selectAndPreserveFocus" => {
                let Some(index) = focus else { return true };
                let row = &rows[index];
                if let Some(open) = row
                    .expanded
                    .filter(|_| matches!(row.kind, Kind::Project | Kind::Target))
                {
                    self.toggle_xcode_test(&row.id, open);
                } else {
                    self.open_xcode_test(&row.id, window, cx);
                }
                if command == "list.selectAndPreserveFocus" {
                    window.focus(&self.testing_view.tree_focus.clone(), cx);
                }
                cx.notify();
                return true;
            }
            "list.clear" => {
                self.testing_view.selected = None;
                cx.notify();
                return true;
            }
            _ => return true,
        };
        let view = &mut self.testing_view;
        view.selected = Some(rows[next].id.clone());
        let list = crate::list_tree::ListScroll {
            count: rows.len(),
            row_height: TREE_ROW_HEIGHT,
            viewport,
            scroll_top: -f32::from(view.scroll.offset().y),
        };
        if let Some(top) = crate::list_tree::reveal_scroll_top(list, next, false) {
            view.scroll.set_offset(point(px(0.), px(-top)));
        }
        cx.notify();
        true
    }

    pub(in crate::workbench::testing_view) fn collapse_xcode_tests(&mut self) {
        let view = &mut self.testing_view;
        view.navigator.collapse_all = true;
        view.expanded.retain(|id| root_id(id) != CONTROLLER);
        view.selected = Some(CONTROLLER.into());
        view.scroll.set_offset(Default::default());
        view.invalidate_test_navigator();
    }
}
