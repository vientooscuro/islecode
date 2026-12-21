//! The variable colors of the open models (`rainbow.rs`): when a model is analyzed, and its colors over a line's styles.
//! `rscode.semanticHighlighting.enabled` and `.colors` come from the Islands extension; without them nothing runs.

use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

use gpui::{AppContext, Context, HighlightStyle, Rgba};
use serde_json::Value;

use super::Workbench;
use super::semantic_tokens::overlay_semantic_styles;
use crate::editor::{ContentChange, OpenEditor, SharedModel};
use crate::rainbow::{ModelRainbow, Spectrum};

pub(super) const SETTING: &str = "rscode.semanticHighlighting";
const ENABLED: &str = "rscode.semanticHighlighting.enabled";
const COLORS: &str = "rscode.semanticHighlighting.colors";
/// From an edit to its analysis: a burst of keys gets one.
const DELAY: Duration = Duration::from_millis(100);

#[derive(Default)]
pub(super) struct Rainbow {
    /// Of the `colors` setting, read when a model first needs it.
    spectrum: Option<Spectrum>,
}

impl Workbench {
    /// The shown models changed: one shown for the first time is analyzed.
    pub(super) fn rainbow_model_changed(&mut self, cx: &mut Context<Self>) {
        let groups = std::iter::once(self.editors.id).chain(self.editors.other_groups.iter().map(|group| group.id));
        let shown: Vec<SharedModel> = groups
            .filter_map(|id| self.editors.group_active(id))
            .filter(|(editor, _)| editor.text_model().rainbow.is_none() && self.rainbow_enabled(editor))
            .map(|(editor, _)| editor.model.clone())
            .collect();
        for model in shown {
            self.start_rainbow(&model, cx);
        }
    }

    fn rainbow_enabled(&self, editor: &OpenEditor) -> bool {
        !editor.document().too_large_for_tokenization && self.suggest_setting(editor, ENABLED) == true
    }

    fn rainbow_spectrum_len(&mut self) -> usize {
        let settings = &self.settings;
        let read = || {
            let value = settings.lock().unwrap().get_value(Some(COLORS), &Default::default());
            let stops: Vec<Rgba> = value.iter().flat_map(Value::as_array).flatten().filter_map(Value::as_str).filter_map(|hex| Rgba::try_from(hex).ok()).collect();
            if matches!(self.theme.settings_id.as_str(), "Islands Light" | "IsleCode Glass Light") {
                Spectrum::for_light_background(&stops, self.theme.color("editor.background").unwrap_or_else(|| gpui::rgb(0xffffff)))
            } else {
                Spectrum::new(&stops)
            }
        };
        self.rainbow.spectrum.get_or_insert_with(read).len()
    }

    /// A theme switch keeps each name's index. Only its paint color changes.
    pub(super) fn recolor_rainbow(&mut self) {
        if self.rainbow.spectrum.take().is_some() {
            self.rainbow_spectrum_len();
        }
    }

    /// Analyzes a model with the setting on; its provider's tokens come with their next answer.
    fn start_rainbow(&mut self, model: &SharedModel, cx: &mut Context<Self>) {
        let colors = self.rainbow_spectrum_len();
        if colors == 0 {
            return;
        }
        let uri = {
            let mut model = model.borrow_mut();
            let rainbow = ModelRainbow::for_language(&model.document.language_id, &model.document.lines, colors);
            let Some(rainbow) = rainbow else { return };
            model.rainbow = Some(rainbow);
            model.document.uri_string()
        };
        self.schedule_rainbow(model, Duration::ZERO, cx);
        self.refetch_document_tokens(&uri, cx);
    }

    /// The model's text changed: the colors moved with the edit. A provider with variables answers the edit itself.
    pub(super) fn rainbow_content_changed(&mut self, model: &SharedModel, cx: &mut Context<Self>) {
        if model.borrow().rainbow.is_none() {
            return;
        }
        let uri = model.borrow().document.uri_string();
        if self.provider_roles(&uri).is_none() {
            self.schedule_rainbow(model, DELAY, cx);
        }
    }

