import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const simctl = require('../lib/simctl');
const provider = require('../debug-provider');
const appOutput = require('../lib/app-output');
const { createFiles, OutputTail, simulatorTemp } = appOutput;
const originals = { executeCommand: vscode.commands.executeCommand, getExtension: vscode.extensions.getExtension, capture: exec.capture, run: exec.run };
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const until = async (check: () => boolean, ms = 5000) => {
	for (const start = Date.now(); !check() && Date.now() - start < ms;) await Bun.sleep(10);
};

test('a debug launch redirects stdout and stderr to the given files, before the device', () => {
	expect(simctl.launchArgs('U', 'b.id', ['--x'], { stdout: '/t/o.log', stderr: '/t/e.log' })).toEqual([
		'simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', '--stdout=/t/o.log', '--stderr=/t/e.log', 'U', 'b.id', '--x',
	]);
	expect(simctl.launchArgs('U', 'b.id')).toEqual(['simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', 'U', 'b.id']);
});

test("the output files go to the simulator's own tmp, which only a known simulator of the default set has", async () => {
	const devices = mkdtempSync(join(tmpdir(), 'devices-'));
	const saved = appOutput.paths.devices;
	appOutput.paths.devices = devices;
	try {
		mkdirSync(join(devices, 'ABCD-12', 'data'), { recursive: true });
		expect(await simulatorTemp('abcd-12')).toBe(join(devices, 'ABCD-12', 'data', 'tmp'));
		expect(existsSync(join(devices, 'ABCD-12', 'data', 'tmp'))).toBe(true);
		for (const udid of ['FFFF', '../ABCD-12', '', undefined]) expect(await simulatorTemp(udid)).toBeUndefined();
	} finally {
		appOutput.paths.devices = saved;
		rmSync(devices, { recursive: true, force: true });
	}
});

test('the output files live in a private folder that stop removes', async () => {
	const root = mkdtempSync(join(tmpdir(), 'tail-'));
	const files = await createFiles(root);
	expect(statSync(files.dir).mode & 0o777).toBe(0o700);
	expect(statSync(files.stdout).mode & 0o777).toBe(0o600);
	expect(readFileSync(files.stderr, 'utf8')).toBe('');
	await new OutputTail(files, () => {}).stop();
	expect(existsSync(files.dir)).toBe(false);
	rmSync(root, { recursive: true, force: true });
});

test('the tail hands over whole lines, joins partial ones, and starts again after a truncation or a replaced file', async () => {
	const files = await createFiles(mkdtempSync(join(tmpdir(), 'tail-')));
	const seen: [string, string[]][] = [];
	const tail = new OutputTail(files, (stream: string, lines: string[]) => seen.push([stream, lines]), { intervalMs: 5 });
	const lines = (stream: string) => seen.filter(([name]) => name === stream).flatMap(([, list]) => list);
	tail.start();
	appendFileSync(files.stdout, 'one\r\ntw');
	appendFileSync(files.stderr, 'err\n');
	await until(() => lines('stdout').length === 1 && lines('stderr').length === 1);
	appendFileSync(files.stdout, 'o\nthree\n');
	await until(() => lines('stdout').length === 3);
	expect(lines('stdout')).toEqual(['one', 'two', 'three']);
	expect(lines('stderr')).toEqual(['err']);
	// Shorter than what was read: tail -F, too, can only tell a truncation by the size.
	writeFileSync(files.stdout, 'cut\n');
	await until(() => lines('stdout').length === 4);
	writeFileSync(files.stdout + '.new', 'a much longer replacement file\n');
	renameSync(files.stdout + '.new', files.stdout);
	await until(() => lines('stdout').length === 5);
	appendFileSync(files.stdout, 'no line break');
	await Bun.sleep(30);
	expect(lines('stdout').at(-1)).toBe('a much longer replacement file');
	await tail.stop();
	expect(lines('stdout').slice(3)).toEqual(['cut', 'a much longer replacement file', 'no line break']);
	expect(existsSync(files.dir)).toBe(false);
	rmSync(join(files.dir, '..'), { recursive: true, force: true });
});

