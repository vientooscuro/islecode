'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { Worker } = require('node:worker_threads');
const { runInNewContext } = require('node:vm');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { create } = require('../agent');

function fixture(t) {
	const { DatabaseSync } = require('node:sqlite');
	const dir = mkdtempSync(path.join(tmpdir(), 'isle-agent-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'shop.db');
	const db = new DatabaseSync(file);
	db.exec(`create table customers (id integer primary key, name text not null, note varchar(20));
		create table orders (id integer primary key, customer_id integer not null references customers, total decimal);
		create view big_orders as select * from orders where total > 10;
		insert into customers values (1, 'Alice', null), (2, 'Bob', 'x');
		insert into orders values (1, 1, 1234567.5), (2, 2, 3)`);
	db.close();
	return file;
}

// The real extension and worker on a real SQLite file. Only the VS Code host is a fake.
async function extension(t, file) {
	const registrations = new Map();
	let receive, loaded;
	const catalog = new Promise(resolve => { loaded = resolve; });
	const options = { trusted: true };
	const vscode = {
		ViewColumn: { Active: 1 },
		workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		window: {
			showOpenDialog: async () => [{ scheme: 'file', fsPath: file }],
			createWebviewPanel: () => ({
				reveal() {}, onDidDispose() {}, dispose() {},
				webview: {
					postMessage(message) { if (message.type === 'catalog') loaded(); },
					onDidReceiveMessage(callback) { receive = callback; },
				},
			}),
			showErrorMessage() {},
		},
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async executeCommand(name) { if (name === '_isle.databases.workspaceTrusted') return options.trusted; },
		},
	};
	const dir = path.resolve(__dirname, '..');
	const context = { extensionPath: dir, subscriptions: [], workspaceState: { get: () => [] } };
	const module = { exports: {} };
	vscode.extensions = { getExtension: () => undefined };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module, __dirname: dir, setTimeout, clearTimeout, process: { env: {} },
		require: id => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker } : require(id),
	});
	module.exports.activate(context);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	// Arrays made inside the extension's context have another prototype.
	const agent = async request => JSON.parse(JSON.stringify(await registrations.get('_isle.databases.agent')(request)));
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [], saved: [] });
	registrations.get('rscode.databases.open')();
	await receive({ type: 'connect', profile: { engine: 'sqlite' } });
	await catalog;
	return { agent, options, registrations, panel: message => receive(message) };
}

