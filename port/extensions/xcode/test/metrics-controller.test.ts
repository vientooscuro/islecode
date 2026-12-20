import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const metrics = require('../lib/process-metrics');
const provider = require('../debug-provider');
const ui = require('../ui');

function signal() {
	const listeners = new Set<(...args: any[]) => void>();
	const subscribe = (fn: (...args: any[]) => void) => {
		listeners.add(fn);
		return { dispose() { listeners.delete(fn); } };
	};
	return { subscribe, emit: (...args: any[]) => listeners.forEach(fn => fn(...args)) };
}

function surface(visible = true) {
	const messages = signal(), visibility = signal(), closed = signal();
	const posted: any[] = [];
	return {
		webview: {
			html: '', options: {} as any, cspSource: 'https://test.invalid',
			asWebviewUri: (uri: any) => uri,
			onDidReceiveMessage: messages.subscribe,
			postMessage: async (value: any) => { posted.push(structuredClone(value)); return true; },
		},
		visible, posted, send: messages.emit, dispose: mock(() => closed.emit()),
		onDidChangeVisibility: visibility.subscribe, onDidChangeViewState: visibility.subscribe, onDidDispose: closed.subscribe,
		reveal() { this.show(true); },
		show(value: boolean) { this.visible = value; visibility.emit({ webviewPanel: this }); },
	};
}

const monitors: any[] = [];
const calls: string[][] = [];
let env: any, view: any, panel: ReturnType<typeof surface>;
let start: ReturnType<typeof signal>, end: ReturnType<typeof signal>, active: ReturnType<typeof signal>;
let restores: (() => void)[] = [];
let processId = 40;
const replace = (owner: any, name: string, value: any) => {
	const previous = owner[name];
	owner[name] = value;
	restores.push(() => { if (previous === undefined) delete owner[name]; else owner[name] = previous; });
};

beforeEach(() => {
	reset();
	monitors.length = calls.length = 0;
	processId = 40;
	start = signal(); end = signal(); active = signal();
	view = undefined;
	panel = surface();
	env = { context: { extensionUri: vscode.Uri.file('/extension'), subscriptions: [] }, root: '/w', container: { kind: 'project', path: '/w/App.xcodeproj' }, running: new Set(), output: { show() {} } };
	replace(vscode.debug, 'registerDebugAdapterTrackerFactory', () => ({ dispose() {} }));
	replace(vscode.debug, 'onDidStartDebugSession', start.subscribe);
	replace(vscode.debug, 'onDidTerminateDebugSession', end.subscribe);
	replace(vscode.debug, 'onDidChangeActiveDebugSession', active.subscribe);
	replace(vscode.window, 'registerWebviewViewProvider', (id: string, value: any) => {
		expect(id).toBe('rscode.xcode.process');
		view = value;
		return { dispose() { view = undefined; } };
	});
	replace(vscode.window, 'createWebviewPanel', (_type: string, _title: string, _column: number, options: any) => {
		panel.webview.options = options;
		return panel;
	});
	replace(vscode.extensions, 'getExtension', () => ({}));
	replace(ui, 'resolveSelection', async () => ({ scheme: 'Example', configuration: 'Debug', destination: { id: 'U', type: 'iOSSimulator' }, missing: [] }));
	replace(ui, 'runner', () => ({
		log() {}, stream: async () => ({ code: 0 }),
		capture: async (name: string, args: string[]) => {
			if (name === 'open') calls.push([name, ...args]);
			if (args.includes('-showBuildSettings')) {
				const buildSettings = { PRODUCT_TYPE: 'com.apple.product-type.application', CONFIGURATION: 'Debug', PLATFORM_NAME: 'iphonesimulator', TARGET_BUILD_DIR: '/private/build', FULL_PRODUCT_NAME: 'Example.app', EXECUTABLE_NAME: 'Example', PRODUCT_BUNDLE_IDENTIFIER: 'dev.example.App' };
				return { code: 0, stdout: JSON.stringify([{ buildSettings }]) };
			}
			return { code: 0, stdout: args.includes('launch') ? `dev.example.App: ${++processId}` : '' };
		},
	}));
	const sampler = spyOn(metrics, 'startMetrics').mockImplementation((options: any) => {
		const monitor = { ...options, dispose: mock(() => {}) };
		monitors.push(monitor);
		return monitor;
	});
	restores.push(() => sampler.mockRestore());
});
afterEach(() => {
	for (const subscription of env.context.subscriptions) subscription.dispose();
	restores.reverse().forEach(fn => fn());
	restores = [];
});

