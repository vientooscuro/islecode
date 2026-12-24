import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const { Background } = require('../lib/background');
const { started } = Background.prototype;
// As in exec.test.ts: the first child of bun test can go unreported.
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const fixtures = `${import.meta.dir}/fixtures`;
let dir: string;
let log: string;

// Tools that print recorded output, so the controller runs end to end without Xcode.
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'xcode-testing-'));
	log = join(dir, 'calls.log');
	const script = (name: string, body: string) => {
		writeFileSync(join(dir, name), `#!/bin/sh\necho "$@" >> ${log}\n${body}\n`);
		chmodSync(join(dir, name), 0o755);
	};
	script('xcodebuild', `case "$*" in
*-showTestPlans*) if [ -f "${dir}/plans.json" ]; then cat "${dir}/plans.json"; else cat ${fixtures}/xcodebuild-showtestplans.json; fi;;
*-list*) cat ${fixtures}/xcodebuild-list-project.json;;
*-enumerate-tests*) prev=; for a in "$@"; do [ "$prev" = -test-enumeration-output-path ] && out=$a; prev=$a; done; if [ -f "${dir}/unbuilt" ]; then cp ${fixtures}/enumerate-tests-unbuilt.json "$out"; else cp ${fixtures}/enumerate-tests.json "$out"; fi;;
*build-for-testing*) rm -f "${dir}/unbuilt";;
*) prev=; for a in "$@"; do [ "$prev" = -resultBundlePath ] && b=$a; prev=$a; done; mkdir -p "$b"; echo "Test Suite started"; exit 65;;
esac`);
	script('xcrun', `case "$*" in
*xcresulttool*) cat ${fixtures}/xcresult-tests.json;;
*--report*) cat ${fixtures}/xccov-report.json;;
*--file*) cat ${fixtures}/xccov-file-app.json;;
esac`);
	const ui = require('../ui');
	ui.TOOLS.xcodebuild = join(dir, 'xcodebuild');
	ui.TOOLS.xcrun = join(dir, 'xcrun');
	// On a busy machine a tool in the background may not finish within a test.
	Background.prototype.started = () => { };
});
afterAll(() => {
	Background.prototype.started = started;
	rmSync(dir, { recursive: true, force: true });
});

function environment() {
	const store = new Map<string, unknown>();
	return {
		context: { globalStorageUri: { fsPath: join(dir, 'storage') }, workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) } },
		container: { kind: 'project', path: '/w/Probe.xcodeproj' },
		root: tmpdir(),
		running: new Set(),
		output: { appendLine() {}, show() {} },
		tests: undefined as any,
	};
}

beforeEach(() => {
	reset();
	writeFileSync(log, '');
	rmSync(join(dir, 'unbuilt'), { force: true });
	rmSync(join(dir, 'plans.json'), { force: true });
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['sweetpad.build.destination'] = { id: 'iossimulator-U', type: 'iOSSimulator' };
	state.files.set('/w/Tests/G.swift', 'import XCTest\nfinal class GreeterTests: XCTestCase {\n    func testFailing() {}\n}\n');
});

const token = { onCancellationRequested: () => ({ dispose() {} }) };
const calls = () => readFileSync(log, 'utf8');

test('discovery lists the tests and puts them at their declarations; nothing builds', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	expect(controller.label).toBe('Xcode Tests');
	await controller.resolveHandler(undefined);
	const target = controller.items.get('ProbeTests');
	expect(target.children.get('ProbeTests/GreeterTests').children.size).toBe(3);
	const failing = target.children.get('ProbeTests/GreeterTests').children.get('ProbeTests/GreeterTests/testFailing()');
	expect(failing.uri.fsPath).toBe('/w/Tests/G.swift');
	expect(failing.range.startLine).toBe(2);
	expect(calls()).toContain('-enumerate-tests');
	expect(calls()).not.toContain('build-for-testing');
});

test('a vanished source leaves the enumerated tests available without a location', async () => {
	require('../testing').register(environment());
	const controller = state.controllers[0];
	const read = vscode.workspace.fs.readFile;
	vscode.workspace.fs.readFile = async () => { throw new Error('not found'); };
	try {
		await controller.resolveHandler(undefined);
		const suite = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests');
		expect(suite.children.size).toBe(3);
		expect(suite.uri).toBeUndefined();
	} finally {
		vscode.workspace.fs.readFile = read;
	}
});

