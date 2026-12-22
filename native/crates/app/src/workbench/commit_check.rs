//! The check of a commit or a push before git makes it, for the app's own windows: Secret Guard, a built-in extension,
//! gets the tree or the commits that leave, and what it finds shows in a question. It answers with kinds and places,
//! never with a value. Only a built-in extension can register the command (port/patches/src-extHostCommands.patch).
//! Without an answer the commit or push goes on, and its notification says that nothing was checked.

use std::path::{Component, Path};
use std::sync::Arc;
use std::time::Duration;

use futures::channel::{mpsc, oneshot};
use futures::{FutureExt, StreamExt};
use gpui::{AsyncApp, ClickEvent, Context, Div, Role, Task, WeakEntity, div, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::dialog_view::{CustomDialog, DialogButton, DialogLink};
use crate::git_command::GitError;
use crate::git_commit::{Committed, Prepared, RepoPath, Repository, one_line};
use crate::git_log::Oid;
use crate::notifications::{Action, Notification, Progress, Run, Severity};

const COMMAND: &str = "_isle.secrets.check";
pub(super) const SETTING: &str = "rscode.commit.checkSecrets";
const COMMIT_LIMIT: Duration = Duration::from_secs(3);
const PUSH_LIMIT: Duration = Duration::from_secs(10);
const SHOWN_AFTER: Duration = Duration::from_millis(300);
/// More findings than anyone reads in a question.
const FINDINGS: usize = 200;
const MESSAGE_CHARS: usize = 200;

const LATE: &str = "Secrets were not checked: the check took too long.";
const FAILED: &str = "Secrets were not checked: Secret Guard did not answer.";
const PART: &str = "Secrets were not checked in all of it, because it is too large.";

/// Why there is no commit or push.
#[derive(Debug)]
pub(super) enum Stop {
    /// The person's own answer, which needs no message.
    Cancelled,
    Failed(GitError),
}

impl From<GitError> for Stop {
    fn from(error: GitError) -> Self {
        Stop::Failed(error)
    }
}

/// Where the progress of a check shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Surface {
    Commit,
    Push,
    /// The Git window, with a notification as it has no bar for it.
    Log,
}

/// A check that waits for its answer.
pub(super) struct Running {
    surface: Surface,
    cancel: Option<oneshot::Sender<()>>,
    shown: bool,
}

struct Finding {
    repository: Repository,
    /// The tree or commit that has the line.
    object: String,
    path: Option<RepoPath>,
    /// From 1.
    line: Option<usize>,
    message: String,
    blocks: bool,
}

#[derive(Default)]
struct Report {
    findings: Vec<Finding>,
    /// What the notification has to say about lines nobody looked at.
    unchecked: Option<&'static str>,
}

impl Report {
    fn unchecked(note: &'static str) -> Self {
        Report { findings: Vec::new(), unchecked: Some(note) }
    }
}

/// A path the extension names, only when it stays in the repository.
fn inside(path: &str) -> Option<RepoPath> {
    let plain = !path.is_empty() && !path.contains('\0') && Path::new(path).components().all(|part| matches!(part, Component::Normal(_)));
    plain.then(|| RepoPath::new(path))
}

/// The answer of the extension; `None` when it is not one, which counts as no check at all.
fn report(answer: &Value, repository: &Repository, tree: Option<&str>) -> Option<Report> {
    // The person turned Secret Guard off for this folder.
    if answer["off"] == true {
        return Some(Report::default());
    }
    let mut findings = Vec::new();
    for finding in answer["findings"].as_array()?.iter().take(FINDINGS) {
        let blocks = match finding["severity"].as_str()? {
            "block" => true,
            "warn" => false,
            _ => return None,
        };
        let path = match &finding["path"] {
            Value::Null => None,
            path => Some(inside(path.as_str()?)?),
        };
        let object = match tree {
            Some(tree) => tree.to_owned(),
            None => Oid::parse(finding["commit"].as_str()?)?.to_string(),
        };
        let message = one_line(finding["message"].as_str()?).chars().take(MESSAGE_CHARS).collect();
        let line = finding["line"].as_u64().and_then(|line| usize::try_from(line).ok()).filter(|line| *line > 0);
        findings.push(Finding { repository: repository.clone(), object, path, line, message, blocks });
    }
    Some(Report { findings, unchecked: (answer["incomplete"] == true).then_some(PART) })
}

