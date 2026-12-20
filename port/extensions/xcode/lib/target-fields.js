'use strict';
// The common settings of a target (name, bundle id, version, deployment target, devices, team, signing) as the build
// settings they are stored in, what each accepts, and which keys the Build Settings tab may write.
const { layers, effective } = require('./build-settings');

const DEPLOYMENT = { iphoneos: 'IPHONEOS', macosx: 'MACOSX', appletvos: 'TVOS', watchos: 'WATCHOS', xros: 'XROS' };
const VERSION = /^\d+(\.\d+){0,2}$/;
const CATALYST = 'SUPPORTS_MACCATALYST';
const FAMILY = 'TARGETED_DEVICE_FAMILY';
const MAC_FAMILY = 'TARGETED_DEVICE_FAMILY[sdk=macosx*]';
const FAMILY_LIST = /^\d+(?:\s*,\s*\d+)*$/;
const IOS_SDK = /^iphone(os|simulator)[\d.]*$/;
const CATALYST_OPTIONS = [{ value: 'YES', label: 'On' }, { value: 'NO', label: 'Off' }];
const INTERFACES = [{ value: '2', label: 'Scale to Match iPad' }, { value: '6', label: 'Optimize for Mac' }];

const FIELDS = [
	{ id: 'displayName', label: 'Display Name', key: 'INFOPLIST_KEY_CFBundleDisplayName' },
	{ id: 'bundleId', label: 'Bundle Identifier', key: 'PRODUCT_BUNDLE_IDENTIFIER' },
	{ id: 'version', label: 'Version', key: 'MARKETING_VERSION' },
	{ id: 'build', label: 'Build', key: 'CURRENT_PROJECT_VERSION' },
	{ id: 'deployment', label: 'Deployment Target', key: undefined },
	{ id: 'devices', label: 'Devices', key: FAMILY, options: [{ value: '1', label: 'iPhone' }, { value: '2', label: 'iPad' }, { value: '1,2', label: 'iPhone and iPad' }] },
	{ id: 'team', label: 'Team', key: 'DEVELOPMENT_TEAM' },
	{ id: 'signingStyle', label: 'Signing', key: 'CODE_SIGN_STYLE', options: [{ value: 'Automatic', label: 'Automatic' }, { value: 'Manual', label: 'Manual' }] },
	{ id: 'profile', label: 'Provisioning Profile', key: 'PROVISIONING_PROFILE_SPECIFIER' },
];

function deploymentKey(values) {
	const sdk = values.get('SDKROOT')?.value;
	const known = DEPLOYMENT[sdk];
	if (known) {
		return `${known}_DEPLOYMENT_TARGET`;
	}
	const present = Object.values(DEPLOYMENT).find(prefix => values.has(`${prefix}_DEPLOYMENT_TARGET`));
	return `${present ?? 'IPHONEOS'}_DEPLOYMENT_TARGET`;
}

function summarize(field, entries) {
	const perConfiguration = Object.fromEntries(entries.map(({ name, value }) => [name, value ?? '']));
	const distinct = new Set(Object.values(perConfiguration));
	const sources = Object.fromEntries(entries.map(({ name, source }) => [name, source]));
	return { ...field, perConfiguration, sources, mixed: distinct.size > 1, value: distinct.size === 1 ? [...distinct][0] : '' };
}

// Follow only a plain inherited assignment. More complex substitutions need the build system.
function setting(stack, ...keys) {
	for (let i = stack.length - 1; i >= 0; i--) {
		for (const key of keys) {
			if (!stack[i].settings.has(key)) continue;
			const raw = stack[i].settings.get(key);
			const value = (Array.isArray(raw) ? raw.join(' ') : String(raw)).trim();
			if (value !== '$(inherited)' && value !== '${inherited}') return { key, value, source: stack[i].source };
		}
	}
	return { value: '' };
}

// A literal configuration selector can rule out an assignment. Patterns may still match.
function mayApply(key, name) {
	const config = key.match(/\[config=([A-Za-z0-9_. -]+)\]/)?.[1];
	return !config || config === name;
}

