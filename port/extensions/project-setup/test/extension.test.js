'use strict';
// activate against a small fake of the API, on a real folder.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const repo = require('./repo');

const state = { commands: new Map(), context: new Map(), sent: [], clipboard: '', folder: '', visibility: undefined, view: undefined, memory: new Map() };
const disposable = { dispose() {} };
const event = () => disposable;
class EventEmitter { event = event; fire() {} dispose() {} }
class TreeItem { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } }
const api = {
	EventEmitter, TreeItem,
	TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
	ThemeIcon: class { constructor(id) { this.id = id; } },
	ThemeColor: class {},
	MarkdownString: class { value = ''; appendText(text) { this.value += text; } appendCodeblock(code) { this.value += code; } },
	RelativePattern: class {},
	Uri: { joinPath: (base, file) => ({ fsPath: `${base.fsPath}/${file}` }) },
	window: {
		createTreeView: (id, options) => (state.view = { options, visible: false, onDidChangeVisibility: listener => (state.visibility = listener, disposable) }),
		withProgress: (options, task) => task(),
		createTerminal: () => ({ show() {}, sendText: (text, execute) => state.sent.push([text, execute]) }),
		setStatusBarMessage() {},
	},
	workspace: {
		isTrusted: false,
		get workspaceFolders() { return [{ name: 'demo', uri: { scheme: 'file', fsPath: state.folder } }]; },
		createFileSystemWatcher: () => ({ onDidCreate: event, onDidChange: event, onDidDelete: event, dispose() {} }),
		onDidGrantWorkspaceTrust: event,
	},
	commands: {
		registerCommand: (id, run) => (state.commands.set(id, run), disposable),
		executeCommand: async (id, key, value) => { if (id === 'setContext') { state.context.set(key, value); } },
	},
	env: { clipboard: { writeText: async text => { state.clipboard = text; } } },
};

if (process.versions.bun) {
	require('bun:test').mock.module('vscode', () => api);
} else {
	const load = Module._load;
	Module._load = function (request, ...rest) { return request === 'vscode' ? api : load.call(this, request, ...rest); };
}

const settled = () => new Promise(resolve => setTimeout(resolve, 20));
const activate = async files => {
	state.folder = repo.repository(files);
	state.context.clear();
	require('../extension').activate({ subscriptions: [], workspaceState: { get: (key, fallback) => state.memory.get(key) ?? fallback, update: async (key, value) => { state.memory.set(key, value); } } });
};
const rows = () => state.view.options.treeDataProvider.getChildren();
const show = async () => {
	state.visibility({ visible: true });
	for (let i = 0; i < 200 && !state.context.has('rscode.projectSetup.checked'); i++) {
		await settled();
	}
};

test.after(repo.clean);

test('nothing runs until the view shows; a broken folder lists its problems', async () => {
	await activate({ 'package.json': '{"dependencies":{"a":"1"}}', '.env.example': 'PROJECT_SETUP_KEY=\n' });
	assert.strictEqual(state.context.size, 0);
	await show();
	assert.strictEqual(state.context.get('rscode.projectSetup.clean'), false);
	const found = rows();
	const dependencies = found.find(node => node.finding.id === 'deps:js:missing');
	assert.strictEqual(state.view.options.treeDataProvider.getTreeItem(dependencies).contextValue, 'finding.terminal');
	state.commands.get('rscode.projectSetup.runInTerminal')(dependencies);
	assert.deepStrictEqual(state.sent, [['npm install', false]]);
	await state.commands.get('rscode.projectSetup.copyReport')();
	assert.match(state.clipboard, /Dependencies not installed/);
	await state.commands.get('rscode.projectSetup.dismiss')(dependencies);
	assert.ok(!rows().some(node => node.finding.id === 'deps:js:missing'));
	assert.strictEqual(state.context.get('rscode.projectSetup.dismissed'), true);
});

test('a folder with nothing wrong hides the view', async () => {
	state.memory.clear();
	await activate({ 'a.txt': 'a' });
	await show();
	assert.strictEqual(state.context.get('rscode.projectSetup.clean'), true);
	await state.commands.get('rscode.projectSetup.check')();
	assert.strictEqual(state.context.get('rscode.projectSetup.clean'), false);
});
