import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { posix } from 'node:path';
import { reset, state, vscode } from '../../xcode/test/vscode-mock';

const env = { remoteName: undefined as string | undefined };
mock.module('vscode', () => ({ ...vscode, env }));
const client = require('../lib/client');
const extension = require('../extension');
const context = { extensionUri: vscode.Uri.file('/extensions/memory-graph'), subscriptions: [] as any[] };
const window: any = vscode.window;
const debug: any = vscode.debug;
const disposable = () => ({ dispose() {} });
const run = (id: string, arg?: unknown) => state.registered.get('rscode.memoryGraph.' + id)!(arg);
const mac = test.skipIf(process.platform !== 'darwin');
let factory: any;
let previous: any;

beforeEach(() => {
	reset();
	previous = { ...debug };
	Object.assign(debug, {
		registerDebugAdapterTrackerFactory(match: string, value: any) {
			expect(match).toBe('*');
			factory = value;
			return disposable();
		},
		onDidTerminateDebugSession: disposable, onDidChangeActiveDebugSession: disposable, onDidChangeActiveStackItem: disposable,
	});
	extension.activate(context);
});

afterEach(async () => {
	await extension.deactivate();
	for (const sub of context.subscriptions.splice(0)) sub.dispose();
	for (const key of Object.keys(debug)) if (!(key in previous)) delete debug[key];
	Object.assign(debug, previous);
	env.remoteName = undefined;
	delete window.showOpenDialog;
	mock.restore();
	reset();
});

function graphReader() {
	let emit: any;
	return {
		connect(result: any) { emit = result; },
		query(data: any) { if (data.type === 'ready') emit({ type: 'view' }); },
		dispose: mock(() => {}),
	};
}

function simulatePanel() {
	const panel = state.panels.at(-1);
	panel.dispose = mock(() => panel.disposeHandlers.forEach((handler: any) => handler()));
	return panel;
}

test('only a trusted, explicitly picked local snapshot reaches the worker and the page cannot select another', async () => {
	const picked = vscode.Uri.file('/private/selected.heapsnapshot');
	const reader = graphReader();
	const read = spyOn(client, 'open').mockResolvedValue(reader);
	const create = spyOn(window, 'createWebviewPanel');
	window.showOpenDialog = mock(async () => undefined);
	state.trusted = false;
	await run('open');
	state.trusted = true;
	env.remoteName = 'remote';
	await run('open');
	expect(window.showOpenDialog).not.toHaveBeenCalled();
	env.remoteName = undefined;
	await run('open', picked);
	for (const invalid of [{ scheme: 'ssh' }, { authority: 'other' }, { fsPath: '//server/share' }, { query: 'pid' }]) {
		window.showOpenDialog = async () => [{ ...picked, ...invalid }];
		await run('open');
	}
	expect(read).not.toHaveBeenCalled();
	window.showOpenDialog = mock(async () => [picked]);
	await Promise.all([run('open', { pid: 42 }), run('open')]);
	expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
	expect(read).toHaveBeenCalledTimes(1);
	expect(read.mock.calls[0][0]).toEqual({ file: picked.fsPath });
	const panel = simulatePanel();
	expect(create.mock.calls[0][3].localResourceRoots.map((uri: any) => posix.normalize(uri.fsPath))).toEqual(['/extensions/memory-graph/webview', '/extensions/xcode/webview/ui']);
	expect(panel.webview.html).toContain("default-src 'none'");
	expect(panel.webview.html).not.toContain('selected.heapsnapshot');
	panel.receive({ type: 'open', file: '/another.memgraph' });
	expect(panel.posted).toHaveLength(0);
	panel.receive({ type: 'ready' });
	expect(panel.posted).toEqual([{ type: 'view' }]);
	await extension.deactivate();
	expect(panel.dispose).toHaveBeenCalledTimes(1);
	expect(reader.dispose).toHaveBeenCalledTimes(1);
});

test('deactivation does not wait for the picker and a late choice cannot open a graph', async () => {
	const pending = Promise.withResolvers<any>();
	const prompted = Promise.withResolvers<void>();
	window.showOpenDialog = () => { prompted.resolve(); return pending.promise; };
	const read = spyOn(client, 'open');
	const work = run('open');
	await prompted.promise;
	await extension.deactivate();
	pending.resolve([vscode.Uri.file('/private/late.hprof')]);
	await work;
	expect(read).not.toHaveBeenCalled();
});

test('deactivation cancels the worker and hides tool diagnostics and file names', async () => {
	window.showOpenDialog = async () => [vscode.Uri.file('/private/input.heapsnapshot')];
	const started = Promise.withResolvers<void>();
	spyOn(client, 'open').mockImplementation((_: unknown, signal: AbortSignal) => new Promise((_, reject) => {
		signal.addEventListener('abort', () => reject(new Error('private diagnostic')));
		started.resolve();
	}));
	const work = run('open');
	await started.promise;
	await extension.deactivate();
	await work;
	expect(state.panels).toHaveLength(0);
	expect(state.messages).toHaveLength(0);
});

