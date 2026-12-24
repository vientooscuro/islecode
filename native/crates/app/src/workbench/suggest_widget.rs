//! suggestWidget.ts and suggestWidgetRenderer.ts: the list of completions under (or above) the cursor, its focus,
//! the Loading and No suggestions messages, and the resolve of the focused item.

use std::time::Duration;

use gpui::{AnyElement, BoxShadow, Context, Div, FontWeight, HighlightStyle, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, SharedString, canvas, StyledText, Task, Window, deferred, div, point, prelude::*, px};
use serde_json::{Value, json};

use super::Workbench;
use super::editor_message::horizontal_in_page;
use super::suggest_controller::InsertFlags;
use super::editor_options::{SUGGEST_FONT_SIZE, SUGGEST_LINE_HEIGHT};
use super::editor_view::font_info::EditorFont;
use crate::editor::{OpenEditor, Position};
use crate::filters::create_matches;
use crate::keybindings;
use crate::menus::{MenuAction, MenuId, menu_group_actions};
use crate::suggest::CompletionItem;
use super::popover;
use crate::symbol_icons::{completion_kind_codicon, completion_kind_icon};
use crate::theme::color_mix;

/// cornerRadius-large.
const RADIUS: f32 = 8.;
/// `getLayoutInfo`: the default size shows 12 items; the widget keeps 22px from the window's edges.
const VISIBLE_ITEMS: usize = 12;
const DEFAULT_WIDTH: f32 = 430.;
const VERTICAL_PADDING: f32 = 22.;
const HORIZONTAL_PADDING: f32 = 14.;
/// suggestWidget.ts `_persistedSize`'s neighbour: whether the docs are expanded, in the profile storage.
const EXPAND_DOCS_KEY: &str = "expandSuggestionDocs";
/// `PersistedWidgetSize`'s key for a code editor that is not embedded.
const SIZE_KEY: &str = "suggestWidget.size/vs.editor.ICodeEditor/false";
/// The same of the Islands design, whose rows are higher.
const ISLANDS_SIZE_KEY: &str = "suggestWidget.size/islands";
/// The Islands design: the space around the rows, which rounds them with the card; what it adds to an editor line for a
/// row; the space to the line of the cursor and to the details.
const ISLANDS_INSET: f32 = popover::RADIUS - popover::ROW_RADIUS;
const ISLANDS_ROW_SPACE: f32 = 8.;
const ISLANDS_GAP: f32 = 4.;
/// A row's own padding, its tile and the space between its parts.
const ISLANDS_ROW_PADDING: f32 = 8.;
const ISLANDS_TILE: f32 = 18.;
const ISLANDS_ROW_GAP: f32 = 9.;
/// The type at the end of a row is smaller than the name.
const ISLANDS_DETAIL_SCALE: f32 = 0.92;
/// The widest list that fits itself to its rows, and how many of them it looks at: all of a long list would cost each frame.
const ISLANDS_MAX_WIDTH: f32 = 720.;
const ISLANDS_MEASURED_ROWS: usize = 50;
/// sash.ts `size`, centered on the widget's edges.
const SASH_SIZE: f32 = 4.;
/// `minSize`'s width.
const MIN_WIDTH: f32 = 220.;
/// SuggestDetailsWidget `_size`'s width.
const DETAILS_WIDTH: f32 = 330.;

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub(super) enum State {
    #[default]
    Hidden,
    Loading,
    Empty,
    Open,
    Frozen,
}

impl State {
    fn message(self) -> Option<String> {
        Some(match self {
            Self::Loading => crate::nls::localize_key(Some("vs/editor/contrib/suggest/browser/suggestWidget#suggestWidget.loading"), "Loading..."),
            Self::Empty => crate::nls::localize_key(Some("vs/editor/contrib/suggest/browser/suggestWidget#suggestWidget.noSuggestions"), "No suggestions."),
            _ => return None,
        }.into_owned())
    }
}

#[derive(Default)]
pub(super) struct WidgetState {
    pub state: State,
    pub focused: Option<usize>,
    /// The first item in view. Drawing moves it to the focused item, as only the layout knows how many rows fit.
    top: std::cell::Cell<usize>,
    /// The focused item is new: the next frame brings it into view.
    reveal: std::cell::Cell<bool>,
    /// The rows of the last frame, 0 before it.
    rows: std::cell::Cell<usize>,
    list_bounds: std::rc::Rc<std::cell::Cell<gpui::Bounds<gpui::Pixels>>>,
    is_auto: bool,
    /// `_loadingTimeout`.
    loading: Option<Task<()>>,
    /// The content widget's position: the cursor when shown.
    position: Option<Position>,
    /// `_currentSuggestionDetails`: the resolve of the focused item, cancelled by dropping it.
    resolving: Option<Task<()>>,
    /// `expandSuggestionDocs` of the profile storage, read on the first show.
    pub details: bool,
    details_read: bool,
    /// `element.size` without the borders: the persisted size on show, then what a sash drag makes it.
    size: Option<(f32, f32)>,
    resize: Option<Resize>,
    /// SuggestDetailsOverlay `_userSize`: what a sash drag made the details, until the session ends.
    details_size: Option<(f32, f32)>,
    details_resize: Option<DetailsResize>,
    /// SuggestDetailsWidget `size.height`: the content's height as last drawn, with the borders.
    details_height: std::rc::Rc<std::cell::Cell<Option<f32>>>,
    /// The sash the pointer rests on past the hover delay: the list's or the details', and its index.
    pub hovered_sash: Option<(&'static str, usize)>,
    sash_hover: Option<Task<()>>,
}

/// A details sash drag: the edge (north, east, south, west), and `minSize` and `maxSize` as `_placeAtAnchor` set them.
struct DetailsResize {
    edge: usize,
    pointer: gpui::Point<f32>,
    start: (f32, f32),
    min: (f32, f32),
    max: (f32, f32),
}

/// `ResizeState` of a sash drag, with the limits `_layout` gave the element.
struct Resize {
    /// The north, east and south sashes; above the line the widget grows north, below it south.
    north: bool,
    east: bool,
    south: bool,
    pointer: gpui::Point<f32>,
    start: (f32, f32),
    persisted: Option<(f32, f32)>,
    persist_width: bool,
    persist_height: bool,
    above: bool,
    limits: SizeLimits,
}

/// `_layout`'s `maxSize` and `minSize` heights and `defaultSize`, without the frame.
#[derive(Clone, Copy)]
struct SizeLimits {
    max: (f32, f32),
    min_height: f32,
    default: (f32, f32),
    /// The height of the borders and of the space around the rows.
    frame: f32,
}

impl WidgetState {
    fn page(&self, count: usize) -> usize {
        let rows = self.rows.get();
        count.min(if rows == 0 { VISIBLE_ITEMS } else { rows })
    }
}

impl Workbench {
    pub(super) fn suggest_widget_visible(&self) -> bool {
        self.suggest.widget.state != State::Hidden
    }

    pub(super) fn suggest_widget_frozen(&self) -> bool {
        self.suggest.widget.state == State::Frozen
    }

    /// `showTriggered`: a manual trigger shows "Loading..." after `delay` ms.
    pub(super) fn show_suggest_triggered(&mut self, auto: bool, cx: &mut Context<Self>) {
        let widget = &mut self.suggest.widget;
        if widget.state != State::Hidden {
            return;
        }
        widget.position = self.editors.active().map(|editor| editor.selection().head);
        widget.is_auto = auto;
        if !auto {
            widget.loading = Some(cx.spawn(async |workbench, cx| {
                cx.background_executor().timer(Duration::from_millis(50)).await;
                let _ = workbench.update(cx, |workbench, cx| {
                    workbench.set_suggest_widget_state(State::Loading, cx);
                    cx.notify();
                });
            }));
        }
    }

