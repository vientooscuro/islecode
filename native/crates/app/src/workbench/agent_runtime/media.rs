//! Image transport only. Raw images never enter the workspace history or argv.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::cell::RefCell;

pub(in crate::workbench) type ImageAttachment = Arc<gpui::Image>;

#[derive(Default)]
pub(super) struct Media {
    /// Where the CLIs that read files find the pictures.
    folder: Option<PathBuf>,
    paths: RefCell<Vec<PathBuf>>,
    /// Pictures that came during the request, for the next step.
    added: RefCell<Vec<ImageAttachment>>,
    /// How many pictures the provider has. A kept chat gets each once.
    sent: std::cell::Cell<usize>,
}

impl Media {
    pub(super) fn prepare(provider: Provider, scratch: &Scratch, images: &[ImageAttachment]) -> Result<Self, String> {
        let mut media = Media::default();
        media.folder = matches!(provider, Provider::Codex | Provider::Cursor).then(|| scratch.0.clone());
        media.stage(images)?;
        Ok(media)
    }

    fn stage(&self, images: &[ImageAttachment]) -> Result<(), String> {
        let Some(folder) = &self.folder else { return Ok(()) };
        for image in images {
            let mut paths = self.paths.borrow_mut();
            let path = folder.join(format!("attachment-{}.{}", paths.len() + 1, image.format.extension()));
            let mut file = std::fs::File::create_new(&path).map_err(|_| "Could not stage the image.")?;
            paths.push(path);
            file.write_all(&image.bytes).map_err(|_| "Could not write the image.")?;
        }
        Ok(())
    }

    pub(super) fn add(&self, images: Vec<ImageAttachment>) -> Result<(), String> {
        self.stage(&images)?;
        self.added.borrow_mut().extend(images);
        Ok(())
    }

    /// The pictures the next request takes along.
    pub(super) fn images(&self, request: &Request) -> Vec<ImageAttachment> {
        let from = if request.persist { self.sent.get() } else { 0 };
        request.images.iter().chain(self.added.borrow().iter()).skip(from).cloned().collect()
    }

    /// Whether the next request has pictures. Ephemeral tool calls replay all of them on each step.
    pub(super) fn include(&self, request: &Request) -> bool {
        !self.images(request).is_empty()
    }

    /// The provider got them all.
    pub(super) fn done(&self, request: &Request) {
        self.sent.set(request.images.len() + self.added.borrow().len());
    }

    /// Codex and Cursor name the flag alike. Cursor's CLI reads the files itself, so its denied tools do not matter.
    pub(super) fn path_args(&self, cmd: &mut Command, persist: bool) {
        for path in self.paths.borrow().iter().skip(if persist { self.sent.get() } else { 0 }) {
            cmd.arg("--image").arg(path);
        }
    }
}

impl Drop for Media {
    fn drop(&mut self) {
        for path in self.paths.borrow().iter() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(super) fn claude_stdin(prompt: &str, images: &[ImageAttachment]) -> String {
    let mut content = Vec::with_capacity(images.len() + 1);
    for image in images {
        content.push(json!({"type":"image","source":{"type":"base64","media_type":image.format.mime_type(),"data":STANDARD.encode(&image.bytes)}}));
    }
    content.push(json!({"type":"text","text":prompt}));
    let mut line = json!({"type":"user","message":{"role":"user","content":content}}).to_string();
    line.push('\n');
    line
}

/// A message with its pictures as a chat completions API takes them.
pub(super) fn parts(prompt: &str, images: &[ImageAttachment]) -> Value {
    if images.is_empty() {
        return prompt.into();
    }
    let text = std::iter::once(json!({"type":"text","text":prompt}));
    let pictures = images.iter().map(|image| json!({"type":"image_url","image_url":{"url":format!("data:{};base64,{}", image.format.mime_type(), STANDARD.encode(&image.bytes))}}));
    text.chain(pictures).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_transport_is_private_and_cleans_up() {
        let scratch = Scratch::new(&format!("{:032x}", getrandom::u64().unwrap())).unwrap();
        let images = vec![Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![0, 1, 2]))];
        let media = Media::prepare(Provider::Codex, &scratch, &images).unwrap();
        let path = media.paths.borrow()[0].clone();
        assert_eq!(std::fs::read(&path).unwrap(), images[0].bytes);
        let mut cmd = Command::new("codex");
        media.path_args(&mut cmd, false);
        assert_eq!(cmd.get_args().next().unwrap(), "--image");
        drop(media);
        assert!(!path.exists());
        let line = claude_stdin("one\ntwo", &images);
        assert_eq!(line.lines().count(), 1);
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            v["message"]["content"][0]["source"],
            json!({"type":"base64","media_type":"image/png","data":"AAEC"})
        );
        assert_eq!(v["message"]["content"][1]["text"], "one\ntwo");
        assert_eq!(parts("one", &[]), json!("one"));
        assert_eq!(parts("one", &images), json!([{"type":"text","text":"one"}, {"type":"image_url","image_url":{"url":"data:image/png;base64,AAEC"}}]));
    }
}
