//! OzmaCRM utils_colors.ts: the color variants of an instance and the attributes that use them.
//! A distinct attribute value is resolved once per palette, never per cell and frame.
use super::{Design, Layout, Model, View, Workbench, palette::Palette};
use crate::theme::{color_mix, contrast_ratio, make_opaque, relative_luminance};
use crate::workbench::editor_view::parse_css_color;
use gpui::{Context, FontWeight, Hsla, Rgba, prelude::*, rgb, rgba};
use serde_json::Value;
use std::{
    borrow::Borrow,
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    rc::Rc,
};

const WEB_KEY: &str = "islecode.ozma.webColors";
const READABLE: f64 = 4.5;
// Computed gradients can produce a new color for every row.
const MAX_TINTS: usize = 4096;

/// First what an attribute asks for, then, from `finish` or `chip`, what is painted.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct Tint {
    pub fill: Option<Rgba>,
    pub ink: Option<Rgba>,
    pub edge: Option<Rgba>,
    pub hover: Option<Rgba>,
    pub selected: Option<Rgba>,
    pub link: Option<Rgba>,
    pub weight: Option<FontWeight>,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
}

impl Tint {
    fn new(background: Option<&str>, foreground: Option<&str>, border: Option<&str>) -> Self {
        let color = |css: Option<&str>| css.and_then(parse_css_color);
        Self { fill: color(background), ink: color(foreground), edge: color(border), ..Default::default() }
    }

    fn styled(mut self, weight: &Value, style: &Value, decoration: &Value) -> Self {
        self.weight = match weight.as_str() {
            Some("bold" | "bolder") => Some(FontWeight::BOLD),
            Some("lighter") => Some(FontWeight::LIGHT),
            Some("normal") => None,
            text => text.and_then(|s| s.parse().ok()).or_else(|| Some(weight.as_f64()? as f32)).filter(|w| (1. ..=1000.).contains(w)).map(FontWeight),
        };
        self.italic = style.as_str().is_some_and(|s| s.starts_with("italic") || s.starts_with("oblique"));
        self.underline = decoration.as_str().is_some_and(|s| s.contains("underline"));
        self.strike = decoration.as_str().is_some_and(|s| s.contains("line-through"));
        self
    }

    // utils_colors.ts::RawColorVariant. OzmaDB lowercases the keys of an object in FunQL.
    fn inline(value: &Value) -> Self {
        let any = |names: [&str; 3]| names.into_iter().map(|name| &value[name]).find(|v| !v.is_null()).unwrap_or(&Value::Null);
        Self::new(value["background"].as_str(), value["foreground"].as_str(), value["border"].as_str()).styled(
            any(["fontWeight", "font_weight", "fontweight"]),
            any(["fontStyle", "font_style", "fontstyle"]),
            any(["textDecoration", "text_decoration", "textdecoration"]),
        )
    }

    /// The text style of a painted tint.
    pub fn text<E: Styled + FluentBuilder>(&self, element: E) -> E {
        element
            .when_some(self.ink, |el, color| el.text_color(color))
            .when_some(self.weight, |el, weight| el.font_weight(weight))
            .when(self.italic, |el| el.italic())
            .when(self.underline, |el| el.underline())
            .when(self.strike, |el| el.line_through())
    }
}

/// The instance's variants for a light and for a dark editor theme.
#[derive(Default)]
pub(super) struct Theme([HashMap<Box<str>, Tint>; 2]);

impl Theme {
    pub fn parse(value: &Value) -> Self {
        Self(["light", "dark"].map(|kind| {
            let rows = value[kind].as_object().into_iter().flatten();
            rows.map(|(name, v)| {
                let tint = Tint::new(v[0].as_str(), v[1].as_str(), v[2].as_str()).styled(&v[3], &v[4], &v[5]);
                (name.as_str().into(), tint)
            }).collect()
        }))
    }

    fn get(&self, light: bool, name: &str) -> Option<&Tint> {
        self.0[usize::from(!light)].get(name)
    }

    fn known(&self, light: bool) -> bool {
        !self.0[usize::from(!light)].is_empty()
    }
}

