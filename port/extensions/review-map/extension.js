'use strict';
// Review Map: the current change ordered by where a person's attention matters, with what was reviewed remembered.
const vscode = require('vscode');
const path = require('node:path');
const { collect, NoRepository } = require('./lib/collect');
const { Reviews, progress, progressText, nextUnreviewed } = require('./lib/review');
const { summary } = require('./lib/summary');
const { MapProvider } = require('./lib/view');
const { SCHEME, contentProvider, openChange, openSinceReview } = require('./lib/diff');
const { watch } = require('./lib/watch');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.reviewMap.view';
const CMD = name => `rscode.reviewMap.${name}`;
const MODE = 'reviewMap.mode';

exports.activate = context => {
	const say = guarded(vscode.window);
	const folder = vscode.workspace.workspaceFolders?.[0];
	const snapshots = path.join((context.storageUri ?? context.globalStorageUri).fsPath, 'reviewed');
	const reviews = new Reviews(context.workspaceState, snapshots);
	let mode = context.workspaceState.get(MODE, 'uncommitted');
	let change;
	let watcher;
	let running;
	let again = false;
	let controller = new AbortController();
	// The diff documents that were opened, to know which file the active editor shows.
	const opened = new Map();
	let diffPath;

	const model = {
		get change() {
			return change;
		},
		state: file => reviews.state(change, file),
	};
	const provider = new MapProvider(model);
	const view = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
	// Alone in its container the view has no header to hold the description.
	const alone = vscode.extensions.all.reduce((sum, extension) => sum + (extension.packageJSON.contributes?.views?.['islecode-agent-workspace']?.length ?? 0), 0) <= 1;
	const setContext = (key, value) => void vscode.commands.executeCommand('setContext', `rscode.reviewMap.${key}`, value);

	function update() {
		view.description = change ? progressText(progress(reviews, change)) : '';
		const notes = alone && view.description ? [view.description] : [];
		if (change?.noBranch) {
			notes.push('No default branch was found: compared with HEAD.');
		} else if (change && mode === 'branch') {
			notes.push(`Branch changes since ${change.label}.`);
		}
		if (change?.omitted) {
			notes.push(`${change.omitted} more files are not listed.`);
		}
		if (change?.cut) {
			notes.push('The diff is too large to read in full.');
		}
		view.message = notes.join('\n') || undefined;
		provider.refresh();
	}

	async function load() {
		const { signal } = controller;
		if (!folder || folder.uri.scheme !== 'file') {
			setContext('state', 'none');
			return;
		}
		try {
			const baseBranch = vscode.workspace.getConfiguration('rscode.reviewMap').get('baseBranch', '');
			const next = await collect(folder.uri.fsPath, { mode, baseBranch, signal });
			if (signal.aborted) {
				return;
			}
			change = next;
			setContext('state', change.files.length ? 'ready' : 'empty');
			update();
			if (view.visible && !watcher) {
				watcher = watch(change.root, change.gitDir, () => void refresh());
			}
		} catch (error) {
			if (signal.aborted) {
				return;
			}
			change = undefined;
			update();
			if (error instanceof NoRepository) {
				setContext('state', error.message);
			} else {
				setContext('state', 'failed');
				view.message = `Git failed: ${(error.stderr || error.message).trim().split('\n')[0].slice(0, 200)}`;
			}
		}
	}

	/** One read at a time; a change seen while reading asks for one more. */
	function refresh() {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				controller = new AbortController();
				await vscode.window.withProgress({ location: { viewId: VIEW } }, load);
			} while (again);
		})().finally(() => {
			running = undefined;
		});
		return running;
	}

	const fresh = async () => {
		if (!change || !view.visible) {
			await refresh();
		}
		return change;
	};

	function visibility() {
		if (view.visible) {
			void refresh();
		} else {
			watcher?.dispose();
			watcher = undefined;
		}
	}

	const find = file => change?.files.find(entry => entry.path === file);

	async function open(file, line) {
		const entry = find(file);
		if (entry) {
			opened.set(entry.path, entry);
			await openChange(change, entry, line);
			trackDiff();
		}
	}

	function trackDiff() {
		const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
		const ours = input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME;
		diffPath = undefined;
		if (ours && change) {
			const right = input.modified;
			diffPath = right.scheme === SCHEME ? right.path.slice(1) : path.relative(change.root, right.fsPath).split(path.sep).join('/');
		}
		setContext('diffActive', ours);
	}

	/** The files a command is about: the clicked file or group, else the file of the active diff. */
	function targets(node) {
		if (node?.type === 'group') {
			return node.files;
		}
		const file = find(node?.file?.path ?? diffPath);
		return file ? [file] : [];
	}

	async function mark(node, reviewed) {
		const files = targets(node);
		if (files.length) {
			await (reviewed ? reviews.mark(change, files) : reviews.unmark(change, files));
			update();
		}
	}

	async function setMode(next) {
		mode = next;
		await context.workspaceState.update(MODE, mode);
		setContext('mode', mode);
		controller.abort();
		change = undefined;
		update();
		await refresh();
	}

	const command = (name, run) => vscode.commands.registerCommand(CMD(name), run);
	context.subscriptions.push(
		view,
		view.onDidChangeVisibility(visibility),
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, contentProvider(() => change?.root ?? folder?.uri.fsPath, snapshots)),
		vscode.window.tabGroups.onDidChangeTabs(trackDiff),
		vscode.window.tabGroups.onDidChangeTabGroups(trackDiff),
		command('refresh', refresh),
		command('compareWithBranch', () => setMode('branch')),
		command('showUncommitted', () => setMode('uncommitted')),
		command('openChange', open),
		command('markReviewed', node => mark(node, true)),
		command('markUnreviewed', node => mark(node, false)),
		command('showSinceReview', async node => {
			const [file] = targets(node);
			const snapshot = file && reviews.snapshotOf(change, file);
			if (snapshot) {
				await openSinceReview(change, file, snapshot);
				trackDiff();
			} else {
				void vscode.window.showInformationMessage('No copy of the reviewed content was kept for this file.');
			}
		}),
		command('nextUnreviewed', async () => {
			if (!(await fresh())) {
				return;
			}
			const next = nextUnreviewed(reviews, change, diffPath);
			if (!next) {
				void say.showInformationMessage(change.files.length ? 'Every change is reviewed.' : 'There are no changes to review.');
			} else if (reviews.state(change, next) === 'changed' && reviews.snapshotOf(change, next)) {
				await openSinceReview(change, next, reviews.snapshotOf(change, next));
				trackDiff();
			} else {
				await open(next.path);
			}
		}),
		command('copySummary', async () => {
			if (await fresh()) {
				await vscode.env.clipboard.writeText(summary(change));
				void vscode.window.setStatusBarMessage('Review summary copied', 3000);
			}
		}),
		{
			dispose: () => {
				controller.abort();
				watcher?.dispose();
			},
		},
	);
	setContext('mode', mode);
	visibility();
	// Read-only, for Pull Request Brief.
	return {
		brief: (root, options) => require('./lib/brief').brief(root, { baseBranch: vscode.workspace.getConfiguration('rscode.reviewMap').get('baseBranch', ''), ...options }),
	};
};
