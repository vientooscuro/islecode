'use strict';
// Debug View Hierarchy: reads the hierarchy of the app on the simulator and shows it in an editor. A debugged app is
// asked through the debugger (it works while paused); an app that runs without a debugger is started with the
// library in inspect mode, which talks over the channel.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { page, makeNonce } = require('./lib/page');
const { readHierarchy } = require('./lib/hierarchy-model');
const { readOutput, copyImages } = require('./lib/output');
const { dumpThroughDebugger } = require('./lib/debugger-eval');
const { ensureKit } = require('./lib/kit-build');

const panels = new Set();
let active;

async function privateDir() {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rsh-'));
	await fs.promises.chmod(dir, 0o700);
	return dir;
}

async function kitPath(context, api, signal) {
	const runner = api.runner(signal);
	return ensureKit({ kitDir: path.join(context.extensionPath, 'kit'), storageDir: context.globalStorageUri.fsPath, run: (file, args, options) => runner.capture(file, args, options), signal });
}

function run(context, api) {
	// A second command must not mistake the first command's pause for a user breakpoint.
	if (!active) {
		const controller = new AbortController();
		const { signal } = controller;
		const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
		const wait = prompt => Promise.race([prompt, cancelled]);
		active = { controller, work: inspect(context, api, signal, wait).finally(() => { active = undefined; }) };
	}
	return active.work;
}

async function inspect(context, api, signal, wait) {
	if (!(await wait(api.requireTrust()))) {
		return;
	}
	const session = vscode.debug.activeDebugSession;
	if (session && !api.isSimulatorDebugSession(session)) {
		vscode.window.showErrorMessage('Start a Debug session on an iOS simulator with Xcode to inspect the view hierarchy.');
		return;
	}
	const dir = await privateDir();
	let opened = false;
	try {
		signal.throwIfAborted();
		let file;
		if (session) {
			// Restart reuses the session id. A pending prompt must not send a command
			// (even continue) to the next process.
			const pid = session.configuration?.pid;
			const target = {
				customRequest(command, args) {
					if (session.configuration?.pid !== pid || !api.isSimulatorDebugSession(session)) {
						throw new Error('The debug session has changed. Inspect the current app again.');
					}
					return session.customRequest(command, args);
				},
			};
			const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Reading the view hierarchy...' }, () =>
				dumpThroughDebugger(target, dir, {
					signal,
					getStop: () => api.simulatorStop?.(session),
					loadKit: async () => {
						const choice = await wait(vscode.window.showInformationMessage('The app was started without the inspector library. Load it into the running app through the debugger?', { modal: true }, 'Load Library'));
						return choice ? kitPath(context, api, signal) : undefined;
					},
				}));
			file = result.file;
		} else {
			file = await inspectRunning(context, api, dir, signal, wait);
		}
		if (file && !signal.aborted) {
			await open(context, dir, signal);
			opened = true;
		}
	} catch (error) {
		if (!signal.aborted) {
			vscode.window.showErrorMessage(`View hierarchy: ${error.message}`);
		}
	} finally {
		if (!opened) {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}
}

// No debugger: start the app with the library in inspect mode (a restart), ask it once and leave it running.
async function inspectRunning(context, api, dir, signal, wait) {
	const choice = await wait(vscode.window.showInformationMessage('The app is not running under the debugger. Start it with the inspector library (this restarts it)?', { modal: true }, 'Start'));
	if (!choice || signal.aborted) {
		return undefined;
	}
	return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Starting the app with the inspector...' }, async () => {
		signal.throwIfAborted();
		const { InspectSession } = require('./lib/inspect-session');
		const session = new InspectSession({ api, storageDir: context.globalStorageUri.fsPath, kitDir: path.join(context.extensionPath, 'kit') });
		// Leave the user's app running, even if the extension host shuts down during the request.
		const stop = () => session.stop({ terminate: false });
		signal.addEventListener('abort', stop, { once: true });
		try {
			await session.start();
			return await session.dump(dir);
		} finally {
			signal.removeEventListener('abort', stop);
			await stop();
		}
	});
}

async function open(context, source, signal) {
	const model = readHierarchy(JSON.parse(await readOutput(path.join(source, 'hierarchy.json'), 32 * 1024 * 1024)));
	const dir = await privateDir();
	try {
		await copyImages(model, source, dir);
		signal.throwIfAborted();
		showPanel(context, model, source, dir);
	} catch (error) {
		await fs.promises.rm(dir, { recursive: true, force: true });
		throw error;
	}
}

function showPanel(context, model, source, dir) {
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const panel = vscode.window.createWebviewPanel('rscode.xcodePreviews.hierarchy', `View Hierarchy: ${model.app || 'App'}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui'), vscode.Uri.file(dir)], retainContextWhenHidden: false });
	const { webview } = panel;
	const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(folder, name)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('hierarchy.js'), styleUri: uri('hierarchy.css'), title: 'View Hierarchy' });
	const imageBase = webview.asWebviewUri(vscode.Uri.file(dir)).toString();
	const messages = webview.onDidReceiveMessage(message => {
		if (message?.type === 'ready') {
			webview.postMessage({ type: 'hierarchy', model, imageBase });
		}
	});
	let closing;
	const cleanup = () => {
		messages.dispose();
		return closing ??= Promise.allSettled([dir, source].map(folder => fs.promises.rm(folder, { recursive: true, force: true }))).finally(() => panels.delete(close));
	};
	const close = () => {
		if (!closing) {
			panel.dispose();
		}
		return closing ?? cleanup();
	};
	panels.add(close);
	panel.onDidDispose(cleanup);
}

async function dispose() {
	active?.controller.abort();
	await active?.work;
	await Promise.all([...panels].map(close => close()));
}

module.exports = { run, dispose };
