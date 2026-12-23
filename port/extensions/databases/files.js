'use strict';

// CSV, TSV, JSON and NDJSON files as tables of an in-memory SQLite. The files are only read, and no
// row reaches the disk. The database lives in a child process: it can be killed inside a SQLite call,
// and it stays for the session so that a file is loaded once.

const { spawn } = require('node:child_process');
const { lstatSync, fstatSync, realpathSync, readdirSync, openSync, readSync, closeSync, constants } = require('node:fs');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { own } = require('./shared');
const { checkStatement } = require('./readonly');

const limits = { bytes: 200 << 20, rows: 2_000_000, columns: 2000, files: 100 };
const timeout = 40000;
const sampled = 1000;
const extension = /\.(csv|tsv|json|ndjson|jsonl)$/i;

const cp1251 = 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕї';
const cp1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

// Cyrillic words are runs of high bytes; accented Latin letters stand between ASCII ones.
function legacy(buffer) {
	let letters = 0, paired = 0;
	const end = Math.min(buffer.length, 1 << 20);
	for (let i = 0; i < end; i++) {
		if (buffer[i] < 0xc0) continue;
		letters++;
		if (buffer[i - 1] >= 0xc0 || buffer[i + 1] >= 0xc0) paired++;
	}
	return paired * 2 > letters ? 'windows-1251' : 'windows-1252';
}

function decode(buffer) {
	const [a, b, c] = buffer;
	if (a === 0xef && b === 0xbb && c === 0xbf) return buffer.toString('utf8', 3);
	let wide = a === 0xff && b === 0xfe ? 'le' : a === 0xfe && b === 0xff ? 'be' : undefined;
	let from = wide ? 2 : 0;
	if (!wide) {
		// UTF-16 without a mark: ASCII has a zero in every other byte.
		const head = Math.min(buffer.length, 4096) & ~1;
		let even = 0, odd = 0;
		for (let i = 0; i < head; i += 2) {
			if (!buffer[i]) even++;
			if (!buffer[i + 1]) odd++;
		}
		if (odd > head / 8 && !even) wide = 'le';
		else if (even > head / 8 && !odd) wide = 'be';
	}
	if (wide) {
		const body = buffer.subarray(from, from + ((buffer.length - from) & ~1));
		return (wide === 'be' ? body.swap16() : body).toString('utf16le');
	}
	try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch {}
	// A mostly valid UTF-8 file with a few broken bytes is not a legacy one.
	const lossy = buffer.toString('utf8');
	let good = 0, bad = 0;
	for (let i = 0; i < lossy.length && i < 1 << 20; i++) {
		const code = lossy.charCodeAt(i);
		if (code === 0xfffd) bad++;
		else if (code > 127) good++;
	}
	if (good > bad * 4) return lossy;
	const table = legacy(buffer) === 'windows-1251'
		? code => code >= 0xc0 ? String.fromCharCode(0x410 + code - 0xc0) : cp1251[code - 0x80]
		: code => code < 0xa0 ? cp1252[code - 0x80] : String.fromCharCode(code);
	return buffer.toString('latin1').replace(/[\x80-\xff]/g, char => table(char.charCodeAt(0)));
}

// RFC 4180, forgiving where nothing is lost: a quote inside a bare field is text, and so is
// whatever follows a closing quote. Yields one array of strings per record.
function* records(text, delimiter, name = 'The file') {
	const length = text.length;
	let at = 0, number = 0, quote = text.indexOf('"'), feed = text.indexOf('\n'), mac = false;
	// Old Mac files end lines with a lone carriage return.
	if (feed < 0 && text.includes('\r')) mac = true;
	const eol = mac ? '\r' : '\n';
	while (at < length) {
		number++;
		let end = text.indexOf(eol, at);
		if (end < 0) end = length;
		if (quote >= 0 && quote < at) quote = text.indexOf('"', at);
		if (quote < 0 || quote > end) {
			const line = text.slice(at, !mac && text[end - 1] === '\r' ? end - 1 : end);
			at = end + 1;
			if (line) yield line.split(delimiter);
			continue;
		}
		const fields = [];
		for (;;) {
			let value = '';
			if (text[at] === '"') {
				let from = ++at;
				for (;;) {
					const close = text.indexOf('"', from);
					if (close < 0) throw own(name + ': a quote opened in record ' + number + ' is never closed.');
					if (text[close + 1] !== '"') {
						value += text.slice(from, close);
						at = close + 1;
						break;
					}
					value += text.slice(from, close + 1);
					from = close + 2;
				}
			}
			let stop = at;
			while (stop < length && text[stop] !== delimiter && text[stop] !== eol) stop++;
			value += text.slice(at, !mac && text[stop] !== delimiter && text[stop - 1] === '\r' && stop > at ? stop - 1 : stop);
			fields.push(value);
			at = stop + 1;
			if (text[stop] !== delimiter) break;
		}
		yield fields;
	}
}

