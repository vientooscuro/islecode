//! The Git tool window of the islands design, after IntelliJ IDEA's: the tabs Log, Console and Worktrees in the panel.
//! This file has the window, the log with its filters and the details; the branches are in `git_branches_view.rs`, and
//! what changes the repository in `git_actions.rs`. git runs on the background, in a trusted workspace only, and only
//! while the window shows.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use gpui::{AnyElement, Bounds, ClickEvent, Context, Div, FocusHandle, KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PathBuilder, Rgba, Role, ScrollStrategy, SharedString, Stateful, Task, UniformListScrollHandle, Window, canvas, div, point, prelude::*, px, uniform_list};
use serde_json::{Value, json};

use super::Workbench;
use super::empty_state::{EmptyAction, EmptyState};
use super::git_actions::Form;
use super::git_branches_view::{BranchesPane, Tree, TreeAction, TreeItem, TreeNavigation, tree};
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook, InputView};
use super::layout::Part;
use super::panel::PanelView;
use super::view_locations::is_generated_container;
use super::view_panes::SCM_HISTORY_VIEW;
use crate::commands::Outcome;
use crate::git_command::{GitLog, GitRunner};
use crate::git_log::actions::{Continuation, Place, Stopped, Worktree};
use crate::git_log::{self, ChangeKind, Commit, Details, FileChange, Filter, Graph, GraphRow, Half, Oid, PAGE, Query, RefKind, Refs, Repository, Revisions, Tracking};
use crate::input_box::InputBox;
use crate::quick_input::{Entry, Glyph, Item, Kind, Look, Popover, QuickInput};
use crate::theme::color_mix;

mod graph;
pub(super) use graph::GRAPH_SCROLL;
mod working;
pub(super) use working::WorkingScope;
#[cfg(test)]
pub(super) mod tests;

pub(super) const GIT_CONTAINER: &str = "rscode.panel.git";
pub(super) const GIT_VIEW: &str = "rscode.git.log";
const REFRESH: &str = "rscode.git.refresh";
pub(super) const LOG_ROW: f32 = 28.;
pub(super) const TREE_ROW: f32 = 24.;
const TOOLBAR_HEIGHT: f32 = 36.;
const AUTHOR_WIDTH: f32 = 138.;
const AUTHOR_NARROW: f32 = 110.;
/// Between the log's columns.
const COLUMN_GAP: f32 = 10.;
const DATE_WIDTH: f32 = 154.;
const DATE_NARROW: f32 = 124.;
const HASH_WIDTH: f32 = 80.;
pub(super) const TOOLBAR_WIDTH: f32 = 37.;
/// The log's width from which the panes beside it may have all they ask for, and the one they always leave it.
const LOG_ROOM: f32 = 900.;
const LOG_MINIMUM: f32 = 360.;
/// The log drops its author column below this width and its date below the next.
const AUTHOR_FROM: f32 = 540.;
const DATE_FROM: f32 = 460.;
const SEARCH_DELAY: Duration = Duration::from_millis(400);
const CHANGES_DELAY: Duration = Duration::from_millis(300);
/// The messages the details show of a selection, and the commits whose changes they join.
const DETAILS_SHOWN: usize = 10;
const JOINED_CHANGES: usize = 200;
const CONSOLE_LINES: usize = 20_000;
/// Set in a profile whose Graph is back from where the stripe's Git button used to move it.
const GRAPH_BACK_KEY: &str = "rscode.git.graphBack";
const OPTIONS_KEY: &str = "rscode.git.logOptions";

pub(super) const TABS_BAR: &str = "git-window-tabs";
const LOG_BAR: &str = "git-log-bar";
/// The empty state and its action bar.
const MESSAGE: &str = "git-window-message";
const FILES_BAR: &str = "git-files-bar";
const CONSOLE_BAR: &str = "git-console-bar";
const WORKTREES_BAR: &str = "git-worktrees-bar";
const STOPPED_BAR: &str = "git-stopped-bar";
pub(super) const BRANCHES_BAR: &str = "git-branches-bar";
pub(super) const FORM_BAR: &str = "git-form-bar";
const BARS: [&str; 8] = [TABS_BAR, LOG_BAR, FILES_BAR, CONSOLE_BAR, WORKTREES_BAR, STOPPED_BAR, BRANCHES_BAR, FORM_BAR];

/// The window's text fields.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GitField {
    Log,
    Branches,
    /// Reword and squash keep their own message.
    Message,
    Summary,
    Description,
}

pub(super) struct Field {
    pub input: InputBox,
    pub view: InputView,
    pub focus: FocusHandle,
}

