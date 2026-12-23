'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync, utimesSync, symlinkSync, unlinkSync, renameSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { decode, records, delimiterOf, open, listed, share } = require('../files');
const agentHosts = require('../agent');
const combines = require('../combine');

const parsed = (text, delimiter = ',') => [...records(text, delimiter)];

function folder(t, files) {
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'isle-files-')));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
	return dir;
}

// The tables of the given files, loaded in this process.
function load(t, files) {
	const dir = folder(t, files);
	const { db, names } = open(listed([dir]));
	t.after(() => db.close());
	const all = sql => {
		const statement = db.prepare(sql);
		// Bun already reads big integers, as the database was opened.
		statement.setReadBigInts?.(true);
		return statement.all().map(row => Object.fromEntries(Object.entries(row)
			.map(([key, value]) => [key, typeof value === 'bigint' ? Number.isSafeInteger(Number(value)) ? Number(value) : String(value) : value])));
	};
	const types = table => all('select name, type from pragma_table_info(\'' + table + '\')').map(c => c.name + ' ' + c.type);
	return { db, names, all, types };
}

test('RFC 4180: quotes, doubled quotes, delimiters and line breaks inside fields, CRLF and LF', () => {
	const cases = [
		['aaa,bbb,ccc\r\nzzz,yyy,xxx\r\n', [['aaa', 'bbb', 'ccc'], ['zzz', 'yyy', 'xxx']]],
		['aaa,bbb,ccc\nzzz,yyy,xxx', [['aaa', 'bbb', 'ccc'], ['zzz', 'yyy', 'xxx']]],
		['"aaa","bbb","ccc"\r\nzzz,yyy,xxx', [['aaa', 'bbb', 'ccc'], ['zzz', 'yyy', 'xxx']]],
		['"aaa","b\r\nbb","ccc"\r\nz,y,x\r\n', [['aaa', 'b\r\nbb', 'ccc'], ['z', 'y', 'x']]],
		['"aaa","b""bb","ccc"', [['aaa', 'b"bb', 'ccc']]],
		['a,"b,c",\r\n,,\r\n', [['a', 'b,c', ''], ['', '', '']]],
		['"",a\r\n', [['', 'a']]],
		['a,"x"\n', [['a', 'x']]],
	];
	for (const [text, expected] of cases) assert.deepEqual(parsed(text), expected, JSON.stringify(text));
});

test('dirty files: blank lines, stray quotes, text after a quote, old Mac line ends and ragged rows', () => {
	assert.deepEqual(parsed('a,b\n\n5" pipe,2\n"x"y,3\n\n'), [['a', 'b'], ['5" pipe', '2'], ['xy', '3']]);
	assert.deepEqual(parsed('a,b\r1,2\r'), [['a', 'b'], ['1', '2']]);
	assert.throws(() => parsed('a,b\n"open,1\n2,3\n'), /quote opened in record 2 is never closed/);
});

test('the delimiter is found beside quoted text that holds others', () => {
	assert.equal(delimiterOf('a;b;c\n1;"x,y,z";3\n4;"q,w";6\n'), ';');
	assert.equal(delimiterOf('a\tb\n1,5\t2\n'), '\t');
	assert.equal(delimiterOf('a|b\n1|2\n'), '|');
	assert.equal(delimiterOf('only\none\n'), ',');
});

test('encodings: BOM, UTF-16 with and without a mark, Windows-1251 and 1252', () => {
	const text = 'name,city\nAnn,Zürich\n';
	assert.equal(decode(Buffer.from('\ufeff' + text)), text);
	assert.equal(decode(Buffer.from('\ufeff' + text, 'utf16le')), text);
	assert.equal(decode(Buffer.from('\ufeff' + text, 'utf16le').swap16()), text);
	assert.equal(decode(Buffer.from(text, 'utf16le')), text);
	assert.equal(decode(Buffer.from(text)), text);
	assert.equal(decode(Buffer.from('Müller, café, 5 \x80', 'latin1')), 'Müller, café, 5 €');
	// "Привет, мир" in Windows-1251.
	assert.equal(decode(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x2c, 0x20, 0xec, 0xe8, 0xf0])), 'Привет, мир');
});