test('an agent lists, describes and queries the connected SQLite database', async t => {
	const file = fixture(t);
	const { agent, panel } = await extension(t, file);
	const { sources: [source] } = await agent({ type: 'sources' });
	assert.equal(source.engine, 'sqlite');
	assert.equal(source.name, 'shop.db');
	const id = source.id;

	assert.deepEqual(await agent({ type: 'schema', source: id, filter: 'ORDER' }), {
		items: [{ name: 'big_orders', kind: 'View' }, { name: 'orders', kind: 'Table' }], truncated: false,
	});
	assert.deepEqual((await agent({ type: 'describe', source: id, items: [{ name: 'orders' }] })).items, [{ name: 'orders', columns: [
		{ name: 'id', type: 'INTEGER', nullable: false, key: true },
		{ name: 'customer_id', type: 'INTEGER', nullable: false, references: 'customers.id' },
		{ name: 'total', type: 'decimal', nullable: true },
	] }]);
	assert.match((await agent({ type: 'describe', source: id, items: [{ name: 'missing' }] })).error, /Unknown object missing/);

	const reply = await agent({ type: 'query', source: id, limit: 1,
		text: 'select c.name, c.note, o.total from orders o join customers c on c.id = o.customer_id order by o.id' });
	assert.deepEqual(reply.columns, [{ name: 'name', type: 'text' }, { name: 'note', type: 'varchar(20)' }, { name: 'total', type: 'decimal' }]);
	assert.deepEqual(reply.rows, [['Alice', null, '1234567.5']]);
	assert.equal(reply.truncated, true);
	assert.ok(reply.elapsed >= 0);
	const all = await agent({ type: 'query', source: id, limit: 2, text: 'select id from orders' });
	assert.equal(all.truncated, false);

	assert.match((await agent({ type: 'query', source: id, text: 'delete from orders', limit: 5 })).error, /Only a read query/);
	assert.match((await agent({ type: 'query', source: id, text: 'with a as (select 1) delete from orders', limit: 5 })).error, /Data-modifying/);
	assert.match((await agent({ type: 'query', source: id, text: 'select * from absent', limit: 5 })).error, /no such table/);

	// A message from preparing the statement may be shown to a provider; one from reading rows may not.
	const missing = await agent({ type: 'query', source: id, text: 'select nope from orders', limit: 5 });
	assert.equal(missing.hint, missing.error);
	assert.match(missing.hint, /no such column: nope/);
	const read = await agent({ type: 'query', source: id, text: "select json_extract('{}', name) from customers", limit: 5 });
	assert.match(read.error, /Alice/);
	assert.equal(read.hint, 'The database refused the query.');
	const own = await agent({ type: 'query', source: id, text: 'delete from orders', limit: 5 });
	assert.equal(own.hint, own.error);
	const gone = await agent({ type: 'query', source: 'gone', text: 'select 1', limit: 5 });
	assert.equal(gone.hint, gone.error);

	// The panel's own requests are unaffected by agent traffic.
	const running = agent({ type: 'query', source: id, text: 'select count(*) as n from orders', limit: 5 });
	await panel({ type: 'query', text: 'select 1' });
	assert.deepEqual((await running).rows, [['2']]);

	await panel({ type: 'disconnect' });
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [], saved: [] });
	assert.match((await agent({ type: 'query', source: id, text: 'select 1', limit: 1 })).error, /no longer connected/);
});

// The process of a cancelled query must not stay behind.
async function assertNoQueryProcesses(file) {
	const { execFileSync } = require('node:child_process');
	for (let i = 0; i < 50; i++) {
		const running = execFileSync('ps', ['-Ao', 'ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n')
			.filter(line => Number.parseInt(line, 10) === process.pid && line.includes('agent.js --sqlite'));
		if (!running.length) return;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.fail('A query process is still running for ' + file);
}

const endless = 'with recursive r(x) as (select 1 union all select x + 1 from r) select count(*) from r';

test('cancel and disconnect end a running query, and a new login has a new id', async t => {
	const file = fixture(t);
	const { agent, panel } = await extension(t, file);
	const { sources: [{ id }] } = await agent({ type: 'sources' });
	const running = agent({ type: 'query', source: id, id: 'one', text: endless, limit: 1 });
	const queued = agent({ type: 'query', source: id, id: 'two', text: 'select 2 as n', limit: 1 });
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.deepEqual(await agent({ type: 'cancel', source: id, id: 'one' }), {});
	assert.deepEqual(await running, { error: 'Cancelled.', hint: 'Cancelled.' });
	assert.deepEqual((await queued).rows, [['2']]);
	const last = agent({ type: 'query', source: id, text: endless, limit: 1 });
	await new Promise(resolve => setTimeout(resolve, 100));
	await panel({ type: 'disconnect' });
	assert.deepEqual(await last, { error: 'The database was disconnected.', hint: 'The database was disconnected.' });
	await assertNoQueryProcesses(file);
});

test('losing workspace trust ends pending requests', async t => {
	const file = fixture(t);
	const { agent, options, registrations } = await extension(t, file);
	const { sources: [{ id }] } = await agent({ type: 'sources' });
	const running = agent({ type: 'query', source: id, text: endless, limit: 1 });
	await new Promise(resolve => setTimeout(resolve, 100));
	options.trusted = false;
	await registrations.get('_isle.databases.checkTrust')();
	assert.deepEqual(await running, { error: 'Workspace trust was removed.', hint: 'Workspace trust was removed.' });
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [], saved: [] });
});

