import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const { register } = require('../reports');
const dialog = vscode.window as any;
const createPanel = dialog.createWebviewPanel;
const command = (name: string, ...args: any[]) => state.registered.get('rscode.xcode.' + name)!(...args);
const roots = () => state.treeViews.get('rscode.xcode.reports').treeDataProvider.getChildren();
let env: any, dir: string, root: string, subscriptions: any[];
let updated: PromiseWithResolvers<any>;

beforeEach(() => {
	reset();
	dir = realpathSync(mkdtempSync(join(tmpdir(), 'xcode-reports-')));
	root = join(dir, 'Workspace');
	mkdirSync(root);
	state.folders = [{ uri: vscode.Uri.file(root) }];
	const container = { path: join(root, 'Project.xcodeproj') };
	env = { context: { extensionUri: vscode.Uri.file('/ext') }, container, containers: [container], running: new Set() };
	updated = Promise.withResolvers<any>();
	dialog.createWebviewPanel = (id: string, title: string, _column: number, options: any) => {
		const panel = createPanel(id, title);
		panel.webview.options = options;
		panel.visible = true;
		panel.dispose = () => panel.disposeHandlers.forEach((f: any) => f());
		panel.onDidChangeViewState = (listener: any) => {
			panel.change = listener;
			return { dispose() {} };
		};
		panel.webview.postMessage = async (value: any) => {
			panel.posted.push(structuredClone(value));
			updated.resolve(value);
			return true;
		};
		return panel;
	};
	subscriptions = register(env);
});
afterEach(() => {
	subscriptions.forEach(d => d.dispose());
	dialog.createWebviewPanel = createPanel;
	delete dialog.showSaveDialog;
	rmSync(dir, { recursive: true, force: true });
});

function open() {
	command('openLatestReport');
	const panel = state.panels[0];
	panel.receive({ type: 'ready' });
	return panel;
}

const buildTitle = () => state.contextKeys.get('rscode.xcode.buildProgress');

test('build title follows real counters, preserves the current phase and drops pending updates on cancellation', async () => {
	const done = Promise.withResolvers<any>();
	let launch: any;
	const job = require('../ui').waitForBuilds(env, (options: any) => {
		launch = options;
		return done.promise;
	}, { report: { action: 'build', scheme: 'Signal', configuration: 'Debug' } });
	expect(buildTitle()).toEqual({ id: 1, action: 'Build', scheme: 'Signal', phase: 'Pre-planning' });
	launch.onStdout("CompileC /out/Station.o /src/Station.m normal arm64 objective-c (in target 'Library' from project 'Demo')");
	for (let i = 1; i <= 34; i++) launch.onBuildProgress({ completed: i, total: 48, percent: 69.8 });
	expect(buildTitle().completed).toBeUndefined();
	await Bun.sleep(150);
	expect(buildTitle()).toEqual({ id: 1, action: 'Build', scheme: 'Signal', phase: 'Compiling Objective-C', completed: 34, total: 48, percent: 69.8 });
	launch.onStdout('SwiftCompile normal arm64 Compiling /src/Private.swift');
	launch.onStdout('SwiftDriverJobDiscovery normal arm64 Compiling Private.swift');
	launch.onBuildProgress({ completed: 45, total: 80, percent: 56, ignored: 'private' });
	launch.onStderr('warning: output must stay out of the title');
	await Bun.sleep(150);
	expect(buildTitle()).toEqual({ id: 1, action: 'Build', scheme: 'Signal', phase: 'Compiling Swift', completed: 45, total: 80, percent: 56 });
	launch.onStdout('Ld /out/Signal');
	done.resolve({ aborted: true });
	await job;
	expect(buildTitle()).toBeUndefined();
	launch.onBuildProgress({ completed: 80, total: 80 });
	await Bun.sleep(150);
	expect(buildTitle()).toBeUndefined();
});

test('build title restores an overlapping build, resets on retry and ignores obsolete workspace events', async () => {
	const trace = env.reports.start({ action: 'run', scheme: 'App' });
	trace.line('Building 12 of 2182 tasks');
	trace.line('Compiling View.swift');
	const newer = env.reports.start({ action: 'archive', scheme: 'Store' });
	expect(buildTitle()).toEqual({ id: 2, action: 'Archive', scheme: 'Store', phase: 'Pre-planning' });
	newer.finish({ code: 1 });
	expect(buildTitle()).toEqual({ id: 1, action: 'Run', scheme: 'App', phase: 'Compiling Swift', completed: 12, total: 2182 });
	trace.retry();
	expect(buildTitle()).toEqual({ id: 1, action: 'Run', scheme: 'App', phase: 'Pre-planning' });
	trace.line('CodeSign /tmp/Product.app');
	env.container = undefined;
	env.refreshReports();
	trace.line('Compiling View.swift');
	trace.finish({ code: 0 });
	await Bun.sleep(150);
	expect(buildTitle()).toBeUndefined();
});

