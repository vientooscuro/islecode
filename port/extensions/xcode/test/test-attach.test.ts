import { expect, test } from 'bun:test';
const { attach } = require('../lib/test-attach');

function handshake({ timeoutMs = 1000, waitForProcess = false, missing = false, delayed = false, delayedStop = false } = {}) {
	const config = { name: 'Test Debug', request: 'attach', program: '/products/UITests-Runner', preRunCommands: ['target list'] };
	const controller = new AbortController();
	const stopped: any[] = [];
	const record: any = { disposed: false };
	const session = { type: 'lldb-dap', name: config.name, configuration: config };
	const debug = {
		registerDebugAdapterTrackerFactory(type: string, factory: any) {
			record.factory = factory;
			return { dispose: () => { record.disposed = true; } };
		},
		startDebugging: async () => {
			if (missing) return false;
			if (delayed) return new Promise(resolve => { record.resolve = resolve; });
			record.tracker = record.factory.createDebugAdapterTracker(session);
			return true;
		},
		stopDebugging: async (item: any) => {
			stopped.push(item);
			if (delayedStop) await new Promise<void>(resolve => { record.finish = resolve; });
		},
	};
	const promise = attach({ debug, config, signal: controller.signal, timeoutMs, waitForProcess });
	return { promise, record, session, stopped, controller };
}

const request = { type: 'request', command: 'attach' };
const prepared = { type: 'event', event: 'output', body: { output: 'Running preRunCommands:\n' } };
const attached = { type: 'response', command: 'attach', success: true };

test('a fast Mac test waits for LLDB to begin waiting for its process', async () => {
	const { promise, record } = handshake({ waitForProcess: true });
	let armed = false;
	void promise.then(() => { armed = true; });
	record.tracker.onWillReceiveMessage(request);
	record.tracker.onDidSendMessage(prepared);
	await Bun.sleep(0);
	expect(armed).toBe(false);
	record.tracker.onDidSendMessage({ type: 'event', event: 'output', body: { output: 'Waiting to attach to "UITests-Runner"...' } });
	const session = await promise;
	record.tracker.onDidSendMessage(attached);
	expect(session.check).toThrow(/before LLDB attached/);
	record.tracker.onDidSendMessage({ event: 'process', body: { name: '/products/UITests-Runner', isLocalProcess: true, systemProcessId: 42 } });
	session.check();
	session.stop();
});

test('a Mac test never accepts a different process with the same name or a remote process', async () => {
	for (const actual of [{ name: '/other/UITests-Runner' }, { name: 'UITests-Runner' }, { isLocalProcess: false }, { systemProcessId: 0 }, { startMethod: 'launch' }]) {
		const { promise, record } = handshake({ waitForProcess: true });
		record.tracker.onWillReceiveMessage(request);
		record.tracker.onDidSendMessage({ event: 'output', body: { output: 'Waiting to attach to "UITests-Runner"...' } });
		const monitor = await promise;
		record.tracker.onDidSendMessage({ event: 'process', body: { name: '/products/UITests-Runner', systemProcessId: 123, ...actual } });
		record.tracker.onDidSendMessage(attached);
		expect(monitor.check).toThrow(/expected Mac test host/);
		monitor.stop();
	}
});

test('only the assigned DAP session can arm a launch, and a test finishing without attach is an error', async () => {
	const { promise, record, session, stopped } = handshake();
	expect(record.factory.createDebugAdapterTracker({ ...session, name: 'Another Debug Session' })).toBeUndefined();
	expect(record.factory.createDebugAdapterTracker({ ...session, configuration: { ...session.configuration, program: '/other' } })).toBeUndefined();
	let ready = false;
	void promise.then(() => { ready = true; });
	record.tracker.onDidSendMessage(prepared);
	record.tracker.onWillReceiveMessage(request);
	record.tracker.onDidSendMessage({ event: 'output', body: { output: 'Loading LLDB...' } });
	await Bun.sleep(1);
	expect(ready).toBe(false);
	record.tracker.onDidSendMessage(prepared);
	const monitor = await promise;
	expect(monitor.check).toThrow(/before LLDB attached/);
	record.tracker.onDidSendMessage(attached);
	expect(monitor.check).not.toThrow();
	monitor.stop();
	monitor.stop();
	expect(stopped).toEqual([session]);
	expect(record.disposed).toBe(true);
});

test('a completed test adapter is not stopped twice', async () => {
	const { promise, record, stopped } = handshake();
	record.tracker.onWillReceiveMessage(request);
	record.tracker.onDidSendMessage(prepared);
	const monitor = await promise;
	record.tracker.onDidSendMessage(attached);
	record.tracker.onExit(0);
	monitor.check();
	monitor.stop();
	expect(stopped).toEqual([]);
});

test('stopping a Mac test waits for a pending adapter shutdown before releasing the host', async () => {
	const { promise, record } = handshake({ waitForProcess: true, delayedStop: true });
	record.tracker.onWillReceiveMessage(request);
	record.tracker.onDidSendMessage({ event: 'output', body: { output: 'Waiting to attach to "UITests-Runner"...' } });
	const monitor = await promise;
	let released = false;
	const closing = Promise.resolve(monitor.stop()).then(() => { released = true; });
	await Bun.sleep(0);
	expect(released).toBe(false);
	record.finish();
	await closing;
	expect(released).toBe(true);
});

test('a cancelled, refused or unready test adapter does not leave a pending wait', async () => {
	const cancelled = handshake();
	cancelled.controller.abort();
	await expect(cancelled.promise).rejects.toThrow('Cancelled');
	expect(cancelled.stopped).toEqual([cancelled.session]);
	expect(cancelled.record.disposed).toBe(true);
	const refused = handshake({ missing: true });
	await expect(refused.promise).rejects.toThrow(/could not start/);
	expect(refused.stopped).toEqual([]);
	const late = handshake({ timeoutMs: 10 });
	await expect(late.promise).rejects.toThrow(/No tests were launched/);
	expect(late.stopped).toEqual([late.session]);
});

test('cancelling before the test adapter starts also stops a late matching session', async () => {
	const { promise, controller, record, stopped, session } = handshake({ delayed: true });
	controller.abort();
	await expect(promise).rejects.toThrow('Cancelled');
	expect(record.factory.createDebugAdapterTracker({ ...session, name: 'Elsewhere' })).toBeUndefined();
	expect(stopped).toEqual([]);
	record.factory.createDebugAdapterTracker(session);
	expect(stopped).toEqual([session]);
	expect(record.disposed).toBe(true);
	record.resolve(false);
});
