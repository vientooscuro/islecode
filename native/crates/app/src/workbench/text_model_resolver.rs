//! textModelResolverService.ts `ResourceModelCollection.providers`: the text content providers extensions register
//! with `$registerTextContentProvider`, asked newest first for the text of a resource of their scheme. The model
//! lifetime of `ResourceModelCollection` is `EditorGroup::release_models`. The providers live on the session thread
//! (main_thread.rs), so `resolve_text_model` asks them for a model the workbench needs without blocking.

use std::rc::Rc;

use config::service::layout::LAYOUT_SETTINGS_SCHEME;
use exthost::main_thread::serialized_error;
use exthost::main_thread_files::resource;
use futures::channel::oneshot;
use gpui::{AppContext, Context, Task, Window};
use serde_json::Value;

use super::Workbench;
use super::host_requests::uri_parts;
use crate::commands::Outcome;
use crate::editor::{OpenEditor, OpenError, TextDocument, on_disk};
use crate::notebook::CELL_SCHEME;

/// Handles and schemes, newest first.
#[derive(Default)]
pub struct ContentProviders(Vec<(Value, String)>);

/// A file system provider returns encoded bytes, a text content provider returns a read-only string.
enum ModelContent {
    Bytes(Vec<u8>),
    Text(String),
}

impl ContentProviders {
    /// `registerTextModelContentProvider`: `unshift`, the newest provider of a scheme is asked first.
    pub fn register(&mut self, handle: Value, scheme: String) {
        self.0.insert(0, (handle, scheme));
    }

    pub fn unregister(&mut self, handle: &Value) {
        self.0.retain(|(registered, _)| registered != handle);
    }

    /// `hasTextModelContentProvider`.
    pub fn has(&self, scheme: &str) -> bool {
        self.0.iter().any(|(_, registered)| registered == scheme)
    }

    pub fn handles(&self, scheme: &str) -> Vec<Value> {
        self.0.iter().filter(|(_, registered)| registered == scheme).map(|(handle, _)| handle.clone()).collect()
    }
}

impl Workbench {
    fn read_command_model(&self, uri: &Value, scheme: &str, cx: &mut Context<Self>) -> Task<Result<ModelContent, Value>> {
        // Keep disk reads on the session thread without converting each byte to a JSON value.
        if on_disk(scheme) {
            let read = self.host.read_file(resource(uri));
            return cx.background_spawn(async move {
                read.await.map_err(|_| serialized_error("Canceled"))?.map(ModelContent::Bytes).map_err(|error| serialized_error(&error.to_string()))
            });
        }
        let provider = self.host.call("workbench", "resolveTextContent", vec![uri.clone()]);
        cx.background_spawn(async move {
            match provider.await.map_err(|_| serialized_error("Canceled"))?? {
                Value::String(text) => Ok(ModelContent::Text(text)),
                bytes => serde_json::from_value(bytes).map(ModelContent::Bytes).map_err(|_| serialized_error("Unable to resolve text model")),
            }
        })
    }

