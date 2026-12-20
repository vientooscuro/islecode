const vscode = require('vscode');

const STRINGS = 'rscode.xcstrings';

exports.activate = context => {
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(STRINGS, { resolveCustomTextEditor: (document, panel) => resolveStrings(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.commands.registerCommand('rscode.xcodeCatalogs.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
	);
};

function resolveStrings(context, document, panel) {
	// Loaded here, not at activation: nothing is parsed until a catalog opens.
	const { createStringsSession } = require('./session');
	const { page, makeNonce } = require('./html');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder] };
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
