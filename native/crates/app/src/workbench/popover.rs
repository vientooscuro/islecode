//! The Islands design's popovers: quick inputs that hang from the button that opened them, and Open Quickly in the
//! middle of the window. Text editing, filtering, selection, keys and scrolling are QuickInput's; this file draws.

use std::ops::Range;

use gpui::{AnyElement, Bounds, BoxShadow, ClickEvent, Context, Div, FontWeight, HighlightStyle, Keystroke, MouseButton, MouseDownEvent, Pixels, Rgba, Role, Stateful, StyledText, Window, div, point, prelude::*, px, rgb, rgba};
use serde_json::Value;

use super::Workbench;
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook};
use super::quick_input_view::icon_at;
use crate::commands::Outcome;
use crate::filters::Matches;
use crate::quick_input::{Event, Kind, Look, Popover, QuickInput, Row, Severity};
use crate::theme::color_mix;

pub(super) const RADIUS: f32 = 14.;
pub(super) const FIELD_RADIUS: f32 = 9.;
pub(super) const ROW_RADIUS: f32 = 8.;
const HEADING_HEIGHT: f32 = 28.;
const RULE_HEIGHT: f32 = 9.;
/// The space between a button and its popover, and the least one to the window's edges.
const GAP: f32 = 6.;
/// What a popover has besides its list: the border, the padding, the field and the progress bar.
const FRAME_HEIGHT: f32 = 57.;
const EMPTY_HEIGHT: f32 = 44.;
/// The line that names the open folder of branches.
const FOLDER_HEIGHT: f32 = 28.;
/// The reasoning effort under the models, with the space over it.
pub(super) const EFFORT_HEIGHT: f32 = 62.;
const EFFORT_GAP: f32 = 6.;
const EDGE: f32 = 8.;
/// Where a popover goes when its button is gone.
const TOP: f32 = 48.;

fn width(look: Look) -> f32 {
    match look {
        Look::Branches => 480.,
        Look::Projects => 440.,
        Look::Choices => 320.,
        Look::Menu => 380.,
        Look::Models => 372.,
        Look::Quickly => 660.,
    }
}

/// The height of a row with everything its look shows.
pub(super) fn usual_row_height(look: Look) -> f32 {
    match look {
        Look::Branches => 46.,
        Look::Projects => 44.,
        Look::Choices => 30.,
        Look::Menu | Look::Models => 44.,
        Look::Quickly => 52.,
    }
}

/// An action or a value without a second line.
fn single_line(look: Look, row: &Row) -> bool {
    match look {
        Look::Branches | Look::Quickly | Look::Menu | Look::Models => row.item.detail.as_deref().is_none_or(str::is_empty),
        Look::Projects => row.item.description.as_deref().is_none_or(str::is_empty),
        Look::Choices => true,
    }
}

/// What stands under the list.
fn foot_height(look: Look) -> f32 {
    if look == Look::Models { EFFORT_HEIGHT + EFFORT_GAP } else { 0. }
}

fn item_height(look: Look, row: &Row) -> f32 {
    match look {
        Look::Models if single_line(look, row) => 28.,
        Look::Menu if single_line(look, row) => 32.,
        look if look != Look::Choices && single_line(look, row) => 34.,
        look => usual_row_height(look),
    }
}

/// The label over a section's first row: empty for a rule alone.
fn heading(row: &Row) -> Option<&str> {
    row.header.as_ref().map(|header| header.label.as_str()).or(row.separator.as_deref())
}

pub(super) fn row_height(look: Look, row: &Row) -> f32 {
    item_height(look, row) + heading(row).map_or(0., |label| if label.is_empty() { RULE_HEIGHT } else { HEADING_HEIGHT })
}

pub(super) fn max_height(look: Look, window: &Window) -> f32 {
    let height = f32::from(window.viewport_size().height);
    match look {
        Look::Quickly => (height * 0.58).clamp(usual_row_height(look), 11. * usual_row_height(look)),
        Look::Menu | Look::Models => (height - 180.).clamp(usual_row_height(look), 560.),
        _ => (height - 180.).clamp(usual_row_height(look), 460.),
    }
}

/// Popovers hang below their button, above it in the window's lower half.
fn opens_above(button: Bounds<Pixels>, window: &Window) -> bool {
    button.center().y > window.viewport_size().height / 2.
}

