'use strict';
// What the target settings page may ask for. The page shows values from project files, so every message is checked and
// rebuilt from its known fields before anything reads it; the values themselves are checked again where they are written.

const info = require('./info');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const revision = value => Number.isSafeInteger(value) && value > 0;
const text = (value, max = 4096) => typeof value === 'string' && value.length <= max;
const nameList = value => Array.isArray(value) && value.length <= 64 && value.every(item => text(item, 256));
const level = value => value === 'target' || value === 'project';
const configuration = value => value === null || (text(value, 256) && value.length > 0);
const requirement = value => value === undefined || (isObject(value) && text(value.kind, 32) && ['version', 'to', 'branch', 'revision'].every(key => value[key] === undefined || text(value[key], 256)));

const SHAPES = {
	ready: {},
	setField: { id: value => text(value, 64), value: value => text(value) },
	setBuildSetting: { key: value => text(value, 200), value: value => text(value), level, configuration },
	unsetBuildSetting: { key: value => text(value, 200), level, configuration },
	loadResolved: { configuration: value => text(value, 256) },
	addPackage: { url: value => text(value, 2048), requirement, products: nameList, targets: nameList },
	updatePackage: { package: value => text(value, 2048), requirement },
	removePackage: { package: value => text(value, 2048) },
	setCapability: { id: value => text(value, 64), enabled: value => typeof value === 'boolean', values: nameList },
	setInfoKey: { key: value => text(value, 200), value: value => text(value) },
	removeInfoKey: { key: value => text(value, 200) },
	setInfoValue: { revision, path: info.validPath, kind: info.validKind, value: value => text(value), add: value => typeof value === 'boolean' },
	removeInfoValue: { revision, path: info.validPath },
	listIdentities: {},
	listTeams: {},
	openAccounts: {},
};

const isEdit = type => typeof type === 'string' && Object.hasOwn(SHAPES, type) && !['ready', 'listIdentities', 'listTeams', 'openAccounts', 'loadResolved'].includes(type);

function validate(message) {
	if (!isObject(message) || !Object.hasOwn(message, 'type') || typeof message.type !== 'string' || !Object.hasOwn(SHAPES, message.type)) {
		return undefined;
	}
	const shape = SHAPES[message.type];
	const out = { type: message.type };
	if (isEdit(message.type) && Object.hasOwn(message, 'requestId')) {
		if (!revision(message.requestId)) return undefined;
		out.requestId = message.requestId;
	}
	for (const [field, check] of Object.entries(shape)) {
		const value = Object.hasOwn(message, field) ? message[field] : undefined;
		if (!check(value)) {
			return undefined;
		}
		if (value !== undefined) {
			out[field] = Array.isArray(value) ? [...value] : value;
		}
	}
	return out;
}

module.exports = { validate, isEdit };
