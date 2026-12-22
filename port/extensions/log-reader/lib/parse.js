'use strict';
// One log line into time, level, logger, message and fields: JSON lines of the common libraries, logfmt, and plain
// text with a leading time or level.

const LEVELS = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
// A collector writes a whole batch of OpenTelemetry records as one line.
const MAX_PARSE = 8 * 1024 * 1024;
const MAX_RECORDS = 10_000;
const MAX_FIELDS = 60;

const WORDS = {
	trace: 0, trc: 0, verbose: 0, vrb: 0, debug: 1, dbg: 1, dbug: 1, info: 2, inf: 2, information: 2, notice: 2, log: 2,
	warn: 3, warning: 3, wrn: 3, error: 4, err: 4, eror: 4, severe: 4, critical: 5, crit: 5, fatal: 5, ftl: 5, panic: 5, dpanic: 5, emergency: 5, alert: 5,
};

/** A level word, or a slog form such as `ERROR+2`. */
function levelOf(word) {
	const lower = word.toLowerCase();
	const known = WORDS[lower] ?? WORDS[lower.split(/[+-]/)[0]];
	return known === undefined ? null : known;
}

/** pino and bunyan count in tens; OpenTelemetry's severity numbers run 1 to 24. */
function numericLevel(value, otel) {
	if (otel) {
		return value >= 1 && value <= 24 ? Math.floor((value - 1) / 4) : null;
	}
	return value >= 10 ? Math.min(5, Math.floor(value / 10) - 1) : null;
}

/** Seconds, milliseconds, microseconds or nanoseconds since the epoch, by magnitude. */
function epoch(value) {
	if (!(value > 1e8)) {
		return null;
	}
	return Math.floor(value < 1e11 ? value * 1000 : value < 1e14 ? value : value < 1e17 ? value / 1e3 : value / 1e6);
}

const ISO = /^(\d{4})[-/](\d\d)[-/](\d\d)[T _](\d\d):(\d\d):(\d\d)(?:[.,](\d{1,9}))? ?(Z|[+-]\d\d(?::?\d\d)?)?/;

function isoTime(match) {
	const [, year, month, day, hour, minute, second, fraction, zone] = match;
	const ms = fraction ? Number(`${fraction}00`.slice(0, 3)) : 0;
	if (!zone) {
		return new Date(+year, month - 1, +day, +hour, +minute, +second, ms).getTime();
	}
	const offset = zone === 'Z' ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3).replace(':', '') || 0));
	return Date.UTC(+year, month - 1, +day, +hour, +minute, +second, ms) - offset * 60_000;
}

function timeValue(value) {
	if (typeof value === 'number') {
		return epoch(value);
	}
	if (typeof value !== 'string' || value.length > 64) {
		return null;
	}
	const iso = ISO.exec(value);
	if (iso) {
		return isoTime(iso);
	}
	if (/^\d+(\.\d+)?$/.test(value)) {
		return epoch(Number(value));
	}
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? null : parsed;
}

const TIME_KEYS = ['time', 'timestamp', '@timestamp', 'ts', '@t', 'Timestamp', 'datetime', 'date', 'asctime', 't', 'timeUnixNano', 'observedTimeUnixNano', 'ObservedTimestamp'];
const LEVEL_KEYS = ['level', 'lvl', 'severity', 'severity_text', 'severityText', 'SeverityText', '@l', 'levelname', 'log.level', 'Level', 'severity_number', 'severityNumber', 'SeverityNumber'];
const LOGGER_KEYS = ['logger', 'logger_name', 'loggerName', 'service', 'service.name', 'name', 'category', 'component', 'module', 'SourceContext', 'resource.service.name', 'Resource.service.name', 'scope.name'];
const MESSAGE_KEYS = ['msg', 'message', '@m', '@mt', 'body', 'Body', 'event', 'RenderedMessage', 'MessageTemplate'];
const STACK_KEYS = ['stack', 'stacktrace', 'stack_trace', 'err.stack', 'error.stack', 'exception.stacktrace', 'exception', 'exc_info', '@x', 'attributes.exception.stacktrace', 'Attributes.exception.stacktrace'];

/** Nested objects as dotted keys, three deep; OpenTelemetry's `{key, value}` lists and `{stringValue}` unwrapped. */
function flatten(object, out, prefix = '', depth = 0) {
	for (const key in object) {
		if (out.size >= MAX_FIELDS) {
			return;
		}
		let value = object[key];
		if (Array.isArray(value) && value.length && typeof value[0]?.key === 'string' && 'value' in value[0]) {
			value = Object.fromEntries(value.map(item => [item.key, item.value]));
		}
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const wrapped = value.stringValue ?? value.intValue ?? value.boolValue ?? value.doubleValue;
			if (wrapped !== undefined) {
				value = wrapped;
			} else if (depth < 2) {
				flatten(value, out, `${prefix}${key}.`, depth + 1);
				continue;
			}
		}
		if (value !== null && value !== undefined && value !== '') {
			out.set(prefix + key, typeof value === 'object' ? JSON.stringify(value) : String(value));
		}
	}
}

