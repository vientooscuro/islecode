//! The search box and active field share the workbench IME, clipboard, selection and undo stack.
//! An uncommitted editor remains a working copy, including when the field fails validation.
use super::super::design::{CONTROL, EDGE, FieldLook, PANEL_RADIUS, SMALL, TIGHT};
use super::{FieldEdit, Layout, View, Workbench};
use crate::{
    input_box::InputBox,
    workbench::{
        dialog_view::ShownInput,
        input_box_view::{InputId, InputLook, InputView},
        ozma::model,
    },
};
use gpui::{AnyElement, ClickEvent, Context, Keystroke, Role, Window, div, prelude::*, px};

pub(in crate::workbench::ozma) struct TextEdit {
    target: FieldEdit,
    original: String,
    multiline: bool,
    nullable: bool,
    inline: bool,
    expanded: bool,
    pub(super) source: Option<super::source::Source>,
    pub(super) note: Option<super::note::Note>,
}

impl TextEdit {
    fn text<'a>(&'a self, input: &'a InputBox) -> &'a str {
        self.note.as_ref().map_or(input.value.as_str(), |n| n.markdown())
    }
}

impl View {
    pub(in crate::workbench::ozma) fn composing_comment(&self) -> bool {
        self.text_edit.as_ref().is_some_and(|edit| self.composing_in(edit.target.scope))
    }

    pub(in crate::workbench::ozma) fn composing_in(&self, scope: usize) -> bool {
        self.layout_at(scope) == Layout::Timeline
            && self.detail_at(scope).is_none()
            && self.text_edit.as_ref().is_some_and(|edit| edit.target.row.is_none() && edit.target.scope == scope)
    }

    pub(in crate::workbench::ozma) fn editing(&self, scope: usize, row: usize, col: usize) -> bool {
        self.text_edit
            .as_ref()
            .is_some_and(|edit| edit.inline && edit.target.scope == scope && edit.target.row == Some(row) && edit.target.col == col)
    }

    /// The field is being typed into where the form draws it.
    pub(in crate::workbench::ozma) fn edits_field(&self, scope: usize, row: usize, col: usize) -> bool {
        self.draws_as_form(scope) && (self.editing(scope, row, col) || self.note_at(scope, row, col).is_some())
    }

    pub(in crate::workbench::ozma) fn draws_as_form(&self, scope: usize) -> bool {
        self.design.native() && (self.detail_at(scope).is_some() || self.layout_at(scope) == Layout::Form)
    }

    pub(in crate::workbench::ozma) fn edits_in_place(&self) -> bool {
        self.text_edit.as_ref().and_then(|e| Some((e.target.scope, e.target.row?, e.target.col)))
            .is_some_and(|(scope, row, col)| self.edits_field(scope, row, col))
    }

    pub(in crate::workbench::ozma) fn expanded_note(&self) -> bool {
        self.text_edit.as_ref().is_some_and(|e| e.expanded && e.note.is_some())
    }

    pub(in crate::workbench::ozma) fn inline_note(&self) -> bool {
        self.text_edit.as_ref().is_some_and(|e| {
            e.note.is_some() && !e.expanded && e.target.row.is_some() && (self.layout_at(e.target.scope) == Layout::Form || self.detail_at(e.target.scope).is_some())
        })
    }

    pub(super) fn note_at(&self, scope: usize, row: usize, col: usize) -> Option<&super::note::Note> {
        let edit = self.text_edit.as_ref()?;
        if edit.target.scope != scope || edit.target.row != Some(row) || edit.target.col != col || !self.inline_note() {
            return None;
        }
        edit.note.as_ref()
    }

    pub(super) fn form_note_height(&self) -> Option<f32> {
        let edit = self.text_edit.as_ref().filter(|_| self.inline_note())?;
        let note = edit.note.as_ref()?;
        if note.previewing() || note.accessory_height() > 0. {
            return None;
        }
        let target = &edit.target;
        let model = self.model_at(target.scope)?;
        Some(model.note_control_height(target.row?, target.col))
    }

    pub(in crate::workbench::ozma) fn note_height(&self, window: &Window) -> f32 {
        let available = f32::from(window.viewport_size().height);
        if self.expanded_note() {
            let narrow = window.viewport_size().width < px(800.);
            let note = self.text_edit.as_ref().and_then(|e| e.note.as_ref());
            let editor = available - if narrow { 284. } else { 242. } - note.map_or(0., |n| n.accessory_height());
            if narrow && note.is_some_and(|n| n.previewing()) {
                ((editor - 8.) * 0.5).max(90.)
            } else {
                editor.max(148.)
            }
        } else {
            (available * 0.34).clamp(148., 336.)
        }
    }

