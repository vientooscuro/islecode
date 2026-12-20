//! One immutable text snapshot or a lazily fetched DAP object per REPL entry.
//! Node numbers are append-only, even when a parent is folded mid-request.

use std::collections::HashMap;
use std::ops::Range;

use serde_json::{Value, json};

use super::{empty_result_summary, snapshot};
use crate::debug::session::{ReplElement, Variable};

const PAGE: usize = 100;
const MAX_NODES: usize = 4096;
const MAX_DEPTH: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Key {
    pub id: u64,
    pub node: usize,
}

#[derive(Default)]
pub(in crate::workbench::debug_console) struct Trees {
    pub(super) entries: HashMap<u64, Tree>,
    pub folded: std::collections::HashSet<u64>,
    pub(super) focus: Option<Key>,
    /// The next layout changes an existing row, without new program output.
    pub(super) preserve_scroll: std::cell::Cell<bool>,
    /// How many rows to leave visible below the focused node when revealing it.
    pub(super) reveal: std::cell::Cell<Option<usize>>,
}

pub(super) struct Tree {
    pub nodes: Vec<Node>,
    pub raw: bool,
    pub has_output: bool,
    pub resolved_lazy_root: bool,
}

#[derive(Default)]
pub(super) struct Node {
    pub value: Variable,
    /// The part of the ANSI-stripped reply represented by a snapshot child.
    pub raw: Option<Range<usize>>,
    pub parent: Option<usize>,
    pub children: Vec<usize>,
    pub open: bool,
    pub state: Children,
}

#[derive(Default, PartialEq, Debug)]
pub(super) enum Children {
    #[default]
    Ready,
    Fetch,
    Loading,
    More,
    Retry(String),
    Limit,
    Expired,
}

impl Node {
    pub fn branch(&self) -> bool {
        !self.children.is_empty() || self.state != Children::Ready
    }
}

impl Tree {
    pub fn new(element: &ReplElement) -> Option<Tree> {
        let (value, expression) = match element {
            ReplElement::Evaluation { input, result: Some(value), .. } if !value.error => (value, expression_path(input)),
            ReplElement::Variable { variable, .. } => (variable, None),
            _ => return None,
        };
        if value.variables_reference > 0 {
            let mut root = value.clone();
            if let Some(name) = expression {
                root.evaluate_name.get_or_insert_with(|| name.to_owned());
            }
            if root.value.trim().is_empty() {
                root.value = empty_result_summary(value).unwrap_or_default();
            } else if value.value.len() <= snapshot::MAX_BYTES
                && let Some(snapshot) = snapshot::parse(&super::super::strip_ansi(&value.value))
            {
                root.value = if snapshot.name.is_empty() {
                    snapshot.summary
                } else if snapshot.summary.ends_with(" items") || snapshot.summary.ends_with(" item") {
                    snapshot.name
                } else {
                    format!("{} = {}", snapshot.name, snapshot.summary)
                };
            }
            return Some(Self { nodes: vec![Node { value: root, state: Children::Fetch, ..Default::default() }], raw: false, has_output: !value.value.trim().is_empty(), resolved_lazy_root: false });
        }
        if value.value.len() > snapshot::MAX_BYTES {
            return None;
        }
        let snapshot = snapshot::parse(&super::super::strip_ansi(&value.value))?;
        let mut tree = Tree { nodes: Vec::new(), raw: false, has_output: true, resolved_lazy_root: false };
        tree.add_snapshot(snapshot, None, expression);
        tree.nodes[0].open = tree.nodes[0].children.len() <= 16;
        Some(tree)
    }

    fn add_snapshot(&mut self, snapshot: snapshot::Snapshot, parent: Option<usize>, path: Option<&str>) -> usize {
        let index = self.nodes.len();
        let value = Variable { name: snapshot.name, value: snapshot.summary, evaluate_name: path.map(str::to_owned), ..Default::default() };
        self.nodes.push(Node { value, raw: Some(snapshot.raw), parent, ..Default::default() });
        for field in snapshot.fields {
            let child = field_path(path, &field.name);
            let next = self.add_snapshot(field, Some(index), child.as_deref());
            self.nodes[index].children.push(next);
        }
        index
    }

