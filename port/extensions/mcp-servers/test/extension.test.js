'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// activate against a small fake of the API, a synthetic home and the fake stdio server.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ext-'));
const root = path.join(scratch, 'project');
const home = path.join(scratch, 'home');
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(home);
const SECRET = 'sk-test-0123456789abcdefgh';
fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [path.join(__dirname, 'fixtures', 'server.js'), 'ok'], env: { API_KEY: SECRET } } } }));

const commands = new Map();
const modals = [];
const memory = new Map();
let answer;
let view;
const none = { dispose() {} };
class Emitter {
	listeners = [];
	event = listener => (this.listeners.push(listener), none);
	fire(value) {
		this.listeners.forEach(listener => listener(value));
	}
}
const vscode = {
	EventEmitter: Emitter,
	TreeItem: class {
		constructor(label, collapsibleState) {
			Object.assign(this, { label, collapsibleState });
		}
	},
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ThemeIcon: class {
		constructor(id, color) {
			Object.assign(this, { id, color });
		}
	},
	ThemeColor: class {
		constructor(id) {
			this.id = id;
		}
	},
	MarkdownString: class {
		value = '';
		appendText(text) {
			this.value += text;
		}
	},
	commands: { registerCommand: (id, handler) => (commands.set(id, handler), none), executeCommand: async () => {} },
	workspace: {
		isTrusted: true,
		workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
		getConfiguration: () => ({ get: () => undefined }),
		onDidChangeWorkspaceFolders: () => none,
		registerTextDocumentContentProvider: () => none,
	},
	window: {
		createTreeView: (id, options) => (view = { id, ...options, visible: false, onDidChangeVisibility: () => none }),
		showWarningMessage: async (question, options, ...actions) => {
			modals.push(`${question}\n${options?.detail ?? ''}`);
			return answer && actions[0];
		},
		showQuickPick: async items => items[0],
	},
};
// The app runs on Bun and the tests of an extension on Node; each stands in for "vscode" its own way.
if (process.versions.bun) {
	require('bun:test').mock.module('vscode', () => vscode);
} else {
	const load = Module._load;
	Module._load = function (request, ...rest) {
		return request === 'vscode' ? vscode : load.call(this, request, ...rest);
	};
}

test('nothing runs without consent, and a check fills the tree without the secret', async () => {
	const extension = require('../extension');
	const context = { subscriptions: [], workspaceState: { get: key => memory.get(key), update: async (key, value) => void memory.set(key, value) } };
	extension.activate(context, { home, env: { PATH: process.env.PATH } });
	assert.strictEqual(view.id, 'rscode.mcpServers.view');
	await commands.get('rscode.mcpServers.refresh')();
	const provider = view.treeDataProvider;
	// Nothing but the synthetic server may be in the list: a check would otherwise reach a real one.
	assert.deepStrictEqual(provider.getChildren().map(node => node.server?.name), ['fake']);
	const [server] = provider.getChildren();
	assert.match(provider.getTreeItem(server).description, /Claude Code .* not checked/);

	answer = false;
	await commands.get('rscode.mcpServers.check')(server);
	assert.strictEqual(memory.get('results'), undefined);
	assert.match(modals[0], /Runs .*server\.js ok/);

	answer = true;
	await commands.get('rscode.mcpServers.check')(server);
	const [checked] = provider.getChildren();
	assert.match(provider.getTreeItem(checked).description, /2 tools/);
	assert.match(view.description, /^Claude Code ~/);
	const rows = node => [node, ...provider.getChildren(node).flatMap(rows)];
	// A row's command carries its node back to us; a person sees the rest.
	const everything = JSON.stringify([rows(checked).map(node => ({ ...provider.getTreeItem(node), command: undefined })), modals, [...memory], view.message]);
	assert.ok(!everything.includes(SECRET), everything);

	await commands.get('rscode.mcpServers.check')(checked);
	assert.strictEqual(modals.length, 2, 'the same command is not asked about twice');
	context.subscriptions.forEach(item => item.dispose?.());
	await extension.deactivate();
});