// The delimiter that splits the first records into the same number of fields most often.
function delimiterOf(text) {
	const head = text.slice(0, 1 << 16);
	let best = ',', score = 0;
	for (const delimiter of [',', ';', '\t', '|']) {
		const widths = new Map();
		let count = 0;
		try {
			for (const fields of records(head, delimiter)) {
				widths.set(fields.length, (widths.get(fields.length) ?? 0) + 1);
				if (++count === 50) break;
			}
		} catch {}
		for (const [width, times] of widths) {
			const value = width > 1 ? times / count * 1000 + Math.min(width, 999) : 0;
			if (value > score) best = delimiter, score = value;
		}
	}
	return best;
}

const integer = /^-?(0|[1-9]\d*)$/;
const real = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const comma = /^-?(0|[1-9]\d*),(\d+)$/;
const date = /^\d{4}-\d\d-\d\d([ T][\d:.+Z-]*)?$/;
const max = 2n ** 63n;

// What one text can be. Leading zeros, spaces and thousands separators keep it text.
function classify(value, commas) {
	if (integer.test(value)) {
		if (value.length <= 15) return 'integer';
		if (value.length > 20) return 'text';
		const n = BigInt(value);
		return n >= -max && n < max ? 'long' : 'text';
	}
	if (real.test(value)) return value.length <= 24 ? 'real' : 'text';
	return commas && value.length <= 24 && comma.test(value) ? 'comma' : 'text';
}

function inferred(rows, at, commas) {
	const seen = new Set();
	// "1,234" can be a thousands separator, so one fraction of another length must prove the comma.
	let sure = false;
	for (const row of rows) {
		const value = row[at];
		if (!value) continue;
		const kind = classify(value, commas);
		seen.add(kind);
		if (kind === 'text') return 'text';
		if (kind === 'comma' && !sure) sure = comma.exec(value)[2].length !== 3;
	}
	if (!seen.size) return 'text';
	if (seen.has('comma')) return sure && !seen.has('real') && !seen.has('long') ? 'comma' : 'text';
	if (seen.has('real')) return seen.has('long') ? 'text' : 'real';
	return 'integer';
}

const misfit = Symbol('misfit');
const converters = {
	text: value => value || null,
	integer(value) {
		if (!value) return null;
		const kind = classify(value);
		return kind === 'integer' ? Number(value) : kind === 'long' ? BigInt(value) : misfit;
	},
	real(value) {
		if (!value) return null;
		const kind = classify(value);
		return kind === 'real' || kind === 'integer' ? Number(value) : misfit;
	},
	comma(value) {
		if (!value) return null;
		const kind = classify(value, true);
		return kind === 'comma' || kind === 'integer' ? Number(value.replace(',', '.')) : misfit;
	},
};
const declared = { text: 'TEXT', integer: 'INTEGER', real: 'REAL', comma: 'REAL' };

// A first record is data when every column of numbers or dates has one in it too.
function headed(first, rows) {
	let typed = 0;
	const plain = value => date.test(value) || classify(value, true) !== 'text';
	const year = value => /^(19|20)\d\d$/.test(value);
	for (let at = 0; at < first.length; at++) {
		let found = false, all = true, years = true;
		for (const row of rows) {
			const value = row[at];
			if (!value) continue;
			found = true;
			if (!plain(value)) { all = false; break; }
			years &&= year(value);
		}
		if (!found || !all) continue;
		if (!first[at]) continue;
		// Years as headers over amounts are headers.
		if (!plain(first[at]) || (year(first[at]) && !years)) return true;
		typed++;
	}
	return !typed;
}

