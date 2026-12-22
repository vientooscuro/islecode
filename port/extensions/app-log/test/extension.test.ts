import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { fakeView, reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const extension = require('../extension');
const { DEBUG_TYPES } = require('../lib/sources');
const manifest = require('../package.json');
const defaults = manifest.contributes.configuration.properties['rscode.appLog.eventPatterns'].default;

let context: any;
let runListener: ((line: any) => void) | undefined;
let runOptions: any;
let runSubscription: { disposed: boolean };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 5000) {
	for (const start = Date.now(); !check() && Date.now() - start < ms;) await wait(10);
}
const texts = (message: any) => message.records.map((record: any) => record.text);

async function activate() {
	extension.activate(context, 'darwin');
	await wait(0);
	const view = fakeView();
	state.providers.get('rscode.appLog.view').resolveWebviewView(view);
	return view;
}

beforeEach(() => {
	reset();
	state.config['rscode.appLog.eventPatterns'] = defaults;
	const store = new Map<string, unknown>();
	context = {
		subscriptions: [] as any[], extensionUri: { fsPath: '/ext' },
		workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) },
	};
	runListener = undefined;
	runSubscription = { disposed: false };
	state.xcode = { activate: async () => ({ observeAppOutput(listener: any, options: any) {
		runListener = listener;
		runOptions = options;
		return { dispose: () => void (runSubscription.disposed = true) };
	} }) };
});
afterEach(() => {
	for (const subscription of context.subscriptions) subscription.dispose();
});

test('without Xcode only portable app-log commands and debug output are active', async () => {
	extension.activate(context, 'linux');
	await wait(0);
	expect([...state.commands.keys()].sort()).toEqual(['rscode.appLog.clear']);
	expect(state.trackers.has('lldb-dap')).toBe(true);
	expect(runListener).toBeUndefined();
});

test('App Log takes simulator Run lines from rscode.xcode and debug output from the Swift and C debug types', async () => {
	const view = await activate();
	expect([...state.trackers.keys()]).toEqual(DEBUG_TYPES);
	expect(manifest.activationEvents).toEqual(expect.arrayContaining(DEBUG_TYPES.map((type: string) => `onDebugResolve:${type}`)));
	runListener!({ udid: 'U', bundleId: 'dev.example.Probe', stream: 'stdout', text: '[Analytics] launch' });
	const tracker = state.trackers.get('lldb-dap').createDebugAdapterTracker({ id: 's1', type: 'lldb-dap' });
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'stderr', output: 'failed\n' } });
	expect(view.posted).toEqual([]);
	await view.send({ type: 'ready' });
	expect(view.webview.html).toContain('webview:/ext/webview/core.js');
	expect(view.webview.html).toContain("script-src 'nonce-");
	const [snapshot] = view.posted;
	expect(snapshot.type).toBe('reset');
	expect(snapshot.records.map((record: any) => [record.source, record.stream, record.event, record.text])).toEqual([
		['run', 'stdout', 'launch', '[Analytics] launch'],
		['debug', 'stderr', null, 'failed'],
	]);
	runListener!({ stream: 'stderr', text: 'after' });
	await until(() => view.posted.length > 1);
	expect(view.posted.at(-1)).toMatchObject({ type: 'append' });
	expect(texts(view.posted.at(-1))).toEqual(['after']);
	for (const subscription of context.subscriptions) subscription.dispose();
	expect(runSubscription.disposed).toBe(true);
	context.subscriptions = [];
});

test('App Log works without rscode.xcode', async () => {
	state.xcode = undefined;
	const view = await activate();
	await view.send({ type: 'ready' });
	expect(view.posted[0]).toMatchObject({ type: 'reset', records: [] });
});

test('the filters of the page are kept per workspace and sent back with the next snapshot, cleaned', async () => {
	const view = await activate();
	await view.send({ type: 'filters', hidden: ['heartbeat', 7, ''], shown: ['tap'], hideNew: true, mode: 'events', order: 'last', extra: 'dropped' });
	expect(context.workspaceState.get('rscode.appLog.filters')).toEqual({ hidden: ['heartbeat', ''], shown: ['tap'], hideNew: true, mode: 'events', order: 'last' });
	await view.send({ type: 'ready' });
	expect(view.posted.at(-1).filters).toEqual({ hidden: ['heartbeat', ''], shown: ['tap'], hideNew: true, mode: 'events', order: 'last' });
	await view.send({ type: 'filters', mode: 'nonsense', order: 1, hidden: 'x' });
	expect(context.workspaceState.get('rscode.appLog.filters')).toEqual({ hidden: [], shown: [], hideNew: false, mode: 'all', order: 'count' });
});

test('the page can clear, pause, copy and save the visible lines, and open the pattern settings', async () => {
	const view = await activate();
	await view.send({ type: 'ready' });
	await view.send({ type: 'pause', paused: true });
	runListener!({ stream: 'stdout', text: 'one' });
	runListener!({ stream: 'stdout', text: 'two' });
	await wait(150);
	expect(view.posted.filter(message => message.type === 'append')).toEqual([]);
	await view.send({ type: 'pause', paused: false });
	await wait(0);
	expect(texts(view.posted.at(-1))).toEqual(['one', 'two']);
	await view.send({ type: 'copy', text: '10:00:00.000 one\n' });
	expect(state.clipboard).toBe('10:00:00.000 one\n');
	state.saveTarget = { fsPath: '/tmp/app.log' };
	await view.send({ type: 'save', text: 'saved\n' });
	expect(state.written).toEqual([[{ fsPath: '/tmp/app.log' }, 'saved\n']]);
	state.saveTarget = undefined;
	await view.send({ type: 'save', text: 'cancelled' });
	expect(state.written).toHaveLength(1);
	await view.send({ type: 'settings' });
	expect(state.executed.at(-1)).toEqual(['workbench.action.openSettings', 'rscode.appLog.eventPatterns']);
	await view.send({ type: 'clear' });
	expect(view.posted.at(-1)).toMatchObject({ type: 'reset', records: [] });
	await state.commands.get('rscode.appLog.clear')!();
	await view.send({ type: 'copy', text: 3 });
	await view.send(null);
	expect(state.clipboard).toBe('10:00:00.000 one\n');
});

