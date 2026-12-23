//! The keys of `port/extensions/idea-keymap` on each OS in the contexts where IDEA's and VS Code's meanings meet, and the
//! picker that switches them.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use config::registry::Registry;
use config::service::{Settings, Target};
use exthost::scan::{ScannedExtension, scan_extension};
use gpui::{TestAppContext, VisualTestContext};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::part_grid::tests::{open, stores};
use super::{KEYMAP_EXTENSION, KEYMAP_SETTING, SELECT_KEYMAP, effective_defaults, effective_overrides};
use crate::contextkey::Expr;
use crate::keybindings::{Item, Os, Resolution, Resolver, default_keybindings, default_keybindings_in, parse_keybinding, primary_keys, user_settings_label};
use crate::menus::{MenuAction, MenuId, menu_actions};

const SYSTEMS: [Os; 3] = [Os::Macintosh, Os::Windows, Os::Linux];
const MAPPING: &str = include_str!("../../../../../../port/tools/generate/idea-keymap/mapping.ts");

fn keymap() -> ScannedExtension {
    scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/idea-keymap")), true).unwrap()
}

/// The keys of Edit with Agent, which both keymaps have.
fn agent_workspace() -> ScannedExtension {
    scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/agent-workspace")), true).unwrap()
}

/// The quoted strings of one exported table of mapping.ts.
fn section(name: &str) -> HashSet<&'static str> {
    let table = MAPPING.split(&format!("export const {name}:")).nth(1).unwrap_or_else(|| panic!("mapping.ts has {name}"));
    table.split("\nexport const").next().unwrap().split('\'').skip(1).step_by(2).collect()
}

/// The keys `pressed` gives true, over an idle editor window with a Git repository.
fn context(keymap: &str, pressed: &[&str]) -> HashMap<String, Value> {
    let mut context = HashMap::from([
        ("config.rscode.keymap".to_owned(), json!(keymap)),
        ("config.git.enabled".to_owned(), json!(true)),
        ("gitOpenRepositoryCount".to_owned(), json!(1)),
        ("debugState".to_owned(), json!("inactive")),
        ("resourceScheme".to_owned(), json!("file")),
        ("isMacNative".to_owned(), json!(true)),
        ("openFolderWorkspaceSupport".to_owned(), json!(true)),
    ]);
    context.extend(["debuggersAvailable", "taskCommandsRegistered", "editorIsOpen", "sideBarVisible", "terminal.active", "terminalHasBeenCreated", "terminalProcessSupported"].iter().chain(pressed).map(|key| ((*key).to_owned(), json!(true))));
    context
}

/// The resolver a window builds with the keymap selected, over the `others` extensions and the user's rules.
fn resolver(os: Os, keymap_name: &str, others: &[ScannedExtension], user: Vec<Item>) -> Resolver {
    let selected = json!(keymap_name);
    let extensions = [&[keymap()], others].concat();
    Resolver::new(effective_defaults(&default_keybindings_in(os, &extensions), &selected), effective_overrides(user, &selected))
}

const EDITOR: &[&str] = &[
    "editorFocus", "editorTextFocus", "textInputFocus", "inputFocus", "foldingEnabled", "editorHasDefinitionProvider", "editorHasImplementationProvider", "editorHasTypeDefinitionProvider", "editorHasReferenceProvider",
    "editorHasRenameProvider", "editorHasCodeActionsProvider", "editorHasDocumentFormattingProvider", "editorHasDocumentSelectionFormattingProvider", "editorHasCompletionItemProvider", "editorHasSignatureHelpProvider",
    "editorHasCallHierarchyProvider", "editorHasTypeHierarchyProvider",
];
const TERMINAL: &[&str] = &["terminalFocus", "terminalFocusInAny", "panelFocus"];
const FIND_INPUT: &[&str] = &["editorFocus", "inputFocus", "findWidgetVisible", "findInputFocussed"];
const QUICK_PICK: &[&str] = &["inQuickOpen", "inQuickInput", "inputFocus", "inFilesPicker"];
const EXPLORER: &[&str] = &["listFocus", "filesExplorerFocus", "foldersViewVisible", "explorerViewletFocus", "sideBarFocus", "explorerResourceMoveableToTrash", "listSupportsFind"];

fn press(resolver: &Resolver, context: &HashMap<String, Value>, key: &str) -> String {
    let chords = parse_keybinding(key);
    let resolution = match *chords.as_slice() {
        [first] => resolver.resolve(context, &[], first),
        [first, second] if first.is_modifier_key() => resolver.resolve_dispatch(context, &[first, second].map(|chord| chord.single_modifier_dispatch().unwrap().to_owned()), &mut Vec::new()),
        [first, second] => resolver.resolve(context, &[first], second),
        _ => panic!("{key} is one or two chords"),
    };
    match resolution {
        Resolution::NoMatchingKb => "nothing".into(),
        Resolution::MoreChordsNeeded => "chord".into(),
        Resolution::KbFound { command, .. } => command,
    }
}

#[track_caller]
fn assert_keys(os: Os, keymap_name: &str, focus: &[&str], expected: &[(&str, &str)]) {
    let resolver = resolver(os, keymap_name, &[agent_workspace()], Vec::new());
    let context = context(keymap_name, focus);
    let found: Vec<_> = expected.iter().map(|(key, _)| (*key, press(&resolver, &context, key))).collect();
    let expected: Vec<_> = expected.iter().map(|(key, command)| (*key, (*command).to_owned())).collect();
    assert_eq!(found, expected, "{os:?} {keymap_name}");
}

/// Compare the two tables after scanning extensions, at the same boundary as `Workbench::rebuild_resolver`.
#[test]
#[ignore = "measure resolver construction on a quiet machine with --release --nocapture"]
fn keymap_resolver_build_time() {
    use std::hint::black_box;
    use std::time::Instant;

    let defaults = default_keybindings_in(Os::Macintosh, &[keymap()]);
    let tables = [json!("vscode"), json!("idea")];
    let mut samples = [Vec::new(), Vec::new()];
    for round in 0..110 {
        for offset in 0..2 {
            let index = (round + offset) % 2;
            let keymap = &tables[index];
            let start = Instant::now();
            let resolver = black_box(Resolver::new(effective_defaults(&defaults, keymap), effective_overrides(Vec::new(), keymap)));
            let elapsed = start.elapsed().as_secs_f64() * 1000.;
            drop(resolver);
            if round >= 10 {
                samples[index].push(elapsed);
            }
        }
    }
    for (name, mut times) in tables.into_iter().zip(samples) {
        times.sort_by(f64::total_cmp);
        eprintln!("{name} resolver over 100 builds: median {:.3} ms, p95 {:.3} ms", (times[49] + times[50]) / 2., times[94]);
    }
}

#[test]
fn swift_definition_shortcut_works_before_the_provider_registers() {
    for os in SYSTEMS {
        let key = if os == Os::Macintosh { "cmd+b" } else { "ctrl+b" };
        let idea = resolver(os, "idea", &[], Vec::new());
        let mut editor = context("idea", &["editorTextFocus"]);
        assert_eq!(press(&idea, &editor, key), "nothing", "{os:?} without a language");
        let commands = ["swift", "rust", "example-plugin-language"].map(|language| {
            editor.insert("editorLangId".into(), json!(language));
            press(&idea, &editor, key)
        });
        assert_eq!(commands, ["editor.action.revealDefinition"; 3], "{os:?}");
        editor.insert("config.rscode.keymap".into(), json!("vscode"));
        assert_eq!(press(&resolver(os, "vscode", &[], Vec::new()), &editor, key), "workbench.action.toggleSidebarVisibility", "{os:?}");
        editor.insert("config.rscode.keymap".into(), json!("idea"));
        editor.insert("editorTextFocus".into(), json!(false));
        assert_eq!(press(&idea, &editor, key), "nothing", "{os:?}");
        editor.insert("editorTextFocus".into(), json!(true));
        editor.insert("editorLangId".into(), json!("plaintext"));
        assert_eq!(press(&idea, &editor, key), "nothing", "{os:?}");
    }
}

