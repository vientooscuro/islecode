'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { Worker } = require('node:worker_threads');
const { runInNewContext } = require('node:vm');
const { tmpdir } = require('node:os');
const path = require('node:path');

const settle = () => new Promise(resolve => setImmediate(resolve));
// Values made inside the extension's context have another prototype.
const plain = value => value === undefined ? value : JSON.parse(JSON.stringify(value));

class FakeWorker extends EventEmitter {
	static all = [];
	sent = [];
	constructor() { super(); FakeWorker.all.push(this); }
	postMessage(message) { this.sent.push(message); }
	terminate() { this.stopped = true; }
}

// The extension with a fake VS Code host. Workers are real unless `fake` is set.
function host(t, { saved = [], fake = false, input = () => 'secret', clock } = {}) {
	const registrations = new Map(), messages = [], prompts = [], catalogs = [];
	let receive, dispose, stored = saved, trusted = true, panels = 0;
	FakeWorker.all = [];
	const vscode = {
		ViewColumn: { Active: 1 },
		env: { language: 'en' },
		workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		extensions: { getExtension: () => undefined },
		window: {
			showInputBox: async options => { prompts.push(options.prompt); return input(options); },
			showWarningMessage: async () => undefined,
			showErrorMessage() {},
			createWebviewPanel: () => {
				panels++;
				return {
					reveal() {}, onDidDispose(callback) { dispose = callback; }, dispose() { dispose?.(); },
					webview: { postMessage(message) { messages.push(plain(message)); }, onDidReceiveMessage(callback) { receive = callback; } },
				};
			},
		},
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async executeCommand(name) { if (name === '_isle.databases.workspaceTrusted') return trusted; },
		},
	};
	const dir = path.resolve(__dirname, '..');
	const context = { extensionPath: dir, subscriptions: [], workspaceState: { get: () => stored, async update(_, value) { stored = value; } } };
	const module = { exports: {} };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module, __dirname: dir, clearTimeout, process: { env: {} }, setTimeout: clock?.setTimeout ?? setTimeout,
		require: id => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker: fake ? FakeWorker : Worker } : require(id),
	});
	module.exports.activate(context);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	const agent = async request => plain(await registrations.get('_isle.databases.agent')(request));
	return {
		agent, messages, prompts, catalogs, registrations,
		stored: () => stored,
		panels: () => panels,
		workers: () => FakeWorker.all,
		untrust: () => { trusted = false; return registrations.get('_isle.databases.checkTrust')(); },
		open: () => registrations.get('rscode.databases.open')(),
		panel: message => receive(message),
		close: () => dispose(),
		last: type => messages.findLast(m => m.type === type),
	};
}

const server = (id, extra) => ({ id, name: id, engine: 'postgres', host: 'db.internal', port: 5432, user: 'reporter', database: id, ...extra });

function database(t, name, sql) {
	const { DatabaseSync } = require('node:sqlite');
	const dir = mkdtempSync(path.join(tmpdir(), 'isle-sessions-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, name + '.db');
	const db = new DatabaseSync(file);
	db.exec(sql);
	db.close();
	return { id: name, name, engine: 'sqlite', path: file };
}

test('connect opens a saved profile without any panel and returns the live source again', async t => {
	const profiles = [database(t, 'shop', 'create table t (a)'), database(t, 'crm', 'create table u (b)')];
	const { agent, panels, prompts } = host(t, { saved: profiles });
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [],
		saved: [{ id: 'shop', name: 'shop', engine: 'sqlite' }, { id: 'crm', name: 'crm', engine: 'sqlite' }] });
	const { source } = await agent({ type: 'connect', saved: 'shop' });
	assert.equal(source.name, 'shop');
	assert.notEqual(source.id, 'shop', 'a source id is new for each login');
	assert.deepEqual(await agent({ type: 'connect', saved: 'shop' }), { source });
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [source], saved: [{ id: 'crm', name: 'crm', engine: 'sqlite' }] });
	assert.match((await agent({ type: 'connect', saved: 'gone' })).error, /no longer exists/);
	assert.equal(panels(), 0);
	assert.equal(prompts.length, 0);
});

test('two connects for one profile share one password input, and dismissing it cancels both', async t => {
	let answer;
	const input = () => new Promise(resolve => { answer = resolve; });
	const { agent, prompts, workers } = host(t, { saved: [server('shop')], fake: true, input });
	const first = agent({ type: 'connect', saved: 'shop' }), second = agent({ type: 'connect', saved: 'shop' });
	await settle();
	assert.deepEqual(prompts, ['Password · shop · db.internal']);
	answer(undefined);
	assert.deepEqual(await Promise.all([first, second]), [{ cancelled: true }, { cancelled: true }]);
	assert.equal(workers().length, 0);
});

