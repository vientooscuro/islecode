//! Pictures of a message. They go out as they are but for their metadata, whatever their size: the provider knows what it
//! takes. The window draws a small copy. Reading, cleaning and scaling run off the UI thread.
use super::*;
use agent_runtime::ImageAttachment;
use image::ImageDecoder;
use std::io::{Cursor, Read};

mod clean;

/// The pictures of one message.
pub(super) const MOST: usize = 20;
/// The pixels of a provider log's picture and of a copy scaled for a provider.
const SCALED: u32 = 2048;
const SCALED_BYTES: usize = 4 * 1024 * 1024;
/// A picture up to this size is its own preview.
const PREVIEW: u32 = 1600;
const PREVIEW_BYTES: usize = 1024 * 1024;
/// The memory for the pixels of a picture that is scaled. A larger one goes out without a preview.
const PIXELS: u64 = 1024 * 1024 * 1024;
const LOGGED: usize = 12 * 1024 * 1024;
const UNSUITABLE_IMAGE: &str = "Select a regular image in a trusted workspace folder without links or private paths.";
const DAMAGED: &str = "This picture is damaged. Save it anew, for example as a PNG.";
const BAD_IMAGE: &str = "This is no picture that can be sent. Choose a PNG, JPEG, GIF or WebP file.";

/// The files the picker offers and a drop attaches as pictures.
pub(super) const EXTENSIONS: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff"];

/// A picture as it goes to the provider, and the copy the window draws.
#[derive(Clone)]
pub(in crate::workbench) struct Picture {
    pub full: ImageAttachment,
    /// None where the pixels cannot be read here, which does not say that the provider cannot.
    pub preview: Option<ImageAttachment>,
}

#[cfg(test)]
impl From<ImageAttachment> for Picture {
    fn from(image: ImageAttachment) -> Self {
        Self { full: image.clone(), preview: Some(image) }
    }
}

/// Reads a picture of any size. The formats the providers know keep their bytes, others become PNG.
pub(super) fn read(bytes: Vec<u8>) -> Result<Picture, &'static str> {
    let format = image::guess_format(&bytes).map_err(|_| BAD_IMAGE)?;
    let native = match format {
        image::ImageFormat::Png => gpui::ImageFormat::Png,
        image::ImageFormat::Jpeg => gpui::ImageFormat::Jpeg,
        image::ImageFormat::Gif => gpui::ImageFormat::Gif,
        image::ImageFormat::WebP => gpui::ImageFormat::Webp,
        _ => {
            let (picture, _) = pixels(&bytes).ok_or(BAD_IMAGE)?;
            let mut png = Cursor::new(Vec::new());
            picture.write_to(&mut png, image::ImageFormat::Png).map_err(|_| BAD_IMAGE)?;
            return read(png.into_inner());
        }
    };
    let (width, height) = image::ImageReader::with_format(Cursor::new(&bytes), format).into_dimensions().map_err(|_| BAD_IMAGE)?;
    if width == 0 || height == 0 {
        return Err(BAD_IMAGE);
    }
    let Some(clean) = clean::without_metadata(format, &bytes) else {
        // The file does not add up, so its notes cannot be found. The pixels alone go, where they can be read.
        let (picture, _) = pixels(&bytes).ok_or(DAMAGED)?;
        let mut png = Cursor::new(Vec::new());
        picture.write_to(&mut png, image::ImageFormat::Png).map_err(|_| DAMAGED)?;
        return read(png.into_inner());
    };
    drop(bytes);
    let full = Arc::new(gpui::Image::from_bytes(native, clean));
    let small = width.max(height) <= PREVIEW && full.bytes.len() <= PREVIEW_BYTES;
    let preview = match pixels(&full.bytes) {
        Some((_, false)) if small => Some(full.clone()),
        Some((picture, _)) => scaled(&picture, PREVIEW, PREVIEW_BYTES, true),
        None => None,
    };
    Ok(Picture { full, preview })
}

/// The picture as it stands, and whether its bytes hold it turned.
fn pixels(bytes: &[u8]) -> Option<(image::DynamicImage, bool)> {
    pixels_within(bytes, PIXELS)
}

fn pixels_within(bytes: &[u8], most: u64) -> Option<(image::DynamicImage, bool)> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(most);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    // The reader checks this in `decode` alone, which knows no orientation.
    if decoder.total_bytes() > most {
        return None;
    }
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut picture = image::DynamicImage::from_decoder(decoder).ok()?;
    picture.apply_orientation(orientation);
    Some((picture, orientation != image::metadata::Orientation::NoTransforms))
}

