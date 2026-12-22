use super::super::{ActionKind, FIELDS, IGNORE, InputId, InputLook, NAME, SymbolForm, Workbench};
use super::Control;
use gpui::{
    AnyElement, ClickEvent, Context, Div, FontWeight, MouseButton, MouseDownEvent, Role, SharedString, Stateful, Toggled,
    Window, div, prelude::*, px, uniform_list,
};

pub(super) const ACTION_HEIGHT: f32 = 68.;
const LABEL: f32 = 74.;
const GAP: f32 = 7.;

impl Workbench {
    fn symbol_button(
        &self, control: Control, selector: impl Into<SharedString>, title: impl Into<SharedString>, cx: &Context<Self>,
    ) -> Stateful<Div> {
        let selector = selector.into();
        let active = self.debug_view.navigator.form.as_ref().is_some_and(|form| form.active == control);
        let hover = self.color(match control {
            Control::Save => "button.hoverBackground",
            Control::Cancel | Control::Add => "button.secondaryHoverBackground",
            _ => "toolbar.hoverBackground",
        });
        let text = matches!(control, Control::Save | Control::Cancel | Control::Add | Control::Delete);
        div()
            .id(selector.clone())
            .debug_selector(move || selector.to_string())
            .role(Role::Button)
            .aria_label(title)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .h(px(24.))
            .gap(px(5.))
            .px(px(if text { self.button_padding(6., 24.) } else { 6. }))
            .whitespace_nowrap()
            .rounded(px(if text { self.button_radius(6.) } else { 6. }))
            .border_1()
            .border_color(if active { self.color("focusBorder") } else { Default::default() })
            .when(active, |button| button.aria_active_descendant())
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |wb, event: &ClickEvent, window, cx| {
                cx.stop_propagation();
                wb.activate_symbol_control(control, event.position(), window, cx);
            }))
    }

    fn symbol_toggle(
        &self, control: Control, key: &'static str, text: &'static str, checked: bool, cx: &Context<Self>,
    ) -> Stateful<Div> {
        self.symbol_button(control, key, text, cx)
            .role(Role::CheckBox)
            .aria_toggled(if checked { Toggled::True } else { Toggled::False })
            .px(px(2.))
            .child(self.checkbox(checked, false))
            .child(text)
    }

    fn symbol_input(
        &self, index: usize, label: &str, placeholder: &str, form: &SymbolForm, window: &Window, cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let field = &form.fields[index];
        let focused = field.focus.is_focused(window);
        let input = self.input_text(InputId::Symbolic(index), InputLook { password: false, placeholder: Some(placeholder.into()), focused }, cx);
        div()
            .id(("isle-symbol-field", index))
            .debug_selector(move || format!("isle-symbol-{index}"))
            .role(Role::TextInput)
            .aria_label(label.to_owned())
            .when(window.is_a11y_active(), |field_box| field_box.aria_value(field.input.value.clone()))
            .flex()
            .min_w_0()
            .items_center()
            .h(px(26.))
            .px(px(7.))
            .border_1()
            .rounded(px(6.))
            .border_color(self.color(if focused { "focusBorder" } else { "input.border" }))
            .bg(self.color("input.background"))
            .text_color(self.foreground_or("input.foreground"))
            .when(index == IGNORE, |field| field.w(px(60.)))
            .when(index != IGNORE, |field| field.flex_1())
            .child(div().flex_1().min_w_0().flex().h(px(18.)).child(input))
            .on_mouse_down(MouseButton::Left, cx.listener(move |wb, _, window, cx| {
                wb.focus_symbol_control(Control::Input(index), window, cx);
            }))
    }

    fn symbol_label(&self, label: &'static str) -> Div {
        div().w(px(LABEL)).flex_none().text_right().text_color(self.foreground_or("descriptionForeground")).child(label)
    }

    fn symbol_fields(&self, form: &SymbolForm, window: &Window, cx: &mut Context<Self>) -> Vec<Div> {
        let muted = self.foreground_or("descriptionForeground");
        FIELDS.iter().enumerate().map(|(index, &(label, placeholder))| {
            let input = self.symbol_input(index, label, placeholder, form, window, cx);
            let row = div().flex().flex_none().items_center().gap(px(GAP)).child(self.symbol_label(label)).child(input);
            if index == NAME {
                return div().flex_none().flex().flex_col().gap(px(2.)).child(row)
                    .child(div().pl(px(LABEL + GAP)).text_color(muted).text_size(px(11.)).child("Names cannot contain spaces or start with a number."));
            }
            if index != IGNORE {
                return row;
            }
            let mut stepper = div().flex().flex_none().flex_col().rounded(px(5.)).bg(self.color("input.background"));
            for (up, key, title, icon) in [
                (true, "isle-ignore-up", "Increase Ignore Count", "chevron-up"),
                (false, "isle-ignore-down", "Decrease Ignore Count", "chevron-down"),
            ] {
                stepper = stepper.child(self.symbol_button(Control::Step(up), key, title, cx)
                    .h(px(13.)).w(px(21.)).px_0().child(self.icon(icon, 12., 12., muted)));
            }
            row.child(stepper).child(div().min_w_0().text_color(muted).child("times before stopping"))
        }).collect()
    }

    fn symbol_action_row(&self, row: usize, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(form) = self.debug_view.navigator.form.as_ref() else { return div().into_any_element() };
        let index = FIELDS.len() + row;
        let Some(field) = form.fields.get(index) else { return div().into_any_element() };
        let Some(kind) = field.action else { return div().into_any_element() };
        let muted = self.foreground_or("descriptionForeground");
        let dropdown = self.symbol_button(Control::Kind(index), format!("isle-action-kind-{row}"), kind.title(), cx)
            .bg(self.color("toolbar.hoverBackground"))
            .child(kind.title()).child(self.icon("chevron-down", 12., 12., muted));
        let mut header = div().flex().items_center().gap(px(3.))
            .child(div().w(px(18.)).text_color(muted).text_size(px(11.)).child((row + 1).to_string()))
            .child(dropdown)
            .child(div().flex_1());
        for (control, key, title, icon, shown) in [
            (Control::Move(index, false), "up", "Move Action Up", "arrow-up", row > 0),
            (Control::Move(index, true), "down", "Move Action Down", "arrow-down", index + 1 < form.fields.len()),
            (Control::Remove(index), "remove", "Remove Action", "remove", true),
        ] {
            if shown {
                header = header.child(self.symbol_button(control, format!("isle-action-{key}-{row}"), title, cx)
                    .w(px(22.)).px_0().child(self.icon(icon, 14., 14., muted)));
            }
        }
        let value = if kind == ActionKind::Sound {
            self.symbol_button(Control::Sound(index), format!("isle-action-sound-{row}"), format!("Sound, {}", field.input.value), cx)
                .w_full().bg(self.color("input.background")).justify_start()
                .child(self.icon("unmute", 14., 14., muted))
                .child(field.input.value.clone()).child(div().flex_1()).child(self.icon("chevron-down", 12., 12., muted))
        } else {
            let hint = match kind {
                ActionKind::Log => "%B name    %H hit count    %T thread ID",
                ActionKind::DebuggerCommand => "LLDB command, e.g. frame variable",
                ActionKind::Evaluate => "Expression in the stopped frame",
                ActionKind::Pause => "0.001 to 60",
                ActionKind::AppleScript | ActionKind::ShellScript => "Single line · Confirm each run",
                ActionKind::Sound => unreachable!(),
            };
            self.symbol_input(index, kind.title(), hint, form, window, cx)
        };
        let input = div().flex().items_center().gap(px(7.)).child(value)
            .when(kind == ActionKind::Pause, |row| row.child(div().text_color(muted).child("seconds")));
        div().id(("isle-symbol-action", row)).role(Role::ListItem).aria_label(format!("Action {}, {}", row + 1, kind.title()))
            .w_full().h(px(ACTION_HEIGHT)).pr(px(8.)).pt(px(4.)).border_t_1().border_color(self.color("panel.border"))
            .flex().flex_col().gap(px(4.)).child(header).child(input).into_any_element()
    }

    fn symbol_actions(&self, form: &SymbolForm, height: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let count = form.fields.len() - FIELDS.len();
        let list = uniform_list("isle-symbol-action-list", count, cx.processor(|wb, range: std::ops::Range<usize>, window, cx| {
            range.map(|row| wb.symbol_action_row(row, window, cx)).collect::<Vec<_>>()
        })).track_scroll(&form.actions_scroll).size_full();
        let handle = form.actions_scroll.0.borrow().base_handle.clone();
        div().id("isle-symbol-actions").debug_selector(|| "isle-symbol-actions".into())
            .role(Role::List).aria_label("Breakpoint Actions")
            .relative().flex_none().w_full().h(px(height))
            .child(list).child(self.scrollable_layer("isle-symbol-actions-scroll", &handle, cx))
    }

    pub(in crate::workbench) fn symbol_form(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let navigator = &self.debug_view.navigator;
        let form = navigator.form.as_ref()?;
        let viewport = window.viewport_size();
        let (vw, vh) = (f32::from(viewport.width), f32::from(viewport.height));
        let width = (vw - 24.).clamp(250., 484.);
        let actions = form.fields.len() - FIELDS.len();
        let visible = ((vh - 368.) / ACTION_HEIGHT).floor().clamp(1., 4.) as usize;
        let list_height = (actions.min(visible) as f32) * ACTION_HEIGHT;
        let natural = 340. + list_height + if actions > 0 { GAP } else { 0. } + if form.error.is_some() { 44. } else { 0. };
        let height = natural.min((vh - 24.).max(130.));
        let (left, top) = navigator.anchor.map(|anchor| {
            let (x, y) = (f32::from(anchor.x), f32::from(anchor.y));
            (x - width * 0.5, if y + height + 20. <= vh { y + 8. } else { y - height - 8. })
        }).unwrap_or(((vw - width) * 0.5, (vh - height) * 0.5));
        let left = left.min(vw - width - 12.).max(12.);
        let top = top.min(vh - height - 12.).max(12.);
        let mut edge = self.foreground_or("widget.border");
        edge.a *= 0.28;
        let enable = self.symbol_toggle(Control::Enable, "isle-enable-symbol", "Enable Symbolic Breakpoint", form.enabled, cx);
        let resume = self.symbol_toggle(Control::Resume, "isle-symbol-resume", "Automatically Continue After Evaluating Actions", form.resume, cx);
        let add = self.symbol_button(Control::Add, "isle-symbol-add-action", "Add Action", cx)
            .bg(self.color("button.secondaryBackground")).text_color(self.foreground_or("button.secondaryForeground"))
            .child(self.icon("add", 14., 14., self.foreground_or("button.secondaryForeground")))
            .child("Add Action");
        let body = div().id("isle-symbol-fields").flex().flex_col().gap(px(GAP)).pr(px(5.))
            .children(self.symbol_fields(form, window, cx))
            .child(div().flex().flex_none().items_center().gap(px(GAP)).child(self.symbol_label("Action")).child(add))
            .when(actions > 0, |body| body.child(self.symbol_actions(form, list_height, cx)))
            .child(div().flex().flex_none().items_center().gap(px(GAP))
                .when(width >= 416., |row| row.child(self.symbol_label("Options"))).child(resume));
        let buttons = div().flex_none().flex().items_center().gap(px(7.))
            .when(form.original.is_some(), |row| row.child(self.symbol_button(Control::Delete, "isle-delete-symbol", "Delete", cx)
                .text_color(self.foreground_or("errorForeground")).child("Delete")))
            .child(div().flex_1())
            .child(self.symbol_button(Control::Cancel, "isle-dismiss-symbol", "Cancel", cx).px(px(12.))
                .bg(self.color("button.secondaryBackground")).text_color(self.foreground_or("button.secondaryForeground"))
                .child("Cancel"))
            .child(self.symbol_button(Control::Save, "isle-save-symbol", "Save", cx).px(px(15.))
                .bg(self.color("button.background")).text_color(self.foreground_or("button.foreground"))
                .child("Save"));
        let card = div()
            .id("isle-breakpoint-form").debug_selector(|| "isle-breakpoint-form".into())
            .role(Role::Dialog).aria_label("Symbolic Breakpoint").track_focus(&form.buttons)
            .absolute().left(px(left)).top(px(top)).w(px(width)).h(px(height))
            .rounded(px(14.)).shadow_lg().border_1().border_color(self.theme.color("contrastBorder").unwrap_or(edge))
            .bg(self.color("editorWidget.background")).text_color(self.foreground_or("editorWidget.foreground"))
            .text_size(px(12.)).line_height(px(18.)).p(px(14.)).flex().flex_col().gap(px(8.))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(div().flex_none().flex().child(enable.font_weight(FontWeight::SEMIBOLD)))
            .child(self.dom_scrollable("isle-symbol-scroll", Some(&form.scroll), body, cx).flex_1())
            .when_some(form.error.as_ref(), |card, error| card.child(div().flex_none().text_color(self.foreground_or("errorForeground")).child(error.clone())))
            .child(buttons);
        Some(div().id("isle-symbol-block").absolute().inset_0().occlude()
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                wb.close_symbol_form(window, cx);
            }))
            .child(card)
            .into_any_element())
    }
}
