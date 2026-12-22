use super::related::*;
use super::*;
use crate::theme::{contrast_ratio, is_lighter, make_opaque};
use gpui::rgb;

// The shape `driver.js::colors` sends: background, foreground, border, weight, style, decoration.
fn themes() -> Value {
    json!({
        "light": {
            "amount_in": ["#EAF7EE", "#000000", "#D5EEDC", "bold", "italic", "underline"],
            "amount_out": ["#FDEBEC", "#000000", "#F7D6DA"],
            "warning": ["#ffbc5c", "#000000", null],
            "danger": ["#C84B5A", "#000000", "#B23D4C"],
            "gray": ["#D3D7DE", "#000000", "#C3C9D2"],
            "outline-success": ["#FFFFFF", "#000000", "#9DCCAF"],
            "primary": ["#f51b1a", "#000000", null],
            "pageBackground": ["#f9f9f9", null, null]
        },
        "dark": {
            "amount_in": ["rgba(139, 212, 156, 0.16)", "#8BD49C", "rgba(139, 212, 156, 0.38)"],
            "amount_out": ["rgba(247, 118, 142, 0.16)", "#F7768E", "rgba(247, 118, 142, 0.38)"],
            "warning": ["rgba(230, 184, 106, 0.20)", "#E6EDF3", "rgba(230, 184, 106, 0.42)"],
            "danger": ["rgba(247, 118, 142, 0.18)", "#E6EDF3", "rgba(247, 118, 142, 0.40)"],
            "primary": ["rgba(125, 207, 255, 0.20)", "#E6EDF3", "rgba(125, 207, 255, 0.42)"],
            "default": ["#1B1F2A", "#E6EDF3", "#2D3446"],
            "pageBackground": ["#161A24", "#E6EDF3", "#2A3142"]
        }
    })
}

fn table(rows: usize) -> Value {
    let mut page = project(7, "Title", Value::Null);
    page["result"]["attributes"] = json!({"type":"table"});
    page["info"]["columns"][2] = json!({"name":"owner","valueType":{"type":"string"}});
    let row = page["result"]["rows"][0].clone();
    page["result"]["rows"] = Value::Array((0..rows).map(|_| row.clone()).collect());
    page
}

fn themed(wb: &gpui::Entity<Workbench>, cx: &mut gpui::VisualTestContext) {
    reply(wb, cx, json!({"session":"related","colors":themes()}));
}

#[gpui::test]
fn cell_color_takes_css_or_a_variant_and_every_level_colors_the_row(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    let mut model = Model::parse(&table(1)).unwrap();
    wb.update(cx, |wb, cx| {
        for theme in ["Islands Dark", "Islands Light"] {
            preview_theme(wb, theme, cx);
            let p = wb.ozma_palette();
            let light = wb.theme.kind.is_light();
            for value in [json!("#F2BCAF"), json!("amount_in"), json!("warning"), json!("rgba(99, 120, 200, 0.4)")] {
                // The view's attribute colors every cell of every row.
                model.attrs["cell_color"] = value.clone();
                for col in 0..3 {
                    let tint = wb.ozma_cell_tint(&model, 0, col);
                    let fill = tint.fill.unwrap_or_else(|| panic!("{theme}: {value}"));
                    assert_ne!(fill, p.surface);
                    assert_eq!(is_lighter(fill), light, "{theme}: {value}");
                    for fill in [Some(fill), tint.hover, tint.selected] {
                        assert!(contrast_ratio(tint.ink.unwrap_or(p.text), fill.unwrap()) >= 4., "{theme}: {value}");
                    }
                }
            }
            let tint = |wb: &Workbench, model: &Model| wb.ozma_cell_tint(model, 0, 0);
            let of = |wb: &Workbench, name: &str| wb.ozma_tint(Rule::Color, &name.into());
            model.attrs["cell_color"] = "amount_in".into();
            assert_eq!(tint(wb, &model), of(wb, "amount_in"));
            model.row_attrs[0]["cell_color"] = "warning".into();
            assert_eq!(tint(wb, &model), of(wb, "warning"));
            model.column_attrs[0]["cell_color"] = "#336699".into();
            assert_eq!(tint(wb, &model), of(wb, "#336699"));
            assert_eq!(wb.ozma_cell_tint(&model, 0, 1), of(wb, "warning"));
            model.rows[0][0].attrs["cell_color"] = "danger".into();
            assert_eq!(tint(wb, &model), of(wb, "danger"));
            // The slots around the cells follow the row, not a single column.
            assert_eq!(wb.ozma_row_tint(&model, 0), of(wb, "warning"));
            // A variant wins over a color, even when the color is nearer to the cell.
            model.attrs["cell_variant"] = "amount_out".into();
            assert_eq!(tint(wb, &model), of(wb, "amount_out"));
            // An empty CASE of a nearer level hides the outer variant, not the color.
            model.rows[0][0].attrs["cell_variant"] = Value::Null;
            assert_eq!(tint(wb, &model), of(wb, "danger"));
            model = Model::parse(&table(1)).unwrap();
        }
    });
}

