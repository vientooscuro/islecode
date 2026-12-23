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
		if (body.query?.includes('public.actions')) {
			if (body.query.includes('where id = 72')) return entries(['schema_name', 'name', 'function'], [['crm', 'submit', 'return 72']]);
			return entries(['schema_name', 'name', 'id'], [['crm', 'submit', 72]]);
		}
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
		assert.equal(await db.source(items[501]), 'return 72');
		await assert.rejects(db.source({ ...items[501], name: 'previous' }), /moved/);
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
			current[2] = body.operations[0].args.replacement;
			return Response.json({ results: [{ type: 'command' }] });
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
		assert.equal(updates.length, 1);
		const [op] = updates[0];
		assert.equal(op.type, 'command');
		assert.match(op.command, /update public\.user_views set "query" = \$replacement where id = \$id and schema_id=>name = \$schema_name and "name" = \$object_name and "query" = \$original$/);
		assert.deepEqual(op.args, { id: 9, schema_name: 'crm', object_name: 'contacts', original: 'select 1', replacement: 'select 2' });
	});
});

test('an intervening write cannot be overwritten between reading and publishing a view', async () => {
	const item = { kind: 'View', schema: 'crm', name: 'contacts', id: 12 };
	let current = 'select 1 as a';
	let writes = 0;
	await fixture(async (url, options) => {
		const body = JSON.parse(options.body);
		if (body.query) return entries(['schema', 'name', 'query'], [['crm', 'contacts', current]]);
		assert.ok(url.endsWith('/transaction/'));
		if (!writes++) current = 'select 2 as a';
		const [op] = body.operations;
		if (op.type === 'update') current = op.fields.query;
		else if (op.args.original === current) current = op.args.replacement;
		return Response.json({ results: [op.type === 'update' ? { id: 12 } : { type: 'command' }] });
	}, async () => {
		const db = await connect({ host: 'sample' });
		await assert.rejects(db.publish(item, current, 'select 3 as a'), /changed/);
		assert.equal(current, 'select 2 as a');
		await db.publish(item, current, 'select 3 as a');
		assert.equal(current, 'select 3 as a');
		assert.equal(writes, 2);
	});
});

test('a refused publish says why, and its hint for an agent does not', async () => {
	const item = { kind: 'Action', schema: 'crm', name: 'sample', id: 1 };
	await fixture(async (url, opts) => JSON.parse(opts.body).query
		? entries(['schema_name', 'name', 'function'], [['crm', 'sample', 'before']])
		: Response.json({ error: 'transaction', message: 'Unexpected token at line 2' }, { status: 422 }), async () => {
		const db = await connect({ host: 'sample' });
		await assert.rejects(db.publish(item, 'before', 'after'), error => {
			assert.equal(error.message, 'Unexpected token at line 2. Ozma HTTP 422.');
			assert.deepEqual([error.hint, error.safe], ['Ozma HTTP 422.', false]);
			return true;
		});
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
				return entries(['schema_name', identity, field], [['crm', 'sample', updates.length ? 'after' : 'before']]);
			}
			updates.push(body.operations);
			return Response.json({ results: [{ type: 'command' }] });
		}, async () => {
			const db = await connect({ host: 'sample' });
			await assert.rejects(db.publish(item, undefined, 'after'), /Load/);
			await assert.rejects(db.publish(item, 'stale', 'after'), /changed/);
			await db.publish(item, 'before', 'after');
			assert.equal(updates.length, 1);
			const [op] = updates[0];
			assert.equal(op.type, 'command');
			assert.ok(op.command.includes(`update public.${table} set "${field}" = $replacement`));
			assert.ok(op.command.endsWith(`and "${identity}" = $object_name and "${field}" = $original`));
			assert.deepEqual(op.args, { id: 1, schema_name: 'crm', object_name: 'sample', original: 'before', replacement: 'after' });
		});
	}
});

test('native UserView paging adapts before fetching permissions and preserves search and explicit arguments', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const calls = [];
	let attributes, total;
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			calls.push('permissions');
			return Response.json({ access: {}, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		const body = JSON.parse(options.body);
		calls.push(body);
		const rows = Array.from({ length: Math.min(total, body.chunk.limit) }, (_, id) => ({ mainId: id }));
		return Response.json({ info: { mainEntity: { entity: item } }, result: { attributes, rows } });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const load = operation => db.userView({ item, args: { old: true }, text: 'select 1',
			operation: { type: 'load', offset: 0, limit: 50, args: {}, autoPage: true, ...operation } });
		for (const [type, per_page, count, size, limits] of [
			['table', 10, 11, 10, [51]],
			['form', 100, 50, 100, [51]],
			['table', 100, 100, 100, [51, 101]],
			['form', 800, 501, 500, [51, 501]],
			['board', undefined, 5001, 5000, [51, 5001]],
			['timeline', undefined, 51, 5000, [51, 5001]],
			['menu', undefined, 251, 250, [51, 251]],
			['multi_select', undefined, 4, 250, [51]],
		]) {
			total = count;
			attributes = { type, ...(per_page && { lazy_load: { pagination: { per_page } } }) };
			const { view, more, pageSize } = await load({ search: 'a% b' });
			assert.deepEqual(calls.splice(0), [...limits.map(limit => ({
				query: 'select 1', args: {}, chunk: { offset: 0, limit, search: 'a% b' },
			})), 'permissions']);
			assert.deepEqual([pageSize, more, view.result.rows.length], [size, total > size, Math.min(total, size)]);
		}
		attributes = { type: 'table', lazy_load: { pagination: { per_page: 30 } } };
		total = 40;
		const target = { ...item, args: { old: true } };
		const page = await load({ target, limit: 20, args: { state: 'open' } });
		assert.equal(page.pageSize, 30);
		assert.deepEqual(calls.splice(0), [21, 31].map(limit => ({ args: { state: 'open' }, chunk: { offset: 0, limit } })).concat('permissions'));
		const next = await load({ target, autoPage: false, limit: 5, offset: 5, search: '' });
		assert.equal(next.view.result.rows.length, 5);
		assert.deepEqual(calls, [{ args: {}, chunk: { offset: 5, limit: 6 } }, 'permissions']);
	});
});

async function nativeRows(perPage, count, run) {
	const item = { schema: 'crm', name: 'contacts' };
	const attributes = { type: 'table', ...(perPage && { lazy_load: { pagination: { per_page: perPage } } }) };
	const rows = Array.from({ length: count }, (_, id) => ({ mainId: id, values: [{ value: id }] }));
	const state = { reads: [], permissions: 0, denied: false, rows, field: 'title' };
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			state.permissions++;
			if (state.denied) return new Response('', { status: 403 });
			return Response.json({ access: { select: true }, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		if (url.endsWith('/run')) return Response.json({ result: true });
		if (url.endsWith('/transaction/')) return Response.json({ results: [{ type: 'update', id: 1 }] });
		const { chunk } = JSON.parse(options.body);
		state.reads.push(chunk);
		return Response.json({
			info: { columns: [{ name: state.field }], mainEntity: { entity: item } },
			result: { attributes, rows: rows.slice(chunk.offset, chunk.offset + chunk.limit) },
		});
	}, async () => {
		const db = await connect({ host: 'sample' });
		const load = (op, context = {}) => db.userView({
			item, session: 'one', language: 'en', ...context,
			operation: { type: 'load', scope: 0, offset: 0, limit: perPage || 50, pageMode: perPage ? 'pages' : 'infinite', args: {}, ...op },
		});
		const first = () => load({ autoPage: true, pageMode: 'auto', limit: 50 });
		try { await run({ db, load, first, state }); } finally { db.close(); }
	});
}

test('native window uses one read for adjacent pages, rechecks permissions and rotates its cursor', async () => {
	await nativeRows(10, 67, async ({ first, load, state }) => {
		let page = await first();
		assert.equal(typeof page.cursor, 'string');
		assert.deepEqual(state.reads, [{ offset: 0, limit: 51 }]);
		const initial = page.cursor;
		for (const offset of [10, 20, 10, 0, 10, 20, 30, 40]) {
			const cursor = page.cursor;
			page = await load({ cursor, offset });
			assert.notEqual(page.cursor, cursor);
			assert.deepEqual(page.view.result.rows.map(r => r.mainId), Array.from({ length: 10 }, (_, i) => offset + i));
		}
		assert.equal(state.reads.length, 1);
		assert.equal(state.permissions, 9);
		for (const offset of [50, 60, 50, 40]) {
			page = await load({ cursor: page.cursor, offset });
			assert.equal(page.view.result.rows[0].mainId, offset);
			assert.equal(page.more, offset < 60);
		}
		state.rows[10].mainId = 500;
		const replay = await load({ cursor: initial, offset: 10 });
		assert.equal(replay.view.result.rows[0].mainId, 500);
		state.rows[10].mainId = 501;
		assert.equal((await load({ offset: 10 })).view.result.rows[0].mainId, 501);
	});
	await nativeRows(30, 67, async ({ first, load }) => {
		let page = await first();
		for (const offset of [30, 60, 30, 0]) {
			page = await load({ cursor: page.cursor, offset });
			assert.deepEqual(page.view.result.rows.map(r => r.mainId), Array.from({ length: Math.min(30, 67 - offset) }, (_, i) => offset + i));
		}
	});
});

