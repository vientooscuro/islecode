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

test('native draft loads a bounded page and fails closed on missing permissions', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const entity = { schema: 'crm', name: 'deals' };
	const row = { domainId: 0, entityIds: { 1: { id: 3 } } };
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			assert.ok(url.endsWith('/entities/crm/deals/info'));
			return new Response('', { status: 403 });
		}
		assert.ok(url.endsWith('/views/anonymous/entries'));
		assert.deepEqual(JSON.parse(options.body), { args: { id: 8 }, query: 'select 1', chunk: { offset: 3, limit: 2 } });
		return Response.json({ info: { domains: { 0: { score: { field: {}, ref: { entity }, idColumn: 1 } } } }, result: { rows: [row, row] } });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const page = await db.userView({ item, text: 'select 1', args: { id: 8 }, operation: { type: 'load', offset: 3, limit: 1 } });
		assert.equal(page.more, true);
		assert.equal(page.restricted, true);
		assert.deepEqual(page.view.permissions, {});
		assert.deepEqual(page.view.result.rows, [row]);
	});
});

test('native linked view overrides its parent draft and loads insert/delete permissions on an empty page', async () => {
	const mainEntity = { entity: { schema: 'crm', name: 'accounts' }, forInsert: true };
	const permission = { access: { select: true, insert: true, delete: false }, isFrozen: false, isAbstract: false,
		columnFields: { name: { access: { insert: true } } } };
	const calls = [];
	let partial = false;
	await fixture(async (url, options) => {
		calls.push([new URL(url).pathname, options.method, options.body && JSON.parse(options.body)]);
		if (options.method === 'GET') return Response.json(partial ? { columnFields: permission.columnFields } : permission);
		return Response.json({ info: { mainEntity }, result: { rows: [] } });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const target = { schema: 'crm', name: 'accounts_form', args: { owner: 7 } };
		const load = () => db.userView({ text: 'select 1', args: { id: 1 }, operation: { type: 'load', target, offset: 0, limit: 20 } });
		const page = await load();
		assert.deepEqual(calls, [
			['/views/by_name/crm/accounts_form/entries', 'POST', { args: target.args, chunk: { offset: 0, limit: 21 } }],
			['/entities/crm/accounts/info', 'GET', undefined],
		]);
		assert.deepEqual(page.view.permissions['crm.accounts'], permission);
		assert.equal(page.restricted, false);
		partial = true;
		const restricted = await load();
		assert.equal(restricted.restricted, true);
		assert.deepEqual(restricted.view.permissions, {});
	});
});

test('native transactions admit only row mutations and preserve ordered server confirmations for Rust', async () => {
	const entity = { schema: 'crm', name: 'deals' };
	const operations = [
		{ type: 'insert', entity, fields: { title: 'Draft', owner: null } },
		{ type: 'update', entity, id: 3, fields: { score: 12 } },
		{ type: 'delete', entity, id: 4 },
	];
	const results = [{ type: 'insert', id: null }, { type: 'update', id: 3 }, { type: 'delete' }];
	const writes = [];
	await fixture(async (url, options) => {
		if (url.endsWith('/transaction/')) {
			writes.push(JSON.parse(options.body));
			return Response.json({ results, extra: 'omitted' });
		}
		assert.ok(url.endsWith('/actions/crm/submit/run'));
		assert.deepEqual(JSON.parse(options.body), { id: 3 });
		return Response.json({ result: 12 });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const save = ops => db.userView({ operation: { type: 'save', operations: ops } });
		for (const invalid of [
			{ type: 'command', command: 'select 1' }, { type: 'recursiveDelete', entity, id: 3 },
			{ ...operations[2], recursive: true }, { type: 'delete', id: 3 }, { ...operations[2], id: 4.5 },
			{ ...operations[2], entity: { ...entity, name: '' } }, { ...operations[0], id: 7 },
			{ ...operations[1], fields: [] }, { ...operations[1], fields: null }, null,
		]) await assert.rejects(save([operations[0], invalid]), /Invalid/);
		assert.deepEqual(await save(operations), { results });
		assert.deepEqual(writes, [{ operations }]);
		const result = await db.userView({ operation: { type: 'action', schema: 'crm', name: 'submit', args: { id: 3 } } });
		assert.equal(result.action.result, 12);
	});
});