#[test]
fn swift_definition_shortcut_respects_the_xcode_opt_in_and_user_bindings() {
    let xcode = [scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/xcode")), true).unwrap()];
    let idea = resolver(Os::Macintosh, "idea", &xcode, Vec::new());
    let remove = Item::new(parse_keybinding("cmd+b"), "-rscode.xcode.build", None, None, false);
    let without_build = resolver(Os::Macintosh, "idea", &xcode, vec![remove]);
    let mut editor = context("idea", &["editorTextFocus", "rscode.xcode.active"]);
    editor.insert("editorLangId".into(), json!("swift"));
    for provider in [true, false] {
        editor.insert("editorHasDefinitionProvider".into(), json!(provider));
        editor.insert("config.rscode.xcode.keymap".into(), json!("vscode"));
        assert_eq!(press(&idea, &editor, "cmd+b"), "editor.action.revealDefinition");
        editor.insert("config.rscode.xcode.keymap".into(), json!("xcode"));
        assert_eq!(press(&idea, &editor, "cmd+b"), "rscode.xcode.build");
        assert_eq!(press(&without_build, &editor, "cmd+b"), "editor.action.revealDefinition");
    }
    let user = Item::new(parse_keybinding("cmd+b"), "mine", None, None, false);
    assert_eq!(press(&resolver(Os::Macintosh, "idea", &xcode, vec![user]), &editor, "cmd+b"), "mine");
    editor.insert("rscode.xcode.active".into(), json!(false));
    assert_eq!(press(&idea, &editor, "cmd+b"), "editor.action.revealDefinition");
}

#[test]
fn swift_definition_shortcut_keeps_existing_user_removals() {
    let xcode = [scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/xcode")), true).unwrap()];
    let idea = resolver(Os::Macintosh, "idea", &xcode, Vec::new());
    let remove = |when: &str| {
        let user = Item::new(parse_keybinding("cmd+b"), "-editor.action.revealDefinition", None, Some(Expr::deserialize(when).unwrap()), false);
        resolver(Os::Macintosh, "idea", &xcode, vec![user])
    };
    let without_provider_rule = remove("editorHasDefinitionProvider && editorTextFocus");
    let without_editor_rule = remove("editorTextFocus");
    for active in [false, true] {
        let mut editor = context("idea", &["editorTextFocus", "editorHasDefinitionProvider"]);
        if active {
            editor.insert("rscode.xcode.active".into(), json!(true));
            editor.insert("config.rscode.xcode.keymap".into(), json!("vscode"));
        }
        editor.insert("editorLangId".into(), json!("typescript"));
        assert_eq!(press(&idea, &editor, "cmd+b"), "editor.action.revealDefinition", "Xcode active: {active}");
        assert_eq!(press(&without_provider_rule, &editor, "cmd+b"), "nothing", "Xcode active: {active}");
        editor.insert("editorLangId".into(), json!("swift"));
        editor.insert("editorHasDefinitionProvider".into(), json!(false));
        assert_eq!(press(&idea, &editor, "cmd+b"), "editor.action.revealDefinition", "Xcode active: {active}");
        assert_eq!(press(&without_editor_rule, &editor, "cmd+b"), "nothing", "Xcode active: {active}");
    }
}

#[test]
fn control_b_builds_on_macos() {
    let idea = resolver(Os::Macintosh, "idea", &[], Vec::new());
    let build = |focus: &[&str]| press(&idea, &context("idea", focus), "ctrl+b");
    for focus in [EDITOR, EXPLORER, &[]] {
        assert_eq!(build(focus), "workbench.action.tasks.build");
        assert_eq!(build(&[focus, &["rscode.xcode.active"]].concat()), "rscode.xcode.build");
    }
    for focus in [TERMINAL, FIND_INPUT, QUICK_PICK] {
        assert_eq!(build(&[focus, &["rscode.xcode.active"]].concat()), "nothing");
    }
    assert_keys(Os::Macintosh, "vscode", EDITOR, &[("ctrl+b", "cursorLeft")]);
}

#[test]
fn macos_keys_in_the_editor_are_ideas() {
    assert_keys(Os::Macintosh, "idea", EDITOR, &[
        ("shift shift", "workbench.action.quickOpen"),
        ("cmd+shift+a", "workbench.action.showCommands"),
        ("cmd+shift+o", "workbench.action.quickOpen"),
        ("cmd+o", "workbench.action.showAllSymbols"),
        ("cmd+f12", "workbench.action.gotoSymbol"),
        ("cmd+e", "workbench.action.quickOpen"),
        ("cmd+b", "editor.action.revealDefinition"),
        ("cmd+alt+b", "editor.action.goToImplementation"),
        ("alt+f7", "references-view.findReferences"),
        ("cmd+[", "workbench.action.navigateBack"),
        ("cmd+d", "editor.action.copyLinesDownAction"),
        ("cmd+backspace", "editor.action.deleteLines"),
        ("cmd+/", "editor.action.commentLine"),
        ("alt+enter", "editor.action.quickFix"),
        ("cmd+alt+l", "editor.action.formatDocument"),
        ("ctrl+alt+o", "nothing"),
        ("shift+f6", "editor.action.rename"),
        ("ctrl+t", "editor.action.refactor"),
        ("alt+up", "editor.action.smartSelect.expand"),
        ("ctrl+g", "editor.action.addSelectionToNextFindMatch"),
        ("cmd+shift+up", "editor.action.moveLinesUpAction"),
        ("cmd+n", "editor.action.sourceAction"),
        ("cmd+p", "editor.action.triggerParameterHints"),
        ("f1", "editor.action.showHover"),
        ("f2", "editor.action.marker.next"),
        ("cmd+1", "workbench.view.explorer"),
        ("cmd+r", "editor.action.startFindReplaceAction"),
        ("cmd+shift+f", "workbench.action.findInFiles"),
        ("ctrl+r", "workbench.action.debug.run"),
        ("ctrl+d", "workbench.action.debug.start"),
        ("cmd+f8", "editor.debug.action.toggleBreakpoint"),
        ("cmd+t", "git.pull"),
        ("ctrl+h", "references-view.showTypeHierarchy"),
        ("cmd+.", "editor.toggleFold"),
        // Stepping waits for the debugger; VS Code's Next Problem and Toggle Breakpoint stay away.
        ("f8", "nothing"),
        ("f9", "nothing"),
        // Word navigation, copy and the line's ends are the same in both.
        ("alt+right", "cursorWordEndRight"),
        ("cmd+c", "editor.action.clipboardCopyAction"),
        ("cmd+right", "cursorEnd"),
        ("cmd+w", "workbench.action.closeActiveEditor"),
    ]);
}

#[test]
fn windows_and_linux_keys_in_the_editor_are_ideas() {
    let shared = [
        ("ctrl+shift+a", "workbench.action.showCommands"),
        ("ctrl+n", "workbench.action.showAllSymbols"),
        ("ctrl+shift+n", "workbench.action.quickOpen"),
        ("ctrl+b", "editor.action.revealDefinition"),
        ("ctrl+d", "editor.action.copyLinesDownAction"),
        ("ctrl+y", "editor.action.deleteLines"),
        ("ctrl+w", "editor.action.smartSelect.expand"),
        ("alt+j", "editor.action.addSelectionToNextFindMatch"),
        ("ctrl+alt+l", "editor.action.formatDocument"),
        ("shift+f10", "workbench.action.debug.run"),
        ("shift+f9", "workbench.action.debug.start"),
        ("ctrl+f8", "editor.debug.action.toggleBreakpoint"),
        ("ctrl+q", "editor.action.showHover"),
        ("ctrl+r", "editor.action.startFindReplaceAction"),
        ("alt+1", "workbench.view.explorer"),
        ("alt+insert", "editor.action.sourceAction"),
        ("ctrl+right", "cursorWordEndRight"),
    ];
    assert_keys(Os::Windows, "idea", EDITOR, &shared);
    assert_keys(Os::Linux, "idea", EDITOR, &shared);
    assert_keys(Os::Windows, "idea", EDITOR, &[("ctrl+alt+f7", "editor.action.goToReferences")]);
    assert_keys(Os::Linux, "idea", EDITOR, &[("ctrl+alt+7", "editor.action.goToReferences")]);
}

#[test]
fn the_terminal_keeps_its_keys() {
    assert_keys(Os::Macintosh, "idea", TERMINAL, &[
        ("cmd+k", "workbench.action.terminal.clear"),
        ("ctrl+r", "nothing"),
        ("ctrl+d", "nothing"),
        ("ctrl+t", "nothing"),
        ("ctrl+v", "nothing"),
        ("ctrl+g", "nothing"),
        ("f8", "nothing"),
        ("cmd+f", "workbench.action.terminal.focusFind"),
        ("cmd+t", "workbench.action.terminal.new"),
        ("cmd+w", "workbench.action.terminal.kill"),
        ("cmd+1", "workbench.view.explorer"),
        ("alt+f12", "workbench.action.terminal.toggleTerminal"),
        ("cmd+backspace", "workbench.action.terminal.sendSequence"),
    ]);
    let mut paused = context("idea", TERMINAL);
    paused.insert("inDebugMode".into(), json!(true));
    paused.insert("debugState".into(), json!("stopped"));
    let mac = resolver(Os::Macintosh, "idea", &[], Vec::new());
    assert_eq!(["ctrl+d", "ctrl+r", "f7", "f8", "f9"].map(|key| press(&mac, &paused, key)), ["nothing"; 5]);
    // A key without Cmd reaches the workbench from the shell only through a command on the terminal's list.
    for os in [Os::Windows, Os::Linux] {
        assert_keys(os, "idea", TERMINAL, &[("alt+1", "runCommands"), ("ctrl+shift+a", "workbench.action.showCommands"), ("ctrl+w", "nothing"), ("ctrl+y", "nothing")]);
    }
}

#[test]
fn inputs_lists_and_widgets_keep_their_keys() {
    assert_keys(Os::Macintosh, "idea", FIND_INPUT, &[("cmd+backspace", "nothing"), ("ctrl+d", "nothing"), ("ctrl+t", "nothing"), ("shift+enter", "editor.action.previousMatchFindAction"), ("enter", "editor.action.nextMatchFindAction"), ("escape", "closeFindWidget")]);
    assert_keys(Os::Macintosh, "idea", QUICK_PICK, &[("cmd+e", "workbench.action.quickOpenNavigateNextInFilePicker"), ("escape", "workbench.action.closeQuickOpen"), ("shift shift", "nothing"), ("ctrl+r", "nothing"), ("cmd+enter", "quickInput.accept")]);
    assert_keys(Os::Macintosh, "idea", EXPLORER, &[
        ("cmd+1", "workbench.action.closeSidebar"),
        ("cmd+n", "explorer.newFile"),
        ("ctrl+enter", "explorer.openToSide"),
        ("shift+f6", "renameFile"),
        ("cmd+f", "list.find"),
        ("f4", "explorer.openAndPassFocus"),
        ("backspace", "moveFileToTrash"),
        ("shift+escape", "workbench.action.closeSidebar"),
        ("cmd+-", "workbench.files.action.collapseExplorerFolders"),
        // IDEA has no action there, and VS Code's would hide the side bar or start a chord.
        ("cmd+b", "nothing"),
        ("cmd+j", "nothing"),
        ("escape", "workbench.action.focusActiveEditorGroup"),
        ("ctrl+alt+right", "workbench.action.increaseViewSize"),
        ("ctrl+alt+left", "workbench.action.decreaseViewSize"),
    ]);
    // What a widget does with Escape through a keybinding comes first, and the terminal's is the shell's.
    for (state, command) in [("treeFindOpen", "list.closeFind"), ("explorerResourceCut", "filesExplorer.cancelCut")] {
        assert_keys(Os::Macintosh, "idea", &[EXPLORER, &[state]].concat(), &[("escape", command)]);
    }
    assert_keys(Os::Macintosh, "idea", &["panelFocus", "inputFocus", "problemsFilterFocus", "rscode.inputHasText"], &[("escape", "problems.action.clearFilterText")]);
    assert_keys(Os::Macintosh, "idea", &["panelFocus", "inputFocus", "problemsFilterFocus"], &[("escape", "workbench.action.focusActiveEditorGroup")]);
    assert_keys(Os::Macintosh, "idea", TERMINAL, &[("escape", "nothing")]);
    assert_keys(Os::Macintosh, "idea", EDITOR, &[("cmd+shift+]", "workbench.action.nextEditor"), ("cmd+pageup", "cursorMove"), ("ctrl+shift+right", "workbench.action.nextEditorInGroup")]);
    assert_keys(Os::Macintosh, "idea", &["listFocus", "panelFocus"], &[("cmd+shift+]", "workbench.action.nextPanelView"), ("ctrl+alt+up", "workbench.action.increaseViewSize")]);
    let suggest = [EDITOR, &["suggestWidgetVisible", "suggestWidgetHasFocusedSuggestion", "suggestWidgetMultipleSuggestions"]].concat();
    assert_keys(Os::Macintosh, "idea", &suggest, &[("shift+enter", "acceptAlternativeSelectedSuggestion"), ("tab", "acceptSelectedSuggestion"), ("cmd+down", "selectNextSuggestion"), ("shift+cmd+enter", "acceptSelectedSuggestion")]);
    let hints = [EDITOR, &["parameterHintsVisible", "parameterHintsMultipleSignatures"]].concat();
    assert_keys(Os::Macintosh, "idea", &hints, &[("alt+up", "showPrevParameterHint"), ("alt+down", "showNextParameterHint")]);
    let commit_message = [EDITOR, &["scmRepository"]].concat();
    assert_keys(Os::Macintosh, "idea", &commit_message, &[("cmd+enter", "scm.acceptInput"), ("alt+up", "scm.forceViewPreviousCommit")]);
    let selection = [EDITOR, &["editorHasSelection"]].concat();
    assert_keys(Os::Macintosh, "idea", &selection, &[("cmd+d", "editor.action.duplicateSelection"), ("cmd+alt+l", "editor.action.formatSelection")]);
}

/// tool_windows.rs: the islands design closes the focused card alone, and Structure is one of them.
#[test]
fn a_tool_window_key_closes_its_own_card() {
    let resolver = resolver(Os::Macintosh, "idea", &[], Vec::new());
    let islands = |focus: &[&str], view: &str| {
        let mut context = context("idea", focus);
        context.extend([("config.rscode.design".to_owned(), json!("islands")), ("focusedView".to_owned(), json!(view))]);
        ["cmd+1", "cmd+7", "shift+escape"].map(|key| press(&resolver, &context, key))
    };
    assert_eq!(islands(EXPLORER, "workbench.explorer.fileView"), ["rscode.toolWindow.hideTop", "outline.focus", "rscode.toolWindow.hideTop"]);
    assert_eq!(islands(&["sideBarFocus", "listFocus"], "outline"), ["workbench.view.explorer", "rscode.toolWindow.structure", "rscode.toolWindow.structure"]);
    let mut project = context("idea", EXPLORER);
    assert_eq!(["cmd+shift+=", "cmd+-", "alt+f1"].map(|key| press(&resolver, &project, key)), ["rscode.explorer.expandAll", "workbench.files.action.collapseExplorerFolders", "workbench.files.action.showActiveFileInExplorer"]);
    project = context("idea", &["sideBarFocus", "listFocus"]);
    project.insert("activeViewlet".into(), json!("workbench.view.pullRequests"));
    assert_eq!(press(&resolver, &project, "cmd+r"), "pullRequests.refresh");
    let git = context("idea", &["listFocus", "panelFocus", "rscode.gitWindowFocus"]);
    assert_eq!(["cmd+r", "cmd+9", "shift+escape"].map(|key| press(&resolver, &git, key)), ["rscode.git.refresh", "rscode.toolWindow.git", "workbench.action.closePanel"]);
    let mut push = context("idea", EDITOR);
    assert_eq!(press(&resolver, &push, "ctrl+shift+k"), "git.push");
    push.insert("config.rscode.design".into(), json!("islands"));
    assert_eq!(press(&resolver, &push, "ctrl+shift+k"), "rscode.git.push");
}

/// The defaults of a window: the registry's, then the workbench's own.
#[cfg(target_os = "macos")]
#[test]
fn cmd_shift_k_cleans_and_ctrl_shift_k_pushes_on_macos() {
    use super::super::{clean_build, commit_view, debug_console};

    let port = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions"));
    let mut defaults = default_keybindings_in(Os::Macintosh, &[keymap(), scan_extension(&port.join("xcode"), true).unwrap()]);
    defaults.extend(commit_view::keybindings());
    defaults.extend(clean_build::keybindings());
    defaults.extend(debug_console::lldb_input_keys());
    let press_in = |name: &str, design: &str, focus: &[&str], user: Vec<Item>| {
        let selected = json!(name);
        let resolver = Resolver::new(effective_defaults(&defaults, &selected), effective_overrides(user, &selected));
        let mut context = context(name, focus);
        context.extend([("config.rscode.design".to_owned(), json!(design)), ("config.rscode.xcode.keymap".to_owned(), json!("xcode")), ("rscode.xcode.active".to_owned(), json!(true))]);
        ["cmd+shift+k", "ctrl+shift+k"].map(|key| press(&resolver, &context, key))
    };
    let clean = clean_build::CLEAN;
    for (name, design, push, terminal) in [
        ("vscode", "classic", "nothing", "nothing"),
        ("vscode", "islands", "rscode.push.open", "nothing"),
        ("idea", "classic", "git.push", "runCommands"),
        ("idea", "islands", "rscode.push.open", "runCommands"),
    ] {
        for focus in [EDITOR, EXPLORER, FIND_INPUT, &[]] {
            assert_eq!(press_in(name, design, focus, Vec::new()), [clean, push], "{name} {design} {focus:?}");
        }
        assert_eq!(press_in(name, design, TERMINAL, Vec::new()), ["nothing", terminal], "{name} {design} in a terminal");
        assert_eq!(press_in(name, design, &["isleLLDBInputFocus", "inputFocus"], Vec::new())[0], "rscode.cleanBuildFolder", "{name} {design} in the LLDB prompt");
        let user = |command: &str| vec![Item::new(parse_keybinding("cmd+shift+k"), command, None, None, false)];
        assert_eq!(press_in(name, design, EDITOR, user("mine"))[0], "mine", "{name} {design}: the user's key wins");
        assert_ne!(press_in(name, design, EDITOR, user("-rscode.cleanBuildFolder"))[0], clean, "{name} {design}: the user can take it away");
    }
}

#[test]
fn edit_with_agent_has_its_keys_in_both_keymaps() {
    let edit = "islecode.agents.edit";
    let (accept, reject) = ("islecode.agents.edit.accept", "islecode.agents.edit.reject");
    let with = |keys: &[&'static str]| [EDITOR, keys].concat();
    for os in SYSTEMS {
        let (start, enter) = if os == Os::Macintosh { ("cmd+i", "cmd+enter") } else { ("ctrl+i", "ctrl+enter") };
        for keymap in ["idea", "vscode"] {
            assert_keys(os, keymap, &with(&["editorHasSelection"]), &[(start, edit)]);
            let ready = ["agentEditVisible", "agentEditReady"];
            assert_keys(os, keymap, &with(&ready), &[(enter, accept), ("escape", reject)]);
            assert_keys(os, keymap, &["editorFocus", "inputFocus", "agentEditFocus", "agentEditVisible", "agentEditReady"], &[(enter, accept), ("escape", reject)]);
            // Before the answer, and without an edit, the keys are the editor's.
            let line = if keymap == "idea" { "lineBreakInsert" } else { "editor.action.insertLineAfter" };
            assert_keys(os, keymap, &with(&["agentEditVisible"]), &[(enter, line), ("escape", reject)]);
            // A widget over the text closes first.
            assert_keys(os, keymap, &with(&["agentEditVisible", "suggestWidgetVisible"]), &[("escape", "hideSuggestWidget")]);
            assert_keys(os, keymap, &with(&["agentEditVisible", "findWidgetVisible"]), &[("escape", "closeFindWidget")]);
        }
        // Implement Methods stays where nothing is selected, on macOS also where something is.
        assert_keys(os, "idea", EDITOR, &[("ctrl+i", "editor.action.sourceAction")]);
        assert_keys(os, "idea", &with(&["editorHasSelection", "editorReadonly"]), &[(start, "nothing")]);
    }
    assert_keys(Os::Macintosh, "idea", &with(&["editorHasSelection"]), &[("ctrl+i", "editor.action.sourceAction")]);
}

#[test]
fn ctrl_shift_k_stays_push_or_delete_line_elsewhere() {
    for os in [Os::Windows, Os::Linux] {
        assert_keys(os, "idea", EDITOR, &[("ctrl+shift+k", "git.push")]);
        assert_keys(os, "vscode", EDITOR, &[("ctrl+shift+k", "editor.action.deleteLines")]);
    }
}

#[test]
fn run_and_debug_keys_restart_only_a_matching_session() {
    for os in SYSTEMS {
        let resolver = resolver(os, "idea", &[], Vec::new());
        let keys = if os == Os::Macintosh { ["ctrl+d", "ctrl+r"] } else { ["shift+f9", "shift+f10"] };
        let start = "workbench.action.debug.start";
        let run = "workbench.action.debug.run";
        let restart = "workbench.action.debug.restart";
        for (state, no_debug, expected) in [
            ("inactive", false, [start, run]),
            ("initializing", false, ["nothing", "nothing"]),
            ("running", false, [restart, run]),
            ("stopped", false, [restart, run]),
            ("running", true, [start, restart]),
        ] {
            let mut editor = context("idea", EDITOR);
            editor.insert("debugState".into(), json!(state));
            editor.insert("inDebugMode".into(), json!(state != "inactive"));
            editor.insert("focusedSessionIsNoDebug".into(), json!(no_debug));
            assert_eq!(keys.map(|key| press(&resolver, &editor, key)), expected, "{os:?} {state} noDebug={no_debug}");
        }
    }
}

#[gpui::test]
fn running_from_debug_moves_the_restart_key_unless_the_user_changed_focus(cx: &mut TestAppContext) {
    use crate::workbench::debug_service::Reveal;
    use crate::workbench::variable_menu::tests::{respond, stopped_session};

    let resolver = resolver(Os::Macintosh, "idea", &[], Vec::new());
    let shortcut = |wb: &Workbench, window: &gpui::Window, key: &str| {
        let mut keys = crate::contextkey::KeyContext::default();
        keys.insert("config.rscode.keymap".into(), json!("idea"));
        wb.debug_context(window, &mut keys);
        let Resolution::KbFound { command, args, .. } = resolver.resolve(&keys, &[], parse_keybinding(key)[0]) else { panic!("{key} is available") };
        (command, args.into_iter().collect::<Vec<_>>())
    };
    for scenario in ["run", "debug", "user focus", "managed child", "compound"] {
        let switch_focus = scenario == "user focus";
        let run = scenario != "debug";
        let key = if run { "ctrl+r" } else { "ctrl+d" };
        let (wb, cx, host) = stopped_session(cx, json!({}));
        wb.update_in(cx, |wb, window, cx| {
            wb.debug.sessions[0].handle = 7;
            wb.debug.sessions[0].configuration["noDebug"] = json!(!run);
            if scenario == "managed child" {
                let mut child = crate::debug::session::Session::new("child".into(), 9, json!({ "type": "mock", "noDebug": true }), json!({}), None, json!({ "parentSessionID": "s", "lifecycleManagedByParent": true }));
                child.initialized = true;
                wb.debug.sessions.push(child);
                wb.debug.focus = wb.debug.focus_target(Some("child"), None);
            }
            wb.debug.adapter_types.push("mock".into());
            wb.debug.debuggers = config::debuggers::debuggers(&[("mock", &json!({ "contributes": { "debuggers": [{ "type": "mock" }] } }))]);
            let selected = if scenario == "compound" { "Apps" } else { "App" };
            wb.debug.selected = Some((Some(PathBuf::from("/project")), selected.into()));
            let mut settings = wb.settings.lock().unwrap();
            settings.configuration.has_workspace = true;
            settings.configuration.workspace.set_value("launch", json!({
                "configurations": [{ "name": "App", "type": "mock", "request": "launch" }],
                "compounds": [{ "name": "Apps", "configurations": ["App"] }]
            }));
            settings.configuration.layers_changed();
            drop(settings);
            let (command, args) = shortcut(wb, window, key);
            drop(wb.execute_command(&command, args.clone(), window, cx));
            assert!(matches!(wb.execute_command(&command, args, window, cx), crate::commands::Outcome::Ready(Ok(_))));
        });
        let mut launched = false;
        for _ in 0..20 {
            cx.run_until_parked();
            for message in host.try_iter() {
                let result = match message.method {
                    "$substituteVariables" => message.args[1].clone(),
                    "$sendDAMessage" => {
                        let request = &message.args[1];
                        if request["command"] == "launch" {
                            assert_eq!(request["arguments"]["noDebug"] == true, run, "{scenario}");
                            launched = true;
                            if switch_focus {
                                wb.update_in(cx, |wb, window, cx| {
                                    let other = crate::debug::session::Session::new("other".into(), 8, json!({ "type": "mock" }), json!({}), None, json!({}));
                                    wb.debug.sessions.push(other);
                                    wb.set_debug_focus(wb.debug.focus_target(Some("other"), None), Reveal::No, window, cx);
                                });
                            }
                        }
                        respond(&wb, cx, request, true, json!({}));
                        Value::Null
                    }
                    _ => Value::Null,
                };
                if let Some(reply) = message.reply {
                    let _ = reply.send(Ok(result));
                }
            }
            if launched {
                break;
            }
        }
        cx.run_until_parked();
        assert!(launched, "{scenario}");
        wb.update_in(cx, |wb, window, _| {
            if switch_focus {
                assert_eq!(wb.debug.focus.session.as_deref(), Some("other"));
            } else {
                assert_eq!(wb.debug.focused_session().unwrap().handle, 1);
                assert_eq!(shortcut(wb, window, key).0, "workbench.action.debug.restart", "{scenario}");
            }
        });
    }
}

#[test]
fn stepping_keys_debug_in_both_the_editor_and_a_diff() {
    for os in SYSTEMS {
        let mut defaults = default_keybindings_in(os, &[keymap()]);
        defaults.extend(super::super::commit_view::keybindings());
        let resolver = Resolver::new(effective_defaults(&defaults, &json!("idea")), Vec::new());
        let diff = context("idea", &[EDITOR, &["textCompareEditorActive", "textCompareEditorVisible", "isInDiffEditor"]].concat());
        assert_eq!(["f7", "shift+f7"].map(|key| press(&resolver, &diff, key)), ["workbench.action.compareEditor.nextChange", "workbench.action.compareEditor.previousChange"]);
        let mut commit = context("idea", &["commitFocus", "commitDiffFocus"]);
        commit.insert("config.rscode.design".into(), json!("islands"));
        assert_eq!(press(&resolver, &commit, "f7"), "rscode.commit.nextChange");
        for mut debugging in [context("idea", EDITOR), diff, commit] {
            debugging.insert("inDebugMode".into(), json!(true));
            debugging.insert("debugState".into(), json!("stopped"));
            for (key, command) in [
                ("f7", "workbench.action.debug.stepInto"),
                ("f8", "workbench.action.debug.stepOver"),
                ("shift+f8", "workbench.action.debug.stepOut"),
                ("f9", "workbench.action.debug.continue"),
            ] {
                assert_eq!(press(&resolver, &debugging, key), command, "{os:?} {key}");
                let label = resolver.lookup_primary_keybinding(command, &debugging).map(|item| user_settings_label(&item.keybinding));
                assert_eq!(label.as_deref(), Some(key), "{os:?} {command}");
            }
            if os == Os::Macintosh && debugging.contains_key("editorTextFocus") {
                assert_eq!(["alt+cmd+r", "cmd+f2", "alt+f9"].map(|key| press(&resolver, &debugging, key)), ["workbench.action.debug.continue", "workbench.action.debug.stop", "editor.debug.action.runToCursor"]);
            }
        }
    }
}

/// With `vscode` selected the extension's rules answer no key, so every key resolves as without the extension.
#[test]
fn the_vscode_keymap_is_untouched() {
    for os in SYSTEMS {
        let (with, without) = (resolver(os, "vscode", &[], Vec::new()), Resolver::new(default_keybindings_in(os, &[]), Vec::new()));
        let keys: HashSet<String> = with.keybindings().iter().filter(|item| item.keybinding.len() == 1).map(|item| user_settings_label(&item.keybinding)).collect();
        for focus in [EDITOR, TERMINAL, FIND_INPUT, QUICK_PICK, EXPLORER, &[]] {
            let context = context("vscode", focus);
            for key in &keys {
                assert_eq!(press(&with, &context, key), press(&without, &context, key), "{os:?} {key} {focus:?}");
            }
        }
    }
}

/// No key of IDEA starts one of VS Code's chords, and no chord of VS Code's is left half alive.
#[test]
fn an_idea_key_starts_no_vscode_chord() {
    for os in SYSTEMS {
        let resolver = resolver(os, "idea", &[], Vec::new());
        let ours = rules(os);
        let single: HashSet<String> = ours.iter().filter(|item| item.keybinding.len() == 1).map(|item| user_settings_label(&item.keybinding)).collect();
        for focus in [EDITOR, EXPLORER, &[]] {
            let chords: Vec<&String> = single.iter().filter(|key| press(&resolver, &context("idea", focus), key) == "chord").collect();
            assert!(chords.is_empty(), "{os:?} {focus:?} {chords:?}");
        }
    }
}

fn rules(os: Os) -> Vec<Item> {
    default_keybindings_in(os, &[keymap()]).into_iter().filter(|item| item.extension.as_ref().is_some_and(|source| source.id == KEYMAP_EXTENSION)).collect()
}

/// A rule whose whole condition a later rule on the same key includes never runs.
#[test]
fn no_rule_is_hidden_by_another() {
    for os in SYSTEMS {
        let rules: Vec<Item> = rules(os).into_iter().filter(|rule| !rule.command.starts_with('-')).collect();
        assert!(rules.len() > 200, "{os:?} has {}", rules.len());
        for (index, rule) in rules.iter().enumerate() {
            assert!(!rule.chords.is_empty() && rule.when.is_some(), "{os:?} {} has a key and a when that parse", rule.command);
            let hidden = rules[index + 1..].iter().find(|later| later.chords == rule.chords && Resolver::when_is_entirely_included(rule.when.as_ref(), later.when.as_ref()));
            let hidden = hidden.filter(|later| (&later.command, &later.args) != (&rule.command, &rule.args));
            assert!(hidden.is_none(), "{os:?} {} {} is hidden by {}", user_settings_label(&rule.keybinding), rule.command, hidden.unwrap().command);
        }
    }
}

#[test]
fn the_users_keybindings_come_first() {
    let rule = |key: &str, command: &str, when: Option<&str>| Item::new(parse_keybinding(key), command, None, when.and_then(Expr::deserialize), false);
    let user = vec![
        rule("cmd+b", "mine", None),
        rule("cmd+k cmd+o", "mine.chord", None),
        rule("cmd+alt+l", "-editor.action.formatDocument", None),
        // As the extension's package.json has the condition.
        rule("ctrl+g", "-editor.action.addSelectionToNextFindMatch", Some("config.rscode.keymap == 'idea' && editorFocus")),
    ];
    let keys = ["cmd+b", "cmd+k", "cmd+k cmd+o", "cmd+alt+l", "ctrl+g"];
    let resolver = resolver(Os::Macintosh, "idea", &[installed_keymap()], user);
    assert_eq!(keys.map(|key| press(&resolver, &context("idea", EDITOR), key)), ["mine", "chord", "mine.chord", "toggleFindInSelection", "nothing"], "the find widget's toggle is VS Code's rule");
}

/// An installed IntelliJ keymap: the same keys without the setting, with its own removals and wider conditions.
fn installed_keymap() -> ScannedExtension {
    let rule = |key: &str, command: &str, when: &str| json!({ "key": key, "command": command, "when": when });
    // The next external rule weighs 1101, above the action widget's Escape in the upstream table.
    let mut rules: Vec<Value> = (0..700).map(|index| rule("f20", &format!("installed.{index}"), "never")).collect();
    rules.extend([
        rule("escape", "installed", "sideBarFocus"),
        rule("cmd+b", "installed", "editorTextFocus"),
        rule("cmd+k", "installed", "!inDebugMode && !terminalFocus"),
        rule("cmd+9", "installed", "activeViewlet != 'workbench.view.scm'"),
        rule("cmd+1", "installed", "!explorerViewletFocus"),
        rule("cmd+d", "installed", "editorTextFocus && !editorReadonly && !editorHasSelection"),
        rule("cmd+[", "-editor.action.outdentLines", "editorTextFocus && !editorReadonly"),
        rule("f2", "-editor.action.rename", "editorHasRenameProvider && editorTextFocus && !editorReadonly"),
        rule("cmd+alt+p", "installed", "editorTextFocus && !editorHasCodeActionsProvider"),
    ]);
    ScannedExtension { id: "someone.idea-keys".into(), description: std::sync::Arc::new(json!({ "isBuiltin": false, "contributes": { "keybindings": rules } })), ..keymap() }
}

/// The islands design has a Commit window where the classic one has Source Control; the terminal keeps its key.
#[test]
fn the_commit_keys_follow_the_design() {
    for os in SYSTEMS {
        let resolver = resolver(os, "idea", &[installed_keymap()], Vec::new());
        let keys = if os == Os::Macintosh { ["cmd+k", "cmd+0", "cmd+alt+k"] } else { ["ctrl+k", "alt+0", "ctrl+alt+k"] };
        let pressed = |design: &str, focus: &[&str], view: &str| {
            let mut context = context("idea", focus);
            context.extend([("config.rscode.design".to_owned(), json!(design)), ("focusedView".to_owned(), json!(view))]);
            keys.map(|key| press(&resolver, &context, key))
        };
        assert_eq!(pressed("classic", EDITOR, ""), ["workbench.view.scm", "workbench.view.scm", "nothing"]);
        assert_eq!(pressed("classic", &["sideBarFocus"], "workbench.scm")[1], "workbench.action.closeSidebar");
        assert_eq!(pressed("islands", EDITOR, ""), ["rscode.commit.open", "rscode.commit.open", "nothing"]);
        assert_eq!(pressed("islands", &["sideBarFocus"], "workbench.scm")[1], "rscode.commit.open");
        assert_eq!(pressed("islands", &["commitFocus"], ""), ["rscode.commit.open", "rscode.commit.close", "rscode.commit.commitAndPush"]);
        assert_eq!(pressed("islands", TERMINAL, "")[0], if os == Os::Macintosh { "workbench.action.terminal.clear" } else { "nothing" });
    }
}

/// The owner's case: the selected keymap wins over an installed one whatever their sizes, which answers where ours has
/// nothing, and wins again once VS Code's keymap is selected.
#[test]
fn the_selected_keymap_wins_over_an_installed_one() {
    let keys = ["cmd+b", "cmd+k", "cmd+9", "cmd+1", "cmd+d"];
    let pressed = |keymap: &str| {
        let resolver = resolver(Os::Macintosh, keymap, &[installed_keymap()], Vec::new());
        keys.map(|key| press(&resolver, &context(keymap, EDITOR), key))
    };
    assert_eq!(pressed("idea"), ["editor.action.revealDefinition", "workbench.view.scm", "rscode.toolWindow.git", "workbench.view.explorer", "editor.action.copyLinesDownAction"]);
    assert_eq!(pressed("vscode"), ["installed"; 5]);
    let items = effective_defaults(&default_keybindings_in(Os::Macintosh, &[keymap(), installed_keymap()]), &json!("idea"));
    let source = |item: &Item| item.extension.as_ref().map(|source| source.id.clone());
    let first = items.iter().position(|item| source(item).as_deref() == Some(KEYMAP_EXTENSION)).unwrap();
    assert!(items[first..].iter().all(|item| source(item).as_deref() != Some("someone.idea-keys")));
    assert_eq!(items.last().unwrap().command, "diffEditor.exitCompareMove", "the weights above every extension's stay above");
    let resolver = Resolver::new(items, Vec::new());
    let mut sidebar = context("idea", &["sideBarFocus"]);
    assert_eq!(press(&resolver, &sidebar, "escape"), "workbench.action.focusActiveEditorGroup");
    sidebar.insert("codeActionMenuVisible".into(), json!(true));
    assert_eq!(press(&resolver, &sidebar, "escape"), "hideCodeActionWidget");
    sidebar.insert("codeActionMenuFilterFocused".into(), json!(true));
    assert_eq!(press(&resolver, &sidebar, "escape"), "clearFilterCodeActionWidget");
}

#[test]
fn the_vscode_keymap_keeps_the_weight_of_long_extension_keymaps() {
    let mut sidebar = context("vscode", &["sideBarFocus", "codeActionMenuVisible"]);
    let installed = [installed_keymap()];
    let vscode = resolver(Os::Macintosh, "vscode", &installed, Vec::new());
    assert_eq!(press(&vscode, &sidebar, "escape"), "installed");
    sidebar.insert("config.rscode.keymap".into(), json!("idea"));
    let user = Item::new(parse_keybinding("escape"), "mine", None, None, false);
    let idea = resolver(Os::Macintosh, "idea", &installed, vec![user]);
    assert_eq!(press(&idea, &sidebar, "escape"), "mine");
}

#[test]
fn only_the_user_can_remove_a_key_from_the_selected_keymap() {
    let mut other = installed_keymap();
    let remove = "-editor.action.rename";
    other.description = std::sync::Arc::new(json!({ "contributes": { "keybindings": [{ "key": "shift+f6", "command": remove }] } }));
    let editor = context("idea", EDITOR);
    let keys = |overrides| resolver(Os::Macintosh, "idea", std::slice::from_ref(&other), overrides);
    assert_eq!(press(&keys(Vec::new()), &editor, "shift+f6"), "editor.action.rename");
    let user = Item::new(parse_keybinding("shift+f6"), remove, None, None, false);
    assert_eq!(press(&keys(vec![user]), &editor, "shift+f6"), "workbench.action.focusPreviousPart");
}

/// Labels: a command shows IDEA's key, and none when IDEA uses its key for something else. Some callers look the key up
/// without the settings' context keys.
#[test]
fn labels_show_the_selected_keymap() {
    let label = |resolver: &Resolver, context: &HashMap<String, Value>, command: &str| resolver.lookup_primary_keybinding(command, context).map(|item| item.keybinding.iter().map(|chord| chord.user_settings_label_in(Os::Macintosh)).collect::<Vec<_>>().join(" ")).unwrap_or_default();
    let expected = [
        ("workbench.action.quickOpen", "shift+cmd+o", "cmd+p"),
        ("workbench.action.showCommands", "shift+cmd+a", "shift+cmd+p"),
        ("workbench.action.findInFiles", "shift+cmd+f", "shift+cmd+f"),
        ("workbench.action.terminal.toggleTerminal", "alt+f12", "ctrl+`"),
        ("workbench.action.debug.start", "ctrl+d", "f5"),
        ("workbench.action.debug.run", "ctrl+r", "ctrl+f5"),
        ("workbench.action.debug.stepOver", "f8", "f10"),
        ("workbench.action.debug.continue", "f9", "f5"),
        ("workbench.view.explorer", "cmd+1", "shift+cmd+e"),
        ("editor.action.quickFix", "alt+enter", "cmd+."),
        ("editor.action.rename", "shift+f6", "f2"),
        ("editor.action.revealDefinition", "cmd+b", "f12"),
        ("editor.action.clipboardCopyAction", "cmd+c", "cmd+c"),
        ("editor.action.triggerSuggest", "ctrl+space", "ctrl+space"),
        ("editor.action.startFindReplaceAction", "cmd+r", "alt+cmd+f"),
        ("workbench.action.navigateBack", "cmd+[", "ctrl+-"),
        ("workbench.action.closeActiveEditor", "cmd+w", "cmd+w"),
        ("workbench.action.togglePanel", "", "cmd+j"),
        ("workbench.action.toggleSidebarVisibility", "shift+cmd+f12", "cmd+b"),
        ("workbench.action.files.openFolder", "", ""),
        ("workbench.action.editor.changeLanguageMode", "", "cmd+k m"),
    ];
    let (idea, vscode) = (resolver(Os::Macintosh, "idea", &[], Vec::new()), resolver(Os::Macintosh, "vscode", &[], Vec::new()));
    let found: Vec<_> = expected.iter().map(|(command, ..)| (*command, label(&idea, &HashMap::new(), command), label(&vscode, &HashMap::new(), command))).collect();
    assert_eq!(found, expected.map(|(command, idea, vscode)| (command, idea.to_owned(), vscode.to_owned())));
    let editor = context("idea", EDITOR);
    for (command, shown, _) in expected.iter().filter(|(_, shown, _)| !shown.is_empty()) {
        assert_eq!(label(&idea, &editor, command), *shown, "{command} in the editor");
    }
}

fn profile(name: &str) -> Folder {
    let folder = Folder(std::env::temp_dir().join(format!("rscode-keymap-{name}-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&folder.0);
    std::fs::create_dir_all(folder.0.join("User")).unwrap();
    std::fs::write(folder.0.join("a.txt"), "one\ntwo").unwrap();
    folder
}

/// A window with the extension loaded, its setting in a user folder of its own.
fn window<'a>(name: &str, cx: &'a mut TestAppContext) -> (Folder, gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    let folder = profile(name);
    let (workbench, cx) = open(None, &stores(), cx);
    load(&folder, &workbench, cx);
    (folder, workbench, cx)
}

/// What main.rs does before the window shows: the settings with the extensions' defaults, then the keybindings.
fn load(folder: &Folder, workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) {
    let extension = keymap();
    workbench.update(cx, |workbench, _| {
        *workbench.settings.lock().unwrap() = Settings::load(Registry::with_extensions(&[(extension.id.as_str(), &*extension.description)]), folder.0.join("User"), None);
        workbench.load_keybindings(default_keybindings(&[extension]), folder.0.join("User/keybindings.json"));
    });
}

struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[gpui::test]
fn debug_text_fields_keep_control_d_and_control_r(cx: &mut TestAppContext) {
    use crate::workbench::input_box_view::InputId;
    use crate::workbench::variable_menu::tests::stopped_session;

    let resolver = resolver(Os::Macintosh, "idea", &[], Vec::new());
    let (wb, cx, _host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        wb.debug.debuggers = config::debuggers::debuggers(&[("mock", &json!({ "contributes": { "debuggers": [{ "type": "mock" }] } }))]);
        for id in [InputId::VariableFilter, InputId::DebugConsoleFilter, InputId::ReplFind, InputId::DebugView, InputId::BreakpointWidget, InputId::BreakpointFilter] {
            window.focus(wb.input_focus(id), cx);
            let context = wb.keybinding_context(window);
            for key in ["ctrl+d", "ctrl+r"] {
                assert!(matches!(resolver.resolve(&context, &[], parse_keybinding(key)[0]), Resolution::NoMatchingKb), "{key} in {id:?}");
            }
        }
    });
}

#[gpui::test]
fn function_keys_send_step_in_next_and_continue_to_the_stopped_thread(cx: &mut TestAppContext) {
    use crate::workbench::variable_menu::tests::{respond, sent_request, stopped_session};

    let folder = profile("debug-steps");
    let (wb, cx, host) = stopped_session(cx, json!({}));
    load(&folder, &wb, cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.open_file(folder.0.join("a.txt"), true, window, cx);
        wb.debug.sessions[0].set_threads(&[json!({ "id": 1, "name": "main" })]);
    });
    for (key, command) in [("f7", "stepIn"), ("f8", "next"), ("f9", "continue")] {
        wb.update(cx, |wb, _| wb.debug.sessions[0].stop_threads(&json!({ "reason": "breakpoint", "threadId": 1 })));
        cx.run_until_parked();
        cx.simulate_keystrokes(key);
        cx.run_until_parked();
        let request = sent_request(&host, command);
        assert_eq!(request["arguments"]["threadId"], 1);
        respond(&wb, cx, &request, true, json!({}));
    }
}

#[gpui::test]
fn every_command_exists(cx: &mut TestAppContext) {
    let (_folder, workbench, cx) = window("commands", cx);
    let port = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions"));
    let upstream = Path::new(env!("VSCODE_SRC")).join("extensions");
    let builtins = [upstream.join("git"), upstream.join("references-view"), port.join("xcode")].map(|path| scan_extension(&path, true).unwrap());
    let contributed = builtins.iter().flat_map(|extension| extension.description["contributes"]["commands"].as_array().unwrap()).map(|command| command["command"].as_str().unwrap().to_owned());
    let mut known: HashSet<String> = contributed.collect();
    workbench.update(cx, |workbench, _| {
        workbench.start_tasks();
        known.extend(workbench.commands.ids().map(str::to_owned));
    });
    let pending = section("pending");
    let mut missing: HashSet<String> = HashSet::new();
    for item in SYSTEMS.into_iter().flat_map(rules) {
        let steps = item.args.as_ref().and_then(|args| args["commands"].as_array()).filter(|_| item.command == "runCommands");
        let steps = steps.into_iter().flatten().map(|step| step.as_str().or_else(|| step["command"].as_str()).unwrap().to_owned());
        if item.command.starts_with('-') {
            continue;
        }
        missing.extend(steps.chain([item.command.clone()]).filter(|command| !known.contains(command) && !pending.contains(command.as_str())));
    }
    assert!(missing.is_empty(), "{missing:?}");
}

/// A new profile, no extension host running: the first key is IDEA's, and the pick of VS Code's applies at once.
#[gpui::test]
fn a_new_profile_starts_with_ideas_keys_and_the_pick_changes_them_at_once(cx: &mut TestAppContext) {
    let (folder, workbench, cx) = window("select", cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(folder.0.join("a.txt"), true, window, cx));
    cx.run_until_parked();
    let text = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.editors.active().unwrap().document().lines.join("\n"));
    let select = |keys: &str, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(SELECT_KEYMAP, Vec::new(), window, cx)));
        cx.run_until_parked();
        cx.simulate_keystrokes(keys);
        cx.run_until_parked();
        workbench.read_with(cx, |workbench, _| workbench.setting(KEYMAP_SETTING))
    };
    let duplicate = primary_keys("secondary-d");
    assert!(!folder.0.join("User/settings.json").exists());
    cx.simulate_keystrokes(&duplicate);
    assert_eq!(text(cx), "one\none\ntwo");
    assert_eq!(select("up enter", cx), "vscode");
    cx.simulate_keystrokes(&duplicate);
    assert_eq!(text(cx), "one\none\ntwo", "VS Code adds a cursor at the next match");
    cx.simulate_keystrokes("escape");
    assert_eq!(select("down enter", cx), "idea");
    cx.simulate_keystrokes("escape");
    cx.simulate_keystrokes(&duplicate);
    assert_eq!(text(cx).lines().count(), 4);
}

