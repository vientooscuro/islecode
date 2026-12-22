'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const logic = require('../grid');
const { refusal } = require('../readonly');

test('sorting is numeric aware, keeps NULL last and filters the loaded rows', () => {
	const rows = [['10', 'b10'], ['9', 'B2'], [null, null], ['-1.5', '']];
	assert.equal(logic.isNumeric(undefined, rows, 0), true);
	assert.equal(logic.isNumeric(undefined, rows, 1), false);
	assert.equal(logic.isNumeric('int4[]', rows, 0), false);
	assert.equal(logic.isNumeric('varchar(20)', rows, 0), false);
	assert.deepEqual(logic.arrange(rows, { sort: { column: 0, direction: 1 }, numeric: true }), [3, 1, 0, 2]);
	assert.deepEqual(logic.arrange(rows, { sort: { column: 0, direction: -1 }, numeric: true }), [0, 1, 3, 2]);
	assert.deepEqual(logic.arrange(rows, { sort: { column: 1, direction: 1 } }), [3, 1, 0, 2]);
	assert.deepEqual(logic.arrange(rows, { filter: 'B' }), [0, 1]);
	assert.deepEqual(logic.arrange(rows, { filter: 'null' }), [2]);
	const keys = [['9223372036854775807'], ['9223372036854775806']];
	assert.deepEqual(logic.arrange(keys, { sort: { column: 0, direction: 1 }, numeric: true }), [1, 0]);
});

test('a header cycles through ascending, descending and unsorted', () => {
	const first = logic.nextSort(undefined, 2), second = logic.nextSort(first, 2);
	assert.deepEqual([first, second, logic.nextSort(second, 2)], [{ column: 2, direction: 1 }, { column: 2, direction: -1 }, undefined]);
	assert.deepEqual(logic.nextSort(second, 0), { column: 0, direction: 1 });
});

test('copies keep NULL and the empty string apart', () => {
	const columns = ['id', 'note'], rows = [['1', null], ['2', ''], ['3', 'a|"b",\nc']];
	assert.equal(logic.toCsv(columns, rows), 'id,note\r\n1,\r\n2,""\r\n3,"a|""b"",\nc"\r\n');
	assert.equal(logic.toMarkdown(columns, rows), '| id | note |\n| --- | --- |\n| 1 | NULL |\n| 2 |  |\n| 3 | a\\|"b",<br>c |\n');
	assert.deepEqual(JSON.parse(logic.toJson(['n', 'n', 'big'], ['int4', 'text', 'int8'], [['1', '1', '9223372036854775807'], [null, '', '2']])),
		[{ n: 1, n_2: '1', big: '9223372036854775807' }, { n: null, n_2: '', big: 2 }]);
});

test('the layout windows columns and rows', () => {
	const edges = logic.offsets([100, 100, 100, 100], 40);
	assert.deepEqual(edges, [40, 140, 240, 340, 440]);
	assert.deepEqual(logic.visibleColumns(edges, 40, 150, 0), [0, 2]);
	assert.deepEqual(logic.visibleColumns(edges, 250, 100, 1), [1, 4]);
	assert.deepEqual(logic.visibleRows(250, 24, 2400, 240, 2), [98, 112]);
	assert.deepEqual(logic.visibleRows(3, 24, 0, 240), [0, 3]);
	assert.equal(logic.fitWidth([['x'.repeat(500)]], 0, 'a', 'text', 7), 320);
	assert.equal(logic.fitWidth([['1']], 0, 'a', undefined, 7), 64);
});

test('a reference finds its table, and a draft quotes no row value', () => {
	const items = [{ kind: 'Action', schema: 'base', name: 'people' }, { kind: 'Entity', schema: 'base', name: 'people' }, { kind: 'Table', name: 'customers' }];
	assert.equal(logic.findReference(items, 'base.people.id'), 1);
	assert.equal(logic.findReference(items, 'customers.id'), 2);
	assert.equal(logic.findReference(items, 'other.people.id'), -1);
	const draft = logic.askDraft({ kind: 'error', object: 'public.users', query: 'insert into users(email) select "email" from staged',
		error: 'Duplicate entry \'ann@example.test\' for column "email"' });
	assert.match(draft, /on public\.users failed/);
	assert.match(draft, /Error: Duplicate entry …\n/);
	assert.doesNotMatch(draft, /ann@example/);
	assert.match(logic.askDraft({ kind: 'structure', object: 'public.users' }), /structure of public\.users/);
});

test('an error keeps its fixed part and loses row values, however they are quoted', () => {
	const shown = (error, query = 'insert into t select * from staged') =>
		logic.askDraft({ kind: 'error', query, error }).split('Error: ')[1].split('\n\nExplain')[0];
	for (const [error, kept] of [
		["Duplicate entry 'a'secret' for key 'PRIMARY'", 'Duplicate entry …'],
		["Duplicate entry 'secret\nsecret' for key 'k'", 'Duplicate entry …'],
		['duplicate key value violates unique constraint "users_email_key"\nDETAIL: Key (email)=(secret@y) already exists.',
			'duplicate key value violates unique constraint … already exists.'],
		['Key (email)=(secret@y) already exists.', 'Key (email)… already exists.'],
		['Failing row contains (1, secret).', 'Failing row ….'],
		['invalid input syntax for type integer: "se"cret"', 'invalid input syntax for type integer: …'],
		['unterminated quoted string at or near "\'secret', 'unterminated quoted string at or near …'],
		["Incorrect integer value: 'it's secret", 'Incorrect integer value: …'],
		["Truncated value: 'secret' at row 1", 'Truncated value: … at row 1'],
		["Truncated value: 'x' " + 'secret '.repeat(150), 'Truncated value: …'],
	]) {
		assert.equal(shown(error), kept);
		assert.doesNotMatch(shown(error), /secret/);
	}
	// Pieces that pair up and come from the query stay, and so does a message without any.
	assert.equal(shown('column "nope" does not exist', 'select "nope" from t'), 'column "nope" does not exist');
	assert.equal(shown("Can't DROP 'idx'; check that it exists", 'alter table t drop index idx'), "Can't DROP 'idx'; check that it exists");
	assert.equal(shown('division by zero'), 'division by zero');
	// A value quoting a word of the query does not carry the rest of it through.
	assert.equal(shown("Duplicate entry 'staged'secret'staged' for key", 'select * from staged'), 'Duplicate entry … for key');
});

test('the read-only refusal covers every engine', () => {
	assert.equal(refusal('select 1', 'postgres'), undefined);
	assert.match(refusal('delete from t', 'sqlite'), /Only a read query/);
	assert.equal(refusal('{"a":1}', 'mongodb'), undefined);
	assert.match(refusal('{"$where":"1"}', 'mongodb'), /\$where/);
	assert.match(refusal('nope', 'mongodb'), /JSON object/);
});