    /// editorExtensions.ts `registerModelAndPositionCommand`: use the live model, or hold a reference just for
    /// the handler's promise. Only the document, never a tab or an editor selection, changes in the host.
    pub(super) fn run_model_command(&self, uri: &Value, cx: &mut Context<Self>, invoke: impl FnOnce(&Self, &OpenEditor, &mut Context<Self>) -> Task<Value> + 'static) -> Outcome {
        let Ok((scheme, path)) = uri_parts(uri) else { return Outcome::error("Illegal argument") };
        let start = move |workbench: &Self, editor: &OpenEditor, cx: &mut Context<Self>| {
            if !workbench.host.is_document(editor) {
                return Err(serialized_error("Unable to resolve text model"));
            }
            Ok((editor.text_model().command_reference.upgrade(), invoke(workbench, editor, cx)))
        };
        let request = if let Some(editor) = self.editors.model(scheme, &path) {
            Task::ready(start(self, editor, cx))
        } else {
            let read = self.read_command_model(uri, scheme, cx);
            let scheme = scheme.to_owned();
            cx.spawn(async move |workbench, cx| {
                let content = read.await;
                workbench.update(cx, |workbench, cx| {
                    // An editor or another command may have resolved this resource during the read.
                    if let Some(editor) = workbench.editors.model(&scheme, &path) {
                        return start(workbench, editor, cx);
                    }
                    let content = content?;
                    let document = {
                        let settings = workbench.settings.lock().unwrap();
                        match &content {
                            ModelContent::Bytes(bytes) => TextDocument::from_bytes(&scheme, &path, bytes, None, &workbench.languages, &settings),
                            ModelContent::Text(text) => TextDocument::from_text(&scheme, &path, text, "utf8".into(), None, &workbench.languages, &settings),
                        }
                    };
                    if document.too_large_for_syncing {
                        return Err(serialized_error("Files above 50MB cannot be synchronized with extensions."));
                    }
                    let reference = Rc::new(());
                    let index = workbench.editors.open_model(document);
                    let mut model = workbench.editors.models[index].text_model_mut();
                    model.command_reference = Rc::downgrade(&reference);
                    model.content_provided = matches!(content, ModelContent::Text(_));
                    drop(model);
                    workbench.send_host_changes();
                    let request = start(workbench, &workbench.editors.models[index], cx);
                    if request.is_err() {
                        workbench.editors.release_command_model(reference);
                    }
                    request
                }).map_err(|_| serialized_error("Canceled"))?
            })
        };
        let (sender, receiver) = oneshot::channel();
        cx.spawn(async move |workbench, cx| {
            let result = match request.await {
                Ok((reference, task)) => {
                    let result = task.await;
                    if let Some(reference) = reference {
                        let _ = workbench.update(cx, |workbench, _| {
                            if workbench.editors.release_command_model(reference) {
                                workbench.send_host_changes();
                            }
                        });
                    }
                    Ok(result)
                }
                Err(error) => Err(error),
            };
            let _ = sender.send(result);
        }).detach();
        Outcome::Pending(receiver)
    }

    /// `createModelReference` of a resource no model holds: its text comes from the content or file system provider the
    /// extension host has for its scheme. `None` when a model holds it or the workbench reads its scheme itself; an error
    /// placeholder is no model, and takes the text once there is one.
    pub(super) fn resolve_text_model(&mut self, resource: &Value, cx: &mut Context<Self>) -> Option<Task<Result<(), Value>>> {
        let (scheme, path) = uri_parts(resource).ok()?;
        if on_disk(scheme) || matches!(scheme, "untitled" | "command" | LAYOUT_SETTINGS_SCHEME | CELL_SCHEME) || self.editors.model(scheme, &path).is_some_and(|model| model.document().open_error.is_none()) {
            return None;
        }
        let content = self.host.call("workbench", "resolveTextContent", vec![resource.clone()]);
        let resource = resource.clone();
        Some(cx.spawn(async move |workbench, cx| {
            let content = content.await.unwrap_or_else(|_| Err(serialized_error("Canceled")))?;
            workbench
                .update(cx, |workbench, cx| {
                    workbench.fill_error_placeholder(&resource, &content, cx);
                    workbench.try_open_document(&resource, &Value::Null, &content, false, cx)
                })
                .unwrap_or_else(|_| Err(serialized_error("Canceled")))
                .map(drop)
        }))
    }

    /// The placeholder `open_error_placeholder` left for `resource` becomes the model of `content`.
    pub(super) fn fill_error_placeholder(&mut self, resource: &Value, content: &Value, cx: &mut Context<Self>) {
        let Ok((scheme, path)) = uri_parts(resource) else { return };
        if self.editors.model(scheme, &path).is_none_or(|model| model.document().open_error.is_none()) {
            return;
        }
        let document = {
            let settings = self.settings.lock().unwrap();
            match content {
                Value::String(text) => TextDocument::from_text(scheme, &path, text, "utf8".into(), None, &self.languages, &settings),
                content => TextDocument::from_bytes(scheme, &path, &serde_json::from_value::<Vec<u8>>(content.clone()).unwrap_or_default(), None, &self.languages, &settings),
            }
        };
        let settings = self.settings.clone();
        let model = self.editors.model_mut(scheme, &path).expect("checked above");
        model.set_language(&document.language_id, &self.languages, &settings.lock().unwrap());
        let mut text_model = model.text_model_mut();
        text_model.content_provided = content.is_string();
        text_model.document.encoding = document.encoding;
        text_model.document.open_error = None;
        drop(text_model);
        // The host gets the document, which it had not for the placeholder, before its text changes.
        self.editors_changed(cx);
        self.update_model(scheme, &path, &document.lines.join(document.eol), true, cx);
        self.editors.model_mut(scheme, &path).expect("checked above").set_indentation(document.indentation);
        cx.notify();
    }