test('one tail is one timer for both streams; nothing runs after stop', async () => {
	const files = await createFiles(mkdtempSync(join(tmpdir(), 'tail-')));
	const realSetTimeout = globalThis.setTimeout;
	let timers = 0;
	(globalThis as any).setTimeout = (fn: any, ms: number) => (ms === 7 && timers++, realSetTimeout(fn, ms));
	try {
		const tail = new OutputTail(files, () => {}, { intervalMs: 7 }).start();
		await Bun.sleep(60);
		const polls = timers;
		await tail.stop();
		await Bun.sleep(30);
		expect(polls).toBeGreaterThan(2);
		// One pending timer at a time: each poll schedules the next one.
		expect(timers).toBeLessThanOrEqual(polls + 1);
		expect(tail.timer).toBeDefined();
	} finally {
		globalThis.setTimeout = realSetTimeout;
		rmSync(join(files.dir, '..'), { recursive: true, force: true });
	}
});

const events = new EventEmitter();
let env: any;
let launches: { args: string[]; options: any }[];
let appended: string[];
let routed: [string, string][];
let activeSession: any;
let devices: string;
const savedDevices = appOutput.paths.devices;

beforeEach(() => {
	reset();
	launches = [];
	appended = [];
	routed = [];
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === '_debug.appendSimulatorOutput') routed.push([args[0], args[1]]);
		else await originals.executeCommand(id, ...args);
	};
	activeSession = undefined;
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-a' };
	const event = (name: string) => (fn: (...args: any[]) => void) => {
		events.on(name, fn);
		return { dispose: () => events.off(name, fn) };
	};
	Object.assign(vscode.debug, {
		registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
		onDidStartDebugSession: event('start'), onDidTerminateDebugSession: event('end'),
		activeDebugConsole: { append: (text: string) => void appended.push(text), appendLine() {} },
	});
	Object.defineProperty(vscode.debug, 'activeDebugSession', { get: () => activeSession, configurable: true });
	vscode.extensions.getExtension = () => ({});
	devices = mkdtempSync(join(tmpdir(), 'devices-'));
	mkdirSync(join(devices, 'A', 'data'), { recursive: true });
	appOutput.paths.devices = devices;
	env = {
		context: { subscriptions: [], workspaceState: { get() {} } },
		container: { kind: 'project', path: '/w/Probe.xcodeproj' }, root: '/w', running: new Set(),
		output: { appendLine() {}, show() {} },
	};
	exec.capture = async (_: string, args: string[], options: any) => {
		if (args.includes('-list')) return ok('{"project":{"schemes":["Probe"],"configurations":["Debug"]}}');
		if (args.includes('-showBuildSettings')) return ok(readFileSync(join(import.meta.dir, 'fixtures', 'xcodebuild-showbuildsettings.json'), 'utf8'));
		if (args[1] === 'launch') {
			launches.push({ args, options });
			return ok('dev.example.Probe: 42');
		}
		return ok();
	};
	exec.run = async () => ok();
});

afterEach(() => {
	for (const disposable of env.context.subscriptions) disposable.dispose();
	Object.assign(exec, { capture: originals.capture, run: originals.run });
	vscode.commands.executeCommand = originals.executeCommand;
	vscode.extensions.getExtension = originals.getExtension;
	appOutput.paths.devices = savedDevices;
	rmSync(devices, { recursive: true, force: true });
	for (const name of ['registerDebugAdapterTrackerFactory', 'onDidStartDebugSession', 'onDidTerminateDebugSession', 'activeDebugSession', 'activeDebugConsole']) delete (vscode.debug as any)[name];
});

const fileArg = (args: string[], name: string) => args.find(arg => arg.startsWith(`--${name}=`))!.slice(name.length + 3);

