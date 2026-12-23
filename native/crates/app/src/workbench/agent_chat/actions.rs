use super::super::panel::NumberBadge;
use super::*;
use crate::quick_input::{Entry, Item, Kind, Look, Popover, QuickInput};

/// The header of the panel and the tools beside the message field, whose buttons the menus hang from.
pub(super) const BAR: &str = "agents";
pub(super) const TOOLS: &str = "agents-tools";

pub(crate) const COMMANDS: &[(&str, &str)] = &[
    ("islecode.agents.focus", "Open Agents"),
    ("islecode.agents.new", "New Chat"),
    ("islecode.agents.history", "Switch Chat..."),
    ("islecode.agents.context", "Add Context..."),
    ("islecode.agents.source", "Add Data Source..."),
    ("islecode.agents.board", "Open Board..."),
    ("islecode.agents.selection", "Add Selection to Chat"),
    (super::super::agent_edit::EDIT, "Edit with Agent..."),
    ("islecode.agents.terminal", "Add Terminal Selection to Chat"),
    ("islecode.agents.screenshot", "Add Simulator Screenshot to Agent Chat"),
    ("islecode.agents.explainStop", "Explain This Stop"),
    ("islecode.agents.model", "Select Model..."),
    ("islecode.agents.effort", "Select Reasoning Effort..."),
    ("islecode.agents.status", "Show Provider Status"),
    ("islecode.agents.transfer", "Copy Last Answer to Other Agent"),
    ("islecode.agents.continue", "Continue With..."),
    ("islecode.agents.build", "Run Worktree Build..."),
    ("islecode.agents.test", "Run Worktree Tests..."),
    ("islecode.agents.task", "New Worktree Task..."),
    ("islecode.agents.review", "Review Worktree Changes"),
    ("islecode.agents.reviewAnswer", "Review Last Answer..."),
    ("islecode.agents.untilApproved", "Review Until Approved..."),
    ("islecode.agents.stop", "Stop Active Request"),
    ("islecode.agents.team", "Send to Both Agents..."),
    ("islecode.agents.several", "Ask Several Agents..."),
    ("islecode.agents.auto", "Run Autonomously in Worktree..."),
    ("islecode.agents.sync", "Toggle Provider History Sync..."),
    ("islecode.agents.manage", "Manage Chat..."),
];

pub(super) enum Manage {
    Team(bool, bool),
    Several,
    Rounds,
    /// Ask again before an agent reads the project.
    AskReads,
    /// Let every agent read the project without asking.
    AllReads,
    /// Whether what `@local` was asked and said goes to the other agents.
    ShareLocal(bool),
    Sync,
    Shared(PathBuf),
    Rename,
    Clear,
    Forget,
    History,
    Extension(&'static str),
    Find(&'static str),
    Reset,
    CopyId,
    CopyResume,
    Status,
    SwitchCli,
    Transfer,
    Continue,
    RestorePrompt,
    File(&'static str, bool),
    TaskInfo,
    ForgetTask,
    Remove,
    Build,
    Test,
    /// What the agent's build or test action runs.
    Command(bool),
    Result,
}

/// How a picker looks beside its rows.
pub(super) struct Pick<T> {
    pub title: String,
    pub placeholder: &'static str,
    /// More choices follow, which the progress bar shows.
    pub loading: bool,
    /// Adds the icon.
    pub decorate: fn(&T, &mut Item),
    /// The section a choice is in. Choices of one section stand together.
    pub section: fn(&T) -> Option<&'static str>,
    /// The bar and the button the menu hangs from. Without one it stands in the middle of the window.
    pub anchor: Option<(&'static str, &'static str)>,
    /// Its title asks something, so a menu shows it too.
    pub question: bool,
}

impl Manage {
    fn icon(&self) -> &'static str {
        match self {
            Self::Team(_, true) => "rocket",
            Self::Team(..) => "comment-discussion",
            Self::Several => "split-horizontal",
            Self::Rounds => "sync",
            Self::AskReads | Self::ShareLocal(false) => "lock",
            Self::AllReads => "unlock",
            Self::ShareLocal(true) => "broadcast",
            Self::Sync => "sync",
            Self::Shared(_) => "add",
            Self::Rename => "edit",
            Self::Clear => "clear-all",
            Self::Forget => "close",
            Self::History => "save",
            Self::Extension(_) => "extensions",
            Self::Find(_) => "search",
            Self::Reset | Self::RestorePrompt => "discard",
            Self::CopyId | Self::CopyResume => "copy",
            Self::Status => "pulse",
            Self::SwitchCli => "arrow-swap",
            Self::Transfer => "reply",
            Self::Continue => "arrow-right",
            Self::File(_, true) => "list-selection",
            Self::File(..) => "file",
            Self::TaskInfo => "info",
            Self::ForgetTask => "link",
            Self::Remove => "trash",
            Self::Build | Self::Command(false) => "tools",
            Self::Test | Self::Command(true) => "beaker",
            Self::Result => "output",
        }
    }

    fn section(&self) -> &'static str {
        match self {
            Self::Team(..) | Self::Several | Self::Rounds => "Send",
            Self::Rename | Self::Clear | Self::Forget | Self::History | Self::Transfer | Self::Continue | Self::RestorePrompt | Self::AskReads | Self::AllReads | Self::ShareLocal(_) => "Chat",
            Self::TaskInfo | Self::ForgetTask | Self::Remove | Self::Build | Self::Test | Self::Command(_) | Self::Result => "Worktree",
            Self::Sync | Self::Shared(_) | Self::Reset | Self::CopyId | Self::CopyResume | Self::Status | Self::SwitchCli => "Provider",
            Self::Extension(_) | Self::Find(_) | Self::File(..) => "Extension",
        }
    }
}

/// What a picker does to its rows, also to those that come later.
struct Looks<T> {
    decorate: fn(&T, &mut Item),
    section: fn(&T) -> Option<&'static str>,
    menu: bool,
}

impl<T> Clone for Looks<T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T> Copy for Looks<T> {}

pub(super) fn sidebar(provider: Provider) -> &'static str {
    match provider {
        Provider::Codex => "chatgpt.openSidebar",
        Provider::Claude => "claude-vscode.sidebar.open",
        // No command has an empty ID.
        Provider::Cursor | Provider::Local => "",
    }
}

