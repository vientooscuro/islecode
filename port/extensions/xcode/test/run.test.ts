import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './run-session';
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
	state.pick = (items: any[]) => items.find(item => item.kind !== vscode.QuickPickItemKind.Separator);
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
		if (['boot', 'install'].includes(args[1]) || args[0] === '-a') return capture();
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

test('Run and Debug only ask the workbench for a session, and only in a trusted workspace', async () => {
	const executed: unknown[] = [];
	const original = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (...args: any[]) => void executed.push(args);
	try {
		await commands.run(env);
		await commands.debug(env);
		expect(executed).toEqual([['rscode.project.run', { type: 'rscode-xcode' }], ['rscode.project.debug', { type: 'rscode-xcode' }]]);
		executed.length = 0;
		state.trusted = false;
		await commands.run(env);
		await commands.debug(env);
		expect(executed).toEqual([]);
		expect(state.messages).toHaveLength(2);
		expect(calls).toHaveLength(0);
	} finally {
		vscode.commands.executeCommand = original;
	}
});

test('a plain simulator Run builds and launches here, in a visible Simulator, without SweetPad or a test sanitizer', async () => {
	scheme('<TestAction enableAddressSanitizer="YES"/><LaunchAction><CommandLineArgument isEnabled="NO" argument="-unused"/></LaunchAction>');
	const messages = await run(env);
	expect(state.messages).toEqual([]);
	expect(state.executed).toEqual([]);
	expect(built()?.args).not.toContain('-enableAddressSanitizer');
	expect(calls.map(call => call.args[0] === '-a' ? 'open' : call.args[1]).filter(name => ['boot', 'open', 'install', 'launch'].includes(name!))).toEqual(['boot', 'open', 'install', 'launch']);
	expect(launched()!.args.slice(5)).toEqual([]);
	expect(messages).toMatchObject([{ success: true }, { event: 'terminated' }]);
});

test('Run builds with the arguments, derived data, architecture and environment Build takes from SweetPad settings', async () => {
	state.config['sweetpad.build.args'] = ['-skipMacroValidation', '-scheme', 'Probe'];
	state.config['sweetpad.build.derivedDataPath'] = 'dd';
	state.config['sweetpad.build.env'] = { BUILD_REGION: 'fixture' };
	await run(env);
	expect(state.messages).toEqual([]);
	const settings = calls.find(call => call.args.includes('-showBuildSettings'))!;
	for (const call of [built()!, settings]) {
		expect(call.args).toContain('-skipMacroValidation');
		expect(call.args.filter(arg => arg === '-scheme')).toHaveLength(1);
		expect(call.args[call.args.indexOf('-derivedDataPath') + 1]).toBe(join(env.root, 'dd'));
		expect(call.args.filter(arg => arg === '-derivedDataPath')).toHaveLength(1);
		expect(call.options.env.BUILD_REGION).toBe('fixture');
	}
});

test('a companion watch app built first is not the app Run launches', async () => {
	const entries = JSON.parse(product);
	const app = entries.find((entry: any) => entry.buildSettings.PRODUCT_TYPE === 'com.apple.product-type.application');
	entries.unshift({ buildSettings: { ...app.buildSettings, PLATFORM_NAME: 'watchsimulator', PRODUCT_BUNDLE_IDENTIFIER: 'dev.example.Watch' } });
	product = JSON.stringify(entries);
	await run(env);
	expect(state.messages).toEqual([]);
	expect(launched()!.args.at(-1)).toBe('dev.example.Probe');
});

test('a device Run takes the toolbar selection with a scheme the project alone implies', async () => {
	delete state.config['sweetpad.build.scheme'];
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'A' };
	const list = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-list')
		? capture('{"project":{"schemes":["Probe"],"configurations":["Release"]}}')
		: list(file, args, options);
	await run(env);
	expect(state.messages).toEqual([]);
	expect(state.executed).toEqual(['sweetpad.build.launch']);
});

test('a generic destination asks for a concrete one and cancelling ends quietly', async () => {
	state.config['sweetpad.build.destination'] = { type: 'generic', id: 'generic-ios' };
	const list = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(` { platform:iOS Simulator, id:${udid}, name:iPhone }`)
		: list(file, args, options);
	let asked = 0;
	state.pick = () => void asked++;
	const messages = await run(env);
	expect(asked).toBe(1);
	expect(state.messages).toEqual([]);
	expect(built()).toBeUndefined();
	expect(messages).toMatchObject([{ success: false, body: { error: { showUser: false } } }]);
});

