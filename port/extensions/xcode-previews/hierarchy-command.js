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
const { readOutput } = require('./lib/output');
const { dumpThroughDebugger } = require('./lib/debugger-eval');
const { ensureKit } = require('./lib/kit-build');

const panels = new Set();

async function privateDir() {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rsh-'));
	await fs.promises.chmod(dir, 0o700);
	return dir;
}

async function kitPath(context, api) {
	const runner = api.runner();
	return ensureKit({ kitDir: path.join(context.extensionPath, 'kit'), storageDir: context.globalStorageUri.fsPath, run: (file, args, options) => runner.capture(file, args, options) });
}

async function run(context, api) {
	if (!(await api.requireTrust())) {
		return;
	}
	const session = vscode.debug.activeDebugSession;
	if (session && !api.isSimulatorDebugSession(session)) {
		vscode.window.showErrorMessage('Start a Debug session on an iOS simulator with Xcode to inspect the view hierarchy.');
		return;
	}
	const dir = await privateDir();
	try {
		let file;
		if (session) {
			const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Reading the view hierarchy...' }, () =>
				dumpThroughDebugger(session, dir, {
					loadKit: async () => {
						const choice = await vscode.window.showInformationMessage('The app was started without the inspector library. Load it into the running app through the debugger?', { modal: true }, 'Load Library');
						return choice ? kitPath(context, api) : undefined;
					},
				}));
			if (result.declined) {
				await fs.promises.rm(dir, { recursive: true, force: true });
				return;
			}
			file = result.file;
		} else {
			file = await inspectRunning(context, api, dir);
		}
		if (!file) {
			await fs.promises.rm(dir, { recursive: true, force: true });
			return;
		}
		await open(context, dir);
	} catch (error) {
		await fs.promises.rm(dir, { recursive: true, force: true });
		vscode.window.showErrorMessage(`View hierarchy: ${error.message}`);
	}
}

// No debugger: start the app with the library in inspect mode (a restart), ask it once and leave it running.
async function inspectRunning(context, api, dir) {
	const { InspectSession } = require('./lib/inspect-session');
	const session = new InspectSession({ api, storageDir: context.globalStorageUri.fsPath, kitDir: path.join(context.extensionPath, 'kit') });
	const choice = await vscode.window.showInformationMessage('The app is not running under the debugger. Start it with the inspector library (this restarts it)?', { modal: true }, 'Start');
	if (!choice) {
		return undefined;
	}
	return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Starting the app with the inspector...' }, async () => {
		try {
			await session.start();
			return await session.dump(dir);
		} finally {
			// The app keeps running for the user; only our channel and files go.
			await session.stop({ terminate: false });
		}
	});
}

async function open(context, dir) {
	const model = readHierarchy(JSON.parse(await readOutput(path.join(dir, 'hierarchy.json'), 32 * 1024 * 1024)));
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const panel = vscode.window.createWebviewPanel('rscode.xcodePreviews.hierarchy', `View Hierarchy: ${model.app || 'App'}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [folder, vscode.Uri.file(dir)], retainContextWhenHidden: false });
	panels.add(panel);
	const { webview } = panel;
	const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(folder, name)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('hierarchy.js'), styleUri: uri('hierarchy.css'), title: 'View Hierarchy' });
	const imageBase = webview.asWebviewUri(vscode.Uri.file(dir)).toString();
	const messages = webview.onDidReceiveMessage(message => {
		if (message?.type === 'ready') {
			webview.postMessage({ type: 'hierarchy', model, imageBase });
		}
	});
	panel.onDidDispose(() => {
		messages.dispose();
		panels.delete(panel);
		fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	});
}

module.exports = { run };
