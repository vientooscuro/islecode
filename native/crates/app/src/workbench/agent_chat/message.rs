//! What a sent message shows: the person's own words and what went with them. The text a provider got stays whole in
//! `Turn::question`, because a resumed or replayed chat is compared with it.
use super::*;
use agent_runtime::ImageAttachment;
use gpui::{Asset, RenderImage};
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, collections::VecDeque, ops::Range};

/// The decoded thumbnails kept at once, more than a tall window shows.
const THUMBNAILS: usize = 48;
/// The pixels of a thumbnail, twice the points it is drawn at.
const THUMBNAIL_SIZE: (u32, u32) = (360, 280);

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub(super) enum Kind {
    File,
    Folder,
    Image,
    Text,
}

/// One attachment of a sent message.
#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
pub(super) struct Sent {
    pub kind: Kind,
    pub label: String,
    /// Its part of the question: the attached text or the path.
    pub text: Range<usize>,
    /// In memory only. A chat restored from the project storage names its images.
    #[serde(skip)]
    pub image: Option<ImageAttachment>,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(super) struct Sending {
    /// The question without its attachments. None is the whole question.
    pub own: Option<SharedString>,
    pub sent: Vec<Sent>,
}

impl Turn {
    pub(super) fn own(&self) -> &SharedString {
        self.sending.own.as_ref().unwrap_or(&self.question)
    }

    /// A message the CLI wrote itself, such as the end of a background task.
    pub(super) fn automatic(&self) -> bool {
        self.own().trim().is_empty() && self.sending.sent.is_empty() && !self.question.trim().is_empty()
    }
}

impl Sending {
    /// The length of the own words, which start the question of a message sent from here.
    pub(super) fn own_length(&self, question: &str) -> Option<usize> {
        self.own.as_ref().filter(|own| question.starts_with(own.as_ref())).map(|own| own.len())
    }

    /// The parts as stored. Storage from another version may name parts the question does not have.
    pub(super) fn restore(question: &str, own: Option<usize>, sent: Vec<Sent>) -> Self {
        let own = own.and_then(|length| question.get(..length)).map(|own| own.to_owned().into());
        let sent = if own.is_some() { sent.into_iter().filter(|item| question.get(item.text.clone()).is_some()).collect() } else { Vec::new() };
        Self { own, sent }
    }