fn commit_request(repository: &Repository, tree: &str, bases: &[String]) -> Value {
    json!({ "kind": "commit", "root": repository.git.root, "tree": tree, "range": { "bases": bases } })
}

/// Asks the extension within the time of `surface`'s action.
async fn ask(workbench: &WeakEntity<Workbench>, surface: Surface, request: Value, limit: Duration, cx: &mut AsyncApp) -> Result<Value, Result<&'static str, Stop>> {
    let (cancel, cancelled) = oneshot::channel();
    let gone = |_| Err(Stop::Cancelled);
    let activation = workbench
        .update(cx, |workbench, _| {
            workbench.commit_checks.push(Running { surface, cancel: Some(cancel), shown: false });
            workbench.host.activate_by_event(&format!("onCommand:{COMMAND}"))
        })
        .map_err(gone)?;
    let host = workbench.clone();
    let mut host_cx = cx.clone();
    let answer = async move {
        // The call says it when the activation failed.
        let _ = activation.await;
        let call = host.update(&mut host_cx, |workbench, _| workbench.host.call_cancellable("ExtHostCommands", "$executeContributedCommand", vec![json!(COMMAND), request])).ok()?;
        call.await.ok()?.ok()
    }
    .fuse();
    futures::pin_mut!(answer);
    let mut late = cx.background_executor().timer(limit).fuse();
    let mut slow = cx.background_executor().timer(SHOWN_AFTER).fuse();
    let mut cancelled = cancelled.fuse();
    let mut notification = None;
    let result = loop {
        futures::select_biased! {
            _ = cancelled => break Err(Err(Stop::Cancelled)),
            answer = answer => break answer.ok_or(Ok(FAILED)),
            _ = late => break Err(Ok(LATE)),
            _ = slow => {
                notification = workbench.update(cx, |workbench, cx| workbench.show_commit_check(surface, cx)).ok().flatten();
            }
        }
    };
    let main = workbench.update(cx, |workbench, cx| {
        workbench.commit_checks.retain(|running| running.surface != surface);
        cx.notify();
        workbench.auxiliary_windows.main_window
    });
    if let (Some(key), Ok(Some(main))) = (notification, main) {
        let _ = main.update(cx, |_, window, cx| workbench.update(cx, |workbench, cx| workbench.close_notification(key, window, cx)));
    }
    // Trust taken back meanwhile ends what it allowed.
    match workbench.read_with(cx, |workbench, _| workbench.workspace_trust.is_trusted()) {
        Ok(true) => result,
        _ => Err(Err(Stop::Cancelled)),
    }
}

async fn check(workbench: &WeakEntity<Workbench>, surface: Surface, repository: &Repository, tree: Option<&str>, request: Value, cx: &mut AsyncApp) -> Result<Report, Stop> {
    let limit = if tree.is_some() { COMMIT_LIMIT } else { PUSH_LIMIT };
    match ask(workbench, surface, request, limit, cx).await {
        Ok(answer) => Ok(report(&answer, repository, tree).unwrap_or_else(|| Report::unchecked(FAILED))),
        Err(Ok(note)) => Ok(Report::unchecked(note)),
        Err(Err(stop)) => Err(stop),
    }
}

/// The question about what was found: true for Commit Anyway and Push Anyway. Review and a finding open the line.
async fn confirm(workbench: &WeakEntity<Workbench>, push: bool, findings: Vec<Finding>, cx: &mut AsyncApp) -> bool {
    let what = if findings.iter().any(|finding| finding.blocks) { "Secrets found in" } else { "Possible secrets in" };
    let message = format!("{what} {}", if push { "the commits to push" } else { "this commit" });
    let detail = match push {
        true => "Everyone who can read the remote will see them, and Git keeps them in the history even after you delete them.",
        false => "Git keeps them in the history even after you delete them.",
    };
    let several = findings.windows(2).any(|pair| pair[0].repository.git.root != pair[1].repository.git.root);
    let links = findings.iter().map(|finding| {
        let place = finding.path.as_ref().map(|path| one_line(&path.label()).into_owned()).unwrap_or_default();
        let place = finding.line.map_or(place.clone(), |line| format!("{place}:{line}"));
        let name = finding.repository.git.root.file_name().filter(|_| several).map(|name| format!("{}: ", one_line(&name.to_string_lossy()))).unwrap_or_default();
        let commit = if push { format!(", {}", &finding.object[..8]) } else { String::new() };
        DialogLink { label: format!("{name}{place}"), note: format!("{}{commit}", finding.message) }
    });
    let links = links.collect();
    let button = |label: &str| DialogButton { label: label.to_owned(), detail: None };
    let dialog = CustomDialog {
        icon: "warning",
        message,
        detail: Some(detail.to_owned()),
        details: Vec::new(),
        inputs: Vec::new(),
        checkbox: None,
        checkbox_checked: false,
        buttons: vec![button("Review"), button(if push { "Push Anyway" } else { "Commit Anyway" }), button("Cancel")],
        cancel: Some(2),
    };
    let Ok(answer) = workbench.update(cx, |workbench, cx| (!workbench.skip_dialogs).then(|| workbench.show_link_dialog(dialog, links, cx))) else { return false };
    let Some(answer) = answer else { return false };
    let shown = match answer.await.map(|answer| answer.button) {
        Ok(0) => findings.into_iter().find(|finding| finding.path.is_some()),
        Ok(1) => return true,
        Ok(link @ 3..) => findings.into_iter().nth(link - 3),
        _ => None,
    };
    if let Some(finding) = shown {
        open(workbench, finding, cx).await;
    }
    false
}

