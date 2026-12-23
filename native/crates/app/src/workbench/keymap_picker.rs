//! Preferences: Select Keymap (`rscode.keymap`), RSCode's own: VS Code's keys or IntelliJ IDEA's. The bindings are the
//! built-in extension `port/extensions/idea-keymap`, each under `config.rscode.keymap == 'idea'`. `effective_defaults`
//! settles that condition when the resolver is built, so labels looked up without the settings show the right keys too.

use std::collections::HashMap;

use gpui::{Context, Window};
use serde_json::{Value, json};

use super::Workbench;
use crate::commands::Outcome;
use crate::contextkey::Expr;
use crate::keybindings::{Chord, Item as Rule, KeymapPriority};
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Entry, Event, Glyph, Item, Kind, QuickInput};

#[cfg(test)]
mod tests;

const KEYMAP_SETTING: &str = "rscode.keymap";
const KEYMAP_CONTEXT: &str = "config.rscode.keymap";
pub const SELECT_KEYMAP: &str = "rscode.keymap.select";
const KEYMAP_EXTENSION: &str = "rscode.idea-keymap";
const FOCUS_EDITOR: &str = "workbench.action.focusActiveEditorGroup";

/// The setting's values with their names.
const KEYMAPS: [(&str, &str, &str); 2] = [
    ("vscode", "Visual Studio Code", "The default keyboard shortcuts"),
    ("idea", "IntelliJ IDEA", "The default keymap of IntelliJ IDEA for this system"),
];

/// The default rules under the selected keymap. The keymap's rules lose the condition on the setting, or go when it fails
/// (also without the setting, as a disabled extension leaves it), and take precedence over other extensions by default.
/// Their `-command` rules are applied here and not left to the resolver, which compares each with every rule's keys as the
/// layout types them, on the way to the first window.
pub(super) fn effective_defaults(defaults: &[Rule], keymap: &Value) -> Vec<Rule> {
    let ours = |rule: &Rule| rule.extension.as_ref().is_some_and(|source| source.is_builtin && source.id == KEYMAP_EXTENSION);
    // Rules appended by the workbench, such as Commit's, stay after the registry.
    let end = defaults.iter().rposition(|rule| rule.extension.is_some()).map_or(0, |last| last + 1);
    let mut selected = Vec::new();
    let mut other_rules = defaults.len();
    let mut removed: HashMap<&str, Vec<(&[Chord], Option<Expr>)>> = HashMap::new();
    for rule in defaults[..end].iter().filter(|rule| ours(rule)) {
        other_rules -= 1;
        let when = match rule.when.as_ref().map(|when| settle(when, keymap)) {
            Some(Expr::False) => continue,
            Some(Expr::True) | None => None,
            when => when,
        };
        match rule.command.strip_prefix('-') {
            Some(command) => removed.entry(command).or_default().push((&rule.keybinding, when)),
            None => selected.push(Rule { when, keymap_priority: KeymapPriority::Selected, ..rule.clone() }),
        }
    }
    // generate.ts writes a removal with the whole `when` of the rule it is for, or with none for every chord of its key.
    let stays = |rule: &&Rule| {
        let removals = removed.get(rule.command.as_str()).filter(|_| rule.extension.is_none());
        !removals.is_some_and(|removals| removals.iter().any(|(keys, when)| rule.keybinding.starts_with(keys) && (when.is_none() || *when == rule.when)))
    };
    // The Xcode extension gates Build on its own keymap opt-in. Keep the IDEA rule underneath if the user unbinds Build.
    let xcode_build = |rule: &Rule| rule.command == "rscode.xcode.build" && rule.extension.as_ref().is_some_and(|source| source.is_builtin && source.id == "rscode.xcode");
    // A long keymap can outweigh a widget in the registry. Only the selected keymap defers to those widgets.
    let active = !selected.is_empty();
    let mut rules = Vec::with_capacity(other_rules + selected.len());
    for rule in defaults[..end].iter().filter(|rule| !ours(rule)).filter(stays) {
        if active && (rule.keymap_priority == KeymapPriority::Widget || xcode_build(rule)) {
            selected.push(rule.clone());
        } else {
            rules.push(rule.clone());
        }
    }
    rules.append(&mut selected);
    rules.extend(defaults[end..].iter().filter(stays).cloned());
    rules
}