// SQLite compares names without case.
function unique(names, fallback) {
	const taken = new Set();
	return names.map((raw, i) => {
		const base = String(raw).replace(/\0/g, '').trim() || fallback + (i + 1);
		let name = base;
		for (let n = 2; taken.has(name.toLowerCase()); n++) name = base + '_' + n;
		taken.add(name.toLowerCase());
		return name;
	});
}

const quote = name => '"' + name.replaceAll('"', '""') + '"';

function fill(db, table, columns, types) {
	db.exec('drop table if exists ' + quote(table));
	db.exec('create table ' + quote(table) + ' (' + columns.map((name, i) => quote(name) + ' ' + types[i]).join(', ') + ')');
	return db.prepare('insert into ' + quote(table) + ' values (' + columns.map(() => '?').join(', ') + ')');
}

const tooMany = () => own('The source has more than ' + limits.rows.toLocaleString('en-US') + ' rows. Use a smaller file.');
const tooWide = name => own(name + ' has more than ' + limits.columns + ' columns.');

// Types come from a sample. A later value that does not fit turns its column into text and the
// table is loaded once more; so does a record longer than the header.
function loadDelimited(db, table, text, delimiter, name, room) {
	let start = 0;
	const hint = /^"?sep=(.)"?\r?\n/i.exec(text.slice(0, 16));
	if (hint) delimiter = hint[1], start = hint[0].length;
	const body = start ? text.slice(start) : text;
	delimiter ??= delimiterOf(body);
	const sample = [];
	for (const fields of records(body, delimiter, name)) {
		if (sample.push(fields) > sampled) break;
	}
	if (!sample.length) return 0;
	const header = headed(sample[0], sample.slice(1));
	if (header) sample.shift();
	const titles = header ? [...records(body.slice(0, headerEnd(body, delimiter)), delimiter, name)][0] : [];
	let width = header ? titles.length : 0;
	for (const fields of sample) if (fields.length > width && fields.slice(width).some(Boolean)) width = fields.length;
	if (width > limits.columns) throw tooWide(name);
	const kinds = Array.from({ length: width }, (_, at) => inferred(sample, at, delimiter !== ','));
	sample.length = 0;
	for (;;) {
		const columns = unique(Array.from({ length: kinds.length }, (_, i) => titles[i] ?? ''), 'column_');
		const insert = fill(db, table, columns, kinds.map(kind => declared[kind]));
		const convert = kinds.map(kind => converters[kind]);
		const failed = new Set();
		const values = new Array(kinds.length);
		let rows = 0, wider = kinds.length, skip = header;
		for (const fields of records(body, delimiter, name)) {
			if (skip) { skip = false; continue; }
			if (++rows > room) throw tooMany();
			if (fields.length > wider) {
				let last = fields.length;
				while (last > wider && !fields[last - 1]) last--;
				wider = last;
			}
			for (let i = 0; i < values.length; i++) {
				const value = convert[i](fields[i]);
				if (value === misfit) failed.add(i), values[i] = null;
				else values[i] = value ?? null;
			}
			if (!failed.size && wider === values.length) insert.run(...values);
		}
		if (!failed.size && wider === kinds.length) return rows;
		if (wider > limits.columns) throw tooWide(name);
		for (const i of failed) kinds[i] = 'text';
		while (kinds.length < wider) kinds.push('text');
	}
}

// Where the first record ends, quoted line breaks included.
function headerEnd(text, delimiter) {
	let quoted = false, start = true;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === '"') {
				if (text[i + 1] === '"') i++;
				else quoted = false;
			}
		} else if (c === '"' && start) quoted = true;
		else if ((c === '\n' || c === '\r') && i) return i + 1;
		start = !quoted && (c === delimiter || c === '\n' || c === '\r');
	}
	return text.length;
}

