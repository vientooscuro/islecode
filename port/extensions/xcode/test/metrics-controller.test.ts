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
