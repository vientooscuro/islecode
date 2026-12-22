'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../lib/analyze');
const { classify } = require('../lib/conventions');
const { emptySchema, learnText } = require('../lib/schema');
const { RULES } = require('../lib/explain');

/** Findings of `sql` as a migration at `path`. */
function run(sql, { path = 'migrations/002_change.sql', dialect = 'postgresql', history, versions, outside, hints, pair, projectLockTimeout } = {}) {
	const info = classify(path, sql.slice(0, 2000), hints);
	const schema = emptySchema();
	if (history) learnText(schema, history, dialect);
	return analyze({ text: sql, info, dialect, versions, schema, outside, pair, projectLockTimeout });
}
const rules = (sql, options) => run(sql, options).map(f => f.rule);

const PG = {};
const TIMEOUTS = { projectLockTimeout: true };
const MY = { dialect: 'mysql' };
const SQLX = { path: 'migrations/002_change.sql', hints: { sqlx: true } };
const HISTORY = { history: 'CREATE TABLE users (id int, name varchar(50), code text, price numeric(10,2), seen timestamp);' };
const MYHISTORY = { dialect: 'mysql', history: 'CREATE TABLE users (id int, name varchar(20), bio varchar(100), age int);' };

/** rule: [options, positives, negatives] */
const CASES = {
	'index-concurrently': [PG, ['CREATE INDEX i ON users (email);', 'CREATE UNIQUE INDEX IF NOT EXISTS i ON public.users USING btree (email);', 'REINDEX TABLE users;', 'DROP INDEX users_email_idx;'],
		['CREATE INDEX CONCURRENTLY i ON users (email);', 'CREATE TABLE t (id int); CREATE INDEX i ON t (id);', 'DROP INDEX CONCURRENTLY i;', "SELECT 'CREATE INDEX i ON users (a)';", '-- CREATE INDEX i ON users (a);', "DO $$ BEGIN RAISE NOTICE 'CREATE INDEX i ON users (a)'; END $$;"]],
	'concurrently-in-transaction': [SQLX, ['CREATE INDEX CONCURRENTLY i ON users (a);', 'BEGIN; CREATE INDEX CONCURRENTLY i ON users (a); COMMIT;', 'DROP INDEX CONCURRENTLY i;', 'VACUUM users;'],
		['-- no-transaction\nCREATE INDEX CONCURRENTLY i ON users (a);', 'CREATE TABLE t (id int);', 'SELECT 1;']],
	'volatile-default': [PG, ['ALTER TABLE users ADD COLUMN t uuid DEFAULT gen_random_uuid();', 'ALTER TABLE users ADD seen timestamptz NOT NULL DEFAULT clock_timestamp();', 'ALTER TABLE users ADD COLUMN n bigserial;', 'ALTER TABLE users ADD COLUMN n int GENERATED ALWAYS AS IDENTITY;', 'ALTER TABLE users ADD COLUMN d int GENERATED ALWAYS AS (a * 2) STORED;'],
		['ALTER TABLE users ADD COLUMN t timestamptz NOT NULL DEFAULT now();', "ALTER TABLE users ADD COLUMN s text DEFAULT 'random()';", 'ALTER TABLE users ADD COLUMN n int DEFAULT 0;', 'CREATE TABLE t (id int); ALTER TABLE t ADD COLUMN n serial;']],
	'add-not-null': [PG, ['ALTER TABLE users ADD COLUMN plan text NOT NULL;', 'ALTER TABLE users ADD (plan text NOT NULL);'],
		["ALTER TABLE users ADD COLUMN plan text NOT NULL DEFAULT 'free';", 'ALTER TABLE users ADD COLUMN plan text;', 'CREATE TABLE t (id int); ALTER TABLE t ADD COLUMN p int NOT NULL;']],
	'set-not-null': [PG, ['ALTER TABLE users ALTER COLUMN email SET NOT NULL;', 'ALTER TABLE ONLY public.users ALTER email SET NOT NULL;'],
		['ALTER TABLE users ADD CONSTRAINT c CHECK (email IS NOT NULL) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT c; ALTER TABLE users ALTER email SET NOT NULL;', 'ALTER TABLE users ALTER email DROP NOT NULL;', 'CREATE TABLE t (e text); ALTER TABLE t ALTER e SET NOT NULL;']],
	'column-type': [HISTORY, ['ALTER TABLE users ALTER COLUMN id TYPE bigint;', 'ALTER TABLE users ALTER name TYPE varchar(20);', 'ALTER TABLE users ALTER code TYPE varchar(10);', 'ALTER TABLE users ALTER price TYPE numeric(12,3);', 'ALTER TABLE users ALTER name TYPE text USING upper(name);', 'ALTER TABLE users ALTER seen TYPE timestamptz;', 'ALTER TABLE users ALTER unknown_column TYPE text;'],
		['ALTER TABLE users ALTER name TYPE varchar(100);', 'ALTER TABLE users ALTER name SET DATA TYPE text;', 'ALTER TABLE users ALTER name TYPE character varying;', 'ALTER TABLE users ALTER code TYPE varchar;', 'ALTER TABLE users ALTER price TYPE numeric(12,2);', 'ALTER TABLE users ALTER name TYPE text USING name::text;']],
	'constraint-not-valid': [PG, ['ALTER TABLE orders ADD CONSTRAINT f FOREIGN KEY (user_id) REFERENCES users (id);', 'ALTER TABLE orders ADD CHECK (total > 0);', 'ALTER TABLE orders ADD COLUMN n int CHECK (n > 0);', 'DO $$ BEGIN ALTER TABLE orders ADD CONSTRAINT f FOREIGN KEY (u) REFERENCES users; EXCEPTION WHEN duplicate_object THEN null; END $$;'],
		['ALTER TABLE orders ADD CONSTRAINT f FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;', 'ALTER TABLE orders ADD CONSTRAINT c CHECK (total > 0) NOT VALID; ALTER TABLE orders VALIDATE CONSTRAINT c;', 'ALTER TABLE orders ADD COLUMN user_id int REFERENCES users (id);', 'CREATE TABLE o (u int); ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users;']],
	'unique-without-index': [PG, ['ALTER TABLE users ADD CONSTRAINT u UNIQUE (email);', 'ALTER TABLE users ADD PRIMARY KEY (id);', 'ALTER TABLE users ADD COLUMN k int UNIQUE;'],
		['ALTER TABLE users ADD CONSTRAINT u UNIQUE USING INDEX users_email_idx;', 'ALTER TABLE users ADD CONSTRAINT p PRIMARY KEY USING INDEX i;', 'CREATE TABLE t (id int); ALTER TABLE t ADD PRIMARY KEY (id);']],
	'rename': [PG, ['ALTER TABLE users RENAME TO accounts;', 'ALTER TABLE users RENAME COLUMN name TO full_name;', 'ALTER TABLE users RENAME name TO full_name;'],
		['ALTER TABLE users RENAME CONSTRAINT a TO b;', 'ALTER INDEX a RENAME TO b;', 'CREATE TABLE users_new (id int); ALTER TABLE users_new RENAME TO users2;']],
	'drop': [PG, ['DROP TABLE users;', 'DROP TABLE IF EXISTS a, b CASCADE;', 'ALTER TABLE users DROP COLUMN legacy;', 'ALTER TABLE users DROP legacy;', 'DROP SCHEMA old CASCADE;'],
		['ALTER TABLE users DROP CONSTRAINT c;', 'CREATE TEMP TABLE scratch (id int); DROP TABLE scratch;', 'DROP VIEW v;', 'ALTER TABLE users ADD COLUMN x int; ALTER TABLE users DROP COLUMN x;']],
	'truncate': [PG, ['TRUNCATE users;', 'TRUNCATE TABLE a, b RESTART IDENTITY;'], ['CREATE TABLE t (id int); TRUNCATE t;', "SELECT 'truncate users';", 'CREATE TABLE truncate_log (id int);']],
	'rewrite-table': [PG, ['VACUUM FULL users;', 'VACUUM (FULL, ANALYZE) users;', 'CLUSTER users USING i;'], ['-- no-transaction\nVACUUM users;', '-- VACUUM FULL users;', 'CREATE TABLE t (cluster int);']],
	'refresh-concurrently': [PG, ['REFRESH MATERIALIZED VIEW stats;'], ['REFRESH MATERIALIZED VIEW CONCURRENTLY stats;', 'CREATE MATERIALIZED VIEW m AS SELECT 1; REFRESH MATERIALIZED VIEW m;', 'REFRESH MATERIALIZED VIEW stats WITH NO DATA;']],
	'unbatched-write': [PG, ["UPDATE users SET plan = 'free';", 'DELETE FROM events;', "UPDATE users SET plan = 'free' WHERE plan IS NULL;", "BEGIN; ALTER TABLE users ADD COLUMN plan text; UPDATE users SET plan = 'x' WHERE created < now(); COMMIT;", "WITH x AS (SELECT 1) UPDATE users SET a = 1;"],
		["UPDATE users SET plan = 'pro' WHERE id = 5;", "DELETE FROM settings WHERE key = 'old';", 'UPDATE users SET a = 1 WHERE id BETWEEN 1 AND 1000;', 'DELETE FROM e WHERE id IN (SELECT id FROM e LIMIT 1000);', 'CREATE TABLE t (a int); UPDATE t SET a = 1;', 'INSERT INTO users (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 1;',
			'DO $$ BEGIN LOOP UPDATE users SET a = 1 WHERE a IS NULL; EXIT WHEN NOT FOUND; COMMIT; END LOOP; END $$;']],
	'lock-timeout': [TIMEOUTS, ['ALTER TABLE users ADD COLUMN a int;', 'DROP TABLE users;'],
		["SET lock_timeout = '2s'; ALTER TABLE users ADD COLUMN a int;", "SET LOCAL lock_timeout TO '2s'; ALTER TABLE users ADD COLUMN a int;", 'CREATE TABLE t (id int); ALTER TABLE t ADD COLUMN a int;', 'ALTER TABLE users VALIDATE CONSTRAINT c;', 'INSERT INTO users VALUES (1);']],
	'enum-in-transaction': [SQLX, ["ALTER TYPE mood ADD VALUE 'calm'; UPDATE users SET mood = 'calm' WHERE id = 1;", "ALTER TYPE mood ADD VALUE IF NOT EXISTS 'calm'; INSERT INTO t VALUES ('calm');"],
		["ALTER TYPE mood ADD VALUE 'calm';", "ALTER TYPE mood ADD VALUE 'calm'; INSERT INTO t VALUES ('happy');", "-- no-transaction\nALTER TYPE mood ADD VALUE 'calm'; INSERT INTO t VALUES ('calm');"]],
	'multiple-locks': [SQLX, ['ALTER TABLE a ADD COLUMN x int; ALTER TABLE b ADD COLUMN x int;', 'DROP TABLE a; DROP TABLE b;'],
		['ALTER TABLE a ADD COLUMN x int; ALTER TABLE a ADD COLUMN y int;', '-- no-transaction\nALTER TABLE a ADD COLUMN x int; ALTER TABLE b ADD COLUMN x int;', 'ALTER TABLE a ADD COLUMN b_id int REFERENCES b;']],
	'mysql-blocking-alter': [MYHISTORY, ['ALTER TABLE users MODIFY age bigint;', 'ALTER TABLE users MODIFY name varchar(200);', 'ALTER TABLE users CHANGE age years varchar(3);', 'ALTER TABLE users ADD FOREIGN KEY (age) REFERENCES ages (id);', 'ALTER TABLE users ADD FULLTEXT INDEX f (bio);', 'ALTER TABLE users ADD COLUMN n int AUTO_INCREMENT UNIQUE;', 'ALTER TABLE users DROP PRIMARY KEY;', 'ALTER TABLE users ADD INDEX i (age), ALGORITHM=COPY;', 'CREATE FULLTEXT INDEX f ON users (bio);', 'ALTER TABLE users ENGINE=MyISAM;', 'ALTER TABLE users MODIFY unknown int;', '/*!40000 ALTER TABLE users MODIFY age bigint */;'],
		['ALTER TABLE users ADD COLUMN n int, ADD INDEX i (n);', 'ALTER TABLE users MODIFY name varchar(60);', 'ALTER TABLE users MODIFY age int NOT NULL DEFAULT 0;', 'ALTER TABLE users MODIFY age bigint, ALGORITHM=INPLACE, LOCK=NONE;', 'ALTER TABLE users ADD COLUMN n int, ALGORITHM=INSTANT;', 'SET foreign_key_checks = 0; ALTER TABLE users ADD FOREIGN KEY (age) REFERENCES ages (id);', 'CREATE TABLE t (a int); ALTER TABLE t MODIFY a bigint;', 'CREATE INDEX i ON users (age);']],
	'mysql-implicit-commit': [MY, ['ALTER TABLE a ADD COLUMN x int; ALTER TABLE b ADD COLUMN y int;', 'ALTER TABLE a ADD COLUMN x int; UPDATE a SET x = 1 WHERE id = 1;'],
		['ALTER TABLE a ADD COLUMN x int;', 'CREATE TABLE IF NOT EXISTS t (a int); CREATE TABLE IF NOT EXISTS u (a int);', 'UPDATE a SET x = 1 WHERE id = 1; UPDATE a SET x = 2 WHERE id = 2;']],
	'mysql-charset': [MY, ['ALTER TABLE users CONVERT TO CHARACTER SET utf8mb4;'], ['ALTER TABLE users DEFAULT CHARACTER SET utf8mb4;', 'CREATE TABLE t (a text) CHARACTER SET utf8mb4;', 'ALTER TABLE users CONVERT TO CHARACTER SET utf8mb4, ALGORITHM=INPLACE, LOCK=NONE;']],
	'down-missing': [{ path: 'db/migrations/2_a.sql' }, ['-- migrate:up\nCREATE TABLE t (a int);\n', '-- migrate:up\nCREATE TABLE t (a int);\n-- migrate:down\n'],
		['-- migrate:up\nCREATE TABLE t (a int);\n-- migrate:down\nDROP TABLE t;\n', 'CREATE TABLE t (a int);', '--liquibase formatted sql\n--changeset a:1\nCREATE TABLE t (a int);']],
	'down-data': [{ path: 'db/migrations/2_a.sql' }, ['-- migrate:up\nALTER TABLE u ADD a int;\n-- migrate:down\nDROP TABLE u;', '-- migrate:up\nALTER TABLE u ADD a int;\n-- migrate:down\nALTER TABLE u DROP COLUMN b;', '-- migrate:up\nALTER TABLE u DROP COLUMN b;\n-- migrate:down\nALTER TABLE u ADD COLUMN b int;'],
		['-- migrate:up\nALTER TABLE u ADD a int;\n-- migrate:down\nALTER TABLE u DROP COLUMN a;', '-- migrate:up\nCREATE TABLE t (a int);\n-- migrate:down\nDROP TABLE t;', '-- migrate:up\nCREATE INDEX CONCURRENTLY i ON u (a);\n-- migrate:down\nDROP INDEX i;']],
};