/** The first of `keys` with a value, removed from the fields so it is not shown twice. */
function take(fields, keys, read = value => value) {
	for (const key of keys) {
		const value = fields.get(key);
		if (value !== undefined) {
			const result = read(value, key);
			if (result !== null) {
				fields.delete(key);
				return result;
			}
		}
	}
	return null;
}

function structured(fields, format) {
	const time = take(fields, TIME_KEYS, timeValue);
	const level = take(fields, LEVEL_KEYS, (value, key) => (/^-?\d+$/.test(value) ? numericLevel(Number(value), /number/i.test(key)) : levelOf(value)));
	const logger = take(fields, LOGGER_KEYS);
	const message = take(fields, MESSAGE_KEYS);
	const stack = take(fields, STACK_KEYS, value => (value.includes('\n') ? value.split('\n') : null));
	for (const key of ['@l', 'severityNumber', 'severity_number', 'SeverityNumber']) {
		if (level !== null) {
			fields.delete(key);
		}
	}
	// Serilog's compact format leaves the level out for Information.
	return { format, time, level: level ?? (fields.has('@i') || format === 'clef' ? 2 : null), logger, message: message ?? '', fields, stack };
}

function json(text, start) {
	if (text.length > MAX_PARSE) {
		return null;
	}
	let object;
	try {
		object = JSON.parse(text.slice(start));
	} catch {
		return null;
	}
	if (!object || typeof object !== 'object' || Array.isArray(object)) {
		return null;
	}
	if (Array.isArray(object.resourceLogs)) {
		const records = otlp(object.resourceLogs);
		if (records.length) {
			return records;
		}
	}
	return fromObject(object);
}

function fromObject(object) {
	const fields = new Map();
	flatten(object, fields);
	const event = structured(fields, '@t' in object ? 'clef' : 'json');
	event.object = object;
	return event;
}

const attributes = list => (Array.isArray(list) ? Object.fromEntries(list.map(item => [item?.key, item?.value])) : undefined);

/** The records of an OTLP export line, each with its resource and scope; `raw` is the text a filter searches. */
function otlp(resourceLogs) {
	const events = [];
	for (const resourceLog of resourceLogs) {
		const resource = attributes(resourceLog?.resource?.attributes);
		for (const scopeLog of [resourceLog?.scopeLogs ?? resourceLog?.instrumentationLibraryLogs].flat()) {
			const scope = scopeLog?.scope?.name;
			for (const record of [scopeLog?.logRecords].flat()) {
				if (!record || typeof record !== 'object') {
					continue;
				}
				const object = { ...record, ...(record.attributes && { attributes: attributes(record.attributes) ?? record.attributes }), ...(resource && { resource }), ...(scope && { scope: { name: scope } }) };
				const event = fromObject(object);
				event.raw = JSON.stringify(object);
				events.push(event);
				if (events.length >= MAX_RECORDS) {
					return events;
				}
			}
		}
	}
	return events;
}

const isKey = code => (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 46 || code === 45 || code === 64;

/** `key=value key="quoted value"` pairs in one pass; null when something else is on the line. */
function pairs(text) {
	const fields = new Map();
	let at = 0;
	while (at < text.length && fields.size < MAX_FIELDS) {
		while (text[at] === ' ') {
			at++;
		}
		if (at >= text.length) {
			break;
		}
		const start = at;
		while (at < text.length && isKey(text.charCodeAt(at))) {
			at++;
		}
		if (at === start || text[at] !== '=') {
			return null;
		}
		const key = text.slice(start, at++);
		let value;
		if (text[at] === '"') {
			let end = at + 1;
			while (end < text.length && text[end] !== '"') {
				end += text[end] === '\\' ? 2 : 1;
			}
			value = text.slice(at + 1, end).replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
			at = end + 1;
		} else {
			let end = text.indexOf(' ', at);
			end = end < 0 ? text.length : end;
			value = text.slice(at, end);
			at = end;
		}
		fields.set(key, value);
	}
	return fields;
}

const SYSLOG = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}(\d{1,2}) (\d\d):(\d\d):(\d\d)/;
const CLOCK = /^(\d\d):(\d\d):(\d\d)(?:[.,](\d{1,9}))?/;
const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec';

