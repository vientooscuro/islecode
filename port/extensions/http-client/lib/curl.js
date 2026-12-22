'use strict';
// A prepared request as a POSIX cURL command, and a cURL command as an .http request.
const { header } = require('./prepare');

const quote = text => (/^[A-Za-z0-9_\-./:=@,+]+$/.test(text) ? text : `'${text.replace(/'/g, '\'\\\'\'')}'`);

// The fields of a multipart body as -F arguments, or nothing when it does not have that shape.
// -F reads a comma as the next file and a semicolon as an option, unless the value is in double quotes.
const formValue = text => (/[,;"\\\s]/.test(text) ? `"${text.replace(/[\\"]/g, '\\$&')}"` : text);

// The parts of an -F value between semicolons outside its double quotes, with the quotes taken off.
function formParts(text) {
	const parts = [''];
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"' && (quoted || /(^|=)$/.test(parts.at(-1)))) {
			quoted = !quoted;
		} else if (c === ';' && !quoted) {
			parts.push('');
		} else {
			parts[parts.length - 1] += quoted && c === '\\' && /[\\"]/.test(text[i + 1] ?? '') ? text[++i] : c;
		}
	}
	return parts;
}

function formArguments(prepared) {
	const boundary = /boundary="?([^";]+)"?/i.exec(header(prepared.headers, 'content-type') ?? '')?.[1];
	if (!boundary) {
		return;
	}
	const fields = [];
	let field;
	let state = 'outside';
	for (const line of prepared.parts.lines) {
		if (line.text === `--${boundary}` || line.text === `--${boundary}--`) {
			if (field) {
				fields.push(field);
			}
			field = line.text.endsWith(`${boundary}--`) ? undefined : { values: [] };
			state = field ? 'headers' : 'outside';
		} else if (state === 'headers') {
			if (line.text === '') {
				state = 'value';
				continue;
			}
			const disposition = /^content-disposition:\s*form-data;(.*)$/i.exec(line.text ?? '');
			const type = /^content-type:\s*(.*)$/i.exec(line.text ?? '');
			if (disposition) {
				field.name = /\bname="([^"]*)"/.exec(disposition[1])?.[1];
				field.filename = /\bfilename="([^"]*)"/.exec(disposition[1])?.[1];
			} else if (type) {
				field.type = type[1].trim();
			} else {
				return;
			}
		} else if (state === 'value') {
			field.values.push(line);
		} else {
			return;
		}
	}
	const args = [];
	for (const { name, filename, type, values } of fields) {
		if (!name || name.includes('=')) {
			return;
		}
		if (values.length === 1 && values[0].file) {
			if (type && /[;,"\\]/.test(type)) {
				return;
			}
			const suffix = `${type ? `;type=${type}` : ''}${filename ? `;filename=${formValue(filename)}` : ''}`;
			args.push(['-F', `${name}=@${formValue(values[0].file)}${suffix}`]);
		} else if (!values.some(value => value.file)) {
			args.push(['--form-string', `${name}=${values.map(value => value.text).join('\n')}`]);
		} else {
			return;
		}
	}
	return args.length ? args : undefined;
}

function toCurl(prepared, settings = {}) {
	const args = [];
	const { method, url, body, parts } = prepared;
	const first = ['curl'];
	if (method === 'HEAD') {
		first.push('--head');
	} else if (method !== (body === undefined ? 'GET' : 'POST')) {
		first.push('-X', method);
	}
	first.push(quote(url.href));
	if (!settings.noRedirect) {
		args.push(['-L']);
	}
	if (settings.insecure) {
		args.push(['-k']);
	}
	if (settings.timeoutMs) {
		args.push(['--max-time', String(settings.timeoutMs / 1000)]);
	}
	const form = body !== undefined && parts.multipart ? formArguments(prepared) : undefined;
	for (const [name, value] of prepared.headers) {
		// cURL writes its own boundary for -F.
		if (!(form && name.toLowerCase() === 'content-type')) {
			// `Name;` is how cURL sends a header with no value.
			args.push(['-H', value === '' ? `${name};` : `${name}: ${value}`]);
		}
	}
	if (form) {
		args.push(...form);
	} else if (body !== undefined) {
		const single = !parts.graphql && parts.lines.length === 1 && parts.lines[0].file;
		if (single) {
			args.push(['--data-binary', `@${single}`]);
		} else {
			const text = body.toString('utf8');
			if (!Buffer.from(text).equals(body) || text.includes('\0')) {
				throw new Error('The body holds binary data that a cURL command line cannot carry.');
			}
			args.push(['--data-raw', text]);
		}
	}
	return [first.join(' '), ...args.map(arg => arg.map((part, index) => (index ? quote(part) : part)).join(' '))].join(' \\\n  ');
}

const ANSI = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', '\'': '\'', '"': '"' };

// The words of a POSIX command line: quotes, $'…', backslashes and line continuations. Nothing is expanded or run.
function words(text) {
	const list = [];
	let word;
	let i = 0;
	const add = part => {
		word = (word ?? '') + part;
	};
	const end = () => {
		if (word !== undefined) {
			list.push(word);
			word = undefined;
		}
	};
	while (i < text.length) {
		const c = text[i];
		if (c === '\\') {
			const next = text[i + 1] === '\r' ? 2 : 1;
			if (text[i + next] === '\n') {
				i += next + 1;
			} else {
				add(text[i + 1] ?? '');
				i += 2;
			}
		} else if (c === '\'') {
			const close = text.indexOf('\'', i + 1);
			if (close < 0) {
				throw new Error('A quote is not closed.');
			}
			add(text.slice(i + 1, close));
			i = close + 1;
		} else if (c === '"') {
			add('');
			for (i++; i < text.length && text[i] !== '"'; i++) {
				if (text[i] === '\\' && '"\\$`\n'.includes(text[i + 1])) {
					i++;
					if (text[i] === '\n') {
						continue;
					}
				}
				add(text[i]);
			}
			if (i >= text.length) {
				throw new Error('A quote is not closed.');
			}
			i++;
		} else if (c === '$' && text[i + 1] === '\'') {
			add('');
			for (i += 2; i < text.length && text[i] !== '\''; i++) {
				if (text[i] !== '\\') {
					add(text[i]);
					continue;
				}
				const next = text[++i];
				const hex = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
				const digits = hex ? /^[0-9a-fA-F]+/.exec(text.slice(i + 1, i + 1 + hex))?.[0] : undefined;
				if (digits) {
					add(String.fromCodePoint(Math.min(parseInt(digits, 16), 0x10ffff)));
					i += digits.length;
				} else {
					add(ANSI[next] ?? `\\${next}`);
				}
			}
			if (i >= text.length) {
				throw new Error('A quote is not closed.');
			}
			i++;
		} else if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
			end();
			i++;
		} else if (c === ';' || c === '|' || c === '&') {
			// The command ends here: what follows is another command.
			break;
		} else {
			add(c);
			i++;
		}
	}
	end();
	return list;
}

