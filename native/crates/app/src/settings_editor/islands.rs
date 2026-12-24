//! The categories of the Settings editor in the Islands design, after IntelliJ IDEA's settings dialog. A setting shows on
//! the page with its longest matching pattern, so a new upstream setting always finds a page.

use serde_json::{Value, json};

use super::{ADVANCED_SETTING_TAG, Group, Icon, code_style, has_tag, matches_language_overridable, sort_settings, wordify_key};
use crate::default_settings::Setting;

/// What a category shows besides its settings.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Page {
    #[default]
    Settings,
    /// The editor font over a sample of code.
    Font,
    Keymap,
    /// The settings of the `[language]` block beside a sample; the general page has no language.
    CodeStyle(Option<&'static str>),
    ColorScheme(ColorArea),
    /// Xcode's own settings, read from its tools.
    #[cfg(target_os = "macos")]
    Xcode(XcodePage),
}

impl Page {
    /// The page has content of its own, so its category stays without a setting.
    pub fn stands_alone(self) -> bool {
        #[cfg(target_os = "macos")]
        if let Page::Xcode(_) = self {
            return true;
        }
        false
    }

    /// What a search finds the page by besides its name.
    fn keywords(self) -> &'static str {
        #[cfg(target_os = "macos")]
        if let Page::Xcode(page) = self {
            return page.keywords();
        }
        ""
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum XcodePage {
    Accounts,
    Locations,
    Components,
}

#[cfg(target_os = "macos")]
impl XcodePage {
    fn keywords(self) -> &'static str {
        match self {
            XcodePage::Accounts => "xcode apple id account sign in login team app store connect api key signing upload",
            XcodePage::Locations => "xcode derived data archives compilation cache command line tools xcode-select custom paths build location",
            XcodePage::Components => "xcode platforms simulators runtimes sdk metal toolchain macos ios watchos tvos visionos",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ColorArea {
    General,
    LanguageDefaults,
    Console,
}

struct Section {
    title: &'static str,
    /// Keys, or prefixes ending in `*`, in the order the page shows them.
    patterns: &'static [&'static str],
    /// The settings belong to another page and show here too.
    borrowed: bool,
}

struct Node {
    id: &'static str,
    icon: &'static str,
    label: &'static str,
    page: Page,
    sections: &'static [Section],
    children: &'static [Node],
}

const fn section(title: &'static str, patterns: &'static [&'static str]) -> Section {
    Section { title, patterns, borrowed: false }
}

const fn borrowed(title: &'static str, patterns: &'static [&'static str]) -> Section {
    Section { title, patterns, borrowed: true }
}

const fn leaf(id: &'static str, icon: &'static str, label: &'static str, sections: &'static [Section]) -> Node {
    Node { id, icon, label, page: Page::Settings, sections, children: &[] }
}

const SCHEME: Section = borrowed("", &["workbench.colorTheme", "workbench.preferredDarkColorTheme", "workbench.preferredLightColorTheme", "workbench.preferredHighContrastColorTheme", "workbench.preferredHighContrastLightColorTheme"]);

const TREE: &[Node] = &[
    Node {
        id: "appearance",
        icon: "window",
        label: "Appearance & Behavior",
        page: Page::Settings,
        sections: &[],
        children: &[
            leaf("appearance/appearance", "paintcan", "Appearance", &[
                section("Theme", &["workbench.colorTheme", "window.autoDetectColorScheme", "workbench.preferredDarkColorTheme", "workbench.preferredLightColorTheme", "workbench.iconTheme", "workbench.productIconTheme", "window.appIcon", "window.systemColorTheme"]),
                section("Interface", &["rscode.design", "window.zoomLevel", "window.zoomPerWindow", "window.density.*", "workbench.fontAliasing", "workbench.reduceTransparency", "workbench.modernUIFrostedGlass*", "workbench.shadows"]),
                borrowed("Editor Font", &["editor.fontFamily", "editor.fontSize", "editor.lineHeight", "editor.fontLigatures"]),
                section("High Contrast", &["window.autoDetectHighContrast", "workbench.preferredHighContrast*"]),
                section("Customization", &["workbench.appearanceCustomization.*", "workbench.sizeCustomizations"]),
            ]),
            leaf("appearance/accessibility", "person", "Accessibility", &[
                section("", &["workbench.reduceMotion", "editor.accessibility*", "accessibility.*", "editor.screenReader*", "editor.renderRichScreenReaderContent"]),
                section("Signals", &["accessibility.signal*"]),
            ]),
            leaf("appearance/toolWindows", "layout", "Tool Windows", &[
                section("", &["rscode.toolWindows.*", "workbench.sideBar.location"]),
                section("Activity Bar", &["workbench.activityBar.*"]),
                section("Panel", &["workbench.panel.*"]),
                section("Secondary Side Bar", &["workbench.secondarySideBar.*"]),
                section("Views", &["workbench.view.*", "workbench.sash.*", "workbench.namedLayouts.*"]),
            ]),
            leaf("appearance/toolbars", "layout-menubar", "Menus and Toolbars", &[
                section("Title Bar", &["window.title", "window.titleSeparator", "rscode.runWidget.enabled", "window.commandCenter", "workbench.layoutControl.*", "workbench.navigationControl.*", "workbench.accounts.*", "window.titleBarStyle", "window.customTitleBarVisibility", "window.doubleClickIconToClose"]),
                section("Menus and Dialogs", &["window.menuStyle", "window.dialogStyle"]),
                section("Status Bar", &["workbench.statusBar.*"]),
            ]),
            leaf("appearance/projectView", "folder", "Project View", &[section("", &["explorer.*"]), section("Open Editors", &["explorer.openEditors.*"]), section("File Nesting", &["explorer.fileNesting.*"])]),
            leaf("appearance/structureView", "symbol-structure", "Structure View", &[section("", &["outline.*"]), section("Shown Elements", &["outline.show*"])]),
            leaf("appearance/lists", "list-unordered", "Lists and Trees", &[section("Lists", &["workbench.list.*"]), section("Trees", &["workbench.tree.*"]), section("Hovers", &["workbench.hover.*"])]),
            leaf("appearance/quickOpen", "search", "Search Everywhere", &[section("Quick Open", &["workbench.quickOpen.*"]), section("Command Palette", &["workbench.commandPalette.*"])]),
            leaf("appearance/notifications", "bell", "Notifications", &[section("", &["workbench.notifications.*", "workbench.tips.*", "onboarding.*"])]),
            leaf("appearance/presentation", "screen-full", "Zen and Presentation Modes", &[section("Zen Mode", &["zenMode.*"]), section("Centered Layout", &["workbench.editor.centeredLayout*"]), section("Screencast Mode", &["screencastMode.*"])]),
            Node {
                id: "appearance/system",
                icon: "settings-gear",
                label: "System Settings",
                page: Page::Settings,
                sections: &[
                    section("Startup and Closing", &["workbench.startupEditor", "window.restoreWindows", "window.restoreFullscreen", "window.confirmBeforeClose", "window.closeWhenEmpty", "window.confirmSaveUntitledWorkspace", "files.hotExit", "workbench.welcomePage.*"]),
                    section("Project Tabs", &["rscode.projectTabs.*"]),
                    section("Opening Projects and Files", &["window.openFilesInNewWindow", "window.openFoldersInNewWindow", "window.openWithoutArgumentsInNewWindow", "window.newWindow*", "window.native*", "window.clickThroughInactive"]),
                    section("Other", &["window.*", "workbench.*", "application.*"]),
                ],
                children: &[
                    leaf("appearance/system/updates", "cloud-download", "Updates", &[section("", &["update.*"])]),
                    leaf("appearance/system/proxy", "globe", "HTTP Proxy", &[section("", &["http.*", "network.*"])]),
                    leaf("appearance/system/telemetry", "pulse", "Data Sharing", &[section("", &["telemetry.*"])]),
                    leaf("appearance/system/trust", "shield", "Trusted Locations", &[section("", &["security.*", "workbench.trustedDomains.*"])]),
                    leaf("appearance/system/settings", "settings", "Settings Editor", &[section("", &["workbench.settings.*", "settingsSync.*"])]),
                ],
            },
        ],
    },
    Node { id: "keymap", icon: "keyboard", label: "Keymap", page: Page::Keymap, sections: &[section("", &["keyboard.*"])], children: &[] },
    Node {
        id: "editor",
        icon: "edit",
        label: "Editor",
        page: Page::Settings,
        sections: &[],
        children: &[
            Node {
                id: "editor/general",
                icon: "file-code",
                label: "General",
                page: Page::Settings,
                sections: &[
                    section("Mouse Control", &["editor.mouseWheelZoom", "editor.mouse*", "editor.dragAndDrop", "editor.dropIntoEditor.*", "editor.doubleClick*", "editor.columnSelection", "editor.multiCursor*"]),
                    section("Scrolling", &["editor.smoothScrolling", "editor.scroll*", "editor.fastScrollSensitivity", "editor.inertialScroll"]),
                    section("Soft Wraps", &["editor.wordWrap*", "editor.wrapping*", "editor.wrapOn*", "editor.wordBreak"]),
                    section("Clipboard", &["editor.copyWithSyntaxHighlighting", "editor.emptySelectionClipboard", "editor.pasteAs.*"]),
                    section("Other", &["editor.*"]),
                ],
                children: &[
                    leaf("editor/general/appearance", "eye", "Appearance", &[
                        section("", &["editor.lineNumbers", "editor.renderWhitespace", "editor.render*", "editor.guides.*", "editor.bracketPair*", "editor.matchBrackets", "editor.rulers", "editor.glyphMargin", "editor.color*", "editor.defaultColorDecorators", "editor.roundedSelection", "editor.overviewRuler*", "editor.hideCursorInOverviewRuler", "editor.padding.*", "editor.letterSpacing", "editor.showUnused", "editor.showDeprecated"]),
                        section("Caret", &["editor.cursor*", "editor.overtypeCursorStyle"]),
                        section("Minimap", &["editor.minimap.enabled", "editor.minimap.*"]),
                    ]),
                    leaf("editor/general/tabs", "multiple-windows", "Editor Tabs", &[
                        section("Appearance", &["workbench.editor.showTabs", "workbench.editor.wrapTabs", "workbench.editor.showIcons", "workbench.editor.showTabIndex", "workbench.editor.tab*", "workbench.editor.pinned*", "workbench.editor.highlightModifiedTabs", "workbench.editor.labelFormat", "workbench.editor.title*", "workbench.editor.decorations.*", "workbench.editor.newTabButton", "workbench.editor.editorActionsLocation", "workbench.editor.alwaysShowEditorActions"]),
                        section("Preview Tabs", &["workbench.editor.enablePreview*"]),
                        section("Opening Policy", &["workbench.editor.openPositioning", "workbench.editor.openSideBySideDirection", "workbench.editor.revealIfOpen", "workbench.editor.split*", "workbench.editor.useModal"]),
                        section("Closing Policy", &["workbench.editor.limit.*", "workbench.editor.close*", "workbench.editor.preventPinnedEditorClose", "workbench.editor.focusRecentEditorAfterClose", "workbench.editor.restore*"]),
                        section("Custom Labels", &["workbench.editor.customLabels.*"]),
                        section("Other", &["workbench.editor.*", "workbench.editorAssociations", "workbench.diffEditorAssociations", "workbench.editorLargeFileConfirmation"]),
                    ]),
                    leaf("editor/general/completion", "lightbulb", "Code Completion", &[
                        section("", &["editor.quickSuggestions*", "editor.acceptSuggestion*", "editor.suggestOnTriggerCharacters", "editor.suggestSelection", "editor.tabCompletion", "editor.wordBasedSuggestions", "editor.snippet*", "editor.suggest*"]),
                        section("Parameter Info", &["editor.parameterHints.*"]),
                        section("Inline Completion", &["editor.inlineSuggest.*", "editor.inlineCompletions*"]),
                        section("Suggestion List", &["editor.suggest.*"]),
                    ]),
                    leaf("editor/general/smartKeys", "keyboard-tab", "Smart Keys", &[section("", &["editor.autoClosing*", "editor.autoSurround", "editor.linkedEditing", "editor.useTabStops", "editor.stickyTabStops", "editor.tabFocusMode", "editor.comments.*", "editor.overtypeOnPaste", "editor.trimWhitespaceOnDelete", "editor.smartSelect.*", "editor.wordSe*"])]),
                    leaf("editor/general/folding", "fold", "Code Folding", &[section("", &["editor.folding", "editor.folding*", "editor.showFoldingControls", "editor.unfoldOnClickAfterEndOfLine", "editor.defaultFoldingRangeProvider"])]),
                    leaf("editor/general/stickyLines", "pinned", "Sticky Lines", &[section("", &["editor.stickyScroll.*"])]),
                    leaf("editor/general/breadcrumbs", "milestone", "Breadcrumbs", &[section("", &["breadcrumbs.*"]), section("Shown Elements", &["breadcrumbs.show*"])]),
                    leaf("editor/general/find", "replace", "Find and Replace", &[section("", &["editor.find.*"])]),
                ],
            },
            leaf("editor/codeEditing", "code", "Code Editing", &[
                section("Highlighting", &["editor.occurrencesHighlight*", "editor.selectionHighlight*", "editor.selectedTextMatchMode", "editor.links"]),
                section("Quick Documentation", &["editor.hover.*"]),
                section("Intention Actions", &["editor.lightbulb.*", "editor.codeAction*"]),
                section("Go to Declaration", &["editor.gotoLocation.*", "editor.definitionLinkOpensInPeek", "editor.peekWidgetDefaultFocus", "editor.stablePeek"]),
                section("Rename", &["editor.rename*"]),
            ]),
            Node {
                id: "editor/font",
                icon: "text-size",
                label: "Font",
                page: Page::Font,
                sections: &[section("", &["editor.fontFamily", "editor.fontSize", "editor.lineHeight", "editor.fontWeight", "editor.fontLigatures", "editor.font*", "editor.allowVariableFonts*", "editor.allowVariableLineHeights"])],
                children: &[],
            },
            Node {
                id: "editor/colorScheme",
                icon: "symbol-color",
                label: "Color Scheme",
                page: Page::Settings,
                sections: &[borrowed("", &["workbench.colorTheme"]), section("", &["editor.semanticHighlighting.*", "workbench.colorCustomizations", "editor.tokenColorCustomizations", "editor.semanticTokenColorCustomizations"])],
                children: &[
                    Node { id: "editor/colorScheme/general", icon: "color-mode", label: "General", page: Page::ColorScheme(ColorArea::General), sections: &[SCHEME], children: &[] },
                    Node {
                        id: "editor/colorScheme/language",
                        icon: "symbol-keyword",
                        label: "Language Defaults",
                        page: Page::ColorScheme(ColorArea::LanguageDefaults),
                        sections: &[SCHEME, section("", &["rscode.semanticHighlighting.*"])],
                        children: &[],
                    },
                    Node { id: "editor/colorScheme/console", icon: "terminal", label: "Console Colors", page: Page::ColorScheme(ColorArea::Console), sections: &[SCHEME], children: &[] },
                ],
            },
            Node { id: "editor/codeStyle", icon: "wand", label: "Code Style", page: Page::CodeStyle(None), sections: CODE_STYLE_SECTIONS, children: &[] },
            leaf("editor/inspections", "warning", "Inspections", &[section("Problems", &["problems.*"]), section("Suspicious Characters", &["editor.unicodeHighlight.*", "editor.unusualLineTerminators"])]),
            leaf("editor/inlayHints", "info", "Inlay Hints", &[section("Inlay Hints", &["editor.inlayHints.*"]), section("Code Vision", &["editor.codeLens*"])]),
            leaf("editor/files", "files", "Files and Encodings", &[
                section("Saving", &["files.autoSave", "files.autoSave*", "files.saveConflictResolution", "files.refactoring.*", "files.participants.*"]),
                section("Encoding and Line Separators", &["files.encoding", "files.autoGuessEncoding", "files.candidateGuessEncodings", "files.eol"]),
                section("File Types", &["files.associations", "files.defaultLanguage"]),
                section("Excluded and Read-Only Files", &["files.exclude", "files.watcher*", "files.readonly*"]),
                section("Other", &["files.*"]),
            ]),
            leaf("editor/diff", "diff", "Diff and Merge", &[section("Diff", &["diffEditor.*", "multiDiffEditor.*"]), section("Merge", &["mergeEditor.*"])]),
        ],
    },
    Node {
        id: "versionControl",
        icon: "source-control",
        label: "Version Control",
        page: Page::Settings,
        sections: &[],
        children: &[
            leaf("versionControl/scm", "diff-modified", "Changes", &[section("", &["scm.*"])]),
            leaf("versionControl/git", "git-branch", "Git", &[section("", &["git.enabled", "git.path", "git.autofetch", "git.*"])]),
            leaf("versionControl/commit", "git-commit", "Commit", &[section("Checks Before a Commit or Push", &["rscode.commit.*"])]),
            leaf("versionControl/github", "github", "GitHub", &[section("", &["github.*"])]),
            leaf("versionControl/review", "comment-discussion", "Code Review", &[section("", &["comments.*"])]),
            leaf("versionControl/history", "history", "Local History", &[section("", &["workbench.localHistory.*", "timeline.*"])]),
        ],
    },
    Node {
        id: "build",
        icon: "play",
        label: "Build, Execution, Debugging",
        page: Page::Settings,
        sections: &[],
        children: &[
            leaf("build/debugger", "debug-alt", "Debugger", &[section("", &["debug.*", "launch"]), section("Console", &["debug.console.*"])]),
            leaf("build/tests", "beaker", "Tests", &[section("", &["testing.*"])]),
            leaf("build/tasks", "tasklist", "Tasks", &[section("", &["task.*"])]),
            Node {
                id: "build/xcode",
                icon: "device-mobile",
                label: "Xcode",
                page: Page::Settings,
                sections: &[
                    section("", &["rscode.xcode.applicationPath", "rscode.xcode.*"]),
                    section("Diagnostics", &["rscode.xcode.diagnostics.*"]),
                    section("Distribution", &["rscode.xcode.distribution.*"]),
                ],
                children: XCODE_PAGES,
            },
        ],
    },
    Node {
        id: "tools",
        icon: "tools",
        label: "Tools",
        page: Page::Settings,
        sections: &[],
        children: &[
            leaf("tools/terminal", "terminal", "Terminal", &[
                section("Font", &["terminal.integrated.fontFamily", "terminal.integrated.fontSize", "terminal.integrated.lineHeight", "terminal.integrated.letterSpacing", "terminal.integrated.font*"]),
                section("Shell", &["terminal.integrated.defaultProfile.osx", "terminal.integrated.defaultProfile.*", "terminal.integrated.cwd", "terminal.integrated.env.*", "terminal.integrated.profiles.*", "terminal.integrated.automationProfile.*", "terminal.integrated.inheritEnv", "terminal.integrated.shellIntegration.*"]),
                section("Appearance", &["terminal.integrated.cursor*", "terminal.integrated.minimumContrastRatio", "terminal.integrated.scrollback", "terminal.integrated.defaultLocation", "terminal.integrated.tabs.*", "terminal.integrated.stickyScroll.*"]),
                section("Suggestions", &["terminal.integrated.suggest.*"]),
                section("Other", &["terminal.*"]),
            ]),
            leaf("tools/search", "search", "Search", &[section("", &["search.*"])]),
            leaf("tools/agents", "sparkle", "Agents", &[section("Agents", &["rscode.agents.*"]), section("Agent Activity", &["rscode.agentActivity.*"]), section("Turn Checkpoints", &["rscode.agentCheckpoints.enabled", "rscode.agentCheckpoints.*"])]),
            leaf("tools/languageServers", "server-process", "Language Servers", &[section("", &["rscode.languageServers.*"])]),
            leaf("tools/output", "output", "Output", &[section("", &["output.*"])]),
            leaf("tools/notebooks", "notebook", "Notebooks", &[section("", &["notebook.*", "interactiveWindow.*"])]),
            leaf("tools/browsers", "browser", "Web Browsers and Preview", &[section("", &["workbench.external*", "mediaPreview.*", "imageCarousel.*"])]),
        ],
    },
    // The installed extensions follow as its categories.
    leaf("extensions", "extensions", "Extensions", &[section("", &["extensions.autoUpdate", "extensions.*"])]),
];

#[cfg(target_os = "macos")]
const XCODE_PAGES: &[Node] = &[
    Node { id: "build/xcode/accounts", icon: "account", label: "Apple Accounts", page: Page::Xcode(XcodePage::Accounts), sections: &[], children: &[] },
    Node { id: "build/xcode/locations", icon: "folder-opened", label: "Locations", page: Page::Xcode(XcodePage::Locations), sections: &[], children: &[] },
    Node { id: "build/xcode/components", icon: "package", label: "Components", page: Page::Xcode(XcodePage::Components), sections: &[], children: &[] },
];
#[cfg(not(target_os = "macos"))]
const XCODE_PAGES: &[Node] = &[];

const CODE_STYLE_SECTIONS: &[Section] = &[
    section("Tabs and Indents", &["editor.insertSpaces", "editor.tabSize", "editor.indentSize", "editor.detectIndentation", "editor.autoIndent", "editor.autoIndent*", "editor.trimAutoWhitespace"]),
    section("Reformat Code", &["editor.formatOnSave", "editor.formatOnSaveMode", "editor.formatOnPaste", "editor.formatOnType", "editor.defaultFormatter"]),
    section("On Save", &["files.trimTrailingWhitespace", "files.trimTrailing*", "files.insertFinalNewline", "files.trimFinalNewlines"]),
];

/// The settings of a language's page, all of which a `[language]` block can hold.
const LANGUAGE_SECTIONS: &[Section] = &[
    borrowed("Tabs and Indents", &["editor.insertSpaces", "editor.tabSize", "editor.autoIndent"]),
    borrowed("Wrapping", &["editor.wordWrap", "editor.wordWrapColumn"]),
    borrowed("Reformat Code", &["editor.formatOnSave", "editor.formatOnPaste", "editor.formatOnType", "editor.defaultFormatter"]),
    borrowed("Brackets and Quotes", &["editor.autoClosingBrackets", "editor.autoClosingQuotes", "editor.autoSurround"]),
    borrowed("On Save", &["files.trimTrailingWhitespace", "files.insertFinalNewline", "files.trimFinalNewlines"]),
];

/// The parts of upstream this app has no feature for: only a search finds their settings.
const REMOVED: &[&str] = &["chat.", "inlineChat.", "mcp.", "agents.", "sessions.", "dictation.", "remote.", "issueReporter."];

/// The bundled extensions whose settings have a page of their own instead of one under Extensions.
const BUNDLED: &[&str] = &["rscode.", "git.", "github."];

/// The length of `pattern`'s literal part when it matches `key`, an exact key before any prefix.
fn match_length(pattern: &str, key: &str) -> Option<usize> {
    match pattern.strip_suffix('*') {
        Some(prefix) => key.starts_with(prefix).then_some(prefix.len()),
        None => (pattern == key).then_some(usize::MAX),
    }
}

pub(super) fn is_removed(key: &str) -> bool {
    REMOVED.iter().any(|prefix| key.starts_with(prefix))
}

/// The settings of each owning section, in the order `walk` meets the sections, each with its pattern's position.
type Claims = Vec<Vec<(usize, usize)>>;

fn owning_sections(nodes: &'static [Node], sections: &mut Vec<&'static Section>) {
    for node in nodes {
        sections.extend(node.sections.iter().filter(|section| !section.borrowed));
        owning_sections(node.children, sections);
    }
}

struct Resolver<'a> {
    settings: &'a [Setting],
    exclude_advanced: bool,
    is_language: &'a dyn Fn(&str) -> bool,
    claims: std::vec::IntoIter<Vec<(usize, usize)>>,
}

impl Resolver<'_> {
    fn ordered(&self, mut found: Vec<(usize, usize)>) -> Vec<usize> {
        found.retain(|&(_, index)| !(self.exclude_advanced && has_tag(&self.settings[index], ADVANCED_SETTING_TAG)));
        let mut indexes: Vec<usize> = found.iter().map(|&(_, index)| index).collect();
        sort_settings(&mut indexes, self.settings);
        let position = |index: &usize| found.iter().find(|(_, found)| found == index).map(|&(position, _)| position);
        indexes.sort_by_cached_key(position);
        indexes
    }

    fn borrowed(&self, section: &Section) -> Vec<usize> {
        section.patterns.iter().filter_map(|key| self.settings.iter().position(|setting| setting.key == *key)).collect()
    }

    fn sections(&mut self, id: &str, sections: &[Section], group: &mut Group) {
        for (position, section) in sections.iter().enumerate() {
            let settings = match section.borrowed {
                true => self.borrowed(section),
                false => {
                    let found = self.claims.next().unwrap_or_default();
                    self.ordered(found)
                }
            };
            if section.title.is_empty() && !section.borrowed {
                group.settings.extend(settings);
            } else if !settings.is_empty() {
                group.children.push(Group { id: format!("{id}#{position}"), label: section.title.into(), settings, section: true, borrowed: section.borrowed, ..Group::default() });
            }
        }
    }

    fn node(&mut self, node: &'static Node) -> Group {
        let mut group = Group { id: node.id.into(), icon: Icon::Codicon(node.icon), label: node.label.into(), page: node.page, ..Group::default() };
        self.sections(node.id, node.sections, &mut group);
        group.children.extend(node.children.iter().map(|child| self.node(child)).collect::<Vec<_>>().into_iter().filter(|child| child.is_page()));
        if node.page == Page::CodeStyle(None) {
            for language in code_style::LANGUAGES.iter().filter(|language| (self.is_language)(language.id)) {
                let id = format!("{}/{}", node.id, language.id);
                let mut child = Group { id: id.clone(), icon: Icon::Language(language.id), label: language.label.into(), page: Page::CodeStyle(Some(language.id)), ..Group::default() };
                self.sections(&id, LANGUAGE_SECTIONS, &mut child);
                for section in &mut child.children {
                    section.settings.retain(|&index| matches_language_overridable(&self.settings[index]));
                }
                group.children.push(child);
            }
        }
        group
    }
}

/// The categories without Extensions, and for each setting whether one of them owns it.
pub(super) fn resolve(settings: &[Setting], exclude_advanced: bool, is_language: &dyn Fn(&str) -> bool) -> (Vec<Group>, Vec<bool>) {
    let mut sections = Vec::new();
    owning_sections(TREE, &mut sections);
    let mut claims: Claims = vec![Vec::new(); sections.len()];
    let mut owned = vec![false; settings.len()];
    for (index, setting) in settings.iter().enumerate() {
        let bundled = BUNDLED.iter().any(|prefix| setting.key.starts_with(prefix));
        if !setting.overrides.is_empty() || (setting.extension_id.is_some() && !bundled) || is_removed(&setting.key) {
            continue;
        }
        let candidates = sections.iter().enumerate().flat_map(|(section, content)| content.patterns.iter().enumerate().filter_map(move |(position, pattern)| Some((match_length(pattern, &setting.key)?, section, position))));
        if let Some((_, section, position)) = candidates.max_by_key(|(length, ..)| *length) {
            claims[section].push((position, index));
            owned[index] = true;
        }
    }
    let mut resolver = Resolver { settings, exclude_advanced, is_language, claims: claims.into_iter() };
    let groups = TREE.iter().map(|node| resolver.node(node)).collect::<Vec<_>>().into_iter().filter(Group::is_page).collect();
    (groups, owned)
}

/// The pages without settings whose name or keywords have every word of `query`: no setting leads to them.
pub fn matching_pages(root: &Group, query: &str) -> Vec<(String, String)> {
    fn visit(group: &Group, words: &[String], found: &mut Vec<(String, String)>) {
        let text = || format!("{} {}", group.label.to_lowercase(), group.page.keywords());
        if group.page.stands_alone() && words.iter().all(|word| text().contains(word)) {
            found.push((group.id.clone(), group.label.clone()));
        }
        group.children.iter().for_each(|child| visit(child, words, found));
    }
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let mut found = Vec::new();
    if words.iter().any(|word| word.chars().count() > 2) {
        visit(root, &words, &mut found);
    }
    found
}

/// Upstream leaves these to settings.json; the Islands design gives them a checkbox or a list of values.
pub(super) fn simplify(setting: &mut Setting) {
    match setting.key.as_str() {
        "editor.fontLigatures" | "editor.fontVariations" => setting.schema["type"] = "boolean".into(),
        "editor.fontWeight" => {
            let weights: Vec<Value> = ["normal", "bold", "100", "200", "300", "400", "500", "600", "700", "800", "900"].map(Value::from).into();
            setting.schema["type"] = "string".into();
            setting.schema["enum"] = json!(weights);
            setting.enum_values = Some(weights);
        }
        _ => return,
    }
    if let Some(schema) = setting.schema.as_object_mut() {
        schema.remove("anyOf");
    }
}

pub fn is_font_family(setting: &Setting) -> bool {
    setting.key.ends_with("ontFamily") && setting.schema["type"] == "string"
}

/// The title of a setting on its page: the page names the feature, so the title does not repeat it.
pub fn setting_title(key: &str) -> (String, String) {
    let label = match key {
        "workbench.colorTheme" => "Theme",
        "window.autoDetectColorScheme" => "Sync with OS",
        "workbench.preferredDarkColorTheme" => "Dark Theme",
        "workbench.preferredLightColorTheme" => "Light Theme",
        "workbench.preferredHighContrastColorTheme" => "Dark High Contrast Theme",
        "workbench.preferredHighContrastLightColorTheme" => "Light High Contrast Theme",
        "workbench.iconTheme" => "File Icons",
        "workbench.productIconTheme" => "Interface Icons",
        "rscode.design" => "Design",
        "window.zoomLevel" => "Interface Zoom",
        "editor.fontFamily" | "terminal.integrated.fontFamily" => "Font",
        "editor.fontSize" | "terminal.integrated.fontSize" => "Size",
        "editor.fontWeight" | "terminal.integrated.fontWeight" => "Weight",
        "editor.fontLigatures" => "Enable Ligatures",
        "editor.fontVariations" => "Enable Font Variations",
        "editor.insertSpaces" => "Indent with Spaces",
        "editor.detectIndentation" => "Detect Indents from File Contents",
        _ => "",
    };
    if !label.is_empty() {
        return (String::new(), label.into());
    }
    let Some((path, last)) = key.rsplit_once('.') else { return (String::new(), wordify_key(key)) };
    let category = path.split_once('.').map(|(_, category)| category).unwrap_or_default();
    let category = category.strip_prefix("integrated").filter(|_| key.starts_with("terminal.")).map_or(category, |rest| rest.trim_start_matches('.'));
    (wordify_key(category), wordify_key(last))
}

/// An option as a title: `configuredByTheme` is Configured By Theme and `block-outline` Block Outline. Names, paths and
/// numbers stay.
pub fn option_label(value: &str) -> String {
    let identifier = value.starts_with(|c: char| c.is_ascii_lowercase()) && value.chars().all(|c| c.is_ascii_alphabetic() || c == '-');
    if identifier { value.split('-').map(wordify_key).collect::<Vec<_>>().join(" ") } else { value.to_string() }
}