/// settings.json has the setting before the window opens, then changes as the settings editor changes it.
#[gpui::test]
fn an_explicit_choice_is_kept(cx: &mut TestAppContext) {
    let (folder, workbench, cx) = window("explicit", cx);
    let key = |workbench: &Workbench| workbench.keybindings.resolver.lookup_primary_keybinding("workbench.action.quickOpen", &workbench.context_keys).map(|item| user_settings_label(&item.keybinding)).unwrap();
    let idea = workbench.read_with(cx, |workbench, _| key(workbench));
    std::fs::write(folder.0.join("User/settings.json"), "{ \"rscode.keymap\": \"vscode\" }").unwrap();
    load(&folder, &workbench, cx);
    let vscode = workbench.read_with(cx, |workbench, _| key(workbench));
    assert_eq!(vscode, user_settings_label(&parse_keybinding(&primary_keys("secondary-p"))));
    assert_ne!(idea, vscode);
    workbench.update(cx, |workbench, cx| {
        let before = workbench.model_creation_options();
        let change = workbench.settings.lock().unwrap().update_value(KEYMAP_SETTING, Some(&json!("idea")), Target::UserLocal, None, &[]).unwrap();
        workbench.configuration_changed(&change, before, cx);
        assert_eq!(key(workbench), idea);
    });
}

