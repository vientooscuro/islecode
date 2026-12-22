import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const provider = require('../debug-provider');
const { PreviewSession } = require('../../xcode-previews/lib/session');
const originals = { getExtension: vscode.extensions.getExtension, capture: exec.capture, run: exec.run };
const fixture = (name: string) => join(import.meta.dir, 'fixtures', name);
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const destination = (id: string) => ({ type: 'iOSSimulator', id });
const events = new EventEmitter();
const calls: string[] = [];
const destinations: string[] = [];
const catalystDestination = 'platform=macOS,variant=Mac Catalyst,arch=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64');
let env: any;
let api: any;
let tests: any;
let enumerate: (signal: AbortSignal) => Promise<boolean>;
let buildForTesting: (signal: AbortSignal) => Promise<void>;

beforeEach(() => {
	reset();
	calls.length = destinations.length = 0;
	state.config['sweetpad.build.destination'] = destination('iossimulator-a');
	state.config['rscode.xcode.testPlan'] = 'Plan';
	const event = (name: string) => (fn: () => void) => {
		events.on(name, fn);
		return { dispose: () => events.off(name, fn) };
	};
	Object.assign(vscode.debug, {
		registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
		onDidStartDebugSession: event('start'), onDidTerminateDebugSession: event('end'),
	});
	vscode.extensions.getExtension = () => ({});
	env = {
		context: { subscriptions: [], workspaceState: { get() {} } },
		container: { kind: 'project', path: '/w/Probe.xcodeproj' }, root: '/w', running: new Set(),
		output: { appendLine() {}, show() {} },
	};
	api = require('../api').create(env);
	env.context.subscriptions.push(...require('../testing').register(env));
	tests = state.controllers[0];
	enumerate = async () => true;
	buildForTesting = async () => {};
	exec.capture = async (_: string, args: string[], { signal }: any) => {
		if (args.includes('-showTestPlans')) return ok('{"testPlans":[{"name":"Changed"},{"name":"Other"}]}');
		if (args.includes('-list')) return ok('{"project":{"schemes":["Probe"],"configurations":["Debug"]}}');
		if (args.includes('-showBuildSettings')) return ok(readFileSync(fixture('xcodebuild-showbuildsettings.json'), 'utf8'));
		if (args.includes('-enumerate-tests')) {
			calls.push('enumerate');
			destinations.push(args[args.indexOf('-destination') + 1]);
			if (!(await enumerate(signal))) return { ...ok(), code: 1, stderr: 'Missing tests' };
			copyFileSync(fixture('enumerate-tests.json'), args[args.indexOf('-test-enumeration-output-path') + 1]);
			return ok();
		}
		if (args[1] === 'install') calls.push('install ' + args[2].toUpperCase());
		if (args[1] === 'launch') return ok('dev.example.Probe: ' + (args.includes('B') ? '22' : '11'));
		if (['-f', 'simctl', '-a'].includes(args[0])) return ok();
		throw new Error('Unexpected command ' + args.join(' '));
	};
	exec.run = async (_: string, args: string[], { signal }: any) => {
		if (args.at(-1) === 'build-for-testing') {
			calls.push('build-for-testing');
			await buildForTesting(signal);
		}
		return ok();
	};
});

afterEach(() => {
	for (const disposable of env.context.subscriptions) disposable.dispose();
	Object.assign(exec, { capture: originals.capture, run: originals.run });
	vscode.extensions.getExtension = originals.getExtension;
	for (const name of ['registerDebugAdapterTrackerFactory', 'onDidStartDebugSession', 'onDidTerminateDebugSession']) delete (vscode.debug as any)[name];
});

function debug(id = 'A', token?: any) {
	return provider.resolve(env, undefined, { destination: destination(id) }, token);
}

function chooseCatalyst() {
	state.config['sweetpad.build.scheme'] = 'Probe';
	env.context.workspaceState.get = (key: string) => key === 'rscode.xcode.macDestination' ? {
		scheme: 'Probe', previous: 'iossimulator-a', previousType: 'iOSSimulator',
		destination: { type: 'macCatalyst', id: 'macCatalyst' },
	} : undefined;
}

test('a new choice of Catalyst runs discovery immediately without consulting the old simulator', async () => {
	delete state.config['sweetpad.build.destination'];
	const store = new Map();
	env.context.workspaceState = { get: (key: string) => store.get(key), update: (key: string, value: any) => store.set(key, value) };
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	ui.resolveSelection = (env: any, opts: any) => resolve(env, { ...opts, pickDestination: async () => ({ type: 'macCatalyst' }) });
	try {
		await tests.refreshHandler();
		expect(destinations).toEqual([catalystDestination]);
		expect(store.get('rscode.xcode.macDestination').scheme).toBe('Probe');
	} finally {
		ui.resolveSelection = resolve;
	}
});

