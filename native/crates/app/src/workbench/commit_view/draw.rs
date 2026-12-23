//! The Commit view's drawing, in the window and in the side bar. Sizes are points measured on IntelliJ's window.

use std::ops::Range;
use std::rc::Rc;

use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, Role, SharedString, Stateful, Toggled, Window, div, px, uniform_list};

use super::tree::{Check, Group, Row, RowId};
use super::*;
use crate::workbench::empty_state::{EmptyAction, EmptyState};
use crate::workbench::hover::{HoverContent, HoverOptions};
use crate::workbench::input_box_view::{InputId, InputLook};

pub(super) const ROW_HEIGHT: f32 = 24.;
const INDENT: f32 = 19.;
const INSET: f32 = 14.;
const TITLE_HEIGHT: f32 = 28.;
const HEADER_HEIGHT: f32 = 40.;
const TOOLBAR_HEIGHT: f32 = 36.;
const MESSAGE_HEIGHT: f32 = 218.;
const DOCKED_MESSAGE_HEIGHT: f32 = 130.;
const TITLE_BAR: &str = "commit-title";
const TOOL_BAR: &str = "commit-toolbar";
const AMEND_BAR: &str = "commit-amend";
const BUTTON_BAR: &str = "commit-buttons";
const DIFF_BAR: &str = "commit-diff-toolbar";
pub(super) const BARS: [&str; 5] = [TITLE_BAR, TOOL_BAR, AMEND_BAR, BUTTON_BAR, DIFF_BAR];
const VIEW_OPTIONS: &str = "commit-view-options";
const MORE: &str = "commit-more";
const COMMIT_OPTIONS: &str = "commit-options";
const DIFF_OPTIONS: &str = "commit-diff-options";

/// A menu item: title, checked, what it runs; `None` is a separator.
type MenuItem = Option<(String, bool, crate::workbench::context_menu::ItemRun)>;

fn runs(title: &str, command: &'static str) -> MenuItem {
    Some((title.to_owned(), false, Rc::new(move |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)))))
}

fn toggles(title: &str, checked: bool, change: fn(&mut ViewOptions)) -> MenuItem {
    Some((title.to_owned(), checked, Rc::new(move |workbench, _, cx| workbench.change_commit_options(change, cx))))
}

struct Tool {
    icon: &'static str,
    command: &'static str,
    title: &'static str,
    enabled: bool,
    toggled: bool,
}

impl Tool {
    fn new(icon: &'static str, command: &'static str, title: &'static str) -> Self {
        Tool { icon, command, title, enabled: true, toggled: false }
    }
}

impl Workbench {
    /// A window of the view: the Commit window, or the Push dialog.
    pub(super) fn commit_window_contents(&mut self, push: bool, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        self.sync_editors(cx);
        if !push {
            if self.commit_diff_shows() {
                self.with_group(crate::editor::COMMIT_GROUP, |workbench| workbench.update_commit_diff());
            }
            self.sync_commit_diff();
        }
        let part = if push { PUSH_PART } else { COMMIT_PART };
        let body = match push {
            true => self.push_dialog(window, cx),
            false => self.commit_window_body(window, cx),
        };
        let overlays = match self.auxiliary_windows.active() == Some(part) {
            true => self.window_overlays(window, cx),
            false => Vec::new(),
        };
        self.send_decoration_requests(window.current_view(), cx);
        let title = if push { "Push Commits" } else { "Commit" };
        // The traffic lights are at its left; other systems draw a title bar of their own.
        let title = cfg!(target_os = "macos").then(|| div().h(px(TITLE_HEIGHT)).flex_none().flex().items_center().pl(px(83.)).font_weight(gpui::FontWeight::SEMIBOLD).child(title));
        div()
            .relative()
            .size_full()
            .overflow_hidden()
            .flex()
            .flex_col()
            .bg(self.color("editor.background"))
            .text_color(self.color("foreground"))
            .text_size(px(13.))
            .capture_any_mouse_down(cx.listener(|workbench, _: &MouseDownEvent, _, _| workbench.cancel_keybinding_repeat()))
            .on_modifiers_changed(cx.listener(|workbench, event: &gpui::ModifiersChangedEvent, _, _| workbench.repeat_modifiers_changed(event.modifiers)))
            .capture_key_up(cx.listener(|workbench, event: &gpui::KeyUpEvent, _, cx| workbench.key_up(event, cx)))
            .on_key_down(cx.listener(Self::tab_key_down))
            .children(title)
            .child(body)
            .children(crate::workbench::title_bar_style::resize_edges(window))
            .children(overlays)
            .when(self.auxiliary_windows.active() == Some(part), |root| root.child(self.aria_live_region()))
            .into_any_element()
    }

