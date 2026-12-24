'use strict';
// The pieces of the commands that talk to the user: trust, the output channel, progress with cancellation, the
// remembered choices, the pickers.
const vscode = require('vscode');
const exec = require('./lib/exec');
const xcodebuild = require('./lib/xcodebuild');
const simctl = require('./lib/simctl');
const selection = require('./lib/selection');
const { pick, stillCurrent } = require('./lib/picker');
const { deviceIcon, deviceName, destinationName, supports } = require('./lib/destination-picker');
const { runWhenUnlocked } = require('./lib/build-lock');
const { share } = require('./lib/shared-run');

const TOOLS = { xcodebuild: '/usr/bin/xcodebuild', xcrun: '/usr/bin/xcrun', open: '/usr/bin/open' };

function expandBuildSetting(value) {
	return typeof value === 'string' ? value.replace(/\$\{env:([a-zA-Z0-9_]+)\}/g, (literal, key) => process.env[key] ?? literal) : value;
}

function extraBuildArgs(build) {
	const args = build.get('args');
	return Array.isArray(args) ? args.filter(value => typeof value === 'string').map(expandBuildSetting) : [];
}

// Replaced by tests with scripts that print recorded output.
function tool(name) {
	if (name === 'xcodebuild' && vscode.workspace.isTrusted && !vscode.env?.remoteName) {
		const executable = expandBuildSetting(vscode.workspace.getConfiguration('sweetpad.build').get('xcodebuildCommand'));
		// A path, never shell syntax. Use the same Xcode for discovery and execution.
		if (typeof executable === 'string' && executable.trim()) return executable;
	}
	return TOOLS[name] ?? name;
}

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

// Progress owns cancellation. A combined signal also observes the lifetime
// of the debug session or test lookup, without granting the report control over it.
function buildSignal(env, progress, ...others) {
	const signal = AbortSignal.any([progress, ...others]);
	(env.buildProgress ??= new WeakMap()).set(signal, progress);
	return signal;
}

/** A build that meets another one in its derived data folder waits for it (lib/build-lock.js). */
function waitForBuilds(env, run, { report, ...options }, beforeRetry) {
	const onWait = () => env.output.appendLine('Another build uses the same derived data folder. Waiting for it to finish...');
	if (!report || !env.reports) return runWhenUnlocked(run, options, { onWait, beforeRetry });
	// Resolve relative diagnostics at the invocation site. Never forward process arguments or the environment.
	const { signal, cwd, onStdout, onStderr } = options;
	return env.reports.run(report, { signal, cwd, onStdout, onStderr }, (streams, retry, waiting) => runWhenUnlocked(run, { ...options, ...streams }, {
		onWait, onBlocked: waiting,
		async beforeRetry() {
			retry();
			await beforeRetry?.();
		},
	}));
}

// Only a reported build opts into Swift Build counters. Discovery, settings,
// export and upload use the ordinary runner. Revalidate after locating Xcode.
function runBuild(env, args, options, isCurrent) {
	const { root, container } = env;
	const file = tool('xcodebuild');
	const start = ready => {
		if (ready.signal?.aborted || !vscode.workspace.isTrusted || vscode.env?.remoteName || env.root !== root
			|| env.container?.path !== container?.path || (isCurrent && !isCurrent()) || tool('xcodebuild') !== file) {
			return { code: null, aborted: true };
		}
		return exec.run(file, args, ready);
	};
	return options.onBuildProgress && !options.signal?.aborted
		? require('./lib/build-service').withProgress(file, options, start)
		: start(options);
}

/** Spawns through the shared output channel; `signal` stops the whole process tree. */
function runner(env, signal, isCurrent, background) {
	const log = line => env.output.appendLine(line);
	return {
		stream: (file, args, options) => {
			log(`$ ${file} ${args.join(' ')}`);
			const start = file === 'xcodebuild' && options.report
				? all => runBuild(env, args, all, isCurrent)
				: all => isCurrent && !isCurrent() ? { code: null, aborted: true } : exec.run(tool(file), args, all);
			return waitForBuilds(env, start, { ...options, signal, background });
		},
		capture: (file, args, options) => exec.capture(tool(file), args, { ...options, signal, background }),
		log,
	};
}