test('a simulator selected while saving the scheme takes precedence over a pending Catalyst choice', async () => {
	delete state.config['sweetpad.build.destination'];
	const store = new Map();
	env.context.workspaceState = {
		get: (key: string) => store.get(key),
		async update(key: string, value: any) {
			store.set(key, value);
			if (key === 'rscode.xcode.scheme') state.config['sweetpad.build.destination'] = destination('iossimulator-b');
		},
	};
	const ui = require('../ui');
	const resolved = await ui.resolveSelection(env, { ask: true, pickDestination: async () => ({ type: 'macCatalyst' }) });
	expect(resolved).toBeUndefined();
	expect(store.has('rscode.xcode.macDestination')).toBe(false);
	expect(ui.currentSelection(env).destination).toEqual(destination('b'));
});

test('a deferred simulator refresh cannot start a Catalyst build when the debug session ends', async () => {
	env.simulators = new Set([{ udid: 'A' }]);
	await tests.refreshHandler();
	env.simulators.clear();
	chooseCatalyst();
	const resumed = Promise.withResolvers<void>();
	enumerate = async () => { resumed.resolve(); return false; };
	env.tests.simulatorIdle('A');
	await resumed.promise;
	await tests.resolveHandler();
	expect(calls).toEqual(['enumerate']);
	expect(destinations).toEqual([catalystDestination]);
});

test('a locked test build is not retried after switching to another destination', async () => {
	enumerate = async () => false;
	let attempts = 0;
	exec.run = async (_: string, _args: string[], { onStderr }: any) => {
		if (++attempts > 1) return ok();
		chooseCatalyst();
		onStderr('build database at sample.db: database is locked');
		return { ...ok(), code: 1 };
	};
	await tests.refreshHandler();
	expect(attempts).toBe(1);
});

test('a destination change while the picker is open cannot redirect the pending test build', async () => {
	delete state.config['sweetpad.build.destination'];
	const store = new Map();
	env.context.workspaceState = { get: (key: string) => store.get(key), update: (key: string, value: any) => store.set(key, value) };
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	ui.resolveSelection = (env: any, opts: any) => resolve(env, { ...opts, pickDestination: async () => {
		state.config['sweetpad.build.destination'] = destination('iossimulator-b');
		return destination('A');
	} });
	enumerate = async () => false;
	try {
		await tests.refreshHandler();
		expect(calls).toEqual([]);
		expect(store.has('rscode.xcode.destination')).toBe(false);
	} finally {
		ui.resolveSelection = resolve;
	}
});

test('a refresh uses the chosen replacement for an unavailable remembered test plan immediately', async () => {
	delete state.config['rscode.xcode.testPlan'];
	const store = new Map([['rscode.xcode.testPlan', 'Unavailable']]);
	env.context.workspaceState = { get: (key: string) => store.get(key), update: (key: string, value: string) => store.set(key, value) };
	await tests.refreshHandler();
	expect(store.get('rscode.xcode.testPlan')).toBe('Changed');
	expect(calls).toEqual(['enumerate']);
	expect(tests.items.size).toBeGreaterThan(0);
});

test('a busy simulator does not block Catalyst test discovery or transfer its pending build', async () => {
	env.simulators = new Set([{ udid: 'A' }]);
	await tests.refreshHandler();
	expect(calls).toEqual([]);
	chooseCatalyst();
	enumerate = async () => false;
	await tests.resolveHandler();
	expect(calls).toEqual(['enumerate']);
	expect(destinations).toEqual([catalystDestination]);
});

test('a refresh after switching to Catalyst discards the old enumeration before build-for-testing', async () => {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<boolean>();
	enumerate = async () => { started.resolve(); return done.promise; };
	const first = tests.refreshHandler();
	await started.promise;
	chooseCatalyst();
	const next = tests.refreshHandler();
	enumerate = async () => true;
	done.resolve(false);
	await Promise.all([first, next]);
	expect(calls).toEqual(['enumerate', 'enumerate']);
	expect(destinations.at(-1)).toBe(catalystDestination);
	expect(tests.items.size).toBeGreaterThan(0);
});

test('a switch while locating Swift sources cannot publish tests for the old destination', async () => {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<void>();
	const previous = vscode.workspace.findFiles;
	vscode.workspace.findFiles = async () => { started.resolve(); await done.promise; return []; };
	try {
		const first = tests.resolveHandler();
		await started.promise;
		state.config['sweetpad.build.destination'] = destination('iossimulator-b');
		done.resolve();
		await first;
		expect(tests.items.size).toBe(0);
	} finally {
		vscode.workspace.findFiles = previous;
	}
});

