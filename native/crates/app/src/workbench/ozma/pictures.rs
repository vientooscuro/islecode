//! Embedded raster previews are decoded only for visible lines. The note owns
//! their GPU resources, including those shared with an undo step.
use crate::workbench::{input_box_view::InputPictures, ozma::media};
use gpui::{App, AppContext, Asset, Bounds, Entity, EntityId, Pixels, RenderImage, Window, point, px, size};
use std::{
    cell::RefCell,
    collections::VecDeque,
    hash::{Hash, Hasher},
    sync::Arc,
};

pub(super) const MAX_SOURCE: usize = media::MAX_IMAGE_SOURCE;

#[derive(Clone)]
struct Thumbnail {
    id: EntityId,
    data: Arc<str>,
}

// Avoid hashing a multi-megabyte data URI on each caret blink.
impl Hash for Thumbnail {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

impl Asset for Thumbnail {
    type Source = Self;
    type Output = Option<Arc<RenderImage>>;
    fn load(source: Self, _: &mut App) -> impl Future<Output = Self::Output> + Send + 'static {
        async move { media::thumbnail(&source.data) }
    }
}

#[derive(Default)]
pub(super) struct Pictures(RefCell<VecDeque<Entity<Thumbnail>>>);

impl Pictures {
    fn fetch(&self, data: &Arc<str>, window: &mut Window, cx: &mut App) -> Option<Arc<RenderImage>> {
        let mut cache = self.0.borrow_mut();
        let entry = if let Some(index) = cache.iter().position(|item| Arc::ptr_eq(&item.read(cx).data, data)) {
            cache.remove(index).unwrap()
        } else {
            let entity = cx.new(|cx| Thumbnail {
                id: cx.entity_id(),
                data: data.clone(),
            });
            cx.observe_release(&entity, |source, cx| {
                // use_asset starts this entry before release. Only this observer removes it.
                if let Some(Some(image)) = cx.fetch_asset::<Thumbnail>(source) {
                    cx.drop_image(image, None);
                }
                cx.remove_asset::<Thumbnail>(source);
            })
            .detach();
            entity
        };
        let source = entry.read(cx).clone();
        cache.push_front(entry);
        cache.truncate(32);
        window.use_asset::<Thumbnail>(&source, cx).flatten()
    }
}

impl InputPictures for Pictures {
    fn paint(&self, sources: &[Arc<str>], bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
        let width = f32::from(bounds.size.width) / sources.len() as f32;
        let height = f32::from(bounds.size.height);
        if width < 10. || height < 10. || bounds.intersect(&window.content_mask().bounds).is_empty() {
            return;
        }
        for (index, source) in sources.iter().enumerate() {
            let Some(image) = self.fetch(source, window, cx) else { continue };
            let dimensions = image.size(0);
            let (w, h) = (dimensions.width.0 as f32, dimensions.height.0 as f32);
            let scale = ((width - 8.) / w).min((height - 8.) / h).min(1.);
            let origin = bounds.origin + point(px(width * index as f32), px(4.));
            let rect = Bounds::new(origin, size(px(w * scale), px(h * scale)));
            let _ = window.paint_image(rect, rect, Default::default(), image, 0, false);
        }
    }
}

pub(super) fn embedded_source(raw: &str) -> bool {
    raw.len() <= MAX_SOURCE
        && ["png", "jpeg", "jpg", "gif", "webp"].into_iter().any(|kind| {
            raw.strip_prefix("data:image/")
                .and_then(|s| s.strip_prefix(kind))
                .is_some_and(|rest| rest.starts_with(";base64,"))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use gpui::{Styled, canvas};
    use std::rc::Rc;

    struct NotePicture(Option<Rc<Pictures>>, Arc<str>);

    impl gpui::Render for NotePicture {
        fn render(&mut self, _: &mut Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
            let pictures = self.0.clone();
            let data = self.1.clone();
            canvas(
                |_, _, _| (),
                move |bounds, _, window, cx| {
                    if let Some(pictures) = pictures {
                        pictures.paint(&[data], bounds, window, cx);
                    }
                },
            )
            .size(px(32.))
        }
    }

    #[gpui::test]
    fn closing_a_note_releases_its_decoded_thumbnail(cx: &mut gpui::TestAppContext) {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::new(2, 3).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let data = format!("data:image/png;base64,{}", STANDARD.encode(png.into_inner()));
        let handle = cx.add_window(|_, _| NotePicture(Some(Rc::default()), data.into()));
        cx.run_until_parked();
        let source = handle
            .update(cx, |note, _, cx| {
                let pictures = note.0.as_ref().unwrap();
                assert_eq!(pictures.0.borrow().len(), 1);
                let source = pictures.0.borrow()[0].read(cx).clone();
                let image = cx.fetch_asset::<Thumbnail>(&source).flatten().unwrap();
                assert_eq!(image.size(0).height.0, 3);
                note.0 = None;
                cx.notify();
                source
            })
            .unwrap();
        cx.run_until_parked();
        assert!(!cx.update(|cx| cx.has_asset::<Thumbnail>(&source)));
    }
}