function isIOS({ name, stack, values }) {
	// General writes all configurations. A conditional SDK can make a seemingly iOS target a different platform.
	for (const [key, { value }] of values) {
		if (!/^(SDKROOT|SUPPORTED_PLATFORMS)\[/.test(key) || !mayApply(key, name)) continue;
		const platforms = key.startsWith('SDKROOT[') ? [value] : value.trim().split(/\s+/);
		if (!platforms.every(platform => IOS_SDK.test(platform))) return false;
	}
	const sdk = setting(stack, 'SDKROOT').value;
	const platforms = setting(stack, 'SUPPORTED_PLATFORMS').value;
	if (platforms && !/\biphone(os|simulator)\b/.test(platforms)) return false;
	if (sdk && sdk !== 'auto') return IOS_SDK.test(sdk);
	if (platforms) return !/\bmacosx\b/.test(platforms);
	return values.has('IPHONEOS_DEPLOYMENT_TARGET') && !Object.values(DEPLOYMENT).some(os => os !== 'IPHONEOS' && values.has(os + '_DEPLOYMENT_TARGET'));
}

function catalystField(configs, id, label, key, options) {
	const base = key === CATALYST ? CATALYST : FAMILY;
	const entries = configs.map(({ name, stack, values }) => {
		const candidates = [...values.keys()].filter(k => k.startsWith(base + '[') && k !== key &&
			mayApply(k, name) && !(key === MAC_FAMILY && k.includes('[sdk=iphone')));
		if (candidates.length) {
			const [candidate] = candidates;
			const { value, source } = values.get(candidate);
			const config = '[config=' + name + ']';
			const exact = candidate === base + config || (key === MAC_FAMILY &&
				(candidate === MAC_FAMILY + config || candidate === FAMILY + config + '[sdk=macosx*]'));
			// Leave ambiguous, architecture-specific or wildcard values unresolved until Xcode evaluates them.
			return { name, key: candidate, source, value: candidates.length === 1 && exact ? value : '', conditional: true };
		}
		const entry = key === CATALYST ? setting(stack, CATALYST) : setting(stack, MAC_FAMILY, FAMILY);
		// Xcode filters device families per platform. A universal list containing 6 requests the Mac idiom.
		if (key === MAC_FAMILY && FAMILY_LIST.test(entry.value)) {
			const families = entry.value.split(/\s*,\s*/);
			if (families.includes('6')) entry.value = '6';
			else if (families.includes('2')) entry.value = '2';
		}
		return { name, ...entry, override: entry.source === 'target' && entry.key === key };
	});
	const field = summarize({ id, label, key, options }, entries);
	field.inherited = !entries.some(entry => entry.override);
	field.mixed ||= !field.inherited && entries.some(entry => !entry.override);
	const source = entries.find(entry => entry.conditional) ?? entries.find(entry => entry.source);
	field.sourceKey = source?.key;
	field.sourceConfig = source?.name;
	const known = value => key === MAC_FAMILY ? FAMILY_LIST.test(value) : options.some(option => option.value === value);
	if (source?.conditional || entries.some(entry => entry.value && !known(entry.value))) {
		field.readOnly = 'Review custom or conditional values in Build Settings.';
	}
	return field;
}

/** Each common field of `target`, with its effective value per configuration; `mixed` when the configurations differ. */
function readFields(project, target, xcconfigs) {
	const configs = project.configurations(target.id).map(({ name }) => {
		const stack = layers(project, target.id, name, xcconfigs);
		return { name, stack, values: effective(stack) };
	});
	const key = deploymentKey(configs[0]?.values ?? new Map());
	const fields = FIELDS.map(field => {
		const fieldKey = field.key ?? key;
		return summarize({ ...field, key: fieldKey }, configs.map(({ name, values }) => ({ name, ...values.get(fieldKey) })));
	});
	if (target.isa !== 'PBXNativeTarget' || target.productType !== 'com.apple.product-type.application' || !configs.length || !configs.every(isIOS)) return fields;

	const devices = fields.find(field => field.id === 'devices');
	if (configs.some(({ stack }) => setting(stack, FAMILY).value.split(/\s*,\s*/).includes('6'))) {
		devices.readOnly = 'Edit combined iOS and Mac device families in Build Settings.';
	}
	const support = catalystField(configs, 'macCatalyst', 'Mac Catalyst', CATALYST, CATALYST_OPTIONS);
	fields.push(support);
	if (!support.readOnly && support.value === 'YES') {
		fields.push(catalystField(configs, 'macCatalystInterface', 'Mac Interface', MAC_FAMILY, INTERFACES));
	}
	return fields;
}

const CHECKS = {
	displayName: value => (/[\n\r\0]/.test(value) ? 'The display name must be one line.' : value.length > 256 ? 'The display name is too long.' : undefined),
	bundleId: value => (value === '' ? 'The bundle identifier is required.' : /^[A-Za-z0-9.-]{1,155}$/.test(value) ? undefined : 'Use letters, digits, dots and dashes only.'),
	version: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 1.2.3.'),
	build: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 42 or 1.2.3.'),
	deployment: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 17.0.'),
	team: value => (value === '' || /^[A-Z0-9]{10}$/.test(value) ? undefined : 'A team ID is 10 capital letters and digits.'),
	devices: value => (['1', '2', '1,2'].includes(value) ? undefined : 'Choose one of iPhone, iPad, iPhone and iPad.'),
	macCatalyst: value => (value === '' || CATALYST_OPTIONS.some(option => option.value === value) ? undefined : 'Choose On, Off or Inherit.'),
	macCatalystInterface: value => (value === '' || INTERFACES.some(option => option.value === value) ? undefined : 'Choose a Mac interface or Inherit.'),
	signingStyle: value => (['Automatic', 'Manual'].includes(value) ? undefined : 'Choose Automatic or Manual.'),
	profile: value => (/[\n\r\0]/.test(value) ? 'The profile name must be one line.' : undefined),
};

function validateField(id, value) {
	return typeof value !== 'string' ? 'A value is required.' : Object.hasOwn(CHECKS, id) ? CHECKS[id](value) : `Unknown field ${id}.`;
}

const validKey = key => typeof key === 'string' && key.length <= 200 && /^[A-Za-z_][A-Za-z0-9_]*(\[[A-Za-z0-9_*=,. -]+\])?$/.test(key);
const validValue = value => typeof value === 'string' && value.length <= 4096 && !/[\0\n\r]/.test(value);

/** The team IDs the project already names: nothing is looked up. */
function teamIds(project) {
	const ids = new Set();
	const owners = [project.rootId, ...project.targets.map(target => target.id)];
	for (const owner of owners) {
		for (const config of project.configurations(owner)) {
			const team = config.settings.DEVELOPMENT_TEAM;
			if (typeof team === 'string' && team !== '') {
				ids.add(team);
			}
		}
	}
	return [...ids].sort();
}

module.exports = { FIELDS, deploymentKey, readFields, validateField, validKey, validValue, teamIds };