test('the Run profile reports passes, a failure with its diff and location, and arguments', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	controller.events.length = 0;
	await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
	const kinds = (kind: string) => controller.events.filter((event: any) => event[0] === kind);
	expect(kinds('passed').map((event: any) => event[1])).toContain('ProbeTests/GreeterTests/testGreeting()');
	const failed = kinds('failed');
	expect(failed.map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testFailing()']);
	const message = failed[0][2][0];
	expect(message.expectedOutput).toBe('Bye, a');
	expect(message.actualOutput).toBe('Hello, a');
	expect(message.location.uri.fsPath).toBe('/work/Probe/Tests/GreeterTests.swift');
	expect(message.location.position.line).toBe(14);
	expect(kinds('passed').map((event: any) => event[1])).toContain('ProbeTests/SwiftTestingSuite/greetsParameterized(name:)#"a"');
	expect(controller.events.at(-1)).toEqual(['end']);
	const test = calls().split('\n').find(line => line.includes('-resultBundlePath'))!;
	expect(test).toContain('-destination id=U');
	expect(test).not.toContain('-enableCodeCoverage');
	expect(test.trim().endsWith('test')).toBe(true);
});

test('running one test passes only-testing for it', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	const item = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests').children.get('ProbeTests/GreeterTests/testGreeting()');
	await controller.profiles.Run.handler(new vscode.TestRunRequest([item]), token);
	expect(calls()).toContain('-only-testing:ProbeTests/GreeterTests/testGreeting()');
});

test('the Coverage profile adds files and loads per-file lines on demand', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	controller.events.length = 0;
	await controller.profiles.Coverage.handler(new vscode.TestRunRequest(), token);
	expect(calls()).toContain('-enableCodeCoverage YES');
	const added = controller.events.filter((event: any) => event[0] === 'coverage').map((event: any) => event[1]);
	expect(added.map((file: any) => [file.uri.fsPath, file.statementCoverage.covered, file.statementCoverage.total])).toEqual([['/work/Probe/App/App.swift', 11, 14]]);
	const lines = await controller.profiles.Coverage.loadDetailedCoverage(undefined, added[0], token);
	expect(lines.find((line: any) => line.location.line === 14).executed).toBe(7);
	expect(lines.filter((line: any) => line.executed === 0).length).toBe(3);
});

test('an untrusted workspace discovers nothing', async () => {
	state.trusted = false;
	const env = environment();
	require('../testing').register(env);
	await state.controllers[0].resolveHandler(undefined);
	expect(state.controllers[0].items.size).toBe(0);
	expect(calls()).toBe('');
});

test('the setting turns the controller off', () => {
	state.config['rscode.xcode.tests'] = false;
	const env = environment();
	require('../testing').register(env);
	expect(state.controllers.length).toBe(0);
});

test('the test navigator refreshes a changed selection without building or reusing the old tree', async () => {
	const env = { ...environment(), destinationChanged: new (vscode as any).EventEmitter() };
	const subscriptions = require('../testing').register(env);
	try {
		const controller = state.controllers[0];
		await controller.resolveHandler();
		const old = controller.items.get('ProbeTests');
		expect(state.contextKeys.get('rscode.xcode.testProject')).toBe('Probe');
		state.config['sweetpad.build.scheme'] = 'ProbePlan';
		state.config['sweetpad.build.destination'] = { id: 'iossimulator-V', type: 'iOSSimulator' };
		state.config['rscode.xcode.testPlan'] = 'Changed';
		const refreshed = env.destinationChanged.fire();
		expect(controller.items.size).toBe(0);
		await refreshed;
		await env.destinationChanged.fire();
		const enumerations = calls().split('\n').filter(line => line.includes('-enumerate-tests'));
		expect(enumerations).toHaveLength(2);
		expect(enumerations[1]).toContain('-scheme ProbePlan');
		expect(enumerations[1]).toContain('-destination id=V');
		expect(enumerations[1]).toContain('-testPlan Changed');
		expect(calls()).not.toContain('build-for-testing');
		expect(controller.items.get('ProbeTests')).not.toBe(old);
		await controller.profiles.Run.handler(new vscode.TestRunRequest([old]), token);
		expect(calls()).not.toContain('-resultBundlePath');
	} finally {
		for (const subscription of subscriptions) subscription.dispose();
	}
});

