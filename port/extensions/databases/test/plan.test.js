'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { redacted, redactedStep, redactedIndex } = require('../plan');

const query = "select p.name from people p join orders o on o.person = p.id where p.id = 1 and o.status = 'open'";
const secret = /ann|brien|example|1987|open/i;

// Of PostgreSQL 18, which called a function that reads a row while it planned.
test('a PostgreSQL condition keeps its form and loses every value, also one of a row', () => {
	const plan = [{ Plan: { 'Node Type': 'Sort', 'Parallel Aware': false, 'Sort Key': ["((lower(people.name) || 'z'::text))"], 'Total Cost': 21.5, Plans: [
		{ 'Node Type': 'Seq Scan', 'Subplan Name': 'InitPlan 2', 'Relation Name': 'people2024', Alias: 'p', 'Plan Rows': 7,
			Filter: "((name ~~ 'A%'::text) AND (\"Mail Box\" = 'Ann O''Brien ann\\work@example.com'::text) AND (born > 1987) AND (id > (InitPlan 2).col1) AND (n = ANY ('{ann,x}'::text[])) AND (m = $0))",
			'Index Cond': "(note = E'ann\\'s \\\\ x'::text)" }] } }];
	for (const engine of ['postgres', 'ozma']) {
		const reply = redacted(plan, engine, query);
		assert.ok(!secret.test(JSON.stringify(reply)), JSON.stringify(reply));
		assert.deepEqual(reply, [{ Plan: { 'Node Type': 'Sort', 'Sort Key': ['((lower(people.name) || ?::text))'], 'Total Cost': 21.5, Plans: [
			{ 'Node Type': 'Seq Scan', 'Subplan Name': 'InitPlan 2', 'Relation Name': 'people2024', Alias: 'p', 'Plan Rows': 7,
				Filter: '((name ~~ ?::text) AND ("Mail Box" = ?::text) AND (born > ?) AND (id > (InitPlan 2).col1) AND (n = ANY (?::text[])) AND (m = $0))',
				'Index Cond': '(note = ?::text)' }] } }]);
	}
	assert.deepEqual(redacted({ Filter: "(a = 1.5e-3) AND (b = 'open" }, 'postgres', query), { Filter: '(a = ?) AND (b = ?' });
	assert.equal(redactedIndex("CREATE INDEX a1 ON public.people USING btree (mail) WHERE (mail <> 'ann@example.com'::text)"), 'CREATE INDEX a1 ON public.people USING btree (mail) WHERE (mail <> ?::text)');
});

test('a text under a key that is not known to be structure or an expression goes as a whole', () => {
	// What foreign data wrappers add, and what a later version may.
	const foreign = { 'Foreign File': '/home/ann/open.csv', 'Foreign Program': 'cat /home/ann/open.csv | grep brien', 'Remote SQL': 'SELECT mail FROM ann.brien WHERE id = 1987',
		'Key of Tomorrow': ['ann', { 'Another Key': 'brien' }], 'Foreign File Size': 512 };
	for (const engine of ['postgres', 'ozma']) {
		assert.deepEqual(redacted([{ Plan: { 'Node Type': 'Foreign Scan', 'Relation Name': 'log', Filter: '(id > 5)', ...foreign } }], engine, query),
			[{ Plan: { 'Node Type': 'Foreign Scan', 'Relation Name': 'log', Filter: '(id > ?)', 'Foreign File': '?', 'Foreign Program': '?', 'Remote SQL': '?', 'Key of Tomorrow': ['?', { 'Another Key': '?' }], 'Foreign File Size': 512 } }]);
	}
	for (const engine of ['mysql', 'mariadb']) {
		// Even the names of the query do not pass there.
		assert.deepEqual(redacted({ table: { table_name: 'o', rows: 3, attached_condition: '(`o`.`id` > 5)', a_file: '/home/ann/open.csv', a_program: 'cat orders', pushed_query: ['select status from orders'] } }, engine, query),
			{ table: { table_name: 'o', rows: 3, attached_condition: '(`o`.`id` > ?)', a_file: '?', a_program: '?', pushed_query: ['?'] } });
	}
});

test('a MySQL or MariaDB condition loses the row that the planner put into it, even where its quotes are broken', () => {
	const table = { table_name: 'o', access_type: 'ref', possible_keys: ['by_person2'], key: 'by_person2', used_key_parts: ['person'], key_length: '4', ref: ['const'],
		rows_examined_per_scan: 3, filtered: '33.33', using_index: false, cost_info: { read_cost: '1.20', data_read_per_join: '16K' }, used_columns: ['id', 'person', 'state'] };
	const plan = condition => ({ query_block: { select_id: 1, message: 'no matching row in const table', table: { ...table, ...condition } } });
	const { using_index, ...kept } = table;
	const text = condition => redacted(plan({ attached_condition: condition }), 'mysql', query).query_block.table.attached_condition;
	assert.equal(text("((`shop`.`o`.`state` = 'Ann') and (`shop`.`o`.`mail` = 'ann@example.com') and (`o`.`person` > 1987))"), '((?.`o`.`state` = ?) and (?.`o`.? = ?) and (`o`.`person` > ?))');
	assert.equal(text("(<cache>('Ann') = `o`.`person`)"), '(<cache>(?) = `o`.`person`)');
	for (const condition of [
		// The planner prints the value O'Brien, ann@example.com as it is.
		"((`o`.`state` = 'O'Brien, ann@example.com') and (`o`.`person` = 'Ann'))", "(`o`.`state` = 'Ann\\')", "(`o`.`state` = 'x' `ann` 'y'Ann Brien')",
		"(`o`.`state` = _utf8mb4'Ann\\'s') or (0x416e6e = `o`.`id`)", "(`o`.`id` = 'АННА'ann')", '(`o`.`id` = "ann@example.com")', "`o`.`id` = 'Ann",
	]) {
		for (const engine of ['mysql', 'mariadb']) {
			for (const key of ['attached_condition', 'index_condition', 'pushed_condition', 'having_condition', 'sort_key', 'operation']) {
				const reply = redacted(plan({ [key]: condition, nested: { [key]: [condition] } }), engine, query);
				const shown = JSON.stringify(reply);
				assert.ok(!secret.test(shown) && !/416e6e|АННА/.test(shown), engine + ' ' + key + ': ' + shown);
				assert.match(shown, /`o`\.`(state|id)`/);
				assert.deepEqual({ ...reply.query_block.table, [key]: undefined, nested: undefined }, { ...kept, [key]: undefined, nested: undefined }, 'the structure stays');
				assert.equal(reply.query_block.message, 'no matching row in const table');
			}
		}
	}
});

test('a SQLite step has no values, and what a virtual table says of its own is left out', () => {
	for (const step of ['SEARCH people USING INDEX by_mail (name=? AND mail>?)', 'SCALAR SUBQUERY 2', 'SCAN 3 CONSTANT ROWS']) assert.equal(redactedStep(step), step);
	assert.equal(redactedStep('SCAN notes VIRTUAL TABLE INDEX 0:M ann@example.com'), 'SCAN notes VIRTUAL TABLE INDEX 0:');
	assert.equal(redactedStep("SCAN x 'Ann' y"), 'SCAN x ? y');
});
