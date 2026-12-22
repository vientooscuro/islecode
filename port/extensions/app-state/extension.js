'use strict';
// App State: what an app on a booted iOS simulator holds right now — its UserDefaults (edited live through cfprefsd),
// its keychain items, the files of its containers with a read-only SQLite browser, and QA snapshots of all of it.
// The model is lib/controller.js; this file wires it to the vscode API and the Xcode extension.
const vscode = require('vscode');
const { join } = require('node:path');
const { tmpdir, homedir } = require('node:os');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { capture } = require('./lib/exec');
const { Simctl } = require('./lib/simctl');
const { Snapshots } = require('./lib/snapshots');
const { SqliteReader } = require('./lib/sqlite');
const { Controller } = require('./lib/controller');
const { AppStateView, VIEW } = require('./lib/view');

const SHOWN = 'rscode.appState.shown';
const REALM_STUDIO = ['/Applications/Realm Studio.app', join(homedir(), 'Applications', 'Realm Studio.app')];

function settings() {
	const config = vscode.workspace.getConfiguration('rscode.appState');
	const number = (name, fallback, min, max) => {
		const value = Number(config.get(name));
		return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	};
	return { intervalMs: number('refreshInterval', 3, 1, 60) * 1000, rowLimit: Math.floor(number('sqliteRowLimit', 200, 10, 5000)) };
}

/**
 * What the Xcode extension (rscode.xcode) knows about the app to show, without activating it: the simulator and
 * bundle id of the last simulator Run it reported (api.js::observeAppOutput), else its chosen destination with the
 * scheme's name (api.js::selection({ ask: false }), and its bundle id if a later version returns one).
 */
function xcodeSource(context) {
	let lastRun;
	let observing = false;
	const observe = api => {
		if (observing || typeof api?.observeAppOutput !== 'function') return;
		observing = true;
		const subscription = api.observeAppOutput(line => {
			if (typeof line?.udid === 'string' && typeof line.bundleId === 'string') lastRun = { udid: line.udid, bundleId: line.bundleId };
		});
		if (subscription) context.subscriptions.push(subscription);
	};
	return {
		async choice() {
			const xcode = vscode.extensions.getExtension('rscode.xcode');
			if (!xcode?.isActive) return lastRun;
			observe(xcode.exports);
			if (lastRun) return lastRun;
			const selection = await xcode.exports?.selection?.({ ask: false }).catch(() => undefined);
			const udid = selection?.destination?.id;
			if (typeof udid !== 'string') return undefined;
			return { udid, bundleId: typeof selection.bundleId === 'string' ? selection.bundleId : undefined, scheme: selection.scheme };
		},
		observe: () => {
			const xcode = vscode.extensions.getExtension('rscode.xcode');
			if (xcode?.isActive) observe(xcode.exports);
		},
	};
}

let realmStudio;
async function findRealmStudio() {
	if (realmStudio !== undefined) return realmStudio || undefined;
	realmStudio = '';
	for (const path of REALM_STUDIO) {
		try {
			if ((await fs.stat(path)).isDirectory()) {
				realmStudio = path;
				break;
			}
		} catch {}
	}
	return realmStudio || undefined;
}

const ui = {
	confirm: async (message, detail, button) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button,
	choose: (message, buttons) => vscode.window.showInformationMessage(message, ...buttons),
	input: options => vscode.window.showInputBox(options),
	error: text => vscode.window.showErrorMessage(`App State: ${text}`),
	info: text => vscode.window.showInformationMessage(text),
	copy: text => vscode.env.clipboard.writeText(text),
	open: path => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path)),
	reveal: path => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path)),
	trash: path => vscode.workspace.fs.delete(vscode.Uri.file(path), { recursive: true, useTrash: true }),
	realmStudio: findRealmStudio,
};

/** A quick pick of the booted simulators' apps; resolves { udid, bundleId } or undefined. */
async function pickApp(simctl) {
	const devices = await simctl.devices();
	if (!devices.length) {
		await vscode.window.showInformationMessage('App State: no simulator is booted.');
		return undefined;
	}
	const items = [];
	for (const device of devices) {
		items.push({ label: `${device.name} (${device.runtime})`, kind: vscode.QuickPickItemKind.Separator });
		for (const app of await simctl.apps(device.udid).catch(() => [])) items.push({ label: app.name, description: app.bundleId, udid: device.udid, bundleId: app.bundleId });
	}
	const picked = await vscode.window.showQuickPick(items, { title: 'App State: Choose an App', matchOnDescription: true });
	return picked?.udid ? { udid: picked.udid, bundleId: picked.bundleId } : undefined;
}

exports.activate = context => {
	const scratch = join(tmpdir(), `rscode-app-state-${randomBytes(6).toString('hex')}`);
	const storageRoot = context.globalStorageUri.fsPath;
	const simctl = new Simctl(capture);
	const xcode = xcodeSource(context);
	let view;
	const controller = new Controller({
		capture, fs, simctl, ui, xcode, scratch, storageRoot,
		snapshots: new Snapshots({ capture, fs, simctl, storage: storageRoot }),
		sqlite: new SqliteReader({ capture, fs, scratch: join(scratch, 'stores') }),
		post: message => view?.post(message),
		state: context.workspaceState,
		settings,
	});
	view = new AppStateView({ vscode, context, controller });
	const focus = async () => {
		// Outside an Apple project the view shows once a command asks for it.
		await vscode.commands.executeCommand('setContext', SHOWN, true);
		await vscode.commands.executeCommand(`${VIEW}.focus`);
	};
	const withApp = action => async () => {
		await focus();
		if (!controller.app) await controller.loadApps();
		if (controller.app) await action();
		else await vscode.window.showInformationMessage('App State: choose an app first.');
	};
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VIEW, view, { webviewOptions: { retainContextWhenHidden: false } }),
		vscode.commands.registerCommand('rscode.appState.show', focus),
		vscode.commands.registerCommand('rscode.appState.refresh', () => controller.refresh()),
		vscode.commands.registerCommand('rscode.appState.selectApp', async () => {
			const picked = await pickApp(simctl);
			if (!picked) return;
			await focus();
			await controller.selectApp(picked.udid, picked.bundleId);
		}),
		vscode.commands.registerCommand('rscode.appState.saveSnapshot', withApp(() => controller.saveSnapshot())),
		vscode.commands.registerCommand('rscode.appState.restoreSnapshot', withApp(async () => {
			const list = await controller.snapshots.list(controller.app.bundleId);
			if (!list.length) return vscode.window.showInformationMessage(`App State: ${controller.app.name} has no snapshots.`);
			const picked = await vscode.window.showQuickPick(list.map(item => ({ label: item.name || item.created, description: `${item.device?.name ?? ''} ${item.created}`, id: item.id })), { title: 'App State: Restore Snapshot' });
			if (picked) await controller.restoreSnapshot(picked.id);
		})),
		vscode.commands.registerCommand('rscode.appState.resetAppData', withApp(() => controller.resetApp())),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('rscode.appState')) controller.updatePolling();
		}),
		controller,
		view,
		{ dispose: () => void fs.rm(scratch, { recursive: true, force: true }).catch(() => {}) },
	);
	xcode.observe();
};

exports.deactivate = () => {};
