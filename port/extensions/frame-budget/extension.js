'use strict';
// Frame Budget: the stage times of each frame of a running app against a per-frame budget, live in the panel. Samples
// come from the app's output (a Run or debug session of rscode.xcode, other debug sessions, a device console) matched
// by `rscode.frameBudget.patterns`, from os_signpost intervals of a simulator app, and from saved traces and logs.
const vscode = require('vscode');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { compilePatterns } = require('./lib/patterns');
const { FrameBudgetModel } = require('./lib/model');
const { FrameBudgetView, VIEW } = require('./lib/view');
const { Sources, exportTables } = require('./lib/sources');
const { DEBUG_TYPES, createTracker } = require('./lib/dap');
const { importText } = require('./lib/importer');
const { makeBaseline, parseBaseline, compare } = require('./lib/baseline');
const { report } = require('./lib/report');

const SECTION = 'rscode.frameBudget';
const RUNNING = 'rscode.frameBudget.running';
const SHOWN = 'rscode.frameBudget.shown';
// Only macOS has rscode.xcode.active and rscode.environment.active.
const PROJECTS = '{**/project.pbxproj,**/contents.xcworkspacedata,Package.swift}';
const EXCLUDE = '**/{Pods,.build,Carthage,DerivedData,SourcePackages,node_modules}/**';
const MAX_IMPORT = 512 * 1024 * 1024;
const MAX_BASELINE = 64 * 1024 * 1024;

const config = () => vscode.workspace.getConfiguration(SECTION);
const clamp = (value, low, high, fallback) => (Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Number(value))) : fallback);

/** A setting an untrusted workspace may not set: its own value is ignored there (restrictedConfigurations). */
function trusted(name) {
	if (vscode.workspace.isTrusted) return config().get(name);
	const inspected = config().inspect?.(name);
	return inspected?.globalValue ?? inspected?.defaultValue;
}

let compiled = { key: undefined, patterns: [], errors: [] };
function patterns() {
	const entries = trusted('patterns');
	const key = JSON.stringify(entries ?? null);
	if (key !== compiled.key) compiled = { key, ...compilePatterns(entries) };
	return compiled;
}

function settings() {
	const names = config().get('signpostNames');
	const launch = trusted('launchArguments');
	return {
		patterns: patterns().patterns,
		filter: {
			subsystem: String(config().get('signpostSubsystem') ?? ''),
			category: String(config().get('signpostCategory') ?? ''),
			names: new Set(Array.isArray(names) ? names.filter(name => typeof name === 'string' && name) : []),
		},
		launchArguments: Array.isArray(launch) ? launch.filter(item => typeof item === 'string') : [],
	};
}

const shape = () => ({
	budgetMs: clamp(config().get('budgetMs'), 1, 1000, 33.3),
	totalStage: String(config().get('frameStage') ?? ''),
	capacity: Math.floor(clamp(config().get('windowFrames'), 30, 10000, 300)),
});

let reported = '';
function reportPatternErrors() {
	const { errors } = patterns();
	const text = errors.join('\n');
	if (text === reported) return;
	reported = text;
	if (!text) return;
	const open = 'Open Settings';
	void Promise.resolve(vscode.window.showWarningMessage(`Frame Budget: ${errors.length === 1 ? 'a pattern does' : `${errors.length} patterns do`} not compile. ${errors[0]}`, open)).then(choice => {
		if (choice === open) return vscode.commands.executeCommand('workbench.action.openSettings', `${SECTION}.patterns`);
	});
}

/** Where baselines are kept: the workspace's storage, or the extension's when no folder is open. */
const baselineFolder = context => vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'baselines');
const fileName = name => `${name.replace(/[^\w .-]+/g, '_').replace(/^[.\s]+/, '').slice(0, 80) || 'baseline'}.json`;

async function saveBaseline(context, model) {
	const values = model.values();
	if (!values.total.length) {
		await vscode.window.showInformationMessage('Frame Budget: there are no frames to save yet.');
		return;
	}
	const inWorkspace = { label: 'Save in Workspace Storage', where: 'storage' };
	const toFile = { label: 'Save to a File...', where: 'file' };
	const where = (await vscode.window.showQuickPick([inWorkspace, toFile], { title: 'Save Baseline' }))?.where;
	if (!where) return;
	const name = await vscode.window.showInputBox({ title: 'Baseline Name', value: new Date().toISOString().slice(0, 16).replace('T', ' '), validateInput: value => (value.trim() ? undefined : 'Enter a name.') });
	if (!name) return;
	const { budgetMs, totalStage } = model;
	const json = JSON.stringify(makeBaseline({ name: name.trim(), values, budgetMs, totalStage, source: model.source }));
	let target;
	if (where === 'storage') {
		const folder = baselineFolder(context);
		await vscode.workspace.fs.createDirectory(folder);
		target = vscode.Uri.joinPath(folder, fileName(name.trim()));
	} else {
		target = await vscode.window.showSaveDialog({ title: 'Save Baseline', saveLabel: 'Save', filters: { 'Frame Budget Baseline': ['json'] } });
		if (!target) return;
	}
	try {
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(json));
		vscode.window.setStatusBarMessage?.(`Frame Budget: saved the baseline ${name.trim()} (${values.total.length} frames).`, 5000);
	} catch (error) {
		await vscode.window.showErrorMessage(`Frame Budget: could not save the baseline: ${error.message}`);
	}
}

