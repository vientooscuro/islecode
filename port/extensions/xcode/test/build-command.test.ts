import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const commands = require('../commands');
const ui = require('../ui');
const originals = { ...exec };
const logs: string[] = [];
const calls: any[] = [];
const journal: any[] = [];
const env: any = {
	root: '/w',
	container: { kind: 'workspace', path: '/w/Trail Suite.xcworkspace' },
	context: { workspaceState: { get() {} } },
	output: { show() {}, appendLine(line: string) { logs.push(line); } },
	running: new Set(),
	reports: {
		run(meta: any, options: any, launch: any) {
			const lines: string[] = [];
			journal.push({ meta, lines });
			return launch({ ...options, onStdout(line: string) { lines.push(line); options.onStdout?.(line); } }, () => lines.splice(0));
		},
	},
};
beforeEach(() => {
	reset();
	logs.length = calls.length = journal.length = 0;
	state.folders = ['/w'];
	state.config['sweetpad.build.scheme'] = 'Trail';
	state.config['sweetpad.build.configuration'] = 'QA';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-123', name: 'iPhone Air' };
	state.config['sweetpad.build.allowProvisioningUpdates'] = false;
	exec.capture = async (_file: string, args: string[]) => {
		expect(args).toContain('-list');
		return { code: 0, stdout: JSON.stringify({ workspace: { schemes: ['Trail'] } }) };
	};
	exec.run = async (file: string, args: string[], options: any) => {
		calls.push({ file, args, options });
		options.onStdout?.('SwiftCompile normal arm64 Trail.swift');
		return { code: 0, aborted: false };
	};
});
afterEach(() => {
	Object.assign(exec, originals);
	delete env.syncProducts;
});

test('Build and Clean use the chosen Xcode destination without SweetPad and preserve the build configuration', async () => {
	const updates: any[] = [];
	env.syncProducts = (value: unknown) => updates.push(value);
	state.config['sweetpad.build.args'] = ['-parallelizeTargets', 'MY_SETTING=sample value'];
	state.config['sweetpad.build.env'] = { BUILD_REGION: 'private fixture' };
	state.config['sweetpad.build.arch'] = 'arm64';
	await commands.build(env);
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'iosdevice-456', name: 'Personal Device' };
	await commands.clean(env);
	expect(state.messages).toEqual([]);
	expect(calls.map(call => call.file)).toEqual(['/usr/bin/xcodebuild', '/usr/bin/xcodebuild']);
	expect(calls.map(call => call.args.at(-1))).toEqual(['build', 'clean']);
	for (const [index, { args, options }] of calls.entries()) {
		expect(args.slice(0, 8)).toEqual(['-workspace', '/w/Trail Suite.xcworkspace', '-scheme', 'Trail', '-configuration', 'QA', '-destination', index ? 'id=456' : 'id=123']);
		expect(args).toContain('-parallelizeTargets');
		expect(args).toContain('MY_SETTING=sample value');
		expect(args).toContain('ARCHS=arm64');
		expect(args).not.toContain('-allowProvisioningUpdates');
		expect(options.env.BUILD_REGION).toBe('private fixture');
	}
	expect(updates.map(u => [u.sdk, u.shouldClean])).toEqual([['iphonesimulator', false], ['iphoneos', true]]);
	expect(journal.map(item => [item.meta.action, item.meta.scheme, item.meta.destination, item.lines.length])).toEqual([
		['build', 'Trail', 'iPhone Air', 1], ['clean', 'Trail', 'iOS Device', 1],
	]);
	expect(logs.join(' ')).toContain('SwiftCompile');
	expect(JSON.stringify({ logs, journal })).not.toMatch(/Personal Device|private fixture|MY_SETTING|id=456/);
	expect(env.running.size).toBe(0);
});

test('failed and cancelled builds never refresh the index and cancellation is quiet', async () => {
	let updates = 0;
	env.syncProducts = () => updates++;
	exec.run = async () => ({ code: 65 });
	await commands.build(env);
	expect(state.messages).toHaveLength(1);
	exec.run = async (_: string, __: string[], { signal }: any) => {
		expect(signal.aborted).toBe(false);
		for (const job of env.running) job.abort();
		return { code: null, aborted: signal.aborted };
	};
	await commands.build(env);
	expect(state.messages).toHaveLength(1);
	expect(journal).toHaveLength(2);
	expect(updates).toBe(0);
	expect(env.running.size).toBe(0);
});

test('an untrusted project or a project replaced during selection never starts a build', async () => {
	state.trusted = false;
	await commands.build(env);
	state.trusted = true;
	const initial = env.container;
	const list = exec.capture;
	exec.capture = async (...args: any[]) => {
		env.container = { kind: 'project', path: '/w/Other.xcodeproj' };
		return list(...args);
	};
	try {
		await commands.build(env);
	} finally {
		env.container = initial;
	}
	expect(calls).toEqual([]);
	expect(journal).toEqual([]);
});

