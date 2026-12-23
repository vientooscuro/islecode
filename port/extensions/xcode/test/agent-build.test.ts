import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const { createHandler } = require('../agent-build');
const originals = { ...exec };

let base: string, root: string, worktree: string, home: string, env: any, ask: (request: any) => Promise<any>;
const calls: any[] = [];
let print: (options: any) => void | Promise<void>;
let code: number;
const bundle: any = { testNodes: [] };

beforeEach(() => {
	reset();
	calls.length = 0;
	code = 0;
	print = () => {};
	bundle.testNodes = [];
	base = realpathSync(mkdtempSync(join(tmpdir(), 'xc-agent-')));
	[root, worktree, home] = ['project', 'tree', 'home'].map(name => join(base, name));
	for (const folder of [root, worktree]) {
		mkdirSync(join(folder, 'ios/Trail.xcodeproj'), { recursive: true });
		writeFileSync(join(folder, 'ios/Trail.xcodeproj/project.pbxproj'), '');
	}
	mkdirSync(home);
	env = {
		root, container: { kind: 'project', path: join(root, 'ios/Trail.xcodeproj') },
		context: { workspaceState: { get() {} } }, output: { appendLine() {} }, running: new Set(),
	};
	state.folders = [root];
	state.config['sweetpad.build.scheme'] = 'Trail';
	state.config['sweetpad.build.configuration'] = 'Debug';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-AB-1', name: 'iPhone Air' };
	exec.capture = async (_file: string, args: string[]) => {
		if (args.includes('-list')) return { code: 0, stdout: JSON.stringify({ project: { schemes: ['Trail'], configurations: ['Debug'] } }), stderr: '' };
		if (args[0] === 'simctl') return { code: 0, stdout: JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-3': [{ udid: 'AB-1', name: 'iPhone Air', state: 'Booted' }] } }), stderr: '' };
		return { code: 0, stdout: JSON.stringify(bundle), stderr: '' };
	};
	exec.run = async (file: string, args: string[], options: any) => {
		calls.push({ file, args, options });
		await print(options);
		return options.signal.aborted ? { code: null, aborted: true } : { code, aborted: false };
	};
	ask = createHandler(env, { home });
});
afterEach(() => {
	Object.assign(exec, originals);
	rmSync(base, { recursive: true, force: true });
});

const prepare = (action = 'build', more = {}) => ask({ type: 'prepare', action, root, worktree, ...more });

test('a build takes the chosen scheme to the worktree, with a derived data folder of its own and without signing', async () => {
	state.config['sweetpad.build.args'] = ['-derivedDataPath', 'mine', '-xcconfig', join(root, 'ios/a b.xcconfig'), '-allowProvisioningUpdates', '-authenticationKeyPath', '/key'];
	const plan = await prepare();
	expect(plan.error).toBeUndefined();
	expect(plan.label).toBe('Trail (Debug) · iPhone Air');
	expect(plan.command).toStartWith(`xcodebuild -project ${join(worktree, 'ios/Trail.xcodeproj')} -scheme Trail `);
	expect(calls).toEqual([]);

	expect(await ask({ type: 'run', id: plan.id })).toMatchObject({ ok: true, errors: [], errorCount: 0 });
	const { file, args, options } = calls[0];
	expect(file).toBe('/usr/bin/xcodebuild');
	expect(options.cwd).toBe(worktree);
	expect(args[args.indexOf('-derivedDataPath') + 1].startsWith(join(home, 'Library/Developer/Xcode/DerivedData/IsleCodeAgents/'))).toBe(true);
	expect(args.filter((arg: string) => arg === '-derivedDataPath')).toHaveLength(1);
	expect(args).toContain('CODE_SIGNING_ALLOWED=NO');
	expect(args).toContain(join(worktree, 'ios/a b.xcconfig'));
	expect(args.join(' ')).not.toMatch(/allowProvisioningUpdates|authentication|\/key/);
	expect(args.join(' ')).not.toContain(root + '/');
	expect(plan.command).toContain(`'${join(worktree, 'ios/a b.xcconfig')}'`);
	expect(args.at(-1)).toBe('build');
	// One yes, one build.
	expect((await ask({ type: 'run', id: plan.id })).error).toContain('no longer prepared');
	expect((await prepare()).grant).toBe(plan.grant);
	expect(env.running.size).toBe(0);
});

test('a build nobody was asked about sees the tools and what the user set for builds, and nothing else', async () => {
	state.config['sweetpad.build.env'] = { TRAIL_FLAVOR: 'dev' };
	process.env.TRAIL_TEST_TOKEN = 'hidden';
	try {
		for (const bare of [false, true]) {
			await ask({ type: 'run', id: (await prepare()).id, bare });
			const seen = calls.at(-1).options.env;
			expect([seen.TRAIL_FLAVOR, seen.TRAIL_TEST_TOKEN, seen.PATH]).toEqual(['dev', bare ? undefined : 'hidden', process.env.PATH]);
		}
	} finally {
		delete process.env.TRAIL_TEST_TOKEN;
	}
});

test('the errors keep their text, their place in the worktree and the notes after them', async () => {
	code = 65;
	const message = "cannot convert value of type 'UInt8' to expected argument type 'AVeryLongGeneratedTypeNameWithManyCharacters'";
	print = ({ onStdout, onStderr }) => {
		onStdout('SwiftCompile normal arm64 (in target \'Trail\' from project \'Trail\')');
		onStdout(`${worktree}/ios/App/A.swift:3:7: error: ${message}`);
		onStdout(`${worktree}/ios/App/A.swift:9:1: note: declared here`);
		onStdout(`${worktree}/ios/App/A.swift:3:7: error: ${message}`);
		onStderr('/elsewhere/B.swift:1:1: warning: unused');
		onStdout('** BUILD FAILED **');
	};
	const { id } = await prepare();
	const result = await ask({ type: 'run', id });
	expect(result.ok).toBe(false);
	expect(result.errors).toEqual([{ file: 'ios/App/A.swift', line: 3, column: 7, message, notes: [`${worktree}/ios/App/A.swift:9:1: note: declared here`] }]);
	expect([result.errorCount, result.warningCount]).toEqual([1, 1]);
	expect(result.tail.endsWith('** BUILD FAILED **')).toBe(true);
});

test('nothing is asked and nothing runs without a choice, a project or trust', async () => {
	const refused = async (text: string, action = 'build') => expect((await prepare(action)).error).toContain(text);
	state.config['sweetpad.build.destination'] = undefined;
	await refused('destination');
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'iosdevice-1', name: 'Phone' };
	const plan = await prepare();
	expect(plan.command).toContain('-destination generic/platform=iOS ');
	expect(plan.command).not.toContain('id=1');
	await refused('simulator or My Mac', 'test');
	rmSync(join(worktree, 'ios/Trail.xcodeproj'), { recursive: true });
	await refused('The worktree has no ios/Trail.xcodeproj');
	env.container = { kind: 'project', path: '/other/Trail.xcodeproj' };
	await refused('no Xcode project');
	state.trusted = false;
	await refused('trusted');
	expect(calls).toEqual([]);
	expect(state.messages).toEqual([]);
});