test('Stop while building aborts the build and ends the session quietly, on a simulator and on the Mac', async () => {
	for (const destination of [{ type: 'iOSSimulator', id: udid }, { type: 'macOS' }]) {
		state.config['sweetpad.build.destination'] = destination;
		state.executed.length = calls.length = 0;
		stream = async args => {
			if (args.at(-1) !== 'build') return capture();
			commands.cancel(env);
			return { code: null, aborted: true };
		};
		const messages = await run(env);
		expect(built()?.options.signal.aborted).toBe(true);
		expect(launched()).toBeUndefined();
		expect(messages).toMatchObject([{ success: false, body: { error: { showUser: false } } }, { event: 'terminated' }]);
		expect(state.messages).toEqual([]);
		expect(state.executed).toEqual([]);
		expect(env.running.size).toBe(0);
	}
});

test('Run Without Debugging uses the simulator and environment from launch.json without pausing or changing the selected Mac', async () => {
	state.config['sweetpad.build.destination'] = { type: 'macOS' };
	const config = { scheme: 'Probe', destination: { type: 'iOSSimulator', id: udid }, launchEnvironment: { MODE: 'test' } };
	await require('../run').runConfiguration(env, undefined, config);
	expect(launched()!.args).toEqual(['simctl', 'launch', '--console', udid, 'dev.example.Probe']);
	expect(launched()!.options.env.SIMCTL_CHILD_MODE).toBe('test');
	expect(require('../ui').selectedMac(env)).toBeTruthy();
	expect(state.executed).toEqual([]);
	expect(env.running.size).toBe(0);
});

test('Run Without Debugging never replaces a missing scheme or destination with the active one', async () => {
	const { runConfiguration } = require('../run');
	await expect(runConfiguration(env, undefined, { destination: { type: 'iOSDevice', id: 'other' } })).rejects.toThrow(/SweetPad/);
	await expect(runConfiguration(env, undefined, { scheme: 'Gone' })).rejects.toThrow(/unavailable/);
	await expect(runConfiguration(env, undefined, { destination: { type: 'iOSDevice' } })).rejects.toThrow(/valid run destination/);
	expect(built()).toBeUndefined();
	expect(state.executed).toEqual([]);
});

test('Run Without Debugging cancels a pending device launch during SweetPad activation', async () => {
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'A' };
	const pending = Promise.withResolvers<void>();
	const active = Promise.withResolvers<void>();
	state.sweetpad = { isActive: false, activate() { pending.resolve(); return active.promise; } };
	const controller = new AbortController();
	const running = require('../run').runConfiguration(env, undefined, {}, { signal: controller.signal });
	await pending.promise;
	controller.abort();
	active.resolve();
	await running;
	expect(state.executed).toEqual([]);
});

test('Run Without Debugging stops only its own SweetPad launch, even if Stop precedes registration', async () => {
	const original = vscode.commands.executeCommand;
	const onDidStartTask = vscode.tasks.onDidStartTask;
	const destination = { type: 'iOSDevice', id: 'A' };
	try {
		for (const scenario of ['before', 'after', 'device changed']) {
			state.config['sweetpad.build.destination'] = destination;
			const controller = new AbortController();
			const dispatched = Promise.withResolvers<void>();
			const done = Promise.withResolvers<void>();
			let registered: any;
			vscode.tasks.onDidStartTask = fn => {
				registered = fn;
				return { dispose() { registered = undefined; } };
			};
			vscode.commands.executeCommand = async (id: string, args: any) => {
				expect([id, args]).toEqual(['sweetpad.build.launch', { scheme: 'Probe' }]);
				dispatched.resolve();
				await done.promise;
			};
			let started = false;
			const run = require('../run').runConfiguration(env, undefined, { destination }, { signal: controller.signal, onLaunch() { started = true; } });
			await dispatched.promise;
			await expect(require('../run').runConfiguration(env, undefined, { destination })).rejects.toThrow(/launch is in progress/);
			const stopped: string[] = [];
			const register = (scheme: string) => registered({ execution: {
				task: { source: 'sweetpad', name: 'Launch', definition: { lockId: 'sweetpad.build', metadata: { scheme } } },
				terminate() { stopped.push(scheme); },
			} });
			if (scenario === 'before') controller.abort();
			if (scenario === 'device changed') state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'B' };
			register('Other');
			register('Probe');
			if (scenario === 'after') controller.abort();
			done.resolve();
			if (scenario === 'device changed') await expect(run).rejects.toThrow(/SweetPad/);
			else await run;
			expect(started).toBe(scenario === 'after');
			expect(stopped).toEqual(['Probe']);
			expect(registered).toBeUndefined();
		}
	} finally {
		vscode.commands.executeCommand = original;
		vscode.tasks.onDidStartTask = onDidStartTask;
	}
});

