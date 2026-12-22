//! IsleCode's splash: a small window with the progress of the start, in the middle of the main screen from before the
//! first workbench window builds until its extensions run. It never takes the focus, and a click or a key ends it.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::channel::oneshot;
use gpui::{App, Bounds, Context, FontWeight, Global, MouseButton, RenderImage, Role, Window, WindowBackgroundAppearance, WindowBounds, WindowHandle, WindowKind, WindowOptions, div, img, linear_color_stop, linear_gradient, prelude::*, px, rgb, rgba, size};

/// Under 400 points `port/tools/perf/bench-window.swift` does not take it for the workbench.
const WIDTH: f32 = 380.;
const HEIGHT: f32 = 210.;
/// The most a start waits for the splash to reach the screen.
const PAINT_WAIT: Duration = Duration::from_millis(100);
/// A host that never becomes ready does not keep the splash.
const LONGEST: Duration = Duration::from_secs(10);
const FADE_OUT: Duration = Duration::from_millis(220);

/// The colors of the picture, the same in every theme: the theme loads with the workbench, after the splash shows.
const SEA: u32 = 0x041a22;
const TEXT: u32 = 0xf7fbfc;
const MUTED: u32 = 0xacbfc5;
const ACCENT: u32 = 0x9cebdc;

#[derive(Clone, Copy, Debug, PartialEq, PartialOrd)]
pub enum Stage {
    Opening,
    /// The windows show; the extension host starts.
    Extensions,
    Activating,
    Ready,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::Opening => "Opening projects...",
            Stage::Extensions => "Starting extensions...",
            Stage::Activating => "Activating extensions...",
            Stage::Ready => "Ready",
        }
    }

    /// The part of the bar the stage fills at most, and the seconds it takes for two thirds of the way.
    fn reach(self) -> (f32, f32) {
        match self {
            Stage::Opening => (0.45, 0.3),
            Stage::Extensions => (0.75, 0.5),
            Stage::Activating => (0.95, 0.5),
            Stage::Ready => (1., 0.04),
        }
    }
}

/// The bar slows down towards the end of its stage, so it moves for as long as the stage takes and never goes back.
#[derive(Clone, Copy)]
struct Progress {
    stage: Stage,
    from: f32,
}

impl Progress {
    fn at(self, elapsed: Duration) -> f32 {
        let (limit, pace) = self.stage.reach();
        self.from + (limit - self.from) * (1. - (-elapsed.as_secs_f32() / pace).exp())
    }
}

pub struct Splash {
    picture: Option<Arc<RenderImage>>,
    progress: Progress,
    since: Instant,
}

struct Shown(WindowHandle<Splash>);

impl Global for Shown {}

/// Shows the splash. The receiver ends once it is on the screen: what blocks the main thread waits for that.
pub fn open(cx: &mut App) -> Option<oneshot::Receiver<()>> {
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size(px(WIDTH), px(HEIGHT)), cx))),
        titlebar: None,
        focus: false,
        kind: WindowKind::PopUp,
        is_resizable: false,
        is_minimizable: false,
        window_background: WindowBackgroundAppearance::Transparent,
        app_id: crate::app_icon::window_app_id(),
        icon: crate::app_icon::window_icon(),
        ..Default::default()
    };
    let (painted, on_screen) = oneshot::channel();
    let opened = cx.open_window_sync(options, |window, cx| {
        window.on_next_frame(move |_, _| drop(painted));
        cx.new(|_| Splash { picture: picture(), progress: Progress { stage: Stage::Opening, from: 0. }, since: Instant::now() })
    });
    match opened {
        Ok(handle) => {
            cx.set_global(Shown(handle));
            Some(on_screen)
        }
        Err(error) => {
            eprintln!("[splash] {error:#}");
            None
        }
    }
}

/// Runs `load`, which blocks the main thread, when the splash shows; at once without one.
pub fn then(on_screen: Option<oneshot::Receiver<()>>, cx: &mut App, load: impl FnOnce(&mut App) + 'static) {
    let Some(on_screen) = on_screen else { return load(cx) };
    cx.spawn(async move |cx| {
        let late = cx.background_executor().timer(PAINT_WAIT);
        futures::future::select(on_screen, std::pin::pin!(late)).await;
        cx.update(|cx| {
            load(cx);
            advance(Stage::Extensions, cx);
        });
        cx.background_executor().timer(LONGEST).await;
        cx.update(close);
    })
    .detach();
}

/// The start reached `stage`; the windows after the first repeat stages, which changes nothing.
pub fn advance(stage: Stage, cx: &mut App) {
    let Some(handle) = cx.try_global::<Shown>().map(|shown| shown.0) else { return };
    let advanced = handle.update(cx, |splash, _, cx| {
        let advanced = stage > splash.progress.stage;
        if advanced {
            splash.progress = Progress { stage, from: splash.progress.at(splash.since.elapsed()) };
            splash.since = Instant::now();
            cx.notify();
        }
        advanced
    });
    if stage == Stage::Ready && advanced.unwrap_or(false) {
        cx.spawn(async move |cx| {
            cx.background_executor().timer(FADE_OUT).await;
            cx.update(close);
        })
        .detach();
    }
}