test('a simulator debug session shows the app output in its Debug Console and passes it to observers, then deletes the files', async () => {
	const lines: any[] = [];
	require('../api').create(env).observeAppOutput((line: any) => lines.push(line));
	const config = await provider.resolve(env, undefined, { destination: { type: 'iOSSimulator', id: 'a' } });
	expect(config).toMatchObject({ type: 'lldb-dap', request: 'attach', pid: 42 });
	const [{ args, options }] = launches;
	expect(options.env.SIMCTL_CHILD_NSUnbufferedIO).toBe('YES');
	const stdout = fileArg(args, 'stdout');
	const stderr = fileArg(args, 'stderr');
	expect(stdout.startsWith(join(devices, 'A', 'data', 'tmp', 'rscode-app-output-'))).toBe(true);
	const session = { id: 'S1', type: 'lldb-dap', configuration: config };
	events.emit('start', session);
	activeSession = session;
	appendFileSync(stdout, '[Analytics] launch\n');
	appendFileSync(stderr, 'warning\n');
	await until(() => lines.length === 2);
	expect(lines.sort((a, b) => a.stream.localeCompare(b.stream))).toEqual([
		{ udid: 'a', bundleId: 'dev.example.Probe', stream: 'stderr', source: 'debug', text: 'warning' },
		{ udid: 'a', bundleId: 'dev.example.Probe', stream: 'stdout', source: 'debug', text: '[Analytics] launch' },
	]);
	expect(routed).toEqual([['S1', '[Analytics] launch\n'], ['S1', 'warning\n']]);
	// Another focused session gets none of this app's output.
	activeSession = { id: 'other' };
	appendFileSync(stdout, 'later\n');
	await until(() => lines.length === 3);
	expect(routed.at(-1)).toEqual(['S1', 'later\n']);
	activeSession = session;
	appendFileSync(stdout, 'last words');
	events.emit('end', session);
	activeSession = { id: 'other' };
	await until(() => !existsSync(stdout));
	expect(routed.slice(3)).toEqual([['S1', 'last words\n']]);
	expect(appended).toEqual([]);
	expect(lines.at(-1).text).toBe('last words');
	expect(existsSync(join(stdout, '..'))).toBe(false);
});

test('without an observer the Debug Console still shows the output; a failed launch deletes the files', async () => {
	const config = await provider.resolve(env, undefined, { destination: { type: 'iOSSimulator', id: 'a' } });
	const stdout = fileArg(launches[0].args, 'stdout');
	const session = { id: 'S2', type: 'lldb-dap', configuration: config };
	events.emit('start', session);
	activeSession = session;
	appendFileSync(stdout, 'hello\n');
	await until(() => routed.length === 1);
	expect(routed).toEqual([['S2', 'hello\n']]);
	expect(env.appOutput).toBeUndefined();
	events.emit('end', session);
	await until(() => !existsSync(stdout));

	exec.capture = (capture => async (file: string, args: string[], options: any) => {
		if (args[1] === 'launch') {
			launches.push({ args, options });
			return { code: 1, stdout: '', stderr: 'An error was encountered processing the command' };
		}
		return capture(file, args, options);
	})(exec.capture);
	expect(await provider.resolve(env, undefined, { destination: { type: 'iOSSimulator', id: 'a' } })).toBeUndefined();
	const failed = fileArg(launches.at(-1)!.args, 'stdout');
	await until(() => !existsSync(failed));
	expect(existsSync(join(failed, '..'))).toBe(false);
});

test('a simulator outside the default device set is debugged as before, without output files', async () => {
	rmSync(join(devices, 'A'), { recursive: true, force: true });
	const config = await provider.resolve(env, undefined, { destination: { type: 'iOSSimulator', id: 'a' } });
	expect(config).toMatchObject({ type: 'lldb-dap', pid: 42 });
	expect(launches[0].args).toEqual(['simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', 'a', 'dev.example.Probe']);
	expect(launches[0].options.env?.SIMCTL_CHILD_NSUnbufferedIO).toBeUndefined();
});

test('a configuration launchEnvironment reaches the simulator app and is refused for any other destination', async () => {
	const config = await provider.resolve(env, undefined, { destination: { type: 'iOSSimulator', id: 'a' }, launchEnvironment: { RS_SIMCAM_VIDEO: '/v.mov' } });
	expect(config).toMatchObject({ type: 'lldb-dap', pid: 42 });
	expect(launches[0].options.env.SIMCTL_CHILD_RS_SIMCAM_VIDEO).toBe('/v.mov');
	events.emit('end', { id: 'none', type: 'lldb-dap', configuration: config });
	for (const [destination, message] of [
		[{ type: 'iOSSimulator', id: 'a' }, 'is not a variable name'],
		[{ type: 'macOS', id: 'mac' }, 'applies to an iOS simulator only'],
	] as const) {
		state.messages.length = 0;
		const environment = destination.type === 'macOS' ? { RS_X: '1' } : { 'rs x': '1' };
		expect(await provider.resolve(env, undefined, { destination, launchEnvironment: environment })).toBeUndefined();
		expect(state.messages.join('\n')).toContain(message);
	}
	expect(launches).toHaveLength(1);
});