test('Run Without Debugging acknowledges launch before exit and releases the simulator before disconnect completes', async () => {
	const { RunAdapter } = require('../run-adapter');
	for (const action of ['disconnect', 'restart', 'exit']) {
		const adapter = new RunAdapter(env, { configuration: { type: 'rscode-xcode', request: 'launch', noDebug: true } });
		const messages: any[] = [];
		adapter.onDidSendMessage((message: any) => messages.push(message));
		const launched = Promise.withResolvers<AbortSignal>();
		const exited = Promise.withResolvers<any>();
		stream = async (args, options) => {
			if (args[1] !== 'launch') return capture();
			launched.resolve(options.signal);
			return exited.promise;
		};
		const send = (seq: number, command: string) => adapter.handleMessage({ seq, type: 'request', command });
		send(1, 'initialize');
		send(2, 'launch');
		const signal = await launched.promise;
		expect(messages).toMatchObject([{ request_seq: 1, success: true, body: { supportsRestartRequest: true } }, { event: 'initialized' }, { request_seq: 2, success: true }]);
		if (action === 'restart') {
			adapter.handleMessage({ seq: 9, type: 'request', command: 'restart', arguments: { arguments: { type: 'other', request: 'launch', noDebug: true } } });
			expect(messages.pop()).toMatchObject({ request_seq: 9, success: false });
			expect(signal.aborted).toBe(false);
		}
		expect(env.runSimulators.has(udid)).toBe(true);
		const result = action !== 'exit' && send(3, action);
		expect(signal.aborted).toBe(action !== 'exit');
		expect(messages).toHaveLength(3);
		stream = async () => capture();
		exited.resolve(action === 'exit' ? capture() : { aborted: true });
		await (result || adapter.running);
		expect(env.runSimulators.size).toBe(0);
		if (action !== 'exit') expect(messages[3]).toMatchObject({ request_seq: 3, success: true });
		expect(messages.filter(m => m.event === 'terminated')).toHaveLength(action === 'disconnect' ? 0 : 1);
		adapter.dispose();
	}
});

test('Run builds with sanitizers, installs and streams unpaused launch output without logging arguments', async () => {
	diagnose({ addressSanitizer: true, undefinedBehaviorSanitizer: true, mallocScribble: true, launchArguments: ['-Flag', 'two words'], environment: { MY_VAR: 'some value' } });
	stream = async (args, options) => {
		if (args[1] === 'launch') options.onStderr('Runtime report');
		return capture();
	};
	await run(env);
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
	await run(env);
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
	const list = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(` { platform:iOS Simulator, id:${udid}, name:iPhone }`)
		: list(file, args, options);
	diagnose({ environment: { TEST: 'override' }, launchArguments: ['-Setting'] });
	const getCommands = vscode.commands.getCommands;
	vscode.commands.getCommands = async () => ['sweetpad.build.setDefaultScheme', 'sweetpad.destinations.select'];
	try {
		await run(env);
	} finally {
		vscode.commands.getCommands = getCommands;
	}
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual(['sweetpad.build.setDefaultScheme', 'sweetpad.destinations.select']);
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
	await run(env);
	expect(calls).toHaveLength(0);
	state.trusted = true;
	await run(env);
	expect(state.messages[0]).toMatch(/cannot run together/);
	expect(built()).toBeUndefined();
	expect(state.executed).toEqual([]);
});

test('Run rejects physical and missing destinations and an active debugger before building', async () => {
	diagnose({ zombieObjects: true });
	const key = 'sweetpad.build.destination';
	state.config[key] = { id: 'Phone', type: 'iOSDevice' };
	await run(env);
	expect(state.messages[0]).toMatch(/iOS simulator/);
	state.config[key] = { id: udid, type: 'iOSSimulator' };
	env.simulators = new Set([{ udid }]);
	await run(env);
	expect(state.messages[1]).toMatch(/debug/i);
	expect(built()).toBeUndefined();
	expect(state.executed).toEqual([]);
});