// utils_colors.ts::rawSimpleThemeColorVariants, under the instance's own variants.
fn builtin(name: &str) -> Option<Tint> {
    let (outline, name) = name.strip_prefix("outline-").map_or((false, name), |name| (true, name));
    let (background, foreground) = match name {
        "primary" => (0x007bff, 0xe8e6e3),
        "secondary" => (0x6c757d, 0xe8e6e3),
        "success" => (0x28a745, 0xe8e6e3),
        "warning" => (0xffc107, 0xe8e6e3),
        "danger" => (0xdc3545, 0xe8e6e3),
        "info" => (0x17a2b8, 0xe8e6e3),
        "light" => (0xf8f9fa, 0x212529),
        "dark" => (0x343a40, 0xe8e6e3),
        _ => return None,
    };
    let background = Some(rgb(background));
    Some(if outline {
        Tint { ink: background, edge: background, ..Default::default() }
    } else {
        Tint { fill: background, ink: Some(rgb(foreground)), ..Default::default() }
    })
}

// App.vue::themeStyleSettings gives these the colors of the surface they are on.
fn neutral(name: &str) -> bool {
    matches!(
        name,
        "" | "default" | "table" | "table_color" | "table-background" | "transparent" | "option" | "cell" | "interfaceButton" | "outlinedInterfaceButton"
            | "menuEntry" | "menuHeader"
    )
}

fn named(theme: Option<&Theme>, light: bool, name: &str) -> Tint {
    if neutral(name) {
        return Tint::default();
    }
    theme.and_then(|theme| theme.get(light, name)).copied().or_else(|| builtin(name)).unwrap_or_default()
}

/// The two readings of an attribute: `cell_variant` names a variant first, `cell_color` is a CSS color first.
#[derive(Clone, Copy, Debug, Hash, PartialEq)]
pub(super) enum Rule {
    Variant,
    Color,
}

fn raw(theme: Option<&Theme>, light: bool, rule: Rule, value: &Value) -> Tint {
    let Some(name) = value.as_str() else {
        return if value.is_object() { Tint::inline(value) } else { Tint::default() };
    };
    let css = || parse_css_color(name).map(|color| Tint { fill: Some(color), ..Default::default() });
    let variant = || Some(named(theme, light, name)).filter(|tint| *tint != Tint::default());
    if neutral(name) { None } else if rule == Rule::Color { css().or_else(variant) } else { variant().or_else(css) }.unwrap_or_default()
}

/// `color` moved towards the most readable text until it reads on `surface`.
fn readable(color: Rgba, surface: Rgba, text: Rgba) -> Rgba {
    let color = make_opaque(color, surface);
    if contrast_ratio(color, surface) >= READABLE {
        return color;
    }
    let best = [text, rgb(0x000000), rgb(0xffffff)];
    let best = best.into_iter().find(|c| contrast_ratio(*c, surface) >= READABLE).unwrap_or(text);
    (1..5).map(|step| color_mix(best, step as f32 * 0.2, color)).find(|c| contrast_ratio(*c, surface) >= READABLE).unwrap_or(best)
}

fn painted(color: Option<Rgba>) -> Option<Rgba> {
    color.filter(|c| c.a > 0.)
}

// The white of a light instance theme means "no fill" on an editor surface.
fn hued(color: Option<Rgba>) -> Option<Rgba> {
    painted(color).filter(|c| relative_luminance(*c) < 0.99)
}

/// A cell, a row or a card: the fill of an attribute with text that reads on it.
fn finish(raw: Tint, p: &Palette, web: bool) -> Tint {
    let fill = if web { painted(raw.fill).map(|c| make_opaque(c, p.surface)) } else { hued(raw.fill).map(|c| p.status_fill(c)) };
    let surface = fill.unwrap_or(p.surface);
    let ink = match painted(raw.ink) {
        Some(ink) => Some(readable(ink, surface, p.text)),
        // utils_colors.ts::darkenOrLighten.
        None => fill.filter(|fill| contrast_ratio(p.text, *fill) < READABLE).map(|fill| {
            let best = [rgb(0x000000), rgb(0xffffff)].into_iter().max_by(|a, b| contrast_ratio(*a, fill).total_cmp(&contrast_ratio(*b, fill))).unwrap();
            readable(color_mix(best, 0.8, fill), fill, best)
        }),
    };
    let edge = if web {
        painted(raw.edge).map(|c| make_opaque(c, surface)).or_else(|| fill.map(|fill| color_mix(rgb(0x000000), 0.06, fill)))
    } else {
        hued(raw.fill).map(|c| color_mix(make_opaque(c, p.surface), 0.4, surface))
    };
    Tint {
        fill,
        ink,
        edge,
        hover: fill.map(|fill| color_mix(p.text, 0.06, fill)),
        selected: fill.map(|fill| color_mix(p.link, 0.12, fill)),
        link: fill.map(|fill| readable(p.link, fill, ink.unwrap_or(p.text))),
        ..raw
    }
}