test('the test navigator builds only on manual refresh and passes the selected plan', async () => {
	state.config['rscode.xcode.testPlan'] = 'Fast';
	writeFileSync(join(dir, 'unbuilt'), '');
	require('../testing').register(environment());
	const controller = state.controllers[0];
	await controller.resolveHandler();
	expect(calls()).not.toContain('build-for-testing');
	await controller.refreshHandler(token);
	const build = calls().split('\n').find(line => line.endsWith('build-for-testing'));
	expect(build).toContain('-testPlan Fast');
	expect(controller.items.get('ProbeTests').children.size).toBe(2);
});

test('the test navigator runs only included branches and never widens an empty selection', async () => {
	require('../testing').register(environment());
	const controller = state.controllers[0];
	await controller.resolveHandler();
	const target = controller.items.get('ProbeTests');
	const suite = target.children.get('ProbeTests/GreeterTests');
	const exclude = [suite.children.get('ProbeTests/GreeterTests/testFailing()'), target.children.get('ProbeTests/SwiftTestingSuite')];
	await controller.profiles.Run.handler(new vscode.TestRunRequest([target, suite], exclude), token);
	const started = controller.events.filter((e: any) => e[0] === 'started').map((e: any) => e[1]);
	expect(started).toEqual(['ProbeTests/GreeterTests/testEmptyName()', 'ProbeTests/GreeterTests/testGreeting()']);
	await controller.profiles.Run.handler(new vscode.TestRunRequest(undefined, [target]), token);
	await controller.profiles.Run.handler(new vscode.TestRunRequest([suite], [target]), token);
	const launched = calls().split('\n').filter(line => line.includes('-resultBundlePath'));
	expect(launched).toHaveLength(1);
	expect(launched[0].match(/-only-testing:\S+/g)).toEqual(started.map((id: string) => '-only-testing:' + id));
});

test('the test navigator reruns a parameterized function once and replaces old argument results', async () => {
	require('../testing').register(environment());
	const controller = state.controllers[0];
	await controller.resolveHandler();
	const id = 'ProbeTests/SwiftTestingSuite/greetsParameterized(name:)';
	const item = controller.items.get('ProbeTests').children.get('ProbeTests/SwiftTestingSuite').children.get(id);
	await controller.profiles.Run.handler(new vscode.TestRunRequest([item]), token);
	const argument = item.children.get(id + '#"a"');
	expect(argument).toBeDefined();
	controller.events.length = 0;
	await controller.profiles.Run.handler(new vscode.TestRunRequest([item, argument]), token);
	expect(controller.events.filter((e: any) => e[0] === 'started').map((e: any) => e[1])).toEqual([id]);
	expect(item.children.size).toBe(2);
	expect(item.children.get(id + '#"a"')).not.toBe(argument);
	await controller.profiles.Run.handler(new vscode.TestRunRequest([item.children.get(id + '#"a"')]), token);
	const launched = calls().split('\n').filter(line => line.includes('-resultBundlePath'));
	expect(launched.map(line => line.match(/-only-testing:\S+/g))).toEqual(Array(3).fill(['-only-testing:' + id]));
});

test('the test navigator cancels through TestRun.token and rejects a selection changed before launch', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler();
	const create = controller.createTestRun;
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	let cancel: (() => void) | undefined;
	const runToken = { onCancellationRequested: (fn: () => void) => { cancel = fn; return { dispose() { cancel = undefined; } }; } };
	controller.createTestRun = () => ({ ...create(), token: runToken });
	try {
		ui.resolveSelection = async (...args: any[]) => {
			const selected = await resolve(...args);
			cancel?.();
			return selected;
		};
		await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
		expect(cancel).toBeUndefined();
		expect(calls()).not.toContain('-resultBundlePath');
		ui.resolveSelection = async (...args: any[]) => {
			const selected = await resolve(...args);
			env.container = { kind: 'project', path: '/w/Other.xcodeproj' };
			return selected;
		};
		await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
		expect(calls()).not.toContain('-resultBundlePath');
		expect(controller.events.filter((e: any) => e[0] === 'end')).toHaveLength(2);
		expect(env.running.size).toBe(0);
	} finally {
		ui.resolveSelection = resolve;
	}
});