#[gpui::test]
fn the_manage_menu_and_the_palette_offer_the_keymap(cx: &mut TestAppContext) {
    let (_folder, workbench, cx) = window("menus", cx);
    workbench.update_in(cx, |workbench, window, _| {
        let context = workbench.key_context(window);
        let ids: Vec<String> = menu_actions(&workbench.menus, MenuId::GlobalActivity, &context).iter().filter_map(|action| match action {
            MenuAction::Command { id, .. } => Some(id.clone()),
            _ => None,
        }).collect();
        let shortcuts = ids.iter().position(|id| id == "workbench.action.openGlobalKeybindings").unwrap();
        assert_eq!(ids[shortcuts + 1], SELECT_KEYMAP);
        let picks = crate::command_palette::enabled_commands(&workbench.quick_access.menu, &context, &workbench.commands);
        assert_eq!(picks.iter().find(|pick| pick.id == SELECT_KEYMAP).map(|pick| pick.label.as_str()), Some("Preferences: Select Keymap"));
    });
}

/// contextkeys.ts: the panel and the side bar say when one of their views has the focus.
#[gpui::test]
fn a_part_knows_that_it_has_the_focus(cx: &mut TestAppContext) {
    let (_folder, workbench, cx) = window("parts", cx);
    let focused = |cx: &mut VisualTestContext| {
        let context = workbench.update_in(cx, |workbench, window, _| workbench.key_context(window));
        ["sideBarFocus", "panelFocus", "auxiliaryBarFocus"].map(|key| context.get(key) == Some(&json!(true)))
    };
    let run = |command: &str, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
        cx.run_until_parked();
    };
    run("workbench.panel.markers.view.focus", cx);
    assert_eq!(focused(cx), [false, true, false]);
    run("workbench.view.scm", cx);
    assert_eq!(focused(cx), [true, false, false]);
}

