const vscode = require('vscode');

const STRINGS = 'rscode.xcstrings';
const ASSETS = 'rscode.xcassets';

exports.activate = context => {
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(STRINGS, { resolveCustomTextEditor: (document, panel) => resolveStrings(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.window.registerCustomEditorProvider(ASSETS, { resolveCustomTextEditor: (document, panel) => resolveAssets(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.commands.registerCommand('rscode.xcodeCatalogs.newAsset', uri => require('./new-asset').newAsset(uri)),
		vscode.commands.registerCommand('rscode.xcodeCatalogs.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
	);
};

function resolveStrings(context, document, panel) {
	// Loaded here, not at activation: nothing is parsed until a catalog opens.
	const { createStringsSession } = require('./session');
	const { page, makeNonce } = require('./html');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui')] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [uri('model.js'), uri('xcstrings.js')], styleUri: uri('xcstrings.css'), title: 'String Catalog', body: '' });
	const session = createStringsSession({
		getText: () => document.getText(),
		getVersion: () => document.version,
		post: message => void webview.postMessage(message),
		applyEdits: async (edits, version) => {
			if (document.version !== version) {
				return false;
			}
			const change = new vscode.WorkspaceEdit();
			for (const edit of edits) {
				change.replace(document.uri, new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)), edit.text);
			}
			return vscode.workspace.applyEdit(change);
		},
		showError: message => void vscode.window.showErrorMessage(message),
		openText: () => void vscode.commands.executeCommand('workbench.action.reopenTextEditor'),
	});
	const changes = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.uri.toString() === document.uri.toString()) {
			session.documentChanged();
		}
	});
	const messages = webview.onDidReceiveMessage(message => session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error))));
	panel.onDidDispose(() => {
		changes.dispose();
		messages.dispose();
	});
}

function resolveAssets(context, document, panel) {
	const { assetKind, safeFileName, FILE_EXTENSIONS } = require('./xcassets');
	const kind = assetKind(document.uri.path);
	if (!kind) {
		// Another Contents.json (a brand asset, an image stack) has no editor here.
		void vscode.commands.executeCommand('workbench.action.reopenTextEditor');
		return;
	}
	const { createAssetsSession } = require('./assets-session');
	const { page, makeNonce } = require('./html');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const setFolder = vscode.Uri.joinPath(document.uri, '..');
	webview.options = { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui'), setFolder] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [uri('assets.js')], styleUri: uri('assets.css'), title: 'Asset Catalog', body: '' });
	const session = createAssetsSession({
		kind,
		displayName: document.uri.path.split('/').at(-2)?.replace(/\.[^.]+$/, ''),
		getText: () => document.getText(),
		getVersion: () => document.version,
		post: message => void webview.postMessage(message),
		applyEdits: async (edits, version) => {
			if (document.version !== version) {
				return false;
			}
			const change = new vscode.WorkspaceEdit();
			for (const edit of edits) {
				change.replace(document.uri, new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)), edit.text);
			}
			return vscode.workspace.applyEdit(change);
		},
		showError: message => void vscode.window.showErrorMessage(message),
		openText: () => void vscode.commands.executeCommand('workbench.action.reopenTextEditor'),
		listFiles: async () => (await vscode.workspace.fs.readDirectory(setFolder)).map(([name]) => name),
		writeFile: async (name, bytes) => {
			// The name was chosen free a moment ago; a file that appeared since is never replaced.
			const target = vscode.Uri.joinPath(setFolder, safeFileName(name));
			if (await exists(target)) {
				throw new Error(`"${name}" already exists`);
			}
			await vscode.workspace.fs.writeFile(target, bytes);
		},
		pickFile: async () => {
			const [picked] = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Choose Image', filters: { Images: [...FILE_EXTENSIONS] } })) ?? [];
			if (!picked) {
				return undefined;
			}
			const { size } = await vscode.workspace.fs.stat(picked);
			if (size > 64 * 1024 * 1024) {
				throw new Error('The file is larger than 64 MB.');
			}
			return { name: picked.path.split('/').pop(), bytes: await vscode.workspace.fs.readFile(picked) };
		},
		fileUri: name => webview.asWebviewUri(vscode.Uri.joinPath(setFolder, name)).toString(),
	});
	const changes = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.uri.toString() === document.uri.toString()) {
			session.documentChanged();
		}
	});
	const messages = webview.onDidReceiveMessage(message => session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error))));
	panel.onDidDispose(() => {
		changes.dispose();
		messages.dispose();
	});
}

async function exists(uri) {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}
