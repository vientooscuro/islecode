//! The Pull Requests view container of the islands design, after PyCharm's tool window: a search field, the filters as
//! chips, and the pull requests of the active repository's GitHub remote. A row opens its changes in the multi diff
//! editor. The model, GitHub and git are in `pull_requests.rs`, called on the background and only while the view shows.

use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gpui::{AnyElement, Bounds, ClickEvent, ClipboardItem, Context, Div, FocusHandle, KeyDownEvent, MouseButton, MouseDownEvent, Pixels, Role, ScrollStrategy, Stateful, Task, UniformListScrollHandle, Window, div, prelude::*, px, uniform_list};
use serde_json::{Value, json};

use super::Workbench;
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook, InputView};
use super::search_view::SideBarView;
use crate::commands::Outcome;
use crate::input_box::InputBox;
use crate::menus::MenuAction;
use crate::notifications::{Notification, Severity};
use crate::pull_requests::{self, Checks, Connection, Filters, Git, List, Load, ME, Problem, PullRequest, Review, ReviewFilter, Session, Sort, State, StateFilter, System};
use crate::quick_input::{Entry, Item, Kind, QuickInput};

#[cfg(test)]
mod tests;

pub(super) const PULL_REQUESTS_CONTAINER: &str = "workbench.view.pullRequests";
pub(super) const PULL_REQUESTS_ICON: &str = "git-pull-request";
pub(crate) const SHOW_PULL_REQUESTS: &str = PULL_REQUESTS_CONTAINER;
pub(crate) const REFRESH: &str = "pullRequests.refresh";
const CLEAR_FILTERS: &str = "pullRequests.clearFilters";
const TITLE_BAR: &str = "pull-requests-title";
const FILTER_BAR: &str = "pull-requests-filters";
const LINK_BAR: &str = "pull-requests-links";
const ROW_HEIGHT: f32 = 44.;
/// A list older than this loads again when the view is shown again.
const STALE_AFTER: Duration = Duration::from_secs(60);
const SEARCH_DELAY: Duration = Duration::from_millis(500);

/// A filter as its chip, in their order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Chip {
    State,
    Author,
    Label,
    Assignee,
    Review,
    Sort,
}

impl Chip {
    const ALL: [Chip; 6] = [Chip::State, Chip::Author, Chip::Label, Chip::Assignee, Chip::Review, Chip::Sort];

    fn name(self) -> &'static str {
        match self {
            Chip::State => "State",
            Chip::Author => "Author",
            Chip::Label => "Label",
            Chip::Assignee => "Assignee",
            Chip::Review => "Review",
            Chip::Sort => "Sort",
        }
    }

    fn value(self, filters: &Filters) -> Option<String> {
        let person = |login: &Option<String>| login.as_deref().map(|login| if login == ME { "Me".to_owned() } else { login.strip_prefix("app/").unwrap_or(login).to_owned() });
        match self {
            Chip::State => filters.state.map(|state| state.label().to_owned()),
            Chip::Author => person(&filters.author),
            Chip::Label => filters.label.clone(),
            Chip::Assignee => person(&filters.assignee),
            Chip::Review => filters.review.map(|review| review.label().to_owned()),
            Chip::Sort => filters.sort.map(|sort| sort.label().to_owned()),
        }
    }

    fn clear(self, filters: &mut Filters) {
        match self {
            Chip::State => filters.state = None,
            Chip::Author => filters.author = None,
            Chip::Label => filters.label = None,
            Chip::Assignee => filters.assignee = None,
            Chip::Review => filters.review = None,
            Chip::Sort => filters.sort = None,
        }
    }
}

pub struct PullRequestsView {
    pub search: InputBox,
    pub search_view: InputView,
    pub search_focus: FocusHandle,
    search_task: Option<Task<()>>,
    pub(super) list_focus: FocusHandle,
    scroll: UniformListScrollHandle,
    filters: Filters,
    list: List,
    /// The repository the list is of; None until the view shows with one.
    git: Option<Git>,
    /// Its remote and token, read again by a refresh.
    session: Option<Arc<Session>>,
    /// When the list was last answered, on the executor's clock, and whether the window's last draw showed the view.
    answered_at: Option<Instant>,
    shown: bool,
    /// The focused and selected row, by number.
    focused: Option<u64>,
    /// The pull request being opened or checked out, one at a time, and what its row says meanwhile.
    busy: Option<(u64, &'static str)>,
    connection: Arc<dyn Connection>,
}

impl PullRequestsView {
    pub fn new(cx: &mut gpui::App) -> Self {
        PullRequestsView {
            search: InputBox::default(),
            search_view: InputView::default(),
            search_focus: cx.focus_handle().tab_stop(true),
            search_task: None,
            list_focus: cx.focus_handle().tab_stop(true),
            scroll: UniformListScrollHandle::new(),
            filters: Filters::open(),
            list: List::default(),
            git: None,
            session: None,
            answered_at: None,
            shown: false,
            focused: None,
            busy: None,
            connection: Arc::new(System),
        }
    }

