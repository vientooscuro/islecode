//! The pictures of the rows of a popover: a codicon in a small tile, in the color of what it stands for.

use gpui::{Div, FontWeight, Rgba, div, prelude::*, px, rgb};

use super::Workbench;
use crate::theme::contrast_ratio;

/// Under this contrast to the focused row an icon takes the row's text color.
const READABLE: f64 = 2.4;

/// The theme color of what a codicon stands for; none for one that says nothing by a color.
pub(super) fn icon_tint(icon: &str) -> Option<&'static str> {
    Some(match icon {
        "git-branch" | "folder" | "folder-opened" | "root-folder" | "root-folder-opened" | "file" | "files" | "file-code" | "code" | "account" | "person" | "layout" | "window" | "multiple-windows" | "globe" | "question" | "info"
        | "book" | "list-flat" | "whole-word" | "database" | "device-mobile" => "charts.blue",
        "add" | "plus" | "new-file" | "new-folder" | "terminal" | "play" | "run" | "run-all" | "beaker" | "check" | "pass" | "vm-running" | "terminal-bash" | "terminal-powershell" | "folder-library" | "arrow-right" | "git-commit" => "charts.green",
        "tag" | "warning" | "lightbulb" | "key" | "lock" | "shield" | "star" | "star-full" | "edit" | "pencil" | "pinned" | "bell" | "zap" => "charts.yellow",
        "git-stash" | "archive" | "package" | "debug" | "debug-alt" | "debug-start" | "debug-console" | "bug" | "discard" | "refresh" | "notebook" | "flame" | "cloud-download" | "symbol-ruler" | "tools" => "charts.orange",
        "trash" | "error" | "stop" | "debug-stop" | "circle-slash" | "stop-circle" => "charts.red",
        "cloud" | "repo" | "remote" | "git-merge" | "git-pull-request" | "source-control" | "extensions" | "search" | "history" | "clock" | "sparkle" | "symbol-color" | "symbol-snippet" | "paintcan" | "color-mode" | "tasklist" | "checklist"
        | "output" | "markdown" | "case-sensitive" | "comment" | "comment-discussion" | "wand" => "charts.purple",
        _ => return None,
    })
}

/// The icon of a command's area, by its id, which no display language changes.
pub(in crate::workbench) fn command_icon(id: &str) -> Option<&'static str> {
    const AREAS: &[(&str, &str)] = &[
        ("git.", "git-branch"),
        ("rscode.git", "git-branch"),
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
        ("editor.", "edit"),
        ("cursor", "edit"),
        ("markdown.", "markdown"),
        ("emmet.", "code"),
        ("typescript.", "code"),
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
        ("rscode.agent", "sparkle"),
        ("islecode.agent", "sparkle"),
        ("rscode.database", "database"),
        ("islecode.database", "database"),
        ("databases.", "database"),
        ("ozma.", "database"),
        ("rscode.xcode", "device-mobile"),
        ("xcode.", "device-mobile"),
        ("workbench.action.", "layout"),
        ("workbench.", "layout"),
    ];
    /// What an extension's command is about, when its id says it.
    const TOPICS: &[(&str, &str)] = &[("test", "beaker"), ("debug", "debug-alt"), ("git", "git-branch"), ("terminal", "terminal"), ("agent", "sparkle"), ("theme", "symbol-color"), ("setting", "settings-gear"), ("format", "wand")];
    let area = AREAS.iter().find(|(prefix, _)| id.starts_with(prefix)).map(|(_, icon)| *icon);
    area.or_else(|| {
        let id = id.to_ascii_lowercase();
        TOPICS.iter().find(|(topic, _)| id.contains(topic)).map(|(_, icon)| *icon)
    })
    .or_else(|| id.contains('.').then_some("extensions"))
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
        let icon = |id| command_icon(id);
        assert_eq!(["git.checkout", "workbench.action.terminal.new", "editor.action.formatDocument", "editor.action.rename"].map(icon), [Some("git-branch"), Some("terminal"), Some("wand"), Some("edit")]);
        assert_eq!(icon("workbench.action.toggleSidebarVisibility"), Some("layout"));
        assert_eq!(["affectedTests.run", "someExtension.run", "noop"].map(icon), [Some("beaker"), Some("extensions"), None]);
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
