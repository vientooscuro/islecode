'use strict';
// The pieces of the commands that talk to the user: trust, the output channel, progress with cancellation, the
// remembered choices, the pickers.
const vscode = require('vscode');
const exec = require('./lib/exec');
const xcodebuild = require('./lib/xcodebuild');
const simctl = require('./lib/simctl');
const selection = require('./lib/selection');
const { runWhenUnlocked } = require('./lib/build-lock');

const TOOLS = { xcodebuild: '/usr/bin/xcodebuild', xcrun: '/usr/bin/xcrun', open: '/usr/bin/open' };
// Replaced by tests with scripts that print recorded output.
const tool = name => TOOLS[name] ?? name;

/** Nothing runs in a workspace the user has not trusted: building executes project scripts. */
async function requireTrust() {
	if (vscode.workspace.isTrusted) {
		return true;
	}
	const manage = 'Manage Workspace Trust';
	const choice = await vscode.window.showWarningMessage('Xcode commands run project build scripts. Trust this workspace first.', manage);
	if (choice === manage) {
		await vscode.commands.executeCommand('workbench.trust.manage');
	}
	return false;
}

/** A build that meets another one in its derived data folder waits for it (lib/build-lock.js). */
function waitForBuilds(env, run, options, beforeRetry) {
	const onWait = () => env.output.appendLine('Another build uses the same derived data folder. Waiting for it to finish...');
	return runWhenUnlocked(run, options, { onWait, beforeRetry });
}

/** Spawns through the shared output channel; `signal` stops the whole process tree. */
function runner(env, signal) {
	const log = line => env.output.appendLine(line);
	return {
		stream: (file, args, options) => {
			log(`$ ${file} ${args.join(' ')}`);
			return waitForBuilds(env, all => exec.run(tool(file), args, all), { ...options, signal });
		},
		capture: (file, args, options) => exec.capture(tool(file), args, { ...options, signal }),
		log,
	};
}

/** A cancellable progress notification; cancelling aborts the children started with its signal. */
function withProgress(env, title, task) {
	return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (_, token) => {
		const controller = new AbortController();
		env.running.add(controller);
		token.onCancellationRequested(() => controller.abort());
		return task(controller.signal).finally(() => env.running.delete(controller));
	});
}

const KEY = name => `rscode.xcode.${name}`;

function settingsSelection(overrides = {}) {
	const build = vscode.workspace.getConfiguration('sweetpad.build');
	const read = name => overrides[name] ?? build.get(name) ?? undefined;
	return { scheme: read('scheme'), configuration: read('configuration'), destination: read('destination') };
}

async function listContainer(env, signal) {
	const result = await exec.capture(tool('xcodebuild'), ['-list', '-json', ...xcodebuild.containerArgs(env.container)], { cwd: env.root, signal });
	if (result.code !== 0) {
		throw new Error(`xcodebuild -list failed: ${result.stderr.trim().split('\n').at(-1)}`);
	}
	return xcodebuild.parseList(result.stdout);
}

async function pickDestination(signal) {
	const result = await exec.capture(tool('xcrun'), simctl.listArgs(), { signal });
	const devices = simctl.parseDevices(result.stdout).sort((a, b) => (b.state === 'Booted') - (a.state === 'Booted') || a.name.localeCompare(b.name));
	const items = devices.map(device => ({ label: device.name, description: `${device.runtime}${device.state === 'Booted' ? ' (Booted)' : ''}`, destination: simctl.toDestination(device) }));
	const physical = await require('./device-commands').destinationItems({ capture: (file, args, options) => exec.capture(tool(file), args, options) }, signal);
	const all = physical.length > 0 ? [{ label: 'Simulators', kind: vscode.QuickPickItemKind.Separator }, ...items, { label: 'Devices', kind: vscode.QuickPickItemKind.Separator }, ...physical] : items;
	return (await vscode.window.showQuickPick(all, { title: 'Choose Destination', placeHolder: 'Simulator or device to run on' }))?.destination;
}

/**
 * settings (sweetpad.build.*, then the launch configuration's own fields) first, else what the user chose before;
 * with `ask` the missing ones are asked once and remembered in workspaceState. Undefined when the user cancels.
 */
async function resolveSelection(env, { ask, overrides, signal, pickDestination: chooseDestination = pickDestination }) {
	const state = env.context.workspaceState;
	const remembered = { scheme: state.get(KEY('scheme')), configuration: state.get(KEY('configuration')), destination: state.get(KEY('destination')) };
	const info = await listContainer(env, signal);
	let chosen = selection.pick({ settings: settingsSelection(overrides), remembered, container: info });
	if (chosen.missing.length === 0 || !ask) {
		return chosen;
	}
	if (!chosen.scheme) {
		const scheme = await vscode.window.showQuickPick(info.schemes, { title: 'Choose Scheme', placeHolder: 'Scheme to build' });
		if (!scheme) {
			return undefined;
		}
		await state.update(KEY('scheme'), scheme);
	}
	if (!chosen.destination) {
		const destination = await chooseDestination(signal);
		if (!destination) {
			return undefined;
		}
		await state.update(KEY('destination'), destination);
	}
	const refreshed = { scheme: state.get(KEY('scheme')), configuration: state.get(KEY('configuration')), destination: state.get(KEY('destination')) };
	chosen = selection.pick({ settings: settingsSelection(overrides), remembered: refreshed, container: info });
	return chosen;
}

function derivedDataPath(env) {
	const configured = vscode.workspace.getConfiguration('sweetpad.build').get('derivedDataPath');
	return typeof configured === 'string' && configured ? require('node:path').resolve(env.root ?? '/', configured) : undefined;
}

module.exports = { TOOLS, requireTrust, runner, waitForBuilds, withProgress, resolveSelection, derivedDataPath, tool };
