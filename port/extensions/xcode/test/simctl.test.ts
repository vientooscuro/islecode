import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const s = require('../lib/simctl');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

test('lists available simulators with platform and runtime', () => {
	expect(s.parseDevices(fixture('simctl-devices.json'))).toEqual([{ udid: '00000000-0000-0000-0000-00000000AAAA', name: 'rscode-xcode-dev', state: 'Booted', runtime: 'iOS 27.3', platform: 'iOS' }]);
});

test('runtime names', () => {
	expect(s.runtimeName('com.apple.CoreSimulator.SimRuntime.xrOS-2-0')).toEqual({ platform: 'visionOS', label: 'visionOS 2.0' });
	expect(s.runtimeName('com.apple.CoreSimulator.SimRuntime.watchOS-11-2').label).toBe('watchOS 11.2');
});

test('reads the pid of a launch', () => {
	expect(s.parseLaunch(fixture('simctl-launch.txt'))).toEqual({ bundleId: 'dev.example.Probe', pid: 45898 });
});

test('a failed launch is an error with the tool message', () => {
	expect(() => s.parseLaunch(fixture('simctl-launch-failed.txt'))).toThrow(/failed to launch no.such.bundle/);
});

test('arguments', () => {
	expect(s.launchArgs('U', 'b.id', ['--x'])).toEqual(['simctl', 'launch', '--wait-for-debugger', '--terminate-running-process', 'U', 'b.id', '--x']);
	expect(s.installArgs('U', '/a.app')).toEqual(['simctl', 'install', 'U', '/a.app']);
	expect(s.bootArgs('U')).toEqual(['simctl', 'boot', 'U']);
});

test('destination of a device', () => {
	expect(s.toDestination({ udid: 'U', name: 'N', platform: 'iOS' })).toEqual({ id: 'U', type: 'iOSSimulator', name: 'N' });
	expect(s.toDestination({ udid: 'U', name: 'N', platform: 'visionOS' }).type).toBe('visionOSSimulator');
});
