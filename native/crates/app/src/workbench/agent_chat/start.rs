//! The first screen of an empty chat: what it can do with the project as it is now, and the chats left open.
//! A row attaches its context and fills the draft. It never sends.
use super::super::git_log_view::list_target;
use super::*;
use agent_runtime::Source;
use gpui::{Div, FontWeight, KeyDownEvent, Role, Stateful};
use std::cell::Cell;

const MAX_IDEAS: usize = 4;
const MAX_RECENT: usize = 3;
const MAX_BOARDS: usize = 3;
const ROW: f32 = 28.;
const GAP: f32 = 6.;
/// From this width on, two suggestions stand side by side.
const WIDE: f32 = 620.;
/// Wider, the two columns stop reading as one group.
const MAX_WIDTH: f32 = 860.;
/// Below, the chips over the message field take the title's place.
const SHORT: f32 = 300.;
/// From this height on, the boards have rows of their own under two rows of suggestions.
const ROOM_FOR_BOARDS: f32 = AROUND + 2. * (ROW + GAP) + 24. + ROW;
/// The tabs of the panel, the chat's header, the composer and the first lines of this screen.
const AROUND: f32 = 196.;

pub(in crate::workbench) struct Start {
    pub(in crate::workbench) focus: FocusHandle,
    pub(super) row: usize,
    /// The changed files of a group, by the revision of its resources.
    changed: Cell<(u64, usize)>,
}

impl Start {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            focus: cx.focus_handle().tab_stop(true),
            row: 0,
            changed: Default::default(),
        }
    }
}

/// What a suggestion put into the draft, so the next one replaces it instead of adding to it.
pub(super) struct Suggested {
    text: String,
    label: Option<String>,
    /// The source it attached or connects.
    source: Option<Source>,
}

impl Session {
    /// Takes back an untouched draft whose context did not come.
    pub(super) fn forget_suggestion(&mut self) {
        let Some(last) = &self.suggested else { return };
        if last.text == self.input.value && !self.attachments.iter().any(|item| Some(&item.label) == last.label.as_ref()) {
            self.suggested = None;
            self.input = InputBox::default();
        }
    }
}

enum Idea {
    Changes {
        root: PathBuf,
        files: usize,
    },
    Problems {
        errors: usize,
        warnings: usize,
    },
    Data {
        source: Source,
        connected: bool,
    },
    /// The boards, where a short panel has no room for their own rows.
    Boards {
        title: String,
        count: usize,
    },
    Selection {
        file: String,
    },
    File {
        path: PathBuf,
        file: String,
    },
    Task,
}

fn count(number: usize, one: &str) -> String {
    format!("{number} {one}{}", if number == 1 { "" } else { "s" })
}

impl Idea {
    fn icon(&self) -> &'static str {
        match self {
            Self::Changes { .. } => "diff",
            Self::Problems { .. } => "warning",
            Self::Data { .. } => "database",
            Self::Boards { .. } => "dashboard",
            Self::Selection { .. } => "list-selection",
            Self::File { .. } => "file-code",
            Self::Task => "git-branch",
        }
    }

    fn title(&self) -> String {
        match self {
            Self::Changes { .. } => "Review Changes".into(),
            Self::Problems { .. } => "Explain Problems".into(),
            Self::Data { source, .. } => format!("Ask {}", source.name),
            Self::Boards { title, count: 1 } => format!("Open {title}"),
            Self::Boards { .. } => "Open Board...".into(),
            Self::Selection { .. } => "Explain Selection".into(),
            Self::File { file, .. } => format!("Explain {file}"),
            Self::Task => "Start a Worktree Task".into(),
        }
    }

    fn detail(&self) -> String {
        match self {
            Self::Changes { files, .. } => count(*files, "changed file"),
            Self::Problems { errors: 0, warnings } => count(*warnings, "warning"),
            Self::Problems { errors, warnings: 0 } => count(*errors, "error"),
            Self::Problems { errors, warnings } => format!("{}, {}", count(*errors, "error"), count(*warnings, "warning")),
            Self::Data { source, connected } => {
                let state = if *connected { "Connected" } else { "Not connected" };
                let production = if source.production { " · Production" } else { "" };
                format!("{} · {state}{production}", source.engine_label())
            }
            Self::Boards { count: 1, .. } => "Board".into(),
            Self::Boards { count: boards, .. } => count(*boards, "board"),
            Self::Selection { file } => format!("In {file}"),
            Self::File { .. } => "Open file".into(),
            Self::Task => "Isolated copy".into(),
        }
    }

    fn draft(&self) -> String {
        match self {
            Self::Changes { .. } => "Review my uncommitted changes. Point out bugs, risky edits and missing tests.".into(),
            Self::Problems { .. } => "Explain these problems and suggest a fix for each, the errors first.".into(),
            // A connection's name can hold a host, and the provider knows the source by its alias.
            Self::Data { .. } => "What is in the attached database? Describe the main tables and how they relate.".into(),
            Self::Selection { file } => format!("Explain what the selected code in {file} does and what could go wrong."),
            Self::File { file, .. } => format!("Explain what {file} does and how its parts fit together."),
            Self::Boards { .. } | Self::Task => String::new(),
        }
    }
}

