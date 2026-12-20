import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { reset, state, vscode } from './vscode-mock';

const env: { remoteName?: string } = {};
mock.module('vscode', () => ({ ...vscode, env }));
const command = 'rscode.xcode.inspectMemory';
const target = { sessionId: 'session', memoryReference: 'opaque:/?+%#', name: '<object>' };
const response = { address: '18446744073709551360', data: Buffer.from([0, 65, 255]).toString('base64'), unreadableBytes: 253 };
const platform = process.platform;
const debug: any = vscode.debug;
const factories = new Map();
const subscriptions: any[] = [];
const ui: any = vscode.window;
const createPanel = ui.createWebviewPanel;
let session: any, tracker: any, focus: any, stack: any, ended: any;
const inspect = (...args: any[]) => state.registered.get(command)!(...args);
const event = (event: string, body?: any) => tracker.onDidSendMessage({ type: 'event', event, body });
const open = () => {
	event('stopped');
	inspect(target);
	return state.panels.at(-1);
};

beforeEach(async () => {
	reset();
	Object.defineProperty(process, 'platform', { value: 'darwin' });
	ui.createWebviewPanel = (...args: any[]) => {
		const panel = createPanel(...args);
		const visibility = new (vscode as any).EventEmitter();
		panel.visible = true;
		panel.onDidChangeViewState = visibility.event;
		panel.show = (visible: boolean) => { panel.visible = visible; return visibility.fire({ webviewPanel: panel }); };
		panel.dispose = mock(() => panel.disposeHandlers.forEach((handler: any) => handler()));
		return panel;
	};
	focus = new (vscode as any).EventEmitter();
	stack = new (vscode as any).EventEmitter();
	ended = new (vscode as any).EventEmitter();
	Object.assign(debug, {
		onDidChangeActiveDebugSession: focus.event,
		onDidChangeActiveStackItem: stack.event,
		onDidTerminateDebugSession: ended.event,
		registerDebugAdapterTrackerFactory(type: string, factory: any) {
			factories.set(type, factory);
			return { dispose() { factories.delete(type); } };
		},
	});
	await require('../extension').activate({ extensionUri: vscode.Uri.file('/extension'), subscriptions });
	session = debug.activeDebugSession = { id: target.sessionId, type: 'lldb-dap', customRequest: mock(async () => response) };
	tracker = factories.get(session.type)?.createDebugAdapterTracker(session);
});

afterEach(() => {
	for (const subscription of subscriptions.splice(0)) subscription.dispose();
	ui.createWebviewPanel = createPanel;
	for (const key of ['onDidChangeActiveStackItem', 'activeStackItem', 'onDidChangeActiveDebugSession', 'onDidTerminateDebugSession', 'registerDebugAdapterTrackerFactory', 'activeDebugSession']) delete debug[key];
	delete env.remoteName;
	Object.defineProperty(process, 'platform', { value: platform });
});

test('a hidden command and both LLDB trackers register before project discovery', () => {
	const manifest = require('../package.json');
	expect(state.contextKeys.get('rscode.xcode.active')).toBe(false);
	expect(state.registered.has(command)).toBe(true);
	expect([...factories.keys()].sort()).toEqual(['lldb-dap', 'sweetpad-lldb']);
	expect(manifest.activationEvents).toContain('onDebugResolve:lldb-dap');
	expect(manifest.activationEvents).toContain('onDebugResolve:sweetpad-lldb');
	expect(manifest.activationEvents).not.toContain('onCommand:' + command);
	expect(JSON.stringify(manifest.contributes)).not.toContain(command);
});

test('only the stopped, active local LLDB session accepts a single variable argument', () => {
	inspect(target);
	event('stopped');
	inspect({ ...target, sessionId: 'another' });
	inspect({ ...target, memoryReference: '' });
	inspect({ ...target, name: 0 });
	inspect({ ...target, offset: 8 });
	inspect(target, target);
	expect(state.panels).toHaveLength(0);
	state.trusted = false;
	inspect(target);
	expect(state.panels).toHaveLength(0);
	state.trusted = true;
	env.remoteName = 'remote';
	inspect(target);
	expect(state.panels).toHaveLength(0);
	delete env.remoteName;
	debug.activeDebugSession = { ...session, type: 'different' };
	inspect(target);
	debug.activeDebugSession = { ...session, id: 'another' };
	inspect(target);
	debug.activeDebugSession = session;
	event('continued');
	inspect(target);
	expect(state.panels).toHaveLength(0);
	expect(session.customRequest).not.toHaveBeenCalled();
});