    pub(in crate::workbench::ozma) fn remeasure_note(&self) {
        if let Some(edit) = self.text_edit.as_ref().filter(|e| e.note.is_some()) {
            let scope = edit.target.scope;
            if self.model_at(scope).is_some() {
                self.grid_at(scope).forms.remeasure();
                self.remeasure_ancestors(scope);
            }
        }
    }

    pub(in crate::workbench) fn input_id(&self) -> InputId {
        InputId::Ozma(self.tab, self.text_edit.as_ref().is_some_and(|e| e.multiline))
    }

    pub(in crate::workbench::ozma) fn draft_input(&self) -> Option<super::super::tabs::DraftInput<&str>> {
        let edit = self.text_edit.as_ref()?;
        Some((edit.target.scope, edit.target.row, edit.target.col, edit.text(&self.input.input)))
    }

    pub(in crate::workbench::ozma) fn text_dirty(&self) -> bool {
        self.text_edit.as_ref().is_some_and(|edit| match &edit.note {
            Some(note) => note.differs_from_initial(&edit.original),
            None => edit.original != self.input.input.value,
        })
    }

    pub(in crate::workbench::ozma) fn reset_input(&mut self) {
        self.remeasure_note();
        self.text_edit = None;
        self.input.view = InputView::default();
        if self.search.scope != 0 && self.model_at(self.search.scope).is_none() {
            self.search.scope = 0;
        }
        self.input.input = InputBox::default();
        let filter = match self.filters.as_ref().filter(|e| e.open && e.input.is_none()) {
            Some(editor) => editor.find.clone(),
            None if self.layout == Layout::Menu && self.search.scope == 0 => self.menu.find.clone(),
            None => self.grid_at(self.search.scope).filter.clone(),
        };
        self.input.input.set_value(filter);
    }

    pub(super) fn begin_input(
        &mut self,
        target: FieldEdit,
        languages: &crate::languages::Languages,
        theme: &crate::theme::Theme,
        window: &mut Window,
        cx: &mut Context<Workbench>,
    ) {
        let Some(model) = self.model_at(target.scope) else { return };
        let FieldEdit { row, col, .. } = target;
        let Some(cell) = model.field_cell(row, col) else { return };
        let original = row.map(|r| model.input(r, col)).unwrap_or_default();
        let attr = row.map(|r| model.attr(r, col, "text_type")).unwrap_or(&model.column_attrs[col]["text_type"]);
        let multiline =
            matches!(attr.as_str(), Some("markdown" | "multiline" | "wysiwyg" | "codeeditor")) || cell.kind["type"] == "json" || original.contains('\n') || row.is_none();
        let language = match attr.as_str() {
            Some("codeeditor") => Some(
                row.map(|r| model.attr(r, col, "language"))
                    .unwrap_or(&model.column_attrs[col]["language"])
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("sql"),
            ),
            Some("markdown" | "wysiwyg") => Some("markdown"),
            _ if cell.kind["type"] == "json" => Some("json"),
            _ => None,
        };
        let mut input = InputBox::new(original.clone());
        let note = matches!(attr.as_str(), Some("markdown" | "wysiwyg")).then(|| super::note::Note::new(&mut input, attr == "wysiwyg"));
        let mut source = language.and_then(|lang| super::source::Source::new(languages, lang));
        if let Some(code) = &mut source
            && !note.as_ref().is_some_and(|n| n.visual())
        {
            code.update(&original, theme);
        }
        let nullable = cell.nullable && row.is_some();
        let in_form = self.draws_as_form(target.scope) && note.is_none();
        let inline = row.is_some() && (!multiline || in_form) && (self.detail_at(target.scope).is_some() || matches!(self.layout_at(target.scope), Layout::Table | Layout::Form));
        self.input.view = InputView::default();
        self.input.input = input;
        if !multiline {
            self.input.input.select_all();
        }
        self.text_edit = Some(TextEdit {
            source,
            note,
            target,
            original,
            multiline,
            nullable,
            inline,
            expanded: false,
        });
        self.remeasure_note();
        self.status.clear();
        window.focus(&self.input.focus, cx);
        cx.notify();
    }

