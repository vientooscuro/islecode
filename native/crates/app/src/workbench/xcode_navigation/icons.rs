//! Product and destination glyphs. The cached artwork is a small raster owned by this
//! window. Neither the shared key context nor a quick pick carries workspace file paths.

use std::collections::VecDeque;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures::channel::oneshot;
use gpui::{App, Div, Image, ImageFormat, Rgba, div, img, prelude::*, px, rgb, svg};
use serde_json::{Value, json};

use super::Workbench;
use crate::commands::Outcome;

#[derive(Default)]
pub(super) struct AppIcons {
    images: VecDeque<(String, Arc<Image>)>,
}

fn read_icon(root: &Path, path: &Path) -> Option<(String, Arc<Image>)> {
    const MAX_BYTES: u64 = 2 * 1024 * 1024;
    let path = path.canonicalize().ok()?;
    if !path.starts_with(root.canonicalize().ok()?)
        || !path.extension()?.eq_ignore_ascii_case("png")
        || path.parent()?.extension()? != "appiconset"
        || path.parent()?.parent()?.extension()? != "xcassets"
    {
        return None;
    }
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let (w, h) = image::ImageReader::with_format(Cursor::new(&bytes), image::ImageFormat::Png)
        .into_dimensions()
        .ok()?;
    if w == 0 || h != w || w > 1448 {
        return None;
    }
    let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .ok()?
        .thumbnail(64, 64);
    let mut small = Cursor::new(Vec::new());
    image.write_to(&mut small, image::ImageFormat::Png).ok()?;
    let image = Arc::new(Image::from_bytes(ImageFormat::Png, small.into_inner()));
    Some((image.id().to_string(), image))
}

impl Workbench {
    pub(super) fn register_xcode_app_icon(&mut self) {
        self.commands
            .register("_islecode.xcode.appIcon", |wb, args, _, cx| {
                if !wb.workspace_trust.is_trusted() {
                    return Outcome::done();
                }
                let Some(file) = args
                    .first()
                    .and_then(|arg| arg["path"].as_str())
                    .map(PathBuf::from)
                else {
                    return Outcome::done();
                };
                let Some(root) = wb
                    .workspace()
                    .and_then(|workspace| {
                        workspace
                            .folders
                            .iter()
                            .filter_map(|folder| folder.local_path())
                            .find(|path| file.starts_with(path))
                    })
                    .map(Path::to_owned)
                else {
                    return Outcome::done();
                };
                let (send, receive) = oneshot::channel();
                let load = cx
                    .background_executor()
                    .spawn(async move { read_icon(&root, &file) });
                cx.spawn(async move |wb, cx| {
                    let mut key = Value::Null;
                    if let Some((id, image)) = load.await {
                        let _ = wb.update(cx, |wb, cx| {
                            if !wb.workspace_trust.is_trusted() {
                                return;
                            }
                            let cache = &mut wb.xcode_navigation.icons.images;
                            cache.retain(|(known, _)| *known != id);
                            cache.push_front((id.clone(), image));
                            cache.truncate(24);
                            key = json!(id);
                            cx.notify();
                        });
                    }
                    let _ = send.send(Ok(key));
                })
                .detach();
                Outcome::Pending(receive)
            });
    }

    /// The icon of the app whose scheme is selected in the project of this window at `path`.
    pub(in crate::workbench) fn project_app_icon(&self, path: &Path, cx: &App) -> Option<Arc<Image>> {
        let icon = |wb: &Workbench| {
            let toolbar = wb.context_keys.get("rscode.xcode.toolbar")?;
            let key = toolbar["appIcon"].as_str()?;
            let images = &wb.xcode_navigation.icons.images;
            images.iter().find(|(known, _)| known == key).map(|(_, icon)| icon.clone())
        };
        let on = |wb: &Workbench| wb.workspace_location().is_some_and(|known| known == path);
        if on(self) {
            return icon(self);
        }
        self.inactive_projects().map(|project| project.read(cx)).find(|wb| on(wb)).and_then(icon)
    }

    pub(in crate::workbench) fn xcode_issue_color(&self, error: bool) -> Rgba {
        if self.theme.kind.is_high_contrast() {
            return self.color(if error {
                "editorError.foreground"
            } else {
                "editorWarning.foreground"
            });
        }
        match (error, self.theme.kind.is_light()) {
            (true, false) => rgb(0xff605b),
            (true, true) => rgb(0xd52c2c),
            (false, false) => rgb(0xffcf32),
            (false, true) => rgb(0xd08b03),
        }
    }