    /// `showSuggestions`.
    pub(super) fn show_suggestions(&mut self, index: usize, frozen: bool, auto: bool, no_focus: bool, cx: &mut Context<Self>) {
        let position = self.editors.active().map(|editor| editor.selection().head);
        let count = self.suggest_items().len();
        let widget = &mut self.suggest.widget;
        widget.position = position;
        widget.loading = None;
        widget.resolving = None;
        if frozen && widget.state != State::Empty && widget.state != State::Hidden {
            self.set_suggest_widget_state(State::Frozen, cx);
            cx.notify();
            return;
        }
        if count == 0 {
            self.set_suggest_widget_state(if auto { State::Hidden } else { State::Empty }, cx);
            cx.notify();
            return;
        }
        self.set_suggest_widget_state(if frozen { State::Frozen } else { State::Open }, cx);
        self.suggest.widget.top.set(0);
        self.suggest.widget.reveal.set(true);
        self.focus_suggestion(if no_focus { None } else { Some(index) }, cx);
        // `onDidShow`, also for a refilter that keeps the focused index but moves its item's range.
        self.inline_completions_suggest_changed(cx);
        cx.notify();
    }

    pub(super) fn hide_suggest_widget(&mut self, cx: &mut Context<Self>) {
        self.set_suggest_widget_state(State::Hidden, cx);
    }

    /// `_setState`.
    fn set_suggest_widget_state(&mut self, state: State, cx: &mut Context<Self>) {
        let widget = &mut self.suggest.widget;
        if widget.state == state {
            return;
        }
        if !widget.details_read {
            widget.details_read = true;
            widget.details = self.profile_storage.lock().unwrap().get(EXPAND_DOCS_KEY) == Some("true");
        }
        let restored = self.persisted_suggest_size();
        let item_height = self.suggest_item_height();
        let size_key = self.suggest_size_key();
        let widget = &mut self.suggest.widget;
        widget.state = state;
        widget.resize = None;
        if state == State::Hidden {
            widget.details_size = None;
            widget.details_resize = None;
            // `hideWidget`: a persisted height under 4.3 items grows back to it.
            let min_persisted_height = (item_height * 4.3).ceil();
            if let Some((width, _)) = restored.filter(|(_, height)| *height < min_persisted_height) {
                store_size(&mut self.profile_storage.lock().unwrap(), size_key, (width, min_persisted_height));
            }
        } else {
            widget.size = restored;
        }
        if matches!(state, State::Hidden | State::Loading | State::Empty) {
            widget.focused = None;
            widget.resolving = None;
            widget.top.set(0);
            widget.rows.set(0);
            if state == State::Hidden {
                widget.loading = None;
            }
            self.suggest_item_focused(None, cx);
        }
    }

    /// The session's items as last filtered.
    pub(super) fn suggest_items(&self) -> &[CompletionItem] {
        match self.suggest.session.as_ref().and_then(|session| session.model.as_ref()) {
            Some(model) => model.filtered(),
            None => &[],
        }
    }

