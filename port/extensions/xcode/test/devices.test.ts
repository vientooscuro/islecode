import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const d = require('../lib/devices');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

// Shape of `devicectl list devices --json-output` (jsonVersion 6), reduced to the fields read and scrubbed of every
// real name and id. The list also holds the simulators, with visibilityClass "simulators".
test('parses physical devices and skips simulators', () => {
	const found = d.parseDevices(fixture('devicectl-list.json'));
	expect(found.map((device: any) => device.name)).toEqual(['Test Phone', 'Offline Phone', 'Unpaired Phone', 'Test Watch']);
	expect(found[0]).toEqual({
		id: '00000000-0000-0000-0000-000000000001',
		udid: '00000000-0000000000000001',
		name: 'Test Phone',
		platform: 'iOS',
		model: 'iPhone',
		osVersion: '27.3',
		pairingState: 'paired',
		connection: 'connected',
		transport: 'wired',
		developerMode: 'enabled',
	});
});

test('degrades when fields are missing', () => {
	const sample = JSON.stringify({ result: { devices: [{ identifier: 'ID-3', hardwareProperties: {} }] } });
	expect(d.parseDevices(sample)).toEqual([{ id: 'ID-3', udid: undefined, name: 'ID-3', platform: '', model: '', osVersion: '', pairingState: 'unknown', connection: 'unknown', transport: '', developerMode: '' }]);
	expect(() => d.parseDevices('nope')).toThrow(/devicectl/);
});

test('reads the newer properties dictionary when the deprecated fields are gone', () => {
	const sample = JSON.stringify({ result: { devices: [{ identifier: 'ID-9', properties: { connection: { pairingState: 'paired', state: 'connected', transportType: 'wired' }, hardware: { platform: 'iOS', udid: 'U-9', marketingName: 'iPad' }, software: { osVersionNumber: { major: 27, minor: 1, patch: 0 } }, state: { name: 'New Pad', developerModeStatus: 'enabled' } } }] } });
	expect(d.parseDevices(sample)[0]).toMatchObject({ id: 'ID-9', udid: 'U-9', name: 'New Pad', model: 'iPad', osVersion: '27.1.0', connection: 'connected', transport: 'wired' });
});

test('a destination is the UDID xcodebuild takes, typed by platform', () => {
	const [phone, , , watch] = d.parseDevices(fixture('devicectl-list.json'));
	expect(d.toDestination(phone)).toEqual({ id: '00000000-0000000000000001', type: 'iOSDevice', name: 'Test Phone' });
	expect(d.toDestination(watch).type).toBe('watchOSDevice');
	expect(d.toDestination({ id: 'CORE', platform: 'visionOS', name: 'V' }).type).toBe('visionOSDevice');
	expect(d.toDestination({ id: 'CORE', platform: 'iOS', name: 'N' }).id).toBe('CORE');
	expect(d.toDestination({ id: 'CORE', platform: '', name: 'Unknown' })).toBeUndefined();
});

test('what a device needs before it can run an app is named', () => {
	const [phone, offline, unpaired] = d.parseDevices(fixture('devicectl-list.json'));
	expect(d.readiness(phone)).toEqual({ ready: true, note: 'Connected' });
	expect(d.readiness(offline)).toEqual({ ready: false, note: 'Not connected' });
	expect(d.readiness(unpaired)).toEqual({ ready: false, note: 'Not paired. Use Pair Device' });
	expect(d.readiness({ pairingState: 'paired', connection: 'disconnected', developerMode: 'disabled' })).toEqual({ ready: false, note: 'Developer Mode is off' });
	expect(d.readiness({ pairingState: 'paired', connection: 'disconnected', developerMode: 'enabled' })).toEqual({ ready: true, note: 'Available over the network' });
});

test('arguments', () => {
	expect(d.listArgs('/t/o.json')).toEqual(['devicectl', 'list', 'devices', '--json-output', '/t/o.json', '--quiet', '--timeout', '10']);
	expect(d.pairArgs('ID-1')).toEqual(['devicectl', 'manage', 'pair', '--device', 'ID-1']);
});
