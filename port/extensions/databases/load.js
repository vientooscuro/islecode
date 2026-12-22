'use strict';

// The process that combines rows from several sources: an in-memory SQLite that lives for one
// request. The rows arrive over a pipe and nothing is written to disk. A process, not a thread,
// because only a process can be stopped inside a SQLite call.

const { Worker } = require('node:worker_threads');

const timeout = 30000;
const integer = /^-?(0|[1-9]\d*)$/;
const numeric = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const int64 = value => {
	const n = BigInt(value);
	return n >= -(2n ** 63n) && n < 2n ** 63n ? n : undefined;
};

function family(type) {
	const base = String(type ?? '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/\b(unsigned|zerofill)\b/g, '').trim();
	if (base === 'bool' || base === 'boolean') return 'bool';
	if (/^((tiny|small|medium|big)?int(2|4|8|eger)?|(big|small)?serial|long|oid|year)$/.test(base)) return 'integer';
	if (/^(float[48]?|double( precision)?|real)$/.test(base)) return 'real';
	if (/^(numeric|decimal|dec|number)$/.test(base)) return 'decimal';
	// SQLite expressions and computed Ozma fields have no type; their values decide.
	return base && base !== 'computed' ? 'text' : undefined;
}

// The declared affinity of a column and how one of its texts is bound.
function column(type, rows, at) {
	const kind = family(type);
	const asIs = value => value;
	const number = value => value === null ? null : integer.test(value) ? int64(value) ?? value : numeric.test(value) ? Number(value) : value;
	if (kind === 'bool') {
		return ['INTEGER', value => value === null ? null : value === 'true' || value === '1' ? 1n : value === 'false' || value === '0' ? 0n : value];
	}
	if (kind === 'integer') return ['INTEGER', number];
	if (kind === 'real') return ['REAL', number];
	if (kind === 'text') return ['TEXT', asIs];
	// A decimal is a double, exact to 15 significant digits. REAL keeps 10.00 / 3 from being an
	// integer division. Whole numbers longer than that are identifiers and stay exact.
	let fraction = kind === 'decimal', long = false, found = false;
	for (const row of rows) {
		const value = row[at];
		if (value === null) continue;
		found = true;
		if (!numeric.test(value)) return ['TEXT', asIs];
		if (!integer.test(value)) fraction = true;
		else if (value.length > 15) {
			if (int64(value) === undefined) return ['TEXT', asIs];
			long = true;
		}
	}
	if (!found) return [kind ? 'REAL' : 'TEXT', asIs];
	return [fraction && !long ? 'REAL' : 'INTEGER', number];
}

const quote = name => '"' + name.replaceAll('"', '""') + '"';

// Sums of cents print as cents: 15 digits hide the last bit of a double.
const printed = value => value === null ? null : typeof value === 'number' ? String(Number(value.toPrecision(15)))
	: value instanceof Uint8Array ? '[' + value.length + ' bytes]' : String(value);

function combine({ tables, text, limit }) {
	const bun = !!process.versions.bun;
	const db = bun ? new (require('bun:sqlite').Database)(':memory:', { safeIntegers: true })
		: new (require('node:sqlite').DatabaseSync)(':memory:');
	// Sorting must not spill to a temporary file.
	db.exec('pragma temp_store = memory');
	db.exec('begin');
	for (const { name, columns, rows } of tables) {
		const typed = columns.map(({ type }, at) => column(type, rows, at));
		db.exec('create table ' + quote(name) + ' (' + columns.map((c, i) => quote(c.name) + ' ' + typed[i][0]).join(', ') + ')');
		const insert = db.prepare('insert into ' + quote(name) + ' values (' + columns.map(() => '?').join(', ') + ')');
		const bind = typed.map(([, convert]) => convert);
		const values = new Array(columns.length);
		for (const row of rows) {
			for (let i = 0; i < values.length; i++) values[i] = bind[i](row[i] ?? null);
			insert.run(...values);
		}
	}
	db.exec('commit');
	db.exec('pragma query_only = 1');
	let statement;
	// Preparing reads the schema and no rows, so its message is safe to pass on.
	try { statement = db.prepare(text); } catch (error) { throw Object.assign(error, { safe: true }); }
	let names;
	if (bun) {
		names = statement.columnNames;
		if (new Set(names).size !== names.length) throw Object.assign(Error('Use distinct column aliases for SQLite results.'), { safe: true });
	} else {
		statement.setReadBigInts(true);
		statement.setReturnArrays(true);
		names = statement.columns().map(c => c.name);
	}
	const shown = names.slice(0, 200);
	const types = new Array(shown.length);
	const rows = [];
	let remaining = 2_000_000, truncated = shown.length < names.length;
	for (const row of statement.iterate()) {
		if (rows.length === limit || remaining <= 0) {
			truncated = true;
			break;
		}
		const values = bun ? shown.map(name => row[name]) : row;
		rows.push(shown.map((_, i) => {
			const value = values[i];
			types[i] ??= value === null ? undefined : typeof value === 'bigint' ? 'integer' : typeof value === 'number' ? 'real' : 'text';
			const out = printed(value);
			if (out === null) return out;
			const size = Math.min(remaining, 32768);
			remaining -= Math.min(size, out.length);
			if (out.length <= size) return out;
			truncated = true;
			return out.slice(0, size) + '…';
		}));
	}
	return { columns: shown.map((name, i) => types[i] ? { name, type: types[i] } : { name }), rows, truncated };
}

// One line of JSON per table header and per batch of its rows.
function main() {
	// Fires even if a query never returns and the process that asked for it is gone.
	new Worker('setTimeout(() => process.kill(process.pid, "SIGKILL"), ' + timeout + ')', { eval: true }).unref();
	const tables = [];
	let request, rest = '';
	const line = text => {
		const data = JSON.parse(text);
		if (data.rows) {
			const { rows } = tables.at(-1);
			for (const row of data.rows) rows.push(row);
		} else if (data.columns) tables.push({ ...data, rows: [] });
		else request = data;
	};
	process.stdin.setEncoding('utf8').on('data', chunk => {
		let from = 0, end;
		while ((end = chunk.indexOf('\n', from)) >= 0) {
			line(rest + chunk.slice(from, end));
			rest = '';
			from = end + 1;
		}
		rest += chunk.slice(from);
	}).on('end', () => {
		let reply;
		try {
			reply = { result: combine({ ...request, tables }) };
		} catch (error) {
			reply = { error: String(error.message).slice(0, 1000), safe: error.safe };
		}
		process.stdout.write(JSON.stringify(reply), () => process.exit(0));
	});
}

if (require.main === module) main();
