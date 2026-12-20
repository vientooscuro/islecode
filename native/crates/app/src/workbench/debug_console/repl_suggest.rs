//! repl.ts's completion provider on the Debug Console input, with its suggest widget: the focused session's DAP
//! `completions` (when it `supportsCompletionsRequest`) and the input history (`debug.console.historySuggestions`),
//! filtered and ranked by the typed word as CompletionModel does.

use std::collections::HashSet;
use std::ops::Range;
use std::rc::Rc;

use gpui::{Context, Div, MouseButton, ScrollEvent, Subscription, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::debug_service::DebugFocus;
use super::super::input_box_view::InputId;
use super::super::keybindings_editor_view::highlighted;
use super::super::part_view::CachedPart;
use crate::commands::Outcome;
use crate::debug::repl_completions::{completion_range, completion_selection, history_completion};
use crate::debug::session::{Session, State};
use crate::filters::{FuzzyScoreOptions, Matches, create_matches, fuzzy_score};
use crate::suggest::memory::kind_from_string;
use crate::symbol_icons::completion_kind_icon;

mod lldb;
mod request;
mod variables;

/// suggestWidget.ts: 12 rows show, 430px wide, the large corner radius.
const MAX_VISIBLE: usize = 12;
const LLDB_ROW: f32 = 22.;
const WIDTH: f32 = 430.;
const RADIUS: f32 = 8.;
/// `CompletionItemKind.Text`, the kind of a history suggestion.
const KIND_TEXT: u64 = 18;

pub(in crate::workbench) struct ReplSuggest {
    /// The matching items, best first.
    items: Vec<ReplItem>,
    selected: usize,
    top: usize,
    navigated: bool,
    request: Rc<Request>,
    variables: variables::Variables,
    _blur: Option<Subscription>,
}

/// LLDB may reuse the same frame id and child handles after a step.
struct Request {
    focus: DebugFocus,
    handle: u32,
    revision: u64,
    state: State,
    text: String,
    selection: (usize, usize),
    lldb: Option<lldb::Query>,
}

impl Request {
    fn caret(&self) -> usize {
        self.lldb.as_ref().map_or(self.selection.1, |query| query.word.end)
    }

    fn same_frame(&self, wb: &Workbench, session: &Session) -> bool {
        self.focus == wb.debug.focus && self.handle == session.handle
            && self.revision == wb.debug_view.variables.revision && self.state == wb.debug.state()
            && self.lldb.is_some() == wb.lldb_session(session)
    }

    fn current(&self, wb: &Workbench, window: &Window) -> bool {
        let input = &wb.debug_console.input;
        wb.debug_console.input_focus.is_focused(window) && wb.debug_console_visible()
            && input.selection == self.selection && input.value == self.text
            && wb.repl_completions_session().is_some_and(|session| self.same_frame(wb, session))
    }
}

#[derive(Clone, Debug, PartialEq)]
struct ReplItem {
    /// A late adapter response may reorder rows between a mouse press and its release.
    id: u64,
    label: String,
    /// `CompletionItem.detail` as the label's description.
    description: Option<String>,
    kind: u64,
    insert_text: String,
    /// The chars of the input the item replaces.
    range: Range<usize>,
    /// `selectionStart` and `selectionLength` in `insert_text`, chars: selected after the insert (the snippet's
    /// placeholder upstream).
    selection: Option<Range<usize>>,
    filter_text: Option<String>,
    sort_text: Option<String>,
    matches: Matches,
    score: i32,
    makes_edit: bool,
}

impl ReplItem {
    fn new(label: &str, kind: &str, range: Range<usize>, description: Option<&str>) -> Self {
        Self {
            id: super::next_repl_id(), label: label.into(), description: description.map(str::to_owned), kind: kind_from_string(kind),
            insert_text: label.into(), range, selection: None, filter_text: None, sort_text: None, matches: Matches::new(), score: 0, makes_edit: true,
        }
    }
}

#[derive(Clone, Copy)]
enum SuggestCommand {
    Trigger,
    Retrigger,
    Accept,
    Hide,
    Select(isize, bool),
}

impl Workbench {
    /// The suggest commands run on the Debug Console input while it has the focus and the widget shows, else on the
    /// handlers registered before them.
    pub(in crate::workbench) fn register_repl_suggest_commands(&mut self) {
        let page = MAX_VISIBLE as isize - 1;
        let commands = [
            ("editor.action.triggerSuggest", SuggestCommand::Trigger),
            ("toggleSuggestionDetails", SuggestCommand::Retrigger),
            ("focusSuggestion", SuggestCommand::Retrigger),
            ("acceptSelectedSuggestion", SuggestCommand::Accept),
            ("acceptAlternativeSelectedSuggestion", SuggestCommand::Accept),
            ("hideSuggestWidget", SuggestCommand::Hide),
            ("selectNextSuggestion", SuggestCommand::Select(1, true)),
            ("selectPrevSuggestion", SuggestCommand::Select(-1, true)),
            ("selectNextPageSuggestion", SuggestCommand::Select(page, false)),
            ("selectPrevPageSuggestion", SuggestCommand::Select(-page, false)),
        ];
        for (id, command) in commands {
            let previous = self.commands.get(id);
            self.commands.register(id, move |workbench, args, window, cx| {
                let input_focused = workbench.debug_console.input_focus.is_focused(window);
                let showing = workbench.debug_console.suggest.is_some();
                let applies = input_focused && (id != "acceptAlternativeSelectedSuggestion" || workbench.lldb_input_active()) && match command {
                    SuggestCommand::Trigger => true,
                    SuggestCommand::Retrigger => workbench.debug.focused_session().is_some_and(|session| workbench.lldb_session(session)),
                    SuggestCommand::Hide => showing || workbench.debug_console.suggest_request.is_some(),
                    _ => showing,
                };
                if !applies {
                    return previous.as_ref().map_or_else(Outcome::done, |handler| handler(workbench, args, window, cx));
                }
                match command {
                    SuggestCommand::Trigger | SuggestCommand::Retrigger => workbench.request_repl_completions(cx),
                    SuggestCommand::Accept => workbench.accept_repl_suggestion(None, window, cx),
                    SuggestCommand::Hide => workbench.hide_repl_suggest(),
                    SuggestCommand::Select(delta, wrap) => {
                        let visible = workbench.repl_visible_rows();
                        let suggest = workbench.debug_console.suggest.as_mut().expect("checked above");
                        suggest.select(delta, wrap, visible);
                        if window.is_a11y_active() {
                            let label = suggest.items[suggest.selected].label.clone();
                            workbench.aria_status(&label);
                        }
                    }
                }
                workbench.notify_repl_suggest(cx);
                Outcome::done()
            });
        }
    }

    fn notify_repl_suggest(&self, cx: &mut Context<Self>) {
        let container = self.movable_view(super::REPL_VIEW_ID).map(|view| self.view_container(&view)).unwrap_or(super::DEBUG_PANEL_ID);
        self.notify_parts(&[CachedPart::Grid(self.container_location(container))], cx);
    }

    /// The keys the suggest keybindings read while the input has the focus.
    pub(in crate::workbench) fn repl_suggest_context(&self, context: &mut crate::contextkey::KeyContext) {
        let session = self.repl_completions_session();
        let lldb = session.is_some_and(|session| self.lldb_session(session));
        context.insert("editorHasCompletionItemProvider".into(), json!(session.is_some()));
        if lldb {
            // The editor behind the console can be read-only or have a suggest widget of its own.
            context.insert("editorReadonly".into(), json!(false));
            context.insert("suggestWidgetVisible".into(), json!(self.debug_console.suggest_request.is_some()));
            context.insert("suggestWidgetHasFocusedSuggestion".into(), json!(false));
        }
        let Some(suggest) = &self.debug_console.suggest else { return };
        context.insert("suggestWidgetVisible".into(), json!(true));
        context.insert("suggestWidgetHasFocusedSuggestion".into(), json!(true));
        context.insert("suggestWidgetMultipleSuggestions".into(), json!(suggest.items.len() > 1));
        context.insert("suggestionMakesTextEdit".into(), json!(!lldb || suggest.items[suggest.selected].makes_edit));
        let accept = match &suggest.request.lldb {
            Some(query) => suggest.navigated || query.accept_on_enter,
            None => self.setting("debug.console.acceptSuggestionOnEnter") == "on",
        };
        context.insert("acceptSuggestionOnEnter".into(), json!(accept));
        // repl.ts `setHistoryNavigationEnablement(false)`: Up and Down move in the widget.
        context.insert("historyNavigationForwardsEnabled".into(), json!(false));
        context.insert("historyNavigationBackwardsEnabled".into(), json!(false));
    }

    /// After a word or trigger character, requery at the new caret. LLDB also completes
    /// the argument following a command, even when its adapter does not advertise triggers.
    pub(in crate::workbench) fn update_repl_suggest(&mut self, typed: Option<char>, cx: &mut Context<Self>) {
        let Some(session) = self.repl_completions_session() else { return self.hide_repl_suggest() };
        let input = &self.debug_console.input;
        let caret = input.selection.1;
        let before = caret.checked_sub(1).and_then(|previous| input.value.chars().nth(previous));
        let lldb = self.lldb_session(session);
        let continues = before.is_some_and(|ch| {
            is_word_char(ch) || (lldb && matches!(ch, '.' | ' ' | '>' | '-'))
                || session.capabilities["completionTriggerCharacters"].as_array().map_or(ch == '.', |triggers| triggers.iter().any(|trigger| trigger.as_str().and_then(|s| s.chars().next()) == Some(ch)))
        });
        let open = self.debug_console.suggest.is_some() || self.debug_console.suggest_request.is_some();
        if continues && (open || typed == before) && input.selection.0 == caret {
            self.request_repl_completions(cx);
        } else {
            self.hide_repl_suggest();
        }
    }

    pub(in crate::workbench) fn hide_repl_suggest(&mut self) {
        self.debug_console.suggest = None;
        self.debug_console.suggest_request = None;
    }

    fn repl_completions_session(&self) -> Option<&Session> {
        if !self.repl_writable() || self.debug_console.input_view.marked.is_some() {
            return None;
        }
        let session = self.debug.focused_session()?;
        let enabled = if self.lldb_session(session) {
            self.debug_console_visible()
        } else {
            session.capabilities["supportsCompletionsRequest"] == true
        };
        (enabled && !session.terminated).then_some(session)
    }

    fn repl_history_items(&self, request: &Request) -> Vec<ReplItem> {
        if self.setting("debug.console.historySuggestions") == false {
            return Vec::new();
        }
        history_items(request, self.debug_console.history.elements())
    }

    fn add_repl_items(&mut self, request: &Rc<Request>, items: Vec<ReplItem>) -> bool {
        if items.is_empty() {
            return false;
        }
        let mut additions = rank(items, request);
        if additions.is_empty() {
            return false;
        }
        let mut old = self.debug_console.suggest.take();
        let selected = old.as_ref().filter(|old| old.navigated).map(|old| old.items[old.selected].id);
        let mut merged = old.as_mut().map(|old| std::mem::take(&mut old.items)).unwrap_or_default();
        let count = merged.len();
        merged.append(&mut additions);
        if request.lldb.is_some() {
            let mut seen = HashSet::new();
            merged.retain(|item| seen.insert((item.range.clone(), item.insert_text.trim_end().to_owned())));
        }
        let changed = merged.len() != count;
        sort_items(&mut merged, request.lldb.is_some());
        let mut suggest = old.unwrap_or_else(|| ReplSuggest {
            request: request.clone(), items: Vec::new(), selected: 0, top: 0, navigated: false, variables: variables::Variables::default(), _blur: None,
        });
        suggest.items = merged;
        if let Some(selected) = selected {
            suggest.selected = suggest.items.iter().position(|item| item.id == selected).unwrap_or_default();
            suggest.select(0, false, self.repl_visible_rows());
        }
        self.debug_console.suggest = Some(suggest);
        changed
    }

    /// A commit edits the draft, including the selection, and never executes it.
    fn accept_repl_suggestion(&mut self, id: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(suggest) = &self.debug_console.suggest else { return };
        let item = match id {
            Some(id) => suggest.items.iter().find(|item| item.id == id),
            None => suggest.items.get(suggest.selected),
        };
        let Some(item) = item else { return };
        if !suggest.request.current(self, window) || !item.makes_edit {
            return self.hide_repl_suggest();
        }
        let input = &mut self.debug_console.input;
        input.insert(Some(item.range.clone()), &item.insert_text);
        if let Some(selection) = &item.selection {
            input.select(item.range.start + selection.start, item.range.start + selection.end);
        }
        self.hide_repl_suggest();
        self.debug_console.input_view.reveal_caret();
        self.blink_caret(InputId::DebugConsole, window, cx);
    }

    fn repl_visible_rows(&self) -> usize {
        if !self.debug.focused_session().is_some_and(|session| self.lldb_session(session)) {
            return MAX_VISIBLE;
        }
        let available = f32::from(self.scrollable_handle("repl-tree").bounds().size.height);
        (((available - 10.) / LLDB_ROW) as usize).saturating_sub(1).clamp(1, MAX_VISIBLE)
    }

    /// The widget above the input, at the caret, while the input has the focus.
    pub(in crate::workbench) fn repl_suggest_widget(&self, text_left: f32, input_height: f32, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        let console = &self.debug_console;
        let suggest = console.suggest.as_ref().filter(|suggest| suggest.request.current(self, window))?;
        let lldb = suggest.request.lldb.is_some();
        let left = text_left + console.input_view.x_of_char(&console.input.value, console.input.selection.1);
        let size = self.scrollable_handle("repl-tree").bounds().size;
        let available = f32::from(size.width) - 18.;
        let (left, width) = if available > 0. && lldb {
            let width = WIDTH.min(available);
            (left.clamp(0., available - width), width)
        } else {
            (left, WIDTH)
        };
        let visible = self.repl_visible_rows();
        let row_height = if lldb { LLDB_ROW } else { (12_f32 * 1.4).round() };
        let status = !lldb || f32::from(size.height) >= 2. * LLDB_ROW + 10.;
        let top = if lldb { suggest.visible_start(visible) } else { suggest.top };
        let rows = suggest.items.iter().enumerate().skip(top).take(visible).map(|(index, item)| {
            let selected = index == suggest.selected;
            let (foreground, highlight) = match selected {
                true => (self.color("editorSuggestWidget.selectedForeground"), self.color("editorSuggestWidget.focusHighlightForeground")),
                false => (self.color("editorSuggestWidget.foreground"), self.color("editorSuggestWidget.highlightForeground")),
            };
            let (codicon, icon_color) = completion_kind_icon(item.kind);
            let icon_color = match (selected, icon_color) {
                (true, _) => self.theme.color("editorSuggestWidget.selectedIconForeground").unwrap_or(foreground),
                (false, Some(key)) => self.foreground_or(key),
                (false, None) => foreground,
            };
            let id = item.id;
            div()
                .id(("repl-suggest", id))
                .debug_selector(move || format!("repl-suggest-row-{index}"))
                .role(gpui::Role::ListBoxOption)
                .aria_selected(selected)
                .when(window.is_a11y_active(), |row| row.aria_label(item.label.clone()).when_some(item.description.clone(), |row, detail| row.aria_description(detail)))
                .when(selected, |row| row.aria_active_descendant())
                .when(lldb, |row| row.rounded(px(4.)).mx(px(3.)))
                .when(!selected, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
                .h(px(row_height))
                .pl(px(2.))
                .pr(px(10.))
                .flex()
                .items_center()
                .whitespace_nowrap()
                .overflow_hidden()
                .cursor_pointer()
                .text_color(foreground)
                .when(selected, |row| row.bg(self.color("editorSuggestWidget.selectedBackground"))
                    .when_some(self.theme.color("editorSuggestWidget.focusOutline"), |row, color| row.border_1().border_color(color)))
                .child(div().flex_none().mr(px(4.)).child(self.icon(codicon, 16., 16., icon_color)))
                .child(highlighted(&item.label, &item.matches, highlight).flex_shrink(1.))
                .children(item.description.as_ref().map(|description| div().ml_auto().pl(px(8.)).flex_shrink(4.).min_w_0()
                    .when(lldb, |detail| detail.text_size(px(11.))).opacity(0.78).truncate().child(description.clone())))
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, _, cx| cx.stop_propagation()))
                .on_click(cx.listener(move |workbench, _, window, cx| {
                    cx.stop_propagation();
                    workbench.accept_repl_suggestion(Some(id), window, cx);
                    workbench.notify_repl_suggest(cx);
                }))
        });
        Some(
            div()
                .id("repl-suggest-widget")
                .role(gpui::Role::ListBox)
                .when(window.is_a11y_active(), |widget| widget.aria_label(crate::nls::localize_key(Some("vs/editor/contrib/suggest/browser/suggestWidget#suggest"), "Suggest").into_owned()))
                .occlude()
                .when(lldb, |widget| widget.py(px(3.)))
                .debug_selector(|| "repl-suggest-widget".into())
                .absolute()
                .when(lldb, |widget| widget.bottom(gpui::relative(1.)).mb(px(4.)))
                .when(!lldb, |widget| widget.bottom(px(input_height)))
                .left(px(left))
                .w(px(width))
                .rounded(px(RADIUS))
                .overflow_hidden()
                .when_some(self.theme.color("editorSuggestWidget.border"), |widget, border| widget.border_1().border_color(border))
                .bg(self.color("editorSuggestWidget.background"))
                .shadow(vec![gpui::BoxShadow { color: self.color("widget.shadow").into(), offset: gpui::point(px(0.), px(2.)), blur_radius: px(8.), spread_radius: px(0.), inset: false }])
                .on_scroll(cx.listener(move |workbench, event: &ScrollEvent, window, cx| {
                    let Some(suggest) = &mut workbench.debug_console.suggest else { return };
                    let delta = f32::from(event.delta.pixel_delta(window.line_height()).y);
                    let rows = (-delta / row_height).round() as isize;
                    let current = if lldb { suggest.visible_start(visible) } else { suggest.top };
                    let top = current.saturating_add_signed(rows).min(suggest.items.len().saturating_sub(visible));
                    cx.stop_propagation();
                    if top != current {
                        suggest.top = top;
                        if lldb {
                            suggest.selected = suggest.selected.clamp(top, top + visible - 1);
                        }
                        workbench.notify_repl_suggest(cx);
                    }
                }))
                .children(rows)
                // repl.ts `options.suggest = { showStatusBar: true }`.
                .when(status, |widget| widget.child(if lldb {
                    self.lldb_suggest_status(suggest, width, window, cx)
                } else {
                    self.suggest_status_bar(12., row_height, window, cx)
                })),
        )
    }

    fn lldb_suggest_status(&self, suggest: &ReplSuggest, width: f32, window: &Window, cx: &mut Context<Self>) -> Div {
        use crate::keybindings::{Chord, parse_keybinding};
        use std::sync::LazyLock;
        static KEYS: LazyLock<[Chord; 3]> = LazyLock::new(|| ["tab", "enter", "shift+enter"].map(|s| parse_keybinding(s)[0]));
        let context = self.key_context(window);
        let [tab, enter, newline] = KEYS.map(|key| self.keybindings.resolver.single_key_command(&context, key));
        let inserts = |command| matches!(command, Some("acceptSelectedSuggestion" | "acceptAlternativeSelectedSuggestion"));
        let insert_key = match (inserts(tab), inserts(enter)) {
            (true, true) if width > 240. => "Tab / Enter",
            (true, _) => "Tab",
            (_, true) => "Enter",
            _ => "",
        };
        let draft = &suggest.request.text;
        let submit = if enter != Some("repl.action.acceptInput") || draft.trim().is_empty() {
            None
        } else if self.debug.focused_session().is_some_and(|s| super::lldb::block_command(s, draft)) {
            (!draft.contains('\n')).then_some("Start Block")
        } else if draft.contains('\n') {
            Some("Run Block")
        } else {
            Some("Run")
        };
        let ink = self.foreground_or("editorSuggestWidget.foreground");
        let hint = |key: &'static str, title: &'static str| {
            div().flex().flex_none().items_center().gap(px(5.))
                .when(!key.is_empty(), |hint| hint.child(div().text_color(ink).font_weight(gpui::FontWeight::SEMIBOLD).child(key)))
                .child(title)
        };
        let selected = &suggest.items[suggest.selected];
        let id = selected.id;
        let border = self.color("editorSuggestWidget.border");
        let hover = self.color("list.hoverBackground");
        div().debug_selector(|| "suggest-status-bar".into()).h(px(LLDB_ROW)).w_full().flex_none().flex().items_center()
            .px(px(7.)).gap(px(13.)).border_t_1().border_color(border).whitespace_nowrap().overflow_hidden()
            .text_size(px(10.5)).text_color(self.foreground_or("descriptionForeground"))
            .when(selected.makes_edit, |bar| {
                bar.child(hint(insert_key, "Insert").id("lldb-complete").debug_selector(move || format!("lldb-insert-{insert_key}"))
                    .role(gpui::Role::Button).aria_label("Insert Suggestion").cursor_pointer().rounded(px(4.)).px(px(3.))
                    .hover(move |item| item.bg(hover))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(move |wb, _, window, cx| {
                        cx.stop_propagation();
                        wb.accept_repl_suggestion(Some(id), window, cx);
                        wb.notify_repl_suggest(cx);
                    })))
            })
            .when_some(submit.filter(|_| width >= 265.), |bar, label| {
                bar.child(hint("Enter", label).debug_selector(move || format!("lldb-enter-{label}")))
            })
            .when(newline == Some(super::lldb::NEW_LINE) && width >= if submit.is_some() { 400. } else { 340. },
                |bar| bar.child(hint("Shift+Enter", "New Line")))
            .when(width >= 178., |bar| bar.child(div().ml_auto().child(format!("{} / {}", suggest.selected + 1, suggest.items.len()))))
    }
}

