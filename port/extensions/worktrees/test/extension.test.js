'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../extension');
const { repository, commit, write, sh } = require('./repo');
const manifest = require('../package.json');
const fs = require('fs');
const path = require('path');

function fake(root) {
	const commands = new Map();
	const calls = [];
	const event = () => ({ dispose() {} });
	const view = { visible: true, onDidChangeVisibility: event, dispose() {} };
	class Markdown {
		value = '';
		appendText(text) { this.value += text.replace(/[\\`*_{}[\]()#+\-.!<>]/g, '\\$&'); return this; }
		appendMarkdown(text) { this.value += text; return this; }
	}
	const vscode = {
		EventEmitter: class { event = event; fire() {} dispose() {} },
		TreeItem: class { constructor(label, state) { Object.assign(this, { label, collapsibleState: state }); } },
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		ThemeIcon: class { constructor(id, color) { Object.assign(this, { id, color }); } },
		ThemeColor: class { constructor(id) { this.id = id; } },
		MarkdownString: Markdown,
		Uri: { file: fsPath => ({ fsPath }) },
		window: {
			createTreeView: (id, options) => ((view.id = id), (view.data = options.treeDataProvider), view),
			onDidChangeWindowState: event,
			showWarningMessage: async (message, options) => void calls.push([message, options?.detail]),
			showInformationMessage: async message => void calls.push([message]),
			showErrorMessage: async message => void calls.push([message]),
		},
		workspace: { getConfiguration: () => ({ inspect: () => undefined }), workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], onDidChangeWorkspaceFolders: event },
		commands: { registerCommand: (id, run) => (commands.set(id, run), { dispose() {} }), executeCommand: async (...args) => void calls.push(args) },
	};
	return { vscode, view, commands, calls };
}

test('activate registers every command and fills the view with grouped, escaped rows', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const dir = repo.add('work');
	commit(dir, 'a.txt', 'a\n', '[run](command:evil)');
	const { vscode, view, commands, calls } = fake(repo.root);
	const context = { subscriptions: [] };
	const api = activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await api.settled();
	assert.equal(view.id, 'rscode.worktrees.view');
	assert.deepEqual([...commands.keys()].sort(), manifest.contributes.commands.map(command => command.command).sort());
	const groups = view.data.getChildren();
	assert.deepEqual(groups.map(node => view.data.getTreeItem(node).label), ['Has Unsaved Work', 'In Use']);
	const [node] = view.data.getChildren(groups[0]);
	const row = view.data.getTreeItem(node);
	assert.equal(row.label, 'work');
	assert.match(row.description, /1 not pushed/);
	assert.equal(row.contextValue, 'worktree unsaved present comparable');
	assert.ok(!row.tooltip.value.includes('[run](command:'));
	await commands.get('rscode.worktrees.remove')(node);
	assert.match(calls.at(-1)[0], /was not removed/);
});

test('a removal confirmation counts the ignored files it does not show and lists all on request', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const dir = repo.add('work');
	for (let i = 0; i < 15; i++) {
		write(dir, `${i}.local`);
	}
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
	const gitDir = sh(dir, 'rev-parse', '--absolute-git-dir').trim();
	for (const file of [dir, ...['HEAD', 'index', 'logs/HEAD'].map(name => path.join(gitDir, name))]) {
		fs.utimesSync(file, old, old);
	}
	const { vscode, view, commands, calls } = fake(repo.root);
	const answers = ['Show All', undefined];
	const listed = [];
	vscode.window.showWarningMessage = async (message, options, ...actions) => (calls.push([message, options.detail, actions]), answers.shift());
	vscode.window.showQuickPick = async items => void listed.push(...items);
	const context = { subscriptions: [] };
	const api = activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await api.settled();
	const ready = view.data.getChildren().find(node => node.group.id === 'ready');
	await commands.get('rscode.worktrees.remove')(view.data.getChildren(ready)[0]);
	assert.match(calls[0][1], /3 more ignored files not shown/);
	assert.ok(calls[0][2].includes('Show All'));
	assert.equal(listed.length, 15);
	assert.equal(calls.length, 2);
	assert.ok(fs.existsSync(dir));
});
