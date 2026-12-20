'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const vscode = require('vscode');
const { makeNonce, page } = require('./webview-page');
const { absolutePath } = require('./safe');

function exportText({ info, log }) {
	const lines = [
		[info.project, info.scheme === info.project ? '' : info.scheme, info.configuration, info.destination].filter(Boolean).join(' / '),
		`${info.action} · ${new Date(info.started).toISOString()}`, '',
	];
	let group;
	for (const row of log.rows) {
		if (group !== row.group) {
			group = row.group;
			const { project, target, attempt } = log.groups[group];
			lines.push([project, target === project ? '' : target, attempt > 1 ? `Attempt ${attempt}` : ''].filter(Boolean).join(' / '));
		}
		lines.push('  ' + [row.severity ?? row.status, row.location, row.text, row.seconds != null ? `${row.seconds} s` : ''].filter(Boolean).join(' · '));
	}
	if (log.truncated) lines.push('Report limit reached. Some messages were omitted.');
	lines.push('', [info.action, info.status, info.finished ? `${(info.finished - info.started) / 1000} s` : ''].filter(Boolean).join(' · '), '');
	return lines.join('\n');
}

// Use a new, private sibling even on overwrite. No existing file is ever
// opened for writing, including a symlink swapped in after the save dialog.
async function save(entry, root, valid) {
	const stamp = new Date(entry.info.started).toISOString().replace(/[:.]/g, '-');
	const uri = await vscode.window.showSaveDialog({
		title: 'Export Build Report', saveLabel: 'Export',
		defaultUri: vscode.Uri.file(path.join(root, `Build Report ${stamp}.log`)), filters: { 'Build Report': ['log', 'txt'] },
	});
	if (!uri || !valid()) return;
	const file = absolutePath(uri.fsPath);
	if (uri.scheme !== 'file' || uri.authority || !file || !/\.(?:log|txt)$/i.test(file)) throw new Error();
	const dir = path.dirname(file);
	if (await fs.realpath(dir) !== dir) throw new Error();
	const previous = await fs.lstat(file).catch(error => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (previous && !previous.isFile()) throw new Error();
	const temp = path.join(dir, '.' + randomUUID());
	const handle = await fs.open(temp, 'wx', 0o600);
	try {
		try {
			await handle.writeFile(exportText(entry));
		} finally {
			await handle.close();
		}
		if (valid()) await fs.rename(temp, file);
	} finally {
		await fs.rm(temp, { force: true });
	}
}

function createEditor(env, entries, workspace, openSource) {
	let panel, selected, ready, reveal, exporting;
	let offset = 0, groupOffset = 0, filter = '';

	function update(reset = false, restore = false) {
		if (!panel || !selected) return;
		if (!entries.includes(selected)) return close();
		if (!ready || !panel.visible || !workspace()) return;
		const { info, log, cancel } = selected;
		const index = entries.indexOf(selected);
		if (reset) offset = groupOffset = 0;
		const message = {
			type: 'state', report: { ...info, cancellable: Boolean(cancel), truncated: log.truncated },
			older: entries[index + 1]?.info.id, newer: entries[index - 1]?.info.id, reveal,
			offset, rows: log.rows.slice(offset), groups: log.groups.slice(groupOffset),
		};
		if (restore) message.filter = filter;
		offset = log.rows.length;
		groupOffset = log.groups.length;
		reveal = undefined;
		Promise.resolve(panel.webview.postMessage(message)).catch(() => {});
	}

	async function handle(owner, message) {
		if (panel !== owner || !owner.visible || !workspace() || !message || typeof message !== 'object') return;
		const count = Object.keys(message).length;
		if (message.type === 'ready' && count === 1) {
			ready = true;
			return update(true, true);
		}
		const entry = selected;
		if (!ready || !entry || message.id !== entry.info.id || !entries.includes(entry)) return;
		// A typed search may be private. Keep it only for the lifetime of this
		// panel, outside report history, exports and serialized webview state.
		if (count === 3 && message.type === 'filter' && typeof message.value === 'string'
			&& message.value.length <= 120 && !/[\x00-\x1f\x7f]/.test(message.value)) {
			filter = message.value;
			return;
		}
		if (count === 2 && (message.type === 'older' || message.type === 'newer')) {
			return open(entries[entries.indexOf(entry) + (message.type === 'older' ? 1 : -1)]);
		}
		if (count === 2 && message.type === 'cancel' && entry.cancel && entry.info.status === 'running') {
			const stop = entry.cancel;
			entry.cancel = undefined;
			let failure;
			try {
				if (await stop() === false) failure = 'SweetPad could not identify a single task for this build. Try again in a moment.';
			} catch {
				failure = 'Could not stop the build.';
			}
			if (entry.info.status !== 'running' || !entries.includes(entry)) return;
			entry.info.cancelling = !failure;
			if (failure) {
				entry.cancel = stop;
				void vscode.window.showErrorMessage(failure);
			}
			return update();
		}
		if (count === 3 && message.type === 'source' && entry.log.sources.has(message.row)) {
			return openSource(entry.log.sources.get(message.row), () => panel === owner && selected === entry && entries.includes(entry));
		}
		if (count === 2 && message.type === 'export' && !exporting) {
			exporting = true;
			try {
				await save(entry, workspace().roots[0], () => panel === owner && entries.includes(entry) && workspace());
			} catch {
				void vscode.window.showErrorMessage('Could not export this report. Choose a local .log or .txt file outside symbolic links.');
			} finally {
				exporting = false;
			}
		}
	}

	function open(entry, row) {
		if (!entry || !workspace() || !entries.includes(entry)) return;
		const title = `${entry.info.action} · ${entry.info.scheme || entry.info.project}`;
		selected = entry;
		reveal = row;
		if (row) filter = '';
		if (panel) {
			panel.title = title;
			panel.reveal();
			return update(true);
		}
		const root = vscode.Uri.joinPath(env.context.extensionUri, 'webview');
		const owner = panel = vscode.window.createWebviewPanel('rscode.xcode.buildReport', title, vscode.ViewColumn.Active,
			{ enableScripts: true, enableForms: false, localResourceRoots: [root], retainContextWhenHidden: false });
		const { webview } = owner;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		const messages = webview.onDidReceiveMessage(message => handle(owner, message));
		const state = owner.onDidChangeViewState(() => {
			if (!owner.visible) ready = false;
			else update(true);
		});
		owner.onDidDispose(() => {
			messages.dispose();
			state.dispose();
			if (owner === panel) {
				panel = selected = undefined;
				filter = '';
				ready = false;
			}
		});
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('reports.js'), styleUri: uri('reports.css'), title: 'Build Report' });
	}

	function close() {
		filter = '';
		panel?.dispose();
	}

	return { open, update, close, get selected() { return selected; } };
}

module.exports = { createEditor };