impl Field {
    fn new(cx: &mut gpui::App) -> Field {
        Field { input: InputBox::default(), view: InputView::default(), focus: cx.focus_handle().tab_stop(true) }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Tab {
    Log,
    Console,
    Worktrees,
}

impl Tab {
    const ALL: [Tab; 3] = [Tab::Log, Tab::Console, Tab::Worktrees];

    fn label(self) -> &'static str {
        match self {
            Tab::Log => "Log",
            Tab::Console => "Console",
            Tab::Worktrees => "Worktrees",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Chip {
    Root,
    Branch,
    User,
    Date,
    Paths,
}

impl Chip {
    fn name(self) -> &'static str {
        match self {
            Chip::Root => "Root",
            Chip::Branch => "Branch",
            Chip::User => "User",
            Chip::Date => "Date",
            Chip::Paths => "Paths",
        }
    }
}

/// What the view options turn on and off, kept per workspace.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Options {
    author: bool,
    date: bool,
    hash: bool,
    tags: bool,
    labels_left: bool,
    highlight: bool,
    details: bool,
    pub(super) branches: bool,
    group_files: bool,
    branches_width: f32,
    details_width: f32,
    files_height: f32,
    /// The log's columns by `Sash`; zero follows the window.
    refs_width: f32,
    graph_width: f32,
    author_width: f32,
    date_width: f32,
    hash_width: f32,
}

impl Default for Options {
    fn default() -> Self {
        Options { author: false, date: false, hash: false, tags: true, labels_left: true, highlight: true, details: true, branches: true, group_files: true, branches_width: 0., details_width: 0., files_height: 210., refs_width: 0., graph_width: 0., author_width: 0., date_width: 0., hash_width: 0. }
    }
}

impl Options {
    fn load(stored: &Value) -> Options {
        let mut options = Options::default();
        for (key, value) in options.flags() {
            *value = stored[key].as_bool().unwrap_or(*value);
        }
        for (key, value) in options.sizes() {
            *value = stored[key].as_f64().map_or(*value, |size| size as f32);
        }
        options
    }

    fn store(mut self) -> String {
        let mut stored = serde_json::Map::new();
        stored.extend(self.flags().map(|(key, value)| (key.to_owned(), json!(*value))));
        stored.extend(self.sizes().map(|(key, value)| (key.to_owned(), json!(*value))));
        Value::Object(stored).to_string()
    }

    fn flags(&mut self) -> [(&'static str, &mut bool); 9] {
        [("author", &mut self.author), ("date", &mut self.date), ("hash", &mut self.hash), ("tags", &mut self.tags), ("labelsLeft", &mut self.labels_left), ("highlight", &mut self.highlight), ("details", &mut self.details), ("branches", &mut self.branches), ("groupFiles", &mut self.group_files)]
    }

    fn sizes(&mut self) -> [(&'static str, &mut f32); 8] {
        [("branchesWidth", &mut self.branches_width), ("detailsWidth", &mut self.details_width), ("filesHeight", &mut self.files_height), ("refsWidth", &mut self.refs_width), ("graphWidth", &mut self.graph_width), ("authorWidth", &mut self.author_width), ("dateWidth", &mut self.date_width), ("hashWidth", &mut self.hash_width)]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sash {
    Branches,
    Details,
    Files,
    Refs,
    Graph,
    Author,
    Date,
    Hash,
}

/// A reference label of a commit's row.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Label {
    text: SharedString,
    kind: RefKind,
}

/// What goes on from one page of the log to the next.
#[derive(Clone, Debug, Default)]
struct Walk {
    graph: Graph,
    /// The lane spacing is stable while scrolling, including pages with a single active line.
    lanes: u16,
    head_row: Option<usize>,
    /// The commits of HEAD's history that the rows have not reached.
    ahead: HashSet<Oid>,
}

#[derive(Default)]
struct Page {
    commits: Vec<Commit>,
    /// Empty while a filter leaves gaps that lines would lead into.
    graph: Vec<GraphRow>,
    /// Whether each commit is in the current branch.
    current: Vec<bool>,
    walk: Walk,
    more: bool,
}

fn page(repository: &Repository, query: &Query, graph: bool, skip: usize, count: usize, mut walk: Walk) -> Result<Page, crate::git_command::GitError> {
    let commits = query.load(repository, skip, count)?;
    let (mut rows, mut current) = (Vec::new(), Vec::new());
    if graph {
        rows.reserve_exact(commits.len());
        current.reserve_exact(commits.len());
        for commit in &commits {
            let row = walk.graph.row(commit.id, &commit.parents);
            walk.lanes = walk.lanes.max(row.width);
            let here = walk.ahead.remove(&commit.id);
            if here {
                walk.head_row.get_or_insert(skip + rows.len());
                walk.ahead.extend(commit.parents.iter().copied());
            }
            rows.push(row);
            current.push(here);
        }
    }
    Ok(Page { more: commits.len() == count, commits, graph: rows, current, walk })
}

struct Loaded {
    repository: Arc<Repository>,
    refs: Arc<Refs>,
    stopped: Option<Stopped>,
    /// `None` when nothing the log shows has changed.
    log: Option<(Arc<Query>, Page)>,
}

/// What the next reading is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Reload {
    /// The log is read again only if a reference moved.
    IfChanged,
    Log,
}

pub struct GitWindow {
    pub(super) tab: Tab,
    /// Every git command of the window, also the Commit window's.
    pub(super) console: Arc<GitLog>,
    console_lines: Vec<(bool, SharedString)>,
    console_last: u64,
    console_scroll: UniformListScrollHandle,
    /// The repository picked in the Root filter; else the active one.
    root: Option<PathBuf>,
    pub(super) shown_root: Option<PathBuf>,
    pub(super) repository: Option<Arc<Repository>>,
    pub(super) refs: Arc<Refs>,
    labels: HashMap<Oid, Vec<Label>>,
    pub(super) tracking: HashMap<String, Tracking>,
    stopped: Option<Stopped>,
    pub(super) filter: Filter,
    query: Option<Arc<Query>>,
    pub(super) log: LogRows,
    loading: bool,
    /// A reading asked for while another one runs.
    again: Option<Reload>,
    problem: Option<String>,
    /// Rises with every reading of the log; the answer to an older one is dropped.
    generation: u64,
    /// Rows, the newest commit first.
    pub(super) selected: BTreeSet<usize>,
    focused: Option<usize>,
    anchor: Option<usize>,
    /// A commit to select once its page is there.
    reveal: Option<Oid>,
    scroll: UniformListScrollHandle,
    graph_scroll: gpui::ScrollHandle,
    pub(super) list_focus: FocusHandle,
    search: Field,
    search_task: Option<Task<()>>,
    pub(super) branches_search: Field,
    pub(super) message: Field,
    working: working::Pane,
    pub(super) branches: BranchesPane,
    details: Vec<Details>,
    containing: Option<Vec<String>>,
    files: Vec<FileChange>,
    file_rows: Vec<Tree>,
    collapsed_files: HashSet<String>,
    file_focused: Option<usize>,
    files_focus: FocusHandle,
    files_scroll: UniformListScrollHandle,
    details_request: u64,
    worktrees: Vec<Worktree>,
    worktree_focused: Option<usize>,
    pub(super) form: Option<Form>,
    /// What runs now; one change at a time.
    pub(super) busy: Option<&'static str>,
    pub(super) undo: super::git_actions::UndoList,
    /// HEAD at the question whose answer runs now: the next git call refuses to run elsewhere.
    pub(super) asked: Option<Place>,
    pub(super) options: Options,
    options_loaded: bool,
    graph_checked: bool,
    sash: Option<(Sash, f32, f32)>,
    sash_hovered: Option<Sash>,
    watcher: Option<(PathBuf, files::watcher::Watcher, Task<()>)>,
}

#[derive(Default)]
pub(super) struct LogRows {
    pub(super) commits: Vec<Commit>,
    graph: Vec<GraphRow>,
    current: Vec<bool>,
    walk: Walk,
    more: bool,
}

impl GitWindow {
    pub fn new(cx: &mut gpui::App) -> Self {
        GitWindow {
            tab: Tab::Log,
            console: Arc::default(),
            console_lines: Vec::new(),
            console_last: 0,
            console_scroll: UniformListScrollHandle::new(),
            root: None,
            shown_root: None,
            repository: None,
            refs: Arc::default(),
            labels: HashMap::new(),
            tracking: HashMap::new(),
            stopped: None,
            filter: Filter::default(),
            query: None,
            log: LogRows::default(),
            loading: false,
            again: None,
            problem: None,
            generation: 0,
            selected: BTreeSet::new(),
            focused: None,
            anchor: None,
            reveal: None,
            scroll: UniformListScrollHandle::new(),
            graph_scroll: gpui::ScrollHandle::new(),
            list_focus: cx.focus_handle().tab_stop(true),
            search: Field::new(cx),
            search_task: None,
            branches_search: Field::new(cx),
            message: Field::new(cx),
            working: working::Pane::new(cx),
            branches: BranchesPane::new(cx),
            details: Vec::new(),
            containing: None,
            files: Vec::new(),
            file_rows: Vec::new(),
            collapsed_files: HashSet::new(),
            file_focused: None,
            files_focus: cx.focus_handle().tab_stop(true),
            files_scroll: UniformListScrollHandle::new(),
            details_request: 0,
            worktrees: Vec::new(),
            worktree_focused: None,
            form: None,
            busy: None,
            undo: Default::default(),
            asked: None,
            options: Options::default(),
            options_loaded: false,
            graph_checked: false,
            sash: None,
            sash_hovered: None,
            watcher: None,
        }
    }

    pub(super) fn field(&self, field: GitField) -> &Field {
        match field {
            GitField::Log => &self.search,
            GitField::Branches => &self.branches_search,
            GitField::Message => &self.message,
            GitField::Summary => &self.working.summary,
            GitField::Description => &self.working.description,
        }
    }

    pub(super) fn field_mut(&mut self, field: GitField) -> &mut Field {
        match field {
            GitField::Log => &mut self.search,
            GitField::Branches => &mut self.branches_search,
            GitField::Message => &mut self.message,
            GitField::Summary => &mut self.working.summary,
            GitField::Description => &mut self.working.description,
        }
    }

    /// The selected commits, newest first.
    pub(super) fn selection(&self) -> Vec<Oid> {
        self.selected.iter().filter_map(|row| self.log.commits.get(*row)).map(|commit| commit.id).collect()
    }

    pub(super) fn shown_root(&self) -> Option<PathBuf> {
        self.shown_root.clone()
    }

    /// The repository and HEAD as the window shows them.
    pub(super) fn place(&self) -> (Option<PathBuf>, Place) {
        (self.shown_root.clone(), Place { branch: self.refs.branch.clone(), head: self.refs.head })
    }

    pub(super) fn worktree(&self, row: usize) -> Option<&Worktree> {
        self.worktrees.get(row)
    }

    fn set_refs(&mut self, refs: Arc<Refs>) {
        self.labels = labels(&refs, self.options.tags);
        self.refs = refs;
        self.build_branches();
    }

    pub(super) fn build_files(&mut self) {
        let names: Vec<(usize, &str)> = self.files.iter().enumerate().map(|(index, file)| (index, file.path())).collect();
        self.file_rows = match self.options.group_files {
            true => tree(&names, true, "", 0, &|key| !self.collapsed_files.contains(key)),
            false => names.iter().map(|(index, name)| Tree { depth: 0, parent: 0, item: TreeItem::Leaf(*index), label: (*name).to_owned() }).collect(),
        };
    }
}

/// The labels of each commit with references. A branch and its counterparts of the same name on remotes share one, as
/// `origin & master`.
fn labels(refs: &Refs, tags: bool) -> HashMap<Oid, Vec<Label>> {
    let mut labels = HashMap::new();
    for (id, at) in refs.by_commit() {
        let of = |kind: RefKind| at.iter().map(|index| &refs.refs[*index]).filter(move |reference| reference.kind == kind);
        let mut joined = HashSet::new();
        let mut here = Vec::new();
        for local in of(RefKind::Local) {
            let mut text = String::new();
            for remote in of(RefKind::Remote) {
                if let Some((name, branch)) = git_log::split_remote(&refs.remotes, &remote.name).filter(|(_, branch)| *branch == local.short()) {
                    text.push_str(name);
                    text.push_str(" & ");
                    joined.insert((name, branch));
                }
            }
            text.push_str(local.short());
            let label = Label { text: text.into(), kind: RefKind::Local };
            if refs.branch.as_ref() == Some(&local.name) {
                here.insert(0, label);
            } else {
                here.push(label);
            }
        }
        here.extend(of(RefKind::Remote).filter(|remote| git_log::split_remote(&refs.remotes, &remote.name).is_none_or(|name| !joined.contains(&name))).map(|remote| Label { text: remote.short().to_owned().into(), kind: RefKind::Remote }));
        here.extend(of(RefKind::Tag).filter(|_| tags).map(|tag| Label { text: tag.short().to_owned().into(), kind: RefKind::Tag }));
        if !here.is_empty() {
            labels.insert(id, here);
        }
    }
    if let Some(head) = refs.head.filter(|_| refs.branch.is_none()) {
        labels.entry(head).or_default().insert(0, Label { text: "HEAD".into(), kind: RefKind::Tag });
    }
    labels
}

pub(super) fn date_text(time: i64, format: &str) -> String {
    chrono::DateTime::from_timestamp(time, 0).map_or_else(String::new, |time| time.with_timezone(&chrono::Local).format(format).to_string())
}

/// Local midnight at the start of `day`, `days` later, in unix seconds.
pub(super) fn day_start(day: &str, days: u64) -> Option<i64> {
    let day = chrono::NaiveDate::parse_from_str(day.trim(), "%Y-%m-%d").ok()?.checked_add_days(chrono::Days::new(days))?;
    Some(day.and_hms_opt(0, 0, 0)?.and_local_timezone(chrono::Local).earliest()?.timestamp())
}

impl Workbench {
    pub(super) fn register_git_window(&mut self) {
        self.register_panel_view(PanelView {
            id: GIT_CONTAINER,
            view_id: GIT_VIEW,
            title: "Git",
            open: |workbench, window, cx| {
                workbench.show_view_container(GIT_CONTAINER, cx);
                window.focus(&workbench.git.list_focus.clone(), cx);
            },
            render: |workbench, window, cx| workbench.git_window(window, cx),
            actions: |_, _, _| div().into_any_element(),
            visible: |workbench| workbench.islands_design(),
            badge: |_| None,
        });
        self.commands.register(REFRESH, |workbench, _, window, cx| {
            // Hidden it has nothing to refresh, and reads everything anew when it shows.
            if !workbench.git_window_visible() && workbench.islands_design() {
                return workbench.execute_command("rscode.git.log.focus", Vec::new(), window, cx);
            }
            workbench.refresh_git_window(Reload::Log, cx);
            Outcome::done()
        });
        self.register_git_actions();
    }

    pub(super) fn git_window_visible(&self) -> bool {
        self.islands_design() && self.panel_view_visible(GIT_CONTAINER)
    }

    /// The repositories the git extension found.
    fn git_roots(&self) -> Vec<PathBuf> {
        let file = |provider: &crate::scm::Provider| super::host_requests::uri_parts(&provider.root_uri).ok().map(|(_, root)| root);
        self.scm.model.providers.iter().filter(|provider| provider.id == "git" && provider.root_uri["scheme"] == "file").filter_map(file).collect()
    }

    /// Before this tool window existed the stripe's Git button moved upstream's Graph into a container of its own in the
    /// panel. It goes back to Source Control once; where the user puts it after that it stays.
    fn return_graph(&mut self, cx: &mut Context<Self>) {
        self.git.graph_checked = true;
        if self.profile_storage.lock().unwrap().get(GRAPH_BACK_KEY).is_some() {
            return;
        }
        let Some(view) = self.movable_view(SCM_HISTORY_VIEW) else { return };
        let container = self.view_container(&view);
        if is_generated_container(container) && self.container_location(container) == Part::Panel && self.views_in(container).len() == 1 {
            self.move_view_to_container(SCM_HISTORY_VIEW, view.default_container, cx);
        }
        self.profile_storage.lock().unwrap().set(GRAPH_BACK_KEY, "true".to_owned());
    }

    /// Runs on each draw of the window: the log of the shown repository loads once the tool window shows it.
    pub(super) fn update_git_window(&mut self, cx: &mut Context<Self>) {
        if !self.git.graph_checked && self.islands_design() {
            self.return_graph(cx);
        }
        if !self.git_window_visible() || !self.workspace_trust.is_trusted() {
            self.git.watcher = None;
            return;
        }
        self.load_git_options();
        let roots = self.git_roots();
        let active = self.active_scm_provider().filter(|provider| provider.id == "git").and_then(|provider| super::host_requests::uri_parts(&provider.root_uri).ok()).map(|(_, root)| root);
        let root = self.git.root.clone().filter(|root| roots.contains(root)).or(self.git.shown_root.clone().filter(|root| roots.contains(root))).or(active).or_else(|| roots.first().cloned());
        if self.git.shown_root != root {
            self.switch_git_root(root, cx);
            self.refresh_git_window(Reload::Log, cx);
        } else if self.git.watcher.is_none() && self.git.repository.is_some() {
            // Shown again: the references may have moved meanwhile.
            self.watch_git_references(cx);
            self.refresh_git_window(Reload::IfChanged, cx);
        }
    }

    pub(super) fn load_git_options(&mut self) {
        if self.git.options_loaded {
            return;
        }
        self.git.options_loaded = true;
        let stored = self.workspace_storage.lock().unwrap().get(OPTIONS_KEY).and_then(|stored| serde_json::from_str(stored).ok()).unwrap_or(Value::Null);
        self.git.options = Options::load(&stored);
        self.load_favorite_branches();
    }

    fn switch_git_root(&mut self, root: Option<PathBuf>, cx: &mut Context<Self>) {
        self.forget_message(super::agent_message::MessagePlace::Working);
        let git = &mut self.git;
        git.working.switch_root(git.shown_root.as_ref(), root.as_ref(), cx);
        git.shown_root = root;
        git.generation += 1;
        git.repository = None;
        git.query = None;
        git.loading = false;
        git.again = None;
        git.problem = None;
        git.stopped = None;
        git.form = None;
        git.tracking.clear();
        git.worktrees.clear();
        git.log = LogRows::default();
        git.graph_scroll.set_offset(Default::default());
        git.filter = Filter { topological: git.filter.topological, ..Filter::default() };
        git.search.input.set_value(String::new());
        git.set_refs(Arc::default());
        git.watcher = None;
        self.select_commits(BTreeSet::new(), cx);
    }

    /// Shows the log, for what a branch menu outside the window shows there.
    pub(super) fn open_git_log(&mut self, cx: &mut Context<Self>) {
        if !self.git_window_visible() {
            self.show_view_container(GIT_CONTAINER, cx);
            self.show_git_tab(Tab::Log, cx);
        }
    }

    /// Reads the references of the repository Source Control has active, and gives the window that repository, hidden
    /// or not: what `run` starts acts on it. The log of a hidden window loads when it shows.
    pub(super) fn with_active_git_references(&mut self, window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        let active = self.active_scm_provider().filter(|provider| provider.id == "git").and_then(|provider| super::host_requests::uri_parts(&provider.root_uri).ok());
        let Some((_, root)) = active else { return };
        self.load_git_options();
        if self.git.shown_root.as_ref() != Some(&root) {
            self.git.root = Some(root.clone());
            self.switch_git_root(Some(root.clone()), cx);
        }
        let (known, program, console) = (self.git.repository.clone(), self.git_program(), self.git.console.clone());
        let asked = root.clone();
        let answer = cx.background_executor().spawn(async move {
            let repository = match known {
                Some(repository) => repository,
                None => Arc::new(Repository::open(GitRunner::new(program, root, console))?),
            };
            let refs = Refs::load(&repository)?;
            Ok::<_, crate::git_command::GitError>((repository, refs))
        });
        cx.spawn_in(window, async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                let git = &mut workbench.git;
                if git.shown_root.as_ref() != Some(&asked) {
                    return;
                }
                match answer {
                    Err(error) => return workbench.notify_error(error.message),
                    Ok((repository, refs)) => {
                        git.repository.get_or_insert(repository);
                        if *git.refs != refs {
                            git.set_refs(Arc::new(refs));
                            // The log is of the old references.
                            git.query = None;
                            workbench.refresh_git_window(Reload::Log, cx);
                        }
                    }
                }
                run(workbench, window, cx);
            });
        })
        .detach();
    }

    /// Follows the files git keeps its references and stopped operations in.
    fn watch_git_references(&mut self, cx: &mut Context<Self>) {
        let Some(repository) = self.git.repository.clone() else { return };
        let (sender, mut receiver) = futures::channel::mpsc::unbounded();
        let relevant = |path: &std::path::Path| path.extension().is_none_or(|extension| extension != "lock");
        let started = files::watcher::Watcher::new(move |changes| {
            if changes.iter().any(|change| relevant(&change.path)) {
                let _ = sender.unbounded_send(());
            }
        });
        let Ok(mut watcher) = started else { return };
        // A test's scheduler does not know the watcher's thread; tests call the refresh.
        if !cfg!(test) {
            let folders = [(&repository.git_dir, "", false), (&repository.common_dir, "", false), (&repository.common_dir, "refs", true), (&repository.common_dir, "reftable", false)];
            for (id, (folder, name, recursive)) in folders.into_iter().enumerate() {
                let path = folder.join(name);
                if path.is_dir() && (id != 1 || repository.git_dir != repository.common_dir) {
                    let _ = watcher.watch(id as u64, &path, recursive, &[]);
                }
            }
        }
        let task = cx.spawn(async move |workbench, cx| {
            use futures::StreamExt;
            while receiver.next().await.is_some() {
                cx.background_executor().timer(CHANGES_DELAY).await;
                while receiver.try_recv().is_ok() {}
                if workbench.update(cx, |workbench, cx| workbench.refresh_git_window(Reload::IfChanged, cx)).is_err() {
                    return;
                }
            }
        });
        self.git.watcher = Some((repository.git.root.clone(), watcher, task));
    }

    /// Reads the references and, as `reload` says, the log again. The rows, their scroll position and the selection stay
    /// until the answer comes and then follow their commits.
    pub(super) fn refresh_git_window(&mut self, reload: Reload, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() || !self.git_window_visible() {
            return;
        }
        let program = self.git_program();
        let git = &mut self.git;
        let Some(root) = git.shown_root.clone() else { return };
        if git.loading && reload == Reload::IfChanged {
            git.again = git.again.max(Some(reload));
            return;
        }
        git.generation += 1;
        git.loading = true;
        // The rows are the filter's own: not while another one waits for its answer, or failed.
        let same = git.query.as_deref().is_some_and(|query| *query.filter() == git.filter);
        let count = if same { git.log.commits.len().max(PAGE) } else { PAGE };
        let (generation, filter) = (git.generation, git.filter.clone());
        let known = git.repository.clone();
        let before = (reload == Reload::IfChanged && same).then(|| git.refs.clone());
        let console = git.console.clone();
        let answer = cx.background_executor().spawn(async move {
            let repository = match known {
                Some(repository) => repository,
                None => Arc::new(Repository::open(GitRunner::new(program, root, console))?),
            };
            let refs = Refs::load(&repository)?;
            let stopped = repository.stopped()?;
            if let Some(old) = before.filter(|old| **old == refs) {
                return Ok(Loaded { repository, refs: old, stopped, log: None });
            }
            let graph = !filter.hides_commits();
            let walk = Walk { ahead: refs.head.into_iter().collect(), ..Walk::default() };
            let query = Query::new(&refs, filter);
            let page = page(&repository, &query, graph, 0, count, walk)?;
            Ok(Loaded { repository, refs: Arc::new(refs), stopped, log: Some((Arc::new(query), page)) })
        });
        cx.spawn(async move |workbench, cx| {
            let answer: Result<Loaded, crate::git_command::GitError> = answer.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.git.generation == generation {
                    workbench.apply_git_log(answer, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn apply_git_log(&mut self, answer: Result<Loaded, crate::git_command::GitError>, cx: &mut Context<Self>) {
        let git = &mut self.git;
        git.loading = false;
        let again = git.again.take();
        let mut moved = false;
        match answer {
            Err(error) => {
                git.problem = Some(error.message);
                git.reveal = None;
            }
            Ok(loaded) => {
                git.problem = None;
                git.stopped = loaded.stopped;
                git.repository = Some(loaded.repository);
                if let Some((query, page)) = loaded.log {
                    moved = git.refs != loaded.refs || git.query.is_none();
                    git.set_refs(loaded.refs);
                    let filtered = git.query.as_deref().is_some_and(|old| old.filter() != query.filter());
                    git.query = Some(query);
                    let top = git.scroll.0.borrow().base_handle.offset();
                    let row = (-f32::from(top.y) / LOG_ROW).floor().max(0.) as usize;
                    let anchor = git.log.commits.get(row).filter(|_| row > 0 && !filtered).map(|commit| commit.id);
                    let selected: Vec<Oid> = git.selection();
                    let focused = git.focused.and_then(|row| git.log.commits.get(row)).map(|commit| commit.id);
                    let Page { commits, graph, current, walk, more } = page;
                    let old = std::mem::replace(&mut git.log, LogRows { commits, graph, current, walk, more });
                    // Freeing 100,000 commits takes longer than a frame.
                    cx.background_executor().spawn(async move { drop(old) }).detach();
                    let mut wanted: HashSet<Oid> = selected.iter().copied().chain(anchor).chain(focused).collect();
                    let mut rows = HashMap::new();
                    for (row, commit) in git.log.commits.iter().enumerate() {
                        if wanted.is_empty() {
                            break;
                        }
                        if wanted.remove(&commit.id) {
                            rows.insert(commit.id, row);
                        }
                    }
                    match anchor.and_then(|id| rows.get(&id)) {
                        Some(now) => git.scroll.0.borrow().base_handle.set_offset(point(top.x, top.y - px((*now as f32 - row as f32) * LOG_ROW))),
                        None if filtered => git.scroll.scroll_to_item(0, ScrollStrategy::Top),
                        None => {}
                    }
                    git.focused = focused.and_then(|id| rows.get(&id).copied());
                    git.anchor = git.focused;
                    let now: BTreeSet<usize> = selected.iter().filter_map(|id| rows.get(id).copied()).collect();
                    match now.len() == selected.len() {
                        true => git.selected = now,
                        false => self.select_commits(now, cx),
                    }
                }
            }
        }
        self.load_working_copy(false, cx);
        if moved {
            self.load_git_tracking(cx);
            if self.git.tab == Tab::Worktrees {
                self.load_worktrees(cx);
            }
        }
        if self.git.watcher.is_none() {
            self.watch_git_references(cx);
        }
        if let Some(reload) = again {
            self.refresh_git_window(reload, cx);
        }
        self.continue_git_reveal(cx);
        cx.notify();
    }

    fn load_git_tracking(&mut self, cx: &mut Context<Self>) {
        let Some(repository) = self.git.repository.clone() else { return };
        let refs = self.git.refs.clone();
        let answer = cx.background_executor().spawn(async move { git_log::tracking(&repository) });
        cx.spawn(async move |workbench, cx| {
            let Ok(tracking) = answer.await else { return };
            let _ = workbench.update(cx, |workbench, cx| {
                if Arc::ptr_eq(&workbench.git.refs, &refs) {
                    workbench.git.tracking = tracking;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// The next page, as long as the log was.
    fn load_more_commits(&mut self, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let git = &mut self.git;
        let (Some(repository), Some(query), false, true) = (git.repository.clone(), git.query.clone(), git.loading, git.log.more && trusted) else { return };
        git.loading = true;
        let (generation, skip, graph) = (git.generation, git.log.commits.len(), !git.filter.hides_commits());
        let walk = git.log.walk.clone();
        let answer = cx.background_executor().spawn(async move { page(&repository, &query, graph, skip, skip.clamp(PAGE, git_log::CHUNK), walk) });
        cx.spawn(async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update(cx, |workbench, cx| {
                let git = &mut workbench.git;
                if git.generation != generation {
                    return;
                }
                git.loading = false;
                match answer {
                    Ok(page) => {
                        let Page { commits, graph, current, walk, more } = page;
                        git.log.commits.extend(commits);
                        git.log.graph.extend(graph);
                        git.log.current.extend(current);
                        (git.log.walk, git.log.more) = (walk, more);
                    }
                    Err(error) => (git.problem, git.log.more) = (Some(error.message), false),
                }
                if let Some(reload) = workbench.git.again.take() {
                    workbench.refresh_git_window(reload, cx);
                }
                workbench.continue_git_reveal(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn filter_git_log(&mut self, change: impl FnOnce(&mut Filter), cx: &mut Context<Self>) {
        let git = &mut self.git;
        git.search_task = None;
        let before = git.filter.clone();
        change(&mut git.filter);
        git.filter.text = git.search.input.value.trim().to_owned();
        if git.filter != before {
            self.refresh_git_window(Reload::Log, cx);
        }
        cx.notify();
    }

    fn clear_git_filters(&mut self, cx: &mut Context<Self>) {
        self.git.search.input.set_value(String::new());
        self.filter_git_log(|filter| *filter = Filter { regex: filter.regex, match_case: filter.match_case, topological: filter.topological, ..Filter::default() }, cx);
    }

    /// A text field of the window changed. The log waits for a pause in the typing, the branches do not.
    pub(super) fn edit_git_field(&mut self, field: GitField, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let input = &mut self.git.field_mut(field).input;
        let before = input.value.clone();
        edit(input);
        let changed = input.value != before;
        cx.notify();
        match field {
            GitField::Branches if changed => self.git.build_branches(),
            GitField::Summary | GitField::Description if changed => self.git.working.pinned = true,
            GitField::Log if changed => {
                self.git.search_task = Some(cx.spawn(async move |workbench, cx| {
                    cx.background_executor().timer(SEARCH_DELAY).await;
                    let _ = workbench.update(cx, |workbench, cx| workbench.filter_git_log(|_| {}, cx));
                }));
            }
            _ => {}
        }
    }

    pub(super) fn select_commits(&mut self, rows: BTreeSet<usize>, cx: &mut Context<Self>) {
        self.git.selected = rows;
        self.load_commit_details(cx);
        cx.notify();
    }

    /// Reads what the details pane shows of the selection; the pane keeps the last commit until the answer comes.
    fn load_commit_details(&mut self, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let git = &mut self.git;
        git.details_request += 1;
        let (request, ids) = (git.details_request, git.selection());
        let (Some(repository), false, true) = (git.repository.clone(), ids.is_empty(), trusted) else {
            git.details.clear();
            git.containing = None;
            git.files.clear();
            git.file_focused = None;
            return git.build_files();
        };
        cx.spawn(async move |workbench, cx| {
            // A held arrow key goes through commits faster than git answers.
            cx.background_executor().timer(Duration::from_millis(40)).await;
            if !workbench.read_with(cx, |workbench, _| workbench.git.details_request == request).unwrap_or(false) {
                return;
            }
            let read = repository.clone();
            let (single, all) = (ids[0], ids.len() == 1);
            let answer = cx.background_executor().spawn(async move {
                let details: Vec<Details> = ids.iter().take(DETAILS_SHOWN).filter_map(|id| git_log::details(&read, *id).ok()).collect();
                (details, git_log::changed_files(&read, &ids[..ids.len().min(JOINED_CHANGES)]))
            });
            let (details, files) = answer.await;
            let current = workbench.update(cx, |workbench, cx| {
                let git = &mut workbench.git;
                if git.details_request != request {
                    return false;
                }
                git.details = details;
                git.containing = None;
                git.files = files.unwrap_or_default();
                git.file_focused = None;
                git.files_scroll.scroll_to_item(0, ScrollStrategy::Top);
                git.build_files();
                cx.notify();
                all
            });
            if !current.unwrap_or(false) {
                return;
            }
            // Walks the whole history, so it comes after the rest.
            let containing = cx.background_executor().spawn(async move { git_log::containing(&repository, single).unwrap_or_default() }).await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.git.details_request == request {
                    workbench.git.containing = Some(containing.iter().map(|name| git_log::short_name(name).to_owned()).collect());
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Selects the commit and scrolls to it, loading pages until it is there.
    pub(super) fn reveal_commit(&mut self, id: Oid, cx: &mut Context<Self>) {
        self.git.reveal = Some(id);
        self.git.tab = Tab::Log;
        if !self.git.loading {
            self.continue_git_reveal(cx);
        }
        cx.notify();
    }

    fn continue_git_reveal(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.git.reveal else { return };
        if let Some(row) = self.git.log.commits.iter().position(|commit| commit.id == id) {
            self.git.reveal = None;
            (self.git.focused, self.git.anchor) = (Some(row), Some(row));
            self.git.scroll.scroll_to_item(row, ScrollStrategy::Center);
            self.select_commits(BTreeSet::from([row]), cx);
        } else if self.git.log.more {
            self.load_more_commits(cx);
        } else if !self.git.loading {
            self.git.reveal = None;
            self.notify_warning(format!("Commit {} is not in the log with its current filters.", id.short()));
        }
    }

    pub(super) fn git_window_focused(&self, bar: Option<&str>, window: &Window) -> bool {
        let git = &self.git;
        bar.is_some_and(|bar| BARS.contains(&bar)) || [&git.list_focus, &git.files_focus, &git.branches.focus, &git.search.focus, &git.branches_search.focus, &git.message.focus, &git.working.summary.focus, &git.working.description.focus].into_iter().any(|focus| focus.is_focused(window))
    }

    pub(super) fn git_window_context(&self, window: &Window, context: &mut crate::contextkey::KeyContext) {
        let git = &self.git;
        if [&git.search, &git.branches_search, &git.message, &git.working.summary, &git.working.description].into_iter().any(|field| field.focus.is_focused(window)) {
            for key in ["inputFocus", "inputBoxFocus", "panelFocus"] {
                context.insert(key.into(), json!(true));
            }
        }
        if [&git.list_focus, &git.files_focus, &git.branches.focus].into_iter().any(|focus| focus.is_focused(window)) {
            for key in ["listFocus", "panelFocus", "rscode.gitWindowFocus"] {
                context.insert(key.into(), json!(true));
            }
        }
        let navigation = if git.files_focus.is_focused(window) {
            if git.working_visible() { git.working.navigation() } else { git.file_focused.and_then(|row| git.file_rows.get(row)).map(Tree::navigation) }
        } else if git.branches.focus.is_focused(window) {
            git.branches.navigation()
        } else {
            None
        };
        if let Some(navigation) = navigation {
            navigation.context(context);
        }
    }

    /// listCommands.ts on the window's lists; false for another list's command.
    pub(super) fn git_window_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.git.branches.focus.is_focused(window) {
            return self.branches_list_command(id, window, cx);
        }
        let files = self.git.files_focus.is_focused(window);
        if files && self.git.working_visible() {
            return self.working_list_command(id, window, cx);
        }
        if !files && !self.git.list_focus.is_focused(window) {
            return false;
        }
        if !files && self.rebase_list_command(id, cx) {
            return true;
        }
        let git = &self.git;
        let (count, focus, scroll, row_height) = match files {
            true => (git.file_rows.len(), git.file_focused, &git.files_scroll, TREE_ROW),
            false => (git.log.commits.len(), git.focused, &git.scroll, LOG_ROW),
        };
        let page = (f32::from(scroll.0.borrow().base_handle.bounds().size.height) / row_height).floor().max(1.) as usize;
        let Some(target) = list_target(id, focus, count, page) else {
            match (id, files, focus) {
                ("list.select", true, Some(row)) => self.open_file_row(row, window, cx),
                ("list.expand" | "list.collapse" | "list.toggleExpand", true, Some(row)) => {
                    match git.file_rows.get(row).and_then(|entry| entry.navigation().action(row, id)) {
                        Some(TreeAction::Focus(target)) => {
                            self.git.file_focused = Some(target);
                            self.git.files_scroll.scroll_to_item(target, ScrollStrategy::Nearest);
                            cx.notify();
                        }
                        Some(TreeAction::Toggle) => self.toggle_file_folder(row, cx),
                        None => {}
                    }
                }
                ("list.clear", false, _) => {
                    (self.git.focused, self.git.anchor) = (None, None);
                    self.select_commits(BTreeSet::new(), cx);
                }
                _ => {}
            }
            return true;
        };
        scroll.scroll_to_item(target, ScrollStrategy::Nearest);
        if files {
            self.git.file_focused = Some(target);
            cx.notify();
        } else {
            self.focus_commit(target, id.starts_with("list.expandSelection"), false, cx);
        }
        true
    }

    fn focus_commit(&mut self, row: usize, extend: bool, toggle: bool, cx: &mut Context<Self>) {
        let git = &mut self.git;
        git.focused = Some(row);
        let rows = match (extend, git.anchor) {
            (true, Some(anchor)) => (anchor.min(row)..=anchor.max(row)).collect(),
            _ => {
                git.anchor = Some(row);
                let mut rows = if toggle { git.selected.clone() } else { BTreeSet::new() };
                if !toggle || !rows.remove(&row) {
                    rows.insert(row);
                }
                rows
            }
        };
        if let Some(commit) = git.log.commits.get(row) {
            let status = format!("{}, {}", commit.subject, commit.author);
            self.aria_status(&status);
        }
        self.select_commits(rows, cx);
    }

    fn set_git_options(&mut self, change: impl FnOnce(&mut Options), cx: &mut Context<Self>) {
        change(&mut self.git.options);
        let git = &mut self.git;
        git.labels = labels(&git.refs, git.options.tags);
        git.build_files();
        self.store_git_options(cx);
    }

    pub(super) fn store_git_options(&mut self, cx: &mut Context<Self>) {
        self.workspace_storage.lock().unwrap().set(OPTIONS_KEY, self.git.options.store());
        cx.notify();
    }

    pub(super) fn show_git_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        self.git.tab = tab;
        if tab == Tab::Worktrees {
            self.load_worktrees(cx);
        }
        cx.notify();
    }

    pub(super) fn load_worktrees(&mut self, cx: &mut Context<Self>) {
        let (Some(repository), true) = (self.git.repository.clone(), self.workspace_trust.is_trusted()) else { return };
        let root = self.git.shown_root.clone();
        let answer = cx.background_executor().spawn(async move { repository.worktrees() });
        cx.spawn(async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.git.shown_root != root {
                    return;
                }
                match answer {
                    Ok(worktrees) => workbench.git.worktrees = worktrees,
                    Err(error) => workbench.notify_error(error.message),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The panel's title while the tool window shows: its name and tabs, in place of the panel's own tabs.
    pub(super) fn git_window_tabs(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let title = div().px(px(12.)).font_weight(gpui::FontWeight::SEMIBOLD).text_size(px(13.)).text_color(self.color("panelTitle.activeForeground")).child("Git");
        let mut bar = self.action_bar(TABS_BAR, false, div(), cx).h_full().flex().items_center().gap(px(4.)).child(title);
        for tab in Tab::ALL {
            let active = self.git.tab == tab;
            let hover = self.color("toolbar.hoverBackground");
            let (border, fill) = self.island_pane_tab_colors();
            let foreground = if active { "panelTitle.activeForeground" } else { "panelTitle.inactiveForeground" };
            let item = div()
                .id(tab.label())
                .debug_selector(move || format!("git-tab-{}", tab.label()))
                .role(Role::Tab)
                .aria_label(tab.label())
                .aria_selected(active)
                .h(px(28.))
                .px(px(8.))
                .flex()
                .items_center()
                .rounded(px(super::islands::CELL_RADIUS))
                .border_1()
                .border_color(gpui::transparent_black())
                .text_size(px(13.))
                .text_color(self.foreground_or(foreground))
                .cursor_pointer()
                .map(|item| match active {
                    true => item.bg(fill).border_color(border),
                    false => item.hover(move |item| item.bg(hover)),
                })
                .child(tab.label())
                .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.show_git_tab(tab, cx)));
            bar = bar.child(self.action_bar_item(TABS_BAR, tab.label(), item, cx));
        }
        vec![bar.into_any_element()]
    }

    /// A 26px button of one of the window's toolbars.
    pub(super) fn git_button(&self, bar: &'static str, id: &'static str, icon: &str, title: &'static str, (enabled, toggled): (bool, bool), cx: &mut Context<Self>, run: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) -> Stateful<Div> {
        let foreground = if enabled { self.foreground_or("icon.foreground") } else { self.color("disabledForeground") };
        let hover = self.color("toolbar.hoverBackground");
        let button = self
            .icon(icon, 26., 16., foreground)
            .id(id)
            .debug_selector(move || id.to_owned())
            .role(Role::Button)
            .aria_label(title)
            .rounded(px(self.ui_radius(6.)))
            .when(toggled, |button| button.bg(self.color("inputOption.activeBackground")))
            .when(enabled, |button| button.cursor_pointer().hover(move |button| button.bg(hover)).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| run(workbench, window, cx))));
        self.action_bar_item(bar, id, button, cx).child(self.hover_target(id, HoverContent::Text(title.into()), HoverOptions::element()))
    }

    /// A text button, as a link.
    pub(super) fn git_link(&self, bar: &'static str, id: &'static str, label: &'static str, cx: &mut Context<Self>, run: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) -> Stateful<Div> {
        let link = div().id(id).debug_selector(move || id.to_owned()).role(Role::Button).aria_label(label).flex_none().cursor_pointer().text_color(self.color("textLink.foreground")).hover(|link| link.underline()).child(label).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| run(workbench, window, cx)));
        self.action_bar_item(bar, id, link, cx)
    }

    pub(super) fn git_message(&self, text: impl Into<SharedString>) -> Div {
        div().flex_1().min_h_0().min_w_0().flex().flex_col().items_center().justify_center().gap(px(6.)).px(px(16.)).text_center().text_color(self.color("descriptionForeground")).debug_selector(|| "git-window-message".into()).child(text.into())
    }

    fn git_window(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let body = div().flex_1().min_h_0().relative().flex().text_size(px(13.)).text_color(self.foreground_or("foreground")).border_t_1().border_color(self.git_line());
        if !self.islands_design() {
            return body.child(self.git_message("The Git tool window is part of the islands design.")).into_any_element();
        }
        if self.git.tab == Tab::Console {
            return body.child(self.git_console(cx)).into_any_element();
        }
        if !self.workspace_trust.is_trusted() {
            let state = EmptyState::new(MESSAGE, "workspace-untrusted", "Restricted Mode", "Trust this workspace to use Git in it.");
            return body.child(self.empty_state(state.action(EmptyAction::command("Manage Workspace Trust", "workbench.trust.manage")), cx)).into_any_element();
        }
        if self.git.shown_root.is_none() {
            return body.child(self.empty_state(self.no_repository_state(MESSAGE, "Commits, branches and worktrees show here."), cx)).into_any_element();
        }
        if self.git.tab == Tab::Worktrees {
            return body.child(self.git_worktrees(cx)).into_any_element();
        }
        let options = self.git.options;
        let [branches_width, details_width, _] = self.git_pane_widths(window);
        let center = match self.git.form {
            Some(_) => self.git_form(window, cx).into_any_element(),
            None => self.git_log_pane(window, cx).into_any_element(),
        };
        let background = self.git_side_background();
        let branches = options.branches.then(|| self.branches_pane(window, cx).bg(background).w(px(branches_width)).flex_none());
        let details = options.details.then(|| {
            let view = if self.git.working_visible() { self.working_pane(window, details_width, cx) } else { self.details_pane(window, cx) };
            view.bg(background).w(px(details_width)).flex_none().overflow_hidden()
        });
        body.children(self.branches_toolbar(cx).map(|toolbar| toolbar.bg(background)))
            .children(branches)
            .children(options.branches.then(|| self.git_sash(Sash::Branches, cx)))
            .child(center)
            .children(options.details.then(|| self.git_sash(Sash::Details, cx)))
            .children(details)
            .children(self.git.sash.map(|_| self.git_sash_drag(cx)))
            .into_any_element()
    }

    /// Start a drag in the same coordinates as the stored sizes. Using a scaled width here would
    /// shrink the dragged pane twice on a narrow window.
    fn git_pane_request(&self, window: &Window) -> ([f32; 2], f32) {
        let options = self.git.options;
        let part = self.container_location(GIT_CONTAINER);
        let bounds = self.part_grid.grid.as_ref().and_then(|grid| grid.part_bounds(part));
        let sashes = u8::from(options.branches) + u8::from(options.details);
        let room = bounds.map_or_else(|| f32::from(window.viewport_size().width), |[_, _, width, _]| width) - TOOLBAR_WIDTH - f32::from(sashes);
        // A width of zero follows the window until the first drag. A double click restores the proportions.
        let branches = if options.branches_width > 0. { options.branches_width } else { (room * 0.17).max(190.) };
        let details = if options.details_width > 0. { options.details_width } else { (room * 0.32).max(276.) };
        ([if options.branches { branches } else { 0. }, if options.details { details } else { 0. }], room)
    }

    fn git_pane_widths(&self, window: &Window) -> [f32; 3] {
        let (wanted, room) = self.git_pane_request(window);
        let sides = wanted[0] + wanted[1];
        // Both sides give way alike.
        let scale = ((room * 0.55).max(room - LOG_ROOM).min(room - LOG_MINIMUM).max(0.) / sides.max(1.)).min(1.);
        let [branches, details] = wanted.map(|width| (width * scale).floor());
        [branches, details, (room - branches - details).max(0.)]
    }

    fn git_side_background(&self) -> Rgba {
        let panel = self.color("panel.background");
        if self.theme.kind.is_high_contrast() { panel } else { color_mix(self.color("activityBar.background"), 0.8, panel) }
    }

    /// The line between the window's panes.
    pub(super) fn git_line(&self) -> Rgba {
        color_mix(self.color("input.border"), 0.5, self.color("panel.background"))
    }

    fn git_sash(&self, sash: Sash, cx: &mut Context<Self>) -> Stateful<Div> {
        let vertical = sash != Sash::Files;
        let size = self.sash_size();
        let cover = div().absolute().map(|cover| if vertical { cover.top_0().bottom_0().left(px(-size / 2.)).w(px(size)) } else { cover.left_0().right_0().top(px(-size / 2.)).h(px(size)) });
        let line = div().size_full().bg(if self.git_sash_active(sash) { self.git_sash_color() } else { self.git_line() });
        let handle = self.git_sash_handle(sash, cover, cx);
        div().id(("git-sash-line", sash as usize)).relative().flex_none().map(|place| if vertical { place.w(px(1.)).h_full() } else { place.h(px(1.)).w_full() }).child(line).child(gpui::deferred(handle))
    }

    fn git_sash_active(&self, sash: Sash) -> bool {
        self.git.sash_hovered == Some(sash) || self.git.sash.is_some_and(|(dragged, ..)| dragged == sash)
    }

    fn git_sash_color(&self) -> Rgba {
        self.theme.color("sash.hoverBorder").unwrap_or(self.color("focusBorder"))
    }

    /// `cover` with the pointer's side of a sash: its cursor, its drag, and the double click that takes the size back.
    fn git_sash_handle(&self, sash: Sash, cover: Div, cx: &mut Context<Self>) -> Stateful<Div> {
        let vertical = sash != Sash::Files;
        cover
            .id(("git-sash", sash as usize))
            .debug_selector(move || format!("git-sash-{sash:?}"))
            .cursor(if vertical { gpui::CursorStyle::ResizeColumn } else { gpui::CursorStyle::ResizeRow })
            .occlude()
            .on_hover(cx.listener(move |workbench, hovered: &bool, _, cx| {
                workbench.git.sash_hovered = hovered.then_some(sash);
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                if event.click_count == 2 {
                    let default = Options::default();
                    return workbench.set_git_options(|options| *options.size(sash) = { default }.size(sash).to_owned(), cx);
                }
                let position = if vertical { event.position.x } else { event.position.y };
                let ([branches, details], _) = workbench.git_pane_request(window);
                let initial = match sash {
                    Sash::Branches => branches,
                    Sash::Details => details,
                    Sash::Files => workbench.git.options.files_height,
                    column => workbench.git_columns(window).width(column),
                };
                workbench.git.sash = Some((sash, f32::from(position), initial));
                cx.notify();
            }))
    }

    /// Follows the pointer anywhere in the window while a sash drags.
    fn git_sash_drag(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let workbench = cx.entity();
        canvas(
            |_, _, _| (),
            move |_, _, window, _| {
                let moved = workbench.clone();
                window.on_mouse_event(move |event: &MouseMoveEvent, _, _, cx| {
                    moved.update(cx, |workbench, cx| {
                        let Some((sash, start, size)) = workbench.git.sash else { return };
                        let delta = f32::from(if sash == Sash::Files { event.position.y } else { event.position.x }) - start;
                        // The columns after the message grow to the left, as the details do.
                        let from_right = matches!(sash, Sash::Details | Sash::Author | Sash::Date | Sash::Hash) || sash == Sash::Refs && !workbench.git.options.labels_left;
                        let size = if from_right { size - delta } else { size + delta };
                        *workbench.git.options.size(sash) = size.max(60.);
                        cx.notify();
                    });
                });
                let released = workbench.clone();
                window.on_mouse_event(move |_: &MouseUpEvent, _, _, cx| {
                    released.update(cx, |workbench, cx| {
                        workbench.git.sash = None;
                        workbench.set_git_options(|_| {}, cx);
                    });
                });
            },
        )
        .size_0()
    }

    /// A search field of the window, with what stands after its text.
    pub(super) fn git_search(&self, field: GitField, placeholder: &str, trailing: Vec<AnyElement>, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.git.field(field).focus.is_focused(window);
        let border = self.field_border(focused, None, self.theme.color("input.border").unwrap_or(self.color("input.background")));
        div()
            .h(px(28.))
            .flex()
            .items_center()
            .px(px(4.))
            .border_1()
            .rounded(px(self.ui_radius(4.)))
            .bg(self.field_fill(focused))
            .border_color(border)
            .text_color(self.foreground_or("input.foreground"))
            .child(self.icon("search", 22., 14., self.foreground_or("icon.foreground")))
            .child(self.input_text(InputId::Git(field), InputLook { password: false, placeholder: Some(placeholder.to_owned()), focused }, cx))
            .children(trailing)
            .on_key_down(cx.listener(move |workbench, event: &KeyDownEvent, window, cx| {
                let modified = event.keystroke.modifiers.modified();
                match (event.keystroke.key.as_str(), field) {
                    ("enter", GitField::Log) if !modified => workbench.filter_git_log(|_| {}, cx),
                    ("down", GitField::Log) if !modified => {
                        window.focus(&workbench.git.list_focus.clone(), cx);
                        if workbench.git.focused.is_none() && !workbench.git.log.commits.is_empty() {
                            workbench.focus_commit(0, false, false, cx);
                        }
                    }
                    ("down" | "enter", GitField::Branches) if !modified => window.focus(&workbench.git.branches.focus.clone(), cx),
                    ("escape", _) if !workbench.git.field(field).input.value.is_empty() => workbench.edit_git_field(field, |input| input.set_value(String::new()), cx),
                    _ => return,
                }
                cx.stop_propagation();
                cx.notify();
            }))
    }

    fn git_log_pane(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        self.sync_avatars();
        let git = &self.git;
        let toggle = |id: &'static str, icon: &str, title: &'static str, on: bool, cx: &mut Context<Self>, change: fn(&mut Filter)| {
            self.git_button(LOG_BAR, id, icon, title, (true, on), cx, move |workbench, _, cx| workbench.filter_git_log(change, cx)).size(px(22.)).into_any_element()
        };
        let mut bar = self.action_bar(LOG_BAR, false, div(), cx);
        let toggles = vec![
            toggle("git-log-regex", "regex", "Regular Expression", git.filter.regex, cx, |filter| filter.regex = !filter.regex),
            toggle("git-log-case", "case-sensitive", "Match Case", git.filter.match_case, cx, |filter| filter.match_case = !filter.match_case),
        ];
        let search = self.git_search(GitField::Log, "Text or hash", toggles, window, cx).w(px(190.)).min_w(px(130.)).flex_shrink_1().debug_selector(|| "git-log-search".into());
        bar = bar.h(px(TOOLBAR_HEIGHT)).flex_none().flex().items_center().gap(px(2.)).px(px(4.)).child(search);
        // The chips that do not fit wrap to a line that does not show; the buttons after them stay.
        let mut chips = div().flex_1().min_w_0().h(px(24.)).overflow_hidden().flex().flex_wrap().items_center().gap(px(2.));
        let roots = self.git_roots().len();
        for chip in [Chip::Root, Chip::Branch, Chip::User, Chip::Date, Chip::Paths].into_iter().filter(|chip| *chip != Chip::Root || roots > 1) {
            chips = chips.child(self.git_chip(chip, cx));
        }
        let topological = git.filter.topological;
        chips = chips.child(self.git_button(LOG_BAR, "git-log-sort", "sort-precedence", "Sort by Branch Instead of Date", (true, topological), cx, |workbench, _, cx| workbench.filter_git_log(|filter| filter.topological = !filter.topological, cx)).flex_none());
        bar = bar
            .child(chips)
            .child(self.git_button(LOG_BAR, "git-log-refresh", "refresh", "Refresh", (true, false), cx, |workbench, _, cx| workbench.refresh_git_window(Reload::Log, cx)))
            .child(self.git_button(LOG_BAR, "git-log-cherry-pick", "git-pull-request-go-to-changes", "Cherry-Pick", (!git.selected.is_empty() && git.busy.is_none(), false), cx, |workbench, window, cx| workbench.cherry_pick_selection(window, cx)))
            .child(self.git_button(LOG_BAR, "git-log-options", "eye", "View Options", (true, false), cx, |workbench, window, cx| workbench.show_git_view_options(window, cx)))
            .child(self.git_button(LOG_BAR, "git-log-go-to", "search", "Go to Hash/Branch/Tag", (true, false), cx, |workbench, window, cx| workbench.go_to_git_reference(window, cx)));
        div().flex_1().min_w_0().h_full().flex().flex_col().child(bar).children(self.stopped_banner(cx)).child(self.log_heading(window, cx)).children(self.working_log_row(window, cx)).child(self.git_log_rows(window, cx))
    }

    /// The bar of a rebase, merge, cherry-pick or revert that waits.
    fn stopped_banner(&self, cx: &mut Context<Self>) -> Option<Div> {
        let stopped = self.git.stopped.as_ref()?;
        let operation = stopped.operation;
        let state = match stopped.conflicts.is_empty() {
            true => format!("{} in progress", operation.label()),
            false => format!("{} stopped on conflicts in {}", operation.label(), crate::git_log::actions::listed(&stopped.conflicts)),
        };
        let mut bar = self.action_bar(STOPPED_BAR, false, div(), cx).debug_selector(|| "git-stopped".into()).flex_none().h(px(30.)).px(px(10.)).flex().items_center().gap(px(12.)).bg(color_mix(self.color("charts.yellow"), 0.14, self.color("panel.background")));
        bar = bar.child(self.icon("warning", 16., 16., self.color("charts.yellow"))).child(div().flex_1().min_w_0().truncate().child(state));
        let buttons = [("git-continue", "Continue", Continuation::Continue), ("git-skip", "Skip", Continuation::Skip), ("git-abort", "Abort", Continuation::Abort)];
        for (id, label, how) in buttons.into_iter().filter(|(.., how)| *how != Continuation::Skip || operation.can_skip()) {
            bar = bar.child(self.git_link(STOPPED_BAR, id, label, cx, move |workbench, window, cx| workbench.proceed_git_operation(operation, how, window, cx)));
        }
        Some(bar)
    }

    fn chip_value(&self, chip: Chip) -> Option<String> {
        let filter = &self.git.filter;
        match chip {
            Chip::Root => self.git.shown_root.as_ref().and_then(|root| root.file_name()).map(|name| name.to_string_lossy().into_owned()),
            Chip::Branch => match &filter.revisions {
                Revisions::All => None,
                Revisions::Refs(names) => Some(names.iter().map(|name| git_log::short_name(name)).collect::<Vec<_>>().join(", ")),
                Revisions::Compare { base, head } => Some(format!("{}..{}", git_log::short_name(base), git_log::short_name(head))),
            },
            Chip::User => filter.user.clone(),
            Chip::Date => match (filter.since, filter.until) {
                (None, None) => None,
                (since, until) => {
                    let day = |time: Option<i64>| time.map_or_else(String::new, |time| date_text(time, "%d.%m.%Y"));
                    Some(format!("{} \u{2013} {}", day(since), day(until.map(|until| until - 1))).trim().to_owned())
                }
            },
            Chip::Paths => (!filter.paths.is_empty()).then(|| filter.paths.join(", ")),
        }
    }

    fn clear_chip(&mut self, chip: Chip, cx: &mut Context<Self>) {
        self.filter_git_log(
            |filter| match chip {
                Chip::Root => {}
                Chip::Branch => filter.revisions = Revisions::All,
                Chip::User => filter.user = None,
                Chip::Date => (filter.since, filter.until) = (None, None),
                Chip::Paths => filter.paths.clear(),
            },
            cx,
        );
    }

    fn git_chip(&self, chip: Chip, cx: &mut Context<Self>) -> Div {
        let name = chip.name();
        let value = self.chip_value(chip);
        let (muted, hover) = (self.color("descriptionForeground"), self.color("toolbar.hoverBackground"));
        let set = value.is_some();
        let clearable = set && chip != Chip::Root;
        let item = div()
            .id(name)
            .debug_selector(move || format!("git-filter-{name}"))
            .role(Role::Button)
            .aria_label(format!("{name}: {}", value.as_deref().unwrap_or("Any")))
            .h(px(24.))
            .max_w(px(200.))
            .flex()
            .items_center()
            .pl(px(6.))
            .pr(px(2.))
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .text_color(if set { self.color("foreground") } else { muted })
            .hover(move |chip| chip.bg(hover))
            .child(div().min_w_0().truncate().child(value.unwrap_or_else(|| name.to_owned())))
            .when(!clearable, |item| item.child(self.icon("chevron-down", 16., 12., muted)))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.choose_git_filter(chip, window, cx)));
        let clear = clearable.then(|| {
            let key = format!("clear-{name}");
            let cross = self.icon("close", 18., 12., muted).id(SharedString::from(key.clone())).debug_selector(move || format!("git-filter-clear-{name}")).role(Role::Button).aria_label(format!("Clear {name}")).rounded(px(self.ui_radius(4.))).cursor_pointer().hover(move |cross| cross.bg(hover));
            self.action_bar_item(LOG_BAR, &key, cross.on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.clear_chip(chip, cx))), cx)
        });
        div().flex().flex_none().items_center().child(self.action_bar_item(LOG_BAR, name, item, cx)).children(clear)
    }

    fn choose_git_filter(&mut self, chip: Chip, window: &mut Window, cx: &mut Context<Self>) {
        if self.close_popover_of(LOG_BAR, chip.name(), window, cx) {
            return;
        }
        let mut choices: Vec<(Item, Choice)> = Vec::new();
        // Where a section starts, by the number of choices before it.
        let mut sections: Vec<(usize, &str)> = Vec::new();
        let item = |label: &str, icon: &str| Item { label: label.to_owned(), icon: Some(icon.to_owned()), ..Item::default() };
        match chip {
            Chip::Root => choices.extend(self.git_roots().into_iter().map(|root| (item(&root.file_name().map_or_else(|| root.display().to_string(), |name| name.to_string_lossy().into_owned()), "repo"), Choice::Root(root)))),
            Chip::Branch => {
                choices.push((item("HEAD", "target"), Choice::Branch("HEAD".into())));
                for (kind, title, icon) in [(RefKind::Local, "Local", "git-branch"), (RefKind::Remote, "Remote", "cloud"), (RefKind::Tag, "Tags", "tag")] {
                    sections.push((choices.len(), title));
                    let current = self.git.refs.branch.as_deref();
                    choices.extend(self.git.refs.refs.iter().filter(|reference| reference.kind == kind).map(|reference| {
                        let description = (current == Some(reference.name.as_str())).then(|| "Current".to_owned());
                        (Item { description, ..item(reference.short(), icon) }, Choice::Branch(reference.name.clone()))
                    }));
                }
            }
            Chip::User => {
                choices.push((item("Me", "account"), Choice::Me));
                sections.push((choices.len(), "Authors"));
                let users: BTreeMap<&str, &Arc<str>> = self.git.log.commits.iter().map(|commit| (&*commit.author, &commit.email)).collect();
                for (user, email) in users {
                    choices.push((Item { label: user.to_owned(), glyph: Some(Glyph::Avatar(email.to_string())), ..Item::default() }, Choice::User(user.to_owned())));
                }
                sections.push((choices.len(), ""));
                choices.push((item("Enter Another User...", "edit"), Choice::AskUser));
            }
            Chip::Date => {
                choices.extend([("Last 24 Hours", 1), ("Last 7 Days", 7), ("Last 30 Days", 30), ("Last 365 Days", 365)].map(|(label, days)| (item(label, "history"), Choice::Days(days))));
                sections.push((choices.len(), ""));
                choices.push((item("Select Dates...", "calendar"), Choice::AskDates));
            }
            Chip::Paths => {
                if let Some(path) = self.active_path_in_git_root() {
                    choices.push((item(&path, "file"), Choice::Path(path)));
                    sections.push((choices.len(), ""));
                }
                choices.push((item("Select Files and Folders...", "folder-opened"), Choice::PickPaths));
                choices.push((item("Enter a Path...", "edit"), Choice::AskPath));
            }
        }
        let mut entries = Vec::with_capacity(choices.len() + sections.len());
        let mut choices_only = Vec::with_capacity(choices.len());
        for (handle, (item, choice)) in choices.into_iter().enumerate() {
            entries.extend(sections.iter().filter(|(start, _)| *start == handle).map(|(_, title)| Entry::Separator(Some((*title).to_owned()))));
            entries.push(Entry::Item(Item { handle: handle as i64, ..item }));
            choices_only.push(choice);
        }
        let choices = choices_only;
        let popover = Popover { look: Look::Menu, anchor: Some((LOG_BAR, chip.name())) };
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some(format!("Filter the log by {}", chip.name().to_lowercase()));
        input.popover = Some(popover);
        input.set_items(entries);
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(index) = picked.await.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
            let Some(choice) = choices.into_iter().nth(index as usize) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.apply_git_choice(choice, window, cx));
        })
        .detach();
    }

    fn apply_git_choice(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |now| now.as_secs() as i64);
        match choice {
            Choice::Root(root) => self.git.root = Some(root),
            Choice::Branch(name) => self.filter_git_log(|filter| filter.revisions = Revisions::Refs(vec![name]), cx),
            Choice::User(user) => self.filter_git_log(|filter| filter.user = Some(user), cx),
            Choice::Days(days) => self.filter_git_log(|filter| (filter.since, filter.until) = (Some(now - days * 86_400), None), cx),
            Choice::Path(path) => self.filter_git_log(|filter| filter.paths = vec![path], cx),
            Choice::Me => self.run_git(window, cx, "Filter by User", |repository| Ok(git_log::own_email(repository)), |workbench, email, _, cx| match email {
                Some(email) => workbench.filter_git_log(|filter| filter.user = Some(email), cx),
                None => workbench.notify_warning("Git has no user.email for this repository."),
            }),
            Choice::AskUser => self.ask_git("User name or email", "", window, cx, |workbench, user, _, cx| workbench.filter_git_log(|filter| filter.user = Some(user), cx)),
            Choice::AskPath => self.ask_git("Path from the repository's root", "", window, cx, |workbench, path, _, cx| workbench.filter_git_log(|filter| filter.paths = vec![path.trim_matches('/').to_owned()], cx)),
            Choice::AskDates => self.ask_git("First and last day, as 2026-01-31 2026-02-28; the last one may be left out", "", window, cx, |workbench, days, _, cx| {
                let mut days = days.split_whitespace();
                let (since, until) = (days.next().and_then(|day| day_start(day, 0)), days.next().map(|day| day_start(day, 1)));
                match (since, until) {
                    (Some(_), None | Some(Some(_))) => workbench.filter_git_log(|filter| (filter.since, filter.until) = (since, until.flatten()), cx),
                    _ => workbench.notify_error("Enter days as 2026-01-31."),
                }
            }),
            Choice::PickPaths => {
                let dialog = crate::file_dialog::FileDialog { title: Some("Select Files and Folders".into()), files: true, folders: true, multiple: true, default_path: self.git.shown_root.clone(), ..Default::default() };
                let picked = self.show_open_dialog(dialog, cx);
                let Some(root) = self.git.shown_root.clone() else { return };
                cx.spawn(async move |workbench, cx| {
                    let picked = picked.await.unwrap_or_default();
                    let paths: Vec<String> = picked.iter().filter_map(|path| path.strip_prefix(&root).ok()).map(|path| path.to_string_lossy().replace('\\', "/")).filter(|path| !path.is_empty()).collect();
                    if !paths.is_empty() {
                        let _ = workbench.update(cx, |workbench, cx| workbench.filter_git_log(|filter| filter.paths = paths, cx));
                    }
                })
                .detach();
            }
        }
        cx.notify();
    }

    fn active_path_in_git_root(&self) -> Option<String> {
        let document = self.editors.active()?.document();
        let path = document.path.strip_prefix(self.git.shown_root.as_ref()?).ok().filter(|_| document.scheme == "file")?;
        Some(path.to_string_lossy().replace('\\', "/"))
    }

    fn show_git_view_options(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        type Change = fn(&mut Options);
        let options = self.git.options;
        let items: [Option<(&str, bool, Change)>; 11] = [
            Some(("Show Author", options.author, |options| options.author = !options.author)),
            Some(("Show Date", options.date, |options| options.date = !options.date)),
            Some(("Show Hash", options.hash, |options| options.hash = !options.hash)),
            None,
            Some(("Show Tags", options.tags, |options| options.tags = !options.tags)),
            Some(("References on the Left", options.labels_left, |options| options.labels_left = !options.labels_left)),
            Some(("Highlight the Current Branch", options.highlight, |options| options.highlight = !options.highlight)),
            None,
            Some(("Show Branches", options.branches, |options| options.branches = !options.branches)),
            Some(("Show Details", options.details, |options| options.details = !options.details)),
            Some(("Group Files by Directory", options.group_files, |options| options.group_files = !options.group_files)),
        ];
        let items = items.into_iter().map(|item| item.map(|(title, checked, change)| super::git_actions::MenuItem::new(title, move |workbench, _, cx| workbench.set_git_options(change, cx)).checked(checked))).collect();
        let anchor = self.drawn_action_bar_item_bounds(LOG_BAR, "git-log-options", cx);
        self.show_git_menu(items, anchor, window, cx);
    }

    fn git_log_rows(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let git = &self.git;
        if git.log.commits.is_empty() {
            let state = match (&git.problem, git.query.is_none() || git.loading) {
                (Some(problem), _) => EmptyState::new(MESSAGE, "warning", "Log Not Loaded", problem.clone()).action(EmptyAction::new("git-log-retry", "Try Again", |workbench, _, cx| workbench.refresh_git_window(Reload::Log, cx))),
                (None, true) => return self.git_message("Loading..."),
                _ if git.filter.narrows() => EmptyState::new(MESSAGE, "filter", "No Matching Commits", "The filters hide every commit.").action(EmptyAction::new("git-log-clear", "Clear Filters", |workbench, _, cx| workbench.clear_git_filters(cx))),
                _ => EmptyState::new(MESSAGE, "git-commit", "No Commits Yet", "The first commit of this repository will start its log."),
            };
            return div().flex_1().min_h_0().min_w_0().flex().flex_col().child(self.empty_state(state, cx));
        }
        let focused = git.list_focus.is_focused(window);
        let notice = git.problem.clone().map(|problem| div().flex_none().px(px(10.)).py(px(4.)).text_color(self.color("errorForeground")).child(problem));
        let rows = uniform_list(
            "git-log-rows",
            git.log.commits.len(),
            cx.processor(move |workbench, range: Range<usize>, window, cx| {
                let end = range.end;
                let columns = workbench.git_columns(window);
                let rows: Vec<AnyElement> = range.map(|row| workbench.commit_row(row, columns, focused, cx)).collect();
                if workbench.git.log.more && end + 200 >= workbench.git.log.commits.len() {
                    workbench.load_more_commits(cx);
                }
                rows
            }),
        )
        .track_scroll(&git.scroll)
        .size_full();
        let handle = git.scroll.0.borrow().base_handle.clone();
        let list = div()
            .id("git-log-list")
            .debug_selector(|| "git-log-list".into())
            .role(Role::List)
            .aria_label("Commits")
            .track_focus(&git.list_focus)
            .relative()
            .flex_1()
            .min_h_0()
            .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "f10" && event.keystroke.modifiers.shift {
                    cx.stop_propagation();
                    let list = workbench.git.scroll.0.borrow().base_handle.clone();
                    let top = list.bounds().origin.y + list.offset().y + px(LOG_ROW * workbench.git.focused.unwrap_or(0) as f32);
                    workbench.show_commit_menu(Bounds::new(point(list.bounds().origin.x + px(40.), top), gpui::size(px(0.), px(LOG_ROW))), window, cx);
                }
            }))
            .child(rows)
            .children(self.high_contrast_list_outline(focused, git.focused.is_some()))
            .children(self.graph_scroller(self.git_columns(window), cx))
            .child(self.scrollable_layer("git-log", &handle, cx));
        div().flex_1().min_h_0().flex().flex_col().children(notice).child(list)
    }

    fn commit_row(&self, row: usize, columns: graph::Columns, list_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let git = &self.git;
        let Some(commit) = git.log.commits.get(row) else { return div().into_any_element() };
        let selected = git.selected.contains(&row);
        let current = git.log.current.get(row).copied().unwrap_or(false);
        let is_head = git.refs.head == Some(commit.id);
        let panel = self.color("panel.background");
        let background = match (selected, list_focused) {
            (true, true) => Some(self.color("list.activeSelectionBackground")),
            (true, false) => Some(self.color("list.inactiveSelectionBackground")),
            _ => None,
        };
        let muted = self.color("descriptionForeground");
        let color = self.lane_color(git.log.graph.get(row).map_or(0, |node| node.color));
        self.request_avatar(&commit.email, cx);
        let graph = self.commit_graph(row, columns, color, background.unwrap_or(panel));
        let reference = self.reference_cell(row, columns, color);
        let (left, right) = if columns.left { (Some(reference), None) } else { (None, Some(reference)) };
        let mut aria = format!("{}, {}, {}", commit.subject, commit.author, date_text(commit.time, "%d.%m.%Y, %H:%M"));
        for label in git.labels.get(&commit.id).into_iter().flatten() {
            aria.push_str(", ");
            aria.push_str(&label.text);
        }
        let outline = (git.focused == Some(row) && list_focused).then(|| self.theme.color("list.focusOutline")).flatten();
        let hover = self.color("list.hoverBackground");
        div()
            .id(("git-commit", row))
            .debug_selector(move || format!("git-commit-{row}"))
            .role(Role::ListItem)
            .aria_label(aria)
            .aria_selected(selected)
            .when(git.focused == Some(row) && list_focused, |row| row.aria_active_descendant())
            .relative()
            .w_full()
            .h(px(LOG_ROW))
            .flex()
            .items_center()
            .whitespace_nowrap()
            .map(|row| match background {
                Some(background) => row.bg(background),
                None => row.hover(move |row| row.bg(hover)),
            })
            .children(outline.map(|color| div().absolute().inset_0().border_1().border_color(color)))
            .children(left)
            .child(graph)
            .child(div().flex_1().min_w_0().mx(px(8.)).truncate().debug_selector(move || format!("git-subject-{row}")).when(current && is_head, |subject| subject.font_weight(gpui::FontWeight::MEDIUM)).child(commit.subject.to_string()))
            .children(right)
            .when(columns.author > 0., |line| line.child(div().flex_none().ml(px(COLUMN_GAP)).w(px(columns.author)).debug_selector(move || format!("git-author-{row}")).flex().items_center().gap(px(6.)).child(self.avatar_circle(&commit.email, &commit.author, 18.)).child(div().min_w_0().truncate().child(SharedString::from(commit.author.clone())))))
            .when(columns.date > 0., |line| line.child(div().flex_none().ml(px(COLUMN_GAP)).w(px(columns.date)).debug_selector(move || format!("git-date-{row}")).truncate().child(date_text(commit.time, "%d.%m.%Y, %H:%M"))))
            .when(columns.hash > 0., |line| line.child(div().flex_none().ml(px(COLUMN_GAP)).w(px(columns.hash)).truncate().text_color(muted).child(commit.id.short())))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                window.focus(&workbench.git.list_focus.clone(), cx);
                workbench.focus_commit(row, event.modifiers.shift, event.modifiers.secondary(cx), cx);
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                window.focus(&workbench.git.list_focus.clone(), cx);
                if !workbench.git.selected.contains(&row) {
                    workbench.focus_commit(row, false, false, cx);
                }
                workbench.show_commit_menu(Bounds::new(event.position, Default::default()), window, cx);
            }))
            .into_any_element()
    }

    fn details_pane(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let git = &self.git;
        let any = !git.files.is_empty();
        let bar = self
            .action_bar(FILES_BAR, false, div(), cx)
            .h(px(TOOLBAR_HEIGHT))
            .flex_none()
            .flex()
            .items_center()
            .px(px(6.))
            .child(self.git_button(FILES_BAR, "git-files-diff", "diff", "Show Diff", (any, false), cx, |workbench, window, cx| workbench.open_commit_changes(window, cx)))
            .child(self.git_button(FILES_BAR, "git-files-revert", "discard", "Revert Commit", (!git.selected.is_empty() && git.busy.is_none(), false), cx, |workbench, window, cx| workbench.revert_selection(window, cx)))
            .child(self.git_button(FILES_BAR, "git-files-group", "list-tree", "Group Files by Directory", (true, git.options.group_files), cx, |workbench, _, cx| workbench.set_git_options(|options| options.group_files = !options.group_files, cx)))
            .child(div().flex_1())
            .child(self.git_button(FILES_BAR, "git-files-expand", "expand-all", "Expand All", (any, false), cx, |workbench, _, cx| workbench.fold_files(false, cx)))
            .child(self.git_button(FILES_BAR, "git-files-collapse", "collapse-all", "Collapse All", (any, false), cx, |workbench, _, cx| workbench.fold_files(true, cx)));
        let files = match git.file_rows.is_empty() {
            true => self.git_message(if git.selected.is_empty() { "Select commit to view changes" } else { "No changed files" }),
            false => self.changed_files_list(window, cx),
        };
        let details = match git.details.is_empty() {
            true => self.git_message("Commit details").into_any_element(),
            false => self.commit_details(cx).into_any_element(),
        };
        div()
            .h_full()
            .flex()
            .flex_col()
            .child(bar)
            .child(div().flex_shrink_1().min_h(px(60.)).max_h(gpui::relative(0.5)).h(px(git.options.files_height)).flex().flex_col().child(files))
            .child(self.git_sash(Sash::Files, cx))
            .child(div().flex_1().min_h(px(60.)).flex().flex_col().child(details))
    }

    fn changed_files_list(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.git.files_focus.is_focused(window);
        let rows = uniform_list("git-file-rows", self.git.file_rows.len(), cx.processor(move |workbench, range: Range<usize>, _, cx| range.map(|row| workbench.file_row(row, focused, cx)).collect::<Vec<_>>())).track_scroll(&self.git.files_scroll).size_full();
        let handle = self.git.files_scroll.0.borrow().base_handle.clone();
        let list = div().id("git-files").debug_selector(|| "git-files".into()).role(Role::Tree).aria_label("Changed Files").track_focus(&self.git.files_focus).relative().size_full().child(rows).child(self.scrollable_layer("git-files", &handle, cx));
        div().flex_1().min_h_0().child(list)
    }

    fn file_row(&self, row: usize, list_focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let Some(entry) = self.git.file_rows.get(row) else { return div().into_any_element() };
        let foreground = self.color("foreground");
        let muted = self.color("descriptionForeground");
        let frame = self.git_tree_row("git-file", row, entry.depth, self.git.file_focused == Some(row), list_focused);
        let frame = match &entry.item {
            TreeItem::Folder { open, count, .. } => {
                let count = if *count == 1 { "1 file".to_owned() } else { format!("{count} files") };
                frame
                    .role(Role::TreeItem)
                    .aria_label(format!("{}, {count}", entry.label))
                    .aria_expanded(*open)
                    .child(self.icon(if *open { "chevron-down" } else { "chevron-right" }, 18., 14., foreground))
                    .child(self.icon("folder", 18., 16., foreground))
                    .child(div().ml(px(4.)).truncate().child(entry.label.clone()))
                    .child(div().ml(px(8.)).flex_none().text_color(muted).child(count))
            }
            TreeItem::Leaf(index) => {
                let file = &self.git.files[*index];
                let (status, color) = match file.kind() {
                    ChangeKind::Added => ("added", "gitDecoration.addedResourceForeground"),
                    ChangeKind::Modified => ("modified", "gitDecoration.modifiedResourceForeground"),
                    ChangeKind::Deleted => ("deleted", "gitDecoration.deletedResourceForeground"),
                    ChangeKind::Renamed => ("renamed", "gitDecoration.renamedResourceForeground"),
                };
                let path = std::path::Path::new(file.path());
                let icon = self.file_icons.as_ref().and_then(|icons| icons.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 13., TREE_ROW, foreground));
                let from = file.before.as_ref().filter(|_| file.kind() == ChangeKind::Renamed).map(|(before, _)| div().ml(px(8.)).min_w_0().truncate().text_color(muted).child(format!("from {before}")));
                frame.role(Role::TreeItem).aria_label(format!("{}, {status}", file.path())).pl(px(18. + 16. * entry.depth as f32 + 8.)).children(icon).child(div().ml(px(4.)).truncate().text_color(self.color(color)).child(entry.label.clone())).children(from)
            }
        };
        frame
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                workbench.git.file_focused = Some(row);
                window.focus(&workbench.git.files_focus.clone(), cx);
                let folder = matches!(workbench.git.file_rows.get(row), Some(Tree { item: TreeItem::Folder { .. }, .. }));
                match (folder, event.click_count()) {
                    (true, _) => workbench.toggle_file_folder(row, cx),
                    (false, 2) => workbench.open_file_row(row, window, cx),
                    _ => {}
                }
                cx.notify();
            }))
            .into_any_element()
    }

    /// A row of the window's trees with its indentation and selection.
    pub(super) fn git_tree_row(&self, name: &'static str, row: usize, depth: usize, focused: bool, list_focused: bool) -> Stateful<Div> {
        let hover = self.color("list.hoverBackground");
        div()
            .id((name, row))
            .debug_selector(move || format!("{name}-{row}"))
            .aria_selected(focused)
            .when(focused && list_focused, |row| row.aria_active_descendant())
            .w_full()
            .h(px(TREE_ROW))
            .pl(px(8. + 18. * depth as f32))
            .pr(px(8.))
            .flex()
            .items_center()
            .whitespace_nowrap()
            .cursor_pointer()
            .map(|row| match focused {
                true => row.bg(self.color(if list_focused { "list.activeSelectionBackground" } else { "list.inactiveSelectionBackground" })),
                false => row.hover(move |row| row.bg(hover)),
            })
    }

    fn toggle_file_folder(&mut self, row: usize, cx: &mut Context<Self>) {
        let Some(Tree { item: TreeItem::Folder { key, .. }, .. }) = self.git.file_rows.get(row) else { return };
        let key = key.clone();
        if !self.git.collapsed_files.remove(&key) {
            self.git.collapsed_files.insert(key);
        }
        self.git.build_files();
        cx.notify();
    }

    fn fold_files(&mut self, collapse: bool, cx: &mut Context<Self>) {
        self.git.collapsed_files.clear();
        self.git.build_files();
        if collapse {
            let keys = self.git.file_rows.iter().filter_map(|row| if let TreeItem::Folder { key, .. } = &row.item { Some(key.clone()) } else { None });
            self.git.collapsed_files = keys.collect();
            self.git.build_files();
        }
        cx.notify();
    }

    fn open_file_row(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        match self.git.file_rows.get(row).map(|row| &row.item) {
            Some(TreeItem::Leaf(index)) => {
                let file = self.git.files[*index].clone();
                self.open_file_changes(&[file], window, cx);
            }
            Some(TreeItem::Folder { .. }) => self.toggle_file_folder(row, cx),
            None => {}
        }
    }

    fn open_commit_changes(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files = match self.git.file_focused.and_then(|row| self.git.file_rows.get(row)).map(|row| &row.item) {
            Some(TreeItem::Leaf(index)) => vec![self.git.files[*index].clone()],
            _ => self.git.files.clone(),
        };
        self.open_file_changes(&files, window, cx);
    }

    /// Shows files at two commits in the multi diff editor, both sides read by the git extension's file system.
    pub(super) fn open_file_changes(&mut self, files: &[FileChange], window: &mut Window, cx: &mut Context<Self>) {
        let Some(root) = self.git.shown_root.clone() else { return };
        let uri = |side: &Option<(String, Oid)>| side.as_ref().map(|(path, id)| super::pull_requests_view::git_uri(&root.join(path), &id.to_string()));
        let resources: Vec<Value> = files.iter().map(|file| json!({ "originalUri": uri(&file.before), "modifiedUri": uri(&file.after) })).collect();
        let title = match (files, self.git.details.as_slice()) {
            ([file], _) => file.path().to_owned(),
            (_, [details]) => format!("{} {}", details.id.short(), details.message.lines().next().unwrap_or_default()),
            (_, details) => format!("Changes of {} Commits", details.len()),
        };
        self.open_git_diff(title, resources, window, cx);
    }

    pub(super) fn open_git_diff(&mut self, title: String, resources: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        if resources.is_empty() {
            return self.notify_warning("There are no changes to show.");
        }
        self.restore_git_grid(cx);
        let source = json!({ "scheme": "rscode-git-log", "path": format!("/{title}") });
        let options = json!({ "multiDiffSourceUri": source, "title": title, "resources": resources });
        let outcome = self.execute_command("_workbench.openMultiDiffEditor", vec![options], window, cx);
        super::quick_access::show_failure("_workbench.openMultiDiffEditor".to_owned(), outcome, window, cx);
    }

    fn commit_details(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let muted = self.color("descriptionForeground");
        let mut content = div().id("git-details").debug_selector(|| "git-details".into()).size_full().overflow_y_scroll().px(px(12.)).py(px(8.)).flex().flex_col().gap(px(10.));
        for details in &self.git.details {
            let (subject, body) = details.message.split_once('\n').unwrap_or((&details.message, ""));
            let when = date_text(details.time, "%d.%m.%Y at %H:%M");
            let committed = (details.committer != details.author || details.committer_email != details.email || details.commit_time != details.time).then(|| format!("committed by {} <{}> on {}", details.committer, details.committer_email, date_text(details.commit_time, "%d.%m.%Y at %H:%M")));
            let id = details.id;
            let mut people = div().flex().flex_wrap().gap_x(px(6.)).text_color(muted);
            people = people.child(div().id(SharedString::from(format!("git-details-{id}"))).cursor_pointer().text_color(self.color("textLink.foreground")).child(id.short()).on_click(cx.listener(move |_, _: &ClickEvent, _, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(id.to_string())))));
            people = people.child(div().min_w_0().child(format!("{} <{}> on {when}", details.author, details.email)));
            let body = body.trim_matches('\n');
            content = content.child(
                div()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(div().font_weight(gpui::FontWeight::SEMIBOLD).child(subject.to_owned()))
                    .children((!body.is_empty()).then(|| div().child(body.to_owned())))
                    .child(div().flex().items_center().gap(px(8.)).child(self.avatar_circle(&details.email, &details.author, 26.)).child(people.flex_1().min_w_0()))
                    .children(committed.map(|text| div().text_color(muted).child(text))),
            );
        }
        let count = self.git.selected.len();
        if count > self.git.details.len() {
            content = content.child(div().flex_none().text_color(muted).child(format!("and {} more commits", count - self.git.details.len())));
        }
        if let Some(containing) = self.git.containing.as_ref().filter(|names| !names.is_empty()) {
            let branches = if containing.len() == 1 { "1 reference".to_owned() } else { format!("{} references", containing.len()) };
            content = content.child(div().flex_none().text_color(muted).child(format!("In {branches}: {}", containing.iter().take(40).map(String::as_str).collect::<Vec<_>>().join(", "))));
        }
        content
    }

    /// Takes over what git ran since the last draw.
    fn read_git_console(&mut self) {
        let git = &mut self.git;
        if git.console.last_id() == git.console_last {
            return;
        }
        let follows = {
            let handle = git.console_scroll.0.borrow().base_handle.clone();
            f32::from(handle.max_offset().y + handle.offset().y) < 2. * TREE_ROW
        };
        for entry in git.console.since(git.console_last) {
            let time: chrono::DateTime<chrono::Local> = entry.time.into();
            let root = entry.root.file_name().unwrap_or_default().to_string_lossy();
            git.console_lines.push((true, format!("{} [{root}] {}", time.format("%H:%M:%S%.3f"), entry.command.replace('\n', " ")).into()));
            git.console_lines.extend(entry.output.lines().map(|line| (false, line.to_owned().into())));
            let seconds = entry.elapsed.as_secs_f32();
            match entry.code {
                Some(0) if seconds < 1. => {}
                Some(0) => git.console_lines.push((false, format!("finished in {seconds:.1} s").into())),
                Some(code) => git.console_lines.push((false, format!("exit code {code}, {seconds:.1} s").into())),
                None => git.console_lines.push((false, format!("stopped after {seconds:.1} s").into())),
            }
            git.console_last = entry.id;
        }
        let extra = git.console_lines.len().saturating_sub(CONSOLE_LINES);
        git.console_lines.drain(..extra);
        if follows {
            git.console_scroll.scroll_to_item(git.console_lines.len().saturating_sub(1), ScrollStrategy::Bottom);
        }
    }

    fn git_console(&mut self, cx: &mut Context<Self>) -> Div {
        self.read_git_console();
        let bar = self
            .action_bar(CONSOLE_BAR, true, div(), cx)
            .w(px(TOOLBAR_WIDTH))
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .pt(px(5.))
            .border_r_1()
            .border_color(self.git_line())
            .child(self.git_button(CONSOLE_BAR, "git-console-end", "arrow-down", "Scroll to the End", (true, false), cx, |workbench, _, cx| {
                workbench.git.console_scroll.scroll_to_item(workbench.git.console_lines.len().saturating_sub(1), ScrollStrategy::Bottom);
                cx.notify();
            }))
            .child(self.git_button(CONSOLE_BAR, "git-console-copy", "copy", "Copy All", (!self.git.console_lines.is_empty(), false), cx, |workbench, _, cx| {
                let text = workbench.git.console_lines.iter().map(|(_, line)| line.as_ref()).collect::<Vec<_>>().join("\n");
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
            }))
            .child(self.git_button(CONSOLE_BAR, "git-console-clear", "clear-all", "Clear All", (!self.git.console_lines.is_empty(), false), cx, |workbench, _, cx| {
                workbench.git.console.clear();
                workbench.git.console_lines.clear();
                cx.notify();
            }));
        let content = match self.git.console_lines.is_empty() {
            true => self.git_message("The git commands you run show here."),
            false => {
                let font = self.setting("editor.fontFamily").as_str().and_then(|fonts| fonts.split(',').next()).map(|font| font.trim().trim_matches(['\'', '"']).to_owned()).unwrap_or_else(|| "Menlo".into());
                let lines = uniform_list("git-console-lines", self.git.console_lines.len(), cx.processor(|workbench, range: Range<usize>, _, _| {
                    range.filter_map(|index| workbench.git.console_lines.get(index)).map(|(command, line)| div().h(px(20.)).px(px(10.)).whitespace_nowrap().text_color(workbench.color(if *command { "textLink.foreground" } else { "foreground" })).child(line.clone())).collect::<Vec<_>>()
                }))
                .track_scroll(&self.git.console_scroll)
                .size_full();
                let handle = self.git.console_scroll.0.borrow().base_handle.clone();
                div().flex_1().min_w_0().relative().font_family(font).text_size(px(12.)).debug_selector(|| "git-console".into()).child(lines).child(self.scrollable_layer("git-console", &handle, cx))
            }
        };
        div().size_full().flex().child(bar).child(content)
    }

    fn git_worktrees(&self, cx: &mut Context<Self>) -> Div {
        let removable = self.git.worktree_focused.and_then(|row| self.git.worktrees.get(row)).is_some_and(|tree| !tree.main) && self.git.busy.is_none();
        let bar = self
            .action_bar(WORKTREES_BAR, true, div(), cx)
            .w(px(TOOLBAR_WIDTH))
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .pt(px(5.))
            .border_r_1()
            .border_color(self.git_line())
            .child(self.git_button(WORKTREES_BAR, "git-worktree-add", "add", "New Worktree...", (self.git.repository.is_some() && self.git.busy.is_none(), false), cx, |workbench, window, cx| workbench.add_git_worktree(window, cx)))
            .child(self.git_button(WORKTREES_BAR, "git-worktree-remove", "trash", "Remove Worktree...", (removable, false), cx, |workbench, window, cx| {
                if let Some(tree) = workbench.git.worktree_focused.and_then(|row| workbench.git.worktrees.get(row)).cloned() {
                    workbench.remove_git_worktree(tree, window, cx);
                }
            }))
            .child(self.git_button(WORKTREES_BAR, "git-worktree-refresh", "refresh", "Refresh", (true, false), cx, |workbench, _, cx| workbench.load_worktrees(cx)));
        let muted = self.color("descriptionForeground");
        let mut list = div().id("git-worktrees").debug_selector(|| "git-worktrees".into()).role(Role::List).aria_label("Worktrees").flex_1().min_w_0().h_full().overflow_y_scroll();
        for (row, tree) in self.git.worktrees.iter().enumerate() {
            let branch = tree.branch.as_deref().map(git_log::short_name).map(str::to_owned).or_else(|| tree.head.map(|head| head.short())).unwrap_or_default();
            let marks = [(tree.main, "main worktree"), (tree.bare, "bare"), (tree.locked, "locked"), (tree.prunable, "folder is missing")].into_iter().filter(|(on, _)| *on).map(|(_, text)| text).collect::<Vec<_>>().join(", ");
            let path = tree.path.clone();
            let item = self
                .git_tree_row("git-worktree", row, 0, self.git.worktree_focused == Some(row), true)
                .role(Role::ListItem)
                .aria_label(format!("{branch}, {}, {marks}", tree.path.display()))
                .child(self.icon(if self.git.shown_root.as_ref() == Some(&tree.path) { "check" } else { "git-branch" }, 18., 14., self.color("foreground")))
                .child(div().ml(px(4.)).w(px(260.)).flex_none().truncate().child(branch))
                .child(div().min_w_0().truncate().text_color(muted).child(tree.path.display().to_string()))
                .child(div().ml(px(12.)).flex_none().text_color(muted).child(marks))
                .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                    workbench.git.worktree_focused = Some(row);
                    if event.click_count() == 2 {
                        workbench.open_git_worktree(&path, window, cx);
                    }
                    cx.notify();
                }))
                .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    workbench.git.worktree_focused = Some(row);
                    workbench.show_worktree_menu(row, event.position, window, cx);
                }));
            list = list.child(item);
        }
        div().size_full().flex().child(bar).child(list)
    }
}