// JSON numbers past 2^53 are identifiers; their digits are kept where the engine tells them.
const exact = (key, value, context) => typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source
	&& integer.test(context.source) ? context.source : value;

// The parser's own messages quote the file, so none of them is passed on.
function parse(text, name, where) {
	try {
		return /\d{16}/.test(text) ? JSON.parse(text, exact) : JSON.parse(text);
	} catch {
		throw own(name + ': ' + where + ' is not valid JSON.');
	}
}

function objects(text, name, lines, room) {
	if (!lines) {
		const data = text.trim() ? parse(text, name, 'the file') : [];
		if (!Array.isArray(data)) throw own(name + ': expected an array of objects.');
		if (data.length > room) throw tooMany();
		return data;
	}
	const data = [];
	for (let at = 0, number = 1; at < text.length; number++) {
		let end = text.indexOf('\n', at);
		const last = end < 0;
		if (last) end = text.length;
		const line = text.slice(at, end).trim();
		at = end + 1;
		if (!line) continue;
		try {
			data.push(parse(line, name, 'line ' + number));
		} catch (error) {
			// A log that is being written ends in half a line.
			if (!last || !data.length) throw error;
		}
		if (data.length > room) throw tooMany();
	}
	return data;
}

const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : { value };

function loadJson(db, table, data, name) {
	const kinds = new Map();
	for (const item of data) {
		const row = record(item);
		for (const key in row) {
			if (!Object.hasOwn(row, key)) continue;
			let kind = kinds.get(key);
			if (kind === undefined && kinds.size === limits.columns) throw tooWide(name);
			const value = row[key];
			const next = value === null ? '' : typeof value === 'boolean' ? 'integer'
				: typeof value === 'number' ? Number.isSafeInteger(value) ? 'integer' : 'real' : 'text';
			kind = !kind ? next : !next || kind === next ? kind : kind === 'text' || next === 'text' ? 'text' : 'real';
			kinds.set(key, kind);
		}
	}
	if (!kinds.size) return 0;
	const keys = [...kinds.keys()];
	const insert = fill(db, table, unique(keys, 'column_'), keys.map(key => declared[kinds.get(key) || 'text']));
	const text = keys.map(key => kinds.get(key) === 'text');
	const values = new Array(keys.length);
	for (const item of data) {
		const row = record(item);
		for (let i = 0; i < keys.length; i++) {
			const value = Object.hasOwn(row, keys[i]) ? row[keys[i]] : null;
			values[i] = value === null || value === undefined ? null
				: typeof value === 'object' ? JSON.stringify(value)
				: typeof value === 'boolean' ? text[i] ? String(value) : value ? 1 : 0
				: text[i] && typeof value !== 'string' ? String(value) : value;
		}
		insert.run(...values);
	}
	return data.length;
}

// The paths were resolved when the person picked them. One that is a link now, or lies behind one,
// would read something else.
function entryOf(entry) {
	let stat, real;
	try {
		stat = lstatSync(entry);
		real = stat.isSymbolicLink() ? undefined : realpathSync(entry);
	} catch { throw own(path.basename(entry) + ' no longer exists.'); }
	if (real !== entry) throw own(path.basename(entry) + ' is now a link or leads elsewhere. Open it as data again.');
	return stat;
}

const stamped = (file, { size, mtimeMs, dev, ino }) => ({ file, size, mtimeMs, dev, ino });