// styles/editorial_tables.scss::editorial-table-status-pill: ink, then fill, light and dark.
fn status(name: &str) -> Option<[(u32, u32); 2]> {
    Some(match name {
        "success" => [(0x0f6e4a, 0x10b9811f), (0x5be3a6, 0x34d39921)],
        "teal" => [(0x11665c, 0x14b8a61f), (0x5ee0cb, 0x2dd4bf21)],
        "warning" => [(0x7a4a05, 0xeab3082e), (0xffd27a, 0xfacc1521)],
        "danger" => [(0xb3261e, 0xdc262614), (0xff8a80, 0xff8a801f)],
        "info" | "purple" => [(0x36458a, 0x6378c821), (0xb3c1ff, 0x8b9cff26)],
        "violet" => [(0x65369a, 0xa855f717), (0xc084fc, 0xc084fc1c)],
        "clay" => [(0x8a3a12, 0xd9775726), (0xffb089, 0xfb923c24)],
        "neutral" => [(0x5a5952, 0x1414130f), (0xb4b7bd, 0xffffff12)],
        _ => return None,
    })
}

/// An option, a status pill, a badge or a button. `status_tone` wins over the variant.
fn chip(raw: Tint, tone: Option<&str>, p: &Palette, web: bool, light: bool) -> Tint {
    let status = tone.and_then(status).map(|tones| tones[usize::from(!light)]);
    let tint = if let Some((ink, fill)) = status {
        let fill = make_opaque(rgba(fill), p.surface);
        let edge = color_mix(rgb(ink), 0.3, fill);
        Tint { fill: Some(fill), ink: Some(rgb(ink)), edge: Some(edge), ..Default::default() }
    } else if web {
        let tint = finish(raw, p, true);
        let fill = tint.fill.unwrap_or_else(|| color_mix(p.text, 0.07, p.surface));
        Tint { fill: Some(fill), ink: tint.ink.or(Some(p.text)), edge: tint.edge.or(Some(color_mix(p.text, 0.10, fill))), ..tint }
    } else {
        let hue = hued(raw.fill).or_else(|| hued(raw.edge)).or_else(|| painted(raw.ink));
        let ink = hue.map_or(p.link, |color| {
            // A pale fill keeps only its hue: the text needs a stronger tone of it.
            let Hsla { h, s, .. } = color.into();
            Hsla { h, s: if s < 0.12 { s } else { s.clamp(0.45, 0.8) }, l: if light { 0.32 } else { 0.72 }, a: 1. }.into()
        });
        let outline = hue.is_some() && hued(raw.fill).is_none();
        let fill = if outline { p.surface } else { color_mix(ink, 0.10, p.surface) };
        Tint { fill: Some(fill), edge: Some(color_mix(ink, if outline { 0.6 } else { 0.3 }, fill)), ink: Some(ink), hover: None, selected: None, link: None, ..raw }
    };
    let (fill, ink) = (tint.fill.unwrap_or(p.surface), tint.ink.unwrap_or(p.text));
    Tint { ink: Some(readable(ink, fill, p.text)), hover: Some(color_mix(ink, 0.10, fill)), ..tint }
}

pub(super) fn tones(name: &str) -> bool {
    status(name).is_some()
}

fn hash(value: &Value, state: &mut impl Hasher) {
    match value {
        Value::String(text) => text.hash(state),
        Value::Object(fields) => fields.iter().for_each(|(key, value)| {
            key.hash(state);
            hash(value, state);
        }),
        Value::Number(n) => n.as_f64().map(f64::to_bits).hash(state),
        _ => 0u8.hash(state),
    }
}

#[derive(PartialEq)]
struct Key {
    design: Design,
    // Table and menu accents differ in OzmaCRM.
    list: bool,
    theme: Option<*const Theme>,
}

struct Resolved {
    key: Key,
    palette: Palette,
    web: bool,
    tints: HashMap<u64, Tint>,
}

/// The palette and the tints of what was drawn last. Editing the theme or an option resets them.
#[derive(Default)]
pub(in crate::workbench) struct Colors(RefCell<Option<Resolved>>);

