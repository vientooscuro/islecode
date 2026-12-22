//! The popups of the Islands settings: the installed fonts under a font setting, and the color picker under a swatch.
//! One input serves both: it filters the fonts or takes a hex color.

use std::ops::Range;
use std::rc::Rc;

use gpui::{AnyElement, Context, Div, FontWeight, Keystroke, ScrollStrategy, SharedString, UniformListScrollHandle, Window, anchored, deferred, div, font, point, prelude::*, px, uniform_list};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::color_picker::{HoverColorPicker, PICKER_WIDTH, PickerColor};
use super::super::input_box_view::{InputId, InputLook};
use super::super::islands::CELL_RADIUS;
use super::transparent;
use crate::input_box::InputBox;
use crate::settings_editor::color_scheme::parse_hex_input;

pub(super) const FIELD_WIDTH: f32 = 280.;
const FONT_POPUP_WIDTH: f32 = 380.;
const FONT_ROW_HEIGHT: f32 = 26.;
const FONT_ROWS: usize = 11;
const FONT_SAMPLE: &str = "fn 0O 1Il =>";

/// An installed family, and whether its letters are all as wide.
pub(super) struct FontFamily {
    pub name: SharedString,
    pub monospaced: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum FontItem {
    Default,
    Family(usize),
    /// What the user typed, for a list of families or a font of another machine.
    Typed(String),
}

/// What a picked color changes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum ColorSlot {
    /// The foreground of an element of the code.
    Token(&'static str),
    /// A color id of the workbench.
    Key(&'static str),
    /// A color of `rscode.semanticHighlighting.colors`.
    Spectrum(usize),
}

pub(super) enum Popup {
    Font { index: usize, items: Vec<FontItem>, highlighted: usize, monospaced_only: bool, scroll: UniformListScrollHandle },
    Color { slot: ColorSlot, picker: HoverColorPicker },
    /// The choices, the details or the question of a control of the Xcode pages.
    #[cfg(target_os = "macos")]
    Xcode(super::xcode::XcodePopup),
}

/// The families of a CSS font list, unquoted.
fn families(list: &str) -> impl Iterator<Item = &str> {
    list.split(',').map(|name| name.trim().trim_matches(['"', '\'']).trim()).filter(|name| !name.is_empty())
}

pub(super) fn primary_font(list: &str) -> &str {
    families(list).next().unwrap_or_default()
}

/// `family` in front of the fallbacks of `list`, whose first family it replaces.
pub(super) fn with_primary_font(list: &str, family: &str) -> String {
    let quoted = |name: &str| if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { name.to_string() } else { format!("'{name}'") };
    let mut names = vec![family];
    names.extend(families(list).skip(1).filter(|name| !name.eq_ignore_ascii_case(family)));
    if names.len() == 1 {
        names.push("monospace");
    }
    names.into_iter().map(quoted).collect::<Vec<_>>().join(", ")
}

/// Matching families, the ones that start with the query first.
fn font_items(fonts: &[FontFamily], query: &str, monospaced_only: bool) -> Vec<FontItem> {
    let typed = query.trim();
    let query = typed.to_lowercase();
    let mut found: Vec<(bool, usize)> = fonts
        .iter()
        .enumerate()
        .filter(|(_, font)| font.monospaced || !monospaced_only)
        .filter_map(|(index, font)| font.name.to_lowercase().find(&query).map(|position| (position > 0, index)))
        .collect();
    found.sort_unstable();
    let mut items: Vec<FontItem> = Vec::new();
    if query.is_empty() {
        items.push(FontItem::Default);
    }
    items.extend(found.into_iter().map(|(_, index)| FontItem::Family(index)));
    if !typed.is_empty() && !fonts.iter().any(|font| font.name.eq_ignore_ascii_case(typed)) {
        items.push(FontItem::Typed(typed.to_string()));
    }
    items
}

impl Workbench {
    /// The installed fonts, read once in the background: a face has to load to tell whether it is monospaced.
    fn load_settings_fonts(&mut self, cx: &mut Context<Self>) {
        if self.settings_editor.fonts.is_some() || self.settings_editor.loading_fonts.is_some() {
            return;
        }
        let text_system = cx.text_system().clone();
        let fonts = cx.background_executor().spawn(async move {
            let monospaced = |name: &str| {
                // Pictures, all as wide.
                if name.ends_with("dings") || name.contains("Emoji") {
                    return false;
                }
                let id = text_system.resolve_font(&font(name.to_string()));
                let installed = text_system.get_font_for_id(id).is_some_and(|font| font.family.eq_ignore_ascii_case(name));
                let width = |char| text_system.advance(id, px(100.), char).map(|size| f32::from(size.width));
                installed && matches!((width('i'), width('M')), (Ok(narrow), Ok(wide)) if narrow > 0. && (narrow - wide).abs() < 0.5)
            };
            // A leading dot is a private system face.
            text_system.all_font_names().into_iter().filter(|name| !name.starts_with('.')).map(|name| FontFamily { monospaced: monospaced(&name), name: name.into() }).collect::<Vec<_>>()
        });
        self.settings_editor.loading_fonts = Some(cx.spawn(async move |workbench, cx| {
            let fonts = fonts.await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.settings_editor.fonts = Some(Rc::new(fonts));
                workbench.settings_editor.loading_fonts = None;
                workbench.filter_settings_fonts(true);
                cx.notify();
            });
        }));
    }