for (const [rule, [options, positives, negatives]] of Object.entries(CASES)) {
	test(rule, () => {
		assert.ok(RULES[rule], 'every rule is explained');
		assert.ok(positives.length >= 1 && negatives.length >= 2);
		for (const sql of positives) assert.ok(rules(sql, options).includes(rule), `expected ${rule}: ${sql} got ${rules(sql, options)}`);
		for (const sql of negatives) assert.ok(!rules(sql, options).includes(rule), `unexpected ${rule}: ${sql}`);
	});
}

test('severity: locks and data loss warn, the rest informs', () => {
	const severity = (sql, options) => Object.fromEntries(run(sql, options).map(f => [f.rule, f.severity]));
	assert.deepStrictEqual(severity('CREATE INDEX i ON users (a);', TIMEOUTS), { 'index-concurrently': 'warning', 'lock-timeout': 'information' });
	assert.deepStrictEqual(severity('ALTER TABLE users RENAME TO u;', TIMEOUTS), { rename: 'information', 'lock-timeout': 'information' });
	assert.strictEqual(severity('DROP TABLE users;').drop, 'warning');
});

test('lock-timeout speaks only where the project already sets it, else the other hovers do', () => {
	assert.deepStrictEqual(rules('ALTER TABLE users ADD COLUMN a int;'), []);
	const plain = run('DROP TABLE users;');
	assert.deepStrictEqual(plain.map(f => [f.rule, f.noLockTimeout]), [['drop', true]]);
	assert.deepStrictEqual(run('DROP TABLE users;', TIMEOUTS).map(f => [f.rule, f.noLockTimeout]), [['drop', undefined], ['lock-timeout', undefined]]);
	assert.deepStrictEqual(rules("DROP TABLE users; SET lock_timeout = '1s'; DROP TABLE b;"), ['drop', 'lock-timeout', 'drop']);
});

