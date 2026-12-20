import { expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { vscode, reset, state } from '../../xcode/test/vscode-mock';
mock.module('vscode', () => ({ ...vscode, Uri: Object.assign(class {}, vscode.Uri) }));
const ui = require('../../xcode/ui');
const provider = require('../../xcode/debug-provider');
const { create } = require('../../xcode/api');
const hierarchy = require('../hierarchy-command');

test('only the active Debug simulator attach started by Xcode can inspect through LLDB', async () => {
	reset();
	const events = new EventEmitter();
	const context = { subscriptions: [] as { dispose(): void }[] };
	const env = { context, output: { show() {} }, running: new Set(), container: { path: '/w/A.xcodeproj', kind: 'project' }, root: '/w' };
	const api = create(env);
	const debug: any = vscode.debug;
	const event = (name: string) => (fn: () => void) => {
		events.on(name, fn);
		return { dispose: () => events.off(name, fn) };
	};
	let factory: any;
	debug.registerDebugAdapterTrackerFactory = (_: string, value: any) => {
		factory = value;
		return { dispose() { delete debug.registerDebugAdapterTrackerFactory; } };
	};
	debug.onDidStartDebugSession = event('start');
	debug.onDidTerminateDebugSession = event('end');
	const extension = spyOn(vscode.extensions, 'getExtension').mockReturnValue({});
	const selection = spyOn(ui, 'resolveSelection').mockResolvedValue({ missing: [], configuration: 'Debug', scheme: 'A', destination: { type: 'iOSSimulator', id: 'U' } });
	const settings = { PRODUCT_TYPE: 'com.apple.product-type.application', TARGET_BUILD_DIR: '/b', FULL_PRODUCT_NAME: 'A.app', EXECUTABLE_NAME: 'A', PRODUCT_BUNDLE_IDENTIFIER: 'a.b', CONFIGURATION: 'Debug', PLATFORM_NAME: 'iphonesimulator' };
	let settingsCalls = 0;
	let reserved = false;
	const runner = spyOn(ui, 'runner').mockReturnValue({
		log() {},
		stream: async () => ({ code: 0 }),
		capture: async (_: string, args: string[]) => {
			if (args.includes('-showBuildSettings')) {
				settingsCalls++;
				reserved = api.isDebuggingSimulator('U');
				return { code: 0, stdout: JSON.stringify([{ buildSettings: settings }]) };
			}
			return { code: 0, stdout: args.includes('launch') ? 'a.b: 42' : '' };
		},
	});
	try {
		const configuration = await provider.resolve(env, undefined, {});
		expect(settingsCalls).toBe(1);
		expect(reserved).toBe(true);
		expect(api.isDebuggingSimulator('other')).toBe(false);
		const session = { id: 'our-session', type: 'lldb-dap', configuration };
		expect(api.isSimulatorDebugSession(session)).toBe(false);
		const foreign = { ...session, id: 'foreign', configuration: { ...configuration, pid: 43 } };
		expect(factory.createDebugAdapterTracker(foreign)).toBeUndefined();
		const tracker = factory.createDebugAdapterTracker(session);
		events.emit('start', foreign);
		expect(api.isSimulatorDebugSession(foreign)).toBe(false);
		events.emit('start', session);
		expect(api.isSimulatorDebugSession(session)).toBe(true);
		expect(api.isSimulatorDebugSession({ ...session })).toBe(true);
		tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 42 } });
		expect(api.simulatorStop(session)).toEqual({ reason: 'breakpoint', threadId: 42 });
		tracker.onDidSendMessage({ type: 'event', event: 'continued' });
		expect(api.simulatorStop(session)).toBeUndefined();
		expect(api.isSimulatorDebugSession({ ...session, type: 'swift' })).toBe(false);
		expect(api.isSimulatorDebugSession({ ...foreign, id: session.id })).toBe(false);
		expect(api.isSimulatorDebugSession({ ...session, id: 'copy' })).toBe(false);
		events.emit('end', session);
		expect(api.isSimulatorDebugSession(session)).toBe(false);
		expect(api.isDebuggingSimulator('U')).toBe(false);

		for (const product of [{ CONFIGURATION: 'Release' }, { CONFIGURATION: 'Debug', PLATFORM_NAME: 'iphoneos' }]) {
			Object.assign(settings, product);
			const other = { ...session, configuration: await provider.resolve(env, undefined, {}) };
			events.emit('start', other);
			expect(api.isSimulatorDebugSession(other)).toBe(false);
			expect(api.isDebuggingSimulator('U')).toBe(true);
			events.emit('end', other);
		}
		runner.mockReturnValueOnce({ capture: async () => { throw new Error('Cancelled'); } });
		expect(await provider.resolve(env, undefined, {})).toBeUndefined();
		expect(api.isDebuggingSimulator('U')).toBe(false);
	} finally {
		for (const subscription of context.subscriptions) subscription.dispose();
		delete debug.onDidStartDebugSession;
		delete debug.onDidTerminateDebugSession;
		runner.mockRestore();
		selection.mockRestore();
		extension.mockRestore();
	}
});

