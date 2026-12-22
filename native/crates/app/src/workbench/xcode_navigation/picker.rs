//! Xcode's compact pickers share QuickInput's text editing, IME, filtering, selection,
//! keyboard handling and scroll state. Only this particular input gets an anchor.

use gpui::{
    AnyElement, BoxShadow, ClickEvent, Context, FontWeight, Role, Window, div, point, prelude::*,
    px, rgb, rgba,
};
use serde_json::Value;

use super::super::hover::{HoverContent, HoverOptions};
use super::super::input_box_view::{InputId, InputLook};
use super::{Workbench, icons, toolbar};
use crate::commands::Outcome;
use crate::quick_input::{Entry, Item, Kind, QuickInput, Row, XcodePicker};
use crate::theme::color_mix;

pub(in crate::workbench) const ROW_HEIGHT: f32 = 26.;
const GROUP_HEIGHT: f32 = 25.;
const RULE_HEIGHT: f32 = 9.;

impl XcodePicker {
    pub(super) fn button(self) -> Option<&'static str> {
        match self {
            Self::Scheme => Some("xcode-scheme"),
            Self::Destination => Some("xcode-destination"),
            Self::Target => None,
        }
    }
}

fn label(value: &Value, limit: usize) -> Option<String> {
    Some(
        value
            .as_str()?
            .chars()
            .filter(|c| !c.is_control())
            .take(limit)
            .collect(),
    )
}

fn input(options: &Value) -> Option<QuickInput> {
    let kind = match options["kind"].as_str()? {
        "scheme" => XcodePicker::Scheme,
        "destination" => XcodePicker::Destination,
        "target" => XcodePicker::Target,
        _ => return None,
    };
    let rows = options["items"].as_array()?;
    let mut input = QuickInput::new(0, Kind::QuickPick);
    input.xcode_picker = Some(kind);
    input.title = label(&options["title"], 100);
    input.placeholder = Some(
        match kind {
            XcodePicker::Scheme => "Filter Schemes",
            XcodePicker::Target => "Filter Targets",
            XcodePicker::Destination => "Filter Destinations",
        }
        .into(),
    );
    input.sort_by_label = false;
    input.match_on_description = true;
    let mut active = None;
    let mut entries = Vec::new();
    let mut count = 0;
    for (index, source) in rows.iter().enumerate() {
        if source["separator"] == true {
            entries.push(Entry::Separator(label(&source["label"], 100)));
            continue;
        }
        let Some(text) = label(&source["label"], 512).filter(|name| !name.is_empty()) else {
            continue;
        };
        let handle = index as i64;
        let picked = active.is_none() && source["active"] == true;
        if picked {
            active = Some(handle);
        }
        let icon = label(&source["icon"], 32).unwrap_or_default();
        let icon = if source["simulator"] == true {
            format!("simulator:{icon}")
        } else {
            icon
        };
        entries.push(Entry::Item(Item {
            handle,
            id: label(&source["appIcon"], 24),
            label: text,
            description: label(&source["description"], 192),
            icon: Some(icon),
            picked,
            ..Item::default()
        }));
        count += 1;
    }
    if count == 0 {
        return None;
    }
    input.set_items(entries);
    if let Some(active) = active {
        input.set_active_items(&[active]);
    }
    Some(input)
}

fn heading_height(row: &Row) -> f32 {
    match row.separator.as_deref() {
        Some("") => RULE_HEIGHT,
        Some(_) => GROUP_HEIGHT,
        None => 0.,
    }
}

pub(in crate::workbench) fn row_height(row: &Row) -> f32 {
    ROW_HEIGHT + heading_height(row)
}

pub(in crate::workbench) fn max_height(window: &Window) -> f32 {
    (f32::from(window.viewport_size().height) - 163.).clamp(ROW_HEIGHT, 24. * ROW_HEIGHT)
}

impl Workbench {
    pub(super) fn register_xcode_picker(&mut self) {
        self.commands
            .register("_islecode.xcode.pick", |wb, args, window, cx| {
                if !wb.islands_design() {
                    // The extension falls back to the regular QuickPick on the classic surface.
                    return Outcome::error("Use the standard picker");
                }
                wb.xcode_navigation.pending = None;
                let Some(input) = args.first().and_then(input) else {
                    return Outcome::Ready(Ok(Value::from(-1)));
                };
                Outcome::Pending(wb.choose(input, window, cx))
            });
    }