    /// `_onListFocus`: the focused item is revealed and resolved.
    fn focus_suggestion(&mut self, index: Option<usize>, cx: &mut Context<Self>) {
        let count = self.suggest_items().len();
        let index = index.filter(|index| *index < count);
        let widget = &mut self.suggest.widget;
        if widget.focused == index && index.is_some() {
            return;
        }
        widget.focused = index;
        widget.resolving = None;
        let Some(index) = index else {
            self.suggest_item_focused(None, cx);
            return;
        };
        widget.reveal.set(true);
        let item = self.suggest_items()[index].clone();
        self.suggest_item_focused(Some(&item), cx);
        if item.resolved {
            return;
        }
        let resolve = self.host.call_cancellable("ExtHostLanguageFeatures", "$resolveCompletionItem", vec![json!(item.provider), item.id.clone()]);
        self.suggest.widget.resolving = Some(cx.spawn(async move |workbench, cx| {
            let answer = resolve.await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.suggest.widget.resolving = None;
                let Some(model) = workbench.suggest.session.as_mut().and_then(|session| session.model.as_mut()) else { return };
                let Some(focused) = model.item_mut(index).filter(|focused| focused.label == item.label && focused.provider == item.provider) else { return };
                match answer {
                    Ok(Ok(resolved)) if resolved.is_object() => focused.merge_resolved(&resolved),
                    _ => focused.resolved = true,
                }
                let focused = focused.clone();
                workbench.suggest_item_focused(Some(&focused), cx);
                cx.notify();
            });
        }));
    }

    pub(super) fn register_suggest_widget_commands(&mut self) {
        type Move = fn(usize, usize, usize, Option<usize>) -> Option<usize>;
        let moves: [(&str, Move); 6] = [
            ("selectNextSuggestion", |count, _, _, focused| Some(focused.map_or(0, |focused| (focused + 1) % count))),
            ("selectPrevSuggestion", |count, _, _, focused| Some(focused.map_or(count - 1, |focused| (focused + count - 1) % count))),
            ("selectFirstSuggestion", |_, _, _, _| Some(0)),
            ("selectLastSuggestion", |count, _, _, _| Some(count - 1)),
            // list.focusNextPage: the last item in view, else a page further.
            ("selectNextPageSuggestion", |count, top, visible, focused| {
                let last = (top + visible).min(count) - 1;
                Some(match focused {
                    Some(focused) if focused >= last => (focused + visible - 1).min(count - 1),
                    _ => last,
                })
            }),
            ("selectPrevPageSuggestion", |_, top, visible, focused| {
                Some(match focused {
                    Some(focused) if focused <= top => focused.saturating_sub(visible - 1),
                    _ => top,
                })
            }),
        ];
        for (id, step) in moves {
            self.commands.register(id, move |workbench, _, _, cx| {
                match workbench.suggest.widget.state {
                    State::Hidden | State::Loading | State::Empty => {}
                    State::Open | State::Frozen => {
                        let count = workbench.suggest_items().len();
                        if count > 0 {
                            let widget = &workbench.suggest.widget;
                            let next = step(count, widget.top.get(), widget.page(count), widget.focused);
                            workbench.focus_suggestion(next, cx);
                            cx.notify();
                        }
                    }
                }
                crate::commands::Outcome::done()
            });
        }
        // `toggleDetails`: off always; on for a focused item with details or documentation, stored for the profile.
        self.commands.register("toggleSuggestionDetails", |workbench, _, _, cx| {
            let can_expand = matches!(workbench.suggest.widget.state, State::Open | State::Frozen) && workbench.focused_suggestion().is_some_and(CompletionItem::can_expand);
            let widget = &mut workbench.suggest.widget;
            if widget.details || can_expand {
                widget.details = !widget.details;
                let value = if widget.details { "true" } else { "false" };
                workbench.profile_storage.lock().unwrap().set(EXPAND_DOCS_KEY, value.into());
                cx.notify();
            }
            crate::commands::Outcome::done()
        });
        // `resetWidgetSize`.
        self.commands.register("editor.action.resetSuggestSize", |workbench, _, _, _| {
            let mut storage = workbench.profile_storage.lock().unwrap();
            storage.delete(SIZE_KEY);
            storage.delete(ISLANDS_SIZE_KEY);
            drop(storage);
            crate::commands::Outcome::done()
        });
        self.commands.register("focusSuggestion", |workbench, _, _, cx| {
            if workbench.suggest_items().len() > 0 {
                workbench.focus_suggestion(Some(0), cx);
                cx.notify();
            }
            crate::commands::Outcome::done()
        });
    }

    /// The suggest context keys of suggest.ts `Context` and the controller.
    pub(super) fn suggest_context(&self, context: &mut crate::contextkey::KeyContext) {
        let Some(editor) = self.editors.active() else { return };
        let uri = editor.document().uri();
        let candidate = crate::language_features::Candidate { uri: &uri, language: &editor.document().language_id };
        context.insert("editorHasCompletionItemProvider".into(), json!(!self.language_features.ordered("$registerCompletionsProvider", &candidate).is_empty()));
        let accept_on_enter = self.suggest_setting(editor, "editor.acceptSuggestionOnEnter");
        context.insert("acceptSuggestionOnEnter".into(), json!(matches!(accept_on_enter.as_str(), Some("on" | "smart") | None)));
        context.insert("suggestionInsertMode".into(), self.suggest_setting(editor, "editor.suggest.insertMode"));
        let head = editor.selection().head;
        let smart = accept_on_enter == "smart";
        let visible = self.suggest_widget_visible();
        let auto = self.suggest.session.as_ref().is_some_and(|session| session.options.auto);
        context.insert("suggestWidgetVisible".into(), json!(visible));
        context.insert("suggestWidgetMultipleSuggestions".into(), json!(visible && self.suggest_items().len() > 1));
        let focused = self.suggest.widget.focused.filter(|_| visible).and_then(|index| self.suggest_items().get(index).cloned());
        context.insert("suggestWidgetHasFocusedSuggestion".into(), json!(focused.is_some()));
        context.insert("suggestWidgetDetailsVisible".into(), json!(self.suggest_details_visible()));
        if let Some(item) = focused {
            // The `onDidFocus` listener: with `smart`, an automatic suggestion that would only write what is typed makes no edit.
            let mut makes_text_edit = true;
            let typed = head.column.saturating_sub(item.edit_start.column);
            if smart && auto && item.additional_text_edits.is_null() && item.insert_text_rules & crate::suggest::INSERT_AS_SNIPPET == 0 && typed == item.insert_text.chars().count() {
                // The typed chars alone: the context keys are gathered several times a frame.
                let old: String = editor.document().lines[head.line].chars().skip(item.edit_start.column).take(typed).collect();
                makes_text_edit = old != item.insert_text;
            }
            context.insert("suggestionMakesTextEdit".into(), json!(makes_text_edit));
            context.insert("suggestionHasInsertAndReplaceRange".into(), json!(item.edit_insert_end != item.edit_replace_end));
            let can_resolve = !item.resolved || !item.documentation.is_null() || item.detail.as_deref() != Some(&item.label);
            context.insert("suggestionCanResolve".into(), json!(can_resolve));
        }
    }

    /// suggestWidgetRenderer.ts `updateFont` and `getLayoutInfo`: the active editor's font, `editor.suggestFontSize`
    /// and `editor.suggestLineHeight` in place of its size and line height when not 0; an item is 8 to 1000 px high.
    fn suggest_font(&self) -> EditorFont {
        let font = self.active_editor_font_info();
        let size = match self.active_editor_option(&SUGGEST_FONT_SIZE) {
            0 => font.size,
            size => size as f32,
        };
        let line_height = match self.active_editor_option(&SUGGEST_LINE_HEIGHT) {
            0 => font.line_height,
            height => height as f32,
        };
        EditorFont { size, line_height: line_height.clamp(8., 1000.), ..font }
    }

    /// A row's height: the Islands design gives it the air of its lists, unless the setting names a height.
    fn suggest_item_height(&self) -> f32 {
        let own = self.islands_layout() && self.active_editor_option(&SUGGEST_LINE_HEIGHT) == 0;
        self.suggest_font().line_height + if own { ISLANDS_ROW_SPACE } else { 0. }
    }

    /// The width that shows the parameters of the first rows, which scrolling does not change.
    fn suggest_card_width(&self, char_width: f32) -> f32 {
        let letters = |text: &Option<String>| text.as_ref().map_or(0, |text| text.chars().count()) as f32;
        let row = |item: &CompletionItem| {
            let (signature, details) = if item.string_label { (0., letters(&item.detail)) } else { (letters(&item.label_detail), letters(&item.label_description)) };
            (item.label.chars().count() as f32 + signature + details * ISLANDS_DETAIL_SCALE) * char_width
        };
        let widest = self.suggest_items().iter().take(ISLANDS_MEASURED_ROWS).map(row).fold(0., f32::max);
        (widest + 2. * (ISLANDS_INSET + ISLANDS_ROW_PADDING + ISLANDS_ROW_GAP) + ISLANDS_TILE + 4.).ceil().clamp(DEFAULT_WIDTH, ISLANDS_MAX_WIDTH)
    }

    fn suggest_size_key(&self) -> &'static str {
        if self.islands_layout() { ISLANDS_SIZE_KEY } else { SIZE_KEY }
    }

    /// The size the user dragged. The Islands design starts from the width of the other, not from its height: that one
    /// counts lower rows.
    fn persisted_suggest_size(&self) -> Option<(f32, f32)> {
        let storage = self.profile_storage.lock().unwrap();
        let own = persisted_size(&storage, self.suggest_size_key());
        own.or_else(|| persisted_size(&storage, SIZE_KEY).map(|(width, _)| (width, VISIBLE_ITEMS as f32 * self.suggest_item_height())))
    }

    /// The content widget at the cursor: below the line, or above when it fits better there (`_layout`).
    pub(super) fn suggest_widget(&self, editor: &OpenEditor, content_left: f32, char_width: f32, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let state = self.suggest.widget.state;
        if state == State::Hidden {
            return None;
        }
        let position = self.suggest.widget.position?;
        if self.suggest.session.as_ref().is_none_or(|session| session.model_id != editor.model_id) || editor.folding.is_hidden(position.line) {
            return None;
        }
        editor.document().lines.get(position.line)?;
        let left = editor.column_x_of(position.line, position.column) * char_width - editor.scroll.left + content_left;
        let line_top = editor.line_top(editor.view_line(position.line), self.editors.viewport) - editor.scroll.top;
        let editor_bounds = self.text_area_bounds.get();
        let window_size = window.viewport_size().map(f32::from);
        let font = self.suggest_font();
        let islands = self.islands_layout();
        let (inset, gap) = if islands { (ISLANDS_INSET, ISLANDS_GAP) } else { (0., 0.) };
        let frame = 2. + 2. * inset;
        let item_height = self.suggest_item_height();
        let editor_line_height = self.editors.viewport.line_height;
        let count = self.suggest_items().len();
        let text = state.message();
        let message = text.is_some();
        let status_bar_height = if !message && self.suggest_setting(editor, "editor.suggest.showStatusBar") == Value::Bool(true) { item_height } else { 0. };
        let cursor_bottom = editor_bounds.origin.y + line_top + editor_line_height;
        let space_below = window_size.height - cursor_bottom - gap - VERTICAL_PADDING;
        let space_above = editor_bounds.origin.y + line_top - gap - VERTICAL_PADDING;
        // The persisted 430px width is the list's; the 1px borders come on top (432px measured in 1.147.0).
        let default_width = if islands { self.suggest_card_width(char_width * font.size / self.active_editor_font_info().size) } else { DEFAULT_WIDTH };
        let default_size = (default_width, status_bar_height + VISIBLE_ITEMS as f32 * item_height);
        let (width, height, above, limits) = if message {
            (DEFAULT_WIDTH / 2. + 2., item_height + frame, false, None)
        } else {
            let (wanted_width, wanted_height) = self.suggest.widget.size.unwrap_or(default_size);
            let max_width = window_size.width - 2. - 2. * HORIZONTAL_PADDING;
            let full = status_bar_height + count as f32 * item_height + frame;
            let min_height = item_height + status_bar_height + frame;
            let (max_below, max_above) = (space_below.min(full), space_above.min(full));
            let height = (wanted_height + frame).max(min_height).min(max_above.max(max_below));
            // `lockPreference` while a sash drags.
            let above = match &self.suggest.widget.resize {
                Some(resize) => resize.above,
                None => height > max_below && max_above > max_below,
            };
            let max_height = if above { max_above } else { max_below }.max(min_height);
            let limits = SizeLimits { max: (max_width, max_height - frame), min_height: min_height - frame, default: default_size, frame };
            let mut height = height.min(max_height);
            if islands {
                // The rows move whole: a part of one would leave the lower space wider than the upper.
                let rest = frame + status_bar_height;
                height = rest + ((height - rest) / item_height + 0.01).floor().max(1.) * item_height;
            }
            (wanted_width.min(max_width) + 2., height, above, Some(limits))
        };
        let top = if above { line_top - gap - height } else { line_top + editor_line_height + gap };
        // suggestWidget.ts `beforeRender`: the layout's width adds `horizontalPadding` (14px) to the drawn one.
        let left = horizontal_in_page(left, width + 14., editor_bounds, window_size);
        let high_contrast = self.theme.kind.is_high_contrast();
        let mut widget = div()
            .id("suggest-widget")
            .debug_selector(|| "suggest-widget".into())
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px(width))
            .h(px(height))
            .flex()
            .flex_col()
            .overflow_hidden()
            .map(|widget| match islands {
                true => self.editor_card(widget, "editorSuggestWidget.background"),
                false => widget
                    .border(px(if high_contrast { 2. } else { 1. }))
                    .border_color(self.color("editorSuggestWidget.border"))
                    .rounded(px(RADIUS))
                    .bg(self.color("editorSuggestWidget.background")),
            })
            .text_color(self.foreground_or("editorSuggestWidget.foreground"))
            .font_family(font.family)
            .font_weight(font.weight)
            .text_size(px(font.size))
            .line_height(px(item_height))
            .cursor_default()
            .occlude()
            .on_any_mouse_down(|_, _, cx| cx.stop_propagation())
            .when(!high_contrast && !islands, |widget| {
                // `box-shadow: 0 2px 8px var(--vscode-widget-shadow)`; GPUI's blur radius is half the CSS blur.
                widget.shadow(vec![BoxShadow { color: self.color("widget.shadow").into(), offset: point(px(0.), px(2.)), blur_radius: px(4.), spread_radius: px(0.), inset: false }])
            });
        if let Some(text) = text {
            widget = widget.flex_row().items_center().child(match islands {
                true => div().px(px(14.)).font_family(".SystemUIFont").text_color(self.foreground_or("descriptionForeground")).child(text),
                false => div().pl(px(22.)).child(text),
            });
        } else {
            let rows = self.suggest_rows(font, height - frame - status_bar_height, status_bar_height > 0., cx);
            widget = match islands {
                true => widget.child(div().flex_1().min_h_0().p(px(inset)).child(rows)),
                false => widget.child(rows),
            };
            if status_bar_height > 0. {
                let bar = self.suggest_status_bar(font.size, item_height, window, cx);
                widget = widget.child(if islands { div().flex_none().px(px(inset + 4.)).child(bar) } else { bar });
            }
        }
        let mut layer = div().absolute().top_0().left_0().child(widget);
        if let Some(limits) = limits {
            layer = layer.children(self.suggest_sashes(gpui::Bounds { origin: point(left, top), size: gpui::size(width, height) }, above, limits, cx));
        }
        let anchor = gpui::Bounds { origin: gpui::point(left, top), size: gpui::size(width, height) };
        if let Some(details) = self.suggest_details(anchor, above, editor_bounds, window_size, high_contrast, editor, char_width, cx) {
            layer = layer.children(details);
        }
        Some(deferred(layer).with_priority(1).into_any_element())
    }

    /// ResizableHTMLElement's sashes as `_layout` enables them: east and south below the line, north and east above.
    fn suggest_sashes(&self, bounds: gpui::Bounds<f32>, above: bool, limits: SizeLimits, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let gpui::Bounds { origin, size } = bounds;
        let half = SASH_SIZE / 2.;
        let vertical = if above { (true, origin.y - half) } else { (false, origin.y + size.height - half) };
        // [north, east, south] and [left, top, width, height].
        let mut sashes: Vec<([bool; 3], [f32; 4], gpui::CursorStyle)> = vec![([false, true, false], [origin.x + size.width - half, origin.y, SASH_SIZE, size.height], gpui::CursorStyle::ResizeLeftRight)];
        sashes.push(([vertical.0, false, !vertical.0], [origin.x, vertical.1, size.width, SASH_SIZE], gpui::CursorStyle::ResizeUpDown));
        let corner = if above { gpui::CursorStyle::ResizeUpRightDownLeft } else { gpui::CursorStyle::ResizeUpLeftDownRight };
        sashes.push(([vertical.0, true, !vertical.0], [origin.x + size.width - half, vertical.1, SASH_SIZE, SASH_SIZE], corner));
        let dragging = self.suggest.widget.resize.is_some();
        let workbench = cx.entity();
        let mut elements = Vec::new();
        for (index, ([north, east, south], [left, top, width, height], cursor)) in sashes.into_iter().enumerate() {
            let resize = self.suggest.widget.resize.as_ref().filter(|resize| [resize.north, resize.east, resize.south] == [north, east, south]);
            let sash = div()
                .id(("suggest-sash", index))
                .debug_selector(move || format!("suggest-sash-{}{}{}", if north { "n" } else { "" }, if east { "e" } else { "" }, if south { "s" } else { "" }))
                .absolute()
                .left(px(left))
                .top(px(top))
                .w(px(width))
                .h(px(height))
                .cursor(cursor)
                .occlude()
                .children(self.sash_highlight(("suggest-sash", index), (resize.is_some() || self.suggest.widget.hovered_sash == Some(("list", index))) && index < 2, div().absolute().inset_0()))
                .on_hover(self.sash_hover_listener(("list", index), cx))
                .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    workbench.start_suggest_resize([north, east, south], above, (size.width - 2., size.height - limits.frame), event.position.map(f32::from), limits, cx);
                }))
                .when(dragging && index == 0, |sash| {
                    let workbench = workbench.clone();
                    sash.child(
                        canvas(
                            |_, _, _| (),
                            move |_, _, window, _| {
                                let moved = workbench.clone();
                                window.on_mouse_event(move |event: &MouseMoveEvent, _, _, cx| {
                                    moved.update(cx, |workbench, cx| workbench.drag_suggest_sash(event.position.map(f32::from), false, cx));
                                });
                                let released = workbench.clone();
                                window.on_mouse_event(move |event: &MouseUpEvent, _, _, cx| {
                                    released.update(cx, |workbench, cx| workbench.drag_suggest_sash(event.position.map(f32::from), true, cx));
                                });
                            },
                        )
                        .size_0(),
                    )
                });
            elements.push(sash.into_any_element());
        }
        elements
    }

    /// `onDidWillResize`: the drag starts from the size as drawn and the persisted one.
    fn start_suggest_resize(&mut self, [north, east, south]: [bool; 3], above: bool, start: (f32, f32), pointer: gpui::Point<f32>, limits: SizeLimits, cx: &mut Context<Self>) {
        let persisted = self.persisted_suggest_size();
        self.suggest.widget.size = Some(start);
        self.suggest.widget.resize = Some(Resize { north, east, south, above, pointer, start, persisted, persist_width: false, persist_height: false, limits });
        cx.notify();
    }

    /// `onDidResize`: the size follows the pointer within the limits; on release a width or height that moved more
    /// than half an item is stored, the other keeps its persisted (or default) value.
    fn drag_suggest_sash(&mut self, pointer: gpui::Point<f32>, done: bool, cx: &mut Context<Self>) {
        let threshold = (self.suggest_item_height() / 2.).round();
        let size_key = self.suggest_size_key();
        let Some(resize) = self.suggest.widget.resize.as_mut() else { return };
        let SizeLimits { max, min_height, default, .. } = resize.limits;
        let mut size = resize.start;
        if resize.east {
            size.0 = (resize.start.0 + pointer.x - resize.pointer.x).clamp(MIN_WIDTH, max.0.max(MIN_WIDTH));
        }
        let dy = pointer.y - resize.pointer.y;
        if resize.north || resize.south {
            let height = if resize.north { resize.start.1 - dy } else { resize.start.1 + dy };
            size.1 = height.clamp(min_height, max.1.max(min_height));
        }
        resize.persist_width |= resize.east;
        resize.persist_height |= resize.north || resize.south;
        self.suggest.widget.size = Some(size);
        if done {
            let fallback = resize.persisted.unwrap_or(default);
            let width = if resize.persist_width && (resize.start.0 - size.0).abs() > threshold { size.0 } else { fallback.0 };
            let height = if resize.persist_height && (resize.start.1 - size.1).abs() > threshold { size.1 } else { fallback.1 };
            self.suggest.widget.resize = None;
            store_size(&mut self.profile_storage.lock().unwrap(), size_key, (width, height));
        }
        cx.notify();
    }

    /// `suggestWidgetVisible`'s details: shown with the docs expanded and a focused item that has any.
    pub(super) fn suggest_details_visible(&self) -> bool {
        self.suggest.widget.details && matches!(self.suggest.widget.state, State::Open | State::Frozen) && self.focused_suggestion().is_some_and(CompletionItem::can_expand)
    }

    pub(super) fn focused_suggestion(&self) -> Option<&CompletionItem> {
        self.suggest.widget.focused.and_then(|index| self.suggest_items().get(index))
    }

    /// suggestWidgetDetails.ts: the detail in the editor font and the documentation in a ResizableHTMLElement.
    /// `anchor` is the list in text area coordinates; the details and their sashes come back in the same ones.
    fn suggest_details(&self, anchor: gpui::Bounds<f32>, above: bool, editor_bounds: gpui::Bounds<f32>, window_size: gpui::Size<f32>, high_contrast: bool, editor: &OpenEditor, char_width: f32, cx: &mut Context<Self>) -> Option<Vec<AnyElement>> {
        if !self.suggest_details_visible() {
            return None;
        }
        let item = self.focused_suggestion()?;
        let font = self.suggest_font();
        let islands = self.islands_layout();
        let border = if high_contrast && !islands { 2. } else { 1. };
        let gap = if islands { ISLANDS_GAP } else { 0. };
        // The space beside the text, over and under it, and what the close button takes at its end.
        let (pad_x, pad_y, close_width) = if islands { (14., 10., 34.) } else { (5., 4., 24.) };
        let measured = self.suggest.widget.details_height.get();
        // `_userSize ?? widget.size`: the content's height, unknown on the frame that first draws it.
        let size = self.suggest.widget.details_size.unwrap_or((DETAILS_WIDTH, measured.unwrap_or(0.)));
        let page_anchor = gpui::Bounds { origin: anchor.origin + editor_bounds.origin, size: anchor.size };
        let placed = place_details(page_anchor, size, !above, border, gap, window_size, font.line_height);
        let (width, height) = placed.size;
        let left = placed.left - editor_bounds.origin.x;
        let top = placed.top - editor_bounds.origin.y;
        let detail = item.detail.as_deref().filter(|detail| !detail.is_empty() && *detail != item.label).map(|detail| detail.chars().take(100_000).collect::<String>());
        let has_docs = !item.documentation.is_null();
        let docs = match &item.documentation {
            Value::String(text) => Some(div().px(px(pad_x)).py(px(pad_y)).when(detail.is_none(), |docs| docs.mr(px(24.))).whitespace_normal().child(text.clone())),
            Value::Object(_) => {
                let style = super::markdown_view::MarkdownStyle { font_size: font.size, line_height: font.line_height, foreground: self.foreground_or("editorSuggestWidget.foreground"), link_foreground: self.color("textLink.foreground"), action_handler: None, code_foreground: None, code_background: Some(self.color("textCodeBlock.background")), selectable: false, code_font: Some(self.editor_font_info(editor)) };
                let blocks = crate::markdown::parse(&crate::markdown::MarkdownString::from_value(&item.documentation));
                Some(div().px(px(pad_x)).py(px(pad_y)).child(self.markdown_blocks("suggest-details", &blocks, style, &editor.document().language_id, cx)))
            }
            _ => None,
        };
        let close = match islands {
            true => self.icon("close", 22., 13., self.foreground_or("descriptionForeground")).rounded(px(6.)).id("suggest-details-close").hover(|close| close.bg(self.color("toolbar.hoverBackground"))),
            false => self.icon("close", font.line_height, 14., self.foreground_or("editorSuggestWidget.foreground")).id("suggest-details-close"),
        };
        // `renderItem`'s `layout(width, type.clientHeight + docs.clientHeight)`: the content's own height, with the borders.
        let details_height = self.suggest.widget.details_height.clone();
        let measure = canvas(
            move |bounds, window, _| {
                let content = f32::from(bounds.size.height) + 2. * border;
                if details_height.get() != Some(content) {
                    details_height.set(Some(content));
                    // `refresh` is a no-op while drawing.
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| (),
        )
        .absolute()
        .inset_0();
        let details = div()
            .id("suggest-details")
            .debug_selector(|| "suggest-details".into())
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px(width))
            .when(measured.is_some() || self.suggest.widget.details_size.is_some(), |details| details.h(px(height)))
            .when(measured.is_none(), |details| details.opacity(0.))
            .flex()
            .flex_col()
            .overflow_hidden()
            .map(|details| match islands {
                true => self.editor_card(details, "editorSuggestWidget.background"),
                false => details
                    .border(px(border))
                    .border_color(self.color("editorSuggestWidget.border"))
                    .rounded(px(RADIUS))
                    .bg(self.color("editorSuggestWidget.background")),
            })
            .text_color(self.foreground_or("editorSuggestWidget.foreground"))
            .font_family(".SystemUIFont")
            .text_size(px(font.size))
            .cursor_default()
            .occlude()
            .on_any_mouse_down(|_, _, cx| cx.stop_propagation())
            .child(self.scrollable("suggest-details-body", None, div().id("suggest-details-body").child(
                div()
                    .relative()
                    .flex_none()
                    .child(measure)
                    .child(div().absolute().top(px(6.)).right(px(if islands { 6. } else { 2. })).cursor_pointer().child(close).on_mouse_down(MouseButton::Left, cx.listener(|workbench, _, window, cx| {
                        drop(workbench.execute_command("toggleSuggestionDetails", vec![], window, cx));
                    })))
                    .children(detail.map(|detail| {
                        // suggest.css `.type.auto-wrap`: `word-break: break-all` in the monospace editor font, so a line
                        // holds as many characters as fit left of the borders, padding and close button (299px at 330).
                        let columns = ((width - 2. * border - pad_x - close_width) / char_width).floor().max(1.) as usize;
                        let lines = break_all(&detail, columns).into_iter().map(|line| div().whitespace_nowrap().child(line));
                        div().font_family(font.family).font_weight(font.weight).when(!islands, |detail| detail.opacity(0.7)).mr(px(close_width)).pl(px(pad_x)).pt(px(pad_y)).pb(px(if islands && has_docs { 0. } else if has_docs { 12. } else { pad_y })).children(lines)
                    }))
                    .children(docs),
            ), cx).flex_1());
        let bounds = gpui::Bounds { origin: point(left, top), size: gpui::size(width, height) };
        let mut elements = vec![details.into_any_element()];
        elements.extend(self.details_sashes(bounds, placed.sashes, placed.min, placed.max, cx));
        Some(elements)
    }

    /// The sashes `enableSashes` turned on, each moving one edge (`onDidResize`); north and west keep the other edge
    /// in place as the placement draws from the size.
    fn details_sashes(&self, bounds: gpui::Bounds<f32>, enabled: [bool; 4], min: (f32, f32), max: (f32, f32), cx: &mut Context<Self>) -> Vec<AnyElement> {
        let gpui::Bounds { origin, size } = bounds;
        let half = SASH_SIZE / 2.;
        let edges = [
            ("n", [origin.x, origin.y - half, size.width, SASH_SIZE], gpui::CursorStyle::ResizeUpDown),
            ("e", [origin.x + size.width - half, origin.y, SASH_SIZE, size.height], gpui::CursorStyle::ResizeLeftRight),
            ("s", [origin.x, origin.y + size.height - half, size.width, SASH_SIZE], gpui::CursorStyle::ResizeUpDown),
            ("w", [origin.x - half, origin.y, SASH_SIZE, size.height], gpui::CursorStyle::ResizeLeftRight),
        ];
        let dragging = self.suggest.widget.details_resize.as_ref().map(|resize| resize.edge);
        let workbench = cx.entity();
        let mut elements = Vec::new();
        for (edge, (name, [left, top, width, height], cursor)) in edges.into_iter().enumerate() {
            if !enabled[edge] {
                continue;
            }
            let sash = div()
                .id(("suggest-details-sash", edge))
                .debug_selector(move || format!("suggest-details-sash-{name}"))
                .absolute()
                .left(px(left))
                .top(px(top))
                .w(px(width))
                .h(px(height))
                .cursor(cursor)
                .occlude()
                .children(self.sash_highlight(("suggest-details-sash", edge), dragging == Some(edge) || self.suggest.widget.hovered_sash == Some(("details", edge)), div().absolute().inset_0()))
                .on_hover(self.sash_hover_listener(("details", edge), cx))
                .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let pointer = event.position.map(f32::from);
                    workbench.suggest.widget.details_resize = Some(DetailsResize { edge, pointer, start: (size.width, size.height), min, max });
                    cx.notify();
                }))
                .when(dragging == Some(edge), |sash| {
                    let workbench = workbench.clone();
                    sash.child(
                        canvas(
                            |_, _, _| (),
                            move |_, _, window, _| {
                                let moved = workbench.clone();
                                window.on_mouse_event(move |event: &MouseMoveEvent, _, _, cx| {
                                    moved.update(cx, |workbench, cx| workbench.drag_details_sash(event.position.map(f32::from), false, cx));
                                });
                                let released = workbench.clone();
                                window.on_mouse_event(move |event: &MouseUpEvent, _, _, cx| {
                                    released.update(cx, |workbench, cx| workbench.drag_details_sash(event.position.map(f32::from), true, cx));
                                });
                            },
                        )
                        .size_0(),
                    )
                });
            elements.push(sash.into_any_element());
        }
        elements
    }

    /// sash.ts `onMouseEnter`: the `hover` class, and its `sash.hoverBorder`, after `workbench.sash.hoverDelay`.
    fn sash_hover_listener(&self, key: (&'static str, usize), cx: &mut Context<Self>) -> impl Fn(&bool, &mut Window, &mut gpui::App) + 'static {
        cx.listener(move |workbench, hovered: &bool, window, cx| {
            let widget = &mut workbench.suggest.widget;
            if !*hovered {
                if widget.hovered_sash == Some(key) {
                    widget.hovered_sash = None;
                }
                widget.sash_hover = None;
                cx.notify();
                return;
            }
            let delay = workbench.sash_hover_delay();
            workbench.suggest.widget.sash_hover = Some(cx.spawn_in(window, async move |workbench, cx| {
                cx.background_executor().timer(delay).await;
                let _ = workbench.update(cx, |workbench, cx| {
                    workbench.suggest.widget.hovered_sash = Some(key);
                    cx.notify();
                });
            }));
        })
    }

    /// `ResizableHTMLElement.layout` clamps to the limits of the drag's start; on release the size is `_userSize`.
    fn drag_details_sash(&mut self, pointer: gpui::Point<f32>, done: bool, cx: &mut Context<Self>) {
        let Some(resize) = self.suggest.widget.details_resize.as_ref() else { return };
        let (dx, dy) = (pointer.x - resize.pointer.x, pointer.y - resize.pointer.y);
        let (mut width, mut height) = resize.start;
        match resize.edge {
            0 => height -= dy,
            1 => width += dx,
            2 => height += dy,
            _ => width -= dx,
        }
        let size = (width.min(resize.max.0).max(resize.min.0), height.min(resize.max.1).max(resize.min.1));
        self.suggest.widget.details_size = Some(size);
        if done {
            self.suggest.widget.details_resize = None;
        }
        cx.notify();
    }

    /// suggestWidgetStatus.ts: the `suggestWidgetStatusbarMenu` actions, group `left` on the left and the rest on the
    /// right, as `TextOnlyMenuEntryActionViewItem`s: `title (keybinding)` with Enter as ⏎, joined by commas.
    /// The `SuggestWidgetStatusBar` menu's actions with their keys, also under the Debug Console's widget.
    pub(super) fn suggest_status_bar(&self, font_size: f32, height: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        let context = self.key_context(window);
        let bar = |left: bool, cx: &mut Context<Self>| {
            let actions = menu_group_actions(&self.menus, MenuId::SuggestWidgetStatusBar, &context, |group| (group == "left") == left);
            let mut commands = Vec::new();
            for action in actions {
                if let MenuAction::Command { id, title, .. } = action {
                    let keybinding = self.keybindings.resolver.lookup_primary_keybinding(&id, &context).map(|item| keybindings::label(&item.keybinding));
                    let label = match keybinding {
                        Some(keybinding) => format!("{title} ({})", enter_and_escape_symbols(&keybinding)),
                        None => title,
                    };
                    commands.push((id, label));
                }
            }
            let count = commands.len();
            let items = commands.into_iter().enumerate().map(|(index, (id, label))| {
                let label = if index + 1 < count { format!("{label},") } else { label };
                div().id(SharedString::from(format!("suggest-status-{id}-{index}"))).when(index + 1 < count, |item| item.mr(px(font_size * 0.8 * 0.3))).cursor_pointer().child(label).on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _, window, cx| {
                    cx.stop_propagation();
                    drop(workbench.execute_command(&id, vec![], window, cx));
                }))
            });
            div().flex().items_center().when(left, |bar| bar.pr(px(8.))).children(items)
        };
        let (left, right) = (bar(true, cx), bar(false, cx));
        div()
            .debug_selector(|| "suggest-status-bar".into())
            .flex()
            .flex_none()
            .justify_between()
            .items_center()
            .w_full()
            .h(px(height))
            .px(px(4.))
            .overflow_hidden()
            .whitespace_nowrap()
            .text_size(px(font_size * 0.8))
            .border_t_1()
            .border_color(self.color("editorSuggestWidget.border"))
            .text_color(self.color("editorSuggestWidgetStatus.foreground"))
            .child(left)
            .child(right)
    }

    fn suggest_rows(&self, font: EditorFont, height: f32, with_status_bar: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let item_height = self.suggest_item_height();
        let visible = ((height / item_height + 0.01).floor() as usize).max(1);
        let widget = &self.suggest.widget;
        let focused = widget.focused;
        widget.rows.set(visible);
        if let Some(index) = focused.filter(|_| widget.reveal.replace(false)) {
            widget.top.set(widget.top.get().clamp((index + 1).saturating_sub(visible), index));
        }
        let top = widget.top.get();
        let islands = self.islands_layout();
        let frozen = self.suggest_widget_frozen();
        let items: Vec<CompletionItem> = self.suggest_items().iter().skip(top).take(visible).cloned().collect();
        let list_bounds = self.suggest.widget.list_bounds.clone();
        // The list's scroll layer is laid out from these bounds: new ones draw again.
        let measure = canvas(
            move |bounds, window, cx| {
                if list_bounds.replace(bounds) != bounds {
                    super::part_view::redraw_after_frame(window, cx);
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .size_full();
        let mut list = div()
            .id("suggest-list")
            .relative()
            .flex()
            .flex_col()
            .size_full()
            .child(measure);
        let shown = items.len();
        for (offset, item) in items.into_iter().enumerate() {
            let index = top + offset;
            if islands {
                list = list.child(self.suggest_card_row(font, &item, index, focused == Some(index), frozen, item_height, cx));
                continue;
            }
            let row = self.suggest_row(font, &item, index, focused == Some(index), frozen, cx);
            // roundedCorners.css: rows are 4px; suggestWidget.css clips the list to the widget's 8px inner corners, which
            // GPUI cannot, so the first and last rows take them; the last row keeps 4px above the status bar.
            list = list.child(row.rounded(px(4.)).when(offset == 0, |row| row.rounded_t(px(RADIUS))).when(offset + 1 == shown && !with_status_bar, |row| row.rounded_b(px(RADIUS))));
        }
        list.child(self.list_scroll_layer(super::list_scroll::ListId::Suggest, cx))
    }

    pub(super) fn suggest_list_scroller(&self) -> super::list_scroll::ListScroller {
        let bounds = self.suggest.widget.list_bounds.get();
        let item_height = self.suggest_item_height();
        let max = self.suggest_items().len() as f32 * item_height - f32::from(bounds.size.height);
        super::list_scroll::ListScroller::Placed { bounds, top: self.suggest.widget.top.get() as f32 * item_height, max }
    }

    /// shortcut: the rows move whole, where listView.ts scrolls by the pixel; draw a partial top row to upgrade.
    pub(super) fn set_suggest_scroll_top(&mut self, top: f32) {
        self.suggest.widget.top.set((top / self.suggest_item_height()).round() as usize);
    }

    /// suggestWidgetRenderer.ts `renderElement`.
    fn suggest_row(&self, font: EditorFont, item: &CompletionItem, index: usize, focused: bool, frozen: bool, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let foreground = if focused { self.foreground_or("editorSuggestWidget.selectedForeground") } else { self.foreground_or("editorSuggestWidget.foreground") };
        let (codicon, icon_color) = completion_kind_icon(item.kind);
        let icon_color = match (focused, icon_color) {
            (true, _) => self.theme.color("editorSuggestWidget.selectedIconForeground").unwrap_or(foreground),
            (false, Some(key)) => self.foreground_or(key),
            (false, None) => foreground,
        };
        let highlight = if focused { self.color("editorSuggestWidget.focusHighlightForeground") } else { self.color("editorSuggestWidget.highlightForeground") };
        let label = suggestion_label(item, highlight, frozen);
        let (signature, details) = self.suggestion_texts(item, focused);
        let left = div()
            .flex()
            .flex_grow(1.)
            .flex_shrink(1.)
            .overflow_hidden()
            .child(div().flex().items_center().mr(px(4.)).child(self.icon(codicon, 16., 16., icon_color)))
            .child(label)
            .children(signature.map(|signature| div().overflow_hidden().text_ellipsis().opacity(0.6).child(signature)));
        let right = div()
            .flex()
            .flex_shrink(4.)
            .max_w(gpui::relative(0.7))
            .overflow_hidden()
            .children(details.map(|details| div().ml(px(font.size * 0.85 * 1.1)).text_size(px(font.size * 0.85)).overflow_hidden().text_ellipsis().whitespace_nowrap().text_color(foreground).child(details)));
        div()
            .id(("suggest-row", index))
            .flex()
            .flex_none()
            .h(px(font.line_height))
            .pr(px(10.))
            .whitespace_nowrap()
            .cursor_pointer()
            .text_color(foreground)
            .when(focused, |row| {
                let outline = self.theme.color("editorSuggestWidget.focusOutline");
                row.bg(self.color("editorSuggestWidget.selectedBackground")).when_some(outline, |row, outline| row.border_1().border_color(outline))
            })
            .when(!focused, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _, window, cx| {
                // `onDidSelect` of a click: the item is focused and inserted.
                workbench.focus_suggestion(Some(index), cx);
                workbench.insert_suggestion(index, InsertFlags::default(), window, cx);
            }))
            .child(div().flex_1().h_full().overflow_hidden().pl(px(2.)).child(div().flex().justify_between().overflow_hidden().child(left).child(right)))
    }

    /// What follows the label, and what stands at the row's end: a `CompletionItemLabel`'s parts, else the detail of the
    /// focused item unless the details show it.
    fn suggestion_texts(&self, item: &CompletionItem, focused: bool) -> (Option<String>, Option<String>) {
        let line = |text: &Option<String>| text.as_ref().map(|text| text.replace(['\r', '\n'], ""));
        match item.string_label {
            true => (None, line(&item.detail).filter(|_| focused && !self.suggest_details_visible())),
            false => (line(&item.label_detail), line(&item.label_description)),
        }
    }

    /// The row of the Islands design, after the rows of a popover: the kind as a colored tile, the name with its matches,
    /// and the rest in the quiet color. A fill alone marks the focused one; high contrast themes keep their outline.
    fn suggest_card_row(&self, font: EditorFont, item: &CompletionItem, index: usize, focused: bool, frozen: bool, height: f32, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let text = self.foreground_or(if focused { "editorSuggestWidget.selectedForeground" } else { "editorSuggestWidget.foreground" });
        let surface = self.color(if focused { "editorSuggestWidget.selectedBackground" } else { "editorSuggestWidget.background" });
        let muted = if focused { color_mix(text, 0.72, surface) } else { self.foreground_or("descriptionForeground") };
        let highlight = self.color(if focused { "editorSuggestWidget.focusHighlightForeground" } else { "editorSuggestWidget.highlightForeground" });
        let (signature, details) = self.suggestion_texts(item, focused);
        let small = px(font.size * ISLANDS_DETAIL_SCALE);
        let label = suggestion_label(item, highlight, frozen);
        let label = if signature.is_none() { label.flex_shrink(1.).min_w_0().truncate() } else { label };
        div()
            .id(("suggest-row", index))
            .debug_selector(move || format!("suggest-row-{index}"))
            .flex()
            .flex_none()
            .items_center()
            .h(px(height))
            .px(px(ISLANDS_ROW_PADDING))
            .gap(px(ISLANDS_ROW_GAP))
            .rounded(px(popover::ROW_RADIUS))
            .overflow_hidden()
            .whitespace_nowrap()
            .cursor_pointer()
            .text_color(text)
            .when(focused, |row| row.bg(surface).when_some(self.theme.color("contrastActiveBorder"), |row, outline| row.border_1().border_color(outline)))
            .when(!focused, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _, window, cx| {
                workbench.focus_suggestion(Some(index), cx);
                workbench.insert_suggestion(index, InsertFlags::default(), window, cx);
            }))
            .child(self.completion_tile(completion_kind_codicon(item.kind), (height - 8.).clamp(12., ISLANDS_TILE), text, focused.then_some(surface)))
            .child(
                div()
                    .debug_selector(move || format!("suggest-label-{index}"))
                    .flex()
                    .flex_grow(1.)
                    .flex_shrink(1.)
                    .min_w_0()
                    .overflow_hidden()
                    .child(label)
                    .children(signature.map(|signature| div().min_w_0().truncate().text_color(muted).child(signature))),
            )
            // The name with its parameters keeps its width: the type gives way first.
            .children(details.map(|details| div().debug_selector(move || format!("suggest-detail-{index}")).flex_shrink(1000.).min_w_0().truncate().text_size(small).text_color(muted).child(details)))
    }
}