test('only bounded page actions reach readMemory, preserving an opaque reference and a 64-bit address', async () => {
	session.type = 'sweetpad-lldb';
	tracker = factories.get(session.type).createDebugAdapterTracker(session);
	const panel = open();
	expect(panel.webview.html).toContain("default-src 'none'");
	expect(panel.webview.html).toContain("script-src 'nonce-");
	expect(panel.webview.html).not.toContain(target.name);
	await panel.receive({ type: 'next' });
	await panel.receive({ type: 'ready', memoryReference: 'other' });
	await panel.receive({ type: 'ready' });
	await panel.receive({ type: 'previous' });
	await panel.receive({ type: 'next', offset: -1 });
	await panel.receive({ type: 'refresh', count: 999 });
	await panel.receive({ type: 'unknown' });
	expect(panel.posted).toEqual([{
		type: 'page', name: target.name, offset: 0, count: 256,
		address: '0xffffffffffffff00', bytes: [0, 65, 255],
	}]);
	await panel.receive({ type: 'next' });
	await panel.receive({ type: 'refresh' });
	await panel.receive({ type: 'previous' });
	expect(session.customRequest.mock.calls).toEqual([0, 256, 256, 0].map(offset =>
		['readMemory', { memoryReference: target.memoryReference, offset, count: 256 }]));
});

test('a step disposes the page and discards delayed data even after the next stop', async () => {
	let resolve: any;
	session.customRequest = mock(() => new Promise(done => { resolve = done; }));
	const panel = open();
	const pending = panel.receive({ type: 'ready' });
	await panel.receive({ type: 'next' });
	tracker.onWillReceiveMessage({ type: 'request', command: 'next' });
	inspect(target);
	expect(state.panels).toHaveLength(1);
	expect(panel.dispose).toHaveBeenCalledTimes(1);
	event('stopped');
	resolve(response);
	await pending;
	await panel.receive({ type: 'refresh' });
	expect(session.customRequest).toHaveBeenCalledTimes(1);
	expect(panel.posted).toEqual([]);
});

test('switching, ending or resuming a session drops the panel and prevents reads', async () => {
	const first = open();
	debug.activeDebugSession = undefined;
	await focus.fire(undefined);
	expect(first.dispose).toHaveBeenCalledTimes(1);
	debug.activeDebugSession = session;
	const second = open();
	event('continued');
	expect(second.dispose).toHaveBeenCalledTimes(1);
	const third = open();
	await ended.fire(session);
	expect(third.dispose).toHaveBeenCalledTimes(1);
	event('stopped');
	inspect(target);
	expect(state.panels).toHaveLength(3);
	expect(session.customRequest).not.toHaveBeenCalled();
});

test('read failures, invalid data and an unreadable page never expose adapter details or invent bytes', async () => {
	const panel = open();
	session.customRequest.mockRejectedValueOnce(new Error(target.memoryReference))
		.mockResolvedValueOnce({ ...response, data: '!' })
		.mockResolvedValueOnce({ ...response, data: Buffer.alloc(257).toString('base64') })
		.mockResolvedValueOnce({ address: '0x20', unreadableBytes: 256 });
	for (const type of ['ready', 'refresh', 'refresh', 'refresh']) await panel.receive({ type });
	expect(panel.posted.slice(0, 3)).toEqual(Array(3).fill({ type: 'page', name: target.name, offset: 0, count: 256, error: true }));
	expect(panel.posted.at(-1).bytes).toEqual([]);
	state.trusted = false;
	await panel.receive({ type: 'refresh' });
	expect(session.customRequest).toHaveBeenCalledTimes(4);
	expect(panel.dispose).toHaveBeenCalledTimes(1);
});