test('a device Run leaves the arguments and environment of the scheme to SweetPad and refuses only what it does not apply', async () => {
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'A' };
	const launch = '<EnvironmentVariable key="TEST" value="1" isEnabled="YES"/><CommandLineArgument argument="-Scheme" isEnabled="YES"/></LaunchAction>';
	scheme('<LaunchAction>' + launch);
	await run(env);
	expect(state.messages).toEqual([]);
	expect(state.executed).toEqual(['sweetpad.build.launch']);
	scheme('<LaunchAction enableZombieObjects="YES">' + launch);
	await run(env);
	scheme('<LaunchAction>' + launch);
	diagnose({ environment: { OWN: '1' } });
	await run(env);
	diagnose({ environment: {}, launchArguments: ['-Own'] });
	await run(env);
	expect(state.messages).toHaveLength(3);
	for (const message of state.messages) expect(message).toMatch(/iOS simulator/);
	expect(state.executed).toHaveLength(1);
});

test('Run checks the built platform before booting or installing and releases the simulator on failure', async () => {
	diagnose({ mallocGuardEdges: true });
	product = product.replaceAll('iphonesimulator', 'iphoneos');
	await run(env);
	expect(state.messages[0]).toMatch(/iOS simulator/);
	expect(calls.some(call => ['install', 'boot', 'launch'].includes(call.args[1]))).toBe(false);
	expect(env.runSimulators.size).toBe(0);
});

test('cancelling the simulator picker does not build or delegate', async () => {
	diagnose({ mallocGuardEdges: true });
	delete state.config['sweetpad.build.destination'];
	const list = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(` { platform:iOS Simulator, id:${udid}, name:iPhone }`)
		: list(file, args, options);
	state.pick = () => undefined;
	await run(env);
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual([]);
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
		commands.cancel(env);
		expect(options.signal.aborted).toBe(true);
		expect(env.runSimulators.has(udid)).toBe(true);
		return { aborted: true, code: null };
	};
	const messages = await run(env);
	expect(state.messages).toEqual([]);
	expect(launched()).toBeDefined();
	expect(state.executed).toEqual([]);
	expect(unrelated.signal.aborted).toBe(false);
	expect(messages).toMatchObject([{ success: true }, { event: 'terminated' }]);
	expect(env.runSimulators.size).toBe(0);
	expect(calls.some(call => call.args[1] === 'terminate')).toBe(false);
});

test('a Stop racing a successful build prevents boot, install and launch', async () => {
	diagnose({ mallocStackLogging: true });
	stream = async args => {
		if (args.at(-1) === 'build') commands.cancel(env);
		return capture();
	};
	await run(env);
	expect(built()?.options.signal.aborted).toBe(true);
	expect(calls.at(-1)).toBe(built());
	expect(env.launches.size).toBe(0);
	expect(state.messages).toEqual([]);
	expect(env.runSimulators.size).toBe(0);
});

test('a second Run cannot overwrite an active Run reservation', async () => {
	diagnose({ addressSanitizer: true });
	env.runSimulators = new Set([udid]);
	await run(env);
	expect(state.messages[0]).toMatch(/using this simulator/);
	expect(built()).toBeUndefined();
	expect(env.runSimulators.has(udid)).toBe(true);
});

test('a failed console reports an error and leaves no reservation or SweetPad fallback', async () => {
	diagnose({ mallocScribble: true });
	stream = async args => args[1] === 'launch' ? { code: 1 } : capture();
	const messages = await run(env);
	expect(state.messages[0]).toMatch(/simulator run failed/);
	expect(messages).toMatchObject([{ success: true }, { event: 'output', body: { category: 'stderr' } }, { event: 'terminated' }]);
	expect(state.executed).toEqual([]);
	expect(env.runSimulators.size).toBe(0);
	expect(env.running.size).toBe(0);
});