test('the test navigator drops an obsolete manual build across a round trip of destinations', async () => {
	const env = { ...environment(), destinationChanged: new (vscode as any).EventEmitter() };
	const subscriptions = require('../testing').register(env);
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	ui.resolveSelection = async (...args: any[]) => {
		const selection = await resolve(...args);
		paused.resolve();
		await resume.promise;
		return selection;
	};
	try {
		const controller = state.controllers[0];
		writeFileSync(join(dir, 'unbuilt'), '');
		const refresh = controller.refreshHandler(token);
		await paused.promise;
		const destination = state.config['sweetpad.build.destination'];
		state.config['sweetpad.build.destination'] = { id: 'iossimulator-W', type: 'iOSSimulator' };
		const switched = env.destinationChanged.fire();
		state.config['sweetpad.build.destination'] = destination;
		const restored = env.destinationChanged.fire();
		resume.resolve();
		await Promise.all([refresh, switched, restored]);
		expect(calls().split('\n').filter(line => line.includes('-enumerate-tests'))).toHaveLength(1);
		expect(calls()).not.toContain('build-for-testing');
	} finally {
		ui.resolveSelection = resolve;
		for (const subscription of subscriptions) subscription.dispose();
	}
});

test('the test navigator rejects a late plan choice after a destination round trip', async () => {
	const env = { ...environment(), destinationChanged: new (vscode as any).EventEmitter() };
	const subscriptions = require('../testing').register(env);
	const controller = state.controllers[0];
	const pick = vscode.window.showQuickPick;
	const opened = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<string>();
	let cancelled = false;
	(vscode.window as any).showQuickPick = (_: string[], options: any, token: any) => {
		if (options.title !== 'Choose Test Plan') return;
		token.onCancellationRequested(() => { cancelled = token.isCancellationRequested; });
		opened.resolve();
		return answer.promise;
	};
	try {
		writeFileSync(join(dir, 'unbuilt'), '');
		writeFileSync(join(dir, 'plans.json'), JSON.stringify({ testPlans: [{ name: 'Fast' }, { name: 'Slow' }] }));
		const refresh = controller.refreshHandler(token);
		await opened.promise;
		const destination = state.config['sweetpad.build.destination'];
		state.config['sweetpad.build.destination'] = { id: 'iossimulator-W', type: 'iOSSimulator' };
		const switched = env.destinationChanged.fire();
		state.config['sweetpad.build.destination'] = destination;
		const restored = env.destinationChanged.fire();
		answer.resolve('Slow');
		await Promise.all([refresh, switched, restored]);
		expect(env.context.workspaceState.get('rscode.xcode.testPlan')).toBeUndefined();
		expect(cancelled).toBe(true);
		const enumerations = calls().split('\n').filter(line => line.includes('-enumerate-tests'));
		expect(enumerations).toHaveLength(1);
		expect(enumerations[0]).toContain('-destination id=U');
		expect(enumerations[0]).not.toContain('-testPlan');
		expect(calls()).not.toContain('build-for-testing');
		expect(controller.items.get('ProbeTests').children.size).toBe(0);
	} finally {
		vscode.window.showQuickPick = pick;
		for (const subscription of subscriptions) subscription.dispose();
	}
});

test('the test navigator prevents a cancelled plan picker from launching the default plan', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler();
	const ui = require('../ui');
	const runner = ui.runner;
	state.pick = () => undefined;
	ui.runner = (...args: any[]) => {
		const tools = runner(...args);
		const capture = tools.capture;
		tools.capture = (bin: string, args: string[], options: any) => args.includes('-showTestPlans')
			? { code: 0, stdout: JSON.stringify({ testPlans: [{ name: 'Fast' }, { name: 'All' }] }) }
			: capture(bin, args, options);
		return tools;
	};
	try {
		await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
		expect(calls()).not.toContain('-resultBundlePath');
		expect(controller.events.at(-1)).toEqual(['end']);
	} finally {
		ui.runner = runner;
	}
});

test('the test navigator reports an unfiltered first run before discovery has produced a tree', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await env.tests.runAll();
	const suite = controller.items.get('ProbeTests')?.children.get('ProbeTests/GreeterTests');
	expect(suite?.children.size).toBe(3);
	expect(controller.events.filter((event: any) => event[0] === 'failed').map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testFailing()']);
	expect(calls()).not.toContain('build-for-testing');
});

