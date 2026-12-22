//! Pictures of the UserView layouts, drawn by Metal without a window: `OZMA_LOOK=<folder> cargo gc test -p app ozma_look -- --ignored`.
use super::related::preview_theme;
use super::*;
use gpui::{AppContext, HeadlessAppContext, WindowHandle, px, size};
use std::sync::Arc;

struct Look {
    cx: HeadlessAppContext,
    window: WindowHandle<Workbench>,
    folder: std::path::PathBuf,
}

impl Look {
    fn new(folder: std::path::PathBuf, width: f32, height: f32) -> Self {
        let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let islands = exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap();
        let registry = config::registry::Registry::with_extensions(&[(islands.id.as_str(), &islands.description)]);
        let settings = config::service::Settings::load(registry, "/nonexistent/User".into(), None);
        let extensions = [islands];
        let host = crate::workbench::themes::HostColorScheme::default();
        let theme = crate::settings_theme(&extensions, &settings, host).unwrap();
        let mut cx = HeadlessAppContext::with_platform(gpui_platform::bench_text_system(), Arc::new(()), gpui_platform::current_headless_renderer);
        let window = cx
            .open_window(size(px(width), px(height)), |_, cx| {
                cx.new(|cx| {
                    let host_sync = crate::host_sync::HostSync::new(std::sync::mpsc::channel().0);
                    let settings = Arc::new(std::sync::Mutex::new(settings));
                    let mut wb = Workbench::new(theme, app_root, None, crate::languages::Languages::new(&[]), settings, host_sync, cx);
                    wb.host_colors = host;
                    wb.color_themes = crate::theme::color_themes(&extensions).unwrap();
                    wb.load_keybindings(crate::keybindings::default_keybindings(&[]), Default::default());
                    wb
                })
            })
            .unwrap();
        cx.run_until_parked();
        Self { cx, window, folder }
    }

    fn send(&mut self, data: Value) -> Outcome {
        let result = self.window.update(&mut self.cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx)).unwrap();
        self.cx.run_until_parked();
        result
    }

    fn with(&mut self, run: impl FnOnce(&mut Workbench, &mut Context<Workbench>)) {
        self.window.update(&mut self.cx, |wb, _, cx| { run(wb, cx); cx.notify(); }).unwrap();
        self.cx.run_until_parked();
    }

    fn save(&mut self, name: &str) {
        for _ in 0..3 {
            self.with(|_, _| {});
        }
        self.cx.capture_screenshot(self.window.into()).unwrap().save(self.folder.join(format!("{name}.png"))).unwrap();
    }
}

fn themes() -> Value {
    let light = |fill: &str, edge: &str| json!([fill, "#000000", edge]);
    let dark = |rgb: &str| json!([format!("rgba({rgb}, 0.18)"), "#E6EDF3", format!("rgba({rgb}, 0.40)")]);
    json!({
        "light": {"paid": light("#EAF7EE", "#D5EEDC"), "late": light("#FDEBEC", "#F7D6DA"), "wait": light("#FFF4D6", "#F5E7BD"), "new": light("#F3E8FF", "#E8D6FA"),
            "work": light("#E3F0FF", "#D1E4FA"), "idle": light("#EEF0F3", "#DDE1E7"), "danger": light("#C84B5A", "#B23D4C"), "primary": ["#f51b1a", "#000000", null], "pageBackground": ["#f9f9f9", null, null]},
        "dark": {"paid": dark("139, 212, 156"), "late": dark("247, 118, 142"), "wait": dark("230, 184, 106"), "new": dark("192, 153, 255"), "work": dark("125, 207, 255"),
            "idle": dark("176, 186, 200"), "danger": dark("247, 118, 142"), "primary": dark("125, 207, 255"), "default": ["#1B1F2A", "#E6EDF3", "#2D3446"], "pageBackground": ["#161A24", "#E6EDF3", "#2A3142"]}
    })
}

