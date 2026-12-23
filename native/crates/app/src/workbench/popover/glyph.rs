//! The pictures of the rows of a popover: a codicon in a small tile, in the color of what it stands for.

use gpui::{Div, FontWeight, Rgba, div, prelude::*, px, rgb};

use super::Workbench;
use crate::theme::contrast_ratio;

/// Under this contrast to the focused row an icon takes the row's text color.
const READABLE: f64 = 2.4;

/// The theme color of what a codicon stands for; none for one that says nothing by a color.
pub(super) fn icon_tint(icon: &str) -> Option<&'static str> {
    Some(match icon {
        "unmute" | "list-tree" | "references" | "json" | "git-branch" | "folder" | "folder-opened" | "root-folder" | "root-folder-opened" | "file" | "files" | "file-code" | "code" | "account" | "person" | "layout" | "window" | "multiple-windows" | "globe" | "question" | "info"
        | "book" | "list-flat" | "whole-word" | "database" | "device-mobile" | "layout-menubar" | "browser" | "settings" => "charts.blue",
        "server-process" | "plug" | "add" | "plus" | "new-file" | "new-folder" | "terminal" | "play" | "run" | "run-all" | "beaker" | "check" | "pass" | "vm-running" | "terminal-bash" | "terminal-powershell" | "folder-library" | "arrow-right" | "git-commit" | "list-unordered" | "screen-full" | "pulse" | "milestone" | "text-size" => "charts.green",
        "dashboard" | "tag" | "warning" | "lightbulb" | "key" | "lock" | "shield" | "copy" | "star" | "star-full" | "edit" | "pencil" | "pinned" | "bell" | "zap" | "diff-modified" => "charts.yellow",
        "git-stash" | "archive" | "package" | "debug" | "debug-alt" | "debug-start" | "debug-console" | "bug" | "discard" | "redo" | "refresh" | "notebook" | "flame" | "cloud-download" | "symbol-ruler" | "tools" | "symbol-structure" | "symbol-keyword" => "charts.orange",
        "file-pdf" | "trash" | "error" | "stop" | "debug-stop" | "circle-slash" | "stop-circle" => "charts.red",
        "file-media" | "keyboard" | "diff" | "circuit-board" | "cloud" | "repo" | "remote" | "git-merge" | "git-pull-request" | "source-control" | "extensions" | "search" | "history" | "clock" | "sparkle" | "symbol-color" | "symbol-snippet" | "paintcan" | "color-mode" | "tasklist" | "checklist"
        | "output" | "markdown" | "case-sensitive" | "comment" | "comment-discussion" | "wand" | "eye" | "replace" | "keyboard-tab" => "charts.purple",
        _ => return None,
    })
}