test('types: leading zeros and long numbers stay exact, dates stay text, a decimal comma only when certain', t => {
	const { all, types } = load(t, {
		'a.csv': 'zip,id,total,day,mixed,empty\n007,9007199254740993,1.5,2026-01-02,1,\n010,2,2,2026-02-03,x,\n',
		'eu.csv': 'price;thousands\n1,5;1,234\n20,25;5,000\n;\n',
		'us.csv': 'n,a\n"1,5",x\n',
	});
	assert.deepEqual(types('a'), ['zip TEXT', 'id INTEGER', 'total REAL', 'day TEXT', 'mixed TEXT', 'empty TEXT']);
	assert.deepEqual(all('select zip, id, total, day, empty from a limit 1'),
		[{ zip: '007', id: '9007199254740993', total: 1.5, day: '2026-01-02', empty: null }]);
	assert.deepEqual(types('eu'), ['price REAL', 'thousands TEXT']);
	assert.deepEqual(all('select sum(price) as s from eu'), [{ s: 21.75 }]);
	assert.deepEqual(types('us'), ['n TEXT', 'a TEXT']);
});

test('a value past the sample that does not fit turns the column into text, a longer row adds one', t => {
	const rows = Array.from({ length: 3000 }, (_, i) => i + ',' + i).join('\n');
	const { all, types } = load(t, { 'late.csv': 'a,b\n' + rows + '\nn/a,5\n1,2,extra\n3,4,,,\n' });
	assert.deepEqual(types('late'), ['a TEXT', 'b INTEGER', 'column_3 TEXT']);
	assert.deepEqual(all('select count(*) as n, count(column_3) as extra from late'), [{ n: 3003, extra: 1 }]);
	assert.deepEqual(all('select a from late where a = \'n/a\''), [{ a: 'n/a' }]);
});

test('headers: detected, years allowed, made unique, and absent ones numbered', t => {
	const { all, types } = load(t, {
		'dup.csv': 'id,ID,,name\n1,2,3,x\n',
		'bare.csv': '1,2026-01-01,a\n2,2026-01-02,b\n',
		'pivot.csv': 'region,2025,2026\nnorth,10,12\n',
		'hint.csv': 'sep=;\nx;y\n1;2\n',
		'none.csv': '',
	});
	assert.deepEqual(types('dup'), ['id INTEGER', 'ID_2 INTEGER', 'column_3 INTEGER', 'name TEXT']);
	assert.deepEqual(types('bare'), ['column_1 INTEGER', 'column_2 TEXT', 'column_3 TEXT']);
	assert.equal(all('select count(*) as n from bare')[0].n, 2);
	assert.deepEqual(types('pivot'), ['region TEXT', '2025 INTEGER', '2026 INTEGER']);
	assert.deepEqual(all('select * from hint'), [{ x: 1, y: 2 }]);
	assert.deepEqual(types('none'), ['column_1 TEXT']);
});

test('JSON and NDJSON: keys in order, nested values as JSON text, big ids, a half-written last line', t => {
	const { names, all, types } = load(t, {
		'users.json': '[{"id":1,"ok":true,"tags":["a"]},{"id":12345678901234567890,"name":"Bo","ok":false,"Name":2.5}]',
		'2026 app-log.ndjson': '{"level":"info","ms":3}\n\n{"level":"warn","ms":4.5,"ctx":{"a":1}}\n{"level":"er',
		'lines.json': '{"a":1}\n{"a":2}\n',
	});
	assert.deepEqual(names, ['t_2026_app_log', 'lines', 'users']);
	assert.deepEqual(types('users'), ['id TEXT', 'ok INTEGER', 'tags TEXT', 'name TEXT', 'Name_2 REAL']);
	assert.equal(all('select tags from users limit 1')[0].tags, '["a"]');
	if (process.versions.bun || Number(process.versions.node.split('.')[0]) >= 22) {
		assert.equal(all('select id from users where name = \'Bo\'')[0].id, '12345678901234567890');
	}
	assert.deepEqual(all('select sum(ms) as ms, count(ctx) as ctx from t_2026_app_log'), [{ ms: 7.5, ctx: 1 }]);
	assert.equal(all('select count(*) as n from lines')[0].n, 2);
});

test('errors never quote the file, and limits are explained', t => {
	const failing = files => assert.throws(() => open(listed([folder(t, files)])), error => error.safe && !/secret/.test(error.message));
	failing({ 'a.json': '[{"a": secret}]' });
	failing({ 'a.json': '{"secret":1}' });
	failing({ 'a.ndjson': '{"a":1}\nsecret\n{"a":2}\n' });
	failing({ 'a.csv': 'a\n"secret\n' });
	const dir = folder(t, { 'big.csv': '' });
	require('node:fs').truncateSync(path.join(dir, 'big.csv'), 201 << 20);
	assert.throws(() => listed([dir]), /201 MB\. A source reads up to 200 MB/);
	assert.throws(() => listed([folder(t, { 'a.txt': 'x' })]), /No CSV/);
});