test('tests answer with what failed, and one name narrows them under the same yes', async () => {
	code = 65;
	const all = await prepare('test');
	const plan = await prepare('test', { filter: 'TrailTests/Map, TrailTests/Route' });
	expect(plan.grant).toBe(all.grant);
	expect(plan.grant).not.toBe((await prepare()).grant);
	bundle.testNodes = [{ nodeType: 'Unit test bundle', name: 'TrailTests', children: [
		{ nodeType: 'Test Case', name: 'zoom()', nodeIdentifier: 'Map/zoom()', result: 'Failed', children: [{ nodeType: 'Failure Message', name: '1 is not 2', sourceLocation: { filePath: join(worktree, 'T/Map.swift').replace(/^\/private/, ''), lineNumber: 8 } }] },
		{ nodeType: 'Test Case', name: 'pan()', nodeIdentifier: 'Map/pan()', result: 'Passed' },
	] }];
	print = ({ onStdout }) => {
		const { args } = calls.at(-1);
		mkdirSync(args[args.indexOf('-resultBundlePath') + 1]);
		onStdout(`${worktree}/MapTests.swift:8: error: -[TrailTests.Map zoom] : 1 is not 2`);
	};
	const result = await ask({ type: 'run', id: plan.id });
	expect(calls[0].args).toContain('-only-testing:TrailTests/Map');
	expect(calls[0].args).toContain('-only-testing:TrailTests/Route');
	expect(calls[0].args.at(-1)).toBe('test');
	expect(result).toMatchObject({ ok: false, errors: [], tests: { passed: 1, failed: 1, skipped: 0, failures: [{ id: 'TrailTests/Map/zoom()', messages: [{ text: '1 is not 2', file: 'T/Map.swift', line: 8 }] }] } });
	expect((await prepare('test', { filter: 'a\nb' })).error).toContain('filter');
	const taken = await prepare('test');
	env.runSimulators = new Set(['AB-1']);
	expect((await ask({ type: 'run', id: taken.id })).error).toContain('in use');
	expect(calls).toHaveLength(1);
});