/** A time at the start of `text`, maybe in brackets: its milliseconds and the length it takes. */
function leadingTime(text) {
	const bracket = text[0] === '[' ? 1 : 0;
	const rest = bracket ? text.slice(1, 48) : text.slice(0, 48);
	let match = ISO.exec(rest);
	let time = match && isoTime(match);
	if (!match && (match = SYSLOG.exec(rest))) {
		const [, month, day, hour, minute, second] = match;
		time = new Date(new Date().getFullYear(), MONTHS.indexOf(month) / 3, +day, +hour, +minute, +second).getTime();
	} else if (!match && (match = CLOCK.exec(rest))) {
		const today = new Date();
		today.setHours(+match[1], +match[2], +match[3], match[4] ? Number(`${match[4]}00`.slice(0, 3)) : 0);
		time = today.getTime();
	}
	if (!match) {
		return null;
	}
	let length = bracket + match[0].length;
	if (bracket && text[length] === ']') {
		length++;
	}
	return { time, length };
}

const LEVEL_WORD = /^(?:\[ ?([A-Za-z]{3,11}) ?\]|<([A-Za-z]{3,11})>|([A-Za-z]{3,11}))(?=$|[\s:|\]-])/;

function plain(text) {
	const stamp = leadingTime(text);
	let at = stamp ? stamp.length : 0;
	const skip = () => {
		while (at < text.length && (text[at] === ' ' || text[at] === '|' || text[at] === '-')) {
			at++;
		}
	};
	skip();
	// A thread name or a process id may sit between the time and the level.
	let thread;
	const bracketed = LEVEL_WORD.exec(text.slice(at, at + 16));
	if (stamp && text[at] === '[' && (!bracketed || levelOf(bracketed[1] ?? '') === null)) {
		const end = text.indexOf(']', at);
		if (end > 0 && end - at < 80) {
			thread = text.slice(at + 1, end);
			at = end + 1;
			skip();
		}
	}
	let level = null;
	const word = LEVEL_WORD.exec(text.slice(at, at + 16));
	if (word) {
		const name = word[1] ?? word[2] ?? word[3];
		// Without a time only an upper case word or a bracket reads as a level, not a sentence that starts with one.
		if (stamp || word[1] || word[2] || (name === name.toUpperCase() && levelOf(name) !== null) || /^(error|warning):/.test(text)) {
			level = levelOf(name);
			if (level !== null) {
				at += word[0].length;
				while (text[at] === ':' || text[at] === ']') {
					at++;
				}
				skip();
			}
		}
	}
	if (!stamp && level === null) {
		return null;
	}
	let message = text.slice(at);
	let logger = null;
	if (message[0] === '[') {
		const end = message.indexOf(']');
		if (end > 1 && end < 80) {
			logger = message.slice(1, end);
			message = message.slice(end + 1).trimStart();
		}
	}
	const named = logger === null && level !== null ? /^([A-Za-z_][\w.$/-]{1,60})(?:: | - |:(?=[\w.-]+:))/.exec(message) : null;
	if (named) {
		logger = named[1];
		message = message.slice(named[0].length);
	}
	const fields = new Map();
	if (thread) {
		fields.set('thread', thread);
	}
	// Trailing `key=value` pairs are fields: find the first one and read to the end.
	const tail = message.search(/(?:^| )[A-Za-z_][\w.-]*=/);
	const found = tail >= 0 ? pairs(message.slice(tail)) : null;
	if (found) {
		for (const [key, value] of found) {
			fields.set(key, value);
		}
		message = message.slice(0, tail);
	}
	return { format: 'plain', time: stamp ? stamp.time : null, level, logger, message, fields, stack: null };
}

/** The event a line starts (several for an OTLP export line), or null when the line belongs to the event before it. */
function parseLine(line) {
	const first = line.charCodeAt(0);
	if (first === 32 || first === 9 || Number.isNaN(first)) {
		return null;
	}
	if (first === 123) {
		const event = json(line, 0);
		if (event) {
			return event;
		}
	}
	if (/^[A-Za-z_@][\w.@-]*=/.test(line.slice(0, 64))) {
		const fields = pairs(line);
		if (fields && fields.size >= 2 && ['level', 'lvl', 'msg', 'time', 'ts'].some(key => fields.has(key))) {
			return structured(fields, 'logfmt');
		}
	}
	const event = plain(line);
	// A prefix the runtime adds before a JSON line, such as the time of `docker logs -t`.
	const brace = line.indexOf('{');
	if (brace > 0 && brace < 120 && line.endsWith('}')) {
		const inner = json(line, brace);
		if (inner && !Array.isArray(inner) && (inner.level !== null || inner.message)) {
			inner.time ??= event?.time ?? null;
			return inner;
		}
	}
	return event;
}

const TRACE_KEYS = ['traceId', 'trace_id', 'trace.id', 'TraceId', 'traceID', 'dd.trace_id', 'otelTraceID'];
const REQUEST_KEYS = ['requestId', 'request_id', 'req.id', 'reqId', 'RequestId', 'request.id', 'x-request-id', 'correlationId', 'correlation_id', 'CorrelationId', 'correlation.id'];

module.exports = { parseLine, leadingTime, levelOf, timeValue, LEVELS, TRACE_KEYS, REQUEST_KEYS };
