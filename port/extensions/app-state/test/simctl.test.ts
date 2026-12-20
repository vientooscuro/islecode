// simctl output parsed from recorded fixtures, and the defaults arguments App State runs inside the simulator.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const simctl = require('../lib/simctl');
const plist = require('../lib/plist');
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const U = '11111111-2222-3333-4444-555555555555';

test('the booted devices of simctl list devices booted -j, sorted by name, with their runtime and data folder', () => {
	expect(simctl.parseDevices(JSON.parse(fixture('devices.json')))).toEqual([
		{ udid: '77777777-2222-3333-4444-555555555555', name: 'iPad Air', runtime: 'iOS 18.4', dataPath: '/Users/dev/Library/Developer/CoreSimulator/Devices/77777777-2222-3333-4444-555555555555/data' },
		{ udid: U, name: 'iPhone 16 Pro', runtime: 'iOS 26.4', dataPath: `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data` },
	]);
	expect(simctl.runtimeName('com.apple.CoreSimulator.SimRuntime.xrOS-2-0')).toBe('visionOS 2.0');
	expect(simctl.parseDevices({})).toEqual([]);
});

test('the user apps of simctl listapps with their data and app group containers as paths', () => {
	const apps = simctl.parseApps(JSON.parse(fixture('listapps.json')));
	expect(apps.map((app: any) => app.bundleId)).toEqual(['dev.example.alpha', 'dev.example.probe']);
	const probe = apps[1];
	expect(probe).toEqual({
		bundleId: 'dev.example.probe', name: 'Probe', executable: 'Probe App', version: '2.1',
		path: `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data/Containers/Bundle/Application/B0B0B0B0-0000-0000-0000-000000000000/Probe App.app`,
		data: `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data/Containers/Data/Application/D0D0D0D0-0000-0000-0000-000000000000`,
		groups: [
			{ id: 'group.dev.example.a', path: `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data/Containers/Shared/AppGroup/F0F0F0F0-0000-0000-0000-000000000000` },
			{ id: 'group.dev.example.shared', path: `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data/Containers/Shared/AppGroup/E0E0E0E0-0000-0000-0000-000000000000` },
		],
	});
	expect(apps[0].groups).toEqual([]);
});

test('Simctl.apps converts listapps output with plutil from stdin, never through a shell', async () => {
	const calls: any[] = [];
	const fake = async (file: string, args: string[], options: any) => {
		calls.push([file, args, options?.input]);
		if (file === 'xcrun') return { code: 0, stdout: '{ "dev.example.probe" = { ApplicationType = User; }; }', stderr: '' };
		return { code: 0, stdout: fixture('listapps.json'), stderr: '' };
	};
	const apps = await new simctl.Simctl(fake).apps(U);
	expect(apps).toHaveLength(2);
	expect(calls[0]).toEqual(['xcrun', ['simctl', 'listapps', U], undefined]);
	expect(calls[1]).toEqual(['plutil', ['-convert', 'json', '-o', '-', '-'], '{ "dev.example.probe" = { ApplicationType = User; }; }']);
	const failing = new simctl.Simctl(async () => ({ code: 1, stdout: '', stderr: 'Invalid device: nope\n' }));
	await expect(failing.apps('nope')).rejects.toThrow('Invalid device: nope');
	await expect(failing.terminate(U, 'dev.example.probe')).rejects.toThrow('Invalid device: nope');
	const stopped = new simctl.Simctl(async () => ({ code: 3, stderr: 'found nothing to terminate' }));
	expect(await stopped.terminate(U, 'dev.example.probe')).toBe(false);
	const timeout = new simctl.Simctl(async () => ({ code: null, timedOut: true, stderr: 'No such process' }));
	await expect(timeout.terminate(U, 'dev.example.probe')).rejects.toThrow('Timed out');
});

test('defaults write addresses the preferences file by path and takes the value as one exact plist element', () => {
	const path = '/data/Containers/Data/Application/D0/Library/Preferences/dev.example.probe.plist';
	const value = plist.toXml({ t: 'string', v: 'it\'s <"quoted"> & $(not run) `either`' });
	expect(simctl.defaultsWriteArgs(U, path, 'a key; rm -rf /', value)).toEqual([
		'simctl', 'spawn', U, 'defaults', 'write', '/data/Containers/Data/Application/D0/Library/Preferences/dev.example.probe', 'a key; rm -rf /',
		'<string>it\'s &lt;"quoted"&gt; &amp; $(not run) `either`</string>',
	]);
	expect(simctl.defaultsWriteArgs(U, path, 'n', plist.toXml({ t: 'integer', v: '-9223372036854775808' })).at(-1)).toBe('<integer>-9223372036854775808</integer>');
	expect(simctl.defaultsWriteArgs(U, path, 'd', plist.toXml({ t: 'date', v: '2026-01-31T12:00:00Z' })).at(-1)).toBe('<date>2026-01-31T12:00:00Z</date>');
	expect(simctl.defaultsWriteArgs(U, path, 'b', plist.toXml({ t: 'data', v: '3q2+7w==' })).at(-1)).toBe('<data>3q2+7w==</data>');
	expect(() => simctl.defaultsWriteArgs(U, path, '-string', '<string>x</string>')).toThrow('starts with "-"');
	expect(() => simctl.defaultsWriteArgs(U, path, '', '<string>x</string>')).toThrow('cannot be empty');
	expect(simctl.defaultsDeleteArgs(U, path, 'k')).toEqual(['simctl', 'spawn', U, 'defaults', 'delete', path.slice(0, -6), 'k']);
	expect(simctl.defaultsDeleteArgs(U, path)).toEqual(['simctl', 'spawn', U, 'defaults', 'delete', path.slice(0, -6)]);
	expect(simctl.defaultsExportArgs(U, path)).toEqual(['simctl', 'spawn', U, 'defaults', 'export', path.slice(0, -6), '-']);
	expect(simctl.defaultsImportArgs(U, path, '/snap/x.plist')).toEqual(['simctl', 'spawn', U, 'defaults', 'import', path.slice(0, -6), '/snap/x.plist']);
});