test('a folder gives its own files and no links', t => {
	const outside = folder(t, { 'out.csv': 'a\n1\n' });
	const dir = folder(t, { 'in.csv': 'a\n1\n', '.hidden.csv': 'a\n' });
	symlinkSync(path.join(outside, 'out.csv'), path.join(dir, 'link.csv'));
	assert.deepEqual(listed([dir]).map(f => path.basename(f.file)), ['in.csv']);
});

let logins = 0;
const profile = paths => ({ id: 'files-' + ++logins, engine: 'files', name: 'data', paths });

test('the process loads once, reloads a changed file, stays read only and survives a cancel', async t => {
	const dir = folder(t, { 'orders.csv': 'id,total\n1,10\n' });
	const file = path.join(dir, 'orders.csv');
	const source = share(profile([file]));
	t.after(() => source.close());
	const total = async () => (await source.query({ text: 'select sum(total) from orders', limit: 10 })).rows[0][0];
	assert.deepEqual(await source.catalog(), [{ name: 'orders', kind: 'Table' }]);
	assert.equal(String(await total()), '10');
	assert.deepEqual((await source.describe({ name: 'orders' })).map(c => c.name + ' ' + c.type), ['id INTEGER', 'total INTEGER']);
	writeFileSync(file, 'id,total\n1,10\n2,5\n');
	utimesSync(file, new Date(), new Date(Date.now() + 2000));
	assert.equal(String(await total()), '15');
	for (const text of ['delete from orders', 'pragma query_only = 0', "attach '" + path.join(dir, 'x.db') + "' as x", "vacuum into '" + path.join(dir, 'y') + "'"]) {
		await assert.rejects(source.query({ text, limit: 10 }), /Files are read only/);
	}
	assert.equal(require('node:fs').readdirSync(dir).join(), 'orders.csv');
	const endless = source.query({ text: 'with recursive n(x) as (select 1 union all select x + 1 from n) select count(*) from n', limit: 1 });
	setTimeout(() => source.cancel(), 500);
	await assert.rejects(endless, /Cancelled/);
	assert.equal(String(await total()), '15');
});

test('an agent combines files with a SQLite database', async t => {
	const dir = folder(t, { 'payments.csv': 'customer,amount\n1,7.5\n2,3\n1,0.5\n' });
	const { DatabaseSync } = require('node:sqlite');
	const db = new DatabaseSync(path.join(dir, 'shop.db'));
	db.exec("create table customers (id integer primary key, name text); insert into customers values (1, 'Ann'), (2, 'Bo')");
	db.close();
	const profiles = [profile([path.join(dir, 'payments.csv')]), { id: 's', engine: 'sqlite', name: 'shop', path: path.join(dir, 'shop.db') }];
	const sessions = new Map(profiles.map(p => {
		const agent = agentHosts.create({ profile: p, display: r => ({ columns: r.columns, rows: r.rows.map(row => row.map(String)) }) });
		let n = 0;
		const call = async (type, request) => (await agent.handle({ agentId: ++n, request: { ...request, type } }));
		t.after(() => agent.close());
		return [p.id, {
			loaded: true, profile: p, touch() {},
			agent: () => ({ handle: request => request.type === 'check' ? Promise.resolve({}) : call(request.type, request), rows: request => call('rows', request) }),
		}];
	}));
	const reply = await combines.create({ session: id => sessions.get(id) }).run({
		inputs: [
			{ name: 'paid', source: profiles[0].id, text: 'select customer, sum(amount) as amount from payments group by customer' },
			{ name: 'people', source: 's', text: 'select id, name from customers' },
		],
		text: 'select name, amount from people join paid on paid.customer = people.id order by name',
	});
	assert.deepEqual(reply.rows, [['Ann', '8'], ['Bo', '3']], reply.error);
});