test('password inputs for different profiles are asked one at a time, and six sessions are the limit', async t => {
	const answers = [];
	const input = () => new Promise(resolve => answers.push(resolve));
	const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
	const { agent, prompts, workers } = host(t, { saved: names.map(id => server(id)), fake: true, input });
	const waiting = names.slice(0, 6).map(saved => agent({ type: 'connect', saved }));
	await settle();
	assert.equal(prompts.length, 1);
	assert.match((await agent({ type: 'connect', saved: 'g' })).error, /Six connections/);
	for (let i = 0; i < 6; i++) {
		await settle();
		answers[i]('secret');
		await settle();
		workers()[i].emit('message', { items: [] });
	}
	assert.equal((await Promise.all(waiting)).filter(reply => reply.source).length, 6);
	assert.equal((await agent({ type: 'sources' })).sources.length, 6);
});

test('a failed connect tells the agent nothing about the server or the account', async t => {
	const { agent, workers } = host(t, { saved: [server('shop')], fake: true });
	const reply = agent({ type: 'connect', saved: 'shop' });
	await settle();
	workers()[0].emit('message', { error: 'no pg_hba entry for reporter at db.internal', hint: 'x', code: '28000' });
	assert.deepEqual(await reply, { error: 'Could not connect to the database. (28000)', hint: 'Could not connect to the database. (28000)' });
	assert.equal(workers()[0].stopped, true);
	assert.deepEqual((await agent({ type: 'sources' })).sources, []);
});

test('a slow session does not block another, and its late reply carries its own id', async t => {
	const { agent, panel, open, workers, last, messages } = host(t, { saved: [server('slow'), server('fast')], fake: true });
	open();
	const connect = async id => {
		await panel({ type: 'connect', id });
		workers().at(-1).emit('message', { items: [{ name: 't', kind: 'Table' }] });
		await settle();
		return last('catalog').session;
	};
	const slow = await connect('slow');
	await panel({ type: 'query', session: slow, text: 'select 1' });
	await panel({ type: 'home' });
	assert.deepEqual(last('home').sessions.map(s => s.name), ['slow']);
	assert.deepEqual(last('home').profiles.map(p => p.name), ['fast']);
	const fast = await connect('fast');
	assert.notEqual(fast, slow);
	await panel({ type: 'query', session: fast, text: 'select 2' });
	assert.equal(workers()[1].sent.at(-1).text, 'select 2');
	workers()[1].emit('message', { result: { columns: ['fast'], rows: [] } });
	workers()[0].emit('message', { result: { columns: ['slow'], rows: [] } });
	await settle();
	assert.deepEqual(messages.filter(m => m.type === 'result').map(m => [m.session, m.result.columns[0]]), [[fast, 'fast'], [slow, 'slow']]);

	// A dead session leaves the other one alone.
	workers()[0].emit('exit', 1);
	assert.deepEqual(last('sessions').sessions.map(s => s.id), [fast]);
	assert.match(last('sessions').notice, /slow: Database session ended/);
	assert.ok(!workers()[1].stopped);
	// A page that still names the dead one reaches nothing.
	const count = workers()[1].sent.length;
	await panel({ type: 'query', session: slow, text: 'select 3' });
	assert.equal(workers()[1].sent.length, count);
	assert.match((await agent({ type: 'query', source: slow, text: 'select 1' })).error, /no longer connected/);
});

test('a reopened panel gets no reply meant for the page before it, from either session', async t => {
	const { panel, open, close, workers, last, messages } = host(t, { saved: [server('one'), server('two')], fake: true });
	open();
	for (const id of ['one', 'two']) {
		await panel({ type: 'connect', id });
		workers().at(-1).emit('message', { items: [] });
		await settle();
		await panel({ type: 'query', text: 'select 1' });
	}
	close();
	open();
	messages.length = 0;
	await panel({ type: 'ready' });
	assert.equal(last('catalog').busy, true);
	workers()[0].emit('message', { result: { columns: ['secret'], rows: [] } });
	workers()[1].emit('message', { result: { columns: ['secret'], rows: [] } });
	await settle();
	assert.ok(messages.every(m => m.type === 'catalog' || m.type === 'setup'));
});

