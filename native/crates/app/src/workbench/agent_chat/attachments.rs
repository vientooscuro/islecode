//! Explicit snapshots, captured at the time of the pick. Sending a draft never
//! consults the active editor, disk, diagnostics or terminal a second time.
use super::super::{
    agent_handover_sources::{command_name, output_tail},
    agent_tree::{attachment_path_allowed, git_diff, private_path},
    host_requests::uri_parts,
};
use super::actions::Pick;
use super::*;
use crate::markers::{ERROR, ReadOptions, WARNING};

pub(super) const MAX_CONTEXT: usize = 48 * 1024;
const MAX_LOG: usize = 24 * 1024;
const UNSUITABLE: &str = "Choose a non-private text file in a trusted workspace folder.";

enum Source {
    Selection,
    Active,
    Open(PathBuf),
    Problems,
    Terminal(bool),
    Output,
    Diff(PathBuf, bool),
    Report,
    #[cfg(unix)]
    File,
    Data(super::source::Choice),
}

impl Source {
    fn decorate(&self, item: &mut crate::quick_input::Item) {
        let icon = match self {
            Self::Open(path) => {
                item.file_icon = Some(path.clone());
                return;
            }
            Self::Selection => "list-selection",
            Self::Active => "file-code",
            Self::Problems => "warning",
            Self::Terminal(_) => "terminal",
            Self::Output => "output",
            Self::Diff(_, false) => "diff",
            Self::Diff(_, true) => "diff-added",
            Self::Report => "checklist",
            #[cfg(unix)]
            Self::File => "folder-opened",
            Self::Data(_) => "database",
        };
        item.icon = Some(icon.into());
    }
}

pub(super) fn tail(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let from = text.ceil_char_boundary(text.len() - limit);
    format!("[Earlier output omitted]\n{}", &text[from..])
}

impl Session {
    pub(super) fn attach(&mut self, label: String, text: String, roots: Vec<PathBuf>) {
        let error = if text.trim().is_empty() {
            Some("There is no text to attach.")
        } else if text.contains('\0') {
            Some("Binary attachments are unsupported.")
        } else if self.attachments.iter().filter(|item| item.image.is_none()).count() >= 8
            || text.len() > MAX_CONTEXT
            || self.input.value.len() + self.attachments.iter().map(|a| a.label.len() + a.text.len() + 3).sum::<usize>() + label.len() + text.len() + 3 > LIMIT
        {
            Some("Choose a smaller excerpt. Limit 8 items, 48 KiB per item and 64 KiB total.")
        } else {
            None
        };
        self.notice = error.map(str::to_owned);
        if error.is_none() {
            self.attachments.push(ContextItem {
                image: None,
                path: None,
                label,
                text: text.into(),
                roots,
            });
        }
    }

    /// `text` stands for the picture in the message. A picture takes no place of an excerpt.
    pub(super) fn attach_picture(&mut self, label: String, text: String, picture: super::media::Picture, roots: Vec<PathBuf>) {
        self.attachments.push(ContextItem { image: Some(picture), path: None, label, text: text.into(), roots });
    }
}

impl Workbench {
    pub(in crate::workbench) fn agent_file_root(&self, path: &Path) -> Option<PathBuf> {
        let root = self.workspace()?.folder_of(path)?.local_path()?;
        (self.agent_root_trusted(root) && !private_path(path.strip_prefix(root).ok()?)).then(|| root.to_owned())
    }

