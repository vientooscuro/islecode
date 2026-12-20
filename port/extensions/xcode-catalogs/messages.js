// What the webviews may ask the extension to do. A webview is a page that renders untrusted file content, so every
// message is checked and rebuilt from its known fields before anything reads it (test/messages.test.ts).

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
	addCase: { key: isKey, lang: isLang, path: path => variationPath(path, true), name: undefined },
};

function validate(shapes, message) {
	if (!isObject(message) || typeof message.type !== 'string' || !Object.hasOwn(shapes, message.type)) {
		return undefined;
	}
	const shape = shapes[message.type];
	const clean = { type: message.type };
	for (const [field, check] of Object.entries(shape)) {
		const value = message[field];
		if (field === 'name') {
			const kind = Array.isArray(message.path) ? message.path.at(-1) : undefined;
			if (typeof value !== 'string' || !Object.hasOwn(CASES, kind) || !CASES[kind].has(value)) {
				return undefined;
			}
		} else if (!check(value)) {
			return undefined;
		}
		if (value !== undefined) {
			clean[field] = value;
		}
	}
	return clean;
}

const validateStringsMessage = message => validate(SHAPES, message);

module.exports = { validate, validateStringsMessage, isObject, text };
