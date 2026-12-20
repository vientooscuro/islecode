import { expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { vscode, reset, state } from '../../xcode/test/vscode-mock';
mock.module('vscode', () => vscode);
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
		events.emit('start', foreign);
		expect(api.isSimulatorDebugSession(foreign)).toBe(false);
		events.emit('start', session);
		expect(api.isSimulatorDebugSession(session)).toBe(true);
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