impl Workbench {
    pub(super) fn register_agent_actions(&mut self) {
        // For the Databases panel. A command without a menu item is absent from the palette.
        self.commands
            .register("_isle.agents.askData", |wb, args, window, cx| wb.ask_agent_data(args.first(), window, cx));
        self.commands
            .register("_isle.agents.attach", |wb, args, window, cx| wb.attach_from_extension(args.first(), window, cx));
        self.register_agent_project();
        // The panel registry provides the focus command.
        for &(id, _) in &COMMANDS[1..] {
            self.commands.register(id, move |wb, args, window, cx| {
                if id == "islecode.agents.stop" {
                    wb.stop_active_agent(cx);
                    return Outcome::done();
                }
                // They open the panel once there is something to show.
                if id == "islecode.agents.explainStop" {
                    return wb.explain_stop(&args, window, cx);
                }
                if id == "islecode.agents.screenshot" {
                    return wb.attach_simulator_screenshot(window, cx);
                }
                // It leads to an editor tab, not to the panel.
                if id == "islecode.agents.board" {
                    wb.pick_agent_board(window, cx);
                    return Outcome::done();
                }
                // It asks in the editor.
                if id == super::super::agent_edit::EDIT {
                    wb.start_agent_edit(window, cx);
                    return Outcome::done();
                }
                if id == "islecode.agents.terminal" {
                    wb.attach_terminal(true, cx);
                }
                wb.open_agent_chat(window, cx);
                match id {
                    "islecode.agents.team" => wb.confirm_agent_request(true, false, window, cx),
                    "islecode.agents.auto" => wb.confirm_agent_request(false, true, window, cx),
                    "islecode.agents.several" => wb.ask_several_agents(window, cx),
                    "islecode.agents.sync" => wb.toggle_agent_sync(window, cx),
                    "islecode.agents.new" => wb.new_agent_chat(window, cx),
                    "islecode.agents.history" => wb.show_agent_history(window, cx),
                    "islecode.agents.context" => wb.pick_agent_context(window, cx),
                    "islecode.agents.source" => wb.pick_agent_source(window, cx),
                    "islecode.agents.selection" => wb.attach_agent_selection(window, cx),
                    "islecode.agents.status" => wb.agent_provider_status(cx),
                    "islecode.agents.transfer" => wb.transfer_agent_answer(window, cx),
                    "islecode.agents.build" => wb.choose_agent_check(false, window, cx),
                    "islecode.agents.test" => wb.choose_agent_check(true, window, cx),
                    "islecode.agents.model" => wb.pick_agent_model(window, cx),
                    "islecode.agents.effort" => wb.pick_agent_effort(window, cx),
                    "islecode.agents.task" => wb.new_agent_task(window, cx),
                    "islecode.agents.review" => wb.review_agent_task(window, cx),
                    "islecode.agents.reviewAnswer" => wb.review_last_agent_answer(window, cx),
                    "islecode.agents.continue" => wb.pick_agent_successor(window, cx),
                    "islecode.agents.untilApproved" => wb.pick_agent_rounds(window, cx),
                    "islecode.agents.manage" => wb.manage_agent_chat(window, cx),
                    _ => {}
                }
                Outcome::done()
            });
        }
    }