fn table() -> Value {
    let states = ["paid", "work", "wait", "late", "new", "idle"];
    let entries: Vec<_> = states.iter().map(|s| json!({"when": s, "value": s})).collect();
    let titles: Vec<_> = states.iter().zip(["Paid in Full", "In Progress", "Waiting for Reply", "Overdue", "New", "On Hold"]).map(|(s, t)| json!({"when": s, "value": t})).collect();
    let names = ["Harbour Library", "North Mill", "Cedar Workshop and Garden Supplies of the Upper Valley", "Blue Door", "Paper Lantern", "Station House", "Willow Yard"];
    let rows: Vec<_> = (0..16usize).map(|i| {
        let mut row = json!({"mainId": i + 1, "domainId": 1, "entityIds": {"1": {"id": i + 1}}, "values": [
            {"value": names[i % 7]}, {"value": states[i % 6]}, {"value": i + 3, "pun": ["Ada Lark", "Tom Birch", "Nina Fern"][i % 3]},
            {"value": [12450.5, 990., 1118300.25, 71.1, 0.][i % 5]}, {"value": format!("2026-0{}-1{}", i % 9 + 1, i % 9)},
            {"value": if i % 4 == 1 { "Asked to move the delivery to the second half of the month and to call the day before" } else { "Call back" }}, {"value": i % 3 != 0}, {"value": ["Retail", "Priority"]}
        ]});
        match i {
            3 => row["attributes"] = json!({"cell_color": "late"}),
            5 => row["attributes"] = json!({"cell_variant": "paid"}),
            6 => row["attributes"] = json!({"cell_color": "#F2BCAF"}),
            8 => row["values"][3]["attributes"] = json!({"cell_variant": {"background": "#FFE3AD"}}),
            9 => row["values"][0]["attributes"] = json!({"cell_variant": {"foreground": "#777777"}}),
            10 => row["attributes"] = json!({"cell_variant": "wait"}),
            _ => {}
        }
        row
    }).collect();
    let field = |name: &str, kind: Value| json!({"field": {"fieldType": kind, "isNullable": true, "access": {"select": true, "update": true}}, "idColumn": 1, "ref": {"name": name, "entity": {"schema": "crm", "name": "deals"}}});
    json!({
        "info": {"mainEntity": {"entity": {"schema": "crm", "name": "deals"}}, "columns": [
            {"name": "name", "valueType": {"type": "string"}},
            {"name": "state", "valueType": {"type": "enum", "values": states}, "cellAttributeTypes": {"option_variant": {"mapping": {"entries": entries}}, "text": {"mapping": {"entries": titles}}}},
            {"name": "owner", "valueType": {"type": "reference", "entity": {"schema": "crm", "name": "people"}}},
            {"name": "amount", "valueType": {"type": "decimal"}}, {"name": "due", "valueType": {"type": "date"}},
            {"name": "note", "valueType": {"type": "string"}}, {"name": "active", "valueType": {"type": "bool"}},
            {"name": "tags", "valueType": {"type": "array", "subtype": {"type": "string"}}}],
            "domains": {"1": {"name": field("name", json!({"type": "string"})), "state": field("state", json!({"type": "enum", "values": states}))}}},
        "permissions": {"crm.deals": {"access": {"select": true, "insert": true, "delete": true}, "isFrozen": false, "isAbstract": false, "columnFields": {
            "name": {"fieldType": {"type": "string"}, "access": {"update": true, "select": true, "insert": true}, "isNullable": true},
            "state": {"fieldType": {"type": "enum", "values": states}, "access": {"update": true, "select": true, "insert": true}, "isNullable": true}}}},
        "result": {"attributes": {"type": "table", "title": "Orders"}, "columnAttributes": [
            {"caption": "Customer", "row_link": {"ref": {"schema": "crm", "name": "deal"}}}, {"caption": "State", "column_width": 125},
            {"caption": "Owner", "column_width": 130, "link": {"ref": {"schema": "crm", "name": "person"}}},
            {"caption": "Amount", "column_width": 120, "number_format": "ru", "fraction_digits": 2, "footer_sum": true}, {"caption": "Due", "column_width": 100}, {"caption": "Note"},
            {"caption": "Active", "column_width": 80}, {"caption": "Tags", "column_width": 160}], "rows": rows}
    })
}

