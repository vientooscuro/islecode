'use strict';
const vscode = require('vscode');
const ui = require('./ui');
const diagnostics = require('./lib/diagnostics');
const { isGeneric } = require('./lib/selection');
const { prepareSimulatorApp } = require('./lib/debug');
const exec = require('./lib/exec');
const { selectedScheme, withScheme } = require('./lib/run-scheme');
const simctl = require('./lib/simctl');
const simulatorUse = require('./lib/simulator-use');

const simulatorRequired = 'Run with diagnostics needs an available iOS simulator. Choose one or turn off diagnostics.';

async function choose(env, runner, signal) {
	let devices;
	async function available() {
		if (!devices) {
			const result = await runner.capture('xcrun', simctl.listArgs(), { cwd: env.root });
			signal.throwIfAborted();
			if (result.code !== 0) throw new Error('Could not list iOS simulators.');
			devices = simctl.parseDevices(result.stdout).filter(device => device.platform === 'iOS');
			if (!devices.length) throw new Error(simulatorRequired);
		}
		return devices;
	}
	const chosen = await ui.resolveSelection(env, {
		ask: true, signal,
		async pickDestination() {
			const items = (await available()).map(device => ({ label: device.name, description: device.runtime, destination: simctl.toDestination(device) }));
			return (await vscode.window.showQuickPick(items, { title: 'Choose an iOS Simulator' }))?.destination;
		},
	});
	signal.throwIfAborted();
	if (!chosen) return undefined;
	if (chosen.missing.length || chosen.destination.type !== 'iOSSimulator') throw new Error(simulatorRequired);
	const simulator = (await available()).find(device => device.udid.toLowerCase() === chosen.destination.id.toLowerCase());
	if (!simulator) throw new Error(simulatorRequired);
	return { ...chosen, destination: simctl.toDestination(simulator) };
}

// The Xcode output gets every line; the extensions observing app output (api.js::observeAppOutput) get them too.
function forward(listeners, log, line) {
	if (!listeners) return log;
	return text => {
		log(text);
		if (!listeners.size) return;
		const event = { ...line, text };
		for (const listener of listeners) {
			try {
				listener(event);
			} catch {}
		}
	};
}

// `launchEnvironment`, `extraArgs` and `onLaunch` come from another extension (api.js launchSimulatorApp); Run has none.
async function launch({ runner, container, selection, cwd, signal, options, appOutput, launchEnvironment, extraArgs = [], onLaunch }) {
	const { app, udid, launchOptions, args } = await prepareSimulatorApp({
		runner, container, selection, cwd, signal, diagnostics: options, log: runner.log, launchEnvironment,
		onBuildSettings(text) {
			const apps = JSON.parse(text).filter(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
			const settings = apps[0]?.buildSettings;
			if (apps.length !== 1 || settings.PLATFORM_NAME !== 'iphonesimulator' || settings.CONFIGURATION !== selection.configuration ||
				!settings.TARGET_BUILD_DIR?.startsWith('/') || !/^[^/]+\.app$/.test(settings.FULL_PRODUCT_NAME) || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(settings.PRODUCT_BUNDLE_IDENTIFIER ?? '')) {
				throw new Error('The scheme must build one application for the selected iOS simulator and configuration.');
			}
		},
	});
	// --console owns the launch until the app exits. Stop interrupts this child, never a process found by bundle id.
	// Avoid the build runner here: it logs arguments (possibly private) and retries on a build database lock.
	signal.throwIfAborted();
	runner.log('Running ' + app.bundleId + ' on ' + selection.destination.name);
	const listeners = appOutput?.();
	// Piped, stdout is block-buffered (print shows up only in 4 KB blocks or at exit) unless Foundation turns buffering
	// off, as Xcode asks it to.
	const spawnOptions = !process.env.SIMCTL_CHILD_NSUnbufferedIO && !launchOptions.env?.SIMCTL_CHILD_NSUnbufferedIO
		? { ...launchOptions, env: { ...(launchOptions.env ?? process.env), SIMCTL_CHILD_NSUnbufferedIO: 'YES' } } : launchOptions;
	// simctl's own "<bundle id>: <pid>" line is block-buffered into its pipe and arrives when the app exits, so the
	// launch is reported when it starts, without the pid.
	onLaunch?.({ udid, bundleId: app.bundleId });
	const result = await exec.run(ui.tool('xcrun'), simctl.runArgs(udid, app.bundleId, [...args, ...extraArgs]), {
		...spawnOptions, stopSignal: 'SIGINT',
		onStdout: forward(listeners, runner.log, { udid, bundleId: app.bundleId, stream: 'stdout' }),
		onStderr: forward(listeners, runner.log, { udid, bundleId: app.bundleId, stream: 'stderr' }),
	});
	if (!result.aborted && result.code !== 0) throw new Error('The simulator run failed. See the Xcode output.');
	return result;
}

async function runSelected(env, { cwd, container, scheme, initial, optionsFor, build, use }, signal) {
	const runner = ui.runner(env, signal);
	const selection = await choose(env, runner, signal);
	if (!selection) return;
	if (scheme && scheme !== selection.scheme) throw new Error('The selected scheme has changed. Choose a scheme again.');
	const options = scheme ? initial : await optionsFor(selection.scheme);
	signal.throwIfAborted();
	const simulators = env.runSimulators ??= new Set();
	const udid = selection.destination.id.toUpperCase();
	if (simulators.has(udid) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === udid)) {
		throw new Error('A run or debug session is using this simulator. Stop it or choose another simulator.');
	}
	simulators.add(udid);
	try {
		use.select(udid);
		await use.ready(signal);
		env.output.show(true);
		if (build.get('args')?.length) runner.log('Run with diagnostics uses the simulator build settings and ignores sweetpad.build.args.');
		await launch({ runner, container, selection, cwd, signal, options, appOutput: () => env.appOutput });
	} finally {
		simulators.delete(udid);
	}
}

