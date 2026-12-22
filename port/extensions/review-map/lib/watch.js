'use strict';
// Calls back after the repository changes, debounced. Exists only while the view shows.
const vscode = require('vscode');

const QUIET = 700;
const MAX_WAIT = 5000;

function watch(root, gitDir, onChange) {
	let timer;
	let first;
	const schedule = uri => {
		const inside = uri.fsPath.replace(/\\/g, '/');
		if (inside.includes('/node_modules/')) {
			return;
		}
		// Of git's own files only those that move the base or the index matter.
		if (/\/\.git\//.test(inside) && !/\/(HEAD|index|MERGE_HEAD|packed-refs)$|\/refs\//.test(inside)) {
			return;
		}
		first ??= Date.now();
		clearTimeout(timer);
		timer = setTimeout(() => {
			first = undefined;
			onChange();
		}, Math.min(QUIET, Math.max(0, first + MAX_WAIT - Date.now())));
	};
	const watchers = [
		new vscode.RelativePattern(vscode.Uri.file(root), '**/*'),
		new vscode.RelativePattern(vscode.Uri.file(gitDir), '{HEAD,index,MERGE_HEAD,packed-refs}'),
		new vscode.RelativePattern(vscode.Uri.file(gitDir), 'refs/**'),
	].map(pattern => {
		const watcher = vscode.workspace.createFileSystemWatcher(pattern);
		watcher.onDidCreate(schedule);
		watcher.onDidChange(schedule);
		watcher.onDidDelete(schedule);
		return watcher;
	});
	return {
		dispose: () => {
			clearTimeout(timer);
			watchers.forEach(watcher => watcher.dispose());
		},
	};
}

module.exports = { watch };
