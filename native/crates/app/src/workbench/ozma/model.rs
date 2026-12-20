//! OzmaCRM's user_views/combined.ts binds updates to domain fields, not displayed column names.
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Record {
    schema: String,
    entity: String,
    id: i64,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Field(Record, String);

pub struct Cell {
    pub display: String,
    pub editable: bool,
    pub nullable: bool,
    pub dirty: bool,
    field: Option<Field>,
    kind: Value,
    initial: Value,
    pun: Option<String>,
}

impl Cell {
    pub fn hint(&self) -> String {
        match self.kind["type"].as_str() {
            Some("reference") => "Record ID".to_owned(),
            Some("enum") => self.kind["values"].to_string(),
            Some(kind) => kind.to_owned(),
            None => String::new(),
        }
    }
}

#[derive(Clone)]
pub struct Action {
    pub caption: String,
    pub schema: String,
    pub name: String,
    pub args: Value,
    pub confirm: Option<String>,
}

pub struct Model {
    pub form: bool,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    pub actions: Vec<Action>,
    pub row_actions: Vec<Vec<Action>>,
    aliases: BTreeMap<Field, Vec<(usize, usize)>>,
    changes: BTreeMap<Field, Value>,
}

fn label(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value["en"].as_str())
        .or_else(|| value.as_object()?.values().find_map(Value::as_str))
}

fn display(value: &Value) -> String {
    match value {
        Value::Null => "NULL".into(),
        Value::String(s) => s.clone(),
        _ => value.to_string(),
    }
}

// Match links.ts attrToActionLink. Only selection buttons implicitly receive row IDs.
fn buttons(value: &Value, selection: Option<i64>, actions: &mut Vec<Action>) {
    if let Some(buttons_list) = value.as_array() {
        for button in buttons_list {
            buttons(button, selection, actions);
        }
        return;
    }
    if !value.is_object() || value["visible"] == false || value["disabled"] == true || value["soft_disabled"] == true {
        return;
    }
    if !value["action"].is_object() {
        if value["buttons"].is_array() {
            buttons(&value["buttons"], selection, actions);
        }
        return;
    }
    let selected = matches!(value["display"].as_str(), Some("selection_panel" | "selectionPanel"));
    if selected != selection.is_some() {
        return;
    }
    let (Some(schema), Some(name)) = (value["action"]["schema"].as_str(), value["action"]["name"].as_str()) else {
        return;
    };
    let mut args = match value.get("args") {
        None => json!({}),
        Some(args) if args.is_object() => args.clone(),
        _ => return,
    };
    if let Some(id) = selection
        && args.get("ids").is_none()
    {
        args["ids"] = json!([id]);
    }
    let confirm = &value["confirm"];
    actions.push(Action {
        caption: label(&value["caption"]).or_else(|| label(&value["name"])).unwrap_or(name).into(),
        schema: schema.into(),
        name: name.into(),
        args,
        confirm: label(&confirm["message"])
            .or_else(|| label(&confirm["title"]))
            .or_else(|| confirm.as_str())
            .or_else(|| (confirm == true || confirm.is_object()).then_some("Run this action?"))
            .map(str::to_owned),
    });
}

fn binding<'a>(domain: &Value, ids: &Value, permissions: &'a Value) -> Option<(Field, &'a Value)> {
    if !domain["field"].is_object() || domain["field"]["isImmutable"] == true || domain["field"]["access"]["update"] == false {
        return None;
    }
    let target = match &domain["idColumn"] {
        Value::Number(n) => ids.get(n.to_string())?,
        Value::String(key) => ids.get(key)?,
        _ => return None,
    };
    let reference = &domain["ref"];
    let entity = target.get("subEntity").filter(|v| !v.is_null()).unwrap_or(&reference["entity"]);
    let schema = entity["schema"].as_str()?;
    let name = entity["name"].as_str()?;
    let field = reference["name"].as_str()?;
    let permission = &permissions[format!("{schema}.{name}")];
    let column = &permission["columnFields"][field];
    if permission["isFrozen"] == true || column["access"]["update"] != true || column["isImmutable"] == true || !column["fieldType"]["type"].is_string() {
        return None;
    }
    let record = Record {
        schema: schema.into(),
        entity: name.into(),
        id: target["id"].as_i64()?,
    };
    Some((Field(record, field.into()), column))
}

