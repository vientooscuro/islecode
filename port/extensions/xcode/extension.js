'use strict';
const vscode = require('vscode');
const { ACTIVATION_GLOBS, containersFrom, preferred } = require('./lib/project');
const { DEBUG_TYPE } = require('./lib/debug');

const ACTIVE_KEY = 'rscode.xcode.active';
const COMPANIONS = ['rscode.app-log', 'rscode.frame-budget', 'rscode.ios-environment', 'rscode.xcode-previews'];
const EXCLUDE = '**/{Pods,.build,Carthage,DerivedData,SourcePackages,node_modules}/**';
const COMMANDS = ['run', 'build', 'stop', 'cancel', 'clean', 'debug', 'test', 'chooseScheme', 'chooseDestination', 'openInXcode', 'openSimulator', 'pairDevice', 'profileInstruments'];

/** What the other files share: the activation context, the output channel, the project found, running children. */
function createEnvironment(context) {
	let output;
	return {
		context,
		containers: [],
		refreshProjects() { return refresh(this); },
		running: new Set(),
		get output() {
			output ??= vscode.window.createOutputChannel('Xcode');
			return output;
		},
		get root() {
			const folders = vscode.workspace.workspaceFolders;
			const file = this.container?.path;
			let best;
			for (const { uri } of folders ?? []) {
				if (file?.startsWith(uri.fsPath + '/') && (!best || best.length < uri.fsPath.length)) best = uri.fsPath;
			}
			return best ?? folders?.[0]?.uri.fsPath;
		},
		get container() {
			const configured = vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath');
			if (typeof configured === 'string' && configured) {
				for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
					const path = require('node:path').resolve(uri.fsPath, configured);
					const container = this.containers.find(item => item.path === path);
					if (container) return container;
				}
				// An explicit workspace must not fall through to an unrelated project.
				return undefined;
			}
			return preferred(this.containers, this.sweetpadWorkspace ?? context.workspaceState?.get('rscode.xcode.container'), '/');
		},
	};
}

async function discover(env) {
	if (process.platform !== 'darwin') {
		return [];
	}
	const files = await vscode.workspace.findFiles(`{${ACTIVATION_GLOBS.join(',')}}`, EXCLUDE, 200);
	return containersFrom(files.map(file => file.fsPath));
}

async function refresh(env) {
	const pending = env.discovery = discover(env);
	const containers = await pending;
	if (env.discovery !== pending) return;
	env.containers = containers;
	if (containers.length && !env.registered) {
		env.registered = true;
		registerProject(env);
		activateCompanions();
	} else if (env.registered) {
		env.updateTests();
		env.refreshTree();
	}
	env.destinationChanged?.fire();
	if (env.registered) require('./ui').refreshToolbar(env);
	env.refreshReports?.();
	await vscode.commands.executeCommand('setContext', ACTIVE_KEY, env.containers.length > 0);
}

// They need an Apple project too: told of it here, one walk of the folder serves them all.
function activateCompanions() {
	for (const id of COMPANIONS) {
		// Not awaited: they ask for this extension's API.
		void vscode.extensions?.getExtension(id)?.activate?.()?.then?.(undefined, error => console.error(`[xcode] ${id}: ${error.message}`));
	}
}

// A move can report just the bundle directory, with no event for its marker.
function watchProjects(env) {
	const patterns = [...ACTIVATION_GLOBS, '**/*.xcodeproj', '**/*.xcworkspace'];
	const watcher = vscode.workspace.createFileSystemWatcher(`{${patterns.join(',')}}`, false, true, false);
	let timer;
	const changed = ({ fsPath }) => {
		const marker = fsPath.endsWith('.xcodeproj') ? fsPath + '/project.pbxproj'
			: fsPath.endsWith('.xcworkspace') ? fsPath + '/contents.xcworkspacedata' : fsPath;
		if (!containersFrom([marker]).length) return;
		clearTimeout(timer);
		timer = setTimeout(() => refresh(env).catch(error => env.output.appendLine(error.message)), 120);
	};
	watcher.onDidCreate(changed);
	watcher.onDidDelete(changed);
	return { dispose() { clearTimeout(timer); watcher.dispose(); } };
}