/// The label with its matches, bold unless `frozen`, and its parameters faint.
fn suggestion_label(item: &CompletionItem, highlight: gpui::Rgba, frozen: bool) -> Div {
    let matches = if item.deprecated { Vec::new() } else { create_matches(Some(&item.score)) };
    let label = item.label.replace(['\r', '\n'], "");
    let byte = |chars: usize| label.char_indices().nth(chars).map_or(label.len(), |(offset, _)| offset);
    let style = HighlightStyle { color: Some(highlight.into()), font_weight: (!frozen).then_some(FontWeight::BOLD), ..Default::default() };
    let mut styles: Vec<_> = matches.into_iter().map(|range| (byte(range.start)..byte(range.end), style)).collect();
    if let Some(parameters) = parameter_list(item.kind, &label) {
        dim_parameters(&mut styles, parameters);
    }
    div().flex_none().when(item.deprecated, |label| label.opacity(0.66).line_through()).child(StyledText::new(label).with_highlights(styles))
}

/// Where a method, function or constructor names its parameters in its label, as sourcekit-lsp and clangd do. Xcode
/// draws them fainter than the name.
fn parameter_list(kind: u64, label: &str) -> Option<std::ops::Range<usize>> {
    let start = label.find('(').filter(|start| kind <= 2 && *start > 0)?;
    Some(start..label.len())
}