test('versions change the answer', () => {
	const sql = "SET lock_timeout='1s'; ALTER TABLE users ADD COLUMN n int DEFAULT 0;";
	assert.deepStrictEqual(rules(sql, { versions: { postgresql: '10' } }), ['volatile-default']);
	assert.deepStrictEqual(rules(sql), []);
	const enumSql = "ALTER TYPE m ADD VALUE 'a';";
	assert.deepStrictEqual(rules(enumSql, { ...SQLX, versions: { postgresql: '11' } }), ['enum-in-transaction']);
	const [online] = run('ALTER TABLE u MODIFY a bigint;', { dialect: 'mariadb', versions: { mariadb: '11.4' }, history: 'CREATE TABLE u (a int);' });
	assert.strictEqual(online.severity, 'information');
});

test('an unknown dialect shows only what is true everywhere', () => {
	assert.deepStrictEqual(rules('CREATE INDEX i ON users (a); ALTER TABLE users ADD COLUMN b int NOT NULL;', { dialect: 'unknown' }), []);
	assert.deepStrictEqual(rules('DROP TABLE users; DELETE FROM e;', { dialect: 'unknown' }), ['drop', 'unbatched-write']);
});

test('down files get no lock warnings', () => {
	assert.deepStrictEqual(rules('DROP TABLE t;', { path: 'migrations/1_a.down.sql' }), []);
});