    /// The topmost row in view and how far it is scrolled past the top; None at the top of the list.
    fn place(&self) -> Option<(u64, f32)> {
        let top = -f32::from(self.scroll.0.borrow().base_handle.offset().y);
        let row = self.list.items.get((top / ROW_HEIGHT) as usize).filter(|_| top >= 1.)?;
        Some((row.number, top % ROW_HEIGHT))
    }

    /// Scrolls the row of `place` back to where it was, when the list still has it.
    fn restore_place(&self, place: Option<(u64, f32)>) {
        let Some((number, past)) = place else { return };
        let Some(row) = self.list.items.iter().position(|item| item.number == number) else { return };
        self.scroll.0.borrow().base_handle.set_offset(gpui::point(px(0.), px(-(row as f32 * ROW_HEIGHT + past))));
    }

    fn focused_row(&self) -> Option<usize> {
        self.list.items.iter().position(|item| Some(item.number) == self.focused)
    }
}

impl Workbench {
    /// Whether the window has the container: only the islands design does.
    pub(super) fn pull_requests_shown(&self) -> bool {
        self.islands_design()
    }

    pub(super) fn register_pull_requests_commands(&mut self) {
        self.commands.register(PULL_REQUESTS_CONTAINER, |workbench, _, window, cx| {
            workbench.open_pull_requests(window, cx);
            Outcome::done()
        });
        self.commands.register(REFRESH, |workbench, _, window, cx| {
            // Requests run for a visible list only.
            if !workbench.pull_requests_visible() {
                workbench.open_pull_requests(window, cx);
            }
            workbench.refresh_pull_requests(cx);
            Outcome::done()
        });
        self.commands.register(CLEAR_FILTERS, |workbench, _, _, cx| {
            workbench.pull_requests.search.set_value(String::new());
            workbench.filter_pull_requests(|filters| *filters = Filters::default(), cx);
            Outcome::done()
        });
    }

    /// The view shows and its search field takes the focus.
    pub(super) fn open_pull_requests(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.pull_requests_shown() {
            return;
        }
        self.show_view_container(PULL_REQUESTS_CONTAINER, cx);
        window.focus(&self.pull_requests.search_focus.clone(), cx);
        cx.notify();
    }

    /// The git repository the view is of: the active source control's, as the git extension found it. None in an
    /// untrusted workspace, where no program may run.
    fn pull_requests_git(&self) -> Option<Git> {
        if !self.workspace_trust.is_trusted() {
            return None;
        }
        let is_git = |provider: &&crate::scm::Provider| provider.id == "git" && provider.root_uri["scheme"] == "file";
        let provider = self.active_scm_provider().filter(is_git).or_else(|| self.scm.model.providers.iter().find(is_git))?;
        let (_, root) = super::host_requests::uri_parts(&provider.root_uri).ok()?;
        Some(Git { program: self.git_program(), root })
    }

    /// `git.path`, a path or a list of them, else the git on PATH.
    pub(super) fn git_program(&self) -> String {
        let setting = self.setting("git.path");
        let paths = setting.as_array().map_or(std::slice::from_ref(&setting), Vec::as_slice);
        paths.iter().filter_map(Value::as_str).find(|path| Path::new(path).is_absolute() && Path::new(path).is_file()).unwrap_or("git").to_owned()
    }

    fn pull_requests_visible(&self) -> bool {
        self.side_bar_view == SideBarView::PullRequests && self.side_bar_visible() && self.pull_requests_shown()
    }

    /// Runs on each draw of the window: the first page loads once the view shows a repository it has not loaded, and an
    /// old list again when the view comes back.
    pub(super) fn update_pull_requests(&mut self, cx: &mut Context<Self>) {
        let visible = self.pull_requests_visible();
        let was_visible = std::mem::replace(&mut self.pull_requests.shown, visible);
        if !visible {
            if self.side_bar_view == SideBarView::PullRequests && !self.pull_requests_shown() {
                self.side_bar_view = SideBarView::Explorer;
            }
            return;
        }
        let git = self.pull_requests_git();
        if self.pull_requests.git == git {
            let view = &self.pull_requests;
            let stale = view.answered_at.is_some_and(|answered| cx.background_executor().now().duration_since(answered) > STALE_AFTER);
            if !was_visible && stale && !view.list.loading {
                self.load_pull_requests(Load::Again, cx);
            }
            return;
        }
        let view = &mut self.pull_requests;
        view.list.clear();
        view.session = None;
        view.answered_at = None;
        view.focused = None;
        view.busy = None;
        view.git = git;
        self.load_pull_requests(Load::First, cx);
    }

    fn refresh_pull_requests(&mut self, cx: &mut Context<Self>) {
        self.pull_requests.session = None;
        self.load_pull_requests(Load::First, cx);
    }