test('native window isolates query identity and cannot serve cached rows after a write or permission failure', async () => {
	await nativeRows(10, 40, async ({ db, first, load, state }) => {
		for (const [op, context] of [
			[{ args: { department: 3 } }], [{ scope: 1 }], [{ limit: 5 }], [{ search: 'notes' }],
			[{ pageMode: 'infinite' }], [{ target: { schema: 'crm', name: 'notes' } }],
			[{}, { session: 'two' }], [{}, { language: 'fr' }], [{}, { text: 'select 1' }],
		]) {
			const { cursor } = await first();
			assert.equal(typeof cursor, 'string');
			const n = state.reads.length;
			await load({ cursor, offset: 10, ...op }, context);
			assert.ok(state.reads.length > n);
		}
		for (const operation of [
			{ type: 'action', schema: 'crm', name: 'apply', args: {} },
			{ type: 'save', operations: [{ type: 'update', entity: { schema: 'crm', name: 'contacts' }, id: 1, fields: { title: 'New' } }] },
		]) {
			const { cursor } = await first();
			await db.userView({ operation });
			const n = state.reads.length;
			await load({ cursor, offset: 10 });
			assert.ok(state.reads.length > n);
		}
		const { cursor } = await first();
		state.denied = true;
		const denied = await load({ cursor, offset: 10 });
		assert.equal(denied.reload, true);
		assert.equal(denied.view, undefined);
		assert.equal(denied.cursor, undefined);
		state.denied = false;
		const n = state.reads.length;
		await load({ cursor, offset: 10 });
		assert.ok(state.reads.length > n);
	});
});

for (const [scope, size] of [[0, 50], [1, 20]]) {
	for (const limit of [size, 100]) {
		test(`native filter changes pages to infinite at scope ${scope} with a ${limit}-row request`, async () => {
			await nativeRows(null, size + 1, async ({ load, state }) => {
				const args = { q: 'open' };
				const first = await load({ scope, limit, args, pageMode: 'pages' });
				assert.equal(first.pageSize, size);
				assert.equal(first.more, true);
				assert.equal(first.cursor, undefined);
				assert.equal(typeof first.boundary, 'string');
				const next = await load({ scope, args, limit: size, pageMode: 'infinite', append: true, offset: size, boundary: first.boundary });
				assert.equal(next.append, true);
				assert.equal(next.more, false);
				assert.deepEqual([...first.view.result.rows, ...next.view.result.rows], state.rows);
			});
		});
	}
}

test('native window appends a verified overlap including legal duplicate rows and replaces a moved boundary', async () => {
	await nativeRows(null, 67, async ({ first, load, state }) => {
		state.rows[50] = structuredClone(state.rows[49]);
		const initial = await first();
		assert.equal(typeof initial.boundary, 'string');
		const tail = await load({ append: true, offset: 50, boundary: initial.boundary });
		assert.equal(tail.append, true);
		assert.equal(tail.offset, 50);
		assert.equal(tail.more, false);
		assert.deepEqual([...initial.view.result.rows, ...tail.view.result.rows], state.rows);
		assert.equal(state.reads.length, 2);
		assert.ok(state.reads[1].offset > 0 && state.reads[1].offset < 50);
		assert.equal(state.reads[1].offset + state.reads[1].limit, 101);

		const { boundary } = await first();
		state.rows[50].values[0].value = 'Changed beyond the last visible row';
		const replacement = await load({ append: true, offset: 50, boundary });
		assert.equal(replacement.append, false);
		assert.equal(replacement.offset, 0);
		assert.deepEqual(replacement.view.result.rows, state.rows);
		assert.deepEqual(state.reads.at(-1), { offset: 0, limit: 101 });

		const changed = await first();
		state.field = 'other';
		const invalid = await load({ append: true, offset: 50, boundary: changed.boundary });
		assert.equal(invalid.reload, true);
		assert.equal(invalid.view, undefined);
	});
});

test('native window continues beyond 5000 without repeatedly loading the prefix', async () => {
	await nativeRows(null, 5001, async ({ load, state }) => {
		let page = await load({ autoPage: true, pageMode: 'auto', limit: 500 });
		let count = page.view.result.rows.length;
		while (page.more && count <= 5000) {
			assert.equal(typeof page.boundary, 'string');
			page = await load({ append: true, limit: 500, offset: count, boundary: page.boundary });
			assert.equal(page.append, true);
			assert.equal(page.view.result.rows[0].mainId, count);
			count += page.view.result.rows.length;
		}
		assert.equal(count, 5001);
		assert.equal(state.reads.filter(c => c.offset === 0).length, 1);
	});
});

test('native continuation hides revoked data but leaves transient failures retryable and translations optional', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const secret = require('node:crypto').randomUUID();
	let denied = 'token';
	await fixture(async url => {
		if (url.endsWith('/token')) return denied === 'token' ? new Response(null, { status: 401 }) : Response.json({ access_token: secret });
		if (url.includes('/translations_by_language/')) return new Response(null, { status: 403 });
		if (denied) return new Response(null, { status: denied });
		const attributes = { title: { schema: 'crm', message: 'Title' }, lazy_load: { pagination: { per_page: 10 } } };
		return Response.json({ info: { columns: [] }, result: { attributes, rows: Array.from({ length: 11 }, (_, mainId) => ({ mainId })) } });
	}, async () => {
		const db = await connect({ host: 'sample', user: 'test', database: 'https://example.org/token' }, secret);
		const load = search => db.userView({ item, session: 'one', operation: { type: 'load', scope: 0, offset: 0, limit: 10, pageMode: 'pages', search } });
		for (const [status, search] of [['token', ''], [403, ''], [401, 'north']]) {
			denied = status;
			const result = await load(search);
			assert.equal(result.reload, true);
			assert.equal(result.view, undefined);
		}
		denied = 500;
		await assert.rejects(load('north'), /500/);
		denied = null;
		const ok = await load('');
		assert.equal(ok.view.result.attributes.title, 'Title');
		assert.equal(typeof ok.cursor, 'string');
		db.close();
	});
});

test('native continuation shares filtered pages only with the same search and a fresh cursor', async () => {
	await nativeRows(10, 67, async ({ load, state }) => {
		const first = await load({ search: 'north' });
		assert.equal(typeof first.cursor, 'string');
		const next = await load({ search: 'north', cursor: first.cursor, offset: 10 });
		assert.equal(next.view.result.rows[0].mainId, 10);
		assert.deepEqual(state.reads, [{ offset: 0, limit: 51, search: 'north' }]);
		await load({ search: 'south', cursor: next.cursor, offset: 20 });
		await load({ search: 'south', offset: 20 });
		assert.deepEqual(state.reads.map(c => c.search), ['north', 'south', 'south']);
	});
});

test('native continuation refuses to cross a reordered page edge in either direction', async () => {
	await nativeRows(10, 67, async ({ load, state }) => {
		for (const [from, offset] of [[40, 50], [50, 40]]) {
			const { cursor } = await load({ offset: from });
			[state.rows[49], state.rows[50]] = [state.rows[50], state.rows[49]];
			const result = await load({ cursor, offset });
			assert.equal(result.reload, true);
			assert.equal(result.view, undefined);
			assert.ok(result.error);
		}
	});
});

test('native continuation survives twelve sibling loads without sharing the parent boundary', async () => {
	await nativeRows(null, 67, async ({ first, load, state }) => {
		const initial = await first();
		const op = { append: true, offset: 50, boundary: initial.boundary };
		assert.equal((await load(op, { session: 'two' })).view, undefined);
		for (let scope = 1; scope <= 12; scope++) await load({ scope, limit: 20, autoPage: true, pageMode: 'auto' });
		const next = await load(op);
		assert.ok(next.view);
		assert.deepEqual(next.append ? [...initial.view.result.rows, ...next.view.result.rows] : next.view.result.rows, state.rows);
	});
});

test('native history uses a fresh prefix when a named view replaced the same placement', async () => {
	await nativeRows(null, 67, async ({ first, load, state }) => {
		const { boundary } = await first();
		const target = { schema: 'crm', name: 'other', args: {} };
		await load({ target, autoPage: true, pageMode: 'auto' });
		state.rows[0].values[0].value = 'Changed while away';
		state.reads.length = 0;
		const page = await load({ append: true, boundary, offset: 50 });
		assert.equal(page.append, false);
		assert.deepEqual(page.view.result.rows, state.rows);
		assert.deepEqual(state.reads, [{ offset: 0, limit: 101 }]);
	});
});

