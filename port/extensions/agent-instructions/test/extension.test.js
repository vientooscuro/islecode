'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { scratch } = require('./fixture');
const { activate } = require('../extension');

const none = { dispose() {} };
function fakeVscode(root, state) {
	class EventEmitter {
		constructor() {
			this.event = () => none;
		}
		fire() {}
		dispose() {}
	}
	const uri = file => ({ scheme: 'file', fsPath: file, toString: () => `file://${file}` });
	const register = name => (...args) => {
		state[name] = args[1];
		return none;
	};
	const event = () => none;
	class Range {
		constructor(line, start, endLine, end) {
			this.start = { line, character: start };
			this.end = { line: endLine, character: end };
		}
	}
	return {
		EventEmitter, Range,
		Uri: { file: uri },
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		DiagnosticSeverity: { Warning: 1, Hint: 3 },
		TreeItem: class { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } },
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		ThemeIcon: class { constructor(id) { this.id = id; } },
		ThemeColor: class {},
		MarkdownString: class { appendText() { return this; } appendMarkdown() { return this; } },
		CodeActionKind: { QuickFix: 'quickfix' },
		workspace: {
			workspaceFolders: [{ uri: uri(root) }], isTrusted: false, textDocuments: [],
			getConfiguration: () => ({ get: () => undefined }),
			createFileSystemWatcher: () => ({ onDidCreate: event, onDidChange: event, onDidDelete: event, dispose() {} }),
			onDidChangeTextDocument: event, onDidSaveTextDocument: event, onDidCreateFiles: event, onDidRenameFiles: event, onDidDeleteFiles: event, onDidChangeConfiguration: event,
		},
		window: {
			createTreeView: (id, options) => (state.tree = options.treeDataProvider, { visible: true, dispose() {} }),
			onDidChangeActiveTextEditor: event,
			setStatusBarMessage: () => none,
		},
		languages: {
			createDiagnosticCollection: () => ({ clear: () => state.diagnostics.clear(), set: (key, list) => state.diagnostics.set(key.fsPath, list), dispose() {} }),
			registerDocumentLinkProvider: register('links'),
			registerCompletionItemProvider: register('completion'),
			registerCodeLensProvider: register('lens'),
			registerCodeActionsProvider: register('actions'),
		},
		commands: { registerCommand: (id, handler) => (state.commands.set(id, handler), none) },
		env: { clipboard: { writeText: async text => void (state.clipboard = text) } },
	};
}

test('activate fills the view, reports problems and copies', async t => {
	const space = scratch({ 'AGENTS.md': 'Read `docs/gone.md`.\n', 'docs/here.md': '' });
	const state = { commands: new Map(), diagnostics: new Map() };
	const context = { subscriptions: [] };
	t.after(() => (context.subscriptions.forEach(item => item.dispose()), space.remove()));
	const api = activate(context, fakeVscode(space.root, state), space.home);
	await state.commands.get('rscode.agentInstructions.refresh')();
	await api.settled();
	const rows = await state.tree.getChildren();
	assert.equal(rows.length, 5);
	assert.equal(state.tree.getTreeItem(rows[2].children[0]).label, 'AGENTS.md');
	assert.equal(state.diagnostics.get(path.join(space.root, 'AGENTS.md'))[0].code, 'path');
	await state.commands.get('rscode.agentInstructions.copy')({ agent: 'codex' });
	assert.match(state.clipboard, /What Codex sees/);
});

test('activation by a Markdown file reads nothing until the view or an instruction file asks', async t => {
	const space = scratch({ 'AGENTS.md': 'Read `docs/gone.md`.\n', 'README.md': '' });
	const state = { commands: new Map(), diagnostics: new Map() };
	const context = { subscriptions: [] };
	t.after(() => (context.subscriptions.forEach(item => item.dispose()), space.remove()));
	const vscode = fakeVscode(space.root, state);
	vscode.window.createTreeView = () => ({ visible: false, dispose() {} });
	const api = activate(context, vscode, space.home);
	await new Promise(resolve => setTimeout(resolve, 20));
	await api.settled();
	assert.equal(state.diagnostics.size, 0);
});
