use crate::workbench::ozma::{media, pictures::MAX_SOURCE};

fn clipboard_source(image: gpui::Image) -> Result<String, &'static str> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use gpui::ImageFormat;
    use std::io::Cursor;
    let (media_type, format) = match image.format {
        ImageFormat::Png => ("png", image::ImageFormat::Png),
        ImageFormat::Jpeg => ("jpeg", image::ImageFormat::Jpeg),
        ImageFormat::Gif => ("gif", image::ImageFormat::Gif),
        ImageFormat::Webp => ("webp", image::ImageFormat::WebP),
        ImageFormat::Bmp => ("png", image::ImageFormat::Bmp),
        ImageFormat::Tiff => ("png", image::ImageFormat::Tiff),
        _ => return Err("Paste a PNG, JPEG, GIF, WebP, BMP or TIFF image."),
    };
    let reader = media::bounded_raster(image.bytes, format).ok_or("Use a valid image up to 4 megapixels and 4096 pixels per side.")?;
    let bytes = if matches!(image.format, ImageFormat::Bmp | ImageFormat::Tiff) {
        let mut png = Cursor::new(Vec::new());
        reader
            .decode()
            .map_err(|_| "Could not decode this image.")?
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|_| "Could not convert this image.")?;
        png.into_inner()
    } else {
        reader.into_inner().into_inner()
    };
    let mut data = format!("data:image/{media_type};base64,");
    if data.len() + bytes.len().div_ceil(3) * 4 > MAX_SOURCE {
        return Err("Embedded images can contain up to 4 MiB of encoded data.");
    }
    STANDARD.encode_string(bytes, &mut data);
    Ok(data)
}

impl super::Workbench {
    pub(super) fn paste_ozma_picture(&mut self, image: &gpui::Image, cx: &mut gpui::Context<Self>) {
        if image.bytes.len() > 16 * 1024 * 1024 {
            return self.ozma_error("This image is too large to embed.", cx);
        }
        let Some(view) = self.ozma.as_ref() else { return };
        let Some(note) = view.text_edit.as_ref().and_then(|e| e.note.as_ref()) else { return };
        let tab = view.tab;
        let target = note.editor.paste_target(&view.input.input);
        let session = std::rc::Rc::downgrade(&note.session);
        let image = image.clone();
        let source = cx.background_executor().spawn(async move { clipboard_source(image) });
        cx.spawn(async move |wb, cx| {
            let result = source.await;
            let _ = wb.update(cx, |wb, cx| wb.with_ozma_tab(tab, |wb| {
                let Some(view) = wb.ozma.as_mut().filter(|v| v.visible()) else { return };
                let Some(note) = view
                    .text_edit
                    .as_mut()
                    .and_then(|e| e.note.as_mut())
                    .filter(|n| session.ptr_eq(&std::rc::Rc::downgrade(&n.session)))
                else {
                    return;
                };
                if !wb.workspace_trust.is_trusted() || view.input.view.marked.is_some() || !target(&note.editor, &view.input.input) {
                    return wb.ozma_error("The field changed while the image was loading. Paste it again.", cx);
                }
                let url = match result {
                    Ok(data) => data,
                    Err(message) => return wb.ozma_error(message, cx),
                };
                view.status.clear();
                if note.visual() {
                    if !note.editor.insert_image(&mut view.input.input, url) {
                        return wb.ozma_error("Place the cursor outside a code block to insert an image.", cx);
                    }
                    view.input.view.reveal_caret();
                    cx.notify();
                } else {
                    wb.edit_ozma_input(|input| input.insert_separate(None, &format!("![Image]({url})")), cx);
                }
            }));
        })
        .detach();
    }
}
