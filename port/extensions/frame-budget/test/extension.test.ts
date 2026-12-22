import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeView, reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const extension = require('../extension');
const { DEBUG_TYPES } = require('../lib/dap');
const manifest = require('../package.json');
const defaults = manifest.contributes.configuration.properties['rscode.frameBudget.patterns'].default;

let context: any;
let runListener: ((line: any) => void) | undefined;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 5000) {
	for (const start = Date.now(); !check() && Date.now() - start < ms;) await wait(10);
}

async function activate() {
	extension.activate(context, 'darwin');
	await wait(0);
	const view = fakeView();
	state.providers.get('rscode.frameBudget.view').resolveWebviewView(view);
	await view.send({ type: 'ready' });
	return view;
}
const changeConfig = (name: string, value: unknown) => {
	state.config[`rscode.frameBudget.${name}`] = value;
	for (const listener of state.configListeners) listener({ affectsConfiguration: (key: string) => key === `rscode.frameBudget.${name}` });
};

beforeEach(() => {
	reset();
	state.config['rscode.frameBudget.patterns'] = defaults;
	state.config['rscode.frameBudget.budgetMs'] = 33.3;
	context = { subscriptions: [] as any[], extensionUri: { fsPath: '/ext' }, storageUri: { fsPath: '/storage' }, globalStorageUri: { fsPath: '/global' } };
	runListener = undefined;
	state.xcode = { activate: async () => ({ observeAppOutput(listener: any) {
		runListener = listener;
		return { dispose() {} };
	} }) };
});
afterEach(() => {
	for (const subscription of context.subscriptions) subscription.dispose();
});

test('without Xcode only portable frame-budget commands and debug output are active', async () => {
	extension.activate(context, 'linux');
	await wait(0);
	expect([...state.commands.keys()].sort()).toEqual(['clear', 'clearComparison', 'compare', 'exportReport', 'importFile', 'saveBaseline'].map(name => `rscode.frameBudget.${name}`));
	expect(state.trackers.has('lldb-dap')).toBe(true);
	expect(runListener).toBeUndefined();
	state.openTargets.push([{ fsPath: 'test.trace' }]);
	await state.commands.get('rscode.frameBudget.importFile')!();
	expect(state.messages.at(-1)).toContain('requires Xcode on macOS');
});

test('frames from a simulator Run and from other debug sessions reach the page in batches, as one model', async () => {
	const view = await activate();
	expect(view.webview.html).toContain('webview:/ext/webview/frame-budget.js');
	expect(view.webview.html).toContain("script-src 'nonce-");
	expect([...state.trackers.keys()]).toEqual(DEBUG_TYPES);
	expect(manifest.activationEvents).toEqual(expect.arrayContaining(DEBUG_TYPES.map((type: string) => `onDebugResolve:${type}`)));
	expect(view.posted[0]).toMatchObject({ type: 'reset', frames: [], capacity: 300 });
	for (let frame = 1; frame <= 3; frame++) {
		runListener!({ udid: 'U1', stream: 'stdout', text: `[perf] frame=${frame} detector: 10ms` });
		runListener!({ udid: 'U1', stream: 'stdout', text: `[perf] frame=${frame} inference: ${frame * 10}ms` });
	}
	const tracker = state.trackers.get('lldb-dap').createDebugAdapterTracker({});
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'stdout', output: 'unrelated\n' } });
	await until(() => view.posted.filter(message => message.type === 'frames').flatMap(message => message.frames).length === 3);
	const frames = view.posted.filter(message => message.type === 'frames').flatMap(message => message.frames);
	expect(frames.map((frame: any) => [frame.id, frame.total, frame.over])).toEqual([['1', 20, false], ['2', 30, false], ['3', 40, true]]);
	const last = view.posted.at(-1);
	expect(last.stats).toMatchObject({ frames: 3, over: 1 });
	expect(state.providers.get('rscode.frameBudget.view')).toBeDefined();
	const source = view.posted.find(message => message.source)?.source;
	expect(source).toEqual({ label: 'Run Output', device: 'Simulator U1' });
});

test('an untrusted workspace\'s own patterns are ignored, a pattern that does not compile is reported, and the budget follows the setting', async () => {
	state.trusted = false;
	state.config['rscode.frameBudget.patterns'] = [{ pattern: '^(?<stage>\\w+) (?<ms>\\d+)$' }];
	state.globalConfig['rscode.frameBudget.patterns'] = [{ label: 'Mine', pattern: '^T (?<stage>\\w+) (?<ms>\\d+)$' }, { label: 'Broken', pattern: '(' }];
	const view = await activate();
	expect(state.messages[0]).toStartWith('Frame Budget: a pattern does not compile. Broken:');
	runListener!({ text: 'workspace 50' });
	runListener!({ text: 'T mine 50' });
	runListener!({ text: 'T mine 20' });
	await until(() => view.posted.some(message => message.type === 'frames'));
	expect(view.posted.find(message => message.type === 'frames').frames.map((frame: any) => [frame.total, frame.over])).toEqual([[50, true]]);
	changeConfig('budgetMs', 60);
	expect(view.posted.at(-1)).toMatchObject({ type: 'reset', stats: { budgetMs: 60, over: 0 } });
	changeConfig('budgetMs', 'nonsense');
	expect(view.posted.at(-1).stats.budgetMs).toBe(33.3);
});

