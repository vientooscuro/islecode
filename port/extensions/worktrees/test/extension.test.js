'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../extension');
const { repository, commit } = require('./repo');
const manifest = require('../package.json');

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
		workspace: { workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], onDidChangeWorkspaceFolders: event },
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