const display = ({ columns, rows }, limit) => ({ columns, rows: rows.slice(0, limit) });
const server = { host: 'db.internal', port: 5432, user: 'reporter', database: 'shop' };

function ask(profile, load, request) {
	const agent = create({ profile: { ...server, ...profile }, password: 'hunter2', display, load });
	return agent.handle({ agentId: 'a', request: { type: 'query', limit: 10, ...request } });
}

test('PostgreSQL queries run in a read-only transaction that is rolled back', async () => {
	const log = [];
	class Client {
		on() {}
		async connect() {}
		async end() {}
		query(query) {
			if (typeof query === 'string') {
				log.push(query);
				return Promise.resolve({ rows: [] });
			}
			log.push(query.text);
			return query;
		}
	}
	class Cursor {
		constructor(text) { this.text = text; }
		read(limit, done) {
			if (this.text.includes('broken')) return done(Error('permission denied for reporter at db.internal, password hunter2'));
			done(null, [['t', '12']], { fields: [{ name: 'ok', dataTypeID: 16 }, { name: 'n', dataTypeID: 20 }] });
		}
		async close() {}
	}
	const load = id => id === 'pg' ? { Client } : Cursor;
	const reply = await ask({ engine: 'postgres' }, load, { text: 'select ok, n from t' });
	assert.deepEqual(reply.columns, [{ name: 'ok', type: 'bool' }, { name: 'n', type: 'int8' }]);
	assert.deepEqual(reply.rows, [['true', '12']]);
	assert.deepEqual(log, ['set standard_conforming_strings = on', 'BEGIN READ ONLY', 'select ok, n from t', 'ROLLBACK']);
	const failed = await ask({ engine: 'postgres' }, load, { text: 'select broken' });
	assert.equal(failed.error, 'permission denied for [hidden] at [hidden], password [hidden]');
	assert.equal(log.at(-1), 'ROLLBACK');
});

test('a PostgreSQL message is hinted only when preparing the statement reports it too', async () => {
	// What the server says when the statement runs, and when it is only prepared.
	const run = async (text, atRun, atPrepare) => {
		class Client {
			on() {}
			async connect() {}
			async end() {}
			query(query) {
				if (typeof query === 'string') return Promise.resolve({ rows: [] });
				if (query.text?.startsWith('PREPARE')) return atPrepare ? Promise.reject(Object.assign(Error(atPrepare[1]), { code: atPrepare[0] })) : Promise.resolve({});
				return query;
			}
		}
		class Cursor {
			read(limit, done) { done(Object.assign(Error(atRun[1]), { code: atRun[0] })); }
		}
		return ask({ engine: 'postgres' }, id => id === 'pg' ? { Client } : Cursor, { text });
	};
	const unknown = ['42703', 'column "nope" does not exist'];
	assert.equal((await run('select nope from t', unknown, unknown)).hint, unknown[1]);
	// The same code over a row: preparing succeeds.
	const leaked = await run('select name::regclass from t', ['42P01', 'relation "alice" does not exist']);
	assert.equal(leaked.hint, 'The database refused the query (SQLSTATE 42P01).');
	assert.match(leaked.error, /alice/);
	const raised = await run('select f(name) from t', ['42601', 'secret'], ['42601', 'another message']);
	assert.equal(raised.hint, 'The database refused the query (SQLSTATE 42601).');
	const invalid = ['22P02', 'invalid input syntax for type integer: "alice"'];
	assert.equal((await run('select name::int from t', invalid, invalid)).hint, 'The database refused the query (SQLSTATE 22P02).');
	assert.equal((await run('select 1', ['57014', 'secret'])).hint, 'The query took too long or was cancelled.');
});

test('a failed connection never names the server or the account', async () => {
	class Client {
		on() {}
		async connect() { throw Object.assign(Error('getaddrinfo ENOTFOUND db.internal for reporter'), { code: 'ENOTFOUND' }); }
	}
	const reply = await ask({ engine: 'postgres' }, id => id === 'pg' ? { Client } : null, { text: 'select 1' });
	assert.equal(reply.error, 'Could not connect to the database. (ENOTFOUND)');
});

