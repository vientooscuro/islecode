'use strict';
const { openArgs } = require('./lib/xcode-version');
// The Xcode Project view in the Explorer: projects, groups, targets and packages as Xcode shows them.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { createTree } = require('./lib/tree-data');
const { createCache } = require('./lib/project-cache');
const { absolutePath, projectPath } = require('./lib/safe');
const { packageRoot } = require('./lib/package-sources');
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
		const command = /\.xcassets$/i.test(described.path) ? 'rscode.xcodeCatalogs.openCatalog'
			: /\.xcdatamodeld?$/.test(described.path) ? 'rscode.xcodeCoreData.openModel' : 'vscode.open';
		item.command = { command, title: 'Open', arguments: [vscode.Uri.file(described.path)] };
	}
	return item;
}

function activeFile() {
	const { activeTextEditor, tabGroups } = vscode.window;
	// activeTabGroup is not available until the first tab model arrives. Custom editors
	// (asset catalogs, storyboards, string catalogs) have a tab but no text editor.
	const input = tabGroups.all.length ? tabGroups.activeTabGroup.activeTab?.input : undefined;
	const uri = input?.viewType ? input.uri : activeTextEditor?.document.uri ?? input?.uri;
	return uri?.scheme === 'file' ? absolutePath(uri.fsPath) : undefined;
}

function followEditor(env, view, data) {
	let current;
	let pending = Promise.resolve();
	/** False when the project does not have the active file; the workbench then looks for it in the folder tree. */
	async function reveal(force) {
		const file = force || view.visible ? activeFile() : undefined;
		if (!file) {
			current = undefined;
			return;
		}
		if (!force && current?.file === file) {
			return;
		}
		if (!force && vscode.workspace.getConfiguration('explorer').get('autoReveal') === false) {
			current = undefined;
			return;
		}
		const request = { file };
		current = request;
		const stale = () => current !== request || (!force && !view.visible);
		const failed = error => {
			if (!stale()) {
				current = undefined;
				env.output.appendLine(`Could not reveal the active file: ${error.message}`);
			}
		};
		try {
			const element = await data.find(file, stale);
			if (!element) {
				return false;
			}
			// The host can still be opening the previous file's parents. Let that finish
			// before selecting the latest file. A reveal of a hidden view would reopen it.
			pending = pending.then(() => {
				if (!stale()) {
					return view.reveal(element, { select: true, focus: force, expand: false });
				}
			}).catch(failed);
			return pending;
		} catch (error) {
			failed(error);
		}
	}
	const sync = () => reveal(false);
	const reset = () => { current = undefined; };
	sync();
	return {
		sync,
		reset,
		force: () => reveal(true),
	};
}

async function readPackage(env, element) {
	if (!vscode.workspace.isTrusted) return;
	const { pkg, project, container } = element;
	let dir = element.path;
	if (element.type === 'package' && pkg.kind === 'local') {
		dir = projectPath(pkg.location, project.dir);
		if (!dir || !(await fs.lstat(path.join(dir, 'Package.swift')).catch(() => undefined))?.isFile()) return;
	} else if (element.type === 'package') {
		const configured = ui.derivedDataPath(env);
		dir = await packageRoot(pkg, container, configured);
		if (!dir && project && container !== project.path) dir = await packageRoot(pkg, project.path);
	}
	if (!dir) return;
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
	return entries?.filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isFile()))
		.map(entry => ({ name: entry.name, dir: entry.isDirectory(), path: path.join(dir, entry.name) }));
}

function register(env) {
	const cache = projects(env);
	const changes = new vscode.EventEmitter();
	const data = createTree({
		containers: () => env.containers,
		loadProject: file => cache.get(file),
		readPackage: element => readPackage(env, element),
		readDir: async dir => (await fs.readdir(dir, { withFileTypes: true })).map(entry => ({ name: entry.name, dir: entry.isDirectory() })),
		readText: file => fs.readFile(file, 'utf8').catch(() => ''),
	});
	const provider = { onDidChangeTreeData: changes.event, getChildren: data.children, getParent: data.parent, getTreeItem: element => toItem(data.describe(element)) };
	const view = vscode.window.createTreeView('rscode.xcode.project', { treeDataProvider: provider, showCollapseAll: true });
	const follow = followEditor(env, view, data);

	// A save of project.pbxproj or contents.xcworkspacedata, and the files the workbench creates, renames or deletes.
	let timer;
	const changed = file => {
		if (file?.endsWith('/project.pbxproj')) {
			cache.invalidate(file.replace(/\/project\.pbxproj$/, ''));
		} else if (file) {
			data.invalidate();
		}
		clearTimeout(timer);
		timer = setTimeout(() => {
			changes.fire(undefined);
			follow.reset();
			follow.sync();
		}, 250);
	};
	const watchers = ['**/*.xcodeproj/project.pbxproj', '**/*.xcworkspace/contents.xcworkspacedata'].map(glob => {
		const watcher = vscode.workspace.createFileSystemWatcher(glob, true, false, true);
		watcher.onDidChange(uri => changed(uri.fsPath));
		return watcher;
	});

	const resolved = vscode.workspace.createFileSystemWatcher('**/*.xcworkspace/xcshareddata/swiftpm/Package.resolved');
	const refreshPins = uri => changed(uri.fsPath);
	resolved.onDidCreate(refreshPins);
	resolved.onDidChange(refreshPins);
	resolved.onDidDelete(refreshPins);
	watchers.push(resolved);

	env.refreshTree = () => {
		cache.invalidate();
		data.invalidate();
		changed();
	};

	// Whatever the caller passes, only an absolute normalized path reaches a process or a Uri.
	const target = element => absolutePath(element?.fsPath ? element.fsPath : element ? data.describe(element).path : vscode.window.activeTextEditor?.document.uri.fsPath);
	const command = (id, handler) => vscode.commands.registerCommand(`rscode.xcode.${id}`, handler);
	return [
		view,
		changes,
		...watchers,
		view.onDidChangeVisibility(follow.sync),
		vscode.window.onDidChangeActiveTextEditor(follow.sync),
		vscode.window.tabGroups.onDidChangeTabs(follow.sync),
		vscode.window.tabGroups.onDidChangeTabGroups(follow.sync),
		vscode.workspace.onDidCreateFiles(() => changed()),
		vscode.workspace.onDidDeleteFiles(() => changed()),
		vscode.workspace.onDidRenameFiles(() => changed()),
		{ dispose() { clearTimeout(timer); follow.reset(); } },
		command('revealActiveFile', follow.force),
		command('refreshProjectTree', env.refreshTree),
		command('revealInFinder', element => {
			const file = target(element);
			return file ? vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file)) : undefined;
		}),
		command('openFileInXcode', async element => {
			const file = target(element);
			if (!file || !(await ui.requireTrust())) {
				return;
			}
			const result = await ui.runner(env).capture('open', openArgs('Xcode', file), {});
			if (result.code !== 0) {
				vscode.window.showErrorMessage(`open failed: ${result.stderr.trim()}`);
			}
		}),
	];
}

module.exports = { register, projects, activeFile };
