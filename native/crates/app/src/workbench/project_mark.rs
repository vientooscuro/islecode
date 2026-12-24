//! The picture of a project in the title bar and the project list: its app's icon, else the icon of its main
//! language, else the initials of its name.
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use gpui::{Context, Div, div, img, prelude::*, px};

use super::Workbench;
use super::islands::{project_color, project_initials};

/// Enough to tell a language, little enough for a folder on a slow disk.
const MAX_ENTRIES: usize = 2000;
const MAX_DEPTH: usize = 3;

/// A build file says more than any number of sources. Earlier rows win within one folder level.
const BUILD_FILES: [(&str, &str); 19] = [
    (".xcworkspace", "a.swift"),
    (".xcodeproj", "a.swift"),
    ("Package.swift", "a.swift"),
    ("Cargo.toml", "a.rs"),
    ("go.mod", "a.go"),
    ("build.gradle.kts", "a.kt"),
    ("build.gradle", "a.java"),
    ("pom.xml", "a.java"),
    ("pubspec.yaml", "a.dart"),
    ("CMakeLists.txt", "a.cpp"),
    (".sln", "a.cs"),
    (".csproj", "a.cs"),
    ("Gemfile", "a.rb"),
    ("composer.json", "a.php"),
    ("pyproject.toml", "a.py"),
    ("requirements.txt", "a.py"),
    ("tsconfig.json", "a.ts"),
    ("package.json", "a.js"),
    ("index.html", "a.html"),
];

const SOURCES: [(&str, &str); 23] = [
    ("swift", "a.swift"),
    ("rs", "a.rs"),
    ("go", "a.go"),
    ("kt", "a.kt"),
    ("java", "a.java"),
    ("dart", "a.dart"),
    ("m", "a.m"),
    ("mm", "a.m"),
    ("c", "a.c"),
    ("cc", "a.cpp"),
    ("cpp", "a.cpp"),
    ("cs", "a.cs"),
    ("rb", "a.rb"),
    ("php", "a.php"),
    ("py", "a.py"),
    ("ts", "a.ts"),
    ("tsx", "a.ts"),
    ("js", "a.js"),
    ("jsx", "a.js"),
    ("sh", "a.sh"),
    ("sql", "a.sql"),
    ("html", "a.html"),
    ("md", "a.md"),
];

/// Folders whose files others wrote.
const FOREIGN: [&str; 9] = ["node_modules", "Pods", "Carthage", "vendor", "target", "build", "dist", "venv", "__pycache__"];

/// Shared with the looks under way: the tabs move to the workbench of the project shown next, a look's answer follows them.
pub(super) type ProjectMarks = Rc<std::cell::RefCell<HashMap<PathBuf, Option<&'static str>>>>;

/// The main language of a folder as a file name of it, which the icon theme knows how to draw. The build file nearest
/// to the root decides, then the most common source file.
fn main_language(root: &Path) -> Option<&'static str> {
    let root = if root.is_file() { root.parent()? } else { root };
    let mut folders = VecDeque::from([(root.to_owned(), 0)]);
    let mut left = MAX_ENTRIES;
    let mut build: Option<(usize, usize)> = None;
    let mut counts: HashMap<&'static str, usize> = HashMap::new();
    while let Some((folder, depth)) = folders.pop_front() {
        if left == 0 || build.is_some_and(|(found, _)| found < depth) {
            break;
        }
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            if left == 0 {
                break;
            }
            left -= 1;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|name| !name.starts_with('.')) else { continue };
            if let Some(row) = BUILD_FILES.iter().position(|(file, _)| name == *file || file.starts_with('.') && name.ends_with(file)) {
                build = Some(build.map_or((depth, row), |best| best.min((depth, row))));
            }
            // A link is not followed, so a loop of them ends here.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < MAX_DEPTH && !FOREIGN.contains(&name) {
                    folders.push_back((entry.path(), depth + 1));
                }
            } else if let Some((_, extension)) = name.rsplit_once('.')
                && let Some((_, sample)) = SOURCES.iter().find(|(source, _)| *source == extension)
            {
                *counts.entry(sample).or_default() += 1;
            }
        }
    }
    if let Some((_, row)) = build {
        return Some(BUILD_FILES[row].1);
    }
    // Documents describe a project; they are its language only when it has nothing else.
    let documents = |sample: &str| sample == "a.md";
    counts.into_iter().max_by_key(|(sample, count)| (!documents(sample), *count, *sample)).map(|(sample, _)| sample)
}

