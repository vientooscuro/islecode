'use strict';
// A parsed request with its variables expanded and its body assembled.
const fs = require('fs');
const path = require('path');
const { under, readRegular } = require('./files');

const MAX_FILE = 32 * 1024 * 1024;

// `< ./a.json` inserts the file as it is, `<@ ./a.json` (REST Client) expands its variables.
function include(text) {
	const match = /^<(@[A-Za-z0-9-]*)?[ \t]+(\S.*)$/.exec(text);
	return match ? { path: match[2].trim(), expand: match[1] !== undefined, encoding: match[1]?.slice(1) || undefined } : undefined;
}

const header = (headers, name) => headers.find(([key]) => key.toLowerCase() === name)?.[1];

function basic(value) {
	const match = /^Basic[ \t]+([^ \t:]+)(?::|[ \t]+)(.*)$/i.exec(value);
	return match ? `Basic ${Buffer.from(`${match[1]}:${match[2].trim()}`).toString('base64')}` : value;
}

function targetUrl(raw, headers) {
	let text = raw.trim();
	if (text.startsWith('/')) {
		const host = header(headers, 'host');
		if (!host) {
			throw new Error('A URL that starts with / needs a Host header.');
		}
		text = `http://${host}${text}`;
	} else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
		text = `http://${text}`;
	}
	let url;
	try {
		url = new URL(text);
	} catch {
		throw new Error('The URL is not valid.');
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`Only http and https URLs can be sent, not ${url.protocol.slice(0, -1)}.`);
	}
	return url;
}

// options: { directory, roots, confirmOutside(resolvedPath, namedPath) -> Promise<boolean> }
// The link is followed once: what is checked, shown to the person and read is that one path.
async function readBodyFile(file, options) {
	const named = path.resolve(options.directory, file);
	let target;
	try {
		target = fs.realpathSync(named);
	} catch {
		throw new Error(`The body file ${file} does not exist.`);
	}
	if (!under(target, options.roots) && !await options.confirmOutside(target, named)) {
		throw new Error(`${file} is outside the workspace and was not sent.`);
	}
	return { file: target, data: readRegular(target, MAX_FILE, fs.constants.O_NOFOLLOW ?? 0) };
}

// { method, url, headers: [[name, value]], body: Buffer | undefined, parts: the pieces as cURL needs them,
// secrets }. Throws for what cannot be sent at all.
async function prepare(request, resolver, options) {
	const secrets = [];
	const errors = [...request.errors.map(error => error.message)];
	const expand = text => {
		const result = resolver.expand(text);
		secrets.push(...result.secrets);
		errors.push(...result.errors);
		return result.value;
	};
	let method = request.method;
	const rawUrl = expand(request.url);
	let headers = request.headers.map(item => [item.name, expand(item.value)]);
	if (errors.length) {
		throw new Error([...new Set(errors)].join('\n'));
	}
	const url = targetUrl(rawUrl, headers);
	if (url.username || url.password) {
		const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
		if (header(headers, 'authorization') === undefined) {
			headers.push(['Authorization', `Basic ${Buffer.from(credentials).toString('base64')}`]);
		}
		secrets.push(url.password);
		url.username = '';
		url.password = '';
	}
	headers = headers.map(([name, value]) => [name, name.toLowerCase() === 'authorization' ? basic(value) : value]);

	const graphql = method === 'GRAPHQL' || header(headers, 'x-request-type')?.toLowerCase() === 'graphql';
	const type = header(headers, 'content-type')?.toLowerCase() ?? '';
	const form = type.startsWith('application/x-www-form-urlencoded');
	const multipart = type.startsWith('multipart/');
	const lines = [];
	for (const { text } of request.body) {
		const found = include(text);
		if (found) {
			let { file, data } = await readBodyFile(expand(found.path), options);
			if (found.expand) {
				data = Buffer.from(expand(data.toString(found.encoding === 'latin1' ? 'latin1' : 'utf8')));
			}
			lines.push({ data, file });
		} else {
			lines.push({ text: expand(text) });
		}
	}

	let body;
	if (graphql) {
		method = 'POST';
		const text = lines.map(line => line.text ?? line.data.toString('utf8'));
		// The query, an empty line, then the variables as JSON.
		let split = -1;
		for (let i = text.length - 1; i > 0 && split < 0; i--) {
			if (!text[i - 1].trim() && text[i].startsWith('{')) {
				split = i;
			}
		}
		let variables;
		if (split >= 0) {
			try {
				variables = JSON.parse(text.slice(split).join('\n'));
			} catch {
				split = -1;
			}
		}
		const query = text.slice(0, split < 0 ? text.length : split).join('\n').trim();
		body = Buffer.from(JSON.stringify(variables === undefined ? { query } : { query, variables }));
		headers = headers.filter(([name]) => name.toLowerCase() !== 'x-request-type');
		if (header(headers, 'content-type') === undefined) {
			headers.push(['Content-Type', 'application/json']);
		}
	} else if (lines.length) {
		if (multipart) {
			const chunks = [];
			for (const line of lines) {
				chunks.push(line.data ?? Buffer.from(line.text), Buffer.from('\r\n'));
			}
			body = Buffer.concat(chunks);
		} else if (form && lines.every(line => line.text !== undefined)) {
			// Parameters may go one per line, each starting with &.
			body = Buffer.from(lines.map(line => line.text.trim()).join(''));
		} else {
			const chunks = [];
			lines.forEach((line, index) => {
				if (index) {
					chunks.push(Buffer.from('\n'));
				}
				chunks.push(line.data ?? Buffer.from(line.text));
			});
			body = Buffer.concat(chunks);
		}
	}
	if (errors.length) {
		throw new Error([...new Set(errors)].join('\n'));
	}
	for (const [name, value] of headers) {
		if (/[\r\n\0]/.test(value)) {
			throw new Error(`The value of ${name} holds a line break.`);
		}
		// Node sends header values as Latin-1.
		if (/[^\t\x20-\xff]/.test(value)) {
			throw new Error(`The value of ${name} holds characters a header cannot carry.`);
		}
	}
	return { method, url, headers, body, parts: { lines, multipart, graphql }, secrets };
}

module.exports = { prepare, include, header, targetUrl };
