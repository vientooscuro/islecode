'use strict';
// The pieces of the commands that talk to the user: trust, the output channel, progress with cancellation, the
// remembered choices, the pickers.
const vscode = require('vscode');
const exec = require('./lib/exec');
const xcodebuild = require('./lib/xcodebuild');
const simctl = require('./lib/simctl');
const selection = require('./lib/selection');
const { pick, stillCurrent } = require('./lib/picker');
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
		choices = { scheme: undefined, configuration: undefined, destination: undefined, macDestination: undefined, recent: undefined, ...choices };
	}
	if (Object.hasOwn(choices, 'scheme') && choices.scheme !== state.get(KEY('scheme'))) {
		choices = { configuration: undefined, ...choices };
	}
	if (prior !== container) choices.selectionContainer = container;
	await Promise.all(Object.entries(choices).map(([key, value]) => {
		if (state.get(KEY(key)) !== value) return state.update(KEY(key), value);
	}));
}

// Restore only the selected product. Read project metadata asynchronously
// and never run xcodebuild just to fill in the toolbar.
async function restoreProduct(env, scheme) {
	const current = stillCurrent(env);
	const request = env.loadingProduct = { scheme, current };
	try {
		const products = await require('./lib/scheme-picker').products(env, [scheme], current);
		if (!current() || env.loadingProduct !== request || currentSelection(env).scheme !== scheme) return;
		if (env.productContainer === env.container.path && env.schemeProducts?.has(scheme)) return;
		const prior = currentSelection(env).configuration;
		env.productContainer = env.container.path;
		env.schemeProducts = products;
		refreshToolbar(env);
		if (currentSelection(env).configuration !== prior) env.destinationChanged?.fire();
	} catch (error) {
		if (current()) env.output.appendLine(error.message);
	} finally {
		if (env.loadingProduct === request) env.loadingProduct = undefined;
	}
}

function refreshToolbar(env) {
	let toolbar;
	let pending;
	if (env.container && vscode.workspace.isTrusted) {
		const { scheme, destination } = currentSelection(env);
		const saved = remembered(env, 'destination');
		const matches = destination && selection.sameDestination(destination, saved);
		const device = matches && !destination.name ? saved : destination;
		const product = env.productContainer === env.container.path ? env.schemeProducts?.get(scheme) : undefined;
		if (env.registered && scheme && !product && (env.loadingProduct?.scheme !== scheme || !env.loadingProduct.current())) {
			pending = restoreProduct(env, scheme);
		}
		toolbar = {
			scheme: scheme && !/[\/\x00-\x1f]/.test(scheme) ? scheme : 'Choose Scheme',
			schemeIcon: product?.icon ?? 'app',
			...(product?.appIcon && { appIcon: product.appIcon }),
			destination: destinationName(device),
			destinationIcon: matches && saved.icon || deviceIcon(device),
			simulator: !!device?.type.endsWith('Simulator'),
		};
	} else {
		env.loadingProduct = undefined;
		env.schemeProducts = undefined;
	}
	const key = JSON.stringify(toolbar);
	if (Object.hasOwn(env, 'lastToolbar') && env.lastToolbar === key) return pending;
	env.lastToolbar = key;
	vscode.commands.executeCommand('setContext', KEY('toolbar'), toolbar).then(undefined, error => env.output.appendLine(error.message));
	return pending;
}

function selectionChanged(env) {
	refreshToolbar(env);
	env.destinationChanged?.fire();
}