test('the tool decides the transaction', () => {
	const two = 'CREATE TABLE t (a int);\nCREATE INDEX CONCURRENTLY i ON users (a);';
	const one = 'CREATE INDEX CONCURRENTLY i ON users (a);';
	const has = (sql, options) => rules(sql, options).includes('concurrently-in-transaction');
	for (const path of ['migrations/1_a.up.sql', 'prisma/migrations/20260101000000_a/migration.sql']) {
		assert.strictEqual(has(two, { path }), true, path);
		assert.strictEqual(has(one, { path }), false, path);
	}
	assert.strictEqual(has(one, { path: 'supabase/migrations/20260101_a.sql' }), true);
	assert.strictEqual(has(one, { path: 'drizzle/0001_a.sql', hints: { drizzle: true } }), true);
	assert.strictEqual(has(one, { path: 'db/migration/V2__a.sql' }), false);
	assert.strictEqual(has(two, { path: 'db/migration/V2__a.sql' }), true);
	assert.strictEqual(has(`-- migrate:up transaction:false\n${one}`, {}), false);
	assert.strictEqual(has(`-- +goose Up\n${one}`, {}), true);
	assert.strictEqual(has(`-- +goose NO TRANSACTION\n-- +goose Up\n${one}`, {}), false);
	assert.strictEqual(has(`--liquibase formatted sql\n--changeset a:1 runInTransaction:false\n${one}`, {}), false);
	assert.strictEqual(has(`--liquibase formatted sql\n--changeset a:1\n${one}`, {}), true);
});

