//! The branches pane of the Git tool window: HEAD, the local and remote branches and the tags as a tree by slashes, with
//! its toolbar. What its menu does is in `git_actions.rs`.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, FocusHandle, HighlightStyle, KeyDownEvent, MouseButton, MouseDownEvent, Role, ScrollStrategy, StyledText, UniformListScrollHandle, Window, div, point, prelude::*, px, uniform_list};

use super::Workbench;
use super::git_actions::MenuItem;
use super::git_log_view::{BRANCHES_BAR, GitField, GitWindow, TOOLBAR_WIDTH, TREE_ROW, list_target};
use crate::filters::{Matches, matches_contiguous_sub_string, matches_sub_string};
use crate::git_log::{Ref, RefKind, Revisions};
use crate::theme::color_mix;

const FAVORITES_KEY: &str = "rscode.git.favoriteBranches";

/// A row of a tree drawn as a list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Tree {
    pub depth: usize,
    /// The row of the parent for nested entries, recorded while flattening the tree.
    pub parent: usize,
    pub label: String,
    pub item: TreeItem,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum TreeItem {
    Folder { key: String, open: bool, count: usize },
    /// The index its caller gave the name.
    Leaf(usize),
}

pub(super) struct TreeNavigation {
    pub open: Option<bool>,
    pub parent: Option<usize>,
}

pub(super) enum TreeAction {
    Focus(usize),
    Toggle,
}

impl Tree {
    pub(super) fn navigation(&self) -> TreeNavigation {
        let open = match self.item {
            TreeItem::Folder { open, .. } => Some(open),
            TreeItem::Leaf(_) => None,
        };
        TreeNavigation { open, parent: (self.depth != 0).then_some(self.parent) }
    }
}

impl TreeNavigation {
    pub(super) fn context(self, context: &mut crate::contextkey::KeyContext) {
        context.insert("treeElementCanCollapse".into(), (self.open == Some(true)).into());
        context.insert("treeElementCanExpand".into(), (self.open == Some(false)).into());
        context.insert("treeElementHasChild".into(), (self.open == Some(true)).into());
        context.insert("treeElementHasParent".into(), self.parent.is_some().into());
    }

    /// listCommands.ts moves to the first child or parent if there is nothing to expand or collapse.
    pub(super) fn action(self, row: usize, id: &str) -> Option<TreeAction> {
        match (id, self.open) {
            ("list.expand", Some(true)) => Some(TreeAction::Focus(row + 1)),
            ("list.collapse", None | Some(false)) => self.parent.map(TreeAction::Focus),
            ("list.toggleExpand" | "list.expand" | "list.collapse", Some(_)) => Some(TreeAction::Toggle),
            _ => None,
        }
    }
}

/// The names as a tree by slashes, folders first, each level in the order given. `join` shows folders that hold only a
/// folder as one. `key` begins the folders' keys.
pub(super) fn tree(names: &[(usize, &str)], join: bool, key: &str, depth: usize, open: &dyn Fn(&str) -> bool) -> Vec<Tree> {
    let mut rows = Vec::new();
    append_tree(&mut rows, names, join, key, depth, 0, open);
    rows
}

fn append_tree(rows: &mut Vec<Tree>, names: &[(usize, &str)], join: bool, key: &str, depth: usize, parent: usize, open: &dyn Fn(&str) -> bool) {
    let mut folders: Vec<(&str, Vec<(usize, &str)>)> = Vec::new();
    let mut positions = HashMap::new();
    let mut leaves = Vec::new();
    for (index, name) in names {
        let Some((folder, rest)) = name.split_once('/') else {
            leaves.push(Tree { depth, parent, label: (*name).to_owned(), item: TreeItem::Leaf(*index) });
            continue;
        };
        let position = positions.entry(folder).or_insert_with(|| {
            folders.push((folder, Vec::new()));
            folders.len() - 1
        });
        folders[*position].1.push((*index, rest));
    }
    for (folder, mut inside) in folders {
        let mut label = folder.to_owned();
        while join
            && let Some((next, _)) = inside[0].1.split_once('/')
            && inside.iter().all(|(_, name)| name.split_once('/').is_some_and(|(folder, _)| folder == next))
        {
            label.push('/');
            label.push_str(next);
            for (_, name) in &mut inside {
                *name = &name[next.len() + 1..];
            }
        }
        let key = format!("{key}/{label}");
        let is_open = open(&key);
        let index = rows.len();
        rows.push(Tree { depth, parent, label, item: TreeItem::Folder { key: key.clone(), open: is_open, count: inside.len() } });
        if is_open {
            append_tree(rows, &inside, join, &key, depth + 1, index, open);
        }
    }
    rows.extend(leaves);
}