/// Fades the parameters between the matches in `styles`, which are in order and keep their color. A translucent
/// `color` would not do: GPUI blends it over the text's own.
fn dim_parameters(styles: &mut Vec<(std::ops::Range<usize>, HighlightStyle)>, parameters: std::ops::Range<usize>) {
    let dim = HighlightStyle { fade_out: Some(0.4), ..Default::default() };
    let mut result = Vec::with_capacity(styles.len() + 2);
    let mut at = parameters.start;
    for (range, style) in styles.drain(..) {
        if range.start > at {
            result.push((at..range.start, dim));
        }
        at = at.max(range.end);
        result.push((range, style));
    }
    if at < parameters.end {
        result.push((at..parameters.end, dim));
    }
    *styles = result;
}

/// suggestWidgetDetails.ts `auto-wrap`: a detail without indented lines is laid out as `white-space: normal` with
/// `word-break: break-all` (runs of whitespace collapse, lines break after `columns` characters); one with them keeps
/// its lines as `pre-wrap`.
/// Where `_placeAtAnchor` puts the details, in page coordinates, with the sashes it enables (north, east, south, west).
struct DetailsPlacement {
    left: f32,
    top: f32,
    size: (f32, f32),
    sashes: [bool; 4],
    min: (f32, f32),
    max: (f32, f32),
}

