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
});