#[gpui::test]
fn inline_variants_and_legacy_backgrounds_resolve_like_the_web_client(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    let mut model = Model::parse(&table(1)).unwrap();
    wb.update(cx, |wb, cx| {
        preview_theme(wb, "Islands Light", cx);
        let surface = wb.ozma_palette().surface;
        // Only a foreground: the surface stays, and a gray slightly too pale is darkened, not dropped.
        model.attrs["cell_variant"] = json!({"foreground":"#777777"});
        let tint = wb.ozma_cell_tint(&model, 0, 0);
        assert_eq!(tint.fill, None);
        let ink = tint.ink.unwrap();
        assert!((ink.r - ink.g).abs() < 0.02 && ink.r > 0.3 && contrast_ratio(ink, surface) >= 4.5, "{ink:?}");
        model.attrs["cell_variant"] = json!({"background":"#FFE3AD","fontweight":700,"font_style":"italic"});
        let tint = wb.ozma_cell_tint(&model, 0, 0);
        assert!(tint.fill.unwrap().r > tint.fill.unwrap().b);
        assert_eq!((tint.weight, tint.italic), (Some(gpui::FontWeight::BOLD), true));
        // A variant called like a CSS color: `cell_variant` reads the variant, `cell_color` the color.
        assert_ne!(wb.ozma_tint(Rule::Variant, &"gray".into()), wb.ozma_tint(Rule::Color, &"gray".into()));
        for name in ["default", "table_color", "transparent", "unknown", "", "#ffffff"] {
            assert_eq!(wb.ozma_tint(Rule::Color, &name.into()).fill, None, "{name}");
        }
        model.attrs = json!({"type":"table","background":{"background":"#FFE3AD"}});
        assert!(wb.ozma_cell_tint(&model, 0, 0).fill.is_some());
        model.attrs["background_color"] = "warning".into();
        assert_eq!(wb.ozma_cell_tint(&model, 0, 0), wb.ozma_tint(Rule::Color, &"warning".into()));
        // The form controls of the web client ignore both.
        model.attrs["type"] = "form".into();
        assert_eq!(wb.ozma_cell_tint(&model, 0, 0), Default::default());
        preview_theme(wb, "Default High Contrast", cx);
        model.attrs["cell_variant"] = "warning".into();
        assert_eq!(wb.ozma_cell_tint(&model, 0, 0), Default::default());
        let p = wb.ozma_palette();
        let chip = wb.ozma_chip(&"warning".into(), Some("danger"));
        assert_eq!((chip.fill, chip.ink, chip.edge), (Some(p.surface), Some(p.text), Some(p.control)));
    });
}

#[gpui::test]
fn web_colors_switch_every_tab_keep_the_choice_and_yield_to_high_contrast(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(2));
    themed(&wb, cx);
    let editor = wb.update(cx, |wb, _| wb.ozma_palette());
    click(cx, "ozma-more");
    click(cx, "ozma-web-colors");
    wb.update(cx, |wb, cx| {
        for theme in ["Islands Dark", "Islands Light"] {
            preview_theme(wb, theme, cx);
            let p = wb.ozma_palette();
            let (surface, page) = if wb.theme.kind.is_light() { (0xffffff, 0xf9f9f9) } else { (0x1b1f2a, 0x161a24) };
            assert_eq!((p.surface, p.page), (rgb(surface), rgb(page)));
            for (ink, fill) in [(p.text, p.surface), (p.muted, p.surface), (p.link, p.surface), (p.on_accent, p.accent), (p.text, p.header), (p.text, p.selected)] {
                assert!(contrast_ratio(ink, fill) >= 4.4, "{theme}: {ink:?} on {fill:?}");
            }
            // Untoned, but still readable.
            let raw = if wb.theme.kind.is_light() { rgb(0xc84b5a) } else { make_opaque(gpui::rgba(0xf7768e2e), p.surface) };
            let tint = wb.ozma_tint(Rule::Variant, &"danger".into());
            let fill = tint.fill.unwrap();
            assert!((fill.r - raw.r).abs() + (fill.g - raw.g).abs() + (fill.b - raw.b).abs() < 0.03, "{fill:?} {raw:?}");
            assert!(contrast_ratio(tint.ink.unwrap(), fill) >= 4.5);
        }
        preview_theme(wb, "Default High Contrast", cx);
        assert_eq!(wb.ozma_palette().surface, wb.color("editor.background"));
        preview_theme(wb, "Islands Dark", cx);
    });
    // A server without themes: the web client's built-in palette. The option belongs to all tabs.
    wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![json!({"session":"second","open":true})], w, cx));
    wb.update(cx, |wb, _| {
        assert_eq!(wb.ozma_palette().surface, rgb(0x17181b));
        assert!(wb.ozma_tint(Rule::Variant, &"success".into()).fill.is_some());
        wb.ozma_set_web_colors(false);
        assert_ne!(wb.ozma_palette().surface, rgb(0x17181b));
        assert_eq!(wb.ozma_palette().accent, wb.color("button.background"));
    });
    assert_ne!(editor.surface, rgb(0x1b1f2a));
}