// The default plan enumerates the supplied targets. Picking B switches to the
// recorded ProbeTests enumeration and the matching result bundle.
async function withPlanPicker(initial: any[], run: (controller: any) => Promise<void>) {
	const ui = require('../ui');
	const runner = ui.runner;
	const subscriptions = require('../testing').register(environment());
	const controller = state.controllers[0];
	state.pick = () => 'B';
	ui.runner = (...args: any[]) => {
		const tools = runner(...args);
		const capture = tools.capture;
		tools.capture = (bin: string, args: string[], options: any) => {
			if (args.includes('-showTestPlans')) return { code: 0, stdout: JSON.stringify({ testPlans: [{ name: 'A' }, { name: 'B' }] }) };
			if (args.includes('-enumerate-tests') && !args.includes('-testPlan')) {
				writeFileSync(args[args.indexOf('-test-enumeration-output-path') + 1], JSON.stringify({ values: [{ children: initial }] }));
				return { code: 0 };
			}
			return capture(bin, args, options);
		};
		return tools;
	};
	try {
		await controller.resolveHandler();
		await run(controller);
	} finally {
		for (const subscription of subscriptions) subscription.dispose();
		ui.runner = runner;
	}
}

const firstPlan = [{ name: 'FirstTests', children: [{ kind: 'test', name: 'old()' }] }];

