'use strict';
// {{…}}: file variables, environment values, the dynamic ones and references to a named request's last response.
// Only what the person wrote (file variables, environment files) is expanded again. A response, a .env value or a
// generated value is inserted as it is, so a server cannot make the client read a secret by answering with {{…}}.
const crypto = require('crypto');

const MAX_DEPTH = 8;
const MAX_EXPANSIONS = 2000;
const MAX_LENGTH = 4 * 1024 * 1024;
const SECRET_NAME = /token|secret|passw|passphrase|pwd|api[-_.]?key|auth|cookie|credential|private|session|signature|(^|[-_.])(key|sig|pin)$/i;

const isSecretName = name => SECRET_NAME.test(name);

// Calls `visit` for each {{…}}, without a regular expression over untrusted text.
function placeholders(text) {
	const found = [];
	let from = 0;
	for (;;) {
		const close = text.indexOf('}}', from);
		if (close < 0) {
			return found;
		}
		// Only what is new is searched: a run of closing braces has no opening one before it.
		const open = from + text.slice(from, close).lastIndexOf('{{');
		if (open >= from) {
			found.push({ start: open, end: close + 2, expression: text.slice(open + 2, close).trim() });
		}
		from = close + 2;
	}
}

// `$`, `$.a.b`, `$['a b']`, `$.items[0]`, `$.items[-1]`, `$.items[*].id`
function jsonPath(value, path) {
	const steps = [];
	let i = path.startsWith('$') ? 1 : 0;
	while (i < path.length) {
		if (path[i] === '.') {
			i++;
		}
		if (path[i] === '[') {
			const close = path.indexOf(']', i);
			if (close < 0) {
				return undefined;
			}
			const inner = path.slice(i + 1, close).trim();
			const quoted = /^(['"])(.*)\1$/.exec(inner);
			steps.push(quoted ? quoted[2] : inner === '*' ? { all: true } : /^-?\d+$/.test(inner) ? Number(inner) : inner);
			i = close + 1;
		} else {
			let end = i;
			while (end < path.length && path[end] !== '.' && path[end] !== '[') {
				end++;
			}
			const key = path.slice(i, end);
			if (!key) {
				return undefined;
			}
			steps.push(key === '*' ? { all: true } : key);
			i = end;
		}
	}
	const walk = (node, at) => {
		if (at === steps.length) {
			return node;
		}
		const step = steps[at];
		if (node === null || typeof node !== 'object') {
			return undefined;
		}
		if (typeof step === 'object') {
			return Object.values(node).map(child => walk(child, at + 1)).filter(child => child !== undefined);
		}
		const key = Array.isArray(node) && typeof step === 'number' && step < 0 ? node.length + step : step;
		return Object.prototype.hasOwnProperty.call(node, key) ? walk(node[key], at + 1) : undefined;
	};
	return walk(value, 0);
}

// `login.response.body.$.token`, `login.response.headers.Location`
function parseReference(expression) {
	const match = /^([^\s.]+)\.(response|request)\.(body|headers)(?:\.(.*))?$/.exec(expression);
	return match ? { name: match[1], side: match[2], part: match[3], path: match[4] ?? '' } : undefined;
}

function reference(found, responses) {
	const response = responses.get(found.name);
	if (!response) {
		return { error: `Send the request ${found.name} first: its response is not there yet.` };
	}
	if (found.side !== 'response') {
		return { error: 'Only the response of a named request can be referenced.' };
	}
	if (found.part === 'headers') {
		const name = found.path.toLowerCase();
		const header = response.headers.find(([key]) => key.toLowerCase() === name);
		return header ? { value: header[1], secret: isSecretName(name) } : { error: `The response of ${found.name} has no header ${found.path}.` };
	}
	if (!found.path || found.path === '*') {
		return { value: response.body(), secret: false };
	}
	let json;
	try {
		json = JSON.parse(response.body());
	} catch {
		return { error: `The response body of ${found.name} is not JSON.` };
	}
	const value = jsonPath(json, found.path);
	if (value === undefined) {
		return { error: `${found.path} is not in the response of ${found.name}.` };
	}
	return { value: typeof value === 'object' ? JSON.stringify(value) : String(value), secret: isSecretName(found.path) };
}

const randomBetween = (from, to) => (Number.isSafeInteger(from) && Number.isSafeInteger(to) && to > from && to - from < 2 ** 47 ? String(crypto.randomInt(from, to)) : undefined);

function dynamic(expression, context) {
	const [name, ...args] = expression.split(/\s+/);
	const range = /^\$random\.integer\((-?\d+),\s*(-?\d+)\)$/.exec(expression);
	if (range) {
		const value = randomBetween(Number(range[1]), Number(range[2]));
		return value === undefined ? { error: 'The range of the random number is empty.' } : { value };
	}
	switch (name) {
		case '$uuid':
		case '$guid':
		case '$random.uuid':
			return { value: crypto.randomUUID() };
		case '$timestamp':
			return { value: String(Math.floor(context.now() / 1000)) };
		case '$isoTimestamp':
			return { value: new Date(context.now()).toISOString() };
		case '$randomInt':
		case '$random.integer': {
			const value = args.length ? randomBetween(Number(args[0]), Number(args[1])) : randomBetween(0, 1000);
			return value === undefined ? { error: '$randomInt takes a minimum and a larger maximum.' } : { value };
		}
		case '$dotenv': {
			const value = args.length === 1 ? context.dotenv(args[0]) : undefined;
			return value === undefined ? { error: `${args[0] ?? 'The name'} is not in a .env file beside this file or above it.` } : { value, secret: true };
		}
		default:
			return { error: `${name} is not a supported variable.` };
	}
}

// context: { file: [{name, value, line}], environment: Map(name -> {value, secret, source}), responses: Map(name ->
// {headers, body()}), requestNames: Set, dotenv(name), now(), line }
class Resolver {
	constructor(context) {
		this.context = context;
		this.cache = new Map();
		this.expansions = 0;
	}

	// { value, secret, source } or { error }
	lookup(expression, depth = 0) {
		if (expression.startsWith('$')) {
			return dynamic(expression, this.context);
		}
		const cached = this.cache.get(expression);
		if (cached) {
			return cached;
		}
		const result = this.define(expression, depth);
		this.cache.set(expression, result);
		return result;
	}

	define(name, depth) {
		const { context } = this;
		let own;
		for (const item of context.file) {
			if (item.name === name && (!own || item.line < context.line)) {
				own = item;
			}
		}
		const found = own ? { value: own.value, source: 'this file' } : context.environment.get(name);
		if (found) {
			if (depth >= MAX_DEPTH) {
				return { error: `${name} refers to itself, or nests too deep.` };
			}
			const expanded = this.expand(found.value, depth + 1);
			return expanded.errors.length
				? { error: expanded.errors[0] }
				: { value: expanded.value, secret: Boolean(found.secret) || expanded.secret || isSecretName(name), source: found.source };
		}
		const referenced = parseReference(name);
		if (referenced) {
			return context.requestNames.has(referenced.name)
				? { ...reference(referenced, context.responses), source: `the response of ${referenced.name}` }
				: { error: `No request in this file is named ${referenced.name}.`, unknown: true };
		}
		return { error: `${name} is not defined.`, unknown: true };
	}

	// { value, secret, secrets: the secret values inserted, errors }
	expand(text, depth = 0) {
		const result = { value: '', secret: false, secrets: [], errors: [] };
		let at = 0;
		for (const item of placeholders(text)) {
			result.value += text.slice(at, item.start);
			at = item.end;
			const found = ++this.expansions > MAX_EXPANSIONS ? { error: 'Too many variables to expand.' } : this.lookup(item.expression, depth);
			if (found.error) {
				result.errors.push(found.error);
				result.value += text.slice(item.start, item.end);
				continue;
			}
			result.value += found.value;
			if (found.secret) {
				result.secret = true;
				result.secrets.push(found.value);
			}
			if (result.value.length > MAX_LENGTH) {
				result.errors.push('The variables expand to more than 4 MB.');
				return result;
			}
		}
		result.value += text.slice(at);
		return result;
	}
}

const MASK = '••••••';

function mask(text, secrets) {
	for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
		if (secret.length >= 3) {
			text = text.split(secret).join(MASK).split(encodeURIComponent(secret)).join(MASK);
		}
	}
	return text;
}

module.exports = { Resolver, placeholders, jsonPath, parseReference, isSecretName, mask, MASK };
