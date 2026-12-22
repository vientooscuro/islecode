//! Explicit, bounded snapshots. Decoding and metadata removal run off the UI thread.
use super::*;
use agent_runtime::ImageAttachment;
use std::io::{Cursor, Read};

const SOURCE_LIMIT: usize = 12 * 1024 * 1024;
const IMAGE_LIMIT: usize = 4 * 1024 * 1024;
const UNSUITABLE_IMAGE: &str = "Select a regular image in a trusted workspace folder without links or private paths.";
const BAD_IMAGE: &str = "Choose a PNG or JPEG up to 12 MiB and 24 megapixels.";

pub(super) fn decode(bytes: Vec<u8>) -> Result<ImageAttachment, &'static str> {
    if bytes.len() > SOURCE_LIMIT {
        return Err(BAD_IMAGE);
    }
    let format = image::guess_format(&bytes).map_err(|_| BAD_IMAGE)?;
    if !matches!(format, image::ImageFormat::Png | image::ImageFormat::Jpeg) {
        return Err(BAD_IMAGE);
    }
    let (w, h) = image::ImageReader::with_format(Cursor::new(&bytes), format)
        .into_dimensions()
        .map_err(|_| BAD_IMAGE)?;
    if w == 0 || h == 0 || w.max(h) > 16384 || w.saturating_mul(h) > 24_000_000 {
        return Err(BAD_IMAGE);
    }
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(192 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader.decode().map_err(|_| BAD_IMAGE)?;
    let scaled = if w.max(h) > 2048 { decoded.thumbnail(2048, 2048) } else { decoded };
    let mut output = Cursor::new(Vec::new());
    if format == image::ImageFormat::Png {
        scaled.write_to(&mut output, format).map_err(|_| BAD_IMAGE)?;
        if output.position() <= IMAGE_LIMIT as u64 {
            return Ok(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, output.into_inner())));
        }
    }
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90)
        .encode_image(&scaled.to_rgb8())
        .map_err(|_| BAD_IMAGE)?;
    if jpeg.len() > IMAGE_LIMIT {
        return Err("Choose a smaller image.");
    }
    Ok(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Jpeg, jpeg)))
}

/// An image of a provider log, still encoded. Its header is checked before anything decodes it.
pub(super) fn logged(data: &str) -> Option<ImageAttachment> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if data.len() > SOURCE_LIMIT {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    let format = image::guess_format(&bytes).ok()?;
    let native = match format {
        image::ImageFormat::Png => gpui::ImageFormat::Png,
        image::ImageFormat::Jpeg => gpui::ImageFormat::Jpeg,
        image::ImageFormat::Gif => gpui::ImageFormat::Gif,
        image::ImageFormat::WebP => gpui::ImageFormat::Webp,
        _ => return None,
    };
    let (w, h) = image::ImageReader::with_format(Cursor::new(&bytes), format).into_dimensions().ok()?;
    let fits = w != 0 && h != 0 && w.max(h) <= 16384 && w.saturating_mul(h) <= 24_000_000;
    fits.then(|| Arc::new(gpui::Image::from_bytes(native, bytes)))
}

/// The picture scaled down to `size` pixels, for GPUI.
pub(super) fn thumbnail(source: &gpui::Image, size: (u32, u32)) -> Option<Arc<gpui::RenderImage>> {
    let mut reader = image::ImageReader::new(Cursor::new(&source.bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(192 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader.decode().ok()?;
    let scaled = if decoded.width() > size.0 || decoded.height() > size.1 { decoded.thumbnail(size.0, size.1) } else { decoded };
    let mut pixels = scaled.into_rgba8();
    // GPUI takes BGRA.
    for pixel in pixels.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(gpui::RenderImage::new([image::Frame::new(pixels)])))
}

/// An image the person dropped from outside the workspace: any regular file but a link, which hides what it names.
fn read_dropped(path: &Path) -> Result<ImageAttachment, &'static str> {
    // Before the open, which would wait for a writer on a named pipe.
    if !std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() <= SOURCE_LIMIT as u64) {
        return Err(BAD_IMAGE);
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path).and_then(|file| file.take(SOURCE_LIMIT as u64 + 1).read_to_end(&mut bytes)).map_err(|_| BAD_IMAGE)?;
    decode(bytes)
}