test('an idle session ends alone, and losing trust ends all of them', async t => {
	const idle = [];
	const clock = { setTimeout: (run, delay, ...args) => delay === 30 * 60 * 1000 ? (idle.push(run), setTimeout(() => {}, 0)) : setTimeout(run, delay, ...args) };
	const { agent, workers, untrust } = host(t, { saved: [server('one'), server('two')], fake: true, clock });
	for (const saved of ['one', 'two']) {
		const reply = agent({ type: 'connect', saved });
		await settle();
		workers().at(-1).emit('message', { items: [] });
		await reply;
	}
	// The newest timer of the first session.
	const first = idle[idle.length / 2 - 1];
	await first();
	assert.deepEqual([workers()[0].stopped, workers()[1].stopped], [true, undefined]);
	await untrust();
	assert.equal(workers()[1].stopped, true);
	assert.deepEqual(await agent({ type: 'sources' }), { sources: [], saved: [] });
});

async function combined(t) {
	const shop = database(t, 'shop', `create table orders (id integer primary key, person integer, total decimal(12,2), placed date);
		insert into orders values (1, 1, 0.10, '2026-01-02'), (2, 1, 0.20, '2026-03-04'), (3, 2, 10.00, '2026-02-01'), (4, 2, 9.50, null)`);
	const crm = database(t, 'crm', `create table people (id integer primary key, name text, code text, big integer);
		insert into people values (1, 'Alice', '007', 9007199254740993), (2, 'Bob', '010', 2)`);
	const api = host(t, { saved: [shop, crm] });
	const orders = (await api.agent({ type: 'connect', saved: 'shop' })).source.id;
	const people = (await api.agent({ type: 'connect', saved: 'crm' })).source.id;
	const inputs = [
		{ name: 'orders', source: orders, text: 'select * from orders' },
		{ name: 'people', source: people, text: 'select * from people' },
	];
	return { ...api, inputs, combine: (text, extra) => api.agent({ type: 'combine', inputs, text, ...extra }) };
}

test('combine joins two sources with numbers that compare and sum as numbers', async t => {
	const { combine, inputs, agent } = await combined(t);
	const reply = await combine(`select p.name, sum(o.total) as total, max(o.total) as top, min(o.placed) as first, p.code, p.big, sum(o.total) / 4 as part
		from orders o join people p on p.id = o.person group by p.id order by total`);
	assert.deepEqual(reply.columns.map(c => c.name), ['name', 'total', 'top', 'first', 'code', 'big', 'part']);
	assert.deepEqual(reply.rows, [
		['Alice', '0.3', '0.2', '2026-01-02', '007', '9007199254740993', '0.075'],
		['Bob', '19.5', '10', '2026-02-01', '010', '2', '4.875'],
	]);
	assert.deepEqual(reply.inputs, [{ name: 'orders', rows: 4, truncated: false }, { name: 'people', rows: 2, truncated: false }]);
	assert.equal(reply.truncated, false);
	const cut = await combine('select id from orders', { limit: 2 });
	assert.deepEqual([cut.rows.length, cut.truncated], [2, true]);
	// Two inputs of one source run one after the other.
	const same = await agent({ type: 'combine', text: 'select (select count(*) from a) + (select count(*) from b) as n',
		inputs: [{ ...inputs[0], name: 'a' }, { ...inputs[0], name: 'b' }] });
	assert.deepEqual(same.rows, [['8']]);
});

test('combine refuses writes and names the input that failed', async t => {
	const { combine, inputs, agent, combine: run } = await combined(t);
	for (const text of ['delete from orders', 'attach database \'x\' as y', 'pragma table_info(orders)', 'select 1; drop table orders']) {
		assert.ok((await run(text)).error, text);
	}
	const broken = [inputs[0], { ...inputs[1], text: 'select missing from people' }];
	const reply = await agent({ type: 'combine', inputs: broken, text: 'select 1' });
	assert.match(reply.error, /^people: .*no such column: missing/);
	assert.match(reply.hint, /^people: /);
	const write = await agent({ type: 'check', inputs: [inputs[0], { ...inputs[1], text: 'delete from people' }], text: 'select 1' });
	assert.match(write.error, /^people: Only a read query/);
	assert.deepEqual(await agent({ type: 'check', inputs, text: 'select 1' }), {});
	assert.match((await agent({ type: 'check', inputs: [inputs[0]], text: 'select 1' })).error, /2 to 6/);
	assert.match((await agent({ type: 'check', inputs: [inputs[0], { ...inputs[1], name: 'ORDERS' }], text: 'select 1' })).error, /Two inputs/);
	assert.match((await combine('select nope from people')).hint, /no such column: nope/);
	const read = await combine("select json_extract('{}', name) from people");
	assert.equal(read.hint, 'The query over the inputs failed.');
	// Without bulk access an agent cannot ask for more than the display limit.
	assert.equal((await agent({ type: 'rows', source: inputs[0].source, text: 'select 1' })).error, 'Unknown request.');
});

