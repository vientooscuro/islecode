// What the webviews may ask the extension to do. A webview is a page that renders untrusted file content, so every
// message is checked and rebuilt from its known fields before anything reads it (test/messages.test.ts).

const { safeFileName } = require('./xcassets');

const STATES = new Set(['new', 'translated', 'needs_review']);
const EXTRACTION = new Set(['manual', 'stale', 'migrated', 'extracted_with_value']);
const PLURAL = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
const DEVICE = new Set(['iphone', 'ipad', 'ipod', 'mac', 'applewatch', 'appletv', 'applevision', 'other']);
const CASES = { plural: PLURAL, device: DEVICE };
const LANGUAGE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;
const MAX_KEY = 4096;
const MAX_TEXT = 200000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max, min = 0) => typeof value === 'string' && value.length >= min && value.length <= max;

/** `[kind, case, kind, case ...]`: device first, then plural, each once. With `kindOnly` the path ends with a kind. */
function variationPath(path, kindOnly) {
	if (!Array.isArray(path) || path.length > 4 || path.length % 2 !== (kindOnly ? 1 : 0)) {
		return false;
	}
	const order = [];
	for (let i = 0; i < path.length; i += 2) {
		const kind = path[i];
		if (kind !== 'device' && kind !== 'plural') {
			return false;
		}
		order.push(kind);
		if (i + 1 < path.length && (typeof path[i + 1] !== 'string' || !CASES[kind].has(path[i + 1]))) {
			return false;
		}
	}
	return order.length === new Set(order).size && (order.length < 2 || order[0] === 'device');
}

const isKey = value => text(value, MAX_KEY, 1);
const isLang = value => typeof value === 'string' && value.length <= 32 && LANGUAGE.test(value);

// field name -> check; the message is rebuilt from these fields alone.
const SHAPES = {
	ready: {},
	openText: {},
	setValue: { key: isKey, lang: isLang, path: path => variationPath(path, false), value: value => text(value, MAX_TEXT) },
	setState: { key: isKey, lang: isLang, path: path => variationPath(path, false), state: value => STATES.has(value) },
	setComment: { key: isKey, comment: value => text(value, MAX_TEXT) },
	setShouldTranslate: { key: isKey, value: value => typeof value === 'boolean' },
	setExtraction: { key: isKey, value: value => typeof value === 'string' && EXTRACTION.has(value) },
	addKey: { key: isKey, comment: value => value === undefined || text(value, MAX_TEXT) },
	deleteKey: { key: isKey },
	addLanguage: { lang: isLang },
	addPlural: { key: isKey, lang: isLang },
	addCase: { key: isKey, lang: isLang, path: path => variationPath(path, true), name: (value, message) => typeof value === 'string' && Array.isArray(message.path) && Object.hasOwn(CASES, message.path.at(-1)) && CASES[message.path.at(-1)].has(value) },
};

function validate(shapes, message) {
	if (!isObject(message) || typeof message.type !== 'string' || !Object.hasOwn(shapes, message.type)) {
		return undefined;
	}
	const shape = shapes[message.type];
	const clean = { type: message.type };
	for (const [field, check] of Object.entries(shape)) {
		const value = message[field];
		if (!check(value, message)) {
			return undefined;
		}
		if (value !== undefined) {
			clean[field] = value;
		}
	}
	return clean;
}

const validateStringsMessage = message => validate(SHAPES, message);

const IDIOMS = new Set(['universal', 'iphone', 'ipad', 'mac', 'watch', 'tv', 'car', 'ios-marketing', 'vision']);
const SCALES = new Set(['1x', '2x', '3x']);
const PLATFORMS = new Set(['ios', 'macos', 'watchos', 'tvos', 'visionos']);
const TAGS = new Set(['dark', 'light', 'tinted', 'high']);
const SPACES = new Set(['srgb', 'display-p3', 'gray-gamma-22', 'extended-srgb', 'extended-linear-srgb', 'extended-gray']);
const MAX_FILE = 64 * 1024 * 1024;

const inSet = set => value => typeof value === 'string' && set.has(value);
const optional = check => value => value === undefined || check(value);
const isIndex = value => Number.isInteger(value) && value >= 0 && value < 10000;
const isTags = value => Array.isArray(value) && value.length <= 3 && value.every(tag => typeof tag === 'string' && TAGS.has(tag)) && new Set(value).size === value.length;
const isBytes = value => (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === '[object ArrayBuffer]') && value.byteLength <= MAX_FILE;

function isComponents(value, message) {
	if (!isObject(value)) {
		return false;
	}
	const gray = typeof message.space === 'string' && message.space.includes('gray');
	const names = gray ? ['white', 'alpha'] : ['red', 'green', 'blue', 'alpha'];
	const keys = Object.keys(value);
	return keys.length === names.length && names.every(name => Object.hasOwn(value, name) && typeof value[name] === 'number' && value[name] >= 0 && value[name] <= 1);
}

const isProp = (value, message) => (message.name === 'template-rendering-intent' ? typeof value === 'string' && ['default', 'original', 'template'].includes(value) : message.name === 'preserves-vector-representation' && typeof value === 'boolean');

const ASSET_SHAPES = {
	ready: {},
	openText: {},
	addSlot: { idiom: inSet(IDIOMS), scale: optional(inSet(SCALES)), size: optional(value => typeof value === 'string' && value.length <= 16 && /^\d+(?:\.\d+)?x\d+(?:\.\d+)?$/.test(value)), platform: optional(inSet(PLATFORMS)), ap: isTags },
	removeSlot: { index: isIndex },
	pickFile: { index: isIndex },
	dropFile: { index: isIndex, name: value => safeFileName(value) !== undefined, data: isBytes },
	clearFile: { index: isIndex },
	setProp: { name: value => value === 'template-rendering-intent' || value === 'preserves-vector-representation', value: isProp },
	setColor: { index: isIndex, space: inSet(SPACES), comps: isComponents },
	addColor: { ap: isTags },
	removeColor: { index: isIndex },
};

const validateAssetMessage = message => validate(ASSET_SHAPES, message);

module.exports = { validate, validateStringsMessage, validateAssetMessage, isObject, text };
