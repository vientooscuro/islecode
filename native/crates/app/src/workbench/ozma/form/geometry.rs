//! OzmaCRM Form.vue::gridBlocks, form_modes.ts and FormEntry.vue::shownBlocks.
//! Geometry is resolved per record. Column indices always point to the original UserView.
use super::super::model::label;
use crate::workbench::editor_view::parse_css_color;
use gpui::Rgba;
use serde_json::Value;

#[derive(Clone, Debug)]
pub(in crate::workbench::ozma) struct Block {
    pub span: usize,
    pub sections: Vec<Section>,
    pub button_groups: Vec<usize>,
}

#[derive(Clone, Debug)]
pub(in crate::workbench::ozma) struct Section {
    pub span: usize,
    pub title: Option<String>,
    pub color: Option<Rgba>,
    pub collapsible: bool,
    pub fields: Vec<Field>,
    pub right: Vec<Field>,
    pub inset: Vec<Field>,
}

#[derive(Clone, Debug)]
pub(in crate::workbench::ozma) struct Field {
    pub col: usize,
    pub span: usize,
    pub caption: Option<String>,
    pub disabled: bool,
}

impl Field {
    // FormControl.vue gives a nested view its own header instead of an input label.
    pub(super) fn input_label<'a>(&'a self, control: &str, name: &'a str) -> Option<&'a str> {
        match control {
            "user_view" => None,
            "buttons" | "static_text" | "static_image" => self.caption.as_deref(),
            _ => self.caption.as_deref().or(Some(name)),
        }
        .filter(|text| !text.is_empty())
    }
}

struct Placement {
    col: usize,
    section: Option<i64>,
    rank: usize,
    order: f64,
}

fn number(raw: &Value) -> Option<f64> {
    raw.as_f64().or_else(|| raw.as_str()?.trim().parse::<f64>().ok()).filter(|n| n.is_finite())
}

fn block_sizes(raw: &Value) -> Option<Vec<usize>> {
    let sizes = raw.as_array().filter(|sizes| !sizes.is_empty())?;
    sizes
        .iter()
        .map(|value| {
            let span = number(value)?.round().clamp(0., 12.) as usize;
            Some(if span == 0 { 12 } else { span })
        })
        .collect()
}

