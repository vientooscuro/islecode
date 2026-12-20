'use strict';
// The common settings of a target (name, bundle id, version, deployment target, devices, team, signing) as the build
// settings they are stored in, what each accepts, and which keys the Build Settings tab may write.
const { layers, effective } = require('./build-settings');

const DEPLOYMENT = { iphoneos: 'IPHONEOS', macosx: 'MACOSX', appletvos: 'TVOS', watchos: 'WATCHOS', xros: 'XROS' };
const VERSION = /^\d+(\.\d+){0,2}$/;

const FIELDS = [
	{ id: 'displayName', label: 'Display Name', key: 'INFOPLIST_KEY_CFBundleDisplayName' },
	{ id: 'bundleId', label: 'Bundle Identifier', key: 'PRODUCT_BUNDLE_IDENTIFIER' },
	{ id: 'version', label: 'Version', key: 'MARKETING_VERSION' },
	{ id: 'build', label: 'Build', key: 'CURRENT_PROJECT_VERSION' },
	{ id: 'deployment', label: 'Deployment Target', key: undefined },
	{ id: 'devices', label: 'Devices', key: 'TARGETED_DEVICE_FAMILY', options: [{ value: '1', label: 'iPhone' }, { value: '2', label: 'iPad' }, { value: '1,2', label: 'iPhone and iPad' }] },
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

/** Each common field of `target`, with its effective value per configuration; `mixed` when the configurations differ. */
function readFields(project, target, xcconfigs) {
	const configs = project.configurations(target.id).map(config => config.name);
	const perConfig = configs.map(name => [name, effective(layers(project, target.id, name, xcconfigs))]);
	const key = deploymentKey(perConfig[0]?.[1] ?? new Map());
	return FIELDS.map(field => {
		const fieldKey = field.key ?? key;
		const perConfiguration = Object.fromEntries(perConfig.map(([name, values]) => [name, values.get(fieldKey)?.value ?? '']));
		const distinct = new Set(Object.values(perConfiguration));
		const sources = Object.fromEntries(perConfig.map(([name, values]) => [name, values.get(fieldKey)?.source]));
		return { id: field.id, label: field.label, key: fieldKey, options: field.options, perConfiguration, sources, mixed: distinct.size > 1, value: distinct.size === 1 ? [...distinct][0] : '' };
	});
}

const CHECKS = {
	displayName: value => (/[\n\r\0]/.test(value) ? 'The display name must be one line.' : value.length > 256 ? 'The display name is too long.' : undefined),
	bundleId: value => (value === '' ? 'The bundle identifier is required.' : /^[A-Za-z0-9.-]{1,155}$/.test(value) ? undefined : 'Use letters, digits, dots and dashes only.'),
	version: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 1.2.3.'),
	build: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 42 or 1.2.3.'),
	deployment: value => (value === '' || VERSION.test(value) ? undefined : 'Use numbers separated by dots, like 17.0.'),
	team: value => (value === '' || /^[A-Z0-9]{10}$/.test(value) ? undefined : 'A team ID is 10 capital letters and digits.'),
	devices: value => (['1', '2', '1,2'].includes(value) ? undefined : 'Choose one of iPhone, iPad, iPhone and iPad.'),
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
