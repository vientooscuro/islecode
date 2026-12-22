'use strict';
// What the providers show, computed from the text alone.
const { placeholders } = require('./variables');
const { METHODS, HEADER_NAME, label } = require('./parser');

const DYNAMIC = [
	['$uuid', 'A random UUID'],
	['$timestamp', 'Seconds since 1970'],
	['$isoTimestamp', 'The time as ISO 8601'],
	['$randomInt', 'A random integer from 0 to 999'],
	['$random.integer(0, 100)', 'A random integer in a range'],
	['$dotenv NAME', 'A value from a .env file'],
];

const HEADERS = [
	'Accept', 'Accept-Encoding', 'Accept-Language', 'Authorization', 'Cache-Control', 'Connection', 'Content-Disposition', 'Content-Type', 'Cookie',
	'Host', 'If-Match', 'If-Modified-Since', 'If-None-Match', 'Origin', 'Pragma', 'Range', 'Referer', 'User-Agent', 'X-Api-Key', 'X-Forwarded-For',
	'X-Request-ID', 'X-Request-Type',
];

const MEDIA_TYPES = ['application/json', 'application/xml', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=boundary', 'text/plain', 'text/html', 'text/event-stream', 'application/octet-stream'];

// The folding regions: each request, its headers, and the blocks of a JSON body. [first, last] pairs.
function foldingRanges(document) {
	const ranges = [];
	const { lines } = document;
	for (const request of document.requests) {
		let end = request.end - 1;
		while (end > request.start && !lines[end].trim()) {
			end--;
		}
		if (end > request.start) {
			ranges.push([request.start, end]);
		}
		if (request.headers.length > 1) {
			ranges.push([request.headers[0].line, request.headers[request.headers.length - 1].line]);
		}
		if (request.bodyStart !== undefined) {
			ranges.push(...bracketRanges(lines, request.bodyStart, request.bodyEnd));
		}
	}
	return ranges;
}

// Lines that open a block with { or [ at their end, up to the line that closes it.
function bracketRanges(lines, from, to) {
	const ranges = [];
	const open = [];
	for (let line = from; line <= to; line++) {
		const text = lines[line].trim();
		if ((text.startsWith('}') || text.startsWith(']')) && open.length) {
			const start = open.pop();
			if (line - 1 > start) {
				ranges.push([start, line - 1]);
			}
		}
		if (text.endsWith('{') || text.endsWith('[')) {
			open.push(line);
		}
	}
	return ranges;
}

// Problems of the text itself and of its variables. `resolverAt(line)` gives a resolver, or nothing to skip variables.
function problems(document, resolverAt) {
	const found = [];
	const { lines } = document;
	const whole = line => ({ line, start: 0, end: lines[line]?.length ?? 0 });
	const names = new Map();
	for (const request of document.requests) {
		for (const error of request.errors) {
			found.push({ ...whole(error.line), message: error.message, severity: 'error' });
		}
		for (const note of request.notes) {
			found.push({ ...whole(note.line), message: note.message, severity: 'information' });
		}
		if (request.name) {
			if (names.has(request.name)) {
				found.push({ ...whole(request.line), message: `Two requests are named ${request.name}.`, severity: 'warning' });
			}
			names.set(request.name, request);
		}
	}
	if (!resolverAt) {
		return found;
	}
	const skipped = new Set();
	for (const request of document.requests) {
		if (request.handler) {
			for (let line = request.handler.line; line <= request.handler.end; line++) {
				skipped.add(line);
			}
		}
	}
	let at = 0;
	let resolver;
	for (let line = 0; line < lines.length && found.length < 200; line++) {
		while (document.requests[at] && line >= document.requests[at].end) {
			at++;
			resolver = undefined;
		}
		const text = lines[line];
		if (skipped.has(line) || !text.includes('{{') || /^\s*(#|\/\/)/.test(text)) {
			continue;
		}
		resolver ??= resolverAt(document.requests[at]?.line ?? line);
		for (const item of placeholders(text)) {
			const result = resolver.lookup(item.expression);
			// A response that is not there yet is not a problem of the file.
			if (result.error && (result.unknown || item.expression.startsWith('$'))) {
				found.push({ line, start: item.start, end: item.end, message: result.error, severity: 'warning' });
			}
		}
	}
	return found;
}

// { kind, replaceFrom, items: [{label, insert, detail}] } for the position.
function completions(document, line, column, variables) {
	const text = document.lines[line] ?? '';
	const prefix = text.slice(0, column);
	const open = prefix.lastIndexOf('{{');
	if (open >= 0 && prefix.indexOf('}}', open) < 0) {
		const close = text.slice(column).startsWith('}}') ? '' : '}}';
		const items = [
			...variables.map(item => ({ label: item.name, insert: `${item.name}${close}`, detail: item.detail })),
			...document.requests.filter(request => request.name).flatMap(request => [
				{ label: `${request.name}.response.body.$.`, insert: `${request.name}.response.body.$.`, detail: 'A value of its last response' },
				{ label: `${request.name}.response.headers.`, insert: `${request.name}.response.headers.`, detail: 'A header of its last response' },
			]),
			...DYNAMIC.map(([name, detail]) => ({ label: name, insert: `${name.replace(' NAME', ' ')}${close}`, detail })),
		];
		return { kind: 'variable', replaceFrom: open + 2, items };
	}
	const request = document.requests.find(item => line >= item.start && line < item.end);
	const block = request;
	const atStart = /^[A-Za-z]*$/.test(prefix);
	if (atStart && (!block || line <= block.line)) {
		return { kind: 'method', replaceFrom: 0, items: METHODS.filter(method => !['CONNECT', 'WEBSOCKET', 'GRPC'].includes(method)).map(method => ({ label: method, insert: `${method} ` })) };
	}
	if (!block || line <= block.line) {
		return;
	}
	for (let i = block.line + 1; i <= line; i++) {
		if (!document.lines[i]?.trim() && i < line) {
			return;
		}
	}
	const value = /^(Content-Type|Accept):[ \t]*/i.exec(prefix);
	if (value) {
		return { kind: 'value', replaceFrom: value[0].length, items: MEDIA_TYPES.map(type => ({ label: type, insert: type })) };
	}
	if (prefix === '' || HEADER_NAME.test(prefix)) {
		return { kind: 'header', replaceFrom: 0, items: HEADERS.map(name => ({ label: name, insert: `${name}: ` })) };
	}
}

const symbols = document => document.requests.map(request => {
	let end = request.end - 1;
	while (end > request.line && !document.lines[end].trim()) {
		end--;
	}
	return { name: label(request).slice(0, 200), detail: `${request.method} ${request.url}`.slice(0, 200), start: request.start, line: request.line, end };
});

module.exports = { foldingRanges, bracketRanges, problems, completions, symbols };