    pub(in crate::workbench) fn xcode_issue_icon(&self, error: bool, size: f32) -> Div {
        let color = self.xcode_issue_color(error);
        let mut frame = div().relative().size(px(size)).flex_none();
        // The cutouts need the same contrast on a focused row as on a plain one.
        if !self.theme.kind.is_high_contrast() {
            let inset = size * if error { 0.23 } else { 0.34 };
            let ink = if error { rgb(0xffffff) } else { rgb(0x302713) };
            frame = frame.child(
                div()
                    .absolute()
                    .left(px(inset))
                    .right(px(inset))
                    .top(px(size * if error { 0.23 } else { 0.29 }))
                    .bottom(px(size * 0.2))
                    .bg(ink),
            );
        }
        frame.child(symbol(
            if error { "error-fill" } else { "warning-fill" },
            size,
            color,
        ))
    }

    pub(super) fn xcode_symbol(
        &self,
        name: &str,
        photo: Option<&str>,
        simulator: bool,
        size: f32,
        foreground: Rgba,
    ) -> Div {
        let frame = div()
            .flex_none()
            .size(px(size))
            .flex()
            .items_center()
            .justify_center();
        if name == "app"
            && let Some(photo) = photo
            && let Some((_, icon)) = self
                .xcode_navigation
                .icons
                .images
                .iter()
                .find(|(key, _)| key == photo)
        {
            return frame.child(img(icon.clone()).size(px(size)).rounded(px(size * 0.23)));
        }
        let light = self.theme.kind.is_light();
        let tint = |dark, pale| if light { rgb(pale) } else { rgb(dark) };
        let blue = tint(0x69b7ff, 0x1678d9);
        if name == "app" {
            return frame
                .rounded(px(size * 0.24))
                .bg(rgb(0x287ae9))
                .child(symbol("app", size - 2., rgb(0xffffff)));
        }
        let color = if simulator {
            foreground
        } else {
            match name {
                "mac" | "iphone" | "ipad" | "watch" | "tv" | "vision" | "extension" => blue,
                "tests" => tint(0x96d8ff, 0x1867ae),
                "library" | "framework" => tint(0xffcf54, 0xaa6507),
                "package" => tint(0xfa9758, 0xc26423),
                _ => foreground,
            }
        };
        frame.child(match name {
            "edit" | "manage" | "new" | "clear" | "command" | "package" => {
                let icon = match name {
                    "manage" => "settings-gear",
                    "new" => "add",
                    "clear" => "clear-all",
                    "command" => "terminal",
                    _ => name,
                };
                self.icon(icon, size, size - 1., color).into_any_element()
            }
            "tests" => symbol("suite", size, color).into_any_element(),
            _ => symbol(name, size, color).into_any_element(),
        })
    }
}

macro_rules! glyph {
    ($body:literal) => {
        concat!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="white" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round">"#,
            $body, "</svg>").as_bytes()
    };
}

