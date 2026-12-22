'use strict';
// activate against a small fake of the API: open a file, filter it through the quick pick, copy it for an agent.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const commands = new Map();
const providers = new Map();
const state = { clipboard: '', editor: undefined, picker: undefined, tabs: [], closed: 0 };
const none = () => ({ dispose() {} });
const event = () => none;

class Uri {
	constructor(scheme, path, query = '', fragment = '') {
		Object.assign(this, { scheme, path, query, fragment, fsPath: path });
	}
	static from({ scheme, path, query }) { return new Uri(scheme, path, query); }
	static file(path) { return new Uri('file', path); }
	toString() { return `${this.scheme}:${this.path}?${this.query}`; }
}

const vscode = {
	Uri,
	EventEmitter: class { event = event(); fire() {} dispose() {} },
	Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
	Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
	StatusBarAlignment: { Right: 2 },
	ProgressLocation: { Notification: 15 },
	TextEditorRevealType: { AtTop: 3 },
	ViewColumn: { Beside: -2 },
	window: {
		createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
		get activeTextEditor() { return state.editor; },
		get visibleTextEditors() { return state.editor ? [state.editor] : []; },
		onDidChangeActiveTextEditor: event(),
		onDidChangeVisibleTextEditors: event(),
		onDidChangeTextEditorVisibleRanges: event(),
		tabGroups: { activeTabGroup: { activeTab: undefined }, all: [], onDidChangeTabs: event(), close: async () => state.closed++ },
		showTextDocument: async document => (state.editor = { document, selection: { active: { line: 2 } }, revealRange() {} }),
		showInformationMessage: async text => assert.fail(text),
		showErrorMessage: async text => assert.fail(text),
		showQuickPick: async items => items[0],
		setStatusBarMessage() {},
		createQuickPick: () => {
			const picker = { show() {}, hide() {}, dispose() {}, selectedItems: [], onDidHide: event() };
			picker.onDidChangeValue = listener => (picker.change = listener);
			picker.onDidAccept = listener => (picker.accept = listener);
			return (state.picker = picker);
		},
	},
	workspace: {
		workspaceFolders: undefined,
		registerTextDocumentContentProvider: (scheme, provider) => (providers.set(scheme, provider), none()),
		openTextDocument: async uri => {
			const text = await providers.get(uri.scheme).provideTextDocumentContent(uri);
			return { uri, text, languageId: 'rscode-readable-log', lineCount: text.split('\n').length, lineAt: line => ({ text: text.split('\n')[line] }) };
		},
		onDidChangeTextDocument: event(),
		findFiles: async () => [],
	},
	languages: { registerHoverProvider: none, registerDocumentLinkProvider: none, setTextDocumentLanguage: async () => {} },
	commands: { registerCommand: (id, run) => (commands.set(id, run), none()), executeCommand: async () => {} },
	env: { clipboard: { readText: async () => state.clipboard, writeText: async text => void (state.clipboard = text) } },
};

if (typeof Bun === 'undefined') {
	const load = Module._load;
	Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
} else {
	require('bun:test').mock.module('vscode', () => vscode);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-reader-ext-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('every contributed command is registered, and a file is opened, filtered and copied', async () => {
	require('../extension').activate({ subscriptions: [] });
	const { contributes } = require('../package.json');
	assert.deepEqual([...commands.keys()].sort(), contributes.commands.map(item => item.command).sort());

	const file = path.join(dir, 'service.jsonl');
	fs.writeFileSync(file, '{"level":"info","msg":"one"}\n{"level":"error","msg":"two"}\n');
	await commands.get('rscode.logReader.open')(Uri.file(file));
	assert.equal(state.editor.document.uri.path, '/service.jsonl [Readable]');
	assert.match(state.editor.document.text, /INFO  one\n.*ERROR two/s);

	await commands.get('rscode.logReader.filter')();
	state.picker.value = 'level>=error';
	state.picker.change();
	state.picker.accept();
	await settle();
	assert.equal(state.editor.document.uri.path, '/service.jsonl [level>=error]');
	assert.match(state.editor.document.text, /^# Filter: level>=error\n/);

	await commands.get('rscode.logReader.copyForAgent')();
	assert.match(state.clipboard, /Source: service\.jsonl\.[\s\S]*ERROR two/);
});
