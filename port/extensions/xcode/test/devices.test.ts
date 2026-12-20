import { expect, test } from 'bun:test';
const d = require('../lib/devices');

// Shape of `devicectl list devices --json-output`; written by hand: no physical device was touched while recording fixtures.
const sample = JSON.stringify({ result: { devices: [
	{ identifier: 'ID-1', deviceProperties: { name: 'Test Phone' }, hardwareProperties: { platform: 'iOS', marketingName: 'iPhone', udid: 'UD-1' }, connectionProperties: { pairingState: 'unpaired' } },
	{ identifier: 'ID-2', deviceProperties: { name: 'Paired Phone' }, hardwareProperties: { platform: 'iOS', udid: 'UD-2' }, connectionProperties: { pairingState: 'paired' } },
	{ identifier: 'ID-3', hardwareProperties: {} },
] } });

test('parses devices defensively', () => {
	expect(d.parseDevices(sample)).toEqual([
		{ id: 'ID-1', name: 'Test Phone', platform: 'iOS', pairingState: 'unpaired' },
		{ id: 'ID-2', name: 'Paired Phone', platform: 'iOS', pairingState: 'paired' },
		{ id: 'ID-3', name: 'ID-3', platform: '', pairingState: 'unknown' },
	]);
	expect(() => d.parseDevices('nope')).toThrow(/devicectl/);
});

test('arguments', () => {
	expect(d.listArgs('/t/o.json')).toEqual(['devicectl', 'list', 'devices', '--json-output', '/t/o.json', '--quiet']);
	expect(d.pairArgs('ID-1')).toEqual(['devicectl', 'manage', 'pair', '--device', 'ID-1']);
});
