'use strict';
// The XML of `xctrace export --xpath '...table[@schema="os-signpost"]'` (or an interval table such as
// OSSignpostIntervals): a <schema> of column mnemonics, then <row>s whose children are the columns in order. A value
// is written once with an `id` and later only referred to with `ref`, at any depth, so every element with an id is
// remembered. Only the attributes and text needed are kept; nothing else of the document is built.

const TOKEN = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decode = text => text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, name) => {
	if (name[0] === '#') return String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
	return ENTITIES[name.toLowerCase()];
});

function attributes(text) {
	const out = {};
	if (!text) return out;
	ATTRIBUTE.lastIndex = 0;
	for (let match = ATTRIBUTE.exec(text); match; match = ATTRIBUTE.exec(text)) out[match[1]] = decode(match[2] ?? match[3] ?? '');
	return out;
}

/**
 * Calls onRow(schema, { [mnemonic]: { fmt, text } }) for every row, yielding to `pause()` every `chunk` tokens so that
 * a large export does not hold the extension host.
 */
async function readTraceXml(text, onRow, { pause = () => new Promise(resolve => setImmediate(resolve)), chunk = 20000 } = {}) {
	const values = new Map();
	let schema;
	let columns = [];
	let inSchema = false;
	let mnemonic = false;
	let row;
	const stack = [];
	let tokens = 0;
	TOKEN.lastIndex = 0;
	for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
		if (++tokens % chunk === 0) await pause();
		const [, cdata, closing, tag, rawAttributes, selfClosing, plain] = match;
		const content = cdata ?? (plain !== undefined ? decode(plain) : undefined);
		if (content !== undefined) {
			if (mnemonic) columns[columns.length - 1] += content.trim();
			else if (stack.length) stack[stack.length - 1].text += content;
			continue;
		}
		if (!tag) continue;
		if (!closing) {
			const attrs = attributes(rawAttributes);
			if (tag === 'schema') {
				schema = attrs.name;
				columns = [];
				inSchema = !selfClosing;
				continue;
			}
			if (inSchema) {
				if (tag === 'mnemonic' && !selfClosing) {
					columns.push('');
					mnemonic = true;
				}
				continue;
			}
			if (tag === 'row') {
				row = selfClosing ? undefined : [];
				continue;
			}
			if (!row) continue;
			const element = { tag, id: attrs.id, ref: attrs.ref, fmt: attrs.fmt, text: '' };
			if (stack.length === 0) row.push(element);
			if (selfClosing) {
				if (element.id) values.set(element.id, element);
			} else {
				stack.push(element);
			}
			continue;
		}
		if (tag === 'mnemonic') {
			mnemonic = false;
		} else if (tag === 'schema') {
			inSchema = false;
		} else if (tag === 'row' && row) {
			const record = {};
			row.forEach((element, index) => {
				const value = element.ref !== undefined ? values.get(element.ref) : element;
				if (columns[index] && value && value.tag !== 'sentinel') record[columns[index]] = { fmt: value.fmt, text: value.text.trim() };
			});
			onRow(schema, record);
			row = undefined;
			stack.length = 0;
		} else if (stack.length) {
			const element = stack.pop();
			if (element.id) values.set(element.id, element);
		}
	}
}

const number = value => {
	const parsed = Number(value?.text);
	return Number.isFinite(parsed) ? parsed : undefined;
};
const message = value => value?.fmt ?? value?.text ?? '';

/**
 * The rows of an exported table: { events } for the os-signpost table (begin, end and event rows to pair),
 * { intervals } for an interval table (rows with a start and a duration) and { messages } for the os-log table. Times
 * are milliseconds from the trace's start.
 */
async function readSignposts(text, options) {
	const events = [];
	const intervals = [];
	const messages = [];
	await readTraceXml(text, (schema, row) => {
		const subsystem = row.subsystem?.fmt ?? row.subsystem?.text ?? '';
		const category = row.category?.fmt ?? row.category?.text ?? '';
		if (row['message-type'] && row.message && row.time) {
			const time = number(row.time);
			if (time !== undefined) messages.push({ time: time / 1e6, text: message(row.message), subsystem, category });
			return;
		}
		const name = row.name?.text ?? row.name?.fmt;
		if (!name) return;
		if (row.start && row.duration) {
			const start = number(row.start);
			const duration = number(row.duration);
			if (start === undefined || duration === undefined) return;
			intervals.push({ name, ms: duration / 1e6, t: start / 1e6, message: message(row['start-message']), subsystem, category, process: row.process?.fmt });
		} else if (row.time && row['event-type']) {
			const time = number(row.time);
			const type = (row['event-type'].text || row['event-type'].fmt || '').toLowerCase();
			if (time === undefined || !['begin', 'end', 'event'].includes(type)) return;
			events.push({ kind: 'signpost', type, id: row.identifier?.text ?? '', name, time: time / 1e6, pid: row.process?.fmt ?? '', message: message(row.message), subsystem, category });
		}
	}, options);
	return { events, intervals, messages };
}

/** The xpath of a table of one schema in the first run of an exported trace. */
const tableXpath = schema => `/trace-toc/run[@number="1"]/data/table[@schema="${schema}"]`;

module.exports = { readTraceXml, readSignposts, tableXpath, decode };