test('the test navigator reports the chosen plan instead of the automatic enumeration', async () => {
	await withPlanPicker(firstPlan, async controller => {
		await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
		expect(controller.events.filter((event: any) => event[0] === 'failed').map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testFailing()']);
		expect(controller.items.get('FirstTests')).toBeUndefined();
		expect(controller.items.get('ProbeTests').children.size).toBe(2);
		expect(controller.events.some((event: any) => event[1] === 'FirstTests/old()')).toBe(false);
		expect(calls().split('\n').find(line => line.includes('-resultBundlePath'))).toContain('-testPlan B');
	});
});

test('the test navigator intersects a partial selection with the chosen plan without widening it', async () => {
	const suite = { name: 'GreeterTests', children: [{ kind: 'test', name: 'testGreeting()' }, { kind: 'test', name: 'old()' }] };
	await withPlanPicker([{ name: 'ProbeTests', children: [suite] }], async controller => {
		const selected = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests');
		await controller.profiles.Run.handler(new vscode.TestRunRequest([selected]), token);
		const args = calls().split('\n').find(line => line.includes('-resultBundlePath'));
		expect(args?.match(/-only-testing:\S+/g)).toEqual(['-only-testing:ProbeTests/GreeterTests/testGreeting()']);
		expect(controller.events.filter((event: any) => event[0] === 'started').map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testGreeting()']);
	});
});

test('the test navigator does not launch a missing target from a different plan', async () => {
	await withPlanPicker(firstPlan, async controller => {
		const selected = controller.items.get('FirstTests');
		await controller.profiles.Run.handler(new vscode.TestRunRequest([selected]), token);
		expect(calls()).not.toContain('-resultBundlePath');
		expect(controller.events.at(-1)).toEqual(['end']);
	});
});

test('the test navigator stops an open plan picker with the active run', async () => {
	await withPlanPicker(firstPlan, async controller => {
		const pick = vscode.window.showQuickPick;
		let stop: (() => void) | undefined;
		let closed = false;
		const cancellable = { onCancellationRequested: (fn: () => void) => { stop = fn; return { dispose() { stop = undefined; } }; } };
		(vscode.window as any).showQuickPick = async (_: string[], options: any, cancel: any) => {
			if (options.title !== 'Choose Test Plan') return;
			cancel?.onCancellationRequested(() => { closed = cancel.isCancellationRequested; });
			stop?.();
		};
		try {
			await controller.profiles.Run.handler(new vscode.TestRunRequest(), cancellable);
			expect(closed).toBe(true);
			expect(calls()).not.toContain('-resultBundlePath');
			expect(controller.events.at(-1)).toEqual(['end']);
		} finally {
			vscode.window.showQuickPick = pick;
		}
	});
});

test('the test navigator runs an unbuilt target explicitly and attaches discovered failures', async () => {
	writeFileSync(join(dir, 'unbuilt'), '');
	require('../testing').register(environment());
	const controller = state.controllers[0];
	await controller.resolveHandler();
	const target = controller.items.get('ProbeTests');
	expect(target.children.size).toBe(0);
	await controller.profiles.Run.handler(new vscode.TestRunRequest([target]), token);
	const args = calls().split('\n').find(line => line.includes('-resultBundlePath'));
	expect(args?.match(/-only-testing:\S+/g)).toEqual(['-only-testing:ProbeTests']);
	expect(controller.items.get('ProbeTests').children.size).toBe(2);
	expect(controller.events.filter((event: any) => event[0] === 'failed').map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testFailing()']);
});

test('the test navigator accepts a scheme and its launch configuration together', async () => {
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	require('../testing').register(environment());
	const controller = state.controllers[0];
	await controller.resolveHandler();
	ui.resolveSelection = (env: any, options: any) => {
		if (options.ask && options.acceptChoice({ scheme: 'ProbePlan', configuration: 'Release' })) {
			state.config['sweetpad.build.scheme'] = 'ProbePlan';
			state.config['sweetpad.build.configuration'] = 'Release';
		}
		return resolve(env, options);
	};
	try {
		await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
		const args = calls().split('\n').find(line => line.includes('-resultBundlePath'));
		expect(args).toContain('-scheme ProbePlan');
		expect(args).toContain('-configuration Release');
	} finally {
		ui.resolveSelection = resolve;
	}
});

test('the first refresh and run adopt launch configuration edits without changing the selected tests', async () => {
	const schemes = require('../lib/run-scheme');
	const read = schemes.selectedScheme;
	const env = { ...environment(), destinationChanged: new (vscode as any).EventEmitter() };
	const subscriptions = require('../testing').register(env);
	let configuration = 'Debug';
	schemes.selectedScheme = async () => '<Scheme><LaunchAction buildConfiguration="' + configuration + '"/></Scheme>';
	try {
		const controller = state.controllers[0];
		await controller.resolveHandler();
		configuration = 'Release';
		writeFileSync(join(dir, 'unbuilt'), '');
		await controller.refreshHandler(token);
		expect(calls().split('\n').find(line => line.endsWith('build-for-testing'))).toContain('-configuration Release');
		const id = 'ProbeTests/GreeterTests/testGreeting()';
		const greeting = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests').children.get(id);
		configuration = 'Debug';
		await controller.profiles.Run.handler(new vscode.TestRunRequest([greeting]), token);
		const launches = calls().split('\n').filter(line => line.includes('-resultBundlePath'));
		expect(launches).toHaveLength(1);
		expect(launches[0]).toContain('-configuration Debug');
		expect(launches[0].match(/-only-testing:\S+/g)).toEqual(['-only-testing:' + id]);
	} finally {
		schemes.selectedScheme = read;
		for (const subscription of subscriptions) subscription.dispose();
	}
});

test('an obsolete refresh queued behind automatic discovery cannot build after returning to the same destination', async () => {
	const ui = require('../ui');
	const resolve = ui.resolveSelection;
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const requests: boolean[] = [];
	const env = { ...environment(), destinationChanged: new (vscode as any).EventEmitter() };
	const subscriptions = require('../testing').register(env);
	try {
		ui.resolveSelection = async (env: any, options: any) => {
			requests.push(options.ask);
			entered.resolve();
			await release.promise;
			return resolve(env, options);
		};
		writeFileSync(join(dir, 'unbuilt'), '');
		const controller = state.controllers[0];
		const automatic = controller.resolveHandler();
		await entered.promise;
		const manual = controller.refreshHandler(token);
		const before = state.config['sweetpad.build.destination'];
		state.config['sweetpad.build.destination'] = { id: 'iossimulator-W', type: 'iOSSimulator' };
		const away = env.destinationChanged.fire();
		state.config['sweetpad.build.destination'] = before;
		const back = env.destinationChanged.fire();
		release.resolve();
		await Promise.all([automatic, manual, away, back]);
		expect(requests).toEqual([false, false]);
		expect(calls()).not.toContain('build-for-testing');
		expect(controller.items.get('ProbeTests').children.size).toBe(0);
	} finally {
		release.resolve();
		ui.resolveSelection = resolve;
		for (const subscription of subscriptions) subscription.dispose();
	}
});

test('an automatic lookup stays in the background until the Testing view shows', async () => {
	const raise = Background.prototype.raise;
	let raised = 0;
	Background.prototype.raise = async function () {
		if (!this.raised) raised++;
		return raise.call(this);
	};
	try {
		const env = environment();
		require('../testing').register(env);
		const visible = state.registered.get('_isle.xcode.testsVisible');
		const quiet = state.controllers[0].resolveHandler(undefined);
		expect(raised).toBe(0);
		visible(true);
		expect(raised).toBeGreaterThan(0);
		await quiet;
		expect(calls()).toContain('-enumerate-tests');
		raised = 0;
		visible(false);
		await state.controllers[0].resolveHandler(undefined);
		expect(raised).toBe(0);
		visible(true);
		await state.controllers[0].resolveHandler(undefined);
		expect(raised).toBeGreaterThan(0);
	} finally {
		Background.prototype.raise = raise;
	}
});
