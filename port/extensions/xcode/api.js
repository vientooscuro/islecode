'use strict';
// What other extensions of the port (rscode.xcode-previews) may call, returned from activate(): the chosen scheme,
// configuration and destination, and a runner that builds like Run does (waits for the build server's lock, logs to
// the Xcode output channel). Methods are bound to one activation; nothing here runs on its own.
exports.create = env => ({
	version: 1,
	/** SweetPad owns the test tree only while this window has no Xcode controller. */
	observeTests(listener) {
		const vscode = require('vscode');
		env.testsChanged ??= new vscode.EventEmitter();
		const subscription = env.testsChanged.event(listener);
		listener(!!env.tests);
		return subscription;
	},
	syncBuildSelection(selection) {
		return require('./ui').syncBuildSelection(env, selection);
	},
	/** The bundled Swift integration refreshes its own build server after a direct Build or Clean. */
	observeBuildProducts(listener) {
		env.syncProducts = listener;
		return { dispose() { if (env.syncProducts === listener) delete env.syncProducts; } };
	},
	beginSweetPadBuild({ action, scheme, configuration, destination, cancel }) {
		if (!env.container || !env.reports || !require('vscode').workspace.isTrusted) return;
		const label = typeof destination?.type === 'string' ? require('./lib/xcodebuild').destinationLabel(destination) : undefined;
		return env.reports.start({ action, scheme, configuration, destination: label, container: env.container, cancel });
	},
	/** Share only the effective Mac selection with the bundled SweetPad status item. */
	observeDestination(listener) {
		const vscode = require('vscode');
		const update = () => listener(env.container ? { mac: require('./ui').selectedMac(env)?.type } : undefined);
		env.destinationChanged ??= new vscode.EventEmitter();
		const selection = env.destinationChanged.event(update);
		update();
		return selection;
	},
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
	/** Defer automatic test discovery for this preview until its simulator work is done. */
	holdSimulator: udid => require('./lib/simulator-use').hold(env, udid.toUpperCase()),
	isDebuggingSimulator: udid => env.runSimulators?.has(udid.toUpperCase()) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === udid.toUpperCase()),
	isSimulatorDebugSession: session => require('./debug-provider').isSimulatorDebugSession(env, session),
	simulatorStop: session => require('./debug-provider').simulatorAttach(env, session)?.stop,
	/** Source membership in the container selected by SweetPad. A target ID is local to one project. */
	async targetsForFile(file, containerPath) {
		const container = env.containers.find(item => item.path === containerPath);
		if (!container || !require('vscode').workspace.isTrusted) return [];
		const roots = require('./project-edit').folders().filter(root => containerPath.startsWith(root + '/'));
		const { insideWorkspace } = require('./lib/safe');
		if (!roots.length || !await insideWorkspace(file, roots)) return [];
		let paths = [containerPath];
		if (container.kind === 'workspace') {
			const data = containerPath + '/contents.xcworkspacedata';
			if (!await insideWorkspace(data, roots)) return [];
			const text = await require('node:fs/promises').readFile(data, 'utf8');
			paths = require('./lib/xcworkspace').projectsOf(text, containerPath);
		}
		const cache = require('./tree').projects(env);
		const targets = [];
		for (const path of paths) {
			if (!await insideWorkspace(path + '/project.pbxproj', roots)) continue;
			const { project } = await cache.get(path);
			const item = project?.locate(file);
			for (const target of item?.targets ?? []) {
				if (item.kind === 'synced' ? target.member : target.phase === 'sources') targets.push(path + ':' + target.id);
			}
		}
		return targets;
	},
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
