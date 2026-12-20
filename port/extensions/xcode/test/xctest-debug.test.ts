import { expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { reset, vscode } from './vscode-mock';
import { readFileSync } from 'node:fs';
const x = require('../lib/xctest-debug');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

test('an app-hosted test bundle names the host process to wait for', () => {
	expect(x.chooseHost(fixture('xctestrun-apphosted.json'), '/dd/Build/Products')).toEqual({ process: 'JourneyApp', program: '/dd/Build/Products/Debug-iphonesimulator/JourneyApp.app/JourneyApp' });
});

test('a selected UI test uses its runner even when all targets name the app first in their crash reports', () => {
	const mixed = JSON.parse(fixture('xctestrun-with-ui.json'));
	mixed.JourneyAppUITests.ProcessNamesForCrashReportCollection.unshift('JourneyApp');
	const text = JSON.stringify(mixed);
	expect(x.chooseHost(text, '/p', ['-only-testing:JourneyAppUITests/Suite/testLaunch()'])).toMatchObject({
		program: '/p/Debug-iphonesimulator/JourneyAppUITests-Runner.app/JourneyAppUITests-Runner',
	});
	expect(x.chooseHost(text, '/p', ['-only-testing:JourneyAppTests']).process).toBe('JourneyApp');
	expect(x.chooseHost(text, '/p').error).toMatch(/one test target/);
	expect(x.chooseHost(text, '/p', ['-only-testing:Missing']).error).toMatch(/test target/);
	expect(x.chooseHost(text, '/p', [], 'OtherScheme').error).toMatch(/another scheme/);
	expect(x.chooseHost('nope', '/p').error).toMatch(/xctestrun/);
});

const agent = '__PLATFORMS__/iPhoneSimulator.platform/Developer/Library/Xcode/Agents/xctest';
const file = '<plist><dict><key>Logic</key><dict><key>TestHostPath</key><string>' + agent + '</string><key>TestBundlePath</key><string>__TESTROOT__/Debug-iphonesimulator/Logic.xctest</string></dict></dict></plist>';

test('Mac and Catalyst tests choose the built desktop host and keep simulator products separate', () => {
	const names = ['Tests_macosx27.3-arm64.xctestrun', 'Tests_iphonesimulator27.3-arm64.xctestrun'];
	const files = names.map((name, mtime) => ({ name, mtime }));
	for (const type of ['macOS', 'macCatalyst']) {
		const destination = { type };
		const folder = type === 'macCatalyst' ? 'Debug-maccatalyst' : 'Debug';
		expect(x.pickXctestrun(files, 'Tests', undefined, destination)).toBe(names[0]);
		const desktop = file.replace('iPhoneSimulator.platform', 'MacOSX.platform').replace('Debug-iphonesimulator', folder);
		expect(x.chooseHost(desktop, '/built', [], 'Tests', destination)).toEqual({ agent: true });
		expect(x.privateRun(desktop, '/built', '/local/unique-agent', destination)).toContain('/local/unique-agent');
		const hosted = JSON.stringify({ Tests: { TestHostPath: '__TESTROOT__/' + folder + '/Trip.app', IsAppHostedTestBundle: true } });
		expect(x.chooseHost(hosted, '/built', [], 'Tests', destination).program).toBe('/built/' + folder + '/Trip.app/Contents/MacOS/Trip');
		const other = type === 'macOS' ? 'macCatalyst' : 'macOS';
		expect(x.chooseHost(hosted, '/built', [], 'Tests', { type: other }).error).toMatch(/destination/);
		expect(x.chooseHost(file, '/built', [], 'Tests', destination).error).toBeDefined();
	}
});

test('Xcode 27 XML identifies the simulator agent and relocates the private test run only', () => {
	expect(x.chooseHost(file, '/p', ['-only-testing:Logic'])).toEqual({ agent: true });
	const moved = x.privateRun(file, '/built & ready', '/private/rsx-123');
	const xml = require('../lib/xmlplist');
	expect(xml.toJs(xml.parse(moved).root).Logic).toEqual({ TestHostPath: '/private/rsx-123', TestBundlePath: '/built & ready/Debug-iphonesimulator/Logic.xctest' });
	expect(x.chooseHost(file.replace(agent, '/usr/bin/xctest'), '/p').error).toBeTruthy();
});

test('debugging through an xctestrun keeps the selected case, destination and result bundle', () => {
	const args = ['-project', '/app', '-scheme', 'A', '-testPlan', 'P', '-configuration', 'Debug', '-destination', 'id=U', '-resultBundlePath', '/r', '-only-testing:Logic/S/test()', 'test'];
	expect(x.withoutBuilding(args, '/private/run.xctestrun')).toEqual(['-xctestrun', '/private/run.xctestrun', '-destination', 'id=U', '-resultBundlePath', '/r', '-only-testing:Logic/S/test()', '-parallel-testing-enabled', 'NO', 'test-without-building']);
});

test('test plans (format 2) are read too', () => {
	const plan = JSON.stringify({ __xctestrun_metadata__: { FormatVersion: 2 }, TestConfigurations: [{ TestTargets: [{ IsAppHostedTestBundle: true, TestHostPath: '__TESTROOT__/Debug-iphonesimulator/A.app', ProcessNamesForCrashReportCollection: ['A'] }] }] });
	expect(x.chooseHost(plan, '/p')).toEqual({ process: 'A', program: '/p/Debug-iphonesimulator/A.app/A' });
});

test('the newest xctestrun of the scheme is the one to use', () => {
	const files = [{ name: 'Other_iphonesimulator27.3-arm64.xctestrun', mtime: 9 }, { name: 'App_iphonesimulator27.3-arm64.xctestrun', mtime: 1 }, { name: 'App_Plan_iphonesimulator27.3-arm64.xctestrun', mtime: 5 }, { name: 'App.txt', mtime: 99 }];
	expect(x.pickXctestrun(files, 'App')).toBe('App_Plan_iphonesimulator27.3-arm64.xctestrun');
	expect(x.pickXctestrun([], 'App')).toBeUndefined();
	expect(x.pickXctestrun(files, 'App', 'Plan')).toBe('App_Plan_iphonesimulator27.3-arm64.xctestrun');
	expect(x.pickXctestrun(files, 'App', 'OtherPlan')).toBeUndefined();
});

test('the test run starts from a built-for-testing run, and attaches by waiting for the host', () => {
	expect(x.withoutBuilding(['-scheme', 'S', 'test'])).toEqual(['-scheme', 'S', '-parallel-testing-enabled', 'NO', 'test-without-building']);
	expect(x.attachConfig({ name: 'T', program: '/h/A.app/A', adapterPath: '/x/lldb-dap', cwd: '/w', sourceMap: [['/a', '/b']] })).toEqual({ type: 'lldb-dap', request: 'attach', name: 'T', program: '/h/A.app/A', waitFor: true, preRunCommands: ['target list'], debugAdapterExecutable: '/x/lldb-dap', cwd: '/w', sourceMap: [['/a', '/b']] });
	expect('sourceMap' in x.attachConfig({ name: 'T', program: '/p', cwd: '/w', sourceMap: [] })).toBe(false);
});

test('Mac test selection checks the SDK, product folder and exact scheme before choosing a run', async () => {
	const run = (scheme: string, folder: string) => JSON.stringify({
		__xctestrun_metadata__: { ContainerInfo: { SchemeName: scheme } },
		Logic: { TestHostPath: '__TESTROOT__/' + folder + '/Kit.app', IsAppHostedTestBundle: true },
	});
	const data = new Map([
		['Kit_macosx27.3-arm64.xctestrun', run('Kit', 'Debug-maccatalyst')],
		['Kit_Plan_macosx27.3-arm64.xctestrun', run('Kit', 'Debug')],
		['Kit_Other_macosx27.3-arm64.xctestrun', run('Kit_Other', 'Debug-maccatalyst')],
		['Kit_macosx26.2-arm64.xctestrun', run('Kit', 'Debug-maccatalyst')],
		['Kit_Extra_macosx27.3-arm64.xctestrun', run('Kit', 'Release-maccatalyst')],
	]);
	data.set('Kit_PlanA_macosx27.3-arm64.xctestrun', run('Kit', 'Debug-maccatalyst').replace('Kit.app', 'Other.app'));
	data.set('Kit_Prefix_macosx27.3-arm64.xctestrun', run('', 'Debug-maccatalyst').replace('Kit.app', 'Prefix.app'));
	const select = (type: string, testPlan?: string) => x.selectRun({
		files: [...data.keys()].map((name, mtime) => ({ name, mtime })),
		read: async (name: string) => data.get(name), products: '/p', scheme: 'Kit', destination: { type },
		settings: { SDK_NAME: 'macosx27.3', CONFIGURATION: 'Debug' }, testPlan,
	});
	expect((await select('macCatalyst')).host.program).toBe('/p/Debug-maccatalyst/Kit.app/Contents/MacOS/Kit');
	expect((await select('macOS', 'Plan')).file).toBe('/p/Kit_Plan_macosx27.3-arm64.xctestrun');
	await expect(select('macCatalyst', 'Plan')).rejects.toThrow(/destination/);
	data.delete('Kit_macosx27.3-arm64.xctestrun');
	expect((await select('macCatalyst')).host.process).toBe('Other');
	data.set('Kit_PlanB_macosx27.3-arm64.xctestrun', run('Kit', 'Debug-maccatalyst'));
	await expect(select('macCatalyst')).rejects.toThrow(/test plan/);
	data.delete('Kit_PlanB_macosx27.3-arm64.xctestrun');
	data.delete('Kit_PlanA_macosx27.3-arm64.xctestrun');
	await expect(select('macCatalyst')).rejects.toThrow();
});

test('Mac test hosts reserve their executable name until the owning run ends', () => {
	const env = {};
	const release = x.reserveMacHost(env, '/p/App');
	expect(() => x.reserveMacHost(env, '/q/App')).toThrow(/already/);
	expect(() => x.checkMacHost(env, '/q/app')).toThrow(/already/);
	x.checkMacHost(env, '/q/Other');
	release();
	const second = x.reserveMacHost(env, '/p/App');
	release();
	expect(() => x.checkMacHost(env, '/p/App')).toThrow(/already/);
	second();
	x.checkMacHost(env, '/p/App');
});

test('a private xctest run owns one simulator and cleans up on stop or refused attach', async () => {
	reset();
	mock.module('vscode', () => vscode);
	const original = { debug: vscode.debug, extensions: vscode.extensions };
	const root = mkdtempSync(join(import.meta.dir, '.test-debug-'));
	const platform = join(root, 'iPhoneSimulator.platform');
	const agents = join(platform, 'Developer/Library/Xcode/Agents');
	const source = join(root, 'Tests_iphonesimulator27.3-arm64.xctestrun');
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, 'xctest'), 'local agent');
	writeFileSync(source, file);
	const env = { root, container: { kind: 'project', path: join(root, 'Tests.xcodeproj') }, runSimulators: new Set<string>() };
	let factory: any;
	let program = '';
	let refuse = false;
	const runner = {
		stream: async () => ({ code: 0 }),
		capture: async (tool: string, args: string[]) => {
			if (tool === 'xcodebuild') return { code: 0, stdout: JSON.stringify([{ buildSettings: { BUILD_DIR: root } }]) };
			return { code: 0, stdout: args.includes('--sdk') ? platform : '/bin/lldb-dap' };
		},
	};
	vscode.extensions = { getExtension: () => ({}) };
	(vscode as any).debug = {
		registerDebugAdapterTrackerFactory: (_: string, value: any) => { factory = value; return { dispose() {} }; },
		startDebugging: async (_: any, config: any) => {
			program = config.program;
			if (refuse) return false;
			const tracker = factory.createDebugAdapterTracker({ name: config.name, type: config.type, configuration: config });
			tracker.onWillReceiveMessage({ type: 'request', command: 'attach' });
			tracker.onDidSendMessage({ event: 'output', body: { output: 'Running preRunCommands:\n' } });
			tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
			return true;
		},
		stopDebugging: async () => {},
	};
	const prepare = () => require('../test-debug').prepare({
		env, runner, args: ['-destination', 'id=sim', '-only-testing:Logic/S/test()', 'test'],
		selection: { scheme: 'Tests', configuration: 'Debug', destination: { type: 'iOSSimulator', id: 'sim' } },
		signal: new AbortController().signal, output: () => {},
	});
	let session;
	try {
		session = await prepare();
		session.check();
		expect(env.runSimulators.has('SIM')).toBe(true);
		await expect(prepare()).rejects.toThrow(/using this simulator/);
		expect(readFileSync(program, 'utf8')).toBe('local agent');
		expect(readFileSync(session.args[1], 'utf8')).toContain(program);
		expect(readFileSync(source, 'utf8')).toBe(file);
		await session.stop();
		expect(existsSync(program)).toBe(false);
		expect(existsSync(session.args[1])).toBe(false);
		env.runSimulators.add('SIM');
		await session.stop();
		expect(env.runSimulators.delete('SIM')).toBe(true);
		refuse = true;
		await expect(prepare()).rejects.toThrow(/could not start/);
		expect(existsSync(program)).toBe(false);
		expect(env.runSimulators.size).toBe(0);
	} finally {
		await session?.stop();
		Object.assign(vscode, original);
		rmSync(root, { recursive: true, force: true });
	}
});