test('F5 drains discovery before installation on the same simulator without delaying another destination', async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const done = Promise.withResolvers<boolean>();
	enumerate = signal => { started.resolve(signal); return done.promise; };
	const discovery = tests.resolveHandler();
	const signal = await started.promise;
	const first = debug();
	const second = await debug('B');
	const before = calls.slice();
	done.resolve(true);
	const [attach] = await Promise.all([first, discovery]);
	expect(state.messages).toEqual([]);
	expect(second.pid).toBe(22);
	expect(signal.aborted).toBe(false);
	expect(before).toEqual(['enumerate', 'install B']);
	expect(attach.pid).toBe(11);
	expect(calls).toEqual(['enumerate', 'install B', 'install A']);
	expect(tests.items.size).toBeGreaterThan(0);
});

test('pending F5, an active session and immediate restart defer repeated resolves until the simulator is free', async () => {
	const first = debug();
	await tests.resolveHandler();
	const session = { id: 'first', type: 'lldb-dap', configuration: await first };
	events.emit('start', session);
	await Promise.all([tests.resolveHandler(), tests.resolveHandler(), tests.refreshHandler()]);
	events.emit('end', session);
	session.configuration = await debug();
	events.emit('start', session);
	const resumed = Promise.withResolvers<void>();
	enumerate = async () => { resumed.resolve(); return true; };
	expect(calls).toEqual(['install A', 'install A']);
	events.emit('end', session);
	await resumed.promise;
	await tests.resolveHandler();
	expect(calls).toEqual(['install A', 'install A', 'enumerate']);
	expect(tests.items.size).toBeGreaterThan(0);
});

test('Run cannot interrupt a requested build-for-testing and its reservation ends when the app exits', async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const built = Promise.withResolvers<void>();
	const running = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	enumerate = async () => false;
	buildForTesting = signal => { started.resolve(signal); return built.promise; };
	const stream = exec.run;
	exec.run = async (file: string, args: string[], options: any) => {
		if (args[1] !== 'launch') return stream(file, args, options);
		running.resolve();
		await finished.promise;
		return ok();
	};
	const refreshing = tests.refreshHandler();
	const signal = await started.promise;
	const run = require('../run').runConfiguration(env, undefined, {});
	await Bun.sleep(0);
	const before = calls.slice();
	built.resolve();
	await running.promise;
	await refreshing;
	await tests.resolveHandler();
	finished.resolve();
	await run;
	expect(signal.aborted).toBe(false);
	expect(before).toEqual(['enumerate', 'build-for-testing']);
	expect(calls).toEqual(['enumerate', 'build-for-testing', 'install A']);
	enumerate = async () => true;
	await tests.refreshHandler();
	expect(calls.at(-1)).toBe('enumerate');
});

test('a cancelled F5 cannot launch after discovery finishes and a disposed controller publishes nothing', async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const done = Promise.withResolvers<boolean>();
	enumerate = signal => { started.resolve(signal); return done.promise; };
	const discovery = tests.resolveHandler();
	const signal = await started.promise;
	let cancel = () => {};
	const launch = debug('A', { onCancellationRequested(fn: () => void) { cancel = fn; return { dispose() {} }; } });
	await Bun.sleep(0);
	cancel();
	env.tests.dispose();
	done.resolve(true);
	await discovery;
	expect(await launch).toBeUndefined();
	expect(signal.aborted).toBe(true);
	expect(tests.items.size).toBe(0);
	expect(calls).toEqual(['enumerate']);
	expect(api.isDebuggingSimulator('A')).toBe(false);
	expect(state.messages).toEqual([]);
});

test('an attach ending before its start event releases only its pending simulator', async () => {
	const configuration = await debug();
	const session = { id: 'failed', type: 'lldb-dap', configuration };
	events.emit('end', { ...session, configuration: { ...configuration, pid: 100 } });
	await tests.resolveHandler();
	expect(calls).toEqual(['install A']);
	events.emit('end', session);
	await tests.refreshHandler();
	expect(calls).toEqual(['install A', 'enumerate']);
	expect(api.isDebuggingSimulator('a')).toBe(false);
});

test('a preview waits for discovery and protects its own simulator without blocking F5', async () => {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<boolean>();
	enumerate = async () => { started.resolve(); return done.promise; };
	const discovery = tests.resolveHandler();
	await started.promise;
	const preview = new PreviewSession({ api });
	preview.udid = 'a';
	preview.compile = async () => {};
	preview.launch = async () => { calls.push('preview'); };
	const opening = preview.buildAndLaunch();
	await Bun.sleep(0);
	const before = calls.slice();
	done.resolve(true);
	await Promise.all([opening, discovery]);
	await tests.resolveHandler();
	const attach = await debug();
	await preview.stop();
	expect(before).toEqual(['enumerate']);
	expect(attach.pid).toBe(11);
	expect(calls).toEqual(['enumerate', 'preview', 'install A']);
});
