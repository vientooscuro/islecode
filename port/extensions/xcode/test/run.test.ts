import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const commands = require('../commands');
const exec = require('../lib/exec');
const original = { capture: exec.capture, run: exec.run };
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const udid = '00000000-0000-0000-0000-00000000AAAA';
const calls: { args: string[]; options: any }[] = [];
const log: string[] = [];
const capture = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const launched = () => calls.find(call => call.args[1] === 'launch');
const built = () => calls.find(call => call.args.at(-1) === 'build');

let env: any;
let product: string;
let stream: (args: string[], options: any) => Promise<any>;
const diagnose = (values: Record<string, unknown>) => {
	for (const [name, value] of Object.entries(values)) state.config['rscode.xcode.diagnostics.' + name] = value;
};
function scheme(text: string) {
	const dir = join(env.container.path, 'xcshareddata', 'xcschemes');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'Probe.xcscheme'), '<Scheme>' + text + '</Scheme>');
}

beforeEach(() => {
	reset();
	const root = mkdtempSync(join(import.meta.dir, '.run-'));
	const store = new Map<string, unknown>();
	env = {
		root, container: { kind: 'project', path: join(root, 'Probe.xcodeproj') },
		running: new Set(), output: { appendLine: (line: string) => log.push(line), show() {} },
		context: { workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) } },
	};
	state.folders = [root];
	state.sweetpad = { isActive: true };
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-' + udid };
	product = fixture('xcodebuild-showbuildsettings.json');
	log.length = calls.length = 0;
	stream = async () => capture();
	exec.capture = async (file: string, args: string[], options: any) => {
		calls.push({ args, options });
		if (args.includes('-list')) return capture(fixture('xcodebuild-list-project.json'));
		if (args.includes('-showBuildSettings')) return capture(product);
		if (args[1] === 'list') return capture(fixture('simctl-devices.json'));
		if (['boot', 'install'].includes(args[1])) return capture();
		throw new Error('Unexpected tool: ' + file + ' ' + args[0]);
	};
	exec.run = async (_: string, args: string[], options: any) => {
		calls.push({ args, options });
		return stream(args, options);
	};
});
afterEach(() => {
	Object.assign(exec, original);
	rmSync(env.root, { recursive: true, force: true });
});

test('Run still delegates directly when the scheme has no active launch diagnostics', async () => {
	scheme('<TestAction enableAddressSanitizer="YES"/><LaunchAction><CommandLineArgument isEnabled="NO" argument="-unused"/></LaunchAction>');
	await commands.run(env);
	expect(state.executed).toEqual(['sweetpad.build.launch']);
	expect(calls).toHaveLength(0);
});

test('Run builds with sanitizers, installs and streams unpaused launch output without logging arguments', async () => {
	diagnose({ addressSanitizer: true, undefinedBehaviorSanitizer: true, mallocScribble: true, launchArguments: ['-Flag', 'two words'], environment: { MY_VAR: 'some value' } });
	stream = async (args, options) => {
		if (args[1] === 'launch') options.onStderr('Runtime report');
		return capture();
	};
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(state.executed).toEqual([]);
	expect(built()?.args.slice(-5)).toEqual(['-enableAddressSanitizer', 'YES', '-enableUndefinedBehaviorSanitizer', 'YES', 'build']);
	expect(calls.some(call => call.args.includes('-derivedDataPath'))).toBe(false);
	expect(calls.every(call => call.options.cwd === env.root)).toBe(true);
	expect(calls.at(-2)?.args).toEqual(['simctl', 'install', udid, '/work/DD/Build/Products/Debug-iphonesimulator/Probe.app']);
	const launch = launched()!;
	expect(launch.args).toEqual(['simctl', 'launch', '--console', udid, 'dev.example.Probe', '-Flag', 'two words']);
	expect(launch.options.env.SIMCTL_CHILD_MallocScribble).toBe('1');
	expect(launch.options.env.SIMCTL_CHILD_MY_VAR).toBe('some value');
	expect(log).toContain('Runtime report');
	expect(log.join('\n')).not.toMatch(/two words|some value/);
	expect(env.running.size).toBe(0);
	expect(env.runSimulators.size).toBe(0);
});

test('a known scheme enables Run diagnostics on its own and only passes enabled LaunchAction values', async () => {
	scheme('<TestAction enableAddressSanitizer="YES"/><LaunchAction enableThreadSanitizer="YES" enableZombieObjects="YES">' +
		'<EnvironmentVariable key="TEST" value="a &amp; b" isEnabled="YES"/><EnvironmentVariable key="OFF" value="no" isEnabled="NO"/>' +
		'<CommandLineArgument argument="-Scheme"/><CommandLineArgument argument="-Off" isEnabled="NO"/></LaunchAction>');
	await commands.run(env);
	expect(built()?.args.slice(-3)).toEqual(['-enableThreadSanitizer', 'YES', 'build']);
	const launch = launched()!;
	expect(launch.args.slice(5)).toEqual(['-Scheme']);
	expect(launch.options.env.SIMCTL_CHILD_NSZombieEnabled).toBe('YES');
	expect(launch.options.env.SIMCTL_CHILD_TEST).toBe('a & b');
	expect(launch.options.env.SIMCTL_CHILD_OFF).toBeUndefined();
});

