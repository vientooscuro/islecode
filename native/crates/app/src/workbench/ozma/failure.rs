//! The page of a tab without a view: what happened in plain words, what the server said and what
//! can be done about it. A view that waits for its values shows its form here.
use super::{
    Phase, View, Workbench,
    chrome::label,
    design::{self, FieldLook as _, Typeset as _},
};
use gpui::{AnyElement, Context, Role, Window, div, prelude::*, px};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Cause {
    #[default]
    Unknown,
    Offline,
    SignedOut,
    Denied,
    Missing,
    Refused,
}

impl Cause {
    pub fn of(data: &Value) -> Self {
        match data["status"].as_u64() {
            Some(401) => Self::SignedOut,
            Some(403) => Self::Denied,
            Some(404) => Self::Missing,
            Some(_) => Self::Refused,
            None if data["offline"] == true => Self::Offline,
            None => Self::Unknown,
        }
    }

    /// An icon, a title and the next step.
    fn words(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Unknown => ("warning", "View Unavailable", "The view could not be loaded. Try again."),
            Self::Offline => ("debug-disconnect", "Server Not Reached", "Check your network and the address of the connection, then try again."),
            Self::SignedOut => ("key", "Sign-In Needed", "The server no longer accepts this sign-in. Disconnect the database, connect again and reopen the view."),
            Self::Denied => ("lock", "No Access to This View", "Your account may not read it. An administrator of this Ozma instance can give you access."),
            Self::Missing => ("search-stop", "View Not Found", "It may have been renamed or deleted. Refresh the Database list to see the current views."),
            Self::Refused => ("error", "The View Could Not Run", "The server refused its query. Check the code of the view and the values of its filters."),
        }
    }
}

impl View {
    fn disconnected(&self) -> bool {
        matches!(self.phase, Phase::Closed)
    }
}

impl Workbench {
    /// A tab outlives its connection. Its view opens again in a new tab, over a new login if needed.
    pub(super) fn ozma_reopen_button(&self, view: &View, primary: bool, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (schema, name) = view.named().filter(|_| view.disconnected() && view.parent.is_none() && !view.dirty() && !view.origin.connection.is_empty())?;
        let target = json!({"connection":view.origin.connection,"schema":schema,"name":name,"args":view.route.args});
        let tab = view.tab;
        Some(self.ozma_button("ozma-reopen", label("Open Again"), primary, cx, move |wb, window, cx| {
            drop(wb.execute_command("rscode.databases.openView", vec![target.clone()], window, cx));
            let index = wb.editors.editors.iter().position(|editor| super::TabId::of(editor) == Some(tab));
            drop(wb.close_editors(index.into_iter().collect(), window, cx));
        }))
    }

    pub(super) fn ozma_unavailable(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let content = div().flex().flex_col().flex_1().min_h_0().min_w_0().items_center();
        if let Some(activity) = view.activity() {
            return content.justify_center().child(self.ozma_loading(activity, true)).into_any_element();
        }
        let form = self.ozma_argument_card(view, window, cx);
        let asking = form.is_some();
        let gone = view.disconnected();
        let live = !gone && (asking || view.show_controls());
        let known = view.arguments_at(0).filter(|_| live);
        let (icon, title, advice) = if asking {
            ("filter", "Set Filters to Open This View", known.map(|args| args.wanted()).unwrap_or_default())
        } else if gone {
            ("debug-disconnect", "Disconnected", label("The connection of this tab was closed. Unsaved values are not kept."))
        } else {
            let (icon, title, advice) = view.failure.words();
            (icon, title, label(advice))
        };
        let offset = view.route.query.offset;
        let mut actions = div().flex().flex_wrap().justify_center().items_center().gap(px(design::SMALL));
        if !asking && known.is_some() {
            actions = actions.child(self.ozma_button("ozma-set-filters", label("Set Filters"), true, cx, |wb, window, cx| wb.ozma_open_filters(0, window, cx)));
        }
        if !asking && live {
            actions = actions.child(self.ozma_button("ozma-retry", label("Try Again"), known.is_none(), cx, move |wb, _, cx| wb.ozma_page(0, offset, None, cx)));
        }
        if live && view.offers_closed_source() {
            actions = actions.child(self.ozma_button("ozma-edit-source", label("Edit Source"), false, cx, |wb, window, cx| {
                // The form gives the reply channel back first and keeps what was typed.
                wb.ozma_dismiss_filters(false, window, cx);
                if let Some(ticket) = wb.ozma.as_ref().map(View::button_ticket) {
                    wb.ozma_edit_source(ticket, 0, cx);
                }
            }));
        }
        actions = actions.children(self.ozma_reopen_button(view, true, cx));
        let message = (!gone && !view.status.is_empty()).then(|| view.status.clone());
        let note = |message: Option<String>| {
            message.map(|message| {
                        div()
                            .w_full()
                            .flex_none()
                            .card_look(&p)
                            .when(asking, |d| d.border_color(gpui::transparent_black()).bg(gpui::transparent_black()))
                            .child(
                                div()
                                    .id("ozma-status")
                                    .debug_selector(|| "ozma-status".into())
                                    .max_h(px(140.))
                                    .overflow_y_scroll()
                                    .px(px(design::EDGE))
                                    .py(px(design::SMALL))
                                    .type_size(design::CAPTION)
                                    .text_color(p.muted)
                                    .when(asking, |d| d.text_center())
                                    .child(message),
                            )
            })
        };
        content
            .id("ozma-unavailable")
            .debug_selector(|| "ozma-unavailable".into())
            .role(Role::Status)
            .overflow_y_scroll()
            .px(px(design::EDGE))
            .pb(px(design::WIDE))
            .child(
                // Auto margins keep the top of a tall page in reach, unlike centered content.
                div()
                    .my_auto()
                    .flex()
                    .flex_col()
                    .flex_none()
                    .items_center()
                    .gap(px(design::EDGE))
                    .max_w(px(480.))
                    .w_full()
                    .child(
                        div()
                            .size(px(48.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .bg(p.raised())
                            .child(self.icon(icon, 24., 22., if asking { p.link } else { p.text })),
                    )
                    .child(div().text_center().font_weight(design::STRONG).type_size(design::TITLE).child(label(title)))
                    .child(div().text_center().text_color(p.muted).child(advice))
                    .when(!asking, |d| d.children(note(message.clone())))
                    .children(form)
                    .child(actions)
                    // Below the form, the server's words are a detail and not the task.
                    .when(asking, |d| d.children(note(message))),
            )
            .into_any_element()
    }
}
