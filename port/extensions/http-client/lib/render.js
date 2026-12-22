'use strict';
// The text of a response document: status, time and size, then the headers (a folding region), then the body.
const { mask } = require('./variables');

const formatSize = bytes => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const formatTime = ms => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`);

// Re-indents JSON keeping every literal as sent: parsing would round large numbers.
function prettyJson(text) {
	try {
		JSON.parse(text);
	} catch {
		return undefined;
	}
	const out = [];
	let depth = 0;
	const newline = () => out.push('\n', '  '.repeat(Math.min(depth, 64)));
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let end = i + 1;
			while (text[end] !== '"') {
				end += text[end] === '\\' ? 2 : 1;
			}
			out.push(text.slice(i, end + 1));
			i = end;
		} else if (c === '{' || c === '[') {
			let next = i + 1;
			while (' \t\r\n'.includes(text[next])) {
				next++;
			}
			if (text[next] === (c === '{' ? '}' : ']')) {
				out.push(c, text[next]);
				i = next;
			} else {
				out.push(c);
				depth++;
				newline();
			}
		} else if (c === '}' || c === ']') {
			depth--;
			newline();
			out.push(c);
		} else if (c === ',') {
			out.push(c);
			newline();
		} else if (c === ':') {
			out.push(': ');
		} else if (!' \t\r\n'.includes(c)) {
			out.push(c);
		}
	}
	return out.join('');
}

const headerValue = (headers, name) => headers.find(([key]) => key.toLowerCase() === name)?.[1];

function isBinary(type, body) {
	const media = (type ?? '').split(';')[0].trim().toLowerCase();
	if (/^(image\/(?!svg)|audio\/|video\/|font\/)|^application\/(octet-stream|pdf|zip|gzip|x-tar|wasm|protobuf|x-protobuf)$/.test(media)) {
		return true;
	}
	return body.subarray(0, 8192).includes(0);
}

function decodeText(type, body) {
	const charset = /charset=["']?([A-Za-z0-9._-]+)/i.exec(type ?? '')?.[1];
	try {
		return new TextDecoder(charset || 'utf-8').decode(body);
	} catch {
		return body.toString('utf8');
	}
}

// Control characters would otherwise reach the editor from a server.
const clean = text => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '�').replace(/\r\n?/g, '\n');

// exchange: { request: {method, url}, secrets, sentAt, head, body, truncated, interrupted, decoded, wireSize, totalMs,
// error, running, environment }. Returns { text, headerLines: [first, last] | undefined }.
function render(exchange) {
	const { head } = exchange;
	const lines = [];
	const shown = url => mask(url, exchange.secrets ?? []);
	const origin = `${exchange.request.method} ${shown(exchange.request.url)}${exchange.environment ? `  (${exchange.environment})` : ''}`;
	if (!head) {
		if (exchange.error) {
			lines.push('Request Failed', '', ...clean(mask(exchange.error, exchange.secrets ?? [])).split('\n'), '', origin);
		} else {
			lines.push('Sending...', '', origin);
		}
		return { text: `${lines.join('\n')}\n` };
	}
	const body = exchange.body ?? Buffer.alloc(0);
	lines.push(clean(`HTTP/${head.httpVersion} ${head.status} ${head.statusText}`));
	const size = `Size: ${formatSize(body.length)}${exchange.decoded ? ` (${formatSize(exchange.wireSize)} compressed)` : ''}`;
	lines.push(exchange.running
		? `Receiving... ${formatSize(body.length)}, first byte after ${formatTime(head.firstByteMs)}`
		: `Time: ${formatTime(exchange.totalMs)} (first byte ${formatTime(head.firstByteMs)})   ${size}`);
	lines.push(origin);
	if (head.insecure) {
		lines.push('Warning: the certificate was not verified (# @insecure).');
	}
	for (const redirect of head.redirects) {
		lines.push(clean(`Redirect ${redirect.status} to ${shown(redirect.to)}${redirect.dropped.length ? `, not sending ${redirect.dropped.join(', ')}` : ''}`));
	}
	if (head.proxy) {
		lines.push(`Proxy: ${head.proxy}`);
	}
	if (head.note) {
		lines.push(clean(`Note: ${head.note}`));
	}
	if (exchange.truncated) {
		lines.push(`Note: the body is cut at ${formatSize(body.length)}. The rest was not read.`);
	}
	if (exchange.interrupted) {
		lines.push(clean(`Note: incomplete. ${exchange.interrupted}`));
	}
	lines.push('', `Headers (${head.headers.length})`);
	const first = lines.length - 1;
	for (const [name, value] of head.headers) {
		lines.push(clean(`    ${name}: ${value}`).replace(/\n/g, ' '));
	}
	const headerLines = head.headers.length ? [first, lines.length - 1] : undefined;
	lines.push('');
	const type = headerValue(head.headers, 'content-type');
	if (!body.length) {
		lines.push(exchange.running ? '' : 'No body.');
	} else if (isBinary(type, body)) {
		lines.push(clean(`Binary body (${(type ?? 'unknown type').split(';')[0]}, ${formatSize(body.length)}). Use Save Body to File above.`));
	} else {
		const text = decodeText(type, body);
		const trimmed = text.trim();
		const json = !exchange.running && !exchange.truncated && text.length <= 2 * 1024 * 1024 && (/json/i.test(type ?? '') || trimmed.startsWith('{') || trimmed.startsWith('['));
		lines.push(clean((json && prettyJson(trimmed)) || text));
	}
	return { text: `${lines.join('\n')}\n`, headerLines };
}

module.exports = { render, prettyJson, isBinary, decodeText, headerValue, formatSize, formatTime };
