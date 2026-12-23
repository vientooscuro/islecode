//! The folders of the Islands branch popover: Git's checkout list by the slashes of its names, one level at a time.
//! They are rows after the items' own, so an item keeps its index and the extension that owns the list never sees them.

use std::collections::HashSet;

use super::*;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct RefFolders {
    /// The checked out branch by its full name, first at the top level as in the branches pane of the Git window.
    current: String,
    /// The full names that stay at the top level after it.
    favorites: HashSet<String>,
    open: Option<Open>,
}

#[derive(Clone, Debug, PartialEq)]
struct Open {
    section: Option<String>,
    /// With its last slash.
    path: String,
}

/// The name of a branch or a tag in the label the Git extension gives it (`RefItem.label` of its commands.ts).
fn ref_name(label: &str) -> Option<&str> {
    let (icon, name) = label.strip_prefix("$(")?.split_once(") ")?;
    matches!(icon, "git-branch" | "cloud" | "tag" | "lock").then_some(name)
}

/// The full name of the branch or the tag in a label.
pub fn full_ref_name(label: &str) -> Option<String> {
    let name = ref_name(label)?;
    let group = if label.starts_with("$(cloud)") {
        "remotes"
    } else if label.starts_with("$(tag)") {
        "tags"
    } else {
        "heads"
    };
    Some(format!("refs/{group}/{name}"))
}

/// What one section shows: the checked out branch and the favorites, the folders, the rest, each in the order of the
/// items.
#[derive(Default)]
struct Level {
    first: Vec<usize>,
    folders: indexmap::IndexMap<String, (usize, usize)>,
    rest: Vec<usize>,
}

impl QuickInput {
    pub fn show_ref_folders(&mut self, current: &str, favorites: &HashSet<String>) {
        self.ref_folders = Some(RefFolders { current: format!("refs/heads/{current}"), favorites: favorites.clone(), open: None });
    }

    pub fn set_favorite_refs(&mut self, favorites: &HashSet<String>) {
        let Some(refs) = &mut self.ref_folders else { return };
        refs.favorites = favorites.clone();
        self.list_updates += 1;
        self.filter(&self.input_box.value.clone());
    }

    /// Whether the row's branch or tag is a favorite.
    pub fn favorite_ref(&self, row: &Row) -> bool {
        let Some(refs) = self.ref_folders.as_ref().filter(|refs| !refs.favorites.is_empty()) else { return false };
        full_ref_name(&row.item.label).is_some_and(|name| refs.favorites.contains(&name))
    }

    /// The path of the folder shown, with its last slash. Typing searches all names.
    pub fn open_ref_folder(&self) -> Option<&str> {
        let open = self.ref_folders.as_ref()?.open.as_ref()?;
        self.input_box.value.trim().is_empty().then_some(open.path.as_str())
    }

    /// Opens the folder at `row`; false for an item.
    pub fn enter_ref_folder(&mut self, row: usize) -> bool {
        let Some(entry) = self.rows.get(row) else { return false };
        let (Some(path), section) = (entry.folder.clone(), entry.section_label.clone()) else { return false };
        self.show_ref_folder(Some(Open { section, path }));
        self.focused = self.order.first().copied();
        self.on_focus_change();
        true
    }

    /// Goes to the parent of the shown folder, on the folder it leaves; false at the top level.
    pub fn leave_ref_folder(&mut self) -> bool {
        if self.open_ref_folder().is_none() {
            return false;
        }
        let Some(left) = self.ref_folders.as_mut().and_then(|refs| refs.open.take()) else { return false };
        let parent = left.path.trim_end_matches('/').rfind('/').map(|slash| left.path[..=slash].to_owned());
        self.show_ref_folder(parent.map(|path| Open { section: left.section.clone(), path }));
        let of_left = |row: &usize| self.rows[*row].folder.as_ref() == Some(&left.path) && self.rows[*row].section_label == left.section;
        self.focused = self.order.iter().copied().find(of_left).or(self.order.first().copied());
        self.on_focus_change();
        true
    }

    fn show_ref_folder(&mut self, open: Option<Open>) {
        if let Some(refs) = &mut self.ref_folders {
            refs.open = open;
        }
        self.focused = None;
        self.list_updates += 1;
        self.filter("");
    }

