'use strict';
// The Xcode Project view in the Explorer: projects, groups, targets and packages as Xcode shows them.
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { createTree } = require('./lib/tree-data');
const { createCache } = require('./lib/project-cache');
const { absolutePath } = require('./lib/safe');
const ui = require('./ui');

const STATES = { none: 0, collapsed: 1, expanded: 2 };

/** One parsed-project cache for the whole extension: the view and the file commands read the same model. */
function projects(env) {
	env.projects ??= createCache(file => fs.readFile(file, 'utf8'));
	return env.projects;
}

function toItem(described) {
	const item = new vscode.TreeItem(described.label, STATES[described.collapsible]);
	item.id = described.id;
	item.description = described.description;
	item.tooltip = described.tooltip;
	item.contextValue = described.context;
	if (described.folder) {
		item.iconPath = vscode.ThemeIcon.Folder;
	}
	if (described.icon) {
		item.iconPath = new vscode.ThemeIcon(described.icon);
	}
	if (described.path && !described.icon) {
		item.resourceUri = vscode.Uri.file(described.path);
	}
	if (described.openable) {
		item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(described.path)] };
	}
	return item;
}

function register(env) {
	const cache = projects(env);
	const changes = new vscode.EventEmitter();
	const data = createTree({
		containers: () => env.containers,
		loadProject: file => cache.get(file),
		readDir: async dir => (await fs.readdir(dir, { withFileTypes: true })).map(entry => ({ name: entry.name, dir: entry.isDirectory() })),
		readText: file => fs.readFile(file, 'utf8').catch(() => ''),
	});
	const provider = { onDidChangeTreeData: changes.event, getChildren: element => data.children(element), getTreeItem: element => toItem(data.describe(element)) };
	const view = vscode.window.createTreeView('rscode.xcode.project', { treeDataProvider: provider, showCollapseAll: true });

	// A save of project.pbxproj or contents.xcworkspacedata, and the files the workbench creates, renames or deletes.
	let timer;
	const changed = file => {
		if (file) {
			cache.invalidate(file.replace(/\/project\.pbxproj$/, ''));
		}
		clearTimeout(timer);
		timer = setTimeout(() => changes.fire(undefined), 250);
	};
	const watchers = ['**/*.xcodeproj/project.pbxproj', '**/*.xcworkspace/contents.xcworkspacedata'].map(glob => {
		const watcher = vscode.workspace.createFileSystemWatcher(glob);
		watcher.onDidChange(uri => changed(uri.fsPath));
		watcher.onDidCreate(uri => changed(uri.fsPath));
		watcher.onDidDelete(uri => changed(uri.fsPath));
		return watcher;
	});

	// Whatever the caller passes, only an absolute normalized path reaches a process or a Uri.
	const target = element => absolutePath(element?.fsPath ? element.fsPath : element ? data.describe(element).path : vscode.window.activeTextEditor?.document.uri.fsPath);
	const command = (id, handler) => vscode.commands.registerCommand(`rscode.xcode.${id}`, handler);
	return [
		view,
		changes,
		...watchers,
		vscode.workspace.onDidCreateFiles(() => changed()),
		vscode.workspace.onDidDeleteFiles(() => changed()),
		vscode.workspace.onDidRenameFiles(() => changed()),
		{ dispose: () => clearTimeout(timer) },
		command('refreshProjectTree', () => {
			cache.invalidate();
			changed();
		}),
		command('revealInFinder', element => {
			const file = target(element);
			return file ? vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file)) : undefined;
		}),
		command('openFileInXcode', async element => {
			const file = target(element);
			if (!file || !(await ui.requireTrust())) {
				return;
			}
			const result = await ui.runner(env).capture('open', ['-a', 'Xcode', file], {});
			if (result.code !== 0) {
				vscode.window.showErrorMessage(`open failed: ${result.stderr.trim()}`);
			}
		}),
	];
}

module.exports = { register, projects };