const endless = 'with recursive r(x) as (select 1 union all select x + 1 from r) select count(*) from r';

test('cancel and disconnect stop a combine and its processes', async t => {
	const { combine, inputs, agent, open, panel } = await combined(t);
	const loading = combine(endless, { id: 'one' });
	await new Promise(resolve => setTimeout(resolve, 300));
	assert.deepEqual(await agent({ type: 'cancel', id: 'one' }), {});
	assert.deepEqual(await loading, { error: 'Cancelled.', hint: 'Cancelled.' });
	const fetching = agent({ type: 'combine', id: 'two', text: 'select 1', inputs: [{ ...inputs[0], text: endless }, inputs[1]] });
	await new Promise(resolve => setTimeout(resolve, 100));
	open();
	await panel({ type: 'disconnect', session: inputs[0].source });
	assert.match((await fetching).error, /^orders: .*disconnected/);
	const { execFileSync } = require('node:child_process');
	await new Promise(resolve => setTimeout(resolve, 200));
	const running = execFileSync('ps', ['-Ao', 'ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n')
		.filter(line => Number.parseInt(line, 10) === process.pid && /load\.js|--sqlite/.test(line));
	assert.deepEqual(running, []);
});

test('50,000 rows are combined in full and quickly, one more is reported', async t => {
	const numbers = 'with recursive r(x) as (select 1 union all select x + 1 from r where x < 50001) select x as id, \'name \' || x as name, x * 0.01 as cents from r';
	const { agent, inputs } = await combined(t);
	const start = Date.now();
	const reply = await agent({ type: 'combine', text: 'select (select count(*) from a) as n, (select sum(cents) from a) as total',
		inputs: [{ ...inputs[0], name: 'a', text: numbers }, inputs[1]] });
	const elapsed = Date.now() - start;
	assert.deepEqual(reply.rows, [['50000', '12500250']]);
	assert.deepEqual(reply.inputs[0], { name: 'a', rows: 50000, truncated: true });
	assert.ok(elapsed < 5000, elapsed + ' ms');
	t.diagnostic('50,000 rows: ' + elapsed + ' ms');
});

test('the byte budget holds across the inputs', async t => {
	const wide = 'with recursive r(x) as (select 1 union all select x + 1 from r where x < 20) select x, hex(zeroblob(524288)) as v from r';
	const { agent, inputs } = await combined(t);
	const reply = await agent({ type: 'combine', text: 'select length(v) from a limit 1',
		inputs: [{ ...inputs[0], name: 'a', text: wide }, { ...inputs[0], name: 'b', text: wide }] });
	assert.deepEqual(reply.rows, [['1048576']], 'a long value is not cut');
	assert.deepEqual(reply.inputs.map(i => [i.rows, i.truncated]), [[20, false], [11, true]]);
});

test('duplicate and empty column names become distinct, unless the query needs the duplicate', t => {
	const { create } = require('../combine');
	const session = () => ({ loaded: true, touch() {}, profile: { engine: 'postgres' }, agent: () => ({
		handle: async () => ({}),
		rows: async () => ({ columns: [{ name: 'id', type: 'int4' }, { name: 'id', type: 'int4' }, { name: '', type: 'bool' }],
			rows: [['1', '2', 'true']], truncated: false }),
	}) });
	const inputs = [{ name: 'a', source: 's', text: 'select 1' }, { name: 'b', source: 's', text: 'select 1' }];
	const combine = create({ session });
	return Promise.all([
		combine.run({ inputs, text: 'select * from a' }).then(reply => {
			assert.deepEqual(reply.columns.map(c => c.name), ['id', 'id_2', 'column_3']);
			assert.deepEqual(reply.rows, [['1', '2', '1']]);
		}),
		combine.run({ inputs, text: 'select id from a' }).then(reply => assert.match(reply.error, /a: two columns are named id/)),
	]);
});

test('two Ozma instances route realtime to the owner of the view and share tokens of the last used one', async t => {
	const registrations = new Map(), calls = [], messages = [], catalogs = [];
	let receive;
	FakeWorker.all = [];
	const vscode = {
		ViewColumn: { Active: 1 },
		env: { language: 'en' },
		workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		window: {
			showInputBox: async () => 'token', showErrorMessage() {},
			createWebviewPanel: () => ({ reveal() {}, onDidDispose() {}, webview: {
				postMessage(message) { messages.push(plain(message)); }, onDidReceiveMessage(callback) { receive = callback; } } }),
		},
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async executeCommand(name, data) {
				if (name !== '_isle.ozma.userView') return name === '_isle.databases.workspaceTrusted' ? true : undefined;
				calls.push(data);
				if (data.open) return { type: 'load' };
				if (data.disconnect) return true;
			},
		},
	};
	require('./documents').withDocuments(vscode, vscode.workspace.textDocuments);
	const dir = path.resolve(__dirname, '..');
	const context = { extensionPath: path.join(dir, '../ozma'), subscriptions: [], workspaceState: { get: () => [], async update() {} } };
	const module = { exports: {} };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module, __dirname: dir, setTimeout, clearTimeout, process: { env: {} },
		require: id => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker: FakeWorker }
			: id.endsWith('tokens.js') ? { register: () => items => catalogs.push(items.map(i => i.name)) } : require(id),
	});
	module.exports.activate(context, true);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	registrations.get('rscode.ozma.open')();
	const ids = [];
	for (const name of ['first', 'second']) {
		await receive({ type: 'home' });
		await receive({ type: 'connect', profile: { engine: 'ozma', host: name } });
		FakeWorker.all.at(-1).emit('message', { items: [{ kind: 'View', schema: 'crm', name }] });
		await settle();
		ids.push(messages.at(-1).session);
		await receive({ type: 'crm', index: 0, argumentsText: '{}' });
	}
	assert.deepEqual(catalogs, [['first'], ['second']]);
	await receive({ type: 'switch', session: ids[0], cached: true });
	assert.deepEqual(catalogs.at(-1), ['first']);
	const [one, two] = calls.filter(data => data.open);
	const token = require('node:crypto').randomUUID();
	await registrations.get('_isle.ozma.watch')(two.routingKey, [token]);
	assert.equal(FakeWorker.all[1].sent.at(-1).type, 'watch');
	assert.ok(!FakeWorker.all[0].sent.some(message => message.type === 'watch'));
	// Disconnecting one asks only about its own tabs, and the other keeps the tokens.
	await receive({ type: 'disconnect', session: ids[0] });
	assert.deepEqual(plain(calls.findLast(data => data.disconnect).sessions), [one.session]);
	assert.deepEqual([FakeWorker.all[0].stopped, FakeWorker.all[1].stopped], [true, undefined]);
	assert.deepEqual(catalogs.at(-1), ['second']);
});