test('MySQL queries run in a read-only transaction with the default quoting', async () => {
	const log = [];
	const createConnection = () => ({
		on() {}, destroy() {},
		promise: () => ({ async query(sql, values) {
			log.push(values ? [sql, ...values] : sql);
			return [[{ mode: 'ANSI,ANSI_QUOTES,NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES' }]];
		} }),
		query({ sql }) {
			log.push(sql);
			const events = {};
			queueMicrotask(() => {
				events.fields([{ name: 'n', columnType: 8 }, { name: 'body', columnType: 252, characterSet: 63 }]);
				events.result(['1', null]);
				events.end();
			});
			return { on(name, handler) { events[name] = handler; return this; } };
		},
	});
	const reply = await ask({ engine: 'mysql' }, () => ({ createConnection }), { text: 'select n, body from t' });
	assert.deepEqual(reply.columns, [{ name: 'n', type: 'bigint' }, { name: 'body', type: 'blob' }]);
	assert.deepEqual(log.slice(1), [['SET SESSION sql_mode = ?', 'STRICT_TRANS_TABLES'], 'SET SESSION max_execution_time = 30000',
		'SET SESSION sql_select_limit = 11', 'START TRANSACTION READ ONLY', 'select n, body from t', 'ROLLBACK']);
});

test('MongoDB only finds, refuses JavaScript operators and describes types without values', async () => {
	const filters = [];
	const docs = [{ _id: 1, name: 'Alice', tags: ['a'] }, { _id: 2, name: null }];
	class MongoClient {
		db() {
			return {
				command: async () => {},
				collection: () => ({ find: filter => {
					filters.push(filter);
					return { limit: () => ({ toArray: async () => docs }) };
				} }),
			};
		}
		async close() {}
	}
	const BSON = { EJSON: { parse: JSON.parse, stringify: JSON.stringify } };
	const load = () => ({ MongoClient, BSON });
	const profile = { engine: 'mongodb' }, item = { name: 'people' };
	assert.match((await ask(profile, load, { item, text: '{"$where": "true"}' })).error, /\$where is not allowed/);
	assert.equal(filters.length, 0);
	const reply = await ask(profile, load, { item, text: '{}' });
	assert.deepEqual(reply.columns, [{ name: '_id', type: 'int' }, { name: 'name', type: 'string' }, { name: 'tags', type: 'array' }]);
	assert.deepEqual(reply.rows, [[1, 'Alice', '["a"]'], [2, null, null]]);
	const agent = create({ profile: { ...server, ...profile }, password: '', display, load });
	const { items } = await agent.handle({ agentId: 'b', request: { type: 'describe', items: [item] } });
	assert.deepEqual(items[0].columns, [
		{ name: '_id', type: 'int', nullable: false, key: true },
		{ name: 'name', type: 'string', nullable: true },
		{ name: 'tags', type: 'array', nullable: true },
	]);
});