impl Workbench {
    /// The language found for `path`. The first call for a path looks in the background and draws again when it knows.
    pub(super) fn project_language(&self, path: &Path, cx: &mut Context<Self>) -> Option<&'static str> {
        if let Some(known) = self.project_tabs.marks.borrow().get(path) {
            return *known;
        }
        self.project_tabs.marks.borrow_mut().insert(path.to_owned(), None);
        let folder = path.to_owned();
        let look = cx.background_executor().spawn(async move { (main_language(&folder), folder) });
        let marks = self.project_tabs.marks.clone();
        cx.spawn(async move |_, cx| {
            let (Some(language), folder) = look.await else { return };
            marks.borrow_mut().insert(folder, Some(language));
            // Another project's workbench may draw the tabs by now.
            cx.update(|cx| cx.refresh_windows());
        })
        .detach();
        None
    }

    /// The badge of the project `name` at `path`, `size` wide.
    pub(super) fn project_badge(&self, name: &str, path: Option<&Path>, size: f32, cx: &mut Context<Self>) -> Div {
        let radius = size * 0.3;
        let badge = div().size(px(size)).flex_none().rounded(px(radius)).flex().items_center().justify_center();
        let path = path.filter(|path| path.is_absolute());
        if let Some(icon) = path.and_then(|path| self.project_app_icon(path, cx)) {
            return badge.child(img(icon).size(px(size)).rounded(px(radius)).debug_selector(|| "project-app-icon".into()));
        }
        let foreground = self.foreground_or("foreground");
        let picture = path.and_then(|path| self.project_language(path, cx)).and_then(|sample| {
            let language = self.languages.language_of(Path::new(sample), "");
            self.file_icons.as_ref()?.language_picture(Path::new(sample), language, self.theme.kind, (size * 0.8).round(), foreground)
        });
        match picture {
            Some(picture) => badge.bg(gpui::Rgba { a: 0.09, ..foreground }).child(div().debug_selector(|| "project-language-icon".into()).child(picture)),
            None => badge
                .bg(project_color(name))
                .text_color(gpui::white())
                .text_size(px(11.))
                .font_weight(gpui::FontWeight::SEMIBOLD)
                .child(project_initials(name)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::main_language;

    #[test]
    fn a_project_is_known_by_its_nearest_build_file_then_by_its_sources() {
        let root = std::env::temp_dir().join(format!("rscode-project-mark-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let write = |file: &str| {
            let file = root.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        };
        write("empty/.git/config.py");
        assert_eq!(main_language(&root.join("empty")), None);
        assert_eq!(main_language(&root.join("missing")), None);

        for file in ["README.md", "GUIDE.md", "deploy.py", "node_modules/a.js", "node_modules/b.js"] {
            write(&format!("scripts/{file}"));
        }
        assert_eq!(main_language(&root.join("scripts")), Some("a.py"));

        // The app's project is a level down, next to a tool with its own build file.
        for file in ["tools.py", "more.py", "App/App.xcodeproj/project.pbxproj", "admin/package.json", "App/web/Cargo.toml"] {
            write(&format!("app/{file}"));
        }
        assert_eq!(main_language(&root.join("app")), Some("a.swift"));
        write("app/team.code-workspace");
        assert_eq!(main_language(&root.join("app/team.code-workspace")), Some("a.swift"), "a workspace file stands for its folder");
        let _ = std::fs::remove_dir_all(&root);
    }
}