    pub(super) fn open_font_popup(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_write_now(cx);
        self.load_settings_fonts(cx);
        let key = &self.settings_editor.model.settings[index].key;
        // The text of a commit message or a rendered note is prose.
        let monospaced_only = !matches!(key.as_str(), "scm.inputFontFamily" | "notebook.markup.fontFamily");
        let popup = Popup::Font { index, items: Vec::new(), highlighted: 0, monospaced_only, scroll: UniformListScrollHandle::new() };
        self.show_settings_popup(popup, String::new(), window, cx);
        self.filter_settings_fonts(true);
    }

    pub(super) fn show_settings_popup(&mut self, popup: Popup, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let editor = &mut self.settings_editor;
        editor.popup = Some(popup);
        editor.popup_input = InputBox::new(text);
        editor.popup_input.select_all();
        editor.popup_view.reset();
        window.focus(&editor.popup_focus.clone(), cx);
        self.blink_caret(InputId::SettingsPopup, window, cx);
        cx.notify();
    }

    pub(super) fn close_settings_popup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_editor.popup.take().is_some() {
            window.focus(&self.settings_editor.tree_focus.clone(), cx);
            cx.notify();
        }
    }

    /// The items for the typed text; `reveal` highlights the font in use.
    fn filter_settings_fonts(&mut self, reveal: bool) {
        let editor = &mut self.settings_editor;
        let Some(fonts) = editor.fonts.clone() else { return };
        let query = editor.popup_input.value.clone();
        let Some(Popup::Font { index, items, highlighted, monospaced_only, scroll }) = &mut editor.popup else { return };
        *items = font_items(&fonts, &query, *monospaced_only);
        let inspection = &editor.inspections[*index];
        let current = primary_font(inspection.value.as_str().unwrap_or_default());
        *highlighted = 0;
        if reveal && inspection.value != inspection.default_value {
            *highlighted = items.iter().position(|item| matches!(item, FontItem::Family(font) if fonts[*font].name.eq_ignore_ascii_case(current))).unwrap_or(0);
        }
        scroll.scroll_to_item(*highlighted, ScrollStrategy::Center);
    }

    pub(in crate::workbench) fn edit_settings_popup(&mut self, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let before = self.settings_editor.popup_input.value.clone();
        edit(&mut self.settings_editor.popup_input);
        cx.notify();
        if self.settings_editor.popup_input.value == before {
            return;
        }
        match &mut self.settings_editor.popup {
            Some(Popup::Font { .. }) => self.filter_settings_fonts(false),
            Some(Popup::Color { slot, picker }) => {
                let slot = *slot;
                let Some(hex) = parse_hex_input(&self.settings_editor.popup_input.value) else { return };
                let Ok(color) = gpui::Rgba::try_from(hex.as_str()) else { return };
                picker.color = picker_color(color);
                self.write_settings_color(slot, &hex, cx);
            }
            #[cfg(target_os = "macos")]
            Some(Popup::Xcode(popup)) => popup.error = None,
            None => {}
        }
    }

    /// The keys of the popup's input, before the window's keybindings: Escape would close the dialog.
    pub(in crate::workbench) fn settings_popup_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if keystroke.modifiers.modified() || !self.settings_editor.popup_focus.is_focused(window) || self.settings_editor.popup_view.marked.is_some() {
            return false;
        }
        let Some(popup) = &mut self.settings_editor.popup else { return false };
        match (popup, keystroke.key.as_str()) {
            (_, "escape") | (Popup::Color { .. }, "enter") => self.close_settings_popup(window, cx),
            (Popup::Font { highlighted, .. }, "enter") => {
                let item = *highlighted;
                self.pick_settings_font(item, window, cx);
            }
            (Popup::Font { items, highlighted, scroll, .. }, key @ ("up" | "down" | "pageup" | "pagedown")) => {
                let last = items.len().saturating_sub(1);
                *highlighted = match key {
                    "up" => highlighted.saturating_sub(1),
                    "pageup" => highlighted.saturating_sub(FONT_ROWS - 1),
                    "down" => (*highlighted + 1).min(last),
                    _ => (*highlighted + FONT_ROWS - 1).min(last),
                };
                scroll.scroll_to_item(*highlighted, ScrollStrategy::Nearest);
                cx.notify();
            }
            #[cfg(target_os = "macos")]
            (Popup::Xcode(_), "enter") => self.accept_xcode_popup(window, cx),
            #[cfg(target_os = "macos")]
            (Popup::Xcode(popup), key @ ("up" | "down")) => {
                popup.step(key == "up");
                cx.notify();
            }
            _ => return false,
        }
        true
    }

    fn pick_settings_font(&mut self, item: usize, window: &mut Window, cx: &mut Context<Self>) {
        let editor = &self.settings_editor;
        let Some(Popup::Font { index, items, .. }) = &editor.popup else { return };
        let index = *index;
        let value = editor.inspections[index].value.as_str().unwrap_or_default();
        let value = match items.get(item) {
            Some(FontItem::Default) => None,
            Some(FontItem::Family(font)) => editor.fonts.as_ref().map(|fonts| with_primary_font(value, &fonts[*font].name)),
            Some(FontItem::Typed(text)) if text.contains(',') => Some(text.clone()),
            Some(FontItem::Typed(text)) => Some(with_primary_font(value, text)),
            None => return,
        };
        let reset = value.is_none();
        self.write_setting(index, value.map(Value::from), reset, cx);
        self.close_settings_popup(window, cx);
    }

    /// The name of the first font, drawn in it; an empty value has the font of the editor.
    pub(super) fn font_control(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        let key = &editor.model.settings[index].key;
        let inspection = &editor.inspections[index];
        let name = primary_font(inspection.value.as_str().unwrap_or_default());
        let open = matches!(&editor.popup, Some(Popup::Font { index: shown, .. }) if *shown == index);
        let label: SharedString = if name.is_empty() { inherited_font(key).into() } else { name.to_string().into() };
        let field = self
            .select_field(FIELD_WIDTH, open)
            .id(("setting-font", index))
            .debug_selector(|| format!("setting-font-{key}"))
            .child(div().min_w_0().truncate().when(!name.is_empty(), |text| text.font_family(label.clone())).child(label))
            .child(self.icon("chevron-down", 16., 14., self.foreground_or("icon.foreground")).flex_none())
            .map(|field| match inspection.has_policy_value {
                true => field.opacity(0.7),
                false => field.cursor_pointer().on_click(cx.listener(move |workbench, _, window, cx| workbench.open_font_popup(index, window, cx))),
            });
        div().relative().min_w_0().child(field).when(open, |control| control.child(below(28., self.font_popup(cx)))).into_any_element()
    }

    /// The box of a select, a font or a scheme.
    pub(super) fn select_field(&self, width: f32, open: bool) -> Div {
        let border = if open { self.color("focusBorder") } else { self.theme.color("settings.dropdownBorder").unwrap_or(transparent()) };
        div()
            .w(px(width))
            .max_w_full()
            .h(px(26.))
            .pl(px(9.))
            .pr(px(5.))
            .flex()
            .items_center()
            .justify_between()
            .rounded(px(self.ui_radius(4.)))
            .border_1()
            .border_color(border)
            .bg(self.color("settings.dropdownBackground"))
            .text_color(self.color("settings.dropdownForeground"))
    }

    pub(super) fn popup_card(&self, width: f32, cx: &mut Context<Self>) -> Div {
        div()
            .w(px(width))
            .flex()
            .flex_col()
            // The input draws after the page, whose text style it does not inherit.
            .text_size(px(13.))
            .line_height(px(13. * 1.4))
            .rounded(px(CELL_RADIUS))
            .border_1()
            .border_color(self.settings_divider())
            .bg(self.color("menu.background"))
            .text_color(self.foreground_or("menu.foreground"))
            .shadow_lg()
            .occlude()
            // The row below would take the focus, and with it the popup.
            .on_mouse_down(gpui::MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_mouse_down_out(cx.listener(|workbench, _, window, cx| workbench.close_settings_popup(window, cx)))
    }

    pub(super) fn popup_field(&self, placeholder: &str, icon: Option<&str>, cx: &mut Context<Self>) -> Div {
        div()
            .h(px(28.))
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(self.ui_radius(4.)))
            .bg(self.color("input.background"))
            .border_1()
            .border_color(self.color("focusBorder"))
            .when_some(icon, |field, icon| field.child(self.icon(icon, 16., 14., self.foreground_or("icon.foreground")).flex_none()))
            .child(div().flex_1().min_w_0().h(px(20.)).flex().overflow_hidden().child(self.input_text(InputId::SettingsPopup, InputLook { password: false, placeholder: Some(placeholder.into()), focused: true }, cx)))
    }

    fn font_popup(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(Popup::Font { items, monospaced_only, scroll, .. }) = &self.settings_editor.popup else { return div().into_any_element() };
        let only = *monospaced_only;
        let rows = items.len().min(FONT_ROWS);
        let list = uniform_list("settings-fonts", items.len(), cx.processor(|workbench: &mut Workbench, range: Range<usize>, _, cx| range.map(|item| workbench.font_row(item, cx)).collect::<Vec<_>>()))
            .track_scroll(scroll)
            .h(px(rows as f32 * FONT_ROW_HEIGHT));
        let empty = match self.settings_editor.fonts {
            Some(_) => "No matching fonts",
            None => "Loading fonts...",
        };
        self.popup_card(FONT_POPUP_WIDTH, cx)
            .debug_selector(|| "settings-font-popup".into())
            .child(div().p(px(6.)).child(self.popup_field("Search fonts", Some("search"), cx)))
            .child(match rows {
                0 => div().px(px(14.)).py(px(8.)).text_color(self.color("descriptionForeground")).child(empty).into_any_element(),
                _ => list.into_any_element(),
            })
            .child(div().px(px(12.)).py(px(8.)).border_t_1().border_color(self.settings_divider()).child(self.settings_checkbox("settings-monospaced-only", "Show only monospaced fonts", only, cx, move |workbench, _, cx| {
                if let Some(Popup::Font { monospaced_only, .. }) = &mut workbench.settings_editor.popup {
                    *monospaced_only = !only;
                }
                workbench.filter_settings_fonts(true);
                cx.notify();
            })))
            .into_any_element()
    }

    fn font_row(&self, item: usize, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        let Some(Popup::Font { index, items, highlighted, .. }) = &editor.popup else { return div().into_any_element() };
        let Some(entry) = items.get(item) else { return div().into_any_element() };
        let inspection = &editor.inspections[*index];
        let current = primary_font(inspection.value.as_str().unwrap_or_default());
        let dimmed = self.color("descriptionForeground");
        let (label, family, chosen): (SharedString, Option<SharedString>, bool) = match entry {
            FontItem::Default => {
                let default = primary_font(inspection.default_value.as_str().unwrap_or_default());
                let label = if default.is_empty() { inherited_font(&editor.model.settings[*index].key).to_string() } else { format!("Default ({default})") };
                (label.into(), None, inspection.value == inspection.default_value)
            }
            FontItem::Family(font) => {
                let name = editor.fonts.as_ref().map(|fonts| fonts[*font].name.clone()).unwrap_or_default();
                let chosen = inspection.value != inspection.default_value && name.eq_ignore_ascii_case(current);
                (name.clone(), Some(name), chosen)
            }
            FontItem::Typed(text) => (format!("Use \"{text}\"").into(), None, false),
        };
        let active = *highlighted == item;
        let row = div()
            .id(("settings-font", item))
            .debug_selector(|| format!("settings-font-{label}"))
            .h(px(FONT_ROW_HEIGHT))
            .mx(px(6.))
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .when(active, |row| row.bg(self.color("list.activeSelectionBackground")).text_color(self.foreground_or("list.activeSelectionForeground")))
            .when(!active, |row| row.hover(|row| row.bg(self.color("list.hoverBackground"))))
            .child(div().w(px(14.)).flex_none().when(chosen, |mark| mark.child(self.icon("check", 14., 14., self.foreground_or("icon.foreground")))))
            .child(div().flex_1().min_w_0().truncate().when(chosen, |name| name.font_weight(FontWeight::SEMIBOLD)).child(label))
            .children(family.map(|family| div().flex_none().max_w(px(130.)).overflow_hidden().whitespace_nowrap().when(!active, |sample| sample.text_color(dimmed)).font_family(family).child(FONT_SAMPLE)))
            .on_click(cx.listener(move |workbench, _, window, cx| workbench.pick_settings_font(item, window, cx)));
        // The list measures its rows without their margins.
        div().w_full().child(row).into_any_element()
    }

    pub(super) fn open_color_popup(&mut self, slot: ColorSlot, color: gpui::Rgba, window: &mut Window, cx: &mut Context<Self>) {
        let picker = HoverColorPicker::for_settings(picker_color(color));
        let text = hex_text(color);
        self.show_settings_popup(Popup::Color { slot, picker }, text, window, cx);
    }

    /// The picker's color while it is dragged.
    pub(super) fn drafted_color(&self, slot: ColorSlot) -> Option<gpui::Rgba> {
        match &self.settings_editor.popup {
            Some(Popup::Color { slot: shown, picker }) if *shown == slot => Some(picker.color.fill()),
            _ => None,
        }
    }

    pub(super) fn color_popup(&self, cx: &mut Context<Self>) -> AnyElement {
        self.popup_card(PICKER_WIDTH + 2., cx)
            .debug_selector(|| "settings-color-popup".into())
            .child(self.color_picker_row(cx))
            .child(div().px(px(8.)).pb(px(8.)).child(self.popup_field("#RRGGBB", None, cx)))
            .into_any_element()
    }

    /// The picker let a color go: the input follows it and the color is written.
    pub(in crate::workbench) fn settings_color_picked(&mut self, cx: &mut Context<Self>) {
        let Some(Popup::Color { slot, picker }) = &self.settings_editor.popup else { return };
        let (slot, hex) = (*slot, hex_text(picker.color.fill()));
        self.settings_editor.popup_input = InputBox::new(hex.clone());
        self.write_settings_color(slot, &hex, cx);
    }

    /// A box whose whole line toggles it.
    pub(super) fn settings_checkbox(&self, id: &'static str, label: &str, checked: bool, cx: &mut Context<Self>, toggle: impl Fn(&mut Workbench, &mut Window, &mut Context<Self>) + 'static) -> AnyElement {
        div()
            .id(id)
            .debug_selector(move || id.into())
            .role(gpui::Role::CheckBox)
            .flex()
            .items_center()
            .cursor_pointer()
            .child(self.checkbox_box(checked))
            .child(label.to_string())
            .on_click(cx.listener(move |workbench, _, window, cx| toggle(workbench, window, cx)))
            .into_any_element()
    }

    /// The value of a number with its steps, narrow as the numbers are.
    pub(super) fn number_steps(&self, index: usize, cx: &mut Context<Self>) -> Div {
        let color = self.foreground_or("icon.foreground");
        let step = |id: &'static str, icon: &str, direction: f64, cx: &mut Context<Self>| {
            self.icon(icon, 20., 12., color)
                .id((id, index))
                .debug_selector(|| format!("{id}-{}", self.settings_editor.model.settings[index].key))
                .h(px(11.))
                .rounded(px(3.))
                .cursor_pointer()
                .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                .on_mouse_down(gpui::MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |workbench, _, _, cx| workbench.step_setting(index, direction, cx)))
        };
        div().flex_none().flex().flex_col().child(step("setting-increase", "chevron-up", 1., cx)).child(step("setting-decrease", "chevron-down", -1., cx))
    }

    pub(super) fn step_setting(&mut self, index: usize, direction: f64, cx: &mut Context<Self>) {
        self.settings_write_now(cx);
        let editor = &mut self.settings_editor;
        editor.value = None;
        let schema = &editor.model.settings[index].schema;
        let next = json!(stepped(editor.inspections[index].value.as_f64().unwrap_or(0.), direction));
        let within = |bound: &str, order: std::cmp::Ordering| schema[bound].as_f64().is_none_or(|bound| next.as_f64().and_then(|next| next.partial_cmp(&bound)) != Some(order));
        if within("minimum", std::cmp::Ordering::Less) && within("maximum", std::cmp::Ordering::Greater) {
            self.write_setting(index, Some(next), false, cx);
        }
    }
}