pub(in crate::workbench::ozma) fn visible(value: &Value) -> bool {
    match value {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn keyed(value: &Value, index: i64) -> &Value {
    if let Some(array) = value.as_array() {
        array.get(index as usize).unwrap_or(&Value::Null)
    } else {
        &value[index.to_string()]
    }
}

pub(in crate::workbench::ozma) fn includes_column(attrs: &Value, column: &Value, mode: Option<&str>, table: bool) -> bool {
    let get = |key: &str| column.get(key).unwrap_or_else(|| &attrs[key]);
    let shown = if table { super::super::model::table_column_visible(column, attrs) } else { visible(get("visible")) };
    shown && !matches!((mode, get("form_mode_scope").as_str()), (Some(active), Some(scope)) if scope != active)
}

// Model::parse_with_args has already applied mode overrides to the view and columns.
pub(in crate::workbench::ozma) fn layout(attrs: &Value, columns: &[Value], column_info: &[Value], row: &Value, cells: &[&Value], mode: Option<&str>, editorial: bool) -> Vec<Block> {
    // Local table details must keep the source projection, including explicit nulls.
    let table = super::super::Layout::from_attrs(attrs) == super::super::Layout::Table;
    let view = |key: &str| &attrs[key];
    let sizes = block_sizes(view("block_sizes"));
    let field_span = if sizes.is_some() { 12 } else { 6 };
    let spans = sizes.as_deref().unwrap_or(&[12]);
    let mut groups: Vec<Vec<Placement>> = (0..spans.len()).map(|_| Vec::new()).collect();
    for (col, column) in columns.iter().enumerate() {
        let get = |key: &str| column.get(key).unwrap_or_else(|| view(key));
        if !includes_column(attrs, column, mode, table) {
            continue;
        }
        let block = (number(get("form_block")).unwrap_or_default() as usize).min(spans.len() - 1);
        let section = number(get("form_sub_block")).map(|n| n as i64);
        let rank = section
            .and_then(|key| {
                keyed(view("form_sub_block_order"), block as i64)
                    .as_array()?
                    .iter()
                    .position(|entry| entry.as_i64() == Some(key))
            })
            .unwrap_or(usize::MAX);
        let order = get("form_order").as_f64().unwrap_or(f64::MAX);
        groups[block].push(Placement { col, section, rank, order });
    }

    // Form.vue::gridBlocks appends form_buttons after the fields. A block can contain only buttons.
    let form_buttons = view("form_buttons").as_array().map_or(&[][..], Vec::as_slice);
    let mut result = Vec::new();
    for (block, mut entries) in groups.into_iter().enumerate() {
        let button_groups: Vec<_> = form_buttons.iter().enumerate().filter_map(|(index, group)| {
            let target = (number(&group["form_block"]).unwrap_or_default() as usize).min(spans.len() - 1);
            (target == block && super::super::buttons::form_group(group)).then_some(index)
        }).collect();
        if entries.is_empty() && button_groups.is_empty() {
            continue;
        }
        entries.sort_by(|a, b| a.rank.cmp(&b.rank).then_with(|| a.order.total_cmp(&b.order)));
        let at_block = |key: &str| keyed(view(key), block as i64);
        let pair = at_block("form_sub_block_pair").as_array().and_then(|values| match &values[..] {
            [a, b] if editorial && a != b => Some((a.as_i64()?, b.as_i64()?)),
            _ => None,
        });
        let mut sections: Vec<Section> = Vec::new();
        // Only consecutive columns form a card. Pruning before grouping would merge
        // two separate cards when a row hides the field between them.
        let mut previous = None;
        for group in entries.chunk_by(|a, b| a.section == b.section) {
            let section = group[0].section;
            let get_section = |key: &str| section.filter(|s| *s >= 0).map_or(&Value::Null, |s| keyed(at_block(key), s));
            let mut title = get_section("sub_block_titles").as_str().filter(|s| !s.trim().is_empty()).map(str::to_owned);
            let collapsible = title.is_some() && get_section("form_sub_block_collapsible") == true;
            let mut fields = Vec::with_capacity(group.len());
            for entry in group {
                let col = entry.col;
                let prop = |key: &str| columns[col].get(key);
                let effective = |key: &str| {
                    cells
                        .get(col)
                        .and_then(|attrs| attrs.get(key))
                        .or_else(|| prop(key))
                        .or_else(|| row.get(key))
                        .unwrap_or_else(|| view(key))
                };
                if !visible(effective("visible")) {
                    continue;
                }
                let caption = label(prop("caption").unwrap_or_else(|| view("caption"))).map(str::to_owned);
                if editorial && !collapsible && group.len() == 1 && effective("control") == "user_view" && title == caption {
                    title = None;
                }
                fields.push(Field {
                    col,
                    span: field_span,
                    caption,
                    disabled: effective("soft_disabled") == true,
                });
            }
            if fields.is_empty() {
                previous = None;
                continue;
            }
            // Form.vue selects columns by their query names. Explicit inset configuration
            // takes precedence over a split, even when this record hides the inset fields.
            let named = |names: &[Value], field: &Field| column_info.get(field.col).and_then(|column| column.get("name")).is_some_and(|name| names.contains(name));
            let mut inset = Vec::new();
            let mut right = Vec::new();
            if let Some(names) = get_section("form_sub_block_inset_fields").as_array() {
                (inset, fields) = fields.into_iter().partition(|field| named(names, field));
            } else if let Some(names) = get_section("form_sub_block_split_fields").as_array() {
                (fields, right) = fields.into_iter().partition(|field| named(names, field));
                if fields.is_empty() {
                    std::mem::swap(&mut fields, &mut right);
                }
            }
            let color = get_section("sub_block_colors").as_str().and_then(parse_css_color).filter(|c| c.a > 0.);
            let paired = pair.is_some() && previous.zip(section) == pair;
            if paired && let Some(last) = sections.last_mut() {
                last.span = 6;
            }
            sections.push(Section {
                span: if paired { 6 } else { 12 },
                title,
                color,
                collapsible,
                fields,
                right,
                inset,
            });
            previous = section;
        }
        if !sections.is_empty() || !button_groups.is_empty() {
            result.push(Block { button_groups, span: spans[block], sections });
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn panel_headers_and_static_controls_do_not_repeat_query_names() {
        let mut field = Field { col: 0, span: 12, caption: None, disabled: false };
        assert_eq!(field.input_label("", "Contact"), Some("Contact"));
        for caption in [None, Some("Details")] {
            field.caption = caption.map(str::to_owned);
            assert_eq!(field.input_label("user_view", "related"), None);
            assert_eq!(field.input_label("iframe", "Document"), caption.or(Some("Document")));
            for control in ["buttons", "static_text", "static_image"] {
                assert_eq!(field.input_label(control, "computed"), caption);
            }
        }
    }

    #[test]
    fn invalid_block_sizes_use_half_width_fields_and_prune_hidden_cards_per_record() {
        let attrs = json!({"block_sizes":[5,"bad"],"sub_block_titles":{"0":{"0":"Contact","1":"History"}}});
        let columns = [json!({"form_sub_block":0}), json!({"form_sub_block":1}), json!({"form_sub_block":0})];
        let blocks = layout(&attrs, &columns, &[], &Value::Null, &[&Value::Null, &json!({"visible":false})], None, false);
        assert_eq!(blocks[0].span, 12);
        assert_eq!(blocks[0].sections.len(), 2);
        for (section, col) in blocks[0].sections.iter().zip([0, 2]) {
            assert_eq!(section.title.as_deref(), Some("Contact"));
            assert_eq!(section.fields[0].span, 6);
            assert_eq!(section.fields[0].col, col);
        }
    }

    #[test]
    fn mode_filters_and_reorders_sections_before_applying_cell_visibility() {
        let attrs = json!({
            "type":"form",
            "form_mode_argument":"presentation",
            "form_mode_overrides":{"summary":{
                "block_sizes":[8,4],"form_sub_block_order":{"0":[2,1]},"sub_block_titles":{"0":{"2":"Name","1":"Other"}},
                "form_sub_block_pair":{"0":[2,1]},"form_sub_block_collapsible":{"0":{"2":true}},"sub_block_colors":{"0":{"2":"#bdeeee"}}
            }}
        });
        let columns = [
            json!({"form_mode_scope":"details"}),
            json!({"form_sub_block":1,"form_order":4}),
            json!({"form_sub_block":2,"form_order":3}),
            json!({"form_block":1,"form_mode_overrides":{"summary":{"form_block":0,"form_sub_block":2,"form_order":1,"caption":"Name","soft_disabled":true}}}),
            json!({"form_block":2,"visible":true}),
        ];
        let page = json!({
            "info":{"columns":[{},{},{},{},{}],"arguments":[{"name":"presentation","argType":{"type":"string"}}]},
            "result":{"attributes":attrs,"columnAttributes":columns,"rows":[]}
        });
        let model = super::super::Model::parse_with_args(&page, &json!({"presentation":"summary"})).unwrap();
        let blocks = layout(&model.attrs, &model.column_attrs, &[], &json!({"soft_disabled":false}), &[], model.form_mode.as_deref(), true);
        assert_eq!(blocks.iter().map(|block| block.span).collect::<Vec<_>>(), [8, 4]);
        let name = &blocks[0].sections[0];
        assert!(name.collapsible);
        assert_eq!(name.color, Some(gpui::rgb(0xbdeeee)));
        assert_eq!(name.span, 6);
        assert_eq!(name.fields.iter().map(|field| field.col).collect::<Vec<_>>(), [3, 2]);
        assert!(name.fields[0].disabled);
        assert_eq!(name.fields[0].caption.as_deref(), Some("Name"));
        assert_eq!(blocks[0].sections[1].fields[0].col, 1);
        assert_eq!(blocks[1].sections[0].fields[0].col, 4);
        assert_eq!(blocks[1].sections[0].fields[0].span, 12);
    }

    #[test]
    fn cell_and_column_overrides_keep_only_populated_blocks_at_original_width() {
        let columns = [
            json!({}),
            json!({"form_block":1,"visible":true}),
            json!({"form_block":1}),
            json!({"form_block":1,"visible":false}),
        ];
        let cells = [&Value::Null, &Value::Null, &json!({"visible":true}), &json!({"visible":true})];
        let blocks = layout(&json!({"block_sizes":[8,4]}), &columns, &[], &json!({"visible":false}), &cells, None, false);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].span, 4);
        assert_eq!(blocks[0].sections[0].fields.iter().map(|field| field.col).collect::<Vec<_>>(), [1, 2]);
    }

    #[test]
    fn split_and_inset_fields_follow_column_names_and_preserve_both_orders() {
        let attrs = json!({"block_sizes":[12],"form_sub_block_split_fields":{"0":{"1":["a","c"],"2":["d"]}},"form_sub_block_inset_fields":{"0":{"2":["e"]}}});
        let columns = [1, 1, 1, 2, 2].map(|section| json!({"form_sub_block":section}));
        let info = ["a", "b", "c", "d", "e"].map(|name| json!({"name":name}));
        let blocks = layout(&attrs, &columns, &info, &Value::Null, &[], None, true);
        let sections = &blocks[0].sections;
        assert_eq!(sections[0].fields.iter().map(|field| field.col).collect::<Vec<_>>(), [0, 2]);
        assert_eq!(sections[0].right[0].col, 1);
        assert_eq!(sections[1].fields[0].col, 3);
        assert_eq!(sections[1].inset[0].col, 4);
        assert!(sections[1].right.is_empty());
    }
}
