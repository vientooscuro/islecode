'use strict';
// The capabilities of the common kinds as the entitlements and Info.plist keys they are stored in.
const { dictGet, dictSet, dictRemove, toJs } = require('./xmlplist');

const BACKGROUND_MODES = new Set(['audio', 'location', 'voip', 'external-accessory', 'bluetooth-central', 'bluetooth-peripheral', 'fetch', 'remote-notification', 'processing', 'nearby-interaction']);
const ICLOUD = 'com.apple.developer.icloud-container-identifiers';
const SERVICES = 'com.apple.developer.icloud-services';
const UBIQUITY = 'com.apple.developer.ubiquity-container-identifiers';

const CAPABILITIES = [
	{ id: 'push', label: 'Push Notifications', file: 'entitlements', key: 'aps-environment', kind: 'flag' },
	{ id: 'appGroups', label: 'App Groups', file: 'entitlements', key: 'com.apple.security.application-groups', kind: 'list', check: value => /^group\.[A-Za-z0-9.-]+$/.test(value), expects: 'an app group like group.com.example.app' },
	{ id: 'associatedDomains', label: 'Associated Domains', file: 'entitlements', key: 'com.apple.developer.associated-domains', kind: 'list', check: value => /^(applinks|webcredentials|activitycontinuation|appclips):[A-Za-z0-9.*-]+(\?mode=[a-z]+)?$/.test(value), expects: 'a domain like applinks:example.com' },
	{ id: 'keychain', label: 'Keychain Sharing', file: 'entitlements', key: 'keychain-access-groups', kind: 'list', check: value => /^[A-Za-z0-9.$()_-]+$/.test(value), expects: 'a keychain group like $(AppIdentifierPrefix)com.example.app' },
	{ id: 'backgroundModes', label: 'Background Modes', file: 'info', key: 'UIBackgroundModes', kind: 'list', check: value => BACKGROUND_MODES.has(value), expects: `a background mode (${[...BACKGROUND_MODES].join(', ')})`, options: [...BACKGROUND_MODES] },
	{ id: 'icloudKit', label: 'iCloud (CloudKit)', file: 'entitlements', kind: 'icloud', service: 'CloudKit' },
	{ id: 'icloudDocuments', label: 'iCloud (Documents)', file: 'entitlements', kind: 'icloud', service: 'CloudDocuments' },
];

const strings = node => (node?.t === 'array' ? node.items.filter(item => item.t === 'string').map(item => item.v) : []);
const list = values => ({ t: 'array', items: values.map(v => ({ t: 'string', v })) });

function root(docs, spec) {
	const doc = spec.file === 'info' ? docs.info : docs.entitlements;
	if (!doc) {
		throw new Error(spec.file === 'info' ? 'This target has no Info.plist file; its Info.plist keys are build settings.' : 'This target has no entitlements file.');
	}
	return doc.root;
}

function read(docs) {
	return CAPABILITIES.map(spec => {
		const dict = (spec.file === 'info' ? docs.info : docs.entitlements)?.root;
		if (!dict) {
			return { id: spec.id, label: spec.label, enabled: false, values: [], file: spec.file, options: spec.options, expects: spec.expects };
		}
		if (spec.kind === 'icloud') {
			const enabled = strings(dictGet(dict, SERVICES)).includes(spec.service);
			return { id: spec.id, label: spec.label, enabled, values: enabled ? strings(dictGet(dict, ICLOUD)) : [], file: spec.file, expects: 'a container like iCloud.com.example.app' };
		}
		const node = dictGet(dict, spec.key);
		return { id: spec.id, label: spec.label, enabled: node !== undefined, values: strings(node), file: spec.file, options: spec.options, expects: spec.expects, flag: spec.kind === 'flag' };
	});
}

function apply(docs, id, enabled, values) {
	const spec = CAPABILITIES.find(entry => entry.id === id);
	if (!spec) {
		throw new Error(`Unknown capability ${id}.`);
	}
	const dict = root(docs, spec);
	if (spec.kind === 'icloud') {
		for (const value of enabled ? values : []) {
			if (!/^iCloud\.[A-Za-z0-9.-]+$/.test(value)) {
				throw new Error(`"${value}" is not an iCloud container like iCloud.com.example.app.`);
			}
		}
		const services = strings(dictGet(dict, SERVICES)).filter(service => service !== spec.service);
		const containers = enabled ? values : strings(dictGet(dict, ICLOUD));
		if (enabled) {
			services.push(spec.service);
		}
		for (const key of [SERVICES, ICLOUD, UBIQUITY]) {
			dictRemove(dict, key);
		}
		if (services.length > 0) {
			dictSet(dict, ICLOUD, list(containers));
			dictSet(dict, SERVICES, list(services));
			if (services.includes('CloudDocuments')) {
				dictSet(dict, UBIQUITY, list(containers));
			}
		}
		return;
	}
	if (!enabled) {
		dictRemove(dict, spec.key);
	} else if (spec.kind === 'flag') {
		dictSet(dict, spec.key, { t: 'string', v: 'development' });
	} else {
		for (const value of values) {
			if (!spec.check(value)) {
				throw new Error(`"${value}" is not ${spec.expects}.`);
			}
		}
		dictSet(dict, spec.key, list(values));
	}
}

module.exports = { CAPABILITIES, read, apply, toJs };