impl Colors {
    pub(in crate::workbench) fn reset(&self) {
        self.0.take();
    }

    #[cfg(test)]
    pub(super) fn count(&self) -> usize {
        self.0.borrow().as_ref().map_or(0, |r| r.tints.len())
    }
}

impl Palette {
    /// App.vue::themeStyleSettings: the surfaces of the instance's theme, else `self`.
    pub(super) fn themed(self, theme: &Theme, light: bool) -> Self {
        if !theme.known(light) {
            return self;
        }
        let get = |name| theme.get(light, name).copied().unwrap_or_default();
        let (white, ink) = (rgb(0xffffff), rgb(0x333333));
        let default = get("default");
        let surface = match default.fill {
            Some(fill) => make_opaque(fill, if light { white } else { self.page }),
            None if light => white,
            None => self.surface,
        };
        let text = readable(default.ink.unwrap_or(if light { ink } else { self.text }), surface, self.text);
        let border = painted(default.edge).map_or_else(|| color_mix(text, 0.12, surface), |edge| make_opaque(edge, surface));
        let link = readable(rgb(0x007bff), surface, text);
        // A translucent primary is meant for a chip. Its own color is the accent.
        let check = painted(get("global-checkbox-background").fill).map_or(link, |color| make_opaque(color, surface));
        let accent = painted(get("primary").fill).map_or(link, |color| Rgba { a: 1., ..color });
        let page = painted(get("pageBackground").fill);
        Self {
            page: page.map_or_else(|| color_mix(text, 0.05, surface), |color| make_opaque(color, surface)),
            surface,
            header: color_mix(text, 0.04, surface),
            hover: color_mix(text, 0.03, surface),
            border,
            card_border: border,
            focus: link,
            // Translucent as in workbench/fields.rs, because a search box also stands on the page.
            input: Rgba { a: 0.06, ..text },
            input_focused: Rgba { a: if light { 0.03 } else { 0.09 }, ..text },
            field_line: rgba(0),
            focus_line: Rgba { a: 0.5, ..link },
            error_line: self.error_line,
            control: painted(get("reference").edge).map_or_else(|| color_mix(text, 0.24, surface), |edge| make_opaque(edge, surface)),
            text,
            muted: readable(color_mix(text, 0.5, surface), surface, text),
            accent,
            link,
            on_accent: readable(get("primary").ink.unwrap_or(text), accent, text),
            selected: color_mix(link, 0.10, surface),
            check,
            on_check: readable(get("global-checkbox-foreground").fill.unwrap_or(surface), check, surface),
        }
    }
}

impl View {
    pub(super) fn set_colors(&mut self, theme: Rc<Theme>) {
        if let Some(parent) = &mut self.parent {
            parent.set_colors(theme.clone());
        }
        self.colors = Some(theme);
    }
}

impl Workbench {
    /// `current_theme()` in FunQL follows the editor, so the server's answers for the other scheme are out of date.
    pub(in crate::workbench) fn ozma_scheme_changed(&mut self, cx: &mut Context<Self>) {
        let tabs: Vec<_> = self.ozma.iter().filter(|v| v.colors.is_some() && v.model.is_some()).map(|v| (v.tab, v.route.query.offset)).collect();
        for (tab, offset) in tabs {
            self.with_ozma_tab(tab, |wb| {
                if let Some(view) = wb.ozma.as_mut() {
                    view.cache.stale = true;
                }
                wb.ozma_page(0, offset, None, cx);
            });
        }
    }

    fn ozma_resolved<R>(&self, run: impl FnOnce(&mut Resolved) -> R) -> R {
        let view = self.ozma.as_ref();
        let key = Key {
            design: view.map(|v| v.design).unwrap_or_default(),
            list: view.is_some_and(|v| matches!(v.layout, Layout::Table | Layout::Menu) && v.detail.is_none()),
            theme: view.and_then(|v| v.colors.as_ref()).map(Rc::as_ptr),
        };
        let mut slot = self.ozma.colors.0.borrow_mut();
        if slot.as_ref().is_none_or(|resolved| resolved.key != key) {
            let web = self.ozma_web_colors();
            *slot = Some(Resolved { key, palette: self.ozma_fresh_palette(web), web, tints: HashMap::new() });
        }
        run(slot.as_mut().unwrap())
    }

    pub(super) fn ozma_palette(&self) -> Palette {
        self.ozma_resolved(|r| r.palette)
    }

