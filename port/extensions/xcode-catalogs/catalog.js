'use strict';
// A catalog can be a PBX file reference even without a root Contents.json.
// Never synthesize a document just to open the browser.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { makeNonce, page } = require('./html');
const { insideWorkspace } = require('../xcode/lib/safe');

const panels = new Map();

async function localRoot(folder) {
	if (!vscode.workspace.isTrusted || folder?.scheme !== 'file' || folder.authority || !/\.xcassets$/i.test(folder.path)) return;
	const root = vscode.workspace.getWorkspaceFolder(folder)?.uri;
	if (root?.scheme !== 'file' || !await insideWorkspace(folder.fsPath, [root.fsPath])) return;
	return root.fsPath;
}

async function openCatalog(context, uri) {
	try {
		const root = await localRoot(uri);
		if (!root) throw new Error('Open this asset catalog in a trusted local workspace.');
		const contents = vscode.Uri.joinPath(uri, 'Contents.json');
		const info = await fs.lstat(contents.fsPath).catch(error => {
			if (error.code !== 'ENOENT') throw error;
		});
		if (info) {
			if (!info.isFile() || !await insideWorkspace(contents.fsPath, [root])) throw new Error('The catalog metadata is not a local file.');
			return await vscode.commands.executeCommand('vscode.openWith', contents, 'rscode.xcassets');
		}
		const key = uri.toString();
		if (panels.has(key)) return panels.get(key).reveal();
		const panel = vscode.window.createWebviewPanel('rscode.xcodeCatalogs.browser', path.basename(uri.path), vscode.ViewColumn.Active, {});
		panels.set(key, panel);
		panel.onDidDispose(() => panels.delete(key));
		resolveCatalog(context, uri, panel);
	} catch (error) {
		void vscode.window.showErrorMessage(error.message);
	}
}

function resolveCatalog(context, folder, panel, document) {
	const webview = panel.webview;
	const pageFolder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const roots = [pageFolder, vscode.Uri.joinPath(pageFolder, '..', '..', 'xcode', 'webview', 'ui')];
	webview.options = { enableScripts: true, localResourceRoots: roots };
	const resource = name => webview.asWebviewUri(vscode.Uri.joinPath(pageFolder, name)).toString();
	const name = path.basename(folder.path).replace(/\.xcassets$/i, '');
	let disposed = false;
	let resourcesEnabled = false;
	let generation = 0;
	let indexing, previews, root;
	let entries = [];
	let dirty = false;
	const post = message => { if (!disposed) void webview.postMessage(message); };
	const problem = message => post({ type: 'error', generation, message, text: Boolean(document) });

	async function refresh() {
		dirty = false;
		indexing?.abort();
		previews?.abort();
		const ticket = ++generation;
		indexing = new AbortController();
		entries = [];
		root = undefined;
		post({ type: 'loading', generation, name, text: Boolean(document) });
		try {
			const workspace = await localRoot(folder);
			if (disposed || generation !== ticket) return;
			if (!workspace) return problem('Open this catalog in a trusted local workspace to browse its assets.');
			const result = await require('./catalog-index').indexCatalog(folder.fsPath, workspace, indexing.signal);
			if (disposed || generation !== ticket) return;
			if (!resourcesEnabled) {
				webview.options = { enableScripts: true, localResourceRoots: [...roots, folder] };
				resourcesEnabled = true;
			}
			root = workspace;
			entries = result.entries;
			post({ type: 'catalog', generation, name, truncated: result.truncated, text: Boolean(document),
				entries: entries.map(({ name, group, kind }, index) => ({ index, name, group, kind })) });
		} catch {
			if (generation === ticket) problem('Could not read this catalog. Check that the folder is still available.');
		}
	}

	const validIndex = value => Number.isInteger(value) && value >= 0 && value < entries.length;
	async function showPreviews(indices, ticket, request) {
		if (!Array.isArray(indices) || indices.length > 36 || !indices.every(validIndex) || !Number.isSafeInteger(request)) return;
		previews?.abort();
		previews = new AbortController();
		const { signal } = previews;
		const queue = [...new Set(indices)];
		const { previewOf } = require('./catalog-index');
		async function worker() {
			while (queue.length && !signal.aborted) {
				const index = queue.shift();
				const preview = await previewOf(entries[index], root, signal).catch(() => ({ error: 'Preview unavailable' }));
				if (signal.aborted || ticket !== generation) return;
				const { light, dark, error, count } = preview;
				const image = preview.image && webview.asWebviewUri(vscode.Uri.file(preview.image)).toString();
				post({ type: 'preview', generation, request, index, image, light, dark, error, count });
			}
		}
		await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, worker));
	}

	async function receive(message) {
		if (disposed || !message) return;
		if (message.type === 'ready' || message.type === 'refresh') return refresh();
		if (message.type === 'openText' && document) return vscode.commands.executeCommand('workbench.action.reopenTextEditor');
		if (!root || message.generation !== generation) return;
		if (message.type === 'previews') return showPreviews(message.indices, generation, message.request);
		if (message.type === 'newAsset') {
			await vscode.commands.executeCommand('rscode.xcodeCatalogs.newAsset', folder);
			if (!disposed) return refresh();
		}
		if (message.type === 'open' && validIndex(message.index)) {
			const entry = entries[message.index];
			await require('./catalog-index').validateEntry(entry, root, indexing.signal);
			if (message.generation !== generation || disposed) return;
			return vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(entry.file), entry.kind === 'other' ? 'default' : 'rscode.xcassets');
		}
	}

	const listeners = [
		webview.onDidReceiveMessage(message => receive(message).catch(error => { if (!disposed) void vscode.window.showErrorMessage(error.message); })),
		vscode.workspace.onDidGrantWorkspaceTrust?.(refresh),
		vscode.workspace.onDidSaveTextDocument?.(file => {
			if (file.uri.scheme === folder.scheme && file.uri.path.startsWith(folder.path + '/')) {
				if (panel.visible) void refresh();
				else dirty = true;
			}
		}),
		panel.onDidChangeViewState?.(() => { if (dirty && panel.visible) void refresh(); }),
	];
	panel.onDidDispose(() => {
		disposed = true;
		indexing?.abort();
		previews?.abort();
		for (const listener of listeners) listener?.dispose();
	});
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [resource('catalog.js')],
		styleUri: resource('catalog.css'), title: 'Asset Catalog', body: '' });
}

module.exports = { resolveCatalog, openCatalog };