fn read_image(root: &Path, path: &Path) -> Result<ImageAttachment, &'static str> {
    let error = UNSUITABLE_IMAGE;
    let relative = path.strip_prefix(root).map_err(|_| error)?;
    let file = super::super::agent_tree::checked_file(root, relative).ok().flatten().ok_or(error)?;
    if file.metadata().map_err(|_| error)?.len() > SOURCE_LIMIT as u64 {
        return Err(BAD_IMAGE);
    }
    let mut bytes = Vec::new();
    file.take(SOURCE_LIMIT as u64 + 1).read_to_end(&mut bytes).map_err(|_| error)?;
    decode(bytes)
}

impl Workbench {
    pub(super) fn pick_agent_image(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.agent_pick(
            "Attach Image",
            vec![
                ("Workspace Image...".into(), "PNG or JPEG".into(), false),
                ("Image From Clipboard".into(), "PNG or JPEG".into(), true),
            ],
            window,
            cx,
            |wb, clipboard, _, cx| {
                if clipboard {
                    if let Some(bytes) = cx.read_from_clipboard().and_then(|item| {
                        item.into_entries().find_map(|entry| match entry {
                            gpui::ClipboardEntry::Image(image) => Some(image.bytes),
                            _ => None,
                        })
                    }) {
                        wb.attach_agent_clipboard_image(bytes, cx);
                    } else {
                        wb.agent_chat.active_mut().notice = Some("Copy an image to the clipboard first.".into());
                    }
                    return;
                }
                let origin = wb.agent_chat.active().generation.clone();
                let dialog = wb.show_open_dialog(
                    crate::file_dialog::FileDialog {
                        title: Some("Attach Workspace Image".into()),
                        filters: vec![("Images".into(), vec!["png".into(), "jpg".into(), "jpeg".into()])],
                        files: true,
                        default_path: wb.workspace_folders().into_iter().next(),
                        ..Default::default()
                    },
                    cx,
                );
                cx.spawn(async move |wb, cx| {
                    let Some(path) = dialog.await.ok().and_then(|paths| paths.into_iter().next()) else {
                        return;
                    };
                    let _ = wb.update(cx, |wb, cx| {
                        if !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                            return;
                        }
                        let Some(root) = wb.agent_file_root(&path) else {
                            wb.agent_chat.active_mut().notice = Some("Choose an image in a trusted workspace folder.".into());
                            cx.notify();
                            return;
                        };
                        let name = path.file_name().unwrap_or_default().to_string_lossy();
                        wb.collect_agent_image(format!("Image · {name}"), vec![root.clone()], move || read_image(&root, &path), cx);
                    });
                })
                .detach();
            },
        );
    }

    pub(in crate::workbench) fn attach_agent_clipboard_image(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) {
        self.collect_agent_image("Clipboard Image".into(), self.workspace_folders(), move || decode(bytes), cx);
    }

    pub(super) fn attach_dropped_images(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        if !session.available() {
            session.notice = Some("Wait for the current request before attaching images.".into());
            return cx.notify();
        }
        // Inside a workspace folder the rules of the image picker hold; the root follows the attachment's trust.
        let images: Vec<(PathBuf, bool, Option<PathBuf>)> = paths
            .into_iter()
            .map(|path| {
                let inside = self.workspace().is_some_and(|workspace| workspace.folder_of(&path).is_some());
                let root = self.agent_file_root(&path);
                (path, inside, root)
            })
            .collect();
        let mut roots: Vec<PathBuf> = images.iter().filter_map(|(.., root)| root.clone()).collect();
        roots.sort_unstable();
        roots.dedup();
        let count = images.len();
        let read = move || {
            let image = |(path, inside, root): &(PathBuf, bool, Option<PathBuf>)| {
                let read = match root {
                    Some(root) => read_image(root, path),
                    None if *inside => Err(UNSUITABLE_IMAGE),
                    None => read_dropped(path),
                };
                (format!("Image · {}", path.file_name().unwrap_or_default().to_string_lossy()), read)
            };
            images.iter().map(image).collect()
        };
        self.collect_agent_images(count, roots, read, cx);
    }

    fn collect_agent_image(
        &mut self,
        label: String,
        roots: Vec<PathBuf>,
        read: impl FnOnce() -> Result<ImageAttachment, &'static str> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        self.collect_agent_images(1, roots, move || vec![(label, read())], cx);
    }

    /// Attaches the `count` images `read` gives; one that cannot be read leaves the others and shows why.
    fn collect_agent_images(
        &mut self,
        count: usize,
        roots: Vec<PathBuf>,
        read: impl FnOnce() -> Vec<(String, Result<ImageAttachment, &'static str>)> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        let trusted = self.workspace_trust.is_trusted() && roots.iter().all(|r| self.agent_root_trusted(r));
        let session = self.agent_chat.active_mut();
        if !session.available() {
            return;
        }
        if !trusted || session.attachments.iter().filter(|a| a.image.is_some()).count() + count > 4 {
            session.notice = Some(
                if trusted {
                    "Attach at most four images per message."
                } else {
                    "Trust the workspace before attaching images."
                }
                .into(),
            );
            cx.notify();
            return;
        }
        let origin = session.generation.clone();
        session.loading = true;
        let task = cx.background_spawn(async move { read() });
        cx.spawn(async move |wb, cx| {
            let result = task.await;
            let _ = wb.update(cx, |wb, cx| {
                let trusted = wb.workspace_trust.is_trusted() && roots.iter().all(|r| wb.agent_root_trusted(r));
                let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                    return;
                };
                session.loading = false;
                let mut failed = None;
                for (label, result) in result {
                    match result {
                        Ok(image) if trusted => {
                            let text = format!(
                                "[{} · {} bytes · image attached to this message only]",
                                image.format.mime_type(),
                                image.bytes.len()
                            );
                            let count = session.attachments.len();
                            session.attach(label, text, roots.clone());
                            match session.attachments.get_mut(count) {
                                Some(item) => item.image = Some(image),
                                None => failed = session.notice.take(),
                            }
                        }
                        Ok(_) => failed = Some("Workspace trust changed. Image discarded.".into()),
                        Err(error) => failed = Some(error.into()),
                    }
                }
                if failed.is_some() {
                    session.notice = failed;
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    #[cfg(target_os = "macos")]
    pub(super) fn dictate_agent_prompt(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let origin = self.agent_chat.active().generation.clone();
        self.focus_agent_chat(window, cx);
        cx.on_next_frame(window, move |wb, window, cx| {
            if !Self::owns_window_focus(window, cx)
                || !wb.agent_chat.input_focus.is_focused(window)
                || !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation)
            {
                return;
            }
            let started = objc2::MainThreadMarker::new()
                .and_then(|mtm| objc2_app_kit::NSApplication::sharedApplication(mtm).mainMenu())
                .is_some_and(|menu| start_dictation(&menu));
            wb.agent_chat.active_mut().notice = Some(
                if started {
                    "Dictate your message, then review it before sending."
                } else {
                    "Use the Dictation shortcut set in System Settings > Keyboard > Dictation. Review the text before sending."
                }
                .into(),
            );
            cx.notify();
        });
    }
}

#[cfg(target_os = "macos")]
fn start_dictation(menu: &objc2_app_kit::NSMenu) -> bool {
    for i in 0..menu.numberOfItems() {
        let Some(item) = menu.itemAtIndex(i) else { continue };
        if item.isHidden() || !item.isEnabled() {
            continue;
        }
        // AppKit adds and localizes this item. Dispatch it only if the system supplied it.
        if item
            .action()
            .is_some_and(|action| matches!(action.name().to_bytes(), b"startDictation:" | b"_startDictation:" | b"startDictationFromMenu:"))
        {
            menu.performActionForItemAtIndex(i);
            return true;
        }
        if let Some(sub) = item.submenu()
            && start_dictation(&sub)
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn image_snapshot_validates_and_scales_pixels() {
        assert!(decode(b"ordinary text".to_vec()).is_err());
        let source = image::DynamicImage::new_rgb8(2200, 100);
        for format in [image::ImageFormat::Png, image::ImageFormat::Jpeg] {
            let mut bytes = Cursor::new(Vec::new());
            source.write_to(&mut bytes, format).unwrap();
            let attachment = decode(bytes.into_inner()).unwrap();
            let decoded = image::load_from_memory(&attachment.bytes).unwrap();
            assert_eq!(decoded.width(), 2048);
            assert!(decoded.height() > 0);
        }
    }
}
