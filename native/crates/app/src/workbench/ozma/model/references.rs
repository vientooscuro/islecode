//! OzmaCRM state/entries.ts::fetchEntriesByDomainByIds and Board.vue::groupInfo.
//! Resolve only IDs on the current page, in the same scope as the field's picker.
use super::*;
use crate::workbench::ozma::navigation;

const MAX_SOURCES: usize = 8;
const MAX_IDS: usize = 250;
const MAX_IDS_PER_SOURCE: usize = 5000;

#[derive(Clone, Copy, PartialEq)]
enum Position {
    Cell(usize, usize),
    Argument(usize),
}

fn group(sources: &mut Vec<Source>, source: Value) -> Option<&mut Source> {
    if let Some(index) = sources.iter().position(|g| g.source == source) {
        return Some(&mut sources[index]);
    }
    if sources.len() >= MAX_SOURCES {
        return None;
    }
    sources.push(Source { source, batches: BTreeMap::new(), current: 0 });
    sources.last_mut()
}

struct Source {
    source: Value,
    batches: BTreeMap<i64, usize>,
    current: usize,
}

impl Source {
    fn add(&mut self, batches: &mut Vec<Batch>, position: Position, ids: impl Iterator<Item = i64>) -> Option<usize> {
        let mut last = None;
        for id in ids {
            let index = if let Some(&batch) = self.batches.get(&id) {
                batch
            } else {
                if self.batches.len() == MAX_IDS_PER_SOURCE {
                    continue;
                }
                if self.batches.len().is_multiple_of(MAX_IDS) {
                    self.current = batches.len();
                    batches.push(Batch {
                        source: self.source.clone(),
                        ids: BTreeMap::new(),
                        finish: Vec::new(),
                        board: false,
                    });
                }
                self.batches.insert(id, self.current);
                self.current
            };
            let positions = batches[index].ids.entry(id).or_default();
            if positions.last() != Some(&position) {
                positions.push(position);
            }
            last = Some(index.max(last.unwrap_or(0)));
        }
        last
    }
}

pub(in crate::workbench::ozma) struct Batch {
    source: Value,
    ids: BTreeMap<i64, Vec<Position>>,
    // Process batches in request order. A long array is formatted once, after its last batch.
    finish: Vec<Position>,
    board: bool,
}

impl Batch {
    pub fn request(&self) -> Value {
        json!({"type":"options","source":self.source,"ids":self.ids.keys().collect::<Vec<_>>(),"offset":0,"limit":self.ids.len()})
    }

