'use strict';
// The custom editor of one `contents` file: the webview, the session that answers it, and the host calls the session needs.
const vscode = require('vscode');
const { createSession } = require('./lib/session');
const { page, makeNonce } = require('./lib/html');

/** Open editors by document URI, for the commands that work on the editor in front. */
const editors = new Map();

function resolve(context, document, panel) {
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui')] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: ['common.js', 'table.js', 'graph.js', 'main.js'].map(uri), styleUri: uri('editor.css'), title: 'Core Data Model' });
	const key = document.uri.toString();
	const session = createSession({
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
		ask: (text, buttons) => vscode.window.showInformationMessage(text, { modal: true }, ...buttons),
		showUsages: usage => require('./commands').showUsages(usage),
		run: (command, version) => require('./commands').fromPage(context, document.uri, command, version),
	});
	const refreshVersions = async () => {
		const info = await require('./commands').versionInfo(document.uri);
		void webview.postMessage({ type: 'versions', ...info });
	};
	editors.set(key, { session, document, panel, refreshVersions });
	const changes = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.uri.toString() === key) {
			require('./commands').clearDiagnostics(document.uri);
			session.documentChanged();
		}
	});
	const messages = webview.onDidReceiveMessage(message => {
		if (message?.type === 'ready') {
			refreshVersions().catch(() => {});
		}
		return session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error)));
	});
	panel.onDidDispose(() => {
		changes.dispose();
		messages.dispose();
		editors.delete(key);
	});
}

module.exports = { resolve, editors };