    pub(in crate::workbench::ozma) fn apply_input(&mut self, null: bool, cx: &mut Context<Workbench>) -> bool {
        if self.input.view.marked.is_some() {
            return false;
        }
        self.remeasure_note();
        let Some(edit) = self.text_edit.take() else { return true };
        let target = &edit.target;
        let Some(cell) = self.model_at(target.scope).and_then(|m| m.field_cell(target.row, target.col)) else {
            self.text_edit = Some(edit);
            return false;
        };
        let text = edit.text(&self.input.input);
        if self.layout_at(target.scope) == Layout::Timeline && target.row.is_none() && text.trim().is_empty() {
            self.text_edit = Some(edit);
            self.status = "Write a comment before sending.".into();
            return false;
        }
        if !null && edit.original == text && target.row.is_some() {
            self.reset_input();
            self.status.clear();
            return true;
        }
        let result = if !self.matches(&target.ticket) || !self.can_edit_at(target.scope) {
            Err("The view has changed. Reopen this field.".to_owned())
        } else if let Some(row) = target.row
            && let Err(message) = self.guard_related(target.scope, row, target.col)
        {
            Err(message)
        } else if let Some(row) = target.row {
            let text = (!null).then(|| text.to_owned());
            self.model_at_mut(target.scope)
                .unwrap()
                .edit(row, target.col, text.as_deref())
                .map(|()| self.changed_at(target.scope, [(row, Some(target.col))], cx))
        } else {
            model::parse_value(&cell.kind, text).and_then(|v| self.commit_field(target, v, None, cx))
        };
        match result {
            Ok(()) => {
                self.reset_input();
                true
            }
            Err(message) => {
                self.status = message;
                self.text_edit = Some(edit);
                false
            }
        }
    }
}

impl Workbench {
    pub(in crate::workbench) fn recolor_ozma_input(&mut self) {
        for view in self.ozma.iter_mut() {
            let Some(edit) = view.text_edit.as_mut() else { continue };
            let Some(source) = edit.source.as_mut() else { continue };
            source.invalidate();
            if !edit.note.as_ref().is_some_and(|n| n.visual()) {
                source.update(&view.input.input.value, &self.theme);
            }
        }
    }

    pub(in crate::workbench) fn commit_ozma_search_composition(&mut self, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut().filter(|v| v.text_edit.is_none() && v.picker.is_none() && v.selection.is_none()) {
            if view.filters_open() {
                view.argument_text_changed(cx);
            } else {
                view.search_changed(cx);
            }
            cx.notify();
        }
    }

