// IntelliJ IDEA's actions as VS Code's commands: the readable half of port/extensions/idea-keymap. The keys come from
// shortcuts.json, so an action is named once for every OS. A later rule wins over an earlier one on the same key, so the
// general meaning of a key stands above the one of a context.
//
// generate.ts adds to each rule what no rule may forget: the setting, the terminal, and Option+letter on macOS, which types.

/** One command of an action. `when` left out is the `when` VS Code gives the command. */
export interface Rule {
	command: string;
	args?: unknown;
	when?: string;
	/** Where the rule does not hold, the key keeps what VS Code does with it, instead of doing nothing. */
	keepDefault?: boolean;
	/** Only the first of the action's keys. */
	firstKey?: boolean;
	/** Show this shortcut in menus while keeping the action's other keys. */
	primaryKey?: string;
}

/** Ctrl+letter edits text in macOS's own fields and belongs to the shell in the terminal. */
const CTRL_LETTER = '!terminalFocus && (editorTextFocus || !inputFocus)';

/** Product shortcuts without an IDEA action, or beside its keys. */
export const extraBindings: { command: string; mac?: string; win?: string; linux?: string; when?: string }[] = [
	{ command: 'workbench.action.tasks.build', mac: 'ctrl+b', when: `taskCommandsRegistered && ${CTRL_LETTER}` },
	// An Xcode project builds through its extension, which has no tasks.
	{ command: 'rscode.xcode.build', mac: 'ctrl+b', when: `rscode.xcode.active && ${CTRL_LETTER}` },
	{ command: 'islecode.toolWindow.agents', mac: 'cmd+8', win: 'alt+8', linux: 'alt+8' },
	// port/extensions/agent-workspace has these keys for both keymaps. Here they win over Implement Methods and Split Line.
	{ command: 'islecode.agents.edit', win: 'ctrl+i', linux: 'ctrl+i', when: 'editorTextFocus && !editorReadonly && editorHasSelection' },
	{ command: 'islecode.agents.edit.accept', mac: 'cmd+enter', win: 'ctrl+enter', linux: 'ctrl+enter', when: 'agentEditReady && (editorTextFocus || agentEditFocus)' },
];

/** The keys an action has here instead of IDEA's. Cmd+Shift+K is Clean Build Folder (workbench/clean_build.rs), as in Xcode. */
export const moved: Record<string, { mac?: string[]; win?: string[]; linux?: string[] }> = {
	'Vcs.Push': { mac: ['ctrl+shift+k'] },
};

/** No condition of its own. */
const ANYWHERE = '';
const EDITOR = 'editorTextFocus';
const EDIT = 'editorTextFocus && !editorReadonly';
/** Enter with a modifier also accepts a suggestion, a comment, a merge, a commit message or a cell. */
const ENTER = `${EDIT} && !suggestWidgetVisible && !commentEditorFocused && !isMergeEditor && !scmRepository && !notebookEditorFocused && !isCompositeNotebook`;
const SELECTION = `${EDIT} && editorHasSelection`;
const GHOST_TEXT = `${EDIT} && cursorBeforeGhostText && inlineSuggestionVisible && !accessibilityModeEnabled`;
const FOLDING = 'editorTextFocus && foldingEnabled';
const CODE_ACTIONS = `editorHasCodeActionsProvider && ${EDIT}`;
const EXPLORER = 'filesExplorerFocus && foldersViewVisible && !inputFocus';
const LIST = 'listFocus && !inputFocus';
const SCM = "focusedView == 'workbench.scm' && !inputFocus";
const GIT = 'config.git.enabled && !git.missing';
const STOPPED = "debugState == 'stopped'";
const DIFF = 'textCompareEditorActive';
/** The design whose side bar holds Structure below the other tool window. */
const ISLANDS = "config.rscode.design == 'islands'";
const STRUCTURE = "focusedView == 'outline'";
const PALETTE = '!inQuickOpen';
const LAUNCH = `debuggersAvailable && debugState != 'initializing' && ${PALETTE}`;
const RESTART = `inDebugMode && debugState != 'initializing' && ${PALETTE}`;
const AT_LEFT = "sideBarFocus && config.workbench.sideBar.location != 'right' || auxiliaryBarFocus && config.workbench.sideBar.location == 'right'";
const AT_RIGHT = "auxiliaryBarFocus && config.workbench.sideBar.location != 'right' || sideBarFocus && config.workbench.sideBar.location == 'right'";
/**
 * Escape in a tool window goes to the editor once nothing there wants it. keymap_picker.rs `escape_to_editor` lets the
 * focused element have the key first; here are the widgets that take it through a keybinding. A commit message stays.
 */
const ESCAPE = [
	'(sideBarFocus || panelFocus || auxiliaryBarFocus)', '!terminalFocusInAny', '!inQuickOpen', '!treeFindOpen', '!replaceInputBoxFocus', '!explorerResourceCut', '!searchState', '!suggestWidgetVisible',
	'!inlineSuggestionVisible', '!scmInputHasValidationMessage', '!notificationToastsVisible', '!notificationCenterVisible', '!editorPartModal',
	'(!rscode.inputHasText || !problemsFilterFocus && !commentsFilterFocus && !outputFilterFocus)',
].join(' && ');

