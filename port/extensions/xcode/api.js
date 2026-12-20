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
	 * A standalone `previewFile` returns `createHost(folder)` to make a container in the session's private folder.
	 */
	async selection({ ask = true, signal, previewFile } = {}) {
		const ui = require('./ui');
		if (!env.container) {
			// Only Show Preview can request a temporary app. The inspector always needs a real project.
			if (!previewFile || !(await ui.requireTrust())) {
				return undefined;
			}
			const vscode = require('vscode');
			const configured = vscode.workspace.getConfiguration('sweetpad.build').get('destination');
			return require('./lib/preview-host').selection({
				file: previewFile, folders: require('./project-edit').folders(), runner: ui.runner(env, signal), signal,
				preferred: require('./lib/selection').normalizeDestination(configured ?? env.context.workspaceState.get('rscode.xcode.destination')),
				pick: (items, title) => ask ? vscode.window.showQuickPick(items, { title }) : undefined,
			});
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
	isDebuggingSimulator: udid => env.runSimulators?.has(udid.toUpperCase()) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === udid.toUpperCase()),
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