    fn commit_window_body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let preview = self.commit.options.preview;
        let diff = preview.then(|| self.commit_diff_pane(window, cx));
        let bar = self.action_bar(TITLE_BAR, false, div().flex().items_center().gap(px(4.)), cx);
        let bar = bar
            .child(self.commit_tool(TITLE_BAR, Tool::new("layout-sidebar-left", DOCK, "Dock to the Side Bar"), cx))
            .child(self.commit_menu_tool(TITLE_BAR, "kebab-vertical", MORE, "More Actions", Self::show_commit_more_menu, cx))
            .child(self.commit_tool(TITLE_BAR, Tool::new("chrome-minimize", CLOSE, "Hide"), cx));
        let header = div().h(px(HEADER_HEIGHT)).flex_none().flex().items_center().justify_between().px(px(INSET)).child(div().font_weight(gpui::FontWeight::SEMIBOLD).child("Commit")).child(bar);
        let width = self.commit.options.list_width.clamp(260., (f32::from(window.viewport_size().width) - 260.).max(260.));
        let list = self.commit_list(MESSAGE_HEIGHT, window, cx);
        let list = if preview { list.w(px(width)).flex_none() } else { list.flex_1() };
        let border = self.color("editorGroup.border");
        let sash = preview.then(|| {
            div()
                .id("commit-sash")
                .absolute()
                .top_0()
                .bottom_0()
                .left(px(width - 3.))
                .w(px(6.))
                .cursor_col_resize()
                .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    workbench.commit.list_drag = Some((f32::from(event.position.x), width));
                }))
        });
        let content = div()
            .relative()
            .flex_1()
            .min_h_0()
            .flex()
            .child(list)
            .children(diff.map(|diff| div().flex_1().min_w_0().flex().flex_col().border_l_1().border_color(border).child(diff)))
            .children(sash)
            .when(self.commit.list_drag.is_some(), |content| {
                content
                    .on_mouse_move(cx.listener(|workbench, event: &MouseMoveEvent, _, cx| {
                        let Some((from, width)) = workbench.commit.list_drag else { return };
                        if event.pressed_button != Some(MouseButton::Left) {
                            workbench.commit.list_drag = None;
                            return;
                        }
                        workbench.commit.options.list_width = width + f32::from(event.position.x) - from;
                        cx.notify();
                    }))
                    .on_mouse_up(MouseButton::Left, cx.listener(|workbench, _, _, cx| {
                        workbench.commit.list_drag = None;
                        workbench.store_commit_state();
                        cx.notify();
                    }))
            });
        div().flex_1().min_h_0().flex().flex_col().child(header).child(content)
    }

    /// The docked view: the diff shows in the editor area.
    pub(in crate::workbench) fn commit_side_bar(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let bar = self.action_bar(TITLE_BAR, false, div().flex().flex_none().items_center(), cx);
        let bar = bar
            .child(self.commit_tool(TITLE_BAR, Tool::new("multiple-windows", DOCK, "Open in a Window"), cx))
            .child(self.commit_menu_tool(TITLE_BAR, "ellipsis", MORE, "More Actions", Self::show_commit_more_menu, cx));
        let frame = self.side_bar_frame().text_color(self.foreground_or("sideBar.foreground")).child(self.side_bar_title_text("Commit".into()).child(bar));
        // Structure and the bottom panel can leave less height than the fixed controls need.
        // Keep the tree usable, shrink the draft to a line, then scroll the whole form.
        frame.child(self.commit_list(DOCKED_MESSAGE_HEIGHT, window, cx).flex_1().min_h_0().id("commit-docked-form").overflow_y_scroll())
    }

    fn commit_list(&self, message_height: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        let border = self.color("editorGroup.border");
        div()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .child(self.commit_toolbar(cx))
            .child(self.commit_tree(window, cx).min_h(px(3. * ROW_HEIGHT)))
            .child(div().flex_none().border_t_1().border_color(border).child(self.commit_amend_row(cx)))
            .child(self.commit_message_box(message_height, window, cx))
            .children(self.message_line(MessagePlace::Commit, cx).map(|line| line.mx(px(INSET))))
            .children(self.commit.error.clone().map(|error| self.commit_error_box(error, cx)))
            .child(self.commit_buttons(cx))
    }

    fn commit_tool(&self, bar: &'static str, tool: Tool, cx: &mut Context<Self>) -> Stateful<Div> {
        let Tool { icon, command, title, enabled, toggled } = tool;
        let item = self.commit_tool_icon(icon, command, title, enabled, toggled).aria_toggled(if toggled { Toggled::True } else { Toggled::False }).child(self.hover_target(command, HoverContent::Action { title, command }, HoverOptions::element()));
        let item = item.when(enabled, |item| {
            item.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                drop(workbench.execute_command(command, Vec::new(), window, cx));
            }))
        });
        self.action_bar_item(bar, command, item, cx)
    }

    fn commit_tool_icon(&self, icon: &str, id: &'static str, title: &'static str, enabled: bool, toggled: bool) -> Stateful<Div> {
        let color = if enabled { self.foreground_or("icon.foreground") } else { self.color("disabledForeground") };
        let hover = self.color("toolbar.hoverBackground");
        self.icon(icon, 24., 16., color)
            .id(id)
            .debug_selector(move || id.to_owned())
            .role(Role::Button)
            .aria_label(title)
            .rounded(px(4.))
            .when(toggled, |item| item.bg(self.color("toolbar.activeBackground")))
            .when(enabled, |item| item.cursor_pointer().hover(move |item| item.bg(hover)))
    }

    /// A tool that opens a menu below itself.
    fn commit_menu_tool(&self, bar: &'static str, icon: &'static str, id: &'static str, title: &'static str, show: fn(&mut Self, Bounds<Pixels>, &mut Window, &mut Context<Self>), cx: &mut Context<Self>) -> Stateful<Div> {
        let item = self.commit_tool_icon(icon, id, title, true, false).child(self.hover_target(id, HoverContent::Text(title.into()), HoverOptions::element()));
        let item = item.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
            cx.stop_propagation();
            let anchor = workbench.drawn_action_bar_item_bounds(bar, id, cx);
            show(workbench, anchor, window, cx);
        }));
        self.action_bar_item(bar, id, item, cx)
    }

    fn show_commit_view_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let options = &self.commit.options;
        let items = vec![
            toggles("Group By Directory", options.by_folder, |options| options.by_folder = !options.by_folder),
            toggles("Show Ignored Files", options.show_ignored, |options| options.show_ignored = !options.show_ignored),
        ];
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    fn show_commit_more_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let dock = if self.commit.docked { "Open in a Window" } else { "Dock to the Side Bar" };
        let items = vec![
            runs(dock, DOCK),
            None,
            runs("New Changelist...", NEW_LIST),
            runs("Push...", PUSH),
            runs("Commit Message History...", MESSAGES),
            None,
            runs("Source Control", "workbench.view.scm"),
        ];
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    fn show_commit_options_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let view = &self.commit;
        let author = view.author.as_ref().map_or_else(|| "Author...".to_owned(), |author| format!("Author: {author}"));
        let flag = |title: &str, checked: bool, flip: fn(&mut CommitView)| -> MenuItem {
            Some((title.to_owned(), checked, Rc::new(move |workbench: &mut Workbench, _: &mut Window, cx: &mut Context<Workbench>| {
                flip(&mut workbench.commit);
                cx.notify();
            })))
        };
        let items = vec![
            Some((author, view.author.is_some(), Rc::new(|workbench: &mut Workbench, window: &mut Window, cx: &mut Context<Workbench>| workbench.ask_commit_author(window, cx)) as crate::workbench::context_menu::ItemRun)),
            flag("Sign-Off Commit", view.sign_off, |view| view.sign_off = !view.sign_off),
            flag("Skip Git Hooks", view.skip_hooks, |view| view.skip_hooks = !view.skip_hooks),
        ];
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    fn show_commit_diff_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let options = &self.commit.options;
        let items = vec![
            toggles("Ignore Whitespace", options.ignore_whitespace, |options| options.ignore_whitespace = !options.ignore_whitespace),
            toggles("Collapse Unchanged Lines", options.collapse_unchanged, |options| options.collapse_unchanged = !options.collapse_unchanged),
            toggles("Show Line Numbers", options.line_numbers, |options| options.line_numbers = !options.line_numbers),
        ];
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    fn commit_separator(&self) -> Div {
        div().w(px(1.)).h(px(16.)).mx(px(2.)).flex_none().bg(self.color("editorGroup.border"))
    }

    fn commit_toolbar(&self, cx: &mut Context<Self>) -> Div {
        let idle = self.commit.busy.is_none();
        let bar = self.action_bar(TOOL_BAR, false, div(), cx).h(px(TOOLBAR_HEIGHT)).flex_none().flex().items_center().gap(px(1.)).pl(px(INSET - 4.)).overflow_hidden();
        let mut bar = bar
            .child(self.commit_tool(TOOL_BAR, Tool { enabled: idle, ..Tool::new("refresh", REFRESH, "Refresh") }, cx))
            .child(self.commit_tool(TOOL_BAR, Tool { enabled: idle, ..Tool::new("discard", ROLLBACK, "Rollback...") }, cx))
            .child(self.commit_tool(TOOL_BAR, Tool::new("git-compare", SHOW_DIFF, "Show Diff"), cx))
            .child(self.commit_tool(TOOL_BAR, Tool { enabled: idle, ..Tool::new("git-stash", STASH, "Stash Silently") }, cx))
            .child(self.commit_menu_tool(TOOL_BAR, "eye", VIEW_OPTIONS, "View Options", Self::show_commit_view_menu, cx))
            .child(self.commit_separator());
        bar = bar.child(self.commit_tool(TOOL_BAR, Tool { toggled: self.commit.options.preview, ..Tool::new("open-preview", PREVIEW, "Show Diff Preview") }, cx)).child(self.commit_separator());
        bar.child(self.commit_tool(TOOL_BAR, Tool::new("target", SELECT_OPENED, "Select Opened File"), cx))
            .child(self.commit_tool(TOOL_BAR, Tool::new("unfold", EXPAND_ALL, "Expand All"), cx))
            .child(self.commit_tool(TOOL_BAR, Tool::new("fold", COLLAPSE_ALL, "Collapse All"), cx))
    }

    pub(super) fn commit_checkbox(&self, check: Check) -> Div {
        let mark = match check {
            Check::Off => None,
            Check::Mixed => Some("dash"),
            Check::On => Some("check"),
        };
        let (background, border) = match mark {
            Some(_) => (self.color("button.background"), self.color("button.background")),
            None => (self.color("checkbox.background"), self.color("checkbox.border")),
        };
        let mark = mark.map(|icon| self.icon(icon, 14., 13., self.color("button.foreground")));
        div().size(px(16.)).flex_none().rounded(px(3.)).border_1().border_color(border).bg(background).flex().items_center().justify_center().children(mark)
    }

    /// The rows, or what stands in their place.
    fn commit_tree(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let view = &self.commit;
        let message = |state: EmptyState, cx: &mut Context<Self>| div().flex_1().min_h_0().flex().flex_col().child(self.empty_state(state, cx));
        if !self.workspace_trust.is_trusted() {
            return message(EmptyState::new("commit-empty", "workspace-untrusted", "Restricted Mode", "Trust this workspace to commit in it.").action(EmptyAction::command("Manage Workspace Trust", "workbench.trust.manage")), cx);
        }
        if view.rows.is_empty() {
            return match (view.answered, view.repositories.is_empty()) {
                (false, _) => self.git_message("Loading..."),
                (true, true) => message(self.no_repository_state("commit-empty", "Changes to commit show here."), cx),
                (true, false) => message(EmptyState::new("commit-empty", "check", "No Local Changes", "Files you change show here, ready to commit."), cx),
            };
        }
        let focused = view.tree_focus.is_focused(window);
        let rows = uniform_list(
            "commit-tree-rows",
            view.rows.len(),
            cx.processor(move |workbench, range: Range<usize>, _, cx| {
                let rows = workbench.commit.rows.clone();
                range.filter_map(|at| Some(workbench.commit_tree_row(at, rows.get(at)?, focused, cx))).collect::<Vec<AnyElement>>()
            }),
        )
        .track_scroll(&view.scroll)
        .size_full();
        let handle = view.scroll.0.borrow().base_handle.clone();
        let tree = div()
            .id("commit-tree")
            .debug_selector(|| "commit-tree".into())
            .role(Role::Tree)
            .aria_label("Changes")
            .track_focus(&view.tree_focus)
            .relative()
            .size_full()
            .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
                // A browser fires `contextmenu` at the focused row on Shift+F10.
                if event.keystroke.key != "f10" || !event.keystroke.modifiers.shift {
                    return;
                }
                let Some(row) = workbench.commit.focused.as_ref().and_then(|id| workbench.commit.row(id)) else { return };
                cx.stop_propagation();
                let list = workbench.commit.scroll.0.borrow().base_handle.clone();
                let top = list.bounds().origin.y + list.offset().y + px(ROW_HEIGHT * row as f32);
                workbench.show_commit_row_menu(Bounds::new(point(list.bounds().origin.x + px(INSET), top), size(px(0.), px(ROW_HEIGHT))), window, cx);
            }))
            .child(rows)
            .child(self.scrollable_layer("commit-tree", &handle, cx));
        div().flex_1().min_h_0().child(tree)
    }

    pub(super) fn commit_kind_color(&self, kind: Kind) -> gpui::Rgba {
        self.foreground_or(match kind {
            Kind::Conflict => "gitDecoration.conflictingResourceForeground",
            Kind::Modified => "gitDecoration.modifiedResourceForeground",
            Kind::Added => "gitDecoration.addedResourceForeground",
            Kind::Deleted => "gitDecoration.deletedResourceForeground",
            Kind::Renamed => "gitDecoration.renamedResourceForeground",
            Kind::Unversioned => "gitDecoration.untrackedResourceForeground",
            Kind::Ignored => "gitDecoration.ignoredResourceForeground",
        })
    }

    fn commit_tree_row(&self, at: usize, row: &Row, tree_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        // By what it shows: a screen reader takes another id for another row.
        let key = std::hash::BuildHasher::hash_one(&std::hash::BuildHasherDefault::<std::hash::DefaultHasher>::default(), &row.id) as usize;
        let view = &self.commit;
        let foreground = self.color("foreground");
        let selected = view.selected.contains(&row.id);
        let focused = view.focused.as_ref() == Some(&row.id);
        let background = if tree_focused { "list.activeSelectionBackground" } else { "list.inactiveSelectionBackground" };
        let muted = self.color("descriptionForeground");
        let icon_color = self.foreground_or("icon.foreground");
        let chevron = div().w(px(16.)).flex_none().children(row.expanded.map(|expanded| {
            let id = row.id.clone();
            self.icon(if expanded { "chevron-down" } else { "chevron-right" }, 16., 14., icon_color).id(("commit-twistie", key)).cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| {
                cx.stop_propagation();
                workbench.toggle_commit_row(id.clone(), cx);
            }))
        }));
        let checkbox = row.check.map(|check| {
            let id = row.id.clone();
            self.commit_checkbox(check)
                .id(("commit-check", key))
                .debug_selector(move || format!("commit-check-{at}"))
                .role(Role::CheckBox)
                .aria_label(row.label.clone())
                .aria_toggled(match check {
                    Check::Off => Toggled::False,
                    Check::Mixed => Toggled::Mixed,
                    Check::On => Toggled::True,
                })
                .cursor_pointer()
                .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    workbench.toggle_row_check(&id, cx);
                }))
        });
        let icon = match &row.id {
            RowId::File(key) => {
                let path = key.path.on_disk(&key.root);
                self.file_icons.as_ref().and_then(|icons| icons.file_icon(&path, self.languages.language_of(&path, ""), self.theme.kind, 13., ROW_HEIGHT, foreground))
            }
            RowId::Folder(..) => Some(self.icon("folder", 16., 15., icon_color)),
            RowId::Repository(_) => Some(self.icon("repo", 16., 15., icon_color)),
            RowId::Group(..) => None,
        };
        let color = row.kind.map_or(foreground, |kind| self.commit_kind_color(kind));
        let mut aria = row.label.clone();
        for part in [row.kind.map(Kind::label), Some(row.detail.as_str())].into_iter().flatten().filter(|part| !part.is_empty()) {
            aria.push_str(", ");
            aria.push_str(part);
        }
        let (id, menu_id, is_group) = (row.id.clone(), row.id.clone(), row.expanded.is_some());
        let label = row.label.clone();
        let content = div()
            .id(("commit-row", key))
            .debug_selector(move || format!("commit-row-{label}"))
            .role(Role::TreeItem)
            .aria_label(aria)
            .aria_selected(selected)
            .when_some(row.expanded, |content, expanded| content.aria_expanded(expanded))
            .when(focused && tree_focused, |content| content.aria_active_descendant())
            .size_full()
            .pl(px(2. + INDENT * row.depth as f32))
            .pr(px(6.))
            .flex()
            .items_center()
            .rounded(px(4.))
            .when(selected, |content| content.bg(self.color(background)))
            .when(!selected, |content| content.hover(|content| content.bg(self.color("list.hoverBackground"))))
            .when_some(self.theme.color("contrastActiveBorder").filter(|_| selected), |content, border| content.border_1().border_color(border))
            .child(chevron)
            .child(div().w(px(16.)).mx(px(5.)).flex_none().children(checkbox))
            .children(icon.map(|icon| icon.flex_none().mr(px(5.))))
            .child(div().flex_none().max_w_full().truncate().text_color(color).when(row.active, |label| label.font_weight(gpui::FontWeight::SEMIBOLD)).child(row.label.clone()))
            .child(div().min_w_0().flex_1().ml(px(6.)).truncate().text_color(muted).child(row.detail.clone()))
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                window.focus(&workbench.commit.tree_focus.clone(), cx);
                let modifiers = event.modifiers();
                workbench.select_row(id.clone(), modifiers.shift, crate::workbench::explorer_actions::list_multi_select(modifiers));
                match (event.click_count(), is_group) {
                    (1, _) => workbench.preview_focused_file(window, cx),
                    (2, true) => workbench.toggle_commit_row(id.clone(), cx),
                    (2, false) => workbench.show_selected_diff(window, cx),
                    _ => {}
                }
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                window.focus(&workbench.commit.tree_focus.clone(), cx);
                if !workbench.commit.selected.contains(&menu_id) {
                    workbench.select_row(menu_id.clone(), false, false);
                }
                workbench.commit.focused = Some(menu_id.clone());
                workbench.show_commit_row_menu(Bounds::new(event.position, Default::default()), window, cx);
                cx.notify();
            }));
        div().w_full().h(px(ROW_HEIGHT)).px(px(INSET - 2.)).child(content).into_any_element()
    }

    fn show_commit_row_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let files = self.commit.selected_files();
        let kinds: Vec<Kind> = files.iter().filter_map(|key| Some(self.commit.change(key)?.kind)).collect();
        let any = |kind: Kind| kinds.contains(&kind);
        let tracked = kinds.iter().any(|kind| kind.tracked());
        let mut groups: Vec<Vec<MenuItem>> = Vec::new();
        if !files.is_empty() {
            let mut group = Vec::new();
            if any(Kind::Conflict) {
                group.push(runs("Mark as Resolved", RESOLVED));
                if files.len() == 1 {
                    let resolve: crate::workbench::context_menu::ItemRun = Rc::new(|workbench, _, cx| workbench.resolve_selected_with_agent(cx));
                    group.push(Some((crate::workbench::agent_merge::RESOLVE_TITLE.to_owned(), false, resolve)));
                }
            } else {
                group.push(runs(if files.len() == 1 { "Commit File..." } else { "Commit Files..." }, COMMIT_FILE));
            }
            if tracked {
                group.push(runs("Rollback...", ROLLBACK));
                group.push(runs("Move to Changelist...", MOVE_TO_LIST));
            }
            group.push(runs("Show Diff", SHOW_DIFF));
            group.push(runs("Jump to Source", JUMP));
            groups.push(group);
            let mut group = Vec::new();
            if any(Kind::Unversioned) {
                group.push(runs("Add to .gitignore", IGNORE));
            }
            if kinds.iter().any(|kind| *kind != Kind::Deleted) {
                group.push(runs("Delete...", DELETE));
            }
            if files.len() == 1 && tracked && !any(Kind::Added) {
                group.push(runs("Show History", HISTORY));
            }
            groups.push(group);
        }
        let mut group = vec![runs("New Changelist...", NEW_LIST)];
        if let Some((repository, list)) = self.commit.selected_list().filter(|_| matches!(self.commit.focused, Some(RowId::Group(_, Group::List(_))))) {
            let lists = &self.commit.repositories[repository].lists;
            group.push(runs("Edit Changelist...", EDIT_LIST));
            if list != lists.active() {
                group.push(runs("Set Active Changelist", ACTIVATE_LIST));
            }
            if lists.lists().len() > 1 {
                group.push(runs("Delete Changelist", DELETE_LIST));
            }
        }
        groups.push(group);
        let mut items: Vec<MenuItem> = Vec::new();
        for group in groups.into_iter().filter(|group| !group.is_empty()) {
            if !items.is_empty() {
                items.push(None);
            }
            items.extend(group);
        }
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    fn commit_amend_row(&self, cx: &mut Context<Self>) -> Div {
        let view = &self.commit;
        let amend = !matches!(view.amend, Amend::Off);
        let link = self.color("textLink.foreground");
        let toggle = div()
            .id(AMEND)
            .debug_selector(|| AMEND.into())
            .role(Role::CheckBox)
            .aria_label("Amend")
            .aria_toggled(if amend { Toggled::True } else { Toggled::False })
            .flex()
            .items_center()
            .gap(px(8.))
            .cursor_pointer()
            .child(self.commit_checkbox(if amend { Check::On } else { Check::Off }))
            .child("Amend")
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.toggle_amend(window, cx)));
        let commit = match &view.amend {
            Amend::Fixup(commit, _) => commit.subject.clone(),
            _ => "last commit".to_owned(),
        };
        let pick = div()
            .id("commit-amend-pick")
            .debug_selector(|| "commit-amend-pick".into())
            .role(Role::Button)
            .aria_label(format!("Commit to Amend: {commit}"))
            .min_w_0()
            .flex()
            .items_center()
            .cursor_pointer()
            .text_color(link)
            .child(div().min_w_0().max_w(px(140.)).truncate().child(commit))
            .child(self.icon("chevron-down", 16., 12., self.foreground_or("icon.foreground")))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.pick_amended_commit(window, cx)));
        let mut counts = [0; 3];
        for repository in &view.repositories {
            for change in repository.status.changes.iter().filter(|change| !matches!(view.checks.of(repository, change), None | Some(Check::Off))) {
                counts[match change.kind {
                    Kind::Added | Kind::Unversioned => 0,
                    Kind::Deleted => 2,
                    _ => 1,
                }] += 1;
            }
        }
        let count = |index: usize, sign: &str, kind: Kind| (counts[index] > 0).then(|| div().text_color(self.commit_kind_color(kind)).child(format!("{sign}{}", counts[index])));
        self.action_bar(AMEND_BAR, false, div(), cx)
            .h(px(36.))
            .flex()
            .items_center()
            .px(px(INSET))
            .gap(px(4.))
            .child(self.action_bar_item(AMEND_BAR, AMEND, toggle, cx))
            .child(self.action_bar_item(AMEND_BAR, "commit-amend-pick", pick, cx))
            .child(self.commit_tool(AMEND_BAR, Tool { enabled: !view.messages.is_empty(), ..Tool::new("history", MESSAGES, "Commit Message History") }, cx))
            .child(self.action_bar_item(AMEND_BAR, GENERATE, self.message_button(MessagePlace::Commit, GENERATE, self.can_generate_message(), cx), cx))
            .child(div().flex_1())
            .child(div().flex().flex_none().gap(px(10.)).debug_selector(|| "commit-counts".into()).children(count(0, "+", Kind::Added)).children(count(1, "*", Kind::Modified)).children(count(2, "-", Kind::Deleted)))
    }

    fn commit_message_box(&self, height: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.commit.message_focus.is_focused(window);
        let border = self.field_border(focused, None, self.color("input.border"));
        let font = self.setting("editor.fontFamily").as_str().and_then(|family| family.split(',').next().map(|family| family.trim().trim_matches(['"', '\'']).to_owned())).filter(|family| !family.is_empty()).unwrap_or_else(|| "Menlo".to_owned());
        let placeholder = if matches!(self.commit.amend, Amend::Fixup(..)) { "Git writes the message of a fixup" } else { "Commit Message" };
        let input = div()
            .id("commit-message")
            .debug_selector(|| "commit-message".into())
            .role(Role::TextInput)
            .aria_label("Commit Message")
            .h_full()
            .px(px(7.))
            .py(px(2.))
            .border_1()
            .rounded(px(4.))
            .border_color(border)
            .bg(self.field_fill(focused))
            .flex()
            .items_start()
            .font_family(SharedString::from(font))
            .child(self.input_text(InputId::CommitMessage, InputLook { password: false, placeholder: Some(placeholder.into()), focused }, cx));
        div().h(px(height)).min_h(px(32.)).flex_shrink_1().px(px(INSET)).child(input)
    }

    fn commit_error_box(&self, error: String, cx: &mut Context<Self>) -> Stateful<Div> {
        let close = self.icon("close", 18., 12., self.foreground_or("icon.foreground")).id("commit-error-close").role(Role::Button).aria_label("Dismiss").cursor_pointer().on_click(cx.listener(|workbench, _: &ClickEvent, _, cx| {
            workbench.commit.error = None;
            cx.notify();
        }));
        div()
            .id("commit-error")
            .debug_selector(|| "commit-error".into())
            .role(Role::Alert)
            .aria_label(error.clone())
            .mx(px(INSET))
            .mt(px(8.))
            .p(px(6.))
            .max_h(px(120.))
            .overflow_y_scroll()
            .flex_none()
            .flex()
            .gap(px(6.))
            .rounded(px(4.))
            .border_1()
            .border_color(self.color("inputValidation.errorBorder"))
            .bg(self.color("inputValidation.errorBackground"))
            .child(div().flex_1().min_w_0().child(error))
            .child(close)
    }

    /// A button of the view's bottom row; `primary` is the blue one.
    pub(super) fn commit_text_button(&self, bar: &'static str, command: &'static str, label: &str, primary: bool, enabled: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let (background, hover, foreground) = match primary {
            true => ("button.background", "button.hoverBackground", "button.foreground"),
            false => ("button.secondaryBackground", "button.secondaryHoverBackground", "button.secondaryForeground"),
        };
        let border = if primary { self.color(background) } else { self.color("button.secondaryBorder") };
        let hover = self.color(hover);
        let item = div()
            .id(command)
            .debug_selector(move || command.to_owned())
            .role(Role::Button)
            .aria_label(label.to_owned())
            .h(px(28.))
            .flex_none()
            .px(px(self.button_padding(13., 28.)))
            .flex()
            .items_center()
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .border_color(border)
            .bg(self.color(background))
            .text_color(self.color(foreground))
            .when(!enabled, |item| item.opacity(0.5))
            .child(label.to_owned())
            .when(enabled, |item| {
                item.cursor_pointer().hover(move |item| item.bg(hover)).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx))))
            });
        self.action_bar_item(bar, command, item, cx)
    }

    /// What git does now, or the check before it.
    pub(super) fn busy_text(&self, surface: Surface, busy: Option<&'static str>, cx: &mut Context<Self>) -> Div {
        let text = div().flex_1().min_w_0().truncate().text_color(self.color("descriptionForeground"));
        match self.commit_check_progress(surface, cx) {
            Some(progress) => text.child(progress),
            None => text.children(busy),
        }
    }

    fn commit_buttons(&self, cx: &mut Context<Self>) -> Div {
        let enabled = self.can_commit();
        let amends = matches!(self.commit.amend, Amend::Last { .. });
        let (commit, push) = if amends { ("Amend Commit", "Amend Commit and Push...") } else { ("Commit", "Commit and Push...") };
        // The side bar has no room for the check's Cancel beside the other buttons.
        let checking = self.commit_check_progress(Surface::Commit, cx).is_some();
        let busy = self.commit.busy.or(self.message_agent.is_writing(MessagePlace::Commit).then_some("Writing the Message..."));
        self.action_bar(BUTTON_BAR, false, div(), cx)
            .h(px(50.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(INSET))
            .child(self.commit_text_button(BUTTON_BAR, COMMIT, commit, true, enabled, cx))
            .children((!checking).then(|| self.commit_text_button(BUTTON_BAR, COMMIT_AND_PUSH, push, false, enabled, cx)))
            .child(self.busy_text(Surface::Commit, busy, cx))
            .children((!checking).then(|| self.commit_menu_tool(BUTTON_BAR, "settings-gear", COMMIT_OPTIONS, "Commit Options", Self::show_commit_options_menu, cx)))
    }

    /// The diff with its toolbar, the names of its sides and the file's own checkbox.
    fn commit_diff_pane(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let pane = div().flex_1().min_h_0().flex().flex_col();
        let toolbar = self.commit_diff_toolbar(cx);
        let Some((key, change)) = self.commit.diff.file.clone() else {
            return pane.child(toolbar).child(self.commit_diff_message("Select a file to see its changes."));
        };
        let check = self.commit.repository(&key).and_then(|repository| self.commit.checks.of(repository, repository.change(&key)?));
        let muted = self.color("descriptionForeground");
        let head = self.commit.repository(&key).and_then(|repository| repository.status.head.clone()).unwrap_or_default();
        let original = change.original.as_ref().unwrap_or(&change.path).label().into_owned();
        let head = change.head_blob.is_some().then(|| div().h(px(22.)).pl(px(22.)).flex().items_center().gap(px(8.)).child(head[..8.min(head.len())].to_owned()).child(div().min_w_0().truncate().text_color(muted).child(one_line(&original).into_owned())));
        let id = RowId::File(key);
        let checkbox = check.map(|check| {
            self.commit_checkbox(check).id("commit-file-check").debug_selector(|| "commit-file-check".into()).role(Role::CheckBox).aria_label("Include the File in the Commit").cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.toggle_row_check(&id, cx)))
        });
        let current = if change.kind == Kind::Deleted { "Deleted" } else { "Current version" };
        let current = div().h(px(22.)).flex().items_center().child(div().w(px(22.)).flex_none().children(checkbox)).child(current);
        let names = div().flex_none().px(px(6.)).pb(px(4.)).border_b_1().border_color(self.color("editorGroup.border")).children(head).child(current);
        let body = match self.commit.diff.message.clone() {
            Some(message) => self.commit_diff_message(&message),
            None if self.commit_diff_shows() => self.commit_diff_body(window, cx),
            None => self.commit_diff_message("Loading..."),
        };
        pane.child(toolbar).child(names).child(body)
    }

    fn commit_diff_message(&self, text: &str) -> Div {
        div().flex_1().min_h_0().flex().items_center().justify_center().text_color(self.color("descriptionForeground")).debug_selector(|| "commit-diff-message".into()).child(text.to_owned())
    }

    fn commit_diff_toolbar(&self, cx: &mut Context<Self>) -> Div {
        let differences = self.commit_difference_count();
        let position = self.commit_file_position();
        let changes = differences.is_some_and(|count| count > 0);
        let muted = self.color("descriptionForeground");
        let side_by_side = self.commit.options.side_by_side;
        let file = match position {
            Some((_, 1)) => "1 file".to_owned(),
            Some((at, count)) => format!("{}/{count}", at + 1),
            None => "No files".to_owned(),
        };
        let border = self.color("editorGroup.border");
        // IntelliJ's two halves: the viewers side by side and as one.
        let viewer = |id: &'static str, icon: &str, title: &'static str, active: bool, to_side_by_side: bool, cx: &mut Context<Self>| {
            let item = self
                .icon(icon, 16., 16., self.foreground_or("icon.foreground"))
                .w(px(48.))
                .h(px(28.))
                .id(id)
                .debug_selector(move || id.to_owned())
                .role(Role::Button)
                .aria_label(title)
                .cursor_pointer()
                .rounded(px(4.))
                .when(active, |item| item.border_1().border_color(self.color("icon.foreground")))
                .child(self.hover_target(id, HoverContent::Text(title.into()), HoverOptions::element()))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.change_commit_options(|options| options.side_by_side = to_side_by_side, cx)));
            self.action_bar_item(DIFF_BAR, id, item, cx)
        };
        let tool = |enabled: bool, icon, command, title| Tool { enabled, ..Tool::new(icon, command, title) };
        let bar = self.action_bar(DIFF_BAR, false, div(), cx).flex_none().h(px(40.)).mx(px(6.)).mt(px(2.)).mb(px(4.)).px(px(8.)).flex().items_center().gap(px(2.)).rounded(px(6.)).bg(self.color("diffEditor.unchangedRegionBackground"));
        bar.child(self.commit_tool(DIFF_BAR, tool(changes, "arrow-up", PREVIOUS_CHANGE, "Previous Change"), cx))
            .child(self.commit_tool(DIFF_BAR, tool(changes, "arrow-down", NEXT_CHANGE, "Next Change"), cx))
            .child(self.commit_separator())
            .child(self.commit_tool(DIFF_BAR, tool(position.is_some(), "edit", JUMP, "Jump to Source"), cx))
            .child(self.commit_separator())
            .child(self.commit_tool(DIFF_BAR, tool(position.is_some_and(|(at, _)| at > 0), "arrow-left", PREVIOUS_FILE, "Previous File"), cx))
            .child(div().text_color(muted).child(file))
            .child(self.commit_tool(DIFF_BAR, tool(position.is_some_and(|(at, count)| at + 1 < count), "arrow-right", NEXT_FILE, "Next File"), cx))
            .child(self.commit_separator())
            .child(self.commit_tool(DIFF_BAR, Tool { toggled: self.commit.options.collapse_unchanged, ..Tool::new("fold", COLLAPSE_UNCHANGED, "Collapse Unchanged Lines") }, cx))
            .child(div().flex_1())
            .children(differences.map(|count| div().mr(px(10.)).debug_selector(|| "commit-differences".into()).child(if count == 1 { "1 difference".to_owned() } else { format!("{count} differences") })))
            .child(
                div()
                    .flex()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(border)
                    .child(viewer("commit-side-by-side", "split-horizontal", "Side-by-Side Viewer", side_by_side, true, cx))
                    .child(viewer("commit-unified", "chrome-maximize", "Unified Viewer", !side_by_side, false, cx)),
            )
            .child(div().w(px(6.)))
            .child(self.commit_menu_tool(DIFF_BAR, "settings-gear", DIFF_OPTIONS, "Diff Options", Self::show_commit_diff_menu, cx))
    }
}
