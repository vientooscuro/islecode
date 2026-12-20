'use strict';
// What other extensions of the port (rscode.xcode-previews) may call, returned from activate(): the chosen scheme,
// configuration and destination, and a runner that builds like Run does (waits for the build server's lock, logs to
// the Xcode output channel). Methods are bound to one activation; nothing here runs on its own.
exports.create = env => ({
	version: 1,
	/** Resolves true when the workspace is trusted (asks otherwise). */
	requireTrust: () => require('./ui').requireTrust(),
	/**
	 * { container, scheme, configuration, destination, derivedDataPath, root } for the current choices, or undefined
	 * when the user cancels the picker. `container` is { kind: 'project'|'workspace', path }.
	 */
	async selection({ ask = true, signal } = {}) {
		const ui = require('./ui');
		if (!env.container) {
			return undefined;
		}
		const chosen = await ui.resolveSelection(env, { ask, signal });
		if (!chosen || chosen.missing.length > 0) {
			return undefined;
		}
		return { container: env.container, scheme: chosen.scheme, configuration: chosen.configuration, destination: chosen.destination, derivedDataPath: ui.derivedDataPath(env), root: env.root };
	},
	/** { stream, capture, log } as the commands use them; `signal` stops every child. */
	runner: signal => require('./ui').runner(env, signal),
	installSimulatorApp: require('./lib/simctl').installApp,
	parseLaunch: text => require('./lib/simctl').parseLaunch(text),
	isDebuggingSimulator: udid => [...(env.simulators ?? [])].some(app => app.udid === udid),
	isSimulatorDebugSession: session => require('./debug-provider').isSimulatorDebugSession(env, session),
	simulatorStop: session => require('./debug-provider').simulatorAttach(env, session)?.stop,
	async isWorkspaceFile(file) {
		try {
			return await require('./lib/safe').insideWorkspace(file, require('./project-edit').folders()) && (await require('node:fs/promises').stat(file)).isFile();
		} catch {
			return false;
		}
	},
	/** The tool paths ('xcodebuild', 'xcrun') the way the commands resolve them. */
	tool: name => require('./ui').tool(name),
});