#[gpui::test]
fn chips_read_on_their_fill_and_a_tone_wins_over_the_variant(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    wb.update(cx, |wb, cx| {
        for (theme, web) in [("Islands Dark", false), ("Islands Dark", true), ("Islands Light", false), ("Islands Light", true)] {
            preview_theme(wb, theme, cx);
            wb.ozma_set_web_colors(web);
            for option in [json!("amount_in"), json!("danger"), json!("outline-success"), json!("light"), json!({"background":"#FFE3AD"}), json!({"foreground":"#777"}), Value::Null] {
                for tone in [None, Some("warning"), Some("violet"), Some("neutral")] {
                    let chip = wb.ozma_chip(&option, tone);
                    assert!(contrast_ratio(chip.ink.unwrap(), chip.fill.unwrap()) >= 4.4, "{theme} {web}: {option} {tone:?}");
                }
                assert_eq!(wb.ozma_chip(&option, Some("teal")).fill, wb.ozma_chip(&Value::Null, Some("teal")).fill);
            }
        }
    });
}

#[gpui::test]
fn a_change_of_scheme_reads_views_again_for_current_theme(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    wb.update(cx, |wb, cx| preview_theme(wb, "Islands Dark", cx));
    assert!(pending.try_recv().unwrap().is_none(), "the same scheme");
    wb.update(cx, |wb, cx| preview_theme(wb, "Islands Light", cx));
    assert_eq!(pending.try_recv().unwrap().unwrap().unwrap()["type"], "load");
}

#[gpui::test]
fn a_page_of_colored_cells_resolves_each_value_once(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    let mut page = table(60);
    for (i, row) in page["result"]["rows"].as_array_mut().unwrap().iter_mut().enumerate() {
        row["attributes"] = json!({"cell_color": (["amount_in", "amount_out", "#F2BCAF"][i % 3])});
    }
    let model = Model::parse(&page).unwrap();
    wb.update(cx, |wb, _| {
        wb.ozma.colors.reset();
        let frame = |wb: &Workbench| {
            let start = std::time::Instant::now();
            for row in 0..60 {
                for col in 0..3 {
                    std::hint::black_box((wb.ozma_palette(), wb.ozma_cell_tint(&model, row, col)));
                }
            }
            start.elapsed()
        };
        frame(wb);
        assert_eq!(wb.ozma.colors.count(), 3);
        let warm = (0..50).map(|_| frame(wb)).min().unwrap();
        let start = std::time::Instant::now();
        for _ in 0..180 { std::hint::black_box(wb.ozma_fresh_palette(false)); }
        println!("180 cells: cached {warm:?}, a palette per cell alone {:?}", start.elapsed());
        assert_eq!(wb.ozma.colors.count(), 3);
    });
}

#[gpui::test]
fn the_language_of_the_instance_writes_dates_and_automatic_numbers(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table(1);
    page["info"]["columns"][0] = json!({"name":"due","valueType":{"type":"date"}});
    page["info"]["columns"][1] = json!({"name":"sum","valueType":{"type":"decimal"}});
    page["result"]["columnAttributes"][1] = json!({"number_format":"auto","fraction_digits":2});
    page["result"]["rows"][0]["domainId"] = Value::Null;
    page["result"]["rows"][0]["values"] = json!([{"value":"2026-01-10"},{"value":12450.5},{"value":"x"}]);
    for layout in ["table", "board"] {
        page["result"]["attributes"]["type"] = layout.into();
        for (locale, date, amount) in [("en", "01/10/2026", "12,450.50"), ("ru", "10.01.2026", "12\u{a0}450,50"), ("en-GB", "10/01/2026", "12,450.50")] {
            page["info"]["locale"] = locale.into();
            let model = Model::parse(&page).unwrap();
            assert_eq!((model.rows[0][0].card_text(), model.rows[0][1].card_text()), (date, amount), "{layout} {locale}");
        }
    }
    let _ = (wb, cx);
}