/// The icon of a command's area by its id, which no display language changes.
fn command_area(id: &str) -> Option<&'static str> {
    const AREAS: &[(&str, &str)] = &[
        ("git.", "git-branch"),
        ("rscode.affectedTests", "beaker"),
        ("rscode.ciStatus", "pass"),
        ("rscode.environment", "tools"),
        ("rscode.logReader", "output"),
        ("rscode.alreadyExists", "search"),
        ("rscode.worktrees", "git-branch"),
        ("rscode.databases", "database"),
        ("rscode.frameBudget", "dashboard"),
        ("rscode.mcpServers", "plug"),
        ("rscode.xcodeCoreData", "database"),
        ("rscode.reviewMap", "git-pull-request"),
        ("rscode.dependencyGuard", "shield"),
        ("rscode.projectSetup", "checklist"),
        ("rscode.services", "server-process"),
        ("rscode.http", "globe"),
        ("rscode.agent", "sparkle"),
        ("rscode.appState", "device-mobile"),
        ("rscode.appLog", "output"),
        ("rscode.debug", "debug-alt"),
        ("rscode.plans", "checklist"),
        ("rscode.renderCompare", "diff"),
        ("rscode.coremlInspector", "circuit-board"),
        ("rscode.secretGuard", "key"),
        ("rscode.translations", "globe"),
        ("rscode.migrationSafety", "database"),
        ("rscode.targetConditions", "symbol-ruler"),
        ("rscode.apiContract", "diff"),
        ("rscode.ozma", "database"),
        ("rscode.schemes", "play"),
        ("rscode.metalSandbox", "circuit-board"),
        ("rscode.git", "git-branch"),
        ("rscode.xcode", "device-mobile"),
        ("workbench.scm", "source-control"),
        ("workbench.view.scm", "source-control"),
        ("workbench.action.terminal", "terminal"),
        ("workbench.action.debug", "debug-alt"),
        ("workbench.debug", "debug-alt"),
        ("debug.", "debug-alt"),
        ("editor.debug", "debug-alt"),
        ("workbench.view.debug", "debug-alt"),
        ("workbench.action.tasks", "tasklist"),
        ("testing.", "beaker"),
        ("workbench.view.testing", "beaker"),
        ("notebook.", "notebook"),
        ("jupyter.", "notebook"),
        ("workbench.extensions", "extensions"),
        ("workbench.view.extensions", "extensions"),
        ("extension.js-debug", "debug-alt"),
        ("extension.node-debug", "debug-alt"),
        ("extension.pwa", "debug-alt"),
        ("extension.", "extensions"),
        ("workbench.action.files", "file"),
        ("workbench.files", "file"),
        ("workbench.view.explorer", "files"),
        ("explorer.", "files"),
        ("workbench.action.search", "search"),
        ("workbench.view.search", "search"),
        ("search.", "search"),
        ("actions.find", "search"),
        ("editor.action.startFind", "search"),
        ("editor.action.nextMatch", "search"),
        ("editor.action.previousMatch", "search"),
        ("workbench.action.findInFiles", "search"),
        ("workbench.action.replaceInFiles", "search"),
        ("workbench.profiles", "account"),
        ("workbench.userDataProfile", "account"),
        ("workbench.action.openSettings", "settings-gear"),
        ("workbench.action.openGlobalSettings", "settings-gear"),
        ("workbench.action.openWorkspaceSettings", "settings-gear"),
        ("workbench.action.openGlobalKeybindings", "keyboard"),
        ("workbench.action.selectTheme", "symbol-color"),
        ("workbench.action.selectIconTheme", "symbol-color"),
        ("workbench.action.selectProductIconTheme", "symbol-color"),
        ("editor.fold", "fold"),
        ("editor.unfold", "unfold"),
        ("editor.toggleFold", "fold"),
        ("editor.action.format", "wand"),
        ("editor.action.clipboard", "copy"),
        ("editor.action.comment", "comment"),
        ("editor.action.insertSnippet", "symbol-snippet"),
        ("workbench.action.openSnippets", "symbol-snippet"),
        ("markdown.", "markdown"),
        ("emmet.", "code"),
        ("typescript.", "code"),
        ("references-view.", "references"),
        ("merge-conflict.", "git-merge"),
        ("npm.", "package"),
        ("ipynb.", "notebook"),
        ("json.", "json"),
        ("pdfPreview.", "file-pdf"),
        ("javascript.", "code"),
        ("workbench.action.quickOpen", "search"),
        ("workbench.action.goto", "arrow-right"),
        ("workbench.action.navigate", "arrow-right"),
        ("workbench.action.output", "output"),
        ("workbench.action.showLogs", "output"),
        ("workbench.action.markers", "warning"),
        ("workbench.actions.view.problems", "warning"),
        ("workbench.action.newWindow", "window"),
        ("workbench.action.closeWindow", "window"),
        ("workbench.action.switchWindow", "multiple-windows"),
        ("workbench.action.reloadWindow", "refresh"),
        ("workbench.action.zoom", "window"),
        ("workbench.action.openIssueReporter", "question"),
        ("workbench.action.openDocumentation", "question"),
        ("workbench.action.showAbout", "question"),
        ("workbench.trust", "shield"),
        ("update.", "cloud-download"),
        ("islecode.agent", "sparkle"),
        ("islecode.database", "database"),
        ("databases.", "database"),
        ("ozma.", "database"),
        ("xcode.", "device-mobile"),
        ("undo", "discard"),
        ("redo", "redo"),
        ("diffEditor", "diff"),
        ("toggle.diff", "diff"),
        ("multiDiffEditor", "diff"),
        ("files.", "file"),
        ("copyFilePath", "copy"),
        ("copyRelativeFilePath", "copy"),
        ("revealFileInOS", "folder-opened"),
        ("tree.", "list-flat"),
        ("list.", "list-flat"),
        ("remote.tunnel", "globe"),
        ("sessions.ports", "globe"),
        ("sessions.", "sparkle"),
        ("aiCustomization", "sparkle"),
        ("planReviewFeedback", "sparkle"),
        ("voiceTranscripts", "sparkle"),
        ("~remote", "globe"),
        ("breadcrumbs.", "layout"),
        ("menu.", "layout"),
        ("showCustomTitleBar", "window"),
        ("hideCustomTitleBar", "window"),
        ("perf", "dashboard"),
        ("noteMultiCursor", "edit"),
        ("interactive.", "terminal"),
        ("repl.", "debug-console"),
        ("problems.", "warning"),
        ("merge", "git-merge"),
        ("imagePreview", "file-media"),
        ("resetGettingStarted", "book"),
        ("welcome.", "book"),
        ("inlayHints", "unmute"),
        ("signals.", "unmute"),
        ("accessibility.", "unmute"),
        ("developer.", "tools"),
        ("outline.", "list-tree"),
        ("timeline.", "history"),
        ("refactorPreview", "diff"),
        ("notification", "bell"),
        ("jsExcludedCallers", "debug-alt"),
        ("_manageTrustedMCP", "plug"),
        ("pullRequests", "git-pull-request"),
        ("rscode.toolWindows", "layout"),
        ("rscode.scratch", "new-file"),
        ("rscode.formDesigner", "layout"),
        ("rscode.openQuickly", "search"),
        ("rscode.projects", "folder"),
        ("rscode.revealInNavigator", "files"),
        ("rscode.keymap", "keyboard"),
        ("zedSupport", "code"),
        ("rscode.pullRequestBrief", "git-pull-request"),
        ("rscode.memoryGraph", "dashboard"),
        ("rscode.provenance", "sparkle"),
        ("rscode.simCamera", "device-mobile"),
    ];
    AREAS.iter().find(|(prefix, _)| id.starts_with(prefix)).map(|(_, icon)| *icon)
}

