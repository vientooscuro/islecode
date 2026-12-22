'use strict';
const vscode = require('vscode');
const processSessions = require('./lib/metric-sessions');
const { chooseDebugRoute, dynamicConfigurations, prepareSimulatorSession, deviceSessionConfig, sweetpadBuildArgs } = require('./lib/debug');
const { aliasSourceMap } = require('./lib/paths');
const devices = require('./lib/devices');
const diagnostics = require('./lib/diagnostics');
const xcodebuild = require('./lib/xcodebuild');
const sweetpad = require('./lib/sweetpad');
const simulatorUse = require('./lib/simulator-use');
const { ending } = require('./lib/runs');
const ui = require('./ui');

const LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap';

// The folders debug info can name by another spelling than the editor does: the workspace folder and the project.
const sourceRoots = env => [env.root, env.container?.path && require('node:path').dirname(env.container.path)].filter(Boolean);

function simulatorAttach(env, session) {
	const config = session?.configuration;
	if (!session?.id || session.type !== 'lldb-dap' || config?.request !== 'attach') {
		return undefined;
	}
	return [...(env.simulators ?? [])].find(app => app.attach && app.attach.pid === config.pid && app.attach.program === config.program && (!app.sessionId || app.sessionId === session.id));
}

function isSimulatorDebugSession(env, session) {
	const app = simulatorAttach(env, session);
	return Boolean(app?.inspectable && app.sessionId === session.id);
}

function release(sessions, app) {
	clearTimeout(app.timeout);
	sessions.delete(app);
	app.use.dispose();
	void app.output?.stop();
}

// activeDebugConsole follows focus, which can move before the final asynchronous read completes.
async function followOutput(env, app) {
	const { simulatorTemp, createFiles, OutputTail, notify } = require('./lib/app-output');
	let files;
	try {
		const tmp = await simulatorTemp(app.udid);
		if (!tmp) return undefined;
		files = await createFiles(tmp);
	} catch {
		return undefined;
	}
	let launched;
	const tail = new OutputTail(files, (stream, lines) => {
		notify(env.appOutput, { ...launched, stream, source: 'debug' }, lines);
		if (app.sessionId) {
			void vscode.commands.executeCommand('_debug.appendSimulatorOutput', app.sessionId, lines.join('\n') + '\n')
				.then(undefined, error => env.output.appendLine(String(error)));
		}
	});
	return app.output = {
		files,
		launched({ udid, bundleId }) {
			launched = { udid, bundleId };
		},
		start: () => tail.start(),
		stop: () => tail.stop(),
	};
}

// Reserve a simulator while F5 launches. Only an attach to the process we just launched can own the reservation.
function simulatorSessions(env) {
	if (!env.simulators) {
		processSessions.connect(env);
		const sessions = new Set();
		env.simulators = sessions;
		env.context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', {
			createDebugAdapterTracker(session) {
				const app = simulatorAttach(env, session);
				if (!app?.inspectable) return undefined;
				return {
					onDidSendMessage(message) {
						if (message.type !== 'event') return;
						if (message.event === 'stopped') app.stop = { reason: message.body?.reason, threadId: message.body?.threadId, description: message.body?.description };
						if (message.event === 'continued' || message.event === 'terminated') app.stop = undefined;
					},
				};
			},
		}));
		env.context.subscriptions.push(
			vscode.debug.onDidStartDebugSession(session => {
				const app = simulatorAttach(env, session);
				if (app) {
					clearTimeout(app.timeout);
					app.sessionId = session.id;
					app.output?.start();
					if (app.inspectable && vscode.window.registerWebviewViewProvider) {
						processSessions.controller(env).started(session);
					}
				}
			}),
			vscode.debug.onDidTerminateDebugSession(session => {
				// A failed attach can terminate before onDidStartDebugSession.
				const pending = simulatorAttach(env, session);
				for (const app of sessions) {
					if ((app.sessionId && app.sessionId === session.id) || app === pending) {
						env.metrics?.ended(session.id);
						release(sessions, app);
					}
				}
			}),
			{ dispose: () => {
				for (const app of sessions) {
					release(sessions, app);
				}
			} },
		);
	}
	return env.simulators;
}

