//! Keyboard and mouse use the same controls. All drafts stay in the form until Save.

use super::{ActionKind, Context, FIELDS, Field, IGNORE, InputId, Pixels, Point, SymbolForm, Window, Workbench};
use crate::debug::symbolic::{MAX_ACTIONS, SOUNDS};
use crate::workbench::context_menu::ItemRun;
use gpui::{Keystroke, ScrollStrategy, point, px};
use std::rc::Rc;

mod draw;

const CHOICES: &[ActionKind] = &[
    ActionKind::Log,
    ActionKind::DebuggerCommand,
    ActionKind::Evaluate,
    ActionKind::Sound,
    ActionKind::Pause,
    #[cfg(target_os = "macos")]
    ActionKind::AppleScript,
    #[cfg(target_os = "macos")]
    ActionKind::ShellScript,
];

impl ActionKind {
    fn title(self) -> &'static str {
        match self {
            Self::Log => "Log Message",
            Self::DebuggerCommand => "Debugger Command",
            Self::Evaluate => "Evaluate Expression",
            Self::Pause => "Pause",
            Self::Sound => "Sound",
            Self::AppleScript => "AppleScript",
            Self::ShellScript => "Shell Script",
        }
    }

    fn default_text(self) -> &'static str {
        match self {
            Self::Sound => SOUNDS[0].0,
            Self::Pause => "1",
            _ => "",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Control {
    Enable,
    Input(usize),
    Step(bool),
    Add,
    Kind(usize),
    Sound(usize),
    Move(usize, bool),
    Remove(usize),
    Resume,
    Delete,
    Cancel,
    Save,
}

impl Control {
    fn action_index(self) -> Option<usize> {
        match self {
            Self::Input(index) if index >= FIELDS.len() => Some(index),
            Self::Kind(index) | Self::Sound(index) | Self::Move(index, _) | Self::Remove(index) => Some(index),
            _ => None,
        }
    }
}

impl SymbolForm {
    fn value_control(&self, index: usize) -> Control {
        if self.fields[index].action == Some(ActionKind::Sound) { Control::Sound(index) } else { Control::Input(index) }
    }

    fn adjacent(&self, backwards: bool) -> Control {
        use Control::*;
        let mut controls = vec![Enable];
        controls.extend((0..FIELDS.len()).map(Input));
        controls.push(Add);
        for index in FIELDS.len()..self.fields.len() {
            controls.push(Kind(index));
            controls.push(self.value_control(index));
            if index > FIELDS.len() {
                controls.push(Move(index, false));
            }
            if index + 1 < self.fields.len() {
                controls.push(Move(index, true));
            }
            controls.push(Remove(index));
        }
        controls.push(Resume);
        if self.original.is_some() {
            controls.push(Delete);
        }
        controls.extend([Cancel, Save]);
        let at = controls.iter().position(|item| *item == self.active).unwrap_or(0);
        controls[(at + if backwards { controls.len() - 1 } else { 1 }) % controls.len()]
    }
}

impl Workbench {
    pub(super) fn focus_symbol_control(&mut self, target: Control, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_mut() else { return };
        form.active = target;
        if let Some(index) = target.action_index() {
            form.actions_scroll.scroll_to_item(index - FIELDS.len(), ScrollStrategy::Nearest);
            form.scroll.scroll_to_item(FIELDS.len() + 1);
        } else {
            match target {
                Control::Input(index) => form.scroll.scroll_to_item(index),
                Control::Add => form.scroll.scroll_to_item(FIELDS.len()),
                Control::Resume => form.scroll.scroll_to_bottom(),
                _ => {}
            }
        }
        if let Control::Input(index) = target {
            window.focus(&form.fields[index].focus, cx);
            self.blink_caret(InputId::Symbolic(index), window, cx);
        } else {
            window.focus(&form.buttons, cx);
        }
        cx.notify();
    }

    pub(in crate::workbench) fn symbol_form_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(form) = self.debug_view.navigator.form.as_ref() else { return false };
        let active = form.active;
        match key.key.as_str() {
            "escape" => self.close_symbol_form(window, cx),
            "tab" => self.focus_symbol_control(form.adjacent(key.modifiers.shift), window, cx),
            "enter" if matches!(active, Control::Input(_)) || key.modifiers.platform => self.save_symbol_form(window, cx),
            "up" | "down" if active == Control::Input(IGNORE) => self.step_ignore(key.key == "up", window, cx),
            "up" | "down" if key.modifiers.alt && active.action_index().is_some() => {
                self.move_action(active.action_index().unwrap(), key.key == "down", window, cx);
            }
            "enter" | "space" if !matches!(active, Control::Input(_)) => {
                let bounds = form.scroll.bounds();
                let pos = if let Some(index) = active.action_index() {
                    let handle = form.actions_scroll.0.borrow().base_handle.clone();
                    let row = index - FIELDS.len();
                    let y = handle.bounds().top() + handle.offset().y + px(draw::ACTION_HEIGHT * row as f32 + 26.);
                    point(handle.bounds().left() + px(12.), y)
                } else {
                    let bottom = form.scroll.bounds_for_item(FIELDS.len()).map_or(bounds.bottom(), |row| row.bottom() + form.scroll.offset().y);
                    point(bounds.left() + px(90.), bottom)
                };
                self.activate_symbol_control(active, pos, window, cx);
            }
            _ => return false,
        }
        true
    }

    fn step_ignore(&mut self, up: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_mut() else { return };
        let value = form.fields[IGNORE].input.value.trim().parse::<u32>().unwrap_or_default();
        let count = if up { value.saturating_add(1) } else { value.saturating_sub(1) }.min(i32::MAX as u32 - 1);
        self.edit_input_box(InputId::Symbolic(IGNORE), window, cx, |input| input.set_value(count.to_string()));
        self.focus_symbol_control(Control::Input(IGNORE), window, cx);
    }

    fn move_action(&mut self, index: usize, down: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_mut() else { return };
        let next = if down { index + 1 } else { index.saturating_sub(1) };
        if index >= form.fields.len() || !(FIELDS.len()..form.fields.len()).contains(&next) {
            return;
        }
        form.fields.swap(index, next);
        form.error = None;
        let target = form.value_control(next);
        self.focus_symbol_control(target, window, cx);
    }

    fn set_symbol_action(&mut self, at: Option<usize>, kind: ActionKind, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_mut() else { return };
        let index = at.unwrap_or(form.fields.len());
        if at.is_none() && form.fields.len() < FIELDS.len() + MAX_ACTIONS {
            form.fields.push(Field::action(kind, kind.default_text().into(), cx));
        } else if let Some(draft) = form.fields.get_mut(index) {
            if draft.action != Some(kind) {
                *draft = Field::action(kind, kind.default_text().into(), cx);
            }
        } else {
            return;
        }
        form.fields[index].input.select_all();
        form.error = None;
        let target = form.value_control(index);
        self.focus_symbol_control(target, window, cx);
    }

    fn symbol_action_menu(&mut self, target: Control, pos: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_ref() else { return };
        let index = target.action_index();
        let draft = index.and_then(|index| form.fields.get(index));
        let mut items: Vec<(&str, bool, bool, ItemRun)> = vec![];
        if let Control::Sound(index) = target {
            for &(label, _) in SOUNDS {
                let checked = draft.is_some_and(|field| field.input.value == label);
                items.push((label, true, checked, Rc::new(move |wb, window, cx| {
                    wb.edit_input_box(InputId::Symbolic(index), window, cx, |input| input.set_value(label.into()));
                    wb.focus_symbol_control(Control::Sound(index), window, cx);
                })));
            }
        } else {
            for &kind in CHOICES {
                let checked = draft.is_some_and(|field| field.action == Some(kind));
                items.push((kind.title(), true, checked, Rc::new(move |wb, window, cx| wb.set_symbol_action(index, kind, window, cx))));
            }
        }
        self.show_breakpoint_choices(items, pos, window, cx);
    }

    fn activate_symbol_control(&mut self, target: Control, pos: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = self.debug_view.navigator.form.as_mut() else { return };
        let focus = match target {
            Control::Enable => { form.enabled ^= true; target }
            Control::Resume => { form.resume ^= true; target }
            Control::Add if form.fields.len() >= FIELDS.len() + MAX_ACTIONS => {
                form.error = Some(format!("A breakpoint can have up to {MAX_ACTIONS} actions."));
                target
            }
            Control::Add | Control::Kind(_) | Control::Sound(_) => {
                self.focus_symbol_control(target, window, cx);
                return self.symbol_action_menu(target, pos, window, cx);
            }
            Control::Move(index, down) => return self.move_action(index, down, window, cx),
            Control::Remove(index) if index < form.fields.len() => {
                form.fields.remove(index);
                form.error = None;
                if form.fields.len() == FIELDS.len() { Control::Add } else { form.value_control(index.min(form.fields.len() - 1)) }
            }
            Control::Delete => {
                let Some(original) = form.original.as_ref() else { return };
                let change = self.debug.model.remove_function_breakpoints(Some(&original.base.id));
                self.close_symbol_form(window, cx);
                return self.breakpoints_changed(change, true, cx);
            }
            Control::Step(up) => return self.step_ignore(up, window, cx),
            Control::Cancel => return self.close_symbol_form(window, cx),
            Control::Save => return self.save_symbol_form(window, cx),
            _ => return,
        };
        self.focus_symbol_control(focus, window, cx);
    }
}