test('allow comments silence one statement, and ask for a reason', () => {
	const sql = '-- islecode: allow drop never released\nDROP TABLE a;\nDROP TABLE b; -- islecode: allow drop\n';
	const found = run(sql, { dialect: 'sqlite' });
	assert.deepStrictEqual(found.map(f => [f.rule, f.severity]), [['allow-without-reason', 'hint']]);
	const other = run('DROP TABLE a;\n-- islecode: allow drop gone\nDROP TABLE b;', { dialect: 'sqlite' });
	assert.strictEqual(other.length, 1);
	assert.strictEqual(other[0].start, 0);
	assert.deepStrictEqual(rules('DROP TABLE a; -- islecode: allow drop ok\nDROP TABLE b;', { dialect: 'sqlite' }), ['drop']);
});

/** Applies a finding's quick fix and returns the new text. */
function fixed(sql, rule, options) {
	const finding = run(sql, options).find(f => f.rule === rule);
	assert.ok(finding?.fix, `${rule} has a fix`);
	// As the editor applies them: from the end, inserts at one place in the given order.
	return finding.fix.edits.map((e, i) => [e, i]).sort(([a, i], [b, j]) => b.start - a.start || b.end - a.end || j - i).map(([e]) => e).reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), sql);
}

test('quick fixes write the safe form and leave nothing to fix', () => {
	const cases = [
		['CREATE INDEX i ON users (a);', 'index-concurrently', {}, /CREATE INDEX CONCURRENTLY i/],
		['CREATE INDEX i ON users (a);\n', 'index-concurrently', SQLX, /^-- no-transaction\nCREATE INDEX CONCURRENTLY/],
		['-- migrate:up\nCREATE INDEX i ON users (a);\n-- migrate:down\n', 'index-concurrently', {}, /-- migrate:up transaction:false\n/],
		['ALTER TABLE users ALTER email SET NOT NULL;\n', 'set-not-null', {}, /NOT VALID;\n.*VALIDATE CONSTRAINT users_email_not_null;\nALTER TABLE users ALTER COLUMN email SET NOT NULL;/s],
		['ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id)', 'constraint-not-valid', {}, /ADD CONSTRAINT o_u_fkey FOREIGN KEY \(u\) REFERENCES users \(id\) NOT VALID;\nALTER TABLE o VALIDATE CONSTRAINT o_u_fkey;/],
		['ALTER TABLE o ADD CONSTRAINT c CHECK (a > 0);\n', 'constraint-not-valid', SQLX, /NOT VALID;\n-- Move these.*\n-- ALTER TABLE o VALIDATE CONSTRAINT c;/],
		['ALTER TABLE users ADD CONSTRAINT u UNIQUE (email);', 'unique-without-index', {}, /^CREATE UNIQUE INDEX CONCURRENTLY u ON users \(email\);\nALTER TABLE users ADD CONSTRAINT u UNIQUE USING INDEX u;$/],
		['ALTER TABLE users ADD COLUMN t uuid NOT NULL DEFAULT gen_random_uuid();', 'volatile-default', {}, /ADD COLUMN t uuid;\nALTER TABLE users ALTER COLUMN t SET DEFAULT gen_random_uuid\(\);\n-- Backfill/],
		['REFRESH MATERIALIZED VIEW s;', 'refresh-concurrently', {}, /VIEW CONCURRENTLY s/],
		["ALTER TABLE users ADD a int;", 'lock-timeout', TIMEOUTS, /^SET lock_timeout = '5s';\nALTER/],
		['ALTER TABLE u MODIFY a bigint;', 'mysql-blocking-alter', MY, /bigint, ALGORITHM=INPLACE, LOCK=NONE;/],
	];
	for (const [sql, rule, options, expected] of cases) {
		const next = fixed(sql, rule, options);
		assert.match(next, expected);
		assert.ok(!rules(next, options).includes(rule), `${rule} remains after the fix: ${next}`);
	}
});

test('no quick fix where it would not work', () => {
	const fix = (sql, rule, options) => run(sql, options).find(f => f.rule === rule)?.fix;
	assert.strictEqual(fix('CREATE INDEX i ON users (a);', 'index-concurrently', { path: 'drizzle/1_a.sql', hints: { drizzle: true } }), undefined);
	assert.strictEqual(fix('ALTER TABLE users ADD a int;\nCREATE INDEX i ON users (a);', 'index-concurrently', SQLX), undefined);
});
