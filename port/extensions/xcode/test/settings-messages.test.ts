import { expect, test } from 'bun:test';

const { validate } = require('../lib/settings-messages');

test('known messages are rebuilt from their fields; extra fields are dropped', () => {
	expect(validate({ type: 'setField', id: 'bundleId', value: 'a.b', extra: 1 })).toEqual({ type: 'setField', id: 'bundleId', value: 'a.b' });
	expect(validate({ type: 'ready' })).toEqual({ type: 'ready' });
	expect(validate({ type: 'setBuildSetting', key: 'SWIFT_VERSION', value: '6', level: 'target', configuration: null })).toEqual({ type: 'setBuildSetting', key: 'SWIFT_VERSION', value: '6', level: 'target', configuration: null });
	expect(validate({ type: 'addPackage', url: 'https://a/b.git', requirement: { kind: 'from', version: '1.0.0' }, products: ['B'], targets: ['App'] })).toMatchObject({ type: 'addPackage', products: ['B'] });
});

test('unknown types, wrong shapes and prototype tricks are refused', () => {
	for (const bad of [null, 'x', [], { type: 'nope' }, { type: '__proto__' }, { type: 'constructor' }, { type: 'setField', id: 1, value: 'x' }, { type: 'setField', id: 'bundleId' },
		{ type: 'setBuildSetting', key: 'A', value: 'b', level: 'galaxy', configuration: null }, { type: 'setBuildSetting', key: 'A', value: 'b', level: 'target', configuration: 5 },
		{ type: 'addPackage', url: 'u', requirement: 'x', products: 'B', targets: [] }, { type: 'removePackage', package: 5 }]) {
		expect(validate(bad)).toBeUndefined();
	}
});
