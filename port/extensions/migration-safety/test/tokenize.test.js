'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { scan, sniffDialect } = require('../lib/tokenize');
const { classify, compareVersions, matchGlob } = require('../lib/conventions');

const heads = (sql, dialect) => scan(sql, dialect).statements.map(s => s.tokens[0].v.toUpperCase());

test('statements split only at real delimiters', () => {
	assert.deepStrictEqual(heads("SELECT ';'; SELECT $$;$$; SELECT $a$ $$; $a$; -- ;\n/* ; */ SELECT \";\";", 'postgresql'), ['SELECT', 'SELECT', 'SELECT', 'SELECT']);
	assert.deepStrictEqual(heads('DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END//\nDELIMITER ;\nDROP TABLE t;', 'mysql'), ['CREATE', 'DROP']);
	assert.deepStrictEqual(heads('CREATE TRIGGER t BEFORE INSERT ON a BEGIN IF 1 THEN SELECT 1; END IF; SELECT 2; END; SELECT 3;', 'sqlite'), ['CREATE', 'SELECT']);
	assert.deepStrictEqual(heads('BEGIN; SELECT 1; COMMIT;', 'postgresql'), ['BEGIN', 'SELECT', 'COMMIT']);
	assert.deepStrictEqual(heads('CREATE TABLE a (b int DEFAULT CASE WHEN 1 THEN 2 END); SELECT 1;', 'postgresql'), ['CREATE', 'SELECT']);
});

test('unterminated text ends the statement and stays linear', () => {
	for (const open of ["'", '"', '/*', '$$', '`', 'DELIMITER //\n']) assert.ok(scan(`SELECT ${open} x`.repeat(1), 'postgresql'));
	const big = `SELECT '${'a'.repeat(2e6)}'; ${'$a$ '.repeat(20000)}${'x; '.repeat(100000)}`;
	const started = Date.now();
	scan(big, 'postgresql');
	assert.ok(Date.now() - started < 3000);
});

test('the dialect follows the syntax, and stays unknown when it could be either', () => {
	assert.strictEqual(sniffDialect('CREATE TABLE a (id SERIAL)'), 'postgresql');
	assert.strictEqual(sniffDialect('CREATE TABLE `a` (id int) ENGINE=InnoDB'), 'mysql');
	assert.strictEqual(sniffDialect('CREATE TABLE `a` (id INTEGER PRIMARY KEY AUTOINCREMENT)'), 'sqlite');
	assert.strictEqual(sniffDialect('CREATE TABLE a (id int)'), undefined);
	assert.strictEqual(sniffDialect("INSERT INTO a VALUES ('SERIAL ::')"), undefined);
});

test('migrations are found by their conventions', () => {
	const tool = (path, head, hints, globs) => classify(path, head, hints, globs)?.tool;
	assert.strictEqual(tool('src/main/resources/db/migration/V1_2__add.sql'), 'flyway');
	assert.strictEqual(tool('sql/U3__undo.sql'), 'flyway');
	assert.strictEqual(tool('db/migration/R__views.sql'), 'flyway');
	assert.strictEqual(tool('db/changelog/1.sql', '--liquibase formatted sql\n'), 'liquibase');
	assert.strictEqual(tool('migrations/000001_init.up.sql'), 'golang-migrate');
	assert.strictEqual(tool('migrations/000001_init.up.sql', '', { sqlx: true }), 'sqlx');
	assert.strictEqual(tool('prisma/migrations/20260101000000_init/migration.sql'), 'prisma');
	assert.strictEqual(tool('drizzle/0000_x.sql', '', { drizzle: true }), 'drizzle');
	assert.strictEqual(tool('db/migrations/20260101_a.sql', '-- migrate:up\n'), 'dbmate');
	assert.strictEqual(tool('supabase/migrations/20260101_a.sql'), 'supabase');
	assert.strictEqual(tool('db/migrate/20260101_a.sql'), 'rails');
	assert.strictEqual(tool('src/migrations/add.sql'), 'generic');
	assert.strictEqual(tool('db/changes/a.sql', '', {}, ['db/changes/**/*.sql']), 'generic');
	for (const path of ['queries/report.sql', 'schema.sql', 'migrations/readme.md', 'db/changes/a.sql']) assert.strictEqual(tool(path), undefined, path);
});

test('a long migration is checked in linear time', () => {
	const { analyze } = require('../lib/analyze');
	const sql = 'CREATE INDEX i ON users (a);\n'.repeat(5000);
	const started = Date.now();
	analyze({ text: sql, info: classify('migrations/1_a.sql', '', { sqlx: true }), dialect: 'postgresql' });
	assert.ok(Date.now() - started < 3000);
});

test('half typed statements do not throw', () => {
	const { analyze } = require('../lib/analyze');
	const whole = [
		'ALTER TABLE users ADD COLUMN n varchar(50) REFERENCES t (id), ADD CONSTRAINT c CHECK (n > 0);',
		'CREATE UNIQUE INDEX CONCURRENTLY i ON users (a);',
		"DO $$ BEGIN ALTER TYPE m ADD VALUE 'x'; END $$; RENAME TABLE a TO b; REFRESH MATERIALIZED VIEW v; UPDATE t SET a = (SELECT 1) WHERE id IN (1);",
	];
	for (const sql of whole) {
		for (const dialect of ['postgresql', 'mysql', undefined]) {
			for (let i = 0; i <= sql.length; i++) {
				for (const text of [sql.slice(0, i), sql.slice(i)]) analyze({ text, info: classify('migrations/1_a.sql', text), dialect });
			}
		}
	}
});

test('versions and globs', () => {
	assert.strictEqual(classify('migrations/2026-01-05-add.sql').version, undefined);
	assert.strictEqual(classify('migrations/20260105_add.sql').version, '20260105');
	assert.ok(compareVersions('1.9', '1.10') < 0);
	assert.strictEqual(compareVersions('002', '2'), 0);
	const yes = [['db/{a,b}/*.sql', 'db/b/x.sql'], ['db/**/*.sql', 'db/x.sql'], ['db/**/*.sql', 'db/a/b/x.sql'], ['**/m?.sql', 'm1.sql'], ['a/**', 'a/b/c.sql'], ['{x,y/{z,w}}.sql', 'y/w.sql']];
	const no = [['db/*.sql', 'db/a/x.sql'], ['db/**/*.sql', 'dbx/x.sql'], ['**/m.sql', 'am.sql'], ['a.sql', 'absql'], ['db/{a,b}/*.sql', 'db/c/x.sql']];
	for (const [glob, path] of yes) assert.ok(matchGlob(glob, path), `${glob} ${path}`);
	for (const [glob, path] of no) assert.ok(!matchGlob(glob, path), `${glob} ${path}`);
	const started = Date.now();
	assert.ok(!matchGlob(`${'*a'.repeat(100)}b`, 'a'.repeat(1000)));
	assert.ok(Date.now() - started < 1000);
});
