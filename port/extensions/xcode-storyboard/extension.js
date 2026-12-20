'use strict';
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.storyboard';

exports.activate = context => {
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(VIEW_TYPE, { resolveCustomTextEditor: (document, panel) => resolve(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.commands.registerCommand('rscode.xcodeStoryboard.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
	);
};

function resolve(context, document, panel) {
	// Loaded here, not at activation: nothing is parsed until a document opens.
	const { createSession } = require('./session');
	const { page, makeNonce } = require('./html');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [uri('canvas.js'), uri('storyboard.js')], styleUri: uri('storyboard.css'), title: 'Storyboard' });
	const session = createSession({
		getText: () => document.getText(),
		getVersion: () => document.version,
		post: message => void webview.postMessage(message),
		applyEdits: async (edits, version) => {
			if (document.version !== version) {
				return false;
			}
			const change = new vscode.WorkspaceEdit();
			for (const item of edits) {
				change.replace(document.uri, new vscode.Range(document.positionAt(item.start), document.positionAt(item.end)), item.text);
			}
			return vscode.workspace.applyEdit(change);
		},
		showError: message => void vscode.window.showErrorMessage(message),
		openText: () => void vscode.commands.executeCommand('workbench.action.reopenTextEditor'),
		reveal: (start, end) => void vscode.commands.executeCommand('vscode.openWith', document.uri, 'default', { selection: new vscode.Range(document.positionAt(start), document.positionAt(end)), viewColumn: vscode.ViewColumn.Beside }),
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
