'use strict';
const vscode = require('vscode');

const ACTIVE_KEY = 'rscode.environment.active';
const VIEW = 'rscode.environment.view';
const FOCUS_DEBOUNCE_MS = 1500;
// Switching back and forth between windows refreshes at most this often; Refresh always runs.
const FOCUS_MIN_INTERVAL_MS = 30000;
const COMMANDS = ['refresh', 'selectXcode', 'restartExtensions', 'openSoftwareUpdate', 'showCommand', 'downloadPlatform', 'cleanProjectDerivedData', 'cleanOldDerivedData', 'revealDerivedData', 'podInstall', 'bundleInstall', 'resolvePackages', 'lfsPull', 'setUpWorktree', 'openSettings', 'show'];

/** Owns the probes, the latest facts and verdicts, the tree and the status bar item. */
class Controller {
	constructor(context) {
		const { Probes } = require('./lib/probes');
		const { EnvironmentTree } = require('./lib/view');
		this.context = context;
		this.tree = new EnvironmentTree(vscode);
		this.facts = undefined;
		this.results = [];
		this.lastRefresh = 0;
		this.tasks = new Set();
		this.status = vscode.window.createStatusBarItem('rscode.environment.status', vscode.StatusBarAlignment.Left, 0);
		this.status.name = 'Environment';
		this.status.command = 'rscode.environment.show';
		this.probes = new Probes({
			capture: require('./lib/exec').capture,
			fs: require('node:fs/promises'),
			findFiles: async (glob, max) => (await vscode.workspace.findFiles(glob, '**/{Pods,.build,Carthage,DerivedData,SourcePackages,node_modules,.git}/**', max)).map(uri => uri.fsPath),
		}, () => this.input());
	}

	root() {
		return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	}

	settings() {
		const config = vscode.workspace.getConfiguration('rscode.environment');
		return { warningGB: config.get('disk.warningGB', 30), errorGB: config.get('disk.errorGB', 10), olderThanDays: config.get('derivedData.olderThanDays', 14) };
	}

	input() {
		const xcode = vscode.extensions.getExtension('rscode.xcode');
		const sweetpad = vscode.workspace.getConfiguration('sweetpad.build');
		const saved = key => vscode.workspace.getConfiguration('rscode.xcode').inspect(key)?.globalValue;
		const configured = xcode ? saved('projectApplicationPaths')?.[this.root()] || saved('applicationPath') : undefined;
		const text = value => typeof value === 'string' && value ? value : undefined;
		return {
			root: this.root(),
			env: { developerDir: process.env.DEVELOPER_DIR, xcodeApp: process.env.RSCODE_XCODE_APP },
			configuredXcodeApp: xcode ? (typeof configured === 'string' ? configured : '') : undefined,
			xcodeExtension: !!xcode,
			configuredContainer: text(sweetpad.get('xcodeWorkspacePath')),
			configuredDerivedData: text(sweetpad.get('derivedDataPath')),
			worktreeSetup: vscode.workspace.getConfiguration('rscode.environment').get('worktreeSetup', []),
			olderThanDays: this.settings().olderThanDays,
		};
	}

	/** The Xcode extension's scheme choice, without asking and without activating it. */
	async xcodeSelection() {
		const xcode = vscode.extensions.getExtension('rscode.xcode');
		if (!xcode?.isActive || typeof xcode.exports?.selection !== 'function') return undefined;
		return xcode.exports.selection({ ask: false }).catch(() => undefined);
	}

	show(facts) {
		const { evaluate, worst } = require('./lib/checks');
		this.facts = facts;
		// A Gemfile alone activates the extension; the view stays hidden unless the folder turns out to be an Apple project.
		if (facts.relevant !== undefined && facts.relevant !== this.relevant) {
			this.relevant = facts.relevant;
			vscode.commands.executeCommand('setContext', ACTIVE_KEY, facts.relevant);
		}
		if (this.relevant === false) {
			this.status.hide();
			return;
		}
		this.results = evaluate(facts, this.settings());
		this.tree.update(this.results);
		const error = worst(this.results);
		if (error) {
			this.status.text = `$(error) ${error.label}`;
			this.status.tooltip = `${error.label}: ${error.summary}`;
			this.status.show();
		} else {
			this.status.hide();
		}
	}

	/** Starts a gathering; one already running goes stale, and the probes it started keep running for this one. */
	refresh({ force = false } = {}) {
		if (!this.root()) return Promise.resolve();
		this.lastRefresh = Date.now();
		return this.probes.gather({ force, onUpdate: facts => this.show(facts) })
			.then(facts => facts && this.show(facts))
			.catch(error => console.error('[environment]', error));
	}

	/** Refreshes when a task this view started ends. */
	afterTask(execution) {
		if (execution) this.tasks.add(execution);
	}

	onTaskEnded(execution) {
		if (this.tasks.delete(execution)) this.refresh({ force: true });
	}

	dispose() {
		this.probes.dispose();
		this.tree.dispose();
		this.status.dispose();
	}
}

function debounce(fn, ms) {
	let timer;
	const run = (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), ms);
	};
	run.dispose = () => clearTimeout(timer);
	return run;
}

exports.activate = async context => {
	await vscode.commands.executeCommand('setContext', ACTIVE_KEY, false);
	if (process.platform !== 'darwin') return;
	const controller = new Controller(context);
	const actions = require('./lib/actions').createActions(vscode, controller);
	for (const name of COMMANDS) {
		context.subscriptions.push(vscode.commands.registerCommand(`rscode.environment.${name}`, (...args) => actions[name](...args)));
	}
	const onFocus = debounce(() => Date.now() - controller.lastRefresh >= FOCUS_MIN_INTERVAL_MS && controller.refresh(), FOCUS_DEBOUNCE_MS);
	const onFiles = debounce(() => controller.refresh(), FOCUS_DEBOUNCE_MS);
	const watcher = vscode.workspace.createFileSystemWatcher('{**/Podfile,**/Podfile.lock,**/Pods/Manifest.lock,**/Package.resolved,**/.gitattributes}');
	watcher.onDidCreate(onFiles);
	watcher.onDidChange(onFiles);
	watcher.onDidDelete(onFiles);
	context.subscriptions.push(
		controller,
		watcher,
		onFocus,
		onFiles,
		vscode.window.registerTreeDataProvider(VIEW, controller.tree),
		vscode.window.onDidChangeWindowState(state => {
			if (state.focused && vscode.workspace.getConfiguration('rscode.environment').get('refreshOnFocus', true)) onFocus();
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (['rscode.environment', 'rscode.xcode.applicationPath', 'rscode.xcode.projectApplicationPaths', 'sweetpad.build'].some(section => event.affectsConfiguration(section))) controller.refresh({ force: true });
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => controller.refresh({ force: true })),
		vscode.tasks.onDidEndTaskProcess(event => controller.onTaskEnded(event.execution)),
	);
	controller.refresh();
	return { refresh: () => controller.refresh({ force: true }), results: () => controller.results };
};

exports.deactivate = () => {};
exports.Controller = Controller;
