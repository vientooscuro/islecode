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
    inferred_title: bool,
    revision: Arc<()>,
    cards: Vec<Card>,
    height: f32,
    // Estimated widths of the titles, sorted.
    titles: Vec<u16>,
}

#[derive(Clone, Debug)]
struct Card {
    row: usize,
    rank: Option<f64>,
    lines: Vec<usize>,
    editable: bool,
    tools: bool,
}

impl Lane {
    // column_value rejects null keys. Keep public fields of cards with a private
    // grouping field in one read-only lane, independent of their actual keys.
    fn restricted() -> Self {
        Self {
            value: Value::Null,
            title: super::chrome::label("Restricted Group"),
            inferred_title: false,
            revision: Arc::new(()),
            cards: Vec::new(),
            height: 0.,
            titles: Vec::new(),
        }
    }

    // How many titles need their second line at this width of a lane.
    fn long_titles(&self, width: f32) -> usize {
        self.titles.len() - self.titles.partition_point(|&title| f32::from(title) <= width - TITLE_INSET)
    }
}

impl Card {
    fn compare(&self, other: &Card) -> std::cmp::Ordering {
        self.rank.unwrap_or(0.).total_cmp(&other.rank.unwrap_or(0.)).then_with(|| self.row.cmp(&other.row))
    }

    fn height(&self, actions: bool) -> f32 {
        (16. + 32. * self.lines.len() as f32).max(MIN_CARD_HEIGHT) + 8. + if actions { 40. } else { 0. }
    }
}