test('Run finds the workspace project scheme after picking and gives explicit settings precedence', async () => {
	scheme('<LaunchAction enableUBSanitizer="YES"><EnvironmentVariable key="TEST" value="from scheme"/><CommandLineArgument argument="-Scheme"/></LaunchAction>');
	env.container = { kind: 'workspace', path: join(env.root, 'App.xcworkspace') };
	mkdirSync(env.container.path);
	writeFileSync(join(env.container.path, 'contents.xcworkspacedata'), '<Workspace><FileRef location="group:Probe.xcodeproj"/></Workspace>');
	delete state.config['sweetpad.build.scheme'];
	delete state.config['sweetpad.build.destination'];
	diagnose({ environment: { TEST: 'override' }, launchArguments: ['-Setting'] });
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(built()?.args).toContain('-workspace');
	expect(built()?.args).toContain('-enableUndefinedBehaviorSanitizer');
	expect(launched()?.args.slice(5)).toEqual(['-Scheme', '-Setting']);
	expect(launched()?.options.env.SIMCTL_CHILD_TEST).toBe('override');
	expect(calls.filter(call => call.args[1] === 'list')).toHaveLength(1);
});

test('untrusted workspaces and incompatible sanitizers do not start any tool', async () => {
	diagnose({ threadSanitizer: true });
	scheme('<LaunchAction enableAddressSanitizer="YES"/>');
	state.trusted = false;
	await commands.run(env);
	expect(state.messages[0]).toMatch(/Trust/);
	state.trusted = true;
	await commands.run(env);
	expect(state.messages[1]).toMatch(/cannot run together/);
	expect(calls).toHaveLength(0);
	expect(state.executed).toEqual([]);
});

test('Run rejects physical and missing destinations and an active debugger before building', async () => {
	diagnose({ zombieObjects: true });
	const key = 'sweetpad.build.destination';
	state.config[key] = { id: 'Phone', type: 'iOSDevice' };
	await commands.run(env);
	expect(state.messages[0]).toMatch(/iOS simulator/);
	state.config[key] = { id: 'unavailable', type: 'iOSSimulator' };
	await commands.run(env);
	expect(state.messages[1]).toMatch(/iOS simulator/);
	state.config[key] = { id: udid, type: 'iOSSimulator' };
	env.simulators = new Set([{ udid }]);
	await commands.run(env);
	expect(state.messages[2]).toMatch(/debug/i);
	expect(built()).toBeUndefined();
	expect(state.executed).toEqual([]);
});

test('Run checks the built platform before booting or installing and releases the simulator on failure', async () => {
	diagnose({ mallocGuardEdges: true });
	product = product.replaceAll('iphonesimulator', 'iphoneos');
	await commands.run(env);
	expect(state.messages[0]).toMatch(/iOS simulator/);
	expect(calls.some(call => ['install', 'boot', 'launch'].includes(call.args[1]))).toBe(false);
	expect(env.runSimulators.size).toBe(0);
});

test('cancelling the simulator picker does not build or delegate', async () => {
	diagnose({ mallocGuardEdges: true });
	delete state.config['sweetpad.build.destination'];
	state.pick = () => undefined;
	await commands.run(env);
	expect(state.executed).toEqual([]);
	expect(built()).toBeUndefined();
	expect(env.running.size).toBe(0);
});

test('Stop interrupts the Run console only, keeping the reservation until it exits', async () => {
	diagnose({ mainThreadChecker: true });
	const unrelated = new AbortController();
	env.running.add(unrelated);
	stream = async (args, options) => {
		if (args[1] !== 'launch') return capture();
		expect(options.stopSignal).toBe('SIGINT');
		expect(options.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toContain('libMainThreadChecker');
		expect(env.runSimulators.has(udid)).toBe(true);
		await commands.stop(env);
		expect(options.signal.aborted).toBe(true);
		expect(env.runSimulators.has(udid)).toBe(true);
		return { aborted: true, code: null };
	};
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(launched()).toBeDefined();
	expect(state.executed).toEqual([]);
	expect(unrelated.signal.aborted).toBe(false);
	expect(env.runSimulators.size).toBe(0);
	expect(calls.some(call => call.args[1] === 'terminate')).toBe(false);
});

test('a Stop racing a successful build prevents boot, install and launch', async () => {
	diagnose({ mallocStackLogging: true });
	stream = async args => {
		if (args.at(-1) === 'build') await commands.stop(env);
		return capture();
	};
	await commands.run(env);
	expect(built()?.options.signal.aborted).toBe(true);
	expect(calls.at(-1)).toBe(built());
	expect(state.messages).toEqual([]);
	expect(env.runSimulators.size).toBe(0);
});

test('a second Run cannot overwrite an active Run reservation', async () => {
	diagnose({ addressSanitizer: true });
	env.runSimulators = new Set([udid]);
	await commands.run(env);
	expect(state.messages[0]).toMatch(/using this simulator/);
	expect(built()).toBeUndefined();
	expect(env.runSimulators.has(udid)).toBe(true);
});

test('a failed console reports an error and leaves no reservation or SweetPad fallback', async () => {
	diagnose({ mallocScribble: true });
	stream = async args => args[1] === 'launch' ? { code: 1 } : capture();
	await commands.run(env);
	expect(state.messages[0]).toMatch(/simulator run failed/);
	expect(state.executed).toEqual([]);
	expect(env.runSimulators.size).toBe(0);
	expect(env.running.size).toBe(0);
});