/// One of `_placeAtAnchor`'s `Placement`s.
#[derive(Clone, Copy)]
struct Candidate {
    side: Side,
    top: f32,
    left: f32,
    fit: f32,
    max_top: (f32, f32),
    max_bottom: (f32, f32),
    min: (f32, f32),
}

#[derive(Clone, Copy, PartialEq)]
enum Side {
    East,
    West,
    South,
    North,
}

/// `_placeAtAnchor`: east, west, then south (north when the list is above the line, `prefer_align_at_top` false),
/// the first that fits or else the least bad; beside the list the details hang from its top or, when that leaves too
/// little room, rise from its bottom. `gap` keeps them apart in the Islands design; upstream's borders overlap.
fn place_details(anchor: gpui::Bounds<f32>, size: (f32, f32), prefer_align_at_top: bool, border: f32, gap: f32, body: gpui::Size<f32>, line_height: f32) -> DetailsPlacement {
    let border_height = 2. * border;
    let (anchor_left, anchor_top, anchor_width, anchor_height) = (anchor.origin.x, anchor.origin.y, anchor.size.width, anchor.size.height);
    let min_height = 2. * line_height;
    let beside = |side: Side, width: f32, left: f32| Candidate {
        side,
        top: anchor_top,
        left,
        fit: width - size.0,
        max_top: (width, body.height - anchor_top - border_height - VERTICAL_PADDING),
        max_bottom: (width, anchor_top + anchor_height - border_height - VERTICAL_PADDING),
        min: (width.min(MIN_WIDTH), min_height),
    };
    let east_width = body.width - (anchor_left + anchor_width + border + gap + HORIZONTAL_PADDING);
    let east = beside(Side::East, east_width, gap - border + anchor_left + anchor_width);
    let west_width = anchor_left - border - gap - HORIZONTAL_PADDING;
    let west = beside(Side::West, west_width, HORIZONTAL_PADDING.max(anchor_left - size.0 - border - gap));
    let vertical = if prefer_align_at_top {
        let max = (anchor_width - border_height, body.height - anchor_top - anchor_height - gap - VERTICAL_PADDING);
        Candidate { side: Side::South, top: gap - border + anchor_top + anchor_height, left: anchor_left, fit: max.1 - size.1, max_top: max, max_bottom: max, min: (max.0, min_height) }
    } else {
        let max = (anchor_width - border_height, anchor_top - gap - VERTICAL_PADDING);
        Candidate { side: Side::North, top: VERTICAL_PADDING.max(anchor_top - gap - size.1), left: anchor_left, fit: max.1 - size.1, max_top: max, max_bottom: max, min: (max.0, min_height) }
    };
    let placements = [east, west, vertical];
    let mut placement = placements[0];
    match placements.iter().find(|placement| placement.fit >= 0.) {
        Some(fitting) => placement = *fitting,
        None => {
            for candidate in placements {
                if candidate.fit > placement.fit {
                    placement = candidate;
                }
            }
        }
    }
    let Candidate { side, mut top, left, max_top, max_bottom, min, .. } = placement;
    let bottom = anchor_top + anchor_height - border_height;
    let height = size.1.min(max_top.1.max(max_bottom.1));
    let align_at_top = if prefer_align_at_top { height <= max_top.1 } else { height > max_bottom.1 };
    let max = if align_at_top { max_top } else { max_bottom };
    if side == Side::North {
        top = anchor_top - gap - height + border;
    } else if !align_at_top && height > anchor_height {
        top = bottom - height;
    }
    let sashes = if side == Side::North { [true, false, false, true] } else { [!align_at_top, side == Side::East, align_at_top, side != Side::East] };
    // `ResizableHTMLElement.layout`: `max(min, min(max, value))`.
    let width = min.0.max(max.0.min(size.0));
    let height = min.1.max(max.1.min(height));
    DetailsPlacement { left, top, size: (width, height), sashes, min, max }
}