/// `$(git-branch) main` as its icon and its name, the match ranges moved to the name.
fn split_icon(label: &str, highlights: &[Range<usize>]) -> (Option<String>, String, Matches) {
    let chars: Vec<char> = label.chars().collect();
    let Some((icon, length)) = icon_at(&chars) else { return (None, label.to_owned(), highlights.to_vec()) };
    let start = length + chars[length..].iter().take_while(|c| **c == ' ').count();
    let highlights = highlights.iter().filter(|range| range.end > start).map(|range| range.start.saturating_sub(start)..range.end - start).collect();
    (Some(icon), chars[start..].iter().collect(), highlights)
}

/// Xcode's letters and color for a kind of symbol, by its codicon.
fn symbol_letters(icon: &str) -> (&'static str, u32) {
    match icon.trim_start_matches("symbol-") {
        "class" => ("C", 0xb14bd8),
        "struct" | "structure" => ("S", 0xb14bd8),
        "enum" => ("E", 0xb14bd8),
        "interface" => ("Pr", 0xb14bd8),
        "type-parameter" => ("T", 0xb14bd8),
        "enum-member" => ("K", 0x2f9e8f),
        "constant" => ("K", 0x2f9e8f),
        "method" | "constructor" => ("M", 0x2f7fe0),
        "function" => ("f", 0x2f7fe0),
        "property" | "field" => ("P", 0x2f9e8f),
        "variable" => ("V", 0x2f9e8f),
        "module" | "namespace" | "package" => ("N", 0xc98a1b),
        "event" => ("Ev", 0xc98a1b),
        "operator" => ("Op", 0x2f7fe0),
        _ => ("#", 0x7a8699),
    }
}

/// What a row stands on: its colors while it is focused or not.
struct Tones {
    text: Rgba,
    muted: Rgba,
    highlight: Rgba,
}

/// One line of plain text, cut with an ellipsis, its matches in bold. Unlike `highlighted_label` it draws no icons.
fn line_of(text: &str, highlights: &[Range<usize>], color: Rgba) -> Div {
    let byte = |chars: usize| text.char_indices().nth(chars).map_or(text.len(), |(offset, _)| offset);
    let style = HighlightStyle { color: Some(color.into()), font_weight: Some(FontWeight::BOLD), ..Default::default() };
    let runs: Vec<_> = highlights.iter().map(|range| (byte(range.start)..byte(range.end), style)).filter(|(range, _)| !range.is_empty()).collect();
    div().min_w_0().truncate().child(StyledText::new(text.to_owned()).with_highlights(runs))
}

impl Workbench {
    pub(super) fn popover_border(&self) -> Rgba {
        self.theme.color("contrastBorder").unwrap_or_else(|| color_mix(self.foreground_or("quickInput.foreground"), 0.17, self.color("quickInput.background")))
    }

