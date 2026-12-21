import { afterEach, expect, mock, test } from 'bun:test';

const { createFrameProvider, FrameError } = require('../lib/frame');
const providers: any[] = [];
afterEach(() => { for (const provider of providers.splice(0)) provider.dispose(); });

function event() {
	const listeners = new Set<Function>();
	return {
		subscribe(fn: Function) { listeners.add(fn); return { dispose() { listeners.delete(fn); } }; },
		fire(value: unknown) { for (const listener of listeners) listener(value); },
	};
}

const variable = (name: string, variablesReference: number, type = 'Node') => ({ name, type, variablesReference, value: 'Private object contents' });
const scope = { name: 'Locals', variablesReference: 1, expensive: false };
function fixture(type = 'python') {
	const focus = event(), frame = event(), end = event();
	const children = new Map<number, any[]>();
	const scopes: any[] = [scope];
	const session: any = {
		id: 's', type, configuration: {},
		customRequest: mock(async (command: string, args: any) => command === 'scopes' ? { scopes } : { variables: children.get(args.variablesReference) ?? [] }),
	};
	const workspace = { isTrusted: true };
	const env: any = {};
	let factory: any;
	const debug: any = {
		activeDebugSession: session, activeStackItem: { session, frameId: 0, threadId: 0 },
		onDidChangeActiveDebugSession: focus.subscribe, onDidChangeActiveStackItem: frame.subscribe, onDidTerminateDebugSession: end.subscribe,
		registerDebugAdapterTrackerFactory(type: string, provider: any) {
			if (type === '*') factory = provider;
			return { dispose() { factory = undefined; } };
		},
	};
	const provider = createFrameProvider({ debug, workspace, env });
	providers.push(provider);
	const track = () => factory.createDebugAdapterTracker(session);
	const tracker = track();
	const stop = (target = tracker) => target.onDidSendMessage({ type: 'event', event: 'stopped', body: { threadId: 0 } });
	const controller = new AbortController();
	const capture = (context?: unknown) => provider.capture(controller.signal, context);
	return { controller, workspace, env, debug, focus, frame, end, session, scopes, children, track, tracker, stop, capture, provider };
}

test('a frame keeps repeated references, aliases and cycles without merging objects by their printed values', async () => {
	for (const type of ['lldb-dap', 'javascript', 'python', 'custom-adapter']) {
		const { stop, capture, session, children } = fixture(type);
		stop();
		children.set(1, [
			{ ...variable('root', 7, 'Demo.Owner'), memoryReference: 'opaque:private/object', evaluateName: 'private()' },
			variable('alias', 7), variable('other', 8), variable('count', 0),
		]);
		children.set(7, [{ ...variable('child', 9), memoryReference: '0x123456789abcdef0' }]);
		children.set(8, [variable('child', 9)]);
		children.set(9, [variable('owner', 7), variable('self', 9)]);
		const graph = await capture({ sessionId: 's', container: scope, variable: variable('other', 8) });
		expect(graph.source).toBe('frame');
		expect(graph.partial).toBe(false);
		expect(graph.selected).toBe(2);
		expect(graph.nodes).toEqual([
			{ kind: 'scope', type: 'Locals', root: true },
			{ kind: 'object', type: 'Demo.Owner' },
			{ kind: 'object', type: 'Node' },
			{ kind: 'object', type: 'Node', address: '0x123456789abcdef0' },
		]);
		expect(graph.edges.map(({ from, to, label }: any) => [from, to, label])).toEqual([
			[0, 1, 'root'], [0, 1, 'alias'], [0, 2, 'other'], [1, 3, 'child'], [2, 3, 'child'], [3, 1, 'owner'], [3, 3, 'self'],
		]);
		expect(JSON.stringify(graph)).not.toMatch(/opaque|private|variablesReference/i);
		const calls = session.customRequest.mock.calls;
		expect(calls[0]).toEqual(['scopes', { frameId: 0 }]);
		expect(calls.slice(1).map(([command, args]: any[]) => [command, args.variablesReference])).toEqual([
			['variables', 1], ['variables', 7], ['variables', 8], ['variables', 9],
		]);
	}
});

test('only discovered, non-lazy references are read, including when a command supplies other handles', async () => {
	const { scopes, children, session, stop, capture } = fixture();
	stop();
	scopes.push({ ...scope, name: 'Registers', variablesReference: 2 }, { ...scope, presentationHint: 'registers', variablesReference: 3 },
		{ ...scope, name: 'Globals', expensive: true, variablesReference: 4 });
	children.set(1, [
		{ ...variable('lazy', 5), presentationHint: { lazy: true } },
		{ ...variable('getter', 6), presentationHint: { attributes: ['hasSideEffects'] } },
		variable('bad', -1), variable('/private/path', 7, '/private/type'), variable('objects', 8, 'Object[]'),
	]);
	children.set(8, [variable('[0]', 7)]);
	const graph = await capture({ sessionId: 's', container: scope, variable: variable('objects', 999) });
	expect(graph.partial).toBe(true);
	expect(graph.nodes[graph.selected].kind).toBe('array');
	expect(graph.edges.at(-1).label).toBe('[0]');
	expect(JSON.stringify(graph)).not.toMatch(/private|bad|lazy|getter|999/i);
	expect(session.customRequest.mock.calls.slice(1).map(([, args]: any[]) => args.variablesReference)).toEqual([1, 7, 8]);
});