/// The keymap's Escape rule, which waits for the focused widget: a rule runs before any element sees the key.
pub(super) fn is_escape_to_editor(keystroke: &gpui::Keystroke, rule: Option<&Rule>) -> bool {
    keystroke.key == "escape" && rule.is_some_and(|rule| rule.command == FOCUS_EDITOR && rule.keymap_priority == KeymapPriority::Selected)
}

/// The user's `-command` rules may copy a keymap rule's `when` as the extension writes it, with the setting.
pub(super) fn effective_overrides(mut overrides: Vec<Rule>, keymap: &Value) -> Vec<Rule> {
    for rule in overrides.iter_mut().filter(|rule| rule.command.starts_with('-')) {
        match rule.when.as_ref().map(|when| settle(when, keymap)) {
            Some(Expr::False) | None => {}
            when => rule.when = when,
        }
    }
    overrides
}

/// `when` with the setting's value put in.
fn settle(when: &Expr, keymap: &Value) -> Expr {
    let guard = |term: &Expr| matches!(term, Expr::Equals(key, _) if key == KEYMAP_CONTEXT);
    let holds = |term: &Expr| matches!(term, Expr::Equals(_, value) if value == keymap);
    match when {
        term if guard(term) => if holds(term) { Expr::True } else { Expr::False },
        Expr::And(terms, _) => match terms.iter().find(|term| guard(term)) {
            Some(term) if !holds(term) => Expr::False,
            // The terms stay sorted, so no need to normalize them again.
            Some(_) => {
                let mut rest: Vec<Expr> = terms.iter().filter(|term| !guard(term)).cloned().collect();
                if rest.len() == 1 { rest.remove(0) } else { Expr::And(rest, None) }
            }
            None => when.clone(),
        },
        Expr::Or(terms, _) => Expr::or(terms.iter().map(|term| Some(settle(term, keymap))).collect()).unwrap_or(Expr::False),
        other => other.clone(),
    }
}

impl Workbench {
    pub(super) fn register_keymap_commands(&mut self) {
        self.commands.register(SELECT_KEYMAP, |workbench, _, window, cx| {
            workbench.show_keymap_picker(window, cx);
            Outcome::done()
        });
    }

    /// Escape that no element stopped: the focused widget, such as a name box or a filter, had no use for it.
    pub(super) fn escape_to_editor(&mut self, keystroke: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) {
        // Only the window the key went to has it set.
        if std::mem::take(&mut self.keybindings.escape_to_editor) && keystroke.key == "escape" {
            drop(self.execute_command(FOCUS_EDITOR, Vec::new(), window, cx));
        }
    }

    /// Rebuilds the resolver when the setting is not the one it was built with.
    pub(super) fn refresh_keymap(&mut self) {
        if self.setting(KEYMAP_SETTING) != self.keybindings.keymap {
            self.rebuild_resolver();
        }
    }

    /// The resolver's defaults and the user's rules for the selected keymap.
    pub(super) fn keymap_rules(&mut self) -> (Vec<Rule>, Vec<Rule>) {
        self.keybindings.keymap = self.setting(KEYMAP_SETTING);
        let keymap = &self.keybindings.keymap;
        (effective_defaults(&self.keybindings.defaults, keymap), effective_overrides(self.keybindings.overrides.clone(), keymap))
    }

    fn show_keymap_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.setting(KEYMAP_SETTING);
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some("Select Keymap".into());
        input.match_on_description = true;
        input.set_items(KEYMAPS.iter().enumerate().map(|(handle, (_, label, description))| Entry::Item(Item { handle: handle as i64, label: (*label).into(), description: Some((*description).into()), glyph: Some(Glyph::Icon("keyboard")), ..Item::default() })).collect());
        let active = KEYMAPS.iter().position(|(value, ..)| current == json!(value)).unwrap_or(0);
        input.set_active_items(&[active as i64]);
        let id = self.quick_inputs.add(input, Owner::Keymap);
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
    }

    pub fn keymap_picker_event(&mut self, id: i64, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Accept(_) => {
                let Some(handle) = self.quick_inputs.get(id).and_then(|input| input.selected_handles().first().copied()) else { return };
                self.hide_quick_input_by_id(id, window, cx);
                self.update_setting(KEYMAP_SETTING, Value::from(KEYMAPS[handle as usize].0));
                self.refresh_keymap();
                cx.notify();
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }
}