// The files of a source with what tells that one of them changed. A folder gives its own files,
// not those of folders inside it, and no links, which could lead anywhere.
function listed(paths) {
	const files = [];
	for (const entry of paths) {
		const stat = entryOf(entry);
		if (stat.isDirectory()) {
			for (const child of readdirSync(entry, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
				if (!extension.test(child.name) || child.name.startsWith('.')) continue;
				const file = path.join(entry, child.name);
				const found = lstatSync(file);
				if (found.isFile()) files.push(stamped(file, found));
			}
		} else if (stat.isFile()) files.push(stamped(entry, stat));
		else throw own(path.basename(entry) + ' is not a file.');
		if (files.length > limits.files) throw own('A source reads up to ' + limits.files + ' files.');
	}
	if (!files.length) throw own('No CSV, TSV, JSON or NDJSON files here.');
	const bytes = files.reduce((sum, { size }) => sum + size, 0);
	if (bytes > limits.bytes) {
		throw own('The files are ' + Math.ceil(bytes / (1 << 20)) + ' MB. A source reads up to ' + (limits.bytes >> 20) + ' MB.');
	}
	return files;
}

// Reads the very file that was listed: one swapped since then is refused, a pipe cannot block,
// and one that grows is read no further than its listed size.
function content({ file, size, dev, ino }) {
	const name = path.basename(file);
	let descriptor;
	try {
		descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(descriptor);
		if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino) throw Error();
		const buffer = Buffer.allocUnsafe(Math.min(size, stat.size));
		let length = 0;
		for (let read; length < buffer.length && (read = readSync(descriptor, buffer, length, buffer.length - length, null)); length += read);
		return buffer.subarray(0, length);
	} catch {
		throw own(name + ' could not be read.');
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
}

function tableNames(files) {
	return unique(files.map(({ file }) => {
		const base = path.basename(file).replace(extension, '').replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '') || 'data';
		return /^\p{N}|^sqlite_/iu.test(base) ? 't_' + base : base;
	}), 'table_');
}