test('a foreign LLDB session receives no debugger requests and does not launch a second app', async () => {
	reset();
	const calls: string[] = [];
	const debug: any = vscode.debug;
	debug.activeDebugSession = { type: 'lldb-dap', customRequest(command: string) { calls.push(command); throw new Error('unexpected'); } };
	try {
		await hierarchy.run({}, { requireTrust: () => true, isSimulatorDebugSession: () => false });
		expect(calls).toEqual([]);
		expect(state.messages[0]).toContain('Debug');
	} finally {
		delete debug.activeDebugSession;
	}
});

test('deactivation during the inspector prompt resumes the interrupted app without waiting for consent', async () => {
	reset();
	const debug: any = vscode.debug;
	const prompted = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	state.answer = () => { prompted.resolve(); return answer.promise; };
	const calls: string[] = [];
	debug.activeDebugSession = {
		type: 'lldb-dap',
		async customRequest(command: string) {
			calls.push(command);
			if (command === 'threads' && !calls.includes('pause')) throw new Error('notStopped');
			if (command === 'threads') return { threads: [{ id: 1, name: 'Thread 1' }] };
			if (command === 'stackTrace') return { stackFrames: [{ id: 77 }] };
			if (command === 'evaluate') return { result: '(int) $0 = 0' };
		},
	};
	const opening = hierarchy.run({}, { requireTrust: () => true, isSimulatorDebugSession: () => true });
	try {
		await prompted.promise;
		await hierarchy.dispose();
		expect(calls.at(-1)).toBe('continue');
		expect(calls.filter(call => call === 'evaluate')).toHaveLength(1);
	} finally {
		answer.resolve();
		await opening;
		state.answer = undefined;
		delete debug.activeDebugSession;
	}
});

test('a simulator restart during the load prompt receives no commands from the previous inspection', async () => {
	reset();
	const debug: any = vscode.debug;
	const calls: string[] = [];
	const session = debug.activeDebugSession = {
		type: 'lldb-dap', configuration: { pid: 123 },
		async customRequest(command: string) {
			calls.push(command);
			if (command === 'threads' && !calls.includes('pause')) throw new Error('notStopped');
			if (command === 'threads') return { threads: [{ id: 1, name: 'Thread 1' }] };
			if (command === 'stackTrace') return { stackFrames: [{ id: 77 }] };
			if (command === 'evaluate') return { result: '(int) $0 = 0' };
		},
	};
	state.answer = () => { session.configuration.pid = 456; return Promise.resolve(undefined); };
	try {
		await hierarchy.run({}, { requireTrust: () => true, isSimulatorDebugSession: () => true });
		expect(calls.filter(command => command === 'evaluate')).toHaveLength(1);
		expect(calls).not.toContain('continue');
	} finally {
		state.answer = undefined;
		delete debug.activeDebugSession;
	}
});

test('deactivation closes hierarchy panels and waits for their private folders to go away', async () => {
	reset();
	const debug: any = vscode.debug;
	let file = '';
	debug.activeDebugSession = {
		type: 'lldb-dap',
		async customRequest(command: string, args: any) {
			if (command === 'threads') return { threads: [{ id: 1, name: 'Thread 1' }] };
			if (command === 'stackTrace') return { stackFrames: [{ id: 77 }] };
			if (command === 'evaluate' && args.expression.includes('dlsym')) return { result: '(int) $0 = 1' };
			const dir = /RSInspectorDump\("([^"]+)"\)/.exec(args.expression)![1];
			file = dir + '/hierarchy.json';
			writeFileSync(file, JSON.stringify({ windows: [] }));
			return { result: '(const char *) $1 = "' + file + '"' };
		},
	};
	try {
		await hierarchy.run({ extensionUri: vscode.Uri.file('/e') }, { requireTrust: () => true, isSimulatorDebugSession: () => true });
		expect(existsSync(file)).toBe(true);
		const web = state.panels[0];
		web.dispose = () => web.disposeHandlers.forEach((fn: any) => fn());
		await hierarchy.dispose();
		expect(existsSync(file)).toBe(false);
	} finally {
		state.panels[0]?.dispose?.();
		delete debug.activeDebugSession;
	}
});