    pub(in crate::workbench) fn xcode_picker(
        &mut self,
        input: &QuickInput,
        kind: XcodePicker,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let viewport = f32::from(window.viewport_size().width);
        let width = match kind {
            XcodePicker::Target => 382_f32,
            XcodePicker::Scheme => 310.,
            XcodePicker::Destination => 384.,
        }
        .min((viewport - 16.).max(1.));
        let anchor = kind
            .button()
            .filter(|_| self.xcode_title_enabled())
            .and_then(|id| self.visible_action_bar_item_bounds(toolbar::BAR, id, cx));
        let center = anchor.map_or(viewport / 2., |bounds| f32::from(bounds.center().x));
        let left = (center - width / 2.)
            .clamp(8., (viewport - width - 8.).max(8.))
            .round();
        let top = anchor.map_or(52., |bounds| f32::from(bounds.bottom()) + 8.);
        let fg = self.foreground_or("quickInput.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let surface = self.color("quickInput.background");
        let contrast = self.theme.color("contrastBorder");
        let focus = self.quick_inputs.focus.is_focused(window) && !input.list_focused;
        let search = div()
            .mx(px(8.))
            .mb(px(5.))
            .flex_none()
            .flex()
            .items_center()
            .h(px(30.))
            .gap(px(6.))
            .px(px(9.))
            .rounded(px(self.ui_radius(12.)))
            .border_1()
            .border_color(contrast.unwrap_or(color_mix(fg, 0.15, surface)))
            .bg(color_mix(fg, 0.06, surface))
            .child(icons::symbol("search", 14., muted))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .child(self.input_text(
                        InputId::QuickInput,
                        InputLook {
                            password: false,
                            placeholder: input.placeholder.clone(),
                            focused: focus,
                        },
                        cx,
                    )),
            )
            .when(!input.input_box.value.is_empty(), |search| {
                let clear = self
                    .icon("close", 18., 13., muted)
                    .id("xcode-picker-clear")
                    .role(Role::Button)
                    .aria_label("Clear Filter")
                    .rounded_full()
                    .cursor_pointer()
                    .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                    .on_click(cx.listener(|wb, _: &ClickEvent, window, cx| {
                        wb.with_current_quick_input(window, cx, |input| {
                            input.set_value(String::new())
                        });
                    }));
                search.child(clear)
            });
        let body = if input.order.is_empty() {
            div()
                .h(px(42.))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(12.))
                .text_color(muted)
                .child("No Matches")
        } else {
            self.quick_input_list(input, true, window, cx)
        };
        let mut panel = div()
            .id("quick-input-widget")
            .debug_selector(|| "xcode-picker".into())
            .role(Role::Dialog)
            .aria_label(input.title.clone().unwrap_or_default())
            .absolute()
            .occlude()
            .top(px(top))
            .left(px(left))
            .w(px(width))
            .rounded(px(self.ui_radius(15.)))
            .flex()
            .flex_col()
            .pt(px(8.))
            .pb(px(7.))
            .text_size(px(13.))
            .text_color(fg)
            .border_1()
            .border_color(contrast.unwrap_or(color_mix(fg, 0.17, surface)))
            .child(self.frosted_glass("quickInput.background", self.ui_radius(15.)))
            .shadow(vec![BoxShadow {
                color: rgba(0x00000045).into(),
                offset: point(px(0.), px(7.)),
                blur_radius: px(18.),
                spread_radius: px(0.),
                inset: false,
            }])
            .on_mouse_down_out(
                cx.listener(|wb, press, window, cx| wb.popover_pressed_out(press, window, cx)),
            );
        if kind == XcodePicker::Target {
            let title = input
                .title
                .clone()
                .unwrap_or_else(|| "Target Settings".into());
            panel = panel.child(
                div()
                    .pl(px(14.))
                    .pb(px(8.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            );
        }
        panel.child(search).child(body).into_any_element()
    }

    pub(in crate::workbench) fn xcode_picker_row(
        &self,
        input: &QuickInput,
        index: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let row = &input.rows[index];
        let item = &row.item;
        let focused = input.focused == Some(index);
        let contrast = self.theme.kind.is_high_contrast();
        let fg = self.foreground_or("quickInput.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let accent = if contrast {
            self.color("quickInputList.focusBackground")
        } else if self.theme.kind.is_light() {
            rgb(0x126add)
        } else {
            rgb(0x176be0)
        };
        let text = if !focused {
            fg
        } else if contrast {
            self.foreground_or("quickInputList.focusForeground")
        } else {
            rgb(0xffffff)
        };
        let hint = if focused {
            color_mix(text, 0.82, accent)
        } else {
            muted
        };
        let icon = item.icon.as_deref().unwrap_or_default();
        let simulator = icon.starts_with("simulator:");
        let image = self.xcode_symbol(
            icon.strip_prefix("simulator:").unwrap_or(icon),
            item.id.as_deref(),
            simulator,
            16.,
            if focused { text } else { muted },
        );
        let description = item.description.as_deref().unwrap_or_default();
        let label = if description.is_empty() {
            item.label.clone()
        } else {
            format!("{} · {description}", item.label)
        };
        let id = input.id;
        let handle = item.handle;
        let check = div().flex_none().size(px(14.)).when(item.picked, |check| {
            check.child(self.icon("check", 14., 14., text))
        });
        let mut entry = div()
            .id(("xcode-choice", index))
            .debug_selector(move || format!("xcode-choice-{handle}"))
            .role(Role::ListBoxOption)
            .aria_selected(item.picked)
            .aria_label(label.clone())
            .w_full()
            .relative()
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(self.ui_radius(7.)))
            .cursor_pointer()
            .h(px(ROW_HEIGHT))
            .px(px(7.))
            .text_color(text)
            .text_size(px(13.))
            .when(focused, |row| {
                row.bg(accent)
                    .when_some(self.theme.color("contrastActiveBorder"), |row, border| {
                        row.border_1().border_color(border)
                    })
            })
            .when(!focused, |row| {
                row.hover(|row| row.bg(self.color("list.hoverBackground")))
            })
            .child(check)
            .child(image)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(if item.picked {
                        FontWeight::SEMIBOLD
                    } else {
                        FontWeight::MEDIUM
                    })
                    .child(item.label.clone()),
            )
            .on_click(cx.listener(move |wb, _: &ClickEvent, window, cx| {
                wb.with_current_quick_input(window, cx, |input| {
                    if input.id == id
                        && input
                            .rows
                            .get(index)
                            .is_some_and(|row| row.item.handle == handle && !row.hidden)
                    {
                        input.click_row(index);
                    }
                });
            }));
        if !description.is_empty() {
            entry = entry.child(
                div()
                    .max_w(px(138.))
                    .truncate()
                    .text_color(hint)
                    .text_size(px(12.))
                    .child(description.to_owned()),
            );
        }
        if label.len() > 31 {
            entry = entry.child(self.hover_target(
                ("xcode-tooltip", index),
                HoverContent::Text(label),
                HoverOptions::quick_input_item(),
            ));
        }
        let Some(title) = &row.separator else {
            return entry.into_any_element();
        };
        let mut group = div().w_full().flex().flex_col().h(px(row_height(row)));
        if title.is_empty() {
            let rule = div().h(px(1.)).mx(px(9.)).bg(color_mix(
                fg,
                0.13,
                self.color("quickInput.background"),
            ));
            group = group.child(
                div()
                    .flex()
                    .flex_col()
                    .justify_center()
                    .flex_none()
                    .h(px(RULE_HEIGHT))
                    .child(rule),
            );
        } else {
            let heading = div()
                .h(px(GROUP_HEIGHT))
                .flex_none()
                .flex()
                .items_center()
                .pl(px(9.))
                .font_weight(FontWeight::MEDIUM)
                .text_size(px(11.))
                .text_color(muted)
                .child(title.clone());
            group = group.child(heading);
        }
        group.child(entry).into_any_element()
    }
}
