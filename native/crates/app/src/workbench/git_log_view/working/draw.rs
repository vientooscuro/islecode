//! Git log working copy list, status summary and staged commit editor.

use super::super::super::agent_message::MessagePlace;
use super::super::super::fields::Place;
use super::*;
use gpui::Toggled;

impl Workbench {
    pub(in crate::workbench::git_log_view) fn working_log_row(&self, window: &Window, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let pane = &self.git.working;
        let changes = pane.changes.as_ref()?;
        let active = self.git.working_visible() && self.git.options.details;
        let accent = self.working_color();
        let background = self.color("panel.background");
        let selected = color_mix(self.color("button.background"), 0.24, background);
        let hover = self.color("list.hoverBackground");
        let muted = self.color("descriptionForeground");
        let columns = self.git_columns(window);
        let count = changes.count;
        let staged = changes.staged.len();
        let row = div().id("git-working-row").debug_selector(|| "git-working-row".into())
            .role(Role::Button).aria_label(format!("Working Changes, {count} files, {staged} staged")).aria_selected(active)
            .flex().flex_none().items_center().h(px(LOG_ROW)).overflow_hidden().whitespace_nowrap().cursor_pointer()
            .when(active, |row| row.bg(selected)).when(!active, |row| row.hover(move |row| row.bg(hover)))
            .when(columns.left, |row| row.child(div().flex_none().w(px(columns.refs)).px(px(8.)).truncate().text_color(muted).child("Working Tree")))
            .child(self.working_graph(columns, count != 0, if active { selected } else { background }))
            .child(div().flex_none().debug_selector(|| "git-wip-label".into()).mr(px(10.)).px(px(10.)).rounded(px(3.)).text_color(self.foreground_or("foreground")).bg(color_mix(accent, 0.22, background)).child("// WIP"))
            .map(|row| if count == 0 {
                row.child(div().text_color(muted).child("No Changes"))
            } else {
                row.child(div().text_color(self.foreground_or("foreground")).child(if count == 1 { "1 change".to_owned() } else { format!("{count} changes") }))
                    .when(staged > 0, |row| row.child(div().ml(px(14.)).text_color(muted).child(format!("{staged} staged"))))
            })
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.show_working_copy(window, cx)));
        Some(row)
    }

    pub(in crate::workbench::git_log_view) fn working_color(&self) -> Rgba {
        if self.theme.kind.is_high_contrast() { self.foreground_or("focusBorder") }
        else if self.theme.kind.is_light() { gpui::rgb(0x097a8b) }
        else { gpui::rgb(0x21b4ca) }
    }

    pub(in crate::workbench::git_log_view) fn working_pane(&self, window: &Window, width: f32, cx: &mut Context<Self>) -> Div {
        let pane = &self.git.working;
        let background = self.git_side_background();
        let frame = div().h_full().flex().flex_col().debug_selector(|| "git-working-pane".into());
        if let Some(error) = &pane.error {
            return frame.child(self.git_message(error.clone()).child(self.git_link(FILES_BAR, "git-working-retry", "Try Again", cx, |workbench, _, cx| workbench.load_working_copy(false, cx))));
        }
        let Some(changes) = &pane.changes else { return frame.child(self.git_message("Loading Changes...")) };
        let part = self.container_location(GIT_CONTAINER);
        let height = self.part_grid.grid.as_ref().and_then(|grid| grid.part_bounds(part)).map_or(360., |[_, _, _, height]| height);
        let compact = height < 370.;
        let branch = changes.branch.as_deref().unwrap_or("Detached HEAD");
        let count = changes.count;
        let caption = if count == 1 { "1 file change on".to_owned() } else { format!("{count} file changes on") };
        let chip = div().min_w_0().truncate().text_ellipsis_start().px(px(5.)).rounded(px(3.)).text_color(self.foreground_or("foreground")).bg(color_mix(self.working_color(), 0.28, background)).child(branch.to_owned());
        let headline = div().flex().flex_none().items_center().justify_center().gap(px(6.)).h(px(32.)).px(px(10.)).whitespace_nowrap().border_b_1().border_color(self.git_line())
            .child(div().flex_none().child(caption)).child(chip);
        let sort = if pane.layout.descending { "arrow-up" } else { "arrow-down" };
        let mut tools = self.action_bar(FILES_BAR, false, div(), cx).flex().flex_none().items_center().px(px(8.)).h(px(32.)).gap(px(4.))
            .child(self.git_button(FILES_BAR, "git-working-order", sort, "Reverse File Order", (true, pane.layout.descending), cx, |workbench, _, cx| {
                let pane = &mut workbench.git.working;
                pane.layout.descending = !pane.layout.descending;
                pane.rebuild();
                cx.notify();
            }));
        if compact {
            let caption = div().flex().min_w_0().text_color(self.color("descriptionForeground"))
                .child(div().flex_none().child(format!("{count} on ")))
                .child(div().min_w_0().truncate().text_ellipsis_start().child(branch.to_owned()));
            tools = tools.child(caption);
        }
        let mut tools = tools.child(div().flex_1());
        for (id, label, icon, grouped) in [("git-working-path", "Path", "list-flat", false), ("git-working-tree", "Tree", "list-tree", true)] {
            let active = grouped == pane.layout.tree;
            let hover = self.color("toolbar.hoverBackground");
            let button = div().id(id).debug_selector(move || id.to_owned()).role(Role::Button).aria_label(label).aria_selected(active)
                .flex().flex_none().items_center().px(px(6.)).gap(px(4.)).h(px(24.)).rounded(px(3.)).cursor_pointer()
                .when(active, |button| button.bg(self.color("inputOption.activeBackground")).border_1().border_color(self.color("inputOption.activeBorder")))
                .when(!active, |button| button.hover(move |button| button.bg(hover)))
                .child(self.icon(icon, 16., 14., self.foreground_or("icon.foreground")))
                .when(width >= 260., |button| button.child(label))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| {
                    let pane = &mut workbench.git.working;
                    pane.layout.tree = grouped;
                    pane.rebuild();
                    cx.notify();
                }));
            tools = tools.child(self.action_bar_item(FILES_BAR, id, button, cx));
        }
        let focused = self.git.files_focus.is_focused(window);
        let mut files = div().id("git-working-files").debug_selector(|| "git-working-files".into())
            .track_focus(&self.git.files_focus).role(Role::Tree).aria_label("Working Changes").flex().flex_col().flex_1();
        let mut minimum = 0.;
        for (set, section) in &pane.rows.sections {
            minimum += TREE_ROW;
            files = files.child(self.working_row(section.start, focused, width, cx));
            if section.len() == 1 {
                continue;
            }
            minimum += TREE_ROW;
            let id = match set {
                ChangeSet::Conflicts => "git-working-conflicts",
                ChangeSet::Unstaged => "git-working-unstaged",
                ChangeSet::Staged => "git-working-staged",
            };
            let scroll = &pane.scroll[*set as usize];
            let offset = section.start + 1;
            let rows = uniform_list(id, section.len() - 1, cx.processor(move |workbench, range: Range<usize>, _, cx| {
                range.map(|index| workbench.working_row(offset + index, focused, width, cx)).collect::<Vec<_>>()
            })).track_scroll(scroll).size_full();
            let handle = scroll.0.borrow().base_handle.clone();
            files = files.child(div().relative().flex_1().min_h(px(TREE_ROW)).overflow_hidden().child(rows).child(self.scrollable_layer(id, &handle, cx)));
        }
        let controls = div().flex_none().flex().flex_col().when(!compact, |bar| bar.child(headline)).child(tools);
        let frame = frame.child(controls).child(files.min_h(px(minimum)));
        let frame = if changes.operation.is_some() || !changes.conflicts.is_empty() {
            frame.child(div().flex_none().flex().items_center().justify_center().h(px(36.))
                .child(self.git_link(FILES_BAR, "git-working-resolve", "Open Commit Window", cx, |workbench, window, cx| workbench.open_commit(window, cx))))
        } else {
            frame.child(self.working_editor(changes, window, width, height, cx))
        };
        div().h_full().child(frame.id("git-working-form").overflow_y_scroll().track_scroll(&pane.form))
    }

    fn working_row(&self, row: usize, focused: bool, width: f32, cx: &mut Context<Self>) -> AnyElement {
        let pane = &self.git.working;
        let Some((entry, changes)) = pane.rows.items.get(row).zip(pane.changes.as_ref()) else { return div().into_any_element() };
        let mut frame = self.git_tree_row("git-working-file", row, 0, pane.focused == Some(row), focused);
        let muted = self.color("descriptionForeground");
        let foreground = self.foreground_or("foreground");
        let arrow = |open| self.icon(if open { "chevron-down" } else { "chevron-right" }, 18., 14., muted);
        let enabled = self.git.busy.is_none() && changes.conflicts.is_empty();
        match entry {
            Row::Section(set) => {
                let set = *set;
                let (label, id, action, color) = match set {
                    ChangeSet::Unstaged => ("Unstaged Files", "git-stage-all", if width < 340. { "Stage All" } else { "Stage All Changes" }, "gitDecoration.addedResourceForeground"),
                    ChangeSet::Staged => ("Staged Files", "git-unstage-all", "Unstage All", "charts.orange"),
                    ChangeSet::Conflicts => ("Conflicts", "", "", "errorForeground"),
                };
                let count = changes.files(set).len();
                let open = !pane.layout.folded.contains(&set);
                let title = format!("{label} ({count})");
                frame = frame.flex_none().role(Role::TreeItem).aria_label(title.clone()).aria_expanded(open).border_b_1().border_color(self.git_line())
                    .child(arrow(open)).child(div().flex_1().min_w_0().truncate().child(title));
                if count != 0 && set != ChangeSet::Conflicts {
                    let accent = self.foreground_or(color);
                    let hover = color_mix(accent, 0.18, self.color("panel.background"));
                    let shown = changes.clone();
                    let button = div().id(id).debug_selector(move || id.to_owned()).role(Role::Button).aria_label(action)
                        .text_size(px(12.)).text_color(accent).flex_none().px(px(6.)).border_1().border_color(color_mix(accent, 0.62, self.color("panel.background"))).rounded(px(3.))
                        .child(action).when(!enabled, |button| button.opacity(0.5))
                        .when(enabled, |button| button.hover(move |button| button.bg(hover)))
                        .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                            cx.stop_propagation();
                            if enabled {
                                workbench.update_staging(shown.clone(), set, None, window, cx);
                            }
                        }));
                    frame = frame.child(button);
                }
            }
            Row::Entry { set, node } => {
                frame = frame.pl(px(10. + node.depth as f32 * 16.)).role(Role::TreeItem);
                match &node.item {
                    TreeItem::Folder { open, count, .. } => {
                        frame = frame.aria_label(node.label.clone()).aria_expanded(*open).child(arrow(*open)).child(self.icon("folder", 18., 15., muted))
                            .child(div().ml(px(4.)).truncate().child(node.label.clone())).child(div().flex_none().ml(px(6.)).text_color(muted).child(count.to_string()));
                    }
                    TreeItem::Leaf(index) => {
                        let (index, set) = (*index, *set);
                        let file = &changes.files(set)[index];
                        let path = one_line(&file.path.label()).into_owned();
                        let (icon, color) = working_icon(file);
                        let folder = file.path.folder();
                        let name = one_line(&file.path.name()).into_owned();
                        let show_folder = !pane.layout.tree && !folder.is_empty();
                        frame = frame.aria_label(format!("{path}, {}", file.kind.label())).gap(px(4.))
                            .child(self.icon(icon, 16., 13., self.foreground_or(color)))
                            .when(show_folder, |frame| frame.child(div().min_w_0().truncate().text_ellipsis_middle().text_color(muted).child(format!("{}/", one_line(&folder)))))
                            .child(div().min_w_0().truncate().text_ellipsis_middle().text_color(foreground).child(name))
                            .when_some(file.original.as_ref(), |frame, old| frame.child(div().min_w_0().truncate().text_color(muted).child(format!("from {}", one_line(&old.label())))))
                            .child(div().flex_1());
                        if set != ChangeSet::Conflicts {
                            let stage = set == ChangeSet::Unstaged;
                            let (action, icon) = if stage { ("Stage", "add") } else { ("Unstage", "remove") };
                            let shown = changes.clone();
                            let hover = self.color("toolbar.hoverBackground");
                            let button = self.icon(icon, 22., 15., muted).id(("git-toggle-stage", row))
                                .debug_selector(move || format!("git-{set:?}-{index}")).role(Role::Button).aria_label(format!("{action} {path}"))
                                .rounded(px(4.)).when(enabled, |button| button.hover(move |button| button.bg(hover)))
                                .when(!enabled, |button| button.opacity(0.5))
                                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                                    cx.stop_propagation();
                                    if enabled {
                                        workbench.update_staging(shown.clone(), set, Some(index), window, cx);
                                    }
                                }));
                            frame = frame.child(button);
                        }
                    }
                }
            }
        }
        frame.on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
            workbench.git.working.focused = Some(row);
            window.focus(&workbench.git.files_focus.clone(), cx);
            workbench.open_working_row(row, window, cx);
            cx.notify();
        })).into_any_element()
    }

    fn working_editor(&self, changes: &Arc<WorkingChanges>, window: &Window, width: f32, height: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let pane = &self.git.working;
        let amend = pane.amend.is_some();
        let enabled = self.git.busy.is_none() && pane.can_commit();
        let label = if amend { "Amend" } else { "Commit" };
        let muted = self.color("descriptionForeground");
        let hover = self.color("button.hoverBackground");
        let shown = changes.clone();
        let commit = div().id("git-working-commit").debug_selector(|| "git-working-commit".into()).role(Role::Button).aria_label(label)
            .rounded(px(self.button_radius(4.))).h(px(26.)).px(px(self.button_padding(12., 26.))).flex().flex_none().items_center().bg(self.color("button.background")).text_color(self.foreground_or("button.foreground")).child(label)
            .when(!enabled, |commit| commit.opacity(0.5))
            .when(enabled, |commit| commit.cursor_pointer().hover(move |button| button.bg(hover)).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.commit_working_index(&shown, window, cx))));
        let can_amend = self.git.busy.is_none() && (amend || changes.head.is_some());
        let shown = changes.clone();
        let amend_button = div().id("git-working-amend").debug_selector(|| "git-working-amend".into()).role(Role::CheckBox)
            .aria_label("Amend Previous Commit").aria_toggled(if amend { Toggled::True } else { Toggled::False })
            .flex().min_w_0().gap(px(6.)).items_center().child(self.checkbox(amend, false))
            .child(div().min_w_0().truncate().child(if width > 320. { "Amend Previous Commit" } else { "Amend" }))
            .when(!can_amend, |toggle| toggle.opacity(0.5))
            .when(can_amend, |toggle| toggle.cursor_pointer().on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.working_amend(&shown, window, cx))));
        let generate = self.message_button(MessagePlace::Working, "git-working-generate", self.git.busy.is_none() && pane.has_commit(), cx);
        let generate = self.action_bar_item(FILES_BAR, "git-working-generate", generate, cx);
        let row = div().flex().items_center().gap(px(4.)).whitespace_nowrap().child(amend_button).child(div().flex_1()).child(generate).child(commit);
        let invalid = pane.amend.as_ref().is_some_and(|target| !target.matches(changes));
        let field = |field: GitField, placeholder: &'static str, id: &'static str, cx: &mut Context<Self>| {
            let focused = self.git.field(field).focus.is_focused(window);
            let border = self.field_border(focused, None, self.color("input.border"));
            div().debug_selector(move || id.to_owned()).flex().items_center().h(px(29.)).flex_none().px(px(7.)).gap(px(4.)).border_1()
                .map(|input| self.field_corners(input, if field == GitField::Summary { Place::First } else { Place::Last }, 4.))
                .border_color(border).bg(self.field_fill(focused)).text_color(self.foreground_or("input.foreground"))
                .child(self.input_text(InputId::Git(field), InputLook { password: false, placeholder: Some(placeholder.into()), focused }, cx))
        };
        let length = pane.summary.input.value.chars().count();
        let counter = div().flex_none().text_size(px(12.)).text_color(if length > 72 { self.color("editorWarning.foreground") } else { muted }).child((72isize - length as isize).to_string());
        let summary = field(GitField::Summary, "Commit Summary", "git-working-summary", cx).child(counter);
        let body = field(GitField::Description, "Description", "git-working-description", cx)
            .h(px(((height - 300.) * 0.22).clamp(26., 90.))).items_start().pt(px(3.));
        let shown = changes.clone();
        div().id("git-working-editor").flex().flex_col().flex_none().p(px(8.)).gap(px(6.)).border_t_1().border_color(self.git_line())
            .when(invalid, |editor| editor.child(div().text_color(self.color("errorForeground")).child("HEAD Changed. Select Amend Again.")))
            .child(div().flex().flex_col().flex_none().gap(px(self.field_gap(6.))).child(summary).child(body)).children(self.message_line(MessagePlace::Working, cx)).child(row)
            .on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, window, cx| {
                let modifiers = event.keystroke.modifiers;
                if workbench.input_composing() { return; }
                match event.keystroke.key.as_str() {
                    "enter" if (modifiers.platform || modifiers.control) && !modifiers.alt && !modifiers.shift => workbench.commit_working_index(&shown, window, cx),
                    "enter" if !modifiers.modified() && workbench.git.working.summary.focus.is_focused(window) => window.focus(&workbench.git.working.description.focus.clone(), cx),
                    "escape" => window.focus(&workbench.git.files_focus.clone(), cx),
                    _ => return,
                }
                cx.stop_propagation();
            }))
    }
}

fn working_icon(file: &Change) -> (&'static str, &'static str) {
    match file.kind {
        FileKind::Conflict => ("warning", "gitDecoration.conflictingResourceForeground"),
        FileKind::Added | FileKind::Unversioned => ("add", "gitDecoration.addedResourceForeground"),
        FileKind::Deleted => ("remove", "gitDecoration.deletedResourceForeground"),
        FileKind::Renamed => ("arrow-right", "gitDecoration.renamedResourceForeground"),
        FileKind::Modified | FileKind::Ignored => ("edit", "gitDecoration.modifiedResourceForeground"),
    }
}