#[test]
fn the_setting_guards_every_rule() {
    let idea = Expr::deserialize("config.rscode.keymap == 'idea'").unwrap();
    for os in SYSTEMS {
        let guarded = |when: &Option<Expr>| match when {
            Some(Expr::Or(terms, _)) => terms.iter().all(|term| Resolver::when_is_entirely_included(Some(term), Some(&idea))),
            when => Resolver::when_is_entirely_included(when.as_ref(), Some(&idea)),
        };
        let open: Vec<String> = rules(os).into_iter().filter(|item| !guarded(&item.when)).map(|item| item.command).collect();
        assert!(open.is_empty(), "{os:?} {open:?}");
    }
}

/// debugCommands.ts `goToTopOfCallStack`: the focused thread's first frame with a source that is not dimmed.
#[gpui::test]
fn show_execution_point_focuses_the_top_frame(cx: &mut TestAppContext) {
    use crate::debug::session::{Session, StackFrame, Thread};
    use crate::workbench::debug_service::DebugFocus;
    let (folder, workbench, cx) = window("top-frame", cx);
    let frame = |id: i64, line: u32, hint: Option<&str>| StackFrame { id, line, column: 1, end_line: line, end_column: 1, source: json!({ "path": folder.0.join("a.txt") }), presentation_hint: hint.map(str::to_owned), ..Default::default() };
    workbench.update(cx, |workbench, _| {
        let mut session = Session::new("s".into(), 1, json!({ "name": "Launch", "type": "node", "request": "launch" }), json!({}), None, json!({}));
        session.threads = vec![Thread { id: 1, stopped: true, frames: vec![frame(10, 1, Some("subtle")), frame(11, 2, None), frame(12, 1, None)], ..Default::default() }];
        workbench.debug.sessions.push(session);
        workbench.debug.focus = DebugFocus { session: Some("s".into()), thread: Some(1), frame: Some(12) };
    });
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.action.debug.callStackTop", Vec::new(), window, cx)));
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.debug.focus.frame, Some(11));
        assert_eq!(workbench.editors.active().unwrap().selection().head.line, 1);
    });
}

