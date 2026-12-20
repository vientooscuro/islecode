import { expect, test } from 'bun:test';

const caps = require('../lib/capabilities');
const { parse, serialize, toJs } = require('../lib/xmlplist');

const empty = () => parse(serialize({ root: { t: 'dict', entries: [] } }));

test('capabilities of the common kinds, with where each is stored', () => {
	expect(caps.CAPABILITIES.map((c: any) => [c.id, c.file])).toEqual([
		['push', 'entitlements'], ['appGroups', 'entitlements'], ['associatedDomains', 'entitlements'], ['keychain', 'entitlements'],
		['backgroundModes', 'info'], ['icloudKit', 'entitlements'], ['icloudDocuments', 'entitlements'],
	]);
});

test('push, app groups, associated domains and keychain sharing write their entitlement', () => {
	const ent = empty();
	caps.apply({ entitlements: ent }, 'push', true, []);
	caps.apply({ entitlements: ent }, 'appGroups', true, ['group.dev.rscode.app']);
	caps.apply({ entitlements: ent }, 'associatedDomains', true, ['applinks:example.com', 'webcredentials:example.com']);
	caps.apply({ entitlements: ent }, 'keychain', true, ['$(AppIdentifierPrefix)dev.rscode.app']);
	expect(toJs(ent.root)).toEqual({
		'aps-environment': 'development',
		'com.apple.security.application-groups': ['group.dev.rscode.app'],
		'com.apple.developer.associated-domains': ['applinks:example.com', 'webcredentials:example.com'],
		'keychain-access-groups': ['$(AppIdentifierPrefix)dev.rscode.app'],
	});
	expect(caps.read({ entitlements: ent }).filter((c: any) => c.enabled).map((c: any) => c.id)).toEqual(['push', 'appGroups', 'associatedDomains', 'keychain']);
	caps.apply({ entitlements: ent }, 'appGroups', false, []);
	expect(toJs(ent.root)['com.apple.security.application-groups']).toBeUndefined();
});

test('background modes go to Info.plist, and only known modes', () => {
	const info = empty();
	caps.apply({ info }, 'backgroundModes', true, ['remote-notification', 'fetch']);
	expect(toJs(info.root)).toEqual({ UIBackgroundModes: ['remote-notification', 'fetch'] });
	expect(() => caps.apply({ info }, 'backgroundModes', true, ['rm -rf'])).toThrow(/background mode/);
});

test('iCloud: services and containers stay together', () => {
	const ent = empty();
	caps.apply({ entitlements: ent }, 'icloudKit', true, ['iCloud.dev.rscode.app']);
	caps.apply({ entitlements: ent }, 'icloudDocuments', true, ['iCloud.dev.rscode.app']);
	expect(toJs(ent.root)).toEqual({
		'com.apple.developer.icloud-container-identifiers': ['iCloud.dev.rscode.app'],
		'com.apple.developer.icloud-services': ['CloudKit', 'CloudDocuments'],
		'com.apple.developer.ubiquity-container-identifiers': ['iCloud.dev.rscode.app'],
	});
	caps.apply({ entitlements: ent }, 'icloudKit', false, []);
	expect(toJs(ent.root)['com.apple.developer.icloud-services']).toEqual(['CloudDocuments']);
	caps.apply({ entitlements: ent }, 'icloudDocuments', false, []);
	expect(toJs(ent.root)).toEqual({});
});

test('values that do not fit the kind are refused', () => {
	const ent = empty();
	expect(() => caps.apply({ entitlements: ent }, 'appGroups', true, ['not-a-group'])).toThrow(/group/);
	expect(() => caps.apply({ entitlements: ent }, 'associatedDomains', true, ['example.com'])).toThrow(/domain/);
	expect(() => caps.apply({ entitlements: ent }, 'nope', true, [])).toThrow(/Unknown/);
	expect(() => caps.apply({}, 'push', true, [])).toThrow(/entitlements/);
});