test('native continuation checks a new collision beyond the overlap without dropping a joined row', async () => {
	await nativeRows(null, 67, async ({ first, load, state }) => {
		const { boundary } = await first();
		[state.rows[41], state.rows[51]] = [state.rows[51], state.rows[41]];
		const result = await load({ append: true, offset: 50, boundary });
		assert.equal(result.append, false);
		assert.deepEqual(result.view.result.rows, state.rows);
	});
});

test('native continuation refreshes a complete prefix with one new read and keeps the original increment', async () => {
	await nativeRows(null, 102, async ({ first, load, state }) => {
		const { boundary } = await first();
		await load({ append: true, boundary, offset: 50 });
		state.rows[0].values[0].value = 'Changed';
		const fresh = await load({ prefix: 100 });
		assert.equal(state.reads.length, 3);
		assert.deepEqual(state.reads[2], { offset: 0, limit: 101 });
		assert.equal(fresh.pageSize, 50);
		assert.deepEqual(fresh.view.result.rows, state.rows.slice(0, 100));
		const last = await load({ append: true, boundary: fresh.boundary, offset: 100 });
		assert.deepEqual(last.view.result.rows, state.rows.slice(100));
	});
});

test('native edge verifies the lookahead before it becomes the first row of the next append', async () => {
	await nativeRows(null, 120, async ({ first, load, state }) => {
		const { boundary } = await first();
		[state.rows[41], state.rows[100]] = [state.rows[100], state.rows[41]];
		const next = await load({ append: true, offset: 50, boundary });
		assert.equal(next.append, false);
		const last = await load({ append: true, offset: 100, boundary: next.boundary });
		assert.deepEqual([...next.view.result.rows, ...last.view.result.rows], state.rows);
	});
});

test('native edge verifies filtered infinite pages in root and nested tables without an append boundary', async () => {
	await nativeRows(null, 120, async ({ load, state }) => {
		for (const [scope, limit] of [[0, 50], [1, 20]]) {
			const op = { scope, limit, search: 'north' };
			const first = await load(op);
			assert.equal(typeof first.cursor, 'string');
			assert.equal(first.boundary, undefined);
			const next = await load({ ...op, offset: limit, cursor: first.cursor });
			assert.equal(next.view.result.rows[0].mainId, limit);
			assert.equal(next.boundary, undefined);
			assert.deepEqual(state.reads.at(-1), { offset: 0, limit: limit * 2 + 1, search: 'north' });
			[state.rows[limit - 1], state.rows[limit]] = [state.rows[limit], state.rows[limit - 1]];
			const back = await load({ ...op, cursor: next.cursor });
			assert.equal(back.reload, true);
			assert.equal(back.view, undefined);
		}
	});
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
		parents: [{ schema: 'crm', name: 'contacts' }],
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

test('native UserString translations are scoped to UI metadata, including nested views and creation forms', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const label = { schema: 'crm', message: 'Contact' };
	const args = { title: label };
	const link = { ref: item, args, default_values: { caption: label } };
	const permission = { access: { select: true }, isFrozen: false, isAbstract: false, columnFields: { title: { caption: label } } };
	const info = { mainEntity: { entity: item }, columns: [{ name: 'title', cellAttributeTypes: {
		text: { mapping: { entries: [{ when: label, value: label }] } }
	} }] };
	const attributes = {
		title: label, sub_block_titles: { 0: { 1: label } }, board_columns: [{ id: 'title', name: label }],
		buttons: [{ name: label, buttons: [{ caption: label, action: item, args }] }], row_link: link,
		form_mode_overrides: { compact: { title: label } },
	};
	const columnAttributes = [{ caption: label, filter: args, select_view: link }];
	const argumentAttributes = { title: { caption: label, default_value: label } };
	const row = { attributes: { title: label }, values: [{ value: label, pun: label, attributes: { buttons: [{ name: label, ...link }] } }] };
	const dictionaries = [];
	const requests = [];
	await fixture(async (url, options) => {
		const path = new URL(url).pathname;
		if (path === '/views/by_name/funapp/translations_by_language/entries') {
			dictionaries.push(JSON.parse(options.body));
			return entries(['translation', 'schema_name', 'message'], [
				['Pessoa', 'crm', 'Contact'], ['Wrong schema', 'other', 'Contact'], ['Unused translation', 'crm', 'Other'],
			]);
		}
		if (path.startsWith('/entities/')) return Response.json(permission);
		if (path.endsWith('/info')) return Response.json({ info, constAttributes: attributes, constColumnAttributes: columnAttributes, constArgumentAttributes: argumentAttributes });
		requests.push(JSON.parse(options.body).args);
		return Response.json({ info, result: { attributes, columnAttributes, argumentAttributes, rows: [row] } });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const load = target => db.userView({ item, args, language: 'pt-BR', operation: { type: 'load', target, offset: 0, limit: 10 } });
		const [page, child] = await Promise.all([load(), load({ ...item, args })]);
		const created = await load({ ...item, new: true });
		assert.equal(dictionaries.length, 1);
		assert.deepEqual(dictionaries[0].args, { language: 'pt' });
		assert.ok(dictionaries[0].chunk.limit > 0 && dictionaries[0].chunk.limit <= 5000);
		assert.deepEqual(requests, [args, args]);
		for (const { view } of [page, child, created]) {
			const result = view.result;
			assert.equal(result.attributes.title, 'Pessoa');
			assert.equal(result.attributes.sub_block_titles[0][1], 'Pessoa');
			assert.deepEqual(result.attributes.board_columns[0], { id: 'title', name: 'Pessoa' });
			assert.equal(result.attributes.buttons[0].name, 'Pessoa');
			assert.deepEqual(result.attributes.buttons[0].buttons[0], { caption: 'Pessoa', action: item, args });
			assert.equal(result.attributes.form_mode_overrides.compact.title, 'Pessoa');
			assert.deepEqual(result.attributes.row_link, link);
			assert.deepEqual(result.columnAttributes[0], { caption: 'Pessoa', filter: args, select_view: link });
			assert.deepEqual(result.argumentAttributes.title, { caption: 'Pessoa', default_value: label });
			assert.equal(view.info.columns[0].name, 'title');
			assert.deepEqual(view.info.columns[0].cellAttributeTypes.text.mapping.entries[0], { when: label, value: 'Pessoa' });
			assert.deepEqual(view.permissions['crm.contacts'], permission);
			assert.ok(!JSON.stringify(view).includes('Unused translation'));
		}
		assert.deepEqual(page.view.result.rows[0], {
			attributes: { title: 'Pessoa' }, values: [{ value: label, pun: label, attributes: { buttons: [{ name: 'Pessoa', ...link }] } }],
		});
		assert.deepEqual(created.view.result.rows, []);
	});
});

test('native UserString variants prefer the region, then language and default, without a dictionary request', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const message = { schema: 'crm', message: 'Contact' };
	const calls = [];
	await fixture(async url => {
		calls.push(new URL(url).pathname);
		return Response.json({ info: {}, result: {
			attributes: { title: { strings: { 'pt-BR': 'Regional', pt: 'Base' }, default: 'Fallback' }, filter: { caption: message } },
			columnAttributes: [
				{ caption: { strings: { pt: 'Base' }, default: 'Fallback' } },
				{ caption: { strings: { en: 'English' }, default: 'Fallback' } },
				{ caption: { en: 'English', pt: 'Legacy' } }, { caption: false },
			],
			rows: [{ values: [{ value: message }] }, { attributes: { title: message } }],
		} });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item, language: 'pt-br', operation: { type: 'load', offset: 0, limit: 1 } });
		assert.deepEqual(calls, ['/views/by_name/crm/contacts/entries']);
		assert.equal(view.result.attributes.title, 'Regional');
		assert.deepEqual(view.result.columnAttributes.map(a => a.caption), ['Base', 'Fallback', 'Legacy', false]);
	});
});

test('native UserString fallback never borrows another connection or language and tolerates denied translations', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const languages = [];
	await fixture(async (url, options) => {
		if (url.endsWith('/translations_by_language/entries')) {
			languages.push(JSON.parse(options.body).args.language);
			if (languages.length === 3) return new Response(null, { status: 403 });
			return entries(['schema_name', 'message', 'translation'], [['crm', 'Contact', languages.length === 1 ? 'Pessoa' : 'Persona']]);
		}
		return Response.json({ info: {}, result: { attributes: { title: { schema: 'crm', message: 'Contact' } }, rows: [] } });
	}, async () => {
		const first = await connect({ host: 'sample' });
		const second = await connect({ host: 'sample' });
		const load = (db, language) => db.userView({ item, language, operation: { type: 'load', offset: 0, limit: 1 } });
		assert.equal((await load(first, 'pt')).view.result.attributes.title, 'Pessoa');
		assert.equal((await load(first, 'es')).view.result.attributes.title, 'Persona');
		const denied = await load(second, 'es');
		assert.deepEqual(languages, ['pt', 'es', 'es']);
		assert.equal(denied.view.result.attributes.title, 'Contact');
		assert.equal(denied.restricted, false);
	});
});