/// Escape in a tool window: the focused widget first, then the editor.
#[gpui::test]
fn escape_leaves_a_tool_window_once_its_widget_is_done(cx: &mut TestAppContext) {
    let (folder, workbench, cx) = window("escape", cx);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_file(folder.0.join("a.txt"), true, window, cx);
        window.focus(&workbench.editor_focus.clone(), cx);
    });
    let run = |command: &str, cx: &mut VisualTestContext| {
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)));
        cx.run_until_parked();
    };
    let in_editor = |cx: &mut VisualTestContext| workbench.update_in(cx, |workbench, window, _| workbench.editor_focus.is_focused(window));
    // A list has no use for it.
    run("workbench.view.scm", cx);
    assert!(!in_editor(cx));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(in_editor(cx), "from Source Control");
    // A filter with text is cleared, then left.
    run("workbench.panel.markers.view.focus", cx);
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.problems.filter_focus.clone(), cx));
    cx.run_until_parked();
    cx.simulate_input("x");
    let filter = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.input_box(super::super::input_box_view::InputId::ProblemsFilter).unwrap().value.clone());
    assert_eq!(filter(cx), "x");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!((filter(cx).as_str(), in_editor(cx)), ("", false));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(in_editor(cx), "from the empty filter");
    // An idle search box is left at once.
    run("workbench.view.search.focus", cx);
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.search.input(super::super::search_view::SearchField::Query).focus.clone(), cx));
    cx.run_until_parked();
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(in_editor(cx), "from the search box");
}