exports.activate = async context => {
	const env = createEnvironment(context);
	const api = require('./api').create(env);
	// Project commands are gated on this key: anywhere but macOS, or without an Xcode project, it stays false.
	await vscode.commands.executeCommand('setContext', ACTIVE_KEY, false);
	if (process.platform !== 'darwin') {
		return api;
	}
	// Track stops before F5 creates an adapter, even while project discovery is pending.
	if (vscode.debug.registerDebugAdapterTrackerFactory) {
		context.subscriptions.push(...require('./memory').register(context));
	}
	// A local window can select Xcode, create a project or monitor running apps before opening a project.
	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.xcode.monitorApp', () => require('./lib/metric-sessions').monitor(env)),
		vscode.commands.registerCommand('rscode.xcode.stopMonitoring', () => env.metrics?.stopMonitoring()),
	);
	context.subscriptions.push(vscode.commands.registerCommand('rscode.xcode.newProject', () => require('./targets').createProject(env)));
	context.subscriptions.push(vscode.commands.registerCommand('rscode.xcode.selectVersion', () => require('./lib/xcode-version').selectVersion(vscode)));
	// The workbench finds projects by itself, also one this extension leaves out.
	context.subscriptions.push(vscode.commands.registerCommand('rscode.xcode.cleanBuildFolder', paths => require('./commands').cleanBuildFolder(env, paths)));
	// Builds and tests for the worktree of an agent's task. The workbench alone calls it.
	let agents;
	context.subscriptions.push(vscode.commands.registerCommand('_isle.xcode.buildFor', request => (agents ??= require('./agent-build').createHandler(env))(request)));
	// A crash report opens in its editor in any folder, with or without an Xcode project.
	context.subscriptions.push(...require('./crash-editor').register(context));
	// SweetPad and the debugger can activate us before the first project exists.
	context.subscriptions.push(
		watchProjects(env),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			// A failed or pending search must never leave the previous workspace's reports actionable.
			env.containers = [];
			env.refreshReports?.();
			return refresh(env).catch(error => env.output.appendLine(error.message));
		}),
		{ dispose: () => stopAll(env) },
	);
	await refresh(env);
	return api;
};

function registerProject(env) {
	const { context } = env;
	env.destinationChanged ??= new vscode.EventEmitter();
	context.subscriptions.push(env.destinationChanged);
	for (const name of COMMANDS) {
		// The modules load on first use.
		context.subscriptions.push(vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => require('./commands')[name](env, ...args)));
	}
	const provider = {
		provideDebugConfigurations: () => require('./lib/debug').dynamicConfigurations(),
		resolveDebugConfiguration: (folder, config, token) => require('./debug-provider').resolve(env, folder, config, token),
	};
	context.subscriptions.push(
		vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, provider, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
		vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
			createDebugAdapterDescriptor(session) {
				if (session.configuration.noDebug !== true || session.configuration.request !== 'launch') return;
				const { RunAdapter } = require('./run-adapter');
				return new vscode.DebugAdapterInlineImplementation(new RunAdapter(env, session));
			},
		}),
		require('./ui').watchDestination(env),
		...require('./testing').register(env),
		...require('./reports').register(env),
		...require('./diagnostics-commands').register(env),
		...require('./distribution').register(env),
		...require('./size').register(env),
		...require('./tree').register(env),
		...require('./files').register(env),
		...require('./model-events').register(env),
		...require('./target-settings').register(env),
		...require('./targets').register(env),
		...require('./schemes-commands').register(env),
		...require('./signing').register(env),
	);
}

function stopAll(env) {
	env.discovery = undefined;
	env.testsChanged?.dispose();
	env.destinationChanged?.dispose();
	for (const controller of [...env.running, ...env.launches ?? []]) {
		controller.abort();
	}
	env.running.clear();
}

exports.deactivate = () => {};
