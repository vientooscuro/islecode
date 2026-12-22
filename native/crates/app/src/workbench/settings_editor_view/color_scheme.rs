//! The Color Scheme pages of the Islands settings: the scheme, the elements with their colors, and a sample whose text
//! selects its element.

use gpui::{AnyElement, Context, Div, FontStyle, FontWeight, HighlightStyle, Hsla, MouseButton, Rgba, SharedString, StrikethroughStyle, StyledText, UnderlineStyle, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::hover::{HoverContent, HoverOptions};
use super::super::islands::{CELL_RADIUS, TREE_ROW_HEIGHT};
use super::super::themes::color_theme_setting_id;
use super::islands::PAGE_INSET;
use super::popup::{ColorSlot, Popup, below, hex_text};
use crate::settings_editor::color_scheme::{self as scheme, Element, SEMANTIC};
use crate::settings_editor::islands::ColorArea;
use crate::settings_editor::{Row, islands::Page};
use crate::theme::parse_hex;

const TOKEN_COLORS: &str = "editor.tokenColorCustomizations";
const SEMANTIC_COLORS: &str = "editor.semanticTokenColorCustomizations";
const WORKBENCH_COLORS: &str = "workbench.colorCustomizations";
const SPECTRUM: &str = "rscode.semanticHighlighting.colors";
const SPECTRUM_ENABLED: &str = "rscode.semanticHighlighting.enabled";
const ELEMENTS_WIDTH: f32 = 230.;
const FIELD_LABEL_WIDTH: f32 = 120.;

#[derive(Clone, Copy, Default, PartialEq)]
struct Style {
    foreground: Option<Rgba>,
    bold: bool,
    italic: bool,
    underline: bool,
    strikethrough: bool,
}

impl Style {
    /// `fontStyle` of a TextMate rule: the empty string takes the theme's styles away.
    fn font_style(&self) -> String {
        [(self.bold, "bold"), (self.italic, "italic"), (self.underline, "underline"), (self.strikethrough, "strikethrough")].into_iter().filter_map(|(on, name)| on.then_some(name)).collect::<Vec<_>>().join(" ")
    }
}

impl Workbench {
    fn selected_element(&self, area: ColorArea) -> &'static Element {
        let elements = scheme::elements(area);
        elements.iter().find(|element| Some(element.id) == self.settings_editor.element).unwrap_or(&elements[0])
    }

    /// The element `step` rows away, for the arrow keys. `None` off a Color Scheme page.
    pub(super) fn step_color_element(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        let Page::ColorScheme(area) = self.settings_editor.page() else { return false };
        let elements = scheme::elements(area);
        let selected = self.selected_element(area).id;
        let current = elements.iter().position(|element| element.id == selected).unwrap_or(0);
        let next = match key {
            "down" => (current + 1).min(elements.len() - 1),
            "up" => current.saturating_sub(1),
            "home" => 0,
            "end" => elements.len() - 1,
            _ => return false,
        };
        self.settings_editor.element = Some(elements[next].id);
        cx.notify();
        true
    }

    /// The object the shown scope itself sets for `key`.
    fn own_customizations(&self, key: &str) -> Value {
        let editor = &self.settings_editor;
        editor.model.index_of(key).map(|index| &editor.inspections[index]).filter(|inspection| inspection.is_configured).map_or_else(|| json!({}), |inspection| inspection.value.clone())
    }

    fn write_customizations(&mut self, key: &str, value: Value, cx: &mut Context<Self>) {
        let Some(index) = self.settings_editor.model.index_of(key) else { return };
        if value == self.own_customizations(key) {
            return;
        }
        let empty = value.as_object().is_some_and(|value| value.is_empty());
        self.write_setting(index, (!empty).then_some(value), empty, cx);
    }

    fn spectrum(&self) -> Vec<String> {
        let editor = &self.settings_editor;
        let Some(index) = editor.model.index_of(SPECTRUM) else { return Vec::new() };
        editor.inspections[index].value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }

    fn token_style(&self, element: &Element) -> Style {
        let probes: Vec<Vec<String>> = element.scopes.iter().map(|scope| vec![scope.to_string()]).collect();
        let resolved = self.theme.semantic.resolve_scopes(&probes);
        let flag = |value: Option<bool>| value.unwrap_or(false);
        let style = resolved.map_or_else(Style::default, |style| Style {
            foreground: style.foreground.as_deref().and_then(parse_hex),
            bold: flag(style.bold),
            italic: flag(style.italic),
            underline: flag(style.underline),
            strikethrough: flag(style.strikethrough),
        });
        Style { foreground: self.drafted_color(ColorSlot::Token(element.id)).or(style.foreground), ..style }
    }

    /// The colors a picked one writes: a rule for the grammars and one for the language servers.
    pub(super) fn write_settings_color(&mut self, slot: ColorSlot, hex: &str, cx: &mut Context<Self>) {
        let theme = self.theme.settings_id.clone();
        match slot {
            ColorSlot::Token(id) => {
                if let Some(element) = scheme::elements(ColorArea::LanguageDefaults).iter().find(|element| element.id == id) {
                    self.change_token_rule(element, "foreground", hex, cx);
                }
            }
            ColorSlot::Key(key) => {
                let colors = scheme::with_color(&self.own_customizations(WORKBENCH_COLORS), &theme, key, Some(hex));
                self.write_customizations(WORKBENCH_COLORS, colors, cx);
            }
            ColorSlot::Spectrum(position) => {
                let mut colors = self.spectrum();
                let Some(index) = self.settings_editor.model.index_of(SPECTRUM).filter(|_| position < colors.len()) else { return };
                if colors[position] != hex {
                    colors[position] = hex.to_string();
                    self.write_setting(index, Some(json!(colors)), false, cx);
                }
            }
        }
    }

    fn change_token_rule(&mut self, element: &Element, property: &str, value: &str, cx: &mut Context<Self>) {
        let mut rule = scheme::token_rule(&self.own_customizations(TOKEN_COLORS), &self.theme.settings_id, element).cloned().unwrap_or_else(|| json!({}));
        rule[property] = value.into();
        self.write_token_rule(element, Some(&rule), cx);
    }

    fn write_token_rule(&mut self, element: &Element, rule: Option<&Value>, cx: &mut Context<Self>) {
        let theme = self.theme.settings_id.clone();
        let tokens = scheme::with_token_rule(&self.own_customizations(TOKEN_COLORS), &theme, element, rule);
        self.write_customizations(TOKEN_COLORS, tokens, cx);
        if !element.semantic.is_empty() {
            let semantic = scheme::with_semantic_rules(&self.own_customizations(SEMANTIC_COLORS), &theme, element, rule);
            self.write_customizations(SEMANTIC_COLORS, semantic, cx);
        }
    }

    /// How the sample draws an element: the first color of each kind it has.
    fn element_highlight(&self, element: &Element) -> HighlightStyle {
        if element.id == SEMANTIC {
            return HighlightStyle::default();
        }
        if element.colors.is_empty() {
            let style = self.token_style(element);
            let color = style.foreground.map(Hsla::from);
            return HighlightStyle {
                color,
                font_weight: style.bold.then_some(FontWeight::BOLD),
                font_style: style.italic.then_some(FontStyle::Italic),
                underline: style.underline.then(|| UnderlineStyle { thickness: px(1.), color, wavy: false }),
                strikethrough: style.strikethrough.then(|| StrikethroughStyle { thickness: px(1.), color }),
                ..HighlightStyle::default()
            };
        }
        let mut highlight = HighlightStyle::default();
        for &(_, key) in element.colors {
            let Some(color) = self.drafted_color(ColorSlot::Key(key)).or_else(|| self.theme.color(key)).map(Hsla::from) else { continue };
            // A marker of the gutter and an indent guide are named backgrounds and drawn as lines.
            let line = key.starts_with("editorIndentGuide.") || (key.starts_with("editorGutter.") && key != "editorGutter.background");
            if ["editorError.foreground", "editorWarning.foreground", "editorInfo.foreground"].contains(&key) {
                highlight.underline = Some(UnderlineStyle { thickness: px(1.), color: Some(color), wavy: true });
            } else if !line && key.to_ascii_lowercase().contains("background") {
                highlight.background_color.get_or_insert(color);
            } else if !key.ends_with("order") {
                highlight.color.get_or_insert(color);
            }
        }
        highlight
    }

    pub(super) fn color_scheme_page(&mut self, area: ColorArea, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let element = self.selected_element(area);
        div()
            .flex_1()
            .min_h_0()
            .px(px(PAGE_INSET))
            .py(px(14.))
            .flex()
            .flex_col()
            .gap(px(14.))
            .child(self.scheme_select(cx))
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .gap(px(20.))
                    .child(self.element_list(area, element, cx))
                    .child(div().id("color-attributes").flex_1().min_w_0().overflow_y_scroll().child(self.element_attributes(element, cx))),
            )
            .child(div().flex_1().min_h_0().child(self.color_sample(area, element, window, cx)))
            .into_any_element()
    }

    /// The theme in use: with Sync with OS on, the one of the system's appearance.
    fn scheme_select(&mut self, cx: &mut Context<Self>) -> Div {
        let key = color_theme_setting_id(&self.settings.lock().unwrap(), self.host_colors);
        let editor = &self.settings_editor;
        let row = editor.rows.iter().position(|row| matches!(row, Row::Setting(index, _) if editor.model.settings[*index].key == key));
        let index = editor.model.index_of(key);
        let mut line = div().flex_none().flex().items_center().gap(px(10.)).child("Scheme:");
        if let (Some(row), Some(index)) = (row, index) {
            // The list of a select opens for the focused row.
            let select = div().on_mouse_down(MouseButton::Left, cx.listener(move |workbench, _, window, cx| {
                if workbench.settings_editor.focused != Some(row) {
                    workbench.focus_settings_tree(Some(row), window, cx);
                }
            }));
            line = line.child(select.child(self.enum_control(index, cx)));
        }
        line
    }

    fn element_list(&self, area: ColorArea, selected: &'static Element, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        let mut group = "";
        for element in scheme::elements(area) {
            if element.group != group {
                group = element.group;
                rows.push(div().px(px(8.)).pt(px(if rows.is_empty() { 2. } else { 8. })).pb(px(2.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(self.color("descriptionForeground")).child(group).into_any_element());
            }
            let active = element.id == selected.id;
            rows.push(
                div()
                    .id(element.id)
                    .debug_selector(|| format!("color-element-{}", element.id))
                    .h(px(TREE_ROW_HEIGHT))
                    .px(px(8.))
                    .flex()
                    .items_center()
                    .rounded(px(self.ui_radius(4.)))
                    .cursor_pointer()
                    .map(|row| match active {
                        true => row.bg(self.color("list.activeSelectionBackground")).text_color(self.foreground_or("list.activeSelectionForeground")),
                        false => row.hover(|row| row.bg(self.color("list.hoverBackground"))),
                    })
                    .child(div().min_w_0().truncate().child(element.label))
                    .on_click(cx.listener(|workbench, _, _, cx| {
                        workbench.settings_editor.element = Some(element.id);
                        cx.notify();
                    }))
                    .into_any_element(),
            );
        }
        div().id("color-elements").w(px(ELEMENTS_WIDTH)).flex_none().h_full().overflow_y_scroll().p(px(6.)).rounded(px(CELL_RADIUS)).border_1().border_color(self.settings_divider()).children(rows).into_any_element()
    }

    fn element_attributes(&self, element: &'static Element, cx: &mut Context<Self>) -> Div {
        let pane = div().flex().flex_col().gap(px(10.)).child(div().font_weight(FontWeight::SEMIBOLD).text_color(self.color("settings.headerForeground")).child(element.label));
        if element.id == SEMANTIC {
            return self.spectrum_attributes(pane, cx);
        }
        let label = |text: &'static str| div().w(px(FIELD_LABEL_WIDTH)).flex_none().child(text);
        if !element.colors.is_empty() {
            let own = self.own_customizations(WORKBENCH_COLORS);
            return pane.children(element.colors.iter().map(|&(name, key)| {
                let changed = scheme::has_color(&own, &self.theme.settings_id, key);
                div().flex().items_center().child(label(name)).child(self.color_field(ColorSlot::Key(key), self.theme.color(key), cx)).when(changed, |line| {
                    line.child(self.reset_button(key, cx, move |workbench, cx| {
                        let colors = scheme::with_color(&workbench.own_customizations(WORKBENCH_COLORS), &workbench.theme.settings_id, key, None);
                        workbench.write_customizations(WORKBENCH_COLORS, colors, cx);
                    }))
                })
            }));
        }
        let style = self.token_style(element);
        let changed = scheme::token_rule(&self.own_customizations(TOKEN_COLORS), &self.theme.settings_id, element).is_some();
        let flag = |id: &'static str, name: &str, on: bool, next: Style, cx: &mut Context<Self>| self.settings_checkbox(id, name, on, cx, move |workbench, _, cx| workbench.change_token_rule(element, "fontStyle", &next.font_style(), cx));
        let flags = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(flag("color-bold", "Bold", style.bold, Style { bold: !style.bold, ..style }, cx))
            .child(flag("color-italic", "Italic", style.italic, Style { italic: !style.italic, ..style }, cx))
            .child(flag("color-underline", "Underline", style.underline, Style { underline: !style.underline, ..style }, cx))
            .child(flag("color-strikethrough", "Strikethrough", style.strikethrough, Style { strikethrough: !style.strikethrough, ..style }, cx));
        pane.child(div().flex().items_center().child(label("Foreground")).child(self.color_field(ColorSlot::Token(element.id), style.foreground, cx)).when(changed, |line| {
            line.child(self.reset_button("token", cx, move |workbench, cx| workbench.write_token_rule(element, None, cx)))
        }))
        .child(div().flex().child(label("Font Style")).child(flags))
    }

    /// The colors the spectrum of the parameters and variables goes through.
    fn spectrum_attributes(&self, pane: Div, cx: &mut Context<Self>) -> Div {
        let editor = &self.settings_editor;
        let (Some(enabled), Some(colors)) = (editor.model.index_of(SPECTRUM_ENABLED), editor.model.index_of(SPECTRUM)) else { return pane };
        let on = editor.inspections[enabled].value == json!(true);
        let toggle = self.settings_checkbox("color-semantic", "Give each parameter and variable its own color", on, cx, move |workbench, _, cx| workbench.write_setting(enabled, Some(json!(!on)), false, cx));
        let swatches: Vec<AnyElement> = self.spectrum().iter().enumerate().map(|(position, color)| self.color_field(ColorSlot::Spectrum(position), parse_hex(color), cx)).collect();
        let changed = editor.inspections[colors].is_configured;
        pane.child(toggle).child(
            div().flex().items_start().when(!on, |line| line.opacity(0.5)).child(div().flex().flex_col().gap(px(6.)).children(swatches)).when(changed, |line| {
                line.child(self.reset_button("spectrum", cx, move |workbench, cx| workbench.write_setting(colors, None, true, cx)))
            }),
        )
    }

    fn reset_button(&self, id: &'static str, cx: &mut Context<Self>, reset: impl Fn(&mut Workbench, &mut Context<Self>) + 'static) -> AnyElement {
        self.icon("discard", 22., 14., self.foreground_or("icon.foreground"))
            .id(SharedString::from(format!("color-reset-{id}")))
            .debug_selector(move || format!("color-reset-{id}"))
            .relative()
            .ml(px(6.))
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
            .child(self.hover_target(SharedString::from(format!("color-reset-hover-{id}")), HoverContent::Text("Reset to the Theme's Value".into()), HoverOptions::mouse()))
            .on_click(cx.listener(move |workbench, _, _, cx| reset(workbench, cx)))
            .into_any_element()
    }

    /// A swatch with its value, which opens the picker.
    fn color_field(&self, slot: ColorSlot, color: Option<Rgba>, cx: &mut Context<Self>) -> AnyElement {
        let color = self.drafted_color(slot).or(color);
        let open = matches!(&self.settings_editor.popup, Some(Popup::Color { slot: shown, .. }) if *shown == slot);
        let border = self.field_border(open, None, self.theme.color("settings.textInputBorder").unwrap_or_else(|| self.settings_divider()));
        let (id, position) = match slot {
            ColorSlot::Token(id) | ColorSlot::Key(id) => (id, 0),
            ColorSlot::Spectrum(position) => ("spectrum", position),
        };
        let field = div()
            .id((id, position))
            .debug_selector(|| format!("color-field-{id}-{position}"))
            .w(px(130.))
            .h(px(26.))
            .px(px(5.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(self.ui_radius(4.)))
            .border_1()
            .border_color(border)
            .bg(self.field_fill_or(open, self.color("settings.textInputBackground")))
            .cursor_pointer()
            .child(div().size(px(16.)).flex_none().rounded(px(3.)).border_1().border_color(self.settings_divider()).when_some(color, |swatch, color| swatch.bg(color)))
            .child(match color {
                Some(color) => div().child(hex_text(color)),
                None => div().text_color(self.color("descriptionForeground")).child("Not Set"),
            })
            .on_click(cx.listener(move |workbench, _, window, cx| {
                let initial = color.unwrap_or_else(|| workbench.color("editor.foreground"));
                workbench.open_color_popup(slot, initial, window, cx);
            }));
        div().relative().child(field).when(open, |control| control.child(below(28., self.color_popup(cx)))).into_any_element()
    }

    fn color_sample(&self, area: ColorArea, selected: &'static Element, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let elements = scheme::elements(area);
        let mut next = 0_usize;
        let lines = scheme::sample(area)
            .split('\n')
            .map(|line| {
                let spans = scheme::spans(line).into_iter().map(|(text, id)| {
                    let Some(element) = id.and_then(|id| elements.iter().find(|element| element.id == id)) else { return div().flex_none().child(text).into_any_element() };
                    next += 1;
                    let color = |level: usize| self.theme.color(["editorBracketHighlight.foreground1", "editorBracketHighlight.foreground2"][level]).map(Hsla::from);
                    let highlights = match element.id {
                        // Each nesting level has its color.
                        "brackets" => text.char_indices().map(|(start, bracket)| (start..start + 1, HighlightStyle { color: color(usize::from("[]".contains(bracket))), ..HighlightStyle::default() })).collect(),
                        _ => vec![(0..text.len(), self.element_highlight(element))],
                    };
                    let id = element.id;
                    div()
                        .id(("color-sample", next))
                        .flex_none()
                        .cursor_pointer()
                        .rounded(px(3.))
                        .when(element.id == selected.id, |span| span.bg(self.color("list.hoverBackground")))
                        .child(StyledText::new(text).with_highlights(highlights))
                        .on_click(cx.listener(move |workbench, _, _, cx| {
                            workbench.settings_editor.element = Some(id);
                            cx.notify();
                        }))
                        .into_any_element()
                });
                div().flex().children(spans.collect::<Vec<_>>()).into_any_element()
            })
            .collect();
        let (background, foreground) = match area {
            ColorArea::Console => (if self.theme.color("terminal.background").is_some() { "terminal.background" } else { "panel.background" }, "terminal.foreground"),
            _ => ("editor.background", "editor.foreground"),
        };
        self.sample_card(background, foreground, lines, window, cx)
    }
}