// A workspace hint must refer to a discovered, local project marker. Both
// SweetPad status items can report the same change while it is being checked.
async function selectWorkspace(env, file) {
	const candidate = env.containers?.find(container => container.path === file);
	if (!candidate || vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath')) return false;
	const roots = require('./project-edit').folders();
	const marker = file + (candidate.kind === 'workspace' ? '/contents.xcworkspacedata' : '/project.pbxproj');
	const current = stillCurrent(env);
	if (!roots.some(folder => file.startsWith(folder + '/')) || !await require('./lib/safe').insideWorkspace(marker, roots)) return false;
	const stat = await require('node:fs/promises').lstat(marker).catch(() => undefined);
	if (!stat?.isFile() || !current() || env.workspaceRequest !== file || !env.containers.includes(candidate)) return false;
	env.sweetpadWorkspace = file;
	return env.container?.path === file;
}

// The bundled SweetPad stores unpinned selections in its own workspaceState.
// Mirror its status changes without writing settings or launching any tools.
async function syncBuildSelection(env, update) {
	if (!env.container || !vscode.workspace.isTrusted) return;
	const { workspacePath, scheme, destination, explicit } = update;
	const moved = workspacePath && workspacePath !== env.container.path;
	if (workspacePath) env.workspaceRequest = workspacePath;
	if (workspacePath && (moved || env.sweetpadWorkspace !== workspacePath)) {
		if (env.switching?.file !== workspacePath) {
			env.switching = { file: workspacePath, done: selectWorkspace(env, workspacePath) };
		}
		const request = env.switching;
		const valid = await request.done;
		if (env.switching === request) env.switching = undefined;
		if (!valid || !vscode.workspace.isTrusted || env.container?.path !== workspacePath || env.workspaceRequest !== workspacePath) return;
	}
	const current = stillCurrent(env);
	const choices = {};
	if (typeof scheme === 'string' && scheme && scheme !== remembered(env, 'scheme')) choices.scheme = scheme;
	if (scheme && Object.hasOwn(update, 'configuration')) {
		const value = typeof update.configuration === 'string' ? update.configuration : undefined;
		if (choices.scheme || value !== remembered(env, 'configuration')) choices.configuration = value;
	}
	const next = selection.normalizeDestination(destination);
	if (next) {
		const previous = remembered(env, 'destination');
		const same = selection.sameDestination(previous, next);
		const mac = remembered(env, 'macDestination');
		if (!same || next.name && next.name !== next.id && next.name !== previous.name) {
			choices.destination = { ...next, icon: same && previous.icon || deviceIcon(next) };
		}
		if (explicit || !same && (!mac || !matchesPrevious(mac, next))) {
			choices.macDestination = undefined;
			choices.recent = recentChoices(env, next);
		}
	}
	if (moved || Object.keys(choices).length) {
		await saveChoices(env, choices);
		if (current()) selectionChanged(env);
	} else {
		refreshToolbar(env);
	}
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

async function selectScheme(env, delegate, signal) {
	if (!env.container) return;
	const current = stillCurrent(env, signal);
	const info = await listContainer(env, signal);
	if (!current()) return;
	const active = currentSelection(env, info).scheme;
	const valid = () => current() && currentSelection(env, info).scheme === active;
	const scheme = await require('./lib/scheme-picker').choose(env, info.schemes, active, signal, true);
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

function recentChoices(env, destination) {
	const choices = remembered(env, 'recent') ?? [];
	if (!destination || selection.isGeneric(destination)) return choices;
	const { type, id } = destination;
	return [{ type, id }, ...choices.filter(item => !selection.sameDestination(item, destination))].slice(0, 3);
}

async function pickDestination(signal, env, scheme, compatible, allowGeneric) {
	const current = stillCurrent(env, signal);
	const available = compatible === undefined ? await compatibleDestinations(env, scheme, signal) : compatible;
	if (!current()) return;
	const [listed, devices] = await Promise.all([
		!available || available.simulators.size ? exec.capture(tool('xcrun'), simctl.listArgs(), { signal }) : undefined,
		!available || available.devices.size ? require('./device-commands').destinationItems(runner(env, signal), signal) : [],
	]);
	if (!current()) return;
	const simulators = listed?.code === 0 ? simctl.parseDevices(listed.stdout, { includeDeviceType: true }) : [];
	const active = currentSelection(env, undefined, { scheme }).destination;
	const items = require('./lib/destination-picker').rows(available, devices, simulators, active, recentChoices(env), allowGeneric);
	if (!items.length) {
		vscode.window.showInformationMessage('No compatible destinations are available for this scheme.');
		return;
	}
	const choice = await pick('destination', 'Choose Destination', items, signal);
	if (choice && current()) return { ...choice.destination, icon: choice.icon };
}

function matchesPrevious(stored, current) {
	const prior = selection.normalizeDestination({ type: stored.previousType, id: stored.previous });
	return selection.sameDestination(prior, selection.normalizeDestination(current));
}

function watchDestination(env) {
	const state = env.context.workspaceState;
	const invalidate = () => {
		const stored = remembered(env, 'macDestination');
		if (stored && !matchesPrevious(stored, settingsSelection().destination ?? remembered(env, 'destination'))) {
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
	const destination = settings.destination ?? remembered(env, 'destination');
	if (stored && stored.scheme === name && matchesPrevious(stored, destination)) {
		return stored.destination;
	}
	const value = selection.normalizeDestination(destination);
	if (selection.isMac(value)) return value;
}

async function rememberMac(env, scheme, destination) {
	const previous = settingsSelection().destination ?? remembered(env, 'destination');
	const macDestination = { scheme, destination, previous: previous?.id, previousType: previous?.type };
	await saveChoices(env, { scheme, macDestination, recent: recentChoices(env, destination) });
	selectionChanged(env);
}

async function rememberDevice(env, scheme, destination, icon) {
	const recent = recentChoices(env, destination);
	await saveChoices(env, { ...(scheme && { scheme }), destination: { ...destination, icon }, macDestination: undefined, recent });
	selectionChanged(env);
}

async function selectDestination(env, delegate, chooseScheme, signal) {
	if (!env.container) return;
	const current = stillCurrent(env, signal);
	const previous = currentSelection(env);
	const valid = () => {
		const now = currentSelection(env);
		return current() && previous.scheme === now.scheme && selection.sameDestination(previous.destination, now.destination);
	};
	// A valid known scheme needs just one xcodebuild. List schemes only when
	// choosing one or recovering after a rename in the project.
	let scheme = previous.scheme;
	const available = await compatibleDestinations(env, scheme, signal);
	if (!valid()) return;
	if (!available) {
		const info = await listContainer(env, signal);
		if (!valid()) return;
		scheme = currentSelection(env, info).scheme ?? await require('./lib/scheme-picker').choose(env, info.schemes, undefined, signal);
	}
	if (!scheme || !valid()) return;
	const picked = await pickDestination(signal, env, scheme, scheme === previous.scheme ? available ?? null : undefined, true);
	if (!picked || !valid()) return;
	const { icon, ...destination } = picked;
	if (scheme !== previous.scheme && chooseScheme) {
		if (!await chooseScheme(scheme, valid) || !current()) return;
	}
	if (selection.isMac(destination)) {
		await rememberMac(env, scheme, destination);
	} else if (await delegate(destination, scheme === previous.scheme ? valid : current) && current()) {
		await rememberDevice(env, scheme, destination, icon);
	}
}

// Before xcodebuild -list returns, only explicit choices and workspace defaults are known.
function currentSelection(env, container = { schemes: [], configurations: [] }, overrides) {
	const saved = { scheme: remembered(env, 'scheme'), destination: remembered(env, 'destination') };
	const settings = settingsSelection(overrides);
	const chosen = selection.pick({ settings, remembered: saved, container });
	if (!settings.configuration && chosen.scheme) {
		const stored = chosen.scheme === saved.scheme ? remembered(env, 'configuration') : undefined;
		const product = env.productContainer === env.container?.path && env.schemeProducts?.get(chosen.scheme);
		const launch = env.launch;
		const configuration = stored || product?.configuration ||
			(launch?.path === env.container?.path && launch?.scheme === chosen.scheme && launch.configuration);
		if (configuration && (!container.configurations.length || container.configurations.includes(configuration))) chosen.configuration = configuration;
	}
	const mac = !overrides?.destination && selectedMac(env, chosen.scheme);
	if (mac) {
		chosen.destination = mac;
		chosen.missing = chosen.missing.filter(name => name !== 'destination');
	}
	return chosen;
}

async function loadLaunchConfiguration(env, scheme, current) {
	if (!scheme || !env.container || env.productContainer === env.container.path && env.schemeProducts?.has(scheme)) return;
	const { selectedScheme } = require('./lib/run-scheme');
	const text = await selectedScheme(env.container, scheme, require('./project-edit').folders()).catch(() => undefined);
	if (!current()) return;
	const configuration = require('./lib/scheme-picker').launchConfiguration(text);
	env.launch = { path: env.container.path, scheme, configuration };
}

/**
 * settings (sweetpad.build.*, then the launch configuration's own fields) first, else what the user chose before;
 * with `ask` the missing ones are asked once and remembered in workspaceState. Undefined when the user cancels.
 */
async function resolveSelection(env, { ask, overrides, signal, allowGeneric = false, pickDestination: chooseDestination = pickDestination, acceptChoice = () => true }) {
	const current = stillCurrent(env, signal);
	if (!current()) return;
	const info = await listContainer(env, signal);
	if (!current()) return;
	const initial = currentSelection(env, info, overrides);
	if (!settingsSelection(overrides).configuration && !remembered(env, 'configuration')) {
		await loadLaunchConfiguration(env, initial.scheme, current);
		if (!current()) return;
	}
	const choose = () => {
		const value = currentSelection(env, info, overrides);
		if (!allowGeneric && selection.isGeneric(value.destination)) {
			value.destination = undefined;
			value.missing.push('destination');
		}
		return value;
	};
	let chosen = choose();
	if (chosen.missing.length === 0 || !ask) {
		return chosen;
	}
	const share = !overrides?.scheme && !overrides?.destination && !overrides?.configuration;
	if (!chosen.scheme) {
		const scheme = await require('./lib/scheme-picker').choose(env, info.schemes, undefined, signal);
		if (!scheme || !current() || choose().scheme) return;
		const { configuration } = currentSelection(env, info, { ...overrides, scheme });
		if (!acceptChoice({ scheme, configuration })) return;
		if (share) {
			const valid = () => current() && !choose().scheme;
			if (!await require('./commands').applyScheme(scheme, valid) || !current()) return;
			const selected = choose().scheme;
			if (selected && selected !== scheme) return;
		}
		await saveChoices(env, { scheme });
		if (!current()) return;
		selectionChanged(env);
		chosen = choose();
		if (chosen.scheme !== scheme) return;
	}
	if (!chosen.destination) {
		if (selection.isGeneric(overrides?.destination)) return;
		const picked = await chooseDestination(signal, env, chosen.scheme, undefined, allowGeneric);
		const destination = selection.normalizeDestination(picked);
		if (!destination || !allowGeneric && selection.isGeneric(destination) || !current()) return;
		const latest = choose();
		if (latest.scheme !== chosen.scheme || latest.configuration !== chosen.configuration || latest.destination) return;
		if (!acceptChoice({ scheme: chosen.scheme, destination })) return;
		if (selection.isMac(destination)) {
			await saveChoices(env, { scheme: chosen.scheme });
			const afterSave = choose();
			if (!current() || afterSave.destination || afterSave.scheme !== chosen.scheme || afterSave.configuration !== chosen.configuration) return;
			await rememberMac(env, chosen.scheme, destination);
		} else {
			if (share) {
				const valid = () => {
					const now = choose();
					return current() && now.scheme === chosen.scheme && now.configuration === chosen.configuration && !now.destination;
				};
				if (!await require('./commands').applyDestination(destination, valid) || !current()) return;
				const now = choose();
				if (now.scheme !== chosen.scheme || now.configuration !== chosen.configuration
					|| now.destination && !selection.sameDestination(now.destination, destination)) return;
			}
			await rememberDevice(env, undefined, destination, picked.icon);
		}
		if (!current()) return;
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
