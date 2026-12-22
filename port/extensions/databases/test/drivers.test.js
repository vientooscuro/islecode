'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const { connect, preview } = require('../drivers');

test('preview quotes the catalog name as one identifier per segment', () => {
	assert.equal(preview({ schema: 'a.b', name: 'a"b' }, 'postgres'), 'select * from "a.b"."a""b" limit 100');
	assert.equal(preview({ name: 'a`b' }, 'mariadb'), 'select * from `a``b` limit 100');
});

test('SQLite keeps one session, distinguishes null and bounds a result', async () => {
	const db = await connect({ engine: 'sqlite', path: ':memory:' });
	try {
		db.query('create table contacts (name text)', null, 5);
		db.query("insert into contacts values (null), (''), ('Alice')", null, 5);
		const [table] = db.catalog();
		assert.equal(table.name, 'contacts');
		assert.deepEqual(db.query(preview(table, 'sqlite'), null, 2), { columns: ['name'], types: ['text'], rows: [[null], ['']] });
	} finally {
		db.close();
	}
});

test('a failed MySQL query rejects although the driver ends the stream right after its error', async () => {
	const failure = Object.assign(Error("Unknown column 'nope'"), { errno: 1054 });
	const client = {
		on() {},
		promise: () => ({ query: () => Promise.reject(failure) }),
		query() {
			const events = {};
			queueMicrotask(() => { events.error(failure); events.end(); });
			return { on(name, handler) { events[name] = handler; return this; } };
		},
	};
	const module = { exports: {} };
	runInNewContext(readFileSync(path.join(__dirname, '../drivers.js'), 'utf8'), {
		module,
		require: id => id === 'mysql2' ? { createConnection: () => client } : require(id === './shared' ? '../shared' : id),
	});
	const db = await module.exports.connect({ engine: 'mysql' });
	await assert.rejects(db.query('select nope', null, 1), error => error === failure && error.safe === true);
});
