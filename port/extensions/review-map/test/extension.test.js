'use strict';
// activate against a small fake of the API, over a real scratch repository.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');

const commands = new Map();
const contexts = new Map();
const views = [];
let clipboard = '';
let diffs = [];
let activeTab;
const disposable = { dispose: () => {} };
const event = () => () => disposable;

class TabInputTextDiff {
	constructor(original, modified) {
		Object.assign(this, { original, modified });
	}
}
const uri = fields => ({ ...fields, fsPath: fields.path });
let workspace;
const vscode = {
	TabInputTextDiff,
	TreeItem: class {
		constructor(label, collapsibleState) {
			Object.assign(this, { label, collapsibleState });
		}
	},
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ThemeIcon: class {
		constructor(id) {
			this.id = id;
		}
	},
	ThemeColor: class {},
	MarkdownString: class {
		value = '';
		appendText(text) {
			this.value += text;
		}
	},
	EventEmitter: class {
		event = event();
		fire() {}
	},
	Position: class {
		constructor(line) {
			this.line = line;
		}
	},
	Range: class {
		constructor(start) {
			this.start = start;
		}
	},
	RelativePattern: class {},
	Uri: { from: uri, file: file => uri({ scheme: 'file', path: file }) },
	extensions: { all: [{ packageJSON: { contributes: { views: { 'islecode-agent-workspace': [{}] } } } }] },
	env: { clipboard: { writeText: async text => void (clipboard = text) } },
	commands: {
		registerCommand: (id, run) => (commands.set(id, run), disposable),
		executeCommand: async (id, ...args) => {
			if (id === 'setContext') {
				contexts.set(args[0], args[1]);
			} else if (id === 'vscode.diff') {
				diffs.push(args);
				activeTab = { input: new TabInputTextDiff(args[0], args[1]) };
			}
		},
	},
	window: {
		createTreeView: (id, options) => {
			const view = { id, provider: options.treeDataProvider, visible: true, onDidChangeVisibility: event(), dispose: () => {} };
			views.push(view);
			return view;
		},
		tabGroups: { get activeTabGroup() { return { activeTab }; }, onDidChangeTabs: event(), onDidChangeTabGroups: event() },
		withProgress: (_, run) => run(),
		setStatusBarMessage: () => {},
		showInformationMessage: async () => {},
	},
	workspace: {
		get workspaceFolders() { return [{ uri: uri({ scheme: 'file', path: workspace }) }]; },
		getConfiguration: () => ({ get: (_, fallback) => fallback }),
		createFileSystemWatcher: () => ({ onDidCreate: event(), onDidChange: event(), onDidDelete: event(), dispose: () => {} }),
		registerTextDocumentContentProvider: () => disposable,
	},
};
// CI runs the suite on Bun too, which has its own module mock.
const load = Module._load;
if (process.versions.bun) {
	require('bun:test').mock.module('vscode', () => vscode);
} else {
	Module._load = function (request, ...rest) {
		return request === 'vscode' ? vscode : load.call(this, request, ...rest);
	};
}

test('the view lists the change, a click opens the diff at the signal and review progresses', async t => {
	workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-map-ext-')));
	const subscriptions = [];
	t.after(() => {
		subscriptions.forEach(entry => entry.dispose());
		fs.rmSync(workspace, { recursive: true, force: true });
		Module._load = load;
	});
	execFileSync('git', ['init', '-q'], { cwd: workspace });
	fs.writeFileSync(path.join(workspace, 'auth.js'), 'a();\n');
	fs.writeFileSync(path.join(workspace, 'notes.md'), 'n\n');
	const state = new Map();
	require('../extension').activate({
		subscriptions,
		storageUri: { fsPath: path.join(workspace, '.git', 'storage') },
		workspaceState: { get: (key, fallback) => state.get(key) ?? fallback, update: async (key, value) => void state.set(key, value) },
	});
	await commands.get('rscode.reviewMap.refresh')();
	const [view] = views;
	const { provider } = view;
	const groups = provider.getChildren();
	assert.deepStrictEqual(groups.map(node => provider.getTreeItem(node).label), ['Read Closely', 'Documentation']);
	const [file] = provider.getChildren(groups[0]);
	const item = provider.getTreeItem(file);
	assert.match(item.description, /^Auth · |^Auth, |^Auth$/);
	assert.strictEqual(contexts.get('rscode.reviewMap.state'), 'ready');
	await commands.get(item.command.command)(...item.command.arguments);
	assert.strictEqual(diffs.length, 1);
	assert.strictEqual(contexts.get('rscode.reviewMap.diffActive'), true);
	// From the editor title: no node, the file of the active diff.
	await commands.get('rscode.reviewMap.markReviewed')();
	assert.match(view.description, /^1 of 2 reviewed · about 1 min left$/);
	// Alone in the container the title has no room for it.
	assert.strictEqual(view.message, view.description);
	await commands.get('rscode.reviewMap.nextUnreviewed')();
	assert.match(diffs[1][2], /notes\.md/);
	await commands.get('rscode.reviewMap.copySummary')();
	assert.match(clipboard, /## Review Summary/);
});