test('native UserString bridge never converts a label into a navigation target', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const label = { schema: 'crm', message: 'Open' };
	const args = { name: label };
	const attributes = {
		buttons: [{ name: label }, { schema: 'crm', name: label }, { name: label, caption: 'Existing' }, item],
		extra_actions: [{ name: label, actions: [{ action: item, args, name: label, confirm: { message: label } }] }],
		create_buttons: [{ ref: item, name: label }], actions: [{ caption: label, action: item }],
	};
	await fixture(async url => url.endsWith('/translations_by_language/entries')
		? entries(['schema_name', 'message', 'translation'], [['crm', 'Open', 'Abrir']])
		: Response.json({ info: {}, result: { attributes, rows: [] } }), async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item, language: 'pt', operation: { type: 'load', offset: 0, limit: 1 } });
		assert.deepEqual(view.result.attributes, {
			buttons: [{ name: label, caption: 'Abrir' }, { schema: 'crm', name: label, caption: 'Abrir' }, { name: label, caption: 'Existing' }, item],
			extra_actions: [{ name: 'Abrir', actions: [{ action: item, args, name: 'Abrir', confirm: { message: 'Abrir' } }] }],
			create_buttons: [{ ref: item, name: 'Abrir' }], actions: [{ caption: 'Abrir', action: item }],
		});
		assert.equal(view.userStrings, undefined);
	});
});

test('native UserString bridge retries transient failures, reads later pages and stops on a repeated page', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const columns = ['schema_name', 'message', 'translation'];
	const offsets = [];
	await fixture(async (url, options) => {
		if (!url.endsWith('/translations_by_language/entries')) {
			return Response.json({ info: {}, result: { attributes: { title: { schema: 'crm', message: 'Contact' } }, rows: [] } });
		}
		const { chunk, args } = JSON.parse(options.body);
		offsets.push(chunk.offset ?? 0);
		if (offsets.length === 1) return new Response(null, { status: 503 });
		if (offsets.length > 5) return new Response(null, { status: 500 });
		if (args.language === 'pt' && chunk.offset === 5000) return entries(columns, [['crm', 'Contact', 'Pessoa']]);
		const rows = Array.from({ length: 5000 }, (_, i) => ['crm', String(i), String(i)]);
		if (args.language === 'es') rows[0] = ['crm', 'Contact', 'Persona'];
		return entries(columns, rows);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const title = async language => (await db.userView({ item, language, operation: { type: 'load', offset: 0, limit: 1 } })).view.result.attributes.title;
		assert.equal(await title('pt'), 'Contact');
		assert.equal(await title('pt'), 'Pessoa');
		assert.equal(await title('es'), 'Persona');
		assert.deepEqual(offsets, [0, 0, 5000, 0, 5000]);
	});
});

test('native UserString bridge projects only displayed cell labels and leaves button and nested view values intact', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const label = message => ({ schema: 'crm', message });
	const unused = label('Unused');
	const link = { ref: item, args: { caption: unused }, default_values: { name: unused } };
	const rows = [{ attributes: { column_type: 'buttons' }, values: [
		{ value: [{ name: label('Group'), tooltip: label('Options'), buttons: [
			{ ...link, name: unused, caption: label('Open'), confirm: { message: label('Ready'), oktitle: label('Go') } },
			{ ...link, name: unused, visible: false, tooltip: unused, confirm: { message: unused } },
		] }] },
		{ value: { ...link, caption: label('Child') } },
		{ value: [{ ...link, name: unused }], attributes: { control: 'json' } },
		{ value: [{ ...link, name: unused }], attributes: { visible: false } },
		{ value: [{ ...link, name: label('Same') }, { ...link, name: label('Missing') }] },
	] }, { values: [
		{ value: { ...link, caption: label('Cell') }, attributes: { control: 'user_view' } },
		{ value: null }, { value: [{ ...link, caption: label('Inherited') }] },
	] }];
	const info = { columns: ['a', 'b', 'c', 'd', 'e'].map(name => ({ name })) };
	const result = { attributes: { column_type: 'buttons' }, columnAttributes: [{}, { control: 'user_view' }], rows };
	await fixture(async url => url.endsWith('/translations_by_language/entries')
		? entries(['schema_name', 'message', 'translation'], [
			['crm', 'Group', 'Grupo'], ['crm', 'Open', 'Abrir'], ['crm', 'Child', 'Filho'], ['crm', 'Cell', 'Celula'],
			['crm', 'Inherited', 'Herdado'], ['crm', 'Same', 'Same'], ['crm', 'Unused', 'Otro'],
			['crm', 'Options', 'Opções'], ['crm', 'Ready', 'Pronto'], ['crm', 'Go', 'Ir'],
		])
		: Response.json({ info, result }), async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item, language: 'pt', operation: { type: 'load', offset: 0, limit: 2 } });
		assert.deepEqual(view.result, result);
		assert.deepEqual(structuredClone(view.userStrings), { crm: {
			Group: 'Grupo', Open: 'Abrir', Child: 'Filho', Cell: 'Celula', Inherited: 'Herdado', Options: 'Opções', Ready: 'Pronto', Go: 'Ir',
		} });
	});
});

test('UserString projections for returned links and post-create prompts preserve raw action data', async () => {
	const ref = message => ({ schema: 'crm', message });
	const command = { action: { schema: 'crm', name: 'review' }, args: { caption: ref('Hidden') },
		caption: ref('Review'), confirm: { message: ref('Ready'), oktitle: ref('Proceed') } };
	const action = {
		finishInfo: { status: 'warning', message: ref('Pending') },
		result: { toast: ref('Saved'), title: ref('Tasks'), next: {
			question: { title: ref('Continue') }, yes: command, no: { ref: { name: 'more' }, args: { title: ref('Hidden') } },
		} },
	};
	let reads = 0;
	const result = { attributes: { post_create_link: command }, rows: [] };
	await fixture(async (url, options) => {
		if (url.endsWith('/translations_by_language/entries')) {
			reads++;
			assert.equal(JSON.parse(options.body).args.language, 'pt');
			return entries(['schema_name', 'message', 'translation'], [
				['crm', 'Proceed', 'Avançar'], ['crm', 'Review', 'Rever'], ['crm', 'Ready', 'Pronto?'],
				['crm', 'Pending', 'Pendente'], ['crm', 'Continue', 'Continuar?'],
				['crm', 'Saved', 'Salvo'], ['crm', 'Tasks', 'Tarefas'], ['crm', 'Hidden', 'Privado'],
			]);
		}
		if (url.endsWith('/run')) return Response.json(action);
		return Response.json({ info: { columns: [] }, result });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const item = { schema: 'crm', name: 'tasks' };
		const run = operation => db.userView({ item, language: 'pt-BR', operation });
		const reply = await run({ type: 'action', schema: 'crm', name: 'apply', args: {} });
		assert.deepEqual(reply.action, action);
		const labels = { Proceed: 'Avançar', Review: 'Rever', Ready: 'Pronto?' };
		assert.deepEqual(structuredClone(reply.userStrings), {
			crm: { ...labels, Pending: 'Pendente', Continue: 'Continuar?', Saved: 'Salvo', Tasks: 'Tarefas' },
		});
		const page = await run({ type: 'load', offset: 0, limit: 20 });
		assert.deepEqual(page.view.result.attributes.post_create_link, command);
		assert.deepEqual(structuredClone(page.view.userStrings), { crm: labels });
		assert.equal(reads, 1);
	});
});