test('another extension launches through the Run console with its environment and arguments, and observers see the lines', async () => {
	const api = require('../api').create(env);
	const lines: any[] = [];
	const subscription = api.observeAppOutput((line: any) => lines.push(line));
	stream = async (args, options) => {
		if (args[1] !== 'launch') return capture();
		options.onStdout('dev.example.Probe: 77');
		options.onStdout('frame 1');
		return capture();
	};
	const started: any[] = [];
	const result = await api.launchSimulatorApp({ environment: { DYLD_INSERT_LIBRARIES: '/k.dylib', RS_X: 'y' }, args: ['-Extra'], onLaunch: (launch: any) => started.push(launch) });
	subscription.dispose();
	expect(result).toEqual({ code: 0 });
	expect(state.executed).toEqual([]);
	const launch = launched()!;
	expect(launch.args).toEqual(['simctl', 'launch', '--console', udid, 'dev.example.Probe', '-Extra']);
	expect(launch.options.env).toMatchObject({ SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: '/k.dylib', SIMCTL_CHILD_RS_X: 'y', SIMCTL_CHILD_NSUnbufferedIO: 'YES' });
	expect(started).toEqual([{ udid, bundleId: 'dev.example.Probe' }]);
	expect(lines.map(line => line.text)).toEqual(['dev.example.Probe: 77', 'frame 1']);
	expect(log).toContain('frame 1');
	expect(log.join('\n')).not.toContain('/k.dylib');
	expect(env.running.size).toBe(0);
	expect(env.runSimulators.size).toBe(0);
});

test('a launch for another extension takes its selection, refuses other destinations and a second library, and its signal or Stop ends it', async () => {
	const api = require('../api').create(env);
	const selection = { scheme: 'Probe', configuration: 'Debug', destination: { type: 'iOSSimulator', id: 'iossimulator-' + udid, name: 'Phone' } };
	await expect(api.launchSimulatorApp({ selection: { ...selection, destination: { type: 'iOSDevice', id: 'D' } }, environment: {} })).rejects.toThrow('An iOS simulator is needed');
	await expect(api.launchSimulatorApp({ selection, environment: { 'bad name': 'x' } })).rejects.toThrow('is not a variable name');
	diagnose({ mainThreadChecker: true });
	await expect(api.launchSimulatorApp({ selection, environment: { DYLD_INSERT_LIBRARIES: '/k.dylib' } })).rejects.toThrow('Main Thread Checker');
	expect(built()).toBeUndefined();
	diagnose({ mainThreadChecker: false });
	stream = async (args, options) => {
		if (args[1] !== 'launch') return capture();
		expect(args.slice(3, 5)).toEqual([udid, 'dev.example.Probe']);
		return capture();
	};
	expect(await api.launchSimulatorApp({ selection, environment: { RS_X: 'y' } })).toEqual({ code: 0 });
	expect(state.messages).toEqual([]);
	expect(env.runSimulators.size).toBe(0);
	const caller = new AbortController();
	stream = async (args, options) => {
		if (args[1] !== 'launch') return capture();
		caller.abort();
		expect(options.signal.aborted).toBe(true);
		return { aborted: true, code: null };
	};
	expect(await api.launchSimulatorApp({ selection, environment: {}, signal: caller.signal })).toEqual({ aborted: true });
	stream = async (args, options) => {
		if (args[1] !== 'launch') return capture();
		commands.cancel(env);
		expect(options.signal.aborted).toBe(true);
		return { aborted: true, code: null };
	};
	expect(await api.launchSimulatorApp({ selection, environment: {} })).toEqual({ aborted: true });
	expect(env.launches.size).toBe(0);
});

test('Choose Destination skips mobile discovery when only the Mac can run the scheme', async () => {
	const previous = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(' { platform:macOS, arch:arm64, id:local, name:My Mac }\nIneligible destinations:\n { platform:iOS Simulator, id:SIM, name:iPhone }')
		: previous(file, args, options);
	await commands.chooseDestination(env);
	expect(require('../ui').selectedMac(env)?.type).toBe('macOS');
	expect(calls.some(call => call.args.includes('simctl') || call.args.includes('devicectl'))).toBe(false);
});

test('Choose Destination remembers Catalyst for one scheme and allows explicit simulator overrides', async () => {
	const previous = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture('Destinations compatible with the "Probe" scheme:\n { platform:macOS, arch:arm64, variant:Mac Catalyst, id:local, name:My Mac }')
		: previous(file, args, options);
	await commands.chooseDestination(env);
	const ui = require('../ui');
	expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
	expect((await ui.resolveSelection(env, { ask: false })).destination.type).toBe('macCatalyst');
	const destination = { id: 'override', type: 'iOSSimulator' };
	expect((await ui.resolveSelection(env, { ask: false, overrides: { destination } })).destination).toEqual(destination);
	state.config['sweetpad.build.scheme'] = 'Other';
	expect(ui.selectedMac(env)).toBeUndefined();
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'phone' };
	expect(ui.selectedMac(env)).toBeUndefined();
});

