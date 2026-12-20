import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const d = require('../lib/debug');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');
const selection = { scheme: 'Probe', configuration: 'Debug', destination: { id: 'U', type: 'iOSSimulator', name: 'Phone' } };
const container = { kind: 'project', path: '/w/Probe.xcodeproj' };

function fakeRunner(overrides: Record<string, any> = {}) {
	const calls: { file: string; args: string[] }[] = [];
	return {
		calls,
		stream: async (file: string, args: string[]) => {
			calls.push({ file, args });
			return overrides.stream ?? { code: 0 };
		},
		capture: async (file: string, args: string[]) => {
			calls.push({ file, args });
			if (args.includes('-showBuildSettings')) return { code: 0, stdout: fixture('xcodebuild-showbuildsettings.json'), stderr: '' };
			if (args[1] === 'launch') return { code: 0, stdout: fixture('simctl-launch.txt'), stderr: '' };
			return overrides.capture?.(args) ?? { code: 0, stdout: '', stderr: '' };
		},
	};
}

test('route choice is one function and defaults to lldb-dap on a simulator', () => {
	expect(d.chooseDebugRoute({ destination: { id: 'U', type: 'iOSSimulator' } })).toBe('lldb-dap-simulator');
	expect(d.chooseDebugRoute({ destination: { id: 'D', type: 'iOSDevice' } })).toBe('unsupported');
	expect(d.chooseDebugRoute({ destination: { id: 'M', type: 'macOS' } })).toBe('unsupported');
});

test('builds, installs, launches paused and returns an lldb-dap attach configuration', async () => {
	const runner = fakeRunner();
	const config = await d.prepareSimulatorSession({ runner, container, selection, adapterPath: '/x/lldb-dap', cwd: '/w', log: () => {} });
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
	expect(d.dynamicConfigurations()).toEqual([{ type: 'rscode-xcode', request: 'launch', name: 'Xcode: Run on Simulator and Debug' }]);
});
