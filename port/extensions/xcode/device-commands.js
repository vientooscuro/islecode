'use strict';
const { openArgs } = require('./lib/xcode-version');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const devices = require('./lib/devices');
const instruments = require('./lib/instruments');
const xcodebuild = require('./lib/xcodebuild');
const ui = require('./ui');

// The physical devices devicectl knows, or an error message; the JSON goes through a temporary file, devicectl's only way.
async function listDevices(runner, signal) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rscode-xcode-'));
	try {
		const output = path.join(dir, 'devices.json');
		const list = await runner.capture('xcrun', devices.listArgs(output), { signal });
		if (list.code !== 0) {
			return { error: `devicectl failed: ${list.stderr.trim().split('\n').at(-1)}` };
		}
		return { devices: devices.parseDevices(await fs.promises.readFile(output, 'utf8')) };
	} finally {
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

// Quick pick items of the destination choice: ready devices first, the reason on those that are not.
async function destinationItems(runner, signal) {
	let listed;
	try {
		listed = await listDevices(runner, signal);
	} catch {
		return [];
	}
	return (listed.devices ?? [])
		.map(device => ({ device, state: devices.readiness(device) }))
		.sort((a, b) => b.state.ready - a.state.ready || a.device.name.localeCompare(b.device.name))
		.map(({ device, state }) => ({ label: `$(device-mobile) ${device.name}`, description: [device.model, `${device.platform} ${device.osVersion}`.trim()].filter(Boolean).join(', '), detail: state.note, destination: devices.toDestination(device) }));
}

async function pair(env) {
	const listed = await listDevices(ui.runner(env));
	if (listed.error) {
		vscode.window.showErrorMessage(listed.error);
		return;
	}
	const found = listed.devices.sort((a, b) => (a.pairingState === 'paired') - (b.pairingState === 'paired'));
	if (found.length === 0) {
		vscode.window.showInformationMessage('No devices found. Connect a device and unlock it.');
		return;
	}
	const device = await vscode.window.showQuickPick(
		found.map(item => ({ label: item.name, description: `${item.platform} ${item.pairingState}`, detail: devices.readiness(item).note, item })),
		{ title: 'Pair Device', placeHolder: 'Unlock the device, then accept the trust prompt on it' },
	);
	if (!device) {
		return;
	}
	env.output.show(true);
	const result = await ui.withProgress(env, `Pairing ${device.item.name}`, signal => ui.runner(env, signal).stream('xcrun', devices.pairArgs(device.item.id), { onStdout: line => env.output.appendLine(line), onStderr: line => env.output.appendLine(line) }));
	if (!result.aborted) {
		(result.code === 0 ? vscode.window.showInformationMessage : vscode.window.showErrorMessage)(result.code === 0 ? `Paired ${device.item.name}.` : `Pairing failed (exit ${result.code}). See the Xcode output.`);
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
	const items = instruments.groupTemplates(listed.stdout).flatMap(group => [{ label: group.group, kind: vscode.QuickPickItemKind.Separator }, ...group.names.map(name => ({ label: name }))]);
	const picked = await vscode.window.showQuickPick(items, { title: 'Profile with Instruments', placeHolder: 'Template' });
	if (!picked) {
		return;
	}
	const template = picked.label;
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
		require('./lib/exec').run(ui.tool('xcrun'), instruments.recordArgs({ template, destination: chosen.destination, process: app.executable, output: trace }), {
			signal,
			stopSignal: 'SIGINT',
			graceMs: 60000,
			onStdout: line => env.output.appendLine(line),
			onStderr: line => (errors.push(line), env.output.appendLine(line)),
		}),
	);
	if (fs.existsSync(trace)) {
		await runner.capture('open', openArgs('Instruments', trace), {});
	} else {
		vscode.window.showErrorMessage(`No trace was written. ${errors.at(-1) ?? 'Is the app running on the chosen destination?'}`);
	}
}

module.exports = { pair, profile, listDevices, destinationItems };