    pub(in crate::workbench) fn edit_ozma_input(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut() {
            let failed_query = view.picker.as_ref().filter(|p| p.error.is_some()).map(|_| view.input.input.value.clone());
            if let Some(note) = view.text_edit.as_mut().and_then(|edit| edit.note.as_mut()) {
                let changed = note.edit(&mut view.input.input, edit);
                view.input.view.reveal_caret();
                if changed
                    && !note.visual()
                    && let Some(code) = view.text_edit.as_mut().and_then(|e| e.source.as_mut())
                {
                    code.update(&view.input.input.value, &self.theme);
                }
            } else {
                edit(&mut view.input.input);
                if let Some(code) = view.text_edit.as_mut().and_then(|e| e.source.as_mut()) {
                    code.update(&view.input.input.value, &self.theme);
                }
            }
            if let Some(picker) = &mut view.picker {
                if failed_query.as_ref() != Some(&view.input.input.value) {
                    picker.input_changed(&view.input.input.value);
                }
            } else if let Some(selection) = &mut view.selection {
                selection.filter(&view.input.input.value);
            } else if view.filters_open() {
                view.argument_text_changed(cx);
            } else if view.text_edit.is_none() {
                view.search_changed(cx);
            }
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_send_comment(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.composing_comment()) else { return };
        let send = view.composing_in(0) && !view.models().any(model::Model::dirty);
        self.ozma_finish_input(Some(false), window, cx);
        if send && self.ozma.as_ref().is_some_and(|v| v.idle() && v.detail.is_none() && v.dirty()) {
            self.ozma_submit(None, cx);
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_finish_input(&mut self, apply: Option<bool>, window: &mut Window, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let Some(view) = self.ozma.as_mut() else { return };
        if let Some(set_null) = apply {
            if !trusted || !view.apply_input(set_null, cx) {
                window.focus(&view.input.focus, cx);
                cx.notify();
                return;
            }
        } else {
            view.status.clear();
            view.reset_input();
        }
        if let Some(range) = view.range_focus() {
            window.focus(range, cx);
        } else {
            self.ozma_focus_field(window, cx);
        }
        cx.notify();
    }

    // Keyboard focus returns to the field that opened an editor or a popup, so Tab goes on from it.
    pub(in crate::workbench::ozma) fn ozma_focus_field(&self, window: &mut Window, cx: &mut Context<Self>) {
        let field = self.ozma.as_ref().filter(|view| view.field.is_some_and(|(scope, row, col)| {
            view.draws_as_form(scope) && view.model_at(scope).is_some_and(|m| row < m.rows.len() && view.writable_form_field(m, row, col, false))
        }));
        window.focus(field.map_or(&self.editor_focus, |view| &view.field_focus), cx);
    }

    fn ozma_tab_field(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let Some(field) = view.field else { return };
        if !view.apply_input(false, cx) {
            window.focus(&view.input.focus, cx);
            cx.notify();
            return;
        }
        let (scope, row, _) = field;
        if let Some(col) = view.next_field(field, back) {
            view.field = Some((scope, row, col));
            let typed = view.model_at(scope).is_some_and(|m| matches!(m.rows[row][col].kind["type"].as_str(), Some("string" | "int" | "decimal" | "uuid")));
            if typed {
                self.ozma_edit_at(scope, row, col, window, cx);
                return;
            }
        }
        self.ozma_focus_field(window, cx);
        cx.notify();
    }

    pub(in crate::workbench) fn ozma_input_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.workspace_trust.is_trusted() || self.ozma.as_ref().is_none_or(|v| !v.visible()) || self.quick_inputs.current().is_some() || !self.editors.active().is_some_and(|editor| editor.document().scheme == super::super::SCHEME) {
            return false;
        }
        if !self.editor_focus.is_focused(window) && !self.ozma.as_ref().is_some_and(|v| v.input.focus.is_focused(window) || v.focus.contains_focused(window, cx)) {
            return false;
        }
        if self.ozma.draining() || self.ozma_note_shortcut(key, window, cx) {
            return true;
        }
        if self.ozma.as_ref().is_some_and(|v| matches!(v.phase, super::super::Phase::Choosing(_))) {
            return self.ozma_choice_key(key, window, cx);
        }
        if self.ozma.as_ref().is_some_and(|v| v.inspector.is_some()) {
            return self.ozma_inspector_key(key, window, cx);
        }
        if self.ozma.as_ref().is_some_and(|v| v.picker.is_some()) {
            return self.ozma_option_key(key, window, cx);
        }
        if self.ozma.as_ref().is_some_and(|v| v.selection.is_some()) {
            return self.ozma_selection_key(&key.key, window, cx);
        }
        if self.ozma.as_ref().is_some_and(|v| v.calendar.is_some()) {
            return self.ozma_calendar_key(&key.key, cx);
        }
        if let Some(view) = self.ozma.as_mut().filter(|v| v.filters_open()) {
            if view.input.view.marked.is_some() {
                return false;
            }
            return self.ozma_filter_key(key, window, cx);
        }
        if self.ozma_range_key(key, window, cx) {
            window.prevent_default();
            return true;
        }
        if key.key == "escape"
            && let Some(view) = self.ozma.as_ref().filter(|v| v.idle() && v.input.view.marked.is_none())
            && !view.input.focus.is_focused(window)
            && let Some(scope) = view.expanded_scope()
        {
            self.ozma_escape_panel(scope, window, cx);
            return true;
        }
        if key.key == "escape"
            && key.modifiers == gpui::Modifiers::none()
            && let Some(view) = self.ozma.as_mut().filter(|v| v.windowed() && v.idle()
                && !v.input.focus.is_focused(window) && v.input.view.marked.is_none() && v.live.inflight.is_none())
        {
            if view.dismiss_modal_control() {
                window.focus(&self.editor_focus, cx);
                cx.notify();
            } else {
                self.ozma_close_modal(window, cx);
            }
            return true;
        }
        if self.ozma.as_ref().is_some_and(|v| v.parent.is_some())
            && key.key == "s"
            && (if cfg!(target_os = "macos") {
                key.modifiers.platform && !key.modifiers.control
            } else {
                key.modifiers.control && !key.modifiers.platform
            })
            && !key.modifiers.alt
            && !key.modifiers.shift
        {
            self.ozma_save_creation(cx);
            return true;
        }
        if self.ozma_menu_key(key, window, cx)
            || self.ozma_page_key(key, window, cx)
        {
            return true;
        }
        if key.key == "/"
            && !key.modifiers.control
            && !key.modifiers.platform
            && !key.modifiers.alt
            && let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.input.view.marked.is_none())
            && !view.input.focus.is_focused(window)
            && let Some(scope) = view.focused_range_scope(window)
                .or_else(|| view.expanded_scope())
                .or_else(|| self.editor_focus.is_focused(window).then_some(0))
        {
            let searched = view.layout_at(scope) == Layout::Table || scope == 0 && view.layout == Layout::Menu && view.menu_searchable();
            if view.detail_at(scope).is_some() || !searched || view.model_at(scope).is_none() {
                return false;
            }
            if view.search.scope != scope {
                view.search = Default::default();
                view.search.scope = scope;
                view.reset_input();
                view.resume_search(cx);
            }
            window.focus(&view.input.focus, cx);
            cx.notify();
            return true;
        }
        let Some(view) = self.ozma.as_ref().filter(|v| v.input.focus.is_focused(window) && v.input.view.marked.is_none()) else {
            return false;
        };
        match key.key.as_str() {
            "tab" if view.edits_in_place() && !view.inline_note() && !key.modifiers.alt && !key.modifiers.control && !key.modifiers.platform => {
                window.prevent_default();
                self.ozma_tab_field(key.modifiers.shift, window, cx);
            }
            "escape" if view.expanded_note() => self.ozma_toggle_note_size(window, cx),
            "escape" if view.text_edit.is_some() => self.ozma_finish_input(None, window, cx),
            "escape" if !view.input.input.value.is_empty() => {
                self.edit_ozma_input(|input| input.set_value(String::new()), cx);
                if self.workspace_trust.is_trusted() && let Some(view) = self.ozma.as_mut() {
                    view.submit_search();
                }
            }
            "enter" if view.text_edit.as_ref().is_some_and(|e| e.multiline) && !(key.modifiers.platform || key.modifiers.control) => return false,
            "enter" if view.composing_comment() => self.ozma_send_comment(window, cx),
            "enter" if view.text_edit.is_some() => self.ozma_finish_input(Some(false), window, cx),
            "enter" if self.workspace_trust.is_trusted() => {
                if let Some(view) = self.ozma.as_mut() {
                    view.submit_search();
                    cx.notify();
                }
            }
            "escape" => window.focus(&self.editor_focus, cx),
            _ => return false,
        }
        true
    }

    pub(in crate::workbench::ozma) fn ozma_toggle_note_size(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut().filter(|view| view.input.view.marked.is_none())
            && let Some(edit) = view.text_edit.as_mut().filter(|e| e.note.is_some())
        {
            edit.expanded = !edit.expanded;
            view.input.view.reveal_caret();
            view.remeasure_note();
            window.focus(&view.input.focus, cx);
            cx.notify();
        }
    }

    pub(in crate::workbench::ozma) fn ozma_note_at(&self, view: &View, scope: usize, row: usize, col: usize, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        Some(self.ozma_note_editor(view, scope, view.note_at(scope, row, col)?, window, cx))
    }

    // The workbench owns a single IME target. Inactive tables keep their own draft and
    // become the input target on click without creating competing GPUI input handlers.
    pub(in crate::workbench::ozma) fn ozma_search(&self, view: &View, model: &model::Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let scope = model.scope;
        let active = !view.filters_active() && view.text_edit.is_none() && view.picker.is_none() && view.selection.is_none();
        if active && view.search.scope == scope {
            return self.ozma_input_field(view, window, cx);
        }
        let p = self.ozma_palette();
        let draft = if view.layout_at(scope) == Layout::Menu { &view.menu.find } else { &view.grid_at(scope).filter };
        let id = model.ui_id(if active { "ozma-input" } else { "ozma-search-placeholder" });
        let selector = id.clone();
        div()
            .id(id)
            .debug_selector(move || selector.clone())
            .flex()
            .items_center()
            .flex_1()
            .min_w_0()
            .max_w(px(475.))
            .field_look(&p)
            .h(px(CONTROL))
            .gap(px(SMALL))
            .text_color(if draft.is_empty() { p.muted } else { p.text })
            .child(self.icon("search", 16., 14., p.muted))
            .child(div().min_w_0().truncate().child(if draft.is_empty() {
                view.search_placeholder(scope).to_owned()
            } else {
                draft.clone()
            }))
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, window, cx| {
                if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle() && v.model_at(scope).is_some() && v.input.view.marked.is_none()) {
                    view.search = Default::default();
                    view.search.scope = scope;
                    view.reset_input();
                    view.resume_search(cx);
                    window.focus(&view.input.focus, cx);
                    cx.notify();
                }
            }))
            .into_any_element()
    }

    pub(in crate::workbench::ozma) fn ozma_input_field(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let edit = view.text_edit.as_ref();
        let p = self.ozma_palette();
        let focused = view.input.focus.is_focused(window);
        let argument = view.argument_input();
        let search = edit.is_none() && !view.filters_open() && view.picker.is_none() && view.selection.is_none();
        let id = if search && let Some(model) = view.model_at(view.search.scope) {
            model.ui_id("ozma-input")
        } else {
            "ozma-input".to_owned()
        };
        let selector = id.clone();
        let look = InputLook {
            password: false,
            placeholder: if let Some(edit) = edit {
                let target = &edit.target;
                view.model_at(target.scope).and_then(|model| {
                    model.user_label(model.attr(target.row?, target.col, "placeholder")).map(str::to_owned)
                })
            } else if let Some(argument) = argument {
                model::label(&argument.attrs["placeholder"]).map(str::to_owned)
            } else if view.picker.as_ref().is_some_and(|p| p.is_reference()) {
                Some("Search, Paste an ID or QR Code".into())
            } else if view.picker.is_some() {
                Some("Search Options".into())
            } else if view.filters_open() {
                Some("Find a Filter".into())
            } else if search {
                Some(view.search_placeholder(view.search.scope).into())
            } else {
                Some("Search This Page".into())
            },
            focused,
        };
        let inline = view.design.native() && edit.is_some_and(|e| e.inline);
        let multiline = edit.is_some_and(|e| e.multiline);
        let rich = edit.and_then(|e| e.note.as_ref()).and_then(|note| note.styles(&p));
        let colors = edit.filter(|_| rich.is_none()).and_then(|e| e.source.as_ref()).map(|s| s.colors.clone());
        let (background, foreground) = if colors.is_some() {
            (self.color("editor.background"), Some(self.foreground_or("editor.foreground")))
        } else if rich.is_some() || !view.design.native() || !self.islands_design() || self.theme.kind.is_high_contrast() {
            (p.surface, Some(p.text))
        } else {
            (if focused { p.input_focused } else { p.input }, None)
        };
        div()
            .id(id)
            .debug_selector(move || selector.clone())
            .flex()
            .items_center()
            .min_w_0()
            .when(edit.is_none() && argument.is_none(), |d| d.flex_1().max_w(px(475.)).child(self.icon("search", 16., 14., p.muted)))
            .when(edit.is_some() || argument.is_some(), |d| d.w_full())
            .h(px(if view.composing_comment() {
                82.
            } else if edit.is_some_and(|e| e.note.is_some()) {
                view.note_height(window)
            } else if multiline {
                // An inline editor covers its preview exactly. A JSON value opens up.
                edit.filter(|e| e.inline).and_then(|e| view.model_at(e.target.scope)?.text_area_height(e.target.row?, e.target.col)).unwrap_or(142.)
            } else if inline || edit.is_none() {
                CONTROL
            } else {
                32.
            }))
            .when(view.form_note_height().is_some(), |d| d.h_full())
            .gap(px(SMALL))
            .field_look(&p)
            .py(px(3.))
            .when(edit.is_some() && !inline, |d| d.rounded(px(PANEL_RADIUS)))
            .when(edit.is_some(), |d| d.bg(background))
            .border_color(if view.edits_in_place() && !view.status.is_empty() {
                p.error_line
            } else if focused {
                p.focus_line
            } else {
                p.field_line
            })
            .when(colors.is_some(), |d| d.font_family("Menlo").text_size(px(13.)))
            .when(rich.is_some(), |d| d.text_size(px(14.)))
            .child(self.styled_input_text(view.input_id(), look, colors, rich, foreground, cx))
            .when(search && view.search.scope == 0 && !focused && view.grid.filter.is_empty(), |d| {
                d.child(div().rounded(px(4.)).px(px(6.)).text_color(p.muted).bg(p.header).child("/"))
            })
            .into_any_element()
    }

    pub(in crate::workbench::ozma) fn ozma_input(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let edit = view.text_edit.as_ref();
        let label = edit
            .and_then(|e| {
                let m = view.model_at(e.target.scope)?;
                m.columns
                    .get(e.target.col)
                    .map(String::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| m.column_info[e.target.col]["name"].as_str())
            })
            .unwrap_or("Field");
        let Some(edit) = edit else { return Some(self.ozma_input_field(view, window, cx)) };
        let hint = if edit.multiline {
            if cfg!(target_os = "macos") { "⌘↵" } else { "Ctrl+Enter" }
        } else {
            "↵"
        };
        let kind = view
            .model_at(edit.target.scope)
            .and_then(|m| {
                let col = edit.target.col;
                let cell = m.field_cell(edit.target.row, col)?;
                let attr = |key: &str| edit.target.row.map(|row| m.attr(row, col, key)).unwrap_or(&m.column_attrs[col][key]);
                Some(match attr("text_type").as_str() {
                    Some("codeeditor") => {
                        let lang = attr("language").as_str().filter(|s| !s.is_empty()).unwrap_or("sql");
                        self.languages.language_name(&lang.to_ascii_lowercase()).unwrap_or(lang).to_owned()
                    }
                    Some("markdown" | "wysiwyg") => {
                        if edit.note.as_ref().is_some_and(|n| n.visual()) {
                            "WYSIWYG".into()
                        } else {
                            "Markdown".into()
                        }
                    }
                    _ => cell.hint(),
                })
            })
            .unwrap_or_default();
        // Enter, Escape and a click elsewhere finish a line of text. A bar would only push the page down.
        let place = view.design.native() && !edit.expanded && (edit.inline || view.inline_note());
        if place && !edit.multiline {
            return None;
        }
        let p = self.ozma_palette();
        let caption = div().flex_1().truncate().when(place, |d| d.pr(px(SMALL)).text_color(p.muted)).child(format!("{label} · {kind}"));
        let mut bar = div().flex().items_center().gap(px(6.)).child(caption);
        if edit.note.is_some() {
            let (icon, caption) = if edit.expanded {
                ("screen-normal", "Restore Editor")
            } else {
                ("screen-full", "Expand Editor")
            };
            bar = bar.child(
                self.ozma_icon_button("ozma-note-expand", icon, caption, cx, |wb, w, cx| wb.ozma_toggle_note_size(w, cx))
                    .tooltip(self.title_tooltip(caption.to_owned())),
            );
        }
        if edit.nullable {
            bar = bar.child(self.ozma_button("ozma-null", "Set to NULL", false, cx, |wb, w, cx| wb.ozma_finish_input(Some(true), w, cx)));
        }
        bar = bar
            .child(self.ozma_button("ozma-cancel", "Cancel", false, cx, |wb, w, cx| wb.ozma_finish_input(None, w, cx)))
            .child(self.ozma_button("ozma-apply", format!("Apply  {hint}"), true, cx, |wb, w, cx| wb.ozma_finish_input(Some(false), w, cx)));
        let editor = div()
            .id("ozma-editor")
            .flex()
            .flex_col()
            .flex_none()
            .role(Role::Group)
            .gap(px(6.))
            .when(!place, |d| d.pb(px(6.)))
            // Over the page, so the text being edited stays where it was.
            .when(place, |d| {
                d.absolute().bottom(px(EDGE)).right(px(EDGE)).occlude().pl(px(EDGE)).pr(px(TIGHT)).py(px(TIGHT)).card_look(&p).shadow_lg()
            })
            .child(bar)
            .when(!edit.inline && !view.inline_note(), |d| {
                if let Some(note) = &edit.note {
                    d.child(self.ozma_note_editor(view, edit.target.scope, note, window, cx))
                } else {
                    d.child(self.ozma_input_field(view, window, cx))
                }
            })
            .into_any_element();
        Some(editor)
    }
}

pub(in crate::workbench::ozma) fn new_input(cx: &Context<Workbench>) -> ShownInput {
    ShownInput {
        input: InputBox::default(),
        view: InputView::default(),
        focus: cx.focus_handle().tab_stop(true),
    }
}
