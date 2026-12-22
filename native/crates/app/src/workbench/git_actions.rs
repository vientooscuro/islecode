//! What the menus and buttons of the Git tool window do: the questions before a change, the change on the background,
//! and the notification after it with its Undo. The git side, with its own refusals, is in `git_log/actions.rs`.

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;

use gpui::{Bounds, ClickEvent, Context, Div, KeyDownEvent, Pixels, Point, PromptLevel, Role, Task, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::commit_check::{Stop, Surface};
use super::context_menu::ItemRun;
use super::dialog_view::{CustomDialog, DialogButton, DialogInput, DialogResult};
use super::git_log_view::{FORM_BAR, GitField, Reload, TREE_ROW};
use super::input_box_view::{InputId, InputLook};
use crate::commands::Outcome as CommandOutcome;
use crate::git_command::GitError;
use crate::git_commit::{self, CHECKED_COMMITS};
use crate::git_log::actions::{Continuation, Operation, Outcome, Place, PushPlan, ResetMode, Step, StepAction, UndoPoint, Update, Worktree};
use crate::git_log::{self, Commit, Oid, RefKind, Repository, short_name};
use crate::menus::MenuAction;
use crate::notifications::{Action, Notification, Run, Severity};
use crate::quick_input::{Entry, Glyph, Item, Kind, QuickInput};

const UNDO: &str = "rscode.git.undo";
const PUSH: &str = "rscode.git.push";
/// The commits a question names before it only counts them.
const COMMITS_NAMED: usize = 12;

/// An item of the window's context menus.
pub(super) struct MenuItem {
    title: String,
    enabled: bool,
    checked: bool,
    run: ItemRun,
}

impl MenuItem {
    pub(super) fn new(title: impl Into<String>, run: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) -> MenuItem {
        MenuItem { title: title.into(), enabled: true, checked: false, run: Rc::new(run) }
    }

    /// The item with `first` run before its own action.
    pub(super) fn after(self, first: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) -> MenuItem {
        let run = self.run;
        MenuItem { run: Rc::new(move |workbench, window, cx| { first(workbench, window, cx); run(workbench, window, cx) }), ..self }
    }

    pub(super) fn enabled(self, enabled: bool) -> MenuItem {
        MenuItem { enabled, ..self }
    }

    pub(super) fn checked(self, checked: bool) -> MenuItem {
        MenuItem { checked, ..self }
    }
}

/// What can be taken back: a moved branch, or a deleted one.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Undoable {
    Moved(UndoPoint),
    Deleted { name: String, id: Oid },
}

#[derive(Default)]
pub(super) struct UndoList(Vec<(PathBuf, Undoable)>);

/// A form in the log's place.
pub(super) enum Form {
    Message { purpose: Purpose, title: String, commits: Vec<Commit>, place: Place },
    /// An interactive rebase, oldest commit first.
    Rebase(Plan),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Purpose {
    Edit(Oid),
    Squash(Vec<Oid>),
}

pub(super) struct Plan {
    steps: Vec<(Commit, StepAction)>,
    row: usize,
    /// The row whose message is being edited.
    rewording: Option<usize>,
    place: Place,
}

fn action_label(action: &StepAction) -> &'static str {
    match action {
        StepAction::Pick => "pick",
        StepAction::Reword(_) => "reword",
        StepAction::Squash => "squash",
        StepAction::Fixup => "fixup",
        StepAction::Edit => "edit",
        StepAction::Drop => "drop",
    }
}

/// The commits of a question, a line each.
fn named(commits: &[Commit]) -> String {
    let mut text: Vec<String> = commits.iter().take(COMMITS_NAMED).map(|commit| format!("{} {}", commit.id.short(), commit.subject)).collect();
    if commits.len() > COMMITS_NAMED {
        text.push(format!("and {} more", commits.len() - COMMITS_NAMED));
    }
    text.join("\n")
}

fn counted(count: usize) -> String {
    if count == 1 { "1 commit".to_owned() } else { format!("{count} commits") }
}

/// The part of a question about a rewrite that says who else has the commits.
fn pushed_note(pushed: &[String]) -> String {
    match pushed.is_empty() {
        true => String::new(),
        false => format!("\n\nAlready pushed to {}: the branch then needs a forced push.", pushed.join(", ")),
    }
}

/// The files of a question, a line each.
fn file_lines(files: &[String]) -> String {
    let mut lines: Vec<String> = files.iter().take(COMMITS_NAMED).cloned().collect();
    if files.len() > COMMITS_NAMED {
        lines.push(format!("and {} more", files.len() - COMMITS_NAMED));
    }
    lines.join("\n")
}

/// A question whose Return and Escape both cancel: the first button has the focus, the cancel one Escape, and here they
/// are the same. The others count from 1.
fn cancel_by_default(message: String, detail: String, others: &[&str]) -> CustomDialog {
    let buttons = ["Cancel"].iter().chain(others).map(|label| DialogButton { label: (*label).to_owned(), detail: None }).collect();
    CustomDialog { icon: "warning", message, detail: Some(detail), details: Vec::new(), inputs: Vec::new(), checkbox: None, checkbox_checked: false, buttons, cancel: Some(0) }
}

/// What a push would do, for its question.
fn push_question(plan: &PushPlan) -> (String, String) {
    let message = format!("Push {} to {}/{}?", counted(plan.commits.len()), plan.remote, plan.target);
    let mut detail = named(&plan.commits);
    if plan.known.is_none() {
        detail.push_str("\n\nThe branch is new on the remote.");
    }
    if plan.diverged {
        detail.push_str("\n\nThe remote branch has commits that this one does not. Git rejects the push unless it is forced, which removes them.");
    }
    (message, detail.trim().to_owned())
}

impl Workbench {
    pub(super) fn register_git_actions(&mut self) {
        self.commands.register(UNDO, |workbench, args, window, cx| {
            let undo = args.first().and_then(Value::as_u64).and_then(|index| workbench.git.undo.0.get(index as usize)).cloned();
            if let Some((root, undo)) = undo {
                workbench.undo_git_action(root, undo, window, cx);
            }
            CommandOutcome::done()
        });
        self.commands.register(PUSH, |workbench, _, _, cx| {
            workbench.open_push(cx);
            CommandOutcome::done()
        });
    }

    /// Runs `work` on the background and gives its answer to `done`, or shows why it failed, unless the window went to
    /// another repository meanwhile. The log is read again after it.
    pub(super) fn run_git<T: Send + 'static>(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        label: &'static str,
        work: impl FnOnce(&Repository) -> Result<T, GitError> + Send + 'static,
        done: impl FnOnce(&mut Workbench, T, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        self.run_git_task(window, cx, label, |_, repository, asked, cx| {
            cx.background_executor().spawn(async move {
                if let Some(asked) = asked {
                    repository.require_place(&asked)?;
                }
                work(&repository).map_err(Stop::from)
            })
        }, done);
    }

