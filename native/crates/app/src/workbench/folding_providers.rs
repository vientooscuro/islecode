//! workbench/contrib/folding with the `SyntaxRangeProvider` of editor/contrib/folding: the model of every shown editor
//! folds by the extension `FoldingRangeProvider`s registered for it (`editor.defaultFoldingRangeProvider` picks
//! one extension), else by its indentation and markers.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use config::configuration::Overrides;
use gpui::{AppContext, Context};
use serde_json::{Value, json};

use super::Workbench;
use crate::commands::Outcome;
use crate::editor::OpenEditor;
use crate::editor::folding::{FoldingRegions, MAX_FOLDING_REGIONS, SyntaxRange, compute_ranges_limited, sanitize_ranges};
use crate::language_feature_debounce::FeatureDebounce;
use crate::language_features::Candidate;

#[cfg(test)]
mod tests;

/// `MAX_FOLDING_REGIONS_FOR_INDENT_DEFAULT`, the `editor.foldingMaximumRegions` default.
const DEFAULT_MAXIMUM_REGIONS: usize = 5000;

#[derive(Default)]
pub(super) struct FoldingProviders {
    /// The last trigger's number.
    generation: u64,
    /// The last trigger of each shown editor, by its model id: an update or provider answer of an older one does nothing
    /// (`foldingRegionPromise.cancel`).
    generations: HashMap<u32, u64>,
    /// The model ids and versions of the shown editors last triggered for.
    seen: Vec<(u32, u32)>,
    /// Each update Delayer trigger of the editors whose model another editor edited: an older one does nothing.
    stale_generation: u64,
    /// folding.ts `updateDebounceInfo`: `for(foldingRangeProvider, 'Folding', { min: 200 })`, max `min ** 2`.
    debounce: FeatureDebounce<200, 40_000>,
}

impl Workbench {
    pub(super) fn register_folding_providers(&mut self) {
        self.commands.register("_executeFoldingRangeProvider", |workbench, args, _, cx| workbench.execute_folding_range_provider(args.first().cloned().unwrap_or_default(), cx));
    }

    /// folding.ts `_executeFoldingRangeProvider`: the ranges of any open model as the folding controller would compute
    /// them, none with `editor.folding` off.
    fn execute_folding_range_provider(&mut self, uri: Value, cx: &mut Context<Self>) -> Outcome {
        let Some(editor) = super::host_requests::uri_parts(&uri).ok().and_then(|(scheme, path)| self.editors.model(scheme, &path)) else { return Outcome::error("Illegal argument") };
        let document = editor.document();
        let overrides = Overrides { resource: Some(&document.path), override_identifier: Some(&document.language_id) };
        if self.settings.lock().unwrap().get_value(Some("editor.folding"), &overrides) == Some(json!(false)) {
            return Outcome::Ready(Ok(json!([])));
        }
        let limit = self.folding_limit(&overrides);
        let indentation = compute_ranges_limited(&document.lines, document.indentation.tab_size, document.off_side, document.folding_markers.as_deref(), limit);
        let line_count = document.lines.len();
        let handles = self.folding_range_providers(&document.uri(), &document.language_id);
        let calls: Vec<_> = handles.iter().map(|handle| self.host.call_cancellable("ExtHostLanguageFeatures", "$provideFoldingRanges", vec![json!(handle), uri.clone(), json!({})])).collect();
        drop(document);
        let (sender, receiver) = futures::channel::oneshot::channel();
        cx.background_spawn(async move {
            let mut answers = Vec::new();
            for call in calls {
                answers.push(call.await.ok().and_then(Result::ok).unwrap_or(Value::Null));
            }
            let regions = syntax_regions(&answers, line_count, limit).unwrap_or(indentation);
            let ranges = regions.ranges().iter().map(|range| match &range.kind {
                Some(kind) => json!({ "start": range.start, "end": range.end, "kind": { "value": kind } }),
                None => json!({ "start": range.start, "end": range.end }),
            });
            let _ = sender.send(Ok(Value::Array(ranges.collect())));
        })
        .detach();
        Outcome::Pending(receiver)
    }

    /// `editor.foldingMaximumRegions`, clamped as `FoldingController` does.
    fn folding_limit(&self, overrides: &Overrides) -> usize {
        let settings = self.settings.lock().unwrap();
        settings.get_value(Some("editor.foldingMaximumRegions"), overrides).and_then(|value| value.as_u64()).map_or(DEFAULT_MAXIMUM_REGIONS, |limit| (limit as usize).clamp(10, MAX_FOLDING_REGIONS))
    }

    /// The editors with a `FoldingController`: the active one and the one each other group shows.
    fn folding_editors(&self) -> impl Iterator<Item = &OpenEditor> {
        self.editors.active().into_iter().chain(self.editors.other_shown_editors())
    }