fn board() -> Value {
    let mut page = table();
    page["result"]["attributes"] = json!({"type": "board", "title": "Orders", "board_column_width": 270, "board_columns": ["paid", "work", "wait", "late"]});
    page["result"]["columnAttributes"][1] = json!({"board_group": true});
    for col in [2, 4, 6, 7] {
        page["result"]["columnAttributes"][col] = json!({"visible": false});
    }
    for (i, row) in page["result"]["rows"].as_array_mut().unwrap().iter_mut().enumerate() {
        row["attributes"] = if i % 5 == 1 { json!({"card_variant": "new"}) } else { json!({}) };
        row["values"][3]["attributes"] = if i % 4 == 2 { json!({"cell_variant": "late", "icon": "schedule"}) } else { json!({}) };
    }
    page
}

fn timeline() -> Value {
    let rows: Vec<_> = (0..7usize).map(|i| json!({"mainId": i + 1, "values": [
        {"value": format!("2026-03-1{}T10:0{i}:00Z", i)}, {"value": ["Ada Lark", "Tom Birch"][i % 2]}, {"value": if i % 3 == 2 { "event" } else { "message" }},
        {"value": if i % 3 == 2 { "changed the state to In Progress" } else { "The samples arrived. We can plan the visit for Thursday, unless the customer asks for another day." }}]})).collect();
    json!({"info": {"columns": [{"name": "at", "valueType": {"type": "datetime"}}, {"name": "who", "valueType": {"type": "string"}}, {"name": "kind", "valueType": {"type": "string"}}, {"name": "text", "valueType": {"type": "string"}}]},
        "result": {"attributes": {"type": "timeline", "title": "History"}, "columnAttributes": [{"timeline_datetime": true}, {"timeline_username": true}, {"timeline_type": true}, {}], "rows": rows}})
}

#[test]
#[ignore = "writes pictures"]
fn ozma_look() {
    let folder = std::path::PathBuf::from(std::env::var("OZMA_LOOK").expect("OZMA_LOOK names a folder"));
    for (name, page) in [("table", table()), ("board", board()), ("timeline", timeline())] {
        let mut look = Look::new(folder.clone(), 1500., 760.);
        look.send(json!({"session": "look", "open": true, "schema": "crm", "title": "Orders · Sample"}));
        if name == "table" {
            look.save("loading");
        }
        look.send(json!({"session": "look", "colors": themes()}));
        let _pending = look.send(json!({"session": "look", "view": page}));
        for (theme, id) in [("dark", "IsleCode Glass"), ("light", "IsleCode Glass Light"), ("hc", "Default High Contrast"), ("hc-light", "Default High Contrast Light")] {
            look.with(|wb, cx| {
                // The themes of one kind share a scheme, so nothing is read again.
                let colors = wb.ozma.as_mut().unwrap().colors.take();
                if theme.starts_with("hc") && !wb.color_themes.iter().any(|t| t.settings_id == id) {
                    preview_theme(wb, "Default High Contrast", cx);
                }
                wb.set_color_theme(id, crate::workbench::themes::SettingTarget::Preview, cx);
                wb.ozma.as_mut().unwrap().colors = colors;
                if name == "table" {
                    let grid = &mut wb.ozma.as_mut().unwrap().grid;
                    grid.selected.extend([2, 5]);
                }
            });
            for web in [false, true] {
                if web && theme.starts_with("hc") {
                    continue;
                }
                look.with(|wb, _| wb.ozma_set_web_colors(web));
                look.save(&format!("{name}-{theme}{}", if web { "-web" } else { "" }));
            }
        }
        if name == "table" {
            look.with(|wb, cx| {
                wb.ozma_set_web_colors(false);
                preview_theme(wb, "IsleCode Glass", cx);
                let view = wb.ozma.as_mut().unwrap();
                view.compact = true;
                view.grid.list.remeasure();
                view.grid.columns.layouts = true;
            });
            look.save("table-compact");
            look.with(|wb, _| {
                let view = wb.ozma.as_mut().unwrap();
                let mut page = table();
                page["result"]["rows"] = json!([]);
                let model = Model::parse(&page).unwrap();
                view.grid.reset(&model);
                view.model = Some(model);
            });
            look.save("table-empty");
        }
    }
}