test('build title still changes phase past the report limit and releases the build count during tests', async () => {
	const trace = env.reports.start({ action: 'test', scheme: 'Mobile' });
	for (let i = 0; i < 2020; i++) trace.line('CompileC /a.o /a.mm');
	trace.line('Building 54 of 56 tasks');
	trace.line('Ld /out/Mobile');
	await Bun.sleep(150);
	expect(buildTitle()).toMatchObject({ phase: 'Linking', completed: 54, total: 56 });
	trace.line('Testing started');
	await Bun.sleep(150);
	expect(buildTitle()).toEqual({ id: 1, action: 'Test', scheme: 'Mobile', phase: 'Running Tests' });
	trace.finish({ code: 0 });
	expect(buildTitle()).toBeUndefined();
});

test('a locked database clears stale task counts while waiting and cancellation clears the title', async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	env.output = { appendLine() { started.resolve(); } };
	const job = require('../ui').waitForBuilds(env, async (options: any) => {
		options.onBuildProgress({ completed: 8, total: 42 });
		options.onStderr('error: build database failed: database is locked');
		return { code: 1 };
	}, { report: { action: 'build', scheme: 'Signal' }, signal: controller.signal });
	try {
		await started.promise;
		await Bun.sleep(150);
		expect(buildTitle()).toEqual({ id: 1, action: 'Build', scheme: 'Signal', phase: 'Waiting for Build Lock' });
	} finally {
		controller.abort();
	}
	expect(await job).toMatchObject({ aborted: true });
	expect(buildTitle()).toBeUndefined();
});

test('the delegated build title ends when the build finishes even if the launched app still owns its terminal', async () => {
	const api = require('../api').create(env);
	const job = api.beginSweetPadBuild({ action: 'run', scheme: 'App' });
	expect(buildTitle()).toMatchObject({ action: 'Run', phase: 'Pre-planning' });
	const custom = { SWBBUILDSERVICE_PATH: '/tools/service' };
	await job.withBuildProgress('xcodebuild', (name: keyof typeof custom) => custom[name], (extra: any) => {
		expect(extra).toEqual({});
		job.line('Compiling Detail.swift');
		job.progress({ completed: 12, total: 24, percent: 45.25 });
	});
	expect(buildTitle()).toBeUndefined();
	job.line('Linking App');
	job.progress({ completed: 24, total: 24 });
	await Bun.sleep(140);
	expect(buildTitle()).toBeUndefined();
	job.finish({ code: 0 });
	expect(roots()[0].children[0].item.contextValue).toBe('xcodeReport.succeeded');
});

test('local history groups the newest runs first and only accepts IDs from the current workspace', async () => {
	expect(roots().map((row: any) => row.item.command?.command)).toEqual([undefined, 'rscode.xcode.build', 'rscode.xcode.test']);
	for (const [action, scheme] of [['build', 'App'], ['test', 'Tests'], ['resolve', 'App']]) {
		const run = env.reports.start({ action, scheme });
		run.line(`warning: ${scheme}`);
		run.finish({ code: 0 });
	}
	expect(roots().map((g: any) => g.item.description)).toEqual(['App', 'Tests']);
	const [latest, older] = roots()[0].children;
	expect([latest.item.label, older.item.label]).toEqual(['Resolve Packages', 'Build']);
	expect(latest.item.contextValue).toBe('xcodeReport.succeeded');
	await command('openReport', { id: 3, file: '/other' });
	expect(state.panels).toHaveLength(0);
	await command('openReport', ...latest.item.command.arguments);
	const panel = state.panels[0];
	await panel.receive({ type: 'ready' });
	expect(panel.posted.at(-1)).toMatchObject({ report: { action: 'Resolve Packages' }, rows: [{ text: 'App' }] });
	const id = panel.posted.at(-1).report.id;
	await panel.receive({ type: 'older', id });
	expect(panel.posted.at(-1)).toMatchObject({ report: { action: 'Test' }, rows: [{ text: 'Tests' }] });
	await panel.receive({ type: 'newer', id });
	expect(panel.posted.at(-1).report.action).toBe('Test');
	state.folders = [{ uri: vscode.Uri.file(join(dir, 'Other')) }];
	env.refreshReports();
	expect(roots()[0].item.label).toBe('No Local Reports Yet');
	await command('openReport', ...latest.item.command.arguments);
	expect(state.panels).toHaveLength(1);
});