impl Workbench {
    /// Where the chat's container stands, with its size.
    pub(super) fn agent_place(&self) -> (f32, f32) {
        let part = self.agent_part();
        self.part_grid
            .grid
            .as_ref()
            .and_then(|grid| grid.part_bounds(part))
            .map_or((0., 0.), |[_, _, width, height]| (width, height))
    }

    /// The changed files a Git diff can show, in the first trusted repository that has any.
    fn agent_changes(&self) -> Option<Idea> {
        self.scm.model.providers.iter().filter(|provider| provider.id == "git").find_map(|provider| {
            let ("file", root) = super::super::host_requests::uri_parts(&provider.root_uri).ok()? else {
                return None;
            };
            let groups = || provider.groups.iter().filter(|group| matches!(group.id.as_str(), "workingTree" | "index"));
            // Revisions never repeat, so the sum names the state of both groups for as long as it matters here.
            let revision = groups().fold(0u64, |sum, group| sum.wrapping_mul(31).wrapping_add(group.revision));
            let (seen, mut files) = self.agent_chat.start.changed.get();
            if seen != revision {
                // Git's diff leaves new files out until they are staged.
                files = groups()
                    .flat_map(|group| &group.resources)
                    .filter(|file| file.tooltip != "Untracked")
                    .map(|file| file.uri["path"].as_str())
                    .collect::<std::collections::HashSet<_>>()
                    .len();
                self.agent_chat.start.changed.set((revision, files));
            }
            (files > 0 && self.agent_root_trusted(&root)).then_some(Idea::Changes { root, files })
        })
    }

    /// What applies now, from the state the workbench holds.
    fn agent_ideas(&self) -> Vec<Idea> {
        let session = self.agent_chat.active();
        if !self.workspace_trust.is_trusted() {
            return Vec::new();
        }
        let mut ideas = Vec::new();
        if cfg!(unix) && session.root.is_none() {
            ideas.extend(self.agent_changes());
        }
        let stats = self.diagnostics.service.statistics();
        if stats.errors + stats.warnings > 0 {
            ideas.push(Idea::Problems {
                errors: stats.errors,
                warnings: stats.warnings,
            });
        }
        if session.shared.is_none() {
            let sources = &self.agent_chat.sources;
            let connected = sources.connected.first().map(|source| (source, true));
            ideas.extend(
                connected
                    .or_else(|| sources.saved.first().map(|source| (source, false)))
                    .map(|(source, connected)| Idea::Data {
                        source: source.clone(),
                        connected,
                    }),
            );
        }
        let boards = &self.agent_chat.listed;
        if let Some(board) = boards.first().filter(|_| self.agent_place().1 < ROOM_FOR_BOARDS) {
            ideas.push(Idea::Boards {
                title: board.title.clone(),
                count: boards.len(),
            });
        }
        if let Some(editor) = self.editors.active().filter(|editor| editor.document().scheme == "file") {
            let path = &editor.document().path;
            if self.agent_file_root(path).is_some() {
                let file = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                let selection = editor.selection();
                ideas.push(if selection.start() == selection.end() {
                    Idea::File { path: path.clone(), file }
                } else {
                    Idea::Selection { file }
                });
            }
        }
        if cfg!(unix) && session.root.is_none() && session.shared.is_none() && self.scm.model.providers.iter().any(|provider| provider.id == "git") {
            ideas.push(Idea::Task);
        }
        ideas.truncate(MAX_IDEAS);
        ideas
    }

