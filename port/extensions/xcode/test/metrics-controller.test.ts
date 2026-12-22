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
	const manifest = require('../../process-metrics/package.json').contributes.views.debug;
	expect(manifest.find((row: any) => row.id === 'rscode.xcode.process')).toMatchObject({ type: 'webview', when: expect.stringContaining('rscode.xcode.processDebug') });
	const config = await configuration();
	for (const changes of [{ pid: 100 }, { program: '/wrong/Example' }, { request: 'launch' }]) {
		start.emit({ id: 'other', type: 'lldb-dap', configuration: { ...config, ...changes } });
	}
	expect(state.contextKeys.get('rscode.xcode.processDebug')).not.toBe(true);
	start.emit({ id: 'ours', type: 'lldb-dap', configuration: { ...config, env: { HIDDEN: 'private-value' } } });
	expect(state.contextKeys.get('rscode.xcode.processDebug')).toBe(true);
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
	expect(state.contextKeys.get('rscode.xcode.processDebug')).toBe(false);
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
	// The launch showed the Simulator; what follows is the page's own.
	expect(calls.splice(0)).toEqual([['open', '-a', 'Simulator']]);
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
	expect(state.contextKeys.get('rscode.xcode.processDebug')).toBe(false);
});

test('sampler failures are visible without leaking stderr or retrying on redraw', async () => {
	await launch();
	const pane = attach();
	monitors[0].onError(new Error('private path'));
	expect(pane.posted.at(-1).status).toBe('unavailable');
	expect(JSON.stringify(pane.posted)).not.toContain('private path');
	pane.send({ type: 'ready' });
	const id = pane.posted.at(-1).selected;
	pane.send({ type: 'retry', id, pid: 123 });
	expect(monitors).toHaveLength(1);
	pane.send({ type: 'retry', id });
	expect(monitors).toHaveLength(2);
	expect(monitors[1].pid).toBe(monitors[0].pid);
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
	expect(state.contextKeys.get('rscode.xcode.processDebug')).not.toBe(true);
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

function trackers() {
	const factories = new Map<string, any>();
	replace(vscode.debug, 'registerDebugAdapterTrackerFactory', (type: string, factory: any) => {
		factories.set(type, factory);
		return { dispose() { factories.delete(type); } };
	});
	return (configuration: any, id = 'launch') => factories.get(configuration.type)?.createDebugAdapterTracker({ id, type: configuration.type, configuration });
}

function processEvent(systemProcessId: number, isLocalProcess = true) {
	return { type: 'event', event: 'process', body: { systemProcessId, isLocalProcess } };
}

const sessionMetrics = require('../lib/metric-sessions');
const iphone = require('../lib/iphone-metrics');
const device = '00000000-0000000000000000';

test('memory graphs bind to the selected launch, verify the installed simulator copy and reject PID reuse', async () => {
	const session = await launch();
	const pane = attach();
	const captured: any[] = [];
	replace(vscode.commands, 'executeCommand', async (name: string, ...args: any[]) => {
		if (name === 'rscode.memoryGraph.fromProcess') captured.push(args);
	});
	pane.send({ type: 'memoryGraph', id: 1, pid: 41 });
	pane.send({ type: 'memoryGraph', id: 41 });
	pane.show(false);
	pane.send({ type: 'memoryGraph', id: 1 });
	pane.show(true);
	pane.send({ type: 'memoryGraph', id: 1 });
	expect(captured).toEqual([[1]]);
	const target = env.metrics.graphTarget(session, 1);
	expect(target.pid).toBe(41);
	const lookup = mock(async () => ({ code: 0, stdout: '/simulator/Example.app\n' }));
	replace(ui, 'runner', () => ({ capture: lookup }));
	const identify = mock(async () => '100');
	replace(metrics, 'identify', identify);
	const signal = new AbortController().signal;
	expect(await target.verify(signal)).toBe(true);
	expect(lookup).toHaveBeenCalledWith('xcrun', ['simctl', 'get_app_container', 'U', 'dev.example.App', 'app'], { signal });
	expect(identify).toHaveBeenCalledWith({ pid: 41, program: '/simulator/Example.app/Example' }, signal);
	identify.mockResolvedValueOnce('101');
	expect(await target.verify(signal)).toBe(false);
	end.emit(session);
	expect(target.current()).toBe(false);
	expect(env.metrics.graphTarget(session, 1)).toBeUndefined();
});

test('memory graphs never expose a phone PID and drop an in-flight selection after switching apps', async () => {
	const controller = sessionMetrics.controller(env);
	const pending = Promise.withResolvers<string>();
	replace(metrics, 'identify', () => pending.promise);
	controller.monitor({ platform: 'macOS', pid: 48, program: '/App' });
	const mac = controller.graphTarget(undefined, 1);
	const work = mac.verify(new AbortController().signal);
	controller.monitor({ platform: 'iPhone', device, pid: 48, program: '/App' });
	pending.resolve('100');
	expect(await work).toBe(false);
	const phone = controller.graphTarget(undefined, 2);
	expect(phone.phone).toBe(true);
	expect(phone.pid).toBeUndefined();
	expect(phone.verify).toBeUndefined();
});

test('a prepared Mac launch consumes only its own local DAP process event and handles a restart', async () => {
	replace(metrics, 'identify', async () => '888');
	const tracker = trackers();
	const launch = { type: 'lldb-dap', request: 'launch', program: '/build/Trip.app/Contents/MacOS/Trip' };
	sessionMetrics.trackLaunch(env, launch, 'macCatalyst');
	expect(tracker({ ...launch, program: '/wrong.app/Contents/MacOS/Wrong' })).toBeUndefined();
	expect(tracker({ ...launch, request: 'attach' })).toBeUndefined();
	expect(tracker({ ...launch, gdbRemoteHostname: 'remote' })).toBeUndefined();
	const ours = tracker(launch);
	expect(tracker(launch, 'second')).toBeUndefined();
	ours.onDidSendMessage(processEvent(900, false));
	ours.onDidSendMessage(processEvent(0));
	expect(view).toBeUndefined();
	ours.onDidSendMessage(processEvent(900));
	await Bun.sleep(0);
	const pane = attach();
	expect(pane.posted.at(-1).sessions).toEqual([{ id: 1, name: 'Trip', platform: 'macCatalyst', pid: 900 }]);
	ours.onDidSendMessage(processEvent(900));
	expect(monitors.length).toBe(1);
	ours.onDidSendMessage({ type: 'event', event: 'exited' });
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
	ours.onDidSendMessage(processEvent(902));
	await Bun.sleep(0);
	expect(monitors.at(-1).pid).toBe(902);
	end.emit({ id: 'launch' });
	expect(monitors[1].dispose).toHaveBeenCalledTimes(1);
	ours.onDidSendMessage(processEvent(903));
	expect(monitors.length).toBe(2);
});

test('only an owned Mac test host can arm an attach monitor', async () => {
	const tracker = trackers();
	const host = { type: 'lldb-dap', request: 'attach', waitFor: true, program: '/build/Trip.app/Contents/MacOS/Trip' };
	replace(metrics, 'identify', async () => '777');
	sessionMetrics.trackLaunch(env, host, 'macCatalyst');
	expect(tracker({ ...host, pid: 50 })).toBeUndefined();
	expect(tracker({ ...host, waitFor: false })).toBeUndefined();
	expect(tracker({ ...host, request: 'launch' })).toBeUndefined();
	tracker(host).onDidSendMessage(processEvent(51));
	await Bun.sleep(0);
	attach();
	expect(monitors.at(-1).target.started).toBe('777');
	end.emit({ id: 'launch' });
});

test('Mac metrics survive DAP restart on the existing adapter and its replacement, only for that session', async () => {
	const tracker = trackers();
	const launch = { type: 'lldb-dap', request: 'launch', program: '/build/Trip.app/Contents/MacOS/Trip' };
	replace(metrics, 'identify', async (target: any) => target.pid === 202 ? undefined : String(target.pid + 1));
	sessionMetrics.trackLaunch(env, launch, 'macOS');
	const first = tracker(launch);
	first.onDidSendMessage(processEvent(202));
	await Bun.sleep(0);
	expect(view).toBeUndefined();
	first.onDidSendMessage(processEvent(203));
	await Bun.sleep(0);
	attach();
	expect(monitors.at(-1).target.started).toBe('204');
	first.onDidSendMessage({ type: 'event', event: 'terminated', body: { restart: true } });
	first.onDidSendMessage(processEvent(204));
	await Bun.sleep(0);
	expect(monitors.at(-1).pid).toBe(204);
	first.onWillReceiveMessage({ type: 'request', command: 'disconnect', arguments: { restart: true } });
	first.onWillStopSession();
	end.emit({ id: 'launch' });
	expect(tracker(launch, 'other')).toBeUndefined();
	const second = tracker(launch);
	expect(second).toBeDefined();
	first.onExit();
	second.onDidSendMessage(processEvent(205));
	await Bun.sleep(0);
	expect(monitors.at(-1).pid).toBe(205);
	end.emit({ id: 'launch' });
	expect(tracker(launch)).toBeUndefined();
});

const iosApps = JSON.stringify({ result: { runningProcesses: [
	{ processIdentifier: 41, executable: 'file:///private/var/containers/Bundle/Application/TEST/Trip%20Map.app/Trip%20Map' },
	{ processIdentifier: 43, executable: 'file:///System/Library/Example.app/Example' },
	{ processIdentifier: 45, executable: 'not a file' },
] } });

const iosSettings = JSON.stringify([{ buildSettings: {
	PRODUCT_TYPE: 'com.apple.product-type.application', PLATFORM_NAME: 'iphoneos',
	EXECUTABLE_NAME: 'Trip Map', PRODUCT_BUNDLE_IDENTIFIER: 'example.trip',
} }]);
const installed = JSON.stringify({ result: { apps: [{ bundleIdentifier: 'example.trip', url: 'file:///var/containers/Bundle/Application/TEST/Trip%20Map.app/' }] } });
const iosReply = (args: string[]) => args.includes('-showBuildSettings') ? iosSettings : args.includes('apps') ? installed : iosApps;

test('a device PID is looked up on its paired iPhone only and stays distinct from a Mac PID', async () => {
	const tracker = trackers();
	const config = { type: 'sweetpad-lldb', request: 'launch', destination: device, scheme: 'Trip' };
	const capture = mock(async (_: string, args: string[]) => ({ code: 0, stdout: iosReply(args) }));
	replace(ui, 'runner', () => ({ capture }));
	const phone = mock((_o: any) => ({ dispose: mock(() => {}) }));
	replace(iphone, 'startMetrics', phone);
	sessionMetrics.trackLaunch(env, config, 'iPhone', device);
	expect(tracker({ ...config, destination: 'another' })).toBeUndefined();
	const hook = tracker(config);
	hook.onDidSendMessage(processEvent(41, true));
	await Bun.sleep(0);
	expect(capture).not.toHaveBeenCalled();
	hook.onDidSendMessage(processEvent(41, false));
	await Bun.sleep(0);
	const pane = attach();
	expect(capture).toHaveBeenCalledWith('xcrun', expect.arrayContaining(['--device', device, '--filter', 'processIdentifier == 41']));
	expect(capture).toHaveBeenCalledWith('xcrun', expect.arrayContaining(['--device', device, '--bundle-id', 'example.trip']));
	expect(pane.posted.at(-1).sessions).toEqual([{ id: 1, name: 'Trip Map', platform: 'iPhone', pid: 41 }]);
	expect(phone.mock.calls[0][0].target.device).toBe(device);
	expect(monitors.length).toBe(0);
	phone.mock.calls[0][0].onSample({ time: 110, powerScore: 28, cpuPercent: 16, started: 'private clock', device });
	expect(pane.posted.at(-1).value).toMatchObject({ powerScore: 28, cpuPercent: 16, powerMilliwatts: null });
	phone.mock.calls[0][0].onSample({ time: 2110, restart: true, cpuPercent: 4 });
	expect(pane.posted.at(-1).value).toMatchObject({ cpuPercent: 4, restart: true, diskReadBps: null });
	expect(JSON.stringify(pane.posted)).not.toContain(device);
	expect(JSON.stringify(pane.posted)).not.toContain('private');
	hook.onExit();
	expect(phone.mock.results[0].value.dispose).toHaveBeenCalledTimes(1);
});

test('an iPhone lookup retries a pending launch and rejects the same binary from another app', async () => {
	const tracker = trackers();
	const config = { type: 'sweetpad-lldb', request: 'launch', destination: device, scheme: 'Trip' };
	let attempts = 0;
	let other = true;
	const capture = mock(async (_: string, args: string[]) => {
		if (args.includes('processes') && ++attempts === 1) return { code: 0, stdout: '{"result":{"runningProcesses":[]}}' };
		return { code: 0, stdout: args.includes('apps') && other ? installed.replace('TEST', 'OTHER') : iosReply(args) };
	});
	replace(ui, 'runner', () => ({ capture }));
	sessionMetrics.trackLaunch(env, config, 'iPhone', device);
	const hook = tracker(config);
	hook.onDidSendMessage(processEvent(41, false));
	await Bun.sleep(380);
	expect(attempts).toBe(2);
	expect(view).toBeUndefined();
	other = false;
	hook.onDidSendMessage(processEvent(41, false));
	await Bun.sleep(0);
	expect(view).toBeDefined();
	expect(monitors).toHaveLength(0);
});

test('a delayed iPhone process lookup cannot create a monitor after teardown or fall back to a local process', async () => {
	const tracker = trackers();
	const config = { type: 'sweetpad-lldb', request: 'launch', destination: device, scheme: 'Trip' };
	let finish: any;
	replace(ui, 'runner', () => ({ capture: () => new Promise(resolve => { finish = resolve; }) }));
	sessionMetrics.trackLaunch(env, config, 'iPhone', device);
	const hook = tracker(config);
	hook.onDidSendMessage(processEvent(41, false));
	hook.onWillStopSession();
	finish({ code: 0, stdout: iosApps });
	await Bun.sleep(0);
	expect(view).toBeUndefined();
	expect(monitors).toHaveLength(0);
	expect(sessionMetrics.iphoneApplications(iosApps).map((a: any) => a.pid)).toEqual([41]);
});

test('a silent iPhone process stays selected until CoreDevice confirms its exit or replacement', async () => {
	const controller = sessionMetrics.controller(env);
	const phone = mock((_o: any) => ({ dispose: mock(() => {}) }));
	replace(iphone, 'startMetrics', phone);
	let listing = iosApps;
	const capture = mock(async () => ({ code: 0, stdout: listing }));
	replace(ui, 'runner', () => ({ capture }));
	controller.monitor({ ...sessionMetrics.iphoneApplications(iosApps)[0], device });
	const pane = attach();
	const observer = phone.mock.calls[0][0];
	await observer.onMissing();
	await observer.onMissing();
	expect(capture).toHaveBeenCalledTimes(1);
	expect(capture).toHaveBeenCalledWith('xcrun', expect.arrayContaining(['--device', device, '--filter', 'processIdentifier == 41']));
	expect(phone.mock.results[0].value.dispose).not.toHaveBeenCalled();
	observer.onSample({ time: 20000, cpuPercent: 7, restart: true });
	expect(pane.posted.at(-1)).toMatchObject({ type: 'sample', value: { restart: true, cpuPercent: 7 } });
	listing = iosApps.replaceAll('TEST/', 'OTHER/');
	await observer.onMissing();
	expect(phone.mock.results[0].value.dispose).toHaveBeenCalledTimes(1);
	expect(pane.posted.at(-1).sessions).toEqual([]);
});

test('resuming or hiding a process cancels late iPhone liveness replies', async () => {
	const controller = sessionMetrics.controller(env);
	const phone = mock((_o: any) => ({ dispose: mock(() => {}) }));
	replace(iphone, 'startMetrics', phone);
	const check = Promise.withResolvers<any>();
	const signals: AbortSignal[] = [];
	replace(ui, 'runner', (_env: any, signal: AbortSignal) => ({ capture() { signals.push(signal); return check.promise; } }));
	controller.monitor({ ...sessionMetrics.iphoneApplications(iosApps)[0], device });
	const pane = attach();
	const observer = phone.mock.calls[0][0];
	const first = observer.onMissing();
	observer.onSample({ time: 12000, restart: true });
	expect(signals[0].aborted).toBe(true);
	const second = observer.onMissing();
	pane.show(false);
	expect(signals[1].aborted).toBe(true);
	check.resolve({ code: 0, stdout: '{"result":{"runningProcesses":[]}}' });
	await Promise.all([first, second]);
	pane.show(true);
	expect(pane.posted.at(-1).sessions[0].pid).toBe(41);
});

test('two iPhones with the same executable and PID receive separate anonymous device numbers', () => {
	const controller = sessionMetrics.controller(env);
	replace(iphone, 'startMetrics', () => ({ dispose() {} }));
	const app = { platform: 'iPhone', pid: 42, program: '/app/Trip', device };
	controller.monitor(app);
	const pane = attach();
	const second = device.replace(/^00/, '11');
	controller.monitor({ ...app, device: second });
	controller.monitor({ ...app, pid: 43 });
	const state = pane.posted.at(-1);
	expect(state.sessions.map((s: any) => s.deviceIndex)).toEqual([1, 2, 1]);
	expect(JSON.stringify(state)).not.toContain(device);
	expect(JSON.stringify(state)).not.toContain(second);
});

test('selecting a new run at a reused Mac PID replaces a hidden manual entry', () => {
	const controller = sessionMetrics.controller(env);
	const app = { platform: 'macOS', pid: 42, program: '/build/Trip.app/Contents/MacOS/Trip' };
	controller.monitor({ ...app, started: '100' });
	const pane = attach();
	pane.show(false);
	controller.monitor({ ...app, started: '800' });
	pane.show(true);
	expect(monitors.at(-1).target.started).toBe('800');
	expect(pane.posted.at(-1).sessions).toHaveLength(1);
});

test('a manually selected local app can be removed without ending the active debugger', async () => {
	const session = await launch();
	const pane = attach();
	const [target] = sessionMetrics.macApplications('  777  /Apps/Trip Map.app/Contents/MacOS/Trip Map\n  91 /usr/bin/other\n  1 /App.app/Contents/MacOS/App');
	expect(target?.program).toBe('/Apps/Trip Map.app/Contents/MacOS/Trip Map');
	env.metrics.monitor(target);
	expect(pane.posted.at(-1).sessions).toHaveLength(2);
	expect(monitors.at(-1).pid).toBe(777);
	env.metrics.stopMonitoring();
	expect(monitors.at(-1).pid).toBe(41);
	expect(pane.posted.at(-1).sessions).toHaveLength(1);
	expect(state.contextKeys.get('rscode.xcode.monitoringApp')).toBe(false);
	end.emit(session);
});

test('energy search accepts only the visible selected report and uses fixed search patterns', async () => {
	await launch();
	const pane = attach();
	const id = pane.posted.at(-1).selected;
	const searches: any[] = [];
	replace(vscode.commands, 'executeCommand', async (name: string, args: any) => {
		if (name === 'workbench.action.findInFiles') searches.push(args);
	});
	pane.send({ type: 'metric', metric: 'cpu', id });
	panel.send({ type: 'ready' });
	panel.send({ type: 'findTimers', id });
	panel.send({ type: 'metric', metric: 'energy', id });
	pane.send({ type: 'findTimers', id });
	panel.send({ type: 'findTimers', id, query: 'wrong' });
	panel.send({ type: 'findTimers', id: id + 1 });
	panel.show(false);
	panel.send({ type: 'findPolling', id });
	expect(searches).toEqual([]);
	panel.show(true);
	panel.send({ type: 'findTimers', id });
	panel.send({ type: 'findPolling', id });
	expect(searches).toEqual([metrics.energySearch('findTimers'), metrics.energySearch('findPolling')]);
});

test('memory graph availability follows the active debugger independently of the Process view', async () => {
	const session = await launch();
	const available = () => state.contextKeys.get('rscode.xcode.activeGraphProcess');
	active.emit(session);
	expect(available()).toBe(true);
	active.emit({ id: 'other' });
	expect(available()).toBe(false);
	expect(state.contextKeys.get('rscode.xcode.processDebug')).toBe(true);
	active.emit(session);
	expect(available()).toBe(true);
	end.emit(session);
	expect(available()).toBe(false);
});

const debugProcesses = require('../../process-metrics/debug-processes');
function sessions() {
	let factory: any;
	replace(vscode.debug, 'registerDebugAdapterTrackerFactory', (type: string, value: any) => {
		expect(type).toBe('*');
		factory = value;
		return { dispose() { factory = undefined; } };
	});
	debugProcesses.track(env);
	return (type: string, options = {}, id = type, workspaceFolder?: any) => {
		const session = { type, id, configuration: { request: 'launch', type, ...options }, workspaceFolder };
		return { session, tracker: factory.createDebugAdapterTracker(session) };
	};
}
const localTarget = (pid: number, program = '/bin/java') => ({ pid, program, platform: 'macOS', started: String(pid * 100) });

test('local LLDB launches bind to the verified binary for Rust and C++, even before the debug session starts', async () => {
	const create = sessions();
	const identify = mock(async (target: any) => target.pid === 77 ? undefined : '123');
	replace(metrics, 'identify', identify);
	const binary = '/target/debug/example';
	for (const type of ['isle-rust', 'isle-cpp', 'lldb-dap']) {
		const { tracker } = create(type, { program: binary, launchCommands: [], attachCommands: [] });
		tracker.onDidSendMessage(processEvent(75, false));
		tracker.onDidSendMessage(processEvent(77));
		await Bun.sleep(0);
		expect(monitors.at(-1)?.pid).not.toBe(77);
		tracker.onDidSendMessage({ type: 'event', event: 'process', body: { systemProcessId: 76, name: 'ignored' } });
		await Bun.sleep(0);
		const pane = attach();
		expect(monitors.at(-1).target).toMatchObject({ program: binary, pid: 76, started: '123' });
		expect(pane.posted.at(-1).sessions).toMatchObject([{ name: 'example', pid: 76 }]);
		tracker.onWillStopSession();
		expect(pane.posted.at(-1).sessions).toEqual([]);
		pane.dispose();
	}
	expect(identify.mock.calls.map(([target]) => target.pid)).toEqual([77, 76, 77, 76, 77, 76]);
});

test('a Python script uses the interpreter PID, shares the report with any local DAP and keeps frame graphs separate', async () => {
	const create = sessions();
	const frame = signal();
	replace(vscode.debug, 'onDidChangeActiveStackItem', frame.subscribe);
	replace(metrics, 'describe', async (pid: number) => localTarget(pid, pid === 88 ? '/bin/python3' : '/bin/other'));
	const py = create('isle-python', { program: '/private/folder/main.py', args: ['private'], env: { SECRET: 'private' } });
	replace(vscode.debug, 'activeDebugSession', py.session);
	py.tracker.onDidSendMessage(processEvent(88));
	await Bun.sleep(0);
	const pane = attach();
	expect(monitors[0].target.program).toBe('/bin/python3');
	expect(pane.posted.at(-1).sessions).toMatchObject([{ id: 1, name: 'main.py', pid: 88, graph: false }]);
	expect(JSON.stringify(pane.posted)).not.toMatch(/private|SECRET|python3/);
	expect(env.metrics.graphTarget(py.session, 1)).toBeUndefined();
	expect(state.contextKeys.get('rscode.xcode.activeGraphProcess')).not.toBe(true);
	pane.send({ type: 'memoryGraph', id: 1 });
	expect(state.executed).not.toContain('rscode.memoryGraph.fromProcess');
	expect(state.executed).not.toContain('rscode.memoryGraph.frame');
	replace(vscode.debug, 'activeStackItem', { session: py.session, frameId: 0, threadId: 1 });
	frame.emit();
	expect(pane.posted.at(-1).sessions[0].graph).toBe('frame');
	pane.send({ type: 'memoryGraph', id: 1 });
	expect(state.executed).toContain('rscode.memoryGraph.frame');
	pane.send({ type: 'metric', id: 1, metric: 'network' });
	panel.send({ type: 'ready' });
	const other = create('third-party', { request: 'attach' });
	other.tracker.onDidSendMessage(processEvent(99));
	await Bun.sleep(0);
	expect(monitors).toHaveLength(1);
	active.emit(other.session);
	expect(monitors.at(-1).pid).toBe(99);
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
	expect(panel.posted.at(-1)).toMatchObject({ metric: 'network', selected: 2, samples: [] });
	end.emit(other.session);
	expect(monitors.at(-1).pid).toBe(88);
	end.emit(py.session);
	expect(panel.dispose).toHaveBeenCalledTimes(1);
});

test('Java processid and Kotlin process events select a JVM, never its shell or an unrelated executable', async () => {
	const create = sessions();
	const describe = mock(async (pid: number) => localTarget(pid, pid === 63 ? '/bin/helper' : '/jdk/bin/java'));
	replace(metrics, 'describe', describe);
	const java = create('java', { mainClass: 'org.example.Main' });
	const message = (processId?: number) => ({ type: 'event', event: 'processid', body: { processId, shellProcessId: 999 } });
	java.tracker.onDidSendMessage(message());
	java.tracker.onDidSendMessage(message(-1));
	create('other').tracker.onDidSendMessage(message(66));
	create('java', { request: 'attach' }, 'attach').tracker.onDidSendMessage(message(67));
	java.tracker.onDidSendMessage(message(63));
	await Bun.sleep(0);
	expect(view).toBeUndefined();
	java.tracker.onDidSendMessage(message(64));
	const kotlin = create('kotlin', { mainClass: 'org.example.DemoKt' });
	kotlin.tracker.onDidSendMessage(processEvent(65));
	await Bun.sleep(0);
	expect(describe.mock.calls.map(([pid]) => pid)).toEqual([63, 64, 65]);
	expect(attach().posted.at(-1).sessions).toMatchObject([{ name: 'Main', pid: 64 }, { name: 'DemoKt', pid: 65 }]);
});

test('generic tracking ignores remote transports, non-local PIDs, untrusted windows and owned Apple launches', async () => {
	const config = await configuration();
	const create = sessions();
	expect(create('lldb-dap', config).tracker).toBeUndefined();
	expect(create('sweetpad-lldb').tracker).toBeUndefined();
	expect(create('lldb-dap', { __isleLaunch: 'owned' }).tracker).toBeUndefined();
	for (const transport of [{ gdbRemotePort: 9000 }, { debugServer: 4711 }, { pipeTransport: {} }, { hostName: 'example' }, { connect: {} }, { mode: 'remote' }, { launchCommands: ['target select remote'] }]) {
		expect(create('other', transport).tracker).toBeUndefined();
	}
	expect(create('debugpy', {}, 'folder', { uri: { scheme: 'vscode-remote' } }).tracker).toBeUndefined();
	const describe = mock(async () => undefined);
	replace(metrics, 'describe', describe);
	const { tracker } = create('debugpy', { processId: 92, pid: 93 });
	tracker.onDidSendMessage(processEvent(91, false));
	tracker.onDidSendMessage({ type: 'event', event: 'process', body: { systemProcessId: 91 } });
	for (const pid of [1, 0, 1.5, 2147483648, '89']) tracker.onDidSendMessage(processEvent(pid as any));
	state.trusted = false;
	tracker.onDidSendMessage(processEvent(90));
	expect(create('isle-python').tracker).toBeUndefined();
	state.trusted = true;
	replace(vscode.env, 'remoteName', 'remote');
	expect(create('other').tracker).toBeUndefined();
	expect(describe).not.toHaveBeenCalled();
	expect(view).toBeUndefined();
});

test('an old lookup or tracker cannot revive, mix or terminate a replacement debug process', async () => {
	const create = sessions();
	const pending = Promise.withResolvers<any>();
	let signal: AbortSignal;
	replace(metrics, 'describe', async (pid: number, token: AbortSignal) => {
		if (pid === 71) { signal = token; return pending.promise; }
		return localTarget(pid, '/bin/python3');
	});
	const first = create('debugpy');
	first.tracker.onDidSendMessage(processEvent(71));
	const next = create('debugpy');
	expect(signal!.aborted).toBe(true);
	next.tracker.onDidSendMessage(processEvent(72));
	pending.resolve(localTarget(71));
	await Bun.sleep(0);
	const pane = attach();
	first.tracker.onExit();
	end.emit(first.session);
	expect(pane.posted.at(-1).sessions).toMatchObject([{ pid: 72 }]);
	monitors[0].onSample({ time: Date.now(), cpuPercent: 42 });
	next.tracker.onWillReceiveMessage({ type: 'request', command: 'restart' });
	next.tracker.onDidSendMessage(processEvent(73));
	next.tracker.onDidSendMessage(processEvent(73));
	await Bun.sleep(0);
	expect(monitors.map(m => m.pid)).toEqual([72, 73]);
	expect(pane.posted.at(-1)).toMatchObject({ samples: [], sessions: [{ pid: 73 }] });
	next.tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect' });
	next.tracker.onDidSendMessage(processEvent(74));
	expect(pane.posted.at(-1).sessions).toEqual([]);
});

test('the local process picker distinguishes CLI instances, rejects stale selections and stops only its manual monitors', async () => {
	const apps = [localTarget(58), localTarget(57)];
	replace(metrics, 'listProcesses', async () => apps);
	replace(metrics, 'identify', async () => '100');
	replace(vscode.window, 'showQuickPick', async (items: any[], options: any) => {
		expect(items.map(({ label, description }) => [label, description])).toEqual([['java', 'PID 57'], ['java', 'PID 58']]);
		expect(options.matchOnDescription).toBe(true);
		return items[1];
	});
	await debugProcesses.pick(env);
	expect(view).toBeUndefined();
	expect(state.messages.at(-1)).toContain('changed or exited');
	replace(metrics, 'identify', async () => apps[0].started);
	await debugProcesses.pick(env);
	const pane = attach();
	expect(monitors[0].pid).toBe(58);
	expect(pane.posted.at(-1).sessions[0].graph).toBe(false);
	expect(state.executed).toContain('rscode.xcode.process.focus');
	expect(state.contextKeys.get('rscode.debug.monitoringProcess')).toBe(true);
	env.metrics.monitor(localTarget(12, '/Apps/Demo.app/Contents/MacOS/Demo'));
	env.metrics.stopMonitoring('process');
	expect(state.contextKeys.get('rscode.debug.monitoringProcess')).toBe(false);
	expect(state.contextKeys.get('rscode.xcode.monitoringApp')).toBe(true);
	expect(pane.posted.at(-1).sessions).toMatchObject([{ pid: 12 }]);
	expect(env.running.size).toBe(0);
});

test('a standard process event without a usable local PID retires the previous process and its pending lookup', async () => {
	const create = sessions();
	const pending = Promise.withResolvers<any>();
	replace(metrics, 'describe', async (pid: number) => pid === 71 ? pending.promise : localTarget(pid));
	const { tracker } = create('third-party');
	const logical = { type: 'event', event: 'process', body: { name: 'logical' } };
	tracker.onDidSendMessage(processEvent(71));
	tracker.onDidSendMessage(logical);
	pending.resolve(localTarget(71));
	await Bun.sleep(0);
	expect(view).toBeUndefined();
	tracker.onDidSendMessage(processEvent(72));
	await Bun.sleep(0);
	const pane = attach();
	tracker.onDidSendMessage(logical);
	expect(pane.posted.at(-1).sessions).toEqual([]);
	expect(monitors[0].dispose).toHaveBeenCalledTimes(1);
});

test('reselecting a Mac app through a different picker transfers manual stop and memory graph availability', () => {
	const controller = sessionMetrics.controller(env);
	const allowed = () => state.contextKeys.get('rscode.xcode.activeGraphProcess');
	const app = localTarget(43, '/App.app/Contents/MacOS/App');
	const cli = { ...app, processOnly: true };
	controller.monitor(cli);
	const pane = attach();
	controller.monitor(app);
	expect(pane.posted.at(-1).sessions).toHaveLength(1);
	expect(allowed()).toBe(true);
	expect(state.contextKeys.get('rscode.debug.monitoringProcess')).toBe(false);
	expect(state.contextKeys.get('rscode.xcode.monitoringApp')).toBe(true);
	const mac = pane.posted.at(-1).selected;
	const other = { ...localTarget(55), processOnly: true };
	controller.monitor(other);
	expect(allowed()).toBe(false);
	controller.monitor(app);
	expect(allowed()).toBe(true);
	controller.monitor(other);
	expect(allowed()).toBe(false);
	pane.send({ type: 'session', id: mac });
	expect(allowed()).toBe(true);
	controller.monitor(cli);
	expect(allowed()).toBe(false);
	expect(state.contextKeys.get('rscode.xcode.monitoringApp')).toBe(false);
	expect(state.contextKeys.get('rscode.debug.monitoringProcess')).toBe(true);
	controller.stopMonitoring('process');
	expect(pane.posted.at(-1).sessions).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('onDebug activates without Xcode discovery and both built-ins share the same sampler and Process view', async () => {
	const manifest = require('../../process-metrics/package.json');
	expect(manifest.activationEvents).toContain('onDebug');
	const discover = mock(async () => []);
	replace(vscode.workspace, 'findFiles', discover);
	let factory: any;
	replace(vscode.debug, 'registerDebugAdapterTrackerFactory', (type: string, value: any) => {
		if (type === '*') factory = value;
		return { dispose() {} };
	});
	replace(metrics, 'describe', async (pid: number) => localTarget(pid, '/bin/python3'));
	const context = { subscriptions: [] as any[], extensionUri: vscode.Uri.file('/extensions/process-metrics') };
	try {
		await require('../../process-metrics/extension').activate(context);
		expect(discover).not.toHaveBeenCalled();
		expect(state.registered.has('rscode.debug.monitorProcess')).toBe(true);
		expect(state.registered.has('rscode.xcode.build')).toBe(false);
		const py = { type: 'debugpy', configuration: { request: 'launch' }, id: 'debugpy' };
		factory.createDebugAdapterTracker(py).onDidSendMessage(processEvent(91));
		await Bun.sleep(0);
		const pane = attach();
		const original = view;
		const sim = await launch('sim');
		expect(view).toBe(original);
		expect(factory.createDebugAdapterTracker(sim)).toBeUndefined();
		expect(pane.posted.at(-1).sessions.map((e: any) => e.pid)).toEqual([91, 41]);
		expect(monitors.map(m => m.pid)).toEqual([91, 41]);
		end.emit(sim);
		expect(monitors.at(-1).pid).toBe(91);
		end.emit(py);
		expect(pane.posted.at(-1).sessions).toEqual([]);
		const next = await launch('next');
		factory.createDebugAdapterTracker(py).onDidSendMessage(processEvent(92));
		await Bun.sleep(0);
		for (const item of context.subscriptions.splice(0)) item.dispose();
		expect(pane.posted.at(-1).sessions.map((e: any) => e.pid)).toEqual([42]);
		expect(monitors.at(-1).pid).toBe(42);
		end.emit(next);
		expect(pane.posted.at(-1).sessions).toEqual([]);
	} finally {
		for (const item of context.subscriptions) item.dispose();
	}
});

test('fwcd identifies only the new JVM of this host and rejects parallel adapters even with one visible class', () => {
	const { launched } = require('../../process-metrics/kotlin-process');
	const before = new Map([[15, 10], [30, 15]]);
	const after = new Map(before);
	after.set(31, 15);
	const jps = '15 org.javacs.ktda.KDAMainKt\n30 demo.MainKt\n31 demo.MainKt\n';
	const resolve = (names = jps) => launched('demo.MainKt', before, after, names, 10);
	expect(resolve()).toBe(31);
	expect(resolve(jps.replace('31 demo.MainKt', '31 other.MainKt'))).toBeUndefined();
	after.set(32, 15);
	expect(resolve(jps + '32 demo.MainKt\n')).toBeUndefined();
	after.set(16, 10);
	expect(resolve(jps + '16 org.javacs.ktda.KDAMainKt\n')).toBeUndefined();
	after.set(15, 12);
	expect(resolve()).toBeUndefined();
});

test('fwcd without a process event binds on launch response and a cancelled lookup never starts sampling', async () => {
	const kotlin = require('../../process-metrics/kotlin-process');
	const pending = Promise.withResolvers<number>();
	const abort = mock(() => {});
	replace(kotlin, 'watch', () => ({ abort, resolve: () => pending.promise }));
	const describe = mock(async (pid: number) => localTarget(pid));
	replace(metrics, 'describe', describe);
	const create = sessions();
	const { tracker } = create('kotlin', { mainClass: 'demo.MainKt' });
	const launched = { type: 'response', command: 'launch', success: true };
	tracker.onWillReceiveMessage({ type: 'request', command: 'initialize' });
	tracker.onWillReceiveMessage({ type: 'request', command: 'launch' });
	tracker.onDidSendMessage(launched);
	tracker.onWillStopSession();
	pending.resolve(32);
	await Bun.sleep(0);
	expect(abort).toHaveBeenCalledTimes(1);
	expect(describe).not.toHaveBeenCalled();
	const next = create('kotlin', { mainClass: 'demo.MainKt' });
	next.tracker.onWillReceiveMessage({ type: 'request', command: 'launch' });
	next.tracker.onDidSendMessage(launched);
	await Bun.sleep(0);
	expect(attach().posted.at(-1).sessions[0]).toMatchObject({ pid: 32, name: 'MainKt' });
});
