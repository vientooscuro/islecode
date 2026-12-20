//! Resolve a paused LLDB receiver without evaluating the draft. Read the Variables view's
//! children first. A partial page fetched here must never replace the view's full children.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::{ReplItem, Workbench, is_word_char, lldb::Query};
use crate::debug::session::{State, Variable};

const PAGE: usize = 256;
pub(super) const MAX_REQUESTS: usize = 8;

#[derive(Default)]
pub(super) struct Variables {
    scopes: Option<Vec<Variable>>,
    children: HashMap<i64, Vec<Variable>>,
}

#[derive(Clone, Copy)]
pub(super) enum Fetch {
    Scopes(i64),
    Children(i64),
}

impl Fetch {
    pub fn request(self) -> (&'static str, Value) {
        match self {
            Self::Scopes(frame) => ("scopes", json!({ "frameId": frame })),
            Self::Children(reference) => ("variables", json!({ "variablesReference": reference, "start": 0, "count": PAGE })),
        }
    }
}

impl Variables {
    pub fn receive(&mut self, fetch: Fetch, mut body: Value) {
        // A dump may include very large values. Only names, types and handles are needed.
        let mut rows = |key: &str| body.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten().take(PAGE).map(|row| {
            if let Some(object) = row.as_object_mut() {
                object.remove("value");
            }
            Variable::from_dap(row)
        }).collect();
        match fetch {
            Fetch::Scopes(_) => self.scopes = Some(rows("scopes")),
            Fetch::Children(reference) => {
                self.children.insert(reference, rows("variables"));
            }
        }
    }

    /// One missing handle per round. The next round rechecks the focused frame and the
    /// variables revision before following the reply's references.
    pub fn items(&self, wb: &Workbench, query: &Query) -> (Vec<ReplItem>, Option<Fetch>) {
        let mut items = Vec::new();
        let mut missing = None;
        let (Some(path), Some(session), Some(frame)) = (&query.receiver, &wb.debug.focus.session, wb.debug.focused_frame()) else {
            return (items, None);
        };
        if wb.debug.state() != State::Stopped {
            return (items, None);
        }
        let scopes = self.scopes.as_deref().unwrap_or(&wb.debug.scopes);
        if scopes.is_empty() && self.scopes.is_none() {
            return (items, Some(Fetch::Scopes(frame.id)));
        }
        'scope: for scope in scopes.iter().filter(|scope| scope.has_children()).take(4) {
            let mut reference = scope.variables_reference;
            for depth in 0..=path.len() {
                let rows = self.children.get(&reference)
                    .or_else(|| wb.debug.children.get(&(session.clone(), reference)).filter(|rows| !rows.is_empty()));
                let Some(rows) = rows else {
                    if !scope.expensive && !matches!(scope.name.as_str(), "Registers" | "Globals" | "Statics") {
                        missing.get_or_insert(Fetch::Children(reference));
                    }
                    // A closer scope can shadow an outer name. Once we find the receiver,
                    // even a missing member or a failed lookup belongs to that same object.
                    if depth > 0 || (!path.is_empty() && missing.is_some()) {
                        return (items, missing);
                    }
                    continue 'scope;
                };
                let Some(name) = path.get(depth) else {
                    let kind = if path.is_empty() { "variable" } else { "field" };
                    for variable in rows.iter().take(PAGE - items.len()) {
                        if !variable.error && !variable.name.is_empty() && variable.name.chars().all(is_word_char) {
                            items.push(ReplItem::new(&variable.name, kind, query.word.clone(), variable.type_name.as_deref()));
                        }
                    }
                    if !path.is_empty() || items.len() == PAGE {
                        return (items, None);
                    }
                    continue 'scope;
                };
                let index = name.strip_prefix('[').and_then(|name| name.strip_suffix(']'));
                let Some(child) = rows.iter().take(PAGE).find(|child| child.name == *name || Some(child.name.as_str()) == index) else {
                    if depth > 0 {
                        return (items, None);
                    }
                    continue 'scope;
                };
                if !child.has_children() || child.error || child.expensive {
                    return (items, None);
                }
                reference = child.variables_reference;
            }
        }
        (items, missing)
    }
}