    /// Asks for rows; those there are stay until the answer comes.
    fn load_pull_requests(&mut self, load: Load, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let view = &mut self.pull_requests;
        let Some(git) = view.git.clone().filter(|_| trusted) else { return };
        let (id, cursor) = view.list.begin(load);
        let count = view.list.items.len();
        let (connection, filters, session) = (view.connection.clone(), view.filters.clone(), view.session.clone());
        let answer = cx.background_executor().spawn(async move {
            let session = match session {
                Some(session) => session,
                None => match pull_requests::connect(&*connection, &git) {
                    Ok(session) => Arc::new(session),
                    Err(problem) => return (None, Err(problem)),
                },
            };
            let page = match load {
                Load::Again => pull_requests::reload(&*connection, &session, &filters, count),
                _ => pull_requests::load(&*connection, &session, &filters, cursor.as_ref()),
            };
            (Some(session), page)
        });
        cx.spawn(async move |workbench, cx| {
            let (session, page) = answer.await;
            let _ = workbench.update(cx, |workbench, cx| {
                let view = &mut workbench.pull_requests;
                let place = view.place();
                if !view.list.apply(id, load, page) {
                    return;
                }
                view.session = session;
                if load != Load::Next {
                    view.answered_at = Some(cx.background_executor().now());
                }
                if load == Load::Again {
                    view.restore_place(place);
                }
                if load == Load::First {
                    view.scroll.scroll_to_item(view.focused_row().unwrap_or(0), ScrollStrategy::Top);
                    let status = match &view.list.problem {
                        Some(problem) => problem.to_string(),
                        None => count_label(view.list.total),
                    };
                    workbench.aria_status(&status);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Changes the filters and loads the list again when that made a difference.
    fn filter_pull_requests(&mut self, change: impl FnOnce(&mut Filters), cx: &mut Context<Self>) {
        let view = &mut self.pull_requests;
        view.search_task = None;
        let before = view.filters.clone();
        change(&mut view.filters);
        view.filters.text = view.search.value.trim().to_owned();
        if view.filters != before {
            self.load_pull_requests(Load::First, cx);
        }
        cx.notify();
    }

    /// The search field changed: the list loads once the typing pauses, at once when the field is empty.
    pub(super) fn edit_pull_requests_search(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let view = &mut self.pull_requests;
        let before = view.search.value.clone();
        edit(&mut view.search);
        cx.notify();
        if view.search.value == before {
            return;
        }
        if view.search.value.trim().is_empty() {
            return self.filter_pull_requests(|_| {}, cx);
        }
        self.pull_requests.search_task = Some(cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(SEARCH_DELAY).await;
            let _ = workbench.update(cx, |workbench, cx| workbench.filter_pull_requests(|_| {}, cx));
        }));
    }

    /// Whether the keyboard focus is in the view, its bars included.
    pub(super) fn pull_requests_focused(&self, bar: Option<&str>, window: &Window) -> bool {
        bar.is_some_and(|bar| [TITLE_BAR, FILTER_BAR, LINK_BAR].contains(&bar)) || self.pull_requests.search_focus.is_focused(window) || self.pull_requests.list_focus.is_focused(window)
    }

    pub(super) fn pull_requests_context(&self, window: &Window, context: &mut crate::contextkey::KeyContext) {
        let view = &self.pull_requests;
        let (input, list) = (view.search_focus.is_focused(window), view.list_focus.is_focused(window));
        context.insert("activeViewlet".into(), json!(PULL_REQUESTS_CONTAINER));
        context.insert("sideBarFocus".into(), json!(input || list));
        for key in ["inputFocus", "inputBoxFocus"].into_iter().filter(|_| input) {
            context.insert(key.into(), json!(true));
        }
        if list {
            context.insert("listFocus".into(), json!(true));
        }
    }

    /// listCommands.ts on the rows while they have the focus; false for another list's command.
    pub(super) fn pull_requests_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let view = &self.pull_requests;
        if !view.list_focus.is_focused(window) {
            return false;
        }
        let count = view.list.items.len();
        if count == 0 {
            return true;
        }
        let focus = view.focused_row();
        let page = (f32::from(view.scroll.0.borrow().base_handle.bounds().size.height) / ROW_HEIGHT).floor().max(1.) as usize;
        let target = match id {
            "list.focusDown" | "list.focusAnyDown" => focus.map_or(0, |row| row + 1),
            "list.focusUp" | "list.focusAnyUp" => focus.map_or(count - 1, |row| row.saturating_sub(1)),
            "list.focusPageDown" => focus.map_or(0, |row| row + page),
            "list.focusPageUp" => focus.map_or(0, |row| row.saturating_sub(page)),
            "list.focusFirst" | "list.focusAnyFirst" => 0,
            "list.focusLast" | "list.focusAnyLast" => count - 1,
            "list.select" => {
                if let Some(row) = focus {
                    self.open_pull_request(self.pull_requests.list.items[row].clone(), window, cx);
                }
                return true;
            }
            "list.clear" => {
                self.pull_requests.focused = None;
                cx.notify();
                return true;
            }
            _ => return true,
        };
        let target = target.min(count - 1);
        self.pull_requests.focused = Some(self.pull_requests.list.items[target].number);
        self.pull_requests.scroll.scroll_to_item(target, ScrollStrategy::Nearest);
        cx.notify();
        true
    }

    /// Runs `work` for one pull request on the background with its row saying `label`; `done` gets the answer unless
    /// the view went to another repository meanwhile. A failure is a notification.
    fn with_pull_request<T: Send + 'static>(
        &mut self,
        number: u64,
        label: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        work: impl FnOnce(&dyn Connection, &Session, &Git) -> Result<T, Problem> + Send + 'static,
        done: impl FnOnce(&mut Workbench, T, &Git, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        let trusted = self.workspace_trust.is_trusted();
        let view = &mut self.pull_requests;
        let (Some(git), Some(session), true) = (view.git.clone(), view.session.clone(), trusted && view.busy.is_none()) else { return };
        view.busy = Some((number, label));
        let connection = view.connection.clone();
        let answer = cx.background_executor().spawn({
            let git = git.clone();
            async move { work(&*connection, &session, &git) }
        });
        cx.spawn_in(window, async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                if workbench.pull_requests.git.as_ref() != Some(&git) {
                    return;
                }
                workbench.pull_requests.busy = None;
                match answer {
                    Ok(answer) => done(workbench, answer, &git, window, cx),
                    Err(problem) => workbench.notify_error(problem.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Fetches the pull request's commits and shows its changes in the multi diff editor, both sides read by the git
    /// extension's file system.
    fn open_pull_request(&mut self, pull_request: Arc<PullRequest>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.pull_requests.session.clone() else { return };
        let number = pull_request.number;
        let title = format!("#{number} {}", pull_request.title);
        let source = json!({ "scheme": "rscode-pull-request", "path": format!("/{}/{}/{}/{number}", session.repository.host, session.repository.owner, session.repository.name) });
        self.with_pull_request(
            number,
            "Loading Changes...",
            window,
            cx,
            move |connection, session, git| pull_requests::changes(connection, session, git, &pull_request),
            move |workbench, changes, git, window, cx| {
                if changes.files.is_empty() {
                    workbench.notify(Notification::new(Severity::Info, format!("Pull request #{number} changes no files.")));
                    return;
                }
                let uri = |path: &Option<String>, commit: &str| path.as_ref().map(|path| git_uri(&git.root.join(path), commit));
                let resources: Vec<Value> = changes.files.iter().map(|file| json!({ "originalUri": uri(&file.original, &changes.base), "modifiedUri": uri(&file.modified, &changes.head) })).collect();
                let options = json!({ "multiDiffSourceUri": source, "title": title, "resources": resources });
                drop(workbench.execute_command("_workbench.openMultiDiffEditor", vec![options], window, cx));
            },
        );
    }

    fn check_out_pull_request(&mut self, number: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.with_pull_request(
            number,
            "Checking Out...",
            window,
            cx,
            move |connection, session, git| pull_requests::check_out(connection, session, git, number),
            |workbench, branch, _, _, _| {
                workbench.notify(Notification::new(Severity::Info, format!("Checked out {branch}.")));
            },
        );
    }

    /// A menu whose items run closures, checked as their flag says; None is a separator.
    pub(super) fn show_pull_requests_menu(&mut self, items: Vec<Option<(String, bool, super::context_menu::ItemRun)>>, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let mut runs = HashMap::new();
        let actions = items
            .into_iter()
            .map(|item| {
                let Some((title, checked, run)) = item else { return MenuAction::Separator };
                let id = format!("pull-requests-menu-{}", runs.len());
                runs.insert(id.clone(), run);
                MenuAction::Command { id, title, enabled: true, checked, alt: None }
            })
            .collect();
        let context = self.key_context(window);
        self.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
        if let Some(menu) = self.context_menu.as_mut() {
            menu.item_runs = runs;
        }
    }

    fn show_pull_request_menu(&mut self, pull_request: Arc<PullRequest>, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.pull_requests.session.clone() else { return };
        let number = pull_request.number;
        let url = session.repository.web_url(number);
        let link = url.clone();
        let item = |title: &str, run: super::context_menu::ItemRun| Some((title.to_owned(), false, run));
        let items = vec![
            item("Open Changes", Rc::new(move |workbench, window, cx| workbench.open_pull_request(pull_request.clone(), window, cx))),
            item("Check Out", Rc::new(move |workbench, window, cx| workbench.check_out_pull_request(number, window, cx))),
            None,
            item("Open in Browser", Rc::new(move |workbench, window, cx| {
                let options = super::opener::OpenOptions { open_external: true, ..Default::default() };
                drop(workbench.open_link(super::opener::Target::Text(url.clone()), options, window, cx));
            })),
            item("Copy Link", Rc::new(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(link.clone())))),
        ];
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    /// A chip's values: a menu, or a pick where there can be many.
    fn choose_pull_requests_filter(&mut self, chip: Chip, window: &mut Window, cx: &mut Context<Self>) {
        type Choice = (String, bool, Filters);
        let filters = &self.pull_requests.filters;
        let signed_in = self.pull_requests.session.as_ref().is_some_and(|session| session.signed_in());
        let choices: Vec<Choice> = match chip {
            Chip::State => StateFilter::ALL.into_iter().map(|state| (state.label().to_owned(), filters.state == Some(state), Filters { state: Some(state), ..filters.clone() })).collect(),
            Chip::Review => ReviewFilter::ALL.into_iter().filter(|review| signed_in || !review.needs_sign_in()).map(|review| (review.label().to_owned(), filters.review == Some(review), Filters { review: Some(review), ..filters.clone() })).collect(),
            Chip::Sort => Sort::ALL.into_iter().map(|sort| (sort.label().to_owned(), filters.sort.unwrap_or(Sort::Newest) == sort, Filters { sort: Some(sort), ..filters.clone() })).collect(),
            Chip::Author | Chip::Label | Chip::Assignee => return self.pick_pull_requests_filter(chip, signed_in, window, cx),
        };
        let items = choices
            .into_iter()
            .map(|(title, checked, filters)| {
                let run: super::context_menu::ItemRun = Rc::new(move |workbench, _, cx| {
                    let filters = filters.clone();
                    workbench.filter_pull_requests(|current| *current = filters, cx);
                });
                Some((title, checked, run))
            })
            .collect();
        let anchor = self.drawn_action_bar_item_bounds(FILTER_BAR, chip.name(), cx);
        self.show_pull_requests_menu(items, anchor, window, cx);
    }

    /// The author, label or assignee among the known ones, or any other typed in.
    fn pick_pull_requests_filter(&mut self, chip: Chip, signed_in: bool, window: &mut Window, cx: &mut Context<Self>) {
        let list = &self.pull_requests.list;
        let known = match chip {
            Chip::Label => list.labels(),
            Chip::Author => list.authors(),
            _ => list.assignees(),
        };
        let what = chip.name();
        let mut values: Vec<String> = Vec::with_capacity(known.len() + 1);
        values.extend((signed_in && chip != Chip::Label).then(|| ME.to_owned()));
        values.extend(known);
        let item = |handle: usize, label: &str| Item { handle: handle as i64, label: label.to_owned(), ..Item::default() };
        let mut entries: Vec<Entry> = values.iter().enumerate().map(|(index, value)| Entry::Item(item(index, if value == ME { "Me" } else { value }))).collect();
        entries.push(Entry::Item(Item { always_show: true, ..item(values.len(), &format!("Enter Another {what}...")) }));
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some(format!("Select the {what} of the Pull Requests"));
        input.set_items(entries);
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(index) = picked.await.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
            let value = match values.into_iter().nth(index as usize) {
                Some(value) => value,
                None => {
                    let mut input = QuickInput::new(0, Kind::InputBox);
                    input.placeholder = Some(what.to_owned());
                    let Ok(typed) = workbench.update_in(cx, |workbench, window, cx| workbench.ask_input(input, window, cx)) else { return };
                    let typed = typed.await.ok().and_then(Result::ok).and_then(|value| value.as_str().map(|value| value.trim().trim_start_matches('@').to_owned()));
                    let Some(typed) = typed.filter(|typed| !typed.is_empty()) else { return };
                    typed
                }
            };
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.filter_pull_requests(
                    |filters| match chip {
                        Chip::Label => filters.label = Some(value),
                        Chip::Author => filters.author = Some(value),
                        _ => filters.assignee = Some(value),
                    },
                    cx,
                )
            });
        })
        .detach();
    }

    /// The view: the title with Refresh, then the search field, the chips and the rows.
    pub(super) fn pull_requests_side_bar(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let refresh = self.search_action("refresh", REFRESH, self.pull_requests.git.is_some(), cx).role(Role::Button).aria_label("Refresh");
        let refresh = self.action_bar_item(TITLE_BAR, REFRESH, refresh, cx).child(self.hover_target(REFRESH, HoverContent::Text("Refresh".into()), HoverOptions::element()));
        let actions = self.action_bar(TITLE_BAR, false, div().flex().flex_none().child(refresh), cx);
        let frame = self.side_bar_frame().text_color(self.foreground_or("sideBar.foreground")).child(self.side_bar_title_text("Pull Requests".into()).child(actions));
        // The bar's links are drawn anew each frame, or none are.
        self.forget_action_bar_items(LINK_BAR);
        if !self.workspace_trust.is_trusted() {
            let link = self.pull_requests_link("workbench.trust.manage", "Manage Workspace Trust", cx);
            return frame.child(self.pull_requests_message("Pull requests are not available in Restricted Mode.", None, Some(link)));
        }
        if self.pull_requests.git.is_none() {
            return frame.child(self.pull_requests_message("Open a folder with a Git repository to see its pull requests.", None, None));
        }
        frame.child(self.pull_requests_search(window, cx)).child(self.pull_requests_chips(cx)).child(self.pull_requests_content(window, cx))
    }

    fn pull_requests_search(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.pull_requests.search_focus.is_focused(window);
        let border = if focused { self.color("focusBorder") } else { self.theme.color("input.border").unwrap_or(self.color("input.background")) };
        let input = div()
            .h(px(28.))
            .flex()
            .items_center()
            .px(px(4.))
            .border_1()
            .rounded(px(4.))
            .bg(self.color("input.background"))
            .border_color(border)
            .text_color(self.foreground_or("input.foreground"))
            .debug_selector(|| "pull-requests-search".into())
            .child(self.icon("search", 20., 14., self.foreground_or("icon.foreground")))
            .child(self.input_text(InputId::PullRequestsSearch, InputLook { password: false, placeholder: Some("Search Pull Requests".into()), focused }, cx))
            // The arrow leaves the field for the rows, as in the Search view.
            .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "down" && !event.keystroke.modifiers.modified() && !workbench.pull_requests.list.items.is_empty() {
                    cx.stop_propagation();
                    let first = workbench.pull_requests.list.items[0].number;
                    workbench.pull_requests.focused.get_or_insert(first);
                    window.focus(&workbench.pull_requests.list_focus.clone(), cx);
                    cx.notify();
                }
            }));
        div().flex_none().px(px(8.)).py(px(4.)).child(input)
    }

