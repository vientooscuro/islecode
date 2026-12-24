'use strict';
const vscode = require('vscode');
const { absolutePath } = require('./lib/safe');
const path = require('node:path');
const { location, text } = require('./lib/report-log');
const { createTitle } = require('./lib/build-progress');
const { createEditor } = require('./lib/report-editor');
const { createHistory, projectName } = require('./lib/report-history');
const { checkedFile, createPublisher, diagnostics, merge, range } = require('./lib/issues');

const COUNTS = 'rscode.xcode.issueCounts';
const ICONS = { running: 'sync~spin', succeeded: 'pass-filled', failed: 'error', cancelled: 'circle-slash', delegated: 'link-external' };
const FILTERS = [
	{ label: 'All Issues' }, { label: 'Errors Only', severity: 'error' }, { label: 'Warnings Only', severity: 'warning' },
	{ label: 'Build Issues', owner: 'build' }, { label: 'Editor Issues', owner: 'editor' },
];
const ICON_TINTS = {
	project: 'charts.blue', error: 'problemsErrorIcon.foreground', warning: 'problemsWarningIcon.foreground',
	'pass-filled': 'testing.iconPassed', 'sync~spin': 'progressBar.background',
};
const local = () => vscode.workspace.isTrusted && !vscode.env?.remoteName;

function node(id, label, description, icon, context, command, children) {
	const item = new vscode.TreeItem(label, children ? 2 : 0);
	item.id = id;
	item.description = description;
	const tint = ICON_TINTS[icon];
	item.iconPath = new vscode.ThemeIcon(icon, tint && new vscode.ThemeColor(tint));
	item.contextValue = context;
	item.command = command;
	item.tooltip = [label, description].filter(Boolean).join(' · ');
	return { item, children };
}

function createView(name) {
	const changes = new vscode.EventEmitter();
	let nodes = [];
	const provider = {
		onDidChangeTreeData: changes.event,
		getChildren: element => element ? element.children ?? [] : nodes,
		getTreeItem: element => element.item,
	};
	const view = vscode.window.createTreeView('rscode.xcode.' + name, { treeDataProvider: provider, showCollapseAll: true });
	return {
		replace(next) { nodes = next; changes.fire(undefined); },
		dispose() { view.dispose(); changes.dispose(); },
	};
}

const command = (id, title, ...args) => ({ command: 'rscode.xcode.' + id, title, arguments: args });
const build = () => node('build', 'Build', 'Compile the Active Scheme', 'tools', undefined, command('build', 'Build'));
const filterButton = label => node('filter', label, 'Change Filter', 'filter', undefined, command('filterIssues', 'Filter Issues'));