    pub fn apply(&self, model: &mut Model, reply: &Value) {
        for item in reply["options"].as_array().into_iter().flatten().take(MAX_IDS) {
            let (Some(id), Some(label)) = (item["id"].as_i64(), item["label"].as_str()) else { continue };
            let Some(positions) = self.ids.get(&id) else { continue };
            if self.board {
                model.board_labels.insert(id, label.to_owned());
            }
            for &position in positions {
                match position {
                    Position::Cell(row, col) => { model.names.entry((row, col)).or_default().insert(id, label.to_owned()); }
                    Position::Argument(index) => {
                        if let Some(args) = &mut model.arguments {
                            args.fields[index].names.insert(id, label.to_owned());
                        }
                    }
                }
            }
        }
        if self.board {
            model.board.take();
        }
        for &position in &self.finish {
            match position {
                Position::Cell(row, col) => {
                    if model.names.contains_key(&(row, col)) {
                        model.format_cell(row, col);
                    }
                }
                Position::Argument(index) => {
                    if let Some(args) = &mut model.arguments {
                        args.fields[index].format();
                    }
                }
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
        if let Some(view) = self.reference_options(row, col, home)? {
            source["view"] = view;
        }
        Ok(source)
    }

    pub(in crate::workbench::ozma) fn reference_options(&self, row: Option<usize>, col: usize, home: &str) -> Result<Option<Value>, &'static str> {
        for key in ["options_view", "entries_view", "constraint_view"] {
            let link = if let Some(r) = row {
                self.attr(r, col, key)
            } else {
                self.column_attrs[col].get(key).unwrap_or(&self.attrs[key])
            };
            if !link.is_null() {
                return navigation::target(link, home, None).filter(|q| q["new"] != true).map(Some).ok_or("Invalid options view.");
            }
        }
        Ok(None)
    }

    pub fn array_label(&self, row: usize, col: usize, value: &Value) -> String {
        self.array_label_text(row, col, value).into_owned()
    }

    pub(in crate::workbench::ozma) fn array_label_text<'a>(&'a self, row: usize, col: usize, value: &'a Value) -> std::borrow::Cow<'a, str> {
        if let Some(id) = value.as_i64()
            && let Some(label) = self.names.get(&(row, col)).and_then(|map| map.get(&id))
        {
            return std::borrow::Cow::Borrowed(label);
        }
        self.enum_label_text(col, value)
    }

    pub fn remember_array(&mut self, row: usize, col: usize, names: impl Iterator<Item = (i64, String)>) {
        self.names.entry((row, col)).or_default().extend(names);
    }

    pub fn label_batches(&self, home: &str) -> Vec<Batch> {
        self.collect_label_batches(home, true)
    }

    pub fn row_label_batches(&self, home: &str) -> Vec<Batch> {
        self.collect_label_batches(home, false)
    }

    fn collect_label_batches(&self, home: &str, include_arguments: bool) -> Vec<Batch> {
        let mut batches: Vec<Batch> = vec![];
        if self.attrs["type"] == "board"
            && let Some(col) = self.column_attrs.iter().position(|a| a["board_group"] == true)
            && let main = &self.column_info[col]["mainField"]
            && main["field"]["fieldType"]["type"] == "reference"
            && main["name"].is_string()
            && let Some(lanes) = self.attrs["board_columns"].as_array()
        {
            let ids: BTreeMap<_, _> = lanes.iter().filter_map(Value::as_i64).take(MAX_IDS).map(|id| (id, Vec::new())).collect();
            if !ids.is_empty() {
                batches.push(Batch {
                    source: json!({"entity":self.main,"field":main["name"]}),
                    ids,
                    finish: Vec::new(),
                    board: true,
                });
            }
        }
        let mut sources: Vec<Source> = Vec::new();
        let mut labeled = Vec::new();
        for (row, cells) in self.rows.iter().enumerate() {
            for (col, cell) in cells.iter().enumerate() {
                if !cell.select_allowed || cell.kind["type"] != "array" || cell.kind["subtype"]["type"] != "reference"
                    || !self.visible(row, col) || !self.control(row, col).is_empty()
                {
                    continue;
                }
                let Some(values) = self.value(row, col).as_array().filter(|a| !a.is_empty()) else {
                    continue;
                };
                let names = self.names.get(&(row, col));
                let mut missing = values.iter().filter_map(Value::as_i64).filter(|id| names.is_none_or(|labels| !labels.contains_key(id))).peekable();
                let last = if missing.peek().is_some() {
                    let Ok(source) = self.picker_source(Some(row), col, home) else { continue };
                    let Some(group) = group(&mut sources, source) else { continue };
                    group.add(&mut batches, Position::Cell(row, col), missing)
                } else {
                    None
                };
                if let Some(names) = names {
                    labeled.push(((row, col), names, last));
                } else if let Some(last) = last {
                    batches[last].finish.push(Position::Cell(row, col));
                }
            }
        }
        if include_arguments && let Some(arguments) = &self.arguments {
            for &index in &arguments.visible {
                let arg = &arguments.fields[index];
                let Some(value) = arg.value.as_ref() else { continue };
                let mut ids = value.as_i64().into_iter().chain(value.as_array().into_iter().flatten().filter_map(Value::as_i64)).peekable();
                if ids.peek().is_none() { continue }
                let Ok(source) = arg.source(home) else { continue };
                let Some(group) = group(&mut sources, source) else { continue };
                let position = Position::Argument(index);
                if let Some(last) = group.add(&mut batches, position, ids) {
                    batches[last].finish.push(position);
                }
            }
        }
        // A different row may have requested the same ID. Let the directory response
        // replace its fallback label in this picker scope without requesting it twice.
        if !sources.is_empty() {
            for ((row, col), names, mut last) in labeled {
                let Ok(source) = self.picker_source(Some(row), col, home) else { continue };
                let Some(group) = sources.iter().find(|g| g.source == source) else { continue };
                for id in names.keys() {
                    if let Some(&batch) = group.batches.get(id) {
                        batches[batch].ids.entry(*id).or_default().push(Position::Cell(row, col));
                        last = Some(batch.max(last.unwrap_or(0)));
                    }
                }
                if let Some(last) = last {
                    batches[last].finish.push(Position::Cell(row, col));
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
    fn userview_revision_array_labels_share_batches_across_rows_without_losing_board_groups() {
        let mut page = records::tests::writable();
        page["result"]["attributes"] = json!({"type":"board","board_columns":[9]});
        page["result"]["columnAttributes"][1]["board_group"] = true.into();
        page["info"]["columns"][1]["mainField"]["field"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"lanes"}});
        page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
        page["result"]["rows"] = Value::Array((1..=2001).map(|id| json!({"values":[{},{"value":9},{"value":[1,id]}]})).collect());
        let mut model = Model::parse(&page).unwrap();
        let batches = model.label_batches("crm");
        let mut seen = BTreeSet::new();
        for batch in &batches {
            let request = batch.request();
            let ids = request["ids"].as_array().unwrap();
            assert!(!ids.is_empty() && ids.len() <= 250);
            if request["source"]["field"] == "stage" {
                batch.apply(&mut model, &json!({"options":[{"id":9,"label":"Review"}]}));
            } else {
                assert_eq!(request["source"]["entity"]["name"], "people");
                let options = ids.iter().map(|id| {
                    assert!(seen.insert(id.as_i64().unwrap()), "requested a duplicate ID within one source");
                    json!({"id":id,"label":format!("Person {id}")})
                }).collect::<Vec<_>>();
                batch.apply(&mut model, &json!({"options":options}));
            }
        }
        assert_eq!(seen.len(), 2001);
        assert_eq!(batches.len(), 10);
        assert_eq!(model.board_labels[&9], "Review");
        assert_eq!(model.rows[2000][2].display, "Person 1, Person 2001");
    }

    #[test]
    fn array_names_stay_in_scope_even_when_labels_contain_commas() {
        let mut p = records::tests::writable();
        p["result"]["attributes"]["type"] = "form".into();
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
