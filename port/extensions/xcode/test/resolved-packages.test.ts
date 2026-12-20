import { expect, test } from 'bun:test';

const { readPins, resolvedPackages } = require('../lib/resolved-packages');

const remote = { id: 'SDK', kind: 'remote', name: 'Kit', location: 'git@example.org:owner/Kit.git', requirement: 'From 1.0', products: [{ name: 'KitUI', targets: ['App'] }] };
const local = { id: 'LOCAL', kind: 'local', name: 'Helpers', location: 'Packages/Helpers', products: [] };
const other = { kind: 'other', name: 'Other Products', products: [] };

test('v3 joins pins across transports, preserves local packages and lists each transitive dependency once', () => {
	const dependency = { identity: 'widget', location: 'https://example.org/Widget.git', state: { branch: 'main', revision: 'abcdef1234' } };
	const text = JSON.stringify({ version: 3, pins: [
		dependency,
		{ identity: 'kit', location: 'https://example.org/kit', state: { version: '1.2.0', revision: 'abcd1234' } },
		{ identity: 'helpers', location: 'https://example.org/Helpers', state: { version: '2.0.0' } },
		dependency,
	] });
	expect(resolvedPackages([other, remote, local], readPins(text))).toEqual([
		local,
		{ ...remote, identity: 'kit', revision: 'abcd1234', version: '1.2.0' },
		{ id: 'pin:widget', identity: 'widget', revision: 'abcdef1234', kind: 'resolved', name: 'Widget', location: dependency.location, version: 'main', products: [] },
		other,
	]);
	expect(remote).not.toHaveProperty('version');
});

test('v1 matches repositoryURL separately from the manifest name', () => {
	const text = JSON.stringify({ version: 1, object: { pins: [{ package: 'KitSDK', repositoryURL: 'https://example.org/Kit.git/', state: { revision: '1234567890' } }] } });
	expect(resolvedPackages([remote], readPins(text))).toEqual([{ ...remote, identity: 'kit', revision: '1234567890', name: 'KitSDK', version: '1234567' }]);
});

test('v2 retains registry identities and skips invalid pins', () => {
	const text = JSON.stringify({ version: 2, pins: [null, {}, { identity: 'missing', state: { version: 42 } }, { identity: 'org.kit', kind: 'registry', location: '', state: { version: '2.0.0' } }] });
	expect(resolvedPackages([], readPins(text))).toEqual([{ id: 'pin:org.kit', identity: 'org.kit', revision: '', kind: 'resolved', name: 'org.kit', location: '', version: '2.0.0', products: [] }]);
});

test('missing or incomplete lockfiles leave project dependencies available', () => {
	for (const text of [undefined, '{', 'null', '{"version":3,"pins":{}}']) {
		expect(resolvedPackages([remote], readPins(text))).toEqual([remote]);
	}
});