test('same-name variables prefer the selected reference and reject ambiguous replacement handles', async () => {
	const { stop, capture, children, scopes } = fixture();
	stop();
	const args = { ...scope, name: 'Arguments', variablesReference: 2 };
	scopes.push(args);
	children.set(1, [variable('item', 7, 'First'), variable('item', 8, 'Second')]);
	children.set(2, [variable('item', 9, 'Third')]);
	const choose = (ref: number, container?: typeof scope) => capture({ sessionId: 's', container, variable: variable('item', ref) });
	const selectedType = (graph: any) => graph.nodes[graph.selected].type;
	expect(selectedType(await choose(7, scope))).toBe('First');
	expect(selectedType(await choose(8))).toBe('Second');
	expect(selectedType(await choose(100, args))).toBe('Third');
	await expect(choose(100, scope)).rejects.toThrow(/identified/);
	await expect(choose(100)).rejects.toThrow(/identified/);
});

test('a lazy or side-effecting menu target cannot select an ordinary sibling by name', async () => {
	const { stop, capture, children, session } = fixture();
	stop();
	const item = variable('item', 8);
	children.set(1, [variable('item', 7)]);
	for (const presentationHint of [{ lazy: true }, { attributes: ['hasSideEffects'] }]) {
		await expect(capture({ sessionId: 's', container: scope, variable: { ...item, presentationHint } })).rejects.toBeInstanceOf(FrameError);
	}
	expect(session.customRequest).not.toHaveBeenCalled();
});

test('name fallback requires an entire container with no skipped namesake, exact references still work', async () => {
	const { stop, capture, children, scopes } = fixture();
	stop();
	const first = variable('item', 7, 'First'), second = variable('item', 8, 'Second');
	const choose = (target: typeof first) => capture({ sessionId: 's', container: scope, variable: target });
	for (const siblings of [
		[first, { ...second, presentationHint: { lazy: true } }],
		[first, { ...second, presentationHint: { attributes: ['hasSideEffects'] } }],
		[first, ...Array(95).fill(variable('scalar', 0)), second],
	]) {
		children.set(1, siblings);
		await expect(choose(second)).rejects.toThrow(/identified/);
		const exact = await choose(first);
		expect(exact.nodes[exact.selected].type).toBe('First');
	}
	children.set(1, [first]);
	scopes[0] = { ...scope, namedVariables: 2 };
	await expect(choose(second)).rejects.toThrow(/identified/);
	scopes[0] = { ...scope, namedVariables: 1 };
	const fresh = await choose(variable('item', 100));
	expect(fresh.nodes[fresh.selected].type).toBe('First');
});

test('independent stops survive another thread continuing or stepping alone', async () => {
	const { tracker, debug, children, session, capture } = fixture();
	children.set(1, [variable('self', 7)]);
	const stopped = (threadId: number) => tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { threadId } });
	const read = (threadId: number) => {
		debug.activeStackItem = { session, frameId: 0, threadId };
		return capture();
	};
	stopped(1);
	stopped(2);
	await expect(read(1)).resolves.toHaveProperty('source', 'frame');
	tracker.onDidSendMessage({ type: 'event', event: 'continued', body: { threadId: 2, allThreadsContinued: false } });
	await expect(read(1)).resolves.toHaveProperty('source', 'frame');
	await expect(read(2)).rejects.toBeInstanceOf(FrameError);
	stopped(2);
	tracker.onWillReceiveMessage({ type: 'request', command: 'next', arguments: { threadId: 1, singleThread: true } });
	await expect(read(1)).rejects.toBeInstanceOf(FrameError);
	await expect(read(2)).resolves.toHaveProperty('source', 'frame');
	tracker.onWillReceiveMessage({ type: 'request', command: 'continue', arguments: { threadId: 1 } });
	await expect(read(2)).rejects.toBeInstanceOf(FrameError);
});

test('a pending capture keeps its frame when only another thread changes state', async () => {
	const { tracker, stop, children, session, capture } = fixture();
	stop();
	children.set(1, [variable('owner', 7)]);
	const pending = Promise.withResolvers<any>();
	session.customRequest.mockImplementationOnce(() => pending.promise);
	const work = capture();
	tracker.onDidSendMessage({ type: 'event', event: 'thread', body: { reason: 'started', threadId: 1 } });
	tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { threadId: 1 } });
	tracker.onWillReceiveMessage({ type: 'request', command: 'next', arguments: { threadId: 1, singleThread: true } });
	tracker.onDidSendMessage({ type: 'event', event: 'continued', body: { threadId: 1, allThreadsContinued: false } });
	pending.resolve({ scopes: [scope] });
	expect((await work).edges).toEqual([{ from: 0, to: 1, label: 'owner' }]);
});