/// The leaf that stands for HEAD.
const HEAD_LEAF: usize = usize::MAX;

/// Filtering has its own collapse state. Clearing it brings back the folders the user had open.
#[derive(Default)]
struct BranchFilter {
    query: String,
    collapsed: HashSet<String>,
    matched: usize,
    /// Byte ranges in the rendered label, keyed by folder or full ref name.
    highlights: HashMap<String, Matches>,
}

impl BranchFilter {
    fn include(&mut self, group: &str, reference: &Ref, flat: bool) -> bool {
        let name = reference.short();
        let Some(mut hits) = matches_sub_string(&self.query, name) else { return false };
        // Prefer a run in the leaf to scattered letters in earlier folders.
        if hits.len() > 1 && let Some(run) = matches_contiguous_sub_string(&self.query, name) {
            hits = run;
        }
        if !name.is_ascii() {
            let byte = |chars| name.char_indices().nth(chars).map_or(name.len(), |(index, _)| index);
            for range in &mut hits {
                *range = byte(range.start)..byte(range.end);
            }
        }
        self.matched += 1;
        if flat || !name.contains('/') {
            self.highlights.insert(reference.name.clone(), hits);
            return true;
        }
        // A match can start in a folder and end in its child. Project it onto the same segments as tree().
        let mut start = 0;
        for end in name.match_indices('/').map(|(offset, _)| offset).chain([name.len()]) {
            let part: Matches = hits.iter().filter_map(|hit| {
                let (from, to) = (hit.start.max(start), hit.end.min(end));
                (from < to).then(|| from - start..to - start)
            }).collect();
            if !part.is_empty() {
                let key = if end == name.len() { reference.name.clone() } else { format!("{group}/{}", &name[..end]) };
                self.highlights.entry(key).or_insert(part);
            }
            start = end + 1;
        }
        true
    }
}

pub(super) struct BranchesPane {
    pub(super) focus: FocusHandle,
    scroll: UniformListScrollHandle,
    rows: Vec<Tree>,
    /// The folders whose state differs from the one they start in: a group is open, a folder in it is closed until
    /// Expand All or Collapse All sets `folders_open`.
    toggled: HashSet<String>,
    folders_open: bool,
    /// The selected row's reference by its full name, or a folder's key.
    selected: Option<String>,
    selected_row: Option<usize>,
    current: Option<usize>,
    filter: BranchFilter,
    favorites: HashSet<String>,
}

impl BranchesPane {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        BranchesPane { focus: cx.focus_handle().tab_stop(true), scroll: UniformListScrollHandle::new(), rows: Vec::new(), toggled: HashSet::new(), folders_open: false, selected: None, selected_row: None, current: None, filter: BranchFilter::default(), favorites: HashSet::new() }
    }

    pub(super) fn navigation(&self) -> Option<TreeNavigation> {
        self.rows.get(self.selected_row?).map(Tree::navigation)
    }

    fn folded(&mut self) -> &mut HashSet<String> {
        if self.filter.query.is_empty() { &mut self.toggled } else { &mut self.filter.collapsed }
    }

    #[cfg(test)]
    pub(super) fn labels(&self) -> Vec<&str> {
        self.rows.iter().map(|row| row.label.as_str()).collect()
    }
}