fn parse_value(kind: &Value, input: &str) -> Result<Value, String> {
    let value = input.trim();
    match kind["type"].as_str() {
        Some("string") => Ok(input.into()),
        Some("enum") if kind["values"].as_array().is_some_and(|a| a.iter().any(|v| v == input)) => Ok(input.into()),
        Some("enum") => Err(format!("Expected one of {}", kind["values"])),
        Some("int" | "reference") => value.parse::<i32>().map(Value::from).map_err(|_| "Expected an integer or record ID.".into()),
        Some("decimal") => value.parse::<serde_json::Number>().map(Value::Number).map_err(|_| "Expected a decimal number.".into()),
        Some("bool") => value.to_ascii_lowercase().parse::<bool>().map(Value::from).map_err(|_| "Expected true or false.".into()),
        Some("json") => serde_json::from_str(input).map_err(|e| e.to_string()),
        Some("array") => {
            let values = serde_json::from_str::<Vec<Value>>(input).map_err(|_| "Expected a JSON array.")?;
            let subtype = &kind["subtype"];
            if subtype["type"] == "json" {
                return Ok(Value::Array(values));
            }
            values.iter().map(|v| parse_value(subtype, &display(v))).collect::<Result<Vec<_>, _>>().map(Value::Array)
        }
        Some("date") => chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map(|_| Value::from(value))
            .map_err(|_| "Expected YYYY-MM-DD.".into()),
        Some("datetime") => chrono::DateTime::parse_from_rfc3339(value)
            .map(|_| Value::from(value))
            .map_err(|_| "Expected an ISO date and time with a time zone.".into()),
        Some("uuid" | "interval" | "localdatetime") => Ok(value.into()),
        _ => Err("Unsupported field type.".into()),
    }
}

impl Model {
    pub fn parse(payload: &Value) -> Result<Self, String> {
        let info = &payload["info"];
        let result = &payload["result"];
        let attrs = &result["attributes"];
        let columns = info["columns"].as_array().ok_or("Missing UserView columns.")?;
        let rows = result["rows"].as_array().ok_or("Missing UserView rows.")?;
        let visible: Vec<_> = columns.iter().enumerate().filter(|(i, _)| result["columnAttributes"][*i]["visible"] != false).collect();
        let mut model = Self {
            form: attrs["type"] == "form",
            columns: visible
                .iter()
                .map(|(i, col)| {
                    label(&result["columnAttributes"][*i]["caption"])
                        .or_else(|| col["name"].as_str())
                        .unwrap_or_default()
                        .into()
                })
                .collect(),
            rows: Vec::with_capacity(rows.len()),
            actions: Vec::new(),
            row_actions: Vec::with_capacity(rows.len()),
            aliases: BTreeMap::new(),
            changes: BTreeMap::new(),
        };
        let panel = attrs.get("buttons").unwrap_or(&attrs["panel_buttons"]);
        buttons(panel, None, &mut model.actions);
        for (row_index, row) in rows.iter().enumerate() {
            let mut actions = Vec::new();
            if let Some(id) = row["mainId"].as_i64() {
                buttons(panel, Some(id), &mut actions);
            }
            let row_attrs = &row["attributes"];
            buttons(&row_attrs["buttons"], None, &mut actions);
            let domain = row["domainId"].as_i64().and_then(|id| info["domains"].get(id.to_string()));
            let mut cells = Vec::with_capacity(visible.len());
            for &(i, col) in &visible {
                let attr = &result["columnAttributes"][i];
                let value = row["values"].get(i).ok_or("Missing UserView cell.")?;
                let cell_attrs = &value["attributes"];
                let disabled = [attrs, row_attrs, attr, cell_attrs].iter().any(|a| a["soft_disabled"] == true);
                let is_buttons = attr["control"] == "buttons" || attr["column_type"] == "buttons";
                if !disabled {
                    buttons(&cell_attrs["buttons"], None, &mut actions);
                    buttons(&cell_attrs["link"], None, &mut actions);
                    buttons(&attr["link"], None, &mut actions);
                    if is_buttons {
                        buttons(&value["value"], None, &mut actions);
                    }
                }
                let bound = domain
                    .and_then(|d| d.get(col["name"].as_str()?))
                    .and_then(|d| binding(d, &row["entityIds"], &payload["permissions"]));
                let (field, column) = match bound {
                    Some((field, column)) => {
                        model.aliases.entry(field.clone()).or_default().push((row_index, cells.len()));
                        (Some(field), column)
                    }
                    None => (None, &Value::Null),
                };
                let initial = value["value"].clone();
                let pun = if is_buttons {
                    Some(String::new())
                } else {
                    value.get("pun").filter(|v| !v.is_null()).map(display)
                };
                cells.push(Cell {
                    display: pun.clone().unwrap_or_else(|| display(&initial)),
                    editable: field.is_some() && !disabled && !is_buttons,
                    nullable: column["isNullable"] == true,
                    dirty: false,
                    field,
                    kind: column["fieldType"].clone(),
                    initial,
                    pun,
                });
            }
            model.rows.push(cells);
            model.row_actions.push(actions);
        }
        Ok(model)
    }

    pub fn input(&self, row: usize, col: usize) -> String {
        let cell = &self.rows[row][col];
        let value = cell.field.as_ref().and_then(|field| self.changes.get(field)).unwrap_or(&cell.initial);
        if value.is_null() {
            String::new()
        } else if cell.kind["type"] == "json" {
            value.to_string()
        } else {
            display(value)
        }
    }

    pub fn edit(&mut self, row: usize, col: usize, input: Option<&str>) -> Result<(), String> {
        let cell = self.rows.get(row).and_then(|r| r.get(col)).filter(|c| c.editable).ok_or("This cell is read-only.")?;
        let field = cell.field.clone().ok_or("Missing field binding.")?;
        let value = match input {
            Some(input) => parse_value(&cell.kind, input)?,
            None => Value::Null,
        };
        if value.is_null() && !cell.nullable {
            return Err("This field is required.".into());
        }
        if value == cell.initial {
            self.changes.remove(&field);
        } else {
            self.changes.insert(field.clone(), value);
        }
        self.refresh(&field);
        Ok(())
    }