test('a 100 MB file loads within the time of a request and answers again from memory', async t => {
	const lines = ['id,customer,city,total,created,note'];
	for (let i = 0, size = 0; size < 100 << 20; i++) {
		const line = i + ',customer ' + (i % 5000) + ',"Springfield, North",' + (i % 997) + '.25,2026-03-' + (10 + i % 19) + ',' + 'x'.repeat(20);
		lines.push(line);
		size += line.length + 1;
	}
	const dir = folder(t, { 'big.csv': lines.join('\n') });
	const source = share(profile([path.join(dir, 'big.csv')]));
	t.after(() => source.close());
	const count = () => source.query({ text: 'select count(*) from big', limit: 1 });
	const start = Date.now();
	assert.equal(String((await count()).rows[0][0]), String(lines.length - 1));
	const loaded = Date.now() - start;
	await count();
	const again = Date.now() - start - loaded;
	t.diagnostic('loaded ' + (lines.length - 1) + ' rows in ' + loaded + ' ms, asked again in ' + again + ' ms');
	// The panel and the agent give a request 45 s.
	assert.ok(loaded < 30000, loaded + ' ms');
	assert.ok(again < 2000, again + ' ms');
});

// The real extension and worker; only the VS Code host is a fake.
function editor(t, root, store, answer) {
	const registrations = new Map(), offers = [];
	let receive, shown;
	const catalog = new Promise(resolve => { shown = resolve; });
	const vscode = {
		ViewColumn: { Active: 1 },
		workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [{ uri: { fsPath: root } }],
			getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		extensions: { getExtension: () => undefined },
		window: {
			showErrorMessage() {},
			async showInformationMessage(message, action) { offers.push(message); return answer && action; },
			createWebviewPanel: () => ({
				reveal() {}, onDidDispose() {}, dispose() {},
				webview: {
					postMessage(message) { if (message.type === 'catalog') shown(message); },
					onDidReceiveMessage(callback) { receive = callback; },
				},
			}),
		},
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			// As in the app, where activation is still asking about trust when the command runs.
			async getCommands() { return ['_isle.databases.workspaceTrusted']; },
			async executeCommand() { return true; },
		},
	};
	const extensionPath = path.resolve(__dirname, '..');
	const context = { extensionPath, subscriptions: [], workspaceState: {
		get: (key, fallback) => store.get(key) ?? fallback,
		async update(key, value) { store.set(key, JSON.parse(JSON.stringify(value))); },
	} };
	const module = { exports: {} };
	require('node:vm').runInNewContext(require('node:fs').readFileSync(path.join(extensionPath, 'extension.js'), 'utf8'), {
		module, __dirname: extensionPath, setTimeout, clearTimeout, process: { env: {} },
		require: id => id === 'vscode' ? vscode : require(id),
	});
	module.exports.activate(context);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	const agent = async request => JSON.parse(JSON.stringify(await registrations.get('_isle.databases.agent')(request)));
	return {
		agent, offers, catalog,
		async openData(file) {
			registrations.get('rscode.databases.openData')({ scheme: 'file', fsPath: file });
			while (!receive) await new Promise(setImmediate);
			await receive({ type: 'ready' });
			return catalog;
		},
	};
}

test('Open as Data names the source after the files, tells an agent it is SQLite and offers to save it once', async t => {
	const dir = folder(t, { 'sales.csv': 'a\n1\n' });
	const file = path.join(dir, 'sales.csv'), store = new Map();
	const first = editor(t, dir, store, true);
	const message = await first.openData(file);
	assert.equal(message.engine, 'files');
	assert.deepEqual(JSON.parse(JSON.stringify(message.items)), [{ name: 'sales', kind: 'Table' }]);
	const { sources } = await first.agent({ type: 'sources' });
	assert.equal(sources.length, 1);
	assert.equal(sources[0].name + ' ' + sources[0].engine, 'sales.csv sqlite');
	const reply = await first.agent({ type: 'query', source: sources[0].id, text: 'select a from sales', limit: 5 });
	assert.equal(reply.rows[0][0], '1', reply.error);
	while (!store.get('connections')) await new Promise(setImmediate);
	assert.equal(first.offers.length, 1);
	assert.deepEqual(store.get('connections').map(p => p.paths), [['sales.csv']]);

	// The project moved: the saved source is found and connects again.
	const moved = folder(t, { 'sales.csv': 'a\n2\n' });
	const second = editor(t, moved, store, true);
	const { saved } = await second.agent({ type: 'sources' });
	assert.equal(saved[0].name + ' ' + saved[0].engine, 'sales.csv sqlite');
	const { source } = await second.agent({ type: 'connect', saved: saved[0].id });
	assert.equal((await second.agent({ type: 'query', source: source.id, text: 'select a from sales', limit: 5 })).rows[0][0], '2');
	assert.equal(second.offers.length, 0);
});