async function compareBaseline(context, model) {
	const folder = baselineFolder(context);
	let saved = [];
	try {
		saved = (await vscode.workspace.fs.readDirectory(folder)).filter(([name, type]) => type === (vscode.FileType?.File ?? 1) && name.endsWith('.json')).map(([name]) => name).sort().reverse();
	} catch {}
	const open = { label: 'Open a File...', file: true };
	const picked = await vscode.window.showQuickPick([...saved.map(name => ({ label: name.slice(0, -5), uri: vscode.Uri.joinPath(folder, name) })), open], { title: 'Compare with Baseline' });
	if (!picked) return;
	let uri = picked.uri;
	if (picked.file) {
		uri = (await vscode.window.showOpenDialog({ title: 'Open Baseline', canSelectMany: false, filters: { 'Frame Budget Baseline': ['json'] } }))?.[0];
		if (!uri) return;
	}
	let baseline;
	try {
		const stat = await vscode.workspace.fs.stat(uri);
		if (stat.size > MAX_BASELINE) throw new Error('the file is larger than 64 MB');
		baseline = parseBaseline(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
	} catch (error) {
		baseline = error;
	}
	if (baseline instanceof Error) {
		await vscode.window.showErrorMessage(`Frame Budget: could not read the baseline: ${baseline.message}`);
		return;
	}
	const values = model.values();
	if (!values.total.length) {
		await vscode.window.showInformationMessage('Frame Budget: there are no frames to compare yet. Run the app, then compare.');
		return;
	}
	model.setComparison(compare(baseline, values));
	await vscode.commands.executeCommand(`${VIEW}.focus`);
}

async function exportReport(model) {
	const stats = model.stats();
	if (!stats.frames) {
		await vscode.window.showInformationMessage('Frame Budget: there are no frames to report yet.');
		return;
	}
	const text = report({ stats, source: model.source, comparison: model.comparison });
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
	const name = `frame-budget-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`;
	const target = await vscode.window.showSaveDialog({ title: 'Export Report', saveLabel: 'Export', defaultUri: folder ? vscode.Uri.joinPath(folder, name) : undefined, filters: { Markdown: ['md'] } });
	if (!target) return;
	try {
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(text));
		await vscode.window.showTextDocument?.(target);
	} catch (error) {
		await vscode.window.showErrorMessage(`Frame Budget: could not export the report: ${error.message}`);
	}
}

/** Reads saved files into a cleared model: tables exported from a trace, NDJSON or a text log. */
async function importFiles(model, files, source) {
	const texts = [];
	for (const file of files) {
		try {
			const stat = await fsp.stat(file);
			if (stat.size > MAX_IMPORT) throw new Error('the file is larger than 512 MB');
			texts.push(await fsp.readFile(file, 'utf8'));
		} catch (error) {
			await vscode.window.showErrorMessage(`Frame Budget: could not read ${path.basename(file)}: ${error.message}`);
			return;
		}
	}
	model.setPaused(false);
	model.clear();
	model.setSource(source);
	const total = { samples: 0, unmatched: 0, kind: 'text' };
	for (const text of texts) {
		const counts = await importText(text, { patterns: patterns().patterns, filter: settings().filter, add: (samples, t) => model.add(samples, t) });
		total.samples += counts.samples;
		total.unmatched += counts.unmatched;
		if (counts.kind !== 'text') total.kind = counts.kind;
	}
	model.flush();
	model.snapshot();
	const name = source.label.replace(/^[^:]*: /, '');
	if (!total.samples) {
		const hint = total.kind === 'text' ? 'No line matches rscode.frameBudget.patterns.' : 'No signpost interval or log message passes the signpost settings and the patterns.';
		await vscode.window.showWarningMessage(`Frame Budget: ${name} has no frame times. ${hint}`);
		return;
	}
	vscode.window.setStatusBarMessage?.(`Frame Budget: imported ${total.samples} samples into ${model.stats().sessionFrames} frames${total.unmatched ? `, ${total.unmatched} signposts without an end` : ''}.`, 8000);
}

