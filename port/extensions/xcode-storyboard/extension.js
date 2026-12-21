'use strict';
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.storyboard';
const mac = process.platform === 'darwin';

exports.activate = context => {
	const problems = require('./problems');
	context.subscriptions.push(
		problems.register(context),
		vscode.commands.registerCommand('rscode.xcodeStoryboard.newStoryboard', uri => require('./new-document').create(uri, 'storyboard')),
		vscode.commands.registerCommand('rscode.xcodeStoryboard.newXib', uri => require('./new-document').create(uri, 'xib')),
		vscode.window.registerCustomEditorProvider(VIEW_TYPE, { resolveCustomTextEditor: (document, panel) => resolve(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.commands.registerCommand('rscode.xcodeStoryboard.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
	);
	if (mac) context.subscriptions.push(vscode.commands.registerCommand('rscode.xcodeStoryboard.validate', uri => problems.validate(context, uri)));
};

function resolve(context, document, panel) {
	// Loaded here, not at activation: nothing is parsed until a document opens.
	const { createSession } = require('./session');
	const { page, makeNonce } = require('./html');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui')] };
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUris: [uri('layout.js'), uri('guides.js'), uri('library.js'), uri('controls.js'), uri('runtime.js'), uri('connections.js'), uri('constraints.js'), uri('main-menu.js'), uri('canvas.js'), uri('storyboard.js')], styleUri: uri('storyboard.css'), title: 'Storyboard' });
	const assets = require('./lib/assets').createAssetLoader({
		root: vscode.workspace.getWorkspaceFolder?.(document.uri)?.uri, document: document.uri,
		isTrusted: () => vscode.workspace.isTrusted,
	});
	const symbols = require('./lib/symbols').createSymbolLoader(() => vscode.workspace.isTrusted);
	const session = createSession({
		loadAssets: async request => {
			const [catalog, masks] = await Promise.all([assets.load(request), symbols.load(request.symbols)]);
			return { ...catalog, symbols: masks };
		},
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
		render: mac ? options => renderOn(context, document, options) : undefined,
		validate: mac ? text => validateText(context, document, text) : undefined,
		inspectables: async (name, signal) => vscode.workspace.isTrusted ? require('./code').inspectables(name, document.uri, signal) : [],
		classSource: className => require('./code').classSource(className),
		gotoCode: (className, member) => require('./code').gotoCode(className, member),
		applyAll: async (docEdits, codeEdits, version, sources) => {
			if (document.version !== version) {
				return false;
			}
			return require('./code').applyAll(document, docEdits, codeEdits, sources);
		},
		showInfo: message => void vscode.window.showInformationMessage(message),
		showError: message => void vscode.window.showErrorMessage(message),
		openText: () => void vscode.commands.executeCommand('workbench.action.reopenTextEditor'),
		reveal: (start, end) => void vscode.commands.executeCommand('vscode.openWith', document.uri, 'default', { selection: new vscode.Range(document.positionAt(start), document.positionAt(end)), viewColumn: vscode.ViewColumn.Beside }),
	});
	const changes = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.uri.toString() === document.uri.toString()) {
			session.documentChanged();
		}
	});
	const invalidate = () => {
		assets.invalidate();
		session.refreshAssets();
	};
	const trusted = vscode.workspace.onDidGrantWorkspaceTrust?.(() => { invalidate(); session.refreshClasses(); });
	const saved = vscode.workspace.onDidSaveTextDocument?.(file => {
		if (/\.(swift|h|m|mm)$/i.test(file.uri.path)) session.refreshClasses();
		if (/\.xcassets\/.*\/Contents\.json$/i.test(file.uri.path)) invalidate();
	});
	const messages = webview.onDidReceiveMessage(message => session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error))));
	panel.onDidDispose(() => {
		trusted?.dispose();
		saved?.dispose();
		session.dispose();
		assets.dispose();
		symbols.dispose();
		changes.dispose();
		messages.dispose();
	});
}

let idleTimer;

// Rendering runs Xcode's tools and a simulator, so it needs a trusted workspace; the simulator is shut down when idle.
async function validateText(context, document, text) {
	return require('./problems').compileIssues(context, document, text);
}

async function renderOn(context, document, options) {
	if (!vscode.workspace.isTrusted) {
		throw new Error('Rendering runs Xcode tools. Trust this workspace to use it.');
	}
	const path = require('node:path');
	const { render } = require('./lib/renderhost');
	const simulator = require('./lib/simulator');
	clearTimeout(idleTimer);
	const result = await render({ ...options, fileName: path.basename(document.uri.path), root: path.join(context.globalStorageUri.fsPath, 'render') });
	idleTimer = setTimeout(() => void simulator.shutdown(result.udid), 5 * 60 * 1000);
	idleTimer.unref?.();
	return result;
}