const LONG = {
	'request': 'X', 'header': 'H', 'data': 'd', 'form': 'F', 'user': 'u', 'user-agent': 'A', 'referer': 'e', 'cookie': 'b', 'get': 'G',
	'head': 'I', 'insecure': 'k', 'location': 'L', 'max-time': 'm', 'output': 'o', 'silent': 's', 'show-error': 'S', 'verbose': 'v',
	'include': 'i', 'fail': 'f', 'write-out': 'w', 'proxy': 'x', 'compressed': 'compressed', 'url': 'url', 'data-raw': 'data-raw',
	'data-binary': 'data-binary', 'data-ascii': 'd', 'data-urlencode': 'data-urlencode', 'form-string': 'form-string', 'json': 'json',
	'connect-timeout': 'connect-timeout', 'retry': 'retry', 'globoff': 'g', 'no-buffer': 'N', 'http1.1': 'http1.1', 'http2': 'http2',
};
const TAKES_VALUE = new Set(['X', 'H', 'd', 'F', 'u', 'A', 'e', 'b', 'm', 'o', 'w', 'x', 'url', 'data-raw', 'data-binary', 'data-urlencode', 'form-string', 'json', 'connect-timeout', 'retry']);
const IGNORED = new Set(['o', 's', 'S', 'v', 'i', 'f', 'w', 'L', 'compressed', 'connect-timeout', 'retry', 'g', 'N', 'http1.1', 'http2']);

