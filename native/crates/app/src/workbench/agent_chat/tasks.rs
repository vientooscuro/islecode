//! Task folders are locked, detached worktrees. Only the user's explicit
//! Build/Test action can run a command. Agent responses never enter that path.
use super::*;
use crate::git_command;
use crate::tasks::configuration::Task;
use std::{
    process::Command,
    time::{Duration, Instant},
};

pub(super) struct Report {
    pub label: String,
    pub text: SharedString,
}

/// A task of the project as one command line.
pub(super) struct Check {
    pub label: String,
    pub line: String,
    pub default: bool,
}

/// One line of the user's shell in `folder`.
pub(super) fn check_process(folder: &Path, command: &str) -> Command {
    #[cfg(unix)]
    let mut process = Command::new("/bin/sh");
    #[cfg(unix)]
    process.arg("-c").arg(command);
    #[cfg(windows)]
    let mut process = Command::new("cmd.exe");
    #[cfg(windows)]
    process.args(["/d", "/s", "/c", command]);
    process.current_dir(folder);
    git_command::prepare(&mut process);
    #[cfg(unix)]
    {
        // GUI launches often do not inherit the login shell's path.
        let mut dirs: Vec<_> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .filter(|p| p.is_absolute())
            .collect();
        if let Some(home) = crate::home_dir().filter(|p| p.is_absolute()) {
            dirs.extend([home.join(".cargo/bin"), home.join(".local/bin")]);
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
        if let Ok(path) = std::env::join_paths(dirs) {
            process.env("PATH", path);
        }
    }
    process
}

/// What a task runs, where an agent's build or test action can run the same.
fn check_of(task: Task, test: bool) -> Option<Check> {
    let group = task.group.filter(|group| group["_id"] == if test { "test" } else { "build" })?;
    if task.hide || task.is_background || !task.depends_on.is_empty() {
        return None;
    }
    let execution = task.execution?;
    if execution.get("process").is_some() || execution["options"].as_object().is_some_and(|options| !options.is_empty()) {
        return None;
    }
    let line = super::super::task_service::shell_command_line(&execution, &execution, Path::new("/bin/sh"), false);
    (available_command(&line) && !line.contains("${")).then(|| Check { label: task.label, line, default: group["isDefault"] == true })
}

fn run_check(tree: &Tree, command: &str, test: bool, abort: AbortHandle) -> Report {
    let name = if test { "Test" } else { "Build" };
    let start = Instant::now();
    let process = check_process(&tree.path, command);
    let result = git_command::run_to_end_cancellable(process, name, Vec::new(), Some(Duration::from_secs(600)), 2 * 1024 * 1024, Some(abort.clone()));
    let (status, output) = match result {
        Ok((out, err)) => ("Passed".to_owned(), format!("{}\n{err}", String::from_utf8_lossy(&out))),
        Err(e) if abort.is_aborted() => ("Stopped".to_owned(), e.message),
        Err(e) => (e.code.map_or_else(|| "Failed".to_owned(), |code| format!("Failed ({code})")), e.message),
    };
    let label = format!("{name} · {status}");
    let output = super::attachments::tail(output.trim(), 64 * 1024);
    let text = format!(
        "{label} · {:.1}s\n{}\n$ {command}\n\n{output}",
        start.elapsed().as_secs_f64(),
        tree.path.display()
    );
    Report { label, text: text.into() }
}

pub(super) fn available_command(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 2048
        && !text
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

impl Workbench {
    pub(super) fn new_agent_task(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_chat.storage_ready {
            self.agent_chat.active_mut().notice = Some("Reopen the project to restore task storage.".into());
            cx.notify();
            return;
        }
        let origin = self.agent_chat.active().generation.clone();
        let _ = self.with_task_trust(window, cx, move |wb, window, cx| {
            if !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                return Outcome::done();
            }
            let mut roots: Vec<_> = wb.workspace_folders().into_iter().filter(|root| wb.agent_root_trusted(root)).collect();
            match roots.len() {
                0 => {
                    wb.agent_chat.active_mut().notice = Some("Open a trusted local Git repository first.".into());
                    cx.notify();
                }
                // With one repository there is nothing to choose.
                1 => wb.create_agent_task(roots.remove(0), window, cx),
                _ => {
                    let row = |root: PathBuf| (root.file_name().unwrap_or_default().to_string_lossy().into_owned(), root.display().to_string(), root);
                    let pick = super::actions::Pick {
                        title: "New Task From the Last Commit".into(),
                        placeholder: "Select a repository",
                        loading: false,
                        decorate: |_: &PathBuf, item| item.icon = Some("repo".into()),
                        section: |_| None,
                        anchor: Some((super::actions::BAR, "agents-task")),
                        question: true,
                    };
                    let rows = roots.into_iter().map(row).collect();
                    wb.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, |wb, root, window, cx| wb.create_agent_task(root, window, cx));
                }
            }
            Outcome::done()
        });
    }

    pub(super) fn create_agent_task(&mut self, root: PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_root_trusted(&root) {
            return;
        }
        let current = self.agent_chat.active();
        let model = current.model.clone();
        if !self.agent_chat.add(current.provider) {
            cx.notify();
            return;
        }
        let session = self.agent_chat.active_mut();
        session.model = model;
        session.root = Some(root);
        self.selected_agent_changed(window, cx);
        self.load_agent_tree(true, window, cx, |wb, _, _, cx| {
            wb.agent_chat.active_mut().notice = Some("Worktree ready. Review agent changes before applying them to your project.".into());
            cx.notify();
        });
    }

    // Revalidate the repository and Git registration after reopening, and before
    // resolving any path used to run, review or remove a task.
    pub(super) fn load_agent_tree(
        &mut self,
        create: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
        run: impl FnOnce(&mut Self, Tree, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let session = self.agent_chat.active();
        if !session.available() {
            return;
        }
        let Some(root) = session.root.clone().filter(|path| self.agent_root_trusted(path)) else {
            self.agent_chat.active_mut().notice = Some("Open a worktree task in its trusted workspace first.".into());
            cx.notify();
            return;
        };
        let session = self.agent_chat.active_mut();
        let key = session.key.clone();
        let origin = session.generation.clone();
        session.loading = true;
        session.notice = None;
        let dir = root.clone();
        let task = cx.background_spawn(async move {
            let result = if create { Tree::create(&dir, &key) } else { Tree::recover(&dir, &key) };
            let retained = if result.is_err() {
                super::super::agent_tree::registered_path(&dir, &key)
            } else {
                None
            };
            (result, retained)
        });
        cx.spawn_in(window, async move |wb, cx| {
            let (result, retained) = task.await;
            let _ = wb.update_in(cx, |wb, window, cx| {
                let trusted = wb.agent_root_trusted(&root);
                let active = Arc::ptr_eq(&wb.agent_chat.active().generation, &origin) && Self::owns_window_focus(window, cx);
                let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                    return;
                };
                session.loading = false;
                match result {
                    Ok(tree) => {
                        session.tree = Some(tree.clone());
                        if active && trusted {
                            run(wb, tree, window, cx);
                        } else {
                            session.unread = true;
                            session.notice = Some("Task loaded. Select the action again in the trusted workspace.".into());
                        }
                    }
                    Err(error) => {
                        session.notice = Some(error.clone());
                        session.unread = !active;
                        if let Some(path) = retained {
                            session.detail = Some(Attachment {
                                label: "Task Recovery".into(),
                                text: format!(
                                    "{error}\n\nWorktree retained at {}.\nUse Manage Chat to forget this link without deleting files.",
                                    path.display()
                                )
                                .into(),
                                ..Default::default()
                            });
                        } else if create {
                            session.root = None;
                            wb.store_agent_sessions();
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn agent_tree_info(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_tree(false, window, cx, |wb, tree, _, _| {
            wb.agent_chat.active_mut().detail = Some(Attachment {
                label: "Worktree Details".into(),
                text: format!(
                    "{}\n\nBase commit\n{}\n\nOriginal repository\n{}",
                    tree.path.display(),
                    tree.base,
                    tree.root.display()
                )
                .into(),
                ..Default::default()
            });
        });
    }

    pub(super) fn review_agent_task(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_tree(false, window, cx, |wb, tree, window, cx| {
            let session = wb.agent_chat.active_mut();
            let origin = session.generation.clone();
            let root = session.root.clone().unwrap();
            let dir = root.clone();
            session.loading = true;
            let task = cx.background_spawn(async move { tree.changes(&dir) });
            cx.spawn_in(window, async move |wb, cx| {
                let result = task.await;
                let _ = wb.update_in(cx, |wb, window, cx| {
                    let active = Arc::ptr_eq(&wb.agent_chat.active().generation, &origin) && Self::owns_window_focus(window, cx);
                    let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                        return;
                    };
                    session.loading = false;
                    match result {
                        Ok(changes) if active && session.tree.is_some() => {
                            let hold = std::rc::Rc::new(());
                            session.review = std::rc::Rc::downgrade(&hold);
                            let guard = ReviewGuard {
                                tree: session.tree.clone().unwrap(),
                                hold,
                            };
                            wb.preview_agent_changes(root, changes, guard, window, cx);
                        }
                        Ok(_) => {
                            session.unread = true;
                            session.notice = Some("Choose Review to open this task's changes.".into());
                        }
                        Err(error) => session.notice = Some(error),
                    }
                    cx.notify();
                });
            })
            .detach();
        });
    }

    fn agent_tree_in_use(&self, path: &Path) -> bool {
        self.editors.all_editors().any(|e| e.document().path.starts_with(path))
            || self
                .terminal_view
                .instances
                .iter()
                .any(|t| t.launch.cwd.starts_with(path) || t.cwd.as_deref().is_some_and(|cwd| Path::new(cwd).starts_with(path)))
            || !self.task_remove_folders_vetoes(&[path.to_owned()]).is_empty()
            || self.workspace_folders().iter().any(|folder| folder.starts_with(path))
    }

    pub(super) fn agent_tree_open_elsewhere(&self, tree: &Tree, window: &Window, cx: &Context<Self>) -> bool {
        let using = |wb: &Self| wb.agent_tree_in_use(&tree.path) || wb.agent_chat.chats.iter().any(|s| s.root.is_some() && s.key == tree.key);
        if self.agent_tree_in_use(&tree.path) || self.inactive_projects().any(|p| using(p.read(cx))) {
            return true;
        }
        let current = window.window_handle().window_id();
        cx.windows()
            .into_iter()
            .filter(|h| h.window_id() != current)
            .filter_map(|h| h.downcast::<Workbench>())
            .any(|handle| {
                let Ok(other) = handle.read(cx) else {
                    return true;
                };
                using(other) || other.inactive_projects().any(|p| using(p.read(cx)))
            })
    }

    pub(super) fn forget_agent_task(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let s = self.agent_chat.active();
        if !s.available() || s.root.is_none() {
            return;
        }
        let key = s.key.clone();
        let prompt = format!("Forget Worktree Link · {}?", &key[..8]);
        self.agent_confirm(
            &prompt,
            "Forget Link Only",
            "Keep all files, Git registration and locks on disk.",
            window,
            cx,
            move |wb, _, _| {
                let session = wb.agent_chat.active_mut();
                if session.key != key || !session.available() {
                    return;
                }
                session.root = None;
                session.tree = None;
                session.remote = None;
                session.report = None;
                session.detail = None;
                session.notice = Some("Link removed. Worktree files and Git locks remain on disk.".into());
                wb.store_agent_sessions();
            },
        );
    }

    pub(super) fn remove_agent_task(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_tree(false, window, cx, |wb, tree, window, cx| {
            let path = tree.path.display().to_string();
            wb.agent_confirm("Remove This Clean Worktree?", "Remove Worktree", &path, window, cx, move |wb, window, cx| {
                let session = wb.agent_chat.active();
                if !session.available() || session.tree.as_ref() != Some(&tree) || !wb.agent_can_run(session) {
                    return;
                }
                if wb.agent_tree_open_elsewhere(&tree, window, cx) {
                    wb.agent_chat.active_mut().notice = Some("Close editors, tasks and terminals using the worktree first.".into());
                    return;
                }
                let session = wb.agent_chat.active_mut();
                let origin = session.generation.clone();
                let root = session.root.clone().unwrap();
                session.loading = true;
                let task = cx.background_spawn(async move { tree.remove(&root) });
                cx.spawn(async move |wb, cx| {
                    let result = task.await;
                    let _ = wb.update(cx, |wb, cx| {
                        let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                            return;
                        };
                        session.loading = false;
                        match result {
                            Ok(()) => {
                                session.root = None;
                                session.tree = None;
                                session.remote = None;
                                session.detail = None;
                                session.report = None;
                                session.notice = Some("Clean worktree removed. Chat remains open.".into());
                                wb.store_agent_sessions();
                            }
                            Err(error) => session.notice = Some(error),
                        }
                        cx.notify();
                    });
                })
                .detach();
            });
        });
    }

    /// The project's own tasks of the group that are one plain command line.
    pub(super) fn agent_check_commands(&mut self, root: &Path, test: bool) -> Vec<Check> {
        self.configured_tasks().into_iter().filter(|task| task.workspace_folder.as_deref() == Some(root)).filter_map(|task| check_of(task, test)).collect()
    }

    /// The folders with a task that runs their tests. It reads all tasks once.
    pub(super) fn agent_test_roots(&mut self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for task in self.configured_tasks() {
            if let Some(root) = task.workspace_folder.clone().filter(|root| !roots.contains(root))
                && check_of(task, true).is_some()
            {
                roots.push(root);
            }
        }
        roots
    }

    pub(super) fn choose_agent_check(&mut self, test: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_tree(false, window, cx, move |wb, tree, window, cx| {
            let title = if test { "Test Command" } else { "Build Command" };
            let mut rows = vec![("Enter Command...".into(), "Run in this worktree".into(), None)];
            if let Some(root) = wb.agent_chat.active().root.clone() {
                rows.extend(wb.agent_check_commands(&root, test).into_iter().map(|check| (check.label, check.line.clone(), Some(check.line))));
            }
            let ask = move |wb: &mut Self, line: Option<String>, window: &mut Window, cx: &mut Context<Self>| {
                wb.agent_ask(title, line.as_deref().unwrap_or(""), window, cx, move |wb, command, window, cx| {
                    wb.confirm_agent_check(tree, command, test, window, cx);
                });
            };
            if rows.len() == 1 {
                ask(wb, None, window, cx);
            } else {
                let pick = super::actions::Pick {
                    title: title.into(),
                    placeholder: "Select a command",
                    loading: false,
                    decorate: |line: &Option<String>, item| item.icon = Some(if line.is_some() { "play" } else { "edit" }.into()),
                    section: |_| None,
                    anchor: Some((super::actions::BAR, "agents-manage")),
                    question: true,
                };
                wb.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, ask);
            }
        });
    }

    fn confirm_agent_check(&mut self, tree: Tree, command: String, test: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !available_command(&command) {
            self.agent_chat.active_mut().notice = Some("Use one command line without control characters (up to 2048 bytes).".into());
            return;
        }
        let origin = self.agent_chat.active().generation.clone();
        let detail = format!(
            "{}\n\n{command}\n\nThis runs local code with your user permissions. A worktree isolates Git changes only.",
            tree.path.display()
        );
        let prompt = crate::dialog::show_message_box_custom(
            window,
            crate::dialog::InTests::Refuse,
            gpui::PromptLevel::Warning,
            if test { "Run Tests in Worktree?" } else { "Run Build in Worktree?" },
            Some(&detail),
            &["Run", "Cancel"],
            cx,
        );
        cx.spawn(async move |wb, cx| {
            if !matches!(prompt.await, Ok((0, _))) {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                if Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    wb.start_agent_check(tree, command, test, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn start_agent_check(&mut self, tree: Tree, command: String, test: bool, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        if !session.available() || session.tree.as_ref() != Some(&tree) || !self.agent_can_run(session) || !available_command(&command) {
            return;
        }
        if self.agent_chat.running() >= MAX_RUNNING {
            self.agent_chat.active_mut().notice = Some("Wait for an active job or stop one first.".into());
            cx.notify();
            return;
        }
        let (abort, _) = AbortHandle::new_pair();
        let mut job = Job::new(self.agent_chat.active().provider, if test { "Testing" } else { "Building" });
        job.check_abort = Some(abort.clone());
        let token = job.cancel.clone();
        let key = session.key.clone();
        let root = session.root.clone().unwrap();
        let (tx, rx) = futures::channel::oneshot::channel();
        let launched = std::thread::Builder::new().name("agent-check".into()).spawn(move || {
            let result = tree.verify(&root).map(|_| run_check(&tree, &command, test, abort));
            let _ = tx.send(result);
        });
        let session = self.agent_chat.active_mut();
        if let Err(error) = launched {
            session.notice = Some(error.to_string());
            cx.notify();
            return;
        }
        session.job = Some(job);
        session.report = None;
        session.notice = None;
        session.detail = None;
        cx.spawn(async move |wb, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Check worker stopped.".to_owned()));
            let _ = wb.update(cx, |wb, cx| {
                let active = wb.agent_chat.active().key == key && wb.panel_view_visible(PANEL);
                let Some(session) = wb
                    .agent_chat
                    .find_mut(&key)
                    .filter(|s| s.job.as_ref().is_some_and(|j| Arc::ptr_eq(&j.cancel, &token)))
                else {
                    return;
                };
                session.unread = !active;
                session.job = None;
                match result {
                    Ok(report) => session.report = Some(report),
                    Err(error) => session.notice = Some(error),
                }
                wb.store_agent_sessions();
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn show_agent_report(&mut self) {
        let session = self.agent_chat.active_mut();
        if let Some(report) = &session.report {
            session.detail = Some(Attachment {
                label: report.label.clone(),
                text: report.text.clone(),
                ..Default::default()
            });
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::git_log::tests::TestRepository;

    #[test]
    fn checks_run_in_the_detached_folder_and_never_reuse_output_on_failure() {
        let repo = TestRepository::new("agent-check");
        repo.commit("result.txt", "base", "base");
        let tree = Tree::create(&repo.root, &new_key()).unwrap();
        let run = |line: &str, test| run_check(&tree, line, test, AbortHandle::new_pair().0);
        let success = run("printf local > result.txt && cat result.txt", false);
        assert!(success.label.contains("Passed") && success.text.ends_with("local"));
        assert_eq!(repo.read("result.txt"), "base");
        let failure = run("printf failed >&2; exit 7", true);
        assert!(failure.label.contains("Failed (7)") && failure.text.ends_with("failed"));
        let abort = AbortHandle::new_pair().0;
        abort.abort();
        let stopped = run_check(&tree, "printf later > result.txt", true, abort);
        assert!(stopped.label.contains("Stopped"));
        assert_eq!(std::fs::read_to_string(tree.path.join("result.txt")).unwrap(), "local");
        assert!(tree.remove(&repo.root).is_err());
    }
}