    /// Splits a message of a provider log: the CLI's own blocks go, pasted text, files and images become attachments.
    pub(super) fn of_log(provider: Provider, question: &str, images: &[ImageAttachment]) -> Self {
        let mut sent: Vec<Sent> = images
            .iter()
            .enumerate()
            .map(|(index, image)| Sent {
                kind: Kind::Image,
                label: if images.len() == 1 { "Image".into() } else { format!("Image {}", index + 1) },
                text: 0..0,
                image: Some(image.clone()),
            })
            .collect();
        let mut kept = vec![0..question.len()];
        if provider == Provider::Codex {
            kept[0].start = codex_files(question, &mut sent);
        }
        for (tag, pasted) in [("system-reminder", false), ("task-notification", false), ("pasted_content", true)] {
            let mut next = Vec::with_capacity(kept.len());
            for mut part in kept {
                while let Some((block, inner)) = block(question, part.clone(), tag) {
                    if pasted {
                        let lines = question[inner.clone()].trim().lines().count();
                        let label = format!("Pasted Text · {lines} {}", if lines == 1 { "line" } else { "lines" });
                        sent.push(Sent { kind: Kind::Text, label, text: inner, image: None });
                    }
                    next.push(part.start..block.start);
                    part.start = block.end;
                }
                next.push(part);
            }
            kept = next;
        }
        if let Some(last) = kept.last_mut() {
            trailing_paths(question, last, &mut sent);
        }
        let own = kept.iter().map(|part| question[part.clone()].trim()).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
        if sent.is_empty() && own == question.trim() {
            return Self::default();
        }
        Self { own: Some(own.into()), sent }
    }
}

/// The first `<tag>` block of `within` that starts a line, and its content. One without an end, in a message that was
/// cut, runs to the end.
fn block(text: &str, within: Range<usize>, tag: &str) -> Option<(Range<usize>, Range<usize>)> {
    let (open, close) = (format!("<{tag}"), format!("</{tag}>"));
    let part = &text[within.clone()];
    let start = part.match_indices(&open).map(|(at, _)| at).find(|at| {
        let line = part[..*at].rfind('\n').map_or(0, |line| line + 1);
        part[line..*at].trim().is_empty() && part[at + open.len()..].starts_with(['>', ' '])
    })?;
    let inner = start + part[start..].find('>')? + 1;
    let end = part[inner..].find(&close).map_or(part.len(), |end| inner + end);
    let after = (end + close.len()).min(part.len());
    let at = within.start;
    Some((at + start..at + after, at + inner..at + end))
}

/// The files Codex lists before the request, and where the request starts.
fn codex_files(question: &str, sent: &mut Vec<Sent>) -> usize {
    const HEAD: &str = "# Files mentioned by the user:";
    const REQUEST: &str = "\n## My request";
    let start = question.len() - question.trim_start().len();
    if !question[start..].starts_with(HEAD) {
        return 0;
    }
    let Some(request) = question.find(REQUEST) else { return 0 };
    let mut at = start;
    for line in question[start..request].split_inclusive('\n') {
        if let Some((name, path)) = line.trim_end().strip_prefix("## ").and_then(|line| line.split_once(": ")) {
            let from = at + "## ".len() + name.len() + ": ".len();
            sent.push(Sent { kind: Kind::File, label: name.to_owned(), text: from..from + path.len(), image: None });
        }
        at += line.len();
    }
    let body = request + 1;
    body + question[body..].find('\n').map_or(question.len() - body, |line| line + 1)
}

/// The paths `Session::compose` puts after the words.
fn trailing_paths(question: &str, part: &mut Range<usize>, sent: &mut Vec<Sent>) {
    let from = sent.len();
    loop {
        let text = question[part.clone()].trim_end();
        let Some(at) = text.rfind("\n\n") else { break };
        let line = &text[at + 2..];
        let (kind, path) = match (line.strip_prefix(FILE), line.strip_prefix(FOLDER)) {
            (Some(path), _) => (Kind::File, path),
            (_, Some(path)) => (Kind::Folder, path),
            _ => break,
        };
        if path.is_empty() || path.contains('\n') {
            break;
        }
        let end = part.start + text.len();
        let label = path.rsplit(['/', '\\']).find(|name| !name.is_empty()).unwrap_or(path).to_owned();
        sent.push(Sent { kind, label, text: end - path.len()..end, image: None });
        part.end = part.start + at;
    }
    sent[from..].reverse();
}

const FILE: &str = "Attached file: ";
const FOLDER: &str = "Attached folder: ";

impl Session {
    pub(super) fn question(&self) -> Result<String, String> {
        self.compose().map(|(question, _)| question)
    }

    /// The text the provider gets, and what of it the chat shows as attachments.
    pub(super) fn compose(&self) -> Result<(String, Sending), String> {
        let own = mention::words(&self.input.value).trim_end();
        if own.trim().is_empty() {
            return Err("Type a message before sending.".into());
        }
        let mut text = own.to_owned();
        let mut sent = Vec::with_capacity(self.attachments.len());
        for attachment in &self.attachments {
            text.push_str("\n\n");
            match attachment.path {
                Some(PathKind::File) => text.push_str(FILE),
                Some(PathKind::Folder) => text.push_str(FOLDER),
                None => {
                    text.push_str(&attachment.label);
                    text.push('\n');
                }
            }
            let start = text.len();
            text.push_str(&attachment.text);
            let kind = match (attachment.path, &attachment.image) {
                (Some(PathKind::File), _) => Kind::File,
                (Some(PathKind::Folder), _) => Kind::Folder,
                (None, Some(_)) => Kind::Image,
                (None, None) => Kind::Text,
            };
            sent.push(Sent { kind, label: attachment.label.clone(), text: start..text.len(), image: attachment.image.as_ref().and_then(|image| image.preview.clone()) });
        }
        if text.len() > LIMIT {
            return Err("Shorten the message or remove context to fit 64 KiB.".into());
        }
        let own = (!sent.is_empty()).then(|| own.to_owned().into());
        Ok((text, Sending { own, sent }))
    }
}

/// A picture of the transcript, decoded off the main thread to the size it is drawn at.
struct Thumbnail;

impl Asset for Thumbnail {
    type Source = ImageAttachment;
    type Output = Option<Arc<RenderImage>>;
    fn load(source: Self::Source, _: &mut gpui::App) -> impl Future<Output = Self::Output> + Send + 'static {
        async move { super::media::thumbnail(&source, THUMBNAIL_SIZE) }
    }
}

/// The images drawn last, first the newest. It drops the pixels of the others.
#[derive(Default)]
pub(super) struct Thumbnails(RefCell<VecDeque<ImageAttachment>>);