impl ReplSuggest {
    // The input can grow or the panel can shrink between keystrokes. Keep the pending
    // Tab target visible without treating a resize as explicit keyboard navigation.
    fn visible_start(&self, visible: usize) -> usize {
        let last_start = self.items.len().saturating_sub(visible);
        self.top.min(last_start).clamp((self.selected + 1).saturating_sub(visible), self.selected)
    }

    /// `selectNext`/`selectPrevious` wrap around the ends; the page moves stop at them.
    fn select(&mut self, delta: isize, wrap: bool, visible: usize) {
        self.navigated = true;
        let delta = if wrap { delta } else { delta.signum() * visible.saturating_sub(1).max(1) as isize };
        let count = self.items.len() as isize;
        let target = self.selected as isize + delta;
        self.selected = if wrap { target.rem_euclid(count) } else { target.clamp(0, count - 1) } as usize;
        self.top = self.visible_start(visible);
    }
}

/// wordCharacters of the default word definition: what continues a quick suggestion.
fn is_word_char(char: char) -> bool {
    char.is_alphanumeric() || char == '_' || char == '$'
}

/// repl.ts `provideCompletionItems`: adapter targets before prefix filtering.
fn adapter_items(request: &Request, targets: &[Value]) -> Vec<ReplItem> {
    let text = &request.text;
    let caret = request.caret();
    let mut items = Vec::new();
    for target in targets {
        let Some(label) = target["label"].as_str().filter(|label| !label.is_empty()) else { continue };
        let (start, length) = (target["start"].as_u64(), target["length"].as_u64());
        let Some(range) = completion_range(text, caret, start, length) else { continue };
        let kind = target["type"].as_str();
        let detail = target["detail"].as_str().filter(|detail| !detail.is_empty());
        let mut item = ReplItem::new(label, kind.unwrap_or("property"), range, detail);
        let insertion = target["text"].as_str().filter(|text| !text.is_empty());
        if let Some(insertion) = insertion {
            item.insert_text = insertion.into();
        }
        if let Some(query) = &request.lldb {
            query.adapt(&mut item, start.is_some() || length.unwrap_or(0) > 0, insertion.is_some(), kind.is_some());
        }
        // A `selectionStart` makes the item a snippet whose placeholder is the selection (#90974).
        item.selection = target["selectionStart"].as_u64().map(|start| {
            completion_selection(&item.insert_text, start, target["selectionLength"].as_u64().unwrap_or(0))
        });
        if let (Some(start), Some(length)) = (start, length) && start > 0 && length > 0 {
            let end = crate::editor::char_column(text, start.saturating_add(length) as usize);
            let replaced: String = text.chars().skip(item.range.start).take(end.saturating_sub(item.range.start)).collect();
            item.filter_text = Some(format!("{replaced}{label}"));
        }
        item.sort_text = target["sortText"].as_str().map(str::to_owned);
        items.push(item);
    }
    items
}