test('a dismissed offer is not repeated, and a file outside the project keeps its whole path', async t => {
	const dir = folder(t, { 'sales.csv': 'a\n1\n' }), elsewhere = folder(t, {});
	const file = path.join(dir, 'sales.csv'), store = new Map();
	const first = editor(t, elsewhere, store, false);
	await first.openData(file);
	while (!first.offers.length) await new Promise(setImmediate);
	assert.equal(store.get('connections'), undefined);
	const second = editor(t, elsewhere, store, true);
	await second.openData(file);
	await second.agent({ type: 'sources' });
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(second.offers.length, 0);
});

test('a load error reaches the user whole and a provider without the file or its content', async t => {
	const dir = folder(t, { 'payroll.json': '[{"a":1}]' });
	const file = path.join(dir, 'payroll.json');
	const agent = agentHosts.create({ profile: profile([file]), display: r => r });
	t.after(() => agent.close());
	const ask = request => agent.handle({ agentId: 1, request });
	writeFileSync(file, '[{"a": secret}]');
	for (const request of [{ type: 'rows', text: 'select a from payroll' }, { type: 'describe', items: [{ name: 'payroll' }] },
		{ type: 'query', text: 'select a from payroll', limit: 1 }]) {
		const reply = await ask(request);
		assert.equal(reply.error, 'payroll.json: the file is not valid JSON.');
		assert.equal(reply.hint, 'The files could not be loaded.');
	}
});

test('a file or folder swapped for a link between loads is not followed', async t => {
	const outside = folder(t, { 'secret.csv': 'a\nsecret\n' });
	const dir = folder(t, { 'one.csv': 'a\n1\n', 'two.csv': 'a\n2\n' });
	const file = path.join(dir, 'one.csv');
	const single = share(profile([file])), both = share(profile([dir]));
	t.after(() => (single.close(), both.close()));
	const ask = source => source.query({ text: 'select a from one', limit: 5 });
	await ask(single);
	await ask(both);
	unlinkSync(file);
	symlinkSync(path.join(outside, 'secret.csv'), file);
	await assert.rejects(ask(single), /is now a link/);
	await assert.rejects(ask(both), /no such table: one/);
	assert.deepEqual(await both.catalog(), [{ name: 'two', kind: 'Table' }]);
	// The folder above the file is replaced by a link to another one.
	const moved = path.join(outside, 'moved');
	renameSync(dir, moved);
	symlinkSync(moved, dir);
	await assert.rejects(both.catalog(), /is now a link/);
});

test('a request after a cancelled slow one gets its own reply', async t => {
	const dir = folder(t, { 'n.csv': 'a\n1\n' });
	const login = profile([dir]);
	const panel = share(login), agent = share(login);
	t.after(() => (panel.close(), agent.close()));
	await agent.catalog();
	for (const delay of [0, 1, 5, 200]) {
		const slow = agent.query({ text: 'with recursive c(x) as (select 1 union all select x + 1 from c limit ' + (delay === 200 ? -1 : 300000) + ') select count(*) as private from c', limit: 1 });
		const next = panel.query({ text: "select 'public' as mine from n", limit: 1 });
		await new Promise(resolve => setTimeout(resolve, delay));
		agent.cancel();
		const [first, second] = await Promise.allSettled([slow, next]);
		if (first.status === 'rejected') assert.match(first.reason.message, /Cancelled/);
		assert.deepEqual(second.value?.rows, [['public']], second.reason?.message);
		assert.equal(second.value.columns[0].name, 'mine');
	}
});

test('a query over files has a plan, and only a bare query gets one', async t => {
	const agent = agentHosts.create({ profile: profile([folder(t, { 'orders.csv': 'id,total\n1,5\n' })]), display: r => r });
	t.after(() => agent.close());
	const explain = text => agent.handle({ agentId: 1, request: { type: 'explain', text, tables: [{ name: 'orders' }] } });
	const reply = await explain('select total from orders where id = 1');
	assert.deepEqual([reply.plan, reply.tables], ['SCAN orders', [{ name: 'orders', indexes: [] }]]);
	assert.match((await explain('explain select 1')).error, /without EXPLAIN/);
	assert.match((await explain('drop table orders')).error, /Only a read query/);
});