pub fn close(cx: &mut App) {
    if cx.has_global::<Shown>() {
        let Shown(handle) = cx.remove_global::<Shown>();
        let _ = handle.update(cx, |_, window, _| window.remove_window());
    }
}

/// Decoded here: GPUI loads a picture on another thread and shows it frames later, when the main thread is busy.
fn picture() -> Option<Arc<RenderImage>> {
    let mut pixels = image::load_from_memory(include_bytes!("../../../../port/assets/splash.jpg")).ok()?.into_rgba8();
    // GPUI takes BGRA.
    for pixel in pixels.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new([image::Frame::new(pixels)])))
}

impl Render for Splash {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Until the splash closes; it is the only thing its window draws.
        window.request_animation_frame();
        let done = self.progress.at(self.since.elapsed());
        let fade = linear_gradient(90., linear_color_stop(rgb(SEA), 0.), linear_color_stop(rgba(SEA << 8), 1.));
        let art = div()
            .absolute()
            .top(px(-5.))
            .right_0()
            .size(px(HEIGHT + 10.))
            .children(self.picture.clone().map(|picture| img(picture).size_full()))
            .child(div().absolute().top_0().left_0().h_full().w(px(70.)).bg(fade));
        let words = div()
            .absolute()
            .top(px(26.))
            .left(px(24.))
            .flex()
            .flex_col()
            .child(div().text_size(px(26.)).line_height(px(32.)).font_weight(FontWeight::SEMIBOLD).child(crate::product::name_long()))
            .child(div().text_color(rgb(MUTED)).child(crate::product::display_version()));
        let foot = div()
            .absolute()
            .bottom(px(18.))
            .left(px(24.))
            .right(px(24.))
            .flex()
            .flex_col()
            .gap(px(8.))
            .text_color(rgb(MUTED))
            .child(div().text_color(rgb(TEXT)).child("Daniil Nuzhdin"))
            .child(self.progress.stage.label())
            .child(
                div()
                    .debug_selector(|| "splash-track".into())
                    .h(px(3.))
                    .rounded_full()
                    .bg(rgba(0xbadce333))
                    .child(div().debug_selector(|| "splash-bar".into()).h_full().rounded_full().w(gpui::relative(done)).bg(rgb(ACCENT))),
            );
        div()
            .id("splash")
            .role(Role::ProgressIndicator)
            .aria_label(format!("{}: {}", crate::product::name_long(), self.progress.stage.label()))
            .size_full()
            .relative()
            .overflow_hidden()
            .rounded(px(14.))
            .border_1()
            .border_color(rgba(0xbadce329))
            .bg(rgb(SEA))
            .text_color(rgb(TEXT))
            .text_size(px(12.))
            .line_height(px(16.))
            .font_family(".SystemUIFont")
            .child(art)
            .child(words)
            .child(foot)
            .on_mouse_down(MouseButton::Left, cx.listener(|_, _, _, cx| cx.defer(close)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[gpui::test]
    fn the_splash_follows_the_start_and_closes(cx: &mut gpui::TestAppContext) {
        let loaded = std::rc::Rc::new(std::cell::Cell::new(false));
        cx.update(|cx| {
            let on_screen = open(cx);
            assert!(on_screen.is_some());
            let loaded = loaded.clone();
            then(on_screen, cx, move |_| loaded.set(true));
        });
        assert!(!loaded.get(), "the splash shows first");
        let stage = |cx: &mut gpui::TestAppContext| cx.update(|cx| cx.try_global::<Shown>().map(|shown| shown.0).and_then(|handle| handle.read(cx).ok().map(|splash| splash.progress.stage)));
        cx.executor().advance_clock(PAINT_WAIT);
        cx.run_until_parked();
        assert_eq!((loaded.get(), stage(cx)), (true, Some(Stage::Extensions)));
        cx.update(|cx| {
            advance(Stage::Activating, cx);
            advance(Stage::Extensions, cx);
        });
        assert_eq!(stage(cx), Some(Stage::Activating), "a second window does not take it back");
        cx.update(|cx| advance(Stage::Ready, cx));
        cx.executor().advance_clock(FADE_OUT);
        cx.run_until_parked();
        assert_eq!((stage(cx), cx.windows().len()), (None, 0));
        cx.update(|cx| advance(Stage::Ready, cx));
    }

    #[gpui::test]
    fn a_host_that_never_starts_does_not_keep_it(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            let on_screen = open(cx);
            then(on_screen, cx, |_| {});
        });
        cx.executor().advance_clock(PAINT_WAIT);
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1);
        cx.executor().advance_clock(LONGEST);
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 0);
    }

    #[test]
    fn the_bar_moves_forward_within_its_stage() {
        let progress = Progress { stage: Stage::Extensions, from: 0.3 };
        let at = |ms| progress.at(Duration::from_millis(ms));
        assert_eq!(at(0), 0.3);
        assert!(at(200) > 0.3 && at(900) > at(200) && at(60_000) <= 0.75);
    }

    #[test]
    fn the_picture_decodes() {
        assert_eq!(picture().unwrap().size(0).width.0, 440);
    }
}
