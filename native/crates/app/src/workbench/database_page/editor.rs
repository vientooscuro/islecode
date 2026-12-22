//! The query editor of the Databases panel. It is the workbench's multiline input and not a code editor: its text is a
//! draft of the page, so it is no document, never dirty, and the extension host hears of it only in the page's messages.

use std::cell::{Cell, RefCell};

use gpui::{AnyElement, Context, Keystroke, Role, Window, div, prelude::*, px};

use super::state::{Mode, Session};
use super::{Colors, Content, DatabaseField, Page, PageId, Workbench};
use crate::input_box::InputBox;
use crate::workbench::editor_options::{FONT_FAMILY, FONT_SIZE, FONT_WEIGHT};
use crate::workbench::editor_view::font_info::resolve_family;
use crate::workbench::input_box_view::{InputColors, InputId, InputLook};
use crate::workbench::ozma::Source;

/// The lines and bytes that are colored; a longer text goes on in the plain color.
const COLORED: (usize, usize) = (5000, 250_000);

/// The colors of the text, read again as it draws after a change.
#[derive(Default)]
pub(super) struct Highlight {
    source: RefCell<Option<(&'static str, Source)>>,
    stale: Cell<bool>,
}

impl Highlight {
    pub(super) fn colors(&self, workbench: &Workbench, mode: Mode, text: &str) -> Option<InputColors> {
        let language = mode.language();
        let mut kept = self.source.borrow_mut();
        let mut fresh = false;
        if kept.as_ref().is_none_or(|(of, _)| *of != language) {
            // The Ozma extension brings the grammar of FunQL, which reads much like SQL.
            let names = [language, if language == "funql" { "sql" } else { language }];
            *kept = names.into_iter().find_map(|name| Source::with_limits(&workbench.languages, name, COLORED)).map(|source| (language, source));
            fresh = true;
        }
        let (_, source) = kept.as_mut()?;
        if self.stale.replace(false) || fresh {
            source.update(text, &workbench.theme);
        }
        Some(source.colors.clone())
    }

    fn invalidate(&mut self) {
        self.source = RefCell::default();
    }
}

impl Workbench {
    /// The text of the page's query editor, which the state takes with each message and action.
    pub(super) fn database_editor_text(&self, page: &Page) -> String {
        match page.content {
            Content::Panel(_) => page.input(DatabaseField::Query).input.value.clone(),
            Content::Tab(_) => String::new(),
        }
    }

    /// Another draft is on the screen, from its first line and without the undo steps of the one before.
    pub(super) fn set_database_query(&mut self, id: PageId, text: String) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let shown = page.input_mut(DatabaseField::Query);
        shown.input = InputBox::new(text);
        shown.view.reset();
        page.work.highlight.stale.set(true);
    }

    pub(super) fn edit_database_query(&mut self, id: PageId, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get_mut(id) else { return };
        let busy = matches!(&page.content, Content::Panel(workspace) if workspace.session().is_some_and(|session| session.busy));
        let shown = page.input_mut(DatabaseField::Query);
        let (before, selection) = (shown.input.value.clone(), shown.input.selection);
        if busy {
            // Read-only while a request runs: the caret and the selection move, the text stays.
            shown.input.edit_external(edit);
            if shown.input.value != before {
                (shown.input.value, shown.input.selection) = (before, selection);
                shown.view.marked = None;
            }
        } else {
            edit(&mut shown.input);
            if shown.input.value != before {
                page.work.highlight.stale.set(true);
            }
        }
        page.input_mut(DatabaseField::Query).view.reveal_caret();
        cx.notify();
    }

    pub(in crate::workbench) fn recolor_database_editors(&mut self) {
        for page in &mut self.database_pages.pages {
            page.work.highlight.invalidate();
        }
    }

    /// The keys of the query editor that a message box does not have.
    pub(in crate::workbench) fn database_query_key(&mut self, page: PageId, id: InputId, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let modifiers = keystroke.modifiers;
        match keystroke.key.as_str() {
            "enter" if (modifiers.platform || modifiers.control) && !modifiers.alt && !modifiers.shift => self.run_database_query(page, false, window, cx),
            "pageup" | "pagedown" if !modifiers.platform && !modifiers.control && !modifiers.alt => self.input_page_caret(id, keystroke.key == "pagedown", modifiers.shift, window, cx),
            _ => return false,
        }
        true
    }

    /// Runs the selection, or the whole text without one.
    pub(super) fn run_database_query(&mut self, id: PageId, validate: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.database_pages.get(id) else { return };
        let selection = page.input(DatabaseField::Query).input.selected_text();
        self.act_in_workspace(id, window, cx, |workspace, text| if validate { workspace.validate(text, &selection) } else { workspace.run(text, &selection) });
    }

    pub(in crate::workbench) fn database_query_line_height(&self) -> f32 {
        (self.global_editor_option(&FONT_SIZE) * 1.55).round()
    }

    pub(super) fn database_query_editor(&self, page: &Page, session: &Session, height: f32, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let field = DatabaseField::Query;
        let (id, page_id) = (InputId::Database(page.id, field), page.id);
        let shown = page.input(field);
        let focused = page.accepts(field) && shown.focus.is_focused(window);
        self.follow_database_caret(page, field, focused, window, cx);
        let text = &shown.input.value;
        let highlight = page.work.highlight.colors(self, session.mode, text);
        let look = InputLook { password: false, placeholder: Some(session.mode.placeholder().to_owned()), focused };
        div()
            .id(field.selector())
            .debug_selector(move || field.selector().into())
            .role(Role::MultilineTextInput)
            .aria_label("Query")
            .when(window.is_a11y_active(), |editor| editor.aria_value(text.clone()))
            .flex_none()
            .h(px(height))
            // The input keeps 2px above its first line.
            .px(px(11.))
            .pt(px(5.))
            .pb(px(7.))
            .flex()
            .border_1()
            .border_color(if focused { colors.accent } else { gpui::Rgba::default() })
            .font_family(resolve_family(&self.global_editor_option(&FONT_FAMILY), window))
            .font_weight(self.global_editor_option(&FONT_WEIGHT))
            .text_size(px(self.global_editor_option(&FONT_SIZE)))
            .cursor_text()
            .on_mouse_down(gpui::MouseButton::Left, cx.listener(move |workbench, _, window, cx| workbench.focus_database_field(page_id, field, window, cx)))
            .child(self.styled_input_text(id, look, highlight, None, Some(self.foreground_or("editor.foreground")), cx))
            .into_any_element()
    }
}
