'use strict';
// The document: a header of `#` lines, then one line per event, its continuation lines indented under it so that
// indentation folding folds them.

const { LEVELS } = require('./parse');
const { clean, oneLine, clip } = require('./clean');

const MAX_MESSAGE = 400;
const MAX_VALUE = 80;
const MAX_SHOWN = 8;
const MAX_STACK = 60;
const HIDDEN = new Set(['pid', 'hostname', 'host', 'v', '@i', '@r', 'ddsource', 'thread_id', 'spanId', 'span_id', 'SpanId', 'flags', 'traceFlags', 'TraceFlags']);

const pad = (value, width = 2) => String(value).padStart(width, '0');

function localTime(ms, withDate) {
	const date = new Date(ms);
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
	return withDate ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}` : clock;
}

function relativeTime(ms) {
	const sign = ms < 0 ? '-' : '+';
	const value = Math.abs(ms);
	if (value < 60_000) {
		return `${sign}${(value / 1000).toFixed(3)}s`;
	}
	const seconds = Math.floor(value / 1000);
	if (seconds < 3600) {
		return `${sign}${Math.floor(seconds / 60)}m${pad(seconds % 60)}s`;
	}
	return `${sign}${Math.floor(seconds / 3600)}h${pad(Math.floor(seconds / 60) % 60)}m`;
}

/** The fields every event that has them shares, kept off the event lines and listed once. */
function commonFields(events) {
	const seen = new Map();
	for (const event of events) {
		for (const [key, value] of event.fields) {
			const known = seen.get(key);
			if (!known) {
				seen.set(key, { value, count: 1, same: true });
			} else {
				known.count++;
				known.same &&= known.value === value;
			}
		}
	}
	const common = new Map();
	if (events.length >= 3) {
		for (const [key, { value, count, same }] of seen) {
			if (same && count >= events.length * 0.9) {
				common.set(key, value);
			}
		}
	}
	return common;
}

const shownValue = value => {
	const text = clip(oneLine(value), MAX_VALUE);
	return /[\s"]/.test(text) || text === '' ? `"${text.replace(/"/g, '\\"')}"` : text;
};

function eventLine(event, { time, label, common }) {
	if (event.format === 'raw') {
		return `${time}${label}${clip(clean(event.lines[0]), MAX_MESSAGE * 2)}`;
	}
	let line = `${time}${label}${(event.level === null ? '-' : LEVELS[event.level]).padEnd(5)} `;
	if (event.logger !== null && !common.has('logger')) {
		line += `${clip(oneLine(event.logger), 40).replace(/: /g, ':')}: `;
	}
	line += clip(oneLine(event.message), MAX_MESSAGE);
	const fields = [];
	let left = 0;
	for (const [key, value] of event.fields) {
		if (common.has(key) || HIDDEN.has(key)) {
			continue;
		}
		if (fields.length < MAX_SHOWN) {
			fields.push(`${oneLine(key)}=${shownValue(value)}`);
		} else {
			left++;
		}
	}
	if (fields.length) {
		line += ` │ ${fields.join('  ')}${left ? `  … ${left} more` : ''}`;
	}
	return line;
}

/**
 * `{ text, lines }`: `lines[n]` is the index of the event on document line `n`, -1 for the header. `header` are the
 * first lines; `files` the names that label events when there are several.
 */
function render(events, { relative = false, header = [], files = [] } = {}) {
	const out = header.map(line => `# ${oneLine(line)}`);
	const lines = new Array(out.length).fill(-1);
	const common = commonFields(events);
	const timed = events.filter(event => event.time !== null);
	const first = timed[0]?.time ?? 0;
	const withDate = timed.length > 0 && new Date(first).toDateString() !== new Date(timed[timed.length - 1].time).toDateString();
	const width = timed.length ? Math.max(...[first, timed[timed.length - 1].time].map(time => (relative ? Math.max(9, relativeTime(time - first).length) : localTime(time, withDate).length))) : 0;
	const labels = files.length > 1 ? files.map(name => `[${clip(oneLine(name), 24)}] `) : [];
	if (common.size) {
		const shown = [...common].filter(([key]) => !HIDDEN.has(key)).slice(0, 12).map(([key, value]) => `${oneLine(key)}=${shownValue(value)}`);
		if (shown.length) {
			out.push(`# Same in every event: ${shown.join('  ')}`);
			lines.push(-1);
		}
	}
	events.forEach((event, index) => {
		// Padded at the end: a leading space would read as a continuation line and break folding.
		const time = width ? `${(event.time === null ? '-' : relative ? relativeTime(event.time - first) : localTime(event.time, withDate)).padEnd(width)}  ` : '';
		out.push(eventLine(event, { time, label: labels[event.file ?? 0] ?? '', common }));
		lines.push(index);
		let extra = event.lines.length > 1 ? event.lines.slice(1) : [];
		if (event.stack) {
			extra = extra.concat(event.stack.filter(line => line.trim()));
		}
		const shown = extra.length > MAX_STACK ? extra.slice(0, MAX_STACK) : extra;
		for (const line of shown) {
			out.push(`    ${clip(clean(line), MAX_MESSAGE)}`);
			lines.push(index);
		}
		if (extra.length > shown.length) {
			out.push(`    … ${extra.length - shown.length} more lines: Show Event has them all`);
			lines.push(index);
		}
	});
	return { text: `${out.join('\n')}\n`, lines };
}

/** The whole event as formatted JSON. */
function eventJson(event) {
	if (event.object) {
		return JSON.stringify(event.object, null, 2);
	}
	const object = {};
	if (event.time !== null) {
		object.time = new Date(event.time).toISOString();
	}
	if (event.level !== null) {
		object.level = LEVELS[event.level];
	}
	if (event.logger !== null) {
		object.logger = event.logger;
	}
	object.message = event.message;
	for (const [key, value] of event.fields) {
		object[key] = value;
	}
	if (event.lines.length > 1) {
		object.continuation = event.lines.slice(1);
	}
	return JSON.stringify(object, null, 2);
}

module.exports = { render, eventJson, commonFields, localTime, relativeTime };