/// `PersistedWidgetSize.restore`: a stored `{ width, height }`.
fn persisted_size(storage: &storage::Storage, key: &str) -> Option<(f32, f32)> {
    let value: Value = serde_json::from_str(storage.get(key)?).ok()?;
    Some((value["width"].as_f64()? as f32, value["height"].as_f64()? as f32))
}

fn store_size(storage: &mut storage::Storage, key: &str, (width, height): (f32, f32)) {
    storage.set(key, json!({ "width": width, "height": height }).to_string());
}

/// `TextOnlyMenuEntryActionViewItem._symbolPrintEnter`.
fn enter_and_escape_symbols(keybinding: &str) -> String {
    static ENTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\benter\b").unwrap());
    static ESCAPE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bEscape\b").unwrap());
    ESCAPE.replace_all(&ENTER.replace_all(keybinding, "\u{23CE}"), "Esc").into_owned()
}

fn break_all(detail: &str, columns: usize) -> Vec<String> {
    let lines: Vec<&str> = detail.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    if lines.iter().skip(1).any(|line| line.starts_with(char::is_whitespace)) {
        return lines.into_iter().map(String::from).collect();
    }
    let collapsed = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut result = Vec::new();
    let mut line = String::new();
    for character in collapsed.chars() {
        if line.chars().count() == columns {
            result.push(std::mem::take(&mut line));
            if character == ' ' {
                continue;
            }
        }
        line.push(character);
    }
    result.push(line);
    result
}

#[cfg(test)]
mod tests;