    /// A setting can change the palette without a theme event. Compare once per drawn view.
    pub(super) fn ozma_refresh_palette(&self) {
        let web = self.ozma_web_colors();
        let palette = self.ozma_fresh_palette(web);
        let stale = self.ozma_resolved(|r| r.palette != palette || r.web != web);
        if stale {
            self.ozma.colors.reset();
        }
    }

    pub(super) fn ozma_web_colors(&self) -> bool {
        self.profile_storage.lock().unwrap().get(WEB_KEY) == Some("true")
    }

    /// The surfaces are the web client's, by the option or by the design.
    pub(super) fn ozma_web_look(&self) -> bool {
        self.ozma_resolved(|r| r.web || r.key.design == Design::OzmaCrm)
    }

    pub(super) fn ozma_set_web_colors(&mut self, on: bool) {
        self.profile_storage.lock().unwrap().set(WEB_KEY, on.to_string());
        self.ozma.colors.reset();
    }

    fn ozma_cached(&self, rule: Rule, value: &Value, tone: Option<&str>, finished: impl FnOnce(Tint, &Palette, bool, bool) -> Tint, salt: u8) -> Tint {
        let mut state = DefaultHasher::new();
        (rule, tone, salt).hash(&mut state);
        hash(value, &mut state);
        let light = self.theme.kind.is_light();
        let theme = self.ozma.as_ref().and_then(|v| v.colors.as_deref());
        self.ozma_resolved(|r| {
            let id = state.finish();
            if let Some(tint) = r.tints.get(&id) {
                return *tint;
            }
            // The OzmaCRM design has the web client's surfaces, so its colors need no toning.
            let web = r.web || r.key.design == Design::OzmaCrm;
            let tint = finished(raw(theme, light, rule, value), &r.palette, web, light);
            if r.tints.len() >= MAX_TINTS {
                r.tints.clear();
            }
            r.tints.insert(id, tint);
            tint
        })
    }

    /// The colors a variant asks for, before they are fitted to a surface.
    pub(super) fn ozma_variant(&self, value: &Value) -> Tint {
        raw(self.ozma.as_ref().and_then(|v| v.colors.as_deref()), self.theme.kind.is_light(), Rule::Variant, value)
    }

    /// A fill with its text. Nothing in high contrast, whose own rule is the workbench colors.
    pub(super) fn ozma_tint(&self, rule: Rule, value: &Value) -> Tint {
        if value.is_null() || self.theme.kind.is_high_contrast() {
            return Tint::default();
        }
        self.ozma_cached(rule, value, None, |raw, p, web, _| finish(raw, p, web), 0)
    }

    pub(super) fn ozma_chip(&self, option: &Value, tone: Option<&str>) -> Tint {
        if self.theme.kind.is_high_contrast() {
            let p = self.ozma_palette();
            return Tint { fill: Some(p.surface), ink: Some(p.text), edge: Some(p.control), hover: Some(p.hover), ..Default::default() };
        }
        self.ozma_cached(Rule::Variant, option, tone, |raw, p, web, light| chip(raw, tone, p, web, light), 1)
    }

    pub(super) fn ozma_cell_tint(&self, model: &Model, row: usize, col: usize) -> Tint {
        if self.theme.kind.is_high_contrast() { Tint::default() } else { self.ozma_paint(&model.cell_paint(row, col)) }
    }

    pub(super) fn ozma_row_tint(&self, model: &Model, row: usize) -> Tint {
        self.ozma_paint(&model.row_paint(row))
    }

    pub(super) fn ozma_paint<V: Borrow<Value>>(&self, paint: &Paint<V>) -> Tint {
        match paint {
            Paint::Plain => Tint::default(),
            Paint::By(rule, value) => self.ozma_tint(*rule, value.borrow()),
            Paint::Required if self.theme.kind.is_high_contrast() => Tint::default(),
            Paint::Required => {
                static NAMES: std::sync::LazyLock<[Value; 2]> = std::sync::LazyLock::new(|| ["required-empty".into(), "warning".into()]);
                let tint = self.ozma_tint(Rule::Variant, &NAMES[0]);
                // A general warning is too loud for a cell that waits for a value.
                if tint.fill.is_some() { tint } else { self.ozma_cached(Rule::Variant, &NAMES[1], None, |raw, p, _, _| finish(raw, p, false), 2) }
            }
        }
    }

