import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const d = require('../lib/debug');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');
const selection = { scheme: 'Probe', configuration: 'Debug', destination: { id: 'U', type: 'iOSSimulator', name: 'Phone' } };
const container = { kind: 'project', path: '/w/Probe.xcodeproj' };
const diagnosticsOff = require('../lib/diagnostics').fromSettings(() => undefined);

function fakeRunner(overrides: Record<string, any> = {}) {
	const calls: { file: string; args: string[] }[] = [];
	return {
		calls,
		stream: async (file: string, args: string[]) => {
			calls.push({ file, args });
			return overrides.stream ?? { code: 0 };
		},
		capture: async (file: string, args: string[], options: any) => {
			calls.push({ file, args, options } as any);
			if (args.includes('-showBuildSettings')) return { code: 0, stdout: fixture('xcodebuild-showbuildsettings.json'), stderr: '' };
			if (args[1] === 'launch') return { code: 0, stdout: fixture('simctl-launch.txt'), stderr: '' };
			return overrides.capture?.(args) ?? { code: 0, stdout: '', stderr: '' };
		},
	};
}

test('route choice is one function and defaults to lldb-dap on a simulator', () => {
	expect(d.chooseDebugRoute({ destination: { id: 'U', type: 'iOSSimulator' } })).toBe('lldb-dap-simulator');
	expect(d.chooseDebugRoute({ destination: { id: 'D', type: 'iOSDevice' } })).toBe('sweetpad-lldb-device');
	expect(d.chooseDebugRoute({ destination: { id: 'D', type: 'visionOSDevice' } })).toBe('sweetpad-lldb-device');
	expect(d.chooseDebugRoute({ destination: { id: 'S', type: 'watchOSSimulator' } })).toBe('unsupported');
	expect(d.chooseDebugRoute({})).toBe('unsupported');
	expect(d.chooseDebugRoute({ destination: { id: 'M', type: 'macOS' } })).toBe('lldb-dap-mac');
	expect(d.chooseDebugRoute({ destination: { type: 'macCatalyst' } })).toBe('lldb-dap-mac');
});

test('builds, installs, launches paused and returns an lldb-dap attach configuration', async () => {
	const runner = fakeRunner();
	const settings: string[] = [];
	const config = await d.prepareSimulatorSession({ runner, container, selection, adapterPath: '/x/lldb-dap', cwd: '/w', log: () => {}, onBuildSettings: (text: string) => settings.push(text) });
	expect(settings).toEqual([fixture('xcodebuild-showbuildsettings.json')]);
	expect(config).toEqual({
		type: 'lldb-dap',
		request: 'attach',
		name: 'Xcode: Probe on Phone',
		pid: 45898,
		debugAdapterExecutable: '/x/lldb-dap',
		program: '/work/DD/Build/Products/Debug-iphonesimulator/Probe.app/Probe',
		cwd: '/w',
	});
	const names = runner.calls.map(c => `${c.file} ${c.args.slice(0, 2).join(' ')}`);
	expect(names[0]).toBe('xcodebuild -project /w/Probe.xcodeproj');
	expect(runner.calls.map(c => c.args.find(a => ['build', 'simctl', '-showBuildSettings'].includes(a)))).toEqual(['build', '-showBuildSettings', 'simctl', 'simctl', 'simctl']);
	expect(runner.calls.at(-1)!.args).toEqual(['simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', 'U', 'dev.example.Probe']);
	expect(runner.calls.at(-3)!.args).toEqual(['simctl', 'boot', 'U']);
	expect(runner.calls.at(-2)!.args).toEqual(['simctl', 'install', 'U', '/work/DD/Build/Products/Debug-iphonesimulator/Probe.app']);
});

test('adapter path is optional', async () => {
	const config = await d.prepareSimulatorSession({ runner: fakeRunner(), container, selection, cwd: '/w', log: () => {} });
	expect('debugAdapterExecutable' in config).toBe(false);
});

test('an already booted simulator is not an error', async () => {
	const runner = fakeRunner({ capture: (args: string[]) => (args[1] === 'boot' ? { code: 149, stdout: '', stderr: 'Unable to boot device in current state: Booted' } : undefined) });
	await expect(d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {} })).resolves.toBeDefined();
});

test('a failed build stops before install and names the error', async () => {
	const runner = fakeRunner({ stream: { code: 65 } });
	await expect(d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {}, lastError: () => '/w/A.swift:1:1: error: boom' })).rejects.toThrow(/Build failed.*boom/s);
	expect(runner.calls.some(c => c.args[0] === 'simctl')).toBe(false);
});