impl GitWindow {
    /// Puts the rows together again, after the references, the search, the favorites or a folder changed.
    pub(super) fn build_branches(&mut self) {
        let wanted = self.branches_search.input.value.trim();
        let searching = !wanted.is_empty();
        let pane = &mut self.branches;
        let filter = &mut pane.filter;
        if filter.query != wanted {
            filter.query = wanted.to_owned();
            filter.collapsed.clear();
            pane.scroll.scroll_to_item(0, ScrollStrategy::Top);
        }
        filter.matched = 0;
        filter.highlights.clear();
        pane.current = self.refs.branch.as_ref().and_then(|name| self.refs.refs.iter().position(|reference| reference.name == *name));
        let mut rows = Vec::new();
        if self.refs.head.is_some() && let Some(hits) = matches_sub_string(wanted, "HEAD") {
            if searching {
                filter.highlights.insert("HEAD".into(), hits);
                filter.matched += 1;
            }
            let label = if self.refs.branch.is_some() { "HEAD (Current Branch)" } else { "HEAD (Detached)" };
            rows.push(Tree { depth: 0, parent: 0, label: label.to_owned(), item: TreeItem::Leaf(HEAD_LEAF) });
        }
        for (title, kind) in [("Local", RefKind::Local), ("Remote", RefKind::Remote), ("Tags", RefKind::Tag)] {
            let mut favorites = Vec::new();
            let mut others = Vec::new();
            for (index, reference) in self.refs.refs.iter().enumerate().filter(|(_, reference)| reference.kind == kind) {
                let flat = pane.current == Some(index) || pane.favorites.contains(&reference.name);
                if !searching || filter.include(title, reference, flat) {
                    let group = if flat { &mut favorites } else { &mut others };
                    group.push((index, reference.short()));
                }
            }
            let count = favorites.len() + others.len();
            if count == 0 {
                continue;
            }
            let open = |key: &str| match searching {
                true => !filter.collapsed.contains(key),
                false => (pane.folders_open || !key.contains('/')) != pane.toggled.contains(key),
            };
            let is_open = open(title);
            let parent = rows.len();
            rows.push(Tree { depth: 0, parent: 0, label: title.to_owned(), item: TreeItem::Folder { key: title.to_owned(), open: is_open, count } });
            if is_open {
                rows.extend(favorites.into_iter().map(|(index, name)| Tree { depth: 1, parent, label: name.to_owned(), item: TreeItem::Leaf(index) }));
                append_tree(&mut rows, &others, false, title, 1, parent, &open);
            }
        }
        pane.rows = rows;
        self.branches.selected_row = self.branches.selected.as_deref().and_then(|key| (0..self.branches.rows.len()).find(|row| self.row_name(*row) == Some(key)));
    }

    fn row_name(&self, row: usize) -> Option<&str> {
        match &self.branches.rows.get(row)?.item {
            TreeItem::Folder { key, .. } => Some(key),
            TreeItem::Leaf(HEAD_LEAF) => Some("HEAD"),
            TreeItem::Leaf(index) => Some(&self.refs.refs[*index].name),
        }
    }

    fn select_branch(&mut self, row: Option<usize>) {
        self.branches.selected = row.and_then(|index| self.row_name(index).map(str::to_owned));
        self.branches.selected_row = row;
    }

    /// A filter can hide the selection. Keep its key for later without enabling actions on a hidden ref.
    fn selected_branch(&self) -> Option<&Ref> {
        let row = self.branches.rows.get(self.branches.selected_row?)?;
        let index = match row.item {
            TreeItem::Leaf(HEAD_LEAF) => self.branches.current?,
            TreeItem::Leaf(index) => index,
            TreeItem::Folder { .. } => return None,
        };
        self.refs.refs.get(index)
    }

    pub(super) fn selected_reference(&self) -> Option<String> {
        self.selected_branch().map(|reference| reference.name.clone())
    }
}

impl Workbench {
    pub(super) fn load_favorite_branches(&mut self) {
        let stored = self.workspace_storage.lock().unwrap().get(FAVORITES_KEY).and_then(|stored| serde_json::from_str(stored).ok());
        self.git.branches.favorites = stored.unwrap_or_default();
    }

    pub(super) fn toggle_favorite_branch(&mut self, name: &str, cx: &mut Context<Self>) {
        let favorites = &mut self.git.branches.favorites;
        if !favorites.remove(name) {
            favorites.insert(name.to_owned());
        }
        let mut names: Vec<&String> = favorites.iter().collect();
        names.sort_unstable();
        self.workspace_storage.lock().unwrap().set(FAVORITES_KEY, serde_json::json!(names).to_string());
        self.git.build_branches();
        if let Some(input) = self.quick_inputs.current_mut() {
            input.set_favorite_refs(&self.git.branches.favorites);
        }
        cx.notify();
    }

    pub(super) fn favorite_branches(&self) -> &HashSet<String> {
        &self.git.branches.favorites
    }

