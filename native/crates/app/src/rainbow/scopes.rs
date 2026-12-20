//! The scopes, the names they bind and the identifiers of a parsed document: one walk over the tree with the table of
//! its language (`language.rs`), then a lookup per identifier, as a name can be used above the line that binds it.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::ops::Range;

use treesitter::tree_sitter::{Node, Point, Tree, TreeCursor};

use super::language::{Bind, Grammar, GrammarRule, Mode, ScopeKind, Special};

/// The scope of a `Reference` that is no variable.
const SKIPPED: u32 = u32::MAX;

struct Scope {
    parent: u32,
    kind: ScopeKind,
    /// The function scope whose colors the names here share, as an index into `Scopes::functions`.
    function: u32,
}

#[derive(Clone, Copy)]
enum Binding {
    /// Visible from this offset on.
    Colored(u32),
    Plain,
    Global,
    Nonlocal,
}

/// An identifier in document order.
pub struct Reference {
    pub start: u32,
    pub end: u32,
    name: u32,
    scope: u32,
    /// Where it looks its name up from: a binding at the place it becomes visible.
    at: u32,
}

/// What an identifier stands for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Resolved {
    /// The variable `name` of a function.
    Variable { function: u32, name: u32 },
    /// An import, a function, a class, an attribute.
    Plain,
    /// Bound nowhere in the document, used in this function.
    Unbound { function: u32 },
}

pub struct Scopes<'a> {
    scopes: Vec<Scope>,
    bindings: HashMap<(u32, u32), Binding>,
    pub references: Vec<Reference>,
    /// The start of each function; the document is the first.
    pub functions: Vec<usize>,
    pub names: Vec<&'a str>,
    /// The nodes over several lines that do not parse, in order: an open bracket takes the rest of the file with it.
    pub broken: Vec<Range<Point>>,
    name_ids: HashMap<&'a str, u32>,
}

#[derive(Clone, Copy)]
enum State {
    Read,
    Skip,
    Decorator,
    Bind { scope: u32, bind: Bind, visible_from: u32 },
}

/// A node whose children are being read.
struct Frame<'g, 't> {
    node: Node<'t>,
    rule: Option<&'g GrammarRule>,
    state: State,
    scope: u32,
    named_children: u32,
}