test('an aborted build rejects with a cancellation', async () => {
	const runner = fakeRunner({ stream: { code: null, aborted: true } });
	await expect(d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {} })).rejects.toThrow(/cancel/i);
});

test('dynamic configuration is a launch of the xcode type', () => {
	expect(d.dynamicConfigurations()).toEqual([{ type: 'rscode-xcode', request: 'launch', name: 'Xcode: Run and Debug' }]);
});

test('a device is debugged through the sweetpad-lldb configuration of SweetPad', () => {
	const config = d.deviceSessionConfig({
		selection: { scheme: 'Probe', configuration: 'Debug', destination: { id: 'UDID-1', type: 'iOSDevice', name: 'Test Phone' } },
		container: { kind: 'workspace', path: '/w/Probe.xcworkspace' },
		cwd: '/w',
		diagnostics: { ...diagnosticsOff, mallocScribble: true, launchArguments: ['-Flag'], environment: { A: 'b' } },
		sourceMap: [['/tmp/w', '/private/tmp/w']],
		buildArgs: ['-allowProvisioningUpdates'],
	});
	expect(config).toEqual({
		type: 'sweetpad-lldb',
		request: 'launch',
		name: 'Xcode: Probe on Test Phone',
		scheme: 'Probe',
		configuration: 'Debug',
		destination: 'UDID-1',
		workspace: '/w/Probe.xcworkspace',
		cwd: '/w',
		args: ['-Flag'],
		env: { MallocScribble: '1', A: 'b' },
		lldb: { sourceMap: [['/tmp/w', '/private/tmp/w']] },
	});
});

test('a device session adds only what is set, and a project container is a project', () => {
	const config = d.deviceSessionConfig({ selection: { scheme: 'S', configuration: 'Debug', destination: { id: 'U', type: 'iOSDevice' } }, container: { kind: 'project', path: '/w/P.xcodeproj' }, cwd: '/w', diagnostics: diagnosticsOff, sourceMap: [], buildArgs: [] });
	expect(config.project).toBe('/w/P.xcodeproj');
	expect(config.name).toBe('Xcode: S on U');
	for (const key of ['workspace', 'args', 'env', 'xcodebuildArgs', 'lldb']) expect(key in config).toBe(false);
});

test('sanitizers on a device replace the build arguments SweetPad would derive, so ours carry them', () => {
	const config = d.deviceSessionConfig({ selection: { scheme: 'S', configuration: 'Debug', destination: { id: 'U', type: 'iOSDevice' } }, container: { kind: 'project', path: '/w/P.xcodeproj' }, cwd: '/w', diagnostics: { ...diagnosticsOff, addressSanitizer: true }, sourceMap: [], buildArgs: ['-allowProvisioningUpdates'] });
	expect(config.xcodebuildArgs).toEqual(['-allowProvisioningUpdates', '-enableAddressSanitizer', 'YES']);
});

test('the simulator session carries the diagnostics and the source map', async () => {
	const runner = fakeRunner();
	const config = await d.prepareSimulatorSession({
		runner,
		container,
		selection,
		cwd: '/w',
		log: () => {},
		diagnostics: { ...diagnosticsOff, addressSanitizer: true, mallocScribble: true, launchArguments: ['-Flag'], environment: { A: 'b' } },
		sourceMap: [['/tmp/w', '/private/tmp/w']],
	});
	const build = (runner.calls[0] as any).args as string[];
	expect(build.slice(-3)).toEqual(['-enableAddressSanitizer', 'YES', 'build']);
	const launch = runner.calls.at(-1) as any;
	expect(launch.args).toEqual(['simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', 'U', 'dev.example.Probe', '-Flag']);
	expect(launch.options.env.SIMCTL_CHILD_MallocScribble).toBe('1');
	expect(launch.options.env.SIMCTL_CHILD_A).toBe('b');
	expect(launch.options.env.PATH).toBe(process.env.PATH);
	expect(config.sourceMap).toEqual([['/tmp/w', '/private/tmp/w']]);
});

test('a launch without diagnostics passes no environment of its own', async () => {
	const runner = fakeRunner();
	const config = await d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {} });
	expect((runner.calls.at(-1) as any).options.env).toBeUndefined();
	expect('sourceMap' in config).toBe(false);
});