/**
 * A cancellable progress notification; cancelling aborts the children started with its signal. `quiet` work nobody asked
 * for shows in the status bar instead.
 */
function withProgress(env, title, task, { quiet } = {}) {
	const place = quiet ? { location: vscode.ProgressLocation.Window, title } : { location: vscode.ProgressLocation.Notification, title, cancellable: true };
	return vscode.window.withProgress(place, (_, token) => {
		const controller = new AbortController();
		env.running.add(controller);
		token?.onCancellationRequested(() => controller.abort());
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
		choices = { scheme: undefined, configuration: undefined, destination: undefined, macDestination: undefined, recent: undefined, unavailable: undefined, ...choices };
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
		const product = env.productContainer === env.container.path ? env.schemeProducts?.get(scheme) : undefined;
		if (env.registered && scheme && !product && (env.loadingProduct?.scheme !== scheme || !env.loadingProduct.current())) {
			pending = restoreProduct(env, scheme);
		}
		toolbar = {
			scheme: scheme && !/[\/\x00-\x1f]/.test(scheme) ? scheme : 'Choose Scheme',
			schemeIcon: product?.icon ?? 'app',
			...(product?.appIcon && { appIcon: product.appIcon }),
			destination: destinationName(destination),
			destinationIcon: matches && saved.icon || deviceIcon(destination),
			simulator: !!destination?.type.endsWith('Simulator'),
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
	env.refreshReports?.();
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
	const applying = env.applyingSelection?.value;
	const external = explicit && (!applying || (scheme ? applying !== scheme
		: !selection.sameDestination(applying, selection.normalizeDestination(destination))));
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
		if (!same || deviceName(next) && next.name !== previous.name) {
			choices.destination = { ...next, icon: same && previous.icon || deviceIcon(next) };
		}
		if (explicit || !same && (!mac || !matchesPrevious(mac, next))) {
			choices.macDestination = undefined;
			choices.recent = recentChoices(env, next);
		}
	}
	if (moved || Object.keys(choices).length) {
		await saveChoices(env, choices);
		if (!current()) return;
		if (external && (choices.scheme || choices.destination)) await validateExternalChoice(env);
		if (!current()) return;
		selectionChanged(env);
	} else {
		refreshToolbar(env);
	}
	if (Array.isArray(update.schemes)) reconcileSchemes(env, update.schemes);
}

// Object settings merge across scopes. SweetPad pins only id and type, so
// a workspace phone would otherwise inherit the name of a user-level Mac.
function configuredDestination(build) {
	const merged = build.get('destination');
	if (!merged?.name && !merged?.variant) return merged;
	const scopes = build.inspect?.('destination');
	const pin = scopes?.workspaceFolderValue ?? scopes?.workspaceValue;
	return pin?.type && (pin.id || selection.isMac(pin)) ? pin : merged;
}

function settingsSelection(overrides = {}) {
	const build = vscode.workspace.getConfiguration('sweetpad.build');
	const read = name => overrides[name] ?? build.get(name) ?? undefined;
	const args = extraBuildArgs(build);
	const value = name => {
		const index = args.lastIndexOf('-' + name);
		return overrides[name] ?? (index >= 0 && args[index + 1] || read(name));
	};
	return { scheme: value('scheme'), configuration: value('configuration'), destination: overrides.destination ?? configuredDestination(build) };
}

// Test discovery, the scheme menu and a build can ask for the list at the same moment, and it may take many seconds.
// A changed project is a new `discovery` with new lists, so nobody gets one from before the change.
async function listContainer(env, signal, background) {
	const current = stillCurrent(env, signal);
	const file = tool('xcodebuild');
	const { root, container, discovery } = env;
	if (!env.listings || env.listings.discovery !== discovery) env.listings = { discovery, runs: new Map() };
	const result = await share(env.listings.runs, JSON.stringify([file, root, container.path]), { signal, background },
		(shared, priority) => exec.capture(file, ['-list', '-json', ...xcodebuild.containerArgs(container)], { cwd: root, signal: shared, background: priority }));
	signal?.throwIfAborted();
	if (result.code !== 0) {
		throw new Error(`xcodebuild -list failed: ${result.stderr.trim().split('\n').at(-1)}`);
	}
	const info = xcodebuild.parseList(result.stdout);
	if (current()) reconcileSchemes(env, info.schemes);
	return info;
}

// An explicit selection which disappeared must not silently become the only
// remaining scheme. Keep the user's setting intact until a new choice is made.
function reconcileSchemes(env, names) {
	const scheme = settingsSelection().scheme || remembered(env, 'scheme');
	const missing = scheme && !names.includes(scheme) ? scheme : undefined;
	if (env.missingScheme?.name === missing && (!missing || env.missingScheme.path === env.container?.path)) return;
	env.missingScheme = missing ? { path: env.container?.path, name: missing } : undefined;
	selectionChanged(env);
}

async function applyChoice(env, delegate, value, valid) {
	const pending = env.applyingSelection = { value };
	try {
		return await delegate(value, valid);
	} finally {
		if (env.applyingSelection === pending) env.applyingSelection = undefined;
	}
}

async function changeScheme(env, scheme, delegate, valid, current, signal) {
	const original = rawSelection(env).scheme;
	const candidate = () => rawSelection(env, undefined, { scheme }).destination;
	const previous = candidate();
	const available = previous && await compatibleDestinations(env, scheme, signal, previous);
	if (!valid() || !selection.sameDestination(previous, candidate())) return;
	if ((delegate && !await applyChoice(env, delegate, scheme, valid)) || !current()) return;
	const latest = rawSelection(env).scheme;
	if (latest !== original && latest !== scheme) return;
	const unavailable = previous && !supports(available, previous) ? { scheme, destination: previous } : undefined;
	await saveChoices(env, { scheme, unavailable });
	if (current()) selectionChanged(env);
	return current();
}

// The last list opens the menu at once, and a new one is made for the next time.
async function knownSchemes(env, signal) {
	const lists = require('./lib/scheme-list');
	const { container } = env;
	const known = lists.cached(env, container);
	const listed = listContainer(env, signal).then(async info => {
		await lists.remember(env, container, info);
		return info;
	});
	if (!known) return listed;
	listed.catch(error => { if (!signal?.aborted) env.output.appendLine(error.message); });
	return known;
}

/** Makes another workspace or project of the window the selected one, for SweetPad and its index of Swift code too. */
async function useContainer(env, file) {
	const extension = vscode.extensions.getExtension(require('./lib/sweetpad').EXTENSION_ID);
	if (extension && !extension.isActive) await extension.activate();
	env.workspaceRequest = file;
	if (!await selectWorkspace(env, file)) return false;
	await env.context.workspaceState.update(KEY('container'), file);
	env.updateTests?.();
	env.refreshTree?.();
	return true;
}

async function selectScheme(env, delegate, signal) {
	if (!env.container) return;
	const current = stillCurrent(env, signal);
	const info = await knownSchemes(env, signal);
	if (!current()) return;
	const lists = require('./lib/scheme-list');
	const active = currentSelection(env, info).scheme;
	const valid = () => current() && currentSelection(env, info).scheme === active;
	const pinned = !!vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath');
	const groups = await lists.groups(env, info.schemes, active, require('./project-edit').folders(), pinned);
	if (!current()) return;
	const choice = await require('./lib/scheme-picker').chooseFrom(env, groups, active, signal);
	if (!choice || !valid()) return;
	const { container, scheme } = choice;
	if (container.path === env.container.path) {
		if (!await changeScheme(env, scheme, delegate, valid, current, signal)) return;
	} else {
		if (!await useContainer(env, container.path)) return;
		const moved = stillCurrent(env, signal);
		// SweetPad takes the workspace and the scheme together: between the two it would index the old scheme in the new workspace.
		const apply = env.shareWorkspace ? async name => { await env.shareWorkspace(container.path, name); return true; } : delegate;
		if (!await changeScheme(env, scheme, apply, moved, moved, signal)) return;
	}
	await lists.useRecent(env, container.path, scheme);
}

// Xcode can return only a platform placeholder even with connected phones.
// Fill only those platforms from CoreDevice, retaining explicit Xcode restrictions.
async function deviceRows(env, available, signal) {
	if (!available.devices.size) return [];
	if (available.deviceRows) return available.deviceRows;
	const rows = await require('./device-commands').destinationItems(runner(env, signal), signal);
	signal?.throwIfAborted();
	for (const type of available.devices) {
		if (available.physical.has(type)) continue;
		const ids = new Set();
		for (const { destination } of rows) {
			const id = destination.id.toLowerCase();
			if (destination.type === type && !available.excluded.has(id)) ids.add(id);
		}
		available.physical.set(type, ids);
	}
	available.deviceRows = rows;
	return rows;
}

async function compatibleDestinations(env, scheme, signal, previous) {
	if (!scheme || !env.container) return;
	const args = [...xcodebuild.containerArgs(env.container), '-scheme', scheme, '-showdestinations'];
	const result = await exec.capture(tool('xcodebuild'), args, { cwd: env.root, signal });
	signal?.throwIfAborted();
	if (result.code !== 0) return;
	const available = xcodebuild.schemeDestinations(result.stdout);
	if (available.devices.has(previous?.type) && !available.physical.has(previous.type)) {
		await deviceRows(env, available, signal);
	}
	return available;
}

async function validateExternalChoice(env) {
	const { scheme, destination } = rawSelection(env);
	if (!scheme || !destination || !vscode.workspace.isTrusted) return;
	const previous = env.checkingDestination;
	if (previous?.scheme === scheme && previous.current() && selection.sameDestination(previous.destination, destination)) return previous.done;
	previous?.controller.abort();
	const controller = new AbortController();
	const current = stillCurrent(env, controller.signal);
	const request = env.checkingDestination = { scheme, destination, current, controller };
	env.running?.add(controller);
	request.done = (async () => {
		try {
			const available = await compatibleDestinations(env, scheme, controller.signal, destination);
			const latest = rawSelection(env);
			if (!current() || scheme !== latest.scheme || !selection.sameDestination(destination, latest.destination)) return;
			await saveChoices(env, { unavailable: supports(available, destination) ? undefined : { scheme, destination } });
		} catch (error) {
			if (current()) throw error;
		} finally {
			env.running?.delete(controller);
			if (env.checkingDestination === request) env.checkingDestination = undefined;
		}
	})();
	return request.done;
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
	if (!available) {
		vscode.window.showWarningMessage('Xcode could not list destinations for this scheme.');
		return;
	}
	const picker = require('./lib/destination-picker');
	const [listed, devices, host] = await Promise.all([
		available.simulators.size ? exec.capture(tool('xcrun'), simctl.listArgs(), { signal }) : undefined,
		deviceRows(env, available, signal),
		available.macs.length ? picker.macRuntime() : undefined,
	]);
	if (!current()) return;
	const simulators = listed?.code === 0 ? simctl.parseDevices(listed.stdout, { includeDeviceType: true }) : [];
	const active = currentSelection(env, undefined, { scheme }).destination;
	const items = picker.rows(available, devices, simulators, active, recentChoices(env), allowGeneric, host);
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
	const key = () => {
		const { scheme, destination } = settingsSelection();
		return JSON.stringify([vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath'), scheme, destination?.type, destination?.id]);
	};
	let previous = key();
	return vscode.workspace.onDidChangeConfiguration(event => {
		if (!event.affectsConfiguration('sweetpad.build')) return;
		if (event.affectsConfiguration('sweetpad.build.xcodeWorkspacePath')) env.refreshReports?.();
		invalidate();
		const next = key();
		const changed = previous !== next;
		previous = next;
		if (changed && !env.applyingSelection && ['scheme', 'destination', 'xcodeWorkspacePath'].some(name => event.affectsConfiguration('sweetpad.build.' + name))) {
			const current = stillCurrent(env);
			const checked = validateExternalChoice(env);
			selectionChanged(env);
			return checked.then(() => { if (current()) selectionChanged(env); }, error => env.output.appendLine(error.message));
		}
		selectionChanged(env);
	});
}

// SweetPad cannot represent the Catalyst variant. An explicit choice applies to this scheme
// only, until the user selects another destination in SweetPad or supplies a launch override.
function macChoice(env, scheme) {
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

function selectedMac(env, scheme) {
	const { destination } = currentSelection(env, undefined, { scheme });
	if (selection.isMac(destination)) return destination;
}

async function rememberMac(env, scheme, destination) {
	const previous = settingsSelection().destination ?? remembered(env, 'destination');
	const macDestination = { scheme, destination, previous: previous?.id, previousType: previous?.type };
	await saveChoices(env, { scheme, macDestination, recent: recentChoices(env, destination), unavailable: undefined });
	selectionChanged(env);
}

async function rememberDevice(env, scheme, destination, icon) {
	const recent = recentChoices(env, destination);
	await saveChoices(env, { ...(scheme && { scheme }), destination: { ...destination, icon }, macDestination: undefined, recent, unavailable: undefined });
	selectionChanged(env);
}

async function selectDestination(env, delegate, chooseScheme, signal) {
	if (!env.container) return;
	const current = stillCurrent(env, signal);
	const previous = rawSelection(env);
	const valid = () => {
		const now = rawSelection(env);
		return current() && previous.scheme === now.scheme && selection.sameDestination(previous.destination, now.destination);
	};
	// A valid known scheme needs just one xcodebuild. List schemes only when
	// choosing one or recovering after a rename in the project.
	let scheme = currentSelection(env).scheme;
	const available = await compatibleDestinations(env, scheme, signal, previous.destination);
	if (!valid()) return;
	if (available && previous.destination) {
		const unavailable = supports(available, previous.destination) ? undefined : { scheme, destination: previous.destination };
		if (unavailable || remembered(env, 'unavailable')) {
			await saveChoices(env, { unavailable });
			if (!valid()) return;
			selectionChanged(env);
		}
	}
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
		if (!await applyChoice(env, chooseScheme, scheme, valid) || !current()) return;
	}
	if (selection.isMac(destination)) {
		await rememberMac(env, scheme, destination);
	} else if (await applyChoice(env, delegate, destination, scheme === previous.scheme ? valid : current) && current()) {
		await rememberDevice(env, scheme, destination, icon);
	}
}

// Before xcodebuild -list returns, only explicit choices and workspace defaults are known.
function rawSelection(env, container = { schemes: [], configurations: [] }, overrides, launch = env.launch) {
	const saved = { scheme: remembered(env, 'scheme'), destination: remembered(env, 'destination') };
	const settings = settingsSelection(overrides);
	const chosen = selection.pick({ settings, remembered: saved, container });
	if (chosen.destination && selection.sameDestination(chosen.destination, saved.destination) && !deviceName(chosen.destination)) {
		const name = deviceName(saved.destination);
		if (name) chosen.destination.name = name;
	}
	if (!settings.configuration && chosen.scheme) {
		const stored = chosen.scheme === saved.scheme ? remembered(env, 'configuration') : undefined;
		const product = env.productContainer === env.container?.path && env.schemeProducts?.get(chosen.scheme);
		const resolved = launch?.path === env.container?.path && launch?.scheme === chosen.scheme;
		const configuration = stored || (resolved ? launch.configuration : product?.configuration);
		if (configuration && (!container.configurations.length || container.configurations.includes(configuration))) chosen.configuration = configuration;
	}
	const mac = !overrides?.destination && macChoice(env, chosen.scheme);
	if (mac) {
		chosen.destination = mac;
		chosen.missing = chosen.missing.filter(name => name !== 'destination');
	}
	return chosen;
}

function currentSelection(env, container, overrides, launch) {
	const chosen = rawSelection(env, container, overrides, launch);
	const missing = env.missingScheme;
	if (missing && missing.path === env.container?.path && missing.name === (settingsSelection(overrides).scheme || remembered(env, 'scheme'))) {
		return { ...chosen, scheme: undefined, destination: undefined, missing: ['scheme', 'destination'] };
	}
	const rejected = env.checkingDestination?.current() ? env.checkingDestination : remembered(env, 'unavailable');
	if (!overrides?.destination && rejected && rejected.scheme === chosen.scheme && selection.sameDestination(rejected.destination, chosen.destination)) {
		chosen.destination = undefined;
		chosen.missing.push('destination');
	}
	return chosen;
}

function needsSelection(env) {
	return currentSelection(env).missing.length > rawSelection(env).missing.length;
}

async function loadLaunchConfiguration(env, scheme, current) {
	if (!scheme || !env.container) return;
	const { selectedScheme } = require('./lib/run-scheme');
	const text = await selectedScheme(env.container, scheme, require('./project-edit').folders()).catch(() => undefined);
	if (!current()) return;
	const configuration = require('./lib/scheme-picker').launchConfiguration(text);
	return { path: env.container.path, scheme, configuration };
}

/**
 * settings (sweetpad.build.*, then the launch configuration's own fields) first, else what the user chose before;
 * with `ask` the missing ones are asked once and remembered in workspaceState. Undefined when the user cancels.
 */
async function resolveSelection(env, { ask, overrides, signal, background, allowGeneric = false, requireExactScheme = false, pickDestination: chooseDestination = pickDestination, acceptChoice = () => true }) {
	const current = stillCurrent(env, signal);
	if (!current()) return;
	if (env.checkingDestination) await env.checkingDestination.done;
	if (!current()) return;
	const info = await listContainer(env, signal, background);
	if (!current()) return;
	if (requireExactScheme && overrides?.scheme !== undefined && !info.schemes.includes(overrides.scheme)) {
		throw new Error('The scheme from launch.json is unavailable.');
	}
	const share = !overrides?.scheme && !overrides?.destination && !overrides?.configuration;
	const initial = currentSelection(env, info, overrides);
	let localLaunch;
	if (!settingsSelection(overrides).configuration && (initial.scheme !== remembered(env, 'scheme') || !remembered(env, 'configuration'))) {
		const launch = await loadLaunchConfiguration(env, initial.scheme, current);
		if (!current()) return;
		if (launch && share) {
			const previous = currentSelection(env, info);
			if (previous.scheme !== initial.scheme || previous.configuration !== initial.configuration) return;
			const next = currentSelection(env, info, undefined, launch);
			const changed = next.configuration !== previous.configuration;
			// A reread can change the configuration for the very lookup that requested it.
			// Register that choice before notifying other test and debug operations.
			if (changed && !acceptChoice({ configuration: next.configuration })) return;
			env.launch = launch;
			if (changed) selectionChanged(env);
		} else {
			localLaunch = launch;
		}
	}
	const choose = () => {
		const value = currentSelection(env, info, overrides, localLaunch);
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
	if (!chosen.scheme) {
		const scheme = await require('./lib/scheme-picker').choose(env, info.schemes, undefined, signal);
		if (!scheme || !current() || choose().scheme) return;
		const { configuration } = currentSelection(env, info, { ...overrides, scheme });
		if (!acceptChoice({ scheme, configuration })) return;
		if (share) {
			const valid = () => current() && !choose().scheme;
			if (!await changeScheme(env, scheme, require('./commands').applyScheme, valid, current, signal)) return;
		} else {
			overrides = { ...overrides, scheme };
		}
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
		if (!acceptChoice({ scheme: chosen.scheme, configuration: chosen.configuration, destination })) return;
		if (!share) return { ...chosen, destination, missing: [] };
		if (selection.isMac(destination)) {
			await saveChoices(env, { scheme: chosen.scheme });
			const afterSave = choose();
			if (!current() || afterSave.destination || afterSave.scheme !== chosen.scheme || afterSave.configuration !== chosen.configuration) return;
			await rememberMac(env, chosen.scheme, destination);
		} else {
			const valid = () => {
				const now = choose();
				return current() && now.scheme === chosen.scheme && now.configuration === chosen.configuration && !now.destination;
			};
			// A single scheme is implicit in -list. Commit it only after
			// the user confirms a destination, never on cancellation.
			if (!rawSelection(env).scheme && (!await applyChoice(env, require('./commands').applyScheme, chosen.scheme, valid) || !valid())) return;
			if (!await applyChoice(env, require('./commands').applyDestination, destination, valid) || !current()) return;
			const now = choose();
			if (now.scheme !== chosen.scheme || now.configuration !== chosen.configuration
				|| now.destination && !selection.sameDestination(now.destination, destination)) return;
			await rememberDevice(env, chosen.scheme, destination, picked.icon);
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

module.exports = { TOOLS, buildSignal, extraBuildArgs, expandBuildSetting, requireTrust, runner, runBuild, waitForBuilds, withProgress, currentSelection, resolveSelection, needsSelection, selectedMac, selectScheme, selectDestination, watchDestination, refreshToolbar, syncBuildSelection, derivedDataPath, tool };