pub(in crate::workbench) fn symbol(name: &str, size: f32, color: Rgba) -> gpui::Svg {
    let data: &[u8] = match name {
        "hammer" => glyph!(
            r#"<path d="M4 16.8 11.2 9l-1.9-1.9L2 14.8a1.4 1.4 0 0 0 2 2Zm1-12c3-3.3 6-3 8-1.1l1.8 1.8.8-.5L18 7.4l-3.7 3.7-2.4-2.4.6-1L9.6 5C8.6 4.2 6.9 4.1 5 4.8Z"/>"#
        ),
        "warning-fill" => glyph!(
            r#"<path fill="white" stroke="none" fill-rule="evenodd" d="M8.2 2.9a2.1 2.1 0 0 1 3.6 0l7 12.3a2 2 0 0 1-1.8 3H3a2 2 0 0 1-1.8-3ZM9 7q0-1 1-1t1 1l-.2 5H9.2Zm-.2 7.6a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0Z"/>"#
        ),
        "error-fill" => glyph!(
            r#"<path fill="white" stroke="none" fill-rule="evenodd" d="M1 10a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM6 7.4 7.4 6 10 8.6 12.6 6 14 7.4 11.4 10 14 12.6 12.6 14 10 11.4 7.4 14 6 12.6 8.6 10Z"/>"#
        ),
        "project" => glyph!(
            r#"<path d="M2 6V4c0-.8.6-1.5 1.5-1.5h4l2 2h7c.9 0 1.5.7 1.5 1.5v9.2c0 1.1-.8 2-2 2H4a2 2 0 0 1-2-2zM2 7.7h16"/>"#
        ),
        "search" => glyph!(r#"<circle cx="8.5" cy="8.5" r="6.2"/><path d="m13 13 5 5"/>"#),
        "issues" => glyph!(
            r#"<path d="M8.6 3.7a1.6 1.6 0 0 1 2.8 0l7 11.3c.6 1.2-.1 2.3-1.5 2.3H3.1c-1.4 0-2.1-1.1-1.5-2.3L8.6 3.7ZM10 7.8v3.8M10 14v.2"/>"#
        ),
        "tests" => glyph!(
            r#"<path d="m8.8 2.1-6.7 6.7a1.65 1.65 0 0 0 0 2.4l6.7 6.7a1.65 1.65 0 0 0 2.4 0l6.7-6.7a1.65 1.65 0 0 0 0-2.4l-6.7-6.7a1.65 1.65 0 0 0-2.4 0ZM6.5 10l2.4 2.6L13.7 7"/>"#
        ),
        "debug" => glyph!(
            r#"<path d="M7 5V4a3 3 0 0 1 6 0v1M5 6h10v6.7a5 5 0 0 1-10 0zM5 8 2 5M5 11H1.5M5 14l-3 3M15 8l3-3M15 11h3.5M15 14l3 3M10 8.7v9"/>"#
        ),
        "breakpoints" => glyph!(
            r#"<path d="M3.4 4.3h9.2a2 2 0 0 1 1.5.6l4.1 4.5c.3.4.3.8 0 1.2l-4.1 4.5a2 2 0 0 1-1.5.6H3.4c-1.1 0-1.8-.7-1.8-1.7V6c0-1 .7-1.7 1.8-1.7Z"/>"#
        ),
        "reports" => glyph!(
            r#"<path d="M4 18V3.6A1.6 1.6 0 0 1 5.6 2h8.8A1.6 1.6 0 0 1 16 3.6V18l-2-1.6-2 1.6-2-1.6L8 18l-2-1.6ZM7 6h6M7 9h6M7 12h4"/>"#
        ),
        "mac" => glyph!(
            r#"<rect x="2.7" y="3.9" width="14.6" height="11" rx="1.3"/><path d="M1 16.1h18M8 15h4"/>"#
        ),
        "iphone" => glyph!(
            r#"<rect x="5.4" y="1.4" width="9.2" height="17.2" rx="2.2"/><path d="M9 3.6h2M8.5 16.3h3"/>"#
        ),
        "ipad" => glyph!(
            r#"<rect x="3.2" y="1.4" width="13.6" height="17.2" rx="2.1"/><path d="M8 16.2h4"/>"#
        ),
        "watch" => glyph!(
            r#"<rect x="4.4" y="4.3" width="11.2" height="11.4" rx="3"/><path d="M6.5 4.5 7 1.4h6l.5 3.1m-7 11L7 18.6h6l.5-3.1M17 7v2"/>"#
        ),
        "tv" => glyph!(
            r#"<rect x="1.6" y="3.6" width="16.8" height="11" rx="1.3"/><path d="M7 17h6"/>"#
        ),
        "vision" => glyph!(
            r#"<path d="M10 4c5 0 8.6.9 8.6 6.4 0 5.2-3 6.5-6.6 3.3-1.5-1.2-2.5-1.2-4 0-3.6 3.2-6.6 1.9-6.6-3.3C1.4 4.9 5 4 10 4Z"/>"#
        ),
        "suite" => glyph!(
            r#"<path d="M10 1 6.5 4.5l3.5 3.4 3.5-3.4ZM4.5 6.6 1 10l3.5 3.4L8 10Zm11 0L12 10l3.5 3.4L19 10ZM10 12l-3.5 3.5L10 19l3.5-3.5Z"/>"#
        ),
        "extension" => {
            glyph!(r#"<circle cx="10" cy="10" r="8"/><path d="M12.7 6H7.6v8h5.1M7.6 10h4.3"/>"#)
        }
        "library" | "framework" => glyph!(
            r#"<path d="M6.5 6V4a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v2" stroke-width="2"/><path fill="white" stroke="none" d="M3 6h14a1.6 1.6 0 0 1 1.6 1.6V10H1.4V7.6A1.6 1.6 0 0 1 3 6ZM1.4 11.6h7v1.6h3.2v-1.6h7v3.8A1.6 1.6 0 0 1 17 17H3a1.6 1.6 0 0 1-1.6-1.6Z"/>"#
        ),
        _ => glyph!(
            r#"<rect x="2.6" y="3.3" width="14.8" height="13.4" rx="2.6"/><path d="M3 7.5h14M5.6 5.5h.2M8.3 5.5h.2"/>"#
        ),
    };
    svg()
        .data(data)
        .size(px(size))
        .flex_none()
        .text_color(color)
}
