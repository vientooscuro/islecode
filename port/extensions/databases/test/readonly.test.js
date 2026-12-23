'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkStatement, checkFilter, refusal, measures, unexplainable, namedIn } = require('../readonly');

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
	refused('explain (io, analyze) delete from t', ['postgres']);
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

test('a numeric literal cannot hide the word that follows it', () => {
	for (const text of [
		"select 1.0into outfile '/tmp/x'", "select 1.into dumpfile '/tmp/x'", "select .5into outfile '/tmp/x'",
		"select 1e1into outfile '/tmp/x'", 'select 1.0into copy_of_t', 'select (.5into)', "select * from t outfile '/tmp/x'",
	]) refused(text);
	refused('select 1into copy_of_t', ['postgres', 'sqlite']);
	refused('select 0x1for update', ['postgres', 'sqlite']);
	refused("select 1_0e'x'", ['postgres', 'sqlite']);
	allowed('select 1.5, .5, 1e5, 1.e-3, 0x1F, 10 from t where a in (.5, 2)');
	allowed('select 1abc, t.2fa, 0x1g, 1_000 from t', ['mysql', 'mariadb']);
	allowed('select 1_000, 0b10', ['postgres']);
	allowed('select 1$$; delete$$', ['postgres']);
	allowed('select @total := 1, sum(a) into @sum from t', ['mysql', 'mariadb']);
	allowed('explain analyze select 1', ['postgres', 'mysql']);
});

test('PostgreSQL literals that change how text is read are refused', () => {
	for (const text of [
		'select U&"pg_read_fil\\0065"(\'x\')', 'select u&\'d\\0061ta\'', 'select U&"a" from t',
		// An E'' string continues with its escapes on the next line.
		"select E'a'\n'\\'', pg_read_file('x') --'", "select e'a' -- c\n'b'",
	]) refused(text, ['postgres']);
	allowed("select u & 'x', 'a'\n'b', E'a\\'b', x'1F', N'a' from t", ['postgres']);
});

test('other tokenizer differences cannot hide a function call', () => {
	refused("select 1 --\x7f'\n, sleep(9) -- '", ['mysql', 'mariadb']);
	refused("select $a('), load_extension(1) --'", ['sqlite']);
	refused('select :a, @b, #c', ['sqlite']);
	refused('with a as (select 1)\ufeffdelete from t', ['sqlite']);
	refused('select /*m! 1 */ 1', ['mysql', 'mariadb']);
	allowed('select /*+ MAX_EXECUTION_TIME(100) */ a from t', ['mysql']);
	allowed("select _utf8mb4'a;b', N'c\\'d', a$$ from t", ['mysql', 'mariadb']);
});

test('PostgreSQL functions are refused by family, however the call is written', () => {
	for (const name of ['pg_read_file', 'pg_ls_dir', 'pg_ls_waldir', 'pg_stat_file', 'pg_logical_emit_message', 'pg_replication_origin_create',
		'pg_create_restore_point', 'pg_drop_replication_slot', 'pg_switch_wal', 'pg_promote', 'pg_rotate_logfile', 'pg_advisory_lock',
		'pg_try_advisory_lock', 'pg_notify', 'pg_sleep', 'pg_sleep_for', 'pg_file_write', 'pg_stat_reset', 'lo_create', 'lo_put', 'lowrite',
		'dblink', 'dblink_exec', 'query_to_xml', 'query_to_xmlschema', 'query_to_xml_and_xmlschema', 'cursor_to_xml', 'table_to_xml',
		'schema_to_xml_and_xmlschema', 'database_to_xmlschema', 'nextval', 'setval', 'set_config', 'ts_stat', 'crosstab', 'heap_force_kill']) {
		for (const call of [name + '(1)', 'pg_catalog.' + name + '(1)', name + ' /* x */ (1)', '"' + name + '"(1)', 'public . "' + name + '"\n-- x\n(1)']) {
			refused('select ' + call, ['postgres']);
		}
	}
	allowed("select pg_size_pretty(pg_total_relation_size('t')), pg_relation_size('t'), pg_table_size('t'), pg_indexes_size('t')", ['postgres']);
	allowed("select pg_database_size('d'), pg_get_viewdef('v'), pg_get_constraintdef(1), pg_typeof(1), pg_column_size(a) from t", ['postgres']);
	allowed("select pg_encoding_to_char(6), pg_get_userbyid(10), pg_table_is_visible(1), to_char(now(), 'x'), xmlforest(1)", ['postgres']);
	allowed('select * from pg_tables where tablename in (select relname from pg_class)', ['postgres']);
});