/// A copy of at most `side` pixels, as PNG where that is wanted and fits in `limit` bytes, else as JPEG.
fn scaled(picture: &image::DynamicImage, side: u32, limit: usize, png: bool) -> Option<ImageAttachment> {
    let scaled = if picture.width().max(picture.height()) > side { &picture.thumbnail(side, side) } else { picture };
    if png {
        let mut bytes = Cursor::new(Vec::new());
        scaled.write_to(&mut bytes, image::ImageFormat::Png).ok()?;
        if bytes.position() <= limit as u64 {
            return Some(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, bytes.into_inner())));
        }
    }
    let rgb = scaled.to_rgb8();
    [90, 70, 45].into_iter().find_map(|quality| {
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality).encode_image(&rgb).ok()?;
        (bytes.len() <= limit).then(|| Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Jpeg, bytes)))
    })
}

/// The copy for a provider that refused the picture as it is.
pub(super) fn smaller(image: &ImageAttachment) -> Option<ImageAttachment> {
    scaled(&pixels(&image.bytes)?.0, SCALED, SCALED_BYTES, image.format != gpui::ImageFormat::Jpeg)
}

/// An image of a provider log, still encoded. Its header is checked before anything decodes it.
pub(super) fn logged(data: &str) -> Option<ImageAttachment> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if data.len() > LOGGED {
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

/// The whole of a file that starts as a picture does. Another one is refused by its first bytes.
fn load(mut file: std::fs::File) -> Result<Picture, &'static str> {
    let mut bytes = Vec::new();
    file.by_ref().take(64).read_to_end(&mut bytes).map_err(|_| BAD_IMAGE)?;
    image::guess_format(&bytes).map_err(|_| BAD_IMAGE)?;
    bytes.reserve(file.metadata().map_or(0, |metadata| metadata.len() as usize));
    file.read_to_end(&mut bytes).map_err(|_| BAD_IMAGE)?;
    read(bytes)
}

/// An image the person dropped from outside the workspace: any regular file but a link, which hides what it names.
fn read_dropped(path: &Path) -> Result<Picture, &'static str> {
    // Before the open, which would wait for a writer on a named pipe.
    if !std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file()) {
        return Err(BAD_IMAGE);
    }
    load(std::fs::File::open(path).map_err(|_| BAD_IMAGE)?)
}

fn read_image(root: &Path, path: &Path) -> Result<Picture, &'static str> {
    let relative = path.strip_prefix(root).map_err(|_| UNSUITABLE_IMAGE)?;
    load(super::super::agent_tree::checked_file(root, relative).ok().flatten().ok_or(UNSUITABLE_IMAGE)?)
}

