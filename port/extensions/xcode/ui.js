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
function waitForBuilds(env, run, { report, ...options }, beforeRetry) {
	const onWait = () => env.output.appendLine('Another build uses the same derived data folder. Waiting for it to finish...');
	if (!report || !env.reports) return runWhenUnlocked(run, options, { onWait, beforeRetry });
	// Only an explicitly identified build can report, and only its two line streams leave the runner.
	const { signal, onStdout, onStderr } = options;
	return env.reports.run(report, { signal, onStdout, onStderr }, (streams, retry) => runWhenUnlocked(run, { ...options, ...streams }, {
		onWait,
		async beforeRetry() {
			retry();
			await beforeRetry?.();
		},
	}));
}

/** Spawns through the shared output channel; `signal` stops the whole process tree. */
function runner(env, signal, isCurrent) {
	const log = line => env.output.appendLine(line);
	return {
		stream: (file, args, options) => {
			log(`$ ${file} ${args.join(' ')}`);
			const start = all => isCurrent && !isCurrent() ? { code: null, aborted: true } : exec.run(tool(file), args, all);
			return waitForBuilds(env, start, { ...options, signal });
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

async function compatibleDestinations(env, scheme, signal) {
	if (!scheme || !env.container) return;
	const args = [...xcodebuild.containerArgs(env.container), '-scheme', scheme, '-showdestinations'];
	const result = await exec.capture(tool('xcodebuild'), args, { cwd: env.root, signal });
	signal?.throwIfAborted();
	if (result.code === 0) return xcodebuild.schemeDestinations(result.stdout);
}

function macItems(destinations) {
	return destinations.map(destination => ({ label: `$(device-desktop) ${destination.name}`, description: 'macOS', destination }));
}

async function pickDestination(signal, env, scheme, compatible) {
	const available = compatible ?? await compatibleDestinations(env, scheme, signal);
	const filter = available?.macs.length ? available : undefined;
	const result = !filter || filter.simulators.size ? await exec.capture(tool('xcrun'), simctl.listArgs(), { signal }) : undefined;
	const devices = !result || result.code ? [] : simctl.parseDevices(result.stdout)
		.filter(device => !filter || filter.simulators.has(device.udid.toLowerCase()))
		.sort((a, b) => (b.state === 'Booted') - (a.state === 'Booted') || a.name.localeCompare(b.name));
	const items = devices.map(device => ({ label: device.name, description: `${device.runtime}${device.state === 'Booted' ? ' (Booted)' : ''}`, destination: simctl.toDestination(device) }));
	const physical = !filter || filter.devices.size
		? (await require('./device-commands').destinationItems({ capture: (file, args, options) => exec.capture(tool(file), args, options) }, signal))
			.filter(item => !filter || filter.devices.has(item.destination.type))
		: [];
	const all = macItems(available?.macs ?? []);
	if (items.length) all.push({ label: 'Simulators', kind: vscode.QuickPickItemKind.Separator }, ...items);
	if (physical.length) all.push({ label: 'Devices', kind: vscode.QuickPickItemKind.Separator }, ...physical);
	return (await vscode.window.showQuickPick(all, { title: 'Choose Destination', placeHolder: scheme }))?.destination;
}

function matchesPrevious(stored, current) {
	return stored.previous === current?.id && stored.previousType === current?.type;
}

function watchDestination(env) {
	const state = env.context.workspaceState;
	const invalidate = () => {
		const stored = state?.get(KEY('macDestination'));
		if (stored && !matchesPrevious(stored, settingsSelection().destination)) {
			// Returning to the old simulator must not revive the intervening Mac choice.
			state.update(KEY('macDestination'), undefined).then(undefined, error => env.output.appendLine(error.message));
		}
	};
	invalidate();
	return vscode.workspace.onDidChangeConfiguration(event => {
		if (!event.affectsConfiguration('sweetpad.build')) return;
		invalidate();
		env.destinationChanged?.fire();
	});
}

// SweetPad cannot represent the Catalyst variant. An explicit choice applies to this scheme
// only, until the user selects another destination in SweetPad or supplies a launch override.
function selectedMac(env, scheme) {
	const settings = settingsSelection();
	const state = env.context.workspaceState;
	const name = scheme ?? settings.scheme ?? state?.get(KEY('scheme'));
	const stored = state?.get(KEY('macDestination'));
	if (stored && stored.scheme === name && matchesPrevious(stored, settings.destination)) {
		return stored.destination;
	}
	const value = selection.normalizeDestination(settings.destination);
	if (selection.isMac(value)) return value;
}

async function rememberMac(env, scheme, destination) {
	const state = env.context.workspaceState;
	const { destination: previous } = settingsSelection();
	await state.update(KEY('macDestination'), destination && { scheme, destination, previous: previous?.id, previousType: previous?.type });
	env.destinationChanged?.fire();
}

async function selectDestination(env, delegate) {
	const info = await listContainer(env);
	const state = env.context.workspaceState;
	const known = settingsSelection().scheme ?? state.get(KEY('scheme'));
	const scheme = info.schemes.includes(known) ? known : info.schemes.length === 1 ? info.schemes[0]
		: await vscode.window.showQuickPick(info.schemes, { title: 'Choose Scheme' });
	if (!scheme) return;
	const available = await compatibleDestinations(env, scheme);
	if (!available?.macs.length) return delegate();
	const picked = await pickDestination(undefined, env, scheme, available);
	if (!picked) return;
	if (selection.isMac(picked)) {
		await state.update(KEY('scheme'), scheme);
		await rememberMac(env, scheme, picked);
	} else if (await delegate(picked)) {
		await state.update(KEY('scheme'), scheme);
		await state.update(KEY('destination'), picked);
		await rememberMac(env, scheme, undefined);
	}
}

// Before xcodebuild -list returns, only explicit choices and workspace defaults are known.
function currentSelection(env, container = { schemes: [], configurations: [] }, overrides) {
	const state = env.context.workspaceState;
	const remembered = { scheme: state.get(KEY('scheme')), configuration: state.get(KEY('configuration')), destination: state.get(KEY('destination')) };
	const settings = settingsSelection(overrides);
	const chosen = selection.pick({ settings, remembered, container });
	if (overrides?.destination) return chosen;
	const mac = selectedMac(env, chosen.scheme);
	return mac ? selection.pick({ settings: { ...settings, destination: mac }, remembered, container }) : chosen;
}

/**
 * settings (sweetpad.build.*, then the launch configuration's own fields) first, else what the user chose before;
 * with `ask` the missing ones are asked once and remembered in workspaceState. Undefined when the user cancels.
 */
async function resolveSelection(env, { ask, overrides, signal, pickDestination: chooseDestination = pickDestination, acceptChoice = () => true }) {
	const state = env.context.workspaceState;
	const info = await listContainer(env, signal);
	const choose = () => currentSelection(env, info, overrides);
	let chosen = choose();
	if (chosen.missing.length === 0 || !ask) {
		return chosen;
	}
	if (!chosen.scheme) {
		const scheme = await vscode.window.showQuickPick(info.schemes, { title: 'Choose Scheme', placeHolder: 'Scheme to build' });
		if (!scheme || signal?.aborted || choose().scheme || !acceptChoice({ scheme })) return;
		await state.update(KEY('scheme'), scheme);
		chosen = choose();
		if (chosen.scheme !== scheme) return;
	}
	if (!chosen.destination) {
		const destination = selection.normalizeDestination(await chooseDestination(signal, env, chosen.scheme));
		if (!destination || signal?.aborted) return;
		const latest = choose();
		if (latest.scheme !== chosen.scheme || latest.configuration !== chosen.configuration || latest.destination) return;
		if (!acceptChoice({ scheme: chosen.scheme, destination })) return;
		if (selection.isMac(destination)) {
			await state.update(KEY('scheme'), chosen.scheme);
			const afterSave = choose();
			if (signal?.aborted || afterSave.destination || afterSave.scheme !== chosen.scheme || afterSave.configuration !== chosen.configuration) return;
			await rememberMac(env, chosen.scheme, destination);
		} else {
			await state.update(KEY('destination'), destination);
		}
		const result = choose();
		if (result.scheme !== chosen.scheme || result.destination?.id !== destination.id || result.destination.type !== destination.type) return;
		return result;
	}
	return chosen;
}

function derivedDataPath(env) {
	const configured = vscode.workspace.getConfiguration('sweetpad.build').get('derivedDataPath');
	return typeof configured === 'string' && configured ? require('node:path').resolve(env.root ?? '/', configured) : undefined;
}

module.exports = { TOOLS, requireTrust, runner, waitForBuilds, withProgress, currentSelection, resolveSelection, selectedMac, selectDestination, watchDestination, derivedDataPath, tool };
