//! OzmaCRM components/views/Board.vue. A drop changes only the dragged record. In particular,
//! mounting a board must not write random ranks to records with missing or duplicate orders.
mod render;
pub(super) mod scroll;

use super::model::Model;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(super) struct Board {
    group: usize,
    order: Option<usize>,
    width: f32,
    lanes: Vec<Lane>,
    // A drag from a previous page, a reordered draft, or a different workbench must never
    // resolve its row number against the new projection.
    generation: Arc<()>,
}

#[derive(Clone, Debug)]
struct Lane {
    value: Value,
    title: String,
    cards: Vec<Card>,
    height: f32,
}

#[derive(Clone, Debug)]
struct Card {
    row: usize,
    rank: Option<f64>,
    lines: Vec<usize>,
    editable: bool,
    tools: bool,
}

impl Model {
    pub(super) fn board_row_disabled(&self, row: usize) -> bool {
        self.attrs["soft_disabled"] == true || self.row_attrs[row]["soft_disabled"] == true
    }

    fn board_row_title(&self, row: usize) -> Option<&str> {
        let attrs = &self.row_attrs[row];
        if self.board_row_disabled(row) || attrs["visible"] == false {
            return None;
        }
        ["title", "label"].into_iter().find_map(|key| {
            let value = &attrs[key];
            if value["visible"] == false || value["disabled"] == true || value["soft_disabled"] == true {
                return None;
            }
            // Only text and UserStrings are public labels. A reference or action object can carry internal names and IDs.
            let text = value.is_string()
                || value["strings"].is_object()
                || (value["schema"].is_string() && value["message"].is_string())
                || value["default"].is_string()
                || value["en"].is_string()
                || value[&exthost::language_packs::nls().language].is_string();
            if !text || value.get("id").is_some() {
                return None;
            }
            self.user_label(value).map(str::trim).filter(|s| !s.is_empty())
        })
    }

    // A lane supplies initial values, even for fields locked against subsequent edits.
    fn insert_board_card(&mut self, preselect: Value, position: Vec<(usize, Value)>) -> Result<usize, String> {
        let mut defaults = match preselect {
            Value::Object(values) => values,
            _ => Default::default(),
        };
        for (col, raw) in position {
            let (name, value) = self.board_default(col, &raw)?;
            defaults.insert(name, value);
        }
        self.insert(&Value::Object(defaults), vec![])
    }
}

const MIN_CARD_HEIGHT: f32 = 48.;

type Patch = Vec<(usize, usize, Value)>;

const INVALID_RANK: &str = "These cards have missing or overlapping positions. Set distinct values in the board order field before reordering.";

fn caption(value: &Value) -> Option<&str> {
    super::model::label(value).filter(|s| !s.is_empty())
}

fn mapped_title(column: &Value, id: &Value) -> Option<String> {
    let mapping = ["cellAttributeTypes", "attributeTypes"]
        .into_iter()
        .map(|key| &column[key]["text"]["mapping"])
        .find(|m| m.is_object())?;
    let value = mapping["entries"].as_array()?.iter().find(|entry| entry["when"] == *id);
    value.and_then(|entry| caption(&entry["value"])).or_else(|| caption(&mapping["default"])).map(str::to_owned)
}

fn column_value(raw: &Value, kind: &Value) -> Option<Value> {
    let id = raw.get("id").unwrap_or(raw);
    if id.is_null() || id.is_object() || id.is_array() {
        return None;
    }
    match kind["type"].as_str() {
        Some("enum") if !kind["values"].as_array()?.contains(id) => None,
        Some("reference") => id.as_i64().map(Value::from),
        Some("int") => id.as_i64().or_else(|| id.as_str()?.parse().ok()).map(Value::from),
        Some("decimal") => id.as_f64().or_else(|| id.as_str()?.parse().ok()).filter(|v| v.is_finite()).map(Value::from),
        Some("bool") => id.as_bool().or_else(|| id.as_str()?.parse().ok()).map(Value::from),
        Some("array") => None,
        _ => Some(id.clone()),
    }
}

