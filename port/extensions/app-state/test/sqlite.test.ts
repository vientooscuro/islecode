// The read-only table browser on a store made here with sqlite3: quoting, filters that cannot end the statement, paging.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = require('node:fs/promises');
const sqlite = require('../lib/sqlite');
const { capture } = require('../lib/exec');

const root = mkdtempSync(join(tmpdir(), 'app-state-sqlite-'));
// A folder name with the characters a URI would otherwise read.
const folder = join(root, 'odd ?#% name');
const store = join(folder, 'store.sqlite');
let reader: any;

beforeAll(() => {
	mkdirSync(folder);
	const sql = `
		CREATE TABLE "User Items"(id INTEGER PRIMARY KEY, name TEXT, score REAL, avatar BLOB);
		INSERT INTO "User Items"(name, score, avatar) VALUES ('alice', 1.5, x'00ff10'), ('bob''s', 2, NULL), ('100%_sure', 3, NULL), ('back\\slash', 4, NULL);
		CREATE TABLE "we""ird; DROP TABLE x"("col ""q""" TEXT);
		INSERT INTO "we""ird; DROP TABLE x" VALUES ('v');
		CREATE TABLE Z_METADATA(Z_VERSION INTEGER);
		CREATE VIEW names AS SELECT name FROM "User Items";
		CREATE TABLE big(n INTEGER);
		WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 450) INSERT INTO big SELECT x FROM c;
		PRAGMA journal_mode=WAL;`;
	expect(spawnSync('sqlite3', [store, sql]).status).toBe(0);
	reader = new sqlite.SqliteReader({ capture, fs, scratch: join(root, 'scratch') });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('names are quoted identifiers and text is a quoted literal, whatever they hold', () => {
	expect(sqlite.quoteIdent('we"ird')).toBe('"we""ird"');
	expect(sqlite.quoteText("it's")).toBe("'it''s'");
	expect(sqlite.likeAnywhere("50%_o'k\\")).toBe("'%50\\%\\_o''k\\\\%' ESCAPE '\\'");
	expect(sqlite.readOnlyUri('/a b/c?d#e%f.db')).toBe('file:/a%20b/c%3Fd%23e%25f.db?mode=ro');
	expect(sqlite.isStore('Model.sqlite')).toBe(true);
	expect(sqlite.isStore('Model.sqlite-wal')).toBe(false);
	expect(sqlite.isStore('cache.db')).toBe(true);
	expect(sqlite.isRealm('default.realm')).toBe(true);
	expect(sqlite.rowsQuery('t', [{ name: 'a' }], { filter: 'x', column: 'a', limit: 99999, offset: -5, orderBy: 'a', direction: -1 }))
		.toBe(`SELECT CASE typeof("a") WHEN 'blob' THEN '<' || length("a") || ' bytes>' WHEN 'text' THEN substr("a", 1, 1000) ELSE "a" END AS "a" FROM "t" WHERE CAST("a" AS TEXT) LIKE '%x%' ESCAPE '\\' ORDER BY "a" DESC LIMIT 10000 OFFSET 0`);
	expect(() => sqlite.rowsQuery('t', [{ name: 'a' }], { filter: 'x', column: 'nope' })).toThrow('t has no column nope');
	// An order by a name that is not a column is left out rather than quoted into the statement.
	expect(sqlite.rowsQuery('t', [{ name: 'a' }], { orderBy: '1; DROP TABLE t' })).not.toContain('ORDER BY');
});

test('the tables, their row counts and whether the store is Core Data\u2019s', async () => {
	const { tables, coreData } = await reader.tables(store);
	expect(coreData).toBe(true);
	expect(tables).toEqual([
		{ name: 'User Items', type: 'table', count: 4 },
		{ name: 'Z_METADATA', type: 'table', count: 0 },
		{ name: 'big', type: 'table', count: 450 },
		{ name: 'names', type: 'view', count: undefined },
		{ name: 'we"ird; DROP TABLE x', type: 'table', count: 1 },
	]);
});

test('rows show a blob as its size; a filter with quotes, % and _ matches literally and cannot widen the query', async () => {
	const all = await reader.rows(store, 'User Items');
	expect(all.columns.map((column: any) => column.name)).toEqual(['id', 'name', 'score', 'avatar']);
	expect(all.rows[0]).toEqual({ id: 1, name: 'alice', score: 1.5, avatar: '<3 bytes>' });
	expect(all.count).toBe(4);
	expect((await reader.rows(store, 'User Items', { filter: "bob's" })).rows.map((row: any) => row.name)).toEqual(["bob's"]);
	expect((await reader.rows(store, 'User Items', { filter: '%_' })).rows.map((row: any) => row.name)).toEqual(['100%_sure']);
	expect((await reader.rows(store, 'User Items', { filter: '\\' })).rows.map((row: any) => row.name)).toEqual(['back\\slash']);
	expect((await reader.rows(store, 'User Items', { filter: "x' OR 1=1 --" })).count).toBe(0);
	expect((await reader.rows(store, 'User Items', { filter: '2', column: 'score' })).rows.map((row: any) => row.name)).toEqual(["bob's"]);
	expect((await reader.rows(store, 'we"ird; DROP TABLE x')).rows).toEqual([{ 'col "q"': 'v' }]);
	const page = await reader.rows(store, 'big', { limit: 200, offset: 400, orderBy: 'n', direction: -1 });
	expect(page.count).toBe(450);
	expect(page.rows.map((row: any) => row.n)).toEqual(Array.from({ length: 50 }, (_, index) => 50 - index));
	await expect(reader.rows(store, 'missing')).rejects.toThrow('No table missing');
	// The store was opened read-only: nothing was written next to it.
	expect(spawnSync('sqlite3', [store, 'SELECT count(*) FROM "User Items"'], { encoding: 'utf8' }).stdout.trim()).toBe('4');
});

test('a store sqlite3 reports locked is read from a copy with its -wal, until reset', async () => {
	const calls: string[] = [];
	const locking = async (file: string, args: string[], options: any) => {
		calls.push(args[3]);
		if (args[3].includes('odd')) return { code: 1, stdout: '', stderr: 'Error: database is locked\n' };
		return capture(file, args, options);
	};
	const copying = new sqlite.SqliteReader({ capture: locking, fs, scratch: join(root, 'copies') });
	const { tables } = await copying.tables(store);
	expect(tables).toHaveLength(5);
	const copy = [...copying.copies.values()][0];
	expect(existsSync(copy)).toBe(true);
	expect(calls.filter(uri => uri.includes('odd'))).toHaveLength(1);
	await copying.reset();
	expect(existsSync(copy)).toBe(false);
	const failing = new sqlite.SqliteReader({ capture: async () => ({ code: 1, stdout: '', stderr: 'Error: file is not a database\n' }), fs, scratch: join(root, 'copies') });
	await expect(failing.tables(store)).rejects.toThrow('file is not a database');
	await expect(reader.run(store, '.shell echo no')).rejects.toThrow('Only SQL statements');
});