    pub(super) fn drop_ref_folders(&mut self) {
        if let Some(first) = self.rows.iter().position(|row| row.folder.is_some()) {
            Rc::make_mut(&mut self.rows).truncate(first);
        }
        if self.focused.is_some_and(|row| row >= self.rows.len()) {
            self.focused = None;
        }
    }

    /// Puts the items of `order` into folders: the top level, or the level of the open one.
    pub(super) fn group_refs(&mut self) {
        if self.can_select_many || self.rows.is_empty() {
            return;
        }
        let Some(refs) = self.ref_folders.as_mut() else { return };
        let inside = |row: &Row, open: &Open| row.section_label == open.section && ref_name(&row.item.label).is_some_and(|name| name.starts_with(&open.path));
        // The last branch of a folder can go while it is open.
        refs.open = refs.open.take().filter(|open| self.rows.iter().any(|row| inside(row, open)));
        let mut levels: Vec<(usize, Level)> = Vec::new();
        let rows = Rc::<Vec<Row>>::make_mut(&mut self.rows);
        for &index in self.order.iter() {
            let row = &mut rows[index];
            row.hidden = true;
            if refs.open.as_ref().is_some_and(|open| !inside(row, open)) {
                continue;
            }
            if levels.last().is_none_or(|(section, _)| *section != row.section) {
                levels.push((row.section, Level::default()));
            }
            let Some((_, level)) = levels.last_mut() else { continue };
            let name = ref_name(&row.item.label).unwrap_or_default();
            if refs.open.is_none() && let Some(full) = full_ref_name(&row.item.label) {
                let current = full == refs.current;
                if current || refs.favorites.contains(&full) {
                    level.first.insert(if current { 0 } else { level.first.len() }, index);
                    continue;
                }
            }
            let start = refs.open.as_ref().map_or(0, |open| open.path.len());
            match name[start..].find('/') {
                Some(slash) => {
                    let path = &name[..=start + slash];
                    if let Some((_, count)) = level.folders.get_mut(path) {
                        *count += 1;
                    } else {
                        level.folders.insert(path.to_owned(), (index, 1));
                    }
                }
                None => level.rest.push(index),
            }
        }
        let mut order = Vec::with_capacity(self.order.len());
        for (_, mut level) in levels {
            // They are in their folders too.
            for name in level.first.iter().filter_map(|index| ref_name(&rows[*index].item.label)) {
                if let Some(slash) = name.find('/')
                    && let Some((_, count)) = level.folders.get_mut(&name[..=slash])
                {
                    *count += 1;
                }
            }
            order.extend(level.first);
            for (path, (first, count)) in level.folders {
                order.push(rows.len());
                let like = &rows[first];
                let label = path.trim_end_matches('/').rsplit('/').next().unwrap_or_default().to_owned();
                let folder = Row {
                    item: Item { handle: -1, icon: Some("folder".into()), aria_label: Some(format!("{label}, folder, {count}").into()), label, description: Some(count.to_string()), ..Item::default() },
                    section: like.section,
                    section_label: like.section_label.clone(),
                    separator: None,
                    section_header: like.section_header.clone(),
                    header: None,
                    hidden: false,
                    label_highlights: Vec::new(),
                    description_highlights: Vec::new(),
                    detail_highlights: Vec::new(),
                    checked: false,
                    folder: Some(path),
                };
                rows.push(folder);
            }
            order.extend(level.rest);
        }
        for &index in &order {
            rows[index].hidden = false;
        }
        self.order = Rc::new(order);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkout() -> QuickInput {
        let mut input = QuickInput::new(1, Kind::QuickPick);
        input.show_ref_folders("story/app-20", &HashSet::new());
        let labels = [
            "Create new branch...",
            "---branches",
            "$(git-branch) story/app-20",
            "$(git-branch) story/app-1",
            "$(lock) main",
            "$(git-branch) codex/ui/tabs",
            "$(git-branch) story/old/a",
            "---remote branches",
            "$(cloud) origin/main",
            "$(cloud) origin/story/app-1",
        ];
        let entry = |(handle, label): (usize, &&str)| match label.strip_prefix("---") {
            Some(section) => Entry::Separator(Some(section.to_owned())),
            None => Entry::Item(Item { handle: handle as i64, label: label.to_string(), ..Item::default() }),
        };
        input.set_items(labels.iter().enumerate().map(entry).collect());
        input.show();
        input
    }

    /// A folder with its count, an item by its label, a section's first row after its name.
    fn shown(input: &QuickInput) -> Vec<String> {
        let line = |row: &usize| {
            let row = &input.rows[*row];
            let section = row.separator.as_ref().map(|name| format!("[{name}] ")).unwrap_or_default();
            match &row.folder {
                Some(path) => format!("{section}{path} {}", row.item.description.as_deref().unwrap_or_default()),
                None => format!("{section}{}", row.item.label),
            }
        };
        input.order.iter().map(line).collect()
    }

    fn at(input: &QuickInput, folder: &str) -> usize {
        *input.order.iter().find(|row| input.rows[**row].folder.as_deref() == Some(folder)).unwrap()
    }

    const TOP: [&str; 6] = [
        "Create new branch...",
        "[branches] $(git-branch) story/app-20",
        "story/ 3",
        "codex/ 1",
        "$(lock) main",
        "[remote branches] origin/ 2",
    ];

    #[test]
    fn branches_go_into_folders_one_level_at_a_time() {
        let mut input = checkout();
        assert_eq!(shown(&input), TOP);
        input.click_row(at(&input, "story/"));
        assert_eq!(shown(&input), ["[branches] story/old/ 1", "$(git-branch) story/app-20", "$(git-branch) story/app-1"]);
        assert_eq!(input.open_ref_folder(), Some("story/"));
        input.accept_from_ui();
        assert_eq!(shown(&input), ["[branches] $(git-branch) story/old/a"]);
        assert!(input.leave_ref_folder());
        assert_eq!(input.focused, Some(at(&input, "story/old/")), "back on the folder it left");
        assert!(input.leave_ref_folder());
        assert_eq!((shown(&input), input.focused), (TOP.map(str::to_owned).to_vec(), Some(at(&input, "story/"))));
        assert!(!input.leave_ref_folder());

        input.click_row(at(&input, "origin/"));
        assert_eq!(shown(&input), ["[remote branches] origin/story/ 1", "$(cloud) origin/main"]);
    }

    #[test]
    fn removing_a_favorite_cannot_accept_the_now_hidden_branch() {
        let mut input = checkout();
        input.set_favorite_refs(&HashSet::from(["refs/heads/story/app-1".to_owned()]));
        input.set_active_items(&[3]);
        assert_eq!(input.active_handles(), [3]);
        input.set_favorite_refs(&HashSet::new());
        assert!(input.active_handles().is_empty());
        input.accept_from_ui();
        assert!(input.selected_handles().is_empty());
    }

    #[test]
    fn the_extension_hears_of_items_only() {
        let mut input = checkout();
        input.events.clear();
        input.click_row(at(&input, "story/"));
        input.focus(Focus::First, 1);
        let accepted = |events: &[Event]| events.iter().any(|event| matches!(event, Event::Accept(_) | Event::ChangeSelection(_)));
        assert!(!accepted(&input.events), "a folder is no choice");
        assert!(input.events.iter().all(|event| !matches!(event, Event::ChangeActive(handles) if handles.contains(&-1))));
        input.focus(Focus::Last, 1);
        input.accept_from_ui();
        assert_eq!(input.events[input.events.len() - 2..], [Event::ChangeSelection(vec![3]), Event::Accept(false)]);
    }

    #[test]
    fn typing_searches_every_name_and_clearing_returns_to_the_folder() {
        let mut input = checkout();
        input.click_row(at(&input, "codex/"));
        input.set_value("app-1".into());
        assert_eq!(shown(&input), ["$(cloud) origin/story/app-1", "$(git-branch) story/app-1"]);
        assert_eq!(input.open_ref_folder(), None);
        assert!(!input.leave_ref_folder());
        input.set_value(String::new());
        assert_eq!(shown(&input), ["[branches] codex/ui/ 1"]);

        // Git gives the items again after each change of the text.
        input.set_items(input.items().to_vec());
        assert_eq!(shown(&input), ["[branches] codex/ui/ 1"]);
        let main = input.items().iter().filter(|entry| matches!(entry, Entry::Item(item) if item.label.contains("main"))).cloned().collect();
        input.set_items(main);
        assert_eq!(shown(&input), ["origin/ 1", "$(lock) main"], "the open folder is gone");
    }
}