test('a long or comment-heavy query is checked at once, and an oversized one is refused', async t => {
	const { agent, inputs } = await combined(t);
	const check = text => agent({ type: 'check', inputs, text });
	const start = Date.now();
	assert.match((await check('/**/'.repeat(5000) + ' delete from orders')).error, /Only a read query/);
	assert.match((await check('--\n'.repeat(5000) + '(pragma)')).error, /Only a read query/);
	assert.match((await check('explain select 1')).error, /Only a SELECT/);
	assert.deepEqual(await check('/* a */ -- b\n ((select 1))'), {});
	assert.ok(Date.now() - start < 2000);
	const long = 'select 1 ' + ' '.repeat(64 << 10);
	assert.match((await check(long)).error, /64 KiB/);
	assert.match((await agent({ type: 'query', source: inputs[0].source, text: long })).error, /64 KiB/);
	assert.match((await agent({ type: 'check', source: inputs[0].source, text: long })).error, /64 KiB/);
});

test('the production mark is read when it is used, and a forgotten profile is not connected', async t => {
	let answer;
	const input = () => new Promise(resolve => { answer = resolve; });
	const saved = [server('shop'), server('crm')];
	const { agent, workers, stored } = host(t, { saved, fake: true, input });
	const connecting = agent({ type: 'connect', saved: 'shop' });
	await settle();
	saved[0].production = true;
	answer('secret');
	await settle();
	workers()[0].emit('message', { items: [] });
	assert.equal((await connecting).source.production, true);
	// The panel's menu replaces the stored profiles.
	delete stored()[0].production;
	assert.equal((await agent({ type: 'sources' })).sources[0].production, undefined);
	assert.equal((await agent({ type: 'connect', saved: 'shop' })).source.production, undefined);

	const forgotten = agent({ type: 'connect', saved: 'crm' });
	await settle();
	stored().splice(1, 1);
	answer('secret');
	assert.deepEqual(await forgotten, { cancelled: true });
	assert.equal(workers().length, 1);
});