test('the selected project and trust are checked again after build progress setup', async () => {
	const initial = env.container;
	const start = () => ui.runBuild(env, ['build'], { onBuildProgress() {} });
	try {
		const replaced = start();
		env.container = { ...initial, path: '/w/Other.xcodeproj' };
		expect(await replaced).toMatchObject({ aborted: true });
		env.container = initial;
		const untrusted = start();
		state.trusted = false;
		expect(await untrusted).toMatchObject({ aborted: true });
		expect(calls).toEqual([]);
	} finally {
		env.container = initial;
		state.trusted = true;
	}
});

test('archive exports and external runner streams cannot accidentally appear as builds', async () => {
	await ui.runner(env).stream('xcodebuild', ['-exportArchive', '-archivePath', '/w/App.xcarchive'], { cwd: '/w' });
	await require('../api').create(env).runner().stream('xcodebuild', ['build'], { cwd: '/w' });
	expect(calls).toHaveLength(2);
	expect(journal).toEqual([]);
});

test('Build supports an SDK without a device, keeps its configuration override and uses the trusted tool for discovery too', async () => {
	const updates: any[] = [];
	const discovery: string[] = [];
	env.syncProducts = (value: unknown) => updates.push(value);
	const capture = exec.capture;
	exec.capture = (path: string, args: string[]) => {
		discovery.push(path);
		return capture(path, args);
	};
	state.config['sweetpad.build.destination'] = { type: 'generic', id: 'generic-ios' };
	state.config['sweetpad.build.xcodebuildCommand'] = '/Applications/Xcode Preview.app/Contents/Developer/usr/bin/xcodebuild';
	state.config['sweetpad.build.args'] = ['-configuration', 'Enterprise', '-parallelizeTargets'];
	await commands.build(env);
	expect(state.messages).toEqual([]);
	expect(discovery).toEqual([state.config['sweetpad.build.xcodebuildCommand']]);
	expect(calls[0].file).toBe(discovery[0]);
	expect(calls[0].args.slice(2, 8)).toEqual(['-scheme', 'Trail', '-configuration', 'Enterprise', '-destination', 'generic/platform=iOS']);
	expect(calls[0].args.filter((arg: string) => arg === '-configuration')).toHaveLength(1);
	expect(calls[0].args).toContain('-showBuildTimingSummary');
	expect(updates[0]).toMatchObject({ configuration: 'Enterprise', sdk: 'iphoneos' });
	expect(journal[0].meta).toMatchObject({ action: 'build', destination: 'Any iOS Device', configuration: 'Enterprise' });
});

test('a direct Catalyst build tells the index bridge which Mac SDK variant was built', async () => {
	const updates: any[] = [];
	env.syncProducts = (value: unknown) => updates.push(value);
	state.config['sweetpad.build.destination'] = { type: 'macCatalyst' };
	await commands.build(env);
	expect(updates).toMatchObject([{ sdk: 'macosx', catalyst: true, shouldClean: false }]);
});

test('My Mac uses a concrete host architecture without narrowing custom or universal builds', async () => {
	state.config['sweetpad.build.destination'] = { type: 'macOS', id: 'macOS' };
	await commands.build(env);
	const host = process.arch === 'arm64' ? 'arm64' : 'x86_64';
	expect(calls[0].args[7]).toBe('platform=macOS,arch=' + host);
	const other = host === 'arm64' ? 'x86_64' : 'arm64';
	state.config['sweetpad.build.arch'] = other;
	await commands.clean(env);
	expect(calls[1].args[7]).toBe('platform=macOS,arch=' + other);
	expect(calls[1].args).toContain('ARCHS=' + other);
	state.config['sweetpad.build.args'] = ['ARCHS=arm64 x86_64'];
	await commands.build(env);
	expect(calls[2].args[7]).toBe('platform=macOS');
	expect(calls[2].args).toContain('ARCHS=arm64 x86_64');
});

test('a device build takes the API key, refuses a half of one, and without a key keeps its arguments', async () => {
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'iosdevice-456', name: 'Personal Device' };
	delete state.config['sweetpad.build.allowProvisioningUpdates'];
	await commands.build(env);
	const plain = calls.at(-1).args;
	expect(plain).toContain('-allowProvisioningUpdates');
	expect(plain.join(' ')).not.toMatch(/authenticationKey|xcconfig/);
	expect(logs).toContain('Signing with the Xcode account.');
	const key = 'rscode.xcode.distribution.';
	Object.assign(state.config, { [key + 'apiKeyPath']: '/k/AuthKey.p8', [key + 'apiKeyId']: 'K1', [key + 'apiKeyIssuerId']: 'I1' });
	await commands.build(env);
	expect(calls.at(-1).args.filter((arg: string) => !plain.includes(arg))).toEqual(['-authenticationKeyPath', '/k/AuthKey.p8', '-authenticationKeyID', 'K1', '-authenticationKeyIssuerID', 'I1']);
	expect(logs).toContain('Signing with the App Store Connect API key.');
	delete state.config[key + 'apiKeyIssuerId'];
	await commands.build(env);
	expect(calls).toHaveLength(2);
	expect(state.messages.at(-1)).toContain('apiKeyIssuerId');
});