const refactor = (kind: string): Rule => ({ command: 'editor.action.refactor', args: { kind }, when: CODE_ACTIONS });
const run = (...commands: string[]) => ({ command: 'runCommands', args: { commands } });
const grow = (when: string): Rule => ({ command: 'workbench.action.increaseViewSize', when, keepDefault: true });
const shrink = (when: string): Rule => ({ command: 'workbench.action.decreaseViewSize', when, keepDefault: true });
/** A click on the stripe in IDEA: the key opens the tool window, and hides it while it has the focus. */
const sideBar = (view: string, focused: string): Rule[] => [
	{ command: view, when: ANYWHERE },
	{ command: 'workbench.action.closeSidebar', when: focused },
	{ command: 'rscode.toolWindow.hideTop', when: `${focused} && ${ISLANDS}` },
];
/** Expand all to a level: what is below it folds. */
const expandToLevel = (level: number): Rule => ({ ...run('editor.unfoldAll', `editor.foldLevel${level + 1}`), when: FOLDING });

export const mapping: Record<string, Rule | Rule[]> = {
	// Search and navigation
	SearchEverywhere: { command: 'workbench.action.quickOpen', when: PALETTE },
	RunAnything: { command: 'workbench.action.tasks.runTask', when: `taskCommandsRegistered && ${PALETTE}` },
	GotoAction: { command: 'workbench.action.showCommands' },
	GotoClass: { command: 'workbench.action.showAllSymbols' },
	GotoSymbol: { command: 'workbench.action.showAllSymbols' },
	GotoLine: { command: 'workbench.action.gotoLine' },
	FileStructurePopup: { command: 'workbench.action.gotoSymbol' },
	RecentFiles: { command: 'workbench.action.quickOpen' },
	SwitcherIterateItems: { command: 'workbench.action.quickOpenNavigateNextInFilePicker', when: 'inFilesPicker && inQuickOpen' },
	Back: { command: 'workbench.action.navigateBack', when: '!inQuickInput' },
	Forward: { command: 'workbench.action.navigateForward', when: '!inQuickInput' },
	JumpToLastChange: { command: 'workbench.action.navigateToLastEditLocation', when: '!inSearchEditor' },
	GotoImplementation: { command: 'editor.action.goToImplementation' },
	GotoTypeDeclaration: { command: 'editor.action.goToTypeDefinition', when: 'editorHasTypeDefinitionProvider && editorTextFocus' },
	ShowSettingsAndFindUsages: { command: 'references-view.findReferences', when: 'editorHasReferenceProvider && editorTextFocus' },
	FindUsages: { command: 'references-view.findReferences', when: 'editorHasReferenceProvider && editorTextFocus' },
	GotoTest: [
		{ command: 'testing.goToRelatedTest', when: `${EDITOR} && testing.canGoToRelatedTest && !testing.activeEditorHasTests` },
		{ command: 'testing.goToRelatedCode', when: `${EDITOR} && testing.canGoToRelatedCode && testing.activeEditorHasTests` },
	],
	GotoNextElementUnderCaretUsage: { command: 'editor.action.wordHighlight.next' },
	GotoPrevElementUnderCaretUsage: { command: 'editor.action.wordHighlight.prev' },
	ShowUsages: { command: 'editor.action.goToReferences', when: 'editorHasReferenceProvider && editorTextFocus && !inReferenceSearchEditor' },
	FindUsagesInFile: { command: 'editor.action.wordHighlight.trigger', when: EDITOR },
	HighlightUsagesInFile: { command: 'editor.action.wordHighlight.trigger', when: EDITOR },
	CallHierarchy: { command: 'references-view.showCallHierarchy', when: 'editorHasCallHierarchyProvider && editorTextFocus' },
	TypeHierarchy: { command: 'references-view.showTypeHierarchy', when: 'editorHasTypeHierarchyProvider && editorTextFocus' },
	GotoNextError: { command: 'editor.action.marker.next' },
	GotoPreviousError: { command: 'editor.action.marker.prev' },
	MethodDown: { command: 'editor.gotoNextFold', when: FOLDING },
	MethodUp: { command: 'editor.gotoPreviousFold', when: FOLDING },
	EditorCodeBlockStart: { command: 'editor.gotoParentFold', when: FOLDING },
	EditorCodeBlockEnd: { command: 'editor.action.jumpToBracket' },
	EditorMatchBrace: { command: 'editor.action.jumpToBracket' },
	EditorCodeBlockStartWithSelection: { command: 'editor.action.selectToBracket', when: EDITOR },
	EditorCodeBlockEndWithSelection: { command: 'editor.action.selectToBracket', when: EDITOR },
	ShowNavBar: { command: 'breadcrumbs.focusAndSelect', when: 'editorTextFocus && !suggestWidgetVisible && breadcrumbsPossible && breadcrumbsVisible', keepDefault: true },
	SelectIn: { command: 'workbench.files.action.showActiveFileInExplorer', when: '!accessibilityModeEnabled && editorIsOpen', keepDefault: true },
	EditSource: [
		{ command: 'editor.action.revealDefinition', when: 'editorHasDefinitionProvider && editorTextFocus && !suggestWidgetVisible && !inReferenceSearchEditor', keepDefault: true },
		{ command: 'list.select', when: LIST },
		{ command: 'explorer.openAndPassFocus' },
		{ command: 'problems.action.open' },
		{ command: 'search.action.openResult', when: 'fileMatchOrMatchFocus && searchViewletVisible' },
	],
	// Keep the provider rule separate so existing user removals still match its `when`.
	GotoDeclaration: [
		{ command: 'editor.action.revealDefinition', when: 'editorHasDefinitionProvider && editorTextFocus' },
		{ command: 'editor.action.revealDefinition', when: 'editorTextFocus && editorLangId && editorLangId != plaintext && !editorHasDefinitionProvider' },
	],
	EditSourceInNewWindow: { command: 'workbench.action.copyEditorToNewWindow', when: EDITOR },
	OpenInRightSplit: [
		{ command: 'explorer.openToSide' },
		{ command: 'search.action.openResultToSide' },
	],
	NextOccurence: [
		{ command: 'references-view.next', when: 'reference-list.hasResult && !inQuickInput' },
		{ command: 'search.action.focusNextSearchResult', when: '(hasSearchResult && searchViewletVisible || inSearchEditor) && !inQuickInput' },
		{ command: 'goToNextReference' },
	],
	PreviousOccurence: [
		{ command: 'references-view.prev', when: 'reference-list.hasResult && !inQuickInput' },
		{ command: 'search.action.focusPreviousSearchResult', when: '(hasSearchResult && searchViewletVisible || inSearchEditor) && !inQuickInput' },
		{ command: 'goToPreviousReference' },
	],

	// Documentation
	ShowErrorDescription: { command: 'editor.action.showHover', when: EDITOR },
	ExpressionTypeInfo: { command: 'editor.action.showHover', when: EDITOR },
	QuickJavaDoc: { command: 'editor.action.showHover', when: EDITOR },
	ParameterInfo: { command: 'editor.action.triggerParameterHints' },
	QuickImplementations: { command: 'editor.action.peekDefinition' },

	// Editing
	EditorDuplicate: [
		{ command: 'editor.action.copyLinesDownAction' },
		{ command: 'editor.action.duplicateSelection', when: SELECTION },
	],
	CompareTwoFiles: { command: 'compareSelected', when: `${EXPLORER} && listDoubleSelection` },
	EditorDeleteLine: { command: 'editor.action.deleteLines' },
	EditorJoinLines: { command: 'editor.action.joinLines', when: EDIT },
	// In an .http file the key sends the request (port/extensions/http-client).
	EditorSplitLine: { command: 'lineBreakInsert', when: `${ENTER} && editorLangId != 'http'` },
	EditorStartNewLine: { command: 'editor.action.insertLineAfter', when: ENTER },
	EditorStartNewLineBefore: { command: 'editor.action.insertLineBefore', when: ENTER },
	EditorCompleteStatement: [
		{ command: 'editor.action.insertLineAfter', when: ENTER },
		{ command: 'acceptSelectedSuggestion', when: 'suggestWidgetHasFocusedSuggestion && suggestWidgetVisible && textInputFocus' },
	],
	MoveStatementUp: { command: 'editor.action.moveLinesUpAction' },
	MoveStatementDown: { command: 'editor.action.moveLinesDownAction' },
	MoveLineUp: { command: 'editor.action.moveLinesUpAction' },
	MoveLineDown: { command: 'editor.action.moveLinesDownAction' },
	CommentByLineComment: { command: 'editor.action.commentLine' },
	CommentByBlockComment: { command: 'editor.action.blockComment' },
	EditorSelectWord: { command: 'editor.action.smartSelect.expand', when: 'editorTextFocus && !scmRepository' },
	EditorUnSelectWord: { command: 'editor.action.smartSelect.shrink', when: 'editorTextFocus && !scmRepository' },
	MethodOverloadSwitchUp: { command: 'showPrevParameterHint', when: 'editorFocus && parameterHintsMultipleSignatures && parameterHintsVisible', keepDefault: true },
	MethodOverloadSwitchDown: { command: 'showNextParameterHint', when: 'editorFocus && parameterHintsMultipleSignatures && parameterHintsVisible', keepDefault: true },
	EditorToggleCase: { command: 'editor.action.transformToUppercase', when: EDIT },
	EditorToggleColumnMode: { command: 'editor.action.toggleColumnSelection', when: EDITOR },
	EditorAddCaretPerSelectedLine: { command: 'editor.action.insertCursorAtEndOfEachLineSelected' },
	SelectNextOccurrence: { command: 'editor.action.addSelectionToNextFindMatch' },
	UnselectPreviousOccurrence: { command: 'cursorUndo' },
	SelectAllOccurrences: { command: 'editor.action.selectHighlights' },
	EditorToggleInsertState: { command: 'editor.action.toggleOvertypeInsertMode', when: EDITOR },
	EditorPasteSimple: { command: 'editor.action.pasteAsText', when: EDIT },
	$Copy: { command: 'editor.action.clipboardCopyAction', when: EDITOR },
	$Cut: { command: 'editor.action.clipboardCutAction', when: EDIT },
	$Paste: { command: 'editor.action.clipboardPasteAction', when: EDIT },
	$Undo: { command: 'undo', when: EDITOR },
	$Redo: { command: 'redo', when: EDITOR },
	EditorTextStart: { command: 'cursorTop', when: EDITOR },
	EditorTextEnd: { command: 'cursorBottom', when: EDITOR },
	EditorTextStartWithSelection: { command: 'cursorTopSelect', when: EDITOR },
	EditorTextEndWithSelection: { command: 'cursorBottomSelect', when: EDITOR },
	EditorMoveToPageTop: { command: 'cursorMove', args: { to: 'viewPortTop' }, when: 'editorTextFocus && !suggestWidgetVisible' },
	EditorMoveToPageBottom: { command: 'cursorMove', args: { to: 'viewPortBottom' }, when: 'editorTextFocus && !suggestWidgetVisible' },
	EditorMoveToPageTopWithSelection: { command: 'cursorMove', args: { to: 'viewPortTop', select: true }, when: EDITOR },
	EditorMoveToPageBottomWithSelection: { command: 'cursorMove', args: { to: 'viewPortBottom', select: true }, when: EDITOR },
	EditorDeleteToWordStart: { command: 'deleteWordLeft' },
	EditorDeleteToWordEnd: { command: 'deleteWordRight' },
	EditorCutLineEnd: { command: 'deleteAllRight' },

	// Code
	SmartTypeCompletion: { command: 'editor.action.triggerSuggest' },
	ClassNameCompletion: { command: 'editor.action.triggerSuggest' },
	CodeCompletion: { command: 'editor.action.triggerSuggest' },
	ReformatCode: [
		{ command: 'editor.action.formatDocument.none', when: `${EDIT} && !editorHasDocumentFormattingProvider` },
		{ command: 'editor.action.formatDocument' },
		{ command: 'editor.action.formatSelection', when: `editorHasDocumentSelectionFormattingProvider && ${SELECTION}` },
	],
	ShowReformatFileDialog: { command: 'editor.action.formatDocument.multiple', when: `editorHasMultipleDocumentFormattingProvider && ${EDIT}` },
	AutoIndentLines: { command: 'editor.action.reindentselectedlines', when: EDIT },
	OptimizeImports: { command: 'editor.action.organizeImports' },
	OverrideMethods: { command: 'editor.action.sourceAction', when: CODE_ACTIONS },
	ImplementMethods: { command: 'editor.action.sourceAction', when: CODE_ACTIONS },
	NewElement: [
		{ command: 'workbench.action.files.newUntitledFile', when: '!editorTextFocus && !inputFocus', keepDefault: true, firstKey: true },
		{ command: 'explorer.newFile', when: EXPLORER, firstKey: true },
	],
	Generate: { command: 'editor.action.sourceAction', when: `editorHasCodeActionsProvider && ${ENTER}`, keepDefault: true },
	NewElementSamePlace: { command: 'explorer.newFile', when: EXPLORER },
	NewScratchFile: [
		{ command: 'workbench.action.files.newUntitledFile', when: ANYWHERE },
		{ command: 'rscode.scratch.new', when: "config.rscode.design == 'islands'" },
	],
	InsertLiveTemplate: { command: 'editor.action.insertSnippet', when: EDIT },
	SurroundWith: { command: 'editor.action.surroundWithSnippet', when: SELECTION },
	SurroundWithLiveTemplate: { command: 'editor.action.surroundWithSnippet', when: SELECTION },
	ShowIntentionActions: [
		{ command: 'editor.action.quickFix' },
		{ command: 'problems.action.showQuickFixes' },
	],
	SetShortcutAction: { command: 'keybindings.editor.defineKeybinding', when: 'inKeybindings && keybindingFocus && !whenFocus' },
	InsertInlineCompletionWordAction: { command: 'editor.action.inlineSuggest.acceptNextWord', when: GHOST_TEXT, keepDefault: true },
	InsertInlineCompletionLineAction: { command: 'editor.action.inlineSuggest.acceptNextLine', when: GHOST_TEXT, keepDefault: true },

	// Refactoring
	Move: { ...refactor('refactor.move'), keepDefault: true },
	RenameElement: [
		{ command: 'editor.action.rename', keepDefault: true },
		{ command: 'renameFile' },
	],
	ChangeSignature: refactor('refactor.rewrite'),
	ExtractMethod: refactor('refactor.extract'),
	IntroduceVariable: refactor('refactor.extract'),
	IntroduceConstant: refactor('refactor.extract'),
	IntroduceField: refactor('refactor.extract'),
	IntroduceParameter: refactor('refactor.extract'),
	Inline: refactor('refactor.inline'),
	'Refactorings.QuickListPopupAction': { command: 'editor.action.refactor' },
	SafeDelete: { command: 'moveFileToTrash', when: `explorerResourceMoveableToTrash && ${EXPLORER}`, keepDefault: true },
	$Delete: { command: 'moveFileToTrash', when: `explorerResourceMoveableToTrash && ${EXPLORER}`, keepDefault: true },

	// Folding
	ExpandRegion: { command: 'editor.unfold' },
	ExpandRegionRecursively: { command: 'editor.unfoldRecursively' },
	CollapseRegionRecursively: { command: 'editor.foldRecursively' },
	ExpandAllRegions: { command: 'editor.unfoldAll' },
	CollapseAllRegions: { command: 'editor.foldAll' },
	CollapseBlock: { command: 'editor.fold' },
	CollapseRegion: { command: 'editor.fold' },
	CollapseSelection: [
		{ command: 'editor.toggleFold', when: FOLDING },
		{ command: 'editor.createFoldingRangeFromSelection', when: `${FOLDING} && editorHasSelection` },
	],
	ExpandAllToLevel1: expandToLevel(1),
	ExpandAllToLevel2: expandToLevel(2),
	ExpandAllToLevel3: expandToLevel(3),
	ExpandAllToLevel4: expandToLevel(4),
	ExpandAllToLevel5: expandToLevel(5),
	CollapseAll: [
		{ command: 'list.collapseAll' },
		{ command: 'workbench.files.action.collapseExplorerFolders', when: EXPLORER },
	],
	ExpandAll: { command: 'rscode.explorer.expandAll', when: EXPLORER },
	ProjectViewExpandAll: { command: 'rscode.explorer.expandAll', when: EXPLORER },
	CollapseTreeNode: { command: 'list.collapse' },
	ExpandTreeNode: { command: 'list.expand' },

	// Find and replace
	Find: { command: 'actions.find' },
	SpeedSearch: { command: 'list.find', when: 'listFocus && listSupportsFind && !inputFocus', keepDefault: true },
	FindNext: { command: 'editor.action.nextMatchFindAction', when: 'editorFocus' },
	FindPrevious: { command: 'editor.action.previousMatchFindAction', when: 'editorFocus' },
	FindWordAtCaret: { command: 'editor.action.nextSelectionMatchFindAction' },
	FindPrevWordAtCaret: { command: 'editor.action.previousSelectionMatchFindAction' },
	ToggleFindInSelection: { command: 'toggleFindInSelection' },
	FindInPath: [
		{ command: 'workbench.action.findInFiles' },
		{ command: 'filesExplorer.findInFolder' },
	],
	ReplaceInPath: { command: 'workbench.action.replaceInFiles', when: '!inSearchEditor' },
	Replace: { command: 'editor.action.startFindReplaceAction' },
	Refresh: [
		{ command: 'workbench.files.action.refreshFilesExplorer', when: EXPLORER },
		{ command: 'search.action.refreshSearchResults', when: 'searchViewletFocus && !inputFocus' },
		{ command: 'git.refresh', when: `${GIT} && ${SCM}` },
	],
	'Github.PullRequest.List.Reload': { command: 'pullRequests.refresh', when: "activeViewlet == 'workbench.view.pullRequests' && sideBarFocus && !inputFocus" },
	Synchronize: { command: 'workbench.files.action.refreshFilesExplorer', when: ANYWHERE },

	// Run
	ChooseDebugConfiguration: { command: 'workbench.action.debug.selectandstart', when: `debuggersAvailable && ${PALETTE}` },
	ChooseRunConfiguration: { command: 'workbench.action.debug.selectandstart', when: `debuggersAvailable && ${PALETTE}` },
	RunClass: [
		{ command: 'workbench.action.debug.run', when: `debuggersAvailable && debugState == 'inactive' && ${EDITOR}` },
		{ command: 'testing.runAtCursor', when: `${EDITOR} && testing.activeEditorHasTests` },
	],
	DebugClass: [
		{ command: 'workbench.action.debug.start', when: `debuggersAvailable && debugState == 'inactive' && ${EDITOR}` },
		{ command: 'testing.debugAtCursor', when: `${EDITOR} && testing.activeEditorHasTests` },
	],
	// Restart preserves noDebug. Changing modes needs a fresh launch.
	Run: [
		{ command: 'workbench.action.debug.run', when: LAUNCH },
		{ command: 'workbench.action.debug.restart', args: { noDebug: true }, when: `${RESTART} && focusedSessionIsNoDebug` },
	],
	Debug: [
		{ command: 'workbench.action.debug.start', when: LAUNCH },
		{ command: 'workbench.action.debug.restart', args: { noDebug: false }, when: `${RESTART} && !focusedSessionIsNoDebug` },
	],
	RerunTests: { command: 'testing.reRunLastRun', when: 'testing.hasAnyResults' },
	Rerun: { command: 'workbench.action.debug.restart', when: 'inDebugMode && inDebugRepl' },
	Stop: [
		{ command: 'workbench.action.tasks.terminate', when: 'taskRunning && !inDebugMode' },
		{ command: 'workbench.action.debug.stop' },
		{ command: 'workbench.action.debug.disconnect', when: 'inDebugMode && focusedSessionIsAttach' },
	],
	StopBackgroundProcesses: { command: 'workbench.action.tasks.terminate', when: 'taskRunning' },
	Compile: { command: 'workbench.action.tasks.build' },
	CompileDirty: { command: 'workbench.action.tasks.build' },

	// Debug
	ForceStepOver: { command: 'workbench.action.debug.stepOver' },
	StepOver: { command: 'workbench.action.debug.stepOver' },
	ForceStepInto: { command: 'workbench.action.debug.stepInto', when: STOPPED },
	SmartStepInto: { command: 'workbench.action.debug.stepInto', when: STOPPED },
	StepInto: { command: 'workbench.action.debug.stepInto', when: STOPPED },
	StepOut: { command: 'workbench.action.debug.stepOut', when: STOPPED },
	Resume: { command: 'workbench.action.debug.continue', primaryKey: 'f9' },
	ForceRunToCursor: { command: 'editor.debug.action.runToCursor', when: `debuggersAvailable && ${STOPPED} && ${EDITOR}` },
	RunToCursor: { command: 'editor.debug.action.runToCursor', when: `debuggersAvailable && ${STOPPED} && ${EDITOR}` },
	ShowExecutionPoint: { command: 'workbench.action.debug.callStackTop', when: STOPPED },
	EvaluateExpression: [
		{ command: 'workbench.panel.repl.view.focus', when: 'inDebugMode' },
		{ command: 'editor.debug.action.selectionToRepl', when: `inDebugMode && ${EDITOR} && editorHasSelection` },
	],
	QuickEvaluateExpression: { command: 'editor.debug.action.showDebugHover' },
	ToggleLineBreakpoint: { command: 'editor.debug.action.toggleBreakpoint' },
	ViewBreakpoints: { command: 'workbench.view.debug', when: ANYWHERE },
	'XDebugger.SetValue': { command: 'debug.setVariable', when: 'variablesFocused' },
	'XDebugger.EditWatch': { command: 'debug.renameWatchExpression', when: 'watchExpressionsFocused' },
	'XDebugger.NewWatch': { command: 'workbench.debug.viewlet.action.addWatchExpression', when: 'watchExpressionsFocused' },

	// Changes
	VcsShowNextChangeMarker: { command: 'workbench.action.editor.nextChange' },
	VcsShowPrevChangeMarker: { command: 'workbench.action.editor.previousChange' },
	NextEditorTab: { command: 'workbench.action.nextEditorInGroup', when: ANYWHERE },
	PreviousEditorTab: { command: 'workbench.action.previousEditorInGroup', when: ANYWHERE },
	'Diff.NextChange': { command: 'workbench.action.compareEditor.nextChange', when: DIFF },
	NextDiff: { command: 'workbench.action.compareEditor.nextChange', when: `${DIFF} && debugState != 'stopped'` },
	'Diff.PrevChange': { command: 'workbench.action.compareEditor.previousChange', when: DIFF },
	PreviousDiff: { command: 'workbench.action.compareEditor.previousChange', when: DIFF },
	'Diff.FocusOppositePane': { command: 'workbench.action.compareEditor.focusOtherSide', when: `${DIFF} && editorTextFocus`, keepDefault: true },
	'Vcs.UpdateProject': { command: 'git.pull', when: `${GIT} && gitOpenRepositoryCount != 0` },
	'Vcs.Push': [
		{ command: 'git.push', when: `${GIT} && gitOpenRepositoryCount != 0` },
		{ command: 'rscode.git.push', when: `${GIT} && gitOpenRepositoryCount != 0 && ${ISLANDS}` },
	],
	CheckinProject: [
		{ command: 'workbench.view.scm', when: ANYWHERE },
		{ command: 'rscode.commit.open', when: ISLANDS },
	],
	ActivateCommitToolWindow: [
		{ command: 'workbench.view.scm', when: ANYWHERE },
		{ command: 'workbench.action.closeSidebar', when: "focusedView == 'workbench.scm'" },
		{ command: 'rscode.commit.open', when: ISLANDS },
		{ command: 'rscode.commit.close', when: `commitFocus && ${ISLANDS}` },
	],
	'Git.Commit.And.Push.Executor': { command: 'rscode.commit.commitAndPush', when: 'commitFocus' },
	'Vcs.Log.Refresh': { command: 'rscode.git.refresh', when: 'rscode.gitWindowFocus' },
	'Vcs.RollbackChangedLines': { command: 'git.revertSelectedRanges', when: `${GIT} && ${EDIT} && resourceScheme == file` },
	'Vcs.QuickListPopupAction': { command: 'workbench.action.quickOpen', args: '>Git: ', when: `${GIT} && ${PALETTE}` },
	// After every other rule of quickOpen, as a command's label shows its last key.
	GotoFile: [{ command: 'workbench.action.quickOpen' }, { command: 'rscode.openQuickly', when: ISLANDS }],
	'Git.Branches': { command: 'git.checkout', when: `${GIT} && gitOpenRepositoryCount != 0` },
	'Git.CreateNewBranch': { command: 'git.branch', when: `${GIT} && ${SCM}` },
	'Git.Add': { command: 'git.stage', when: `${GIT} && ${EDITOR} && resourceScheme == file` },
	'ChangesView.ShelveSilently': { command: 'git.stash', when: `${GIT} && ${SCM}` },
	'ChangesView.UnshelveSilently': { command: 'git.stashPop', when: `${GIT} && ${SCM}` },

	// Files
	SaveAll: { command: 'workbench.action.files.saveAll', when: ANYWHERE },
	CopyPaths: { command: 'copyFilePath', when: ANYWHERE },
	CopyReference: { command: 'copyRelativeFilePath', when: ANYWHERE },
	ShowFilePath: { command: 'revealFileInOS', when: ANYWHERE },

	// Tool windows
	ActivateFindToolWindow: sideBar('workbench.view.search', 'searchViewletFocus'),
	ActivateProjectToolWindow: sideBar('workbench.view.explorer', 'explorerViewletFocus'),
	ActivateRunToolWindow: { command: 'workbench.debug.action.toggleRepl', when: ANYWHERE },
	ActivateDebugToolWindow: sideBar('workbench.view.debug', "activeViewlet == 'workbench.view.debug' && sideBarFocus"),
	ActivateProblemsViewToolWindow: { command: 'workbench.actions.view.problems', when: ANYWHERE },
	ActivateUnitTestsToolWindow: sideBar('workbench.view.extension.test', "focusedView == 'workbench.view.testing'"),
	ActivateVersionControlToolWindow: { command: 'rscode.toolWindow.git', when: ANYWHERE },
	ActivateStructureToolWindow: [
		{ command: 'outline.focus', when: ANYWHERE },
		{ command: 'rscode.toolWindow.structure', when: `${STRUCTURE} && ${ISLANDS}` },
	],
	ActivateTerminalToolWindow: [
		{ command: 'workbench.action.terminal.focus', when: ANYWHERE },
		{ command: 'workbench.action.terminal.toggleTerminal', when: 'terminalFocus' },
	],
	HideActiveWindow: [
		{ command: 'workbench.action.closeSidebar', when: 'sideBarFocus && !inQuickOpen', keepDefault: true },
		{ command: 'rscode.toolWindow.hideTop', when: `sideBarFocus && !inQuickOpen && ${ISLANDS}` },
		{ command: 'rscode.toolWindow.structure', when: `${STRUCTURE} && sideBarFocus && !inQuickOpen && ${ISLANDS}` },
		{ command: 'workbench.action.closePanel', when: 'panelFocus && !inQuickOpen && !terminalFindVisible' },
		{ command: 'workbench.action.closeAuxiliaryBar', when: 'auxiliaryBarFocus && !inQuickOpen' },
	],
	HideAllWindows: [
		{ command: 'workbench.action.toggleSidebarVisibility', when: ANYWHERE },
		{ ...run('workbench.action.closeSidebar', 'workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar'), when: 'sideBarVisible || panelVisible || auxiliaryBarVisible' },
	],
	// The focused tool window grows away from its edge of the window.
	ResizeToolWindowRight: [grow(AT_LEFT), shrink(AT_RIGHT)],
	ResizeToolWindowLeft: [grow(AT_RIGHT), shrink(AT_LEFT)],
	ResizeToolWindowUp: grow('panelFocus'),
	ResizeToolWindowDown: shrink('panelFocus'),
	FocusEditor: { command: 'workbench.action.focusActiveEditorGroup', when: ESCAPE, keepDefault: true },
	MaximizeToolWindow: { command: 'workbench.action.toggleMaximizedPanel', when: 'panelFocus' },

	// Tabs, splits and windows
	NextTab: [
		{ command: 'workbench.action.nextEditor', when: PALETTE },
		{ command: 'workbench.action.nextPanelView', when: 'panelFocus && !terminalFocus && !inQuickOpen' },
		{ command: 'workbench.action.terminal.focusNext', when: 'terminalFocus && !terminalEditorFocus' },
	],
	PreviousTab: [
		{ command: 'workbench.action.previousEditor', when: PALETTE },
		{ command: 'workbench.action.previousPanelView', when: 'panelFocus && !terminalFocus && !inQuickOpen' },
		{ command: 'workbench.action.terminal.focusPrevious', when: 'terminalFocus && !terminalEditorFocus' },
	],
	NextSplitter: { command: 'workbench.action.focusNextGroup', when: 'editorFocus' },
	PrevSplitter: { command: 'workbench.action.focusPreviousGroup', when: 'editorFocus' },
	'TW.MoveToNextSplitter': { command: 'workbench.action.terminal.focusNextPane', when: 'terminalFocus' },
	'TW.MoveToPreviousSplitter': { command: 'workbench.action.terminal.focusPreviousPane', when: 'terminalFocus' },
	NextProjectWindow: { command: 'workbench.action.quickSwitchWindow', when: ANYWHERE },
	PreviousProjectWindow: { command: 'workbench.action.quickSwitchWindow', when: ANYWHERE },
	'Terminal.NewTab': { command: 'workbench.action.terminal.new', when: 'terminalFocus' },
	'Terminal.CloseTab': { command: 'workbench.action.terminal.kill', when: 'terminalFocus && !terminalEditorFocus' },

	// Settings
	ShowSettings: { command: 'workbench.action.openSettings' },
	ShowProjectStructureSettings: { command: 'workbench.action.openWorkspaceSettings', when: ANYWHERE },
	QuickChangeScheme: { command: 'workbench.action.selectTheme', when: ANYWHERE },
	EditorIncreaseFontSizeGlobal: { command: 'editor.action.fontZoomIn', when: EDITOR },
	EditorDecreaseFontSizeGlobal: { command: 'editor.action.fontZoomOut', when: EDITOR },
};

