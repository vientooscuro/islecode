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
		{ value: [{ name: label('Group'), buttons: [{ ...link, name: unused, caption: label('Open') }, { ...link, name: unused, visible: false }] }] },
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
		])
		: Response.json({ info, result }), async () => {
		const db = await connect({ host: 'sample' });
		const { view } = await db.userView({ item, language: 'pt', operation: { type: 'load', offset: 0, limit: 2 } });
		assert.deepEqual(view.result, result);
		assert.deepEqual(structuredClone(view.userStrings), { crm: { Group: 'Grupo', Open: 'Abrir', Child: 'Filho', Cell: 'Celula', Inherited: 'Herdado' } });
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