    /// The narrow toolbar at the window's left edge; without the branches pane only the button that shows it.
    pub(super) fn branches_toolbar(&self, cx: &mut Context<Self>) -> Option<Div> {
        let shown = self.git.options.branches;
        let bar = self.action_bar(BRANCHES_BAR, true, div(), cx).debug_selector(|| "git-branches-toolbar".into()).w(px(TOOLBAR_WIDTH)).h_full().flex_none().flex().flex_col().items_center().pt(px(5.)).overflow_hidden().border_r_1().border_color(self.git_line());
        let toggle = |icon: &str, title: &'static str, cx: &mut Context<Self>| self.git_button(BRANCHES_BAR, "git-branches-toggle", icon, title, (true, false), cx, |workbench, _, cx| workbench.show_branches_pane(!workbench.git.options.branches, cx));
        if !shown {
            return Some(bar.child(toggle("chevron-right", "Show Branches", cx)));
        }
        let idle = self.git.busy.is_none() && self.git.repository.is_some();
        let reference = self.git.selected_branch();
        let is_current = reference.is_some_and(|reference| self.git.refs.branch.as_ref() == Some(&reference.name));
        let has = reference.is_some();
        let can_update = reference.is_some_and(|reference| reference.upstream.is_some());
        let favorite = reference.is_some_and(|reference| self.git.branches.favorites.contains(&reference.name));
        let separator = || div().w(px(20.)).h(px(1.)).my(px(4.)).flex_none().bg(self.git_line());
        type Act = fn(&mut Workbench, String, &mut Window, &mut Context<Workbench>);
        let button = |id: &'static str, icon: &str, title: &'static str, state: (bool, bool), cx: &mut Context<Self>, act: Act| {
            self.git_button(BRANCHES_BAR, id, icon, title, state, cx, move |workbench, window, cx| {
                if let Some(name) = workbench.git.selected_reference() {
                    act(workbench, name, window, cx);
                }
            })
        };
        Some(
            bar.child(toggle("chevron-left", "Hide Branches", cx))
                .child(separator())
                .child(self.git_button(BRANCHES_BAR, "git-branch-new", "add", "New Branch...", (idle && self.git.refs.head.is_some(), false), cx, |workbench, window, cx| {
                    let start = workbench.git.selected_reference().and_then(|name| workbench.git.refs.get(&name).map(|reference| (reference.id, reference.short().to_owned())));
                    let start = start.or_else(|| workbench.git.refs.head.map(|head| (head, "HEAD".to_owned())));
                    if let Some((id, from)) = start {
                        workbench.new_git_branch(id, &from, window, cx);
                    }
                }))
                .child(button("git-branch-update", "arrow-down", "Update Selected", (idle && can_update, false), cx, |workbench, name, window, cx| workbench.update_git_branch(name, window, cx)))
                .child(button("git-branch-delete", "trash", "Delete Branch or Tag...", (idle && has && !is_current, false), cx, |workbench, name, window, cx| workbench.delete_git_reference(name, window, cx)))
                .child(button("git-branch-compare", "compare-changes", "Compare with Current", (has && !is_current, false), cx, |workbench, name, _, cx| workbench.compare_git_branch(name, cx)))
                .child(self.git_button(BRANCHES_BAR, "git-fetch", "repo-fetch", "Fetch All Remotes", (idle && !self.git.refs.remotes.is_empty(), false), cx, |workbench, window, cx| workbench.fetch_git_remotes(window, cx)))
                .child(button("git-branch-favorite", if favorite { "star-full" } else { "star-empty" }, "Mark or Unmark as Favorite", (has, favorite), cx, |workbench, name, _, cx| workbench.toggle_favorite_branch(&name, cx)))
                .child(button("git-branch-navigate", "target", "Navigate Log to Selected Branch Head", (has, false), cx, |workbench, name, _, cx| {
                    if let Some(id) = workbench.git.refs.get(&name).map(|reference| reference.id) {
                        workbench.reveal_commit(id, cx);
                    }
                }))
                .child(separator())
                .child(self.git_button(BRANCHES_BAR, "git-branches-expand", "expand-all", "Expand All", (true, false), cx, |workbench, _, cx| workbench.fold_branches(false, cx)))
                .child(self.git_button(BRANCHES_BAR, "git-branches-collapse", "collapse-all", "Collapse All", (true, false), cx, |workbench, _, cx| workbench.fold_branches(true, cx))),
        )
    }

    fn fold_branches(&mut self, collapse: bool, cx: &mut Context<Self>) {
        self.git.branches.folders_open |= self.git.branches.filter.query.is_empty();
        self.git.branches.folded().clear();
        self.git.build_branches();
        if collapse {
            let folders = self.git.branches.rows.iter().filter_map(|row| if let TreeItem::Folder { key, .. } = &row.item { Some(key.clone()) } else { None });
            *self.git.branches.folded() = folders.collect();
            self.git.build_branches();
        }
        cx.notify();
    }