const configuration = () => provider.resolve(env, undefined, {});
const launch = async (id = 'session') => {
	const session = { id, type: 'lldb-dap', configuration: await configuration() };
	start.emit(session);
	return session;
};
function attach() {
	const pane = surface();
	view.resolveWebviewView(pane);
	pane.send({ type: 'ready' });
	return pane;
}

test('only our confirmed simulator attach opens metrics; the view receives no configuration or arbitrary fields', async () => {
	const manifest = require('../package.json').contributes.views.debug;
	expect(manifest.find((row: any) => row.id === 'rscode.xcode.process')).toMatchObject({ type: 'webview', when: expect.stringContaining('rscode.xcode.simulatorDebug') });
	const config = await configuration();
	for (const changes of [{ pid: 100 }, { program: '/wrong/Example' }, { request: 'launch' }]) {
		start.emit({ id: 'other', type: 'lldb-dap', configuration: { ...config, ...changes } });
	}
	expect(state.contextKeys.get('rscode.xcode.simulatorDebug')).not.toBe(true);
	start.emit({ id: 'ours', type: 'lldb-dap', configuration: { ...config, env: { HIDDEN: 'private-value' } } });
	expect(state.contextKeys.get('rscode.xcode.simulatorDebug')).toBe(true);
	expect(monitors).toHaveLength(0);
	const pane = attach();
	expect(monitors.map(m => m.pid)).toEqual([41]);
	expect(pane.webview.options.localResourceRoots.map((uri: any) => uri.fsPath)).toEqual(['/extension/webview']);
	expect(pane.webview.html).toContain("default-src 'none'");
	expect(pane.webview.html).toContain("script-src 'nonce-");
	const initial = pane.posted.at(-1);
	expect(initial).toMatchObject({ type: 'state', view: 'summary', sessions: [{ id: expect.any(Number), name: 'Example', pid: 41 }] });
	monitors[0].onSample({ time: 1000, cpuPercent: 0, diskWriteBps: NaN, name: 'private-value', path: '/private/build/Example' });
	expect(pane.posted.at(-1)).toMatchObject({ type: 'sample', value: { cpuPercent: 0, diskWriteBps: null, networkOutBps: null } });
	expect(JSON.stringify(pane.posted)).not.toMatch(/private|HIDDEN|ours|configuration/);
	end.emit({ id: 'ours' });
	expect(state.contextKeys.get('rscode.xcode.simulatorDebug')).toBe(false);
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
});

test('hidden pages suspend sampling, stale callbacks cannot mix processes, and selection switches a single editor', async () => {
	const a = await launch('first');
	const pane = attach();
	const first = pane.posted.at(-1).selected;
	pane.send({ type: 'metric', id: first, metric: 'memory' });
	panel.send({ type: 'ready' });
	expect(panel.posted.at(-1)).toMatchObject({ view: 'detail', metric: 'memory' });
	expect(panel.webview.options).toMatchObject({ enableScripts: true, localResourceRoots: [{ fsPath: '/extension/webview' }] });
	pane.show(false);
	expect(monitors[0].dispose).not.toHaveBeenCalled();
	panel.show(false);
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
	panel.show(true);
	expect(monitors).toHaveLength(2);
	const b = await launch('second');
	const second = panel.posted.at(-1).selected;
	expect(second).not.toBe(first);
	expect(monitors.at(-1).pid).toBe(42);
	const count = panel.posted.length;
	monitors[1].onSample({ time: 1, cpuPercent: 70 });
	monitors[1].onExit();
	expect(panel.posted).toHaveLength(count);
	panel.send({ type: 'session', id: 999 });
	expect(monitors.at(-1).pid).toBe(42);
	panel.send({ type: 'session', id: first });
	expect(monitors.at(-1).pid).toBe(41);
	active.emit(b);
	expect(monitors.at(-1).pid).toBe(42);
	end.emit(b);
	expect(monitors.at(-1).pid).toBe(41);
	end.emit(a);
	expect(panel.dispose).toHaveBeenCalledTimes(1);
	expect(monitors.every(m => m.dispose.mock.calls.length === 1)).toBe(true);
});