function parseCurl(command) {
	let text = command.trim().replace(/^\$\s+/, '');
	if (/^curl(\.exe)?\s[^\n]*\^\r?\n/.test(text) || text.includes('^"')) {
		throw new Error('This is the Windows cmd form. Copy as cURL (bash) instead.');
	}
	const list = words(text);
	if (!/^(.*\/)?curl(\.exe)?$/.test(list[0] ?? '')) {
		throw new Error('This is not a cURL command.');
	}
	const result = { method: undefined, url: undefined, headers: [], data: [], form: [], insecure: false, get: false, warnings: [] };
	const has = name => result.headers.some(([key]) => key.toLowerCase() === name);
	const take = (option, value) => {
		switch (option) {
			case 'X': result.method = value.toUpperCase(); break;
			case 'H': {
				const colon = value.indexOf(':');
				if (colon > 0) {
					const rest = value.slice(colon + 1).trim();
					if (rest) {
						result.headers.push([value.slice(0, colon).trim(), rest]);
					}
				} else if (value.endsWith(';')) {
					result.headers.push([value.slice(0, -1).trim(), '']);
				}
				break;
			}
			case 'd':
			case 'data-binary':
				result.data.push(value.startsWith('@') ? { file: value.slice(1) } : { text: value });
				break;
			case 'data-raw': result.data.push({ text: value }); break;
			case 'data-urlencode': {
				const match = /^([^=@]*)([=@])?([\s\S]*)$/.exec(value);
				const [, name, sign, rest] = match[2] ? match : [value, '', '=', value];
				if (sign === '@') {
					result.warnings.push(`--data-urlencode of a file is not imported: ${value}`);
				} else {
					result.data.push({ text: `${name ? `${name}=` : ''}${encodeURIComponent(rest)}` });
				}
				break;
			}
			case 'json':
				result.data.push(value.startsWith('@') ? { file: value.slice(1) } : { text: value });
				if (!has('content-type')) {
					result.headers.push(['Content-Type', 'application/json']);
				}
				if (!has('accept')) {
					result.headers.push(['Accept', 'application/json']);
				}
				break;
			case 'F':
			case 'form-string': {
				const equals = value.indexOf('=');
				const name = value.slice(0, equals);
				let rest = value.slice(equals + 1);
				if (option === 'F' && (rest.startsWith('@') || rest.startsWith('<'))) {
					const [file, ...attributes] = formParts(rest.slice(1));
					const attribute = key => attributes.find(item => item.startsWith(`${key}=`))?.slice(key.length + 1);
					result.form.push({ name, file, type: attribute('type'), filename: rest.startsWith('@') ? attribute('filename') ?? file.split('/').pop() : undefined });
				} else {
					let type;
					const at = option === 'F' ? rest.indexOf(';type=') : -1;
					if (at >= 0) {
						type = rest.slice(at + 6);
						rest = rest.slice(0, at);
					}
					result.form.push({ name, value: rest, type });
				}
				break;
			}
			case 'u': result.headers.push(['Authorization', `Basic ${value.includes(':') ? value : `${value}:`}`]); break;
			case 'A': result.headers.push(['User-Agent', value]); break;
			case 'e': result.headers.push(['Referer', value]); break;
			case 'b':
				if (value.includes('=')) {
					result.headers.push(['Cookie', value]);
				} else {
					result.warnings.push(`Cookies from a file are not imported: ${value}`);
				}
				break;
			case 'G': result.get = true; break;
			case 'I': result.method = 'HEAD'; break;
			case 'k': result.insecure = true; break;
			case 'm': result.timeout = value; break;
			case 'x': result.warnings.push('The proxy option is not imported: the client takes proxies from the environment.'); break;
			case 'url': result.url = value; break;
			default:
				if (!IGNORED.has(option)) {
					result.warnings.push(`Not imported: ${option.length > 1 ? '--' : '-'}${option}`);
				}
		}
	};
	for (let i = 1; i < list.length; i++) {
		const word = list[i];
		if (word.startsWith('--') && word.length > 2) {
			const equals = word.indexOf('=');
			const name = word.slice(2, equals < 0 ? undefined : equals);
			const option = Object.prototype.hasOwnProperty.call(LONG, name) ? LONG[name] : name;
			take(option, TAKES_VALUE.has(option) ? (equals < 0 ? list[++i] ?? '' : word.slice(equals + 1)) : '');
		} else if (word.startsWith('-') && word.length > 1) {
			for (let j = 1; j < word.length; j++) {
				const option = word[j];
				if (TAKES_VALUE.has(option)) {
					take(option, word.slice(j + 1) || (list[++i] ?? ''));
					break;
				}
				take(option, '');
			}
		} else {
			result.url ??= word;
		}
	}
	if (!result.url) {
		throw new Error('The cURL command has no URL.');
	}
	return result;
}