test('Ozma describes entities through their permissions and runs a FunQL select', async t => {
	const calls = [];
	const original = global.fetch;
	t.after(() => { global.fetch = original; });
	global.fetch = async (url, options) => {
		calls.push([url, options.method]);
		if (url.endsWith('/entities/crm/orders/info')) {
			return Response.json({ columnFields: {
				contact: { fieldType: { type: 'reference', entity: { schema: 'base', name: 'people' } }, isNullable: true },
				tags: { fieldType: { type: 'array', subtype: { type: 'string' } }, isNullable: false },
				secret: { fieldType: { type: 'string' }, access: { select: false } },
			}, computedFields: { title: {} } });
		}
		const { query } = JSON.parse(options.body);
		if (url.endsWith('/validate')) return Response.json({ ok: false, errors: [{ message: 'Unknown column: nope' }] });
		if (query.includes('nope')) return new Response(null, { status: 400 });
		return Response.json({
			info: { columns: [{ name: 'total', valueType: { type: 'decimal' } }, { name: 'contact', valueType: { type: 'int' } }] },
			result: { rows: [{ values: [{ value: 12.5 }, { value: 3, pun: 'Alice' }] }] },
		});
	};
	const agent = create({ profile: { engine: 'ozma', host: 'sample' }, password: 'hunter2', display,
		ozmaPath: path.resolve(__dirname, '../../ozma/driver.js') });
	t.after(() => agent.close());
	const described = await agent.handle({ agentId: 'a', request: { type: 'describe', items: [{ schema: 'crm', name: 'orders' }] } });
	assert.deepEqual(described.items[0].columns, [
		{ name: 'id', type: 'int', nullable: false, key: true },
		{ name: 'contact', type: 'reference', nullable: true, references: 'base.people.id' },
		{ name: 'tags', type: 'string[]', nullable: false },
		{ name: 'title', type: 'computed' },
	]);
	const query = text => agent.handle({ agentId: 'b', request: { type: 'query', text, limit: 10 } });
	const reply = await query('select total, contact from crm.orders');
	assert.deepEqual(reply.columns, [{ name: 'total', type: 'decimal' }, { name: 'contact' }]);
	assert.deepEqual(reply.rows, [[12.5, 'Alice']]);
	assert.equal((await query('select nope from crm.orders')).error, 'FunQL: Unknown column: nope');
	const count = calls.length;
	assert.match((await query('delete from crm.orders')).error, /Only a SELECT/);
	assert.equal(calls.length, count);
});

test('a PostgreSQL combine input reads in batches and stops at the short one', async () => {
	let left = 2500;
	class Client {
		on() {}
		async connect() {}
		async end() {}
		query(query) { return typeof query === 'string' ? Promise.resolve({ rows: [] }) : query; }
	}
	class Cursor {
		// An exhausted cursor answers without its result.
		read(count, done) {
			assert.ok(left >= 0, 'read after the short batch');
			const rows = Array.from({ length: Math.min(count, left) }, () => ['1']);
			left = rows.length < count ? -1 : left - rows.length;
			done(null, rows, { fields: [{ name: 'n', dataTypeID: 20 }] });
		}
		async close() {}
	}
	const reply = await ask({ engine: 'postgres' }, id => id === 'pg' ? { Client } : Cursor, { type: 'rows', text: 'select n from t' });
	assert.deepEqual([reply.rows.length, reply.truncated], [2500, false]);
});

test('a MongoDB input counts key names and the cells that new keys widen, and caps the columns', async () => {
	const read = async (docs, type = 'rows') => {
		class MongoClient {
			db() {
				return { command: async () => {}, collection: () => ({ find: () => ({ limit: () => ({
					toArray: async () => docs, async *[Symbol.asyncIterator]() { yield* docs; },
				}) }) }) };
			}
			async close() {}
		}
		const BSON = { EJSON: { parse: JSON.parse, stringify: JSON.stringify } };
		return ask({ engine: 'mongodb' }, () => ({ MongoClient, BSON }), { type, text: '{}', item: { name: 'c' } });
	};
	// 20,000 documents, each with a key of its own: 400 million cells if they all got through.
	const sparse = await read(Array.from({ length: 20000 }, (_, i) => ({ ['k' + i]: 1 })));
	assert.ok(sparse.truncated);
	assert.ok(sparse.columns.length <= 2000 && sparse.rows.length * sparse.columns.length * 8 <= 32 << 20);
	const long = await read(Array.from({ length: 100 }, () => ({ ['x'.repeat(1 << 20)]: 1 })));
	assert.deepEqual([long.rows.length, long.truncated], [31, true]);
	const wide = await read([Object.fromEntries(Array.from({ length: 2500 }, (_, i) => ['k' + i, i]))]);
	assert.deepEqual([wide.columns.length, wide.rows.length, wide.truncated], [2000, 1, true]);
	// A key past the cap is dropped with its value, which then costs nothing.
	const first = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => ['k' + i, i]));
	const extra = await read([first, ...Array.from({ length: 40 }, () => ({ k0: 1, more: 'x'.repeat(1 << 20) }))]);
	assert.deepEqual([extra.columns.length, extra.rows.length, extra.truncated], [2000, 41, true]);
});