    fn pull_requests_chips(&self, cx: &mut Context<Self>) -> Div {
        let filters = &self.pull_requests.filters;
        let marked = filters.narrows();
        let muted = self.color("descriptionForeground");
        let foreground = self.foreground_or("sideBar.foreground");
        let funnel = div()
            .relative()
            .flex_none()
            .child(self.icon("filter", 20., 16., self.foreground_or("icon.foreground")))
            .when(marked, |funnel| funnel.child(div().absolute().top(px(1.)).right(px(1.)).size(px(5.)).rounded_full().bg(self.color("charts.green"))));
        let mut bar = self.action_bar(FILTER_BAR, false, div(), cx).flex_none().flex().flex_wrap().items_center().gap_x(px(4.)).gap_y(px(2.)).px(px(8.)).pb(px(6.)).child(funnel);
        for chip in Chip::ALL {
            let name = chip.name();
            let value = chip.value(filters);
            let hover = self.color("toolbar.hoverBackground");
            let label = value.clone().unwrap_or_else(|| name.to_owned());
            let aria = value.as_ref().map_or_else(|| format!("{name}: Any"), |value| format!("{name}: {value}"));
            let item = div()
                .id(name)
                .debug_selector(move || format!("pull-requests-filter-{name}"))
                .role(Role::Button)
                .aria_label(aria)
                .h(px(22.))
                .max_w(px(160.))
                .flex()
                .items_center()
                .pl(px(4.))
                .rounded(px(4.))
                .cursor_pointer()
                .text_color(if value.is_some() { foreground } else { muted })
                .hover(move |chip| chip.bg(hover))
                .child(div().min_w_0().truncate().pr(px(if value.is_some() { 4. } else { 0. })).child(label))
                .when(value.is_none(), |item| item.child(self.icon("chevron-down", 16., 12., muted)))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| workbench.choose_pull_requests_filter(chip, window, cx)));
            let clear = value.is_some().then(|| {
                let key = format!("clear-{name}");
                let cross = self
                    .icon("close", 18., 12., muted)
                    .id(gpui::SharedString::from(key.clone()))
                    .debug_selector(move || format!("pull-requests-clear-{name}"))
                    .role(Role::Button)
                    .aria_label(format!("Clear {name}"))
                    .rounded(px(4.))
                    .cursor_pointer()
                    .hover(move |cross| cross.bg(hover))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, _, cx| workbench.filter_pull_requests(|filters| chip.clear(filters), cx)));
                self.action_bar_item(FILTER_BAR, &key, cross, cx)
            });
            bar = bar.child(div().flex().items_center().child(self.action_bar_item(FILTER_BAR, name, item, cx)).children(clear));
        }
        bar
    }

    /// The rows, or what stands in their place.
    fn pull_requests_content(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let view = &self.pull_requests;
        let list = &view.list;
        if let Some(problem) = list.problem.as_ref().filter(|_| list.items.is_empty()) {
            let link = self.pull_requests_link(REFRESH, "Try Again", cx);
            return self.pull_requests_message(&problem.to_string(), sign_in_help(problem), Some(link));
        }
        if list.items.is_empty() {
            if !list.answered || list.loading {
                return self.pull_requests_message("Loading...", None, None);
            }
            if !view.filters.narrows() {
                return self.pull_requests_message("No Pull Requests", None, None);
            }
            let link = self.pull_requests_link(CLEAR_FILTERS, "Clear Filters", cx);
            return self.pull_requests_message("No Pull Requests Matching Filters", None, Some(link));
        }
        let anonymous = view.session.as_ref().is_some_and(|session| !session.signed_in());
        let notice = anonymous.then(|| {
            div()
                .debug_selector(|| "pull-requests-signed-out".into())
                .flex_none()
                .px(px(12.))
                .pb(px(6.))
                .text_size(px(11.))
                .text_color(self.color("descriptionForeground"))
                .child("Not signed in. Run gh auth login and refresh to see reviews, checks and private repositories.")
        });
        let list_focused = view.list_focus.is_focused(window);
        let footer = !list.has_more() && (list.loading || list.problem.is_some());
        let rows = uniform_list(
            "pull-requests-list",
            list.items.len() + usize::from(footer),
            cx.processor(move |workbench, range: std::ops::Range<usize>, _, cx| {
                let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |now| now.as_millis() as i64);
                let end = range.end;
                let rows: Vec<AnyElement> = range.map(|row| workbench.pull_request_row(row, list_focused, now, cx)).collect();
                let list = &workbench.pull_requests.list;
                if list.has_more() && end + 5 >= list.items.len() {
                    workbench.load_pull_requests(Load::Next, cx);
                }
                rows
            }),
        )
        .track_scroll(&view.scroll)
        .size_full();
        let handle = view.scroll.0.borrow().base_handle.clone();
        let body = div()
            .id("pull-requests")
            .debug_selector(|| "pull-requests".into())
            .role(Role::List)
            .aria_label(format!("Pull Requests, {}", count_label(list.total)))
            .track_focus(&view.list_focus)
            .relative()
            .flex_1()
            .min_h_0()
            .on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
                // A browser fires `contextmenu` at the focused row on Shift+F10.
                if event.keystroke.key != "f10" || !event.keystroke.modifiers.shift {
                    return;
                }
                let Some(row) = workbench.pull_requests.focused_row() else { return };
                cx.stop_propagation();
                let list = workbench.pull_requests.scroll.0.borrow().base_handle.clone();
                let top = list.bounds().origin.y + list.offset().y + px(ROW_HEIGHT * row as f32);
                let anchor = Bounds::new(gpui::point(list.bounds().origin.x + px(16.), top), gpui::size(px(0.), px(ROW_HEIGHT)));
                workbench.show_pull_request_menu(workbench.pull_requests.list.items[row].clone(), anchor, window, cx);
            }))
            .child(rows)
            .children(self.high_contrast_list_outline(list_focused, view.focused.is_some()))
            .child(self.scrollable_layer("pull-requests", &handle, cx));
        div().flex_1().min_h_0().flex().flex_col().children(notice).child(body)
    }

    fn pull_request_row(&self, row: usize, list_focused: bool, now: i64, cx: &mut Context<Self>) -> AnyElement {
        let view = &self.pull_requests;
        let frame = div().w_full().h(px(ROW_HEIGHT)).px(px(self.pane_row_inset()));
        let Some(item) = view.list.items.get(row).cloned() else {
            let content = match &view.list.problem {
                Some(problem) => {
                    let retry = div().id("pull-requests-retry").role(Role::Button).aria_label("Try Again").flex_none().cursor_pointer().text_color(self.color("textLink.foreground")).child("Try Again").on_click(cx.listener(|workbench, _: &ClickEvent, _, cx| {
                        let failed = workbench.pull_requests.list.failed.unwrap_or(Load::Next);
                        workbench.load_pull_requests(failed, cx)
                    }));
                    div().flex().gap(px(6.)).child(div().min_w_0().truncate().child(problem.to_string())).child(retry)
                }
                None => div().child("Loading..."),
            };
            return frame.flex().items_center().pl(px(16.)).text_color(self.color("descriptionForeground")).child(content.w_full()).into_any_element();
        };
        let number = item.number;
        let focused = view.focused == Some(number);
        let (background, selected_foreground) = match list_focused {
            true => ("list.activeSelectionBackground", "list.activeSelectionForeground"),
            false => ("list.inactiveSelectionBackground", "list.inactiveSelectionForeground"),
        };
        let outlined = list_focused || self.context_menu.as_ref().is_some_and(|menu| menu.focus_to_return.as_ref() == Some(&view.list_focus));
        let outline = self.theme.color("list.focusOutline").or(self.theme.color("focusBorder")).filter(|_| outlined && focused);
        let muted = if focused || self.theme.kind.is_high_contrast() { None } else { Some(self.color("descriptionForeground")) };
        let (state_icon, state_color) = match item.state {
            State::Open => ("git-pull-request", "charts.green"),
            State::Draft => ("git-pull-request-draft", "descriptionForeground"),
            State::Merged => ("git-merge", "charts.purple"),
            State::Closed => ("git-pull-request-closed", "charts.red"),
        };
        let review = item.review.map(|review| match review {
            Review::Approved => ("check", "charts.green"),
            Review::ChangesRequested => ("request-changes", "charts.red"),
            Review::Required => ("eye", "descriptionForeground"),
        });
        let checks = item.checks.map(|checks| match checks {
            Checks::Passed => ("pass", "testing.iconPassed"),
            Checks::Failed => ("error", "testing.iconFailed"),
            Checks::Pending => ("circle-filled", "charts.yellow"),
        });
        let age = crate::timeline::from_now_ago(item.created, now);
        let busy = view.busy.filter(|(busy, _)| *busy == number).map(|(_, label)| label);
        let details = busy.map_or_else(|| format!("#{number} {} {age}", item.author), |label| format!("#{number} {label}"));
        let mut aria = format!("{}, #{number}, {}, {age}, {}", item.title, item.author, item.state.label());
        for label in [item.review.map(Review::label), item.checks.map(Checks::label), busy].into_iter().flatten() {
            aria.push_str(", ");
            aria.push_str(label);
        }
        let mark = |(icon, color): (&'static str, &'static str)| self.icon(icon, 16., 14., self.color(color));
        let menu_item = item.clone();
        let content = div()
            .id(("pull-request", number as usize))
            .debug_selector(move || format!("pull-request-{number}"))
            .role(Role::ListItem)
            .aria_label(aria)
            .aria_selected(focused)
            .when(focused && list_focused, |row| row.aria_active_descendant())
            .relative()
            .size_full()
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(4.))
            .cursor_pointer()
            .when(!focused, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .when(focused, |row| row.bg(self.color(background)).when_some(self.theme.color(selected_foreground), |row, color| row.text_color(color)))
            .when_some(outline, |row, color| row.child(div().absolute().inset_0().rounded(px(4.)).border_1().border_color(color)))
            .child(self.icon(state_icon, 16., 16., self.color(state_color)).flex_none())
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().line_height(px(18.)).truncate().child(item.title.clone()))
                    .child(div().line_height(px(16.)).text_size(px(11.)).truncate().when_some(muted, |details, color| details.text_color(color)).child(details)),
            )
            .children(review.map(mark))
            .children(checks.map(mark))
            .on_click(cx.listener(move |workbench, event: &ClickEvent, window, cx| {
                workbench.pull_requests.focused = Some(number);
                window.focus(&workbench.pull_requests.list_focus.clone(), cx);
                if event.click_count() == 1 {
                    workbench.open_pull_request(item.clone(), window, cx);
                }
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                workbench.pull_requests.focused = Some(number);
                window.focus(&workbench.pull_requests.list_focus.clone(), cx);
                workbench.show_pull_request_menu(menu_item.clone(), Bounds::new(event.position, Default::default()), window, cx);
                cx.notify();
            }));
        frame.child(content).into_any_element()
    }

    /// Centered text in place of the rows, as PyCharm's empty text, with a hint and a link below it.
    fn pull_requests_message(&self, text: &str, hint: Option<String>, link: Option<Stateful<Div>>) -> Div {
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .items_center()
            .pt(px(80.))
            .px(px(16.))
            .gap(px(6.))
            .text_center()
            .debug_selector(|| "pull-requests-message".into())
            .child(div().text_color(self.color("descriptionForeground")).child(text.to_owned()))
            .children(hint.map(|hint| div().text_color(self.color("descriptionForeground")).child(hint)))
            .children(link)
    }

    /// A link that runs `command`, a tab stop of its own.
    fn pull_requests_link(&self, command: &'static str, label: &'static str, cx: &mut Context<Self>) -> Stateful<Div> {
        let hover = self.color("textLink.activeForeground");
        let link = div()
            .id(gpui::SharedString::from(format!("pull-requests-link-{command}")))
            .debug_selector(|| "pull-requests-link".into())
            .role(Role::Link)
            .aria_label(label)
            .cursor_pointer()
            .text_color(self.color("textLink.foreground"))
            .underline()
            .hover(move |link| link.text_color(hover))
            .child(label)
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx))));
        self.action_bar_item(LINK_BAR, command, link, cx)
    }
}

/// `toGitUri` of the git extension: the file at a commit.
pub(super) fn git_uri(path: &Path, commit: &str) -> Value {
    let uri = crate::editor::uri_value("file", path);
    json!({ "scheme": "git", "path": uri["path"], "query": json!({ "path": path.to_string_lossy(), "ref": commit }).to_string() })
}

fn count_label(count: u64) -> String {
    if count == 1 { "1 pull request".to_owned() } else { format!("{count} pull requests") }
}

fn sign_in_help(problem: &Problem) -> Option<String> {
    match problem {
        Problem::NoRemote => Some("For GitHub Enterprise, run gh auth login --hostname with your server's name.".to_owned()),
        problem if problem.asks_sign_in() => Some("To sign in, run gh auth login in a terminal.".to_owned()),
        _ => None,
    }
}