test('cancelling a device choice keeps Catalyst and a confirmed simulator goes to SweetPad', async () => {
	const previous = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(` { platform:macOS, arch:arm64, variant:Mac Catalyst, id:local, name:My Mac }\n { platform:iOS Simulator, id:${udid}, name:iPhone }`)
		: previous(file, args, options);
	const ui = require('../ui');
	await commands.chooseDestination(env);
	expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
	const originalPicker = vscode.window.showQuickPick;
	const originalCommands = { ...vscode.commands };
	let selected: any;
	try {
		vscode.window.showQuickPick = async () => undefined;
		await commands.chooseDestination(env);
		expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
		vscode.window.showQuickPick = async (items: any[]) => items.find(item => item.label.endsWith('rscode-xcode-dev'));
		await commands.chooseDestination(env);
		expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
		vscode.commands.getCommands = async () => ['sweetpad.destinations.select'];
		vscode.commands.executeCommand = async (id: string, arg: any) => {
			if (id === 'sweetpad.destinations.select') selected = arg.destination;
		};
		await commands.chooseDestination(env);
		expect(selected.type).toBe('iOSSimulator');
		expect(selected.id).toMatch(/^iossimulator-/);
		expect(ui.selectedMac(env)).toBeUndefined();
	} finally {
		vscode.window.showQuickPick = originalPicker;
		Object.assign(vscode.commands, originalCommands);
	}
});

for (const override of [false, true]) test(`Run on Mac passes arguments directly to the executable, keeps private options out of logs and owns Stop (${override ? 'launch.json' : 'selected'})`, async () => {
	const destination = { id: 'local', type: 'macOS' };
	if (!override) state.config['sweetpad.build.destination'] = destination;
	diagnose({ launchArguments: ['--region', 'Private Region'], environment: { REGION: 'Private Region' } });
	product = JSON.stringify([{ buildSettings: {
		PRODUCT_TYPE: 'com.apple.product-type.application', PLATFORM_NAME: 'macosx', CONFIGURATION: 'Debug',
		EXECUTABLE_PATH: 'Trip Probe.app/Contents/MacOS/Trip Probe', FULL_PRODUCT_NAME: 'Trip Probe.app',
		EXECUTABLE_NAME: 'Trip Probe', TARGET_BUILD_DIR: '/tmp/Build Products',
	} }]);
	const ran: string[] = [];
	exec.run = async (file: string, args: string[], options: any) => {
		ran.push(file);
		if (args.includes('build')) {
			expect(args).toContain('platform=macOS,arch=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64'));
			return capture();
		}
		expect(args).toEqual(['--region', 'Private Region']);
		expect(options.env.REGION).toBe('Private Region');
		commands.cancel(env);
		expect(options.signal.aborted).toBeTrue();
		return { code: null, aborted: true };
	};
	await run(env, override ? { destination } : {});
	expect(state.messages).toEqual([]);
	expect(ran).toEqual(['/usr/bin/xcodebuild', '/tmp/Build Products/Trip Probe.app/Contents/MacOS/Trip Probe']);
	expect(state.executed).toEqual([]);
	expect(env.running.size).toBe(0);
	expect(log.join(' ')).not.toContain('Private Region');
});

test('a Catalyst build and clean select the variant without handing it to SweetPad', async () => {
	state.config['sweetpad.build.destination'] = { type: 'macCatalyst' };
	await commands.build(env);
	await commands.clean(env);
	expect(state.messages).toEqual([]);
	const destination = 'platform=macOS,variant=Mac Catalyst,arch=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64');
	expect(calls.filter(c => c.args.includes(destination)).map(c => c.args.at(-1))).toEqual(['build', 'clean']);
	expect(state.executed.filter(id => id !== 'setContext')).toEqual([]);
});

