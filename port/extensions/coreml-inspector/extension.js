'use strict';
// Core ML Inspector: a read-only editor for .mlmodel files, .mlpackage and .mlmodelc folders, and the Core ML Models
// view. Nothing native is made until an editor runs Load, Compute Plan or Measure Latency.
const path = require('node:path');
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.coremlInspector.editor';
const lib = name => require(`./lib/${name}`);

let native;

function nativeServices(context) {
	native ??= new (lib('native').NativeServices)({
		extensionPath: context.extensionUri.fsPath,
		storagePath: context.globalStorageUri.fsPath,
		cacheLimitBytes: () => Math.max(64, Number(config().get('compiledCacheLimit', 2048)) || 2048) * 1024 * 1024,
	});
	return native;
}

const config = () => vscode.workspace.getConfiguration('rscode.coremlInspector');

/** Why Load, Compute Plan and Measure Latency cannot run in this window, or undefined. */
function nativeReason() {
	if (process.platform !== 'darwin') return 'Loading and measuring a model needs Core ML, which only macOS has. What the files say is shown.';
	if (vscode.env.remoteName) return 'Loading and measuring a model runs on this Mac, and this window is a remote one.';
	if (vscode.workspace.isTrusted === false) return 'Loading and measuring a model compiles it and runs Core ML on it; trust this workspace to allow that.';
	return undefined;
}

function resolveEditor(context, uri, panel) {
	const { InspectorSession } = lib('session');
	const { page, makeNonce } = lib('page');
	const webview = panel.webview;
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	webview.options = { enableScripts: true, localResourceRoots: [folder] };
	const asset = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, formatUri: asset('format.js'), scriptUri: asset('inspector.js'), styleUri: asset('inspector.css') });
	const session = new InspectorSession({
		file: uri.fsPath,
		post: message => void webview.postMessage(message),
		services: {
			inspect: file => lib('inspect').inspect(file),
			nativeReason,
			iterations: () => lib('session').clampIterations(config().get('latencyIterations', 50), 50),
			compiled: (report, options) => nativeServices(context).compiled(report, options),
			request: (method, params, options) => nativeServices(context).request(method, params, options),
			reveal: relative => {
				const root = lib('inspect').locate(uri.fsPath)?.root;
				const target = root && path.resolve(root, relative);
				if (target && (target === root || target.startsWith(root + path.sep))) {
					void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
				}
			},
		},
	});
	const subscriptions = [
		webview.onDidReceiveMessage(message => session.onMessage(message).catch(error => vscode.window.showErrorMessage(String(error?.message ?? error)))),
		panel.onDidChangeViewState(() => {
			if (!panel.visible) session.hidden();
		}),
	];
	panel.onDidDispose(() => {
		session.dispose();
		subscriptions.forEach(item => item.dispose());
	});
}

/** The URI the editor opens for an Explorer selection: the model file, the package's manifest, the compiled data. */
async function editorUri(target) {
	const uri = target instanceof vscode.Uri ? target : target?.resourceUri instanceof vscode.Uri ? target.resourceUri : vscode.window.activeTextEditor?.document.uri;
	if (!uri || uri.scheme !== 'file') return undefined;
	const { locate, resolveCompiled, editorFile } = lib('inspect');
	const model = locate(uri.fsPath);
	return model ? vscode.Uri.file(editorFile(await resolveCompiled(model))) : undefined;
}

exports.activate = context => {
	let view;
	const models = () => {
		if (!view) {
			const { ModelsView, VIEW } = lib('models-view');
			view = new ModelsView({ vscode, context, viewType: VIEW_TYPE, excludes: () => config().get('exclude', lib('discover').DEFAULT_EXCLUDES) });
			const tree = vscode.window.createTreeView(VIEW, { treeDataProvider: view, showCollapseAll: false });
			context.subscriptions.push(tree, view.attach(tree), view);
		}
		return view;
	};
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(VIEW_TYPE, {
			openCustomDocument: uri => ({ uri, dispose() {} }),
			resolveCustomEditor: (document, panel) => resolveEditor(context, document.uri, panel),
		}, { supportsMultipleEditorsPerDocument: true }),
		vscode.commands.registerCommand('rscode.coremlInspector.open', async target => {
			const uri = await editorUri(target);
			if (!uri) {
				void vscode.window.showWarningMessage('Select a .mlmodel file, a .mlpackage or a .mlmodelc folder.');
				return;
			}
			await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
		}),
		vscode.commands.registerCommand('rscode.coremlInspector.refreshModels', () => models().refresh()),
		vscode.commands.registerCommand('rscode.coremlInspector.sortModels', async () => {
			const { ORDERS } = lib('discover');
			const view = models();
			const pick = await vscode.window.showQuickPick(Object.entries(ORDERS).map(([id, order]) => ({ id, label: order.label, description: id === view.order ? 'Current' : undefined })), { placeHolder: 'Sort Core ML models by' });
			if (pick) view.setOrder(pick.id);
		}),
		{ dispose: () => native?.dispose() },
	);
	if (process.platform === 'darwin') {
		context.subscriptions.push(vscode.commands.registerCommand('rscode.coremlInspector.clearCache', async () => {
			await nativeServices(context).clearCache();
			void vscode.window.showInformationMessage('The compiled copies of Core ML models were removed.');
		}));
	}
	models();
};

exports.deactivate = () => {
	native?.dispose();
	native = undefined;
};

exports.VIEW_TYPE = VIEW_TYPE;