test('native UserString projection uses the form mode default for omitted and null arguments', async () => {
	const item = { schema: 'crm', name: 'contacts' };
	const value = { ref: item, caption: { schema: 'crm', message: 'Tasks' } };
	const mode = { name: 'mode', argType: { type: 'enum', values: ['review', 'edit'] }, defaultValue: 'review' };
	const info = { arguments: [mode], columns: [{ name: 'tasks' }] };
	const result = {
		attributes: { type: 'form', form_mode_argument: 'mode', visible: false, form_mode_overrides: { review: { visible: true } } },
		columnAttributes: [{ form_mode_overrides: { review: { control: 'user_view' } } }],
		rows: [{ values: [{ value }] }],
	};
	await fixture(async url => url.endsWith('/translations_by_language/entries')
		? entries(['schema_name', 'message', 'translation'], [['crm', 'Tasks', 'Tarefas']])
		: Response.json({ info, result }), async () => {
		const db = await connect({ host: 'sample' });
		const load = args => db.userView({ item, args, language: 'pt', operation: { type: 'load', offset: 0, limit: 1 } });
		const initial = await load({});
		assert.deepEqual(structuredClone(initial.view.userStrings), { crm: { Tasks: 'Tarefas' } });
		assert.deepEqual(initial.view.result.rows[0].values[0].value, value);
		mode.argType = { type: 'string' };
		assert.deepEqual(structuredClone((await load({ mode: null })).view.userStrings), { crm: { Tasks: 'Tarefas' } });
		assert.equal((await load({ mode: 'edit' })).view.userStrings, undefined);
		const reset = await db.userView({ item, args: { mode: 'edit' }, language: 'pt', operation: { type: 'load', offset: 0, limit: 1, args: {} } });
		assert.deepEqual(structuredClone(reset.view.userStrings), { crm: { Tasks: 'Tarefas' } });
		result.attributes.type = 'table';
		assert.equal((await load({})).view.userStrings, undefined);
		result.attributes.type = 'form';
		mode.argType = { type: 'int' };
		assert.equal((await load({ mode: 'review' })).view.userStrings, undefined);
	});
});

test('native UserString bridge follows only content in one-column menus, including prototype-like labels', async () => {
	const item = { schema: 'crm', name: 'menu' };
	const label = message => ({ schema: '__proto__', message });
	const value = [{ name: label('Group'), content: [{ name: 'Next', content: [
		{ name: label('constructor'), ref: item, args: { name: label('Unused') } },
	] }] }];
	const column = { name: 'menu', valueType: { type: 'json' } };
	let calls = 0;
	await fixture(async url => {
		if (url.endsWith('/translations_by_language/entries')) {
			calls++;
			return entries(['schema_name', 'message', 'translation'], [
				['__proto__', 'Group', 'Grupo'], ['__proto__', 'constructor', 'Abrir'], ['__proto__', 'Unused', 'Otro'],
			]);
		}
		const columns = url.endsWith('/menu/entries') ? [column] : [column, column];
		return Response.json({ info: { columns }, result: { attributes: { type: 'menu' }, rows: [{ values: columns.map(() => ({ value })) }] } });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const load = name => db.userView({ item: { ...item, name }, language: 'pt', operation: { type: 'load', offset: 0, limit: 1 } });
		assert.equal((await load('legacy')).view.userStrings, undefined);
		assert.equal(calls, 0);
		const { view } = await load('menu');
		assert.deepEqual(view.result.rows[0].values[0].value, value);
		assert.deepEqual(structuredClone(view.userStrings), { ['__proto__']: { Group: 'Grupo', constructor: 'Abrir' } });
	});
});

test('each write carries the permissions in effect when its request is sent', async () => {
	const host = 'http://127.0.0.1:5099';
	const events = [];
	const item = { schema: 'crm', name: 'tasks' };
	await fixture(async url => {
		if (url === host + '/token') return Response.json({ access_token: require('node:crypto').randomUUID(), expires_in: 1 });
		if (url.endsWith('/transaction/')) {
			events.push('save');
			return Response.json({ results: [{ type: 'insert', id: 2 }] });
		}
		if (url.endsWith('/run')) {
			events.push('action');
			return Response.json({ result: 'done' });
		}
		return entries([], []);
	}, async () => {
		const db = await connect({ host, user: 'test', database: host + '/token' }, require('node:crypto').randomUUID());
		await db.query('select 1', item, 1, 'funql');
		db.onInvalidate(event => events.push(event.reason));
		const run = operation => db.userView({ item, started: () => events.push('started'), operation });
		await run({ type: 'save', operations: [{ type: 'insert', entity: item, fields: { title: 'Draft' } }] });
		await run({ type: 'action', schema: 'crm', name: 'send', args: {} });
		assert.deepEqual(events, ['auth', 'started', 'save', 'write', 'auth', 'started', 'action', 'write']);
		db.close();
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

test('native creation reads constant view metadata without requiring an existing record id', async () => {
	const mainEntity = { entity: { schema: 'crm', name: 'accounts' }, forInsert: true };
	const info = { mainEntity, columns: [{ name: 'title' }] };
	const permission = { access: { insert: true }, isFrozen: false, isAbstract: false,
		columnFields: { title: { access: { insert: true } } } };
	const calls = [];
	await fixture(async (url, options) => {
		const path = new URL(url).pathname;
		calls.push([path, options.method, options.body]);
		return Response.json(path.startsWith('/entities/') ? permission : {
			info, constAttributes: { type: 'form' }, constColumnAttributes: [{ caption: 'Title' }]
		});
	}, async () => {
		const db = await connect({ host: 'sample' });
		const target = { schema: 'crm', name: 'account_form', new: true };
		const result = await db.userView({ text: 'select 1', args: { id: 4 }, operation: { type: 'load', target, offset: 0, limit: 20 } });
		assert.deepEqual(calls, [
			['/views/by_name/crm/account_form/info', 'GET', undefined],
			['/entities/crm/accounts/info', 'GET', undefined],
		]);
		assert.deepEqual(result.view.result, { attributes: { type: 'form' }, columnAttributes: [{ caption: 'Title' }], rows: [] });
		assert.deepEqual(result.view.permissions['crm.accounts'], permission);
		assert.equal(result.more, false);
	});
});

test('native reference labels use typed IDs in the original options scope', async () => {
	const entity = { schema: 'crm', name: 'people' };
	const calls = [];
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			assert.equal(new URL(url).pathname, '/views/by_name/crm/contacts/info');
			return Response.json({ info: { columns: [{ name: 'value' }, { name: 'pun' }] } });
		}
		calls.push([new URL(url).pathname, JSON.parse(options.body)]);
		if (url.includes('/by_name/')) return entries(['value', 'pun'], [[22, 'Buyer']]);
		return entries(['id', 'main'], [[22, 'Buyer']]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const options = (source, ids) => db.userView({ operation: { type: 'options', source, ids, offset: 0, limit: 2 } });
		const ids = [22, 42];
		const view = { schema: 'crm', name: 'contacts', args: { active: true } };
		const expected = { options: [{ id: 22, label: 'Buyer' }], more: false };
		assert.deepEqual(await options({ entity, view }, ids), expected);
		assert.deepEqual(calls[0], ['/views/by_name/crm/contacts/entries', {
			args: view.args, chunk: { offset: 0, limit: 3, where: { expression: 'value = any ($ids)', arguments: { ids: { type: 'array(int)', value: ids } } } },
		}]);
		assert.deepEqual(await options({ entity }, ids), expected);
		assert.deepEqual(calls[1], ['/views/anonymous/entries', {
			query: '{ $ids array(int) }: select id, __main :: string as main from "crm"."people" where id = any ($ids)',
			args: { ids }, chunk: { offset: 0, limit: 3 },
		}]);
		for (const bad of [[], [false], [1, 2, 3], ['22']]) await assert.rejects(options({ entity }, bad), /Invalid/);
		assert.equal(calls.length, 2);
	});
});

test('native timeline resolves the effective Ozma user through the active connection', async () => {
	await fixture(async (url, options) => {
		assert.equal(new URL(url).pathname, '/views/anonymous/entries');
		assert.deepEqual(JSON.parse(options.body), { args: {}, query: 'select $$user as username', chunk: { limit: 1 } });
		return entries(['username'], [['Operator']]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const result = await db.userView({ operation: { type: 'author' } });
		assert.deepEqual(result, { username: 'Operator' });
	});
});

test('legacy options views filter and check IDs with their actual column names', async () => {
	const filters = [];
	await fixture(async (url, options) => {
		assert.equal(new URL(url).pathname, '/views/by_name/crm/staff/entries');
		filters.push(JSON.parse(options.body).chunk.where?.expression);
		return entries(['name', 'id'], [['Buyer', 4]]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		const source = { entity: { schema: 'crm', name: 'people' }, view: { schema: 'crm', name: 'staff' } };
		for (const params of [{}, { search: 'Buy' }, { ids: [4] }]) {
			const result = await db.userView({ operation: { type: 'options', source, offset: 0, limit: 4, ...params } });
			assert.deepEqual(result.options, [{ id: 4, label: 'Buyer' }]);
		}
		assert.deepEqual(filters, [undefined, '(name :: string) ilike $search', 'id = any ($ids)']);
	});
});

test('native selectable joined ids resolve ancestors without a field binding', async () => {
	const entity = { schema: 'crm', name: 'person' };
	const employee = { schema: 'crm', name: 'employee' };
	const reads = [];
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			reads.push(new URL(url).pathname);
			return Response.json({ access: { select: true }, columnFields: {}, isFrozen: false, isAbstract: false, parents: [entity] });
		}
		const id = { ref: { entity, name: 'id' }, idColumn: 2 };
		const row = { domainId: 0, entityIds: { 2: { id: 9, subEntity: employee }, 3: { id: 5 } }, values: [{ value: 9 }, { value: 5 }] };
		return Response.json({
			info: { columns: [{ name: 'owner' }, { name: 'other' }], domains: { 0: { owner: id, other: { ...id, idColumn: 3 } } } },
			result: { columnAttributes: [{ selectable: true }, {}], rows: [row, row] },
		});
	}, async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item: { schema: 'crm', name: 'orders' }, operation: { type: 'load', offset: 0, limit: 10 } });
		assert.deepEqual(reads, ['/entities/crm/employee/info']);
		assert.deepEqual(view.permissions['crm.employee'].parents, [entity]);
	});
});

