//! Restored tabs of documents from extensions' file system providers (fileEditorHandler.ts, `FileEditorInput.resolve`).
//! Upstream's input resolves once its editor shows. Here the provider can still be connecting then, so the tab waits
//! while the provider answers `Unavailable` and says what for, and reads again when the provider reports a change.

use std::path::{Path, PathBuf};

use gpui::Context;

use super::Workbench;
use super::auto_save::OZMA_CODE_SCHEME;
use crate::editor::{OpenError, TextDocument, uri_value};

const RECONNECT_COMMAND: &str = "_isle.databases.openCode";

/// Whether an open error is a restored document's that still can get its text.
fn unresolved(error: &Option<OpenError>) -> bool {
    matches!(error, Some(OpenError::Waiting(_) | OpenError::Unavailable(_)))
}

impl Workbench {
    /// The empty model of a restored tab, until its text is there.
    pub(super) fn waiting_document(&mut self, scheme: &str, path: &Path) -> TextDocument {
        self.track_provider_backups(scheme);
        let document = TextDocument::from_text(scheme, path, "", "utf8".into(), None, &self.languages, &self.settings.lock().unwrap());
        let message = format!("Opening {}...", document.name());
        TextDocument { open_error: Some(OpenError::Waiting(message)), ..document }
    }

    /// Reads the restored documents that show now; the others wait for their turn. Those that failed wait for a retry.
    pub(super) fn resolve_waiting_editors(&mut self, cx: &mut Context<Self>) {
        let waiting = |editor: &&crate::editor::OpenEditor| matches!(editor.document().open_error, Some(OpenError::Waiting(_)));
        let shown: Vec<(String, PathBuf)> = self.editors.group_ids_mru().into_iter().filter_map(|group| self.editors.group_active_tab(group)).filter(waiting).map(|editor| (editor.document().scheme.clone(), editor.document().path.clone())).collect();
        for key in shown {
            // A provider that answered is asked again when it says so.
            if !self.text_files.asked_providers.contains_key(&key) {
                self.resolve_provider_document(key, cx);
            }
        }
    }

    /// The scheme's provider is there, perhaps after a restart of its host, and has seen none of the questions.
    pub(crate) fn provider_registered(&mut self, scheme: &str, cx: &mut Context<Self>) {
        self.text_files.asked_providers.retain(|(asked, _), pending| asked != scheme || *pending);
        self.resolve_waiting_editors(cx);
    }

    /// Reads a document without text again; false for one that has its text.
    pub(super) fn retry_provider_document(&mut self, scheme: &str, path: &Path, cx: &mut Context<Self>) -> bool {
        let unresolved = self.editors.model(scheme, path).is_some_and(|model| unresolved(&model.document().open_error));
        if unresolved {
            self.resolve_provider_document((scheme.to_owned(), path.to_owned()), cx);
        }
        unresolved
    }

    fn resolve_provider_document(&mut self, key: (String, PathBuf), cx: &mut Context<Self>) {
        // configuration.rs `extension_host_activated`: a read that activates the provider's extension itself holds the
        // workbench's answers this activation can wait on.
        let activation = self.host.activate_by_event(&format!("onFileSystem:{}", key.0));
        self.text_files.asked_providers.insert(key.clone(), true);
        // The newest read decides: an older one can answer with a state that is over.
        self.text_files.next_provider_reload = self.text_files.next_provider_reload.wrapping_add(1);
        let generation = self.text_files.next_provider_reload;
        self.text_files.provider_reload_generations.insert(key.clone(), generation);
        cx.spawn(async move |workbench, cx| {
            let _ = activation.await;
            let current = |workbench: &Workbench| workbench.text_files.provider_reload_generations.get(&key) == Some(&generation);
            let Ok(Some(read)) = workbench.update(cx, |workbench, cx| current(workbench).then(|| workbench.resolve_text_model(&uri_value(&key.0, &key.1), cx)).flatten()) else { return };
            let result = read.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if !current(workbench) {
                    return;
                }
                let Err(error) = result else { return };
                // A host that went away before it answered: the next one is asked again.
                if error["message"] == "Canceled" {
                    workbench.text_files.asked_providers.remove(&key);
                    return;
                }
                workbench.text_files.asked_providers.insert(key.clone(), false);
                let Some(model) = workbench.editors.model_mut(&key.0, &key.1).filter(|model| unresolved(&model.document().open_error)) else { return };
                let message = |key: &str| error[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned);
                let state = match error["name"].as_str() {
                    Some(files::UNAVAILABLE) => message("detail").map(OpenError::Waiting),
                    _ => message("detail").or_else(|| message("message")).map(OpenError::Unavailable),
                };
                if let Some(state) = state {
                    model.document_mut().open_error = Some(state);
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The placeholder's Try Again. The code of an Ozma server needs its connection first, which its extension opens.
    pub(super) fn retry_unavailable_document(&mut self, scheme: &str, path: &Path, window: &mut gpui::Window, cx: &mut Context<Self>) {
        if scheme != OZMA_CODE_SCHEME {
            self.retry_provider_document(scheme, path, cx);
            return;
        }
        drop(self.execute_command(RECONNECT_COMMAND, vec![uri_value(scheme, path)], window, cx));
    }
}