test('a live editor receives deltas, restores its snapshot and cancels only its own process', async () => {
	const controller = new AbortController(), other = new AbortController();
	env.running.add(other);
	env.running.add(controller);
	const done = Promise.withResolvers<any>();
	let line: (text: string) => void;
	const result = env.reports.run({ action: 'build', scheme: 'Example', args: ['private-argument'] }, {
		signal: controller.signal, env: { PRIVATE: 'private-value' },
	}, (options: any) => { line = options.onStdout; return done.promise; });
	const panel = open();
	const id = panel.posted.at(-1).report.id;
	expect(panel.webview.options).toMatchObject({ enableScripts: true, enableForms: false, localResourceRoots: [{ fsPath: '/ext/webview' }] });
	expect(panel.webview.html).toContain("default-src 'none'");
	expect(panel.webview.html).toContain("script-src 'nonce-");
	expect(panel.webview.html).not.toContain('unsafe-inline');
	updated = Promise.withResolvers<any>();
	line!('CreateBuildDescription');
	expect(await updated.promise).toMatchObject({ offset: 0, rows: [{ text: 'Create Build Description' }] });
	updated = Promise.withResolvers<any>();
	line!('Ld /w/Products/App normal');
	expect(await updated.promise).toMatchObject({ offset: 1, rows: [{ text: 'Link App' }] });
	await panel.receive({ type: 'cancel', id, file: 'not-accepted' });
	panel.visible = false;
	panel.change();
	await panel.receive({ type: 'cancel', id });
	expect(controller.signal.aborted).toBe(false);
	panel.visible = true;
	panel.change();
	await panel.receive({ type: 'ready' });
	expect(panel.posted.at(-1).rows).toHaveLength(2);
	await panel.receive({ type: 'cancel', id });
	expect(controller.signal.aborted).toBe(true);
	expect(other.signal.aborted).toBe(false);
	done.resolve({ aborted: true, code: null });
	await result;
	expect(panel.posted.at(-1).report).toMatchObject({ status: 'cancelled', cancellable: false });
	expect(JSON.stringify(panel.posted)).not.toMatch(/private-|\/w\//);
});

test('a refused cancellation keeps the report running and allows retry', async () => {
	let ready = false;
	const cancel = mock(() => ready);
	const run = env.reports.start({ action: 'build', scheme: 'App', cancel });
	const panel = open();
	const request = { type: 'cancel', id: panel.posted.at(-1).report.id };
	await panel.receive(request);
	expect(panel.posted.at(-1).report).toMatchObject({ status: 'running', cancelling: false, cancellable: true });
	expect(state.messages).toEqual([expect.stringContaining('Try again')]);
	ready = true;
	await panel.receive(request);
	expect(panel.posted.at(-1).report).toMatchObject({ status: 'running', cancelling: true, cancellable: false });
	await panel.receive(request);
	expect(cancel).toHaveBeenCalledTimes(2);
	run.finish({ aborted: true });
	expect(panel.posted.at(-1).report).toMatchObject({ status: 'cancelled', cancellable: false });
});

test('the editor resolves only source IDs in the current report and exports sanitized text to an explicit local file', async () => {
	const file = join(root, 'Main.swift');
	writeFileSync(file, '');
	const run = env.reports.start({ action: 'build', scheme: 'Demo' });
	run.line('    export PRIVATE=hidden');
	run.line(`${file}:1:1: error: unexpected identifier (in target 'Kit' from project 'Demo')`);
	run.finish({ code: 1 });
	const panel = open();
	const { report, rows } = panel.posted.at(-1);
	const request = { type: 'source', id: report.id, row: rows[0].id };
	await panel.receive({ ...request, file });
	await panel.receive({ ...request, row: 9999 });
	expect(state.opened).toEqual([]);
	await panel.receive(request);
	expect(state.opened).toEqual([file]);
	expect(JSON.stringify(panel.posted)).not.toContain(root);
	const output = join(root, 'Report.log');
	const link = join(root, 'Alias.log');
	const alias = join(root, 'Alias');
	symlinkSync(output, link);
	symlinkSync(root, alias);
	let destination: any;
	dialog.showSaveDialog = mock(async () => destination);
	const save = { type: 'export', id: report.id };
	await panel.receive({ ...save, path: output });
	expect(dialog.showSaveDialog).not.toHaveBeenCalled();
	writeFileSync(output, 'original');
	for (destination of [undefined, { ...vscode.Uri.file(output), scheme: 'remote' }, vscode.Uri.file(link), vscode.Uri.file(join(alias, 'Report.log'))]) {
		await panel.receive(save);
		expect(readFileSync(output, 'utf8')).toBe('original');
	}
	destination = vscode.Uri.file(output);
	await panel.receive(save);
	const text = readFileSync(output, 'utf8');
	expect(text).toContain('Demo / Kit');
	expect(text).toContain('error · Main.swift:1:1 · unexpected identifier');
	expect(text).not.toContain(root);
	expect(text).not.toContain('hidden');
});

test('search survives a hidden panel in memory only and never crosses workspace roots', async () => {
	await env.reports.start({ action: 'build' }).finish({ code: 0 });
	const panel = open();
	const id = panel.posted.at(-1).report.id;
	await panel.receive({ type: 'filter', id, value: 'old search' });
	await panel.receive({ type: 'filter', id, value: 'x'.repeat(121) });
	await panel.receive({ type: 'filter', id, value: 'ignored', extra: true });
	panel.visible = false;
	panel.change();
	panel.visible = true;
	panel.change();
	await panel.receive({ type: 'ready' });
	expect(panel.posted.at(-1).filter).toBe('old search');
	expect(JSON.stringify(panel.posted.at(-1).report)).not.toContain('old search');
	state.folders = [{ uri: vscode.Uri.file(join(dir, 'Other')) }];
	env.refreshReports();
	env.reports.start({ action: 'build' }).finish({ code: 0 });
	await command('openLatestReport');
	const second = state.panels[1];
	await second.receive({ type: 'ready' });
	expect(JSON.stringify(second.posted)).not.toContain('old search');
});

test('the sidebar suppresses equal names and retains a full local timestamp in the tooltip', () => {
	const run = env.reports.start({ action: 'build', scheme: 'Project' });
	run.line("warning: deprecated (in target 'Project' from project 'Project')");
	run.finish({ code: 0 });
	const [group] = roots();
	expect(group.item.label).toBe('Project');
	expect(group.item.description).toBe('');
	const report = group.children[0].item;
	expect(report.contextValue).toBe('xcodeReport.succeeded');
	expect(report.description).toMatch(/^Succeeded · Today, \d\d:\d\d · \d+\.\ds$/);
	expect(report.tooltip).toMatch(/\d{1,2}:\d\d:\d\d/);
	const issues = state.treeViews.get('rscode.xcode.issues').treeDataProvider.getChildren();
	expect(issues[0].item.label).toBe('Project');
	expect(issues[0].item.contextValue).toBe('xcodeIssueGroup.warning');
	expect(issues[0].children[0].item.iconPath.color.id).toBe('problemsWarningIcon.foreground');
});

test('both report and issue links resolve relative diagnostics in the build root', async () => {
	const second = join(dir, 'Second');
	mkdirSync(second);
	state.folders.push({ uri: vscode.Uri.file(second) });
	for (const folder of [root, second]) writeFileSync(join(folder, 'Main.swift'), '');
	env.container = { path: join(second, 'Project.xcodeproj') };
	env.containers = [env.container];
	env.root = second;
	env.refreshReports();
	const message = 'Main.swift:1:1: error: unexpected identifier';
	for (const delegated of [true, false]) {
		if (delegated) {
			const trace = env.reports.start({ action: 'run' });
			trace.line(message);
			trace.finish({ code: 1 });
		} else {
			env.root = root;
			env.refreshReports();
			await require('../ui').waitForBuilds(env, async (options: any) => {
				options.onStderr(message);
				return { code: 1 };
			}, { cwd: second, report: { action: 'build' } });
		}
		const panel = open();
		const { report, rows } = panel.posted.at(-1);
		await panel.receive({ type: 'source', id: report.id, row: rows[0].id });
		const issues = state.treeViews.get('rscode.xcode.issues').treeDataProvider.getChildren();
		expect(issues[0].item.iconPath.color.id).toBe('charts.blue');
		const issue = issues[0].children[0].children[0].item;
		expect(issue.iconPath.color.id).toBe('problemsErrorIcon.foreground');
		await command('openIssue', ...issue.command.arguments);
		expect(state.opened.splice(0)).toEqual([join(second, 'Main.swift'), join(second, 'Main.swift')]);
	}
});

test('cancelling combined build progress does not cancel a test controller or a sibling debug operation', async () => {
	const owner = new AbortController(), sibling = new AbortController(), lifetime = new AbortController();
	env.running.add(sibling);
	env.running.add(owner);
	const signal = require('../ui').buildSignal(env, owner.signal, lifetime.signal);
	const done = Promise.withResolvers<any>();
	const running = env.reports.run({ action: 'build-for-testing' }, { signal }, () => done.promise);
	const panel = open();
	const { report } = panel.posted.at(-1);
	expect(report.cancellable).toBe(true);
	await panel.receive({ type: 'cancel', id: report.id });
	expect(signal.aborted).toBe(true);
	expect(sibling.signal.aborted || lifetime.signal.aborted).toBe(false);
	done.resolve({ aborted: true });
	await running;
});
