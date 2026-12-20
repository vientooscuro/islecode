'use strict';
const vscode = require('vscode');
const { chooseDebugRoute, prepareSimulatorSession, deviceSessionConfig, sweetpadBuildArgs } = require('./lib/debug');
const { aliasSourceMap } = require('./lib/paths');
const devices = require('./lib/devices');
const diagnostics = require('./lib/diagnostics');
const xcodebuild = require('./lib/xcodebuild');
const sweetpad = require('./lib/sweetpad');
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

// Reserve a simulator while F5 launches. Only an attach to the process we just launched can own the reservation.
function simulatorSessions(env) {
	if (!env.simulators) {
		const sessions = new Set();
		env.simulators = sessions;
		env.context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', {
			createDebugAdapterTracker(session) {
				const app = simulatorAttach(env, session);
				if (!app?.inspectable) return undefined;
				return {
					onDidSendMessage(message) {
						if (message.type !== 'event') return;
						if (message.event === 'stopped') app.stop = { reason: message.body?.reason, threadId: message.body?.threadId };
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
					if (app.inspectable && vscode.window.registerWebviewViewProvider) {
						env.metrics ??= require('./lib/metrics-controller').register(env);
						env.metrics.started(session);
					}
				}
			}),
			vscode.debug.onDidTerminateDebugSession(session => {
				env.metrics?.ended(session.id);
				for (const app of sessions) {
					if (app.sessionId === session.id) {
						sessions.delete(app);
					}
				}
			}),
			{ dispose: () => {
				env.metrics?.dispose();
				for (const app of sessions) {
					clearTimeout(app.timeout);
				}
				sessions.clear();
			} },
		);
	}
	return env.simulators;
}

async function resolveSimulator(env, folder, chosen, signal) {
	if (!vscode.extensions.getExtension(LLDB_DAP)) {
		vscode.window.showErrorMessage('Debugging a simulator needs the LLDB DAP extension (llvm-vs-code-extensions.lldb-dap), which is not installed or disabled.');
		return undefined;
	}
	const sessions = simulatorSessions(env);
	const app = { udid: chosen.destination.id.replace(/^iossimulator-/i, '') };
	if (env.runSimulators?.has(app.udid.toUpperCase())) {
		throw new Error('Stop the running app on this simulator before starting a debug session.');
	}
	sessions.add(app);
	try {
		app.attach = await prepareAttach(env, folder, chosen, signal, app);
		// A cancelled attach has no termination event.
		app.timeout = setTimeout(() => sessions.delete(app), 60_000).unref();
		return app.attach;
	} catch (error) {
		sessions.delete(app);
		throw error;
	}
}

async function prepareAttach(env, folder, chosen, signal, app) {
	const runner = ui.runner(env, signal);
	const lines = [];
	const adapter = await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
	env.output.show(true);
	return prepareSimulatorSession({
		runner,
		container: env.container,
		selection: chosen,
		adapterPath: adapter.code === 0 ? adapter.stdout.trim() || undefined : undefined,
		cwd: folder?.uri.fsPath ?? env.root,
		derivedDataPath: ui.derivedDataPath(env),
		diagnostics: require('./diagnostics-commands').current(),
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
	const config = deviceSessionConfig({
		selection: chosen,
		container: env.container,
		cwd: folder?.uri.fsPath ?? env.root,
		diagnostics: require('./diagnostics-commands').current(),
		sourceMap: aliasSourceMap({ roots: sourceRoots(env) }),
		buildArgs: sweetpadBuildArgs({ args: settings.get('args'), derivedDataPath: ui.derivedDataPath(env), allowProvisioningUpdates: settings.get('allowProvisioningUpdates') }),
	});
	await extension.activate();
	// The session is a different debug type: it is started on its own and this configuration is dropped.
	setImmediate(() => vscode.debug.startDebugging(folder, config));
	return undefined;
}

// Builds and launches on the chosen simulator, then answers an lldb-dap attach configuration for the paused process;
// on a device it hands over to SweetPad.
async function resolve(env, folder, config) {
	if (!(await ui.requireTrust())) {
		return undefined;
	}
	try {
		return await ui.withProgress(env, 'Xcode: preparing the debug session', async signal => {
			const chosen = await ui.resolveSelection(env, { ask: true, overrides: { scheme: config.scheme, configuration: config.configuration, destination: config.destination }, signal });
			if (!chosen || chosen.missing.length > 0) {
				return undefined;
			}
			const invalid = diagnostics.validate(require('./diagnostics-commands').current());
			if (invalid) {
				throw new Error(invalid);
			}
			switch (chooseDebugRoute({ destination: chosen.destination })) {
				case 'lldb-dap-simulator':
					return resolveSimulator(env, folder, chosen, signal);
				case 'sweetpad-lldb-device':
					return resolveDevice(env, folder, chosen, signal);
				default:
					throw new Error(`Debugging on ${chosen.destination.type} is not supported yet. Choose an iOS simulator or a device.`);
			}
		});
	} catch (error) {
		if (!/^Cancelled$/.test(error.message)) {
			vscode.window.showErrorMessage(`Xcode: ${error.message}`);
		}
		return undefined;
	}
}

module.exports = { resolve, isSimulatorDebugSession, simulatorAttach };