#[gpui::test]
fn a_required_empty_cell_is_marked_until_it_has_a_value(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table(1);
    page["permissions"]["crm.deals"]["columnFields"]["title"]["isNullable"] = false.into();
    page["result"]["rows"][0]["values"][0]["value"] = Value::Null;
    page["result"]["attributes"]["cell_color"] = "amount_in".into();
    let _pending = open(&wb, cx, page.clone());
    themed(&wb, cx);
    let mut model = Model::parse(&page).unwrap();
    wb.update(cx, |wb, _| {
        let marked = wb.ozma_cell_tint(&model, 0, 0);
        assert_eq!(marked, wb.ozma_tint(Rule::Variant, &"warning".into()));
        wb.ozma_set_web_colors(true);
        assert!(wb.ozma_cell_tint(&model, 0, 0).fill.is_some());
        assert_ne!(wb.ozma_cell_tint(&model, 0, 0), wb.ozma_tint(Rule::Variant, &"warning".into()), "quieter than the warning itself");
        wb.ozma_set_web_colors(false);
        model.edit(0, 0, Some("Named")).unwrap();
        assert_eq!(wb.ozma_cell_tint(&model, 0, 0), wb.ozma_tint(Rule::Color, &"amount_in".into()));
    });
}

#[gpui::test]
fn a_chip_stands_out_from_the_row_it_is_on(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    wb.update(cx, |wb, cx| {
        for (theme, web) in [("Islands Dark", false), ("Islands Dark", true), ("Islands Light", false), ("Islands Light", true)] {
            preview_theme(wb, theme, cx);
            wb.ozma_set_web_colors(web);
            let rows = [json!("amount_in"), json!("amount_out"), json!("#F2BCAF"), json!("#FFE3AD")].map(|v| wb.ozma_tint(Rule::Color, &v));
            for row in rows {
                for (option, neutral) in [(Value::Null, true), (json!("amount_in"), false), (json!("amount_out"), false)] {
                    let chip = wb.ozma_seated_chip(wb.ozma_chip(&option, None), neutral);
                    let (fill, ink, edge) = (chip.fill.unwrap(), chip.ink.unwrap(), chip.edge.unwrap());
                    assert!(contrast_ratio(ink, fill) >= 4.4);
                    for back in [row.fill.unwrap(), row.selected.unwrap()] {
                        let apart = contrast_ratio(edge, back).max(contrast_ratio(fill, back));
                        assert!(apart >= 1.5, "{theme} {web}: {option} is {apart} from its row");
                    }
                }
            }
        }
    });
}

#[gpui::test]
fn a_confirmation_draws_its_button_variants(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, table(1));
    themed(&wb, cx);
    wb.update(cx, |wb, cx| {
        let confirm = json!({"okvariant":"danger","cancelVariant":"primary"});
        let _answer = wb.show_custom_dialog(super::view::dialog("Delete".into(), "Really?".into(), None, "Delete"), cx);
        wb.ozma_tint_dialog(&confirm);
        let tints = wb.dialog_button_tints();
        let danger = wb.ozma_chip(&"danger".into(), None);
        assert_eq!(tints[0].map(|t| (Some(t[0]), Some(t[1]))), Some((danger.fill, danger.ink)));
        assert_eq!(tints[1], None);
    });
}

#[gpui::test]
fn buttons_with_variants_are_drawn_in_their_colors(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table(1);
    page["result"]["attributes"]["buttons"] = json!([
        {"name":"Archive","variant":"danger","display":"desktop","action":{"schema":"crm","name":"archive"}},
        {"name":"Export","variant":{"background":"#FFE3AD"},"display":"desktop","action":{"schema":"crm","name":"export"}}
    ]);
    let _pending = open(&wb, cx, page);
    themed(&wb, cx);
    // GPUI asserts that an element has one hover style.
    wb.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| assert!(wb.ozma.colors.count() >= 2, "both variants were resolved while drawing"));
}