    /// It also darkens the glass it lies under, so a light theme gets a faint one.
    pub(super) fn popover_shadow(&self) -> Vec<BoxShadow> {
        let layer = |color: u32, y: f32, blur: f32| BoxShadow { color: rgba(color).into(), offset: point(px(0.), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset: false };
        match self.theme.kind.is_light() {
            true => vec![layer(0x0000001c, 8., 16.), layer(0x00000010, 1., 2.)],
            false => vec![layer(0x00000050, 10., 20.), layer(0x00000030, 1., 2.)],
        }
    }

    /// The most the list may take of the room on its side of the button.
    pub(super) fn popover_list_height(&self, popover: Popover, window: &Window, cx: &gpui::App) -> f32 {
        let most = max_height(popover.look, window);
        let Some(button) = popover.anchor.and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx)) else { return most };
        let room = match opens_above(button, window) {
            true => f32::from(button.top()),
            false => f32::from(window.viewport_size().height - button.bottom()),
        };
        (room - GAP - EDGE - FRAME_HEIGHT - foot_height(popover.look) - self.branch_folder_height()).min(most).max(usual_row_height(popover.look))
    }

    /// The button the shown quick input hangs from: its bar and its key there.
    pub(super) fn popover_button(&self) -> Option<(&'static str, &'static str)> {
        let input = self.quick_inputs.current()?;
        input.popover.and_then(|popover| popover.anchor).or_else(|| super::xcode_navigation::picker_button(input))
    }

    /// A press outside hides the popover, except on its own button: that button's click does it (`close_popover_of`),
    /// or the click would find the popover hidden and open it again.
    pub(super) fn popover_pressed_out(&mut self, press: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let button = self.popover_button().and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        if press.button != MouseButton::Left || !button.is_some_and(|button| button.contains(&press.position)) {
            self.quick_input_focus_lost(window, cx);
        }
    }

    /// Whether `bounds` lies beside the button of the open popover. A hover there would cover the popover's field.
    pub(super) fn beside_popover_button(&self, bounds: Bounds<Pixels>, cx: &gpui::App) -> bool {
        let button = self.popover_button().and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        button.is_some_and(|button| bounds.top() < button.bottom() && bounds.bottom() > button.top())
    }

    /// Hides the popover that hangs from this button. False when none does, and the button opens it.
    pub(super) fn close_popover_of(&mut self, bar: &str, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let open = self.popover_button().is_some_and(|button| button == (bar, key));
        if open {
            drop(self.execute_command("workbench.action.closeQuickOpen", Vec::new(), window, cx));
        }
        open
    }

    /// Runs a command whose quick inputs, until it finishes, hang from the button that ran it.
    pub(super) fn run_in_popover(&mut self, popover: Popover, id: &str, arguments: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        self.quick_inputs.hosted_runs += 1;
        let run = self.quick_inputs.hosted_runs;
        self.quick_inputs.hosted = Some((run, popover));
        let outcome = match self.execute_command(id, arguments, window, cx) {
            Outcome::Pending(pending) => {
                let (sender, receiver) = futures::channel::oneshot::channel();
                cx.spawn(async move |workbench, cx| {
                    let answer = pending.await;
                    let _ = workbench.update(cx, |workbench, _| {
                        workbench.quick_inputs.hosted.take_if(|(current, _)| *current == run);
                    });
                    if let Ok(answer) = answer {
                        let _ = sender.send(answer);
                    }
                })
                .detach();
                Outcome::Pending(receiver)
            }
            ready => {
                self.quick_inputs.hosted = None;
                ready
            }
        };
        super::quick_access::show_failure(id.to_owned(), outcome, window, cx);
    }

    /// The frame of a popover at `left` and `top`: the frosted surface, its rim and its shadow.
    pub(super) fn popover_frame(&self, left: f32, top: f32, width: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("quick-input-widget")
            .role(Role::Dialog)
            .absolute()
            .occlude()
            .top(px(top))
            .left(px(left))
            .w(px(width))
            .rounded(px(RADIUS))
            .flex()
            .flex_col()
            .pt(px(8.))
            .pb(px(7.))
            .text_size(px(13.))
            .text_color(self.foreground_or("quickInput.foreground"))
            .border_1()
            .border_color(self.popover_border())
            .child(self.frosted_glass("quickInput.background", RADIUS))
            .shadow(self.popover_shadow())
            .on_mouse_down_out(cx.listener(|workbench, press, window, cx| workbench.popover_pressed_out(press, window, cx)))
    }

    pub(super) fn popover(&mut self, input: &QuickInput, popover: Popover, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let viewport = window.viewport_size();
        let (window_width, window_height) = (f32::from(viewport.width), f32::from(viewport.height));
        let look = popover.look;
        let width = width(look).min((window_width - 2. * EDGE).max(1.));
        let anchor = popover.anchor.and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        let centered = ((window_width - width) / 2.).round();
        let (left, top) = match anchor {
            Some(button) => (f32::from(button.left()), f32::from(button.bottom()) + GAP),
            None if popover.anchor.is_some() => (EDGE, TOP),
            None => (centered, (window_height * 0.14).max(TOP)),
        };
        let left = left.clamp(EDGE, (window_width - width - EDGE).max(EDGE)).round();
        // A button in the window's lower half, such as one of the Git log, has its popover above it.
        let rows: f32 = input.order.iter().map(|row| row_height(look, &input.rows[*row])).sum();
        let list_height = if input.order.is_empty() { EMPTY_HEIGHT } else { rows.min(self.popover_list_height(popover, window, cx)) };
        let top = match anchor.filter(|button| opens_above(*button, window)) {
            Some(button) => (f32::from(button.top()) - GAP - FRAME_HEIGHT - foot_height(look) - self.branch_folder_height() - list_height).max(EDGE),
            None => top,
        };
        let muted = self.foreground_or("descriptionForeground");
        // Open Quickly starts as its field alone, as in Xcode.
        let bare = look == Look::Quickly && input.order.is_empty() && input.input_box.value.trim().is_empty();
        let list = (input.kind == Kind::QuickPick && !bare).then(|| match input.order.is_empty() {
            true => {
                let text = if input.busy { "Searching..." } else { "No Matches" };
                div().h(px(EMPTY_HEIGHT)).flex().items_center().justify_center().text_size(px(12.)).text_color(muted).child(text)
            }
            false => self.quick_input_list(input, true, window, cx),
        });
        self.popover_frame(left, top, width, cx)
            .debug_selector(|| "popover".into())
            .aria_label(input.title.clone().or_else(|| input.placeholder.clone()).unwrap_or_default())
            .children(self.popover_title(input, cx))
            .child(self.popover_field(input, look, window, cx))
            .children(input.message().map(|message| div().text_size(px(12.)).when(input.severity == Severity::Ignore, |line| line.text_color(muted)).child(self.quick_input_message(input, message))))
            .child(self.quick_input_progress(input))
            .children(self.branch_folder_title(input, cx))
            .children(list)
            .children((look == Look::Models).then(|| self.agent_effort_bar(cx)))
            .into_any_element()
    }

    /// The title an extension gives its input, with the Back button and the title's other buttons.
    fn popover_title(&self, input: &QuickInput, cx: &mut Context<Self>) -> Option<Div> {
        if !input.shows_title_bar() {
            return None;
        }
        let (back, others): (Vec<_>, Vec<_>) = input.buttons.iter().filter(|button| button.location.is_none_or(|location| location <= 1)).partition(|button| button.handle == -1);
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(4.))
                .px(px(12.))
                .pb(px(8.))
                .children(back.into_iter().map(|button| self.quick_input_button(button, 20., cx)))
                .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(input.title_text()))
                .children(others.into_iter().map(|button| self.quick_input_button(button, 20., cx))),
        )
    }

    fn popover_field(&self, input: &QuickInput, look: Look, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let quickly = look == Look::Quickly;
        let (icon, icon_size) = match (input.kind, quickly) {
            (Kind::InputBox, _) => ("edit", 14.),
            (_, true) => ("search", 20.),
            _ => ("search", 14.),
        };
        let buttons: Vec<_> = input.buttons.iter().filter(|button| matches!(button.location, Some(2 | 3))).map(|button| self.quick_input_button(button, 20., cx)).collect();
        let field = self.popover_search(input, (icon, icon_size), window, cx).children(buttons);
        let line = color_mix(self.foreground_or("quickInput.foreground"), 0.13, self.color("quickInput.background"));
        match quickly {
            true => field.h(px(40.)).mx(px(8.)).when(!input.order.is_empty(), |field| field.mb(px(6.))).px(px(8.)).gap(px(10.)).text_size(px(18.)).when(!input.order.is_empty(), |field| field.border_b_1().border_color(line)),
            false => {
                let surface = self.color("quickInput.background");
                let foreground = self.foreground_or("quickInput.foreground");
                let severity = match input.severity {
                    Severity::Error => self.theme.color("inputValidation.errorBorder"),
                    Severity::Warning => self.theme.color("inputValidation.warningBorder"),
                    _ => None,
                };
                field
                    .mx(px(8.))
                    .mb(px(6.))
                    .h(px(32.))
                    .gap(px(7.))
                    .px(px(10.))
                    .rounded(px(FIELD_RADIUS))
                    .border_1()
                    .border_color(match severity {
                        Some(color) => self.field_border(false, Some(color), color),
                        None => self.theme.color("contrastBorder").unwrap_or(gpui::transparent_black().into()),
                    })
                    .bg(color_mix(foreground, 0.07, surface))
            }
        }
    }

    /// The icon, the text and Clear, without the look of a field.
    pub(super) fn popover_search(&self, input: &QuickInput, (icon, icon_size): (&str, f32), window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let focused = self.quick_inputs.focus.is_focused(window) && !input.list_focused;
        let look = InputLook { password: input.password, placeholder: input.placeholder.clone(), focused };
        div()
            .flex_none()
            .flex()
            .items_center()
            .child(self.icon(icon, icon_size, icon_size, muted))
            .child(div().flex_1().min_w_0().h_full().flex().child(self.input_text(InputId::QuickInput, look, cx)))
            .when(!input.input_box.value.is_empty() && input.kind == Kind::QuickPick, |field| {
                field.child(
                    self.icon("close", 18., 13., muted)
                        .id("popover-clear")
                        .role(Role::Button)
                        .aria_label("Clear Filter")
                        .rounded_full()
                        .cursor_pointer()
                        .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                        .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| {
                            workbench.with_current_quick_input(window, cx, |input| input.set_value(String::new()));
                        })),
                )
            })
    }

    pub(super) fn popover_row(&self, input: &QuickInput, look: Look, position: usize, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let row = &input.rows[index];
        if let (Look::Choices, Some(email)) = (look, &row.item.id) {
            self.request_avatar(email, cx);
        }
        let focused = input.focused == Some(index);
        let hovered = self.quick_inputs.hovered == Some(index);
        let text = match focused {
            true => self.foreground_or("quickInputList.focusForeground"),
            false => self.foreground_or("quickInput.foreground"),
        };
        let surface = self.color(if focused { "quickInputList.focusBackground" } else { "quickInput.background" });
        let muted = if focused { color_mix(text, 0.72, surface) } else { self.foreground_or("descriptionForeground") };
        let highlight = self.color(if focused { "quickInputList.focusHighlightForeground" } else { "list.highlightForeground" });
        let tones = Tones { text, muted, highlight };
        let content = match look {
            Look::Branches if row.folder.is_some() => self.branch_folder_choice(row, &tones),
            Look::Branches => self.branch_choice(row, input.open_ref_folder().unwrap_or_default(), input.favorite_ref(row), &tones),
            Look::Projects => self.project_choice(row, &tones, cx),
            Look::Choices => self.plain_choice(row, &tones),
            Look::Menu | Look::Models => self.menu_choice(row, look, &tones),
            Look::Quickly => self.quickly_choice(row, &tones),
        };
        let buttons = (focused || hovered || row.item.buttons.iter().any(|button| button.always_visible)).then(|| self.popover_row_buttons(row, index, focused || hovered, text, cx));
        let checked = row.item.picked.then(|| self.icon("check", 16., 14., if focused { text } else { self.foreground_or("textLink.foreground") }));
        let entry = div()
            .id(("popover-row", index))
            .debug_selector(move || format!("popover-row-{position}"))
            .role(Role::ListBoxOption)
            .aria_selected(row.item.picked)
            .aria_label(row.item.aria_label.as_deref().map(str::to_owned).unwrap_or_else(|| super::quick_input_view::quick_pick_aria_label(row)))
            .relative()
            .w_full()
            .h(px(item_height(look, row)))
            .px(px(9.))
            .flex()
            .items_center()
            .gap(px(10.))
            .rounded(px(ROW_RADIUS))
            .cursor_pointer()
            .text_color(text)
            .when(focused, |entry| entry.bg(surface).when_some(self.theme.color("contrastActiveBorder"), |entry, border| entry.border_1().border_color(border)))
            .when(!focused && hovered, |entry| entry.bg(self.color("list.hoverBackground")))
            .child(content)
            .children(checked)
            .children(buttons)
            .when_some(row.item.tooltip.clone(), |entry, tooltip| entry.child(self.hover_target(("popover-row-hover", index), HoverContent::Text(tooltip), HoverOptions::quick_input_item())))
            .on_hover(cx.listener(move |workbench, hovered: &bool, _, cx| {
                let shown = &mut workbench.quick_inputs.hovered;
                if *hovered {
                    *shown = Some(index);
                } else if *shown == Some(index) {
                    *shown = None;
                }
                workbench.redraw_quick_input(cx);
            }))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                workbench.with_current_quick_input(window, cx, |input| input.click_row(index));
            }))
            .when(look == Look::Branches, |entry| {
                entry.on_mouse_down(MouseButton::Right, cx.listener(move |workbench, event: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    workbench.show_popover_branch_menu(index, Bounds::new(event.position, Default::default()), window, cx);
                }))
            });
        let Some(label) = heading(row) else { return entry.into_any_element() };
        let above = match label.is_empty() {
            true => {
                let line = color_mix(self.foreground_or("quickInput.foreground"), 0.13, self.color("quickInput.background"));
                div().h(px(RULE_HEIGHT)).flex_none().flex().flex_col().justify_center().child(div().h(px(1.)).mx(px(9.)).when(position > 0, |rule| rule.bg(line)))
            }
            false => {
                let mut letters = label.chars();
                let label: String = letters.next().into_iter().flat_map(char::to_uppercase).chain(letters).collect();
                div().h(px(HEADING_HEIGHT)).flex_none().flex().items_end().pb(px(5.)).pl(px(9.)).text_size(px(11.)).font_weight(FontWeight::SEMIBOLD).text_color(self.foreground_or("descriptionForeground")).child(label)
            }
        };
        div().w_full().h(px(row_height(look, row))).flex().flex_col().child(above).child(entry).into_any_element()
    }

    fn popover_row_buttons(&self, row: &Row, index: usize, all: bool, color: Rgba, cx: &mut Context<Self>) -> Div {
        let handle = row.item.handle;
        let buttons = row.item.buttons.iter().enumerate().filter(|(_, button)| all || button.always_visible);
        div().flex_none().flex().items_center().gap(px(2.)).children(buttons.map(|(position, button)| {
            let toggle = button.toggle;
            self.icon(button.codicon.as_deref().unwrap_or("blank"), 22., 15., color)
                .id(("popover-row-button", position))
                .debug_selector(move || format!("popover-row-button-{position}"))
                .role(Role::Button)
                .when_some(button.tooltip.clone(), |item, text| item.aria_label(text.clone()).relative().child(self.hover_target(format!("popover-row-button-{index}-{position}"), HoverContent::Text(text), HoverOptions::quick_input())))
                .rounded(px(6.))
                .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    workbench.with_current_quick_input(window, cx, |input| input.events.push(Event::TriggerItemButton(handle, position as i64, toggle.map(|checked| !checked))));
                }))
        }))
    }

    fn icon_tile(&self, icon: &str, color: Rgba) -> Div {
        div().size(px(28.)).flex_none().rounded(px(ROW_RADIUS)).flex().items_center().justify_center().bg(Rgba { a: 0.14, ..color }).child(self.icon(icon, 16., 15., color))
    }

    /// A command row, such as Create New Branch: its icon has no tile.
    fn action_choice(&self, icon: Option<&str>, label: &str, highlights: &[Range<usize>], tones: &Tones) -> Div {
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(10.))
            .child(div().w(px(28.)).flex_none().flex().justify_center().children(icon.map(|icon| self.icon(icon, 16., 15., tones.muted))))
            .child(line_of(label, highlights, tones.highlight).flex_1())
    }

    /// Git's checkout list: the branch, how long ago it moved, and its last commit.
    /// `folder` is the path of the open folder, which its title has already.
    fn branch_choice(&self, row: &Row, folder: &str, favorite: bool, tones: &Tones) -> Div {
        let (icon, name, highlights) = split_icon(&row.item.label, &row.label_highlights);
        let icon = icon.or_else(|| row.item.icon.clone());
        let Some(detail) = row.item.detail.as_ref().filter(|detail| !detail.is_empty()) else {
            return self.action_choice(icon.as_deref(), name.strip_prefix(folder).unwrap_or(&name), &highlights, tones).children(row.item.description.clone().map(|text| div().text_size(px(12.)).text_color(tones.muted).child(text)));
        };
        let accent = self.foreground_or("textLink.foreground");
        let current = self.checked_out_branch() == Some(name.as_str());
        // The list is not filtered in a folder, so there are no matches to move.
        let name = name.strip_prefix(folder).unwrap_or(&name);
        let badge = current.then(|| {
            div().flex_none().h(px(17.)).px(px(6.)).rounded_full().flex().items_center().text_size(px(10.5)).font_weight(FontWeight::MEDIUM).bg(Rgba { a: 0.18, ..accent }).text_color(accent).child("Current")
        });
        let line = div()
            .flex()
            .items_center()
            .gap(px(7.))
            .child(line_of(name, &highlights, tones.highlight).font_weight(FontWeight::MEDIUM))
            .children(badge)
            .children(favorite.then(|| self.icon("star-full", 14., 12., self.color("charts.yellow"))))
            .child(div().flex_1())
            .children(row.item.description.clone().map(|time| div().flex_none().text_size(px(11.5)).text_color(tones.muted).child(time)));
        let commit = match detail.contains("$(") {
            true => div().min_w_0().truncate().child(self.highlighted_label(detail, &row.detail_highlights, tones.highlight, 12., tones.muted)),
            false => line_of(detail, &row.detail_highlights, tones.highlight),
        };
        let commit = commit.text_size(px(12.)).text_color(tones.muted);
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(10.))
            .child(self.icon_tile(icon.as_deref().unwrap_or("git-branch"), accent))
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(line).child(commit))
    }

    fn branch_folder_choice(&self, row: &Row, tones: &Tones) -> Div {
        self.action_choice(row.item.icon.as_deref(), &row.item.label, &[], tones)
            .child(div().flex_none().text_size(px(12.)).text_color(tones.muted).children(row.item.description.clone()))
            .child(self.icon("chevron-right", 16., 14., tones.muted))
    }

    /// The menu the branches pane of the Git window gives a branch, over the list and without that window. Its actions
    /// close the list first, as some ask for a name in a quick input of their own.
    fn show_popover_branch_menu(&mut self, index: usize, anchor: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.quick_inputs.current() else { return };
        let Some(name) = input.rows.get(index).and_then(|row| crate::quick_input::full_ref_name(&row.item.label)) else { return };
        let id = input.id;
        self.with_active_git_references(window, cx, move |workbench, window, cx| {
            if workbench.quick_inputs.current().is_none_or(|input| input.id != id) {
                return;
            }
            let Some(items) = workbench.branch_menu_items(&name) else { return };
            let close = |workbench: &mut Workbench, window: &mut Window, cx: &mut Context<Workbench>| drop(workbench.execute_command("workbench.action.closeQuickOpen", Vec::new(), window, cx));
            let mut items: Vec<_> = items.into_iter().map(|item| item.map(|item| item.after(close))).collect();
            items.extend([None, Some(workbench.favorite_menu_item(name))]);
            workbench.show_git_menu(items, anchor, window, cx);
        });
    }

    /// The name of the checked out branch, as Git shows it in the status bar.
    pub(super) fn checked_out_branch(&self) -> Option<&str> {
        let command = self.active_scm_provider()?.status_bar_commands.first()?;
        command["title"].as_str().map(super::islands::branch_name)
    }

    fn branch_folder_height(&self) -> f32 {
        let open = self.quick_inputs.current().is_some_and(|input| input.open_ref_folder().is_some());
        if open { FOLDER_HEIGHT } else { 0. }
    }

    /// The path of the open folder, which goes back when clicked.
    fn branch_folder_title(&self, input: &QuickInput, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let path = input.open_ref_folder()?.trim_end_matches('/').to_owned();
        let hover = self.color("list.hoverBackground");
        Some(
            div()
                .id("popover-folder")
                .debug_selector(|| "popover-folder".into())
                .role(Role::Button)
                .aria_label(format!("Back from {path}"))
                .flex_none()
                .h(px(FOLDER_HEIGHT))
                .mx(px(7.))
                .px(px(9.))
                .flex()
                .items_center()
                .gap(px(10.))
                .rounded(px(ROW_RADIUS))
                .cursor_pointer()
                .hover(move |title| title.bg(hover))
                .child(div().w(px(28.)).flex_none().flex().justify_center().child(self.icon("arrow-left", 16., 14., self.foreground_or("descriptionForeground"))))
                .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(path))
                .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| {
                    workbench.with_current_quick_input(window, cx, |input| _ = input.leave_ref_folder());
                })),
        )
    }

    /// Right opens the focused folder of branches, Left and Backspace go back, while no text is typed.
    pub(super) fn branch_folder_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let enter = keystroke.key == "right";
        if !(enter || matches!(keystroke.key.as_str(), "left" | "backspace")) || keystroke.modifiers.modified() || !self.quick_inputs.focus.is_focused(window) {
            return false;
        }
        let mut moved = false;
        self.with_current_quick_input(window, cx, |input| {
            if input.input_box.value.is_empty() {
                moved = if enter { input.focused.is_some_and(|row| input.enter_ref_folder(row)) } else { input.leave_ref_folder() };
            }
        });
        moved
    }

    fn project_choice(&self, row: &Row, tones: &Tones, cx: &mut Context<Self>) -> Div {
        let Some(path) = row.item.description.as_ref().filter(|path| !path.is_empty()) else {
            return self.action_choice(row.item.icon.as_deref(), &row.item.label, &row.label_highlights, tones);
        };
        let badge = div().w(px(28.)).flex_none().flex().justify_center().child(self.project_badge(&row.item.label, row.item.id.as_deref().map(std::path::Path::new), 26., cx));
        let name = line_of(&row.item.label, &row.label_highlights, tones.highlight).font_weight(FontWeight::MEDIUM);
        // The end of a path tells two projects apart.
        let path = line_of(path, &row.description_highlights, tones.highlight).text_ellipsis_start().text_size(px(12.)).text_color(tones.muted);
        div().flex_1().min_w_0().flex().items_center().gap(px(10.)).child(badge).child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(name).child(path))
    }

    /// A value: `icon` before it, or with an email as `id` the picture of who it is.
    fn plain_choice(&self, row: &Row, tones: &Tones) -> Div {
        let picture = match (&row.item.id, &row.item.icon) {
            (Some(email), _) => Some(self.avatar_circle(email, &row.item.label, 20.).into_any_element()),
            (None, Some(icon)) => Some(self.icon(icon, 20., 15., tones.muted).into_any_element()),
            _ => None,
        };
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(8.))
            .children(picture)
            .child(line_of(&row.item.label, &row.label_highlights, tones.highlight).flex_1())
            .children(row.item.description.clone().map(|text| div().flex_none().text_size(px(12.)).text_color(tones.muted).child(text)))
    }

    /// A name over what it is for. The icons of a menu stand in one column, a model has none.
    fn menu_choice(&self, row: &Row, look: Look, tones: &Tones) -> Div {
        let file = row.item.file_icon.as_ref().and_then(|path| {
            let icons = self.file_icons.as_ref()?;
            icons.file_icon(path, self.languages.language_of(path, ""), self.theme.kind, 15., 20., tones.muted)
        });
        let icon = file.or_else(|| row.item.icon.as_deref().map(|icon| self.icon(icon, 20., 15., tones.muted)));
        let picture = (look == Look::Menu || icon.is_some()).then(|| div().w(px(20.)).flex_none().children(icon));
        let detail = row.item.detail.as_ref().filter(|detail| !detail.is_empty());
        let name = line_of(&row.item.label, &row.label_highlights, tones.highlight).when(detail.is_some(), |name| name.font_weight(FontWeight::MEDIUM));
        let detail = detail.map(|detail| line_of(detail, &row.detail_highlights, tones.highlight).text_size(px(12.)).text_color(tones.muted));
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(10.))
            .children(picture)
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(name).children(detail))
            .children(row.item.description.clone().map(|text| div().flex_none().text_size(px(12.)).text_color(tones.muted).child(text)))
    }

    /// Xcode's Open Quickly: a large icon, the name with the typed letters bright, and where it is.
    fn quickly_choice(&self, row: &Row, tones: &Tones) -> Div {
        let picture = match (&row.item.file_icon, &row.item.icon) {
            (Some(path), _) => {
                let icon = self.file_icons.as_ref().and_then(|icons| {
                    let language = self.languages.language_of(path, "");
                    let small = || icons.file_icon(path, language, self.theme.kind, 13., 16., tones.muted).map(IntoElement::into_any_element);
                    icons.large_file_icon(path, language, self.theme.kind, 26., tones.muted).or_else(small)
                });
                div().size(px(30.)).flex_none().flex().items_center().justify_center().child(icon.unwrap_or_else(|| self.icon("file", 26., 24., tones.muted).into_any_element()))
            }
            (None, icon) => {
                let (letters, color) = symbol_letters(icon.as_deref().unwrap_or_default());
                div().size(px(28.)).m(px(1.)).flex_none().rounded(px(7.)).flex().items_center().justify_center().bg(rgb(color)).text_color(gpui::white()).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(letters)
            }
        };
        let dim = if row.label_highlights.is_empty() { tones.text } else { color_mix(tones.text, 0.7, self.color("quickInput.background")) };
        let name = div()
            .flex()
            .items_center()
            .gap(px(7.))
            .text_size(px(14.5))
            .child(line_of(&row.item.label, &row.label_highlights, tones.text).text_color(dim).when(row.item.strikethrough, |name| name.line_through()))
            .children(row.item.description.clone().map(|container| div().min_w_0().truncate().text_size(px(12.)).text_color(tones.muted).child(container)));
        let place = row.item.detail.clone().map(|place| div().min_w_0().truncate().text_size(px(12.)).text_color(tones.muted).child(place));
        div().flex_1().min_w_0().flex().items_center().gap(px(12.)).child(picture).child(div().flex_1().min_w_0().flex().flex_col().gap(px(2.)).child(name).children(place))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_label_gives_up_its_icon_and_keeps_its_matches() {
        assert_eq!(split_icon("$(git-branch) main", &[14..16]), (Some("git-branch".into()), "main".into(), vec![0..2]));
        assert_eq!(split_icon("$(tag)  v2", &[2..4, 8..10]), (Some("tag".into()), "v2".into(), vec![0..2]), "a match in the icon's name shows nowhere");
        assert_eq!(split_icon("Checkout detached...", &[0..5]), (None, "Checkout detached...".into(), vec![0..5]));
    }
}
