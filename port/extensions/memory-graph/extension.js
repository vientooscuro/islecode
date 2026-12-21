'use strict';
const vscode = require('vscode');
const { page, makeNonce } = require('../xcode-catalogs/html');
const { createFrameProvider, FrameError } = require('./lib/frame');
const { GraphError } = require('./lib/limits');
const client = require('./lib/client');

const local = () => vscode.workspace.isTrusted && !vscode.env?.remoteName;
const mac = process.platform === 'darwin';
const changed = 'The selected process changed or is unavailable. Select the running app again.';
const openXcode = 'Open Memory Graph...';
const showFrame = 'Show Frame Memory Graph';
let active, panel, frames, closing;

function run(context, kind, arg) {
	if (!active) {
		const controller = new AbortController();
		active = { controller, work: open(context, controller, kind, arg).finally(() => { active = undefined; }) };
	}
	return active.work;
}

async function pick(signal, kind) {
	const formats = ['hprof', 'heapsnapshot', 'jsonl', 'json'];
	if (mac) formats.unshift('memgraph');
	const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
	const files = await Promise.race([cancelled, vscode.window.showOpenDialog({
		title: kind === 'open' ? 'Open Heap Snapshot' : kind === 'phone' ? 'Open an iPhone Memory Graph Exported from Xcode' : 'Open Memory Graph',
		filters: kind === 'open' ? { 'Heap Snapshots': formats } : { 'Xcode Memory Graph': ['memgraph'] },
		canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
	})]);
	if (!files?.length || signal.aborted || !local()) return;
	const [file] = files;
	if (files.length !== 1 || file?.scheme !== 'file' || file.authority || file.query || file.fragment ||
		typeof file.fsPath !== 'string' || /^(?:\\\\|\/\/)/.test(file.fsPath) ||
		(kind !== 'open' && !/\.memgraph$/i.test(file.fsPath))) {
		throw new GraphError('Choose a local memory snapshot file.');
	}
	return file.fsPath;
}

async function open(context, controller, kind, arg) {
	const { signal } = controller;
	let reader, target;
	const session = vscode.debug.activeDebugSession;
	const frame = vscode.debug.activeStackItem;
	const sameFrame = () => frame?.frameId != null && frame.session === session && session === vscode.debug.activeDebugSession &&
		frame === vscode.debug.activeStackItem && (!target || (target.session === session && target.current()));
	try {
		if (!local()) throw new GraphError('Open a memory graph in a trusted local window.');
		if (mac && (kind === 'capture' || kind === 'process')) {
			const xcode = vscode.extensions.getExtension('rscode.xcode')?.exports;
			target = xcode?.memoryGraphTarget?.(session, kind === 'process' ? arg : undefined);
		}
		if (kind === 'process' && !target) throw new GraphError(changed);
		if (target?.phone && !sameFrame()) kind = 'phone';
		const importing = kind === 'open' || kind === 'xcode' || kind === 'phone';
		// Command arguments and webview messages never select files or supply PIDs.
		const file = importing && await pick(signal, kind);
		if (importing && !file) return;
		const live = target && !target.phone;
		await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification, cancellable: true,
			title: file ? 'Reading Memory Graph...' : live ? 'Capturing Process Memory Graph...' : 'Reading Frame Variables...',
		}, async (_, token) => {
			const cancel = token.onCancellationRequested(() => controller.abort());
			try {
				if (token.isCancellationRequested) controller.abort();
				await closing;
				signal.throwIfAborted();
				if (!local() || (target && !target.current())) throw new GraphError(changed);
				if (live && !(await target.verify(signal))) throw new GraphError(changed);
				if (!file && !live && !sameFrame()) throw new FrameError('Pause the debugger and select a stack frame in the active session.');
				const source = file ? { file } : live ? { pid: target.pid } : {
					model: await frames.capture(signal, kind === 'frame' ? arg : undefined),
				};
				reader = await client.open(source, signal);
				if (!file && !live && !sameFrame()) throw new FrameError('The selected frame changed. Capture the memory graph again.');
				if (live && !(await target.verify(signal))) throw new GraphError(changed);
			} finally {
				cancel.dispose();
			}
		});
		if (signal.aborted || !local() || (target && !target.current())) return;
		showPanel(context, reader);
		reader = undefined;
	} catch (error) {
		if (signal.aborted) return;
		const text = error instanceof GraphError || error instanceof FrameError ? error.message : 'Could not read the selected memory graph.';
		const choices = [];
		if (target && !target.phone && sameFrame()) choices.push(showFrame);
		if (target && kind !== 'phone') choices.push(openXcode);
		const provider = frames;
		void vscode.window.showErrorMessage(text, ...choices).then(async choice => {
			if (!choice) return;
			await active?.work;
			if (signal.aborted || !frames || frames !== provider) return;
			if (choice === openXcode) return run(context, 'xcode');
			if (choice === showFrame && sameFrame()) return run(context, 'frame');
		});
	} finally {
		await reader?.dispose();
	}
}

function showPanel(context, reader) {
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const shared = vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui');
	const next = vscode.window.createWebviewPanel('rscode.memoryGraph', 'Memory Graph', vscode.ViewColumn.Active, {
		enableScripts: true, enableForms: false, localResourceRoots: [folder, shared], retainContextWhenHidden: false,
	});
	const { webview } = next;
	const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(folder, name)).toString();
	const messages = webview.onDidReceiveMessage(message => {
		if (panel === next && local()) reader.query(message);
	});
	let disposed = false;
	next.onDidDispose(() => {
		disposed = true;
		messages.dispose();
		// Closing the new tab can race the old worker's exit.
		closing = Promise.all([closing, reader.dispose()]).then(() => {});
		if (panel === next) panel = undefined;
	});
	reader.connect(message => {
		if (panel === next && local()) Promise.resolve(webview.postMessage(message)).catch(() => {});
	}, () => {
		next.dispose();
		void vscode.window.showErrorMessage('The memory graph reader stopped. Open the snapshot again.');
	});
	if (disposed) return;
	panel?.dispose();
	panel = next;
	webview.html = page({
		nonce: makeNonce(), cspSource: webview.cspSource, title: 'Memory Graph', body: '<div id="app"></div>',
		scriptUris: ['glyphs.js', 'canvas.js', 'memory-graph.js'].map(uri), styleUri: uri('memory-graph.css'),
	});
}

exports.activate = context => {
	frames = createFrameProvider(vscode);
	const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	register('rscode.memoryGraph.open', () => run(context, 'open'));
	register('rscode.memoryGraph.capture', () => run(context, 'capture'));
	register('rscode.memoryGraph.frame', arg => run(context, 'frame', arg));
	if (mac) {
		register('rscode.xcodePreviews.openMemoryGraph', () => run(context, 'xcode'));
		register('rscode.memoryGraph.fromProcess', id => Number.isSafeInteger(id) && id > 0 && run(context, 'process', id));
	}
};

exports.deactivate = async () => {
	active?.controller.abort();
	frames?.dispose();
	frames = undefined;
	await active?.work;
	panel?.dispose();
	await closing;
};