test('native entity permissions keep dotted schema and entity names distinct', async () => {
	const main = { schema: 'crm', name: 'sales.leads' };
	const joined = { schema: 'crm.sales', name: 'leads' };
	await fixture(async (url, options) => {
		if (options.method === 'GET') {
			const allowed = new URL(url).pathname === '/entities/crm.sales/leads/info';
			return Response.json({ access: { delete: allowed }, columnFields: {}, isAbstract: false, isFrozen: false });
		}
		return Response.json({
			info: { mainEntity: { entity: main }, domains: { 0: { other: { field: {}, idColumn: 2, ref: { entity: joined } } } } },
			result: { rows: [{ domainId: 0, entityIds: { 2: { id: 9 } } }] },
		});
	}, async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item: main, operation: { type: 'load', offset: 0, limit: 10 } });
		assert.equal(view.permissions['crm.sales%2Eleads'].access.delete, false);
		assert.equal(view.permissions['crm%2Esales.leads'].access.delete, true);
	});
});

test('public reads revoke all cached pages on access denial while optional metadata stays optional', async () => {
	let status = 403, initial = true;
	await fixture(async (_, options) => {
		if (initial && JSON.parse(options.body).query.includes('public.entities')) return entries(['schema_name', 'name', 'id'], []);
		return new Response(null, { status });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const item = { kind: 'View', schema: 'crm', name: 'orders', id: 7 };
		const events = [];
		db.onInvalidate(event => events.push(event));
		try {
			assert.deepEqual(await db.catalog(), []);
			assert.deepEqual(events, []);
			initial = false;
			await assert.rejects(db.query(db.preview(item), item, 10), /403/);
			await assert.rejects(db.source(item), /403/);
			status = 401;
			await assert.rejects(db.catalog(), /401/);
			assert.deepEqual(events.map(e => e.reason), ['access', 'access', 'access']);
			assert.ok(events[0].generation < events[1].generation && events[1].generation < events[2].generation);
		} finally { db.close(); }
	});
});

test('native UserString argument controls translate modes and choices without rewriting values', async () => {
	const item = { schema: 'crm', name: 'cards' };
	const label = { schema: 'crm', message: 'Open' };
	const info = { columns: [], arguments: [{
		name: 'state', argType: { type: 'enum', values: ['open'] }, defaultValue: 'open',
		attributeTypes: { text: { mapping: { entries: [{ when: 'open', value: label }], default: label } } },
	}] };
	const result = {
		attributes: { type: 'form', form_modes: [{ value: 'open', caption: label }] },
		argumentAttributes: { state: { caption: label, options_view: { ref: item, args: { title: label } } } },
		rows: [],
	};
	await fixture(async url => url.endsWith('/translations_by_language/entries')
		? entries(['schema_name', 'message', 'translation'], [['crm', 'Open', 'Abrir']])
		: Response.json({ info, result }), async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item, args: {}, language: 'pt', operation: { type: 'load', offset: 0, limit: 1 } });
		assert.deepEqual(view.result.attributes.form_modes, [{ value: 'open', caption: 'Abrir' }]);
		assert.equal(view.result.argumentAttributes.state.caption, 'Abrir');
		assert.deepEqual(view.result.argumentAttributes.state.options_view.args.title, label);
		assert.equal(view.info.arguments[0].defaultValue, 'open');
		assert.deepEqual(view.info.arguments[0].attributeTypes.text.mapping, { entries: [{ when: 'open', value: 'Abrir' }], default: 'Abrir' });
	});
});

const tokenUrl = 'https://example.test/token';
const login = { host: 'https://example.test/api', user: 'client', database: tokenUrl, username: 'ann' };

test('a user name signs in with the password grant, with a client secret only when there is one', async () => {
	for (const secret of [undefined, 'shared secret']) {
		let sent;
		await fixture(async (url, options) => {
			if (url !== tokenUrl) return entries(['one'], [[1]]);
			sent = Object.fromEntries(options.body);
			return Response.json({ access_token: 'token', expires_in: 60 });
		}, async () => {
			const db = await connect(login, JSON.stringify({ password: 'p"w', ...secret && { secret } }));
			await db.query('select 1');
			db.close();
		});
		assert.deepEqual(sent, { client_id: 'client', ...secret && { client_secret: secret }, grant_type: 'password', username: 'ann', password: 'p"w' });
	}
});

test('a refused token names the OAuth code', async () => {
	await fixture(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }), async () => {
		const db = await connect(login, JSON.stringify({ password: 'wrong' }));
		await assert.rejects(db.query('select 1'), { message: 'OAuth invalid_grant HTTP 400.' });
		db.close();
	});
});

const refused = (status, body) => Response.json(body, { status });
const load = operation => ({ item: { kind: 'View', schema: 'crm', name: 'by_name', id: 4 }, args: {}, language: 'en',
	operation: { type: 'load', scope: 0, offset: 0, limit: 50, autoPage: true, pageMode: 'auto', args: {}, ...operation } });

test('a view without its required arguments answers with the server message and the arguments it declares', async () => {
	const calls = [];
	await fixture(async (url, options) => {
		calls.push([options.method, url, options.body && JSON.parse(options.body)]);
		if (url.endsWith('/info')) return Response.json({
			info: { columns: [], arguments: [{ name: 'name', argType: { type: 'string' }, optional: false }, { name: 'limit', argType: { type: 'int' }, optional: false, defaultValue: 5 }] },
			constAttributes: { type: 'form' }, constColumnAttributes: [], constArgumentAttributes: { name: { caption: { en: 'Name' } } },
		});
		return refused(422, { error: 'argument', argument: 'name', inner: { error: 'required', message: 'Required argument not found' },
			message: 'User view execution failed: Error in argument $name: Required argument not found' });
	}, async () => {
		const db = await connect({ host: 'sample' });
		const error = await db.userView(load()).then(assert.fail, error => error);
		assert.equal(error.message, 'User view execution failed: Error in argument $name: Required argument not found. Ozma HTTP 422.');
		assert.equal(error.safe, false, 'an agent gets no server text');
		assert.deepEqual([error.parameters.argument, error.parameters.reason], ['name', 'required']);
		assert.deepEqual(error.parameters.info.arguments.map(a => a.name), ['name', 'limit']);
		assert.equal(error.parameters.result.argumentAttributes.name.caption, 'Name');
		assert.deepEqual(calls.map(([method, url]) => [method, new URL(url).pathname]), [['POST', '/views/by_name/crm/by_name/entries'], ['GET', '/views/by_name/crm/by_name/info']]);
		// The draft of a view is described by its text.
		calls.length = 0;
		const draft = await db.userView({ ...load(), text: '{ $name string }: select $name' }).then(assert.fail, error => error);
		assert.equal(draft.parameters.argument, 'name');
		assert.deepEqual(calls[1], ['POST', 'https://sample.api.ozma.org/views/anonymous/info', { query: '{ $name string }: select $name' }]);
		// An open page keeps its own arguments.
		calls.length = 0;
		await assert.rejects(db.userView(load({ autoPage: false, pageMode: 'infinite' })), /Required argument/);
		assert.equal(calls.length, 1);
		db.close();
	});
});

test('a refused view keeps the server text apart from the message that agents read', async () => {
	let reply;
	await fixture(async () => reply(), async () => {
		const db = await connect({ host: 'sample' });
		reply = () => refused(404, { error: 'notFound', message: 'User view not found' });
		await assert.rejects(db.userView(load()), { message: 'User view not found. Ozma HTTP 404. Check server support for this API.' });
		reply = () => refused(403, { error: 'accessDenied', message: 'User view access denied' });
		assert.equal((await db.userView({ ...load(), session: 'tab' })).error, 'User view access denied. Ozma HTTP 403. Check permissions.');
		reply = () => new Response('<html>', { status: 422, headers: { 'content-type': 'text/html' } });
		await assert.rejects(db.userView(load()), { message: 'Ozma HTTP 422.' });
		reply = () => refused(422, { error: 'request', message: 'Private value' });
		await assert.rejects(db.select('select 1'), { message: 'Ozma HTTP 422.', safe: true });
		db.close();
	});
});

