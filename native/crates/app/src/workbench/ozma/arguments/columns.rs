//! Conditions on the columns of a table. OzmaCRM only searches as text, but the server restricts a
//! chunk by any expression over the output columns (OzmaDB's Chunk.fs::SourceChunkWhere), so a
//! condition covers every row and not just the loaded page. `driver.js::whereOf` writes the FunQL.
use super::{Argument, model};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench::ozma) enum Op {
    Contains,
    NotContains,
    StartsWith,
    Equal,
    NotEqual,
    Greater,
    AtLeast,
    Less,
    AtMost,
    Empty,
    NotEmpty,
}

const TEXT: &[Op] = &[Op::Contains, Op::NotContains, Op::StartsWith, Op::Equal, Op::NotEqual, Op::Empty, Op::NotEmpty];
const NAME: &[Op] = &[Op::Contains, Op::NotContains, Op::StartsWith, Op::Empty, Op::NotEmpty];
const REFERENCE: &[Op] = &[Op::Equal, Op::NotEqual, Op::Contains, Op::NotContains, Op::Empty, Op::NotEmpty];
const CHOICE: &[Op] = &[Op::Equal, Op::NotEqual, Op::Empty, Op::NotEmpty];
const NUMBER: &[Op] = &[Op::Equal, Op::NotEqual, Op::Greater, Op::AtLeast, Op::Less, Op::AtMost, Op::Empty, Op::NotEmpty];
// A moment has no useful equality.
const MOMENT: &[Op] = &[Op::AtLeast, Op::Less, Op::Empty, Op::NotEmpty];
const FLAG: &[Op] = &[Op::Equal, Op::Empty, Op::NotEmpty];

impl Op {
    fn key(self) -> &'static str {
        match self {
            Self::Contains => "contains",
            Self::NotContains => "notContains",
            Self::StartsWith => "startsWith",
            Self::Equal => "equal",
            Self::NotEqual => "notEqual",
            Self::Greater => "greater",
            Self::AtLeast => "atLeast",
            Self::Less => "less",
            Self::AtMost => "atMost",
            Self::Empty => "empty",
            Self::NotEmpty => "notEmpty",
        }
    }

    pub fn unary(self) -> bool {
        matches!(self, Self::Empty | Self::NotEmpty)
    }

    fn textual(self) -> bool {
        matches!(self, Self::Contains | Self::NotContains | Self::StartsWith)
    }
}

/// A condition the page was read with.
#[derive(Clone, Debug, PartialEq)]
pub(in crate::workbench::ozma) struct Filter {
    column: String,
    op: Op,
    kind: String,
    // The name of a reference, where the column itself holds an ID.
    pun: bool,
    value: Value,
}

impl Filter {
    pub fn op(&self) -> Op {
        self.op
    }

    pub fn request(filters: &[Self]) -> Value {
        filters
            .iter()
            .map(|f| {
                let mut out = json!({"column":f.column,"op":f.op.key(),"type":f.kind});
                if f.pun {
                    out["pun"] = true.into();
                }
                if !f.op.unary() {
                    out["value"] = f.value.clone();
                }
                out
            })
            .collect()
    }
}

pub(in crate::workbench::ozma) struct Column {
    pub op: Op,
    pub ops: &'static [Op],
    pub applied: Option<Filter>,
    name: String,
    kind: Value,
    pun: bool,
}

impl Column {
    fn dated(&self) -> bool {
        matches!(self.kind["type"].as_str(), Some("date" | "datetime"))
    }

    pub fn title(&self, op: Op) -> &'static str {
        match op {
            Op::Contains => "Contains",
            Op::NotContains => "Does Not Contain",
            Op::StartsWith => "Starts With",
            Op::Equal => "Is",
            Op::NotEqual => "Is Not",
            Op::Greater if self.dated() => "After",
            Op::AtLeast if self.dated() => "On or After",
            Op::Less if self.dated() => "Before",
            Op::AtMost if self.dated() => "On or Before",
            Op::Greater => "Greater Than",
            Op::AtLeast => "At Least",
            Op::Less => "Less Than",
            Op::AtMost => "At Most",
            Op::Empty => "Is Empty",
            Op::NotEmpty => "Is Not Empty",
        }
    }

    fn value_kind(&self) -> Value {
        if self.op.textual() { json!({"type":"string"}) } else { self.kind.clone() }
    }
}