    /// App.vue: `okVariant` and `cancelVariant` of a confirmation. FunQL lowercases the keys.
    pub(super) fn ozma_tint_dialog(&mut self, confirm: &Value) {
        let tints = ["okVariant", "cancelVariant"].map(|name| {
            let (_, variant) = confirm.as_object()?.iter().find(|(key, _)| key.eq_ignore_ascii_case(name))?;
            // `primary` is what the first button of a dialog looks like anyway.
            if self.theme.kind.is_high_contrast() || variant == "primary" || self.ozma_variant(variant) == Tint::default() {
                return None;
            }
            let chip = self.ozma_chip(variant, None);
            Some([chip.fill?, chip.ink?, chip.hover?])
        });
        self.tint_dialog_buttons(tints.into());
    }

    /// A chip on a colored or selected row. The outline separates it where both fills are close.
    pub(super) fn ozma_seated_chip(&self, chip: Tint, neutral: bool) -> Tint {
        if self.theme.kind.is_high_contrast() {
            return chip;
        }
        let p = self.ozma_palette();
        let fill = if neutral { p.surface } else { chip.fill.unwrap_or(p.surface) };
        let ink = readable(chip.ink.unwrap_or(p.text), fill, p.text);
        Tint { fill: Some(fill), ink: Some(ink), edge: Some(color_mix(ink, 0.6, fill)), ..chip }
    }

    /// The outline of an empty check box, in the text color of the fill under it.
    pub(super) fn ozma_box_line(&self, tint: Option<Tint>, p: &Palette) -> Rgba {
        match tint.filter(|tint| tint.fill.is_some()) {
            Some(tint) => Rgba { a: 0.5, ..tint.ink.unwrap_or(p.text) },
            None => p.control,
        }
    }

    pub(super) fn ozma_cell_colors(&self, model: &Model, row: usize, col: usize, _: &Palette) -> (Option<Rgba>, Option<Rgba>) {
        let tint = self.ozma_cell_tint(model, row, col);
        (tint.fill, tint.ink)
    }
}

/// The attribute a color comes from. A picture of a page keeps it, so that the colors follow the theme.
#[derive(Clone, Debug, PartialEq)]
pub(in crate::workbench::ozma) enum Paint<V> {
    Plain,
    Required,
    By(Rule, V),
}

impl Paint<&Value> {
    pub(super) fn owned(self) -> Paint<Value> {
        match self {
            Self::Plain => Paint::Plain,
            Self::Required => Paint::Required,
            Self::By(rule, value) => Paint::By(rule, value.clone()),
        }
    }
}

impl Model {
    /// TableCell.vue::cellColorVariantAttribute. FormControl.vue and RowCard.vue have no `background` attributes.
    pub(super) fn cell_paint(&self, row: usize, col: usize) -> Paint<&Value> {
        // TableCell.vue::requiredButEmpty wins over every other color.
        if self.required_but_empty(row, col) {
            return Paint::Required;
        }
        let variant = self.attr(row, col, "cell_variant");
        if variant.is_object() || variant.as_str().is_some_and(|s| !s.is_empty()) {
            return Paint::By(Rule::Variant, variant);
        }
        let color = self.attr(row, col, "cell_color");
        if color.is_string() {
            return Paint::By(Rule::Color, color);
        }
        if Layout::from_attrs(&self.attrs) != Layout::Table {
            return Paint::Plain;
        }
        let value = ["background_color", "background"].into_iter().map(|key| self.attr(row, col, key)).find(|v| v.is_string() || v.is_object());
        value.map_or(Paint::Plain, |value| Paint::By(Rule::Color, value))
    }

    /// Whole rows: the attributes of the row or the view, which every cell inherits. `row_variant` and `row_color` are IsleCode's own.
    pub(super) fn row_paint(&self, row: usize) -> Paint<&Value> {
        let attr = |key: &str| self.row_attrs[row].get(key).unwrap_or(&self.attrs[key]);
        // A cell color on the row or the view also covers the slots around the cells.
        [(Rule::Variant, "row_variant"), (Rule::Color, "row_color"), (Rule::Variant, "cell_variant"), (Rule::Color, "cell_color"), (Rule::Color, "background_color"), (Rule::Color, "background")]
            .into_iter()
            .map(|(rule, key)| (rule, attr(key)))
            .find(|(_, value)| value.is_object() || value.as_str().is_some_and(|s| !s.is_empty()))
            .map_or(Paint::Plain, |(rule, value)| Paint::By(rule, value))
    }
}