fn next_rank(before: Option<f64>, after: Option<f64>) -> Result<f64, &'static str> {
    let rank = match (before, after) {
        (None, None) => 0.,
        (Some(n), None) => n + 1.,
        (None, Some(n)) => n - 1.,
        (Some(a), Some(b)) => a.midpoint(b),
    };
    if !rank.is_finite() || before.is_some_and(|n| n >= rank) || after.is_some_and(|n| n <= rank) {
        return Err(INVALID_RANK);
    }
    Ok(rank)
}

fn card_field(model: &Model, row: usize, col: usize, group: usize, order: Option<usize>) -> (bool, bool) {
    let visible = model.attr(row, col, "visible").as_bool().unwrap_or(col != group && Some(col) != order);
    if !visible || model.attr(row, col, "control") == "buttons" {
        return (false, false);
    }
    // Empty fields still belong to the record form, even when no line is drawn.
    let cell = &model.rows[row][col];
    (!cell.card_text().trim().is_empty(), cell.editable && model.control(row, col) != "iframe")
}

impl Board {
    pub(super) fn get(model: &Model) -> Result<&Self, &'static str> {
        model.board.get_or_init(|| Self::project(model)).as_ref().map_err(|e| *e)
    }

    pub(super) fn same_card_layout(&self, old: &Model, row: usize, page: &Model, index: usize) -> bool {
        old.value(row, self.group) == page.value(index, self.group)
            && old.rows[row][self.group].display == page.rows[index][self.group].display
            && old.rows[row][self.group].kind == page.rows[index][self.group].kind
            && self.order.is_none_or(|col| old.value(row, col) == page.value(index, col))
            && old.can_delete(row) == page.can_delete(index)
            && old.row_actions[row].is_empty() == page.row_actions[index].is_empty()
            && (0..old.columns.len()).all(|col| {
                card_field(old, row, col, self.group, self.order) == card_field(page, index, col, self.group, self.order)
            })
    }

    fn project(model: &Model) -> Result<Self, &'static str> {
        let group = model
            .column_attrs
            .iter()
            .position(|attrs| attrs["board_group"] == true)
            .ok_or("Choose a grouping field with the board_group attribute.")?;
        let column = &model.column_info[group];
        let kind = column["mainField"]["field"]
            .get("fieldType")
            .or_else(|| model.rows.first().map(|r| &r[group].kind).filter(|k| k.is_object()))
            .unwrap_or(&column["valueType"]);
        let order = model
            .column_attrs
            .iter()
            .position(|attrs| attrs["board_order"] == true)
            .filter(|&col| model.column_info[col]["valueType"]["type"] == "decimal");
        let choices = model.attrs["board_columns"]
            .as_array()
            .or_else(|| (kind["type"] == "enum").then(|| kind["values"].as_array()).flatten())
            .ok_or("Set board_columns to the list of values to display.")?;
        let mut lanes = Vec::with_capacity(choices.len());
        let mut groups = HashMap::with_capacity(choices.len());
        for raw in choices {
            let Some(value) = column_value(raw, kind) else { continue };
            if groups.contains_key(&value) {
                continue;
            }
            let title = caption(&raw["name"])
                .map(str::to_owned)
                .or_else(|| mapped_title(column, &value))
                .or_else(|| model.board_labels.get(&value.as_i64()?).cloned())
                .or_else(|| value.as_str().map(str::to_owned))
                .unwrap_or_else(|| value.to_string());
            groups.insert(value.clone(), lanes.len());
            lanes.push(Lane {
                value,
                title,
                cards: Vec::new(),
                height: 0.,
            });
        }
        if lanes.is_empty() {
            return Err("No board_columns match the grouping field.");
        }
        for (row, cells) in model.rows.iter().enumerate() {
            if model.deleted(row) {
                continue;
            }
            let raw = model.value(row, group);
            let decimal = (kind["type"] == "decimal").then(|| raw.as_f64().map(Value::from)).flatten();
            let Some(&index) = groups.get(decimal.as_ref().unwrap_or(raw)) else { continue };
            let lane = &mut lanes[index];
            if kind["type"] == "reference" && !cells[group].dirty && !cells[group].display.is_empty() && lane.title == raw.to_string() {
                lane.title = cells[group].display.clone();
            }
            let mut lines = Vec::new();
            let mut editable = false;
            for col in 0..cells.len() {
                let (line, edit) = card_field(model, row, col, group, order);
                editable |= edit;
                if line {
                    lines.push(col);
                }
            }
            let rank = order.and_then(|col| model.value(row, col).as_f64());
            let actions = !model.row_actions[row].is_empty();
            let tools = model.can_delete(row) || model.is_new(row) || actions;
            lane.height += (16. + 32. * lines.len() as f32).max(MIN_CARD_HEIGHT) + 8. + if actions { 40. } else { 0. };
            lane.cards.push(Card { row, rank, lines, editable, tools });
        }
        if order.is_some() {
            for lane in &mut lanes {
                lane.cards.sort_by(|a, b| a.rank.unwrap_or(0.).total_cmp(&b.rank.unwrap_or(0.)));
            }
        }
        let width = &model.attrs["board_column_width"];
        let width = width
            .as_f64()
            .or_else(|| width.as_str()?.parse().ok())
            .filter(|v| (40. ..=32768.).contains(v))
            .unwrap_or(300.) as f32;
        Ok(Self {
            group,
            order,
            lanes,
            width,
            generation: Arc::new(()),
        })
    }

    fn create_defaults(&self, lane: &Lane) -> Result<Vec<(usize, Value)>, &'static str> {
        let mut values = vec![(self.group, lane.value.clone())];
        if let Some(order) = self.order {
            let last = lane.cards.last().map(|c| c.rank.ok_or(INVALID_RANK)).transpose()?;
            values.push((order, Value::from(next_rank(last, None)?)));
        }
        Ok(values)
    }

    fn create_link(&self, model: &Model, defaults: &[(usize, Value)]) -> Option<Value> {
        let mut link = model.attrs["card_create_view"].clone();
        let target = link.get("ref").unwrap_or(&link);
        target["name"].as_str()?;
        let mut values = link
            .get("default_values")
            .or_else(|| link.get("defaultValues"))
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        for (col, value) in defaults {
            values[model.column_info[*col]["name"].as_str()?] = value.clone();
        }
        link["default_values"] = values;
        if link.get("new").is_none() {
            link["new"] = Value::Bool(true);
        }
        Some(link)
    }

    // The target index is a gap in the original lane. Exclude the source card when locating
    // the neighbouring ranks; dropping immediately to either side of itself is a no-op.
    fn move_card(&self, model: &Model, row: usize, lane: &Lane, gap: usize) -> Result<Patch, &'static str> {
        let Some(cells) = model.rows.get(row).filter(|_| !model.deleted(row)) else {
            return Ok(vec![]);
        };
        if model.board_row_disabled(row) || gap > lane.cards.len() {
            return Ok(vec![]);
        }
        let mut patch = Vec::new();
        let original = model.value(row, self.group);
        if original != &lane.value && !(original.is_number() && original.as_f64() == lane.value.as_f64()) {
            if !cells[self.group].editable {
                return Err("The grouping field is read-only.");
            }
            patch.push((row, self.group, lane.value.clone()));
        } else if lane.cards.get(gap).is_some_and(|c| c.row == row) || gap.checked_sub(1).is_some_and(|prev| lane.cards[prev].row == row) {
            return Ok(vec![]);
        }
        if let Some(order) = self.order.filter(|&c| cells[c].editable) {
            let (before, after) = lane.cards.split_at(gap);
            let rank = |card: &Card| card.rank.ok_or(INVALID_RANK);
            let prev = before.iter().rev().find(|c| c.row != row).map(rank).transpose()?;
            let next = after.iter().find(|c| c.row != row).map(rank).transpose()?;
            let position = next_rank(prev, next)?;
            if model.value(row, order).as_f64() != Some(position) {
                patch.push((row, order, Value::from(position)));
            }
        }
        Ok(patch)
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::workbench::ozma) fn data() -> Value {
        let entity = json!({"schema":"crm","name":"deal"});
        let stage = json!({"fieldType":{"type":"enum","values":["new","doing","done"]},"access":{"update":true}});
        let rank = json!({"fieldType":{"type":"decimal"},"access":{"update":true}});
        let rows: Vec<_> = [(1, "new", 4), (2, "doing", 1), (3, "new", 2)]
            .into_iter()
            .map(|(id, group, order)| {
                json!({
                    "domainId":0,"entityIds":{"0":{"id":id}},"mainId":id,
                    "values":[{"value":group},{"value":order},{"value":format!("Deal {id}")}]
                })
            })
            .collect();
        json!({
            "permissions":{"crm.deal":{"isFrozen":false,"columnFields":{"stage":stage,"rank":rank}}},
            "info":{"mainEntity":{"entity":entity,"forInsert":false},
                "columns":[
                    {"name":"stage","valueType":{"type":"string"},"mainField":{"name":"stage","field":stage},
                        "cellAttributeTypes":{"text":{"mapping":{"entries":[{"when":"new","value":"New Leads"}]}}}},
                    {"name":"rank","valueType":{"type":"decimal"},"mainField":{"name":"rank","field":rank}},
                    {"name":"title","valueType":{"type":"string"}}
                ],
                "domains":{"0":{"stage":{"ref":{"entity":entity,"name":"stage"},"field":stage,"idColumn":0},
                    "rank":{"ref":{"entity":entity,"name":"rank"},"field":rank,"idColumn":0}}}
            },
            "result":{"rows":rows,"attributes":{"type":"board","board_column_width":260,
                "card_create_view":{"ref":{"schema":"crm","name":"deal_form"},"default_values":{"priority":"urgent"}}},
                "columnAttributes":[{"board_group":true,"visible":false},{"board_order":true},{"row_link":{"ref":{"schema":"crm","name":"deal_form"}}}]
            }
        })
    }

    #[test]
    fn board_scroll_tracks_unique_rows_and_falls_back_for_ambiguous_or_moved_cards() {
        use super::super::{Grid, PageQuery};
        use gpui::{ListOffset, px};
        let old = Model::parse(&data()).unwrap();
        let mut grid = Grid::default();
        grid.reset(&old);
        let top = ListOffset { item_ix: 1, offset_in_item: px(9.) };
        let board = Board::get(&old).unwrap();
        assert_eq!(board.lanes[0].cards[1].row, 0);
        grid.board_scroll.viewport(&old, board, 0.).list(0).unwrap().scroll_to(top);
        for (change, expected) in [("insert", 2), ("duplicate", 1), ("rank", 1), ("lane", 1)] {
            let mut page = data();
            let rows = &mut page["result"]["rows"];
            let mut added = rows[0].clone();
            added["mainId"] = json!(if change == "duplicate" { 1 } else { 4 });
            added["entityIds"]["0"]["id"] = added["mainId"].clone();
            rows.as_array_mut().unwrap().insert(0, added);
            if change == "rank" {
                rows[1]["values"][1]["value"] = json!(-1);
            } else if change == "lane" {
                rows[1]["values"][0]["value"] = json!("doing");
            }
            let model = Model::parse(&page).unwrap();
            let mut next = Grid::default();
            next.restore(&model, &PageQuery::default(), None, *grid.remember(&old, None));
            assert!(model.board.get().is_none());
            let list = next.board_scroll.viewport(&model, Board::get(&model).unwrap(), 0.).list(0).unwrap();
            assert_eq!(list.logical_scroll_top(), ListOffset { item_ix: expected, ..top }, "{change}");
        }
    }

    #[test]
    fn board_scroll_reuses_the_projection_for_a_text_patch_but_not_a_line_change() {
        use super::super::realtime::Patch;
        let mut model = Model::parse(&data()).unwrap();
        let generation = Board::get(&model).unwrap().generation.clone();
        for text in ["Renamed", ""] {
            let mut patch = data();
            patch["result"]["rows"].as_array_mut().unwrap().truncate(1);
            patch["result"]["rows"][0]["values"][2]["value"] = json!(text);
            let delta = Patch::parse(json!({"base":"a","length":3,"indices":[0],"moves":[]}), "a", 3, 3, 1).unwrap();
            model.apply_rows(Model::parse(&patch).unwrap(), &delta);
            let board = Board::get(&model).unwrap();
            assert_eq!(Arc::ptr_eq(&generation, &board.generation), !text.is_empty());
            assert_eq!(board.lanes[0].cards[1].lines.is_empty(), text.is_empty());
            assert_eq!(model.rows[0][2].card_text(), text);
        }
    }

    #[test]
    fn user_string_lane_names_and_mapped_titles_keep_the_group_values() {
        let mut payload = data();
        payload["result"]["attributes"]["board_columns"] = json!([
            "new", {"id":"doing","name":{"schema":"crm","message":"In Progress"}}, "done"
        ]);
        payload["info"]["columns"][0]["cellAttributeTypes"]["text"]["mapping"] = json!({
            "entries":[{"when":"new","value":{"schema":"crm","message":"New"}}],
            "default":{"strings":{"en":"Done"},"default":"Fallback"}
        });
        let model = Model::parse(&payload).unwrap();
        let board = Board::get(&model).unwrap();
        assert_eq!(board.lanes[0].title, "New");
        assert_eq!(board.lanes[1].title, "In Progress");
        assert_eq!(board.lanes[2].title, "Done");
        assert_eq!(board.lanes[1].value, "doing");
    }

    #[test]
    fn declared_lanes_include_empty_groups_and_keep_hidden_keys_out_of_cards() {
        let model = Model::parse(&data()).unwrap();
        let board = Board::get(&model).unwrap();
        assert_eq!(board.width, 260.);
        assert_eq!(board.lanes[0].title, "New Leads");
        let cards = &board.lanes[0].cards;
        assert_eq!(cards.iter().map(|c| c.row).collect::<Vec<_>>(), [2, 0]);
        assert_eq!(cards[0].lines, [2]);
        assert_eq!(model.row_link(cards[0].row).unwrap()["ref"]["name"], "deal_form");
        assert!(board.lanes[2].cards.is_empty());
        let defaults = board.create_defaults(&board.lanes[0]).unwrap();
        let link = board.create_link(&model, &defaults).unwrap();
        assert_eq!(link["default_values"], json!({"stage":"new","rank":5.0,"priority":"urgent"}));
        assert_eq!(link["new"], true);
    }

    #[test]
    fn drops_use_adjacent_ranks_and_never_patch_other_records() {
        let model = Model::parse(&data()).unwrap();
        let board = Board::get(&model).unwrap();
        let lane = &board.lanes[0];
        assert_eq!(board.move_card(&model, 1, lane, 1).unwrap(), [(1, 0, json!("new")), (1, 1, json!(3.0))]);
        assert!(board.move_card(&model, 2, lane, 1).unwrap().is_empty());
        assert_eq!(board.move_card(&model, 2, lane, 2).unwrap(), [(2, 1, json!(5.0))]);
        assert_eq!(board.move_card(&model, 0, &board.lanes[2], 0).unwrap(), [(0, 0, json!("done")), (0, 1, json!(0.0))]);
        assert!(!model.dirty());
    }

    #[test]
    fn conflicting_orders_and_read_only_groups_are_not_implicitly_rewritten() {
        let mut payload = data();
        payload["result"]["rows"][0]["values"][1]["value"] = json!(2);
        let model = Model::parse(&payload).unwrap();
        let board = Board::get(&model).unwrap();
        assert_eq!(board.move_card(&model, 1, &board.lanes[0], 1), Err(INVALID_RANK));
        assert!(!model.dirty());
        payload["permissions"]["crm.deal"]["columnFields"]["stage"]["access"]["update"] = json!(false);
        let model = Model::parse(&payload).unwrap();
        let board = Board::get(&model).unwrap();
        assert!(board.move_card(&model, 1, &board.lanes[2], 0).is_err());
    }

    #[test]
    fn reference_titles_use_declared_names_or_the_referenced_value() {
        let mut payload = data();
        payload["info"]["columns"][0]["mainField"]["field"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"stage"}});
        payload["result"]["attributes"]["board_columns"] = json!([7,{"id":8,"name":"Approved"}]);
        payload["result"]["rows"][0]["values"][0] = json!({"value":7,"pun":"Review"});
        let model = Model::parse(&payload).unwrap();
        let board = Board::get(&model).unwrap();
        assert_eq!(board.lanes[0].title, "Review");
        assert_eq!(board.lanes[1].title, "Approved");
        assert_eq!(board.lanes[0].cards[0].row, 0);
    }
}