test('column filters reach the server as quoted names and typed arguments, and never as text', async () => {
	const bodies = [];
	await fixture(async (url, options) => {
		if (url.endsWith('/entries')) bodies.push(JSON.parse(options.body).chunk);
		return entries(['title'], [['A']]);
	}, async () => {
		const db = await connect({ host: 'sample' });
		await db.userView(load({ search: 'x', filters: [
			{ column: 'title', op: 'contains', type: 'string', value: '50%_"$$user' },
			{ column: 'a"b', op: 'notEqual', type: 'int', value: 7 },
			{ column: 'owner', pun: true, op: 'startsWith', type: 'string', value: 'An' },
			{ column: 'note', op: 'empty', type: 'string' },
			{ column: 'day', op: 'notEmpty', type: 'date' },
			{ column: 'day', op: 'atMost', type: 'date', value: '2026-06-19' },
		] }));
		assert.equal(bodies[0].search, 'x');
		assert.deepEqual(bodies[0].where, {
			expression: '("title" ilike $filter_0) and (("a""b" is null or "a""b" <> $filter_1)) and ("__pun__owner" ilike $filter_2) and (("note" is null or "note" = \'\')) and ("day" is not null) and ("day" <= $filter_5)',
			arguments: { filter_0: { type: 'string', value: '%50\\%\\_"$$user%' }, filter_1: { type: 'int', value: 7 },
				filter_2: { type: 'string', value: 'An%' }, filter_5: { type: 'date', value: '2026-06-19' } },
		});
		await db.userView(load({ filters: [] }));
		assert.equal(bodies.at(-1).where, undefined);
		const count = bodies.length;
		for (const filter of [{ column: '', op: 'equal' }, { column: 'a', op: 'constructor' }, { column: 'a', op: 'equal', type: 'int) or (1', value: 1 },
			{ column: 'a', op: 'equal', type: 'int', value: {} }, { column: 'a', op: 'contains', type: 'int', value: 5 }]) {
			await assert.rejects(db.userView(load({ filters: [filter] })), /Invalid column filters/);
		}
		assert.equal(bodies.length, count);
		db.close();
	});
});

test('the themes load once per connection, choose the header of current_theme() and tolerate a server without them', async () => {
	const seen = [], reads = [];
	let missing = false;
	await fixture(async (url, options) => {
		const body = options.body && JSON.parse(options.body);
		const path = new URL(url).pathname;
		if (path.includes('color_themes')) {
			reads.push('themes');
			if (missing) return new Response(null, { status: 404 });
			return entries(['id', 'schema_name', 'name'], [[1, 'design', 'dark-glass'], [2, 'design', 'light'], [3, 'design', 'dark'], [4, 'user', 'light'], [5, 'design', 'other']]);
		}
		if (path.endsWith('/funapp/settings/entries')) {
			reads.push('settings');
			return missing ? new Response(null, { status: 403 }) : entries(['name', 'value'], [['language', 'ru'], ['font_size', '14']]);
		}
		if (body?.query?.includes('color_variants')) {
			reads.push('variants');
			assert.match(body.query, /theme_id in \(4, 3\)$/);
			return entries(['theme_id', 'name', 'background', 'foreground', 'border', 'font_weight', 'font_style', 'text_decoration'], [
				[4, 'paid', '#eaf7ee', '#000', null, 'bold', 'normal', 'none'],
				[3, 'paid', 'rgba(1, 2, 3, 0.2)', '#fff', null, 'normal', 'normal', 'none'],
			]);
		}
		seen.push(options.headers['x-ozmadb-theme']);
		return entries(['n'], [[1]]);
	}, async () => {
		const load = (db, dark) => db.userView({ item: { schema: 'crm', name: 'deals' }, dark, operation: { type: 'load', limit: 50, offset: 0 } });
		const db = await connect({ host: 'sample' });
		await load(db);
		assert.deepEqual(reads, [], 'a caller without a scheme asks for nothing');
		await Promise.all([load(db, false), load(db, false), db.colors()]);
		await load(db, true);
		assert.deepEqual(seen, [undefined, 'user.light', 'user.light', 'design.dark']);
		assert.deepEqual((await db.colors()).light, { paid: ['#eaf7ee', '#000', null, 'bold', 'normal', 'none'] });
		assert.deepEqual((await db.colors()).dark.paid[0], 'rgba(1, 2, 3, 0.2)');
		assert.deepEqual(reads.sort(), ['settings', 'themes', 'variants']);
		assert.equal((await load(db, true)).view.info.locale, 'ru');
		db.close();

		missing = true;
		const bare = await connect({ host: 'sample' });
		await load(bare, true);
		await load(bare, true);
		assert.equal(await bare.colors(), undefined);
		assert.equal(seen.at(-1), undefined);
		assert.deepEqual(reads.slice(3).sort(), ['settings', 'themes']);
		assert.equal((await load(bare, true)).view.info.locale, undefined);
		bare.close();
	});
});

const code = (id, name, kind = 'View') => ({ kind, schema: 'crm', name, id });

// A server with this code, by kind and id. `forbid` are the routes that answer 403.
async function served(stored, { forbid = [], transaction, handler = () => {} }, run) {
	const calls = [];
	const tables = { user_views: 'View', actions: 'Action', triggers: 'Trigger', modules: 'Module' };
	await fixture(async (url, options) => {
		const route = url.replace('https://sample.api.ozma.org', '').split('?')[0];
		const body = options.body && JSON.parse(options.body);
		calls.push([options.method, route, body, url]);
		if (forbid.includes(route)) return Response.json({ error: 'accessDenied', message: 'Introspection is available only to root' }, { status: 403 });
		const answer = await handler(route, body, url);
		if (answer) return answer;
		if (route === '/transaction/') {
			await transaction?.(body.operations);
			for (const { args } of body.operations) {
				const found = stored.find(object => object.id === args.id && object.name === args.object_name);
				if (found?.text === args.original) found.text = args.replacement;
			}
			return Response.json({ results: body.operations.map(({ type }) => ({ type })) });
		}
		const [, table] = /from public\.(\w+)/.exec(body.query);
		if (forbid.includes(table)) return new Response(null, { status: 403 });
		let rows = stored.filter(object => object.kind === tables[table]);
		const ids = /where id in \(([\d, ]+)\)/.exec(body.query)?.[1].split(', ').map(Number);
		if (ids) return entries(['id', 'schema', 'name', 'text'], rows.filter(({ id }) => ids.includes(id)).map(({ id, schema, name, text }) => [id, schema, name, text]));
		const wanted = body.args.text.slice(1, -1).replaceAll(/\\(.)/g, '$1').toLowerCase();
		rows = rows.filter(({ text }) => text.toLowerCase().includes(wanted));
		return entries(['schema', 'name', 'text'], rows.map(({ schema, name, text }) => [schema, name, text]));
	}, async () => {
		const db = await connect({ host: 'sample' });
		const revoked = [];
		db.onInvalidate(({ reason }) => revoked.push(reason));
		try { await run(db, calls, revoked); } finally { db.close(); }
	});
}

test('the code of several objects comes in one query for each kind, without those that moved', async () => {
	const stored = [{ ...code(1, 'a'), text: 'select 1' }, { ...code(2, 'b'), text: 'select 2' }, { ...code(1, 'save', 'Action'), text: 'export default 1' }];
	await served(stored, {}, async (db, calls) => {
		assert.deepEqual(await db.sources([code(2, 'b'), code(1, 'save', 'Action'), code(1, 'a'), code(9, 'gone'), code(1, 'renamed')]),
			['select 2', 'export default 1', 'select 1', undefined, undefined]);
		assert.equal(calls.length, 2);
		await assert.rejects(db.sources([{ ...code(1, 'people'), kind: 'Entity' }]), /Invalid/);
		await assert.rejects(db.sources([{ ...code('1); drop', 'a') }]), /Invalid/);
	});
});

test('a search goes to the server, and its triggers get the names of the catalog', async () => {
	const found = [{ kind: 'user_view', schema: 'crm', name: 'orders', entity: null, line: 3, column: 5, excerpt: 'status' },
		{ kind: 'trigger', schema: 'crm', name: 'on_save', entity: 'sales.orders', line: 1, column: 1, excerpt: 'status()' }];
	let reply = { ok: true, errors: [], truncated: false, matches: found };
	await served([], { handler: route => route === '/introspection/search' && Response.json(reply) }, async (db, calls, revoked) => {
		assert.deepEqual(await db.find({ text: 'a&b +c', regex: true, kinds: ['View', 'Trigger'] }), { truncated: false, matches: [
			{ kind: 'View', schema: 'crm', name: 'orders', line: 3, excerpt: 'status' },
			{ kind: 'Trigger', schema: 'crm', name: 'crm.sales.orders.on_save', line: 1, excerpt: 'status()' }] });
		assert.deepEqual([calls.length, calls[0][0]], [1, 'GET']);
		assert.deepEqual(Object.fromEntries(new URL(calls[0][3]).searchParams), { q: 'a&b +c', regex: 'true', kinds: 'user_views,triggers', limit: '200' });
		reply = { ok: false, errors: [{ kind: 'regex_invalid', message: 'Invalid pattern' }], truncated: false, matches: [] };
		await assert.rejects(db.find({ text: '(' , regex: true }), error => error.safe && /Invalid pattern/.test(error.message));
		assert.deepEqual(revoked, []);
	});
});