function open(files) {
	const bun = !!process.versions.bun;
	const db = bun ? new (require('bun:sqlite').Database)(':memory:', { safeIntegers: true })
		: new (require('node:sqlite').DatabaseSync)(':memory:');
	// Sorting must not spill to a temporary file.
	db.exec('pragma temp_store = memory');
	db.exec('begin');
	const names = tableNames(files);
	let room = limits.rows;
	files.forEach((source, i) => {
		const { file } = source;
		const name = path.basename(file), table = names[i], type = extension.exec(file)?.[1].toLowerCase();
		let text;
		try { text = decode(content(source)); } catch (error) { throw error.safe ? error : own(name + ' could not be decoded.'); }
		let rows = 0;
		if (type === 'json' || type === 'ndjson' || type === 'jsonl') {
			// A .json file can hold one object per line.
			const lines = type !== 'json' || /^\s*\{[^\n]*\}[ \t\r]*\n\s*\{/.test(text.slice(0, 1 << 16));
			rows = loadJson(db, table, objects(text, name, lines, room), name);
		} else rows = loadDelimited(db, table, text, type === 'tsv' ? '\t' : undefined, name, room);
		// An empty file is still a table of the source.
		if (!rows) db.exec('create table if not exists ' + quote(table) + ' ("column_1" TEXT)');
		room -= rows;
	});
	db.exec('commit');
	db.exec('pragma query_only = 1');
	return { db, names };
}

// Runs in the child: one JSON line per request and per reply.
function serve() {
	const watchdog = new Worker(`const { parentPort } = require('node:worker_threads');
		let timer;
		parentPort.on('message', ms => { clearTimeout(timer); if (ms) timer = setTimeout(() => process.kill(process.pid, 'SIGKILL'), ms); });`, { eval: true });
	watchdog.unref();
	const { sqliteReader } = require('./agent');
	let loaded, stamp;

	function current(paths) {
		const files = listed(paths);
		const next = JSON.stringify(files);
		if (next !== stamp) {
			loaded?.db.close();
			loaded = stamp = undefined;
			loaded = open(files);
			stamp = next;
		}
		return loaded;
	}

	function run({ paths, method, argument }) {
		if (method === 'query' || method === 'explain') {
			try { checkStatement(argument.text, 'sqlite'); } catch (error) {
				throw own('Files are read only. ' + error.message);
			}
		}
		let loaded;
		try {
			loaded = current(paths);
		} catch (error) {
			// A load error names a file, which a provider must not learn when rows are private.
			throw Object.assign(error, { hint: 'The files could not be loaded.' });
		}
		const { db, names } = loaded;
		if (method === 'catalog') return [...names].sort((a, b) => a.localeCompare(b)).map(name => ({ name, kind: 'Table' }));
		return sqliteReader(db)[method](argument);
	}

	let rest = [];
	const answer = line => {
		const request = JSON.parse(line);
		watchdog.postMessage(timeout);
		let reply;
		try {
			reply = { result: run(request) };
		} catch (error) {
			reply = { error: String(error.message).slice(0, 1000), safe: error.safe, hint: error.hint };
		}
		watchdog.postMessage(0);
		process.stdout.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
	};
	process.stdin.setEncoding('utf8').on('data', chunk => {
		let from = 0, end;
		while ((end = chunk.indexOf('\n', from)) >= 0) {
			rest.push(chunk.slice(from, end));
			const line = rest.join('');
			rest = [];
			from = end + 1;
			answer(line);
		}
		rest.push(chunk.slice(from));
	}).on('end', () => process.exit(0));
}

// The worker's side. One process serves the panel and the agent, one request at a time, so the
// files are in memory once. A cancel kills it only while it runs the canceller's own request.
function connect({ id, paths }) {
	let child, running, clients = 0, asked = 0, queue = Promise.resolve();

	// A killed process is heard no more: a reply already on its way must not reach the next request.
	function kill() {
		if (!child) return;
		child.stdout.removeAllListeners('data');
		child.stdout.destroy();
		child.removeAllListeners('close');
		child.kill('SIGKILL');
		child = undefined;
	}

	// The running request, if this process was asked it.
	function answered(process_, id) {
		const task = running;
		if (!task || task.process !== process_ || (id !== undefined && task.id !== id)) return;
		running = undefined;
		return task;
	}

	function start() {
		const process_ = child = spawn(process.execPath, [__filename, '--files'], { stdio: ['pipe', 'pipe', 'ignore'] });
		let parts = [];
		const fail = () => {
			if (child === process_) child = undefined;
			answered(process_)?.reject(own('The files could not be loaded.'));
		};
		process_.on('error', fail).on('close', fail);
		process_.stdin.on('error', () => {});
		process_.stdout.setEncoding('utf8').on('data', chunk => {
			const end = chunk.indexOf('\n');
			if (end < 0) return void parts.push(chunk);
			parts.push(chunk.slice(0, end));
			const line = parts.join('');
			parts = [];
			const reply = JSON.parse(line);
			const task = answered(process_, reply.id ?? null);
			if (!task) return;
			if (reply.error) task.reject(Object.assign(Error(reply.error), { safe: reply.safe, hint: reply.hint }));
			else task.resolve(reply.result);
		});
	}

	function client() {
		const mine = new Set();
		let closed;
		clients++;
		const call = (method, argument) => {
			const task = { id: ++asked };
			mine.add(task);
			const result = queue.then(() => new Promise((resolve, reject) => {
				if (task.killed) return reject(own('Cancelled.'));
				if (!child) start();
				Object.assign(task, { resolve, reject, process: child });
				running = task;
				child.stdin.write(JSON.stringify({ id: task.id, paths, method, argument }) + '\n');
			})).finally(() => {
				mine.delete(task);
				if (running === task) running = undefined;
			});
			queue = result.catch(() => {});
			return result;
		};
		const cancel = () => {
			for (const task of mine) {
				task.killed = true;
				if (running === task) {
					running = undefined;
					kill();
					task.reject(own('Cancelled.'));
				}
			}
		};
		return {
			catalog: () => call('catalog'),
			describe: item => call('describe', item),
			query: request => call('query', request),
			explain: request => call('explain', request),
			cancel,
			// The last one to leave ends the process.
			close() {
				cancel();
				if (closed) return;
				closed = true;
				if (--clients) return;
				kill();
				sources.delete(id);
			},
		};
	}

	return { client };
}

const sources = new Map();
// The clients of one login share its process.
function share(profile) {
	let source = sources.get(profile.id);
	if (!source) sources.set(profile.id, source = connect(profile));
	return source.client();
}

if (require.main === module && process.argv[2] === '--files') serve();

module.exports = { share, decode, records, delimiterOf, open, listed, limits, extension };