test('closing a replacement panel still waits for the previous reader to exit', async () => {
	window.showOpenDialog = async () => [vscode.Uri.file('/private/input.heapsnapshot')];
	const pending = Promise.withResolvers<void>();
	const first = { ...graphReader(), dispose: mock(() => pending.promise) };
	const second = graphReader();
	spyOn(client, 'open').mockResolvedValueOnce(first).mockResolvedValueOnce(second);
	await run('open');
	simulatePanel();
	await run('open');
	simulatePanel().dispose();
	const closed = extension.deactivate().then(() => 'closed');
	try {
		expect(first.dispose).toHaveBeenCalledTimes(1);
		expect(second.dispose).toHaveBeenCalledTimes(1);
		expect(await Promise.race([closed, new Promise(resolve => setImmediate(() => resolve('waiting')))])).toBe('waiting');
	} finally {
		pending.resolve();
		await closed;
	}
});

test('unexpected worker failures never surface local names in the notification', async () => {
	window.showOpenDialog = async () => [vscode.Uri.file('/private/input.heapsnapshot')];
	spyOn(client, 'open').mockRejectedValue(new Error('Tool diagnostic for /private/input.heapsnapshot'));
	await run('open');
	expect(state.messages).toEqual(['Could not read the selected memory graph.']);
});

mac('the existing Xcode command ignores a caller-supplied path and opens the picker', async () => {
	const id = 'rscode.xcodePreviews.openMemoryGraph';
	const manifest = require('../package.json');
	window.showOpenDialog = mock(async () => undefined);
	const read = spyOn(client, 'open');
	expect(manifest.contributes.commands.some((command: any) => command.command === id)).toBe(true);
	expect(manifest.activationEvents).toContain('onCommand:' + id);
	expect(manifest.contributes.menus.commandPalette.find((item: any) => item.command === id)?.when).toBe('isMac && !remoteName');
	await state.registered.get(id)!(vscode.Uri.file('/private/unselected.memgraph'));
	expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
	expect(read).not.toHaveBeenCalled();
});

mac('a process must still match after capture and a phone PID is never passed to the local reader', async () => {
	const verify = mock(async () => true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	const target = { current: () => true, verify, pid: 53, phone: false };
	const api = { memoryGraphTarget: (_: any, ordinal: number) => ordinal === 1 ? target : undefined };
	spyOn(vscode.extensions, 'getExtension').mockReturnValue({ exports: api } as any);
	const reader = graphReader();
	const read = spyOn(client, 'open').mockResolvedValue(reader);
	await run('fromProcess', { pid: 41 });
	await run('fromProcess', 53);
	expect(read).not.toHaveBeenCalled();
	await run('fromProcess', 1);
	expect(read.mock.calls[0][0]).toEqual({ pid: 53 });
	expect(reader.dispose).toHaveBeenCalledTimes(1);
	expect(state.panels).toHaveLength(0);
	target.phone = true;
	window.showOpenDialog = mock(async () => undefined);
	await run('fromProcess', 1);
	expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
	expect(read).toHaveBeenCalledTimes(1);
	expect(verify).toHaveBeenCalledTimes(2);
});

test('a Variables menu command selects the actual expandable child in a stopped frame', async () => {
	const variable = { name: 'alarm', variablesReference: 12, type: 'Alarm', value: 'private' };
	const session = debug.activeDebugSession = { id: 'one', type: 'debugpy', customRequest: async (cmd: string, args: any) =>
		cmd === 'scopes' ? { scopes: [{ variablesReference: 1, name: 'Locals' }] } : { variables: args.variablesReference === 1 ? [variable] : [] } };
	debug.activeStackItem = { session, frameId: 0, threadId: 1 };
	factory.createDebugAdapterTracker(session).onDidSendMessage({ type: 'event', event: 'stopped', body: { threadId: 1 } });
	const read = spyOn(client, 'open').mockResolvedValue(graphReader());
	await run('frame', { sessionId: session.id, variable });
	expect(read.mock.calls[0][0].model.selected).toBe(1);
	expect(JSON.stringify(read.mock.calls[0][0])).not.toContain('private');
	simulatePanel();
});

mac('a failed or delayed Process request never falls back to a different debug frame', async () => {
	const a = { id: 'A' }, b = { id: 'B' };
	const target = { session: a, current: () => true, verify: async () => false, pid: 17, phone: false };
	spyOn(vscode.extensions, 'getExtension').mockReturnValue({ exports: { memoryGraphTarget: () => target } } as any);
	const read = spyOn(client, 'open');
	const warn = spyOn(window, 'showErrorMessage');
	const focus = (session: any) => {
		debug.activeDebugSession = session;
		debug.activeStackItem = { session, threadId: 1, frameId: 1 };
	};
	focus(b);
	await run('fromProcess', 1);
	expect(warn.mock.calls[0]).not.toContain('Show Frame Memory Graph');
	focus(a);
	await run('fromProcess', 1);
	expect(warn.mock.calls[1]).toContain('Show Frame Memory Graph');
	target.phone = true;
	const delayed = run('fromProcess', 1);
	focus(b);
	await delayed;
	expect(state.messages.at(-1)).toContain('active session');
	expect(read).not.toHaveBeenCalled();
});