impl Model {
    fn board_value(&self, row: usize, col: usize) -> Option<&Value> {
        self.rows[row][col].select_allowed.then(|| self.value(row, col))
    }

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
// The padding of the lane, of the card and of its lines.
const TITLE_INSET: f32 = 42.;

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
        old.board_value(row, self.group) == page.board_value(index, self.group)
            && old.rows[row][self.group].display == page.rows[index][self.group].display
            && old.rows[row][self.group].kind == page.rows[index][self.group].kind
            && self.order.is_none_or(|col| old.board_value(row, col) == page.board_value(index, col))
            && old.can_delete(row) == page.can_delete(index)
            && old.row_actions[row].is_empty() == page.row_actions[index].is_empty()
            && (0..old.columns.len()).all(|col| {
                card_field(old, row, col, self.group, self.order) == card_field(page, index, col, self.group, self.order)
            })
    }

    // The worker already projected the supplied rows. Splice their cards into
    // the sorted lanes. A changed binding invalidates drags independently of
    // the per-lane list state, which can survive changes in other columns.
    pub(super) fn apply_patch(&mut self, old: &Model, page: &mut Model, patch: &super::realtime::Patch) -> Option<()> {
        // Without a declared field, the first row determines both key
        // normalization and whether a reference pun supplies the title.
        let kind = Self::group_kind(old, self.group, 0);
        let first = match patch.order.first() {
            Some(&index) if index < old.rows.len() => Self::group_kind(old, self.group, index),
            Some(&index) => Self::group_kind(page, self.group, index - old.rows.len()),
            None => Self::group_kind(page, self.group, 0),
        };
        if first != kind || !page.rows.is_empty() && Self::group_kind(page, self.group, 0) != kind {
            return None;
        }
        let mut supplied = page.board.take().unwrap_or_else(|| Self::project(page)).ok()?;
        if self.lanes.last().is_some_and(|lane| lane.value.is_null()) && supplied.lanes.len() + 1 == self.lanes.len() {
            supplied.lanes.push(Lane::restricted());
        }
        if self.group != supplied.group || self.order != supplied.order || self.lanes.len() != supplied.lanes.len() {
            return None;
        }
        self.generation = Arc::new(());
        let sparse = patch.replacements && patch.indices.len() <= 32;
        if sparse {
            for &row in &patch.indices {
                let value = match old.board_value(row, self.group) {
                    Some(Value::Null) => continue,
                    Some(value) => value,
                    None => &Value::Null,
                };
                let Some(lane) = self.lanes.iter_mut().find(|lane| {
                    lane.value == *value || value.is_number() && lane.value.as_f64() == value.as_f64()
                }) else { continue };
                let rank = self.order.and_then(|col| old.board_value(row, col)?.as_f64()).unwrap_or(0.);
                let pos = lane.cards.binary_search_by(|card| {
                    card.rank.unwrap_or(0.).total_cmp(&rank).then_with(|| card.row.cmp(&row))
                }).ok()?;
                let card = lane.cards.remove(pos);
                lane.height -= card.height(!old.row_actions[row].is_empty());
                lane.revision = self.generation.clone();
            }
        }
        for (lane, incoming) in self.lanes.iter_mut().zip(supplied.lanes) {
            if lane.value != incoming.value {
                return None;
            }
            if !sparse {
                lane.cards.retain_mut(|card| {
                    let Some(to) = patch.reverse[card.row] else {
                        lane.height -= card.height(!old.row_actions[card.row].is_empty());
                        lane.revision = self.generation.clone();
                        return false;
                    };
                    if card.row != to {
                        card.row = to;
                        lane.revision = self.generation.clone();
                    }
                    true
                });
            }
            if !incoming.cards.is_empty() {
                lane.revision = self.generation.clone();
                lane.height += incoming.height;
                for mut card in incoming.cards {
                    card.row = patch.indices[card.row];
                    if sparse {
                        let pos = lane.cards.binary_search_by(|other| other.compare(&card)).err()?;
                        lane.cards.insert(pos, card);
                    } else {
                        lane.cards.push(card);
                    }
                }
            }
            if !sparse && Arc::ptr_eq(&lane.revision, &self.generation) {
                lane.cards.sort_unstable_by(Card::compare);
            }
        }
        if self.lanes.last().is_some_and(|lane| lane.value.is_null() && lane.cards.is_empty()) {
            self.lanes.pop();
        }
        Some(())
    }

    pub(super) fn update_titles(&mut self, model: &Model) {
        for lane in &mut self.lanes {
            if !lane.inferred_title || !Arc::ptr_eq(&lane.revision, &self.generation) {
                continue;
            }
            // Reference titles without a declared name or a domain label use
            // the first visible pun in source order, regardless of card rank.
            let raw = lane.value.to_string();
            let first = lane.cards.iter().map(|card| card.row).filter(|&r| {
                let cell = &model.rows[r][self.group];
                !cell.dirty && !cell.display.is_empty() && cell.display != raw
            }).min();
            lane.title = first.map(|r| model.rows[r][self.group].display.clone()).unwrap_or(raw);
        }
    }

    fn group_kind(model: &Model, group: usize, row: usize) -> &Value {
        let column = &model.column_info[group];
        column["mainField"]["field"]
            .get("fieldType")
            .or_else(|| model.rows.get(row).map(|r| &r[group].kind).filter(|k| k.is_object()))
            .unwrap_or(&column["valueType"])
    }

    fn project(model: &Model) -> Result<Self, &'static str> {
        let group = model
            .column_attrs
            .iter()
            .position(|attrs| attrs["board_group"] == true)
            .ok_or("Choose a grouping field with the board_group attribute.")?;
        let column = &model.column_info[group];
        let kind = Self::group_kind(model, group, 0);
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
                inferred_title: kind["type"] == "reference" && title == value.to_string(),
                revision: Arc::new(()),
                value,
                title,
                cards: Vec::new(),
                height: 0.,
                titles: Vec::new(),
            });
        }
        if lanes.is_empty() {
            return Err("No board_columns match the grouping field.");
        }
        let mut restricted = None;
        for (row, cells) in model.rows.iter().enumerate() {
            if model.deleted(row) {
                continue;
            }
            let lane = if let Some(raw) = model.board_value(row, group) {
                let decimal = (kind["type"] == "decimal").then(|| raw.as_f64().map(Value::from)).flatten();
                let Some(&index) = groups.get(decimal.as_ref().unwrap_or(raw)) else { continue };
                let lane = &mut lanes[index];
                if kind["type"] == "reference" && !cells[group].dirty && !cells[group].display.is_empty() && lane.title == raw.to_string() {
                    lane.title = cells[group].display.clone();
                }
                lane
            } else {
                restricted.get_or_insert_with(Lane::restricted)
            };
            let mut lines = Vec::new();
            let mut editable = false;
            for col in 0..cells.len() {
                let (line, edit) = card_field(model, row, col, group, order);
                editable |= edit;
                if line {
                    lines.push(col);
                }
            }
            let rank = order.and_then(|col| model.board_value(row, col)?.as_f64());
            let actions = !model.row_actions[row].is_empty();
            let tools = model.can_delete(row) || model.is_new(row) || actions;
            let card = Card { row, rank, lines, editable, tools };
            lane.height += card.height(actions);
            if let Some(&title) = card.lines.first() {
                lane.titles.push(super::table::title_width(cells[title].card_text()));
            }
            lane.cards.push(card);
        }
        lanes.extend(restricted);
        for lane in &mut lanes {
            lane.titles.sort_unstable();
        }
        if order.is_some() {
            for lane in &mut lanes {
                lane.cards.sort_unstable_by(Card::compare);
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
        if lane.value.is_null() {
            return Err("The grouping field is restricted.");
        }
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
        if model.board_row_disabled(row) || lane.value.is_null() || gap > lane.cards.len() || !cells[self.group].select_allowed
            || self.order.is_some_and(|c| !cells[c].select_allowed)
        {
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
        grid.board_scroll.viewport(&old, board, 0., board.width).list(0).unwrap().scroll_to(top);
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
            let list = next.board_scroll.viewport(&model, Board::get(&model).unwrap(), 0., 300.).list(0).unwrap();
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
    fn board_patch_keeps_public_card_fields_visible_without_using_a_hidden_group() {
        use super::super::realtime::Patch;
        let mut page = data();
        page["info"]["domains"]["1"] = page["info"]["domains"]["0"].clone();
        page["info"]["domains"]["1"]["stage"]["field"]["access"]["select"] = false.into();
        let mut model = Model::parse(&page).unwrap();
        model.index_labels("crm", true);
        assert_eq!(Board::get(&model).unwrap().lanes.len(), 3);
        page["result"]["rows"].as_array_mut().unwrap().truncate(1);
        for (domain, group) in [(1, "new"), (1, "doing"), (0, "doing")] {
            page["result"]["rows"][0]["domainId"] = domain.into();
            page["result"]["rows"][0]["values"][0]["value"] = group.into();
            let mut delta = Model::parse(&page).unwrap();
            delta.index_labels("crm", false);
            let change = Patch::parse(json!({"base":"a","length":3,"moves":[],"indices":[0]}), "a", 3, 3, 1).unwrap();
            model.apply_rows(delta, &change);
            let board = Board::get(&model).unwrap();
            if domain == 0 {
                assert_eq!(board.lanes.len(), 3);
                assert_eq!(board.lanes[1].cards[1].row, 0);
            } else {
                assert_eq!(board.lanes.len(), 4);
                assert_eq!(board.lanes[0].cards.len(), 1);
                assert_eq!(board.lanes[1].cards.len(), 1);
                let hidden = &board.lanes[3];
                assert!(hidden.value.is_null());
                assert_eq!(hidden.cards[0].row, 0);
                assert_eq!(hidden.cards[0].lines, [2]);
                assert!(board.create_defaults(hidden).is_err());
                assert!(board.move_card(&model, 0, &board.lanes[1], 0).unwrap().is_empty());
                assert!(board.move_card(&model, 1, hidden, 0).unwrap().is_empty());
            }
        }
    }

    #[test]
    fn board_patch_keeps_a_hidden_rank_out_of_card_order() {
        use super::super::realtime::Patch;
        let mut page = data();
        page["info"]["domains"]["1"] = page["info"]["domains"]["0"].clone();
        page["info"]["domains"]["1"]["rank"]["field"]["access"]["select"] = false.into();
        let mut model = Model::parse(&page).unwrap();
        assert_eq!(Board::get(&model).unwrap().lanes[0].cards[0].row, 2);
        page["result"]["rows"].as_array_mut().unwrap().truncate(1);
        for (domain, rank) in [(1, 4), (1, 9), (0, 9)] {
            page["result"]["rows"][0]["domainId"] = domain.into();
            page["result"]["rows"][0]["values"][1]["value"] = rank.into();
            let delta = Model::parse(&page).unwrap();
            let change = Patch::parse(json!({"base":"a","length":3,"moves":[],"indices":[0]}), "a", 3, 3, 1).unwrap();
            model.apply_rows(delta, &change);
            let board = Board::get(&model).unwrap();
            let first = &board.lanes[0].cards[0];
            if domain == 0 {
                assert_eq!(first.row, 2);
            } else {
                assert_eq!(first.row, 0);
                assert!(first.rank.is_none());
                assert!(board.move_card(&model, 0, &board.lanes[0], 2).unwrap().is_empty());
            }
        }
    }

    #[test]
    fn board_patch_relocates_one_card_and_keeps_other_lists_live() {
        use super::super::{Grid, realtime::Patch};
        use gpui::{ListOffset, px};
        let mut model = Model::parse(&data()).unwrap();
        let grid = Grid::default();
        let board = Board::get(&model).unwrap();
        let previous = board.generation.clone();
        let untouched = grid.board_scroll.viewport(&model, board, 0., board.width).list(1).unwrap();
        for (group, rank, text, expected) in [
            ("done", 3, "", vec![2]),
            ("new", 2, "Updated", vec![0, 2]),
            ("new", 5, "Updated", vec![2, 0]),
            ("unassigned", 1, "Missing", vec![2]),
        ] {
            let mut patch = data();
            patch["result"]["rows"].as_array_mut().unwrap().truncate(1);
            patch["result"]["rows"][0]["values"] = json!([{"value":group},{"value":rank},{"value":text}]);
            let delta = Patch::parse(json!({"base":"a","length":3,"indices":[0],"moves":[]}), "a", 3, 3, 1).unwrap();
            model.apply_rows(Model::parse(&patch).unwrap(), &delta);
            let board = Board::get(&model).unwrap();
            assert!(!Arc::ptr_eq(&previous, &board.generation));
            assert_eq!(board.lanes[0].cards.iter().map(|c| c.row).collect::<Vec<_>>(), expected);
            assert_eq!(board.lanes[2].cards.len(), usize::from(group == "done"));
            let current = grid.board_scroll.viewport(&model, board, 0., board.width).list(1).unwrap();
            let offset = ListOffset { item_ix: 0, offset_in_item: px(rank as f32) };
            untouched.scroll_to(offset);
            assert_eq!(current.logical_scroll_top(), offset, "{group}");
        }
    }

    #[test]
    fn board_patch_uses_the_group_kind_of_the_first_result_row() {
        use super::super::realtime::Patch;
        let mut page = data();
        page["info"]["columns"][0] = json!({"name":"stage","valueType":{"type":"int"}});
        page["result"]["attributes"]["board_columns"] = json!([7]);
        page["result"]["rows"].as_array_mut().unwrap().truncate(1);
        page["result"]["rows"][0]["values"][0] = json!({"value":7});
        page["result"]["rows"][0]["domainId"] = Value::Null;
        let reference = json!({"type":"reference","entity":{"schema":"crm","name":"stage"}});
        page["info"]["domains"]["0"]["stage"]["field"]["fieldType"] = reference.clone();
        page["permissions"]["crm.deal"]["columnFields"]["stage"]["fieldType"] = reference;
        let mut model = Model::parse(&page).unwrap();
        assert_eq!(Board::get(&model).unwrap().lanes[0].title, "7");
        page["result"]["rows"][0]["domainId"] = json!(0);
        page["result"]["rows"][0]["values"][0]["pun"] = json!("Review");
        let patch = Patch::parse(json!({"base":"a","length":1,"indices":[0],"moves":[]}), "a", 1, 1, 1).unwrap();
        model.apply_rows(Model::parse(&page).unwrap(), &patch);
        assert_eq!(Board::project(&model).unwrap().lanes[0].title, "Review");
        assert_eq!(Board::get(&model).unwrap().lanes[0].title, "Review");
    }

    #[test]
    fn board_patches_move_references_and_derive_the_new_title_in_source_order() {
        use super::super::realtime::Patch;
        let mut data = data();
        data["info"]["columns"][0]["mainField"]["field"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"stage"}});
        data["result"]["attributes"]["board_columns"] = json!([7, {"id":8,"name":"Approved"}]);
        for (i, (id, title)) in [(7, "First"), (8, "Ignored"), (7, "Last")].into_iter().enumerate() {
            data["result"]["rows"][i]["values"][0] = json!({"value":id,"pun":title});
        }
        let mut model = Model::parse(&data).unwrap();
        assert_eq!(Board::get(&model).unwrap().lanes[0].title, "First");
        for (size, moves, indices, source, expected) in [
            (3, json!([[2,0],[0,2]]), json!([]), json!([]), "Last"),
            (2, json!([[1,2]]), json!([]), json!([]), "Last"),
            (3, json!([[1,0],[2,1]]), json!([0]), json!([data["result"]["rows"][0]]), "First"),
        ] {
            let mut partial = data.clone();
            partial["result"]["rows"] = source;
            let page = Model::parse(&partial).unwrap();
            let delta = Patch::parse(json!({"base":"a","length":size,"indices":indices,"moves":moves}), "a", model.rows.len(), 3, page.rows.len()).unwrap();
            model.apply_rows(page, &delta);
            let board = Board::get(&model).unwrap();
            let full = Board::project(&model).unwrap();
            assert_eq!(board.lanes[0].title, expected);
            assert_eq!(board.lanes[1].title, "Approved");
            for (a, b) in board.lanes.iter().zip(&full.lanes) {
                assert_eq!(a.height, b.height);
                assert!(a.cards.iter().map(|c| c.row).eq(b.cards.iter().map(|c| c.row)));
            }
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