test('Build never launches: no app, no simctl, no SweetPad command and no debug session follows it', async () => {
	const sessions: unknown[] = [];
	const previous = (vscode.debug as any).startDebugging;
	(vscode.debug as any).startDebugging = async (...args: unknown[]) => void sessions.push(args);
	state.sweetpad = { isActive: true };
	try {
		await commands.build(env);
	} finally {
		(vscode.debug as any).startDebugging = previous;
	}
	expect(state.messages).toEqual([]);
	expect(calls.map(call => [call.file, call.args.at(-1)])).toEqual([['/usr/bin/xcodebuild', 'build']]);
	expect(state.executed.filter(id => id !== 'setContext')).toEqual([]);
	expect(sessions).toEqual([]);
});

test('Build pressed again restarts after the first has settled, and rscode.xcode.building covers both', async () => {
	const keys: unknown[] = [];
	const original = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (id: string, ...args: any[]) => {
		if (args[0] === 'rscode.xcode.building') keys.push(args[1]);
	};
	const started = Promise.withResolvers<AbortSignal>();
	const exit = Promise.withResolvers<void>();
	const events: string[] = [];
	exec.run = async (_: string, __: string[], { signal }: any) => {
		if (events.length) {
			events.push('second');
			return { code: 0, aborted: false };
		}
		events.push('first');
		started.resolve(signal);
		await exit.promise;
		events.push('exit');
		return { code: null, aborted: true };
	};
	try {
		const first = commands.build(env);
		const signal = await started.promise;
		const second = commands.build(env);
		expect(signal.aborted).toBe(true);
		await Bun.sleep(5);
		expect(events).toEqual(['first']);
		exit.resolve();
		await Promise.all([first, second]);
		expect(events).toEqual(['first', 'exit', 'second']);
		expect(keys).toEqual([true, false]);
		expect(state.messages).toEqual([]);
		expect(env.running.size).toBe(0);
	} finally {
		vscode.commands.executeCommand = original;
	}
});

test('cancel ends a build, also one still waiting for its predecessor, and a failure clears rscode.xcode.building', async () => {
	exec.run = async () => ({ code: 65 });
	await commands.build(env);
	expect(state.contextKeys.get('rscode.xcode.building')).toBe(false);
	expect(state.messages).toHaveLength(1);
	const started = Promise.withResolvers<void>();
	const exit = Promise.withResolvers<void>();
	let builds = 0;
	exec.run = async () => {
		builds++;
		started.resolve();
		await exit.promise;
		return { code: null, aborted: true };
	};
	const first = commands.build(env);
	await started.promise;
	const second = commands.build(env);
	commands.cancel(env);
	exit.resolve();
	await Promise.all([first, second]);
	expect(builds).toBe(1);
	expect(state.contextKeys.get('rscode.xcode.building')).toBe(false);
	expect(state.messages).toHaveLength(1);
	expect(state.executed.filter(id => id !== 'setContext')).toEqual([]);
	expect(env.running.size).toBe(0);
	expect(env.launches.size).toBe(0);
});

test('Stop asks the workbench, ends the build and leaves other work and SweetPad alone', async () => {
	const started = Promise.withResolvers<void>();
	const exit = Promise.withResolvers<void>();
	exec.run = async () => {
		started.resolve();
		await exit.promise;
		return { code: null, aborted: true };
	};
	// A test run, an export or another extension's launch.
	const other = new AbortController();
	env.running.add(other);
	const original = vscode.commands.executeCommand;
	let asked = 0;
	// A workbench that still answers its Stop with ours.
	vscode.commands.executeCommand = async (id: string) => {
		if (id === 'rscode.project.stop') {
			asked++;
			await commands.stop(env);
		} else {
			state.executed.push(id);
		}
	};
	try {
		const building = commands.build(env);
		await started.promise;
		await commands.stop(env);
		exit.resolve();
		await building;
		expect(asked).toBe(1);
		expect(other.signal.aborted).toBe(false);
		expect(state.executed.filter(id => id !== 'setContext')).toEqual([]);
	} finally {
		vscode.commands.executeCommand = original;
		env.running.delete(other);
	}
});