    pub(super) fn branches_pane(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let filter = &self.git.branches.filter;
        let searching = !filter.query.is_empty();
        let mut search = div().flex_none().p(px(4.)).pb(px(6.)).overflow_hidden().debug_selector(|| "git-branches-search".into());
        if searching {
            let background = self.color("button.background");
            let foreground = self.color("button.foreground");
            let background = if self.theme.kind.is_high_contrast() || self.theme.kind.is_light() { background } else { color_mix(background, 0.58, self.color("panel.background")) };
            let total = self.git.refs.refs.len() + usize::from(self.git.refs.head.is_some());
            let summary = format!("Filtering {}/{total}", filter.matched);
            let header = self.action_bar(BRANCHES_BAR, true, div(), cx).h(px(24.)).px(px(4.)).flex().items_center().gap(px(6.)).text_size(px(12.)).text_color(foreground);
            let clear = self.git_link(BRANCHES_BAR, "git-branches-clear", "Clear Filter", cx, |workbench, window, cx| {
                workbench.edit_git_field(GitField::Branches, |input| input.set_value(String::new()), cx);
                window.focus(&workbench.git.branches_search.focus.clone(), cx);
            }).text_color(foreground).px(px(3.));
            search = search.bg(background).child(
                header.child(self.icon("filter-filled", 14., 13., foreground))
                    .child(div().flex_1().min_w_0().truncate().debug_selector(|| "git-branches-matched".into()).child(summary))
                    .child(clear),
            );
        }
        let search = search.child(self.git_search(GitField::Branches, "Branch or tag", Vec::new(), window, cx));
        let pane = div().h_full().min_w_0().overflow_hidden().flex().flex_col().child(search);
        let rows = self.git.branches.rows.len();
        if rows == 0 {
            return pane.child(self.git_message(if self.git.branches_search.input.value.trim().is_empty() { "" } else { "No matching branches or tags" }));
        }
        let focused = self.git.branches.focus.is_focused(window);
        let list = uniform_list("git-branch-rows", rows, cx.processor(move |workbench, range: Range<usize>, _, cx| range.map(|row| workbench.branch_row(row, focused, cx)).collect::<Vec<_>>())).track_scroll(&self.git.branches.scroll).size_full();
        let handle = self.git.branches.scroll.0.borrow().base_handle.clone();
        let tree = div()
            .id("git-branches")
            .debug_selector(|| "git-branches".into())
            .role(Role::Tree)
            .aria_label("Branches")
            .track_focus(&self.git.branches.focus)
            .relative()
            .flex_1()
            .min_h_0()
            .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "f10" && event.keystroke.modifiers.shift && let (Some(row), Some(name)) = (workbench.git.branches.selected_row, workbench.git.selected_reference()) {
                    cx.stop_propagation();
                    let list = workbench.git.branches.scroll.0.borrow().base_handle.clone();
                    let top = list.bounds().origin.y + list.offset().y + px(TREE_ROW * row as f32);
                    workbench.show_branch_menu(name, Bounds::new(point(list.bounds().origin.x + px(40.), top), gpui::size(px(0.), px(TREE_ROW))), window, cx);
                }
            }))
            .child(list)
            .children(self.high_contrast_list_outline(focused, self.git.branches.selected_row.is_some()))
            .child(self.scrollable_layer("git-branches", &handle, cx));
        pane.child(tree)
    }

    fn branch_row(&self, row: usize, list_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let git = &self.git;
        let (Some(entry), Some(name)) = (git.branches.rows.get(row), git.row_name(row)) else { return div().into_any_element() };
        let selected = git.branches.selected_row == Some(row);
        let foreground = match (selected, list_focused) {
            (true, true) => self.foreground_or("list.activeSelectionForeground"),
            (true, false) => self.foreground_or("list.inactiveSelectionForeground"),
            _ => self.color("foreground"),
        };
        let frame = self.git_tree_row("git-branch", row, entry.depth, selected, list_focused).role(Role::TreeItem)
            .pl(px(5. + 14. * entry.depth as f32)).text_color(foreground).overflow_hidden();
        let name = name.to_owned();
        let mut text = StyledText::new(entry.label.clone());
        if let Some(highlights) = git.branches.filter.highlights.get(&name) {
            let style = if self.theme.kind.is_high_contrast() {
                HighlightStyle { color: Some(self.color("list.highlightForeground").into()), font_weight: Some(gpui::FontWeight::BOLD), ..Default::default() }
            } else {
                let background = self.color("button.background");
                let background = if self.theme.kind.is_light() { background } else { color_mix(background, 0.68, self.color("panel.background")) };
                HighlightStyle { color: Some(self.color("button.foreground").into()), background_color: Some(background.into()), ..Default::default() }
            };
            text = text.with_highlights(highlights.iter().cloned().map(|hit| (hit, style)));
        }
        let label = div().ml(px(4.)).flex_1().min_w_0().truncate().child(text);
        let twistie = |icon: Option<&str>| match icon {
            Some(icon) => self.icon(icon, 18., 14., foreground),
            None => div().w(px(18.)).flex_none(),
        };
        let frame = match &entry.item {
            TreeItem::Folder { open, count, .. } => {
                let icon = match (entry.depth, entry.label.as_str()) {
                    (0, "Local") => "device-desktop",
                    (0, "Remote") => "cloud",
                    (0, "Tags") => "tag",
                    _ if *open => "folder-opened",
                    _ => "folder",
                };
                let heading = entry.depth == 0;
                let muted = if selected { foreground } else { self.color("descriptionForeground") };
                let count_color = if heading && !git.branches.filter.query.is_empty() && !selected { self.color("list.highlightForeground") } else { muted };
                frame.aria_label(format!("{}, {count}", entry.label)).aria_expanded(*open)
                    .when(heading, |row| row.border_t_1().border_color(self.git_line()).font_weight(gpui::FontWeight::SEMIBOLD))
                    .child(twistie(Some(if *open { "chevron-down" } else { "chevron-right" })))
                    .child(self.icon(icon, 16., 15., muted))
                    .child(label)
                    .child(div().ml(px(5.)).flex_none().text_size(px(12.)).text_color(count_color).child(count.to_string()))
            }
            TreeItem::Leaf(HEAD_LEAF) => frame.aria_label(entry.label.clone()).child(twistie(None)).child(label),
            TreeItem::Leaf(index) => {
                let reference = &git.refs.refs[*index];
                let current = git.refs.branch.as_ref() == Some(&reference.name);
                let (icon, color) = match (current, git.branches.favorites.contains(&reference.name), reference.kind) {
                    (true, ..) => ("tag", self.color("charts.yellow")),
                    (_, true, _) => ("star-full", self.color("charts.yellow")),
                    (.., RefKind::Tag) => ("tag", foreground),
                    _ => ("git-branch", foreground),
                };
                let tracking = git.tracking.get(&reference.name).copied().unwrap_or_default();
                let count = |icon: &str, count: u32, color: &str| (count > 0).then(|| {
                    let color = if selected { foreground } else { self.color(color) };
                    let value = if count > 99 { "99+".to_owned() } else { count.to_string() };
                    div().ml(px(5.)).flex_none().flex().items_center().text_size(px(12.)).text_color(color).child(value).child(self.icon(icon, 14., 12., color))
                });
                let mut aria = reference.short().to_owned();
                for (number, word) in [(tracking.incoming, "incoming"), (tracking.outgoing, "outgoing")].into_iter().filter(|(number, _)| *number > 0) {
                    aria.push_str(&format!(", {number} {word}"));
                }
                frame
                    .aria_label(aria)
                    .child(twistie(None))
                    .child(self.icon(icon, 16., 15., color))
                    .child(label)
                    .children(count("arrow-small-down", tracking.incoming, "charts.blue"))
                    .children(count("arrow-small-up", tracking.outgoing, "charts.green"))
                    .children(tracking.gone.then(|| div().ml(px(8.)).flex_none().text_size(px(12.)).text_color(self.color("descriptionForeground")).child("upstream is gone")))
            }
        };
        let folder = matches!(entry.item, TreeItem::Folder { .. });
        let menu_name = name.clone();
        frame
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                if workbench.git.row_name(row) != Some(name.as_str()) { return; }
                workbench.git.select_branch(Some(row));
                window.focus(&workbench.git.branches.focus.clone(), cx);
                match (folder, event.click_count()) {
                    (true, _) => workbench.toggle_branch_folder(&name, cx),
                    (false, 2) => workbench.show_branch_in_log(&name, cx),
                    _ => {}
                }
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                if workbench.git.row_name(row) != Some(menu_name.as_str()) { return; }
                workbench.git.select_branch(Some(row));
                window.focus(&workbench.git.branches.focus.clone(), cx);
                if let Some(name) = workbench.git.selected_reference() {
                    workbench.show_branch_menu(name, Bounds::new(event.position, Default::default()), window, cx);
                }
                cx.notify();
            }))
            .into_any_element()
    }

    fn toggle_branch_folder(&mut self, key: &str, cx: &mut Context<Self>) {
        let folded = self.git.branches.folded();
        if !folded.remove(key) {
            folded.insert(key.to_owned());
        }
        self.git.build_branches();
        cx.notify();
    }

    pub(super) fn show_branch_in_log(&mut self, name: &str, cx: &mut Context<Self>) {
        self.open_git_log(cx);
        let name = name.to_owned();
        self.filter_git_log(|filter| filter.revisions = Revisions::Refs(vec![name]), cx);
    }

    /// The commits of `name` that the current branch does not have.
    pub(super) fn compare_git_branch(&mut self, name: String, cx: &mut Context<Self>) {
        self.open_git_log(cx);
        self.filter_git_log(|filter| filter.revisions = Revisions::Compare { base: "HEAD".into(), head: name }, cx);
    }

    pub(super) fn branches_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let row = self.git.branches.selected_row;
        let page = (f32::from(self.git.branches.scroll.0.borrow().base_handle.bounds().size.height) / TREE_ROW).floor().max(1.) as usize;
        if let Some(target) = list_target(id, row, self.git.branches.rows.len(), page) {
            self.git.select_branch(Some(target));
            self.git.branches.scroll.scroll_to_item(target, ScrollStrategy::Nearest);
            cx.notify();
            return true;
        }
        let Some(row) = row else { return true };
        let Some(entry) = self.git.branches.rows.get(row) else { return true };
        match (id, entry.navigation().action(row, id), &entry.item) {
            (_, Some(TreeAction::Focus(target)), _) => {
                self.git.select_branch(Some(target));
                self.git.branches.scroll.scroll_to_item(target, ScrollStrategy::Nearest);
            }
            ("list.select", _, TreeItem::Folder { key, .. }) | (_, Some(TreeAction::Toggle), TreeItem::Folder { key, .. }) => {
                let key = key.clone();
                self.toggle_branch_folder(&key, cx);
            }
            ("list.select", _, TreeItem::Leaf(_)) => {
                if let Some(name) = self.git.branches.selected.clone() {
                    self.show_branch_in_log(&name, cx);
                }
            }
            ("list.clear", _, _) => self.git.select_branch(None),
            _ => {}
        }
        let _ = window;
        cx.notify();
        true
    }

    /// The menu of a branch or tag, `name` its full name.
    fn show_branch_menu(&mut self, name: String, anchor: Bounds<gpui::Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut items) = self.branch_menu_items(&name) else { return };
        items.extend([None, Some(self.favorite_menu_item(name))]);
        self.show_git_menu(items, anchor, window, cx);
    }

    pub(super) fn favorite_menu_item(&self, name: String) -> MenuItem {
        let title = if self.git.branches.favorites.contains(&name) { "Unmark as Favorite" } else { "Mark as Favorite" };
        MenuItem::new(title, move |workbench, _, cx| workbench.toggle_favorite_branch(&name, cx))
    }

    /// The menu's items but the favorite, which alone changes nothing in the repository or the log.
    pub(super) fn branch_menu_items(&self, name: &str) -> Option<Vec<Option<MenuItem>>> {
        let name = name.to_owned();
        let reference = self.git.refs.get(&name).cloned()?;
        let idle = self.git.busy.is_none();
        let current = self.git.refs.branch.clone();
        let is_current = current.as_ref() == Some(&name);
        let on = current.as_deref().map(crate::git_log::short_name).unwrap_or("HEAD").to_owned();
        let short = reference.short().to_owned();
        let local = reference.kind == RefKind::Local;
        type Act = fn(&mut Workbench, String, &mut Window, &mut Context<Workbench>);
        let item = |title: String, enabled: bool, act: Act| {
            let name = name.clone();
            Some(MenuItem::new(title, move |workbench, window, cx| act(workbench, name.clone(), window, cx)).enabled(enabled))
        };
        let (id, from) = (reference.id, short.clone());
        let mut items = Vec::new();
        items.extend((!is_current).then(|| item("Checkout".into(), idle, |workbench, name, window, cx| workbench.check_out_git_reference(name, window, cx))));
        items.push(Some(MenuItem::new(format!("New Branch from '{short}'..."), move |workbench, window, cx| workbench.new_git_branch(id, &from, window, cx)).enabled(idle)));
        if !is_current {
            if reference.kind != RefKind::Tag {
                items.push(item(format!("Checkout and Rebase onto '{on}'"), idle && current.is_some(), |workbench, name, window, cx| workbench.check_out_and_rebase_git_branch(name, window, cx)));
            }
            items.push(None);
            items.push(item(format!("Compare with '{on}'"), true, |workbench, name, _, cx| workbench.compare_git_branch(name, cx)));
        }
        items.push(item("Show in Log".into(), true, |workbench, name, _, cx| workbench.show_branch_in_log(&name, cx)));
        items.push(item("Show Diff with Working Tree".into(), true, |workbench, name, window, cx| {
            if let Some(id) = workbench.git.refs.get(&name).map(|reference| reference.id) {
                workbench.compare_commit_with_local(id, crate::git_log::short_name(&name).to_owned(), window, cx);
            }
        }));
        if !is_current {
            items.push(None);
            items.push(item(format!("Rebase '{on}' onto '{short}'"), idle && current.is_some(), |workbench, name, window, cx| workbench.rebase_git_branch_onto(name, window, cx)));
            items.push(item(format!("Merge '{short}' into '{on}'"), idle, |workbench, name, window, cx| workbench.merge_git_branch(name, window, cx)));
        }
        if local {
            items.push(None);
            items.push(item("Update".into(), idle && reference.upstream.is_some(), |workbench, name, window, cx| workbench.update_git_branch(name, window, cx)));
            items.push(item("Push...".into(), idle && !self.git.refs.remotes.is_empty(), |workbench, name, window, cx| workbench.push_git_branch(name, None, window, cx)));
            items.push(None);
            items.push(item("Rename...".into(), idle, |workbench, name, window, cx| workbench.rename_git_branch(name, window, cx)));
        }
        if !is_current {
            items.push(item("Delete...".into(), idle, |workbench, name, window, cx| workbench.delete_git_reference(name, window, cx)));
        }
        Some(items)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_log::{Oid, Ref, Refs};

    #[gpui::test]
    fn branch_filter_finds_scattered_letters_in_each_namespace(cx: &mut gpui::TestAppContext) {
        let mut git = cx.update(GitWindow::new);
        let id = Oid::parse(&"a".repeat(40)).unwrap();
        let refs = [
            (RefKind::Local, "refs/heads/demo/saturn-tool-demo"),
            (RefKind::Local, "refs/heads/demo/other"),
            (RefKind::Remote, "refs/remotes/origin/team/auto-test"),
            (RefKind::Tag, "refs/tags/audit-only"),
        ].map(|(kind, name)| Ref { name: name.into(), kind, id, upstream: None }).to_vec();
        git.refs = Refs { refs, ..Default::default() }.into();
        git.branches_search.input.set_value(" AuTo- ".into());
        git.build_branches();
        assert_eq!(git.branches.labels(), ["Local", "demo", "saturn-tool-demo", "Remote", "origin", "team", "auto-test"]);
        assert_eq!(git.branches.filter.matched, 2);
        assert!(matches!(git.branches.rows[0].item, TreeItem::Folder { count: 1, .. }));
        let hits = &git.branches.filter.highlights;
        assert_eq!(hits["refs/heads/demo/saturn-tool-demo"], [1..2, 3..4, 7..9, 11..12]);
        assert_eq!(hits["refs/remotes/origin/team/auto-test"].first(), Some(&(0..5)));
        assert!(!hits.contains_key("Remote/origin/team"));
        git.select_branch(Some(2));
        git.branches.folded().insert("Local".into());
        git.build_branches();
        assert_eq!(git.branches.filter.matched, 2);
        assert_eq!(git.selected_reference(), None);
        git.branches.folded().clear();
        git.build_branches();
        assert_eq!(git.selected_reference().as_deref(), Some("refs/heads/demo/saturn-tool-demo"));
        git.branches_search.input.set_value(String::new());
        git.build_branches();
        assert_eq!(git.branches.labels(), ["Local", "demo", "Remote", "origin", "Tags", "audit-only"], "folders start closed");
        git.branches.folded().insert("Local/demo".into());
        git.build_branches();
        assert_eq!(git.branches.labels(), ["Local", "demo", "saturn-tool-demo", "other", "Remote", "origin", "Tags", "audit-only"]);
        std::sync::Arc::make_mut(&mut git.refs).head = Some(id);
        git.branches_search.input.set_value("hd".into());
        git.build_branches();
        assert_eq!(git.branches.filter.highlights["HEAD"], [0..1, 3..4]);
    }

    #[test]
    fn a_match_across_folders_highlights_whole_unicode_characters() {
        let reference = Ref { name: "refs/heads/пример/ветка/дело🚀".into(), kind: RefKind::Local, id: Oid::parse(&"f".repeat(40)).unwrap(), upstream: None };
        let mut filter = BranchFilter { query: "Вт/Д🚀".into(), ..Default::default() };
        assert!(filter.include("Local", &reference, false));
        let highlighted = |key: &str, label: &str| filter.highlights[key].iter().map(|hit| &label[hit.clone()]).collect::<String>();
        assert_eq!(highlighted("Local/пример/ветка", "ветка"), "вт");
        assert_eq!(highlighted(&reference.name, "дело🚀"), "д🚀");
        let mut flat = BranchFilter { query: filter.query, ..Default::default() };
        assert!(flat.include("Local", &reference, true));
        let joined = flat.highlights[&reference.name].iter().map(|hit| &reference.short()[hit.clone()]).collect::<String>();
        assert_eq!(joined, "вт/д🚀");
    }
}