    fn refresh(&mut self, field: &Field) {
        let value = self.changes.get(field);
        for &(row, col) in &self.aliases[field] {
            let cell = &mut self.rows[row][col];
            cell.dirty = value.is_some();
            cell.display = value.map(display).or_else(|| cell.pun.clone()).unwrap_or_else(|| display(&cell.initial));
        }
    }

    pub fn operations(&self) -> Vec<Value> {
        let mut updates = BTreeMap::<&Record, Value>::new();
        for (Field(record, name), value) in &self.changes {
            updates.entry(record).or_insert_with(|| json!({}))[name] = value.clone();
        }
        updates
            .into_iter()
            .map(|(record, fields)| {
                json!({
                    "type":"update", "entity":{"schema":record.schema,"name":record.entity}, "id":record.id, "fields":fields
                })
            })
            .collect()
    }

    pub fn dirty(&self) -> bool {
        !self.changes.is_empty()
    }

    pub fn discard(&mut self) {
        for field in std::mem::take(&mut self.changes).into_keys() {
            self.refresh(&field);
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::workbench::ozma) fn response() -> Value {
        let column = json!({"access":{"update":true},"isNullable":true,"fieldType":{"type":"int"}});
        let field = json!({"ref":{"entity":{"schema":"crm","name":"base"},"name":"score"},"idColumn":1,"field":column});
        json!({
            "permissions":{"crm.deals":{"columnFields":{"score":column,"weight":column}},"crm.base":{"columnFields":{"score":column}}},
            "info":{
                "columns":[{"name":"rating"},{"name":"amount"},{"name":"other"},{"name":"computed"}],
                "domains":{"0":{"rating":field, "amount":{"ref":{"entity":{"schema":"crm","name":"base"},"name":"weight"},"idColumn":1,"field":column},
                    "other":{"ref":field["ref"],"idColumn":2,"field":column}}}
            },
            "result":{"attributes":{"type":"form"},"rows":[{
                "domainId":0, "entityIds":{"1":{"id":1,"subEntity":{"schema":"crm","name":"deals"}},"2":{"id":1}},
                "values":[{"value":9,"pun":"Nine"},{"value":2},{"value":9},{"value":9}]
            }]}
        })
    }

    #[test]
    fn update_groups_aliases_by_actual_subentity_and_id() {
        let mut data = response();
        let repeated = data["result"]["rows"][0].clone();
        data["result"]["rows"].as_array_mut().unwrap().push(repeated);
        let mut model = Model::parse(&data).unwrap();
        assert_eq!(model.input(0, 0), "9");
        assert!(model.edit(0, 0, Some("oops")).is_err());
        assert!(!model.dirty());
        model.edit(0, 0, Some("12")).unwrap();
        assert_eq!(model.rows[1][0].display, "12");
        model.edit(0, 1, None).unwrap();
        model.edit(0, 2, Some("7")).unwrap();
        assert_eq!(
            model.operations(),
            vec![
                json!({"type":"update","entity":{"schema":"crm","name":"base"},"id":1,"fields":{"score":7}}),
                json!({"type":"update","entity":{"schema":"crm","name":"deals"},"id":1,"fields":{"score":12,"weight":null}})
            ]
        );
        model.discard();
        assert!(!model.dirty());
        assert_eq!(model.rows[1][0].display, "Nine");
    }

    #[test]
    fn permissions_disabled_immutable_and_computed_cells_are_read_only() {
        let mut data = response();
        data["permissions"]["crm.deals"]["columnFields"]["score"]["access"]["update"] = json!(false);
        data["permissions"]["crm.base"]["columnFields"]["score"]["isImmutable"] = json!(true);
        data["result"]["rows"][0]["values"][1]["attributes"] = json!({"soft_disabled":true});
        let mut model = Model::parse(&data).unwrap();
        for i in 0..4 {
            assert!(model.edit(0, i, Some("1")).is_err());
        }
        assert!(!model.dirty());
    }

    #[test]
    fn action_links_keep_explicit_arguments_and_selection_context() {
        let mut data = response();
        let action = json!({"schema":"crm","name":"submit"});
        data["result"]["attributes"]["buttons"] = json!([
            {"action":action,"visible":false},
            {"buttons":[{"action":action,"caption":"Submit","confirm":{"message":"Proceed?"},"args":{"mode":"all"}}]},
            {"action":action,"display":"selection_panel"}
        ]);
        data["result"]["rows"][0]["mainId"] = json!(42);
        let model = Model::parse(&data).unwrap();
        assert_eq!(model.actions.len(), 1);
        assert_eq!(model.actions[0].confirm.as_deref(), Some("Proceed?"));
        assert_eq!(model.actions[0].args, json!({"mode":"all"}));
        assert_eq!(model.row_actions[0][0].args, json!({"ids":[42]}));
    }
}
