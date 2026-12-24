//! The authors' pictures in the Islands Git window, from Gravatar, else from GitHub in a repository with a remote there.
//! An address leaves the machine only as its SHA-256, the key Gravatar takes; GitHub is asked about a commit it has. Both
//! only with `rscode.git.avatars` on. Each answer is kept on the disk for a week, also when there is no picture. The
//! initials stand in until then.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use gpui::{Context, Div, FontWeight, Image, Rgba, div, img, prelude::*, px, rgb};
use sha2::{Digest, Sha256};

use super::Workbench;
use crate::pull_requests::{self, Connection, Git, Session, System};

const SETTING: &str = "rscode.git.avatars";
const KEPT: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Twice the largest circle drawn, for Retina screens.
const PIXELS: u32 = 64;
/// Gravatar's own limit is far below; a larger answer is not a picture of `PIXELS`.
const LARGEST: usize = 512 * 1024;
/// A request blocks a thread of the background executor, which git and the searches share.
const AT_ONCE: usize = 3;
const COLORS: [u32; 8] = [0x4c7dd9, 0x9a5fd0, 0xc25585, 0xc46a3c, 0x3a9a86, 0x6f8f35, 0x5a72b5, 0xa8803a];

#[derive(Default)]
pub(super) struct Avatars {
    enabled: Cell<bool>,
    /// By the address as the commit has it; `None` while it loads and when there is no picture.
    pictures: RefCell<HashMap<Arc<str>, Option<Arc<Image>>>>,
    waiting: RefCell<Vec<Arc<str>>>,
    running: Cell<usize>,
    github: RefCell<Option<GitHub>>,
}

/// The repository whose GitHub remote knows the authors. The first request finds the remote and the token.
#[derive(Clone)]
struct GitHub {
    git: Git,
    session: Arc<OnceLock<Option<Session>>>,
}

impl GitHub {
    /// The address of the account's picture (extensions/github/src/links.ts `getAvatarLink`), None without an account.
    fn picture_url(&self, connection: &dyn Connection, email: &str) -> anyhow::Result<Option<String>> {
        let session = self.session.get_or_init(|| pull_requests::connect(connection, &self.git).ok().filter(|session| session.repository.is_github()));
        let session = session.as_ref().ok_or_else(|| anyhow::anyhow!("no remote on GitHub"))?;
        let id = pull_requests::account(connection, session, &self.git, email).map_err(|problem| anyhow::anyhow!("{problem}"))?;
        Ok(id.map(|id| format!("https://avatars.githubusercontent.com/u/{id}?s={PIXELS}")))
    }
}

fn hash(email: &str) -> String {
    use std::fmt::Write;
    let mut text = String::with_capacity(64);
    for byte in Sha256::digest(email.trim().to_lowercase()) {
        let _ = write!(text, "{byte:02x}");
    }
    text
}

fn color(email: &str) -> Rgba {
    let sum = email.trim().bytes().fold(7_u32, |sum, byte| sum.wrapping_mul(31).wrapping_add(u32::from(byte.to_ascii_lowercase())));
    rgb(COLORS[sum as usize % COLORS.len()])
}

pub(super) fn initials(name: &str) -> String {
    let mut words = name.split_whitespace();
    let first = words.next().and_then(|word| word.chars().next());
    let last = words.next_back().and_then(|word| word.chars().next());
    first.into_iter().chain(last).map(|ch| ch.to_uppercase().next().unwrap_or(ch)).collect()
}

/// The picture kept in `folder`; an empty one stands for "no picture". None when it must be asked for.
fn kept(folder: &Path, name: &str) -> Option<Vec<u8>> {
    let file = folder.join(name);
    let fresh = std::fs::metadata(&file).ok()?.modified().ok()?.elapsed().is_ok_and(|age| age < KEPT);
    fresh.then(|| std::fs::read(&file).ok()).flatten()
}

/// The bytes of the picture, from the disk, Gravatar or GitHub; empty when there is none.
fn load(folder: &Path, email: &str, github: Option<&GitHub>, connection: &dyn Connection) -> anyhow::Result<Vec<u8>> {
    let name = hash(email);
    let gravatar = load_from(folder, &name, || Ok(Some(format!("https://www.gravatar.com/avatar/{name}?s={PIXELS}&d=404&r=g"))));
    match github {
        Some(github) if !gravatar.as_ref().is_ok_and(|bytes| !bytes.is_empty()) => load_from(folder, &format!("{name}.github"), || github.picture_url(connection, email)).or(gravatar),
        _ => gravatar,
    }
}

/// The picture kept as `name`, else the one at `url`, which is None when there is none to ask for.
fn load_from(folder: &Path, name: &str, url: impl FnOnce() -> anyhow::Result<Option<String>>) -> anyhow::Result<Vec<u8>> {
    if let Some(bytes) = kept(folder, name) {
        return Ok(bytes);
    }
    let bytes = url()?.map(|url| fetch(&url)).transpose()?.unwrap_or_default();
    // Without the copy on the disk the picture still shows; the next start asks again.
    if let Err(error) = keep(folder, name, &bytes) {
        eprintln!("keeping an avatar: {error}");
    }
    Ok(bytes)
}