    /// The open chats with messages, the last used first. Provider logs are read only on request.
    fn agent_recent(&self, columns: usize, ideas: usize) -> Vec<&Session> {
        let rows = ideas.div_ceil(columns) as f32;
        let boards = self.agent_start_boards(columns, ideas);
        let taken = if boards > 0 { boards as f32 * ROW + 24. } else { 0. };
        let room = self.agent_place().1 - AROUND - rows * (ROW + GAP) - 24. - taken;
        let fits = ((room / ROW).max(0.) as usize).min(MAX_RECENT);
        let chats = self.agent_chat.chats.iter().skip(1);
        chats
            .filter(|session| (!session.turns.is_empty() || session.title.is_some()) && self.agent_session_visible(session))
            .take(fits)
            .collect()
    }

    /// How many boards of the project have room here.
    fn agent_start_boards(&self, columns: usize, ideas: usize) -> usize {
        let rows = ideas.div_ceil(columns) as f32;
        let room = self.agent_place().1 - AROUND - rows * (ROW + GAP) - 24.;
        if self.agent_place().1 < ROOM_FOR_BOARDS {
            return 0;
        }
        ((room / ROW).max(0.) as usize).min(MAX_BOARDS).min(self.agent_chat.listed.len())
    }

    /// The rows under the suggestions, one below the other.
    fn agent_start_rest(&self, columns: usize, ideas: usize) -> usize {
        self.agent_start_boards(columns, ideas) + self.agent_recent(columns, ideas).len()
    }

    fn agent_start_columns(&self) -> usize {
        if self.agent_place().0 >= WIDE { 2 } else { 1 }
    }

    pub(in crate::workbench) fn agent_start_shown(&self) -> bool {
        let session = self.agent_chat.active();
        session.turns.is_empty() && session.detail.is_none() && session.job.is_none()
    }

    /// Moves the focus from the message field to the rows. False when there are none.
    pub(in crate::workbench) fn focus_agent_start(&mut self, last: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.agent_start_shown() {
            return false;
        }
        let ideas = self.agent_ideas().len();
        let rows = ideas + self.agent_start_rest(self.agent_start_columns(), ideas);
        if rows == 0 {
            return false;
        }
        self.agent_chat.start.row = if last { rows - 1 } else { 0 };
        window.focus(&self.agent_chat.start.focus.clone(), cx);
        cx.notify();
        true
    }

    /// listCommands.ts on the rows. False when they have no focus.
    pub(in crate::workbench) fn agent_start_list_command(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.agent_chat.start.focus.is_focused(window) {
            return false;
        }
        let columns = self.agent_start_columns();
        let ideas = self.agent_ideas().len();
        let rows = ideas + self.agent_start_rest(columns, ideas);
        let row = self.agent_chat.start.row.min(rows.saturating_sub(1));
        let below = if row < ideas {
            let next = row + columns;
            if next < ideas || row / columns < (ideas - 1) / columns {
                next.min(ideas - 1)
            } else {
                ideas
            }
        } else {
            row + 1
        };
        let target = match id {
            "list.focusDown" if below >= rows => {
                self.focus_agent_chat(window, cx);
                row
            }
            "list.focusDown" => below,
            "list.focusUp" if row >= columns && row < ideas => row - columns,
            "list.focusUp" if row < ideas => row,
            "list.expand" => (row + 1).min(rows.saturating_sub(1)),
            "list.collapse" => row.saturating_sub(1),
            "list.select" | "list.toggleExpand" => {
                self.run_agent_start(row, window, cx);
                return true;
            }
            "list.clear" => {
                self.focus_agent_chat(window, cx);
                row
            }
            _ => list_target(id, Some(row), rows, rows).unwrap_or(row),
        };
        self.agent_chat.start.row = target;
        cx.notify();
        true
    }

    fn run_agent_start(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let mut ideas = self.agent_ideas();
        if row < ideas.len() {
            return self.take_agent_idea(ideas.swap_remove(row), window, cx);
        }
        let (columns, row) = (self.agent_start_columns(), row - ideas.len());
        let boards = self.agent_start_boards(columns, ideas.len());
        if row < boards {
            return self.open_listed_board(row, window, cx);
        }
        let recent = self.agent_recent(columns, ideas.len());
        if let Some(key) = recent.get(row - boards).map(|session| session.key.clone()) {
            self.agent_chat.select_key(&key);
            self.selected_agent_changed(window, cx);
        }
    }