impl Thumbnails {
    pub(super) fn get(&self, image: &ImageAttachment, window: &mut Window, cx: &mut gpui::App) -> Option<Arc<RenderImage>> {
        let mut drawn = self.0.borrow_mut();
        let known = drawn.iter().position(|item| item.id == image.id).and_then(|index| drawn.remove(index));
        drawn.push_front(known.unwrap_or_else(|| image.clone()));
        while drawn.len() > THUMBNAILS {
            let Some(old) = drawn.pop_back() else { break };
            if let Some(Some(pixels)) = cx.fetch_asset::<Thumbnail>(&old) {
                cx.drop_image(pixels, Some(window));
            }
            cx.remove_asset::<Thumbnail>(&old);
        }
        window.use_asset::<Thumbnail>(image, cx).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts<'a>(question: &'a str, sending: &'a Sending) -> Vec<(Kind, &'a str, &'a str)> {
        sending.sent.iter().map(|item| (item.kind, item.label.as_str(), &question[item.text.clone()])).collect()
    }

    #[test]
    fn a_composed_message_keeps_its_words_apart_from_its_attachments() {
        let mut session = Session::new(Provider::Claude);
        session.input.set_value("Почини это \n".into());
        assert_eq!(session.compose().unwrap(), ("Почини это".into(), Sending::default()));
        session.attach("Terminal · zsh".into(), "error: 1\n\nerror: 2".into(), vec![]);
        session.attachments.push(ContextItem { image: None, path: Some(PathKind::Folder), label: "App".into(), text: "/work/App".into(), roots: vec![] });
        let (question, sending) = session.compose().unwrap();
        assert_eq!(question, "Почини это\n\nTerminal · zsh\nerror: 1\n\nerror: 2\n\nAttached folder: /work/App");
        assert_eq!(sending.own.as_deref(), Some("Почини это"));
        assert_eq!(parts(&question, &sending), [(Kind::Text, "Terminal · zsh", "error: 1\n\nerror: 2"), (Kind::Folder, "App", "/work/App")]);

        let restored = Sending::restore(&question, sending.own_length(&question), sending.sent.clone());
        assert_eq!(restored, sending);
        assert_eq!(Sending::restore("П", Some(1), sending.sent.clone()), Sending::default(), "a cut inside a letter");
        assert!(Sending::restore("Почини", Some(12), sending.sent).sent.is_empty(), "parts past the end");
    }

    #[test]
    fn a_logged_message_shows_pasted_text_files_and_images_as_attachments() {
        let picture: ImageAttachment = Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![1]));
        let question = "<system-reminder>\nnot from the user\n</system-reminder>\nСмотри\n<pasted_content id=\"1\">\none\ntwo\n</pasted_content>\nи почини\n\nAttached file: /work/a b.swift\n\nAttached folder: /work/App";
        let sending = Sending::of_log(Provider::Claude, question, std::slice::from_ref(&picture));
        assert_eq!(sending.own.as_deref(), Some("Смотри\nи почини"));
        assert_eq!(
            parts(question, &sending),
            [
                (Kind::Image, "Image", ""),
                (Kind::Text, "Pasted Text · 2 lines", "\none\ntwo\n"),
                (Kind::File, "a b.swift", "/work/a b.swift"),
                (Kind::Folder, "App", "/work/App"),
            ]
        );

        let codex = "# Files mentioned by the user:\n\n## a.png: /tmp/a.png\n\n## My request for Codex:\nExplain\nit";
        let sending = Sending::of_log(Provider::Codex, codex, &[]);
        assert_eq!(sending.own.as_deref(), Some("Explain\nit"));
        assert_eq!(parts(codex, &sending), [(Kind::File, "a.png", "/tmp/a.png")]);
    }

    #[test]
    fn a_plain_logged_message_stays_whole_and_the_cli_s_own_is_automatic() {
        for plain in ["Fix it", "What is <system-reminder> for?", "See\n\nAttached file: a\nand more", "<pasted_contents>"] {
            assert_eq!(Sending::of_log(Provider::Claude, plain, &[]), Sending::default(), "{plain}");
        }
        let turn = |question: &str| Turn { question: question.to_owned().into(), sending: Sending::of_log(Provider::Claude, question, &[]), ..Default::default() };
        assert!(turn("<task-notification>\n<status>completed</status>\n</task-notification>").automatic());
        assert!(turn("<system-reminder>cut…").automatic(), "a block without its end");
        assert!(!turn("Fix it").automatic() && !Turn::default().automatic());
    }
}
