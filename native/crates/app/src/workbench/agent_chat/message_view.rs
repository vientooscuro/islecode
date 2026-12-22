//! The user's side of the transcript: the words in a bubble at the right edge, the attachments above it.
use super::message::{Kind, Sent};
use super::*;
use gpui::{AnyElement, Div, Role};

/// The largest thumbnail in points.
const PICTURE: (f32, f32) = (180., 140.);

impl Workbench {
    pub(super) fn agent_automatic(&self, index: usize, turn: &Turn, cx: &mut Context<Self>) -> Div {
        let text = turn.question.clone();
        div().w_full().flex().justify_center().child(
            div()
                .id(("agents-automatic", index))
                .debug_selector(move || format!("agents-automatic-{index}"))
                .role(Role::Button)
                .aria_label("Automatic Message")
                .cursor_pointer()
                .text_size(px(12.))
                .text_color(self.foreground_or("descriptionForeground"))
                .child("Automatic Message")
                .on_click(cx.listener(move |wb, _, _, cx| {
                    wb.agent_chat.active_mut().detail = Some(Attachment { label: "Automatic Message".into(), text: text.clone(), ..Default::default() });
                    cx.notify();
                })),
        )
    }

    pub(super) fn agent_sent(&self, turn: usize, at: usize, item: &Sent, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let picture = item.image.as_ref().map(|image| self.agent_chat.thumbnails.get(image, window, cx));
        let foreground = self.foreground_or("foreground");
        let id = SharedString::from(format!("agents-sent-{turn}-{at}"));
        let selector = id.to_string();
        let label = SharedString::from(item.label.clone());
        let frame = |element: Div| {
            element.id(id.clone()).debug_selector(move || selector).role(Role::Button).aria_label(label.clone()).cursor_pointer().on_click(cx.listener(move |wb, _, _, cx| {
                wb.show_agent_sent(turn, at);
                cx.notify();
            }))
        };
        if let Some(picture) = picture {
            let border = self.color("panel.border");
            let tile = frame(div()).flex_none().rounded(px(self.ui_radius(8.))).overflow_hidden().border_1().border_color(border);
            return match picture {
                Some(picture) => {
                    let size = picture.size(0);
                    let (width, height) = (size.width.0 as f32 / 2., size.height.0 as f32 / 2.);
                    let scale = (PICTURE.0 / width).min(PICTURE.1 / height).min(1.);
                    tile.child(gpui::img(picture).w(px(width * scale)).h(px(height * scale)).rounded(px(self.ui_radius(7.)))).into_any_element()
                }
                None => tile.w(px(96.)).h(px(72.)).flex().items_center().justify_center().child(self.icon("file-media", 24., 18., foreground)).into_any_element(),
            };
        }
        let icon = match item.kind {
            Kind::File => self.agent_path_icon(&item.label, PathKind::File, foreground),
            Kind::Folder => self.agent_path_icon(&item.label, PathKind::Folder, foreground),
            Kind::Image => self.icon("file-media", 18., 14., foreground),
            Kind::Text => self.agent_context_icon(&item.label, foreground),
        };
        let chip = self.agent_chip().gap_1().pr(px(8.)).child(icon).child(div().min_w_0().max_w(px(220.)).truncate().text_ellipsis_middle().child(item.label.clone()));
        frame(chip).into_any_element()
    }

    fn show_agent_sent(&mut self, turn: usize, at: usize) {
        let session = self.agent_chat.active_mut();
        let Some(turn) = session.turns.get(turn) else { return };
        let Some(item) = turn.sending.sent.get(at) else { return };
        session.detail = Some(Attachment {
            label: item.label.clone(),
            text: turn.question.get(item.text.clone()).unwrap_or_default().trim_matches('\n').to_owned().into(),
            image: item.image.clone(),
            ..Default::default()
        });
    }
}
