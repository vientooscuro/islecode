'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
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