    /// folding.ts `onModelChanged` and `onDidChangeModelContent`: another model shown or new content triggers.
    pub(super) fn folding_model_changed(&mut self, cx: &mut Context<Self>) {
        let state = |editor: &OpenEditor| (editor.model_id, editor.text_model().version_id);
        if self.folding_editors().map(state).eq(self.folding_providers.seen.iter().copied()) {
            return;
        }
        let shown: Vec<_> = self.folding_editors().map(state).collect();
        let seen = std::mem::replace(&mut self.folding_providers.seen, shown.clone());
        self.folding_providers.generations.retain(|id, _| shown.iter().any(|(shown, _)| shown == id));
        for state in shown.into_iter().filter(|state| !seen.contains(state)) {
            self.trigger_editor_folding(state.0, cx);
        }
    }

    /// The editors follow the edits other editors of their model made; `triggerFoldingModelChanged` of those whose
    /// regions moved: they are computed again after the model's update delay, a later edit restarting it.
    pub(super) fn sync_editors(&mut self, cx: &mut Context<Self>) {
        let Some((model_id, model)) = self.editors.sync_editors() else { return };
        let key = self.folding_debounce_key(model_id, &model.borrow().document);
        let delay = self.folding_providers.debounce.get(&key);
        self.folding_providers.stale_generation += 1;
        let generation = self.folding_providers.stale_generation;
        cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(delay).await;
            let _ = workbench.update(cx, |workbench, cx| {
                if generation == workbench.folding_providers.stale_generation {
                    // The shown editors' own triggers compute theirs.
                    let FoldingProviders { seen, .. } = &workbench.folding_providers;
                    workbench.editors.refresh_stale_folding(|id| seen.iter().any(|(seen, _)| *seen == id));
                    workbench.folding_regions_changed(None, cx);
                }
            });
        })
        .detach();
    }

    /// `triggerFoldingModelChanged` of every shown editor.
    pub(crate) fn trigger_folding_model_changed(&mut self, cx: &mut Context<Self>) {
        let shown: Vec<u32> = self.folding_editors().map(|editor| editor.model_id).collect();
        for model_id in shown {
            self.trigger_editor_folding(model_id, cx);
        }
    }

    /// `triggerFoldingModelChanged`: the editor's regions are computed again after the update delay, the
    /// `updateScheduler` Delayer's `defaultDelay` learned from how long the updates took.
    fn trigger_editor_folding(&mut self, model_id: u32, cx: &mut Context<Self>) {
        let Some(editor) = self.folding_editors().find(|editor| editor.model_id == model_id) else { return };
        let key = self.folding_debounce_key(model_id, &editor.document());
        let delay = self.folding_providers.debounce.get(&key);
        self.folding_providers.generation += 1;
        let generation = self.folding_providers.generation;
        self.folding_providers.generations.insert(model_id, generation);
        cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(delay).await;
            let _ = workbench.update(cx, |workbench, cx| workbench.compute_folding_ranges(generation, model_id, cx));
        })
        .detach();
    }

    /// `getRangeProvider` then `SyntaxRangeProvider.compute`: every selected provider's `$provideFoldingRanges`;
    /// with none (or `editor.foldingStrategy` `indentation`) the model folds by indentation.
    fn compute_folding_ranges(&mut self, generation: u64, model_id: u32, cx: &mut Context<Self>) {
        if self.folding_providers.generations.get(&model_id) != Some(&generation) {
            return;
        }
        let Some(editor) = self.folding_editors().find(|editor| editor.model_id == model_id) else { return };
        let started = cx.background_executor().now();
        let handles = self.folding_range_providers(&editor.document().uri(), &editor.document().language_id);
        let (uri, version, line_count) = (editor.document().uri(), editor.text_model().version_id, editor.document().lines.len());
        let document = editor.document();
        let limit = self.folding_limit(&Overrides { resource: Some(&document.path), override_identifier: Some(&document.language_id) });
        drop(document);
        let editor = self.editors.any_code_editor_mut(model_id).expect("found above");
        // Another group can have edited the model since the last frame.
        editor.sync_with_model();
        editor.folding_limit = limit;
        if handles.is_empty() {
            editor.apply_syntax_folding(None, false);
            self.folding_regions_changed(Some(model_id), cx);
            self.folding_updated(model_id, cx.background_executor().now() - started);
            return;
        }
        let calls: Vec<_> = handles.iter().map(|handle| self.host.call_cancellable("ExtHostLanguageFeatures", "$provideFoldingRanges", vec![json!(handle), uri.clone(), json!({})])).collect();
        cx.spawn(async move |workbench, cx| {
            let mut answers = Vec::new();
            for call in calls {
                answers.push(call.await.ok().and_then(Result::ok).unwrap_or(Value::Null));
                // A newer trigger drops the remaining calls, which cancels them on the host.
                if workbench.read_with(cx, |workbench, _| workbench.folding_providers.generations.get(&model_id) != Some(&generation)).unwrap_or(true) {
                    return;
                }
            }
            let _ = workbench.update(cx, |workbench, cx| workbench.apply_folding_answers(model_id, version, line_count, answers, started, cx));
        })
        .detach();
    }

    /// `collectSyntaxRanges`: the ranges of every provider that answered with an array, valid for the model's
    /// lines, ranked by the provider's order; none answering an array falls back to the indentation provider.
    fn apply_folding_answers(&mut self, model_id: u32, version: u32, line_count: usize, answers: Vec<Value>, started: Instant, cx: &mut Context<Self>) {
        let Some(editor) = self.folding_editors().find(|editor| editor.model_id == model_id && editor.text_model().version_id == version) else { return };
        let document = editor.document();
        let overrides = Overrides { resource: Some(&document.path), override_identifier: Some(&document.language_id) };
        let limit = self.folding_limit(&overrides);
        let fold_imports = self.settings.lock().unwrap().get_value(Some("editor.foldingImportsByDefault"), &overrides) == Some(json!(true));
        let regions = syntax_regions(&answers, line_count, limit);
        drop(document);
        let editor = self.editors.any_code_editor_mut(model_id).expect("found above");
        editor.sync_with_model();
        editor.apply_syntax_folding(regions, fold_imports);
        self.folding_regions_changed(Some(model_id), cx);
        self.folding_updated(model_id, cx.background_executor().now() - started);
    }

    /// `updateDebounceInfo.update` with the time from the update's start until its regions were applied.
    fn folding_updated(&mut self, model_id: u32, elapsed: Duration) {
        let Some(editor) = self.folding_editors().find(|editor| editor.model_id == model_id) else { return };
        let key = self.folding_debounce_key(model_id, &editor.document());
        self.folding_providers.debounce.update(&key, elapsed);
    }

    /// `FeatureDebounceInformation._key`: the model with the folding range providers registered for it.
    fn folding_debounce_key(&self, model_id: u32, document: &crate::editor::TextDocument) -> String {
        let handles = self.language_features.ordered("$registerFoldingRangeProvider", &Candidate { uri: &document.uri(), language: &document.language_id });
        format!("{model_id}{:?}", handles.iter().map(|registration| registration.handle).collect::<Vec<_>>())
    }

    /// `FoldingController.getFoldingRangeProviders` with `DefaultFoldingRangeProvider._selectFoldingRangeProvider`:
    /// the handles of the providers for the model, only the configured extension's when one is set.
    fn folding_range_providers(&self, uri: &Value, language: &str) -> Vec<u64> {
        let settings = self.settings.lock().unwrap();
        let overrides = Overrides { resource: None, override_identifier: Some(language) };
        if settings.get_value(Some("editor.folding"), &overrides) == Some(json!(false)) || settings.get_value(Some("editor.foldingStrategy"), &overrides) == Some(json!("indentation")) {
            return Vec::new();
        }
        let default_provider = settings.get_value(Some("editor.defaultFoldingRangeProvider"), &overrides).and_then(|value| value.as_str().map(str::to_string));
        drop(settings);
        let providers = self.language_features.ordered("$registerFoldingRangeProvider", &Candidate { uri, language });
        let selected = providers.into_iter().filter(|registration| default_provider.as_deref().is_none_or(|id| registration.extension_id == id));
        selected.map(|registration| registration.handle).collect()
    }

    /// `$emitFoldingRangeEvent`: a provider whose `onDidChangeFoldingRanges` fired folds its shown models again.
    pub(crate) fn folding_range_event(&mut self, event_handle: &Value, cx: &mut Context<Self>) {
        let Some(event_handle) = event_handle.as_u64() else { return };
        let provided = |editor: &&OpenEditor| {
            let document = editor.document();
            let registrations = self.language_features.ordered("$registerFoldingRangeProvider", &Candidate { uri: &document.uri(), language: &document.language_id });
            registrations.iter().any(|registration| registration.event_handle == Some(event_handle))
        };
        let changed: Vec<u32> = self.folding_editors().filter(provided).map(|editor| editor.model_id).collect();
        for model_id in changed {
            self.trigger_editor_folding(model_id, cx);
        }
    }

    /// The hidden lines can have changed: the host hears the visible ranges, the editors and the status bar's
    /// language status draw again.
    fn folding_regions_changed(&mut self, model_id: Option<u32>, cx: &mut Context<Self>) {
        self.host.send_visible_ranges(&self.editors);
        self.refresh_language_status(cx);
        self.notify_editor_parts(model_id, cx);
    }
}

/// `collectSyntaxRanges` and `sanitizeAndMerge`: the ranges of every provider that answered with an array, valid for
/// the model's lines, ranked by the provider's order; `None` when none answered an array.
fn syntax_regions(answers: &[Value], line_count: usize, limit: usize) -> Option<FoldingRegions> {
    let mut ranges: Option<Vec<SyntaxRange>> = None;
    for (rank, answer) in answers.iter().enumerate() {
        let Some(answer) = answer.as_array() else { continue };
        let ranges = ranges.get_or_insert_with(Vec::new);
        for range in answer {
            let (Some(start), Some(end)) = (range["start"].as_u64(), range["end"].as_u64()) else { continue };
            let (start, end) = (start as usize, end as usize);
            if start > 0 && end > start && end <= line_count {
                ranges.push(SyntaxRange { start, end, rank, kind: range["kind"]["value"].as_str().map(str::to_string) });
            }
        }
    }
    ranges.map(|ranges| sanitize_ranges(ranges, limit))
}