test('Save Baseline, Compare with Baseline and Export Report work from the page\'s buttons', async () => {
	const view = await activate();
	for (let index = 0; index < 40; index++) runListener!({ text: `[perf] frame=${index} detector: ${10 + (index % 3)}ms` });
	await until(() => view.posted.at(-1)?.stats?.frames >= 36);
	state.picks.push(items => items[0]);
	state.inputs.push('Before');
	await view.send({ type: 'action', action: 'saveBaseline' });
	const saved = JSON.parse(state.files.get('/storage/baselines/Before.json')!);
	expect(saved).toMatchObject({ format: 'rscode.frameBudget.baseline', name: 'Before', budgetMs: 33.3 });
	expect(saved.total.length).toBeGreaterThanOrEqual(36);
	await view.send({ type: 'action', action: 'clear' });
	expect(view.posted.at(-1)).toMatchObject({ type: 'reset', frames: [] });
	for (let index = 0; index < 40; index++) runListener!({ text: `[perf] frame=${index} detector: ${7 + (index % 3)}ms` });
	await until(() => view.posted.at(-1)?.stats?.frames >= 36);
	state.picks.push(items => items.find((item: any) => item.label === 'Before'));
	await view.send({ type: 'action', action: 'compare' });
	const comparison = view.posted.at(-1).comparison;
	expect(comparison.baseline.name).toBe('Before');
	expect(comparison.total).toMatchObject({ before: 11, after: 8, verdict: 'faster' });
	state.saveTargets.push({ fsPath: '/out/report.md' });
	await view.send({ type: 'action', action: 'exportReport' });
	const text = state.files.get('/out/report.md')!;
	expect(text).toStartWith('# Frame Budget Report\n');
	expect(text).toContain('- Source: Run Output');
	expect(text).toContain('## Compared with Before');
	expect(state.shown).toEqual([{ fsPath: '/out/report.md' }]);
	state.files.set('/elsewhere.json', '{"format":"wrong"}');
	state.picks.push(items => items.at(-1));
	state.openTargets.push([{ fsPath: '/elsewhere.json' }]);
	await view.send({ type: 'action', action: 'compare' });
	expect(state.messages.at(-1)).toBe('Frame Budget: could not read the baseline: not a Frame Budget baseline');
	await view.send({ type: 'action', action: 'clearComparison' });
	expect(view.posted.at(-1).comparison).toBeUndefined();
	await view.send({ type: 'action', action: 'evil' });
	await view.send({ type: 'pause', paused: true });
	expect(view.posted.at(-1).paused).toBe(true);
});

test('Import Trace or Log reads a saved log into a cleared window', async () => {
	const root = mkdtempSync(join(tmpdir(), 'frame-budget-import-'));
	try {
		const file = join(root, 'run.log');
		writeFileSync(file, Array.from({ length: 30 }, (_, index) => `2026-01-01 00:00:${String(index).padStart(2, '0')}.000+0000 [perf] frame=${index} detector: ${index === 29 ? 40 : 10}ms`).join('\n'));
		const view = await activate();
		runListener!({ text: '[perf] frame=99 detector: 5ms' });
		state.openTargets.push([{ fsPath: file }]);
		await state.commands.get('rscode.frameBudget.importFile')!();
		const last = view.posted.at(-1);
		expect(last.stats).toMatchObject({ frames: 30, over: 1, sessionFrames: 30 });
		expect(last.stats.fps).toBeCloseTo(1, 5);
		expect(view.posted.find(message => message.source?.label === 'File: run.log')).toBeDefined();
		state.openTargets.push([{ fsPath: join(root, 'missing.log') }]);
		await state.commands.get('rscode.frameBudget.importFile')!();
		expect(state.messages.at(-1)).toStartWith('Frame Budget: could not read missing.log');
		writeFileSync(join(root, 'empty.log'), 'nothing here\n');
		state.openTargets.push([{ fsPath: join(root, 'empty.log') }]);
		await state.commands.get('rscode.frameBudget.importFile')!();
		expect(state.messages.at(-1)).toBe('Frame Budget: empty.log has no frame times. No line matches rscode.frameBudget.patterns.');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('a hidden view gets nothing, and shows the frames again when it comes back', async () => {
	const view = await activate();
	view.setVisible(false);
	const before = view.posted.length;
	for (let index = 0; index < 5; index++) runListener!({ text: `[perf] frame=${index} detector: 10ms` });
	await wait(600);
	expect(view.posted.length).toBe(before);
	view.setVisible(true);
	expect(view.posted.at(-1)).toMatchObject({ type: 'reset' });
	expect(view.posted.at(-1).frames.length).toBe(5);
});

test('the panel stays out of other projects until a command or a frame time needs it', async () => {
	const shown = ['setContext', 'rscode.frameBudget.shown', true];
	expect(manifest.contributes.views['rscode-frameBudget'][0].when).toBe('rscode.xcode.active || rscode.environment.active || rscode.frameBudget.shown');
	await activate();
	runListener!({ text: 'a line without a frame time' });
	expect(state.executed).not.toContainEqual(shown);
	runListener!({ text: '[perf] frame=1 detector: 10ms' });
	expect(state.executed).toContainEqual(shown);
	reset();
	await activate();
	await state.commands.get('rscode.frameBudget.clear')!();
	expect(state.executed).toContainEqual(shown);
	reset();
	state.projects.push('/w/App.xcodeproj/project.pbxproj');
	extension.activate(context, 'linux');
	await wait(0);
	expect(state.executed).toContainEqual(shown);
});