test('a global stop allows every thread except those resumed or exited, until a new stop', async () => {
	const { tracker, debug, children, session, capture, stop } = fixture();
	children.set(1, [variable('self', 7)]);
	const all = () => tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { allThreadsStopped: true } });
	all();
	tracker.onDidSendMessage({ type: 'event', event: 'continued', body: { threadId: 0, allThreadsContinued: false } });
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	stop();
	await expect(capture()).resolves.toHaveProperty('source', 'frame');
	debug.activeStackItem = { session, frameId: 3, threadId: 101 };
	await expect(capture()).resolves.toHaveProperty('source', 'frame');
	tracker.onDidSendMessage({ type: 'event', event: 'thread', body: { threadId: 101, reason: 'exited' } });
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	all();
	await expect(capture()).resolves.toHaveProperty('source', 'frame');
	tracker.onDidSendMessage({ type: 'event', event: 'continued', body: { threadId: 0 } });
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
});

test('capture requires a trusted, paused local session and its selected frame', async () => {
	const { debug, stop, capture, workspace, env, session } = fixture();
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	stop();
	workspace.isTrusted = false;
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	workspace.isTrusted = true;
	env.remoteName = 'remote';
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	delete env.remoteName;
	session.configuration.noDebug = true;
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	delete session.configuration.noDebug;
	await expect(capture({ sessionId: 'another', variable: variable('other', 8) })).rejects.toBeInstanceOf(FrameError);
	debug.activeStackItem = { session, threadId: 0 };
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	debug.activeStackItem = { session, threadId: 1, frameId: 0 };
	await expect(capture()).rejects.toBeInstanceOf(FrameError);
	expect(session.customRequest).not.toHaveBeenCalled();
});

test('a delayed response cannot continue after resuming, switching away and back, restarting or cancellation', async () => {
	for (const change of ['step', 'single', 'invalidated', 'restart', 'focus', 'frame', 'terminated', 'cancel', 'dispose']) {
		const { track, tracker, debug, stop, focus, frame, end, capture, session, controller, provider } = fixture();
		stop();
		const pending = Promise.withResolvers<any>();
		session.customRequest.mockImplementationOnce(() => pending.promise);
		const work = capture();
		switch (change) {
			case 'step': tracker.onWillReceiveMessage({ type: 'request', command: 'next' }); stop(); break;
			case 'single': tracker.onWillReceiveMessage({ type: 'request', command: 'next', arguments: { threadId: 0, singleThread: true } }); break;
			case 'invalidated': tracker.onDidSendMessage({ type: 'event', event: 'invalidated' }); break;
			case 'restart': stop(track()); tracker.onExit(); break;
			case 'focus': focus.fire(undefined); focus.fire(session); break;
			case 'frame': frame.fire({ session, threadId: 0, frameId: 1 }); frame.fire(debug.activeStackItem); break;
			case 'terminated': end.fire(session); break;
			case 'cancel': controller.abort(); break;
			case 'dispose': provider.dispose(); break;
		}
		await expect(work).rejects.toThrow();
		pending.resolve({ scopes: [scope] });
		await Promise.resolve();
		expect(session.customRequest).toHaveBeenCalledTimes(1);
	}
});

test('bounds apply even when an adapter ignores paging or issues a fresh handle on every read', async () => {
	const { stop, capture, session } = fixture();
	stop();
	for (const width of [1, 1000]) {
		let handle = 1;
		session.customRequest.mockClear().mockImplementation(async (command: string, args: any) => {
			if (command === 'scopes') return { scopes: [scope] };
			if (handle > 500_000) throw new Error('unexpected request');
			return { variables: Array.from({ length: width }, (_, id) => variable('child' + id, ++handle)) };
		});
		const graph = await capture();
		expect(graph.partial).toBe(true);
		expect(graph.nodes.length).toBeLessThan(1000);
		expect(session.customRequest.mock.calls.length).toBeLessThan(128);
		expect(session.customRequest.mock.calls[1][1].count).toBeGreaterThan(0);
	}
});

test('a flat frame and a failed adapter report safe, distinct errors', async () => {
	const { capture, stop, children, session } = fixture();
	stop();
	children.set(1, [variable('scalar', 0)]);
	await expect(capture()).rejects.toThrow(/expandable/i);
	session.customRequest.mockRejectedValueOnce(new Error('private adapter output'));
	await expect(capture()).rejects.toThrow(/scopes/i);
});