test('PostgreSQL money becomes a number when the server\'s own format can be read', async () => {
	const run = async (plus, minus, values) => {
		class Client {
			on() {}
			async connect() {}
			async end() {}
			query(query) {
				if (typeof query !== 'string') return query;
				return Promise.resolve({ rows: query.includes('money') ? [{ plus, minus }] : [] });
			}
		}
		class Cursor {
			read(count, done) { done(null, values.map(v => [v]), { fields: [{ name: 'm', dataTypeID: 790 }] }); }
			async close() {}
		}
		return ask({ engine: 'postgres' }, id => id === 'pg' ? { Client } : Cursor, { type: 'rows', text: 'select m from t' });
	};
	const us = await run('$1,234,567.25', '-$1,234,567.25', ['$1,000.05', '-$0.50', null]);
	assert.deepEqual([us.columns[0].type, us.rows], ['numeric', [['1000.05'], ['-0.50'], [null]]]);
	const de = await run('1.234.567,25 €', '-1.234.567,25 €', ['1.000,05 €', '-2,00 €']);
	assert.deepEqual(de.rows, [['1000.05'], ['-2.00']]);
	const yen = await run('￥1,234,567', '-￥1,234,567', ['￥1,000']);
	assert.deepEqual(yen.rows, [['1000']]);
	const indian = await run('₹ 12,34,567.25', '-₹ 12,34,567.25', ['₹ 1,00,000.00']);
	assert.deepEqual([indian.columns[0].type, indian.rows], ['money (text)', [['₹ 1,00,000.00']]]);
});

test('SQLite explains a query without running it, with the indexes of its tables on request', async t => {
	const file = fixture(t);
	const { DatabaseSync } = require('node:sqlite');
	const db = new DatabaseSync(file);
	db.exec('create index by_customer on orders (customer_id); create unique index by_name on customers (name, note); analyze');
	db.close();
	const { agent } = await extension(t, file);
	const { sources: [{ id: source }] } = await agent({ type: 'sources' });
	const text = "select c.name from customers c join orders o on o.customer_id = c.id where c.note = 'x' order by o.total";
	const { plan, tables } = await agent({ type: 'explain', source, text });
	assert.match(plan, /^S\w+ [co]\b.*\nS\w+ [co]\b.*\nUSE TEMP B-TREE FOR ORDER BY$/);
	assert.equal(tables, undefined);
	assert.match((await agent({ type: 'explain', source, text: 'select (select count(*) from orders) from customers where id = 1' })).plan,
		/^SEARCH customers USING INTEGER PRIMARY KEY.*\nSCALAR SUBQUERY \d+\n  SCAN orders/, 'an inner step is indented');
	const sized = await agent({ type: 'explain', source, text, tables: true });
	assert.deepEqual(sized.tables, [
		{ name: 'customers', rows: 2, indexes: ['by_name (name, note) unique'] },
		{ name: 'orders', rows: 2, indexes: ['by_customer (customer_id)'] },
	]);
	const named = await agent({ type: 'explain', source, text: "select id from customers where name = 'Alice' and note = 'alice@example.com'" });
	assert.match(named.plan, /by_name \(name=\? AND note=\?\)$/, 'the values are not in the plan');
	// An endless query has a plan at once.
	assert.ok((await agent({ type: 'explain', source, text: endless })).plan);

	for (const refused of ['explain ' + text, 'explain query plan ' + text, 'delete from orders', 'pragma table_info(orders)', 'select 1; select 2', '']) {
		const reply = await agent({ type: 'explain', source, text: refused });
		assert.ok(reply.error && reply.hint === reply.error, refused);
		assert.ok((await agent({ type: 'check', source, text: refused, explain: true })).error, refused);
	}
	assert.deepEqual(await agent({ type: 'check', source, text, explain: true }), {});
	assert.match((await agent({ type: 'explain', source, text: 'select nope from orders' })).hint, /no such column: nope/);
});

