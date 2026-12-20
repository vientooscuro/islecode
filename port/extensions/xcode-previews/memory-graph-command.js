'use strict';
const vscode = require('vscode');
const { page, makeNonce } = require('./lib/page');
const graph = require('./lib/memory-graph');

let active;
let panel;

function run(context, api) {
	if (!active) {
		const controller = new AbortController();
		active = { controller, work: open(context, api, controller).finally(() => { active = undefined; }) };
	}
	return active.work;
}

async function open(context, api, controller) {
	const { signal } = controller;
	const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
	const wait = promise => Promise.race([promise, cancelled]);
	try {
		if (vscode.env?.remoteName) {
			vscode.window.showErrorMessage('Open a memory graph in a local macOS window.');
			return;
		}
		if (!(await wait(api.requireTrust())) || signal.aborted) return;
		// Command arguments and messages from the page must never select a file.
		const files = await wait(vscode.window.showOpenDialog({
			title: 'Open Memory Graph', filters: { 'Xcode Memory Graph': ['memgraph'] },
			canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
		}));
		if (files?.length !== 1 || signal.aborted || !vscode.workspace.isTrusted) return;
		const model = await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification, title: 'Reading the memory graph...', cancellable: true,
		}, async (_, token) => {
			const cancel = token.onCancellationRequested(() => controller.abort());
			try {
				if (token.isCancellationRequested) controller.abort();
				return await graph.readMemoryGraph(files[0], signal);
			} finally {
				cancel.dispose();
			}
		});
		if (!signal.aborted) showPanel(context, model);
	} catch (error) {
		if (!signal.aborted) vscode.window.showErrorMessage(error instanceof graph.GraphError ? error.message : 'Could not read the selected memory graph.');
	}
}

function showPanel(context, model) {
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const shared = vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui');
	panel?.dispose();
	const next = vscode.window.createWebviewPanel('rscode.xcodePreviews.memoryGraph', 'Memory Graph', vscode.ViewColumn.Active, {
		enableScripts: true, localResourceRoots: [folder, shared], retainContextWhenHidden: false,
	});
	panel = next;
	const { webview } = next;
	const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(folder, name)).toString();
	const messages = webview.onDidReceiveMessage(message => {
		if (message?.type === 'ready') webview.postMessage({ type: 'memoryGraph', model });
	});
	next.onDidDispose(() => {
		messages.dispose();
		if (panel === next) panel = undefined;
	});
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('memory-graph.js'), styleUri: uri('memory-graph.css'), title: 'Memory Graph' });
}

async function dispose() {
	active?.controller.abort();
	await active?.work;
	panel?.dispose();
}

module.exports = { run, dispose };