test('a login that is not root searches the code tables, and the refusal leaves the connection alone', async () => {
	const long = 'x'.repeat(500);
	const stored = [{ ...code(1, 'a'), text: `select\r\n  Total_Sum,\r\n  ${long} total_sum ${long}\r\nfrom t` }, { ...code(2, 'b'), text: 'select totalXsum' }, { ...code(3, 'm', 'Module'), text: 'total_sum' }];
	await served(stored, { forbid: ['/introspection/search', 'modules'] }, async (db, calls, revoked) => {
		const { matches, skipped, truncated } = await db.find({ text: 'total_sum' });
		assert.deepEqual(matches.map(({ kind, name, line }) => [kind, name, line]), [['View', 'a', 2], ['View', 'a', 3]], 'an underscore is no wildcard');
		assert.equal(matches[0].excerpt, '  Total_Sum,');
		assert.ok(matches[1].excerpt.length === 240 && matches[1].excerpt.includes(' total_sum '));
		assert.deepEqual([skipped, truncated], [['Module'], false]);
		assert.equal(calls[1][2].args.text, '%total\\_sum%');
		await assert.rejects(db.find({ text: 'a.*b', regex: true }), /plain text only/);
		await assert.rejects(db.find({ text: 'total', kinds: ['Module'] }), /may not read the code/);
		assert.deepEqual(revoked, [], 'open documents keep their revisions');
	});
	await served(stored, { handler: route => route === '/introspection/search' && new Response(null, { status: 401 }) }, async (db, calls, revoked) => {
		await assert.rejects(db.find({ text: 'total' }), /401/);
		assert.deepEqual(revoked, ['access'], 'a lost login is another matter');
	});
});

test('new code is checked by its kind, and stays unchecked where the login may not ask', async () => {
	const edits = [{ item: code(1, 'a'), text: 'select nope' }, { item: code(2, 'on_save', 'Trigger'), text: 'let 1' }, { item: code(3, 'm', 'Module'), text: 'export const a = 1' }];
	await served([], { handler: (route, body) => Response.json(route.endsWith('/validate') ? { ok: false, errors: [{ message: 'Unknown column: nope', line: 1 }] }
		: body.kind === 'trigger' ? { ok: false, errors: [{ message: 'Unexpected number', line: null }] } : { ok: true, errors: [], warnings: ['a warning is no error'] }) }, async db => {
		assert.deepEqual(await db.review(edits), [{ issues: ['Line 1: Unknown column: nope'] }, { issues: ['Unexpected number'] }, {}]);
	});
	await served([], { forbid: ['/introspection/funql/validate', '/introspection/code/check'] }, async (db, calls, revoked) => {
		assert.deepEqual(await db.review(Array.from({ length: 20 }, (_, id) => ({ item: code(id, 'v' + id), text: 'select 1' }))), Array(20).fill({ unchecked: true }));
		assert.ok(calls.length <= 4, 'one refusal is enough');
		assert.deepEqual(revoked, []);
	});
});

const edit = (object, text) => { const { text: original, ...item } = object; return { item, original, text }; };

test('several objects are published in one transaction, and each is read again', async () => {
	const stored = [{ ...code(1, 'a'), text: 'select 1' }, { ...code(2, 'b'), text: 'select 2' }, { ...code(1, 'save', 'Action'), text: 'export default 1' }];
	const edits = () => stored.map(object => edit(object, object.text + ' new'));
	await served(stored, {}, async (db, calls) => {
		assert.deepEqual(await db.publishAll(edits()), ['published', 'published', 'published']);
		const written = calls.filter(([, route]) => route === '/transaction/');
		assert.deepEqual([written.length, written[0][2].operations.length], [1, 3]);
		assert.match(written[0][2].operations[2].command, /update public\.actions set "function" = \$replacement where id = \$id .* and "function" = \$original$/);
	});
	// Another person saves one of them at the last moment.
	await served(stored, { transaction: () => { stored[1].text = 'select 3'; } }, async db => {
		assert.deepEqual(await db.publishAll(edits()), ['published', 'changed', 'published']);
		assert.equal(stored[1].text, 'select 3', 'nothing of theirs is lost');
	});
});

test('without the answer of the server every object is unknown, and nothing is sent again', async () => {
	const stored = [{ ...code(1, 'a'), text: 'select 1' }, { ...code(2, 'b'), text: 'select 2' }];
	const edits = stored.map(object => edit(object, object.text + ' new'));
	const publish = async (handler, check) => served(stored, { handler }, async (db, calls) => {
		await check(db);
		assert.equal(calls.filter(([, route]) => route === '/transaction/').length, 1);
	});
	await publish(route => { if (route === '/transaction/') throw Error('lost'); }, async db => assert.deepEqual(await db.publishAll(edits), ['unknown', 'unknown']));
	await publish(route => route === '/transaction/' && new Response(null, { status: 502 }), async db => assert.deepEqual(await db.publishAll(edits), ['unknown', 'unknown']));
	await publish(route => route === '/transaction/' ? Response.json({ results: [{ type: 'command' }] }) : undefined, async db => assert.deepEqual(await db.publishAll(edits), ['unknown', 'unknown']));
	await publish(route => route === '/transaction/' ? undefined : new Response(null, { status: 500 }), async db => assert.deepEqual(await db.publishAll(edits), ['unknown', 'unknown']));
	stored[0].text = 'select 1';
	stored[1].text = 'select 2';
	// A refusal is an answer: the transaction did not happen.
	await publish(route => route === '/transaction/' && Response.json({ error: 'x', message: 'Broken view crm.c' }, { status: 422 }), async db => {
		await assert.rejects(db.publishAll(edits), error => error.message === 'Broken view crm.c. Ozma HTTP 422.' && error.hint === 'Ozma HTTP 422.');
	});
	await publish(route => route === '/transaction/' ? undefined : undefined, async db => {
		await assert.rejects(db.publishAll([{ ...edits[0], text: ' ' }]), /empty/);
		assert.deepEqual(await db.publishAll([edits[0]]), ['published']);
	});
});

test('a plan is asked for without running the query and comes without the SQL and the arguments', async () => {
	const reply = { rows: { query: 'SELECT secret_sql', parameters: { 0: 'ann' }, explanation: [{ Plan: { 'Relation Name': 'people' } }] },
		attributes: { query: 'SELECT secret_sql', parameters: {}, explanation: [{ Plan: { 'Node Type': 'Result' } }] } };
	const sizes = { ok: true, columns: ['schema', 'table', 'total_bytes', 'table_bytes', 'index_bytes'].map(name => ({ name })), rows: [['crm', 'people', 30, 20, 10], ['hr', 'salaries', 3, 2, 1]] };
	await served([], { handler: route => Response.json(route.endsWith('/table_sizes') ? sizes : reply) }, async (db, calls) => {
		const plan = { rows: reply.rows.explanation, attributes: reply.attributes.explanation };
		assert.deepEqual(await db.explain({ text: 'select name from crm.people' }), { plan });
		assert.deepEqual(calls[0].slice(0, 3), ['POST', '/views/anonymous/explain', { query: 'select name from crm.people' }]);
		assert.deepEqual(await db.explain({ item: { schema: 'crm', name: 'people' }, tables: [] }), { plan, tables: [{ schema: 'crm', name: 'people', bytes: 20, indexBytes: 10 }] });
		assert.deepEqual(calls[1].slice(1, 3), ['/views/by_name/crm/people/explain', { chunk: { offset: 0, limit: 51 } }]);
		assert.deepEqual(calls.map(([, route]) => route).slice(2), ['/introspection/pg/table_sizes']);
	});
	await served([], { forbid: ['/views/anonymous/explain', '/introspection/pg/table_sizes'], handler: route => route.startsWith('/views/by_name/') && Response.json(reply) }, async (db, calls, revoked) => {
		await assert.rejects(db.explain({ text: 'select 1' }), error => error.safe && /may not see query plans/.test(error.message));
		assert.equal((await db.explain({ item: { schema: 'crm', name: 'people' }, tables: [] })).tables, null);
		assert.deepEqual(revoked, []);
	});
	await served([], { handler: route => route.endsWith('/validate') ? Response.json({ ok: false, errors: [{ message: 'Unknown column: nope' }] }) : new Response(null, { status: 400 }) }, async db => {
		await assert.rejects(db.explain({ text: 'select nope from crm.people' }), /FunQL: Unknown column: nope/);
	});
});
