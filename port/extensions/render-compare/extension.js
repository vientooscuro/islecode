'use strict';
// Render Compare: two pictures, two videos or two folders of them, side by side, swiped, blended and differenced,
// with the metrics a picture-quality report needs. The decoding and the metrics run in a helper process built with
// the user's Xcode (helper/*.swift, lib/helper-build.js), one per panel.
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { ComparePanel } = require('./lib/panel');
const { PairSession, VideoSession, FolderSession } = require('./lib/sessions');
const { HelperClient } = require('./lib/helper');
const { ensureHelper } = require('./lib/helper-build');
const { kindOf } = require('./lib/media');

const SELECTED_CONTEXT = 'rscode.renderCompare.selected';

function activate(context) {
	let selected;
	const panels = new Set();

	async function startHelper({ onExit }) {
		const storageDir = context.globalStorageUri.fsPath;
		const sourceDir = path.join(context.extensionUri.fsPath, 'helper');
		const binary = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Window, title: 'Render Compare: Preparing the Helper' },
			() => ensureHelper({ sourceDir, storageDir }),
		);
		const client = new HelperClient({ command: binary, onExit });
		await client.start();
		return client;
	}

	async function save(markdown) {
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
		const target = await vscode.window.showSaveDialog({
			defaultUri: folder ? vscode.Uri.joinPath(folder, 'render-compare-summary.md') : undefined,
			filters: { Markdown: ['md'] },
			saveLabel: 'Export Summary',
		});
		if (!target) return;
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(markdown));
		vscode.window.setStatusBarMessage(`Render Compare: summary saved to ${path.basename(target.fsPath)}`, 5000);
	}

	function open(title, createSession) {
		const panel = new ComparePanel({ vscode, context, title, createSession, startHelper, onDispose: item => panels.delete(item) });
		panels.add(panel);
		return panel;
	}

	/** Opens the panel for two paths: two pictures, two videos or two folders. */
	async function compare(a, b) {
		if (process.platform !== 'darwin') {
			void vscode.window.showErrorMessage('Render Compare needs macOS with Xcode: it decodes with ImageIO and AVFoundation.');
			return;
		}
		if (!a || !b) return;
		let statA, statB;
		try {
			[statA, statB] = await Promise.all([fs.promises.stat(a), fs.promises.stat(b)]);
		} catch (error) {
			void vscode.window.showErrorMessage(`Render Compare: ${error.code === 'ENOENT' ? `${error.path ?? 'a path'} does not exist.` : error.message}`);
			return;
		}
		const title = `${path.basename(a)} ↔ ${path.basename(b)}`;
		if (statA.isDirectory() && statB.isDirectory()) {
			return open(title, options => new FolderSession({ ...options, a, b, save, openPair: (x, y) => compare(x, y) }));
		}
		const kind = statA.isFile() && statB.isFile() && kindOf(a) === kindOf(b) ? kindOf(a) : undefined;
		if (kind === 'image') return open(title, options => new PairSession({ ...options, a, b }));
		if (kind === 'video') return open(title, options => new VideoSession({ ...options, a, b }));
		void vscode.window.showErrorMessage('Render Compare compares two pictures, two videos or two folders.');
	}

	/** A path from a command argument: a Uri, a file Uri string or a path, relative ones from the first workspace folder. */
	function toPath(value) {
		if (!value) return undefined;
		if (typeof value === 'object' && typeof value.fsPath === 'string') return value.scheme && value.scheme !== 'file' ? undefined : value.fsPath;
		if (typeof value !== 'string') return undefined;
		if (value.startsWith('file:')) return vscode.Uri.parse(value).fsPath;
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		return path.isAbsolute(value) ? value : root ? path.join(root, value) : undefined;
	}

	async function pick(label) {
		const result = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: false, openLabel: label, title: `Render Compare: ${label}` });
		return result?.[0]?.fsPath;
	}

	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.renderCompare.selectForCompare', async uri => {
			const file = toPath(uri);
			if (!file) return;
			selected = file;
			await vscode.commands.executeCommand('setContext', SELECTED_CONTEXT, true);
		}),
		vscode.commands.registerCommand('rscode.renderCompare.compareWithSelected', async uri => {
			const file = toPath(uri);
			if (selected && file) await compare(selected, file);
		}),
		vscode.commands.registerCommand('rscode.renderCompare.compareSelected', async (uri, uris) => {
			const files = Array.isArray(uris) ? uris.map(toPath).filter(Boolean) : [];
			if (files.length === 2) {
				await compare(files[0], files[1]);
				return;
			}
			void vscode.window.showErrorMessage('Select two pictures, two videos or two folders to compare.');
		}),
		vscode.commands.registerCommand('rscode.renderCompare.compare', async () => {
			const a = await pick('Choose A (the Reference)');
			const b = a && (await pick('Choose B (to Compare with A)'));
			if (a && b) await compare(a, b);
		}),
		vscode.commands.registerCommand('rscode.renderCompare.comparePaths', async (a, b) => {
			const first = toPath(a), second = toPath(b);
			if (!first || !second) {
				void vscode.window.showErrorMessage('Render Compare: Compare Paths takes two paths, absolute or relative to the workspace folder.');
				return;
			}
			await compare(first, second);
		}),
		vscode.window.registerUriHandler({
			handleUri(uri) {
				if (uri.path !== '/compare') return;
				const query = new URLSearchParams(uri.query);
				const a = query.get('a'), b = query.get('b');
				// A link may come from anywhere: only absolute paths, nothing resolved against the workspace.
				if (a && b && path.isAbsolute(a) && path.isAbsolute(b)) void compare(a, b);
			},
		}),
		{ dispose: () => [...panels].forEach(panel => panel.panel.dispose()) },
	);
	return { compare: async (a, b) => void (await compare(toPath(a), toPath(b))) };
}

function deactivate() {}

module.exports = { activate, deactivate };
