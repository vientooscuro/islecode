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
	const view = { visible: true, onDidChangeVisibility: event, dispose() {}, shown: [] };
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
		Uri: {
			file: fsPath => ({ fsPath }),
			from: parts => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
		},
		window: {
			showTextDocument: async document => void view.shown.push(document),
			createTreeView: (id, options) => ((view.id = id), (view.data = options.treeDataProvider), view),
			onDidChangeWindowState: event,
			showWarningMessage: async (message, options) => void calls.push([message, options?.detail]),
			showInformationMessage: async message => void calls.push([message]),
			showErrorMessage: async message => void calls.push([message]),
		},
		workspace: { registerTextDocumentContentProvider: (scheme, provider) => ((view.provider = provider), { dispose() {} }), openTextDocument: async value => value, getConfiguration: () => ({ inspect: () => undefined }), workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], onDidChangeWorkspaceFolders: event },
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
	const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(repo.top, 'storage') } };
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
	const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(repo.top, 'storage') } };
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

test('a worktree whose build output holds a repository moves to Has Unsaved Work once sized', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const dir = repo.add('work');
	sh(repo.top, 'clone', '-q', repo.root, path.join(dir, 'target/copy'));
	const { vscode, view, calls } = fake(repo.root);
	const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(repo.top, 'storage') } };
	const api = activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await api.settled();
	const row = () => view.data.getChildren()
		.flatMap(group => view.data.getChildren(group).map(node => view.data.getTreeItem(node)))
		.find(item => item.label === 'work');
	while (!row().description.includes('holds its own Git repository')) {
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.match(row().contextValue, /^worktree unsaved/);
	assert.equal(calls.length, 0);
});

test('conflicting branches get a section, a warning on both rows, merged text and a merge order', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, 'shared.txt', 'base\n');
	commit(repo.add('one'), 'shared.txt', 'one\n');
	commit(repo.add('two'), 'shared.txt', 'two\n');
	const { vscode, view, commands } = fake(repo.root);
	const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(repo.top, 'storage') } };
	const api = activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await api.settled();
	await api.compared();
	const [section, ...groups] = view.data.getChildren();
	assert.equal(view.data.getTreeItem(section).label, 'Conflicts Ahead');
	const [conflict] = view.data.getChildren(section);
	assert.match(view.data.getTreeItem(conflict).label, /^(one ↔ two|two ↔ one)$/);
	const rows = groups.flatMap(group => view.data.getChildren(group)).map(node => view.data.getTreeItem(node));
	assert.match(rows.find(row => row.label === 'one').description, /^conflicts with two in 1 file/);
	assert.match(rows.find(row => row.label === 'two').contextValue, /\bconflicted\b/);
	await commands.get('rscode.worktrees.showConflicts')(conflict);
	const text = await view.provider.provideTextDocumentContent(view.shown[0]);
	assert.match(text, /^<{7} (one|two)$[^]*^>{7} (one|two)$/m);
	await commands.get('rscode.worktrees.suggestMergeOrder')();
	assert.match(view.shown.at(-1).content, /1\. one: merges cleanly; conflicts with 1 branch still to come\.\n2\. two: conflicts in 1 file/);
});