const oneLine = text => text.replace(/[\r\n\0]+/g, ' ');

// A long query goes one parameter per indented line.
function splitUrl(url) {
	if (url.length <= 100 || !url.includes('?')) {
		return [url];
	}
	const [head, ...parts] = url.split(/(?=[?&])/);
	return [head, ...parts.map(part => `    ${part}`)];
}

// Body lines the format would read as something else: they are left commented out, never silently reinterpreted.
const special = line => line.startsWith('###') || /^<@?[A-Za-z0-9-]*[ \t]/.test(line) || /^>[ \t]*\{%/.test(line) || /^(>>!?|<>|>)[ \t]+\S/.test(line);

function toHttp(command) {
	const parsed = parseCurl(command);
	const warnings = [...parsed.warnings];
	const headers = parsed.headers.map(([name, value]) => [oneLine(name), oneLine(value)]);
	const has = name => headers.some(([key]) => key.toLowerCase() === name);
	let url = oneLine(parsed.url).replace(/ /g, '%20');
	let method = parsed.method;
	const body = [];
	if (parsed.form.length) {
		method ??= 'POST';
		const boundary = 'HttpClientBoundary';
		const at = headers.findIndex(([name]) => name.toLowerCase() === 'content-type');
		if (at >= 0) {
			headers.splice(at, 1);
		}
		headers.push(['Content-Type', `multipart/form-data; boundary=${boundary}`]);
		for (const field of parsed.form) {
			body.push(`--${boundary}`);
			body.push(`Content-Disposition: form-data; name="${oneLine(field.name)}"${field.filename ? `; filename="${oneLine(field.filename)}"` : ''}`);
			if (field.type) {
				body.push(`Content-Type: ${oneLine(field.type)}`);
			}
			body.push('');
			body.push(...(field.file === undefined ? field.value.split(/\r?\n/) : [`< ${oneLine(field.file)}`]).map(text => ({ text, include: field.file !== undefined })));
		}
		body.push(`--${boundary}--`);
	} else if (parsed.data.length) {
		if (parsed.get) {
			url += `${url.includes('?') ? '&' : '?'}${parsed.data.map(item => item.text ?? '').join('&')}`.replace(/ /g, '%20');
		} else {
			method ??= 'POST';
			if (!has('content-type')) {
				headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
			}
			const form = headers.some(([name, value]) => name.toLowerCase() === 'content-type' && value.startsWith('application/x-www-form-urlencoded'));
			const files = parsed.data.filter(item => item.file !== undefined);
			if (files.length && parsed.data.length > 1) {
				warnings.push('Only the first body file is imported.');
			}
			if (files.length) {
				body.push({ text: `< ${oneLine(files[0].file)}`, include: true });
			} else {
				const joined = parsed.data.map(item => item.text).join('&');
				body.push(...(form && joined.length > 100 && !joined.includes('\n') ? joined.split(/(?=&)/) : joined.split(/\r?\n/)));
			}
		}
	}
	method ??= 'GET';
	const lines = [];
	const text = body.map(line => (typeof line === 'string' ? { text: line } : line));
	const blocked = text.some(line => !line.include && special(line.text));
	if (blocked) {
		warnings.push('The body has lines the .http format would read as a command. It is commented out: put it in a file and include it with < ./file.');
	}
	if ([url, ...headers.map(pair => pair[1]), ...text.map(line => line.text)].some(value => value.includes('{{'))) {
		warnings.push('The command holds {{…}}, which is read as a variable when the request is sent. Check it first.');
	}
	for (const warning of warnings) {
		lines.push(`# ${oneLine(warning)}`);
	}
	if (parsed.insecure) {
		lines.push('# @insecure');
	}
	if (parsed.timeout && /^\d+$/.test(parsed.timeout)) {
		lines.push(`# @timeout ${parsed.timeout}`);
	}
	// Above the request: in a body a # line is content.
	if (blocked) {
		lines.push(...text.map(line => `# ${line.text}`));
	}
	const [first, ...rest] = splitUrl(url);
	lines.push(`${method} ${first}`, ...rest);
	for (const [name, value] of headers) {
		lines.push(`${name}: ${value}`);
	}
	if (text.length && !blocked) {
		lines.push('', ...text.map(line => line.text));
	}
	return `${lines.join('\n')}\n`;
}

module.exports = { toCurl, toHttp, parseCurl, words, quote };
