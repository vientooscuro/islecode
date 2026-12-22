//! Files dragged onto the chat from the Explorer or the file manager. Over the messages an image becomes an attachment
//! and any other file or folder a chip that sends its path alone; over the message field each path is typed at the caret.
use super::super::explorer_actions::DraggedItems;
use super::*;
use gpui::{Div, ExternalPaths, Rgba, Stateful};

/// The formats `media::decode` takes.
fn is_image(path: &Path) -> bool {
    path.extension().is_some_and(|extension| ["png", "jpg", "jpeg"].iter().any(|image| extension.eq_ignore_ascii_case(image)))
}

/// `paths` as typed at the caret of `input`: apart from the words around it, a path with a space in double quotes.
fn draft_text(input: &InputBox, paths: &[String]) -> String {
    let caret = input.selection.1;
    let before = caret.checked_sub(1).and_then(|index| input.value.chars().nth(index));
    let after = input.value.chars().nth(caret);
    let quoted: Vec<String> = paths.iter().map(|path| if path.contains(char::is_whitespace) { format!("\"{path}\"") } else { path.clone() }).collect();
    let space = |beside: Option<char>| if beside.is_some_and(|beside| !beside.is_whitespace()) { " " } else { "" };
    format!("{}{}{}", space(before), quoted.join(" "), space(after))
}

impl Session {
    /// The path the agent finds the file by: a worktree task has its own copy of what lies in its project folder.
    fn dropped_path(&self, path: &Path) -> String {
        let path = self.root.as_ref().and_then(|root| path.strip_prefix(root).ok()).filter(|path| !path.as_os_str().is_empty()).unwrap_or(path);
        path.to_string_lossy().into_owned()
    }

    pub(super) fn attach_path(&mut self, path: &Path, kind: PathKind) {
        let label = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned();
        let count = self.attachments.len();
        // The path is no content of the folder, so the chat needs no trust in it.
        self.attach(label, self.dropped_path(path), Vec::new());
        if let Some(item) = self.attachments.get_mut(count) {
            item.path = Some(kind);
        }
    }
}

impl Workbench {
    /// The chat as a drop target, tinted while files are over it.
    pub(super) fn agent_drop_area(&self, panel: Div, cx: &mut Context<Self>) -> Div {
        let background = self.color("editorGroup.dropBackground");
        panel
            .debug_selector(|| "agents-panel".into())
            .drag_over::<ExternalPaths>(move |style, _, _, _| style.bg(background))
            .drag_over::<DraggedItems>(move |style, _, _, _| style.bg(background))
            .on_drop(cx.listener(|wb, paths: &ExternalPaths, window, cx| {
                cx.stop_propagation();
                wb.attach_dropped_paths(paths.paths(), window, cx);
            }))
            .on_drop(cx.listener(|wb, items: &DraggedItems, window, cx| {
                cx.stop_propagation();
                wb.attach_dropped_paths(&items.paths, window, cx);
            }))
    }

    /// The message field as a drop target of its own.
    pub(super) fn agent_field_drop(&self, field: Stateful<Div>, highlight: Rgba, cx: &mut Context<Self>) -> Stateful<Div> {
        field
            .drag_over::<ExternalPaths>(move |style, _, _, _| style.border_color(highlight))
            .drag_over::<DraggedItems>(move |style, _, _, _| style.border_color(highlight))
            .on_drop(cx.listener(|wb, paths: &ExternalPaths, window, cx| {
                cx.stop_propagation();
                wb.type_dropped_paths(paths.paths(), window, cx);
            }))
            .on_drop(cx.listener(|wb, items: &DraggedItems, window, cx| {
                cx.stop_propagation();
                wb.type_dropped_paths(&items.paths, window, cx);
            }))
    }

    pub(super) fn attach_dropped_paths(&mut self, paths: &[PathBuf], window: &mut Window, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let session = self.agent_chat.active_mut();
        if !trusted {
            session.notice = Some("Trust the workspace before attaching files.".into());
            return cx.notify();
        }
        let (images, files): (Vec<PathBuf>, Vec<PathBuf>) = paths.iter().cloned().partition(|path| is_image(path));
        for path in files {
            let kind = if path.is_dir() { PathKind::Folder } else { PathKind::File };
            session.attach_path(&path, kind);
            if session.notice.is_some() {
                break;
            }
        }
        if !images.is_empty() {
            self.attach_dropped_images(images, cx);
        }
        self.focus_agent_chat(window, cx);
        cx.notify();
    }

    fn type_dropped_paths(&mut self, paths: &[PathBuf], window: &mut Window, cx: &mut Context<Self>) {
        // Text being composed by an input method owns the caret.
        if self.agent_chat.input_view.marked.is_some() {
            return;
        }
        let session = self.agent_chat.active_mut();
        let paths: Vec<String> = paths.iter().map(|path| session.dropped_path(path)).collect();
        let text = draft_text(&session.input, &paths);
        if session.input.value.len() + text.len() > LIMIT {
            session.notice = Some("The message exceeds 64 KiB.".into());
            return cx.notify();
        }
        // The drop adds to the draft: it does not replace what is selected.
        let caret = session.input.selection.1;
        session.input.select(caret, caret);
        self.agent_chat.edit_input(|input| input.insert_separate(None, &text));
        self.focus_agent_chat(window, cx);
        cx.notify();
    }
}
