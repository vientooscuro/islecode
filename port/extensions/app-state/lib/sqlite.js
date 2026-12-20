'use strict';
// A read-only table browser for the app's SQLite and Core Data stores, through the sqlite3 tool in a child:
// `-safe` (no ATTACH, no extensions, no dot-commands that write) `-readonly` on a `mode=ro` URI, output as JSON.
// Every name goes in as a quoted identifier and every filter as a quoted literal, so no text from the store or the
// page ends a statement. A store that cannot be opened read-only (the app holds it locked, or a WAL store has no
// -shm) is copied with its -wal and -shm to a scratch folder and read there.
const { join, basename } = require('node:path');
const { failure } = require('./exec');

const quoteIdent = name => `"${String(name).replace(/"/g, '""')}"`;
const quoteText = text => `'${String(text).replace(/'/g, "''")}'`;
/** A LIKE pattern that matches `text` anywhere, with \ as the escape for %, _ and itself. */
const likeAnywhere = text => quoteText(`%${String(text).replace(/[\\%_]/g, match => '\\' + match)}%`) + " ESCAPE '\\'";

/** The file as a SQLite URI: the path percent-encoded where a URI would read it otherwise. */
const fileUri = path => `file:${encodeURI(path).replace(/\?/g, '%3F').replace(/#/g, '%23')}`;
const readOnlyUri = path => `${fileUri(path)}?mode=ro`;

const STORE = /\.(sqlite|sqlite3|db|store)$/i;
const SIDE_FILE = /-(wal|shm|journal)$/i;
const isStore = name => STORE.test(name) && !SIDE_FILE.test(name);
const isRealm = name => /\.realm$/i.test(name);

const TABLES = "SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name";

/** One statement counting the rows of each table (views are not counted: a view can be slow). */
function countsQuery(tables) {
	const parts = tables.filter(table => table.type === 'table').map(table => `SELECT ${quoteText(table.name)} AS name, (SELECT count(*) FROM ${quoteIdent(table.name)}) AS count`);
	return parts.length ? parts.join(' UNION ALL ') : undefined;
}

const columnsQuery = table => `SELECT name, type, pk FROM pragma_table_info(${quoteText(table)}) ORDER BY cid`;

/** " WHERE ..." matching `filter` as text in any column, or in `column`; empty without a filter. */
function whereClause(table, names, filter, column) {
	const text = String(filter ?? '').replace(/\u0000/g, '');
	if (!text) return '';
	const targets = column !== undefined && column !== null && column !== '' ? names.filter(name => name === column) : names;
	if (!targets.length) throw new Error(`${table} has no column ${column}`);
	return ` WHERE ${targets.map(name => `CAST(${quoteIdent(name)} AS TEXT) LIKE ${likeAnywhere(text)}`).join(' OR ')}`;
}

/**
 * The first `limit` rows from `offset` of a table, a blob shown as its size, a long text cut at 1000 characters.
 * `filter` matches any column (or `column`) as text.
 */
function rowsQuery(table, columns, { filter = '', column, limit = 200, offset = 0, orderBy, direction = 1 } = {}) {
	if (!columns.length) throw new Error(`${table} has no columns`);
	const names = columns.map(item => item.name);
	const select = names.map(name => {
		const id = quoteIdent(name);
		return `CASE typeof(${id}) WHEN 'blob' THEN '<' || length(${id}) || ' bytes>' WHEN 'text' THEN substr(${id}, 1, 1000) ELSE ${id} END AS ${id}`;
	}).join(', ');
	let sql = `SELECT ${select} FROM ${quoteIdent(table)}${whereClause(table, names, filter, column)}`;
	if (orderBy !== undefined && names.includes(orderBy)) sql += ` ORDER BY ${quoteIdent(orderBy)} ${direction < 0 ? 'DESC' : 'ASC'}`;
	sql += ` LIMIT ${Math.max(1, Math.min(10000, Math.floor(Number(limit)) || 200))} OFFSET ${Math.max(0, Math.floor(Number(offset)) || 0)}`;
	return sql;
}

const countQuery = (table, columns, filter, column) => `SELECT count(*) AS count FROM ${quoteIdent(table)}${whereClause(table, columns.map(item => item.name), filter, column)}`;

/** Whether a store is Core Data's: it has Z_METADATA. */
const isCoreData = tables => tables.some(table => table.name === 'Z_METADATA');

const LOCKED = /locked|unable to open|readonly|disk I\/O|SQLITE_BUSY|cannot open/i;

class SqliteReader {
	/** `capture` is exec.capture; `fs` is node:fs/promises; `scratch` the folder for copies of locked stores. */
	constructor({ capture, fs, scratch }) {
		this.capture = capture;
		this.fs = fs;
		this.scratch = scratch;
		this.copies = new Map();
	}

	/**
	 * Runs one statement. `copy` is a scratch copy of the store: it opens read-write, because a WAL store opened
	 * read-only needs a -shm file it may not have (the app's own store has one while the app runs).
	 */
	async run(file, sql, { copy = false } = {}) {
		if (sql.trimStart().startsWith('.')) throw new Error('Only SQL statements run here');
		const args = copy ? ['-safe', '-json', fileUri(file), sql] : ['-safe', '-readonly', '-json', readOnlyUri(file), sql];
		const result = await this.capture('sqlite3', args, { timeoutMs: 20000 });
		if (result.code !== 0) {
			const error = new Error(failure(result));
			error.locked = LOCKED.test(result.stderr);
			throw error;
		}
		const text = result.stdout.trim();
		return text ? JSON.parse(text) : [];
	}

	/** Runs `sql` on the store; when the app holds it locked, on a fresh copy instead. */
	async query(path, sql) {
		const copy = this.copies.get(path);
		if (copy) return this.run(copy, sql, { copy: true });
		try {
			return await this.run(path, sql);
		} catch (error) {
			if (!error.locked) throw error;
			return this.run(await this.copy(path), sql, { copy: true });
		}
	}

	async copy(path) {
		await this.fs.mkdir(this.scratch, { recursive: true });
		const target = join(this.scratch, `${this.copies.size}-${basename(path)}`);
		await this.fs.copyFile(path, target);
		for (const suffix of ['-wal', '-shm']) {
			try {
				await this.fs.copyFile(path + suffix, target + suffix);
			} catch {}
		}
		this.copies.set(path, target);
		return target;
	}

	/** Forgets the copies, so the next read sees the store as it is now. */
	async reset() {
		const copies = [...this.copies.values()];
		this.copies.clear();
		for (const file of copies) {
			for (const suffix of ['', '-wal', '-shm']) await this.fs.rm(file + suffix, { force: true }).catch(() => {});
		}
	}

	async tables(path) {
		const tables = await this.query(path, TABLES);
		const counts = countsQuery(tables);
		const rows = counts ? await this.query(path, counts) : [];
		const byName = new Map(rows.map(row => [row.name, row.count]));
		return { tables: tables.map(table => ({ name: table.name, type: table.type, count: byName.get(table.name) })), coreData: isCoreData(tables) };
	}

	async rows(path, table, options = {}) {
		const columns = await this.query(path, columnsQuery(table));
		if (!columns.length) throw new Error(`No table ${table}`);
		const rows = await this.query(path, rowsQuery(table, columns, options));
		const [{ count } = { count: rows.length }] = await this.query(path, countQuery(table, columns, options.filter, options.column));
		return { columns, rows, count };
	}
}

module.exports = { quoteIdent, quoteText, likeAnywhere, readOnlyUri, isStore, isRealm, TABLES, countsQuery, columnsQuery, rowsQuery, countQuery, whereClause, isCoreData, SqliteReader };
