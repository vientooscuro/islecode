// SweetPad 0.1.36 skips prepare for a dependent target after a source edit. Reopen the saved module with
// swift-vscode's own client when the user moves to another target. It replays open documents, including dirty ones.
'use strict';
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { restartClient } = require('./swift-restart.js');

async function json(path) {
	const stat = await fs.lstat(path);
	if (stat.isFile() && stat.size < 1024 * 1024) return JSON.parse(await fs.readFile(path, 'utf8'));
}

async function activeContainer(root) {
	const server = await json(join(root, 'buildServer.json'));
	const path = join(root, '.sweetpad/bsp.json');
	if (server?.name !== 'sweetpad' || !Array.isArray(server.argv) || server.argv.at(-2) !== '--config' || server.argv.at(-1) !== path) return;
	const config = await json(path);
	if (config?.workspacePath === root && config.derivedDataPath?.endsWith('/Index.noindex/SweetPad')) return config.projectPath;
}

// One subscription per running client, owned by its WorkspaceFolders feature. A shared client cannot be restarted
// for a single folder. Keep the user's explicit choice to disable SweetPad's automatic restarts.
module.exports = (client, vscode = require('./c-family-owner.js').vscodeFor('sourcekit'), debounce = 500) => {
	const { window, workspace } = vscode;
	const saved = new Set();
	let timer;
	let revision = 0;

	function owner(document) {
		if (!workspace.isTrusted || document?.languageId !== 'swift' || document.uri.scheme !== 'file') return;
		if (!vscode.extensions.getExtension('rscode.xcode')?.isActive) return;
		const [folder, other] = client.addedFolders;
		if (!folder || other || workspace.getWorkspaceFolder(document.uri)?.uri.fsPath !== folder.folder.fsPath) return;
		if (workspace.getConfiguration('sweetpad.build', document.uri).get('autoRestartSwiftLSP') === false) return;
		if (workspace.getConfiguration('sweetpad.buildServer', document.uri).get('provider', 'sweetpad') !== 'sweetpad') return;
		return folder;
	}

	async function refresh(turn, folder, document) {
		const api = vscode.extensions.getExtension('rscode.xcode')?.exports;
		if (!api?.targetsForFile) return;
		const container = await activeContainer(folder.folder.fsPath);
		if (turn !== revision) return;
		if (!container) return saved.clear();
		const current = await api.targetsForFile(document.uri.fsPath, container);
		if (!current.length) return;
		for (const file of saved) {
			if (turn !== revision) return;
			if (file === document.uri.fsPath) continue;
			const targets = await api.targetsForFile(file, container);
			if (!targets.length || targets.some(id => current.includes(id))) continue;
			if (turn !== revision || owner(document) !== folder || !client.isRunning()) return;
			saved.clear();
			await restartClient(vscode.commands, client, folder);
			return;
		}
	}

	function schedule() {
		const turn = ++revision;
		clearTimeout(timer);
		timer = undefined;
		if (!saved.size) return;
		let document = window.activeTextEditor?.document;
		const folder = owner(document);
		if (!folder) return;
		if (saved.size === 1 && saved.has(document.uri.fsPath)) {
			document = window.visibleTextEditors?.find(editor => editor.document !== document && owner(editor.document) === folder)?.document;
			if (!document) return;
		}
		timer = setTimeout(() => refresh(turn, folder, document).catch(error => {
			if (error.code !== 'ENOENT') console.warn('Swift: unable to refresh the saved dependency', error);
			if (turn === revision) saved.clear();
		}).finally(() => {
			if (turn === revision) timer = undefined;
		}), debounce);
	}

	const subscriptions = [
		workspace.onDidSaveTextDocument(document => {
			if (!owner(document)) return;
			saved.add(document.uri.fsPath);
			schedule();
		}),
		window.onDidChangeActiveTextEditor(schedule),
		workspace.onDidChangeTextDocument(event => {
			if (timer && event.document === window.activeTextEditor?.document) schedule();
		}),
	];
	return {
		dispose() {
			++revision;
			clearTimeout(timer);
			saved.clear();
			subscriptions.forEach(item => item.dispose());
		},
	};
};