test('an agent cannot measure a query, which would run it again, but a plain plan is a query like others', async t => {
	const { agent } = await extension(t, fixture(t));
	const { sources: [{ id: source }] } = await agent({ type: 'sources' });
	const text = 'explain analyze select 1';
	for (const request of [{ type: 'query', source, text }, { type: 'check', source, text },
		{ type: 'combine', text: 'select 1', inputs: [{ name: 'a', source, text: 'select 1' }, { name: 'b', source, text }] }]) {
		assert.match((await agent(request)).error, /Use explain with the query alone/, request.type);
	}
	assert.ok((await agent({ type: 'query', source, text: 'explain query plan select * from orders' })).rows.length);
});

test('PostgreSQL plans the query in a read-only transaction and reads the sizes from the catalog alone', async () => {
	const log = [];
	const plan = [{ Plan: { 'Node Type': 'Hash Join', 'Parallel Aware': false, Plans: [{ 'Relation Name': 'orders', Filter: "(status = 'open')" }, { 'Relation Name': 'people' }] } }];
	let fail;
	class Client {
		on() {}
		async connect() {}
		async end() {}
		async query(query, values) {
			const text = query.text ?? query;
			log.push([text, query.queryMode, values]);
			if (fail && /^(EXPLAIN|PREPARE)/.test(text)) throw Object.assign(Error(fail), { code: '42703' });
			if (text.startsWith('EXPLAIN')) return { rows: [[plan]] };
			return { rows: values ? [{ schema: 'public', name: 'orders', rows: 1200, bytes: '81920', indexes: ['CREATE INDEX a ON orders (b)'] }, { schema: 'public', name: 'people', rows: null, bytes: '0', indexes: [] }] : [] };
		}
	}
	const load = id => id === 'pg' ? { Client } : class {};
	const explain = request => ask({ engine: 'postgres' }, load, { type: 'explain', ...request });
	const reply = await explain({ text: 'select * from open_orders', tables: [{ schema: 'public', name: 'open_orders' }] });
	assert.deepEqual(reply.plan, [{ Plan: { 'Node Type': 'Hash Join', Plans: [{ 'Relation Name': 'orders', Filter: '(status = ?)' }, { 'Relation Name': 'people' }] } }]);
	assert.deepEqual(reply.tables, [
		{ schema: 'public', name: 'orders', rows: 1200, bytes: 81920, indexes: ['CREATE INDEX a ON orders (b)'] },
		{ schema: 'public', name: 'people', rows: undefined, bytes: 0, indexes: [] },
	]);
	assert.deepEqual(log.map(([text]) => text.split(' ').slice(0, 3).join(' ')), ['set standard_conforming_strings =', 'BEGIN READ ONLY', 'EXPLAIN (FORMAT JSON)', 'select n.nspname as', 'ROLLBACK']);
	assert.deepEqual(log[2], ['EXPLAIN (FORMAT JSON) select * from open_orders', 'extended', undefined]);
	assert.deepEqual(log[3][2], [['open_orders', 'orders', 'people']], 'the tables behind a view are in its plan');
	assert.ok(!log.some(([text]) => /pg_stat|analyze/i.test(text)));

	log.length = 0;
	assert.equal((await explain({ text: 'select 1' })).tables, undefined);
	assert.equal(log.length, 4);
	fail = 'column "nope" does not exist';
	assert.equal((await explain({ text: 'select nope' })).hint, fail);
	assert.equal(log.at(-1)[0], 'PREPARE isle_check AS select nope', 'the bare query is what PREPARE takes');
	const sent = log.length;
	assert.match((await explain({ text: 'explain analyze select 1' })).error, /without EXPLAIN/);
	assert.equal(log.length, sent);
});