/** An xctrace .trace bundle: its os-signpost and os-log tables exported to a temporary folder, then imported. */
async function importTraceBundle(model, sources, trace) {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rscode-frame-budget-'));
	try {
		const files = await exportTables(sources.exec, trace, dir);
		if (!files.length) {
			await vscode.window.showErrorMessage(`Frame Budget: xctrace could not export ${path.basename(trace)}.`);
			return;
		}
		await importFiles(model, files, { label: `Trace: ${path.basename(trace)}` });
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
}

async function chooseImport(model, sources, mac) {
	const formats = ['xml', 'ndjson', 'json', 'jsonl', 'log', 'txt'];
	if (mac) formats.unshift('trace');
	const picked = await vscode.window.showOpenDialog({
		title: 'Import Trace or Log', canSelectMany: false, canSelectFiles: true, canSelectFolders: false,
		filters: { 'Traces and Logs': formats, 'All Files': ['*'] },
	});
	const file = picked?.[0]?.fsPath;
	if (!file) return;
	await vscode.commands.executeCommand(`${VIEW}.focus`);
	if (file.endsWith('.trace')) {
		if (!mac) return vscode.window.showWarningMessage('Open an exported trace table or log. Reading a .trace bundle requires Xcode on macOS.');
		await importTraceBundle(model, sources, file);
	} else await importFiles(model, [file], { label: `File: ${path.basename(file)}` });
}

/** Subscribes to the simulator Runs and debug sessions of rscode.xcode when it is installed. */
async function observeRuns(context, takeLine, model) {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	if (!extension) return;
	try {
		const api = await extension.activate();
		const subscription = api?.observeAppOutput?.(line => {
			if (typeof line?.text !== 'string') return;
			if (!model.source) model.setSource({ label: line.source === 'debug' ? 'Debug Session Output' : 'Run Output', device: line.udid ? `Simulator ${line.udid}` : undefined });
			takeLine(line.text);
		});
		if (subscription) context.subscriptions.push(subscription);
	} catch {}
}

exports.activate = (context, platform = process.platform) => {
	const mac = platform === 'darwin';
	let view;
	// The view shows in an Apple project, and in any other once a command or a frame time needs it.
	let shown;
	const show = () => (shown ??= Promise.resolve(vscode.commands.executeCommand('setContext', SHOWN, true)));
	const model = new FrameBudgetModel({ ...shape(), post: message => view?.post(message) });
	const setRunning = label => {
		void vscode.commands.executeCommand('setContext', RUNNING, !!label);
		model.running = label;
		model.snapshot();
	};
	const sources = new Sources({ vscode, model, settings, setRunning, importTrace: (files, source) => importFiles(model, files, source) });
	const takeLine = text => {
		if (sources.line(text)) void show();
	};
	const actions = {
		clear: () => model.clear(),
		saveBaseline: () => saveBaseline(context, model),
		compare: () => compareBaseline(context, model),
		clearComparison: () => model.setComparison(undefined),
		exportReport: () => exportReport(model),
		settings: () => vscode.commands.executeCommand('workbench.action.openSettings', SECTION),
		importFile: () => chooseImport(model, sources, mac),
	};
	if (mac) Object.assign(actions, {
		attachSimulator: () => sources.attachSimulator(),
		launchOnDevice: () => sources.launchOnDevice(),
		recordDevice: () => sources.recordDevice(),
		stop: () => sources.stop(),
	});
	view = new FrameBudgetView({ vscode, context, model, actions });
	reportPatternErrors();
	const debugTracker = {
		createDebugAdapterTracker: () => createTracker(text => {
			if (!model.source) model.setSource({ label: 'Debug Session Output' });
			takeLine(text);
		}),
	};
	const command = (name, run) => vscode.commands.registerCommand(`${SECTION}.${name}`, run);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VIEW, view),
		...(vscode.debug.registerDebugAdapterTrackerFactory ? DEBUG_TYPES.map(type => vscode.debug.registerDebugAdapterTrackerFactory(type, debugTracker)) : []),
		...Object.entries(actions).filter(([name]) => name !== 'settings').map(([name, run]) => command(name, async () => {
			await show();
			if (['attachSimulator', 'launchOnDevice', 'recordDevice'].includes(name)) await vscode.commands.executeCommand(`${VIEW}.focus`);
			return run();
		})),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(`${SECTION}.patterns`)) reportPatternErrors();
			if (['budgetMs', 'frameStage', 'windowFrames'].some(name => event.affectsConfiguration(`${SECTION}.${name}`))) model.configure(shape());
		}),
		vscode.workspace.onDidGrantWorkspaceTrust?.(() => reportPatternErrors()) ?? { dispose() {} },
		sources, view, model,
	);
	if (mac) void observeRuns(context, takeLine, model);
	else void vscode.workspace.findFiles(PROJECTS, EXCLUDE, 1).then(files => files.length && show(), () => {});
};

exports.deactivate = () => {};