/**
 * Actions that wait for a command still in work on another branch. `rules` is the closest there is today, `final` what
 * replaces it. Once the command exists, move the action to `mapping` and delete it here.
 */
export const pending: Record<string, { rules: Rule[]; final: string }> = {};

/** Actions whose key VS Code's own widgets already answer, by name or by a prefix that ends in `*`. */
export const native: Record<string, string> = {
	'Arrangement.*': 'a settings page of IDEA', 'FileChooser.*': 'the file dialog of the system', 'Images.*': 'the image preview', 'PopupMenu-*': 'menus',
	'NavBar-*': 'breadcrumbs', 'List-*': 'lists', 'Table-*': 'tables', 'Table.*': 'tables', 'Tree-*': 'trees', 'SegmentedButton-*': 'toggles', 'CollapsiblePanel-*': 'lists',
	'SplitChooser*': 'editor drop targets', 'CodeFloatingToolbar.*': 'menus', 'SearchEverywhere.*': 'the quick pick', 'Switcher*': 'the quick pick',
	'WelcomeScreen.*': 'the welcome page', 'Terminal.*': 'the terminal and its shell', 'XDebugger.*': 'the debug views', 'UsageView.*': 'the search and references views',
	BraceOrQuoteOut: 'the editor types over a closing bracket', 'CallHierarchy.BaseOnThisMethod': 'the Call Hierarchy view', CallInlineCompletionAction: 'inline suggestions',
	'Documentation.*': 'the hover', 'DirDiffMenu.*': 'lists', 'Console.*': 'the debug console',
	EditorBackSpace: 'the editor', EditorDelete: 'the editor', EditorEnter: 'the editor', EditorEscape: 'the editor', EditorTab: 'the editor', EditorIndentSelection: 'the editor',
	EditorUnindentSelection: 'the editor', EditorUp: 'the editor', EditorDown: 'the editor', EditorLeft: 'the editor', EditorRight: 'the editor',
	EditorUpWithSelection: 'the editor', EditorDownWithSelection: 'the editor', EditorLeftWithSelection: 'the editor', EditorRightWithSelection: 'the editor',
	EditorPageUp: 'the editor', EditorPageDown: 'the editor', EditorPageUpWithSelection: 'the editor', EditorPageDownWithSelection: 'the editor',
	EditorNextWord: 'the editor', EditorPreviousWord: 'the editor', EditorNextWordWithSelection: 'the editor', EditorPreviousWordWithSelection: 'the editor',
	EditorChooseLookupItem: 'the suggest widget', EditorChooseLookupItemReplace: 'the suggest widget', EditorChooseLookupItemDot: 'commit characters',
	EditorLookupUp: 'the suggest widget', EditorLookupDown: 'the suggest widget', ExpandLiveTemplateByTab: 'tab completion', NextTemplateVariable: 'snippet placeholders',
	PreviousTemplateVariable: 'snippet placeholders', NextParameter: 'snippet placeholders', PrevParameter: 'snippet placeholders', InsertInlineCompletionAction: 'inline suggestions',
	NextInlineCompletionSuggestionAction: 'inline suggestions', PrevInlineCompletionSuggestionAction: 'inline suggestions', ShowSearchHistory: 'input history',
	CloseDiffEditor: 'the diff editor', CloseGotItTooltip: 'notifications', EmojiAndSymbols: 'macOS', Exit: 'macOS', MinimizeCurrentWindow: 'macOS', ZoomCurrentWindow: 'macOS',
	NextWindow: 'macOS', PreviousWindow: 'macOS', SendEOF: 'the terminal', QuickPreview: 'lists open a preview', QuickDocCopy: 'the hover', 'ProblemsView.*': 'the Problems view',
	'Frontend.*': 'lists', DeleteRecentFiles: 'the quick pick', DeleteRecentFilesFallback: 'the quick pick', RecentFilesFallback: 'the quick pick',
	EditorLineStart: 'the editor', EditorLineEnd: 'the editor', EditorLineStartWithSelection: 'the editor', EditorLineEndWithSelection: 'the editor', $SelectAll: 'the editor and lists',
	CloseContent: 'the editor tabs', CloseActiveTab: 'Cmd+W closes the tab', ToggleFullScreen: 'the window',
	EditorScrollUp: 'the editor', EditorScrollDown: 'the editor',
	EditorCopy: 'the editor', EditorCut: 'the editor', EditorPaste: 'the editor', FindSelectionInPath: 'Find in Files takes the selection', ProjectViewEditSource: 'the Explorer',
	SmartSelect: 'the editor', SmartUnSelect: 'the editor', CopyAbsolutePath: 'the Explorer', EditorChooseLookupItemCompleteStatement: 'the suggest widget',
	IncrementWindowHeight: 'the same keys resize the tool window', DecrementWindowHeight: 'the same keys resize the tool window',
	IncrementWindowWidth: 'the same keys resize the tool window', DecrementWindowWidth: 'the same keys resize the tool window',
};

