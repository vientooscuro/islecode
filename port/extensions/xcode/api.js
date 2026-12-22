'use strict';
// What other extensions of the port (rscode.xcode-previews) may call, returned from activate(): the chosen scheme,
// configuration and destination, and a runner that builds like Run does (waits for the build server's lock, logs to
// the Xcode output channel). Methods are bound to one activation; nothing here runs on its own.
exports.create = env => ({
	version: 1,
	/** The path of the project or workspace SweetPad and the toolbar have selected, once `activate` found it. */
	containerPath: () => env.container?.path,
	memoryGraphTarget: (session, ordinal) => env.metrics?.graphTarget(session, ordinal),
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
		const container = env.container;
		const session = env.reports.start({ action, scheme, configuration, destination: label, container, cancel });
		if (!session) return session;
		const buildArguments = (args, environment) => require('./signing-source').signBuild(env, args, { destination, device: require('./build').deviceOf(destination), environment });
		if (!session.progress) return { ...session, buildArguments };
		return {
			...session,
			buildArguments,
			async withBuildProgress(command, readEnvironment, execute) {
				const options = { env: {}, readEnvironment, onBuildProgress: session.progress };
				try {
					return await require('./lib/build-service').withProgress(command, options, ready => {
						if (!require('vscode').workspace.isTrusted || env.container?.path !== container.path) throw new Error('The Xcode project changed.');
						return execute(ready.env);
					});
				} finally {
					session.buildEnded();
				}
			},
		};
	},
	/** Share the toolbar display name with the status item without exposing the device ID. */
	observeDestination(listener) {
		const vscode = require('vscode');
		const update = () => {
			if (!env.container) return listener(undefined);
			const { destination } = require('./ui').currentSelection(env);
			if (require('./lib/selection').isMac(destination)) return listener({ mac: destination.type });
			listener(destination ? { label: require('./lib/destination-picker').destinationName(destination) } : { mac: undefined });
		};
		env.destinationChanged ??= new vscode.EventEmitter();
		const selection = env.destinationChanged.event(update);
		update();
		return selection;
	},
	/**
	 * Lines a simulator Run or debug session prints, as { udid, bundleId, stream: 'stdout'|'stderr', text }, with
	 * `source: 'debug'` for a debug session. A Run that
	 * starts while no extension has ever observed passes its lines to the Xcode output alone (run.js::forward).
	 * `captureRun()`, while true, makes a simulator Run launch through this extension instead of SweetPad's terminal,
	 * so that its output reaches the listener.
	 */
	observeAppOutput(listener, { captureRun } = {}) {
		const listeners = env.appOutput ??= new Set();
		const capture = env.appOutputCapture ??= new Set();
		listeners.add(listener);
		if (captureRun) capture.add(captureRun);
		return { dispose: () => void (listeners.delete(listener), capture.delete(captureRun)) };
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
	/**
	 * Builds, installs and launches the scheme on an iOS simulator through Run's own console launch, so its lines reach
	 * observeAppOutput listeners and the Xcode output, and Xcode: Stop ends it. `environment` ({ NAME: 'value' }) goes to
	 * the app (through simctl's SIMCTL_CHILD_ prefix) on top of the scheme's diagnostics; `args` go after the scheme's.
	 * `selection` (from selection()) skips the picker. onLaunch({ udid, bundleId }) when the built app is launched. Resolves
	 * { code } when the app exits, { aborted: true } when `signal` or Stop ends it, undefined when the picker is cancelled.
	 * The `rscode-xcode` debug configuration takes the same variables as `launchEnvironment`.
	 */
	launchSimulatorApp: options => require('./run').launchSimulatorApp(env, options),
	parseLaunch: text => require('./lib/simctl').parseLaunch(text),
	/** Defer automatic test discovery for this preview until its simulator work is done. */
	holdSimulator: udid => require('./lib/simulator-use').hold(env, udid.toUpperCase()),
	isDebuggingSimulator: udid => env.runSimulators?.has(udid.toUpperCase()) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === udid.toUpperCase()),
	isSimulatorDebugSession: session => require('./debug-provider').isSimulatorDebugSession(env, session),
	simulatorStop: session => require('./debug-provider').simulatorAttach(env, session)?.stop,
	/** Source membership in the container selected by SweetPad. A target ID is local to one project. */
	async targetsForFile(file, containerPath) {
		return (await this.membership(file, containerPath)).targets;
	},
	/**
	 * `targets` compile the file, `members` have it in any build phase (a framework's header, for one). `synced`: it is
	 * in a synchronized folder, so the project file does not change with it. The file itself may be gone.
	 */
	async membership(file, containerPath) {
		const found = { targets: [], members: [], synced: false };
		const container = env.containers.find(item => item.path === containerPath);
		if (!container || !require('vscode').workspace.isTrusted) return found;
		const roots = require('./project-edit').folders().filter(root => containerPath.startsWith(root + '/'));
		const { insideWorkspace } = require('./lib/safe');
		if (!roots.length || !await insideWorkspace(file, roots)) return found;
		let paths = [containerPath];
		if (container.kind === 'workspace') {
			const data = containerPath + '/contents.xcworkspacedata';
			if (!await insideWorkspace(data, roots)) return found;
			const text = await require('node:fs/promises').readFile(data, 'utf8');
			paths = require('./lib/xcworkspace').projectsOf(text, containerPath);
		}
		const cache = require('./tree').projects(env);
		for (const path of paths) {
			if (!await insideWorkspace(path + '/project.pbxproj', roots)) continue;
			const { project } = await cache.get(path);
			const item = project?.locate(file);
			for (const target of item?.targets ?? []) {
				const synced = item.kind === 'synced';
				if (synced && !target.member) continue;
				found.synced ||= synced;
				found.members.push(path + ':' + target.id);
				if (synced || target.phase === 'sources') found.targets.push(path + ':' + target.id);
			}
		}
		return found;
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