async fn open(workbench: &WeakEntity<Workbench>, finding: Finding, cx: &mut AsyncApp) {
    let Finding { repository, object, path: Some(path), line, .. } = finding else { return };
    let file = path.on_disk(&repository.git.root);
    let (line, exists) = cx.background_executor().spawn(async move { (line.and_then(|line| repository.line_on_disk(&object, &path, line)), path.on_disk(&repository.git.root).is_file()) }).await;
    let _ = workbench.update(cx, |workbench, cx| {
        if line.is_none() {
            workbench.notify(Notification::new(Severity::Info, "The line is not in the file on disk any more, only in Git."));
        }
        if exists {
            workbench.in_main_window(cx, move |workbench, window, cx| {
                let options = line.map_or(json!({}), |line| json!({ "selection": { "startLineNumber": line, "startColumn": 1, "endLineNumber": line, "endColumn": 1 } }));
                drop(workbench.open_with_resolver(&exthost::scan::file_uri(&file), None, options, window, cx));
                cx.notify();
            });
        }
        cx.notify();
    });
}

impl Workbench {
    /// The notification of a commit or push. What was not checked comes first: a toast cuts its end off.
    pub(super) fn notify_sent(&mut self, message: String, note: Option<&str>) {
        self.notify(match note {
            Some(note) => Notification::new(Severity::Warning, format!("{note} {message}")),
            None => Notification::new(Severity::Info, message),
        });
    }

    fn checks_commits(&self) -> bool {
        self.setting(SETTING) == true
    }

    /// Makes the commit `prepare` gets ready after its tree was checked, and what to say about a check that did not run.
    /// A tree that a hook writes later is checked too, while git waits.
    pub(super) fn commit_checked_tree(
        &self,
        surface: Surface,
        repository: Repository,
        prepare: impl Fn(&Repository) -> Result<Prepared, GitError> + Send + Sync + 'static,
        cx: &mut Context<Self>,
    ) -> Task<Result<(Committed, Option<&'static str>), Stop>> {
        let checks = self.checks_commits();
        let prepare = Arc::new(prepare);
        cx.spawn(async move |workbench, cx| {
            let mut note = None;
            let mut accepted: Option<String> = None;
            let prepared = loop {
                let (prepare, source) = (prepare.clone(), repository.clone());
                let prepared = cx.background_executor().spawn(async move { prepare(&source) }).await?;
                if !checks || accepted.as_ref() == Some(&prepared.tree) {
                    break prepared;
                }
                let request = commit_request(&repository, &prepared.tree, &prepared.bases);
                let found = check(&workbench, surface, &repository, Some(&prepared.tree), request, cx).await?;
                note = found.unchecked;
                if found.findings.is_empty() {
                    break prepared;
                }
                // Git's locks go for as long as the question stands. The next round takes the same tree or asks again.
                accepted = Some(prepared.tree.clone());
                cx.background_executor().spawn(async move { drop(prepared) }).await;
                if !confirm(&workbench, false, found.findings, cx).await {
                    return Err(Stop::Cancelled);
                }
            };
            let bases = prepared.bases.clone();
            let (asks, mut asked) = mpsc::unbounded::<(String, std::sync::mpsc::Sender<bool>)>();
            let source = repository.clone();
            let made = cx.background_executor().spawn(async move {
                let approve = move |tree: &str| {
                    let (reply, answer) = std::sync::mpsc::channel();
                    asks.unbounded_send((tree.to_owned(), reply)).is_ok() && answer.recv().unwrap_or(false)
                };
                source.finish(prepared, checks.then_some(&approve as &(dyn Fn(&str) -> bool + Sync)))
            });
            let mut stopped = false;
            while let Some((tree, reply)) = asked.next().await {
                let found = check(&workbench, surface, &repository, Some(&tree), commit_request(&repository, &tree, &bases), cx).await;
                let go = match found {
                    Ok(found) => {
                        note = found.unchecked;
                        found.findings.is_empty() || confirm(&workbench, false, found.findings, cx).await
                    }
                    Err(_) => false,
                };
                stopped = !go;
                let _ = reply.send(go);
            }
            match made.await {
                Ok(made) => Ok((made, note)),
                Err(_) if stopped => Err(Stop::Cancelled),
                Err(error) => Err(error.into()),
            }
        })
    }

