// swift-vscode starts sourcekit-lsp only in a folder with a marker, and SweetPad writes an Xcode project's
// buildServer.json with its first build. Until then no symbol of an SDK had a definition or a semantic token. This asks
// SweetPad for the file when the first Swift or Objective-C file of the project opens. `ensure` is SweetPad's own
// function, so its settings and its choice of the provider count.
'use strict';
const { dirname } = require('node:path');
const { disk, nearestMarker } = require('./c-family-owner.js');

const LANGUAGES = new Set(['swift', 'objective-c', 'objective-cpp']);

module.exports = (ensure, { workspaceState }, vscode = require('vscode'), files = disk) => {
	const { workspace } = vscode;
	const asked = new Set();
	// SweetPad looks its CLI up again only when the link in buildServer.json leads nowhere. An update of the app in place
	// keeps the old link alive, so it is renewed here.
	require('./sweetpad-cli.js')();

	async function opened({ languageId, uri }) {
		if (!workspace.isTrusted || !LANGUAGES.has(languageId) || uri.scheme !== 'file') return;
		const root = workspace.getWorkspaceFolder(uri)?.uri.fsPath;
		// A package or a compilation database serves its files already, and a build server of the user's stays.
		const served = () => ['flags', 'project'].includes(nearestMarker(dirname(uri.fsPath), root, files, new Map()));
		if (!root || asked.has(root) || served()) return;
		asked.add(root);
		const xcode = await vscode.extensions.getExtension('rscode.xcode')?.activate();
		const container = xcode?.containerPath?.();
		if (!container || workspace.getWorkspaceFolder(vscode.Uri.file(container))?.uri.fsPath !== root) {
			// The project may appear later, from `tuist generate` for one.
			asked.delete(root);
			return;
		}
		if (served()) return;
		await ensure({ workspaceRoot: root, xcworkspace: container, scheme: workspaceState.get('build.xcodeScheme'), workspaceState });
	}

	const open = document => opened(document).catch(error => console.warn('SweetPad: unable to set up the build server', error));
	const all = () => workspace.textDocuments.forEach(open);
	workspace.onDidOpenTextDocument(open);
	workspace.onDidGrantWorkspaceTrust(all);
	all();
};