impl<'a> Scopes<'a> {
    /// One scope, the whole document: a language without a grammar.
    pub fn document() -> Scopes<'a> {
        Scopes {
            scopes: vec![Scope { parent: 0, kind: ScopeKind::Function, function: 0 }],
            bindings: HashMap::new(),
            references: Vec::new(),
            functions: vec![0],
            names: Vec::new(),
            broken: Vec::new(),
            name_ids: HashMap::new(),
        }
    }

    /// `keep_skipped` keeps the identifiers that are no variables, to tell them from what the table does not know.
    pub fn read(tree: &Tree, text: &'a str, grammar: &Grammar, keep_skipped: bool) -> Scopes<'a> {
        let mut scopes = Scopes::document();
        let mut cursor = tree.walk();
        let root = cursor.node();
        scopes.note_error(&root);
        let mut frames = vec![Frame { node: root, rule: grammar.rule(root.kind_id()), state: State::Read, scope: 0, named_children: 0 }];
        if !cursor.goto_first_child() {
            return scopes;
        }
        // Without recursion: a chain of operators nests as deep as it is long.
        loop {
            let parent = frames.last_mut().expect("the root stays until the walk ends");
            if let Some(frame) = scopes.enter(&cursor, parent, text, grammar, keep_skipped)
                && cursor.goto_first_child()
            {
                frames.push(frame);
                continue;
            }
            while !cursor.goto_next_sibling() {
                cursor.goto_parent();
                frames.pop();
                if frames.is_empty() {
                    return scopes;
                }
            }
        }
    }

    /// Reads the node at the cursor; the frame for its children, `None` to pass over them.
    fn enter<'g, 't>(&mut self, cursor: &TreeCursor<'t>, parent: &mut Frame<'g, 't>, text: &'a str, grammar: &'g Grammar, keep_skipped: bool) -> Option<Frame<'g, 't>> {
        let node = cursor.node();
        if !node.is_named() || node.is_extra() && !node.is_error() {
            return None;
        }
        let first = parent.named_children == 0;
        parent.named_children += 1;
        let (mut state, mut scope) = self.child_state(cursor, &node, parent, first, text);
        if matches!(state, State::Skip) && !keep_skipped {
            return None;
        }
        self.note_error(&node);
        let rule = grammar.rule(node.kind_id());
        let special = rule.map_or(Special::None, |rule| rule.rule.special);
        match (special, state) {
            (Special::Identifier, _) | (Special::BoundIdentifier, State::Bind { .. }) => {
                let macro_token = parent.rule.is_some_and(|rule| rule.rule.special == Special::Tokens);
                if macro_token && !is_variable_token(text, node.start_byte(), node.end_byte()) {
                    state = State::Skip;
                }
                self.identifier(&node, state, scope, text, grammar, keep_skipped);
                return None;
            }
            (Special::BoundIdentifier, _) => return None,
            (Special::Path, State::Bind { bind, .. }) if bind != Bind::Plain && node.named_child_count() > 1 => state = State::Read,
            (Special::Arguments, State::Decorator) => state = State::Read,
            _ => {}
        }
        if rule.is_none() && matches!(state, State::Bind { .. }) {
            state = State::Read;
        }
        if let Some(kind) = rule.and_then(|rule| rule.rule.scope) {
            let function = match kind {
                ScopeKind::Function => {
                    self.functions.push(node.start_byte());
                    self.functions.len() as u32 - 1
                }
                _ => self.scopes[scope as usize].function,
            };
            self.scopes.push(Scope { parent: scope, kind, function });
            scope = self.scopes.len() as u32 - 1;
        }
        Some(Frame { node, rule, state, scope, named_children: 0 })
    }

    fn note_error(&mut self, node: &Node) {
        let range = node.start_position()..node.end_position();
        if node.is_error() && range.start.row < range.end.row && self.broken.last().is_none_or(|outer| outer.end <= range.start) {
            self.broken.push(range);
        }
    }

    /// What `parent`'s row gives the child at the cursor, and the scope it is in.
    fn child_state(&self, cursor: &TreeCursor, node: &Node, parent: &Frame, first: bool, text: &str) -> (State, u32) {
        let Some(rule) = parent.rule else { return (parent.state, parent.scope) };
        if matches!(parent.state, State::Skip | State::Decorator) {
            return (parent.state, parent.scope);
        }
        let name_field = cursor.field_name() == Some("name");
        let mode = match (rule.rule.special, first.then_some(rule.rule.first).flatten()) {
            (_, Some(mode)) => mode,
            (Special::Aliased, _) if name_field && parent.node.child_by_field_name("alias").is_some() => Mode::Skip,
            (Special::Loop, _) if cursor.field_name() == Some("left") => match parent.node.child_by_field_name("kind").map(|kind| &text[kind.byte_range()]) {
                Some("var") => Mode::Hoist(Bind::Variable),
                Some(_) => Mode::Here(Bind::Variable),
                None => Mode::Read,
            },
            (Special::Declarator, _) if name_field && has_function_value(&parent.node) => {
                return match parent.state {
                    State::Bind { scope, visible_from, .. } => (State::Bind { scope, bind: Bind::Plain, visible_from }, parent.scope),
                    state => (state, parent.scope),
                };
            }
            _ => rule.field(cursor.field_id().map(|field| field.get())),
        };
        let here = parent.scope;
        let visible_from = if rule.rule.special == Special::Sequential { parent.node.end_byte() as u32 } else { 0 };
        let around = self.scopes[here as usize].parent;
        let state = match mode {
            Mode::Inherit => parent.state,
            Mode::Read => State::Read,
            Mode::Outer => return (State::Read, around),
            Mode::Skip => State::Skip,
            Mode::Here(bind) => State::Bind { scope: here, bind, visible_from },
            Mode::Hoist(bind) => State::Bind { scope: self.function_around(here), bind, visible_from },
            Mode::Name => return (State::Bind { scope: around, bind: Bind::Plain, visible_from }, around),
            Mode::Element if text[node.byte_range()].starts_with(|c: char| c.is_ascii_lowercase()) => State::Skip,
            Mode::Element => State::Read,
            Mode::Decorator => State::Decorator,
        };
        (state, here)
    }

    fn function_around(&self, mut scope: u32) -> u32 {
        while self.scopes[scope as usize].kind == ScopeKind::Block {
            scope = self.scopes[scope as usize].parent;
        }
        scope
    }

    fn identifier(&mut self, node: &Node, state: State, scope: u32, text: &'a str, grammar: &Grammar, keep_skipped: bool) {
        let (start, end) = (node.start_byte(), node.end_byte());
        // A missing identifier of a broken line.
        if start == end {
            return;
        }
        let name = self.name(&text[start..end]);
        let (start, end) = (start as u32, end as u32);
        let (scope, at) = match state {
            State::Skip | State::Decorator if keep_skipped => (SKIPPED, start),
            State::Skip | State::Decorator => return,
            State::Bind { scope: target, bind, visible_from } if !(grammar.constants_in_patterns && starts_upper(self.names[name as usize])) => {
                self.bind(target, name, bind, visible_from);
                (target, visible_from.max(start))
            }
            _ => (scope, start),
        };
        self.references.push(Reference { start, end, name, scope, at });
    }

    fn name(&mut self, name: &'a str) -> u32 {
        *self.name_ids.entry(name).or_insert_with(|| {
            self.names.push(name);
            self.names.len() as u32 - 1
        })
    }

    fn bind(&mut self, scope: u32, name: u32, bind: Bind, visible_from: u32) {
        let receiver = bind == Bind::Parameter && matches!(self.names[name as usize], "self" | "cls");
        let binding = match bind {
            Bind::Global if scope == 0 => return,
            Bind::Global => Binding::Global,
            Bind::Nonlocal => Binding::Nonlocal,
            _ if bind == Bind::Plain || receiver || self.scopes[scope as usize].kind == ScopeKind::Class => Binding::Plain,
            _ => Binding::Colored(visible_from),
        };
        match self.bindings.entry((scope, name)) {
            Entry::Vacant(entry) => {
                entry.insert(binding);
            }
            Entry::Occupied(mut entry) => match (*entry.get(), binding) {
                (Binding::Colored(old), Binding::Colored(new)) => {
                    entry.insert(Binding::Colored(old.min(new)));
                }
                (Binding::Colored(_), _) => {
                    entry.insert(binding);
                }
                // An assignment after `global` makes the module's variable.
                (Binding::Global, Binding::Colored(_)) => {
                    self.bindings.entry((0, name)).or_insert(Binding::Colored(0));
                }
                _ => {}
            },
        }
    }

    pub fn resolve(&self, reference: &Reference) -> Resolved {
        if reference.scope == SKIPPED { Resolved::Plain } else { self.look_up(reference.scope, reference.name, reference.at) }
    }

    fn look_up(&self, from: u32, name: u32, at: u32) -> Resolved {
        let mut scope = from;
        loop {
            let Scope { parent, kind, function } = self.scopes[scope as usize];
            if kind != ScopeKind::Class || scope == from {
                match self.bindings.get(&(scope, name)) {
                    Some(Binding::Colored(visible_from)) if *visible_from <= at => return Resolved::Variable { function, name },
                    Some(Binding::Plain) => return Resolved::Plain,
                    Some(Binding::Global) => return self.look_up(0, name, at),
                    _ => {}
                }
            }
            if scope == 0 {
                return Resolved::Unbound { function: self.scopes[from as usize].function };
            }
            scope = parent;
        }
    }

    /// What a language server's variable at `start..end` stands for: the identifier there, else (a name in a format
    /// string) the name as the identifier before it would see it.
    pub fn resolve_token(&mut self, start: usize, end: usize, text: &'a str) -> Resolved {
        let name = self.name(&text[start..end]);
        let next = self.references.partition_point(|reference| reference.start as usize <= start);
        let before = self.references[..next].last();
        let resolved = match before {
            Some(reference) if reference.start as usize == start => self.resolve(reference),
            Some(reference) if reference.scope != SKIPPED => self.look_up(reference.scope, name, start as u32),
            _ => Resolved::Unbound { function: 0 },
        };
        match resolved {
            _ if matches!(self.names[name as usize], "self" | "cls" | "this") => Resolved::Plain,
            // The server knows more than the document: a global of another file.
            Resolved::Unbound { function } => Resolved::Variable { function, name },
            resolved => resolved,
        }
    }
}

fn has_function_value(declarator: &Node) -> bool {
    declarator.child_by_field_name("value").is_some_and(|value| matches!(value.kind(), "arrow_function" | "function_expression" | "generator_function" | "class"))
}

fn starts_upper(name: &str) -> bool {
    name.starts_with(char::is_uppercase)
}

/// Whether the identifier among a macro's tokens can be a variable: no field, path, macro or struct key.
fn is_variable_token(text: &str, start: usize, end: usize) -> bool {
    let (before, after) = (text[..start].trim_end(), text[end..].trim_start());
    let member = before.ends_with("::") || before.ends_with('.') && !before.ends_with("..");
    let called = after.starts_with('!') && !after.starts_with("!=");
    !member && !called && !after.starts_with(':')
}