/// A whole number steps by one, a fraction such as a line height by a tenth.
fn stepped(value: f64, direction: f64) -> Value {
    let step = if value.fract() == 0. { 1. } else { 0.1 };
    let next = ((value + direction * step) * 100.).round() / 100.;
    if next.fract() == 0. { json!(next as i64) } else { json!(next) }
}

pub(super) fn below(offset: f32, popup: AnyElement) -> impl IntoElement {
    deferred(anchored().position_mode(gpui::AnchoredPositionMode::Local).offset(point(px(0.), px(offset))).snap_to_window_with_margin(px(8.)).child(popup)).with_priority(2)
}

fn inherited_font(key: &str) -> &'static str {
    if key == "notebook.markup.fontFamily" { "Interface Font" } else { "Same as Editor" }
}

fn picker_color(color: gpui::Rgba) -> PickerColor {
    let byte = |value: f32| (value * 255.).round().clamp(0., 255.) as u8;
    PickerColor::from_rgba([byte(color.r), byte(color.g), byte(color.b)], color.a as f64)
}

/// `#RRGGBB`, with the alpha when the color has one.
pub(in crate::workbench) fn hex_text(color: gpui::Rgba) -> String {
    let byte = |value: f32| (value * 255.).round().clamp(0., 255.) as u8;
    let hex = format!("#{:02X}{:02X}{:02X}", byte(color.r), byte(color.g), byte(color.b));
    if byte(color.a) < u8::MAX { format!("{hex}{:02X}", byte(color.a)) } else { hex }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picked_font_keeps_the_fallbacks() {
        assert_eq!(primary_font("'JetBrains Mono', Menlo, monospace"), "JetBrains Mono");
        assert_eq!(primary_font(""), "");
        assert_eq!(with_primary_font("'JetBrains Mono', Menlo, monospace", "Fira Code"), "'Fira Code', Menlo, monospace");
        assert_eq!(with_primary_font("'JetBrains Mono', Menlo, monospace", "menlo"), "menlo, monospace", "a fallback moves to the front");
        assert_eq!(with_primary_font("", "Fira Code"), "'Fira Code', monospace");
    }

    #[test]
    fn fonts_are_found_by_name_and_free_text_stays_possible() {
        let fonts: Vec<FontFamily> = [("Courier", true), ("Fira Code", true), ("Helvetica", false)].into_iter().map(|(name, monospaced)| FontFamily { name: name.into(), monospaced }).collect();
        assert_eq!(font_items(&fonts, "", true), [FontItem::Default, FontItem::Family(0), FontItem::Family(1)]);
        assert_eq!(font_items(&fonts, "", false).len(), 4);
        assert_eq!(font_items(&fonts, "co", true), [FontItem::Family(0), FontItem::Family(1), FontItem::Typed("co".into())], "a name that starts with the text comes first");
        assert_eq!(font_items(&fonts, "fira code", true), [FontItem::Family(1)]);
    }

    #[test]
    fn numbers_step_by_one_and_fractions_by_a_tenth() {
        assert_eq!(stepped(13., 1.), json!(14));
        assert_eq!(stepped(1.5, -1.), json!(1.4));
        assert_eq!(stepped(1.9, 1.), json!(2));
    }
}
