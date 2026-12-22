'use strict';
// Completions of the filter query: field names, and the values a field takes most often in the window.

const { term, valuesOf } = require('./filter');
const { LEVELS } = require('./parse');

const MAX_SAMPLE = 5000;
const MAX_ITEMS = 30;

function top(values) {
	const counts = new Map();
	for (const value of values) {
		if (value.length <= 80 && (counts.has(value) || counts.size < 500)) {
			counts.set(value, (counts.get(value) ?? 0) + 1);
		}
	}
	return [...counts].sort((a, b) => b[1] - a[1]);
}

/** `{ query, detail }` candidates for the query typed so far: each replaces its last term. */
function suggestions(query, events) {
	const last = /(^| )(-?)([^ "]*)$/.exec(query);
	if (!last) {
		return [];
	}
	const [whole, space, negated, typed] = last;
	const before = query.slice(0, query.length - whole.length) + space + negated;
	const sample = events.slice(-MAX_SAMPLE);
	const match = /^([@A-Za-z_][\w.@-]*)(>=|<=|>|<|=|:)(.*)$/.exec(typed);
	if (!match) {
		const names = new Map([['level>=', 'level'], ['service:', 'logger or service']]);
		for (const event of sample) {
			for (const key of event.fields.keys()) {
				if (!names.has(`${key}:`)) {
					names.set(`${key}:`, 'field');
				}
			}
		}
		return [...names].filter(([name]) => name.toLowerCase().startsWith(typed.toLowerCase())).slice(0, MAX_ITEMS).map(([name, detail]) => ({ query: before + name, detail }));
	}
	const [, field, op, value] = match;
	const found = field === 'level' ? LEVELS.map((level, index) => [level.toLowerCase(), sample.filter(event => event.level === index).length]).filter(([, n]) => n) : top(sample.flatMap(event => valuesOf(event, field)));
	return found
		.filter(([candidate]) => candidate.toLowerCase().includes(value.toLowerCase()) && candidate !== value)
		.slice(0, MAX_ITEMS)
		.map(([candidate, n]) => ({ query: `${before}${term(field, candidate, op)} `, detail: `${n} event${n === 1 ? '' : 's'}` }));
}

module.exports = { suggestions };
