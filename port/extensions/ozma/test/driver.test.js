'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { connect } = require('../driver');

function entries(columns, rows) {
	return Response.json({
		info: { columns: columns.map(name => ({ name })) },
		result: { rows: rows.map(row => ({ values: row.map(value => ({ value })) })) },
	});
}

async function fixture(handler, run) {
	const original = global.fetch;
	global.fetch = handler;
	try { await run(); } finally { global.fetch = original; }
}

test('OzmaCRM paginates metadata, tolerates restricted sources and executes named views with args', async () => {
	const calls = [];
	await fixture(async (url, options) => {
		const body = JSON.parse(options.body);
		calls.push([url, body, options.redirect]);
		if (body.query?.includes('public.entities')) {
			return entries(['schema_name', 'name', 'id'], body.chunk.offset ? [] :
				Array.from({ length: 500 }, (_, i) => ['crm', 'item' + i, i + 1]));
		}
		if (body.query?.includes('public.user_views')) return entries(['schema_name', 'name', 'id'], [['crm', 'orders', 12]]);
		if (body.query?.includes('public.actions')) return entries(['schema_name', 'name', 'id'], [['crm', 'submit', 72]]);
		if (body.query) return new Response(null, { status: 403 });
		return entries(['count', 'total'], [[0, null]]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const items = await db.catalog();
		assert.equal(items.length, 502);
		assert.equal(db.preview(items[0]), 'select * from "crm"."item0"');
		assert.deepEqual(calls[1][1].chunk, { offset: 500, limit: 500 });
		assert.deepEqual(await db.query('{"active":true}', items[500], 13, 'view'), {
			columns: ['count', 'total'], rows: [[0, null]],
		});
		assert.deepEqual(calls.at(-1), ['https://sample.api.ozma.org/views/by_name/crm/orders/entries',
			{ args: { active: true }, chunk: { limit: 13 } }, 'error']);
		await db.source(items[501]);
		assert.equal(calls.at(-1)[1].query, 'select "function" from public.actions where id = 72');
		await assert.rejects(db.source({ kind: 'Action', id: 'invalid' }), /Invalid/);
		db.close();
	});
});

test('OzmaDB checks JS and FunQL and requests limited SQL using client credentials', async () => {
	const calls = [];
	const host = 'http://127.0.0.1:5099';
	const secret = require('node:crypto').randomUUID();
	await fixture(async (url, options) => {
		if (url === host + '/token') {
			assert.equal(options.body.get('client_secret'), secret);
			assert.equal(options.body.get('grant_type'), 'client_credentials');
			return Response.json({ access_token: secret });
		}
		assert.equal(options.headers.authorization, 'Bearer ' + secret);
		calls.push([url, JSON.parse(options.body)]);
		if (url.endsWith('/code/check')) return Response.json({ ok: false, errors: [{ kind: 'syntax', line: 3, column: 4, message: 'Invalid' }] });
		if (url.endsWith('/validate')) return Response.json({ ok: true, sql: 'select 1', columns: [], used: {}, arguments: [] });
		if (url.endsWith('/sql')) return Response.json({ ok: true, columns: [{ name: 'n' }], rows: [[1]] });
		return entries(['n'], [[1]]);
	}, async () => {
		const db = await connect({ host, user: 'test', database: host + '/token' }, secret);
		const result = await db.query('bad', { kind: 'Trigger' }, 4, 'javascript');
		assert.deepEqual(result.rows, [['syntax', 3, 4, 'Invalid']]);
		assert.deepEqual(calls[0], [host + '/introspection/code/check', { source: 'bad', kind: 'trigger' }]);
		assert.equal((await db.query('select 1', null, 4, 'validate')).rows[0][4], 'select 1');
		assert.deepEqual(await db.query('select 1', null, 4, 'sql'), { columns: ['n'], rows: [[1]] });
		assert.deepEqual(calls[2], [host + '/introspection/sql', { sql: 'select 1', maxRows: 4 }]);
		await db.query('select 1', { kind: 'View' }, 4, 'funql');
		assert.deepEqual(calls[3], [host + '/views/anonymous/entries', { query: 'select 1', args: {}, chunk: { limit: 4 } }]);
		db.close();
	});
});

test('rejects unsafe API and token endpoints before connecting', async () => {
	for (const host of ['http://example.org', 'https://user@example.org', 'https://example.org/?x=1']) {
		await assert.rejects(connect({ host }), /HTTPS/);
		await assert.rejects(connect({ host: 'sample', user: 'test', database: host }), /HTTPS/);
	}
});

test('UserView renders form metadata and refuses stale source or a renamed target', async () => {
	const item = { kind: 'View', schema: 'crm', name: 'contacts', id: 9 };
	const updates = [];
	let current = ['crm', 'contacts', 'select 1'];
	await fixture(async (url, options) => {
		const body = JSON.parse(options.body);
		if (url.endsWith('/transaction/')) {
			updates.push(body.operations);
			return Response.json({ results: [{ id: 9 }] });
		}
		if (body.query) return entries(['schema', 'name', 'query'], [current]);
		return Response.json({
			info: { columns: [{ name: 'id' }, { name: 'owner' }] },
			result: { attributes: { type: 'form' }, columnAttributes: [{ visible: false }, { caption: 'Contact' }],
				rows: [{ values: [{ value: 7 }, { value: 2, pun: 'Alice' }] }] }
		});
	}, async () => {
		const db = await connect({ host: 'sample' });
		assert.deepEqual(await db.query('{}', item, 5, 'view'), { form: true, columns: ['Contact'], rows: [['Alice']] });
		await assert.rejects(db.publish(item, 'select 0', 'select 2'), /changed/);
		await db.publish(item, 'select 1', 'select 2');
		current = ['crm', 'other', 'select 1'];
		await assert.rejects(db.publish(item, 'select 1', 'select 2'), /moved/);
		assert.deepEqual(updates, [[{ type: 'update', entity: { schema: 'public', name: 'user_views' },
			id: 9, fields: { query: 'select 2' } }]]);
	});
});

test('publishes only the selected JavaScript field and verifies its identity', async () => {
	for (const [kind, table, identity, field] of [
		['Action', 'actions', 'name', 'function'],
		['Trigger', 'triggers', 'full_name', 'procedure'],
		['Module', 'modules', 'path', 'source'],
	]) {
		const item = { kind, schema: 'crm', name: 'sample', id: 1 };
		const updates = [];
		await fixture(async (url, opts) => {
			const body = JSON.parse(opts.body);
			if (body.query) {
				assert.ok(body.query.includes(`"${identity}", "${field}" from public.${table} where id = 1`));
				return entries(['schema_name', identity, field], [['crm', 'sample', 'before']]);
			}
			updates.push(body.operations);
			return Response.json({ results: [{ id: 1 }] });
		}, async () => {
			const db = await connect({ host: 'sample' });
			await assert.rejects(db.publish(item, undefined, 'after'), /Load/);
			await assert.rejects(db.publish(item, 'stale', 'after'), /changed/);
			await db.publish(item, 'before', 'after');
			assert.deepEqual(updates, [[{ type: 'update', entity: { schema: 'public', name: table },
				id: 1, fields: { [field]: 'after' } }]]);
		});
	}
});

test('CRM preview substitutes only its own draft, retains metadata and denies writes', async () => {
	const calls = [];
	const result = { attributes: { type: 'board' }, rows: [] };
	await fixture(async (url, options) => {
		calls.push([url, JSON.parse(options.body)]);
		return Response.json(result);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const draft = { item: { schema: 'crm', name: 'deals' }, text: 'select 1', method: 'POST', body: { args: { id: 8 } } };
		for (const path of ['/transaction/', '/actions/crm/save/run', '/layouts', '/introspection/sql']) {
			assert.equal((await db.render({ ...draft, path })).status, 403);
		}
		const view = await db.render({ ...draft, path: '/views/by_name/crm/deals/entries' });
		assert.deepEqual(view.body, result);
		await db.render({ ...draft, path: '/views/by_name/crm/details/entries' });
		assert.deepEqual(calls, [
			['https://sample.api.ozma.org/views/anonymous/entries', { args: { id: 8 }, query: 'select 1' }],
			['https://sample.api.ozma.org/views/by_name/crm/details/entries', { args: { id: 8 } }],
		]);
	});
});