function shortTime(date, today) {
	const day = date.toDateString() === today ? 'Today' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
	const pad = number => String(number).padStart(2, '0');
	return `${day}, ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function reportNodes(entries) {
	if (!entries.length) return [
		node('empty', 'No Local Reports Yet', '', 'history'), build(),
		node('test', 'Run Tests', 'Build and Test the Active Scheme', 'beaker', undefined, command('test', 'Run Tests')),
	];
	const groups = new Map();
	const today = new Date().toDateString();
	for (const { info } of entries) {
		const key = JSON.stringify([info.project, info.scheme]);
		const scheme = info.project === info.scheme ? '' : info.scheme;
		if (!groups.has(key)) groups.set(key, node('group-' + key, info.project, scheme, 'project', 'xcodeReportGroup', undefined, []));
		const status = info.status[0].toUpperCase() + info.status.slice(1);
		const date = new Date(info.started);
		const duration = info.finished ? ` · ${((info.finished - info.started) / 1000).toFixed(1)}s` : '';
		const report = node(`report-${info.id}`, info.action, `${status} · ${shortTime(date, today)}${duration}`, ICONS[info.status],
			'xcodeReport.' + info.status, command('openReport', 'Open Build Report', info.id));
		const timestamp = date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
		report.item.tooltip = [info.action, status, timestamp + duration, info.configuration, info.destination].filter(Boolean).join(' · ');
		groups.get(key).children.push(report);
	}
	return [...groups.values()];
}

function tally(errors, warnings) {
	return [errors ? `${errors} Error${errors === 1 ? '' : 's'}` : '', warnings ? `${warnings} Warning${warnings === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
}

// Files of one name, as the Localizable.strings of each language, need the
// shortest parent path that tells them apart.
function nameFolders(files) {
	const names = new Map();
	for (const file of files) {
		file.folder = '';
		const name = path.basename(file.source.relative);
		if (names.has(name)) names.get(name).push(file);
		else names.set(name, [file]);
	}
	for (const same of names.values()) {
		if (same.length === 1) continue;
		const parents = same.map(file => path.dirname(file.source.relative).split(path.sep).filter(part => part !== '.').map(part => text(part, 100)));
		const deepest = Math.max(...parents.map(parts => parts.length));
		let folders, depth = 0;
		do {
			depth++;
			folders = parents.map(parts => parts.slice(-depth).join('/'));
		} while (depth < deepest && new Set(folders).size < same.length);
		same.forEach((file, index) => { file.folder = folders[index]; });
	}
}

function issueNodes(issues, filter, running) {
	const nodes = [];
	if (filter !== FILTERS[0]) nodes.push(filterButton(filter.label));
	const groups = new Map();
	for (const [id, issue] of issues) {
		if (filter.severity && issue.severity !== filter.severity || filter.owner && !issue[filter.owner]) continue;
		const key = JSON.stringify([issue.project, issue.target === issue.project ? undefined : issue.target]);
		if (!groups.has(key)) groups.set(key, { issue, errors: 0, warnings: 0, files: new Map(), children: [] });
		const group = groups.get(key);
		const { source } = issue;
		const row = node(`issue-${id}`, issue.message, source ? `${source.line}:${source.column}` : '', issue.severity, 'xcodeIssue.' + issue.severity,
			command('openIssue', source ? 'Go to Source' : 'Show in Build Report', id));
		const count = issue.severity === 'error' ? 'errors' : 'warnings';
		group[count]++;
		if (!source) {
			group.children.push(row);
			continue;
		}
		row.item.tooltip = `${issue.message} · ${location(source)}`;
		const fileKey = JSON.stringify([source.root, source.relative]);
		let file = group.files.get(fileKey);
		if (!file) {
			group.files.set(fileKey, file = { source, errors: 0, warnings: 0, children: [] });
			group.children.push(file);
		}
		file[count]++;
		file.children.push(row);
	}
	for (const [key, { issue, errors, warnings, files, children }] of groups) {
		nameFolders(files.values());
		for (const [fileKey, file] of files) {
			const detail = [file.folder, tally(file.errors, file.warnings)].filter(Boolean).join(' · ');
			const label = text(path.basename(file.source.relative), 100);
			Object.assign(file, node(`file-${key}-${fileKey}`, label, detail, 'file', 'xcodeIssueFile', undefined, file.children));
		}
		const label = issue.project === issue.target ? issue.project : [issue.project, issue.target].filter(Boolean).join(' › ');
		nodes.push(node('target-' + key, label, tally(errors, warnings), 'project', 'xcodeIssueGroup.' + (errors ? 'error' : 'warning'), undefined, children));
	}
	if (!groups.size) {
		if (issues.size) nodes.push(node('empty', 'No Matching Issues', '', 'search'));
		else if (running) nodes.push(node('empty', 'Checking Build…', '', 'sync~spin'));
		else nodes.push(node('empty', 'No Issues', '', 'pass-filled'), build());
	}
	return nodes;
}

function register(env) {
	const reportsView = createView('reports'), issuesView = createView('issues');
	const publisher = createPublisher();
	let scope, counts, timer, dirtyDiagnostics, dirtyIssues, disposed;
	let editorIssues = new Map(), issueIds = new Map(), nextId = 0;
	let filter = FILTERS[0];
	const byId = new Map(), staleSweetPad = new Set();
	const workspace = () => !disposed && local() ? scope : undefined;
	const history = createHistory({
		workspace, changed,
		cancelFor(signal) {
			const progress = env.buildProgress?.get(signal) ?? signal;
			const controller = progress && [...env.running].find(item => item.signal === progress);
			if (controller) return () => controller.abort();
		},
	});
	const { entries } = history;
	const title = createTitle(entries, value => {
		void vscode.commands.executeCommand('setContext', 'rscode.xcode.buildProgress', value);
	});
	const editor = createEditor(env, entries, workspace, openSource);

	function setCounts(value) {
		if (counts?.errors === value?.errors && counts?.warnings === value?.warnings) return;
		counts = value;
		void vscode.commands.executeCommand('setContext', COUNTS, value);
	}

	function updateIssues() {
		const active = entries[0];
		const latest = new Map();
		let errors = 0;
		byId.clear();
		for (const [key, issue] of merge(active?.log.issues, editorIssues, staleSweetPad)) {
			const id = issueIds.get(key) ?? ++nextId;
			latest.set(key, id);
			byId.set(id, issue);
			if (issue.severity === 'error') errors++;
		}
		issueIds = latest;
		setCounts(scope ? { errors, warnings: latest.size - errors } : undefined);
		issuesView.replace(issueNodes(byId, filter, active?.info.status === 'running'));
		publisher.publish(active, scope?.roots);
		if (active) void findLinkSources(active);
	}

	// One look per link error. The answer is dropped when the build it belongs to is no longer the newest.
	async function findLinkSources(entry) {
		const active = scope;
		const waiting = [...entry.log.issues.values()].filter(issue => issue.link && !issue.link.asked);
		if (!active || !waiting.length) return;
		const { anchor, locate } = require('./lib/link-source');
		for (const issue of waiting) issue.link.asked = true;
		const sources = new Map();
		for (const issue of waiting) {
			const { link, project } = issue;
			const source = await locate(link, active.roots, sources).catch(() => undefined);
			const owner = active.containers?.find(item => item.path.endsWith('.xcodeproj') && projectName(item) === project);
			const fallback = !source && owner && await anchor(link, owner.path, active.roots).catch(() => undefined);
			if (entry !== entries[0] || scope !== active || disposed) return;
			if (!source && !fallback) continue;
			entry.log.locate(issue, { source, anchor: fallback || undefined });
			dirtyIssues = true;
			schedule();
		}
		dirtyIssues = true;
		flush(editor.selected === entry);
	}

	function flush(resetReport = false) {
		clearTimeout(timer);
		timer = undefined;
		if (disposed) return;
		if (dirtyDiagnostics) {
			editorIssues = diagnostics(workspace());
			for (const key of staleSweetPad) {
				if (!editorIssues.get(key)?.sweetpad) staleSweetPad.delete(key);
			}
		}
		if (dirtyIssues || dirtyDiagnostics) updateIssues();
		dirtyIssues = dirtyDiagnostics = false;
		editor.update(resetReport);
	}

	function schedule() {
		timer ??= setTimeout(flush, 150);
	}

	function changed(entry, event) {
		if (event === 'built') return title.flush();
		if (event === 'progress') return title.schedule();
		if (event === 'step' || event === 'issue') {
			if (entry === entries[0] && event === 'issue') dirtyIssues = true;
			if (dirtyIssues || editor.selected === entry) schedule();
			return;
		}
		title.flush();
		if (entry === entries[0]) {
			if (event !== 'finished') {
				for (const [key, issue] of editorIssues) {
					if (issue.sweetpad) staleSweetPad.add(key);
				}
				publisher.reset();
				issueIds.clear();
			}
			dirtyIssues = true;
		}
		reportsView.replace(reportNodes(entries));
		flush(event === 'retry' && editor.selected === entry);
	}

	function refresh() {
		const roots = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
			.map(folder => absolutePath(folder.uri.fsPath)).filter(Boolean);
		if (!env.container || !local()) roots.length = 0;
		if (JSON.stringify(scope?.roots) !== JSON.stringify(roots)) {
			editor.close();
			history.clear();
			title.flush();
			issueIds.clear();
			publisher.reset();
			staleSweetPad.clear();
			filter = FILTERS[0];
			scope = roots.length ? { roots } : undefined;
		}
		if (scope) Object.assign(scope, { container: env.container, containers: env.containers, root: env.root });
		reportsView.replace(reportNodes(entries));
		dirtyDiagnostics = true;
		flush();
	}

	async function openSource(source, current) {
		const active = workspace();
		if (!active) return;
		const uri = await checkedFile(source, active.roots);
		if (workspace() !== active || !current()) return;
		try {
			if (uri) return await vscode.window.showTextDocument(uri, { selection: range(source) });
		} catch {
			// Do not include a local path or the editor's exception in the notification.
		}
		void vscode.window.showWarningMessage('This source file is no longer available in the workspace.');
	}

	async function chooseFilter() {
		const chosen = await vscode.window.showQuickPick(FILTERS, { title: 'Filter Issues', placeHolder: filter.label });
		if (chosen && workspace()) {
			filter = chosen;
			issuesView.replace(issueNodes(byId, filter, entries[0]?.info.status === 'running'));
		}
	}

	const registerCommand = (name, handler) => vscode.commands.registerCommand('rscode.xcode.' + name, handler);
	env.reports = { run: history.run, start: history.start };
	env.refreshReports = refresh;
	refresh();
	const changes = vscode.languages?.onDidChangeDiagnostics?.(() => {
		dirtyDiagnostics = true;
		schedule();
	});
	return [
		reportsView, issuesView,
		registerCommand('openReport', id => editor.open(entries.find(entry => entry.info.id === id))),
		registerCommand('openLatestReport', () => {
			if (entries.length) return editor.open(entries[0]);
			return vscode.window.showInformationMessage('Build or test a scheme to create a local report.');
		}),
		registerCommand('openIssue', id => {
			const issue = byId.get(id);
			if (issue) return issue.source ? openSource(issue.source, () => byId.has(id)) : editor.open(entries[0], issue.id);
		}),
		registerCommand('filterIssues', chooseFilter),
		{ dispose() {
			disposed = true;
			clearTimeout(timer);
			changes?.dispose();
			editor.close();
			publisher.dispose();
			history.clear();
			title.flush();
			setCounts(undefined);
			env.reports = env.refreshReports = undefined;
		} },
	];
}

module.exports = { register };
