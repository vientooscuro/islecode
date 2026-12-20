'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const devices = require('./lib/devices');
const instruments = require('./lib/instruments');
const xcodebuild = require('./lib/xcodebuild');
const ui = require('./ui');

async function pair(env) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rscode-xcode-'));
	try {
		const output = path.join(dir, 'devices.json');
		const list = await ui.runner(env).capture('xcrun', devices.listArgs(output), {});
		if (list.code !== 0) {
			vscode.window.showErrorMessage(`devicectl failed: ${list.stderr.trim().split('\n').at(-1)}`);
			return;
		}
		const found = devices.parseDevices(await fs.promises.readFile(output, 'utf8')).sort((a, b) => (a.pairingState === 'paired') - (b.pairingState === 'paired'));
		if (found.length === 0) {
			vscode.window.showInformationMessage('No devices found. Connect a device and unlock it.');
			return;
		}
		const device = await vscode.window.showQuickPick(found.map(item => ({ label: item.name, description: `${item.platform} ${item.pairingState}`, item })), { title: 'Pair Device' });
		if (!device) {
			return;
		}
		env.output.show(true);
		const result = await ui.withProgress(env, `Pairing ${device.item.name}`, signal => ui.runner(env, signal).stream('xcrun', devices.pairArgs(device.item.id), { onStdout: line => env.output.appendLine(line), onStderr: line => env.output.appendLine(line) }));
		if (!result.aborted) {
			(result.code === 0 ? vscode.window.showInformationMessage : vscode.window.showErrorMessage)(result.code === 0 ? `Paired ${device.item.name}.` : `Pairing failed (exit ${result.code}). See the Xcode output.`);
		}
	} finally {
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

async function profile(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const chosen = await ui.resolveSelection(env, { ask: true });
	if (!chosen || chosen.missing.length > 0) {
		return;
	}
	const runner = ui.runner(env);
	const listed = await runner.capture('xcrun', ['xctrace', 'list', 'templates'], {});
	const templates = instruments.parseTemplates(listed.stdout);
	const template = await vscode.window.showQuickPick(templates, { title: 'Profile with Instruments', placeHolder: 'Template' });
	if (!template) {
		return;
	}
	const settings = await runner.capture('xcodebuild', xcodebuild.settingsArgs({ container: env.container, ...chosen, derivedDataPath: ui.derivedDataPath(env) }), { cwd: env.root });
	if (settings.code !== 0) {
		vscode.window.showErrorMessage(`xcodebuild failed: ${settings.stderr.trim().split('\n').at(-1)}`);
		return;
	}
	const app = xcodebuild.parseAppSettings(settings.stdout);
	const folder = path.join(env.context.globalStorageUri.fsPath, 'traces');
	await fs.promises.mkdir(folder, { recursive: true });
	const trace = path.join(folder, instruments.traceName(template, app.productName, new Date()));
	env.output.show(true);
	const errors = [];
	await ui.withProgress(env, `Recording ${template} of ${app.executable}. Cancel to stop and open the trace.`, signal =>
		// SIGINT is how xctrace is told to finish and write the trace.
		require('./lib/exec').run(ui.tool('xcrun'), instruments.recordArgs({ template, device: chosen.destination.id, process: app.executable, output: trace }), {
			signal,
			stopSignal: 'SIGINT',
			graceMs: 60000,
			onStdout: line => env.output.appendLine(line),
			onStderr: line => (errors.push(line), env.output.appendLine(line)),
		}),
	);
	if (fs.existsSync(trace)) {
		await runner.capture('open', [trace], {});
	} else {
		vscode.window.showErrorMessage(`No trace was written. ${errors.at(-1) ?? 'Is the app running on the chosen destination?'}`);
	}
}

module.exports = { pair, profile };
