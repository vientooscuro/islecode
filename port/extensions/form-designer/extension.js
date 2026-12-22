'use strict';
// The Form Designer: one custom editor for the forms of C++Builder (.dfm, .fmx), Qt (.ui), JavaFX (.fxml), Swing (.form of
// IntelliJ IDEA), Windows Forms (.Designer.cs) and Avalonia (.axaml). It edits text, so it runs the same on every system.
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.formDesigner';
// The files that open as text unless the user asks for the designer: code, and XAML that is also themes and styles.
const TEXT_TYPE = 'rscode.formDesigner.text';
const TEXT_FORM = /\.(?:axaml|designer\.cs)$/i;
const FORM = /\.(?:dfm|fmx|ui|fxml|form|axaml|designer\.cs)$/i;

exports.activate = context => {
	context.subscriptions.push(
		...[VIEW_TYPE, TEXT_TYPE].map(type => vscode.window.registerCustomEditorProvider(type, { resolveCustomTextEditor: (document, panel) => resolve(context, document, panel) }, { supportsMultipleEditorsPerDocument: false })),
		vscode.commands.registerCommand('rscode.formDesigner.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
		vscode.commands.registerCommand('rscode.formDesigner.open', uri => open(uri)),
		vscode.commands.registerCommand('rscode.formDesigner.newForm', uri => require('./new-form').create(uri)),
	);
};

/** The form of the file chosen: itself, or the one beside a code file. */
async function open(uri) {
	const from = uri ?? vscode.window.activeTextEditor?.document.uri;
	if (!from) return;
	const target = await formOf(from);
	if (!target) return void vscode.window.showInformationMessage('There is no form beside this file.');
	await vscode.commands.executeCommand('vscode.openWith', target, TEXT_FORM.test(target.path) ? TEXT_TYPE : VIEW_TYPE);
}
async function formOf(uri) {
	if (FORM.test(uri.path)) return uri;
	if (uri.path.endsWith('.axaml.cs')) return uri.with({ path: uri.path.slice(0, -3) });
	const stem = uri.path.replace(/\.[^./]+$/, '');
	for (const ext of uri.path.endsWith('.cs') ? ['Designer.cs', 'designer.cs'] : ['dfm', 'fmx', 'ui', 'fxml', 'form']) {
		const candidate = uri.with({ path: `${stem}.${ext}` });
		try { await vscode.workspace.fs.stat(candidate); return candidate; } catch { /* the next name */ }
	}
	return undefined;
}

function resolve(context, document, panel) {
	const { createSession } = require('./session');
	const { page, makeNonce } = require('../xcode-storyboard/html');
	const files = require('./files');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui')] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [uri('draw.js'), uri('inspector.js'), uri('designer.js')], styleUri: uri('designer.css'), title: 'Form Designer' });
	const settings = () => vscode.workspace.getConfiguration('rscode.formDesigner');
	const session = createSession({
		path: document.uri.path,
		getText: () => document.getText(),
		getVersion: () => document.version,
		post: message => void webview.postMessage(message),
		apply: (edits, code, version, sources) => files.apply(document, edits, code, version, sources),
		loadCode: form => files.loadCode(document.uri, form),
		loadBases: (form, classes) => files.loadBases(document.uri, form, classes),
		standIns: () => settings().get('standIns', {}),
		setStandIn: (cls, look) => { const next = { ...settings().get('standIns', {}) }; if (look) next[cls] = look; else delete next[cls]; return settings().update('standIns', next, vscode.ConfigurationTarget.Global); },
		openCode: (path, offset) => files.show(document.uri, path, offset),
		openText: () => void vscode.commands.executeCommand('workbench.action.reopenTextEditor'),
		showInfo: message => void vscode.window.showInformationMessage(message),
	});
	const subscriptions = [
		vscode.workspace.onDidChangeTextDocument(event => { if (event.document.uri.toString() === document.uri.toString()) session.documentChanged(); }),
		vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('rscode.formDesigner.standIns')) session.refresh(); }),
		webview.onDidReceiveMessage(message => session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error)))),
	];
	panel.onDidDispose(() => { session.dispose(); for (const item of subscriptions) item.dispose(); });
}
