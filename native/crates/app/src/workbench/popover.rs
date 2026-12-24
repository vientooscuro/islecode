//! The quick inputs of the Islands design: a picker or an input box hangs from the control that opened it, or shows in
//! the middle of the window as Open Quickly does. Text editing, filtering, selection, keys and scrolling are
//! QuickInput's; `placement` decides where, `glyph` draws the pictures, this file draws the rest.

mod glyph;
pub(super) mod placement;

use std::ops::Range;

use gpui::{AnyElement, Bounds, BoxShadow, ClickEvent, Context, Div, FontWeight, HighlightStyle, Keystroke, MouseButton, MouseDownEvent, MouseUpEvent, Pixels, Rgba, Role, Stateful, StyledText, Window, div, point, prelude::*, px, rgba};
use serde_json::Value;

use super::Workbench;
use super::hover::{HoverContent, HoverOptions};
use super::input_box_view::{InputId, InputLook};
use super::quick_access::Accept;
use super::quick_input_view::icon_at;
use crate::commands::Outcome;
use crate::filters::Matches;
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Event, Glyph, Header, Kind, Look, Popover, QuickInput, Row, Severity};
use crate::theme::color_mix;
use placement::{EDGE, Edge};

pub(super) const RADIUS: f32 = 14.;
pub(super) const FIELD_RADIUS: f32 = 9.;
pub(super) const ROW_RADIUS: f32 = 8.;
const HEADING_HEIGHT: f32 = 28.;
const RULE_HEIGHT: f32 = 9.;
const EMPTY_HEIGHT: f32 = 44.;
/// The line that names the open folder of branches.
const FOLDER_HEIGHT: f32 = 28.;
/// The reasoning effort under the models, with the space over it.
pub(super) const EFFORT_HEIGHT: f32 = 62.;
const EFFORT_GAP: f32 = 6.;
/// The agents over their models, with the space under them.
pub(super) const AGENTS_HEIGHT: f32 = 56.;
/// The border, the padding and the progress bar.
const FRAME_HEIGHT: f32 = 19.;
const FIELD_HEIGHT: f32 = 38.;
const LARGE_FIELD_HEIGHT: f32 = 46.;
const TITLE_HEIGHT: f32 = 32.;
const CAPTION_HEIGHT: f32 = 26.;
/// The space beside the list, and beside the content of its rows.
const LIST_INSET: f32 = 7.;
const ROW_INSET: f32 = 9.;
/// With checkboxes: the header's check-all box stands over those of the rows.
const CHECK_INSET: f32 = 5.;
/// The least top of a centered popover.
const TOP: f32 = 48.;
/// A list this short is a menu: its field shows once something is typed.
const SHORT_LIST: usize = 8;
/// What a long name leaves to the text after it.
const LEAST_DESCRIPTION: f32 = 96.;
/// The width of a letter of a name and of a second line, on the wide side.
const LETTER: f32 = 7.3;
const SMALL_LETTER: f32 = 6.5;

/// What stands over the list for the text.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Field {
    /// Nothing, but typing filters.
    Hidden,
    Box,
    /// Open Quickly's.
    Large,
    /// With checkboxes, OK or a button of its own beside it: `quick_input_header`.
    Header,
}

/// A popover's size and place, for one frame.
struct Plan {
    /// Where it hangs from; none in the middle of the window.
    place: Option<placement::Place>,
    width: f32,
    list_height: f32,
    field: Field,
}

/// The height of a row with everything its look shows.
fn usual_row_height(look: Look, centered: bool) -> f32 {
    match look {
        Look::Branches => 46.,
        Look::Projects | Look::Models => 44.,
        Look::Menu => if centered { 48. } else { 44. },
        Look::Quickly => 52.,
    }
}

/// An action or a value without a second line.
fn single_line(look: Look, row: &Row) -> bool {
    match look {
        Look::Projects => row.item.description.as_deref().is_none_or(str::is_empty),
        _ => row.item.detail.as_deref().is_none_or(str::is_empty),
    }
}

/// What stands over the field and under the list.
fn around_height(look: Look) -> f32 {
    if look == Look::Models { AGENTS_HEIGHT + EFFORT_HEIGHT + EFFORT_GAP } else { 0. }
}

fn item_height(look: Look, centered: bool, row: &Row) -> f32 {
    match look {
        look if !single_line(look, row) => usual_row_height(look, centered),
        Look::Models => 28.,
        Look::Menu if centered => 36.,
        Look::Menu => 32.,
        _ => 34.,
    }
}

/// The label over a section's first row: empty for a rule alone.
fn heading(row: &Row) -> Option<&str> {
    row.header.as_ref().map(|header| header.label.as_str()).or(row.separator.as_deref())
}

pub(super) fn row_height(look: Look, centered: bool, row: &Row) -> f32 {
    item_height(look, centered, row) + heading(row).map_or(0., |label| if label.is_empty() { RULE_HEIGHT } else { HEADING_HEIGHT })
}

/// The most the list takes, whatever room there is.
fn max_height(look: Look, centered: bool, window: &Window) -> f32 {
    let height = f32::from(window.viewport_size().height);
    let row = usual_row_height(look, centered);
    match look {
        Look::Quickly => (height * 0.58).clamp(row, 11. * row),
        _ if centered => (height * 0.56).clamp(row, 520.),
        Look::Menu | Look::Models => (height - 180.).clamp(row, 560.),
        _ => (height - 180.).clamp(row, 460.),
    }
}