    /// One list for painting and keyboard traversal, pre-order with collapsed descendants omitted.
    pub fn visible(&self) -> Vec<(usize, usize)> {
        fn visit(tree: &Tree, index: usize, depth: usize, rows: &mut Vec<(usize, usize)>) {
            let node = &tree.nodes[index];
            rows.push((index, depth));
            if node.open {
                for &child in &node.children {
                    visit(tree, child, depth + 1, rows);
                }
            }
        }
        let mut rows = Vec::new();
        visit(self, 0, 0, &mut rows);
        rows
    }

    pub fn request(&mut self, index: usize, live: bool) -> Option<Value> {
        let node = self.nodes.get_mut(index)?;
        if !matches!(node.state, Children::Fetch | Children::More | Children::Retry(_)) {
            return None;
        }
        if !live {
            node.state = Children::Expired;
            return None;
        }
        node.state = Children::Loading;
        Some(json!({ "variablesReference": node.value.variables_reference, "start": node.children.len(), "count": PAGE }))
    }

    pub fn accept(&mut self, index: usize, reply: Result<Value, String>, live: bool) {
        let Some(node) = self.nodes.get_mut(index).filter(|node| node.state == Children::Loading) else { return };
        if !live {
            node.state = Children::Expired;
            return;
        }
        let response = match reply {
            Ok(response) => response,
            Err(message) => {
                node.state = Children::Retry(message);
                return;
            }
        };
        let Some(variables) = response["variables"].as_array() else {
            node.state = Children::Retry("Missing variables in the LLDB response".into());
            return;
        };
        if node.value.is_lazy() && let [resolved] = variables.as_slice() {
            self.resolved_lazy_root |= index == 0;
            node.value.adopt_lazy(resolved);
            node.value.presentation_hint = Value::Null;
            node.state = if node.value.has_children() { Children::Fetch } else { Children::Ready };
            node.open = false;
            return;
        }
        let mut ancestors = Vec::new();
        let mut parent = Some(index);
        while let Some(i) = parent {
            ancestors.push(self.nodes[i].value.variables_reference);
            parent = self.nodes[i].parent;
        }
        let start = self.nodes[index].children.len();
        let space = MAX_NODES.saturating_sub(self.nodes.len());
        for row in variables.iter().take(space) {
            let mut value = Variable::from_dap(row);
            if value.evaluate_name.is_none() {
                value.evaluate_name = field_path(self.nodes[index].value.evaluate_name.as_deref(), &value.name);
            }
            let state = if value.variables_reference <= 0 {
                Children::Ready
            } else if ancestors.len() == MAX_DEPTH || ancestors.contains(&value.variables_reference) {
                Children::Limit
            } else {
                Children::Fetch
            };
            let next = self.nodes.len();
            self.nodes.push(Node { value, state, parent: Some(index), ..Default::default() });
            self.nodes[index].children.push(next);
        }
        let node = &mut self.nodes[index];
        let count = node.children.len();
        let total = match (node.value.indexed_variables, node.value.named_variables) {
            (None, None) => None,
            (a, b) => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
        };
        // Some adapters ignore count and return the whole object. Don't re-request such a page.
        let more = count > start && variables.len() <= PAGE && total.map_or(variables.len() == PAGE, |n| n > count as u64);
        node.state = if variables.len() > space || (more && space == variables.len()) {
            Children::Limit
        } else if more {
            Children::More
        } else {
            Children::Ready
        };
    }
}

/// Only reuse simple paths. LLDB commands, function calls and operators must never turn into
/// implicit Watch expressions or guessed child evaluations.
pub(super) fn expression_path(input: &str) -> Option<&str> {
    let input = input.trim();
    if super::syntax::command(input) {
        return None;
    }
    let path = ["p ", "po ", "p\n", "po\n", "v ", "frame variable ", "expr -- ", "expression -- "]
        .into_iter().find_map(|prefix| input.strip_prefix(prefix)).unwrap_or(input).trim();
    (path.len() <= 512 && !path.is_empty() && path.split('.').all(|part| {
        let mut chunks = part.split('[');
        identifier(chunks.next().unwrap_or("")) && chunks.all(|index| index.strip_suffix(']').is_some_and(|s| s.parse::<usize>().is_ok()))
    })).then_some(path)
}

fn identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|ch| ch.is_alphabetic() || matches!(ch, '_' | '$'))
        && chars.all(|ch| ch.is_alphanumeric() || ch == '_')
}