    pub(super) fn agent_badge(&self) -> Option<NumberBadge> {
        let chats = &self.agent_chat.chats;
        let several = || self.agent_chat.several.iter().filter(|comparison| comparison.running() > 0);
        let waiting = chats.iter().filter(|s| s.job.as_ref().is_some_and(|j| j.permission.is_some())).count() + several().filter(|comparison| comparison.waiting().is_some()).count();
        let number = chats.iter().filter(|s| s.unread || s.job.is_some()).count() + several().count();
        (number > 0).then(|| NumberBadge {
            number,
            description: format!("{number} active or unread, {waiting} waiting for approval"),
        })
    }

    pub(super) fn stop_active_agent(&mut self, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        if let Some(job) = &mut session.job {
            job.stop();
            cx.notify();
        } else if session.rounds.is_some() {
            self.stop_agent_rounds(cx);
        }
    }

    pub(super) fn agent_pick_input<T>(title: &str, choices: &[(String, String, T)]) -> QuickInput {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some(title.to_owned());
        input.placeholder = Some("Select an item".into());
        input.match_on_description = true;
        input.set_items(Self::agent_pick_entries(choices));
        input
    }

    pub(super) fn agent_pick_entries<T>(choices: &[(String, String, T)]) -> Vec<Entry> {
        choices
            .iter()
            .enumerate()
            .map(|(i, (name, detail, _))| {
                Entry::Item(Item {
                    label: name.clone(),
                    description: (!detail.is_empty()).then(|| detail.clone()),
                    handle: i as i64,
                    ..Default::default()
                })
            })
            .collect()
    }

