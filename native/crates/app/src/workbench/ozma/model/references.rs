//! OzmaCRM state/entries.ts::fetchEntriesByDomainByIds and Board.vue::groupInfo.
//! Resolve only IDs on the current page, in the same scope as the field's picker.
use super::*;
use crate::workbench::ozma::navigation;

const MAX_SOURCES: usize = 8;
const MAX_IDS: usize = 250;

pub(in crate::workbench::ozma) struct Batch {
    source: Value,
    ids: BTreeSet<i64>,
    cells: Vec<(usize, usize)>,
    board: bool,
}

impl Batch {
    pub fn request(&self) -> Value {
        json!({"type":"options","source":self.source,"ids":self.ids,"offset":0,"limit":self.ids.len()})
    }

    pub fn apply(&self, model: &mut Model, reply: &Value) {
        let Some(options) = reply["options"].as_array() else { return };
        let labels: BTreeMap<_, _> = options
            .iter()
            .take(MAX_IDS)
            .filter_map(|item| {
                let id = item["id"].as_i64()?;
                if !self.ids.contains(&id) {
                    return None;
                }
                Some((id, item["label"].as_str()?))
            })
            .collect();
        if self.board {
            model.board_labels.extend(labels.iter().map(|(&id, &name)| (id, name.to_owned())));
            model.board.take();
        }
        for &(row, col) in &self.cells {
            let relevant = model
                .value(row, col)
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| {
                    let id = item.as_i64()?;
                    Some((id, labels.get(&id)?.to_string()))
                })
                .collect::<BTreeMap<_, _>>();
            if !relevant.is_empty() {
                model.names.entry((row, col)).or_default().extend(relevant);
                model.format_cell(row, col);
            }
        }
    }
}

impl Model {
    pub fn picker_source(&self, row: Option<usize>, col: usize, home: &str) -> Result<Value, &'static str> {
        let cell = self.field_cell(row, col).ok_or("Missing reference field.")?;
        let mut source = if cell.kind["type"] == "array" {
            json!({"entity":cell.kind["subtype"]["entity"]})
        } else {
            self.reference_source(row, col).ok_or("Missing reference binding.")?
        };
        for key in ["options_view", "entries_view", "constraint_view"] {
            let link = if let Some(r) = row {
                self.attr(r, col, key)
            } else {
                self.column_attrs[col].get(key).unwrap_or(&self.attrs[key])
            };
            if !link.is_null() {
                source["view"] = navigation::target(link, home, None).filter(|q| q["new"] != true).ok_or("Invalid options view.")?;
                break;
            }
        }
        Ok(source)
    }

    pub fn array_label(&self, row: usize, col: usize, value: &Value) -> String {
        if let Some(id) = value.as_i64()
            && let Some(label) = self.names.get(&(row, col)).and_then(|map| map.get(&id))
        {
            return label.clone();
        }
        self.enum_label(col, value)
    }

    pub fn remember_array(&mut self, row: usize, col: usize, names: impl Iterator<Item = (i64, String)>) {
        self.names.entry((row, col)).or_default().extend(names);
    }

    pub fn label_batches(&self, home: &str) -> Vec<Batch> {
        let mut batches: Vec<Batch> = vec![];
        if self.attrs["type"] == "board"
            && let Some(col) = self.column_attrs.iter().position(|a| a["board_group"] == true)
            && let main = &self.column_info[col]["mainField"]
            && main["field"]["fieldType"]["type"] == "reference"
            && main["name"].is_string()
            && let Some(lanes) = self.attrs["board_columns"].as_array()
        {
            let ids: BTreeSet<_> = lanes.iter().filter_map(Value::as_i64).take(MAX_IDS).collect();
            if !ids.is_empty() {
                batches.push(Batch {
                    source: json!({"entity":self.main,"field":main["name"]}),
                    ids,
                    cells: vec![],
                    board: true,
                });
            }
        }
        for (row, cells) in self.rows.iter().enumerate() {
            for (col, cell) in cells.iter().enumerate() {
                if cell.kind["type"] != "array" || cell.kind["subtype"]["type"] != "reference" || self.attr(row, col, "visible") == false || !self.control(row, col).is_empty() {
                    continue;
                }
                let Some(values) = self.value(row, col).as_array().filter(|a| !a.is_empty()) else {
                    continue;
                };
                let Ok(source) = self.picker_source(Some(row), col, home) else { continue };
                let mut ids = values.iter().filter_map(Value::as_i64).take(MAX_SOURCES * MAX_IDS).peekable();
                while ids.peek().is_some() {
                    let group = if let Some(batch) = batches.iter_mut().find(|b| !b.board && b.source == source && b.ids.len() < MAX_IDS) {
                        batch
                    } else if batches.len() < MAX_SOURCES {
                        batches.push(Batch {
                            source: source.clone(),
                            ids: BTreeSet::new(),
                            cells: vec![],
                            board: false,
                        });
                        batches.last_mut().unwrap()
                    } else {
                        break;
                    };
                    group.cells.push((row, col));
                    while group.ids.len() < MAX_IDS {
                        let Some(id) = ids.next() else { break };
                        group.ids.insert(id);
                    }
                }
            }
        }
        batches
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn array_names_stay_in_scope_even_when_labels_contain_commas() {
        let mut p = records::tests::writable();
        let kind = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        p["info"]["columns"][2]["valueType"] = kind;
        p["result"]["columnAttributes"][2] = json!({"options_view":{"ref":{"name":"team"},"args":{"active":true}}});
        p["result"]["rows"] = json!([
            {"values":[{},{},{"value":[4,2]}]},
            {"values":[{},{},{"value":[2,5]}]},
            {"values":[{},{},{"value":[3],"attributes":{"visible":false}}]}
        ]);
        let mut model = Model::parse(&p).unwrap();
        let batches = model.label_batches("crm");
        assert_eq!(batches.len(), 1);
        let op = batches[0].request();
        assert_eq!(op["ids"], json!([2, 4, 5]));
        assert_eq!(op["source"]["view"], json!({"name":"team","schema":"crm","args":{"active":true}}));
        batches[0].apply(
            &mut model,
            &json!({"options":[{"id":4,"label":"Team, West"},{"id":2,"label":"Sales"},{"id":3,"label":"Hidden"}]}),
        );
        assert_eq!(model.array_label(0, 2, &json!(4)), "Team, West");
        assert_eq!(model.rows[1][2].display, "Sales, 5");
        assert_eq!(model.rows[2][2].display, "3");
        assert!(!model.dirty());
    }
}
