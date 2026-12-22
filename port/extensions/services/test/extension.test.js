'use strict';
// activate against a small fake of the API, with the real system readers of this machine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

class EventEmitter {
	listeners = [];
	event = listener => (this.listeners.push(listener), { dispose() {} });
	fire(value) { this.listeners.forEach(listener => listener(value)); }
}

function fakeVscode(state) {
	const none = { dispose() {} };
	return {
		EventEmitter,
		TreeItem: class { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } },
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		ThemeIcon: class { constructor(id, color) { Object.assign(this, { id, color }); } },
		ThemeColor: class { constructor(id) { this.id = id; } },
		MarkdownString: class { value = ''; appendText(text) { this.value += text; } appendCodeblock(text) { this.value += text; } },
		Uri: { from: parts => parts, parse: text => text },
		env: { openExternal: async () => true, clipboard: { writeText: async text => (state.copied = text) } },
		commands: {
			registerCommand: (id, handler) => (state.commands.set(id, handler), none),
			executeCommand: async (id, key, value) => void (id === 'setContext' && state.context.set(key, value)),
		},
		workspace: {
			workspaceFolders: [],
			isTrusted: false,
			registerTextDocumentContentProvider: () => none,
			onDidCloseTextDocument: () => none,
		},
		window: {
			state: { focused: true },
			terminals: [],
			onDidChangeWindowState: () => none,
			createTreeView: (id, options) => (state.view = { id, visible: false, provider: options.treeDataProvider, onDidChangeVisibility: listener => ((state.visibility = listener), none), dispose() {} }),
			showInformationMessage: async text => void state.messages.push(text),
			showErrorMessage: async text => void state.messages.push(text),
			showWarningMessage: async () => undefined,
			showQuickPick: async () => undefined,
			showInputBox: async () => undefined,
		},
	};
}

test('activation registers every command of the manifest and reads nothing while hidden', async () => {
	const state = { commands: new Map(), context: new Map(), messages: [] };
	const vscode = fakeVscode(state);
	// Evaluated with its own `require`, so that Node and Bun both hand it the fake.
	const file = join(__dirname, '..', 'extension.js');
	const local = createRequire(file);
	const extension = { exports: {} };
	new Function('require', 'exports', 'module', readFileSync(file, 'utf8'))(request => (request === 'vscode' ? vscode : local(request)), extension.exports, extension);
		const manifest = require('../package.json');
		const context = { subscriptions: [] };
	extension.exports.activate(context);
		assert.deepEqual([...state.commands.keys()].sort(), manifest.contributes.commands.map(item => item.command).sort());
		if (process.platform === 'win32') {
			assert.equal(state.context.get('rscode.services.state'), 'unsupported');
			return;
		}
		assert.equal(state.view.id, 'rscode.services.view');
		assert.deepEqual(state.view.provider.getChildren(), []);
		assert.equal(state.context.get('rscode.services.state'), 'loading');
		const row = { key: 'k', pid: 7, ports: [3000], name: 'Vite', kind: 'web', group: 'project', by: 'orphaned', copies: 2, canStop: true, rss: 2048 ** 2, cpu: 3.4, started: 'Tue Dec 22 09:00:00 2026', command: 'vite', host: '*' };
		state.view.provider.update([row, { ...row, key: 's', group: 'system', ports: [7000], name: 'x', by: '', copies: 1, canStop: false }]);
		const [project, system] = state.view.provider.getChildren();
		assert.deepEqual([project.label, system.label], ['This Project', 'System and Apps']);
		assert.equal(state.view.provider.getTreeItem(system).collapsibleState, 1);
		const item = state.view.provider.getTreeItem(state.view.provider.getChildren(project)[0]);
		assert.equal(item.label, ':3000  Vite');
		assert.match(item.description, /^orphaned · 2 copies · .* · 4 MB · 3% CPU$/);
		assert.equal(item.contextValue, 'service.web.stop');
		await state.commands.get('rscode.services.copyUrl')(row);
		assert.equal(state.copied, 'http://localhost:3000');
		context.subscriptions.forEach(item => item.dispose?.());
});
