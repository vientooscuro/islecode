'use strict';
// The filter query: terms joined by AND, each `text`, `"a phrase"`, `field:value`, `field=value` or `level>=warn`,
// negated with a leading `-`.

const { levelOf, TRACE_KEYS, REQUEST_KEYS } = require('./parse');
const { patternOf } = require('./pattern');

/** Splits on spaces outside quotes; a quote may open anywhere in a term. */
function tokenize(query) {
	const tokens = [];
	let text = '';
	let quoted = false;
	let phrase = false;
	const push = () => {
		if (text) {
			tokens.push({ text, phrase });
		}
		text = '';
		phrase = false;
	};
	for (let at = 0; at < query.length; at++) {
		const c = query[at];
		if (c === '\\' && quoted && at + 1 < query.length) {
			text += query[++at];
		} else if (c === '"') {
			// A term that starts with the quote is plain text even if it looks like `field:value`.
			phrase ||= !quoted && (text === '' || text === '-');
			quoted = !quoted;
		} else if (c === ' ' && !quoted) {
			push();
		} else {
			text += c;
		}
	}
	push();
	return tokens;
}

const FIELD = /^([@A-Za-z_][\w.@-]*)(>=|<=|!=|>|<|=|:)/;

function parseFilter(query) {
	return tokenize(query).map(({ text, phrase }) => {
		const negated = text.length > 1 && text[0] === '-';
		const body = negated ? text.slice(1) : text;
		const match = phrase ? null : FIELD.exec(body);
		if (!match || body.slice(match[0].length).startsWith('//')) {
			return { negated, text: body.toLowerCase() };
		}
		let [, field, op] = match;
		const value = body.slice(match[0].length);
		if (op === '!=') {
			return { negated: !negated, field, op: '=', value };
		}
		return { negated, field, op, value };
	});
}

const ALIASES = new Map();
for (const [names, keys] of [
	[['traceid', 'trace_id', 'trace'], TRACE_KEYS],
	[['requestid', 'request_id', 'reqid', 'correlationid', 'correlation_id'], REQUEST_KEYS],
	[['path', 'url'], ['path', 'url', 'req.url', 'req.path', 'request.path', 'http.path', 'http.target', 'http.url', 'url.path']],
	[['service', 'logger'], ['service', 'service.name', 'resource.service.name', 'logger']],
]) {
	for (const name of names) {
		ALIASES.set(name, keys);
	}
}

function valuesOf(event, field) {
	const lower = field.toLowerCase();
	if (lower === 'msg' || lower === 'message') {
		return [event.message];
	}
	const keys = ALIASES.get(lower);
	const values = [];
	if (lower === 'logger' || lower === 'service') {
		if (event.logger !== null) {
			values.push(event.logger);
		}
	}
	for (const key of keys ?? [field]) {
		const value = event.fields.get(key);
		if (value !== undefined) {
			values.push(value);
		}
	}
	return values;
}

function compare(actual, op, wanted) {
	if (op === ':') {
		return actual.toLowerCase().includes(wanted.toLowerCase());
	}
	if (op === '=') {
		return actual === wanted;
	}
	const [a, b] = [Number(actual), Number(wanted)];
	if (Number.isNaN(a) || Number.isNaN(b)) {
		return false;
	}
	return op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b;
}

function matchesTerm(term, event, raw) {
	if (term.text !== undefined) {
		return raw().includes(term.text);
	}
	const { field, op, value } = term;
	if (field === 'level') {
		const wanted = levelOf(value);
		if (wanted === null || event.level === null) {
			return false;
		}
		return op === ':' || op === '=' ? event.level === wanted : compare(String(event.level), op, String(wanted));
	}
	if (field === 'pattern') {
		return patternOf(event) === value;
	}
	return valuesOf(event, field).some(actual => compare(actual, op, value));
}

/**
 * `matches(event)` for a parsed event with its `lines`. `mayMatch(line)` rules an event of one line out before it is
 * parsed, when a plain term is not in it.
 */
function compileFilter(query) {
	const terms = parseFilter(query);
	const required = terms.filter(term => !term.negated && term.text !== undefined && !/[\\"]/.test(term.text)).map(term => term.text);
	return {
		terms,
		empty: terms.length === 0,
		mayMatch: text => {
			if (!required.length) {
				return true;
			}
			const lower = text.toLowerCase();
			return required.every(word => lower.includes(word));
		},
		matches: event => {
			let text;
			const raw = () => (text ??= event.lines.join('\n').toLowerCase());
			return terms.every(term => matchesTerm(term, event, raw) !== term.negated);
		},
	};
}

/** `field:value` as the query writes it, quoted when the value holds a space or a quote. */
const term = (field, value, op = ':') => `${field}${op}${/[\s"\\]/.test(value) || value === '' ? `"${value.replace(/[\\"]/g, '\\$&')}"` : value}`;

module.exports = { parseFilter, compileFilter, tokenize, term, valuesOf };