/// The Explorer's name box takes Escape itself, also while it is empty; its own handler runs after the keybindings.
#[gpui::test]
fn escape_cancels_a_new_file_before_it_leaves_the_explorer(cx: &mut TestAppContext) {
    let folder = Folder(std::env::temp_dir().join(format!("rscode-keymap-new-file-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&folder.0);
    std::fs::create_dir_all(folder.0.join("User")).unwrap();
    std::fs::create_dir_all(folder.0.join("project")).unwrap();
    std::fs::write(folder.0.join("project/a.txt"), "one").unwrap();
    let (workbench, cx) = open(Some(folder.0.join("project")), &stores(), cx);
    load(&folder, &workbench, cx);
    workbench.update_in(cx, |workbench, window, cx| {
        drop(workbench.execute_command("workbench.view.explorer", Vec::new(), window, cx));
        drop(workbench.execute_command("explorer.newFile", Vec::new(), window, cx));
    });
    cx.run_until_parked();
    let editing = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.explorer.edit.is_some());
    assert!(editing(cx));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(!editing(cx));
    assert!(!workbench.update_in(cx, |workbench, window, _| workbench.editor_focus.is_focused(window)), "the first Escape stays in the Explorer");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(workbench.update_in(cx, |workbench, window, _| workbench.editor_focus.is_focused(window)));
}

#[test]
fn alt_enter_offers_fixes_across_editor_keymaps() {
    for os in SYSTEMS {
        for keymap in ["vscode", "idea"] {
            let resolver = resolver(os, keymap, &[], Vec::new());
            let mut editor = context(keymap, EDITOR);
            assert_eq!(press(&resolver, &editor, "alt+enter"), "editor.action.quickFix");
            editor.insert("editorReadonly".into(), json!(true));
            assert_ne!(press(&resolver, &editor, "alt+enter"), "editor.action.quickFix");
            assert_ne!(press(&resolver, &context(keymap, FIND_INPUT), "alt+enter"), "editor.action.quickFix");
        }
    }
}