fn named(text: &str, table: &[(&str, &'static str)]) -> Option<&'static str> {
    table.iter().find(|(word, _)| text.contains(word)).map(|(_, icon)| *icon)
}

/// The icon of a command: its area, then what its id names, the part of the app, what its id or its category hints at,
/// and only then that it is an extension's.
pub(super) fn command_icon(id: &str, label: &str) -> &'static str {
    const TOPICS: &[(&str, &str)] = &[
        ("debug", "debug-alt"),
        ("breakpoint", "debug-alt"),
        ("terminal", "terminal"),
        ("notebook", "notebook"),
        ("agent", "sparkle"),
        ("copilot", "sparkle"),
        ("chat", "sparkle"),
        ("theme", "symbol-color"),
    ];
    const PARTS: &[(&str, &str)] = &[("editor.", "edit"), ("cursor", "edit"), ("workbench.", "layout")];
    // Short words are parts of others in the ids of the app itself.
    const HINTS: &[(&str, &str)] = &[
        ("test", "beaker"),
        ("setting", "settings-gear"),
        ("format", "wand"),
        ("docker", "package"),
        ("database", "database"),
        ("sql", "database"),
        ("git", "git-branch"),
        ("markdown", "markdown"),
        ("search", "search"),
        ("run", "play"),
        ("log", "output"),
    ];
    if let Some(icon) = command_area(id) {
        return icon;
    }
    let id = id.to_ascii_lowercase();
    let part = || PARTS.iter().find(|(prefix, _)| id.starts_with(prefix)).map(|(_, icon)| *icon);
    if let Some(icon) = named(&id, TOPICS).or_else(part).or_else(|| named(&id, HINTS)) {
        return icon;
    }
    let category = label.split_once(':').map_or("", |(category, _)| category).to_ascii_lowercase();
    named(&category, TOPICS).or_else(|| named(&category, HINTS)).unwrap_or("extensions")
}

/// Xcode's letters and color for a kind of symbol, by its codicon.
pub(super) fn symbol_letters(icon: &str) -> (&'static str, u32) {
    match icon.trim_start_matches("symbol-") {
        "class" => ("C", 0xb14bd8),
        "struct" | "structure" => ("S", 0xb14bd8),
        "enum" => ("E", 0xb14bd8),
        "interface" => ("Pr", 0xb14bd8),
        "type-parameter" => ("T", 0xb14bd8),
        "enum-member" => ("K", 0x2f9e8f),
        "constant" => ("K", 0x2f9e8f),
        "method" | "constructor" => ("M", 0x2f7fe0),
        "function" => ("f", 0x2f7fe0),
        "property" | "field" => ("P", 0x2f9e8f),
        "variable" => ("V", 0x2f9e8f),
        "module" | "namespace" | "package" => ("N", 0xc98a1b),
        "event" => ("Ev", 0xc98a1b),
        "operator" => ("Op", 0x2f7fe0),
        _ => ("#", 0x7a8699),
    }
}

/// The kinds of symbols `symbol_letters` knows; other `symbol-` icons are pictures of something else.
pub(super) fn is_symbol_kind(icon: &str) -> bool {
    icon.starts_with("symbol-") && (symbol_letters(icon).0 != "#" || matches!(icon, "symbol-string" | "symbol-number" | "symbol-boolean" | "symbol-array" | "symbol-object" | "symbol-key" | "symbol-null"))
}

pub(super) fn symbol_tile(icon: &str, size: f32) -> Div {
    let (letters, color) = symbol_letters(icon);
    div().size(px(size)).flex_none().rounded(px((size / 4.).round())).flex().items_center().justify_center().bg(rgb(color)).text_color(gpui::white()).text_size(px(size * 0.54)).font_weight(FontWeight::SEMIBOLD).child(letters)
}

/// The letters and the color a language is known by.
fn language_mark(language: &str) -> Option<(&'static str, &'static str)> {
    Some(match language {
        "apacheconf" => ("Ap", "charts.red"),
        "bat" => (">_", "charts.green"),
        "bibtex" => ("Bib", "charts.yellow"),
        "c" => ("C", "charts.blue"),
        "clojure" => ("Clj", "charts.green"),
        "coffeescript" => ("Cf", "charts.orange"),
        "cpp" => ("C++", "charts.blue"),
        "cuda-cpp" => ("Cu", "charts.green"),
        "csharp" => ("C#", "charts.purple"),
        "css" => ("#", "charts.blue"),
        "dart" => ("Da", "charts.blue"),
        "diff" => ("±", "charts.orange"),
        "dockercompose" => ("Dc", "charts.blue"),
        "dockerfile" => ("Do", "charts.blue"),
        "dotenv" => (".e", "charts.yellow"),
        "fsharp" => ("F#", "charts.blue"),
        "git-commit" => ("Gc", "charts.orange"),
        "git-rebase" => ("Gr", "charts.orange"),
        "go" => ("Go", "charts.blue"),
        "groovy" => ("Gv", "charts.green"),
        "handlebars" => ("Hb", "charts.orange"),
        "hlsl" => ("Hl", "charts.purple"),
        "html" => ("<>", "charts.orange"),
        "ignore" => ("Ig", "charts.orange"),
        "ini" => ("In", "charts.yellow"),
        "jade" => ("Pu", "charts.orange"),
        "java" => ("Ja", "charts.red"),
        "javascript" => ("JS", "charts.yellow"),
        "javascriptreact" => ("JX", "charts.blue"),
        "json" => ("{}", "charts.yellow"),
        "jsonc" => ("{}", "charts.yellow"),
        "jsonl" => ("{}", "charts.yellow"),
        "julia" => ("Jl", "charts.purple"),
        "kotlin" => ("Kt", "charts.purple"),
        "latex" => ("Tx", "charts.green"),
        "tex" => ("Tx", "charts.green"),
        "less" => ("Le", "charts.blue"),
        "lua" => ("Lu", "charts.blue"),
        "makefile" => ("Mk", "charts.orange"),
        "markdown" => ("Md", "charts.blue"),
        "objective-c" => ("OC", "charts.blue"),
        "objective-cpp" => ("O+", "charts.blue"),
        "perl" => ("Pl", "charts.purple"),
        "php" => ("php", "charts.purple"),
        "plaintext" => ("Aa", "charts.blue"),
        "powershell" => ("PS", "charts.blue"),
        "properties" => ("Pr", "charts.yellow"),
        "python" => ("Py", "charts.yellow"),
        "r" => ("R", "charts.blue"),
        "raku" => ("Rk", "charts.purple"),
        "razor" => ("Rz", "charts.purple"),
        "restructuredtext" => ("Rst", "charts.green"),
        "ruby" => ("Rb", "charts.red"),
        "rust" => ("Rs", "charts.orange"),
        "scala" => ("Sc", "charts.red"),
        "scss" => ("Sc", "charts.red"),
        "shaderlab" => ("Sh", "charts.green"),
        "shellscript" => ("$_", "charts.green"),
        "sql" => ("SQL", "charts.yellow"),
        "funql" => ("FQ", "charts.purple"),
        "swift" => ("Sw", "charts.orange"),
        "typescript" => ("TS", "charts.blue"),
        "typescriptreact" => ("TX", "charts.blue"),
        "vb" => ("VB", "charts.purple"),
        "xml" => ("</>", "charts.green"),
        "xsl" => ("Xs", "charts.green"),
        "yaml" => ("Y", "charts.red"),
        "zig" => ("Zg", "charts.yellow"),
        "elixir" => ("Ex", "charts.purple"),
        "haskell" => ("Hs", "charts.purple"),
        "toml" => ("Tm", "charts.orange"),
        "vue" => ("V", "charts.green"),
        "svelte" => ("Sv", "charts.red"),
        "log" => ("Lg", "charts.green"),
        "http" => ("HT", "charts.green"),
        _ => return None,
    })
}

impl Workbench {
    /// `icon` on a wash of its color. High contrast themes have neither the wash nor the color.
    pub(super) fn icon_tile(&self, icon: &str, color: Option<Rgba>, size: f32, text: Rgba, row: Option<Rgba>) -> Div {
        let tile = div().size(px(size)).flex_none().rounded(px((size * 0.27).round())).flex().items_center().justify_center();
        let glyph = (size * 0.58).round();
        if self.theme.kind.is_high_contrast() {
            return tile.child(self.icon(icon, glyph + 1., glyph, text));
        }
        let color = color.filter(|color| row.is_none_or(|row| contrast_ratio(*color, row) >= READABLE)).unwrap_or(Rgba { a: text.a * 0.85, ..text });
        tile.bg(Rgba { a: 0.15, ..color }).child(self.icon(icon, glyph + 1., glyph, color))
    }

    /// A language that the icon theme has no icon for: its mark in its color, or the neutral icon of code.
    pub(super) fn language_tile(&self, language: &str, size: f32, text: Rgba, row: Option<Rgba>) -> Div {
        let Some((mark, color)) = language_mark(language) else { return self.icon_tile("code", None, size, text, row) };
        let share = if mark.chars().count() > 2 { 0.36 } else { 0.46 };
        let tile = div().size(px(size)).flex_none().rounded(px((size * 0.27).round())).flex().items_center().justify_center().text_size(px((size * share).round())).font_weight(FontWeight::BOLD).child(mark);
        if self.theme.kind.is_high_contrast() {
            return tile.text_color(text);
        }
        let color = self.theme.color(color).filter(|color| row.is_none_or(|row| contrast_ratio(*color, row) >= READABLE)).unwrap_or(text);
        tile.bg(Rgba { a: 0.16, ..color }).text_color(color)
    }

    /// `icon` in its color and without a tile, for a dense tree: a selected row's text color where the two would not contrast.
    pub(in crate::workbench) fn tree_icon(&self, icon: &str, size: f32, text: Rgba, row: Option<Rgba>) -> Div {
        let color = self.tint_of(icon).filter(|color| !self.theme.kind.is_high_contrast() && row.is_none_or(|row| contrast_ratio(*color, row) >= READABLE));
        self.icon(icon, size, size, color.unwrap_or(Rgba { a: text.a * 0.85, ..text })).flex_none()
    }

    /// The icon theme's icon of a language, or the language's mark.
    pub(in crate::workbench) fn language_glyph(&self, language: &str, size: f32, text: Rgba, muted: Rgba, row: Option<Rgba>) -> Div {
        // An icon theme knows a language by its files, few of them by its name too.
        let extension = self.languages.extensions(language).first().map_or("", |extension| *extension);
        let file = std::path::PathBuf::from(format!("sample{extension}"));
        let icons = self.file_icons.as_ref().filter(|icons| icons.tells_apart(&file, language, self.theme.kind));
        icons.and_then(|icons| icons.file_icon(&file, language, self.theme.kind, 15., size, muted)).unwrap_or_else(|| self.language_tile(language, size, text, row))
    }

    pub(super) fn tint_of(&self, icon: &str) -> Option<Rgba> {
        self.theme.color(icon_tint(icon)?)
    }

    /// A color theme as its editor: the background with the text, the keywords and the strings on it.
    pub(super) fn theme_swatches(&self, id: &str, size: f32) -> Option<Div> {
        let [background, colors @ ..] = *self.quick_inputs.swatches.get(id)?;
        let rim = Rgba { a: 0.18, ..self.foreground_or("quickInput.foreground") };
        Some(
            div()
                .w(px(size * 1.5))
                .h(px(size - 2.))
                .flex_none()
                .rounded(px(6.))
                .border_1()
                .border_color(rim)
                .bg(background)
                .flex()
                .items_center()
                .justify_center()
                .gap(px(2.))
                .children(colors.map(|color| div().size(px(6.)).rounded_full().bg(color))),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_has_the_icon_of_its_area() {
        let icon = |id| command_icon(id, "");
        assert_eq!(["git.checkout", "workbench.action.terminal.new", "editor.action.formatDocument", "editor.action.rename", "workbench.action.toggleSidebarVisibility"].map(icon), ["git-branch", "terminal", "wand", "edit", "layout"]);
        assert_eq!(["extension.js-debug.addXHRBreakpoints", "rscode.affectedTests.run", "workbench.action.createTerminalEditor"].map(icon), ["debug-alt", "beaker", "terminal"], "what it does before where it is from");
        assert_eq!((command_icon("vendor.start", "Docker: Start"), command_icon("vendor.start", "Vendor: Start")), ("package", "extensions"));
    }

    /// No command of the port or of its own extensions falls back to the icon of an extension.
    #[test]
    fn every_command_of_ours_has_an_area() {
        let extensions = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions");
        let mut ids: Vec<String> = crate::command_palette::menu(&[]).into_iter().map(|item| item.id).collect();
        for folder in std::fs::read_dir(extensions).unwrap().flatten() {
            let Ok(text) = std::fs::read_to_string(folder.path().join("package.json")) else { continue };
            let manifest: serde_json::Value = serde_json::from_str(&text).unwrap();
            ids.extend(manifest["contributes"]["commands"].as_array().into_iter().flatten().filter_map(|command| command["command"].as_str().map(str::to_owned)));
        }
        let missed: Vec<_> = ids.iter().filter(|id| command_icon(id, "") == "extensions" && !id.contains("xtension")).collect();
        assert!(missed.is_empty(), "{missed:?}");
    }

    #[test]
    fn every_command_icon_has_a_color_or_is_neutral_on_purpose() {
        for icon in ["git-branch", "terminal", "debug-alt", "beaker", "extensions", "search", "layout", "tasklist"] {
            assert!(icon_tint(icon).is_some(), "{icon}");
        }
        assert_eq!(icon_tint("settings-gear"), None);
    }

    #[test]
    fn only_kinds_of_symbols_have_letters() {
        assert!(is_symbol_kind("symbol-class") && is_symbol_kind("symbol-string"));
        assert!(!is_symbol_kind("symbol-color") && !is_symbol_kind("symbol-snippet") && !is_symbol_kind("file"));
    }
}