test('PostgreSQL calls a function written after a dot, so denied names are refused there too', () => {
	for (const text of [
		"select ('/etc/passwd'::text).pg_read_file", 'select (t.x).pg_read_file from t', 'select t.pg_read_file from t',
		'select ((x)) . "pg_ls_dir" from t', "select ('a'::text)/* c */.query_to_xml", 'select t.nextval from t',
		// A schema of the catalog before the name changes nothing.
		'select trim(from pg_catalog.pg_read_file) from t', 'select x is distinct from pg_catalog.pg_read_file from t',
		'select t.pg_catalog.pg_read_file from t', 'select (t).pg_catalog.pg_read_file from t', 'select (t.x).pg_catalog.pg_read_file from t',
		'select x is distinct from y, pg_catalog.pg_read_file from t', 'select substring(a from 1), pg_catalog.pg_ls_dir from t',
		'select * from pg_catalog.pg_ls_dir', 'select public.pg_stat_statements from t', 'select (t).information_schema.pg_read_file from t',
		// Names that are a relation and a function at once stay refused.
		'select t.pg_config from t', 'select * from pg_catalog.pg_timezone_names',
		// A listed name followed by a parenthesis is a call.
		'select pg_catalog.pg_class(1)', 'select $1.pg_read_file', 'select $1. pg_read_file',
	]) refused(text, ['postgres']);
	for (const text of [
		'select * from pg_catalog.pg_class', 'select * from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace',
		'select * from pg_catalog.pg_class, pg_catalog.pg_namespace', 'select pg_catalog.pg_class.relname from pg_catalog.pg_class',
		'table pg_catalog.pg_tables', 'select * from information_schema.tables', 'select c.relname, n.nspname from pg_class c, pg_namespace n',
		"select table_name from information_schema.tables where table_schema = 'pg_catalog'",
		'select pg_catalog.pg_get_userbyid(10)', 'select t.pg_typeof from t', 'select x from t where x = $1',
	]) allowed(text, ['postgres']);
});

test('pg_catalog and information_schema only qualify a name', () => {
	for (const text of [
		'select 1 from t pg_catalog', 'select 1 from t as pg_catalog', 'select 1 from t as "information_schema"',
		'select 1 from (values (1)) pg_catalog(x)', 'select 1 from (select 1) information_schema', 'with pg_catalog as (select 1) select 1',
		'select 1 as pg_catalog', 'select x from t as a(information_schema)', 'select * from pg_catalog',
	]) refused(text, ['postgres']);
	allowed('select * from information_schema . columns', ['postgres']);
	allowed('select * from information_schema.tables', ['mysql', 'mariadb']);
});

test('a MySQL function name must be ASCII', () => {
	for (const call of ['load_f\u0131le(\'x\')', '\u00dfleep(1)', 'sl\u00e8ep(1)', 'bas\u0435nchmark(1, 2)', '`\u0444\u0443\u043d\u043a\u0446\u0438\u044f`()', 'shop.\u043f\u043b\u0430\u043d ()']) {
		refused('select ' + call, ['mysql', 'mariadb']);
	}
	allowed("select `\u0438\u043c\u044f` as \u043f\u043e\u043b\u0435, count(*), 'f\u0131le(' from `\u043b\u044e\u0434\u0438` where \u0438\u043c\u044f in (1) group by \u0438\u043c\u044f", ['mysql', 'mariadb']);
});