fn field_path(parent: Option<&str>, name: &str) -> Option<String> {
    if name.len() > 256 {
        return None;
    }
    if let Some(parent) = parent.filter(|parent| parent.len() <= 512) {
        if name.strip_prefix('[').and_then(|s| s.strip_suffix(']')).is_some_and(|s| s.parse::<usize>().is_ok()) {
            return Some(format!("{parent}{name}"));
        }
        if identifier(name) {
            return Some(format!("{parent}.{name}"));
        }
    } else if name.starts_with('(') && let Some((_, label)) = name.rsplit_once(") ") && identifier(label) {
        return Some(label.to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(value: Variable, input: &str) -> Tree {
        Tree::new(&ReplElement::Evaluation { session_id: "a".into(), id: 1, input: input.into(), result: Some(value) }).unwrap()
    }

    #[test]
    fn a_snapshot_has_reusable_field_paths_but_does_not_guess_commands() {
        let mut view = tree(Variable { value: "([Stop]) 1 value {\n  [0] = (city = \"Klaksvík\", weather = (temp = 7))\n}".into(), ..Default::default() }, "p ports");
        assert_eq!(view.visible(), [(0, 0), (1, 1)]);
        assert_eq!(view.nodes[4].value.evaluate_name.as_deref(), Some("ports[0].weather.temp"));
        view.nodes[1].open = true;
        assert_eq!(view.visible(), [(0, 0), (1, 1), (2, 2), (3, 2)]);
        view.nodes[0].open = false;
        assert_eq!(view.visible(), [(0, 0)]);
        assert_eq!(view.request(0, true), None);
        for input in ["bt", "v", "frame", "po fetchObject()", "expr -- obj.next()", "p a; p b", "p ++i", "p obj[func()]"] {
            assert_eq!(expression_path(input), None);
        }
        assert_eq!(expression_path("po bt"), Some("bt"));
        assert_eq!(expression_path("p\nbt"), Some("bt"));
        assert_eq!(expression_path("expr -- self.items[0].child"), Some("self.items[0].child"));
    }

    #[test]
    fn dereferencing_handles_is_paged_lazy_and_scoped_to_one_pause() {
        let mut view = tree(Variable { variables_reference: 4294967296, indexed_variables: Some(101), type_name: Some("[Stop]".into()), ..Default::default() }, "ports");
        assert_eq!(view.request(0, true), Some(json!({"variablesReference":4294967296u64,"start":0,"count":100})));
        assert_eq!(view.request(0, true), None, "already loading");
        let page: Vec<_> = (0..100).map(|i| json!({"name":format!("[{i}]"),"value":"Stop","variablesReference":i+1})).collect();
        view.accept(0, Ok(json!({"variables":page})), true);
        assert_eq!(view.nodes[0].state, Children::More);
        assert_eq!(view.nodes[1].value.evaluate_name.as_deref(), Some("ports[0]"));
        assert_eq!(view.request(0, true).unwrap()["start"], 100);
        view.accept(0, Ok(json!({"variables":[{"name":"[100]", "value":"Stop","variablesReference":101}]})), true);
        assert_eq!(view.nodes[0].state, Children::Ready);
        assert_eq!(view.request(0, true), None, "already loaded");
        assert_eq!(view.request(1, true).unwrap()["variablesReference"], 1);
        view.accept(1, Ok(json!({"variables":[{"name":"wrong stop"}]})), false);
        assert_eq!(view.nodes[1].state, Children::Expired);
        assert!(view.nodes[1].children.is_empty());
        assert_eq!(view.request(2, false), None);
        assert_eq!(view.nodes[0].children.len(), 101);
    }

    #[test]
    fn an_adapter_error_can_be_retried_and_a_recursive_reference_stops() {
        let mut view = tree(Variable { variables_reference: 3, ..Default::default() }, "obj");
        assert!(view.request(0, true).is_some());
        view.accept(0, Err("No symbols".into()), true);
        assert_eq!(view.nodes[0].state, Children::Retry("No symbols".into()));
        assert!(view.request(0, true).is_some());
        view.accept(0, Ok(json!({"variables":[{"name":"next", "value":"Stop", "variablesReference":3}]})), true);
        assert_eq!(view.nodes[1].state, Children::Limit);
        assert!(view.request(1, true).is_none());
    }
}