impl Workbench {
    pub(super) fn pick_agent_image(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.agent_pick(
            "Attach Image",
            vec![
                ("Workspace Image...".into(), "PNG, JPEG, GIF or WebP of any size".into(), false),
                ("Image From Clipboard".into(), "The picture you copied".into(), true),
            ],
            window,
            cx,
            |wb, clipboard, window, cx| {
                if clipboard {
                    if !cx.read_from_clipboard().is_some_and(|item| wb.paste_agent_files(&item, window, cx)) {
                        wb.agent_chat.active_mut().notice = Some("Copy an image to the clipboard first.".into());
                    }
                    return;
                }
                let origin = wb.agent_chat.active().generation.clone();
                let dialog = wb.show_open_dialog(
                    crate::file_dialog::FileDialog {
                        title: Some("Attach Workspace Image".into()),
                        filters: vec![("Images".into(), EXTENSIONS.map(str::to_owned).into())],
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

    fn attach_agent_clipboard_images(&mut self, images: Vec<Vec<u8>>, cx: &mut Context<Self>) {
        let (count, roots) = (images.len(), self.workspace_folders());
        self.collect_agent_images(count, roots, move || images.into_iter().map(|bytes| ("Clipboard Image".to_owned(), read(bytes))).collect(), cx);
    }

    /// Pictures and files of the clipboard, as a drop on the chat attaches them. False where it holds only text.
    pub(in crate::workbench) fn paste_agent_files(&mut self, item: &gpui::ClipboardItem, window: &mut Window, cx: &mut Context<Self>) -> bool {
        // The file manager adds the names of the files as text and sometimes their icon as a picture.
        let files: Vec<PathBuf> = item.entries().iter().filter_map(|entry| if let gpui::ClipboardEntry::ExternalPaths(paths) = entry { Some(paths.paths()) } else { None }).flatten().cloned().collect();
        if !files.is_empty() {
            self.attach_dropped_paths(&files, window, cx);
            return true;
        }
        // An office program adds a picture of the text it copies. The words are what is meant.
        if item.text().is_some_and(|text| !text.trim().is_empty()) {
            return false;
        }
        let images: Vec<Vec<u8>> = item.entries().iter().filter_map(|entry| if let gpui::ClipboardEntry::Image(image) = entry { Some(image.bytes.clone()) } else { None }).collect();
        if images.is_empty() {
            return false;
        }
        self.attach_agent_clipboard_images(images, cx);
        true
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
        read: impl FnOnce() -> Result<Picture, &'static str> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        self.collect_agent_images(1, roots, move || vec![(label, read())], cx);
    }

    /// Attaches the `count` images `read` gives; one that cannot be read leaves the others and shows why.
    fn collect_agent_images(
        &mut self,
        count: usize,
        roots: Vec<PathBuf>,
        read: impl FnOnce() -> Vec<(String, Result<Picture, &'static str>)> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        let trusted = self.workspace_trust.is_trusted() && roots.iter().all(|r| self.agent_root_trusted(r));
        let session = self.agent_chat.active_mut();
        if !session.available() {
            return;
        }
        if !trusted || session.attachments.iter().filter(|a| a.image.is_some()).count() + count > MOST {
            session.notice = Some(
                if trusted {
                    "Attach at most 20 images per message."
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
                                image.full.format.mime_type(),
                                image.full.bytes.len()
                            );
                            session.attach_picture(label, text, image, roots.clone());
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
    fn encoded(width: u32, height: u32, format: image::ImageFormat, noise: bool) -> Vec<u8> {
        let mut seed = 1u32;
        let mut next = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            if noise { (seed >> 24) as u8 } else { 200 }
        };
        let picture = image::RgbImage::from_fn(width, height, |_, _| image::Rgb([next(), next(), next()]));
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(picture).write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    fn size(image: &ImageAttachment) -> (u32, u32) {
        let picture = image::load_from_memory(&image.bytes).unwrap();
        (picture.width(), picture.height())
    }

    #[test]
    fn a_picture_of_any_size_keeps_its_bytes_and_has_a_small_preview() {
        // Over the 12 MiB of earlier versions.
        let source = encoded(3000, 1600, image::ImageFormat::Png, true);
        assert!(source.len() > 12 * 1024 * 1024);
        let picture = read(source.clone()).unwrap();
        assert!(picture.full.bytes == source);
        let preview = picture.preview.unwrap();
        assert!(preview.bytes.len() <= PREVIEW_BYTES && size(&preview).0 == PREVIEW);
        let copy = smaller(&picture.full).unwrap();
        assert!(copy.bytes.len() <= SCALED_BYTES && size(&copy).0 == SCALED);
        // A small one is its own preview.
        let small = read(encoded(40, 30, image::ImageFormat::WebP, false)).unwrap();
        assert!(Arc::ptr_eq(&small.full, small.preview.as_ref().unwrap()));
    }

    #[test]
    fn other_formats_become_png_and_what_is_no_picture_is_refused() {
        for format in [image::ImageFormat::Bmp, image::ImageFormat::Tiff] {
            let picture = read(encoded(40, 30, format, true)).unwrap();
            assert_eq!((picture.full.format, size(&picture.full)), (gpui::ImageFormat::Png, (40, 30)));
        }
        assert!(read(b"ordinary text".to_vec()).is_err() && read(Vec::new()).is_err());
    }

    #[test]
    fn a_damaged_picture_is_refused_and_a_huge_one_goes_out_without_a_preview() {
        let whole = encoded(400, 300, image::ImageFormat::Png, true);
        assert_eq!(read(whole[..3000].to_vec()).err(), Some(DAMAGED));
        // A header that promises 60000 x 60000 pixels costs no memory.
        let mut lie = whole;
        lie[16..24].copy_from_slice(&[0, 0, 0xEA, 0x60, 0, 0, 0xEA, 0x60]);
        let checksum = crc(&lie[12..29]);
        lie[29..33].copy_from_slice(&checksum.to_be_bytes());
        assert!(read(lie).unwrap().preview.is_none());
        let whole = encoded(400, 300, image::ImageFormat::Png, false);
        assert!(pixels_within(&whole, 400 * 300 * 3).is_some() && pixels_within(&whole, 400 * 300 * 3 - 1).is_none());
    }

    fn crc(bytes: &[u8]) -> u32 {
        !bytes.iter().fold(!0u32, |crc, byte| (0..8).fold(crc ^ u32::from(*byte), |crc, _| if crc & 1 == 1 { crc >> 1 ^ 0xEDB8_8320 } else { crc >> 1 }))
    }
}