test('a launch environment reaches the paused app on top of the diagnostics, and a second inserted library stops before the build', async () => {
	const runner = fakeRunner();
	await d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {}, diagnostics: { ...diagnosticsOff, mallocScribble: true }, launchEnvironment: { DYLD_INSERT_LIBRARIES: '/k.dylib', RS_X: 'y' } });
	const env = (runner.calls.at(-1) as any).options.env;
	expect(env).toMatchObject({ SIMCTL_CHILD_MallocScribble: '1', SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: '/k.dylib', SIMCTL_CHILD_RS_X: 'y' });
	const blocked = fakeRunner();
	await expect(d.prepareSimulatorSession({ runner: blocked, container, selection, cwd: '/w', log: () => {}, diagnostics: { ...diagnosticsOff, mainThreadChecker: true }, launchEnvironment: { DYLD_INSERT_LIBRARIES: '/k.dylib' } })).rejects.toThrow('Main Thread Checker');
	await expect(d.prepareSimulatorSession({ runner: blocked, container, selection, cwd: '/w', log: () => {}, launchEnvironment: { 'bad name': 'x' } })).rejects.toThrow('is not a variable name');
	expect(blocked.calls).toEqual([]);
});

test('conflicting sanitizers stop before the build', async () => {
	const runner = fakeRunner();
	await expect(d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log: () => {}, diagnostics: { ...diagnosticsOff, addressSanitizer: true, threadSanitizer: true } })).rejects.toThrow(/cannot run together/);
	expect(runner.calls).toEqual([]);
});

test('the build arguments SweetPad derives are rebuilt the same way', () => {
	expect(d.sweetpadBuildArgs({ args: ['-quiet', '-derivedDataPath', '/old', '-j', '4'], derivedDataPath: '/dd', allowProvisioningUpdates: undefined })).toEqual(['-quiet', '-j', '4', '-derivedDataPath', '/dd', '-allowProvisioningUpdates']);
	expect(d.sweetpadBuildArgs({ args: undefined, derivedDataPath: undefined, allowProvisioningUpdates: false })).toEqual([]);
	expect(d.sweetpadBuildArgs({ args: ['-allowProvisioningUpdates'], derivedDataPath: undefined, allowProvisioningUpdates: true })).toEqual(['-allowProvisioningUpdates']);
});

const REFUSED = { code: 2, stdout: '', stderr: 'An error was encountered processing the command (domain=IXErrorDomain, code=2):\nSimulator device failed to install the application.\nFailed to locate promise.' };
const installs = (answers: any[]) => {
	const left = [...answers];
	return fakeRunner({ capture: (args: string[]) => (args[1] === 'install' ? left.shift() : undefined) });
};
const session = (runner: any, log = (_: string) => {}) => d.prepareSimulatorSession({ runner, container, selection, cwd: '/w', log, installDelayMs: 1 });

test("an install the simulator's own service refuses for a moment is tried again", async () => {
	const runner = installs([REFUSED, REFUSED, { code: 0, stdout: '', stderr: '' }]);
	expect((await session(runner)).pid).toBe(45898);
	expect(runner.calls.filter(call => call.args[1] === 'install').length).toBe(3);
});

test('an install that keeps failing, or fails for the app itself, is an error', async () => {
	const stuck = installs([REFUSED, REFUSED, REFUSED, REFUSED]);
	await expect(session(stuck)).rejects.toThrow('Could not install Probe');
	expect(stuck.calls.filter(call => call.args[1] === 'install').length).toBe(3);

	const broken = installs([{ code: 22, stdout: '', stderr: 'domain=IXErrorDomain, code=13: Missing bundle ID.' }]);
	await expect(session(broken)).rejects.toThrow('Missing bundle ID');
	expect(broken.calls.filter(call => call.args[1] === 'install').length).toBe(1);
});

test('a device session repeats the build arguments when they hold a key SweetPad does not know', () => {
	const input = { selection: { scheme: 'S', configuration: 'Debug', destination: { id: 'U', type: 'iOSDevice' } }, container: { kind: 'project', path: '/w/A.xcodeproj' }, cwd: '/w', diagnostics: require('../lib/diagnostics').fromSettings(() => undefined), sourceMap: [], buildArgs: ['-allowProvisioningUpdates', '-authenticationKeyPath', '/k'] };
	expect(d.deviceSessionConfig(input)).not.toHaveProperty('xcodebuildArgs');
	expect(d.deviceSessionConfig({ ...input, ownArgs: true }).xcodebuildArgs).toEqual(input.buildArgs);
});
