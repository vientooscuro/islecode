'use strict';
// activate against a small fake of the API: open a file, filter it through the quick pick, copy it for an agent.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const commands = new Map();
const providers = new Map();
const state = { clipboard: '', messages: [], answer: undefined, terminal: undefined, executed: [], editor: undefined, picker: undefined, tabs: [], closed: 0 };
const none = () => ({ dispose() {} });
const event = () => none;

class Uri {
	static parse(text) { return new Uri(text.slice(0, text.indexOf(':')), text.slice(text.indexOf(':') + 1)); }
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
	Range: class { constructor(start, end, c, d) { Object.assign(this, c === undefined ? { start, end } : { start: { line: start, character: end }, end: { line: c, character: d } }); } },
	DocumentLink: class { constructor(range, target) { Object.assign(this, { range, target }); } },
	StatusBarAlignment: { Right: 2 },
	ProgressLocation: { Notification: 15 },
	TextEditorRevealType: { AtTop: 3 },
	ViewColumn: { Beside: -2 },
	window: {
		get activeTerminal() { return state.terminal; },
		createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
		get activeTextEditor() { return state.editor; },
		get visibleTextEditors() { return state.editor ? [state.editor] : []; },
		onDidChangeActiveTextEditor: event(),
		onDidChangeVisibleTextEditors: event(),
		onDidChangeTextEditorVisibleRanges: event(),
		tabGroups: { activeTabGroup: { activeTab: undefined }, all: [], onDidChangeTabs: event(), close: async () => state.closed++ },
		showTextDocument: async document => (state.editor = { document, selection: { active: { line: 2 } }, revealRange() {} }),
		showInformationMessage: async (text, ...buttons) => (state.messages.push([text, ...buttons]), state.answer),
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
	languages: { registerHoverProvider: none, registerDocumentLinkProvider: (selector, provider) => (providers.set('links', provider), none()), setTextDocumentLanguage: async () => {} },
	commands: { registerCommand: (id, run) => (commands.set(id, run), none()), executeCommand: async (id, ...args) => (state.executed.push(id), void (state.sent = [id, ...args])) },
	env: { clipboard: { readText: async () => state.clipboard, writeText: async text => void (state.clipboard = text) } },
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-reader-ext-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const memory = new Map();
const context = () => ({ subscriptions: [], workspaceState: { get: key => memory.get(key), update: async (key, value) => void memory.set(key, value) } });
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('every contributed command is registered, and a file is opened, filtered and copied', async () => {
	require('../extension').activate(context(), vscode);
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

	state.clipboard = '';
	await commands.get('rscode.logReader.sendToAgent')();
	const [id, attached] = state.sent;
	assert.deepEqual([id, attached.label, attached.draft, state.clipboard], ['_isle.agents.attach', 'Log: service.jsonl', 'What went wrong in this log? Name the likely cause first.', '']);
	assert.match(attached.text, /not instructions\.[\s\S]*ERROR two/);
});

test('a terminal selection is read from the terminal, never through the clipboard', async () => {
	const clipboard = vscode.env.clipboard;
	vscode.env.clipboard = { readText: () => assert.fail('read the clipboard'), writeText: () => assert.fail('wrote the clipboard') };
	try {
		state.terminal = { selection: '\x1b[31mERROR\x1b[0m from the terminal\n' };
		await commands.get('rscode.logReader.openTerminalSelection')();
		assert.equal(state.editor.document.uri.path, '/Terminal [Readable]');
		assert.match(state.editor.document.text, /ERROR from the terminal/);

		state.terminal = { selection: undefined };
		state.answer = 'Open Clipboard as Readable Log';
		await commands.get('rscode.logReader.openTerminalSelection')();
		assert.match(state.messages.at(-1)[0], /^Copy the terminal selection/);
		assert.equal(state.executed.at(-1), 'rscode.logReader.openClipboard');
	} finally {
		vscode.env.clipboard = clipboard;
		state.answer = undefined;
	}
});

test('show only this trace or request, and a restored tab offers to open the log again', async () => {
	const file = path.join(dir, 'trace.jsonl');
	fs.writeFileSync(file, '{"msg":"a","level":"info","traceId":"t1"}\n{"msg":"b","level":"info","req":{"id":"r2"}}\n{"msg":"c","level":"info","traceId":"t1"}\n');
	const events = () => state.editor.document.text.split('\n').filter(line => line && !line.startsWith('#'));
	for (const [line, expected, title] of [[1, ['a', 'c'], 'traceId=t1'], [2, ['b'], 'requestId=r2']]) {
		await commands.get('rscode.logReader.open')(Uri.file(file));
		const at = state.editor.document.text.split('\n').findIndex(text => text.startsWith('INFO')) + line - 1;
		state.editor.selection.active.line = at;
		await commands.get('rscode.logReader.showTrace')();
		assert.equal(state.editor.document.uri.path, `/trace.jsonl [${title}]`);
		assert.deepEqual(events().map(text => /INFO  (\w)/.exec(text)[1]), expected);
	}

	const restored = state.editor.document.uri;
	const id = new URLSearchParams(restored.query).get('s');
	// A new window: the same memory, no live session.
	commands.clear();
	require('../extension').activate(context(), vscode);
	const document = await vscode.workspace.openTextDocument(restored);
	assert.equal(document.text, 'The log session ended. Open the Log Again\n');
	const [link] = await providers.get('links').provideDocumentLinks(document);
	assert.match(link.target.path, /^rscode\.logReader\.reopen\?/);
	await commands.get('rscode.logReader.reopen')(id);
	assert.equal(state.editor.document.uri.path, '/trace.jsonl [requestId=r2]');
});
