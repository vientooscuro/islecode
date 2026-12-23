//! Image transport only. Raw images never enter the workspace history or argv.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;

pub(in crate::workbench) type ImageAttachment = Arc<gpui::Image>;

#[derive(Default)]
pub(super) struct Media {
    paths: Vec<PathBuf>,
    sent: std::cell::Cell<bool>,
}

impl Media {
    pub(super) fn prepare(provider: Provider, scratch: &Scratch, images: &[ImageAttachment]) -> Result<Self, String> {
        let mut media = Media::default();
        if matches!(provider, Provider::Codex | Provider::Cursor) {
            for (index, image) in images.iter().enumerate() {
                let path = scratch.0.join(format!("attachment-{}.{}", index + 1, image.format.extension()));
                let mut file = std::fs::File::create_new(&path).map_err(|_| "Could not stage the image.")?;
                media.paths.push(path);
                file.write_all(&image.bytes).map_err(|_| "Could not write the image.")?;
            }
        }
        Ok(media)
    }

    pub(super) fn include(&self, request: &Request) -> bool {
        // Ephemeral tool calls replay the original prompt on each step.
        !request.images.is_empty() && (!request.persist || !self.sent.replace(true))
    }

    /// Codex and Cursor name the flag alike. Cursor's CLI reads the files itself, so its denied tools do not matter.
    pub(super) fn path_args(&self, cmd: &mut Command) {
        for path in &self.paths {
            cmd.arg("--image").arg(path);
        }
    }
}

impl Drop for Media {
    fn drop(&mut self) {
        for path in &self.paths {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_transport_is_private_and_cleans_up() {
        let scratch = Scratch::new(&format!("{:032x}", getrandom::u64().unwrap())).unwrap();
        let images = vec![Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![0, 1, 2]))];
        let media = Media::prepare(Provider::Codex, &scratch, &images).unwrap();
        let path = media.paths[0].clone();
        assert_eq!(std::fs::read(&path).unwrap(), images[0].bytes);
        let mut cmd = Command::new("codex");
        media.path_args(&mut cmd);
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
    }
}