    /// Checks the commits that leave, of each repository, and asks once about all of them. `leaving` runs on the
    /// background and says with each list whether it is cut.
    pub(super) fn check_push(&self, surface: Surface, leaving: impl FnOnce() -> Result<Vec<(Repository, Vec<String>, bool)>, GitError> + Send + 'static, cx: &mut Context<Self>) -> Task<Result<Option<&'static str>, Stop>> {
        if !self.checks_commits() {
            return Task::ready(Ok(None));
        }
        cx.spawn(async move |workbench, cx| {
            let leaving = cx.background_executor().spawn(async move { leaving() }).await?;
            let (mut findings, mut note) = (Vec::new(), None);
            for (repository, commits, cut) in leaving.into_iter().filter(|(_, commits, _)| !commits.is_empty()) {
                let request = json!({ "kind": "push", "root": repository.git.root, "range": { "commits": commits } });
                let found = check(&workbench, surface, &repository, None, request, cx).await?;
                note = found.unchecked.or(note).or(cut.then_some(PART));
                findings.extend(found.findings);
            }
            if !findings.is_empty() && !confirm(&workbench, true, findings, cx).await {
                return Err(Stop::Cancelled);
            }
            Ok(note)
        })
    }

    /// The check is slow enough to say so. The Git window's notification is returned, to close with the check.
    fn show_commit_check(&mut self, surface: Surface, cx: &mut Context<Self>) -> Option<u64> {
        let running = self.commit_checks.iter_mut().find(|running| running.surface == surface)?;
        running.shown = true;
        cx.notify();
        if surface != Surface::Log {
            return None;
        }
        let mut notification = Notification::new(Severity::Info, "Checking for secrets...");
        notification.progress = Some(Progress { infinite: true, ..Progress::default() });
        notification.primary.push(Action { id: "rscode.commit.cancelCheck".into(), label: "Cancel".into(), run: Run::Reply(0) });
        let key = self.notify(notification)?;
        let (sender, picked) = oneshot::channel();
        self.notifications.replies.insert(key, sender);
        cx.spawn(async move |workbench, cx| {
            if picked.await == Ok(Ok(json!(0))) {
                let _ = workbench.update(cx, |workbench, _| workbench.cancel_commit_check(surface));
            }
        })
        .detach();
        Some(key)
    }

    fn cancel_commit_check(&mut self, surface: Surface) {
        if let Some(cancel) = self.commit_checks.iter_mut().find(|running| running.surface == surface).and_then(|running| running.cancel.take()) {
            let _ = cancel.send(());
        }
    }

    /// What the bar of the Commit window or the Push dialog shows during a check, in place of what git does.
    pub(super) fn commit_check_progress(&self, surface: Surface, cx: &mut Context<Self>) -> Option<Div> {
        self.commit_checks.iter().find(|running| running.surface == surface && running.shown)?;
        let cancel = div()
            .id("commit-check-cancel")
            .debug_selector(|| "commit-check-cancel".into())
            .role(Role::Button)
            .aria_label("Cancel the Check")
            .flex_none()
            .cursor_pointer()
            .text_color(self.color("textLink.foreground"))
            .hover(|link| link.underline())
            .child("Cancel")
            .on_click(cx.listener(move |workbench, _: &ClickEvent, _, _| workbench.cancel_commit_check(surface)));
        let narrow = surface == Surface::Commit && self.commit.docked;
        let text = if narrow { "Checking..." } else { "Checking for secrets..." };
        Some(div().flex().gap(px(8.)).min_w_0().child(div().min_w_0().truncate().child(text)).child(cancel))
    }
}