test('MySQL plans the query without the limit of the last one and names no histogram', async () => {
	const log = [];
	const createConnection = () => ({ on() {}, destroy() {}, promise: () => ({ async query(sql, values) {
		log.push(sql);
		if (sql.startsWith('EXPLAIN')) return [[{ EXPLAIN: JSON.stringify({ query_block: { select_id: 1, table: { table_name: 'orders', attached_condition: "(`shop`.`orders`.`mail` = 'O'Brien ann@example.com')" } } }) }]];
		if (sql.includes('information_schema.tables')) {
			assert.deepEqual(values, [[['shop', 'orders']]]);
			return [[{ db: 'shop', name: 'orders', total: '1200', bytes: '16384' }]];
		}
		if (sql.includes('information_schema.statistics')) return [[{ db: 'shop', name: 'orders', idx: 'PRIMARY', dup: '0', cols: 'id' }, { db: 'shop', name: 'orders', idx: 'by_day', dup: '1', cols: 'day, id' }]];
		return [[{ mode: '' }]];
	} }) });
	const reply = await ask({ engine: 'mysql' }, () => ({ createConnection }), { type: 'explain', text: 'select * from orders', tables: [{ schema: 'shop', name: 'orders' }] });
	assert.deepEqual(reply.plan, { query_block: { select_id: 1, table: { table_name: 'orders', attached_condition: '(?.`orders`.? = ?' } } });
	assert.deepEqual(reply.tables, [{ schema: 'shop', name: 'orders', rows: 1200, bytes: 16384, indexes: ['PRIMARY (id) unique', 'by_day (day, id)'] }]);
	assert.deepEqual(log.slice(3, 6), ['SET SESSION sql_select_limit = DEFAULT', 'START TRANSACTION READ ONLY', 'EXPLAIN FORMAT=JSON select * from orders']);
	assert.equal(log.at(-1), 'ROLLBACK');
	assert.ok(!log.some(sql => /column_statistics|analyze/i.test(sql)));
});

test('a MongoDB plan loses the names of the servers, in each shard too', async () => {
	const verbosity = [];
	const queryPlanner = { parsedQuery: { active: { $eq: false }, gone: { $eq: null } }, winningPlan: { stage: 'SHARD_MERGE', shards: [
		{ shardName: 's0', connectionString: 's0/db.internal:27018', serverInfo: { host: 'db.internal' }, winningPlan: { stage: 'COLLSCAN' } }] } };
	class MongoClient {
		db() {
			return { command: async command => command.collStats ? Promise.reject(Error('not allowed')) : {}, collection: () => ({
				find: () => ({ explain: async mode => { verbosity.push(mode); return { queryPlanner, serverInfo: { host: 'db.internal' }, command: { $db: 'shop' } }; } }),
				estimatedDocumentCount: async () => 7, indexes: async () => [{ v: 2, key: { _id: 1 }, name: '_id_' }, { key: { mail: 1 }, name: 'mail_1', unique: true, partialFilterExpression: { mail: 'secret' } }],
			}) };
		}
		async close() {}
	}
	const BSON = { EJSON: { parse: JSON.parse, stringify: value => JSON.stringify(value) } };
	const load = () => ({ MongoClient, BSON });
	const reply = await ask({ engine: 'mongodb' }, load, { type: 'explain', text: '{"active":false}', item: { name: 'people' }, tables: [] });
	assert.deepEqual(verbosity, ['queryPlanner']);
	assert.ok(!JSON.stringify(reply).includes('internal') && !JSON.stringify(reply).includes('secret'));
	assert.deepEqual(reply.plan, { parsedQuery: queryPlanner.parsedQuery, winningPlan: { stage: 'SHARD_MERGE', shards: [{ shardName: 's0', winningPlan: { stage: 'COLLSCAN' } }] } });
	assert.deepEqual(reply.tables, [{ name: 'people', rows: 7, bytes: undefined, indexes: ['_id_ {"_id":1}', 'mail_1 {"mail":1} unique'] }]);
	assert.match((await ask({ engine: 'mongodb' }, load, { type: 'explain', text: '{"$where":"1"}', item: { name: 'people' } })).error, /\$where/);
});