    /// `run_git` of what is not all git. `start` also gets where HEAD has to be, when a question named it.
    pub(super) fn run_git_task<T: 'static>(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        label: &'static str,
        start: impl FnOnce(&mut Workbench, Arc<Repository>, Option<Place>, &mut Context<Workbench>) -> Task<Result<T, Stop>>,
        done: impl FnOnce(&mut Workbench, T, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        let asked = self.git.asked.take();
        if !self.workspace_trust.is_trusted() {
            return self.notify_warning(format!("{label} is not available in Restricted Mode."));
        }
        let Some(repository) = self.git.repository.clone() else {
            return self.notify_warning(format!("{label} needs an open Git repository. The Git window shows whether there is one."));
        };
        if let Some(running) = self.git.busy {
            return self.notify_warning(format!("{label} did not run, as {running} is still running."));
        }
        self.git.busy = Some(label);
        let answer = start(self, repository.clone(), asked, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                workbench.git.busy = None;
                let here = workbench.git.repository.as_ref().is_some_and(|shown| Arc::ptr_eq(shown, &repository));
                match answer {
                    Ok(answer) if here => done(workbench, answer, window, cx),
                    Ok(_) => {}
                    Err(Stop::Cancelled) => {}
                    Err(Stop::Failed(error)) => workbench.notify_error(format!("{label}: {}", error.message)),
                }
                // Also after a failure, which can have changed something.
                workbench.refresh_git_window(Reload::IfChanged, cx);
                if workbench.git.tab == super::git_log_view::Tab::Worktrees {
                    workbench.load_worktrees(cx);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// A change that can stop on conflicts or be taken back.
    fn change_git(&mut self, label: &'static str, window: &mut Window, cx: &mut Context<Self>, work: impl FnOnce(&Repository) -> Result<Outcome, GitError> + Send + 'static) {
        self.run_git(window, cx, label, work, move |workbench, outcome, _, cx| workbench.report_git_outcome(label, outcome, cx));
    }

    fn report_git_outcome(&mut self, label: &str, outcome: Outcome, cx: &mut Context<Self>) {
        match outcome {
            Outcome::Done(Some(point)) => self.offer_git_undo(format!("{label} finished."), Undoable::Moved(point)),
            Outcome::Done(None) => self.inform_git(format!("{label} finished.")),
            Outcome::Stopped(stopped) => {
                let conflicts = if stopped.conflicts.is_empty() { String::new() } else { format!(" on conflicts in {}", git_log::actions::listed(&stopped.conflicts)) };
                self.notify_warning(format!("{} stopped{conflicts}. Continue or abort it in the Git window.", stopped.operation.label()));
            }
        }
        cx.notify();
    }

    pub(super) fn inform_git(&mut self, message: String) {
        self.notify(Notification::new(Severity::Info, message));
    }

    fn offer_git_undo(&mut self, message: String, undo: Undoable) {
        let Some(root) = self.git.shown_root() else { return };
        self.git.undo.0.push((root, undo));
        let index = self.git.undo.0.len() - 1;
        let mut notification = Notification::new(Severity::Info, message);
        notification.primary = vec![Action { id: UNDO.to_owned(), label: "Undo".to_owned(), run: Run::Command(UNDO.to_owned(), vec![json!(index)]) }];
        self.notify(notification);
    }

    fn undo_git_action(&mut self, root: PathBuf, undo: Undoable, window: &mut Window, cx: &mut Context<Self>) {
        if self.git.shown_root() != Some(root) {
            return self.notify_warning("Show the action's repository in the Git window to undo it.");
        }
        let work = move |repository: &Repository| match undo {
            Undoable::Moved(point) => repository.undo(&point),
            Undoable::Deleted { name, id } => repository.restore_branch(&name, id),
        };
        self.run_git(window, cx, "Undo", work, |_, (), _, _| {});
    }

    /// Asks before a change that discards or rewrites something; `detail` says what. `run` gets the pressed button.
    pub(super) fn confirm_git(&mut self, message: &str, detail: &str, buttons: &[&str], window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, usize, &mut Window, &mut Context<Workbench>) + 'static) {
        let cancel = buttons.len();
        let buttons: Vec<&str> = buttons.iter().copied().chain(["Cancel"]).collect();
        let answer = crate::dialog::show_message_box(window, crate::dialog::InTests::Confirm, PromptLevel::Warning, message, Some(detail), &buttons, None, cx);
        let asked = self.git.place();
        cx.spawn_in(window, async move |workbench, cx| {
            let Ok((button, _)) = answer.await else { return };
            if button < cancel {
                let _ = workbench.update_in(cx, |workbench, window, cx| workbench.answer_git(asked, window, cx, |workbench, window, cx| run(workbench, button, window, cx)));
            }
        })
        .detach();
    }

    /// Runs what the user agreed to, unless the window shows another repository by now; what it starts checks HEAD.
    fn answer_git(&mut self, (root, place): (Option<PathBuf>, Place), window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>)) {
        if self.git.shown_root() != root {
            return self.notify_warning("The Git window shows another repository now, so nothing was done.");
        }
        self.git.asked = Some(place);
        run(self, window, cx);
        self.git.asked = None;
    }

    /// A line of text from the quick input; nothing runs on an empty answer.
    pub(super) fn ask_git(&mut self, placeholder: &str, value: &str, window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, String, &mut Window, &mut Context<Workbench>) + 'static) {
        let mut input = QuickInput::new(0, Kind::InputBox);
        input.placeholder = Some(placeholder.to_owned());
        input.prompt = Some(placeholder.to_owned());
        input.input_box.set_value(value.to_owned());
        let typed = self.ask_input(input, window, cx);
        let asked = self.git.place();
        cx.spawn_in(window, async move |workbench, cx| {
            let typed = typed.await.ok().and_then(Result::ok).and_then(|value| value.as_str().map(|value| value.trim().to_owned()));
            let Some(typed) = typed.filter(|typed| !typed.is_empty()) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.answer_git(asked, window, cx, |workbench, window, cx| run(workbench, typed, window, cx)));
        })
        .detach();
    }

    /// A menu of items; `None` is a separator.
    pub(super) fn show_git_menu(&mut self, items: Vec<Option<MenuItem>>, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let mut runs = std::collections::HashMap::new();
        let actions = items
            .into_iter()
            .map(|item| {
                let Some(MenuItem { title, enabled, checked, run }) = item else { return MenuAction::Separator };
                let id = format!("git-menu-{title}");
                runs.insert(id.clone(), run);
                MenuAction::Command { id, title, enabled, checked, alt: None }
            })
            .collect();
        let context = self.key_context(window);
        self.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
        if let Some(menu) = self.context_menu.as_mut() {
            menu.item_runs = runs;
        }
    }

    pub(super) fn show_branches_pane(&mut self, shown: bool, cx: &mut Context<Self>) {
        self.git.options.branches = shown;
        self.store_git_options(cx);
    }

    pub(super) fn go_to_git_reference(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ask_git("Hash, branch or tag", "", window, cx, |workbench, text, window, cx| {
            let named = workbench.git.refs.refs.iter().find(|reference| reference.short() == text).map(|reference| reference.id);
            if let Some(id) = named.or(workbench.git.refs.head.filter(|_| text == "HEAD")) {
                return workbench.reveal_commit(id, cx);
            }
            workbench.run_git(window, cx, "Go to Hash", move |repository| git_log::find_commit(repository, &text).ok_or_else(|| git_log::failed(format!("There is no commit, branch or tag {text}."))), |workbench, id, _, cx| workbench.reveal_commit(id, cx));
        });
    }

    // Branches.

    pub(super) fn check_out_git_reference(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(to) = self.git.refs.get(&name).map(|reference| reference.id) else { return };
        self.leave_git_head("Checkout", to, None, window, cx, move |workbench, leaving, window, cx| {
            workbench.run_git(window, cx, "Checkout", move |repository| repository.check_out(&name, &leaving), |workbench, name, _, _| workbench.inform_git(format!("Checked out {name}.")));
        });
    }

    /// Runs `run` at once, or with a detached HEAD whose commits nothing else has, after the user agrees to leave them.
    fn leave_git_head(&mut self, label: &'static str, to: Oid, proposed: Option<String>, window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, Vec<Oid>, &mut Window, &mut Context<Workbench>) + 'static) {
        if self.git.refs.branch.is_some() {
            return run(self, Vec::new(), window, cx);
        }
        self.run_git(window, cx, label, move |repository| repository.abandoned(Some(to)), move |workbench, commits, window, cx| {
            let Some(head) = commits.first().map(|commit| commit.id) else { return run(workbench, Vec::new(), window, cx) };
            let leaving: Vec<Oid> = commits.iter().map(|commit| commit.id).collect();
            let detail = format!("No branch or tag has {} of the detached HEAD:\n{}\n\nOnce HEAD moves away they are hard to find again, and git removes them in time.", counted(commits.len()), named(&commits));
            let dialog = cancel_by_default("Leave these commits behind?".to_owned(), detail, &["New Branch...", "Leave Them"]);
            workbench.ask_git_dialog(dialog, window, cx, move |workbench, answer, window, cx| match answer.button {
                1 => workbench.ask_new_git_branch(head, "HEAD", proposed.as_deref().unwrap_or_default(), window, cx),
                _ => run(workbench, leaving, window, cx),
            });
        });
    }

    pub(super) fn new_git_branch(&mut self, start: Oid, from: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.ask_new_git_branch(start, from, "", window, cx);
    }

    fn ask_new_git_branch(&mut self, start: Oid, from: &str, proposed: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.ask_git(&format!("Name of the new branch from {from}"), proposed, window, cx, move |workbench, name, window, cx| {
            workbench.leave_git_head("New Branch", start, Some(name.clone()), window, cx, move |workbench, leaving, window, cx| {
                workbench.run_git(window, cx, "New Branch", move |repository| repository.create_branch(&name, start, true, &leaving), |_, (), _, _| {});
            });
        });
    }

    pub(super) fn check_out_and_rebase_git_branch(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let onto = self.git.refs.head;
        let shown = name.clone();
        self.ask_before_rebase(window, cx, short_name(&name).to_owned(), move |repository| {
            let refs = git_log::Refs::load(repository)?;
            let branch = refs.get(&shown).ok_or_else(|| git_log::failed("The branch no longer exists."))?.id;
            repository.commits_between(onto.ok_or_else(|| git_log::failed("The branch has no commits yet."))?, branch)
        }, "Checkout and Rebase", move |repository| repository.check_out_and_rebase(&name));
    }

    pub(super) fn rebase_git_branch_onto(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let onto = self.git.refs.get(&name).map(|reference| reference.id);
        let branch = self.git.refs.branch.as_deref().map(short_name).unwrap_or("HEAD").to_owned();
        self.ask_before_rebase(window, cx, branch, move |repository| repository.commits_between(onto.ok_or_else(|| git_log::failed("The branch no longer exists."))?, repository.head()?), "Rebase", move |repository| repository.rebase_onto(&name));
    }

    /// A rebase gives the branch's own commits new hashes: the question names them.
    fn ask_before_rebase(&mut self, window: &mut Window, cx: &mut Context<Self>, branch: String, commits: impl FnOnce(&Repository) -> Result<Vec<Commit>, GitError> + Send + 'static, label: &'static str, work: impl FnOnce(&Repository) -> Result<Outcome, GitError> + Send + 'static) {
        let read = move |repository: &Repository| {
            let commits = commits(repository)?;
            let pushed = commits.last().map_or_else(|| Ok(Vec::new()), |oldest| repository.pushed_to(oldest.id))?;
            Ok((commits, pushed))
        };
        self.run_git(window, cx, label, read, move |workbench, (commits, pushed), window, cx| {
            if commits.is_empty() {
                // Only a fast-forward.
                return workbench.after_git(window, cx, move |workbench, window, cx| workbench.change_git(label, window, cx, work));
            }
            let detail = format!("{}{}", named(&commits), pushed_note(&pushed));
            workbench.confirm_git(&format!("Rebase rewrites {} of {branch}. Continue?", counted(commits.len())), &detail, &["Rebase"], window, cx, move |workbench, _, window, cx| workbench.change_git(label, window, cx, work));
        });
    }

    /// Runs once the current update is over, when the window is idle again.
    fn after_git(&mut self, window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        cx.defer_in(window, run);
    }

    pub(super) fn merge_git_branch(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        self.change_git("Merge", window, cx, move |repository| repository.merge(&name));
    }

    pub(super) fn fetch_git_remotes(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.run_git(window, cx, "Fetch", Repository::fetch, |_, (), _, _| {});
    }

    pub(super) fn update_git_branch(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let shown = short_name(&name).to_owned();
        self.run_git(window, cx, "Update", move |repository| repository.update(&name), move |workbench, update, window, cx| match update {
            Update::Done => workbench.inform_git(format!("{shown} is up to date.")),
            Update::Diverged { upstream } => {
                let message = format!("{shown} and {} both have commits of their own.", short_name(&upstream));
                workbench.confirm_git(&message, "Merge joins them with a merge commit. Rebase moves your commits on top, with new hashes.", &["Merge", "Rebase"], window, cx, move |workbench, button, window, cx| match button {
                    0 => workbench.merge_git_branch(upstream, window, cx),
                    _ => workbench.rebase_git_branch_onto(upstream, window, cx),
                });
            }
        });
    }

    /// Asks with the target and the commits, and only then pushes; `up_to` leaves later commits out.
    pub(super) fn push_git_branch(&mut self, name: String, up_to: Option<Oid>, window: &mut Window, cx: &mut Context<Self>) {
        self.run_git(window, cx, "Push", move |repository| repository.push_plan(&name, up_to), |workbench, plan, window, cx| {
            if plan.commits.is_empty() && !plan.diverged && plan.known.is_some() {
                return workbench.inform_git(format!("{}/{} has every commit already.", plan.remote, plan.target));
            }
            let (message, detail) = push_question(&plan);
            let can_force = plan.diverged && !plan.protected && workbench.git.shown_root().is_some_and(|root| !workbench.git_branch_protected(&root, &plan.target));
            let buttons: &[&str] = if can_force { &["Push", "Force Push with Lease..."] } else { &["Push"] };
            workbench.confirm_git(&message, &detail, buttons, window, cx, move |workbench, button, window, cx| match button {
                0 => workbench.send_git_push(plan, false, window, cx),
                _ => workbench.force_git_push(plan, window, cx),
            });
        });
    }

    /// The second question of a forced push names the remote's commits that go.
    fn force_git_push(&mut self, plan: PushPlan, window: &mut Window, cx: &mut Context<Self>) {
        let (known, source) = (plan.known, plan.source);
        let lost = move |repository: &Repository| known.map_or_else(|| Ok(Vec::new()), |known| repository.commits_between(source, known));
        self.run_git(window, cx, "Push", lost, move |workbench, lost, window, cx| {
            let message = format!("Overwrite {}/{}?", plan.remote, plan.target);
            let detail = format!("{} on the remote will be lost:\n{}\n\nGit refuses if someone has pushed since the last fetch.", counted(lost.len()), named(&lost));
            workbench.confirm_git(&message, &detail, &["Force Push"], window, cx, move |workbench, _, window, cx| workbench.send_git_push(plan, true, window, cx));
        });
    }

    fn send_git_push(&mut self, plan: PushPlan, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        if force && self.git.shown_root().is_none_or(|root| self.git_branch_protected(&root, &plan.target)) {
            return self.notify_warning("Cannot force push to a protected branch.".to_owned());
        }
        let target = format!("{}/{}", plan.remote, plan.target);
        self.run_git_task(window, cx, "Push", move |workbench, repository, asked, cx| {
            let commits: Vec<String> = plan.commits.iter().take(CHECKED_COMMITS).map(|commit| commit.id.to_string()).collect();
            let (checked, more) = (git_commit::Repository::new(repository.git.clone()), plan.commits.len() > CHECKED_COMMITS);
            let checked = workbench.check_push(Surface::Log, move || Ok(vec![(checked, commits, more)]), cx);
            cx.spawn(async move |_, cx| {
                let note = checked.await?;
                let push = async move {
                    if let Some(asked) = asked {
                        repository.require_place(&asked)?;
                    }
                    repository.push(&plan, force)
                };
                cx.background_executor().spawn(push).await?;
                Ok(note)
            })
        }, move |workbench, note, _, _| workbench.notify_sent(format!("Pushed to {target}."), note));
    }

    pub(super) fn rename_git_branch(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let old = short_name(&name).to_owned();
        self.ask_git(&format!("New name of {old}"), &old, window, cx, move |workbench, new, window, cx| {
            workbench.run_git(window, cx, "Rename", move |repository| repository.rename_branch(&name, &new), |_, (), _, _| {});
        });
    }

    pub(super) fn delete_git_reference(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(reference) = self.git.refs.get(&name).cloned() else { return };
        let (kind, id) = (reference.kind, reference.id);
        let lost = { let name = name.clone(); move |repository: &Repository| repository.only_in(&name) };
        self.run_git(window, cx, "Delete", lost, move |workbench, lost, window, cx| {
            let short = reference.short().to_owned();
            let what = match kind {
                RefKind::Local => format!("Delete the branch {short}?"),
                RefKind::Remote => format!("Delete {short} on the remote, for everyone?"),
                RefKind::Tag => format!("Delete the tag {short}?"),
            };
            let detail = match lost.is_empty() {
                true => "Its commits are also in other branches or tags.".to_owned(),
                false => format!("No other branch or tag has {}:\n{}", if lost.len() == 1 { "this commit".to_owned() } else { format!("these {}", counted(lost.len())) }, named(&lost)),
            };
            workbench.confirm_git(&what, &detail, &["Delete"], window, cx, move |workbench, _, window, cx| {
                let deleted = name.clone();
                workbench.run_git(window, cx, "Delete", move |repository| repository.delete(&name, id), move |workbench, (), _, _| {
                    if kind == RefKind::Local {
                        workbench.offer_git_undo(format!("Deleted {short}."), Undoable::Deleted { name: deleted, id });
                    }
                });
            });
        });
    }

    // Commits.

    pub(super) fn proceed_git_operation(&mut self, operation: Operation, how: Continuation, window: &mut Window, cx: &mut Context<Self>) {
        let label = operation.label();
        if how == Continuation::Continue {
            return self.change_git(label, window, cx, move |repository| repository.proceed(operation, how));
        }
        self.run_git(window, cx, label, move |repository| repository.losses(operation, how), move |workbench, losses, window, cx| {
            let (message, mut detail, button) = match how {
                Continuation::Skip => (format!("Skip the commit the {} stopped at?", label.to_lowercase()), "Its changes are left out.".to_owned(), "Skip"),
                _ => (format!("Abort the {}?", label.to_lowercase()), "The branch goes back to where it was.".to_owned(), "Abort"),
            };
            if !losses.files.is_empty() {
                detail.push_str(&format!("\n\nThe changes of these files are lost, what you resolved among them:\n{}", file_lines(&losses.files)));
            }
            if !losses.commits.is_empty() {
                detail.push_str(&format!("\n\n{} made since it began go too:\n{}", counted(losses.commits.len()), named(&losses.commits)));
            }
            workbench.confirm_git(&message, &detail, &[button], window, cx, move |workbench, _, window, cx| workbench.change_git(label, window, cx, move |repository| repository.proceed_losing(operation, how, &losses)));
        });
    }

    pub(super) fn cherry_pick_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        self.change_git("Cherry-Pick", window, cx, move |repository| repository.cherry_pick(&ids));
    }

    pub(super) fn revert_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        if ids.is_empty() {
            return;
        }
        self.change_git("Revert", window, cx, move |repository| repository.revert(&ids));
    }

    fn check_out_git_commit(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        self.leave_git_head("Checkout Revision", id, None, window, cx, move |workbench, leaving, window, cx| {
            workbench.run_git(window, cx, "Checkout Revision", move |repository| repository.check_out_commit(id, &leaving), move |workbench, (), _, _| {
                workbench.inform_git(format!("Checked out {}. No branch is checked out now.", id.short()));
            });
        });
    }

    /// The differences of a commit and the files as they are on the disk, those editable.
    pub(super) fn compare_commit_with_local(&mut self, id: Oid, name: String, window: &mut Window, cx: &mut Context<Self>) {
        self.run_git(window, cx, "Compare", move |repository| git_log::compare(repository, id, None), move |workbench, files, window, cx| {
            let Some(root) = workbench.git.shown_root() else { return };
            let resources = files
                .into_iter()
                .map(|(old, new)| {
                    let original = old.map(|path| super::pull_requests_view::git_uri(&root.join(path), &id.to_string()));
                    let modified = new.map(|path| crate::editor::uri_value("file", &root.join(path)));
                    json!({ "originalUri": original, "modifiedUri": modified })
                })
                .collect();
            workbench.open_git_diff(format!("{name} and Local"), resources, window, cx);
        });
    }

    fn create_git_patch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        let Some(root) = self.git.shown_root() else { return };
        self.run_git(window, cx, "Create Patch", move |repository| repository.create_patch(&ids), move |workbench, patch, _, cx| {
            let dialog = crate::file_dialog::FileDialog { title: Some("Save Patch".into()), filters: vec![("Patch".into(), vec!["patch".into()])], default_path: Some(root.join("changes.patch")), ..Default::default() };
            let picked = workbench.show_save_dialog(dialog, cx);
            cx.spawn(async move |workbench, cx| {
                let Some(path) = picked.await.ok().flatten() else { return };
                let written = cx.background_executor().spawn(async move { std::fs::write(&path, patch).map_err(|error| format!("{}: {error}", path.display())) }).await;
                if let Err(error) = written {
                    let _ = workbench.update(cx, |workbench, _| workbench.notify_error(error));
                }
            })
            .detach();
        });
    }

    /// The mode is picked first; a hard reset and one that leaves commits without a branch then say what goes.
    fn reset_git_branch(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some(format!("Reset the current branch to {}", id.short()));
        input.set_items(ResetMode::ALL.iter().enumerate().map(|(handle, mode)| Entry::Item(Item { handle: handle as i64, label: mode.label().to_owned(), description: Some(mode.description().to_owned()), glyph: Some(Glyph::Icon("discard")), ..Item::default() })).collect());
        let picked = self.choose(input, window, cx);
        let asked = self.git.place();
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(index) = picked.await.ok().and_then(Result::ok).and_then(|handle| handle.as_u64()) else { return };
            let Some(mode) = ResetMode::ALL.get(index as usize).copied() else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.answer_git(asked, window, cx, |workbench, window, cx| workbench.reset_git_branch_as(id, mode, window, cx)));
        })
        .detach();
    }

    pub(super) fn reset_git_branch_as(&mut self, id: Oid, mode: ResetMode, window: &mut Window, cx: &mut Context<Self>) {
        let branch = self.git.refs.branch.as_deref().map(short_name).unwrap_or("HEAD").to_owned();
        let read = move |repository: &Repository| Ok((repository.commits_between(id, repository.head()?)?, if mode == ResetMode::Hard { repository.uncommitted()? } else { Vec::new() }));
        self.run_git(window, cx, "Reset", read, move |workbench, (leaving, changed), window, cx| {
            if !changed.is_empty() {
                return workbench.ask_to_discard(id, &branch, &leaving, changed, window, cx);
            }
            let detail = match leaving.is_empty() {
                true => format!("The branch moves to {}. {}.", id.short(), mode.description()),
                false => format!("{} leave the branch:\n{}\n\n{}.", counted(leaving.len()), named(&leaving), mode.description()),
            };
            workbench.confirm_git(&format!("Reset {branch} to {} ({})?", id.short(), mode.label()), &detail, &["Reset"], window, cx, move |workbench, _, window, cx| workbench.change_git("Reset", window, cx, move |repository| repository.reset(id, mode)));
        });
    }

    /// A hard reset over uncommitted changes names the files that lose them. Return and Escape cancel.
    fn ask_to_discard(&mut self, id: Oid, branch: &str, leaving: &[Commit], files: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        let count = if files.len() == 1 { "1 file".to_owned() } else { format!("{} files", files.len()) };
        let mut detail = format!("The uncommitted changes of {count} will be lost:\n{}", file_lines(&files));
        if !leaving.is_empty() {
            detail.push_str(&format!("\n\n{} leave the branch:\n{}", counted(leaving.len()), named(leaving)));
        }
        let dialog = cancel_by_default(format!("Reset {branch} to {} and discard your changes?", id.short()), detail, &["Stash and Reset", "Discard and Reset"]);
        self.ask_git_dialog(dialog, window, cx, move |workbench, answer, window, cx| workbench.change_git("Reset", window, cx, move |repository| repository.reset_discarding(id, &files, answer.button == 1)));
    }

    /// Runs `run` with the answer of one of the workbench's own dialogs, unless it was cancelled.
    fn ask_git_dialog(&mut self, dialog: CustomDialog, window: &mut Window, cx: &mut Context<Self>, run: impl FnOnce(&mut Workbench, DialogResult, &mut Window, &mut Context<Workbench>) + 'static) {
        let cancel = dialog.cancel;
        let answer = if dialog.inputs.is_empty() { self.show_custom_dialog(dialog, cx) } else { self.show_input_dialog(dialog, window, cx) };
        let asked = self.git.place();
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(answer) = answer.await.ok().filter(|answer| Some(answer.button) != cancel) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| workbench.answer_git(asked, window, cx, |workbench, window, cx| run(workbench, answer, window, cx)));
        })
        .detach();
    }

    fn undo_git_commit(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        self.ask_before_rewrite("Undo Commit", vec![id], "Its changes stay in the working tree, staged.", window, cx, move |repository| repository.undo_commit(id));
    }

    fn drop_git_commits(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        self.ask_before_rewrite("Drop Commits", ids.clone(), "Their changes are removed from the branch and the files.", window, cx, move |repository| repository.drop_commits(&ids));
    }

    fn fixup_git_commits(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        self.run_git(window, cx, "Fixup", { let ids = ids.clone(); move |repository| repository.squash_range(&ids) }, move |workbench, joined, window, cx| {
            let note = format!("All of them become one commit with the message \"{}\".", joined[0].subject);
            workbench.after_git(window, cx, move |workbench, window, cx| {
                let shown = joined.iter().rev().map(|commit| commit.id).collect();
                workbench.ask_before_rewrite("Fixup", shown, &note, window, cx, move |repository| repository.squash(&ids, None));
            });
        });
    }

    /// Names the commits that a rewrite removes or joins, after git's own checks of it.
    fn ask_before_rewrite(&mut self, label: &'static str, ids: Vec<Oid>, note: &str, window: &mut Window, cx: &mut Context<Self>, work: impl FnOnce(&Repository) -> Result<Outcome, GitError> + Send + 'static) {
        let note = note.to_owned();
        let Some(oldest) = ids.last().copied() else { return };
        let read = move |repository: &Repository| {
            repository.rewritable(oldest)?;
            Ok((git_log::commits(repository, &ids)?, repository.pushed_to(oldest)?))
        };
        self.run_git(window, cx, label, read, move |workbench, (commits, pushed), window, cx| {
            let detail = format!("{}\n\n{note}{}", named(&commits), pushed_note(&pushed));
            workbench.confirm_git(&format!("{label}: {}?", counted(commits.len())), &detail, &[label], window, cx, move |workbench, _, window, cx| workbench.change_git(label, window, cx, work));
        });
    }

    fn new_git_tag(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        let input = |placeholder: &str| DialogInput { placeholder: placeholder.to_owned(), password: false, value: String::new() };
        let button = |label: &str| DialogButton { label: label.to_owned(), detail: None };
        let dialog = CustomDialog {
            icon: "info",
            message: format!("New Tag on {}", id.short()),
            detail: Some("With a message the tag is annotated: it keeps who made it and when. Without one it is only a name.".to_owned()),
            details: Vec::new(),
            inputs: vec![input("Tag name"), input("Message (optional)")],
            checkbox: None,
            checkbox_checked: false,
            buttons: vec![button("Create Tag"), button("Cancel")],
            cancel: Some(1),
        };
        self.ask_git_dialog(dialog, window, cx, move |workbench, answer, window, cx| {
            let [name, message] = [0, 1].map(|index| answer.values.get(index).cloned().unwrap_or_default());
            workbench.run_git(window, cx, "New Tag", move |repository| repository.create_tag(&name, id, &message), |_, (), _, _| {});
        });
    }

    fn open_commit_on_github(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        self.run_git(window, cx, "Open on GitHub", move |repository| git_log::web_url(repository, id), |workbench, url, window, cx| {
            let options = super::opener::OpenOptions { open_external: true, ..Default::default() };
            drop(workbench.open_link(super::opener::Target::Text(url), options, window, cx));
        });
    }

    /// The menu of the selected commits.
    pub(super) fn show_commit_menu(&mut self, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let ids = self.git.selection();
        let Some(id) = ids.first().copied() else { return };
        let one = ids.len() == 1;
        let idle = self.git.busy.is_none();
        let git = &self.git;
        let is_head = one && git.refs.head == Some(id);
        let branch = git.refs.branch.clone();
        let item = |title: &str, enabled: bool, run: Box<dyn Fn(&mut Workbench, &mut Window, &mut Context<Workbench>)>| Some(MenuItem::new(title, run).enabled(enabled));
        let copied = ids.iter().map(Oid::to_string).collect::<Vec<_>>().join("\n");
        let mut items = vec![
            item(if one { "Copy Revision Number" } else { "Copy Revision Numbers" }, true, Box::new(move |_, _, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(copied.clone())))),
            item("Create Patch...", idle, Box::new(|workbench, window, cx| workbench.create_git_patch(window, cx))),
            item("Cherry-Pick", idle, Box::new(|workbench, window, cx| workbench.cherry_pick_selection(window, cx))),
            None,
            item("Checkout Revision", idle && one, Box::new(move |workbench, window, cx| workbench.check_out_git_commit(id, window, cx))),
            item("Compare with Local", idle && one, Box::new(move |workbench, window, cx| workbench.compare_commit_with_local(id, id.short(), window, cx))),
            None,
            item("Reset Current Branch to Here...", idle && one, Box::new(move |workbench, window, cx| workbench.reset_git_branch(id, window, cx))),
            item("Revert Commit", idle, Box::new(|workbench, window, cx| workbench.revert_selection(window, cx))),
            item("Undo Commit...", idle && is_head, Box::new(move |workbench, window, cx| workbench.undo_git_commit(id, window, cx))),
            None,
            item("Edit Commit Message...", idle && one, Box::new(move |workbench, window, cx| workbench.edit_git_message(Purpose::Edit(id), window, cx))),
            item("Fixup...", idle, Box::new(|workbench, window, cx| workbench.fixup_git_commits(window, cx))),
            item("Squash Commits...", idle, Box::new(|workbench, window, cx| workbench.edit_git_message(Purpose::Squash(workbench.git.selection()), window, cx))),
            item("Drop Commits...", idle, Box::new(|workbench, window, cx| workbench.drop_git_commits(window, cx))),
            item("Interactively Rebase from Here...", idle && one, Box::new(move |workbench, window, cx| workbench.plan_git_rebase(id, window, cx))),
            None,
        ];
        items.push(item("Push All up to Here...", idle && one && branch.is_some() && !git.refs.remotes.is_empty(), Box::new(move |workbench, window, cx| {
            if let Some(branch) = branch.clone() {
                workbench.push_git_branch(branch, Some(id), window, cx);
            }
        })));
        items.extend([
            None,
            item("New Branch...", idle && one, Box::new(move |workbench, window, cx| workbench.new_git_branch(id, &id.short(), window, cx))),
            item("New Tag...", idle && one, Box::new(move |workbench, window, cx| workbench.new_git_tag(id, window, cx))),
            None,
            item("Open on GitHub", idle && one, Box::new(move |workbench, window, cx| workbench.open_commit_on_github(id, window, cx))),
        ]);
        self.show_git_menu(items, anchor, window, cx);
    }

    // The forms.

    fn edit_git_message(&mut self, purpose: Purpose, window: &mut Window, cx: &mut Context<Self>) {
        let read = {
            let purpose = purpose.clone();
            move |repository: &Repository| {
                let (title, commits) = match &purpose {
                    Purpose::Edit(id) => {
                        repository.rewritable(*id).or_else(|error| if repository.head()? == *id { git_log::commits(repository, &[*id]) } else { Err(error) })?;
                        ("Edit Commit Message", git_log::commits(repository, &[*id])?)
                    }
                    Purpose::Squash(ids) => ("Squash Commits", repository.squash_range(ids)?),
                };
                let messages = commits.iter().map(|commit| git_log::details(repository, commit.id).map(|details| details.message)).collect::<Result<Vec<_>, _>>()?;
                let pushed = repository.pushed_to(commits[0].id)?;
                Ok((title, commits, messages.join("\n\n"), pushed))
            }
        };
        self.run_git(window, cx, "Edit Message", read, move |workbench, (title, commits, message, pushed), window, cx| {
            let note = if pushed.is_empty() { String::new() } else { format!(" \u{2013} already pushed to {}, needs a forced push", pushed.join(", ")) };
            workbench.git.form = Some(Form::Message { purpose, title: format!("{title}{note}"), commits, place: workbench.git.place().1 });
            workbench.focus_git_message(message, window, cx);
        });
    }

    fn focus_git_message(&mut self, message: String, window: &mut Window, cx: &mut Context<Self>) {
        self.git.message.view.reset();
        self.git.message.input = crate::input_box::InputBox::new(message);
        window.focus(&self.git.message.focus.clone(), cx);
        cx.notify();
    }

    fn close_git_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.git.form = None;
        window.focus(&self.git.list_focus.clone(), cx);
        cx.notify();
    }

    fn accept_git_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = self.git.message.input.value.trim().to_owned();
        if message.is_empty() {
            return self.notify_warning("The commit message is empty.");
        }
        match &mut self.git.form {
            Some(Form::Rebase(plan)) => {
                if let Some(row) = plan.rewording.take() {
                    plan.steps[row].1 = StepAction::Reword(message);
                }
                window.focus(&self.git.list_focus.clone(), cx);
                cx.notify();
            }
            Some(Form::Message { purpose, place, .. }) => {
                if self.git.busy.is_some() {
                    return;
                }
                let (purpose, place) = (purpose.clone(), place.clone());
                let typed = message.clone();
                let (label, work): (_, Box<dyn FnOnce(&Repository) -> Result<Outcome, GitError> + Send>) = match purpose {
                    Purpose::Edit(id) => ("Edit Message", Box::new(move |repository| repository.edit_message(id, &message))),
                    Purpose::Squash(ids) => ("Squash", Box::new(move |repository| repository.squash(&ids, Some(&message)))),
                };
                self.run_git_form(label, place, Some(typed), window, cx, work);
            }
            None => {}
        }
    }

    /// Closes the form and runs what it is for. When that is refused the form comes back as it was, with what was typed.
    fn run_git_form(&mut self, label: &'static str, place: Place, typed: Option<String>, window: &mut Window, cx: &mut Context<Self>, work: impl FnOnce(&Repository) -> Result<Outcome, GitError> + Send + 'static) {
        if self.git.busy.is_some() {
            return self.notify_warning("Another git command is still running.");
        }
        let form = self.git.form.take();
        self.close_git_form(window, cx);
        self.git.asked = None;
        let checked = move |repository: &Repository| Ok(repository.require_place(&place).and_then(|()| work(repository)));
        self.run_git(window, cx, label, checked, move |workbench, result, window, cx| match result {
            Ok(outcome) => workbench.report_git_outcome(label, outcome, cx),
            Err(error) => {
                workbench.notify_error(format!("{label}: {}", error.message));
                if workbench.git.form.is_none() {
                    workbench.git.form = form;
                    if let Some(typed) = typed {
                        workbench.focus_git_message(typed, window, cx);
                    }
                }
            }
        });
    }

    fn plan_git_rebase(&mut self, id: Oid, window: &mut Window, cx: &mut Context<Self>) {
        self.run_git(window, cx, "Rebase", move |repository| repository.rewritable(id), |workbench, commits, window, cx| {
            workbench.git.form = Some(Form::Rebase(Plan { steps: commits.into_iter().map(|commit| (commit, StepAction::Pick)).collect(), row: 0, rewording: None, place: workbench.git.place().1 }));
            window.focus(&workbench.git.list_focus.clone(), cx);
            cx.notify();
        });
    }

    fn set_rebase_step(&mut self, action: StepAction, cx: &mut Context<Self>) {
        if let Some(Form::Rebase(plan)) = &mut self.git.form {
            plan.steps[plan.row].1 = action;
            cx.notify();
        }
    }

    fn move_rebase_step(&mut self, down: bool, cx: &mut Context<Self>) {
        if let Some(Form::Rebase(plan)) = &mut self.git.form {
            let to = if down { plan.row + 1 } else { plan.row.wrapping_sub(1) };
            if to < plan.steps.len() {
                plan.steps.swap(plan.row, to);
                plan.row = to;
                cx.notify();
            }
        }
    }

    fn reword_rebase_step(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Form::Rebase(plan)) = &self.git.form else { return };
        let (row, (commit, action)) = (plan.row, &plan.steps[plan.row]);
        if let StepAction::Reword(message) = action {
            let message = message.clone();
            return self.start_rewording(row, message, window, cx);
        }
        let id = commit.id;
        self.run_git(window, cx, "Reword", move |repository| git_log::details(repository, id), move |workbench, details, window, cx| workbench.start_rewording(row, details.message, window, cx));
    }

    fn start_rewording(&mut self, row: usize, message: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(Form::Rebase(plan)) = &mut self.git.form {
            plan.rewording = Some(row);
            self.focus_git_message(message, window, cx);
        }
    }

    fn start_git_rebase(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Form::Rebase(plan)) = &self.git.form else { return };
        let place = plan.place.clone();
        let steps: Vec<Step> = plan.steps.iter().map(|(commit, action)| Step { id: commit.id, action: action.clone() }).collect();
        let dropped: Vec<Commit> = plan.steps.iter().filter(|(_, action)| *action == StepAction::Drop).map(|(commit, _)| commit.clone()).collect();
        let all: Vec<Commit> = plan.steps.iter().map(|(commit, _)| commit.clone()).collect();
        let (message, detail) = match dropped.is_empty() {
            true => (format!("Rewrite {}?", counted(all.len())), named(&all)),
            false => (format!("Rewrite {} and drop {}?", counted(all.len()), counted(dropped.len())), format!("Dropped, with their changes:\n{}", named(&dropped))),
        };
        self.confirm_git(&message, &detail, &["Start Rebasing"], window, cx, move |workbench, _, window, cx| {
            workbench.run_git_form("Rebase", place, None, window, cx, move |repository| repository.rebase_steps(&steps));
        });
    }

    /// The form in the log's place.
    pub(super) fn git_form(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let frame = self.action_bar(FORM_BAR, false, div(), cx).debug_selector(|| "git-form".into()).flex_1().min_w_0().h_full().p(px(12.)).flex().flex_col().gap(px(8.)).on_key_down(cx.listener(|workbench, event: &KeyDownEvent, window, cx| {
            let key = event.keystroke.key.as_str();
            if key == "escape" {
                cx.stop_propagation();
                if let Some(Form::Rebase(plan)) = &mut workbench.git.form && plan.rewording.take().is_some() {
                    window.focus(&workbench.git.list_focus.clone(), cx);
                    return cx.notify();
                }
                workbench.close_git_form(window, cx);
            } else if key == "enter" && event.keystroke.modifiers.secondary(cx) {
                cx.stop_propagation();
                workbench.accept_git_message(window, cx);
            }
        }));
        match &self.git.form {
            Some(Form::Message { title, commits, .. }) => {
                let muted = self.color("descriptionForeground");
                let listed = div().flex_none().text_color(muted).child(named(commits));
                frame.child(div().flex_none().font_weight(gpui::FontWeight::SEMIBOLD).child(title.clone())).child(listed).child(self.git_message_editor(window, cx)).child(self.git_form_buttons("Save", |workbench, window, cx| workbench.accept_git_message(window, cx), cx))
            }
            Some(Form::Rebase(Plan { rewording: Some(row), steps, .. })) => {
                let title = format!("Message of {}", steps[*row].0.id.short());
                frame.child(div().flex_none().font_weight(gpui::FontWeight::SEMIBOLD).child(title)).child(self.git_message_editor(window, cx)).child(self.git_form_buttons("Apply", |workbench, window, cx| workbench.accept_git_message(window, cx), cx))
            }
            Some(Form::Rebase(plan)) => frame.child(self.git_rebase_toolbar(plan, cx)).child(self.git_rebase_rows(plan, window, cx)).child(self.git_form_buttons("Start Rebasing", |workbench, window, cx| workbench.start_git_rebase(window, cx), cx)),
            None => frame,
        }
    }

    fn git_message_editor(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.git.message.focus.is_focused(window);
        let border = self.field_border(focused, None, self.color("input.border"));
        div().flex_1().min_h(px(60.)).p(px(6.)).border_1().rounded(px(4.)).bg(self.field_fill(focused)).border_color(border).text_color(self.foreground_or("input.foreground")).debug_selector(|| "git-message".into()).flex().child(self.input_text(InputId::Git(GitField::Message), InputLook { password: false, placeholder: Some("Commit message".into()), focused }, cx))
    }

    fn git_form_buttons(&self, accept: &'static str, run: fn(&mut Workbench, &mut Window, &mut Context<Workbench>), cx: &mut Context<Self>) -> Div {
        let button = |id: &'static str, label: &'static str, primary: bool| {
            let (background, foreground) = if primary { ("button.background", "button.foreground") } else { ("button.secondaryBackground", "button.secondaryForeground") };
            div().id(id).debug_selector(move || id.to_owned()).role(Role::Button).aria_label(label).h(px(28.)).px(px(14.)).flex().items_center().rounded(px(self.button_radius(4.))).cursor_pointer().bg(self.color(background)).text_color(self.foreground_or(foreground)).child(label)
        };
        let accept = button("git-form-accept", accept, true).on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| run(workbench, window, cx)));
        let cancel = button("git-form-cancel", "Cancel", false).on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| workbench.close_git_form(window, cx)));
        div().flex_none().flex().justify_end().gap(px(8.)).child(self.action_bar_item(FORM_BAR, "accept", accept, cx)).child(self.action_bar_item(FORM_BAR, "cancel", cancel, cx))
    }

    fn git_rebase_toolbar(&self, plan: &Plan, cx: &mut Context<Self>) -> Div {
        let (first, last) = (plan.row == 0, plan.row + 1 == plan.steps.len());
        let step = |id: &'static str, label: &'static str, action: StepAction, cx: &mut Context<Self>| self.git_link(FORM_BAR, id, label, cx, move |workbench, _, cx| workbench.set_rebase_step(action.clone(), cx));
        div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(12.))
            .child(div().font_weight(gpui::FontWeight::SEMIBOLD).child(format!("Rebase {}", counted(plan.steps.len()))))
            .child(step("git-step-pick", "Pick", StepAction::Pick, cx))
            .child(self.git_link(FORM_BAR, "git-step-reword", "Reword...", cx, |workbench, window, cx| workbench.reword_rebase_step(window, cx)))
            .child(step("git-step-squash", "Squash", StepAction::Squash, cx))
            .child(step("git-step-fixup", "Fixup", StepAction::Fixup, cx))
            .child(step("git-step-edit", "Stop to Edit", StepAction::Edit, cx))
            .child(step("git-step-drop", "Drop", StepAction::Drop, cx))
            .child(div().flex_1())
            .child(self.git_button(FORM_BAR, "git-step-up", "arrow-up", "Move Up", (!first, false), cx, |workbench, _, cx| workbench.move_rebase_step(false, cx)))
            .child(self.git_button(FORM_BAR, "git-step-down", "arrow-down", "Move Down", (!last, false), cx, |workbench, _, cx| workbench.move_rebase_step(true, cx)))
    }

    fn git_rebase_rows(&self, plan: &Plan, window: &Window, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let focused = self.git.list_focus.is_focused(window);
        let muted = self.color("descriptionForeground");
        let count = plan.steps.len();
        let list = gpui::uniform_list("git-rebase-rows", count, cx.processor(move |workbench, range: std::ops::Range<usize>, _, cx| {
            let Some(Form::Rebase(plan)) = &workbench.git.form else { return Vec::new() };
            range
                .filter_map(|row| Some((row, plan.steps.get(row)?)))
                .map(|(row, (commit, action))| {
                    let label = action_label(action);
                    let dropped = *action == StepAction::Drop;
                    workbench
                        .git_tree_row("git-step", row, 0, plan.row == row, focused)
                        .role(Role::ListItem)
                        .aria_label(format!("{label}, {}", commit.subject))
                        .h(px(TREE_ROW))
                        .child(div().w(px(64.)).flex_none().text_color(workbench.color(if dropped { "errorForeground" } else { "textLink.foreground" })).child(label))
                        .child(div().w(px(76.)).flex_none().text_color(muted).child(commit.id.short()))
                        .child(div().min_w_0().truncate().when(dropped, |subject| subject.line_through().text_color(muted)).child(commit.subject.to_string()))
                        .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                            window.focus(&workbench.git.list_focus.clone(), cx);
                            if let Some(Form::Rebase(plan)) = &mut workbench.git.form {
                                plan.row = row;
                            }
                            cx.notify();
                        }))
                        .into_any_element()
                })
                .collect::<Vec<_>>()
        }))
        .size_full();
        div().id("git-rebase").debug_selector(|| "git-rebase".into()).role(Role::List).aria_label("Commits to Rebase, Oldest First").track_focus(&self.git.list_focus).flex_1().min_h(px(60.)).border_1().rounded(px(4.)).border_color(self.git_line()).child(list)
    }

    /// The rebase plan has the keyboard while it shows.
    pub(super) fn rebase_list_command(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
        let Some(Form::Rebase(plan)) = &mut self.git.form else { return false };
        if let Some(target) = super::git_log_view::list_target(id, Some(plan.row), plan.steps.len(), 10) {
            plan.row = target;
            cx.notify();
        }
        true
    }

    // Worktrees.

    /// Asks for the branch, then for the folder the new worktree's folder goes into.
    pub(super) fn add_git_worktree(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(root) = self.git.shown_root() else { return };
        self.ask_git("Branch of the new worktree, an existing or a new one", "", window, cx, move |workbench, branch, _, cx| {
            let name = format!("{}-{}", root.file_name().unwrap_or_default().to_string_lossy(), branch.replace(['/', '\\'], "-"));
            let dialog = crate::file_dialog::FileDialog { title: Some(format!("Select the Folder to Make {name} in")), button_label: Some("Create Worktree".into()), folders: true, default_path: root.parent().map(Path::to_path_buf), ..Default::default() };
            let picked = workbench.show_open_dialog(dialog, cx);
            cx.spawn(async move |workbench, cx| {
                let Some(parent) = picked.await.ok().and_then(|picked| picked.into_iter().next()) else { return };
                let _ = workbench.update(cx, |workbench, cx| match workbench.git.shown_root() == Some(root) {
                    true => workbench.create_git_worktree(parent.join(name), branch, cx),
                    false => workbench.notify_warning("The Git window shows another repository now, so nothing was done."),
                });
            })
            .detach();
        });
    }

    pub(super) fn create_git_worktree(&mut self, path: PathBuf, branch: String, cx: &mut Context<Self>) {
        let (Some(repository), true, None) = (self.git.repository.clone(), self.workspace_trust.is_trusted(), self.git.busy) else { return };
        self.git.busy = Some("New Worktree");
        let answer = cx.background_executor().spawn(async move { repository.add_worktree(&path, &branch) });
        cx.spawn(async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.git.busy = None;
                if let Err(error) = answer {
                    workbench.notify_error(format!("New Worktree: {}", error.message));
                }
                workbench.load_worktrees(cx);
                workbench.refresh_git_window(Reload::IfChanged, cx);
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn remove_git_worktree(&mut self, tree: Worktree, window: &mut Window, cx: &mut Context<Self>) {
        let path = tree.path.clone();
        self.run_git(window, cx, "Remove Worktree", move |repository| repository.worktree_losses(&path), move |workbench, losses, window, cx| {
            let branch = if tree.branch.is_some() { " Its branch stays." } else { "" };
            let mut detail = format!("The folder {} is deleted.{branch} Git refuses when tracked files have changes.", tree.path.display());
            if !losses.files.is_empty() {
                detail.push_str(&format!("\n\nThese are not under version control and are deleted with it:\n{}", file_lines(&losses.files)));
            }
            if !losses.commits.is_empty() {
                detail.push_str(&format!("\n\nNo branch or tag has {} of its detached HEAD:\n{}", counted(losses.commits.len()), named(&losses.commits)));
            }
            let dialog = cancel_by_default("Remove the worktree?".to_owned(), detail, &["Remove"]);
            workbench.ask_git_dialog(dialog, window, cx, move |workbench, _, window, cx| {
                workbench.run_git(window, cx, "Remove Worktree", move |repository| repository.remove_worktree(&tree.path, &losses), |_, (), _, _| {});
            });
        });
    }

    pub(super) fn open_git_worktree(&mut self, path: &Path, window: &mut Window, cx: &mut Context<Self>) {
        let arguments = vec![crate::editor::uri_value("file", path), json!({ "forceNewWindow": true })];
        let outcome = self.execute_command("vscode.openFolder", arguments, window, cx);
        super::quick_access::show_failure("vscode.openFolder".to_owned(), outcome, window, cx);
    }

    pub(super) fn show_worktree_menu(&mut self, row: usize, position: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tree) = self.git.worktree(row).cloned() else { return };
        let idle = self.git.busy.is_none();
        let (path, copied, main) = (tree.path.clone(), tree.path.display().to_string(), tree.main);
        let items = vec![
            Some(MenuItem::new("Open in New Window", move |workbench, window, cx| workbench.open_git_worktree(&path, window, cx)).enabled(!tree.prunable && !tree.bare)),
            Some(MenuItem::new("Copy Path", move |_, _, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(copied.clone())))),
            None,
            Some(MenuItem::new("Remove...", move |workbench, window, cx| workbench.remove_git_worktree(tree.clone(), window, cx)).enabled(idle && !main)),
        ];
        self.show_git_menu(items, Bounds::new(position, Default::default()), window, cx);
    }
}
