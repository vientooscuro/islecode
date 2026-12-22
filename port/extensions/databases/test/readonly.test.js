'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkStatement, checkFilter } = require('../readonly');

const sql = ['postgres', 'mysql', 'mariadb', 'sqlite'];
const allowed = (text, engines = sql) => {
	for (const engine of engines) assert.doesNotThrow(() => checkStatement(text, engine), engine + ': ' + text);
};
const refused = (text, engines = sql) => {
	for (const engine of engines) assert.throws(() => checkStatement(text, engine), Error, engine + ': ' + text);
};

test('reads are allowed, including words that only look like writes', () => {
	for (const text of [
		'select 1', 'SELECT * FROM t;', ' select 1 ; ; -- done', 'select 1 /* ; drop table t */',
		"select 'delete from t; drop table t'", "select ';' as semi, 'a''; delete' as b", 'select "update", "into" from t',
		"select replace(name, 'a', 'b') from t", 'select (replace(name, \'a\', \'b\')) from t', 'select deleted_at, updated_by from t',
		'with a as (select 1), b as (select * from a) select * from b', '(select 1) union (select 2)',
		'values (1), (2)', '-- the report\nselect 1', '/* a */ select 1', 'explain select 1', 'select substring(a from 1 for 3) from t',
	]) allowed(text);
	allowed('table t', ['postgres', 'mysql']);
	allowed('show tables', ['mysql', 'mariadb']);
	allowed('describe `orders`', ['mysql', 'mariadb']);
	allowed('desc orders', ['mysql']);
	allowed('explain orders', ['mysql']);
	allowed("select `delete`, `a;b` from t", ['mysql', 'sqlite']);
	allowed('select [a;b] from t', ['sqlite']);
	allowed('explain query plan select * from t', ['sqlite']);
	allowed('explain (analyze, format json) select 1', ['postgres']);
	allowed('explain analyze verbose select 1', ['postgres']);
	allowed('explain (select 1)', ['postgres']);
	allowed('explain format=json select 1', ['mysql']);
	allowed("select $$; delete from t$$, $tag$ ' $tag$", ['postgres']);
	allowed('select a$b from t where x = $1', ['postgres']);
	allowed("select E'it\\'s; fine'", ['postgres']);
	allowed("select 'it\\'s; fine'", ['mysql']);
	allowed("select 'C:\\' as path", ['postgres', 'sqlite']);
	allowed('select /* outer /* ; */ still a comment ; */ 1', ['postgres']);
	allowed('select 1 # ; drop table t', ['mysql']);
});

test('writes, second statements and lock clauses are refused', () => {
	for (const text of [
		'', '   -- nothing', ';', 'delete from t', 'update t set a = 1', 'insert into t values (1)', 'drop table t', 'create table t (a int)',
		'alter table t add a int', 'truncate t', 'grant all on t to u', 'set names utf8', 'begin', 'commit', 'call p()', 'copy t to stdout',
		'select 1; select 2', 'select 1; drop table t', 'select 1 -- x\n; delete from t',
		'with a as (delete from t returning *) select * from a', 'with a as (select 1) delete from t',
		'with a as (select 1) update t set a = 1', 'with a as materialized (insert into t values (1) returning 1) select * from a',
		'select * into copy_of_t from t', "select * from t into outfile '/tmp/x'", "select * into dumpfile '/tmp/x' from t",
		'select * from t for update', 'select * from t for share', 'select * from t for no key update', 'select * from t for key share',
		'select * from t lock in share mode', 'explain analyze delete from t', 'explain delete from t', 'explain analyze update t set a = 1',
		"select 'unterminated", 'select 1 /* unterminated', 'select "open', 'select 1\u0000; drop table t',
		'pragma journal_mode = wal', "attach database 'x' as x", 'vacuum',
	]) refused(text);
	refused('explain (analyze) delete from t', ['postgres']);
	refused('explain analyze create table x as select 1', ['postgres']);
	refused('desc analyze delete from t', ['mysql']);
	refused('replace into t values (1)', ['mysql', 'sqlite']);
});

test('comment and quoting differences between engines cannot hide a statement', () => {
	refused('select 1 /* /* */ ; drop table t; -- */', ['mysql', 'mariadb', 'sqlite']);
	refused('select 1 /*! ; drop table t */', ['mysql', 'mariadb']);
	refused('select /*M! 1 */ 1', ['mysql', 'mariadb']);
	refused('/*!50000 delete from t */', ['mysql']);
	refused("select 'a\\'; delete from t; -- '", ['postgres', 'sqlite']);
	refused("select 1 --1; delete from t", ['mysql']);
	refused('select 1 -- \r; delete from t', ['postgres']);
	refused('select $a$ $b$ ; delete from t', ['postgres']);
	refused("select dblink_exec('', 'delete from t')", ['postgres']);
	refused('select "pg_terminate_backend"(1)', ['postgres']);
	refused("select set_config('a', 'b', false)", ['postgres']);
	refused("select load_file('/etc/passwd')", ['mysql']);
});

test('FunQL accepts one select, with or without an argument block', () => {
	for (const text of [
		'select name from crm.projects', 'SELECT 1;', '{ $id int }: select name from crm.projects where id = $id',
		'with a as (select 1 as x from usr.t) select x from a', "select 'delete' as \"update\" from usr.t for insert into usr.t",
	]) assert.doesNotThrow(() => checkStatement(text, 'ozma'), text);
	for (const text of ['delete from usr.t', 'update usr.t set a = 1', '{ $id int }: delete from usr.t', 'select 1; select 2', '']) {
		assert.throws(() => checkStatement(text, 'ozma'), Error, text);
	}
});

test('MongoDB filters cannot run server-side JavaScript', () => {
	assert.doesNotThrow(() => checkFilter({ name: '$where', tags: { $in: ['$function'] } }));
	for (const filter of [{ $where: 'true' }, { $or: [{ a: 1 }, { $expr: { $function: {} } }] }, { a: [{ $accumulator: {} }] }]) {
		assert.throws(() => checkFilter(filter), /not allowed/);
	}
});