test('the bundled destination item follows Catalyst, scheme changes and a return to a simulator', async () => {
	const previous = exec.capture;
	exec.capture = async (file: string, args: string[], options: any) => args.includes('-showdestinations')
		? capture(' { platform:macOS, arch:arm64, variant:Mac Catalyst, id:local, name:My Mac }')
		: previous(file, args, options);
	const status = require('../../../tools/build/sweetpad-destination');
	const api = require('../api').create(env);
	const item = { text: '', command: '', dispose: mock(() => {}) };
	let changed: any;
	const listen = vscode.workspace.onDidChangeConfiguration;
	vscode.workspace.onDidChangeConfiguration = ((fn: any) => {
		changed = fn;
		return { dispose() { changed = undefined; } };
	}) as any;
	try {
		const watcher = require('../ui').watchDestination(env);
		const bridge = status({ ...vscode, extensions: { getExtension: () => ({ activate: async () => api }) } }, item);
		bridge.command = 'sweetpad.destinations.select';
		bridge.text = 'Phone Simulator';
		await Promise.resolve();
		expect(item.command).toBe('rscode.xcode.chooseDestination');
		// The app's own name for the device, whatever SweetPad's item says.
		const simulator = '$(sweetpad-device-mobile-check) iOS Simulator';
		expect(item.text).toBe(simulator);
		await commands.chooseDestination(env);
		expect(item.text).toBe('$(device-desktop) Mac Catalyst');
		bridge.text = 'Reloaded Simulator';
		expect(item.text).toBe('$(device-desktop) Mac Catalyst');
		const update = () => changed({ affectsConfiguration: (key: string) => key === 'sweetpad.build' });
		state.config['sweetpad.build.scheme'] = 'Other';
		update();
		expect(item.text).toBe(simulator);
		state.config['sweetpad.build.scheme'] = 'Probe';
		update();
		expect(item.text).toBe('$(device-desktop) Mac Catalyst');
		state.config['sweetpad.build.destination'] = { id: 'second', type: 'iOSSimulator' };
		update();
		expect(item.text).toBe(simulator);
		state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-' + udid };
		update();
		expect(item.text).toBe(simulator);
		state.config['sweetpad.build.destination'] = { id: 'local', type: 'macOS' };
		update();
		expect(item.text).toBe('$(device-desktop) My Mac');
		bridge.dispose();
		watcher.dispose();
		expect(changed).toBeUndefined();
		expect(item.dispose).toHaveBeenCalledTimes(1);
	} finally {
		vscode.workspace.onDidChangeConfiguration = listen;
	}
});

test('the original destination item survives when the Xcode extension is unavailable', () => {
	const status = require('../../../tools/build/sweetpad-destination');
	const original = {};
	expect(status(vscode, original)).toBe(original);
});

for (const action of ['launch', 'debug'] as const) test(`a Restart's ${action === 'launch' ? 'Run' : 'Debug'} waits for the stopped app to exit before it builds, and can be cancelled meanwhile`, async () => {
	const { RunAdapter } = require('../run-adapter');
	const session = () => new RunAdapter(env, { configuration: { type: 'rscode-xcode', request: 'launch', noDebug: true } });
	const old = session();
	const running = Promise.withResolvers<void>();
	const exit = Promise.withResolvers<void>();
	stream = async args => {
		if (args[1] !== 'launch') return capture();
		running.resolve();
		await exit.promise;
		return { code: null, aborted: true };
	};
	old.handleMessage({ seq: 1, type: 'request', command: 'launch' });
	await running.promise;
	// The workbench gives up on the old session before simctl has exited.
	old.dispose();
	const getExtension = vscode.extensions.getExtension;
	vscode.extensions.getExtension = () => ({} as any);
	const next = () => action === 'launch' ? run(env) : require('../debug-provider').resolve(env, undefined, {});
	try {
		calls.length = 0;
		const cancelled = next();
		await Bun.sleep(5);
		commands.cancel(env);
		await cancelled;
		expect(calls.filter(call => call.args.at(-1) === 'build')).toEqual([]);
		expect(state.messages).toEqual([]);
		if (action === 'launch') {
			const restarted = next();
			await Bun.sleep(5);
			expect(calls).toEqual([]);
			stream = async () => capture();
			exit.resolve();
			await restarted;
			expect(launched()).toBeDefined();
		} else {
			let resolved = false;
			env.simulators = new Set();
			const debugging = next().finally(() => resolved = true);
			await Bun.sleep(5);
			expect([calls.length, resolved]).toEqual([0, false]);
			commands.cancel(env);
			await debugging;
			exit.resolve();
		}
		await old.running;
		expect(state.messages).toEqual([]);
		expect(env.runs.size).toBe(0);
		expect(env.launches.size).toBe(0);
	} finally {
		vscode.extensions.getExtension = getExtension;
	}
});