test('bounded history, safe Instruments launch, no user PID and no retry of a departed process', async () => {
	await launch();
	const pane = attach();
	const id = pane.posted.at(-1).selected;
	for (let i = 1; i <= 90; i++) monitors[0].onSample({ time: i * 1000, cpuPercent: i });
	pane.send({ type: 'metric', id, metric: 'unknown' });
	pane.send({ type: 'metric', id, metric: 'cpu' });
	panel.send({ type: 'ready' });
	const history = panel.posted.at(-1).samples;
	expect(history.length).toBeLessThanOrEqual(61);
	expect(history.at(-1).cpuPercent).toBe(90);
	panel.send({ type: 'instruments', id: 123456 });
	panel.send({ type: 'instruments', id, pid: 99, args: ['record'] });
	pane.send({ type: 'instruments', id });
	expect(calls).toEqual([]);
	panel.send({ type: 'instruments', id });
	expect(calls).toEqual([['open', '-b', 'com.apple.dt.Instruments']]);
	monitors[0].onExit();
	pane.show(false);
	pane.show(true);
	expect(monitors).toHaveLength(1);
	expect(state.contextKeys.get('rscode.xcode.simulatorDebug')).toBe(false);
});

test('sampler failures are visible without leaking stderr or retrying on redraw', async () => {
	await launch();
	const pane = attach();
	monitors[0].onError(new Error('private path'));
	expect(pane.posted.at(-1).status).toBe('unavailable');
	expect(JSON.stringify(pane.posted)).not.toContain('private path');
	pane.send({ type: 'ready' });
	expect(monitors).toHaveLength(1);
});

test('the last timestamp survives stale detection and the next sample starts a new line', async () => {
	await launch();
	let expire: (() => void) | undefined;
	const schedule = globalThis.setTimeout;
	replace(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
		if (ms === 3500) expire = fn;
		return schedule(fn, ms);
	});
	const pane = attach();
	const now = Date.now();
	monitors[0].onSample({ time: now, cpuPercent: 12 });
	expire?.();
	expect(pane.posted.at(-1)).toMatchObject({ type: 'state', status: 'stale', samples: [{ time: now, cpuPercent: 12 }] });
	monitors[0].onSample({ time: now + 4000, cpuPercent: 0 });
	expect(pane.posted.at(-1)).toMatchObject({ type: 'sample', value: { restart: true, cpuPercent: 0 } });
	monitors[0].onSample({ time: now - 1000, cpuPercent: 15 });
	expect(pane.posted.at(-1)).toMatchObject({ type: 'state', status: 'live', samples: [{ time: now - 1000, cpuPercent: 15 }] });
	pane.show(false);
	expire?.();
	expect(pane.posted.at(-1).status).toBe('live');
});

test('remote and untrusted attaches stay out of the process list, revoked trust stops an existing monitor', async () => {
	const first = await configuration();
	start.emit({ id: 'remote', type: 'lldb-dap', configuration: { ...first, gdbRemotePort: 42 } });
	const second = await configuration();
	start.emit({ id: 'folder', type: 'lldb-dap', configuration: second, workspaceFolder: { uri: { scheme: 'vscode-remote' } } });
	const third = await configuration();
	state.trusted = false;
	start.emit({ id: 'untrusted', type: 'lldb-dap', configuration: third });
	expect(state.contextKeys.get('rscode.xcode.simulatorDebug')).not.toBe(true);
	expect(monitors).toHaveLength(0);
	state.trusted = true;
	await launch('trusted');
	const pane = attach();
	expect(pane.posted.at(-1).sessions).toHaveLength(1);
	state.trusted = false;
	monitors[0].onSample({ time: 1, cpuPercent: 1 });
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
	expect(pane.posted.at(-1).sessions).toHaveLength(0);
});

test('a second simulator keeps reporting the focused process until debug focus changes', async () => {
	const first = await launch('one');
	replace(vscode.debug, 'activeDebugSession', first);
	const pane = attach();
	const selected = pane.posted.at(-1).selected;
	const next = await launch('two');
	expect(pane.posted.at(-1).sessions).toHaveLength(2);
	expect(pane.posted.at(-1).selected).toBe(selected);
	expect(monitors).toHaveLength(1);
	expect(monitors[0].dispose).not.toHaveBeenCalled();
	active.emit(next);
	expect(monitors.at(-1).pid).toBe(42);
	end.emit(next);
	expect(monitors.at(-1).pid).toBe(41);
});