test('native writes distinguish ambiguous completion from rejection and never retry', async () => {
	const operation = { type: 'save', operations: [{ type: 'insert', entity: { schema: 'crm', name: 'deals' }, fields: {} }] };
	const replies = [
		() => { throw Error('connection lost'); }, () => new Response('', { status: 503 }),
		() => new Response(''), () => Response.json({}), () => new Response('', { status: 403 }),
	];
	let count = 0;
	await fixture(async () => replies[count++](), async () => {
		const db = await connect({ host: 'sample' });
		for (let i = 0; i < 4; i++) assert.deepEqual(await db.userView({ operation }), { uncertain: true });
		await assert.rejects(db.userView({ operation }), /403/);
		assert.equal(count, 5);
	});
});

test('native reference options use scoped domains, linked option views or quoted entity queries', async () => {
	const entity = { schema: 'crm', name: 'deals' };
	const calls = [];
	await fixture(async (url, options) => {
		calls.push([new URL(url).pathname, JSON.parse(options.body)]);
		if (url.includes('/domains/')) return Response.json({ values: [{ value: 2, pun: 'Team' }, { value: 3, pun: null }, { value: 4 }] });
		if (url.includes('/by_name/')) return entries(['pun', 'value'], [['Ana', 17]]);
		return entries(['id', 'main'], [[6, 'Accounts']]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const options = (source, search = '') => db.userView({ operation: { type: 'options', source, search, offset: 4, limit: 2 } });
		const domain = { entity, field: 'team', rowId: 9 };
		assert.deepEqual(await options(domain, 'a%_\\'), { options: [{ id: 2, label: 'Team' }, { id: 3, label: '3' }], more: true });
		assert.deepEqual(calls[0], ['/domains/crm/deals/team/entries', {
			rowId: 9, chunk: { offset: 4, limit: 3, where: {
				expression: '(pun :: string) ilike $search',
				arguments: { search: { type: 'string', value: '%a\\%\\_\\\\%' } },
			} },
		}]);
		const view = { schema: 'crm', name: 'owners', args: { active: true } };
		assert.deepEqual(await options({ ...domain, view }), { options: [{ id: 17, label: 'Ana' }], more: false });
		assert.deepEqual(calls[1], ['/views/by_name/crm/owners/entries', { args: view.args, chunk: { offset: 4, limit: 3 } }]);
		assert.deepEqual(await options({ entity: { schema: 'crm', name: 'team"details' } }, 'Ac'), {
			options: [{ id: 6, label: 'Accounts' }], more: false,
		});
		assert.deepEqual(calls[2], ['/views/anonymous/entries', {
			query: 'select id, __main :: string as main from "crm"."team""details"', args: {}, chunk: { search: 'Ac', offset: 4, limit: 3 },
		}]);
	});
});

test('native reference search never replaces a denied domain with a wider source', async () => {
	const source = { entity: { schema: 'crm', name: 'deals' }, field: 'team' };
	const calls = [];
	await fixture(async url => {
		calls.push(new URL(url).pathname);
		return new Response('', { status: 403 });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const operation = { type: 'options', source, search: '', offset: 0, limit: 20 };
		await assert.rejects(db.userView({ operation }), /403/);
		await assert.rejects(db.userView({ operation: { ...operation, limit: 5000 } }), /Invalid/);
		await assert.rejects(db.userView({ operation: { ...operation, source: { ...source, field: '' } } }), /Invalid/);
		assert.deepEqual(calls, ['/domains/crm/deals/team/entries']);
	});
});