    /// editorPanes.ts `openEditor`: an editor that fails to open is the ErrorPlaceholderEditor, in the place `options`
    /// asks for. Answers whether it opened.
    pub(super) fn open_error_placeholder(&mut self, resource: &Value, options: &Value, error: &Value, window: &mut Window, cx: &mut Context<Self>) -> bool {
        eprintln!("[editor] {}", error["message"].as_str().unwrap_or_default());
        let Ok((scheme, path)) = uri_parts(resource) else { return false };
        if self.editors.model(scheme, &path).is_none() {
            let document = if on_disk(scheme) {
                self.read_file_editor_document(scheme, &path, false, false)
            } else {
                let reason = if error["name"] == files::FILE_IS_A_DIRECTORY { OpenError::Directory } else { OpenError::Failed };
                TextDocument { open_error: Some(reason), ..TextDocument::from_text(scheme, &path, "", "utf8".into(), None, &self.languages, &self.settings.lock().unwrap()) }
            };
            let index = self.editors.open_model(document);
            self.editors.models[index].text_model_mut().content_provided = !on_disk(scheme);
        }
        let mut options = options.clone();
        if let Some(options) = options.as_object_mut() {
            options.remove("selection");
        }
        self.try_show_text_document(resource, &options, window, cx).is_ok()
    }

    /// The placeholder's Try Again: `group.openEditor(input)`.
    pub(super) fn retry_text_model(&mut self, resource: &Value, cx: &mut Context<Self>) {
        if let Some(model) = self.resolve_text_model(resource, cx) {
            model.detach();
        }
    }