async function run(env, delegate) {
	const container = env.container;
	if (ui.needsSelection(env) || isGeneric(ui.currentSelection(env).destination)) {
		try {
			const selected = await ui.withProgress(env, 'Xcode: Choose Run Destination', signal => ui.resolveSelection(env, { ask: true, signal }));
			if (!selected || selected.missing.length || isGeneric(selected.destination) || env.container?.path !== container?.path) return;
		} catch (error) {
			if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
			return;
		}
	}
	if (ui.selectedMac(env)) {
		try {
			return await require('./mac').run(env);
		} catch (error) {
			if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
			return;
		}
	}
	const settings = require('./diagnostics-commands').current();
	const build = vscode.workspace.getConfiguration('sweetpad.build');
	const { scheme } = ui.currentSelection(env);
	const use = simulatorUse.hold(env, simulatorUse.preferredSimulator(env));
	async function sweetPadRun() {
		const pending = new AbortController();
		env.running.add(pending);
		try {
			await use.ready(pending.signal);
			pending.signal.throwIfAborted();
			return await delegate();
		} finally {
			env.running.delete(pending);
		}
	}
	const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
	const optionsFor = async name => withScheme(settings, await selectedScheme(container, name, folders));
	// An extension that observes app output can ask for the Run's output (api.js::observeAppOutput, captureRun): SweetPad
	// prints it to its own terminal, which no extension can read, so a Run on a chosen iOS simulator then takes this
	// extension's own path. Devices and a destination not chosen yet stay with SweetPad.
	const destination = require('./lib/selection').normalizeDestination(build.get('destination') ?? env.context.workspaceState.get('rscode.xcode.destination'));
	const capture = destination?.type === 'iOSSimulator' && [...(env.appOutputCapture ?? [])].some(wants => wants());
	try {
		if (!capture && !scheme && !diagnostics.isActive(settings)) return await sweetPadRun();
		const initial = await optionsFor(scheme);
		const active = diagnostics.isActive(initial);
		if (!capture && !active) return await sweetPadRun();
		const invalid = diagnostics.validate(initial);
		if (invalid) throw new Error(invalid);
		const local = container && env.root && !vscode.env?.remoteName;
		if (!local && !active) return await sweetPadRun();
		if (!local) throw new Error('Run with diagnostics needs a local Xcode project.');
		const cwd = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(container.path))?.uri.fsPath ?? env.root;
		await ui.withProgress(env, active ? 'Xcode: Run With Diagnostics' : 'Xcode: Run', async signal => {
			const signals = env.runSignals ??= new Set();
			signals.add(signal);
			try {
				await runSelected(env, { cwd, container, scheme, initial, optionsFor, build, use }, signal);
			} catch (error) {
				if (!signal.aborted) throw error;
			} finally {
				signals.delete(signal);
			}
		});
	} catch (error) {
		if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
	} finally {
		use.dispose();
	}
}

/**
 * Another extension's simulator launch (api.js launchSimulatorApp): Run's own console path, with the scheme's
 * diagnostics, plus `environment` for the app and `args` after the scheme's. Resolves { code } when the app exits, or
 * { aborted: true } when `signal` or Xcode: Stop ends it; undefined when the simulator picker is cancelled.
 */
async function launchSimulatorApp(env, { selection, environment, args = [], signal, onLaunch } = {}) {
	if (!(await ui.requireTrust())) throw new Error('The workspace is not trusted.');
	const launchEnvironment = diagnostics.checkLaunchEnvironment(environment);
	if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('args must be an array of strings.');
	const container = env.container;
	if (!container || !env.root || vscode.env?.remoteName) throw new Error('Launching on a simulator needs a local Xcode project.');
	const controller = new AbortController();
	const all = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	const signals = env.runSignals ??= new Set();
	env.running.add(controller);
	signals.add(controller.signal);
	const cwd = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(container.path))?.uri.fsPath ?? env.root;
	const runner = ui.runner(env, all);
	const use = simulatorUse.hold(env, simulatorUse.preferredSimulator(env, selection?.destination));
	const simulators = env.runSimulators ??= new Set();
	let udid;
	try {
		const chosen = selection ?? await choose({ container, context: env.context, root: cwd }, runner, all);
		all.throwIfAborted();
		if (!chosen) return undefined;
		if (chosen.destination?.type !== 'iOSSimulator') throw new Error('An iOS simulator is needed for this launch. Choose an iOS simulator.');
		const destination = { ...chosen.destination, id: String(chosen.destination.id).replace(/^iossimulator-/i, '') };
		const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
		const options = withScheme(require('./diagnostics-commands').current(), await selectedScheme(container, chosen.scheme, folders));
		const invalid = diagnostics.validate(options);
		if (invalid) throw new Error(invalid);
		const id = destination.id.toUpperCase();
		if (simulators.has(id) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === id)) {
			throw new Error('A run or debug session is using this simulator. Stop it or choose another simulator.');
		}
		simulators.add(udid = id);
		use.select(id);
		await use.ready(all);
		env.output.show(true);
		const result = await launch({ runner, container, selection: { ...chosen, destination }, cwd, signal: all, options, appOutput: () => env.appOutput, launchEnvironment, extraArgs: args, onLaunch });
		return result.aborted ? { aborted: true } : { code: result.code };
	} catch (error) {
		if (all.aborted) return { aborted: true };
		throw error;
	} finally {
		if (udid) simulators.delete(udid);
		use.dispose();
		env.running.delete(controller);
		signals.delete(controller.signal);
	}
}

module.exports = { run, launchSimulatorApp };
