'use strict';
// The pieces of the commands that talk to the user: trust, the output channel, progress with cancellation, the
// remembered choices, the pickers.
const vscode = require('vscode');
const exec = require('./lib/exec');
const xcodebuild = require('./lib/xcodebuild');
const simctl = require('./lib/simctl');
const selection = require('./lib/selection');
const { stillCurrent } = require('./lib/picker');
const { deviceIcon, destinationName } = require('./lib/destination-picker');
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

function remembered(env, name) {
	const state = env.context.workspaceState;
	const container = state?.get(KEY('selectionContainer'));
	if (!container || container === env.container?.path) return state?.get(KEY(name));
}

async function saveChoices(env, choices) {
	const state = env.context.workspaceState;
	const container = env.container?.path;
	const prior = state.get(KEY('selectionContainer'));
	if (prior && prior !== container) {
		choices = { scheme: undefined, destination: undefined, macDestination: undefined, recent: undefined, ...choices };
	}
	if (prior !== container) choices.selectionContainer = container;
	await Promise.all(Object.entries(choices).map(([key, value]) => state.update(KEY(key), value)));
}

function refreshToolbar(env) {
	let toolbar;
	if (env.container && vscode.workspace.isTrusted) {
		const { scheme, destination } = currentSelection(env);
		const saved = remembered(env, 'destination');
		const matches = destination && selection.sameDestination(destination, saved);
		const device = matches && !destination.name ? saved : destination;
		const product = env.schemeProducts?.get(scheme);
		toolbar = {
			scheme: scheme && !/[\/\x00-\x1f]/.test(scheme) ? scheme : 'Choose Scheme',
			schemeIcon: product?.icon ?? 'app',
			...(product?.appIcon && { appIcon: product.appIcon }),
			destination: destinationName(device),
			destinationIcon: matches && saved.icon || deviceIcon(device),
			simulator: !!device?.type.endsWith('Simulator'),
		};
	}
	const key = JSON.stringify(toolbar);
	if (Object.hasOwn(env, 'lastToolbar') && env.lastToolbar === key) return;
	env.lastToolbar = key;
	vscode.commands.executeCommand('setContext', KEY('toolbar'), toolbar).then(undefined, error => env.output.appendLine(error.message));
}

function selectionChanged(env) {
	refreshToolbar(env);
	env.destinationChanged?.fire();
}

// The bundled SweetPad stores unpinned selections in its own workspaceState.
// Mirror its status changes without writing settings or launching any tools.
async function syncBuildSelection(env, { scheme, destination }) {
	if (!env.container || !vscode.workspace.isTrusted) return;
	const current = stillCurrent(env);
	const choices = {};
	if (typeof scheme === 'string' && scheme && scheme !== remembered(env, 'scheme')) choices.scheme = scheme;
	const next = selection.normalizeDestination(destination);
	if (next) {
		const previous = remembered(env, 'destination');
		const same = selection.sameDestination(previous, next);
		if (!same || next.name && next.name !== next.id && next.name !== previous.name) {
			choices.destination = { ...next, icon: same && previous.icon || deviceIcon(next) };
			if (!same) choices.macDestination = undefined;
		}
	}
	if (Object.keys(choices).length) await saveChoices(env, choices);
	if (current()) selectionChanged(env);
}

function settingsSelection(overrides = {}) {
	const build = vscode.workspace.getConfiguration('sweetpad.build');
	const read = name => overrides[name] ?? build.get(name) ?? undefined;
	return { scheme: read('scheme'), configuration: read('configuration'), destination: read('destination') };
}

async function listContainer(env, signal) {
	const result = await exec.capture(tool('xcodebuild'), ['-list', '-json', ...xcodebuild.containerArgs(env.container)], { cwd: env.root, signal });
	signal?.throwIfAborted();
	if (result.code !== 0) {
		throw new Error(`xcodebuild -list failed: ${result.stderr.trim().split('\n').at(-1)}`);
	}
	return xcodebuild.parseList(result.stdout);
}

async function selectScheme(env, delegate) {
	if (!env.container) return;
	const current = stillCurrent(env);
	const info = await listContainer(env);
	if (!current()) return;
	const active = currentSelection(env, info).scheme;
	const valid = () => current() && currentSelection(env, info).scheme === active;
	const scheme = await require('./lib/scheme-picker').choose(env, info.schemes, active, undefined, true);
	if (!scheme || !valid()) return;
	if (await delegate(scheme, valid) && current()) {
		await saveChoices(env, { scheme });
		if (current()) selectionChanged(env);
	}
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
		selectionChanged(env);
	});
}

// SweetPad cannot represent the Catalyst variant. An explicit choice applies to this scheme
// only, until the user selects another destination in SweetPad or supplies a launch override.
function selectedMac(env, scheme) {
	const settings = settingsSelection();
	const name = scheme ?? settings.scheme ?? remembered(env, 'scheme');
	const stored = remembered(env, 'macDestination');
	if (stored && stored.scheme === name && matchesPrevious(stored, settings.destination)) {
		return stored.destination;
	}
	const value = selection.normalizeDestination(settings.destination);
	if (selection.isMac(value)) return value;
}

async function rememberMac(env, scheme, destination) {
	const { destination: previous } = settingsSelection();
	await saveChoices(env, { macDestination: destination && { scheme, destination, previous: previous?.id, previousType: previous?.type } });
	selectionChanged(env);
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
	const saved = { scheme: remembered(env, 'scheme'), configuration: remembered(env, 'configuration'), destination: remembered(env, 'destination') };
	const settings = settingsSelection(overrides);
	const chosen = selection.pick({ settings, remembered: saved, container });
	if (overrides?.destination) return chosen;
	const mac = selectedMac(env, chosen.scheme);
	return mac ? selection.pick({ settings: { ...settings, destination: mac }, remembered: saved, container }) : chosen;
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
		const scheme = await require('./lib/scheme-picker').choose(env, info.schemes, undefined, signal);
		if (!scheme || signal?.aborted || choose().scheme || !acceptChoice({ scheme })) return;
		await saveChoices(env, { scheme });
		selectionChanged(env);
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

module.exports = { TOOLS, requireTrust, runner, waitForBuilds, withProgress, currentSelection, resolveSelection, selectedMac, selectScheme, selectDestination, watchDestination, refreshToolbar, syncBuildSelection, derivedDataPath, tool };