fn history_items(request: &Request, history: &[String]) -> Vec<ReplItem> {
    let mut items = Vec::new();
    // A whole history entry would duplicate the suffix while editing the middle of a block.
    if request.lldb.is_some() && request.caret() != request.text.chars().count() {
        return items;
    }
    let digits = history.len().to_string().len();
    for (index, entry) in history.iter().enumerate() {
        if request.lldb.is_some() && entry == &request.text {
            continue;
        }
        let Some((insert_text, range)) = history_completion(&request.text, request.caret(), entry) else { continue };
        items.push(ReplItem {
            id: super::next_repl_id(),
            label: if request.lldb.is_some() { entry.replace('\n', "⏎") } else { entry.clone() },
            description: None,
            kind: KIND_TEXT,
            filter_text: Some(insert_text.clone()),
            insert_text,
            range,
            selection: None,
            sort_text: Some(format!("ZZZ{:0>digits$}", history.len() - index)),
            matches: Matches::new(),
            score: 0,
            makes_edit: true,
        });
    }
    items
}

/// CompletionModel: each item's word runs from its range's start to the caret and must `fuzzyScore` its filter text
/// (the label without one); best score first, then `sortText`, then the label.
fn rank(items: Vec<ReplItem>, request: &Request) -> Vec<ReplItem> {
    let caret = request.caret();
    let mut ranked = Vec::new();
    for mut item in items {
        let word = match &request.lldb {
            Some(query) if item.range.start == query.word.start => std::borrow::Cow::Borrowed(query.prefix.as_str()),
            _ => std::borrow::Cow::Owned(request.text.chars().skip(item.range.start).take(caret.saturating_sub(item.range.start)).collect::<String>()),
        };
        if request.lldb.is_some() {
            item.range.end = item.range.end.max(request.selection.0.max(request.selection.1));
            item.makes_edit = item.range.end != caret || item.selection.is_some() || item.insert_text != word.as_ref();
        }
        item.label.retain(|ch| !matches!(ch, '\r' | '\n'));
        if let Some(detail) = &mut item.description {
            detail.truncate(detail.find(['\r', '\n']).unwrap_or(detail.len()));
        }
        if !word.is_empty() {
            let word_low = word.to_lowercase();
            let filter = item.filter_text.as_ref().unwrap_or(&item.label);
            let Some(score) = fuzzy_score(&word, &word_low, 0, filter, &filter.to_lowercase(), 0, FuzzyScoreOptions::default()) else { continue };
            item.score = score.score;
            // The highlights are the label's, scored again when the filter text differs.
            item.matches = match filter == &item.label {
                true => create_matches(Some(&score)),
                false => create_matches(fuzzy_score(&word, &word_low, 0, &item.label, &item.label.to_lowercase(), 0, FuzzyScoreOptions::default()).as_ref()),
            };
        }
        ranked.push(item);
    }
    ranked
}

fn sort_items(ranked: &mut [ReplItem], lldb: bool) {
    if lldb {
        ranked.sort_by_cached_key(|item| {
            let history = item.sort_text.as_deref().is_some_and(|key| key.starts_with("ZZZ"));
            (item.makes_edit, history, std::cmp::Reverse(item.score), item.sort_text.as_deref().unwrap_or(&item.label).to_lowercase())
        });
        return;
    }
    ranked.sort_by(|a, b| {
        let sort_text = match (&a.sort_text, &b.sort_text) {
            (Some(a), Some(b)) => a.to_lowercase().cmp(&b.to_lowercase()),
            _ => std::cmp::Ordering::Equal,
        };
        b.score.cmp(&a.score).then(sort_text).then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
    });
}

#[cfg(test)]
mod tests;
