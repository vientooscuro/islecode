'use strict';
// Worktrees: every worktree of the open repositories in the Agent Workspace, grouped by what is safe to do with it.
const fs = require('fs');
const path = require('path');
const { git, configure } = require('../agent-workspace/lib/git');
const { scan } = require('./lib/worktrees');
const { measure, sizeOf } = require('./lib/size');
const cleanup = require('./lib/cleanup');
const { createConflicts } = require('./lib/conflicts');
const { byPath, conflictsText, orderText, shown } = require('./lib/conflict-text');
const { GROUPS, formatSize, formatAge, mergedText, description, name } = require('./lib/model');
const { guarded, plain } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.worktrees.view';
const CMD = command => `rscode.worktrees.${command}`;
const LISTED = 12;
const SCHEME = 'rscode-conflict';
const OPENED = 10;

const list = lines => [...lines.slice(0, LISTED), ...(lines.length > LISTED ? [`and ${lines.length - LISTED} more`] : [])].join('\n');
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

let close;

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	// Only the user's own value: a workspace must not choose the program.
	configure(vscode.workspace.getConfiguration('git').inspect('path')?.globalValue);
	const changed = new vscode.EventEmitter();
	const sizes = new Map();
	let items = [];
	let repos = [];
	let scanning;
	let sizing;
	let stale = true;
	let watchers = [];
	let timer;
	let redraw;
	let disposed = false;
	const comparer = createConflicts({ storage: path.join(context.globalStorageUri.fsPath, 'conflicts') });
	close = () => comparer.dispose();
	let analyses = [];
	let found = new Map();
	let comparing;
	const documents = new Map();

	const folders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
	const multiple = () => repos.length > 1;

	const treeData = {
		onDidChangeTreeData: changed.event,
		getChildren(node) {
			if (!node) {
				const groups = GROUPS.filter(group => items.some(item => item.group === group.id)).map(group => ({ type: 'group', group }));
				return analyses.some(analysis => analysis.conflicts.length) ? [{ type: 'conflicts' }, ...groups] : groups;
			}
			if (node.type === 'conflicts') {
				return analyses.flatMap(analysis => analysis.conflicts.map(conflict => ({ type: 'conflict', conflict })));
			}
			return node.type === 'group'
				? items.filter(item => item.group === node.group.id)
					.sort((a, b) => (sizes.get(b.path)?.total ?? 0) - (sizes.get(a.path)?.total ?? 0) || name(a).localeCompare(name(b)))
					.map(item => ({ type: 'item', item }))
				: [];
		},
		getTreeItem(node) {
			if (node.type === 'conflicts') {
				const row = new vscode.TreeItem('Conflicts Ahead', vscode.TreeItemCollapsibleState.Expanded);
				row.id = 'conflicts';
				row.description = `${analyses.reduce((sum, analysis) => sum + analysis.conflicts.length, 0)}`;
				row.iconPath = new vscode.ThemeIcon('git-merge', new vscode.ThemeColor('list.warningForeground'));
				row.contextValue = 'group';
				return row;
			}
			if (node.type === 'conflict') {
				const { a, b, files } = node.conflict;
				const row = new vscode.TreeItem(`${shown(a)} ↔ ${shown(b)}`, vscode.TreeItemCollapsibleState.None);
				row.id = `conflict ${a.path} ${b.path ?? b.label}`;
				row.description = count(files.length, 'file');
				row.contextValue = 'conflict';
				row.tooltip = new vscode.MarkdownString().appendText(list(files));
				row.command = { command: CMD('showConflicts'), title: 'Show Conflicts', arguments: [node] };
				return row;
			}
			if (node.type === 'group') {
				const { group } = node;
				const row = new vscode.TreeItem(group.label, group.open ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
				const own = items.filter(item => item.group === group.id);
				const bytes = own.reduce((sum, item) => sum + (sizes.get(item.path)?.total ?? 0), 0);
				row.id = group.id;
				row.description = `${own.length}${bytes && group.id === 'ready' ? ` · ${formatSize(bytes)}` : ''}`;
				row.iconPath = new vscode.ThemeIcon(group.icon, group.color && new vscode.ThemeColor(group.color));
				row.contextValue = 'group';
				return row;
			}
			const { item } = node;
			const row = new vscode.TreeItem(name(item), vscode.TreeItemCollapsibleState.None);
			row.id = item.path;
			const clashes = found.get(item.path)?.conflicts ?? [];
			const own = [clashes.length ? conflictsText(clashes) : '', description(item, sizes.get(item.path))].filter(Boolean).join(' · ');
			row.description = multiple() ? `${path.basename(item.repo.root)} · ${own}` : own;
			row.iconPath = clashes.length
				? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
				: new vscode.ThemeIcon(item.main ? 'home' : item.locked ? 'lock' : item.detached ? 'git-commit' : 'git-branch');
			row.contextValue = ['worktree', item.group === 'missing' && item.locked ? 'locked' : item.group, item.missing ? '' : 'present', item.base && item.ahead ? 'comparable' : '', clashes.length ? 'conflicted' : ''].filter(Boolean).join(' ');
			row.tooltip = tooltip(item);
			return row;
		},
	};

	/** Everything from the repository goes through appendText, which escapes it. */
	function tooltip(item) {
		const text = new vscode.MarkdownString();
		const line = (label, value) => {
			if (value) {
				text.appendMarkdown(`**${label}:** `).appendText(value).appendMarkdown('  \n');
			}
		};
		line('Path', item.path);
		line('Branch', item.branch ?? (item.detached ? 'detached HEAD' : undefined));
		line('Base', item.base && `${item.base.label} (${item.ahead} ahead, ${item.behind} behind)`);
		line('Last commit', item.lastCommit && `${item.lastCommit.short} ${item.lastCommit.subject} (${formatAge(item.lastCommit.time)} ago)`);
		line('Merged', mergedText(item.merged));
		line('Locked', item.locked ? item.lockReason || 'no reason given' : undefined);
		line('Changed files', item.changed ? list(item.changedPaths) : undefined);
		line('Processes', item.processes.length ? list(item.processes.map(entry => `${entry.command} (${entry.pid})`)) : undefined);
		const size = sizes.get(item.path);
		line('Size', size && `${formatSize(size.total)}, of it ${formatSize(size.build)} ignored build output`);
		const { conflicts = [], same = [] } = found.get(item.path) ?? {};
		line('Conflicts', conflicts.length ? conflictsText(conflicts) : undefined);
		line('Same files', same.length ? same.map(one => `${count(one.entry.files.length, 'file')} with ${one.other}, no textual conflict`).join('; ') : undefined);
		const analysis = analyses.find(one => one.repo.commonDir === item.repo.commonDir);
		const side = analysis?.sides.find(one => one.path === item.path);
		line('Compared', side && (side.commitsOnly ? 'commits only for some or all uncommitted changes' : side.uncommitted ? 'with uncommitted changes' : 'commits'));
		line('Not compared', analysis?.skipped ? `${count(analysis.skipped, 'older worktree')} of this repository` : undefined);
		line('Error', item.error);
		return text;
	}

	const treeView = vscode.window.createTreeView(VIEW, { treeDataProvider: treeData });

	/** Compares the branches in the background; what was found before stays until the new answer is in. */
	function compareBranches() {
		comparing?.controller.abort();
		const controller = new AbortController();
		const promise = (async () => {
			const results = [];
			try {
				for (const repo of repos) {
					results.push(await comparer.analyze(repo, items.filter(item => item.repo === repo), { signal: controller.signal }));
				}
			} catch (error) {
				if (!controller.signal.aborted) {
					treeView.message = error.message;
				}
				return;
			}
			if (controller.signal.aborted) {
				return;
			}
			const before = JSON.stringify(analyses.map(one => [one.conflicts, one.same, one.skipped]));
			analyses = results;
			found = byPath(analyses);
			if (JSON.stringify(analyses.map(one => [one.conflicts, one.same, one.skipped])) !== before) {
				renderSoon();
			}
		})();
		comparing = { controller, promise };
		return promise;
	}

	async function showConflicts(node) {
		const conflicts = node?.conflict ? [node.conflict] : (found.get(node?.item?.path)?.conflicts.map(one => one.entry) ?? []);
		const all = conflicts.flatMap(conflict => conflict.files.map(file => ({ conflict, file })));
		for (const { conflict, file } of all.slice(0, OPENED)) {
			// No query: the path is what the tab, the breadcrumbs and the language are read from.
			const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${conflict.tree.slice(0, 8)}/${file}` });
			documents.set(uri.toString(), { conflict, file });
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false, preserveFocus: true });
		}
		if (all.length > OPENED) {
			inform(`Opened ${OPENED} of ${all.length} conflicting files.`);
		}
	}

	async function suggestMergeOrder() {
		try {
			await refresh();
			await compareBranches();
			const texts = [];
			for (const analysis of analyses) {
				const steps = await comparer.order(analysis);
				if (steps.length) {
					texts.push(`${multiple() ? `${analysis.repo.root}\n\n` : ''}${orderText(analysis, steps)}`);
				}
			}
			if (!texts.length) {
				inform('No worktree has a branch to merge.');
				return;
			}
			const content = texts.join('\n');
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content, language: 'markdown' }), { preview: false });
		} catch (error) {
			fail(error.message);
		}
	}

	/** The size walk finds what would make a cleanup refuse; the row says so beforehand. */
	function mark(item) {
		const found = sizes.get(item.path)?.repositories;
		if (found?.length && !item.marked) {
			item.marked = true;
			item.group = 'unsaved';
			item.reasons = [`holds its own Git repository (${found.join(', ')})`, ...item.reasons];
		}
	}

	/** Sizes arrive in bursts, and a tree that is refreshed while it asks for a group's rows loses them. */
	function renderSoon() {
		redraw ??= setTimeout(render, 500);
	}

	function render() {
		clearTimeout(redraw);
		redraw = undefined;
		if (disposed) {
			return;
		}
		items.forEach(mark);
		const ready = items.filter(item => item.group === 'ready');
		const bytes = ready.reduce((sum, item) => sum + (sizes.get(item.path)?.total ?? 0), 0);
		const pending = ready.some(item => !sizes.has(item.path));
		treeView.description = !ready.length ? '' : pending && !bytes ? 'Measuring...' : `${formatSize(bytes)}${pending ? '+' : ''} reclaimable`;
		changed.fire();
	}

	async function measureAll() {
		sizing?.abort();
		const controller = (sizing = new AbortController());
		// The ready ones first: they make up the reclaimable total.
		const queue = items.filter(item => !item.missing && !sizes.has(item.path)).sort((a, b) => Number(b.group === 'ready') - Number(a.group === 'ready'));
		for (const item of queue) {
			try {
				const skip = new Set(items.map(other => other.path).filter(other => other !== item.path));
				sizes.set(item.path, await sizeOf(item.path, { signal: controller.signal, skip }));
			} catch {
				if (controller.signal.aborted) {
					return;
				}
				continue;
			}
			renderSoon();
		}
	}

	function refresh() {
		scanning?.controller.abort();
		const controller = new AbortController();
		stale = false;
		const promise = (async () => {
			try {
				const result = await scan(folders(), { signal: controller.signal });
				if (controller.signal.aborted) {
					return;
				}
				({ items, repos } = result);
				treeView.message = undefined;
				render();
				watch();
				if (treeView.visible) {
					void measureAll();
					void compareBranches();
				}
			} catch (error) {
				if (!controller.signal.aborted) {
					stale = true;
					treeView.message = error.code === 'ENOENT' ? 'Git was not found.' : error.message;
				}
			}
		})();
		scanning = { controller, promise };
		return promise;
	}

	function unwatch() {
		clearTimeout(timer);
		clearTimeout(redraw);
		redraw = undefined;
		watchers.forEach(watcher => watcher.close());
		watchers = [];
	}

	function later() {
		clearTimeout(timer);
		timer = setTimeout(() => void refresh(), 1500);
	}

	function watch() {
		unwatch();
		if (!treeView.visible || disposed) {
			return;
		}
		for (const { commonDir } of repos) {
			for (const [dir, recursive] of [[commonDir, false], [path.join(commonDir, 'refs'), true], [path.join(commonDir, 'worktrees'), true]]) {
				try {
					const watcher = fs.watch(dir, { recursive }, (_event, file) => file !== 'objects' && later());
					watcher.on('error', () => {});
					watchers.push(watcher);
				} catch {
					// No worktrees folder yet; adding the first one changes the common folder.
				}
			}
		}
	}

	function visibility() {
		if (treeView.visible) {
			void refresh();
		} else {
			stale = true;
			scanning?.controller.abort();
			sizing?.abort();
			comparing?.controller.abort();
			unwatch();
		}
	}

	const inform = message => void say.showInformationMessage(message);
	const fail = message => void say.showErrorMessage(message);
	const others = item => items.map(other => other.path).filter(other => other !== item.path);

	/** A modal warning naming the ignored files a removal loses, all of them on request. */
	async function confirmRemoval(message, head, lost, note, actions) {
		const hidden = lost.length - LISTED;
		const files = lost.length ? `\n\nIgnored files that will be lost:\n${lost.slice(0, LISTED).join('\n')}` : '';
		const more = hidden > 0 ? `\n${count(hidden, 'more ignored file')} not shown.` : '';
		const detail = `${head}${files}${more}${note ? `\n\n${note}` : ''}`;
		const all = 'Show All';
		for (;;) {
			const answer = await say.showWarningMessage(message, { modal: true, detail }, ...actions, ...(hidden > 0 ? [all] : []));
			if (answer !== all) {
				return answer;
			}
			await vscode.window.showQuickPick(lost, { placeHolder: 'Ignored files that will be lost. Press Escape to return.', ignoreFocusOut: true });
		}
	}

	async function removeOne(item) {
		let fresh;
		let keep;
		try {
			fresh = await cleanup.removable(item, folders());
			keep = await cleanup.keepers(fresh.path);
		} catch (error) {
			fail(`${name(item)} was not removed. ${error.message}`);
			return refresh();
		}
		const branch = cleanup.removableBranch(fresh);
		const actions = branch ? ['Remove Worktree', 'Remove Worktree and Branch'] : ['Remove Worktree'];
		const size = sizes.get(fresh.path);
		const head = `${fresh.path}\n${[size && formatSize(size.total), mergedText(fresh.merged)].filter(Boolean).join(', ')}`;
		const note = branch ? `The branch ${branch} stays unless you remove it too.` : '';
		const answer = await confirmRemoval(`Remove the worktree ${name(fresh)}?`, head, keep, note, actions);
		if (!answer) {
			return;
		}
		try {
			const result = await cleanup.remove(fresh, folders(), { deleteBranch: answer === 'Remove Worktree and Branch', known: keep });
			sizes.delete(fresh.path);
			inform(`Removed the worktree ${name(fresh)}${result.branch ? ` and its branch (was ${result.head.slice(0, 10)})` : ''}.`);
		} catch (error) {
			fail(`${name(fresh)} was not removed. ${error.message}`);
		}
		await refresh();
	}

	async function cleanUp() {
		await refresh();
		const ready = items.filter(item => item.group === 'ready');
		if (!ready.length) {
			inform('No worktree is ready to clean.');
			return;
		}
		const picks = ready.map(item => {
			const size = sizes.get(item.path);
			return { label: name(item), description: [size && formatSize(size.total), mergedText(item.merged)].filter(Boolean).join(' · '), detail: item.path, picked: true, item };
		});
		const picked = await vscode.window.showQuickPick(picks, { canPickMany: true, placeHolder: 'The worktrees to remove' });
		if (!picked?.length) {
			return;
		}
		const skipped = [];
		const planned = [];
		for (const { item } of picked) {
			try {
				planned.push({ item, keep: await cleanup.keepers(item.path) });
			} catch (error) {
				skipped.push(`${name(item)}: ${error.message}`);
			}
		}
		const lines = planned.map(({ item }) => `${name(item)}${sizes.has(item.path) ? `, ${formatSize(sizes.get(item.path).total)}` : ''}`);
		const kept = planned.flatMap(({ item, keep }) => keep.map(file => `${name(item)}: ${file}`));
		const both = 'Remove Worktrees and Branches';
		const answer = await confirmRemoval(`Remove ${count(planned.length, 'worktree')}?`, list(lines), kept, 'Merged branches stay unless you remove them too.', ['Remove Worktrees', both]);
		if (!answer) {
			return;
		}
		let removed = 0;
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Removing worktrees', cancellable: true }, async (progress, token) => {
			for (const { item, keep } of planned) {
				if (token.isCancellationRequested) {
					break;
				}
				progress.report({ message: plain(name(item)) });
				try {
					await cleanup.remove(item, folders(), { deleteBranch: answer === both, known: keep });
					sizes.delete(item.path);
					removed++;
				} catch (error) {
					skipped.push(`${name(item)}: ${error.message}`);
				}
			}
		});
		if (skipped.length) {
			void say.showWarningMessage(`Removed ${count(removed, 'worktree')}, kept ${skipped.length}. ${skipped.join('; ')}`);
		} else {
			inform(`Removed ${count(removed, 'worktree')}.`);
		}
		await refresh();
	}

	async function prune(item) {
		try {
			const lost = await cleanup.orphaned(item);
			const detail = [
				item.path,
				'Git forgets this worktree. If it is on a disk that is not connected, connect it first.',
				lost ? `\nNo branch or tag holds its commit ${item.head.slice(0, 10)}; create a branch first to keep it.` : '',
			].filter(Boolean).join('\n');
			if (await say.showWarningMessage(`Prune the missing worktree ${name(item)}?`, { modal: true, detail }, 'Prune Worktree') !== 'Prune Worktree') {
				return;
			}
			await cleanup.prune(item);
		} catch (error) {
			fail(`${name(item)} was not pruned. ${error.message}`);
		}
		await refresh();
	}

	async function deleteBuildOutput(item) {
		try {
			const found = await cleanup.buildFolders(item.path, others(item));
			if (!found.length) {
				inform(`${name(item)} has no Git-ignored build output.`);
				return;
			}
			await cleanup.assertNoRepository(item.path, found);
			const lines = [];
			let total = 0;
			for (const folder of found) {
				const bytes = (await measure(folder)).total;
				total += bytes;
				lines.push(`${path.relative(item.path, folder)} (${formatSize(bytes)})`);
			}
			const busy = item.processes.length ? `\n\nProcesses are working in this worktree: ${[...new Set(item.processes.map(entry => entry.command))].join(', ')}.` : '';
			const unknown = item.processesUnknown ? '\n\nThe running processes could not be read.' : '';
			const detail = `${item.path}\n\n${list(lines)}${busy}${unknown}`;
			const action = 'Delete Build Output';
			if (await say.showWarningMessage(`Delete ${formatSize(total)} of build output in ${name(item)}?`, { modal: true, detail }, action) !== action) {
				return;
			}
			await cleanup.deleteBuildOutput(item.path, found, others(item));
			sizes.delete(item.path);
		} catch (error) {
			fail(`Build output of ${name(item)} was not deleted. ${error.message}`);
		}
		await refresh();
	}

	async function compare(item) {
		try {
			const fork = (await git(item.repo.root, ['merge-base', item.base.ref, item.head])).trim();
			const fields = (await git(item.repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '--no-renames', fork, item.head])).split('\0');
			// Read through the open repository, which shares its objects with every worktree.
			const uri = (file, ref) => {
				const full = vscode.Uri.file(path.join(item.repo.root, file));
				return full.with({ scheme: 'git', query: JSON.stringify({ path: full.fsPath, ref }) });
			};
			const resources = [];
			for (let i = 0; i + 1 < fields.length; i += 2) {
				const [status, file] = [fields[i], fields[i + 1]];
				resources.push({ originalUri: status === 'A' ? undefined : uri(file, fork), modifiedUri: status === 'D' ? undefined : uri(file, item.head) });
			}
			if (!resources.length) {
				inform(`${name(item)} has no committed changes compared with ${item.base.label}.`);
				return;
			}
			const source = vscode.Uri.from({ scheme: 'rscode-worktree', path: item.path, query: item.head });
			await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', { multiDiffSourceUri: source, title: `${name(item)} compared with ${item.base.label}`, resources });
		} catch (error) {
			fail(error.message);
		}
	}

	const onItem = (command, run) => vscode.commands.registerCommand(CMD(command), node => (node?.item ? run(node.item) : undefined));

	context.subscriptions.push(
		treeView,
		changed,
		{ dispose: () => ((disposed = true), scanning?.controller.abort(), sizing?.abort(), comparing?.controller.abort(), unwatch(), void comparer.dispose()) },
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
			provideTextDocumentContent: uri => {
				const document = documents.get(uri.toString());
				return document ? comparer.merged(document.conflict, document.file) : 'This comparison is gone. Show the conflicts again.';
			},
		}),
		vscode.commands.registerCommand(CMD('showConflicts'), showConflicts),
		vscode.commands.registerCommand(CMD('suggestMergeOrder'), suggestMergeOrder),
		treeView.onDidChangeVisibility(visibility),
		vscode.workspace.onDidChangeWorkspaceFolders(() => (treeView.visible ? void refresh() : (stale = true))),
		// Edits in a worktree do not touch the repository folder that is watched.
		vscode.window.onDidChangeWindowState(state => state.focused && treeView.visible && later()),
		vscode.commands.registerCommand(CMD('refresh'), () => (sizes.clear(), refresh())),
		vscode.commands.registerCommand(CMD('cleanUp'), cleanUp),
		onItem('openInNewWindow', item => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(item.path), { forceNewWindow: true })),
		onItem('reveal', item => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(item.path))),
		onItem('openTerminal', item => vscode.window.createTerminal({ name: name(item), cwd: item.path }).show()),
		onItem('compare', compare),
		onItem('remove', removeOne),
		onItem('prune', prune),
		onItem('deleteBuildOutput', deleteBuildOutput),
	);

	if (treeView.visible && stale) {
		void refresh();
	}
	// `brief` is read-only, for Pull Request Brief.
	return {
		settled: () => scanning?.promise,
		compared: () => comparing?.promise,
		brief: (folder, options) => require('./lib/brief').brief(folder, { storage: path.join(context.globalStorageUri.fsPath, 'conflicts'), ...options }),
	};
};

// Awaited at shutdown, so the private repositories do not stay in the temporary folder.
exports.deactivate = () => close?.();