/** Why an action has no binding; the key keeps VS Code's meaning. Grouped by reason, names or prefixes that end in `*`. */
export const unmapped: Record<string, string[]> = {
	'VS Code has no bookmarks': ['*Bookmark*'],
	'VS Code has no such command': [
		'GotoSuperMethod', 'GotoRelated', 'GotoCustomRegion', 'SwitchHeaderSource', 'MethodHierarchy*', 'HippieCompletion', 'HippieBackwardCompletion', 'RecentLocations', 'ExternalJavaDoc',
		'EditorContextInfo', 'ContextHelp', 'ViewSource', 'PasteMultiple', 'MoveElementLeft', 'MoveElementRight', 'Unwrap', 'ChangeTypeSignature', 'QuickActionPopup', 'EditorScrollToCenter', 'ScrollTreeToCenter',
		'ExpandToLevel*', 'ExpandRecursively', 'FullyExpandTreeNode', 'ExpandExpandableComponent', 'CollapseExpandableComponent', 'RunInspection', 'CodeInspection.OnEditor',
		'PopupHector', 'ToggleRenderedDocPresentation', 'TypeHierarchyBase.BaseOnThisType', 'SwitchCoverage', 'UpdateRunningApplication', 'ToggleTemporaryLineBreakpoint', 'EditBreakpoint', 'Debugger.MarkObject',
		'JumpToLastWindow', 'ShowContent', 'RestoreDefaultLayout', 'ActivateServicesToolWindow', 'ActivateNuGetToolWindow', 'RecentChanges', 'TextSearchAction', 'ForceRefresh', 'ExportToTextFile', 'CopyElement',
		'ShowFilterPopup', 'EditorFocusGutter', 'EditorShowGutterIconTooltip', 'SelectVirtualTemplateElement', 'FocusMainToolbar', 'FocusStatusBar', 'MainMenuButton.ShowMenu', 'ClickLink', 'DumpLookupElementWeights',
		'ZoomInIdeAction', 'ZoomOutIdeAction', 'ResetIdeScaleAction', 'Compare.SameVersion', 'DuplicatesForm.*', 'RemoteServers.*', 'UsageFiltering.*', 'UsageGrouping.*', 'TodoView*',
	],
	'Belongs to a tool window of IDEA that VS Code does not have': ['RunDashboard.*', 'ServiceView.*', 'ExternalSystem.*', 'WeighingNewGroup'],
	'Only in the menus of the Git and Pull Requests tool windows, or to come with the Commit window': [
		'ChangesView.*', 'ShelveChanges.*', 'ShelvedChanges.*', 'Git.*', 'Vcs.*', 'VcsHistory.*', 'Github.*', 'Diff.*', 'CodeReview.*', 'Code.Review.*',
	],
};
