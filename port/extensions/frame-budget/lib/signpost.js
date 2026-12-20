'use strict';
// os_signpost intervals: the NDJSON of `log stream --signpost --style ndjson` read into events, and the begin and end
// events of each interval paired into a duration. An interval's key is its process, signpost id and name, as
// Instruments pairs them; an id is a 64-bit number that JSON.parse would round, so it is read from the line as text.

const FRAME_IN_MESSAGE = /\bframe[\s#:=]*(\d+)/i;
const SIGNPOST_ID = /"signpostID"\s*:\s*(\d+)/;
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s*(?:([+-])(\d{2}):?(\d{2})|Z)?$/;

/** "2026-01-01 10:00:00.123456+0100" to milliseconds since the epoch, to the microsecond; undefined when it is not one. */
function parseTimestamp(text) {
	const match = typeof text === 'string' ? TIMESTAMP.exec(text.trim()) : undefined;
	if (!match) return undefined;
	const [, year, month, day, hour, minute, second, fraction = '0', sign, offsetHours, offsetMinutes] = match;
	const whole = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
	const offset = sign ? (sign === '-' ? -1 : 1) * (+offsetHours * 60 + +offsetMinutes) * 60000 : 0;
	return whole - offset + Number(`0.${fraction}`) * 1000;
}

/**
 * One line of `log stream --style ndjson`: { kind: 'signpost', type: 'begin'|'end'|'event', id, name, time, pid,
 * subsystem, category, message } for a signpost, { kind: 'log', time, text, ... } for a log message, else undefined.
 */
function parseNdjsonLine(line) {
	if (typeof line !== 'string' || !line.startsWith('{')) return undefined;
	let entry;
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!entry || typeof entry !== 'object') return undefined;
	const time = parseTimestamp(entry.timestamp);
	const common = { time, pid: entry.processID, process: typeof entry.processImagePath === 'string' ? entry.processImagePath.split('/').pop() : undefined, subsystem: entry.subsystem ?? '', category: entry.category ?? '' };
	if (entry.eventType === 'signpostEvent') {
		const type = String(entry.signpostType ?? '').toLowerCase();
		if (type !== 'begin' && type !== 'end' && type !== 'event') return undefined;
		const id = SIGNPOST_ID.exec(line)?.[1] ?? String(entry.signpostID ?? '');
		return { kind: 'signpost', type, id, name: String(entry.signpostName ?? ''), message: typeof entry.eventMessage === 'string' ? entry.eventMessage : '', ...common };
	}
	if (typeof entry.eventMessage === 'string') return { kind: 'log', text: entry.eventMessage, ...common };
	return undefined;
}

/**
 * Pairs begin and end events into intervals. onInterval({ name, ms, t, frame, message, subsystem, category }) gets each
 * one. A begin whose end never comes is dropped when the same key begins again, when more than `maxOpen` are open
 * (the oldest goes), or when it is older than `maxAgeMs` behind the newest event; `unmatched` counts them, `orphans`
 * counts ends without a begin.
 */
class SignpostPairer {
	constructor(onInterval, { maxOpen = 4096, maxAgeMs = 10000, names } = {}) {
		this.onInterval = onInterval;
		this.maxOpen = maxOpen;
		this.maxAgeMs = maxAgeMs;
		this.names = names && names.size ? names : undefined;
		this.open = new Map();
		this.unmatched = 0;
		this.orphans = 0;
		this.latest = -Infinity;
		this.seen = 0;
	}

	push(event) {
		if (event.type === 'event' || (this.names && !this.names.has(event.name))) return;
		const time = event.time;
		if (!Number.isFinite(time)) return;
		const key = `${event.pid ?? ''}\u0000${event.id}\u0000${event.name}`;
		if (event.type === 'begin') {
			if (this.open.delete(key)) this.unmatched++;
			this.open.set(key, event);
			if (this.open.size > this.maxOpen) {
				this.open.delete(this.open.keys().next().value);
				this.unmatched++;
			}
		} else {
			const begin = this.open.get(key);
			if (!begin) {
				this.orphans++;
			} else {
				this.open.delete(key);
				const ms = time - begin.time;
				if (ms >= 0) {
					const frame = FRAME_IN_MESSAGE.exec(begin.message ?? '')?.[1];
					this.onInterval({ name: event.name, ms, t: begin.time, frame, message: begin.message, subsystem: begin.subsystem, category: begin.category });
				}
			}
		}
		if (time > this.latest) this.latest = time;
		if (++this.seen % 256 === 0) this.expire();
	}

	expire() {
		const oldest = this.latest - this.maxAgeMs;
		for (const [key, begin] of this.open) {
			if (begin.time >= oldest) break;
			this.open.delete(key);
			this.unmatched++;
		}
	}

	clear() {
		this.open.clear();
		this.unmatched = 0;
		this.orphans = 0;
		this.latest = -Infinity;
		this.seen = 0;
	}
}

/** A value a predicate can quote: no quotes, backslashes or line breaks. */
const quotable = value => typeof value === 'string' && /^[^"\\\n\r]{1,255}$/.test(value);

/** `process == "app" AND subsystem == "s" AND category == "c"`, each part only when given. */
function predicate({ process, subsystem, category }) {
	const parts = [];
	for (const [field, value] of [['process', process], ['subsystem', subsystem], ['category', category]]) {
		if (value === undefined || value === '') continue;
		if (!quotable(value)) throw new Error(`The ${field} cannot contain quotes, backslashes or line breaks.`);
		parts.push(`${field} == "${value}"`);
	}
	return parts.join(' AND ');
}

/** `log stream` inside a simulator: signposts and log messages of info level and up, as NDJSON. */
function simulatorStreamArgs(udid, filter) {
	const where = predicate(filter);
	return ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'ndjson', '--level', 'info', '--signpost', ...(where ? ['--predicate', where] : [])];
}

module.exports = { parseTimestamp, parseNdjsonLine, SignpostPairer, predicate, quotable, simulatorStreamArgs, FRAME_IN_MESSAGE };