    // Every picker is tied to its originating chat, including the time spent
    // waiting for a model catalog or an async confirmation.
    pub(super) fn agent_pick<T: 'static>(
        &mut self,
        title: &str,
        choices: Vec<(String, String, T)>,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let input = Self::agent_pick_input(title, &choices);
        let look = Looks {
            decorate: |_, _| (),
            section: |_| None,
            menu: false,
        };
        self.agent_pick_from(input, look, choices, std::future::ready(Vec::new()), window, cx, accept);
    }

    /// `agent_pick` that opens at once and puts the `later` choices first when they arrive.
    pub(super) fn agent_pick_with<T: 'static>(
        &mut self,
        pick: Pick<T>,
        choices: Vec<(String, String, T)>,
        later: impl Future<Output = Vec<(String, String, T)>> + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let mut input = Self::agent_pick_input(&pick.title, &[] as &[(String, String, T)]);
        input.placeholder = Some(pick.placeholder.into());
        input.busy = pick.loading;
        if let Some(anchor) = pick.anchor {
            // A menu says what it is by its button, a question has to say it.
            input.title.take_if(|_| !pick.question);
            input.match_on_detail = true;
            input.popover = Some(Popover {
                look: Look::Menu,
                anchor: Some(anchor),
            });
        }
        let look = Looks {
            decorate: pick.decorate,
            section: pick.section,
            menu: pick.anchor.is_some(),
        };
        input.set_items(Self::decorated_entries(&choices, look));
        self.agent_pick_from(input, look, choices, later, window, cx, accept);
    }

    fn decorated_entries<T>(choices: &[(String, String, T)], look: Looks<T>) -> Vec<Entry> {
        let mut entries = Vec::with_capacity(choices.len());
        let mut last = None;
        for (entry, (_, _, choice)) in Self::agent_pick_entries(choices).into_iter().zip(choices) {
            let section = (look.section)(choice);
            if section != last {
                entries.push(Entry::Separator(section.map(str::to_owned)));
                last = section;
            }
            entries.push(match entry {
                Entry::Item(mut item) => {
                    (look.decorate)(choice, &mut item);
                    // A menu has the room to say what a row does under its name.
                    if look.menu {
                        item.detail = item.description.take();
                    }
                    Entry::Item(item)
                }
                entry => entry,
            });
        }
        entries
    }

    fn agent_pick_from<T: 'static>(
        &mut self,
        input: QuickInput,
        look: Looks<T>,
        mut choices: Vec<(String, String, T)>,
        later: impl Future<Output = Vec<(String, String, T)>> + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
    ) {
        use futures::future::{Either, select};
        let origin = self.agent_chat.active().generation.clone();
        let picked = self.choose(input, window, cx);
        let id = self.quick_inputs.current().map(|input| input.id);
        cx.spawn_in(window, async move |wb, cx| {
            let picked = match select(picked, Box::pin(later)).await {
                Either::Left((picked, _)) => picked,
                Either::Right((more, picked)) => {
                    // A choice's handle is its index, so the new ones go last in the list and first in the picker.
                    let count = more.len();
                    choices.extend(more);
                    let _ = wb.update_in(cx, |wb, window, cx| {
                        let Some(input) = wb.quick_inputs.current_mut().filter(|input| Some(input.id) == id) else {
                            return;
                        };
                        input.busy = false;
                        if count > 0 {
                            // The active row stays, so Enter never picks one that just came.
                            let active = input.active_handles();
                            let mut entries = Self::decorated_entries(&choices, look);
                            entries.rotate_right(count);
                            input.set_items(entries);
                            if !active.is_empty() {
                                input.set_active_items(&active);
                            }
                            wb.flush_quick_input_events(window, cx);
                        }
                        cx.notify();
                    });
                    picked.await
                }
            };
            let Some(i) = picked
                .ok()
                .and_then(Result::ok)
                .and_then(|v| v.as_u64())
                .map(|i| i as usize)
                .filter(|&i| i < choices.len())
            else {
                return;
            };
            let _ = wb.update_in(cx, |wb, window, cx| {
                if Self::owns_window_focus(window, cx) && Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    accept(wb, choices.swap_remove(i).2, window, cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn agent_ask(
        &mut self,
        title: &str,
        value: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, String, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let origin = self.agent_chat.active().generation.clone();
        let mut input = QuickInput::new(0, Kind::InputBox);
        input.title = Some(title.to_owned());
        input.input_box.set_value(value.to_owned());
        input.input_box.select_all();
        input.popover = Some(Popover {
            look: Look::Menu,
            anchor: Some((BAR, if title == "Model ID" { "agents-model" } else { "agents-manage" })),
        });
        let reply = self.ask_input(input, window, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let Some(value) = reply
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|v| v.as_str().map(|s| s.trim().to_owned()))
                .filter(|s| !s.is_empty())
            else {
                return;
            };
            let _ = wb.update_in(cx, |wb, window, cx| {
                if Self::owns_window_focus(window, cx) && Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    accept(wb, value, window, cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn agent_confirm(
        &mut self,
        title: &str,
        label: &str,
        why: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
        run: impl FnOnce(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let pick = Pick {
            title: title.to_owned(),
            placeholder: "Choose an answer",
            loading: false,
            decorate: |yes: &bool, item| item.icon = Some(if *yes { "check" } else { "close" }.into()),
            section: |_| None,
            anchor: Some((BAR, "agents-manage")),
            question: true,
        };
        let rows = vec![("Cancel".into(), String::new(), false), (label.into(), why.into(), true)];
        self.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, move |wb, yes, window, cx| {
            if yes {
                run(wb, window, cx);
            }
        });
    }

    pub(super) fn new_agent_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let provider = self.agent_chat.active().provider;
        if self.agent_chat.add(provider) {
            self.focus_agent_chat(window, cx);
            self.refresh_agent_sources(cx);
        }
        cx.notify();
    }

    pub(super) fn selected_agent_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_history();
        self.watch_shared_chat(cx);
        self.store_agent_sessions();
        self.focus_agent_chat(window, cx);
        self.refresh_agent_sources(cx);
        cx.notify();
    }

    fn agent_provider_status(&mut self, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        if !session.available() {
            return;
        }
        let origin = session.generation.clone();
        let provider = session.provider;
        let extension = if self.extension_action_available(sidebar(provider)) {
            "Available"
        } else {
            "Not detected"
        };
        self.agent_chat.active_mut().loading = true;
        let cli = self.agent_cli(cx);
        let task = cx.background_spawn(async move { agent_runtime::provider_status(provider, cli) });
        cx.spawn(async move |wb, cx| {
            let result = task.await.unwrap_or_else(|error| error);
            let _ = wb.update(cx, |wb, cx| {
                if let Some(s) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&origin, &s.generation)) {
                    s.loading = false;
                    s.detail = Some(Attachment {
                        label: format!("{} · Provider Status", provider_name(provider)),
                        text: match provider.extension_id() {
                            "" => result.into(),
                            id => format!("{result}\n\n{id} · {extension}").into(),
                        },
                        ..Default::default()
                    });
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn extension_action_available(&self, id: &str) -> bool {
        if self.commands.get(id).is_none() && !self.host.activation_events.contains(&format!("onCommand:{id}")) {
            return false;
        }
        let expected = self.agent_chat.active().provider.extension_id();
        self.extensions.iter().any(|ext| {
            ext.id.eq_ignore_ascii_case(expected)
                && ext.description["isUnderDevelopment"] != true
                && ext.description["contributes"]["commands"]
                    .as_array()
                    .is_some_and(|commands| commands.iter().any(|cmd| cmd["command"] == id))
        })
    }

    pub(super) fn manage_agent_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let provider = session.provider;
        let mut rows = vec![];
        let mut add = |label: &str, detail: &str, action| rows.push((label.to_owned(), detail.to_owned(), action));
        add(
            if self.agent_sync_enabled() {
                "Disable Provider History Sync"
            } else {
                "Enable Provider History Sync"
            },
            "Continue local provider sessions in this trusted project",
            Manage::Sync,
        );
        if self.agent_sync_enabled() && provider.keeps_chats() {
            for root in self.workspace_folders().into_iter().filter(|root| self.agent_root_trusted(root)) {
                add(
                    &format!("New Shared {} Chat", provider_name(provider)),
                    &format!("Saved by the provider in {}", root.display()),
                    Manage::Shared(root),
                );
            }
        }
        if session.available() && session.history_status().is_none() {
            if provider.has_peer() {
                add("Send to Both Agents...", "Draft, peer review and final response", Manage::Team(true, false));
                add("Ask Several Agents...", "Two or three answers to one message, side by side", Manage::Several);
            }
            if !session.input.value.trim().is_empty() || session.turns.iter().any(|t| t.complete) {
                add("Review Until Approved...", "Another agent reviews and this one fixes, 2 to 5 times", Manage::Rounds);
            }
            if cfg!(unix) && session.root.is_some() {
                add("Run Autonomously...", "Allow shell commands for this request", Manage::Team(false, true));
                if provider.has_peer() {
                    add(
                        "Run Both Agents Autonomously...",
                        "Peer review, then autonomous execution by the selected agent",
                        Manage::Team(true, true),
                    );
                }
            }
        }
        add("Rename Chat...", "", Manage::Rename);
        let readers = self.agent_project_reads();
        let everyone = super::AGENTS.iter().all(|agent| readers.contains(agent));
        if !everyone && !self.agent_folders(session).is_empty() {
            add("Let All Agents Read the Project", "None of them asks before it looks at the files", Manage::AllReads);
        }
        if !readers.is_empty() {
            let names: Vec<_> = readers.into_iter().map(provider_name).collect();
            let names = if everyone { "all agents".into() } else { super::review::listed(&names) };
            add("Ask Before Reading the Project", &format!("Without asking now: {names}"), Manage::AskReads);
        }
        if self.agent_local_shared() {
            add("Keep @local Answers Local", "The other agents get them now", Manage::ShareLocal(false));
        } else if self.provider_enabled(Provider::Local) || session.turns.iter().any(|turn| turn.local() || turn.quotes_local) {
            add("Share @local Answers With All Agents...", "What you ask @local stays with it now", Manage::ShareLocal(true));
        }
        if session.available() {
            let checked = if provider == Provider::Local { "Servers and their models" } else { "CLI, sign-in and capabilities" };
            add("Provider Status", checked, Manage::Status);
            if session.prefer_extension || (cfg!(target_os = "macos") && self.agent_cli(cx).extension.is_some()) {
                add(
                    if session.prefer_extension { "Use Default CLI" } else { "Use Extension CLI" },
                    "Reconnect using locally confirmed messages",
                    Manage::SwitchCli,
                );
            }
            if provider != Provider::Local && session.turns.iter().any(|t| t.complete) {
                add("Continue With...", "A new chat of another agent with the same messages", Manage::Continue);
            }
            if provider != Provider::Local && session.turns.last().is_some_and(|t| t.complete) {
                add(&format!("Copy Last Answer to {}", provider_name(provider.other())), "Attach to a new draft without sending", Manage::Transfer);
            }
            if session.turns.last().is_some_and(|t| !t.complete && t.about.is_none()) && session.input.value.is_empty() && session.attachments.is_empty() {
                add("Restore Last Prompt", "Return the interrupted request to the draft", Manage::RestorePrompt);
            }
            if session.root.is_some() {
                add("Worktree Details", "Show path and base commit", Manage::TaskInfo);
                add("Run Build...", "Inside this worktree", Manage::Build);
                add("Run Tests...", "Inside this worktree", Manage::Test);
                if cfg!(unix) {
                    add("Build Command for This Task...", "What the agent's build action runs", Manage::Command(false));
                    add("Test Command for This Task...", "What the agent's test action runs", Manage::Command(true));
                }
                if session.report.is_some() {
                    add("Last Check Output", "", Manage::Result);
                }
                add("Remove Clean Worktree...", "Refuse if changes or generated files remain", Manage::Remove);
                add("Forget Worktree Link...", "Keep the worktree and all files", Manage::ForgetTask);
            }
            if session.remote.is_some() {
                add("Copy Session ID", "For the provider CLI", Manage::CopyId);
                if session.shared.is_some() && session.history_status().is_none() && self.agent_sync_enabled() && self.agent_session_visible(session) {
                    add("Copy Resume Command", "Run in the same project folder", Manage::CopyResume);
                }
                if session.shared.is_none() {
                    add("Reconnect From History", "Start a new provider thread with recent messages", Manage::Reset);
                }
            }
            if self.agent_chat.running() == 0 {
                add(
                    if self.agent_chat.save {
                        "Disable Saved History..."
                    } else {
                        "Save Chats in This Project..."
                    },
                    "All chats for this workspace",
                    Manage::History,
                );
            }
            if session.shared.is_none() && !session.turns.is_empty() {
                add("Clear Chat...", "Keep the draft and worktree", Manage::Clear);
            }
            if session.root.is_none() {
                add("Close Chat...", "Remove from local history", Manage::Forget);
            }
        }
        let extension = provider.extension_id();
        let (add_selection, file_action, new_chat, tools, tools_label) = match provider {
            Provider::Codex => (
                "chatgpt.addToThread",
                "chatgpt.addFileToThread",
                "chatgpt.newCodexPanel",
                "chatgpt.openCommandMenu",
                "Codex Command Menu",
            ),
            Provider::Claude => (
                "claude-vscode.insertAtMention",
                "claude-vscode.addToChat",
                "claude-vscode.sideBar.newSession",
                "claude-vscode.sideBar.history",
                "Claude Session History",
            ),
            Provider::Cursor | Provider::Local => ("", "", "", "", ""),
        };
        let open = sidebar(provider);
        if self.extension_action_available(open) {
            add("Open Extension", "Separate extension conversation", Manage::Extension(open));
            if self.extension_action_available(new_chat) {
                add("New Extension Chat", "Open in the installed extension", Manage::Extension(new_chat));
            }
            if self.extension_action_available(tools) {
                add(tools_label, "Installed extension", Manage::Extension(tools));
            }
            let file = self
                .editors
                .active()
                .filter(|e| e.document().scheme == "file" && self.agent_file_root(&e.document().path).is_some());
            if file.is_some() && self.extension_action_available(file_action) {
                add("Add File to Extension Chat", "Uses the active editor", Manage::File(file_action, false));
            }
            if file.is_some_and(|e| e.selection().start() != e.selection().end()) && self.extension_action_available(add_selection) {
                add(
                    "Add Selection to Extension Chat",
                    "Uses the extension's active conversation",
                    Manage::File(add_selection, true),
                );
            }
            if provider == Provider::Claude && self.extension_action_available("claude-vscode.reviewSessionChanges") {
                add(
                    "Review Claude Extension Changes",
                    "Installed extension session",
                    Manage::Extension("claude-vscode.reviewSessionChanges"),
                );
            }
        } else if !extension.is_empty() {
            add("Find Extension...", extension, Manage::Find(extension));
        }
        // What people look for first stands first.
        const ORDER: [&str; 5] = ["Send", "Chat", "Worktree", "Provider", "Extension"];
        rows.sort_by_key(|(_, _, action): &(String, String, Manage)| ORDER.iter().position(|section| *section == action.section()));
        let pick = Pick {
            title: "Manage Chat".into(),
            placeholder: "Search actions",
            loading: false,
            decorate: |action: &Manage, item| item.icon = Some(action.icon().into()),
            section: |action| Some(action.section()),
            anchor: Some((BAR, "agents-manage")),
            question: false,
        };
        self.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, |wb, action, window, cx| {
            wb.manage_agent_action(action, window, cx)
        });
    }

    pub(super) fn transfer_agent_answer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let source = self.agent_chat.active();
        let target = source.provider.other();
        if let Some(reason) = self.agent_guest_refused(source.provider, target) {
            self.agent_chat.active_mut().notice = Some(reason.into());
            cx.notify();
            return;
        }
        let last = source.turns.last().filter(|turn| turn.complete);
        if last.is_some_and(|turn| !turn.goes_to(target, source.provider, self.agent_local_shared())) {
            self.agent_chat.active_mut().notice = Some(super::review::STAYS_LOCAL.into());
            cx.notify();
            return;
        }
        let author = last.map_or(source.provider, |turn| turn.provider(source.provider));
        let Some(answer) = last.and_then(|turn| turn.finished.clone()) else {
            self.agent_chat.active_mut().notice = Some("Finish a reply before copying it to a new chat.".into());
            cx.notify();
            return;
        };
        if !self.agent_can_run(source) || answer.len() > super::attachments::MAX_CONTEXT {
            self.agent_chat.active_mut().notice = Some("Choose up to 48 KiB from an available trusted context.".into());
            cx.notify();
            return;
        }
        let (roots, databases) = (source.context_roots.clone(), source.databases());
        let label = format!("Answer from {}", provider_name(author));
        if self.agent_chat.add(target) {
            let dest = self.agent_chat.active_mut();
            if let Some(databases) = databases {
                dest.notice = Some(format!("The attached answer can hold rows and names from {}. Sending it shares the text with {}.", super::review::database_names(&databases), provider_name(target)));
                dest.held = databases;
            }
            dest.attachments.push(ContextItem {
                path: None,
                label,
                text: answer,
                roots,
                image: None,
            });
            self.selected_agent_changed(window, cx);
        }
        cx.notify();
    }

    fn agent_extension_file(&mut self, id: &'static str, selection: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editors.active().filter(|e| e.document().scheme == "file") else {
            return;
        };
        let path = editor.document().path.clone();
        let Some(root) = self.agent_file_root(&path) else {
            return;
        };
        let model = editor.model_id;
        let version = editor.text_model().version_id;
        let range = editor.selection();
        let origin = self.agent_chat.active().generation.clone();
        let dir = root.clone();
        let target = path.clone();
        let check = cx.background_spawn(async move { super::super::agent_tree::attachment_path_allowed(&dir, &target) });
        cx.spawn_in(window, async move |wb, cx| {
            let safe = check.await;
            let _ = wb.update_in(cx, |wb, window, cx| {
                if !Arc::ptr_eq(&wb.agent_chat.active().generation, &origin) || !Self::owns_window_focus(window, cx) {
                    return;
                }
                let editor = wb.editors.active().filter(|e| {
                    e.model_id == model
                        && e.text_model().version_id == version
                        && e.document().is("file", &path)
                        && (!selection || (range.start() != range.end() && range == e.selection()))
                });
                if !safe || !wb.agent_root_trusted(&root) || editor.is_none() || !wb.extension_action_available(id) {
                    wb.agent_chat.active_mut().notice = Some("Choose the file or selection again in a trusted workspace.".into());
                    cx.notify();
                    return;
                }
                let args = if selection {
                    Vec::new()
                } else {
                    vec![crate::editor::uri_value("file", &path)]
                };
                wb.execute_command(id, args, window, cx);
            });
        })
        .detach();
    }

    fn change_agent_cli(&mut self, extension: Option<PathBuf>) {
        let session = self.agent_chat.active_mut();
        session.prefer_extension = extension.is_some();
        session.approved_extension = extension;
        if session.shared.is_none() {
            session.remote = None;
        }
        session.notice = Some(
            if session.prefer_extension {
                "Using the installed extension CLI."
            } else {
                "Using the default CLI."
            }
            .into(),
        );
        self.store_agent_sessions();
    }

    fn manage_agent_action(&mut self, action: Manage, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            Manage::Team(team, auto) => self.confirm_agent_request(team, auto, window, cx),
            Manage::Several => self.ask_several_agents(window, cx),
            Manage::Rounds => self.pick_agent_rounds(window, cx),
            Manage::Sync => self.toggle_agent_sync(window, cx),
            Manage::Shared(root) => {
                let provider = self.agent_chat.active().provider;
                if self.agent_sync_enabled() && self.agent_root_trusted(&root) && self.agent_chat.add(provider) {
                    self.agent_chat.active_mut().share(root);
                    self.selected_agent_changed(window, cx);
                }
            }
            Manage::Status => self.agent_provider_status(cx),
            Manage::SwitchCli => {
                let cli = self.agent_cli(cx);
                if !self.agent_chat.active().available() {
                    return;
                }
                if cli.prefer_extension {
                    self.change_agent_cli(None);
                } else if let Some(path) = cli.extension {
                    self.agent_confirm(
                        "Run CLI From Installed Extension?",
                        "Use Extension CLI",
                        &path.display().to_string(),
                        window,
                        cx,
                        move |wb, _, cx| {
                            if wb.agent_chat.active().available() && wb.agent_cli(cx).extension.as_ref() == Some(&path) {
                                wb.change_agent_cli(Some(path));
                            }
                        },
                    );
                }
            }
            Manage::Continue => self.pick_agent_successor(window, cx),
            Manage::Transfer => self.transfer_agent_answer(window, cx),
            Manage::RestorePrompt => {
                let s = self.agent_chat.active_mut();
                if s.available()
                    && s.input.value.is_empty()
                    && s.attachments.is_empty()
                    && let Some(turn) = s.turns.last().filter(|t| !t.complete && t.about.is_none())
                {
                    if let Some((draft, items)) = s.retry.take() {
                        s.input.set_value(draft);
                        s.attachments = items;
                    } else {
                        s.input.set_value(turn.addressed());
                    }
                    s.draft_roots.insert(s.input.undo_depth(), s.context_roots.clone());
                    s.notice = None;
                    self.focus_agent_chat(window, cx);
                }
            }
            Manage::File(id, selection) => self.agent_extension_file(id, selection, window, cx),
            Manage::Extension(id) => {
                if self.extension_action_available(id) {
                    self.execute_command(id, Vec::new(), window, cx);
                }
            }
            Manage::Find(id) => {
                self.execute_command("workbench.extensions.search", vec![serde_json::json!(format!("@id:{id}"))], window, cx);
            }
            Manage::AskReads => self.forget_agent_project_reads(),
            Manage::AllReads => self.allow_agent_project_reads(&super::AGENTS),
            Manage::ShareLocal(false) => self.set_agent_local_shared(false),
            Manage::ShareLocal(true) => {
                let detail = "In this project, your messages to @local and its answers go to the other agents of a chat as any other message does, with your next message. Those of before can go along too. A chat of the local model itself still goes to nobody else.";
                self.agent_question_box("Share @local Answers With All Agents?", detail, &["Share", "Cancel"], window, cx, |wb, _, _, _| wb.set_agent_local_shared(true));
            }
            Manage::Rename => {
                let title = self.agent_chat.active().label();
                self.agent_ask("Rename Chat", &title, window, cx, |wb, title, _, _| {
                    wb.agent_chat.active_mut().title = Some(title.chars().filter(|c| !c.is_control()).take(100).collect());
                    wb.store_agent_sessions();
                });
            }
            Manage::CopyResume => {
                let s = self.agent_chat.active();
                if self.agent_sync_enabled()
                    && self.agent_session_visible(s)
                    && s.history_status().is_none()
                    && let Some(id) = s.remote.as_deref().filter(|id| agent_runtime::valid_id(id))
                {
                    let Some(command) = super::activity::resume_command(s.provider, id) else { return };
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(command));
                }
            }
            Manage::CopyId => {
                if let Some(id) = &self.agent_chat.active().remote {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(id.clone()));
                }
            }
            Manage::Reset => {
                self.agent_chat.active_mut().remote = None;
                self.store_agent_sessions();
            }
            Manage::History => {
                let save = !self.agent_chat.save;
                let (title, label, detail) = if save {
                    (
                        "Save Chats in This Project?",
                        "Save Locally and Resume via CLI",
                        "Keep submitted messages locally. The CLI also saves threads.",
                    )
                } else {
                    (
                        "Remove Local History for This Project?",
                        "Disable and Remove",
                        "Provider threads and worktree registrations remain.",
                    )
                };
                self.agent_confirm(title, label, detail, window, cx, move |wb, _, _| wb.set_agent_history(save));
            }
            Manage::Forget | Manage::Clear => {
                let close = matches!(action, Manage::Forget);
                let label = if close { "Close Chat" } else { "Clear Chat" };
                self.agent_confirm(
                    label,
                    label,
                    "Local messages only. Provider threads remain.",
                    window,
                    cx,
                    move |wb, window, cx| {
                        let session = wb.agent_chat.active();
                        if !session.available() || close && session.root.is_some() {
                            return;
                        }
                        let provider = session.provider;
                        wb.forget_agent_history(&session.key.clone());
                        if close {
                            wb.agent_chat.chats.remove(0);
                        } else {
                            let session = wb.agent_chat.active_mut();
                            if session.shared.is_none() {
                                session.remote = None;
                            }
                            session.generation = Arc::new(());
                            session.turns.clear();
                            session.retry = None;
                            session.context_roots.clear();
                            if session.input.value.is_empty() {
                                session.input = InputBox::default();
                                session.draft_roots.clear();
                                // Copied rows can be in a draft, in its undo history, which is gone now, or attached.
                                if session.attachments.is_empty() {
                                    session.held.clear();
                                }
                            }
                            session.detail = None;
                            session.notice = None;
                            session.title = None;
                        }
                        wb.reset_agent_selection(provider);
                        wb.selected_agent_changed(window, cx);
                    },
                );
            }
            Manage::TaskInfo => self.agent_tree_info(window, cx),
            Manage::Remove => self.remove_agent_task(window, cx),
            Manage::ForgetTask => self.forget_agent_task(window, cx),
            Manage::Build => self.choose_agent_check(false, window, cx),
            Manage::Test => self.choose_agent_check(true, window, cx),
            Manage::Command(test) => self.choose_agent_command(test, window, cx),
            Manage::Result => self.show_agent_report(),
        }
    }
}

#[gpui::test]
fn failed_image_request_restores_the_snapshot_without_regranting_tools(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::{Folder, window};
    let folder = Folder::new("image-retry");
    let (wb, cx) = window(&folder, "islands", cx);
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(32, 32).write_to(&mut png, image::ImageFormat::Png).unwrap();
    let image = super::media::decode(png.into_inner()).unwrap();
    wb.update_in(cx, |wb, window, cx| {
        wb.open_agent_chat(window, cx);
        let s = wb.agent_chat.active_mut();
        s.input.set_value("Explain this image".into());
        s.attachments.push(ContextItem {
            path: None,
            image: Some(image.clone()),
            text: "[image]".into(),
            label: "Clipboard".into(),
            roots: vec![],
        });
        let question = s.question().unwrap();
        s.submit_context();
        s.input = InputBox::default();
        s.turns.push(Turn {
            question: question.clone().into(),
            ..Default::default()
        });
        s.finish(Err("Stopped".into()));
        wb.manage_agent_action(Manage::RestorePrompt, window, cx);
        let s = wb.agent_chat.active();
        assert_eq!(s.question().unwrap(), question);
        assert!(Arc::ptr_eq(s.attachments[0].image.as_ref().unwrap(), &image));
        assert!(s.job.is_none() && s.retry.is_none());
    });
    cx.run_until_parked();
}