test('a hidden view stops the batches; a disposed view is let go', async () => {
	const view = await activate();
	await view.send({ type: 'ready' });
	view.setVisible(false);
	const before = view.posted.length;
	runListener!({ stream: 'stdout', text: 'while hidden' });
	await wait(150);
	expect(view.posted.length).toBe(before);
	view.setVisible(true);
	expect(texts(view.posted.at(-1))).toEqual(['while hidden']);
	view.dispose();
	await view.send({ type: 'clear' });
	expect(view.posted.at(-1).type).toBe('reset');
	expect(texts(view.posted.at(-1))).toEqual(['while hidden']);
});

test('patterns that do not compile warn once; a change of the setting classifies again', async () => {
	state.config['rscode.appLog.eventPatterns'] = [{ pattern: '(', label: 'Broken' }];
	const view = await activate();
	expect(state.messages).toHaveLength(1);
	expect(state.messages[0]).toContain('Broken');
	runListener!({ stream: 'stdout', text: 'custom:hello' });
	await view.send({ type: 'ready' });
	expect(view.posted.at(-1).records[0].event).toBeNull();
	expect(view.posted.at(-1).errors).toHaveLength(1);
	state.config['rscode.appLog.eventPatterns'] = [{ pattern: '^custom:(?<event>\\w+)' }];
	state.configListeners.forEach(listener => listener({ affectsConfiguration: (key: string) => key === 'rscode.appLog.eventPatterns' }));
	expect(view.posted.at(-1)).toMatchObject({ type: 'reset', errors: [] });
	expect(view.posted.at(-1).records[0].event).toBe('hello');
	expect(state.messages).toHaveLength(1);
	state.config['rscode.appLog.maxLines'] = 10;
	state.configListeners.forEach(listener => listener({ affectsConfiguration: (key: string) => key === 'rscode.appLog.maxLines' }));
	expect(view.posted.at(-1).maxLines).toBe(1000);
});

test("an untrusted workspace's own event patterns are ignored", async () => {
	state.trusted = false;
	state.config['rscode.appLog.eventPatterns'] = [{ pattern: '^ws:(?<event>\\w+)' }];
	state.globalConfig['rscode.appLog.eventPatterns'] = [{ pattern: '^user:(?<event>\\w+)' }];
	const view = await activate();
	runListener!({ stream: 'stdout', text: 'ws:one' });
	runListener!({ stream: 'stdout', text: 'user:two' });
	await view.send({ type: 'ready' });
	expect(view.posted.at(-1).records.map((record: any) => record.event)).toEqual([null, 'two']);
	expect(manifest.capabilities.untrustedWorkspaces.restrictedConfigurations).toEqual(['rscode.appLog.eventPatterns']);
});

test('Capture Run Output asks rscode.xcode for the Run output through the setting; debug session lines keep their source', async () => {
	const view = await activate();
	expect(runOptions.captureRun()).toBe(false);
	expect(state.executed).toContainEqual(['setContext', 'rscode.appLog.capturingRun', false]);
	await state.commands.get('rscode.appLog.captureRun')!();
	expect(runOptions.captureRun()).toBe(true);
	state.configListeners.forEach(listener => listener({ affectsConfiguration: (key: string) => key === 'rscode.appLog.captureRun' }));
	expect(state.executed).toContainEqual(['setContext', 'rscode.appLog.capturingRun', true]);
	await state.commands.get('rscode.appLog.stopCaptureRun')!();
	expect(runOptions.captureRun()).toBe(false);
	expect(manifest.contributes.configuration.properties['rscode.appLog.captureRun'].default).toBe(false);
	runListener!({ stream: 'stdout', text: 'from F5', source: 'debug' });
	runListener!({ stream: 'stdout', text: 'from Run' });
	await view.send({ type: 'ready' });
	expect(view.posted.at(-1).records.map((record: any) => [record.source, record.text])).toEqual([['debug', 'from F5'], ['run', 'from Run']]);
});

test('the panel stays out of other projects until a command or a line of output needs it', async () => {
	const shown = ['setContext', 'rscode.appLog.shown', true];
	expect(manifest.contributes.views['rscode-appLog'][0].when).toBe('rscode.xcode.active || rscode.environment.active || rscode.appLog.shown');
	await activate();
	expect(state.executed).not.toContainEqual(shown);
	runListener!({ stream: 'stdout', text: 'one' });
	runListener!({ stream: 'stdout', text: 'two' });
	expect(state.executed.filter(args => args[1] === shown[1])).toEqual([shown]);
	reset();
	await activate();
	await state.commands.get('rscode.appLog.attachSimulator')!().catch(() => {});
	const order = state.executed.map(args => args[1] ?? args[0]);
	expect(order.indexOf('rscode.appLog.shown')).toBeGreaterThanOrEqual(0);
	expect(order.indexOf('rscode.appLog.shown')).toBeLessThan(order.indexOf('rscode.appLog.view.focus'));
	reset();
	state.projects.push('/w/Package.swift');
	extension.activate(context, 'linux');
	await wait(0);
	expect(state.executed).toContainEqual(shown);
});