    /// The document provider answered for the model at `uri`.
    pub(super) fn rainbow_tokens_answered(&mut self, uri: &str, model: &SharedModel, changes: &[ContentChange], cx: &mut Context<Self>) {
        if model.borrow().rainbow.is_none() {
            // A language without a grammar starts here.
            let enabled = self.editors.all_editors().find(|editor| Rc::ptr_eq(&editor.model, model)).is_some_and(|editor| self.rainbow_enabled(editor));
            if !enabled || self.provider_roles(uri).is_none() || self.rainbow_spectrum_len() == 0 {
                return;
            }
            let colors = self.rainbow_spectrum_len();
            let mut model = model.borrow_mut();
            let rainbow = ModelRainbow::new(&model.document.language_id, &model.document.lines, colors);
            model.rainbow = Some(rainbow);
        }
        let Some(tokens) = self.role_tokens(uri, changes) else { return };
        model.borrow_mut().rainbow.as_mut().expect("set above").set_tokens(tokens);
        self.schedule_rainbow(model, Duration::ZERO, cx);
    }

    /// `setLanguage` of the model at `uri`.
    pub(super) fn rainbow_language_changed(&mut self, uri: &str, cx: &mut Context<Self>) {
        if let Some(editor) = self.editors.all_editors().find(|editor| editor.document().uri_string() == uri) {
            editor.model.borrow_mut().rainbow = None;
        }
        self.rainbow_model_changed(cx);
    }

    /// Either setting changed: the open models lose their colors or get the new ones.
    pub(super) fn rainbow_settings_changed(&mut self, cx: &mut Context<Self>) {
        let before = self.rainbow.spectrum.take();
        let same_count = before.is_some_and(|before| before.len() == self.rainbow_spectrum_len());
        for editor in self.editors.all_editors() {
            // With as many colors as before the names keep their places in the spectrum.
            if !(same_count && self.rainbow_enabled(editor)) {
                editor.model.borrow_mut().rainbow = None;
            }
        }
        self.rainbow_model_changed(cx);
        cx.notify();
    }

    /// Runs the model's jobs on the background, one at a time, until it has none.
    fn schedule_rainbow(&self, model: &SharedModel, delay: Duration, cx: &mut Context<Self>) {
        let owner = match &mut model.borrow_mut().rainbow {
            Some(rainbow) if !rainbow.scheduled => {
                rainbow.scheduled = true;
                rainbow.owner()
            }
            _ => return,
        };
        let model = Rc::downgrade(model);
        cx.spawn(async move |workbench, cx| {
            let mut delay = delay;
            loop {
                if !delay.is_zero() {
                    cx.background_executor().timer(delay).await;
                }
                let job = model.upgrade().and_then(|model| model.borrow_mut().rainbow.as_mut().filter(|rainbow| rainbow.is(&owner)).map(ModelRainbow::next_job));
                let Some(job) = job else { return };
                let result = cx.background_spawn(async move { job.run() }).await;
                let Some(shared) = model.upgrade() else { return };
                let (accepted, has_work) = {
                    let mut model = shared.borrow_mut();
                    let Some(rainbow) = model.rainbow.as_mut().filter(|rainbow| rainbow.is(&owner)) else { return };
                    let accepted = rainbow.accept(result);
                    rainbow.scheduled = rainbow.has_work();
                    (accepted, rainbow.scheduled)
                };
                let shown = accepted.is_ok();
                // A list per line of the document is freed off the main thread.
                let retired = accepted.unwrap_or_else(|stale| stale);
                cx.background_spawn(async move { drop(retired) }).detach();
                if shown {
                    let _ = workbench.update(cx, |workbench, cx| workbench.notify_editor_view(cx));
                }
                if !has_work {
                    return;
                }
                delay = DELAY;
            }
        })
        .detach();
    }

    /// The variable colors over the styles of line `index`.
    pub(super) fn overlay_rainbow(&self, highlights: Vec<(Range<usize>, HighlightStyle)>, editor: &OpenEditor, index: usize, tab_size: usize) -> Vec<(Range<usize>, HighlightStyle)> {
        let model = editor.text_model();
        let (Some(rainbow), Some(spectrum)) = (&model.rainbow, &self.rainbow.spectrum) else { return highlights };
        let colored = rainbow.lines.drawn(index, &model.document.lines[index], tab_size);
        let styles: Vec<(Range<usize>, HighlightStyle)> = colored.into_iter().map(|(range, color)| (range, HighlightStyle { color: spectrum.color(color), ..HighlightStyle::default() })).collect();
        overlay_semantic_styles(highlights, &styles)
    }
}

#[cfg(test)]
mod tests;