test('a restored webview awaits visibility, coalesces ready events and drops the hidden read', async () => {
	const hidden = Promise.withResolvers<any>();
	session.customRequest.mockReturnValueOnce(hidden.promise);
	const panel = open();
	const pending = panel.receive({ type: 'ready' });
	await panel.show(false);
	await panel.receive({ type: 'ready' });
	await panel.show(true);
	await panel.receive({ type: 'ready' });
	expect(session.customRequest).toHaveBeenCalledTimes(1);
	hidden.resolve({ address: '0x10', data: 'VQ==' });
	await pending;
	expect(session.customRequest).toHaveBeenCalledTimes(2);
	expect(panel.posted).toHaveLength(1);
	expect(panel.posted[0].bytes).toEqual([0, 65, 255]);
	await panel.show(false);
	await panel.receive({ type: 'ready' });
	expect(session.customRequest).toHaveBeenCalledTimes(2);
	await panel.show(true);
	expect(session.customRequest).toHaveBeenCalledTimes(3);
});

test('a timed-out page allows retry without accepting the late response', async () => {
	const late = Promise.withResolvers<any>();
	session.customRequest.mockReturnValueOnce(late.promise);
	const panel = open();
	const schedule = globalThis.setTimeout;
	let expire: any;
	try {
		(globalThis as any).setTimeout = (fn: any, delay: number) => {
			if (delay > 0 && delay <= 10000) expire = fn;
			return schedule(fn, delay);
		};
		const pending = panel.receive({ type: 'ready' });
		expect(expire).toBeFunction();
		expire();
		await pending;
	} finally {
		globalThis.setTimeout = schedule;
	}
	expect(panel.posted[0]).toMatchObject({ timeout: true });
	await panel.receive({ type: 'refresh' });
	late.resolve({ address: '0x10', data: 'VQ==' });
	await late.promise;
	expect(panel.posted).toHaveLength(2);
	expect(panel.posted.at(-1).bytes).toEqual([0, 65, 255]);
});

test('overlapping DAP memory changes clear bytes once and suppress a stale in-flight reply', async () => {
	const panel = open();
	await panel.receive({ type: 'ready' });
	await panel.receive({ type: 'next' });
	const { memoryReference } = target;
	event('memory', { memoryReference: 'other', offset: 300, count: 3 });
	event('memory', { memoryReference, offset: 0, count: 256 });
	event('memory', { memoryReference, offset: 512, count: 8 });
	expect(panel.posted).toHaveLength(2);
	const late = Promise.withResolvers<any>();
	session.customRequest.mockReturnValueOnce(late.promise);
	const pending = panel.receive({ type: 'refresh' });
	for (let i = 0; i < 10; i++) event('memory', { memoryReference, offset: 255, count: 2 });
	expect(panel.posted).toHaveLength(3);
	expect(panel.posted.at(-1)).toEqual({ type: 'page', name: target.name, offset: 256, count: 256, changed: true });
	await panel.receive({ type: 'refresh' });
	expect(session.customRequest).toHaveBeenCalledTimes(3);
	late.resolve({ address: '0x10', data: 'VQ==' });
	await pending;
	expect(panel.posted).toHaveLength(4);
	expect(panel.posted.at(-1).bytes).toEqual([0, 65, 255]);
	expect(session.customRequest).toHaveBeenCalledTimes(4);
});

test('a restarted process can stop again in the same adapter but a stopped adapter cannot', async () => {
	const old = open();
	tracker.onWillReceiveMessage({ type: 'request', command: 'restart' });
	event('exited');
	event('terminated', { restart: true });
	inspect(target);
	expect(old.dispose).toHaveBeenCalledTimes(1);
	expect(state.panels).toHaveLength(1);
	const panel = open();
	expect(panel).not.toBe(old);
	await panel.receive({ type: 'ready' });
	expect(panel.posted.at(-1).bytes).toEqual([0, 65, 255]);
	tracker.onWillStopSession();
	event('stopped');
	inspect(target);
	expect(state.panels).toHaveLength(2);
});

test('a temporary loss of stack focus preserves the panel, changing frames cancels the read', async () => {
	const frame = debug.activeStackItem = { session, threadId: 1, frameId: 0 };
	const panel = open();
	await stack.fire(undefined);
	await stack.fire({ ...frame });
	expect(panel.dispose).not.toHaveBeenCalled();
	const late = Promise.withResolvers<any>();
	session.customRequest.mockReturnValueOnce(late.promise);
	const pending = panel.receive({ type: 'ready' });
	await stack.fire({ ...frame, frameId: 1 });
	expect(panel.dispose).toHaveBeenCalledTimes(1);
	await pending;
	late.resolve(response);
	expect(panel.posted).toHaveLength(0);
});