test('MySQL, MariaDB and SQLite functions with effects are refused', () => {
	for (const call of ['sleep(1)', 'BENCHMARK (9, md5(1))', "get_lock('a', 1)", "release_lock('a')", 'release_all_locks()', "load_file('x')",
		"sys_exec('x')", "sys_eval('x')", "master_pos_wait('x', 4)", "source_pos_wait('x', 4)", "`sleep`(1)", "sys.`sys_exec` (1)",
		'sl\u00e8ep(1)', '\u017fleep(1)', "spider_direct_sql('x')", 'nextval(s)']) {
		refused('select ' + call, ['mysql', 'mariadb']);
	}
	refused('select next value for s', ['mariadb']);
	for (const call of ['load_extension(1)', "readfile('x')", "writefile('x', 1)", "edit('x')", "fts3_tokenizer('x')", '[readfile](1)']) {
		refused('select ' + call, ['sqlite']);
	}
	allowed("select sleep, benchmark from t where sleep > 1", ['mysql', 'mariadb', 'sqlite']);
	allowed('show create table t', ['mysql', 'mariadb']);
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

test('the read-only refusal covers every engine', () => {
	assert.equal(refusal('select 1', 'postgres'), undefined);
	assert.match(refusal('delete from t', 'sqlite'), /Only a read query/);
	assert.equal(refusal('{"a":1}', 'mongodb'), undefined);
	assert.match(refusal('{"$where":"1"}', 'mongodb'), /\$where/);
	assert.match(refusal('nope', 'mongodb'), /JSON object/);
});

test('an explanation that runs the query is told apart from one that does not', () => {
	for (const [text, engines] of [
		['explain analyze select 1', sql], ['EXPLAIN (ANALYZE, BUFFERS) select 1', ['postgres']], ['explain ("analyze") select 1', ['postgres']],
		['explain (costs off, analyse true) select 1', ['postgres']], ['explain verbose analyze select 1', ['postgres']],
		['explain (io, analyze) select 1', ['postgres']],
		['/* a */ explain -- b\n analyze format=tree select 1', ['mysql']], ['desc analyze select 1', ['mysql']], ['describe analyze select 1', ['mysql']],
		['analyze format=json select 1', ['mariadb']], ['analyze select 1', ['mariadb']], ['explain extended analyze select 1', ['mysql']],
	]) for (const engine of engines) assert.equal(measures(text, engine), true, engine + ': ' + text);
	for (const [text, engines] of [
		['explain select 1', sql], ['explain (format json) select analyze from t', ['postgres']], ['explain query plan select 1', ['sqlite']],
		['select analyze from explain', sql], ["select 'explain analyze'", sql], ['explain format=json select 1', ['mysql']], ["explain 'open", sql],
		['with analyze as (select 1) select * from analyze', sql], ['{"analyze":1}', ['mongodb']], ['select 1', ['ozma']],
	]) for (const engine of engines) assert.equal(measures(text, engine), false, engine + ': ' + text);
});

test('only a bare query can be explained', () => {
	for (const text of ['select 1', '-- a\nwith a as (select 1) select * from a', '(select 1) union (select 2);', 'values (1)']) {
		for (const engine of sql) assert.equal(unexplainable(text, engine), undefined, engine + ': ' + text);
	}
	for (const text of ['explain select 1', 'explain analyze select 1', 'show tables', 'describe t', 'delete from t', 'select 1; select 2',
		'analyze select 1', 'select * from t for update', '']) {
		for (const engine of sql) assert.equal(typeof unexplainable(text, engine), 'string', engine + ': ' + text);
	}
	assert.equal(unexplainable('select name from crm.people', 'ozma'), undefined);
	assert.equal(unexplainable('{"total":{"$gt":1}}', 'mongodb'), undefined);
	assert.match(unexplainable('{"$where":"1"}', 'mongodb'), /\$where/);
});

test('the tables of a query are found among the listed ones by their names', () => {
	const items = ['Orders', 'people', 'secret'].map(name => ({ schema: 'crm', name }));
	const named = (text, engine) => namedIn(text, engine, items).map(({ name }) => name);
	assert.deepEqual(named('select * from orders o join crm."people" p on true', 'postgres'), ['Orders', 'people']);
	assert.deepEqual(named("select 'secret' -- people\nfrom `ORDERS`", 'mysql'), ['Orders'], 'neither a string nor a comment names one');
	assert.deepEqual(named("select 'open", 'sqlite'), []);
});
