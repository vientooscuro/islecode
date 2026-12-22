'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { check } = require('../lib/check');
const size = require('../lib/size');

// Neither the fixtures nor the extension's git may read the real user's configuration.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

function project(files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migsafety-'));
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	};
	for (const [name, text] of Object.entries(files)) write(name, text);
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
	const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
	const at = async (name, options = {}) => {
		const file = path.join(root, name);
		const result = await check({ root, file, text: fs.readFileSync(file, 'utf8'), trusted: true, ...options });
		return result && { ...result, rules: result.findings.map(f => f.rule) };
	};
	return { root, write, git, commit, at, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('the project config gives the dialect and earlier files give column types', async t => {
	const p = project({
		'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n  url = env("X")\n}\n',
		'prisma/migrations/20260101000000_init/migration.sql': 'CREATE TABLE u (id int, name varchar(10));',
		'prisma/migrations/20260102000000_wider/migration.sql': "SET lock_timeout='1s';\nALTER TABLE u ALTER name TYPE varchar(40);",
	});
	t.after(p.remove);
	const result = await p.at('prisma/migrations/20260102000000_wider/migration.sql');
	assert.strictEqual(result.dialect, 'postgresql');
	assert.deepStrictEqual(result.rules, []);
	assert.strictEqual((await p.at('prisma/migrations/20260102000000_wider/migration.sql', { dialect: 'mysql' })).dialect, 'mysql');
});

test('a file outside migrations is not checked', async t => {
	const p = project({ 'queries/a.sql': 'DROP TABLE u;' });
	t.after(p.remove);
	assert.strictEqual(await p.at('queries/a.sql'), undefined);
});

test('duplicate versions, missing down files and data lost on the way down', async t => {
	const p = project({
		'migrations/001_a.up.sql': 'ALTER TABLE u ADD a int;',
		'migrations/001_a.down.sql': 'DROP TABLE u;',
		'migrations/002_b.up.sql': 'CREATE TABLE b (a int);',
		'migrations/002_c.up.sql': 'CREATE TABLE c (a int);',
	});
	t.after(p.remove);
	assert.ok((await p.at('migrations/001_a.down.sql')).rules.includes('down-data'));
	assert.ok(!(await p.at('migrations/001_a.up.sql')).rules.includes('down-missing'));
	const two = await p.at('migrations/002_b.up.sql');
	assert.deepStrictEqual(two.rules.sort(), ['down-missing', 'duplicate-version']);
	p.write('migrations/002_b.up.sql', '-- islecode: allow down-missing forward only\nCREATE TABLE b (a int);');
	assert.deepStrictEqual((await p.at('migrations/002_b.up.sql')).rules, ['duplicate-version']);
});

test('another migration that sets lock_timeout makes the omission an inconsistency', async t => {
	const p = project({ 'supabase/migrations/1_a.sql': 'ALTER TABLE u ADD a int;', 'supabase/migrations/2_b.sql': 'ALTER TABLE u ADD b int;' });
	t.after(p.remove);
	assert.deepStrictEqual((await p.at('supabase/migrations/2_b.sql')).rules, []);
	p.write('supabase/migrations/1_a.sql', "SET lock_timeout = '2s';\nALTER TABLE u ADD a int;");
	assert.deepStrictEqual((await p.at('supabase/migrations/2_b.sql')).rules, ['lock-timeout']);
});

test('config reads stay inside the workspace and take regular files only', async t => {
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'migsafety-out-'));
	const p = project({ 'migrations/1_a.sql': 'CREATE INDEX i ON u (a);' });
	t.after(() => { p.remove(); fs.rmSync(outside, { recursive: true, force: true }); });
	fs.writeFileSync(path.join(outside, 'env'), 'DATABASE_URL=postgres://localhost/x\n');
	fs.symlinkSync(path.join(outside, 'env'), path.join(p.root, '.env'));
	assert.strictEqual((await p.at('migrations/1_a.sql')).dialect, undefined);
	fs.rmSync(path.join(p.root, '.env'));
	execFileSync('mkfifo', [path.join(p.root, '.env')]);
	assert.strictEqual((await p.at('migrations/1_a.sql')).dialect, undefined);
});

test('git: edits to committed files, order between new files and versions taken on other branches', async t => {
	const p = project({ 'db/migration/V1__init.sql': 'CREATE TABLE u (id int);\n', 'db/migration/V5__five.sql': 'CREATE TABLE five (id int);\n' });
	t.after(p.remove);
	p.git('init', '-q', '-b', 'main');
	p.commit();
	p.git('checkout', '-qb', 'other');
	p.write('db/migration/V7__theirs.sql', 'CREATE TABLE theirs (id int);\n');
	p.commit();
	p.git('checkout', '-q', 'main');

	assert.deepStrictEqual((await p.at('db/migration/V1__init.sql')).rules, []);
	p.write('db/migration/V1__init.sql', 'CREATE TABLE u (id bigint);\n');
	assert.deepStrictEqual((await p.at('db/migration/V1__init.sql')).rules, ['edited-migration']);
	assert.deepStrictEqual((await p.at('db/migration/V1__init.sql', { trusted: false })).rules, []);

	p.write('db/migration/V3__early.sql', 'CREATE TABLE early (id int);\n');
	assert.deepStrictEqual((await p.at('db/migration/V3__early.sql')).rules, ['migration-order']);

	p.write('db/migration/V7__mine.sql', 'CREATE TABLE IF NOT EXISTS mine (id int);\n');
	const mine = await p.at('db/migration/V7__mine.sql');
	assert.deepStrictEqual(mine.rules, ['duplicate-version']);
	assert.match(mine.findings[0].message, /other has V7__theirs\.sql/);

	p.write('db/migration/V8__uses.sql', 'INSERT INTO later (id) VALUES (1);\n');
	p.write('db/migration/V9__later.sql', 'CREATE TABLE later (id int);\n');
	const uses = await p.at('db/migration/V8__uses.sql');
	assert.deepStrictEqual(uses.findings.map(f => [f.rule, f.severity]), [['migration-order', 'warning']]);
	assert.deepStrictEqual((await p.at('db/migration/V9__later.sql')).rules, []);

	const git = require('../lib/git');
	const changed = await git.changed(p.root, await git.defaultBranch(p.root));
	assert.ok(changed.includes('db/migration/V1__init.sql') && changed.includes('db/migration/V9__later.sql'));
});

test('the size question is read-only and refuses names it cannot quote', () => {
	assert.match(size.query('postgres', 'public.User'), /^SELECT .*to_regclass\('"public"\."User"'\)$/);
	assert.match(size.query('mysql', 'users'), /table_name = 'users' AND table_schema = DATABASE\(\)$/);
	for (const bad of ["a'; DROP TABLE b; --", 'a b', 'a.b.c', '']) assert.strictEqual(size.query('postgres', bad), undefined);
	assert.strictEqual(size.describe('u', 'db', { rows: [['80000000', '12 GB']] }), 'u in db: about 80,000,000 rows, 12 GB.');
	assert.strictEqual(size.describe('u', 'db', { rows: [] }), 'db has no table u.');
});