test('a stopped chat ends its build', async () => {
	const { id } = await prepare();
	print = async () => void await ask({ type: 'cancel', id });
	expect(await ask({ type: 'run', id })).toEqual({ aborted: true });
	expect(env.running.size).toBe(0);
});

test('the folder of a removed task goes with the next build, and nothing else does', async () => {
	const parent = join(home, 'Library/Developer/Xcode/DerivedData/IsleCodeAgents');
	for (const [name, owner] of [['old', join(base, 'gone')], ['kept', root], ['foreign', undefined]] as const) {
		mkdirSync(join(parent, name), { recursive: true });
		if (owner) writeFileSync(join(parent, name, '.worktree'), owner);
	}
	const { id } = await prepare();
	await ask({ type: 'run', id });
	expect(['old', 'kept', 'foreign'].map(name => existsSync(join(parent, name)))).toEqual([false, true, true]);
});

test('the state names the project and the chosen simulator, and says whether it is booted', async () => {
	expect(await ask({ type: 'state' })).toEqual({ container: env.container.path, simulator: { udid: 'AB-1', name: 'iPhone Air', booted: true } });
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'CD-2', name: 'iPad' };
	expect((await ask({ type: 'state' })).simulator).toEqual({ udid: 'CD-2', name: 'iPad', booted: false });
	state.config['sweetpad.build.destination'] = { type: 'macOS', id: 'macOS' };
	expect((await ask({ type: 'state' })).simulator).toBeUndefined();
	env.container = undefined;
	expect(await ask({ type: 'state' })).toEqual({});
	expect(await ask({ type: 'other' })).toEqual({ error: 'Unknown request.' });
});

// A real xcodebuild of a project of its own, for no device: RSCODE_XCODE_BUILD=1.
test.skipIf(process.env.RSCODE_XCODE_BUILD !== '1')('xcodebuild gives the error of the worktree, and passes after the fix', async () => {
	Object.assign(exec, originals);
	const fixture = resolve(import.meta.dir, '../../../fixtures/swift/ios-groups');
	for (const folder of [root, worktree]) {
		rmSync(folder, { recursive: true });
		cpSync(fixture, folder, { recursive: true });
	}
	env.container.path = join(root, 'GroupsApp.xcodeproj');
	state.config['sweetpad.build.scheme'] = 'GroupsApp';
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'iosdevice-1', name: 'Phone' };
	const file = join(worktree, 'App/GroupsApp.swift');
	const source = readFileSync(file, 'utf8');
	const build = async () => ask({ type: 'run', id: (await prepare()).id });
	writeFileSync(file, source + '\nlet broken: Int = missingName\n');
	const failed = await build();
	expect(failed.ok).toBe(false);
	expect(failed.errors).toContainEqual(expect.objectContaining({ file: 'App/GroupsApp.swift', message: "cannot find 'missingName' in scope" }));
	writeFileSync(file, source);
	expect(await build()).toMatchObject({ ok: true, errorCount: 0 });
	expect(existsSync(join(worktree, 'build'))).toBe(false);
}, 900_000);