    #[cfg(test)]
    pub(super) fn agent_start_opens_board(&self, row: usize) -> bool {
        let ideas = self.agent_ideas();
        match ideas.get(row) {
            Some(idea) => matches!(idea, Idea::Boards { .. }),
            None => row - ideas.len() < self.agent_start_boards(self.agent_start_columns(), ideas.len()),
        }
    }

    fn take_agent_idea(&mut self, idea: Idea, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_chat.active().available() || self.agent_chat.input_view.marked.is_some() {
            return;
        }
        match idea {
            Idea::Task => return self.new_agent_task(window, cx),
            Idea::Boards { count: 1, .. } => return self.open_listed_board(0, window, cx),
            Idea::Boards { .. } => return self.pick_agent_board(window, cx),
            _ => (),
        }
        let session = self.agent_chat.active_mut();
        session.notice = None;
        let untouched = session.input.value.is_empty() || session.suggested.as_ref().is_some_and(|last| last.text == session.input.value);
        if let Some(last) = session.suggested.take().filter(|_| untouched) {
            if let Some(source) = last.source {
                session.sources.retain(|attached| !attached.same(&source));
                session.connecting = None;
            }
            if let Some(index) = session.attachments.iter().position(|item| Some(&item.label) == last.label.as_ref()) {
                session.attachments.remove(index);
            }
        }
        let text = idea.draft();
        let source = match &idea {
            Idea::Data { source, .. } if !self.agent_chat.active().sources.iter().any(|attached| attached.same(source)) => Some(source.clone()),
            _ => None,
        };
        let label = match &idea {
            Idea::Changes { .. } => Some("Git Changes".to_owned()),
            Idea::Problems { .. } => Some("Problems".to_owned()),
            Idea::Selection { .. } => Some("Editor Selection".to_owned()),
            Idea::File { path, .. } => self
                .agent_file_root(path)
                .and_then(|root| Some(format!("Editor · {}", path.strip_prefix(root).ok()?.display()))),
            Idea::Data { .. } | Idea::Boards { .. } | Idea::Task => None,
        };
        let attached = label.is_some() && self.agent_chat.active().attachments.iter().any(|item| Some(&item.label) == label.as_ref());
        if !attached {
            match idea {
                Idea::Changes { root, .. } => self.attach_agent_changes(root, cx),
                Idea::Problems { .. } => self.attach_agent_problems(cx),
                Idea::Selection { .. } => self.attach_agent_selection(window, cx),
                Idea::File { path, .. } => self.attach_agent_file(path, cx),
                // The first screen may be older than the connection, so it is looked up again.
                Idea::Data { source, .. } => self.connect_agent_source(source, false, None, window, cx),
                Idea::Boards { .. } | Idea::Task => (),
            }
        }
        // Context that cannot be attached left its reason, and a draft without it would ask about nothing.
        if untouched && self.agent_chat.active().notice.is_none() {
            self.agent_chat.edit_input(|input| input.set_value(text.clone()));
            self.agent_chat.active_mut().suggested = Some(Suggested { text, label, source });
        }
        self.focus_agent_chat(window, cx);
        cx.notify();
    }

