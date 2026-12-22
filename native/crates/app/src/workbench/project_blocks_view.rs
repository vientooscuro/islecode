//! External Libraries and Scratches and Consoles below the files of the Islands project tree: their rows, the keys and
//! clicks on them, their menus, and New Scratch File. The rows share the Explorer's list, focus handle and scroll.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use gpui::{AnyElement, ClickEvent, Context, Div, MouseButton, MouseDownEvent, Pixels, Point, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::hover::{HoverContent, HoverOptions};
use super::list_scroll::ListId;
use super::{Workbench, islands};
use crate::commands::Outcome;
use crate::file_icons::FolderIcon;
use crate::list_tree::ListScroll;
use crate::main_thread_quick_open::Owner;
use crate::menus::MenuAction;
use crate::project_blocks::{Block, Key, Kind, Need, Row, create_scratch, read_folder};
use crate::quick_input::{Entry, Event, Item, Kind as InputKind, QuickInput};

#[cfg(test)]
mod tests;

pub(crate) const NEW_SCRATCH: &str = "rscode.scratch.new";
const DELETE_SCRATCH: &str = "rscode.scratch.delete";
const REFRESH_LIBRARIES: &str = "rscode.libraries.refresh";

impl Workbench {
    pub(super) fn register_project_block_commands(&mut self) {
        self.commands.register(NEW_SCRATCH, |workbench, _, window, cx| {
            workbench.show_scratch_picker(window, cx);
            Outcome::done()
        });
        self.commands.register(DELETE_SCRATCH, |workbench, args, window, cx| {
            let path = args.first().map(|uri| PathBuf::from(crate::uri::json_fs_path(uri)));
            if let Some(path) = path.or_else(|| workbench.focused_scratch()) {
                workbench.delete_scratch(path, true, window, cx);
            }
            Outcome::done()
        });
        self.commands.register(REFRESH_LIBRARIES, |workbench, _, _, cx| {
            workbench.read_for_blocks(Need::Libraries, cx);
            Outcome::done()
        });
    }

    /// The rows below the tree's own; none in the Classic design, or while the tree's find widget filters.
    pub(super) fn project_block_rows(&self) -> Rc<[Row]> {
        match self.islands_design() && !self.explorer.find.is_open() && self.folder.is_some() {
            true => self.explorer.blocks.rows().clone(),
            false => Rc::new([]),
        }
    }

    /// The focused row of the blocks. The tree's own focus and selection win, so whatever moves them needs no word here.
    pub(super) fn focused_block_row(&self) -> Option<usize> {
        let tree = self.folder.as_ref()?;
        (tree.focused.is_none() && tree.selected.is_empty() && !self.project_block_rows().is_empty()).then(|| self.explorer.blocks.focused_index()).flatten()
    }

    fn focused_scratch(&self) -> Option<PathBuf> {
        let row = &self.explorer.blocks.rows()[self.focused_block_row()?];
        (row.key.block == Block::Scratches && matches!(row.kind, Kind::File | Kind::Folder)).then(|| row.key.path.clone())
    }

    /// Deletes the focused scratch for the Explorer's own delete commands; False when no row of the blocks has the focus.
    pub(super) fn delete_focused_block_row(&mut self, use_trash: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.focused_block_row().is_none() {
            return false;
        }
        if let Some(path) = self.focused_scratch() {
            self.delete_scratch(path, use_trash, window, cx);
        }
        true
    }

    fn focus_block_row(&mut self, key: Key, cx: &mut Context<Self>) {
        if let Some(tree) = self.folder.as_mut() {
            tree.focus(None);
            tree.selected.clear();
        }
        self.explorer.blocks.focus(Some(key));
        cx.notify();
    }

    fn set_block_expanded(&mut self, key: &Key, expanded: bool, cx: &mut Context<Self>) {
        if let Some(need) = self.explorer.blocks.set_expanded(key, expanded) {
            self.read_for_blocks(need, cx);
        }
        cx.notify();
    }