fn fetch(url: &str) -> anyhow::Result<Vec<u8>> {
    let response = exthost::request::request(&exthost::request::Request { url, method: "GET", headers: &[], body: None, timeout: Duration::from_secs(15), follow_redirects: true })?;
    match response.status {
        200 if response.body.len() <= LARGEST => Ok(response.body),
        404 => Ok(Vec::new()),
        status => anyhow::bail!("status {status}, {} bytes", response.body.len()),
    }
}

/// Writes through a file of its own, so that a reader in another window or tab sees the old answer or the whole new one.
fn keep(folder: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    std::fs::create_dir_all(folder)?;
    let partial = folder.join(format!("{name}.{}.{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&partial, bytes)?;
    std::fs::rename(&partial, folder.join(name))
}

impl Workbench {
    /// Reads the setting once per draw of the Git window: its rows must not lock the settings.
    pub(super) fn sync_avatars(&self) {
        self.avatars.enabled.set(self.setting(SETTING) == true);
    }

    fn avatar_folder(cx: &gpui::App) -> Option<PathBuf> {
        Some(cx.try_global::<crate::AppState>()?.user_data.join("CachedData/avatars"))
    }

    /// The repository of the Git window, with the session found for it before.
    fn avatar_repository(&self) -> Option<GitHub> {
        let root = self.git.shown_root.clone().filter(|_| self.workspace_trust.is_trusted())?;
        let git = Git { program: self.git_program(), root };
        let mut github = self.avatars.github.borrow_mut();
        if github.as_ref().is_none_or(|github| github.git != git) {
            *github = Some(GitHub { git, session: Arc::default() });
        }
        github.clone()
    }

    /// Asks for the picture of `email` unless that was done before.
    pub(super) fn request_avatar(&self, email: &str, cx: &mut Context<Self>) {
        if !self.avatars.enabled.get() || !email.contains('@') || self.avatars.pictures.borrow().contains_key(email) {
            return;
        }
        let email: Arc<str> = email.into();
        self.avatars.pictures.borrow_mut().insert(email.clone(), None);
        self.avatars.waiting.borrow_mut().push(email);
        self.load_next_avatar(cx);
    }

    /// Starts on the address asked for last, the one most likely in view, unless `AT_ONCE` requests run.
    fn load_next_avatar(&self, cx: &mut Context<Self>) {
        let Some(folder) = Self::avatar_folder(cx) else { return };
        if self.avatars.running.get() >= AT_ONCE {
            return;
        }
        let Some(email) = self.avatars.waiting.borrow_mut().pop() else { return };
        self.avatars.running.set(self.avatars.running.get() + 1);
        let loaded = cx.background_executor().spawn({
            let (email, github) = (email.clone(), self.avatar_repository());
            async move { load(&folder, &email, github.as_ref(), &System) }
        });
        cx.spawn(async move |workbench, cx| {
            // Offline or refused: the initials stay until the next start.
            let picture = loaded.await.ok().and_then(|bytes| {
                let format = super::extensions_view::image_format(&bytes).filter(|format| *format != gpui::ImageFormat::Svg)?;
                Some(Arc::new(Image::from_bytes(format, bytes)))
            });
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.avatars.running.set(workbench.avatars.running.get() - 1);
                if let Some(picture) = picture {
                    workbench.avatars.pictures.borrow_mut().insert(email, Some(picture));
                    cx.notify();
                }
                workbench.load_next_avatar(cx);
            });
        })
        .detach();
    }

    pub(super) fn avatar_picture(&self, email: &str) -> Option<Arc<Image>> {
        self.avatars.enabled.get().then(|| self.avatars.pictures.borrow().get(email).cloned().flatten()).flatten()
    }

    /// The picture in a circle, or the initials on the author's color.
    pub(super) fn avatar_circle(&self, email: &str, name: &str, size: f32) -> Div {
        let circle = div().size(px(size)).flex_none().rounded_full();
        match self.avatar_picture(email) {
            Some(picture) => circle.child(img(picture).size(px(size)).rounded_full()),
            None => circle.flex().items_center().justify_center().bg(color(email)).text_color(gpui::white()).text_size(px((size * 0.42).max(8.))).font_weight(FontWeight::SEMIBOLD).child(initials(name)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_hashed_as_gravatar_asks() {
        // docs.gravatar.com, "Creating the Hash".
        assert_eq!(hash(" MyEmailAddress@example.com "), "84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee");
        assert_eq!(color("A@b.c"), color("a@b.c"));
        assert_eq!((initials("Ana María Ruiz"), initials("张")), ("AR".to_owned(), "张".to_owned()));
    }

    #[test]
    fn a_kept_answer_is_used_without_asking_again() {
        let folder = std::env::temp_dir().join(format!("islecode-avatars-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(hash("a@example.com")), b"picture").unwrap();
        std::fs::write(folder.join(hash("none@example.com")), b"").unwrap();
        assert_eq!(load(&folder, "A@example.com", None, &System).unwrap(), b"picture");
        assert_eq!(load(&folder, "none@example.com", None, &System).unwrap(), b"", "an address without a picture is remembered too");
        assert_eq!(kept(&folder, "missing"), None);
        std::fs::write(folder.join(format!("{}.github", hash("none@example.com"))), b"account").unwrap();
        let github = GitHub { git: Git { program: "git".into(), root: folder.clone() }, session: Arc::default() };
        assert_eq!(load(&folder, "none@example.com", Some(&github), &System).unwrap(), b"account", "GitHub's stands in for a missing Gravatar");
        assert_eq!(load(&folder, "a@example.com", Some(&github), &System).unwrap(), b"picture");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
