// Tells a SweetPad build server about the changes it misses. It prepares a target again only when the target's own files
// or the project change, so a saved change in a module never reached the files that import it. Its prepare also compares
// against the time of bsp.json: a newer one makes every target due. sourcekit-lsp asks for a prepare when a file changes
// and believes the answer, so it hears of the change again after bsp.json. That takes a prepare, not a new server.
// Three changes need a new client, as sourcekit-lsp ties no target to them: a new file in a synchronized folder, which
// the server lists only when it reads the project, a header of another module, and an .xcconfig. The client replays open
// documents, dirty ones too.
'use strict';
const fs = require('node:fs/promises');
const { basename, dirname, extname, join } = require('node:path');
const { restartClient } = require('./swift-restart.js');
const { configPath, serverConfig } = require('./sweetpad-config.js');

const WATCHED = '**/*.{swift,h,hh,hpp,modulemap,xcconfig}';
const GENERATED = /\/(\.build|\.git|build|DerivedData|SourcePackages|Index\.noindex)\//;
const SOURCES = ['.m', '.mm', '.c', '.cc', '.cpp'];
// LSP's FileChangeType.
const CREATED = 1, CHANGED = 2, DELETED = 3;
// A branch switch: looking up each file costs more than one prepare.
const MANY = 50;

/** Files a client was already restarted for. A save through a rename reports the file as created each time. */
const listed = new WeakMap();

// One subscription per running client, owned by its WorkspaceFolders feature.
module.exports = (client, vscode = require('./c-family-owner.js').vscodeFor('sourcekit'), debounce = 500) => {
	const { window, workspace } = vscode;
	/** The changes no other module was told about yet: path to change type. */
	const pending = new Map();
	let timer;
	let revision = 0;
	if (!listed.has(client)) listed.set(client, new Set());

	const folderOf = uri => {
		const root = workspace.getWorkspaceFolder(uri)?.uri.fsPath;
		return client.addedFolders.find(folder => folder.folder.fsPath === root);
	};

	const shownDocuments = () => [window.activeTextEditor, ...window.visibleTextEditors ?? []].map(editor => editor?.document);

	function owner(document) {
		if (!workspace.isTrusted || document?.languageId !== 'swift' || document.uri.scheme !== 'file') return;
		if (!vscode.extensions.getExtension('rscode.xcode')?.isActive) return;
		if (workspace.getConfiguration('sweetpad.buildServer', document.uri).get('provider', 'sweetpad') !== 'sweetpad') return;
		return folderOf(document.uri);
	}

	/** What the changes need for the document's target: nothing, `touch` or `restart`. */
	async function need(files, document, container, api, isCurrent) {
		const { targets: current } = await api.membership(document.uri.fsPath, container);
		// Not in the project: a package's file, which the server follows by itself, or a script.
		if (!current.length) return;
		if (files.length > MANY) return files.some(([, type]) => type !== CHANGED) ? 'restart' : 'touch';
		const isOther = targets => targets.length > 0 && !targets.some(id => current.includes(id));
		let result;
		for (const [path, type] of files) {
			if (!isCurrent()) return;
			const extension = extname(path);
			if (extension === '.xcconfig') return 'restart';
			let { members, synced } = await api.membership(path, container);
			if (extension === '.swift') {
				if (synced && type === CREATED && !listed.get(client).has(path)) return 'restart';
				if (synced && type === DELETED && isOther(members)) return 'restart';
				if (isOther(members)) result = 'touch';
				continue;
			}
			// A static library's header is in no build phase. Its source file is.
			for (const source of SOURCES) {
				if (members.length) break;
				({ members } = await api.membership(join(dirname(path), basename(path, extension) + source), container));
			}
			if (isOther(members)) return 'restart';
		}
		return result;
	}

	async function refresh(turn, folder, document) {
		const api = vscode.extensions.getExtension('rscode.xcode')?.exports;
		if (!api?.membership) return;
		const root = folder.folder.fsPath;
		const config = await serverConfig(root);
		const isCurrent = () => turn === revision && owner(document) === folder && client.isRunning();
		if (!isCurrent()) return;
		if (!config?.derivedDataPath?.endsWith('/Index.noindex/SweetPad')) return pending.clear();
		const files = [...pending].filter(([path]) => folderOf(vscode.Uri.file(path)) === folder);
		const action = files.length ? await need(files, document, config.projectPath, api, isCurrent) : undefined;
		if (!action || !isCurrent()) return;
		files.forEach(([path]) => pending.delete(path));
		// Keep the user's explicit choice to disable SweetPad's restarts. A client of several folders has no restart of its own.
		const canRestart = client.addedFolders.length === 1 && workspace.getConfiguration('sweetpad.build', document.uri).get('autoRestartSwiftLSP') !== false;
		if (action === 'restart' && canRestart) {
			files.forEach(([path]) => listed.get(client).add(path));
			await restartClient(vscode.commands, client, folder);
			return;
		}
		const now = new Date();
		await fs.utimes(configPath(root), now, now);
		// The changed files make their importers due. A due target is prepared with the next request for it, and an idle
		// editor sends none: the files on screen are named too, so their errors go without a key press.
		const changes = new Map(files.filter(([path]) => path.endsWith('.swift')));
		if (!changes.size) return;
		for (const shown of shownDocuments()) {
			if (owner(shown) === folder && !changes.has(shown.uri.fsPath)) changes.set(shown.uri.fsPath, CHANGED);
		}
		await client.sendNotification('workspace/didChangeWatchedFiles', {
			changes: [...changes].map(([path, type]) => ({ uri: vscode.Uri.file(path).toString(), type })),
		});
	}

	function schedule() {
		const turn = ++revision;
		clearTimeout(timer);
		timer = undefined;
		if (!pending.size) return;
		// The changed file is often the active one, with the file that uses it beside.
		const document = shownDocuments().find(document => owner(document) && !(pending.size === 1 && pending.get(document.uri.fsPath) === CHANGED));
		if (!document) return;
		const folder = owner(document);
		timer = setTimeout(() => refresh(turn, folder, document).catch(error => {
			if (error.code !== 'ENOENT') console.warn('Swift: unable to refresh the changed files', error);
			if (turn === revision) pending.clear();
		}).finally(() => {
			if (turn === revision) timer = undefined;
		}), debounce);
	}

	const watcher = workspace.createFileSystemWatcher(WATCHED);
	const changed = type => uri => {
		const folder = workspace.isTrusted && folderOf(uri);
		if (!folder || GENERATED.test(uri.fsPath.slice(folder.folder.fsPath.length))) return;
		// Created, then written: still a new file.
		if (!(type === CHANGED && pending.get(uri.fsPath) === CREATED)) pending.set(uri.fsPath, type);
		schedule();
	};
	const subscriptions = [
		watcher,
		watcher.onDidCreate(changed(CREATED)),
		watcher.onDidChange(changed(CHANGED)),
		watcher.onDidDelete(changed(DELETED)),
		window.onDidChangeActiveTextEditor(schedule),
		workspace.onDidChangeTextDocument(event => {
			if (timer && event.document === window.activeTextEditor?.document) schedule();
		}),
	];
	return {
		dispose() {
			++revision;
			clearTimeout(timer);
			pending.clear();
			subscriptions.forEach(item => item.dispose());
		},
	};
};
