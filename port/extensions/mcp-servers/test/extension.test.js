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
const settings = new Map();
const executed = [];
const told = [];
let picker;
let pick;
let preview;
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
	Uri: { from: ({ scheme, path: file }) => ({ toString: () => `${scheme}:${file}` }) },
	ConfigurationTarget: { Global: 1 },
	env: {},
	commands: { registerCommand: (id, handler) => (commands.set(id, handler), none), executeCommand: async (id, ...args) => void executed.push([id, ...args.map(String)]) },
	workspace: {
		isTrusted: true,
		workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
		getConfiguration: section => ({ get: key => settings.get(`${section}.${key}`), update: async (key, value, target) => void settings.set(`${section}.${key}`, [value, target]) }),
		onDidChangeWorkspaceFolders: () => none,
		registerTextDocumentContentProvider: (scheme, provider) => ((preview = provider), none),
	},
	window: {
		createTreeView: (id, options) => (view = { id, ...options, visible: false, onDidChangeVisibility: () => none }),
		showErrorMessage: async question => void told.push(question),
		showWarningMessage: async (question, options, ...actions) => {
			modals.push(`${question}\n${options?.detail ?? ''}`);
			return answer && actions[0];
		},
		showInformationMessage: async (question, options, ...actions) => {
			told.push(question);
			return answer && [options, ...actions].find(action => typeof action === 'string');
		},
		showQuickPick: async items => ((picker = items), items.find(item => pick?.(item)) ?? items[0]),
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

test('Connect IsleCode writes one entry after the difference was seen, and offers the setting', async () => {
	const extension = require('../extension');
	const appRoot = path.join(scratch, 'IsleCode.app', 'Contents', 'Resources', 'app');
	fs.mkdirSync(path.join(appRoot, 'bin'), { recursive: true });
	fs.writeFileSync(path.join(appRoot, 'product.json'), JSON.stringify({ applicationName: 'islecode', dataFolderName: '.islecode' }));
	fs.writeFileSync(path.join(appRoot, 'bin', 'code'), '');
	vscode.env.appRoot = appRoot;
	const file = path.join(home, '.claude.json');
	fs.writeFileSync(file, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }));
	const globalStorageUri = { fsPath: path.join(home, '.islecode', 'User', 'globalStorage', 'rscode.mcp-servers') };
	const context = { subscriptions: [], globalStorageUri, workspaceState: { get: key => memory.get(key), update: async (key, value) => void memory.set(key, value) } };
	extension.activate(context, { home, env: { PATH: process.env.PATH } });
	const connect = commands.get('rscode.mcpServers.connect');
	const written = () => JSON.parse(fs.readFileSync(file, 'utf8'));

	answer = false;
	pick = item => item.source.id === 'claude.user';
	await connect();
	assert.deepStrictEqual(picker.map(item => item.source.id), ['claude.local', 'claude.user', 'codex.user', 'cursor.user', 'claude.project', 'codex.project', 'cursor.project']);
	assert.match(picker.at(-1).detail, /Can be committed/);
	assert.strictEqual(written().mcpServers.islecode, undefined, 'nothing is written without the confirmation');
	assert.strictEqual(settings.size, 0);
	const [, , after] = executed.at(-1);
	assert.match(preview.provideTextDocumentContent(after), /"islecode"[^]*bin\/code[^]*"mcp"/);

	answer = true;
	await connect();
	const command = path.join(appRoot, 'bin', 'code');
	assert.deepStrictEqual(written(), { theme: 'dark', mcpServers: { other: { command: 'other' }, islecode: { type: 'stdio', command, args: ['mcp'] } } });
	assert.deepStrictEqual(settings.get('rscode.agents.mcpServer.enabled'), [true, 1]);

	// The setting is on, so nothing asks about it, and Codex gets its own format.
	settings.set('rscode.agents.mcpServer.enabled', true);
	pick = item => item.source.id === 'codex.user';
	await connect();
	const codex = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
	assert.ok(codex.includes('[mcp_servers.islecode]') && codex.includes(JSON.stringify(command)) && codex.includes('"mcp"'), codex);
	assert.match(told.at(-1), /Codex knows IsleCode now/);

	// A build without a launcher says so and asks nothing.
	vscode.env.appRoot = path.join(scratch, 'nowhere');
	picker = undefined;
	await connect();
	assert.strictEqual(picker, undefined);
	context.subscriptions.forEach(item => item.dispose?.());
	await extension.deactivate();
});