#[cfg(test)]
impl Workbench {
    /// For the frame-time test: asks for the next page and gives the rows so far.
    pub(super) fn load_git_log_to_the_end(&mut self, cx: &mut Context<Self>) -> usize {
        self.load_more_commits(cx);
        self.git.log.commits.len()
    }

    pub(super) fn git_log_center(&self) -> gpui::Point<gpui::Pixels> {
        self.git.scroll.0.borrow().base_handle.bounds().center()
    }

    pub(super) fn git_log_scrolled(&self) -> f32 {
        -f32::from(self.git.scroll.0.borrow().base_handle.offset().y)
    }
}

impl Options {
    fn size(&mut self, sash: Sash) -> &mut f32 {
        match sash {
            Sash::Branches => &mut self.branches_width,
            Sash::Details => &mut self.details_width,
            Sash::Files => &mut self.files_height,
            Sash::Refs => &mut self.refs_width,
            Sash::Graph => &mut self.graph_width,
            Sash::Author => &mut self.author_width,
            Sash::Date => &mut self.date_width,
            Sash::Hash => &mut self.hash_width,
        }
    }
}

/// What a pick of a filter's values does.
enum Choice {
    Root(PathBuf),
    Branch(String),
    Me,
    User(String),
    AskUser,
    Days(i64),
    AskDates,
    Path(String),
    AskPath,
    PickPaths,
}

/// Where a listCommands.ts command moves the focus in a list of `count` rows; `None` when it does not move it.
pub(super) fn list_target(id: &str, focus: Option<usize>, count: usize, page: usize) -> Option<usize> {
    let last = count.checked_sub(1)?;
    let target = match id {
        "list.focusDown" | "list.focusAnyDown" | "list.expandSelectionDown" => focus.map_or(0, |row| row + 1),
        "list.focusUp" | "list.focusAnyUp" | "list.expandSelectionUp" => focus.map_or(last, |row| row.saturating_sub(1)),
        "list.focusPageDown" => focus.map_or(0, |row| row + page),
        "list.focusPageUp" => focus.map_or(0, |row| row.saturating_sub(page)),
        "list.focusFirst" | "list.focusAnyFirst" => 0,
        "list.focusLast" | "list.focusAnyLast" => last,
        _ => return None,
    };
    Some(target.min(last))
}