// The query shows a reference as an integer. The bound field knows what it refers to.
fn column_kind(info: &Value) -> Option<(Value, &'static [Op])> {
    let shown = &info["valueType"];
    let field = &info["mainField"]["field"]["fieldType"];
    let pun = !info["punType"].is_null();
    Some(match (shown["type"].as_str()?, field["type"].as_str()) {
        ("int", Some("reference")) if field["entity"].is_object() => (field.clone(), if pun { REFERENCE } else { CHOICE }),
        // Its entity is unknown here, so only the shown name can be compared.
        ("int", _) if pun => (json!({"type":"string"}), NAME),
        ("string", Some("enum")) if field["values"].is_array() => (field.clone(), CHOICE),
        ("string", _) => (json!({"type":"string"}), TEXT),
        ("int", _) => (json!({"type":"int"}), NUMBER),
        // The server has no argument type for a bigint.
        ("bigint" | "decimal", _) => (json!({"type":"decimal"}), NUMBER),
        ("bool", _) => (json!({"type":"bool"}), FLAG),
        ("date", _) => (json!({"type":"date"}), NUMBER),
        ("datetime", _) => (json!({"type":"datetime"}), MOMENT),
        ("uuid", _) => (json!({"type":"uuid"}), CHOICE),
        _ => return None,
    })
}

impl Argument {
    pub(super) fn for_column(info: &Value, attrs: &Value, page: &Value, filters: &[Filter], locale: &Option<Box<str>>) -> Option<Self> {
        let name = info["name"].as_str().filter(|name| !name.is_empty())?;
        if !model::table_column_visible(attrs, page) || info["access"]["select"] == false || info["mainField"]["field"]["access"]["select"] == false {
            return None;
        }
        let (kind, ops) = column_kind(info)?;
        let applied = filters.iter().find(|f| f.column == name).cloned();
        let column = Column {
            op: applied.as_ref().map_or(ops[0], |f| f.op),
            ops,
            pun: ops == NAME || ops == REFERENCE,
            name: name.into(),
            kind,
            applied,
        };
        Some(Self {
            // A dot or a colon needs quotes in FunQL, so no declared argument gets this name by accident.
            name: format!("column:{name}"),
            caption: model::label(&attrs["caption"]).filter(|s| !s.trim().is_empty()).unwrap_or(name).into(),
            info: json!({"argType":column.value_kind(),"optional":true,"attributeTypes":info["attributeTypes"],"cellAttributeTypes":info["cellAttributeTypes"]}),
            attrs: Value::Null,
            value: column.applied.as_ref().map(|f| f.value.clone()).filter(|v| !v.is_null()),
            names: Default::default(),
            display: String::new(),
            locale: locale.clone(),
            column: Some(Box::new(column)),
        })
    }

    // Returns whether the value typed for the previous operator can stay.
    pub(super) fn set_op(&mut self, op: Op) -> bool {
        let Some(column) = &mut self.column else { return true };
        let textual = column.op.textual();
        column.op = op;
        self.info["argType"] = column.value_kind();
        op.unary() || textual == op.textual() || column.kind["type"] == "string"
    }

    pub(super) fn restore_op(&mut self) {
        if let Some(column) = &self.column {
            let op = column.applied.as_ref().map_or(column.ops[0], |f| f.op);
            self.set_op(op);
        }
    }

    pub(super) fn condition(&self, raw: Option<&Value>) -> Result<Option<Filter>, String> {
        let Some(column) = &self.column else { return Ok(None) };
        let filter = |value: Value| Filter {
            column: column.name.clone(),
            op: column.op,
            kind: match self.kind()["type"].as_str() {
                Some("reference") => "int",
                Some("enum") => "string",
                kind => kind.unwrap_or_default(),
            }
            .into(),
            // Emptiness of a column without a known entity is that of its name.
            pun: column.pun && (column.op.textual() || column.kind["type"] == "string"),
            value,
        };
        if column.op.unary() {
            return Ok(Some(filter(Value::Null)));
        }
        let Some(raw) = raw.filter(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty())) else {
            return Ok(None);
        };
        self.scalar(self.kind(), raw).map(|value| Some(filter(value)))
    }
}