async function resolveSimulator(env, folder, chosen, signal, use, launchEnvironment) {
	if (!vscode.extensions.getExtension(LLDB_DAP)) {
		vscode.window.showErrorMessage('Debugging a simulator needs the LLDB DAP extension (llvm-vs-code-extensions.lldb-dap), which is not installed or disabled.');
		return undefined;
	}
	const sessions = simulatorSessions(env);
	const app = { udid: chosen.destination.id.replace(/^iossimulator-/i, ''), use };
	if (env.runSimulators?.has(app.udid.toUpperCase())) {
		throw new Error('Stop the running app on this simulator before starting a debug session.');
	}
	sessions.add(app);
	try {
		use.select(app.udid.toUpperCase());
		await use.ready(signal);
		if (!sessions.has(app)) throw new Error('Cancelled');
		app.attach = await prepareAttach(env, folder, chosen, signal, app, launchEnvironment);
		if (signal.aborted || !sessions.has(app)) throw new Error('Cancelled');
		// A cancelled attach has no termination event.
		app.timeout = setTimeout(() => release(sessions, app), 60_000).unref();
		return app.attach;
	} catch (error) {
		release(sessions, app);
		throw error;
	}
}

async function prepareAttach(env, folder, chosen, signal, app, launchEnvironment) {
	const runner = ui.runner(env, signal);
	const lines = [];
	const adapter = await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
	env.output.show(true);
	const output = await followOutput(env, app);
	const { extra, env: environment } = require('./build').configuredOptions(env, chosen);
	return prepareSimulatorSession({
		extra,
		environment,
		show: true,
		output: output?.files,
		onLaunch(started) {
			app.bundleId = started.bundleId;
			output?.launched(started);
		},
		runner,
		container: env.container,
		selection: chosen,
		adapterPath: adapter.code === 0 ? adapter.stdout.trim() || undefined : undefined,
		cwd: folder?.uri.fsPath ?? env.root,
		diagnostics: require('./diagnostics-commands').current(),
		launchEnvironment,
		sourceMap: aliasSourceMap({ roots: sourceRoots(env) }),
		signal,
		// Only the tail of the build log is kept: the first error is all the message needs.
		log: line => {
			lines.push(line);
			lines.splice(0, Math.max(0, lines.length - 500));
			runner.log(line);
		},
		lastError: () => xcodebuild.firstError(lines),
		onBuildSettings: text => {
			const settings = JSON.parse(text).find(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application').buildSettings;
			app.inspectable = chosen.configuration === 'Debug' && settings.CONFIGURATION === 'Debug' && settings.PLATFORM_NAME === 'iphonesimulator';
		},
	});
}

// A device is SweetPad's: check what it needs, then start its `sweetpad-lldb` session and end ours.
async function resolveDevice(env, folder, chosen, signal) {
	const extension = vscode.extensions.getExtension(sweetpad.EXTENSION_ID);
	if (!extension) {
		throw new Error('Debugging a device needs SweetPad (sweetpad.sweetpad), which is not installed or disabled.');
	}
	const listed = await require('./device-commands').listDevices(ui.runner(env, signal), signal);
	const device = listed.devices?.find(item => (item.udid ?? item.id) === chosen.destination.id);
	const state = device ? devices.readiness(device) : undefined;
	if (state && !state.ready) {
		throw new Error(`${device.name}: ${state.note}.`);
	}
	const settings = vscode.workspace.getConfiguration('sweetpad.build');
	const own = sweetpadBuildArgs({ args: settings.get('args'), derivedDataPath: ui.derivedDataPath(env), allowProvisioningUpdates: settings.get('allowProvisioningUpdates') });
	// SweetPad adds the selection to these by itself.
	const signed = await require('./signing-source').signBuild(env, own, {
		// The session's own tool runs xcodebuild, in the environment it inherits.
		fixedEnvironment: true,
		selection: { container: env.container, ...chosen }, destination: chosen.destination, device: { name: chosen.destination.name, udid: device?.udid ?? chosen.destination.id }, signal,
	});
	signal.throwIfAborted();
	const config = deviceSessionConfig({
		selection: chosen,
		container: env.container,
		cwd: folder?.uri.fsPath ?? env.root,
		diagnostics: require('./diagnostics-commands').current(),
		sourceMap: aliasSourceMap({ roots: sourceRoots(env) }),
		buildArgs: signed.args,
		ownArgs: signed.args.join('\0') !== own.join('\0'),
	});
	await extension.activate();
	signal.throwIfAborted();
	if (chosen.destination.type === 'iOSDevice' && device?.udid && device.platform === 'iOS') {
		processSessions.trackLaunch(env, config, 'iPhone', device.udid);
	}
	// The session is a different debug type: it is started on its own and this configuration is dropped.
	setImmediate(() => vscode.debug.startDebugging(folder, config));
	return undefined;
}

// Builds and launches on the chosen simulator, then answers an lldb-dap attach configuration for the paused process;
// Mac products launch through lldb-dap, and devices hand over to SweetPad. A configuration's `launchEnvironment`
// (another extension's variables for the app, api.js) applies to a simulator only.
async function resolve(env, folder, config, token) {
	if (!(await ui.requireTrust()) || token?.isCancellationRequested) {
		return undefined;
	}
	// The debugger picker can supply just { noDebug: true }. Keep launch tasks on the Run session.
	if (config.noDebug === true) {
		if (config.request !== undefined && config.request !== 'launch') return;
		return { ...dynamicConfigurations()[0], ...config };
	}
	const cancelled = new AbortController();
	const launches = env.launches ??= new Set();
	launches.add(cancelled);
	const listener = token?.onCancellationRequested(() => cancelled.abort());
	const use = simulatorUse.hold(env, simulatorUse.preferredSimulator(env, config.destination));
	let attached = false;
	let signal = cancelled.signal;
	try {
		return await ui.withProgress(env, 'Xcode: preparing the debug session', async progress => {
			signal = ui.buildSignal(env, progress, cancelled.signal);
			const previous = ending(env, signal);
			if (previous) await previous;
			const chosen = await ui.resolveSelection(env, { ask: true, overrides: { scheme: config.scheme, configuration: config.configuration, destination: config.destination }, signal });
			signal.throwIfAborted();
			if (!chosen || chosen.missing.length > 0) {
				return undefined;
			}
			const invalid = diagnostics.validate(require('./diagnostics-commands').current());
			if (invalid) {
				throw new Error(invalid);
			}
			const launchEnvironment = diagnostics.checkLaunchEnvironment(config.launchEnvironment);
			const route = chooseDebugRoute({ destination: chosen.destination });
			if (launchEnvironment && route !== 'lldb-dap-simulator') {
				throw new Error('This debug configuration sets launchEnvironment, which applies to an iOS simulator only. Choose an iOS simulator.');
			}
			switch (route) {
				case 'lldb-dap-simulator': {
					const result = await resolveSimulator(env, folder, chosen, signal, use, launchEnvironment);
					attached = Boolean(result);
					return result;
				}
				case 'lldb-dap-mac': {
					if (vscode.env?.remoteName || (folder && folder.uri?.scheme !== 'file')) throw new Error('Mac debugging needs a local workspace.');
					if (!vscode.extensions.getExtension(LLDB_DAP)) throw new Error('Enable LLDB DAP to debug on this Mac.');
					const cwd = folder?.uri.fsPath ?? env.root;
					const launch = await require('./mac').prepare(env, chosen, cwd, signal, { sourceMap: aliasSourceMap({ roots: sourceRoots(env) }) });
					signal.throwIfAborted();
					processSessions.trackLaunch(env, launch, chosen.destination.type);
					return launch;
				}
				case 'sweetpad-lldb-device':
					return resolveDevice(env, folder, chosen, signal);
				default:
					throw new Error(`Debugging on ${chosen.destination.type} is not supported yet. Choose a Mac, an iOS simulator or a device.`);
			}
		});
	} catch (error) {
		if (!signal.aborted && !/^Cancelled$/.test(error.message)) {
			vscode.window.showErrorMessage(`Xcode: ${error.message}`);
		}
		return undefined;
	} finally {
		listener?.dispose();
		launches.delete(cancelled);
		if (!attached) use.dispose();
	}
}

module.exports = { resolve, isSimulatorDebugSession, simulatorAttach };
