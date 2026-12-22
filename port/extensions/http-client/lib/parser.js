'use strict';
// The .http format where IntelliJ's HTTP Client and the REST Client extension agree, read line by line.

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT', 'GRAPHQL', 'WEBSOCKET', 'GRPC'];
const UNSENDABLE = new Set(['CONNECT', 'WEBSOCKET', 'GRPC']);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~{}-]+$/;

const isSeparator = line => line.startsWith('###');
const isComment = text => text.startsWith('#') || text.startsWith('//');

// `# @name login`, `// @timeout = 30`
function directive(text) {
	const match = /^(?:#|\/\/)[ \t]*@([A-Za-z-]+)(?:[ \t]*=[ \t]*|[ \t]+|$)(.*)$/.exec(text);
	return match ? { key: match[1].toLowerCase(), value: match[2].trim() } : undefined;
}

// `@host = example.test`
function variable(text) {
	const match = /^@([^\s=]+)[ \t]*=(.*)$/.exec(text);
	return match ? { name: match[1], value: match[2].trim() } : undefined;
}

// Seconds, or a number with ms, s or m.
function duration(value) {
	const match = /^(\d{1,9})[ \t]*(ms|s|m)?$/.exec(value);
	if (!match) {
		return undefined;
	}
	const ms = Number(match[1]) * (match[2] === 'ms' ? 1 : match[2] === 'm' ? 60_000 : 1000);
	return ms > 0 ? Math.min(ms, 3_600_000) : undefined;
}

function requestLine(text) {
	let method = 'GET';
	let explicit = false;
	let url = text;
	const space = text.search(/[ \t]/);
	const first = space < 0 ? text : text.slice(0, space);
	if (METHODS.includes(first)) {
		method = first;
		explicit = true;
		url = space < 0 ? '' : text.slice(space).trim();
	}
	let version;
	const last = Math.max(url.lastIndexOf(' '), url.lastIndexOf('\t'));
	if (/^HTTP\/[\d.]{1,4}$/.test(url.slice(last + 1))) {
		version = url.slice(last + 1);
		url = url.slice(0, last + 1).trim();
	}
	return { method, explicit, url, version };
}

function isHandlerStart(line) {
	return /^>[ \t]*\{%/.test(line) || /^>[ \t]+\S+\.(js|http)[ \t]*$/.test(line) || /^>>!?[ \t]+\S/.test(line) || /^<>[ \t]+\S/.test(line);
}

// A request between two separators, or nothing when the block holds only comments and variables.
function parseBlock(lines, start, end, title, document) {
	const settings = {};
	const errors = [];
	const notes = [];
	let name;
	let index = start;
	for (; index < end; index++) {
		const text = lines[index].trim();
		if (!text) {
			continue;
		}
		const found = directive(text);
		if (found) {
			if (found.key === 'name') {
				name = found.value.split(/\s/)[0] || undefined;
			} else if (found.key === 'insecure') {
				settings.insecure = true;
			} else if (found.key === 'no-redirect') {
				settings.noRedirect = true;
			} else if (found.key === 'no-log') {
				settings.noLog = true;
			} else if (found.key === 'timeout') {
				settings.timeoutMs = duration(found.value);
				if (settings.timeoutMs === undefined) {
					errors.push({ line: index, message: 'Timeout takes a number of seconds, or a number with ms, s or m.' });
				}
			}
			continue;
		}
		if (isComment(text)) {
			continue;
		}
		const defined = variable(text);
		if (defined) {
			document.variables.push({ ...defined, line: index });
			continue;
		}
		if (text.startsWith('@')) {
			errors.push({ line: index, message: 'A variable is defined as @name = value.' });
			continue;
		}
		break;
	}
	if (index >= end) {
		return;
	}

	const line = index;
	const head = requestLine(lines[index].trim());
	const request = { name, title, start, end, line, method: head.method, url: head.url, version: head.version, headers: [], body: [], bodyStart: undefined, bodyEnd: undefined, settings, errors, notes, handler: undefined };
	if (!head.url) {
		errors.push({ line, message: `${head.method} needs a URL.` });
	}
	if (UNSENDABLE.has(head.method)) {
		errors.push({ line, message: `${head.method} requests are not supported.` });
	}
	if (head.explicit === false && /\s/.test(head.url)) {
		errors.push({ line, message: 'Expected a method and a URL.' });
	}

	// The URL goes on in indented lines, or lines starting with ? or &.
	for (index++; index < end; index++) {
		const raw = lines[index];
		const text = raw.trim();
		if (!text || !(/^[ \t]/.test(raw) || text.startsWith('?') || text.startsWith('&'))) {
			break;
		}
		if (isComment(text)) {
			continue;
		}
		if (/^[A-Za-z][A-Za-z0-9-]*:([ \t]|$)/.test(text)) {
			break;
		}
		const rest = requestLine(text);
		request.url += rest.url;
		request.version = rest.version ?? request.version;
	}

	for (; index < end; index++) {
		const text = lines[index].trim();
		if (!text) {
			index++;
			break;
		}
		if (isHandlerStart(lines[index])) {
			break;
		}
		if (isComment(text)) {
			continue;
		}
		const colon = text.indexOf(':');
		const key = colon > 0 ? text.slice(0, colon).trim() : '';
		if (!key || !HEADER_NAME.test(key)) {
			errors.push({ line: index, message: colon > 0 ? 'Malformed header name.' : 'Malformed header: expected Name: value. A body starts after an empty line.' });
			continue;
		}
		request.headers.push({ name: key, value: text.slice(colon + 1).trim(), line: index });
	}

	let last = index;
	for (; index < end; index++) {
		const raw = lines[index];
		if (isHandlerStart(raw)) {
			break;
		}
		request.body.push({ text: raw, line: index });
		if (raw.trim()) {
			last = index + 1;
		}
	}
	while (request.body.length && !request.body[request.body.length - 1].text.trim()) {
		request.body.pop();
	}
	while (request.body.length && !request.body[0].text.trim()) {
		request.body.shift();
	}
	if (request.body.length) {
		request.bodyStart = request.body[0].line;
		request.bodyEnd = last - 1;
	}

	for (; index < end; index++) {
		const raw = lines[index];
		if (/^>[ \t]*\{%/.test(raw) || /^>[ \t]+\S+\.js[ \t]*$/.test(raw)) {
			const from = index;
			if (raw.includes('{%')) {
				while (index < end - 1 && !lines[index].includes('%}')) {
					index++;
				}
			}
			request.handler ??= { line: from, end: index };
			notes.push({ line: from, message: 'JavaScript response handlers are not run.' });
		} else if (/^>>!?[ \t]+\S/.test(raw)) {
			notes.push({ line: index, message: 'Saving a response to a file from the request is not supported. Use Save Body to File in the response.' });
		}
	}
	return request;
}

function splitLines(text) {
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].endsWith('\r')) {
			lines[i] = lines[i].slice(0, -1);
		}
	}
	return lines;
}

function parse(text) {
	const lines = splitLines(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
	const document = { lines, variables: [], requests: [] };
	let start = 0;
	let title = '';
	for (let index = 0; index <= lines.length; index++) {
		if (index < lines.length && !isSeparator(lines[index])) {
			continue;
		}
		const request = parseBlock(lines, start, index, title, document);
		if (request) {
			// The separator and the comments above belong to the request.
			request.start = start > 0 ? start - 1 : 0;
			document.requests.push(request);
		}
		if (index < lines.length) {
			title = lines[index].replace(/^#+/, '').trim();
			start = index + 1;
		}
	}
	return document;
}

// The request whose block holds the line, else the next one below it.
function requestAt(document, line) {
	return document.requests.find(request => line < request.end) ?? document.requests[document.requests.length - 1];
}

const label = request => request.name ?? (request.title || `${request.method} ${request.url}`);

module.exports = { parse, requestAt, label, splitLines, duration, METHODS, HEADER_NAME };