    fn agent_start_row(&self, row: usize, icon: &str, title: String, detail: String, framed: bool, focused: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let selected = focused && self.agent_chat.start.row == row;
        let hover = self.color("list.hoverBackground");
        let (foreground, muted) = if selected {
            let color = self.foreground_or("list.activeSelectionForeground");
            (color, color)
        } else {
            (self.foreground_or("foreground"), self.foreground_or("descriptionForeground"))
        };
        let accent = if selected { foreground } else { self.foreground_or("textLink.foreground") };
        let outline = self.theme.color("contrastActiveBorder").filter(|_| selected);
        let border = outline.or_else(|| framed.then(|| crate::theme::color_mix(self.color("editorWidget.border"), 0.6, gpui::transparent_black().into())));
        div()
            .flex_none()
            .id(("agents-start-row", row))
            .debug_selector(move || format!("agents-start-{row}"))
            .role(Role::ListItem)
            .aria_label(format!("{title}, {detail}"))
            .aria_selected(selected)
            .when(selected, |row| row.aria_active_descendant())
            .min_w_0()
            .h(px(ROW))
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(6.))
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .map(|row| match selected {
                true => row.bg(self.color("list.activeSelectionBackground")),
                false => row.hover(move |row| row.bg(hover)),
            })
            .border_1()
            .border_color(border.unwrap_or_else(|| gpui::transparent_black().into()))
            .child(self.icon(icon, 20., 15., accent))
            .child(div().min_w_0().truncate().text_color(foreground).child(title))
            .child(div().flex_1().min_w(px(40.)).truncate().text_size(px(12.)).text_color(muted).child(detail))
            .on_click(cx.listener(move |wb, _, window, cx| {
                cx.stop_propagation();
                wb.run_agent_start(row, window, cx);
            }))
    }

    fn agent_start_mode(&self) -> &'static str {
        let session = self.agent_chat.active();
        if session.root.is_some() {
            "Worktree task. You approve each file operation here."
        } else if session.shared.is_some() {
            "Shared session. The provider keeps it in this project's history."
        } else if self.agent_chat.save {
            "Private chat, saved on this computer."
        } else {
            "Private chat. It stays in this window."
        }
    }

    pub(super) fn agent_start(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let session = self.agent_chat.active();
        let muted = self.foreground_or("descriptionForeground");
        let provider = provider_name(session.provider);
        let folder = session.root.clone().or_else(|| self.workspace_folders().into_iter().next());
        let project = folder.as_deref().and_then(Path::file_name).map(|name| name.to_string_lossy().into_owned());
        let title = match (&project, session.root.is_some()) {
            (Some(project), true) => format!("Ask {provider} to Change {project}"),
            (Some(project), false) => format!("Ask {provider} About {project}"),
            (None, _) => format!("Ask {provider}"),
        };
        let columns = self.agent_start_columns();
        let ideas = self.agent_ideas();
        let recent: Vec<_> = self
            .agent_recent(columns, ideas.len())
            .into_iter()
            .map(|session| (session.label(), provider_name(session.provider)))
            .collect();
        let focused = self.agent_chat.start.focus.is_focused(window);
        let boards: Vec<_> = self.agent_chat.listed[..self.agent_start_boards(columns, ideas.len())]
            .iter()
            .map(|board| (board.title.clone(), count(board.cards, "card")))
            .collect();
        let first_board = ideas.len();
        let first_recent = first_board + boards.len();
        let heading = |text: &'static str| {
            div()
                .px(px(6.))
                .pt(px(8.))
                .text_size(px(11.))
                .line_height(px(16.))
                .text_color(muted)
                .child(text)
        };
        let mut grid = div().grid().flex_none().grid_cols(columns as u16).gap(px(GAP));
        for (row, idea) in ideas.iter().enumerate() {
            grid = grid.child(self.agent_start_row(row, idea.icon(), idea.title(), idea.detail(), true, focused, cx));
        }
        let mut rows = div()
            .id("agents-start")
            .debug_selector(|| "agents-start".into())
            .role(Role::List)
            .aria_label("Suggestions")
            .flex_none()
            .track_focus(&self.agent_chat.start.focus)
            .on_key_down(cx.listener(|wb, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "tab" && !event.keystroke.modifiers.modified() {
                    cx.stop_propagation();
                    wb.focus_agent_chat(window, cx);
                    cx.notify();
                }
            }))
            .child(grid);
        if !boards.is_empty() {
            rows = rows.child(heading("Boards"));
        }
        for (index, (title, detail)) in boards.into_iter().enumerate() {
            rows = rows.child(self.agent_start_row(first_board + index, "dashboard", title, detail, false, focused, cx));
        }
        if !recent.is_empty() {
            rows = rows.child(heading("Recent Chats"));
        }
        for (index, (label, provider)) in recent.into_iter().enumerate() {
            rows = rows.child(self.agent_start_row(first_recent + index, "comment-discussion", label, provider.into(), false, focused, cx));
        }
        let chips = !session.attachments.is_empty() || !session.sources.is_empty() || session.connecting.is_some();
        let titled = !chips || self.agent_place().1 >= SHORT;
        let title = titled.then(|| {
            div()
                .flex_none()
                .px(px(6.))
                .truncate()
                .text_size(px(14.))
                .line_height(px(20.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title)
        });
        let body = div()
            .id("agents-intro")
            .flex()
            .flex_col()
            .max_w(px(MAX_WIDTH))
            .px(px(8.))
            .pt(px(8.))
            .pb(px(4.))
            .children(title)
            .child(
                div()
                    .flex_none()
                    .px(px(6.))
                    .pb(px(6.))
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(muted)
                    .child(self.agent_start_mode()),
            )
            .child(rows);
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(self.scrollable("agents-intro-scroll", None, body, cx).flex_1())
    }
}

#[cfg(test)]
mod tests;