fn page_rows(look: Look, centered: bool, list_height: f32) -> usize {
    (list_height / usual_row_height(look, centered)).floor().max(1.) as usize
}

fn is_path(text: &str) -> bool {
    text.contains(['/', '\\'])
}

/// `$(git-branch) main` as its icon and its name, the match ranges moved to the name.
fn split_icon(label: &str, highlights: &[Range<usize>]) -> (Option<String>, String, Matches) {
    let chars: Vec<char> = label.chars().collect();
    let Some((icon, length)) = icon_at(&chars) else { return (None, label.to_owned(), highlights.to_vec()) };
    let start = length + chars[length..].iter().take_while(|c| **c == ' ').count();
    let highlights = highlights.iter().filter(|range| range.end > start).map(|range| range.start.saturating_sub(start)..range.end - start).collect();
    (Some(icon), chars[start..].iter().collect(), highlights)
}

/// What a row stands on: its colors while it is focused or not.
struct Tones {
    text: Rgba,
    muted: Rgba,
    highlight: Rgba,
    /// The focused row's color.
    focused: Option<Rgba>,
}

/// One line of plain text, cut with an ellipsis, its matches in bold. Unlike `highlighted_label` it draws no icons.
fn line_of(text: &str, highlights: &[Range<usize>], color: Rgba) -> Div {
    // A newline is one letter too, so the matches keep their places.
    let text = if text.contains('\n') { std::borrow::Cow::Owned(text.replace('\n', " ")) } else { std::borrow::Cow::Borrowed(text) };
    let byte = |chars: usize| text.char_indices().nth(chars).map_or(text.len(), |(offset, _)| offset);
    let style = HighlightStyle { color: Some(color.into()), font_weight: Some(FontWeight::BOLD), ..Default::default() };
    let runs: Vec<_> = highlights.iter().map(|range| (byte(range.start)..byte(range.end), style)).filter(|(range, _)| !range.is_empty()).collect();
    div().min_w_0().truncate().child(StyledText::new(text.clone().into_owned()).with_highlights(runs))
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

    /// The surface of a card over the editor in the Islands design (completions, a hover, parameter hints), a popover's.
    /// The glass lies under what the card gets after it.
    pub(super) fn editor_card<E: gpui::Styled + gpui::ParentElement>(&self, card: E, surface: &str) -> E {
        card.border_1().border_color(self.popover_border()).rounded(px(RADIUS)).shadow(self.popover_shadow()).child(self.frosted_glass(surface, RADIUS))
    }

    /// The line between the parts of a card, which ends before its edges.
    pub(super) fn editor_card_rule(&self, surface: &str) -> Div {
        div().flex_none().h(px(1.)).mx(px(14.)).bg(color_mix(self.foreground_or("editorHoverWidget.foreground"), 0.13, self.color(surface)))
    }

    /// The picture of a completion of the kind `codicon`: the letters Open Quickly gives a symbol, else the icon on its tile.
    pub(super) fn completion_tile(&self, codicon: &str, size: f32, text: Rgba, row: Option<Rgba>) -> Div {
        if glyph::is_symbol_kind(codicon) {
            return glyph::symbol_tile(codicon, size).font_family(".SystemUIFont");
        }
        let icon = crate::symbol_icons::svg_name(codicon);
        self.icon_tile(icon, self.tint_of(icon), size, text, row)
    }

    /// The button the shown quick input hangs from: its bar and its key there.
    pub(super) fn popover_button(&self) -> Option<(&'static str, &'static str)> {
        let input = self.quick_inputs.current()?;
        input.popover.and_then(|popover| popover.anchor).or_else(|| super::xcode_navigation::picker_button(input))
    }

    /// A press outside an Xcode picker hides it, except on its own button: that button's click does it (`close_popover_of`),
    /// or the click would find the popover hidden and open it again.
    pub(super) fn popover_pressed_out(&mut self, press: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let button = self.popover_button().and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        if press.button != MouseButton::Left || !button.is_some_and(|button| button.contains(&press.position)) {
            self.quick_input_focus_lost(window, cx);
        }
    }

    /// Whether `bounds` lies beside the button of the open popover. A hover there would cover the popover's field.
    pub(super) fn beside_popover_button(&self, bounds: Bounds<Pixels>, window: &Window, cx: &gpui::App) -> bool {
        let named = self.popover_button().and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        named.or_else(|| self.popover_control(window, cx)).is_some_and(|button| bounds.top() < button.bottom() && bounds.bottom() > button.top())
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

    /// The control the popover hangs from, and whether it opens beside it.
    fn popover_anchor(&self, popover: Popover, window: &Window, cx: &gpui::App) -> Option<(Bounds<Pixels>, bool)> {
        let named = popover.anchor.and_then(|(bar, key)| self.visible_action_bar_item_bounds(bar, key, cx));
        named.map(|bounds| (bounds, false)).or_else(|| self.quick_inputs.origin.filter(|origin| origin.holds(window)).map(|origin| (origin.control, origin.beside)))
    }

    /// The control of the popover that shows: another press on it closes the popover.
    fn popover_control(&self, window: &Window, cx: &gpui::App) -> Option<Bounds<Pixels>> {
        let popover = self.quick_inputs.current()?.popover?;
        self.popover_anchor(popover, window, cx).map(|(control, _)| control)
    }

    pub(super) fn popover_centered(&self, popover: Popover, window: &Window, cx: &gpui::App) -> bool {
        self.popover_anchor(popover, window, cx).is_none()
    }

    fn popover_field_kind(&self, input: &QuickInput, look: Look, centered: bool) -> Field {
        if input.can_select_many || input.ok == Some(true) || input.custom_label.is_some() {
            return Field::Header;
        }
        if input.kind != Kind::QuickPick {
            return Field::Box;
        }
        // A picker whose owner fills it while the user types needs its field from the start.
        let filled_by_typing = matches!(self.quick_inputs.owner(input.id), Some(Owner::QuickAccess(_) | Owner::Session(_) | Owner::SimpleFileDialog(_)));
        let inside = input.buttons.iter().any(|button| matches!(button.location, Some(2 | 3)));
        let short = look == Look::Menu && !input.typed && !input.busy && !filled_by_typing && !inside && (1..=SHORT_LIST).contains(&input.rows.len()) && input.input_box.value.is_empty();
        match centered && look != Look::Projects {
            _ if input.hide_input || short => Field::Hidden,
            true => Field::Large,
            false => Field::Box,
        }
    }

    /// The question of a list without a field, unless its title says it.
    fn popover_caption<'a>(&self, input: &'a QuickInput, field: Field) -> Option<&'a str> {
        let shown = field == Field::Hidden && !input.hide_input && input.title.as_deref().is_none_or(str::is_empty);
        input.placeholder.as_deref().filter(|text| shown && !text.is_empty())
    }

    fn popover_width(&self, input: &QuickInput, look: Look, field: Field, centered: bool) -> f32 {
        match look {
            Look::Branches => return 480.,
            Look::Projects => return 440.,
            Look::Models => return 372.,
            Look::Quickly => return 660.,
            Look::Menu => {}
        }
        let head = self.popover_caption(input, field).into_iter().chain(input.title.as_deref()).chain(input.description.as_deref()).map(|text| text.chars().count()).max().unwrap_or_default() as f32 * LETTER + 40.;
        if input.kind != Kind::QuickPick {
            return head.clamp(if centered { 520. } else { 380. }, 560.);
        }
        if centered && field != Field::Hidden {
            return 660.;
        }
        let shape = input.shape;
        let picture = if shape.pictures { 36. } else { 0. };
        let lines = (shape.letters as f32 * LETTER + 16.).max(shape.detail_letters as f32 * SMALL_LETTER);
        let content = lines + picture + shape.buttons as f32 * 24. + 2. * (LIST_INSET + ROW_INSET) + 34.;
        let least = match field {
            Field::Header => 460.,
            _ if centered => 440.,
            Field::Box => 300.,
            _ => 230.,
        };
        content.max(head).clamp(least, if centered { 660. } else { 520. })
    }

    fn popover_plan(&self, input: &QuickInput, popover: Popover, window: &Window, cx: &gpui::App) -> Plan {
        let look = popover.look;
        let viewport = window.viewport_size();
        let anchor = self.popover_anchor(popover, window, cx);
        let centered = anchor.is_none();
        let field = self.popover_field_kind(input, look, centered);
        let width = self.popover_width(input, look, field, centered).min((f32::from(viewport.width) - 2. * EDGE).max(1.));
        let place = anchor.map(|(control, beside)| placement::beside_or_below(control, beside, width, viewport));
        let mut rest = FRAME_HEIGHT + around_height(look) + if input.open_ref_folder().is_some() { FOLDER_HEIGHT } else { 0. };
        rest += match field {
            Field::Hidden => 0.,
            Field::Large => LARGE_FIELD_HEIGHT,
            Field::Box | Field::Header => FIELD_HEIGHT,
        };
        if input.shows_title_bar() {
            rest += TITLE_HEIGHT;
        }
        if self.popover_caption(input, field).is_some() {
            rest += CAPTION_HEIGHT;
        }
        for text in input.description.as_deref().into_iter().chain(popover_message(input)) {
            rest += (text.chars().count() as f32 * SMALL_LETTER / (width - 40.)).ceil() * 17. + 8.;
        }
        let room = place.map_or(f32::from(viewport.height) - self.popover_top(window) - EDGE, |place| place.room);
        let list_height = (room - rest).min(max_height(look, centered, window)).max(usual_row_height(look, centered));
        Plan { place, width, list_height, field }
    }

    /// The top of a centered popover: Open Quickly's, or where it was dragged.
    fn popover_top(&self, window: &Window) -> f32 {
        let height = f32::from(window.viewport_size().height);
        match self.quick_inputs.view_state {
            Some((Some(top), _)) => (height * top).round().min(height - 120.).max(0.),
            _ => (height * 0.14).round().max(TOP),
        }
    }

    pub(super) fn popover_page_size(&self, input: &QuickInput, popover: Popover, window: &Window, cx: &gpui::App) -> usize {
        let plan = self.popover_plan(input, popover, window, cx);
        page_rows(popover.look, plan.place.is_none(), plan.list_height)
    }

    /// The surface of a popover: frosted glass with a rim and a shadow.
    fn popover_frame(&self, width: f32) -> Stateful<Div> {
        div()
            .id("quick-input-widget")
            .role(Role::Dialog)
            .absolute()
            .occlude()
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
    }

    /// A press outside closes the popover. One on its own control closes it with the release, and the control hears
    /// neither: it would open the popover again.
    fn popover_pressed_outside(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // A menu or a dialog over the popover is not outside of it.
        if self.context_menu.is_some() || self.quick_inputs.current().is_none_or(|input| input.ignore_focus_out) {
            return;
        }
        let on_control = self.popover_control(window, cx).is_some_and(|control| control.contains(&event.position));
        self.quick_inputs.control_pressed = on_control && event.button == MouseButton::Left;
        match self.quick_inputs.control_pressed {
            true => cx.stop_propagation(),
            false => self.cancel_quick_input(window, cx),
        }
    }

    pub(super) fn popover(&mut self, input: &QuickInput, popover: Popover, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let viewport = window.viewport_size();
        let look = popover.look;
        let Plan { place, width, list_height, field } = self.popover_plan(input, popover, window, cx);
        let centered = place.is_none();
        self.quick_inputs.list_height = list_height;
        let frame = self.popover_frame(width);
        let frame = match place {
            // The parent has no height, so its bottom is the window's top.
            Some(place) => match place.edge {
                Edge::Top(top) => frame.left(px(place.left)).top(px(top)),
                Edge::Bottom(bottom) => frame.left(px(place.left)).bottom(px(-bottom)),
            },
            None => {
                let middle = self.quick_inputs.view_state.and_then(|(_, left)| left).unwrap_or(0.5);
                let left = (f32::from(viewport.width) * middle - width / 2.).clamp(EDGE.min((f32::from(viewport.width) - width) / 2.), (f32::from(viewport.width) - width - EDGE).max(EDGE));
                // Its edges and its title drag it, as upstream's.
                frame.left(px(left.round())).top(px(self.popover_top(window))).child(self.quick_input_drag_tracker(cx)).on_mouse_down(MouseButton::Left, cx.listener(Self::quick_input_drag_start))
            }
        };
        let muted = self.foreground_or("descriptionForeground");
        // Open Quickly starts as its field alone, as in Xcode.
        let bare = look == Look::Quickly && input.order.is_empty() && input.input_box.value.trim().is_empty();
        let message = popover_message(input);
        let waiting = input.busy && input.order.is_empty();
        let list = (input.kind == Kind::QuickPick && !bare).then(|| match input.order.is_empty() {
            true => {
                let text = if waiting { "Loading..." } else { "No Matches" };
                div().h(px(EMPTY_HEIGHT)).flex().items_center().justify_center().text_size(px(12.)).text_color(muted).child(text)
            }
            false => self.quick_input_list(input, true, window, cx).occlude(),
        });
        let head = match field {
            Field::Hidden => self.popover_hidden_field(input, cx),
            Field::Header => self.quick_input_header(input, true, window, cx).pt(px(2.)),
            Field::Box => self.popover_field(input, window, cx),
            Field::Large => self.popover_large_field(input, list.is_some() || message.is_some(), window, cx),
        };
        let label = input.title.clone().or_else(|| input.placeholder.clone()).or_else(|| input.prompt.clone()).unwrap_or_default();
        frame
            .debug_selector(|| "popover".into())
            .aria_label(label)
            .on_mouse_down_out(cx.listener(|workbench, event: &MouseDownEvent, window, cx| workbench.popover_pressed_outside(event, window, cx)))
            .on_mouse_up_out(MouseButton::Left, cx.listener(|workbench, _: &MouseUpEvent, window, cx| {
                if std::mem::take(&mut workbench.quick_inputs.control_pressed) {
                    workbench.cancel_quick_input(window, cx);
                }
            }))
            // Without a field in sight the widget holds the focus the field would.
            .when(input.hide_input && input.kind == Kind::QuickPick, |frame| frame.track_focus(&self.quick_inputs.focus))
            .children(self.popover_title(input, centered, cx))
            .children(input.description.clone().filter(|text| !text.is_empty()).map(|text| div().px(px(16.)).pb(px(8.)).text_size(px(12.)).text_color(muted).child(text)))
            .children(self.popover_caption(input, field).map(|text| {
                let text = text.trim_end_matches([':', '.']).to_owned();
                div().debug_selector(|| "popover-caption".into()).h(px(CAPTION_HEIGHT)).px(px(LIST_INSET + ROW_INSET)).pt(px(3.)).truncate().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(muted).child(text)
            }))
            .when(look == Look::Models, |frame| frame.child(self.agent_bar(cx)))
            .when(input.kind != Kind::Widget, |frame| frame.child(head))
            .children(message.map(|message| self.popover_message_line(input, message.to_owned())))
            .when(input.kind != Kind::Widget, |frame| frame.child(self.quick_input_progress(input)))
            .children(self.branch_folder_title(input, cx))
            .children(list)
            .children((look == Look::Models).then(|| self.agent_effort_bar(cx)).flatten())
            .when(input.kind == Kind::Widget, |frame| frame.track_focus(&self.quick_inputs.focus).children(self.icon_picker_quick_widget(width, window, cx)))
            .into_any_element()
    }

    /// The title with the Back button before it, the step after it, and the title's other buttons at the end.
    fn popover_title(&self, input: &QuickInput, centered: bool, cx: &mut Context<Self>) -> Option<Div> {
        if !input.shows_title_bar() {
            return None;
        }
        let (back, others): (Vec<_>, Vec<_>) = input.buttons.iter().filter(|button| button.location.is_none_or(|location| location <= 1)).partition(|button| button.handle == -1);
        let left = if back.is_empty() { LIST_INSET + ROW_INSET } else { 10. };
        let foreground = self.foreground_or("quickInput.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let step = input.steps_text();
        let step = (!step.is_empty()).then(|| div().flex_none().h(px(17.)).px(px(7.)).rounded_full().flex().items_center().text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(muted).bg(Rgba { a: 0.09, ..foreground }).child(step));
        Some(
            div()
                .debug_selector(|| "popover-title".into())
                .flex()
                .items_center()
                .gap(px(6.))
                .h(px(TITLE_HEIGHT - 4.))
                .mb(px(4.))
                .pl(px(left))
                .pr(px(10.))
                .when(centered, |title| title.cursor_grab())
                .children(back.into_iter().map(|button| self.quick_input_button(button, 24., cx)))
                .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(input.title.clone().unwrap_or_default()))
                .children(step)
                .child(div().flex_1())
                .children(others.into_iter().map(|button| self.quick_input_button(button, 24., cx))),
        )
    }

    /// The input of a list without a field: it hears the keys and the input method, and draws nothing.
    fn popover_hidden_field(&self, input: &QuickInput, cx: &mut Context<Self>) -> Div {
        div().h(px(0.)).overflow_hidden().when(!input.hide_input, |field| field.child(self.input_text(InputId::QuickInput, InputLook { password: false, placeholder: None, focused: false }, cx)))
    }

    fn popover_large_field(&self, input: &QuickInput, over_list: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let line = color_mix(self.foreground_or("quickInput.foreground"), 0.13, self.color("quickInput.background"));
        self.popover_search(input, Some(("search", 20.)), window, cx)
            .debug_selector(|| "popover-field".into())
            .occlude()
            .cursor_text()
            .h(px(40.))
            .mx(px(8.))
            .px(px(8.))
            .gap(px(10.))
            .text_size(px(18.))
            .when(over_list, |field| field.mb(px(6.)).border_b_1().border_color(line))
    }

    fn popover_field(&self, input: &QuickInput, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let error = match input.severity {
            Severity::Error => self.theme.color("inputValidation.errorBorder"),
            Severity::Warning => self.theme.color("inputValidation.warningBorder"),
            _ => None,
        };
        let icon = (input.kind == Kind::QuickPick).then_some(("search", 14.));
        self.popover_search(input, icon, window, cx)
            .debug_selector(|| "popover-field".into())
            .occlude()
            .cursor_text()
            .mx(px(8.))
            .mb(px(6.))
            .h(px(32.))
            .gap(px(7.))
            .px(px(10.))
            .rounded(px(FIELD_RADIUS))
            .border_1()
            .border_color(match error {
                Some(color) => self.field_border(false, Some(color), color),
                None => self.theme.color("contrastBorder").unwrap_or(gpui::transparent_black().into()),
            })
            .bg(self.field_fill(true))
    }

    /// The prompt, or the validation message with the sign and the color of its severity.
    fn popover_message_line(&self, input: &QuickInput, message: String) -> Stateful<Div> {
        let muted = self.foreground_or("descriptionForeground");
        let shown = input.validation_message.as_deref().is_some_and(|text| !text.is_empty());
        let (icon, color) = match input.severity {
            Severity::Error if shown => (Some("error"), self.foreground_or("editorError.foreground")),
            Severity::Warning if shown => (Some("warning"), self.foreground_or("editorWarning.foreground")),
            Severity::Info if shown => (Some("info"), self.foreground_or("editorInfo.foreground")),
            _ => (None, muted),
        };
        let text = if icon.is_some() { self.foreground_or("quickInput.foreground") } else { muted };
        div()
            .id("popover-message")
            .debug_selector(|| "popover-message".into())
            .mx(px(LIST_INSET + ROW_INSET))
            .mb(px(6.))
            .flex()
            .items_start()
            .gap(px(6.))
            .text_size(px(12.))
            .line_height(px(17.))
            .text_color(text)
            .when(icon.is_some(), |line| line.role(Role::Alert))
            .children(icon.map(|icon| self.icon(icon, 17., 14., color)))
            .child(div().flex_1().min_w_0().child(message))
    }

    /// The icon, the text and Clear, without the look of a field.
    fn popover_search(&self, input: &QuickInput, icon: Option<(&str, f32)>, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let focused = self.quick_inputs.focus.is_focused(window) && !input.list_focused;
        let look = InputLook { password: input.password, placeholder: input.placeholder.clone(), focused };
        div()
            .flex_none()
            .flex()
            .items_center()
            .children(icon.map(|(icon, size)| self.icon(icon, size, size, muted)))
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
            .children(input.buttons.iter().filter(|button| matches!(button.location, Some(2 | 3))).map(|button| self.quick_input_button(button, 22., cx)))
    }

    pub(super) fn popover_row(&self, input: &QuickInput, look: Look, position: usize, index: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let row = &input.rows[index];
        let popover = input.popover.unwrap_or(Popover { look, anchor: None });
        let centered = self.popover_centered(popover, window, cx);
        if let Some(Glyph::Avatar(email)) = &row.item.glyph {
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
        let tones = Tones { text, muted, highlight, focused: focused.then_some(surface) };
        let content = match look {
            Look::Projects => self.project_choice(row, &tones, cx),
            Look::Quickly => self.quickly_choice(row, &tones),
            Look::Branches | Look::Menu | Look::Models => self.menu_choice(input, row, look, &tones),
        };
        let any_buttons = !row.item.buttons.is_empty() && (focused || hovered || row.item.buttons.iter().any(|button| button.always_visible));
        let buttons = any_buttons.then(|| self.popover_row_buttons(row, index, focused || hovered, text, cx));
        let many = input.can_select_many;
        let mark = if focused { text } else { self.foreground_or("textLink.foreground") };
        let check = (row.item.picked && !many).then(|| self.icon("check", 16., 14., mark));
        let checkbox = many.then(|| self.checkbox(row.checked, false).rounded(px(5.)).debug_selector(move || format!("quick-input-row-check-{position}")).when(!row.item.pickable, |check| check.opacity(0.4)));
        let keys = (!row.item.keybinding.is_empty()).then(|| self.popover_keys(&row.item.keybinding, &tones));
        let entry = div()
            .id(("popover-row", index))
            .debug_selector(move || format!("popover-row-{position}"))
            .role(Role::ListBoxOption)
            .aria_selected(if many { row.checked } else { focused || row.item.picked })
            .aria_label(row.item.aria_label.as_deref().map(str::to_owned).unwrap_or_else(|| super::quick_input_view::quick_pick_aria_label(row)))
            .relative()
            .w_full()
            .h(px(item_height(look, centered, row)))
            .px(px(if many { CHECK_INSET } else { ROW_INSET }))
            .flex()
            .items_center()
            .gap(px(10.))
            .rounded(px(ROW_RADIUS))
            .cursor_pointer()
            .text_color(text)
            .when(focused, |entry| entry.bg(surface).when_some(self.theme.color("contrastActiveBorder"), |entry, border| entry.border_1().border_color(border)))
            .when(!focused && hovered, |entry| entry.bg(self.color("list.hoverBackground")))
            .children(checkbox)
            .child(content)
            .children(keys)
            .children(check)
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
        let above = match (label.is_empty(), &row.header) {
            (true, _) => {
                let line = color_mix(self.foreground_or("quickInput.foreground"), 0.13, self.color("quickInput.background"));
                div().h(px(RULE_HEIGHT)).flex_none().flex().flex_col().justify_center().child(div().h(px(1.)).mx(px(9.)).when(position > 0, |rule| rule.bg(line)))
            }
            (false, header) => self.popover_heading(input, label, header.as_ref(), row.section, index, cx),
        };
        div().w_full().h(px(row_height(look, centered, row))).flex().flex_col().child(above).child(entry).into_any_element()
    }

    /// The name of a section, with its buttons while a row of it is active or under the pointer.
    fn popover_heading(&self, input: &QuickInput, label: &str, header: Option<&Header>, section: usize, index: usize, cx: &mut Context<Self>) -> Div {
        let mut letters = label.chars();
        let label: String = letters.next().into_iter().flat_map(char::to_uppercase).chain(letters).collect();
        let muted = self.foreground_or("descriptionForeground");
        let inside = [input.focused, self.quick_inputs.hovered].into_iter().flatten().any(|other| input.rows.get(other).is_some_and(|other| other.section == section));
        let buttons = header.filter(|_| inside).map(|header| {
            let handle = header.handle;
            div().flex().gap(px(2.)).children(header.buttons.iter().enumerate().map(|(position, button)| {
                self.icon(button.codicon.as_deref().unwrap_or("blank"), 20., 14., muted)
                    .id(("popover-heading-button", position))
                    .debug_selector(|| "quick-input-header-button".into())
                    .role(Role::Button)
                    .when_some(button.tooltip.clone(), |item, text| item.aria_label(text.clone()).relative().child(self.hover_target(format!("popover-heading-button-{index}-{position}"), HoverContent::Text(text), HoverOptions::quick_input())))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                    .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                        cx.stop_propagation();
                        workbench.with_current_quick_input(window, cx, |input| input.events.push(Event::TriggerItemButton(handle, position as i64, None)));
                    }))
            }))
        });
        div()
            .h(px(HEADING_HEIGHT))
            .flex_none()
            .flex()
            .items_end()
            .gap(px(6.))
            .pb(px(5.))
            .px(px(if input.can_select_many { CHECK_INSET } else { ROW_INSET }))
            .text_size(px(11.))
            .text_color(muted)
            .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(label))
            .children(header.and_then(|header| header.description.clone()).map(|text| div().min_w_0().truncate().child(text)))
            .child(div().flex_1())
            .children(buttons)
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

    /// The picture of a row: its own icon or file, else what stands for it.
    fn row_picture(&self, input: i64, row: &Row, label_icon: Option<&str>, size: f32, tones: &Tones) -> Option<AnyElement> {
        let item = &row.item;
        let box_of = |child: AnyElement| div().size(px(size)).flex_none().flex().items_center().justify_center().child(child).into_any_element();
        if let Some(image) = item.icon_path.as_ref().filter(|_| item.icon.is_none()) {
            let path = if self.theme.kind.is_light() { &image.light } else { &image.dark };
            return Some(box_of(gpui::img(path.clone()).size(px((size * 0.75).round())).into_any_element()));
        }
        if let Some(path) = &item.file_icon {
            let folder = item.folder_icon || item.root_folder_icon;
            if let Some(icon) = self.quick_input_file_icon_sized(path, folder, item.root_folder_icon, size, tones.muted) {
                return Some(box_of(icon));
            }
            return Some(self.icon_tile(if folder { "folder" } else { "file" }, self.tint_of("folder"), size, tones.text, tones.focused).into_any_element());
        }
        if let Some(language) = &item.language_icon {
            return Some(box_of(self.language_glyph(language, size, tones.text, tones.muted, tones.focused).into_any_element()));
        }
        let tile = |icon: &str, color: Option<Rgba>| match glyph::is_symbol_kind(icon) {
            true => glyph::symbol_tile(icon, size).into_any_element(),
            false => self.icon_tile(icon, color, size, tones.text, tones.focused).into_any_element(),
        };
        let own = item.icon_color.as_deref().and_then(|key| self.theme.color(key));
        if let Some(icon) = item.icon.as_deref().or(label_icon) {
            return Some(tile(icon, own.or_else(|| self.tint_of(icon))));
        }
        Some(match item.glyph.as_ref()? {
            Glyph::Icon(icon) => tile(icon, self.tint_of(icon)),
            Glyph::Command => {
                let Some(Owner::QuickAccess(picks)) = self.quick_inputs.owner(input) else { return None };
                let Some(Accept::Command { id, label }) = picks.get(item.handle as usize) else { return None };
                let icon = glyph::command_icon(id, label);
                tile(icon, self.tint_of(icon))
            }
            Glyph::Tinted(icon, key) => tile(icon, self.theme.color(key)),
            Glyph::Avatar(email) => self.avatar_circle(email, &item.label, size).into_any_element(),
            Glyph::Theme(id) => self.theme_swatches(id, size)?.into_any_element(),
        })
    }

    /// A name with its icon before it, and what it is after it or on a line under it.
    fn menu_choice(&self, input: &QuickInput, row: &Row, look: Look, tones: &Tones) -> Div {
        let item = &row.item;
        let (label_icon, name, highlights) = split_icon(&item.label, &row.label_highlights);
        // The title of the open folder has its path already. The list is not filtered there: no matches to move.
        let name = input.open_ref_folder().and_then(|folder| name.strip_prefix(folder)).map(str::to_owned).unwrap_or(name);
        let detail = item.detail.as_ref().filter(|detail| !detail.is_empty());
        let size = if detail.is_some() { 28. } else { 22. };
        let picture = self.row_picture(input.id, row, label_icon.as_deref(), size, tones);
        // The names stay in one column. The models of an agent have no pictures.
        let column = if input.shape.detail_letters > 0 { 28. } else { 22. };
        let picture = (input.shape.pictures || picture.is_some()).then(|| div().min_w(px(column)).flex_none().flex().justify_center().children(picture));
        let path_name = is_path(&name) && row.label_highlights.is_empty();
        let name = match name.contains("$(") {
            true => self.highlighted_label(&name, &highlights, tones.highlight, 16., tones.muted).overflow_hidden().whitespace_nowrap(),
            false => line_of(&name, &highlights, tones.highlight),
        };
        let name = name
            .debug_selector(|| "popover-name".into())
            .when(path_name, |name| name.text_ellipsis_middle())
            .when(detail.is_some(), |name| name.font_weight(FontWeight::MEDIUM))
            .when(item.strikethrough, |name| name.line_through())
            .when(item.italic, |name| name.italic());
        let description = item.description.as_ref().filter(|text| !text.is_empty());
        let current = look == Look::Branches && row.folder.is_none() && self.checked_out_branch().is_some_and(|branch| branch == super::islands::branch_name(&item.label));
        let favorite = (look == Look::Branches && input.favorite_ref(row)).then(|| self.icon("star-full", 14., 12., self.color("charts.yellow")));
        let opens = row.folder.is_some().then(|| self.icon("chevron-right", 16., 14., tones.muted));
        let badge = current.then(|| {
            let accent = self.foreground_or("textLink.foreground");
            div().flex_none().h(px(17.)).px(px(6.)).rounded_full().flex().items_center().text_size(px(10.5)).font_weight(FontWeight::MEDIUM).bg(Rgba { a: 0.18, ..accent }).text_color(accent).child("Current")
        });
        let small = |text: &String, highlights: &[Range<usize>]| match text.contains("$(") {
            true => self.highlighted_label(text, highlights, tones.highlight, 13., tones.muted).overflow_hidden().whitespace_nowrap(),
            false => line_of(text, highlights, tones.highlight).when(is_path(text) && highlights.is_empty(), |text| text.text_ellipsis_middle()),
        };
        let description = description.map(|text| {
            let line = small(text, &row.description_highlights).text_size(px(12.)).text_color(tones.muted).when(item.strikethrough, |text| text.line_through());
            // Values stand in a column at the end; a text follows the name and gives way to it.
            if input.shape.short_descriptions { line.flex_none() } else { line.flex_1().min_w(px(LEAST_DESCRIPTION)) }.debug_selector(|| "popover-description".into())
        });
        let values = input.shape.short_descriptions;
        let line = div().w_full().min_w_0().flex().items_center().gap(px(8.)).child(name.when(values && badge.is_none() && favorite.is_none(), |name| name.flex_1())).map(|line| {
            let marked = badge.is_some() || favorite.is_some();
            line.children(badge).children(favorite).when(values && marked, |line| line.child(div().flex_1()))
        }).children(description).children(opens);
        let detail = detail.map(|text| small(text, &row.detail_highlights).text_size(px(12.)).text_color(tones.muted));
        div().flex_1().min_w_0().flex().items_center().gap(px(10.)).children(picture).child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(line).children(detail))
    }

    /// The keys of a command, a quiet cap each, the chords apart.
    fn popover_keys(&self, chords: &[Vec<String>], tones: &Tones) -> Div {
        let fill = Rgba { a: 0.08, ..tones.text };
        let rim = self.theme.color("contrastBorder");
        let key = |label: &String| {
            let cap = div().h(px(19.)).min_w(px(19.)).px(px(5.)).flex().items_center().justify_center().rounded(px(5.)).bg(fill).text_size(px(11.5)).text_color(tones.muted);
            cap.when_some(rim, |cap, rim| cap.border_1().border_color(rim)).child(label.clone())
        };
        div().flex_none().flex().items_center().gap(px(8.)).children(chords.iter().map(|chord| div().flex().gap(px(3.)).children(chord.iter().map(key))))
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
                .child(div().w(px(if input.shape.detail_letters > 0 { 28. } else { 22. })).flex_none().flex().justify_center().child(self.icon("arrow-left", 16., 14., self.foreground_or("descriptionForeground"))))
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
        let line = div().flex_1().min_w_0().flex().items_center().gap(px(10.));
        let Some(path) = row.item.description.as_ref().filter(|path| !path.is_empty()) else {
            let icon = row.item.icon.as_deref().map(|icon| self.icon_tile(icon, self.tint_of(icon), 24., tones.text, tones.focused));
            return line.child(div().w(px(28.)).flex_none().flex().justify_center().children(icon)).child(line_of(&row.item.label, &row.label_highlights, tones.highlight).flex_1());
        };
        let badge = div().w(px(28.)).flex_none().flex().justify_center().child(self.project_badge(&row.item.label, row.item.id.as_deref().map(std::path::Path::new), 26., cx));
        let name = line_of(&row.item.label, &row.label_highlights, tones.highlight).font_weight(FontWeight::MEDIUM);
        // The end of a path tells two projects apart.
        let path = line_of(path, &row.description_highlights, tones.highlight).text_ellipsis_start().text_size(px(12.)).text_color(tones.muted);
        line.child(badge).child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(name).child(path))
    }

    /// Xcode's Open Quickly: a large icon, the name with the typed letters bright, and where it is.
    fn quickly_choice(&self, row: &Row, tones: &Tones) -> Div {
        let picture = match &row.item.file_icon {
            Some(path) => {
                let icon = self.quick_input_file_icon_sized(path, false, false, 30., tones.muted);
                div().size(px(30.)).flex_none().flex().items_center().justify_center().child(icon.unwrap_or_else(|| self.icon("file", 26., 24., tones.muted).into_any_element()))
            }
            None => glyph::symbol_tile(row.item.icon.as_deref().unwrap_or_default(), 28.).m(px(1.)),
        };
        let dim = if row.label_highlights.is_empty() { tones.text } else { color_mix(tones.text, 0.7, self.color("quickInput.background")) };
        let name = div()
            .flex()
            .items_center()
            .gap(px(7.))
            .text_size(px(14.5))
            .child(line_of(&row.item.label, &row.label_highlights, tones.text).text_color(dim).when(row.item.strikethrough, |name| name.line_through()))
            .children(row.item.description.clone().map(|container| div().min_w_0().truncate().text_size(px(12.)).text_color(tones.muted).child(container)));
        let place = row.item.detail.clone().map(|place| div().min_w_0().truncate().text_ellipsis_middle().text_size(px(12.)).text_color(tones.muted).child(place));
        div().flex_1().min_w_0().flex().items_center().gap(px(12.)).child(picture).child(div().flex_1().min_w_0().flex().flex_col().gap(px(2.)).child(name).children(place))
    }
}

/// What stands under the field: what is wrong, else what to type. Upstream adds which keys confirm and cancel.
fn popover_message(input: &QuickInput) -> Option<&str> {
    [&input.validation_message, &input.prompt].into_iter().flatten().map(String::as_str).find(|text| !text.is_empty())
}

#[cfg(test)]
mod window_tests;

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