    /// codeEditorService.ts `openCodeEditor`: the resource's model resolved, then shown with `options`, or the error
    /// placeholder when that fails; `then` hears whether it was, at once when there was nothing to resolve.
    pub(super) fn open_code_editor(&mut self, resource: &Value, options: Value, window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Self, bool, &mut Window, &mut Context<Self>) + 'static) {
        let Some(model) = self.resolve_text_model(resource, cx) else {
            let shown = self.try_show_text_document(resource, &options, window, cx);
            if let Err(error) = &shown {
                self.open_error_placeholder(resource, &options, error, window, cx);
            }
            return then(self, shown.is_ok(), window, cx);
        };
        let resource = resource.clone();
        cx.spawn_in(window, async move |workbench, cx| {
            let resolved = model.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                let shown = match resolved {
                    Ok(()) => workbench.try_show_text_document(&resource, &options, window, cx).is_ok(),
                    Err(error) => {
                        workbench.open_error_placeholder(&resource, &options, &error, window, cx);
                        false
                    }
                };
                then(workbench, shown, window, cx);
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Instant;

    use exthost::scan::scan_extension;
    use gpui::{TestAppContext, VisualTestContext};
    use serde_json::{Value, json};

    use super::ContentProviders;
    use crate::editor::{EditReason, EditorGroup, HOST_REFERENCE_AGE, Position, TextDocument};
    use crate::host_sync::HostSync;
    use crate::languages::Languages;
    use crate::theme::load_theme;
    use crate::workbench::Workbench;

    fn document(scheme: &str, path: &str, text: &str) -> TextDocument {
        let mut document = TextDocument::untitled(Path::new(path), text, None, &Languages::new(&[]), &crate::default_settings().lock().unwrap());
        document.scheme = scheme.into();
        document
    }

    /// `createModelReference` from the extension host at `opened`: a model without an editor.
    fn referenced(group: &mut EditorGroup, document: TextDocument, opened: Instant) {
        let index = group.open_model(document);
        group.models[index].text_model_mut().host_reference = Some(opened);
    }

    fn text(group: &EditorGroup, scheme: &str, path: &str) -> Option<String> {
        group.model(scheme, Path::new(path)).map(|model| model.document().lines.join("\n"))
    }

    fn make_dirty(group: &mut EditorGroup, scheme: &str, path: &str) {
        let model = group.model_mut(scheme, Path::new(path)).unwrap();
        model.execute_edits(vec![(Position::new(0, 0), Position::new(0, 0), "make dirty ".into(), false)], None, EditReason::Unknown("test"));
    }

    fn workbench(cx: &mut TestAppContext) -> (gpui::Entity<Workbench>, &mut VisualTestContext) {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let themes = scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
        let theme = load_theme(&[themes], "Dark Modern").unwrap();
        cx.add_window_view(|_, cx| Workbench::new(theme, app_root.clone(), None, Languages::new(&[]), crate::default_settings(), HostSync::new(std::sync::mpsc::channel().0), cx))
    }

    /// `$tryOpenDocument` with the text main_thread.rs got from a content provider, or `Null`.
    fn open(workbench: &gpui::Entity<Workbench>, uri: &Value, provided: Value, cx: &mut VisualTestContext) -> Result<Value, Value> {
        workbench.update(cx, |workbench, cx| workbench.try_open_document(uri, &Value::Null, &provided, false, cx))
    }

    #[test]
    fn providers_of_a_scheme_are_asked_newest_first() {
        let mut providers = ContentProviders::default();
        providers.register(json!(1), "test".into());
        providers.register(json!(2), "other".into());
        providers.register(json!(3), "test".into());
        assert_eq!(providers.handles("test"), [json!(3), json!(1)]);
        providers.unregister(&json!(3));
        assert_eq!(providers.handles("test"), [json!(1)]);
        providers.unregister(&json!(1));
        assert!(!providers.has("test"));
        assert!(providers.has("other"));
    }

    #[gpui::test]
    fn resolve_resource(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        let uri = json!({ "scheme": "test", "path": "/thePath" });
        assert_eq!(open(&workbench, &uri, json!("Hello Test"), cx), Ok(uri.clone()));
        let opened = Instant::now();
        workbench.update(cx, |workbench, _| {
            assert_eq!(text(&workbench.editors, "test", "/thePath").as_deref(), Some("Hello Test"));
            workbench.editors.release_models(opened + HOST_REFERENCE_AGE);
            assert_eq!(text(&workbench.editors, "test", "/thePath"), None);
        });
    }

    #[test]
    fn resolve_file() {
        let opened = Instant::now();
        let mut group = EditorGroup::default();
        referenced(&mut group, document("file", "/path/file_resolver.txt", "Hello Html"), opened);
        group.release_models(opened);
        assert_eq!(text(&group, "file", "/path/file_resolver.txt").as_deref(), Some("Hello Html"));
        group.release_models(opened + HOST_REFERENCE_AGE);
        assert_eq!(text(&group, "file", "/path/file_resolver.txt"), None);
    }

    // mainThreadDocuments.test.ts "max count", with the default 50: from 60 references the oldest 10 go.
    #[test]
    fn host_references_from_sixty_keep_the_newest_fifty() {
        let opened = Instant::now();
        let mut group = EditorGroup::default();
        for index in 0..60 {
            referenced(&mut group, document("file", &format!("/path/{index}.txt"), "text"), opened + std::time::Duration::from_millis(index));
        }
        group.release_models(opened + std::time::Duration::from_millis(60));
        assert_eq!(group.models.len(), 50);
        assert_eq!(text(&group, "file", "/path/9.txt"), None);
        assert!(text(&group, "file", "/path/10.txt").is_some());
    }

    // mainThreadDocuments.test.ts "max size", with the default 80 MB.
    #[test]
    fn host_references_over_80_mb_drop_the_oldest() {
        let opened = Instant::now();
        let mut group = EditorGroup::default();
        for (index, megabytes) in [6, 6, 70].into_iter().enumerate() {
            referenced(&mut group, document("file", &format!("/path/{index}.txt"), "text"), opened + std::time::Duration::from_millis(index as u64));
            group.models[index].text_model_mut().host_reference_length = megabytes * 1024 * 1024;
        }
        group.release_models(opened + std::time::Duration::from_millis(3));
        assert_eq!(text(&group, "file", "/path/0.txt"), None);
        assert_eq!(text(&group, "file", "/path/1.txt").as_deref(), Some("text"));
        assert_eq!(text(&group, "file", "/path/2.txt").as_deref(), Some("text"));
    }

    #[test]
    fn resolved_dirty_file_eventually_disposes() {
        let mut group = EditorGroup::default();
        group.open(document("file", "/path/file_resolver.txt", "Hello Html"), false);
        make_dirty(&mut group, "file", "/path/file_resolver.txt");
        group.close(0);
        assert!(group.model("file", Path::new("/path/file_resolver.txt")).is_some(), "not disposed because model still dirty");
        group.model_mut("file", Path::new("/path/file_resolver.txt")).unwrap().undo();
        group.release_models(Instant::now());
        assert!(group.model("file", Path::new("/path/file_resolver.txt")).is_none(), "now disposed because model got reverted");
    }

    #[test]
    fn resolved_dirty_file_does_not_dispose_when_new_reference_created() {
        let opened = Instant::now();
        let released = opened + HOST_REFERENCE_AGE;
        let mut group = EditorGroup::default();
        referenced(&mut group, document("file", "/path/file_resolver.txt", "Hello Html"), opened);
        make_dirty(&mut group, "file", "/path/file_resolver.txt");
        group.release_models(released);
        assert!(group.model("file", Path::new("/path/file_resolver.txt")).is_some(), "not disposed because model still dirty");
        let model = group.model_mut("file", Path::new("/path/file_resolver.txt")).unwrap();
        model.text_model_mut().host_reference = Some(released);
        model.undo();
        group.release_models(released);
        assert!(group.model("file", Path::new("/path/file_resolver.txt")).is_some(), "not disposed because we got another ref meanwhile");
        group.release_models(released + HOST_REFERENCE_AGE);
        assert!(group.model("file", Path::new("/path/file_resolver.txt")).is_none(), "now disposed because last ref got disposed");
    }

    #[gpui::test]
    fn resolve_untitled(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        let uri = json!({ "scheme": "untitled", "path": "Untitled-7" });
        workbench.update(cx, |workbench, _| workbench.editors.open_model(document("untitled", "Untitled-7", "")));
        assert_eq!(open(&workbench, &uri, Value::Null, cx), Ok(uri.clone()));
        let models = workbench.read_with(cx, |workbench, _| workbench.editors.models.len());
        assert_eq!(models, 1, "the untitled model is the one the reference resolves");
    }

    #[gpui::test]
    fn even_loading_documents_should_be_refcounted(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        let uri = json!({ "scheme": "test", "path": "/thePath" });
        assert_eq!(open(&workbench, &uri, json!("Hello Test"), cx), Ok(uri.clone()));
        // main_thread.rs asks the provider only while the workbench has no model; the second open shares the first model.
        assert_eq!(open(&workbench, &uri, Value::Null, cx), Ok(uri.clone()));
        let (models, text) = workbench.read_with(cx, |workbench, _| (workbench.editors.models.len(), text(&workbench.editors, "test", "/thePath")));
        assert_eq!((models, text.as_deref()), (1, Some("Hello Test")), "they are the same model");
    }

    #[gpui::test]
    fn resolve_inmemory_throws_when_model_not_found(cx: &mut TestAppContext) {
        let (workbench, cx) = workbench(cx);
        let uri = json!({ "scheme": "inmemory", "path": "/test/nonExistent" });
        let error = open(&workbench, &uri, Value::Null, cx).unwrap_err();
        assert!(error["message"].as_str().unwrap().contains("Unable to resolve text model content for resource inmemory:/test/nonExistent"), "{error}");
    }

    #[test]
    fn resolve_inmemory_disposes_when_last_reference_released() {
        let mut group = EditorGroup::default();
        group.open(document("inmemory", "/test/inMemoryDispose", "Hello InMemory"), false);
        group.close(0);
        assert_eq!(text(&group, "inmemory", "/test/inMemoryDispose"), None);
    }

    #[test]
    fn resolve_inmemory_is_refcounted() {
        let opened = Instant::now();
        let mut group = EditorGroup::default();
        group.open(document("inmemory", "/test/inMemoryRefcount", "Hello InMemory"), false);
        group.editors[0].text_model_mut().host_reference = Some(opened);
        group.close(0);
        assert!(group.model("inmemory", Path::new("/test/inMemoryRefcount")).is_some(), "should not dispose while ref2 is still alive");
        group.release_models(opened + HOST_REFERENCE_AGE);
        assert!(group.model("inmemory", Path::new("/test/inMemoryRefcount")).is_none(), "should dispose after last reference released");
    }

    #[test]
    fn resolve_inmemory_reuses_model_when_re_acquired_during_dispose() {
        let opened = Instant::now();
        let mut group = EditorGroup::default();
        group.open(document("inmemory", "/test/inMemoryReuse", "Hello Reuse"), false);
        let model1 = group.editors[0].model_id;
        // The host acquires the model before the editor releases it.
        group.editors[0].text_model_mut().host_reference = Some(opened);
        group.close(0);
        group.show_model(0, false);
        assert_eq!(group.editors[0].model_id, model1, "should reuse the same model instance");
        assert_eq!(text(&group, "inmemory", "/test/inMemoryReuse").as_deref(), Some("Hello Reuse"));
    }
}