    fn read_for_blocks(&self, need: Need, cx: &mut Context<Self>) {
        match need {
            Need::Folder(folder) => {
                let read = cx.background_executor().spawn(async move { (read_folder(&folder), folder) });
                cx.spawn(async move |workbench, cx| {
                    let (entries, folder) = read.await;
                    let _ = workbench.update(cx, |workbench, cx| {
                        workbench.explorer.blocks.set_listing(folder, entries);
                        cx.notify();
                    });
                })
                .detach();
            }
            Need::Libraries => {
                let roots = self.local_workspace_folders();
                let read = cx.background_executor().spawn(async move { (crate::external_libraries::find(&roots, crate::external_libraries::cargo_home().as_deref()), roots) });
                cx.spawn(async move |workbench, cx| {
                    let (libraries, roots) = read.await;
                    let _ = workbench.update(cx, |workbench, cx| {
                        if workbench.local_workspace_folders() == roots {
                            workbench.explorer.blocks.set_libraries(libraries);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
        }
    }

    /// Opens External Libraries or Scratches down to `path` and focuses its row. False when the file is the workspace's
    /// or no known block holds it. The libraries are looked for first if the block was never open.
    pub(super) fn reveal_in_libraries(&mut self, path: &Path, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.islands_design() || self.folder.is_none() || self.workspace().is_none_or(|workspace| workspace.folder_of(path).is_some()) {
            return false;
        }
        let path = path.to_path_buf();
        if self.explorer.blocks.trail(&path).is_none() && self.explorer.blocks.has_libraries() {
            return false;
        }
        let roots = self.local_workspace_folders();
        let known = self.explorer.blocks.has_libraries();
        let libraries = cx.background_executor().spawn({
            let roots = roots.clone();
            async move { (!known).then(|| crate::external_libraries::find(&roots, crate::external_libraries::cargo_home().as_deref())) }
        });
        cx.spawn_in(window, async move |workbench, cx| {
            let libraries = libraries.await;
            let trail = workbench.update(cx, |workbench, _| {
                if let Some(libraries) = libraries.filter(|_| workbench.local_workspace_folders() == roots) {
                    workbench.explorer.blocks.set_libraries(libraries);
                }
                workbench.explorer.blocks.trail(&path)
            });
            let Ok(trail) = trail else { return };
            // No library has it after all: a project can also refer to files outside its folder.
            let Some((block, trail)) = trail else {
                let _ = workbench.update_in(cx, |workbench, window, cx| {
                    if workbench.active_editor_primary_path().is_some_and(|(_, active)| active == path) {
                        drop(workbench.reveal_in_project(path, window, cx));
                    }
                });
                return;
            };
            let (listings, trail) = cx.background_spawn(async move { (trail.iter().map(|folder| read_folder(folder)).collect::<Vec<_>>(), trail) }).await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                workbench.select_project_view(super::view_panes::FILE_VIEW, cx);
                let blocks = &mut workbench.explorer.blocks;
                blocks.set_expanded(&Key { block, path: PathBuf::new() }, true);
                for (folder, entries) in trail.iter().zip(listings) {
                    blocks.set_listing(folder.clone(), entries);
                    // The scratches' own folder is the block, not a row.
                    if block != Block::Scratches || *folder != blocks.scratches {
                        blocks.set_expanded(&Key { block, path: folder.clone() }, true);
                    }
                }
                workbench.focus_block_row(Key { block, path }, cx);
                window.focus(&workbench.explorer.focus.clone(), cx);
                let above = workbench.folder.as_ref().map_or(0, |tree| tree.rows().len());
                if let Some(row) = workbench.explorer.blocks.focused_index() {
                    workbench.reveal_block_row(above + row, above + workbench.explorer.blocks.rows().len());
                }
            });
        })
        .detach();
        true
    }

    fn local_workspace_folders(&self) -> Vec<PathBuf> {
        self.workspace().into_iter().flat_map(|workspace| &workspace.folders).filter_map(|folder| folder.local_path().map(Path::to_path_buf)).collect()
    }

    /// The list commands across the tree and the blocks below it; False leaves the command to the tree.
    pub(super) fn run_block_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let rows = self.project_block_rows();
        let Some(tree) = self.folder.as_ref().filter(|_| !rows.is_empty()) else { return false };
        let tree_rows = tree.rows();
        let above = tree_rows.len();
        let count = above + rows.len();
        let block = self.focused_block_row();
        let focus = block.map(|index| above + index).or_else(|| tree_rows.iter().position(|row| tree.focused.as_ref() == Some(&row.path)));
        let target = match id {
            "list.focusDown" | "list.focusAnyDown" => focus.map(|index| (index + 1).min(count - 1)),
            "list.focusUp" | "list.focusAnyUp" => Some(focus.map_or(count - 1, |index| index.saturating_sub(1))),
            "list.focusFirst" | "list.focusAnyFirst" => Some(0),
            "list.focusLast" | "list.focusAnyLast" => Some(count - 1),
            "list.focusPageDown" | "list.focusPageUp" => {
                let Some((target, scroll_top)) = crate::list_tree::page_focus(self.project_list(count), id == "list.focusPageDown", focus) else { return true };
                self.explorer.scroll.set_offset(gpui::point(px(0.), px(-scroll_top)));
                Some(target)
            }
            _ => None,
        };
        if let Some(target) = target {
            // A note has no focus: the row before it takes it on the way down, its block's on the way up.
            let blocks_target = target.checked_sub(above).map(|target| match rows[target].kind {
                Kind::Note if focus.is_some_and(|focus| focus < above + target) && target + 1 < rows.len() => target + 1,
                Kind::Note => target - 1,
                _ => target,
            });
            match blocks_target {
                Some(target) => {
                    self.focus_block_row(rows[target].key.clone(), cx);
                    self.reveal_block_row(above + target, count);
                    return true;
                }
                None if block.is_none() => return false,
                None => {
                    self.folder.as_mut().expect("the tree has rows").focus(Some(tree_rows[target].path.clone()));
                    self.reveal_explorer_focus(false);
                    cx.notify();
                    return true;
                }
            }
        }
        if id == "list.collapseAll" {
            self.explorer.blocks.collapse_all();
            return block.is_some();
        }
        let Some(index) = block else { return false };
        let row = &rows[index];
        let parent = rows[..index].iter().rposition(|parent| parent.depth < row.depth);
        let mut focus_row = |workbench: &mut Self, target: usize| {
            workbench.focus_block_row(rows[target].key.clone(), cx);
            workbench.reveal_block_row(above + target, count);
        };
        match id {
            "list.expand" if row.expandable() && !row.expanded => self.set_block_expanded(&row.key, true, cx),
            "list.expand" if rows.get(index + 1).is_some_and(|child| child.depth > row.depth && child.kind != Kind::Note) => focus_row(self, index + 1),
            "list.collapse" if row.expanded => self.set_block_expanded(&row.key, false, cx),
            "list.collapse" | "list.focusParent" => {
                if let Some(parent) = parent {
                    focus_row(self, parent);
                }
            }
            "list.toggleExpand" | "list.select" | "list.selectAndPreserveFocus" => match row.kind {
                Kind::File => self.open_file(row.key.path.clone(), id == "list.select", window, cx),
                _ => self.set_block_expanded(&row.key, !row.expanded, cx),
            },
            "list.clear" => {
                self.explorer.blocks.focus(None);
                cx.notify();
            }
            _ => {}
        }
        true
    }

    fn project_list(&self, count: usize) -> ListScroll {
        let scroll = &self.explorer.scroll;
        ListScroll { count, row_height: self.tree_row_height(ListId::Explorer), viewport: f32::from(scroll.bounds().size.height), scroll_top: -f32::from(scroll.offset().y) }
    }

    /// Scrolls to the row at `index` of the whole list.
    fn reveal_block_row(&self, index: usize, count: usize) {
        if let Some(scroll_top) = crate::list_tree::reveal_scroll_top(self.project_list(count), index, false) {
            self.explorer.scroll.set_offset(gpui::point(px(0.), px(-scroll_top)));
        }
    }

    /// The tree's keys (`treeElementCanCollapse` and the like) for a focused row of the blocks.
    pub(super) fn block_row_context(&self, context: &mut crate::contextkey::KeyContext) {
        let Some(index) = self.focused_block_row() else { return };
        let rows = self.explorer.blocks.rows();
        let row = &rows[index];
        context.insert("listHasSelectionOrFocus".into(), json!(true));
        context.insert("treeElementCanCollapse".into(), json!(row.expanded));
        context.insert("treeElementCanExpand".into(), json!(row.expandable() && !row.expanded));
        context.insert("treeElementHasChild".into(), json!(rows.get(index + 1).is_some_and(|child| child.depth > row.depth)));
        context.insert("treeElementHasParent".into(), json!(row.depth > 1));
    }

    /// The blocks are the project's siblings: a single project's name is the pane's header, one level left of its files.
    pub(super) fn project_block_outdent(&self) -> f32 {
        let below_header = self.folder.as_ref().is_some_and(|tree| !tree.shows_roots());
        if below_header { self.list_indent(ListId::Explorer) } else { 0. }
    }

    /// One row, drawn as the tree draws a folder or a file. `index` counts from the tree's first row.
    pub(super) fn project_block_row(&self, index: usize, row: &Row, (focused, tree_focused): (bool, bool), guides: Option<Div>, cx: &mut Context<Self>) -> AnyElement {
        let row_height = self.tree_row_height(ListId::Explorer);
        let foreground = self.foreground_or("sideBar.foreground");
        let dim = self.foreground_or("descriptionForeground");
        let left = (islands::TREE_TWISTIE_LEFT + self.list_indent(ListId::Explorer) * (row.depth - 1) as f32 - self.project_block_outdent()).max(0.);
        let twistie = match (row.expandable(), row.expanded) {
            (true, true) => self.icon("chevron-down", 16., 16., foreground).into_any_element(),
            (true, false) => self.icon("chevron-right", 16., 16., foreground).into_any_element(),
            (false, _) => div().size(px(16.)).flex_none().into_any_element(),
        };
        let base = div().id(("project-block", index)).h(px(row_height)).mx(px(islands::TREE_ROW_INSET)).pl(px(left)).relative().flex().items_center().rounded(px(self.ui_radius(4.)));
        let name = div().flex_1().min_w_0().truncate().ml(px(4.)).child(row.name.clone());
        if row.kind == Kind::Note {
            return base.text_color(dim).child(twistie).child(name).children(guides).into_any_element();
        }
        let path = &row.key.path;
        let icons = self.file_icons.as_ref();
        let named = |id: &str, codicon: &str| icons.and_then(|icons| icons.named_icon(id, row_height, foreground)).unwrap_or_else(|| self.icon(codicon, 16., 16., dim));
        let icon = match (row.kind, row.key.block) {
            (Kind::Block, Block::Scratches) => Some(named("scratches", "history")),
            (Kind::Block | Kind::Library, _) => Some(named("libraries", "library")),
            (Kind::Folder, _) => icons.and_then(|icons| icons.folder_icon(FolderIcon { path, is_root: false, expanded: row.expanded }, self.theme.kind, 13., row_height, foreground)),
            _ => icons.and_then(|icons| icons.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 13., row_height, foreground)),
        };
        let (selection, selection_foreground) = match tree_focused {
            true => (self.color("list.activeSelectionBackground"), self.theme.color("list.activeSelectionForeground")),
            false => (self.color("list.inactiveSelectionBackground"), self.theme.color("list.inactiveSelectionForeground")),
        };
        let outline = self.theme.color("list.focusOutline").or(self.theme.color("focusBorder")).filter(|_| focused && tree_focused);
        let tooltip = (row.kind != Kind::Block).then(|| self.hover_target(("project-block-hover", index), HoverContent::Text(crate::quick_input::path_label(path, None)), HoverOptions::mouse()));
        let (clicked, menu) = (row.clone(), row.clone());
        base.role(gpui::Role::TreeItem)
            .debug_selector({
                let name = row.name.clone();
                move || format!("project-block-{name}")
            })
            .aria_label(row.name.clone())
            .aria_level(row.depth)
            .aria_selected(focused)
            .when(row.expandable(), |element| element.aria_expanded(row.expanded))
            .when(focused, |element| element.aria_active_descendant().bg(selection).when_some(selection_foreground, |element, color| element.text_color(color)))
            .when(!focused, |element| element.hover(|element| element.bg(self.color("list.hoverBackground"))))
            .cursor_pointer()
            .children(tooltip)
            .child(twistie)
            .children(icon.map(|icon| icon.ml(px(4.))))
            .child(name)
            .children(guides)
            .when_some(outline, |element, color| element.child(div().absolute().inset_0().rounded(px(self.ui_radius(4.))).border_1().border_color(color)))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                workbench.show_block_menu(&menu, event.position, window, cx);
            }))
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                let mode = workbench.list_click_mode();
                let double_click = event.click_count() == 2;
                window.focus(&workbench.explorer.focus.clone(), cx);
                workbench.focus_block_row(clicked.key.clone(), cx);
                match clicked.expandable() {
                    true if mode.expand_on_double_click && !double_click => {}
                    true => workbench.set_block_expanded(&clicked.key, !clicked.expanded, cx),
                    false if mode.open_on_double_click && !double_click => {}
                    false => workbench.open_file(clicked.key.path.clone(), double_click, window, cx),
                }
            }))
            .into_any_element()
    }

    fn show_block_menu(&mut self, row: &Row, position: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.explorer.focus.clone(), cx);
        self.focus_block_row(row.key.clone(), cx);
        let command = |id: &str, title: &str| MenuAction::Command { id: id.into(), title: title.into(), enabled: true, checked: false, alt: None };
        let scratches = row.key.block == Block::Scratches;
        let mut actions = Vec::new();
        match (scratches, row.kind) {
            (true, _) => actions.push(command(NEW_SCRATCH, "New Scratch File...")),
            (false, Kind::Block) => actions.push(command(REFRESH_LIBRARIES, "Refresh Libraries")),
            _ => {}
        }
        if row.kind == Kind::File {
            actions.push(command("explorer.openToSide", "Open to the Side"));
        }
        if row.kind != Kind::Block {
            if !actions.is_empty() {
                actions.push(MenuAction::Separator);
            }
            let reveal = if cfg!(target_os = "macos") { "Reveal in Finder" } else if cfg!(windows) { "Reveal in File Explorer" } else { "Open Containing Folder" };
            actions.extend([command("copyFilePath", "Copy Path"), command("revealFileInOS", reveal)]);
            if scratches {
                actions.extend([MenuAction::Separator, command(DELETE_SCRATCH, "Delete")]);
            }
        }
        let args = if row.kind == Kind::Block { Vec::new() } else { vec![crate::editor::uri_value("file", &row.key.path)] };
        let context = self.key_context(window);
        self.show_context_menu_actions(actions, &context, gpui::Bounds::new(position, Default::default()), args, window, cx);
    }

    /// The language of the new file, the active editor's first in the list.
    fn show_scratch_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.editors.active().map(|editor| editor.document().language_id.clone());
        let mut languages: Vec<(String, String, String)> = self
            .languages
            .sorted_names()
            .into_iter()
            .filter_map(|(name, id)| Some((id.to_owned(), name.to_owned(), self.languages.extensions(id).into_iter().find(|extension| extension.starts_with('.'))?.to_owned())))
            .collect();
        if let Some(position) = languages.iter().position(|(id, ..)| Some(id) == current.as_ref()) {
            languages[..=position].rotate_right(1);
        }
        let mut input = QuickInput::new(0, InputKind::QuickPick);
        input.title = Some("New Scratch File".into());
        input.placeholder = Some("Select a Language".into());
        input.match_on_description = true;
        input.set_items(languages.iter().enumerate().map(|(handle, (_, name, extension))| Entry::Item(Item { handle: handle as i64, label: name.clone(), description: Some(extension.clone()), ..Item::default() })).collect());
        let id = self.quick_inputs.add(input, Owner::Scratch(languages.into_iter().map(|(.., extension)| extension).collect()));
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
    }

    pub(crate) fn scratch_picker_event(&mut self, id: i64, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Accept(_) => {
                let Some(handle) = self.quick_inputs.get(id).and_then(|input| input.selected_handles().first().copied()) else { return };
                let Some(Owner::Scratch(extensions)) = self.quick_inputs.owner(id) else { return };
                let extension = extensions[handle as usize].clone();
                self.hide_quick_input_by_id(id, window, cx);
                self.new_scratch(extension, window, cx);
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }

    fn new_scratch(&mut self, extension: String, window: &mut Window, cx: &mut Context<Self>) {
        let folder = self.explorer.blocks.scratches.clone();
        let created = cx.background_executor().spawn(async move { create_scratch(&folder, &extension) });
        cx.spawn_in(window, async move |workbench, cx| {
            let created = created.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| match created {
                Ok(path) => {
                    workbench.explorer.blocks.set_expanded(&Key { block: Block::Scratches, path: PathBuf::new() }, true);
                    workbench.read_for_blocks(Need::Folder(workbench.explorer.blocks.scratches.clone()), cx);
                    if workbench.islands_design() {
                        workbench.focus_block_row(Key { block: Block::Scratches, path: path.clone() }, cx);
                    }
                    workbench.open_file(path, true, window, cx);
                }
                Err(error) => workbench.notify_error(format!("Unable to create the scratch file: {error}")),
            });
        })
        .detach();
    }

    /// Asks as the Explorer does, then lists the folder again.
    fn delete_scratch(&mut self, path: PathBuf, use_trash: bool, window: &mut Window, cx: &mut Context<Self>) {
        let scratches = &self.explorer.blocks.scratches;
        let Some(folder) = path.parent().filter(|_| path != *scratches && path.starts_with(scratches)).map(Path::to_path_buf) else { return };
        let use_trash = use_trash && self.setting("files.enableTrash") == Value::Bool(true);
        let is_dir = self.explorer.blocks.rows().iter().any(|row| row.key.path == path && row.kind == Kind::Folder);
        let resource = files::Resource::file(path.to_string_lossy());
        cx.spawn_in(window, async move |workbench, cx| {
            super::explorer_actions::delete_files(workbench.clone(), cx, vec![(path, resource, is_dir)], use_trash).await;
            let _ = workbench.update(cx, |workbench, cx| workbench.read_for_blocks(Need::Folder(folder), cx));
        })
        .detach();
    }
}
