//! Built-in checks share the code action menu and versioned workspace edits with extension providers.
use std::time::Duration;

use gpui::{AppContext, Context, Task};
use serde_json::{Value, json};

use super::Workbench;
use crate::editor::OpenEditor;
use crate::outline_model::Range;

const OWNER: &str = "rscode.inspections";
const SYMBOL_OWNER: &str = "rscode.duplicateSymbols";
const PROVIDER: u64 = u64::MAX - 6;
const MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Inspections {
    current: Option<Target>,
    task: Option<Task<()>>,
    published: Vec<&'static str>,
    fixes: Vec<(Range, Value, Vec<Value>)>,
}

#[derive(Clone, PartialEq)]
struct Target {
    id: u32,
    version: u32,
    resource: String,
    language: String,
}

impl Target {
    fn of(editor: &OpenEditor) -> Option<Self> {
        let model = editor.text_model();
        let doc = &model.document;
        if !matches!(doc.scheme.as_str(), "file" | "untitled") || doc.too_large_for_tokenization
            || matches!(doc.language_id.as_str(), "plaintext" | "markdown" | "git-commit" | "restructuredtext")
        {
            return None;
        }
        Some(Self { id: editor.model_id, version: model.version_id, resource: doc.uri_string(), language: doc.language_id.clone() })
    }

    fn matches(&self, editor: &OpenEditor) -> bool {
        self.id == editor.model_id && self.version == editor.text_model().version_id && self.language == editor.document().language_id
    }
}

impl Workbench {
    pub(super) fn schedule_inspections(&mut self, cx: &mut Context<Self>) {
        self.refresh_inspections(false, cx);
    }

    pub(super) fn inspection_providers_changed(&mut self, cx: &mut Context<Self>) {
        if self.inspections.current.as_ref().is_some_and(|target| target.language != "python") {
            self.refresh_inspections(true, cx);
        }
    }

    fn refresh_inspections(&mut self, providers_changed: bool, cx: &mut Context<Self>) {
        let target = self.editors.active().and_then(Target::of);
        if !providers_changed && self.inspections.current == target {
            return;
        }
        self.inspections.task = None;
        self.inspections.fixes.clear();
        if let Some(old) = std::mem::replace(&mut self.inspections.current, target.clone()) {
            for owner in std::mem::take(&mut self.inspections.published) {
                self.remove_workbench_markers(owner, &old.resource, cx);
            }
        }
        let Some(target) = target else { return };
        self.inspections.task = Some(cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(Duration::from_millis(500)).await;
            let mut snapshot = String::new();
            let mut first = 0;
            loop {
                // Yield between bounded chunks so opening a large module cannot stall input.
                let Ok(Some(done)) = workbench.read_with(cx, |wb, _| {
                    let editor = wb.editors.active().filter(|editor| target.matches(editor))?;
                    let doc = editor.document();
                    let start = snapshot.len();
                    while let Some(line) = doc.lines.get(first) {
                        if snapshot.len() + line.len() + 1 > MAX_BYTES || line.len() > 65536 {
                            return None;
                        }
                        snapshot.push_str(line);
                        snapshot.push('\n');
                        first += 1;
                        if snapshot.len() - start >= 65536 || first % 1024 == 0 {
                            break;
                        }
                    }
                    Some(first == doc.lines.len())
                }) else { return };
                if done {
                    break;
                }
                cx.background_executor().timer(Duration::ZERO).await;
            }
            let outline = workbench.update(cx, |wb, cx| {
                (target.language != "python" && wb.has_document_symbol_provider(target.id)).then(|| wb.outline_model(target.id, cx))
            }).ok().flatten();
            let language = target.language.clone();
            let (snapshot, markers) = cx.background_spawn(async move {
                let mut markers = super::declaration_inspections::inspect(&snapshot, &language);
                if language == "python" {
                    markers.extend(super::python_inspections::inspect(snapshot.as_bytes()).unwrap_or_default());
                }
                (snapshot, markers)
            }).await;
            if !markers.is_empty() {
                let _ = workbench.update(cx, |wb, cx| wb.publish_inspections(&target, OWNER, markers, cx));
            }
            // Slow symbol providers must not delay local syntax checks.
            if let Some(outline) = outline && let Some(model) = outline.await {
                let markers = cx.background_spawn(async move { super::declaration_inspections::duplicates(&snapshot, &model) }).await;
                if !markers.is_empty() {
                    let _ = workbench.update(cx, |wb, cx| wb.publish_inspections(&target, SYMBOL_OWNER, markers, cx));
                }
            }
        }));
    }

    fn publish_inspections(&mut self, target: &Target, owner: &'static str, mut markers: Vec<Value>, cx: &mut Context<Self>) {
        let Some(editor) = self.editors.active().filter(|editor| target.matches(editor)) else { return };
        if editor.document().uri_string() != target.resource {
            return;
        }
        let uri = editor.document().uri();
        self.inspections.published.push(owner);
        for marker in &mut markers {
            if let Some(Value::Array(fixes)) = marker.as_object_mut().and_then(|data| data.remove("fixes"))
                && !fixes.is_empty() && let Some(range) = Range::from_dto(marker)
            {
                self.inspections.fixes.push((range, marker.clone(), fixes));
            }
        }
        self.change_workbench_markers(owner, uri, &markers, cx);
    }

    fn has_declaration_fixes(&self, editor: &OpenEditor) -> bool {
        !self.inspections.fixes.is_empty() && self.inspections.current.as_ref().is_some_and(|target| target.matches(editor))
    }

    pub(super) fn has_local_fixes(&self, editor: &OpenEditor) -> bool {
        #[cfg(target_os = "macos")]
        if self.has_proofread_fixes(editor) {
            return true;
        }
        self.has_declaration_fixes(editor)
    }

    pub(super) fn local_quick_fixes(&self, editor: &OpenEditor, range: &Value) -> Option<(u64, Value)> {
        let selection = Range::from_dto(range)?;
        let mut actions = Vec::new();
        let mut add = |fix: &Value, diagnostic: Option<&Value>| {
            if !fix["command"].is_null() {
                actions.push(json!({ "title": fix["title"].as_str()?, "kind": "quickfix", "command": fix["command"] }));
                return Some(());
            }
            let edits = fix["edits"].as_array()?.iter().map(|edit| {
                json!({ "resource": editor.document().uri(), "versionId": editor.text_model().version_id, "textEdit": edit })
            }).collect::<Vec<_>>();
            if edits.is_empty() {
                return None;
            }
            let mut action = json!({ "title": fix["title"].as_str()?, "kind": "quickfix", "edit": { "edits": edits } });
            if let Some(diagnostic) = diagnostic {
                action["diagnostics"] = json!([diagnostic]);
            }
            actions.push(action);
            Some(())
        };
        if self.has_declaration_fixes(editor) {
            for (location, diagnostic, fixes) in &self.inspections.fixes {
                if location.start <= selection.end && selection.start <= location.end {
                    for fix in fixes {
                        add(fix, Some(diagnostic));
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        for fix in self.proofread_fixes(editor, range) {
            add(&fix, None);
        }
        (!actions.is_empty()).then(|| (PROVIDER, json!({ "actions": actions })))
    }
}