    pub(super) fn attach_agent_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let result = (|| {
            let editor = self.editors.active().ok_or("Select text in the editor first.")?;
            let selection = editor.selection();
            let (start, end) = (selection.start(), selection.end());
            let document = editor.document();
            if document.scheme != "file" {
                return Err(UNSUITABLE);
            }
            if start == end {
                return Err("Select text in the editor first.");
            }
            let lines = &document.lines;
            if end.line - start.line > LIMIT
                || lines
                    .get(start.line + 1..end.line)
                    .unwrap_or_default()
                    .iter()
                    .try_fold(LIMIT, |n, line| n.checked_sub(line.len() + 1))
                    .is_none()
                || (if start.line == end.line { end.column - start.column } else { end.column }) > LIMIT
                || (start.line != end.line && lines[start.line].chars().skip(start.column).take(LIMIT + 1).count() > LIMIT)
            {
                return Err("Select fewer lines (64 KiB limit).");
            }
            let file = document.path.file_name().unwrap_or_default().to_string_lossy();
            let text = crate::editor::text_between(lines, start, end);
            let addition = format!("\n{file}:{}-{}\n```\n{text}\n```\n", start.line + 1, end.line + 1);
            if addition.len() + self.agent_chat.input().value.len() > LIMIT {
                return Err("Message and selection exceed 64 KiB.");
            }
            Ok((self.agent_file_root(&document.path).ok_or(UNSUITABLE)?, document.path.clone(), addition))
        })();
        match result {
            Ok((root, path, text)) if self.agent_chat.input_view.marked.is_none() => {
                self.collect_agent_attachment(
                    vec![root.clone()],
                    None,
                    move || {
                        if !attachment_path_allowed(&root, &path) {
                            return Err(UNSUITABLE.into());
                        }
                        Ok(text)
                    },
                    cx,
                );
                self.focus_agent_chat(window, cx);
            }
            Ok(_) => return,
            Err(error) => self.agent_chat.active_mut().notice = Some(error.into()),
        }
        cx.notify();
    }

    pub(super) fn attach_terminal(&mut self, selection: bool, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            self.agent_chat.active_mut().notice = Some("Trust the workspace before attaching terminal text.".into());
            cx.notify();
            return;
        }
        let selected = self.selected_command_name();
        let result = self
            .terminal_view
            .active_instance_mut()
            .filter(|instance| !instance.launch.extension_pty)
            .and_then(|instance| {
                if selection {
                    let label = selected.map_or_else(|| "Terminal Selection".into(), |command| format!("Terminal Selection: {command}"));
                    Some((label, output_tail(&instance.selection_text()?, MAX_CONTEXT - 64)))
                } else {
                    let last = instance.commands.last()?;
                    let label = format!("Terminal Output: {}", command_name(&last.command, last.exit_code));
                    Some((label, output_tail(&last.output, MAX_LOG)))
                }
            });
        let roots = self.workspace_folders();
        let session = self.agent_chat.active_mut();
        match result {
            Some((label, text)) => {
                session.attach(label, text, roots);
            }
            None => {
                session.notice = Some(
                    if selection {
                        "Select terminal text first."
                    } else {
                        "No completed shell command with output."
                    }
                    .into(),
                )
            }
        }
        cx.notify();
    }

    pub(super) fn attach_agent_problems(&mut self, cx: &mut Context<Self>) {
        let mut entries = Vec::new();
        let mut roots = Vec::new();
        let mut budget = MAX_LOG;
        for marker in self.diagnostics.service.read(ReadOptions {
            severities: Some(WARNING | ERROR),
            take: Some(100),
            ..Default::default()
        }) {
            let Some(("file", path)) = self.diagnostics.uris.get(&marker.resource).and_then(|uri| uri_parts(uri).ok()) else {
                continue;
            };
            let Some(root) = self.agent_file_root(&path) else {
                continue;
            };
            let Ok(relative) = path.strip_prefix(&root) else {
                continue;
            };
            let Some(remaining) = budget.checked_sub(marker.message.len() + relative.as_os_str().len() + 64) else {
                break;
            };
            budget = remaining;
            if !roots.contains(&root) {
                roots.push(root.clone());
            }
            let level = if marker.severity == ERROR { "error" } else { "warning" };
            let line = format!(
                "{}:{}:{} {level}: {}\n",
                relative.display(),
                marker.start_line,
                marker.start_column,
                marker.message
            );
            entries.push((root, path, line));
        }
        self.collect_agent_attachment(
            roots,
            Some("Problems".into()),
            move || {
                let mut text = String::new();
                let mut allowed = std::collections::HashMap::new();
                for (root, path, line) in entries {
                    if *allowed.entry(path.clone()).or_insert_with(|| attachment_path_allowed(&root, &path)) {
                        text.push_str(&line);
                    }
                }
                Ok(text)
            },
            cx,
        );
    }

    fn agent_editor_snapshot(&self, path: &Path) -> Result<(PathBuf, String, String), &'static str> {
        let root = self.agent_file_root(path).ok_or(UNSUITABLE)?;
        let editor = self.editors.model("file", path).ok_or("That file is no longer open.")?;
        let doc = editor.document();
        if doc.lines.iter().try_fold(MAX_CONTEXT + 1, |n, line| n.checked_sub(line.len() + 1)).is_none() {
            return Err("This file exceeds 48 KiB. Attach a selection instead.");
        }
        let label = format!("Editor · {}", path.strip_prefix(&root).map_err(|_| UNSUITABLE)?.display());
        Ok((root, label, doc.lines.join("\n")))
    }

    pub(super) fn attach_agent_file(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        match self.agent_editor_snapshot(&path) {
            Ok((root, label, text)) => self.collect_agent_attachment(
                vec![root.clone()],
                Some(label),
                move || {
                    if !attachment_path_allowed(&root, &path) {
                        return Err(UNSUITABLE.into());
                    }
                    Ok(text)
                },
                cx,
            ),
            Err(error) => self.agent_chat.active_mut().notice = Some(error.into()),
        }
    }

    fn attach_agent_disk(&mut self, root: PathBuf, label: String, read: impl FnOnce(&Path) -> Result<String, String> + Send + 'static, cx: &mut Context<Self>) {
        self.collect_agent_attachment(vec![root.clone()], Some(label), move || read(&root), cx);
    }

    /// Everything Git's diff can show, unstaged and staged.
    pub(super) fn attach_agent_changes(&mut self, root: PathBuf, cx: &mut Context<Self>) {
        let read = |folder: &Path| match (git_diff(folder, false), git_diff(folder, true)) {
            (Ok(changes), Ok(staged)) => Ok(format!("{changes}\nStaged:\n{staged}")),
            (Ok(text), Err(_)) | (Err(_), Ok(text)) => Ok(text),
            (Err(error), Err(_)) => Err(error),
        };
        self.attach_agent_disk(root, "Git Changes".into(), read, cx);
    }

    // None is inline editor text. Do not replace the user's latest selection
    // if the draft changed while the path was being checked.
    fn collect_agent_attachment(
        &mut self,
        roots: Vec<PathBuf>,
        label: Option<String>,
        read: impl FnOnce() -> Result<String, String> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        if self.agent_chat.active().loading || !self.workspace_trust.is_trusted() || roots.iter().any(|root| !self.agent_root_trusted(root)) {
            return;
        }
        let session = self.agent_chat.active_mut();
        session.loading = true;
        session.notice = None;
        let origin = session.generation.clone();
        let draft = label.is_none().then(|| (session.input.value.clone(), session.input.selection));
        let task = cx.background_spawn(async move { read() });
        cx.spawn(async move |wb, cx| {
            let result = task.await;
            let _ = wb.update(cx, |wb, cx| {
                let trusted = wb.workspace_trust.is_trusted() && roots.iter().all(|root| wb.agent_root_trusted(root));
                let marked = wb.agent_chat.input_view.marked.is_some() && Arc::ptr_eq(&origin, &wb.agent_chat.active().generation);
                let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                    return;
                };
                session.loading = false;
                match result {
                    Ok(text) if trusted => {
                        if let Some(label) = label {
                            session.attach(label, text, roots);
                        } else if !marked
                            && draft
                                .as_ref()
                                .is_some_and(|(value, selection)| *value == session.input.value && *selection == session.input.selection)
                        {
                            session.insert_selection(&text, roots);
                            session.notice = None;
                        } else {
                            session.attach("Editor Selection".into(), text, roots);
                        }
                    }
                    Ok(_) => session.notice = Some("Workspace trust changed. Context was discarded.".into()),
                    Err(error) => session.notice = Some(error),
                }
                if session.notice.is_some() {
                    session.forget_suggestion();
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    #[cfg(unix)]
    fn pick_agent_file(&mut self, cx: &mut Context<Self>) {
        let origin = self.agent_chat.active().generation.clone();
        let picked = self.show_open_dialog(
            crate::file_dialog::FileDialog {
                title: Some("Attach Workspace File".into()),
                files: true,
                default_path: self.workspace_folders().into_iter().next(),
                ..Default::default()
            },
            cx,
        );
        cx.spawn(async move |wb, cx| {
            let Some(path) = picked.await.ok().and_then(|v| v.into_iter().next()) else {
                return;
            };
            let _ = wb.update(cx, |wb, cx| {
                if !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    return;
                }
                if wb.editors.model("file", &path).is_some() {
                    wb.attach_agent_file(path, cx);
                } else if let Some(root) = wb.agent_file_root(&path) {
                    let relative = path.strip_prefix(&root).unwrap().to_owned();
                    wb.attach_agent_disk(
                        root,
                        format!("File · {}", relative.display()),
                        move |folder| {
                            agent_runtime::read_attachment(folder, &relative).ok_or_else(|| "Choose a UTF-8 file without links or hidden paths.".into())
                        },
                        cx,
                    );
                } else {
                    wb.agent_chat.active_mut().notice = Some(UNSUITABLE.into());
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn pick_agent_context(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agent_chat.active().loading {
            return;
        }
        if !self.workspace_trust.is_trusted() {
            self.agent_chat.active_mut().notice = Some("Trust the workspace before adding project context.".into());
            cx.notify();
            return;
        }
        let mut rows: Vec<(String, String, Source)> = vec![
            ("Editor Selection".into(), "Insert in draft".into(), Source::Selection),
            ("Active File".into(), "Includes unsaved changes".into(), Source::Active),
            #[cfg(unix)]
            ("Workspace File...".into(), "Browse files".into(), Source::File),
            ("Problems".into(), "Up to 100 errors and warnings".into(), Source::Problems),
            ("Terminal Selection".into(), "Selected text".into(), Source::Terminal(true)),
            ("Last Command Output".into(), "From shell integration".into(), Source::Terminal(false)),
            ("Output Channel".into(), "Last 200 lines".into(), Source::Output),
        ];
        for root in self.workspace_folders() {
            let name = root.file_name().unwrap_or_default().to_string_lossy().into_owned();
            rows.push(("Git Changes".into(), name.clone(), Source::Diff(root.clone(), false)));
            rows.push(("Git Staged Changes".into(), name, Source::Diff(root, true)));
        }
        if self.agent_chat.active().report.is_some() {
            rows.push(("Last Check Output".into(), "From this worktree".into(), Source::Report));
        }
        let mut paths = std::collections::HashSet::new();
        for editor in self.editors.all_editors() {
            let doc = editor.document();
            if doc.scheme == "file"
                && let Some(root) = self.agent_file_root(&doc.path)
                && paths.insert(doc.path.clone())
            {
                rows.push((
                    doc.path.strip_prefix(root).unwrap().display().to_string(),
                    "Open Editor".into(),
                    Source::Open(doc.path.clone()),
                ));
            }
        }
        let sources = self.agent_sources(cx);
        let wb = cx.weak_entity();
        let app = cx.to_async();
        let sources = async move {
            let sources = sources.await;
            let rows = wb.read_with(&app, |wb, _| wb.agent_data_rows(sources)).unwrap_or_default();
            rows.into_iter().map(|(name, detail, choice)| (name, detail, Source::Data(choice))).collect()
        };
        let pick = Pick {
            title: "Add Context".into(),
            placeholder: "Search context to add",
            loading: true,
            decorate: Source::decorate,
            section: |_| None,
            anchor: Some((super::actions::TOOLS, "agents-context")),
            question: false,
        };
        self.agent_pick_with(pick, rows, sources, window, cx, |wb, source, window, cx| {
            if !wb.workspace_trust.is_trusted() {
                return;
            }
            match source {
                Source::Selection => wb.attach_agent_selection(window, cx),
                Source::Active => {
                    if let Some(path) = wb.editors.active().filter(|e| e.document().scheme == "file").map(|e| e.document().path.clone()) {
                        wb.attach_agent_file(path, cx);
                    } else {
                        wb.agent_chat.active_mut().notice = Some(UNSUITABLE.into());
                    }
                }
                Source::Open(path) => wb.attach_agent_file(path, cx),
                #[cfg(unix)]
                Source::File => wb.pick_agent_file(cx),
                Source::Problems => wb.attach_agent_problems(cx),
                Source::Terminal(selection) => wb.attach_terminal(selection, cx),
                Source::Output => {
                    let mut text = String::new();
                    if let Some(editor) = wb.output_editor() {
                        let doc = editor.document();
                        let mut n = doc.lines.len();
                        let mut remaining = MAX_LOG;
                        for line in doc.lines.iter().rev().take(200) {
                            let Some(left) = remaining.checked_sub(line.len() + 1) else {
                                break;
                            };
                            n -= 1;
                            remaining = left;
                        }
                        text = doc.lines[n..].join("\n");
                    }
                    let roots = wb.workspace_folders();
                    let session = wb.agent_chat.active_mut();
                    session.attach("Output".into(), text, roots);
                }
                Source::Diff(root, staged) => {
                    let label = if staged { "Git Staged Changes" } else { "Git Changes" };
                    wb.attach_agent_disk(root, label.into(), move |folder| git_diff(folder, staged), cx);
                }
                Source::Data(choice) => wb.choose_agent_data(choice, window, cx),
                Source::Report => {
                    let session = wb.agent_chat.active_mut();
                    if let Some(report) = &session.report {
                        session.attach(report.label.clone(), tail(&report.text, MAX_LOG), session.root.iter().cloned().collect());
                    }
                }
            }
        });
    }
}
