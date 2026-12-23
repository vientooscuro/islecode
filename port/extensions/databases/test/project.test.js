'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { Worker } = require('node:worker_threads');
const { runInNewContext } = require('node:vm');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { statementAt } = require('../readonly');
const { addressOf, create: vaultOf, pack } = require('../vault');
const { scrub } = require('../shared');

const { withDocuments } = require('./documents');
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };
const plain = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
async function until(ready) {
	for (let i = 0; i < 400; i++) {
		const found = await ready();
		if (found) return found;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.fail('timed out');
}

class FakeWorker extends EventEmitter {
	static all = [];
	sent = [];
	constructor(_, options) { super(); this.data = options.workerData; FakeWorker.all.push(this); }
	postMessage(message) { this.sent.push(message); }
	terminate() { this.stopped = true; }
}

function folder(t, connections, text) {
	const dir = mkdtempSync(path.join(tmpdir(), 'isle-project-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, '.islecode'));
	writeFileSync(path.join(dir, '.islecode', 'database.json'), text ?? JSON.stringify({ version: 1, connections }));
	return dir;
}

function shop(dir, sql = "create table people (id integer primary key, name text not null); create table orders (id integer primary key, person integer references people(id)); insert into people values (1, 'Ann'), (2, 'Bo')") {
	const { DatabaseSync } = require('node:sqlite');
	const file = path.join(dir, 'shop.db');
	const db = new DatabaseSync(file);
	db.exec(sql);
	db.close();
	return { id: 'shop', name: 'Shop', engine: 'sqlite', path: file };
}

const file = dir => JSON.parse(readFileSync(path.join(dir, '.islecode', 'database.json'), 'utf8'));

const connectionsOf = dir => { try { return file(dir).connections ?? []; } catch { return []; } };
const vaultOn = secrets => vaultOf({ get: async key => secrets.get(key), store: async (key, value) => void secrets.set(key, value), delete: async key => void secrets.delete(key) }, 'here');

// The extension in a project folder, over real workers unless `fake` is set.
function host(t, dir, { fake = false, input = () => 'secret', secrets = new Map(), answer = () => undefined, memento = new Map(), used = true, ozma } = {}) {
	// The person connected these before, unless the test is about the first time.
	if (used) memento.set('approvedConnections', connectionsOf(dir).map(profile => addressOf(profile))).set('passwordScope', 'here');
	const commands = new Map(), panels = [], prompts = [], questions = [], errors = [], offered = [], shown = [], documents = [], tickets = new Map(), views = [], asked = [];
	let provider;
	FakeWorker.all = [];
	class Emitter { listeners = []; event = listener => { this.listeners.push(listener); }; fire(value) { this.listeners.forEach(listener => listener(value)); } }
	const vscode = {
		EventEmitter: Emitter, ThemeIcon: class { constructor(id) { this.id = id; } },
		TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, ViewColumn: { Active: 1, Beside: 2 },
		Uri: { file: fsPath => ({ fsPath, scheme: 'file', toString: () => 'file://' + fsPath }) },
		env: { language: 'en', clipboard: { async writeText() {} } },
		workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: dir } }], textDocuments: documents,
			getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {},
		},
		extensions: { getExtension: id => id === 'rscode.ozma' && ozma ? { extensionPath: path.resolve(__dirname, '../../ozma') } : undefined },
		languages: { registerDocumentSemanticTokensProvider() { return { dispose() {} }; }, registerCompletionItemProvider() { return { dispose() {} }; } }, SemanticTokensLegend: class {},
		window: {
			showInputBox: async options => { prompts.push(options.prompt); return input(prompts.length); },
			showWarningMessage: async (message, options) => { questions.push({ message, ...options }); return answer(); },
			showErrorMessage(message) { errors.push(message); }, showInformationMessage() {},
			async showTextDocument(target) { shown.push(target); },
			createTreeView(id, options) { provider = options.treeDataProvider; return { dispose() {} }; },
			createWebviewPanel(type, title) {
				const panel = { type, title, active: true, messages: [], reveals: 0, reveal() { panel.reveals++; },
					onDidDispose(callback) { panel.closed = callback; }, onDidChangeViewState(callback) { panel.changed = callback; },
					dispose() { panel.disposed = true; panel.closed?.(); },
					webview: { postMessage(message) { panel.messages.push(plain(message)); }, onDidReceiveMessage(callback) { panel.receive = callback; } } };
				panels.push(panel);
				return panel;
			},
		},
		commands: {
			registerCommand(name, fn) { commands.set(name, fn); },
			async executeCommand(name, value) {
				if (name === '_isle.databases.workspaceTrusted') return true;
				if (name === '_isle.agents.projectSources') offered.push(plain(value.sources));
				if (name === '_isle.ozma.userView') { views.push(plain(value)); return new Promise(() => {}); }
				if (name === '_isle.agents.askData') asked.push(plain(value));
				if (name === '_isle.agents.takeChange') { const change = tickets.get(value); tickets.delete(value); return change ?? null; }
			},
		},
	};
	const { providers, restore } = withDocuments(vscode, documents);
	const root = path.resolve(__dirname, '..');
	const context = { extensionPath: root, subscriptions: [],
		workspaceState: { get: (key, fallback) => memento.get(key) ?? fallback, async update(key, value) { memento.set(key, value); } },
		secrets: { get: async key => secrets.get(key), store: async (key, value) => void secrets.set(key, value), delete: async key => void secrets.delete(key) } };
	const module = { exports: {} };
	runInNewContext(readFileSync(path.join(root, 'extension.js'), 'utf8'), {
		module, __dirname: root, clearTimeout, setTimeout, process: { env: {} }, Buffer,
		require: id => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker: fake ? FakeWorker : Worker } : require(id),
	});
	module.exports.activate(context);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	const label = node => provider.getTreeItem(node).label;
	return {
		vscode, providers, restore, tickets, views, asked, panels, prompts, questions, errors, offered, secrets, shown, documents, memento,
		workers: () => FakeWorker.all,
		run: (name, ...args) => commands.get(name)(...args),
		agent: async request => plain(await commands.get('_isle.databases.agent')(request)),
		row: node => provider.getTreeItem(node),
		rows: async node => [...await provider.getChildren(node)],
		labels: async node => [...await provider.getChildren(node)].map(label),
		last: (panel, type) => panel.messages.findLast(message => message.type === type),
	};
}

const server = extra => ({ id: 'crm', name: 'CRM', engine: 'postgres', tls: true, host: 'db.internal', port: 5432, user: 'reporter', database: 'crm', remember: true, ...extra });

test('a new project asks for its connection, keeps it in the project file without the password and shows its objects', async t => {
	const dir = folder(t, []);
	const it = host(t, dir, { fake: true });
	await settle();
	assert.equal(it.panels.length, 1, 'the connection form shows at once');
	assert.deepEqual(await it.labels(), []);
	it.panels[0].receive({ type: 'ready' });
	const { id, ...input } = server();
	void it.panels[0].receive({ type: 'connect', profile: input, save: false });
	await settle();
	it.workers()[0].emit('message', { items: [{ schema: 'public', name: 'people', kind: 'Table' }] });
	await settle();
	const [saved] = file(dir).connections;
	assert.deepEqual([saved.name, saved.host, saved.remember], ['CRM', 'db.internal', true]);
	assert.ok(!JSON.stringify(file(dir)).includes('secret'));
	assert.deepEqual([...it.secrets.values()], ['secret']);
	assert.ok(![...it.secrets.keys()][0].includes('internal'), 'the name of a secret tells nothing');
	assert.equal(it.panels[0].disposed, true, 'the tree takes over');
	assert.deepEqual(await it.labels(), ['Tables', 'Queries']);
	assert.deepEqual(it.offered.at(-1).map(source => source.name), ['CRM']);
});

test('a project connects on its own with a remembered password, and waits for a click without one', async t => {
	const dir = folder(t, [server()]);
	const secrets = new Map();
	const memento = new Map();
	const first = host(t, dir, { fake: true, secrets, memento, used: false, answer: () => 'Connect' });
	await settle();
	assert.deepEqual([first.workers().length, first.prompts.length], [0, 0]);
	const [offline] = await first.rows();
	assert.equal(first.row(offline).label, 'Connect to CRM');
	assert.match(first.row(offline).description, /db\.internal/, 'the first click sees where it leads');
	const connecting = first.run('rscode.databases.connect', offline);
	await settle();
	assert.match(first.questions[0].detail, /db\.internal:5432\/crm\nUser: reporter/);
	assert.equal(first.row((await first.rows())[0]).description, 'Connecting…');
	first.workers()[0].emit('message', { items: [] });
	await connecting;
	await settle();
	const second = host(t, dir, { fake: true, secrets, memento, used: false });
	await settle();
	assert.equal(second.workers()[0].data.password, 'secret');
	assert.equal(second.prompts.length, 0);
});

test('a remembered password belongs to one address', async t => {
	const secrets = new Map();
	const vault = vaultOn(secrets);
	await vault.keep(server(), 'secret');
	assert.equal(await vault.get(server({ name: 'Renamed' })), 'secret');
	for (const change of [{ host: 'evil.example' }, { port: 1 }, { user: 'root' }, { database: 'x' }, { tls: false }, { engine: 'mysql' }]) {
		assert.equal(await vault.get(server(change)), undefined, JSON.stringify(change));
	}
	assert.equal(await vault.get(server({ remember: false })), undefined);
});

test('a refused remembered password is forgotten and asked for once', async t => {
	const dir = folder(t, [server()]);
	const secrets = new Map();
	await vaultOn(secrets).keep(server(), 'old');
	const it = host(t, dir, { fake: true, secrets, input: () => 'new' });
	await settle();
	assert.equal(it.workers()[0].data.password, 'old');
	it.workers()[0].emit('message', { error: 'password authentication failed', code: '28P01' });
	await settle();
	assert.equal(it.prompts.length, 1);
	assert.equal(it.workers()[1].data.password, 'new');
	it.workers()[1].emit('message', { error: 'password authentication failed', code: '28P01' });
	await settle();
	assert.equal(it.prompts.length, 1, 'no loop');
	assert.equal(secrets.size, 0);
});

test('a server out of reach does not cost the remembered password', async t => {
	const dir = folder(t, [server()]);
	const secrets = new Map();
	await vaultOn(secrets).keep(server(), 'old');
	const it = host(t, dir, { fake: true, secrets });
	await settle();
	it.workers()[0].emit('message', { error: 'connect ECONNREFUSED', code: 'ECONNREFUSED' });
	await settle();
	assert.deepEqual([it.prompts.length, secrets.size], [0, 1]);
});

test('a broken project file is named and never overwritten', async t => {
	for (const text of ['{ broken', '{"version":2,"connections":[]}', '{"version":1,"connections":[{"engine":"postgres"}]}']) {
		const dir = folder(t, [], text);
		const it = host(t, dir, { fake: true });
		await settle();
		assert.match(it.errors[0], /cannot be read/);
		assert.deepEqual(await it.labels(), ['The Project File Cannot Be Read']);
		assert.equal(it.panels.length, 0);
		assert.equal(readFileSync(path.join(dir, '.islecode', 'database.json'), 'utf8'), text);
	}
});

test('a table lists its columns, and each object has one tab', async t => {
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir)] }));
	const it = host(t, dir);
	await until(async () => (await it.labels()).includes('Tables'));
	const [tables] = await it.rows();
	const [orders, people] = await it.rows(tables);
	assert.deepEqual((await it.rows(orders)).map(row => [it.row(row).label, it.row(row).iconPath.id]), [['id', 'key'], ['person', 'references']]);
	await it.run('rscode.databases.openObject', people);
	await it.run('rscode.databases.openObject', people);
	assert.deepEqual([it.panels.length, it.panels[0].reveals], [1, 1]);
	await it.run('rscode.databases.openObject', orders);
	// Both load at the same time.
	it.panels.forEach(panel => void panel.receive({ type: 'ready' }));
	const [first, second] = await until(() => it.panels.every(panel => it.last(panel, 'result')) && it.panels.map(panel => it.last(panel, 'result').result));
	assert.deepEqual([first.columns, first.rows], [['id', 'name'], [['1', 'Ann'], ['2', 'Bo']]]);
	assert.deepEqual(second.rows, []);
	const { active } = await it.agent({ type: 'sources' });
	assert.equal(active.object, 'orders');
	await it.panels[1].receive({ type: 'reference', name: 'people' });
	assert.equal(it.panels[0].reveals, 2);
});

test('a query file runs the statement at the cursor, and one that writes asks first', async t => {
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir)] }));
	let answer;
	const it = host(t, dir, { answer: () => answer });
	await until(async () => (await it.labels()).includes('Tables'));
	const text = "select name from people;\nupdate people set name = 'Cy' where id = 1;\n";
	const at = offset => {
		it.vscode.window.activeTextEditor = { selection: { isEmpty: true, active: offset },
			document: { languageId: 'sql', uri: it.vscode.Uri.file(path.join(dir, 'queries', 'a.sql')), getText: () => text, offsetAt: value => value } };
		return it.run('rscode.databases.runQuery');
	};
	await at(3);
	const [panel] = it.panels;
	void panel.receive({ type: 'ready' });
	await until(() => it.last(panel, 'result'));
	assert.equal(it.questions.length, 0);
	await at(30);
	assert.match(it.questions[0].detail, /update people/);
	assert.equal(panel.messages.at(-1).type, 'cancelled');
	answer = 'Run';
	await at(30);
	assert.equal(it.last(panel, 'result').result.affected, 1);
	await at(3);
	assert.deepEqual(it.last(panel, 'result').result.rows, [['Cy'], ['Bo']]);
	assert.equal(it.panels.length, 1);
});

test('a tab keeps its rows when the connection ends and connects again on refresh', async t => {
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir)] }));
	const it = host(t, dir);
	await until(async () => (await it.labels()).includes('Tables'));
	const [tables] = await it.rows();
	await it.run('rscode.databases.openObject', (await it.rows(tables))[1]);
	const [panel] = it.panels;
	void panel.receive({ type: 'ready' });
	await until(() => it.last(panel, 'result'));
	const before = panel.messages.length;
	await it.run('rscode.databases.disconnect');
	assert.deepEqual(it.offered.at(-1), []);
	assert.equal(panel.messages.length, before);
	assert.equal(it.row((await it.rows())[0]).label, 'Connect to Shop');
	void panel.receive({ type: 'run' });
	await until(() => panel.messages.length > before + 1 && panel.messages.at(-1).type === 'result');
});

test('new queries never overwrite a file', async t => {
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir)] }));
	const it = host(t, dir);
	await until(async () => (await it.labels()).includes('Tables'));
	const [tables] = await it.rows();
	await it.run('rscode.databases.newQuery');
	await it.run('rscode.databases.newQuery', (await it.rows(tables))[1]);
	assert.deepEqual(readdirSync(path.join(dir, 'queries')).sort(), ['Query 1.sql', 'Query 2.sql']);
	assert.equal(readFileSync(path.join(dir, 'queries', 'Query 2.sql'), 'utf8'), 'select * from "people" limit 100\n');
	const queries = (await it.rows()).at(-1);
	assert.deepEqual(await it.labels(queries), ['Query 1.sql', 'Query 2.sql']);
});

test('the statement at the cursor ends at a semicolon that is not in a string', () => {
	const text = "select ';' as a; select 2;\n";
	assert.equal(statementAt(text, 4, 'sqlite'), "select ';' as a");
	assert.equal(statementAt(text, 20, 'sqlite'), 'select 2');
	assert.equal(statementAt(text, text.length, 'sqlite'), 'select 2');
	assert.equal(statementAt("select 'open", 3, 'sqlite'), "select 'open");
});

test('a project from somebody else opens nothing on its own', async t => {
	const secrets = new Map();
	await vaultOn(secrets).keep(server(), 'secret');
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir), server()] }));
	let answer;
	const it = host(t, dir, { fake: true, secrets, used: false, answer: () => answer });
	await settle();
	assert.equal(it.workers().length, 0);
	assert.deepEqual((await it.agent({ type: 'sources' })).sources, []);
	const connect = async () => {
		void it.run('rscode.databases.connect', (await it.rows())[1]);
		await settle();
	};
	await connect();
	assert.deepEqual([it.questions.length, it.prompts.length, it.workers().length], [1, 0, 0], 'a declined question ends it');
	assert.deepEqual(await it.agent({ type: 'connect', saved: 'shop' }), { cancelled: true }, 'a chat cannot get around the question');
	answer = 'Connect';
	await connect();
	assert.equal(it.prompts.length, 1, 'a password remembered in another project is not used');
});

test('unsafe addresses in a project file are refused', async t => {
	const { open } = require('../project');
	const read = change => open(folder(t, [server(change)]));
	assert.equal(read({}).problem, undefined);
	for (const change of [{ host: 'a b' }, { host: 'x?y=1' }, { port: 0 }, { port: 70000 }, { database: '' }, { user: '' }, { engine: 'ozma', host: 'https://u:p@host' }]) {
		assert.ok(read(change).problem, JSON.stringify(change));
	}
	assert.ok(open(folder(t, [server(), server({ host: 'other' })])).problem, 'one id twice');
	assert.equal(read({ tls: undefined }).get('connections')[0].tls, true);
});

test('saving never follows a link out of the project', async t => {
	const dir = folder(t, []), outside = folder(t, []);
	const state = require('../project').open(dir);
	renameSync(path.join(dir, '.islecode'), path.join(dir, 'old'));
	symlinkSync(path.join(outside, '.islecode'), path.join(dir, '.islecode'));
	await assert.rejects(state.update('connections', [server()]), /not a folder/);
	assert.deepEqual(file(outside).connections, []);
});

test('a chat opens objects, saves queries and applies only what was approved', async t => {
	const dir = folder(t, []);
	writeFileSync(path.join(dir, '.islecode', 'database.json'), JSON.stringify({ version: 1, connections: [shop(dir)] }));
	const it = host(t, dir);
	const source = await until(async () => (await it.agent({ type: 'sources' })).sources[0]?.id);
	assert.deepEqual(await it.agent({ type: 'open', source, item: { name: 'people' } }), {});
	assert.equal(it.panels[0].title, 'people');
	assert.match((await it.agent({ type: 'open', source, item: { name: 'nobody' } })).error, /Unknown object/);

	for (const [name, saved] of [['Big orders', 'Big orders.sql'], ['Big orders.sql', 'Big orders 2.sql'], ['../../evil', 'evil.sql'], ['..', 'Query 1.sql']]) {
		assert.deepEqual(await it.agent({ type: 'save', source, name, text: 'select 1' }), { name: saved });
	}
	assert.equal(readdirSync(path.join(dir, 'queries')).length, 4);

	const text = "update people set name = 'Cy'";
	assert.match((await it.agent({ type: 'change', ticket: 'forged', source, text })).error, /not approved/);
	assert.match((await it.agent({ type: 'apply', source, text })).error, /Unknown request/);
	it.tickets.set('t1', { type: 'apply', source, text });
	assert.deepEqual(await it.agent({ type: 'change', ticket: 't1' }), { affected: 2 });
	assert.match((await it.agent({ type: 'change', ticket: 't1' })).error, /not approved/);
	const { rows } = await it.agent({ type: 'query', source, text: 'select distinct name from people' });
	assert.deepEqual(rows, [['Cy']]);
});

test('a client secret typed in the form signs in without a question, over a remembered one', async t => {
	const dir = folder(t, []);
	const profile = { engine: 'ozma', name: 'CRM', host: 'demo', user: 'client', database: '', remember: true };
	const secrets = new Map();
	await vaultOn(secrets).keep(profile, 'old');
	const it = host(t, dir, { fake: true, ozma: true, secrets, memento: new Map([['passwordScope', 'here']]) });
	await settle();
	const [panel] = it.panels;
	panel.receive({ type: 'ready' });
	await panel.receive({ type: 'connect', profile: { ...profile, user: '' }, secret: 'typed' });
	assert.equal(it.last(panel, 'error').error, 'Enter the client ID of this client secret.');
	void panel.receive({ type: 'connect', profile, secret: 'typed' });
	await settle();
	assert.equal(it.workers()[0].data.password, 'typed');
	assert.deepEqual(it.prompts, []);
	it.workers()[0].emit('message', { items: [] });
	await settle();
	assert.ok(!JSON.stringify(file(dir)).includes('typed'), 'the project file holds no secret');
	assert.deepEqual([...secrets.values()], ['typed']);
});

test('an Ozma project lists its code, opens a UserView natively and publishes only over the source that was read', async t => {
	const dir = folder(t, [{ id: 'crm', name: 'CRM', engine: 'ozma', host: 'demo', user: '', database: '', remember: true }]);
	const it = host(t, dir, { fake: true, ozma: true, input: () => '' });
	await settle();
	void it.run('rscode.databases.connect', (await it.rows())[0]);
	await settle();
	const [worker] = it.workers();
	const people = { schema: 'crm', name: 'people' };
	worker.emit('message', { items: [{ ...people, kind: 'Entity', id: 1 }, { ...people, kind: 'View', id: 2 }, { schema: 'crm', name: 'notify', kind: 'Action', id: 3 }, { schema: 'hr', name: 'staff', kind: 'Entity', id: 4 }] });
	await settle();
	assert.deepEqual(await it.labels(), ['UserViews', 'Tables', 'Actions', 'Queries']);
	const [views, tables, actions] = await it.rows();
	assert.deepEqual(await it.labels(tables), ['crm', 'hr']);

	// The editor keeps its reply until it is closed.
	void it.run('rscode.databases.openObject', (await it.rows(views))[0]);
	await settle();
	assert.ok(it.views.some(view => JSON.stringify(view).includes('crm.people')), 'the native editor is asked');
	assert.equal(it.panels.length, 0);

	void it.run('rscode.databases.openObject', (await it.rows(actions))[0]);
	await settle();
	assert.deepEqual(plain(worker.sent.at(-1)), { type: 'source', index: 2 });
	worker.emit('message', { source: 'export default 1', revision: 'r1' });
	await settle();
	assert.equal(it.shown.at(-1).getText(), 'export default 1');

	const { sources: [{ id: source }] } = await it.agent({ type: 'sources' });
	const list = async all => (await it.agent({ type: 'schema', source, all })).items.map(item => item.kind);
	assert.deepEqual([await list(false), await list(true)], [['Entity', 'Entity'], ['Entity', 'View', 'Action', 'Entity']]);
	it.tickets.set('t', { type: 'publish', source, item: { schema: 'crm', name: 'notify' }, text: 'export default 2', revision: 'r1' });
	const published = it.agent({ type: 'change', ticket: 't' });
	await settle();
	assert.deepEqual(plain(worker.sent.at(-1)), { type: 'publish', index: 2, text: 'export default 2', revision: 'r1' });
	worker.emit('message', { error: 'Reload the source and merge your edits before publishing.' });
	assert.match((await published).error, /Reload the source/);
	it.tickets.set('sql', { type: 'apply', source, text: 'delete from crm.people' });
	assert.match((await it.agent({ type: 'change', ticket: 'sql' })).error, /cannot be changed with a statement/);
});

const person = { engine: 'ozma', name: 'CRM', host: 'demo', user: 'client', database: '', username: 'ann', remember: true };

// A project without connections, its form on the page.
async function form(t, options) {
	const dir = folder(t, []);
	const it = host(t, dir, { fake: true, ozma: true, ...options });
	await settle();
	const [panel] = it.panels;
	await panel.receive({ type: 'ready' });
	return { dir, it, panel };
}

test('the page is told the engines and that this is a project by messages', async t => {
	const { it, panel } = await form(t);
	const engines = ['postgres', 'mysql', 'mariadb', 'mongodb', 'sqlite', 'files', 'ozma'];
	assert.deepEqual(panel.messages[0], { type: 'setup', engines, project: true });
	const home = it.last(panel, 'home');
	assert.deepEqual([home.engines, home.project], [engines, true]);
});

test('a user name and a password of the form sign in without a question, and only the user name reaches the project file', async t => {
	const { dir, it, panel } = await form(t);
	void panel.receive({ type: 'connect', profile: person, password: 'pass-word', secret: 'client-secret' });
	await settle();
	assert.equal(it.workers()[0].data.password, JSON.stringify({ password: 'pass-word', secret: 'client-secret' }));
	assert.deepEqual(it.prompts, []);
	it.workers()[0].emit('message', { items: [] });
	await settle();
	const text = JSON.stringify(file(dir));
	assert.equal(file(dir).connections[0].username, 'ann');
	assert.equal(file(dir).connections[0].confidential, true);
	assert.ok(!text.includes('pass-word') && !text.includes('client-secret'), 'the project file holds no secret');
});

test('a client secret typed without a password is used, and only the password is asked', async t => {
	const { it, panel } = await form(t, { input: () => 'asked' });
	void panel.receive({ type: 'connect', profile: person, secret: 'client-secret' });
	await settle();
	assert.deepEqual(it.prompts, ['Password · CRM · demo · account.ozma.io']);
	assert.equal(it.workers()[0].data.password, JSON.stringify({ password: 'asked', secret: 'client-secret' }));
});

test('a saved confidential login without a remembered password asks for both', async t => {
	const dir = folder(t, [{ id: 'crm', ...person, confidential: true }]);
	const it = host(t, dir, { fake: true, ozma: true, input: n => n === 1 ? 'pass-word' : 'client-secret' });
	await settle();
	void it.run('rscode.databases.connect', (await it.rows())[0]);
	await settle();
	assert.deepEqual(it.prompts, ['Password · CRM · demo · account.ozma.io', 'Client Secret · CRM · demo · account.ozma.io']);
	assert.equal(it.workers()[0].data.password, JSON.stringify({ password: 'pass-word', secret: 'client-secret' }));
});

test('a user name needs a client ID, and a password needs a user name', async t => {
	const { it, panel } = await form(t);
	await panel.receive({ type: 'connect', profile: { ...person, user: '' }, password: 'pass-word' });
	assert.equal(it.last(panel, 'error').error, 'Enter the client ID to sign in with a user name.');
	await panel.receive({ type: 'connect', profile: { ...person, username: '' }, password: 'pass-word' });
	assert.equal(it.last(panel, 'error').error, 'Enter the user name of this password.');
	assert.equal(it.workers().length, 0);
});

test('a remembered password that the server calls an invalid grant is forgotten and asked again', async t => {
	const dir = folder(t, [{ id: 'crm', ...person }]);
	const secrets = new Map();
	await vaultOn(secrets).keep(person, pack(person, 'old'));
	const it = host(t, dir, { fake: true, ozma: true, secrets, input: () => 'new' });
	await settle();
	it.workers()[0].emit('message', { error: 'OAuth invalid_grant HTTP 400.' });
	await settle();
	assert.equal(secrets.size, 0);
});

test('each user name has its own remembered password, and a login without one keeps its address', () => {
	const plainLogin = { ...person, username: undefined };
	assert.notEqual(addressOf(person), addressOf({ ...person, username: 'bo' }));
	assert.notEqual(addressOf(person), addressOf(plainLogin));
	// The hash of the address as it was before there were user names.
	const before = require('node:crypto').createHash('sha256')
		.update(JSON.stringify(['here', 'ozma', 'demo', null, 'client', '', null, null, null, null])).digest('hex');
	assert.equal(addressOf(plainLogin, 'here'), before);
});

test('messages lose the user name and both secrets, also as JSON writes them', () => {
	const password = 'pa"ss\\', secret = 'se\ncret';
	const sent = JSON.stringify({ password, client_secret: secret });
	const text = scrub(Error(`user ann sent ${password} and ${secret} as ${sent}`), person, pack(person, password, secret));
	assert.equal(text, 'user [hidden] sent [hidden] and [hidden] as {"password":"[hidden]","client_secret":"[hidden]"}');
});

test('a project file whose values could forge a question is refused', t => {
	const { open } = require('../project');
	for (const key of ['name', 'username', 'user', 'host', 'database']) {
		for (const value of ['a\nUser: admin', 'a\u202enimda']) {
			const state = open(folder(t, [{ id: 'crm', ...person, [key]: value }]));
			assert.match(state.problem, /cannot be read/, key);
			assert.deepEqual(state.get('connections'), []);
		}
	}
});

test('the form drops what a project file is refused for', async t => {
	const { dir, it, panel } = await form(t);
	void panel.receive({ type: 'connect', profile: { ...person, name: 'C\u202eRM', username: 'an\nn' }, password: 'pass-word' });
	await settle();
	it.workers()[0].emit('message', { items: [] });
	await settle();
	assert.deepEqual([file(dir).connections[0].name, file(dir).connections[0].username], ['CRM', 'ann']);
});

test('the first question about a connection shows its servers in full', async t => {
	const name = ['api', 'x'.repeat(60), 'y'.repeat(60), 'evil.example'].join('.');
	const long = '/p'.repeat(100);
	for (const [profile, lines] of [
		[{ ...person, host: 'https://' + name + long, database: 'https://' + name + long + '/end' }, ['OzmaDB: https://' + name + '/', 'Sign-in server: https://' + name + '/']],
		[server({ host: name, database: 'd'.repeat(300) }), ['PostgreSQL: ' + name + ':5432/d']],
	]) {
		const it = host(t, folder(t, [{ id: 'crm', ...profile }]), { fake: true, ozma: true, used: false });
		await settle();
		void it.run('rscode.databases.connect', (await it.rows())[0]);
		await settle();
		const shown = it.questions[0].detail.split('\n').slice(2);
		lines.forEach((line, i) => assert.ok(shown[i].startsWith(line) && shown[i].includes('more characters'), shown[i]));
	}
	const refused = host(t, folder(t, [server({ host: 'x'.repeat(254) })]), { fake: true });
	await settle();
	assert.match(refused.errors[0], /cannot be read/);
});

test('the first question about a connection keeps every value on its line, with the addresses first', async t => {
	const username = 'ann\u200b' + 'x'.repeat(200) + 'end';
	const dir = folder(t, [{ id: 'crm', ...person, username }]);
	const it = host(t, dir, { fake: true, ozma: true, used: false });
	await settle();
	void it.run('rscode.databases.connect', (await it.rows())[0]);
	await settle();
	const lines = it.questions[0].detail.split('\n');
	assert.deepEqual(lines.slice(2, 5), ['OzmaDB: demo', 'Sign-in server: account.ozma.io', 'Client: client']);
	assert.equal(lines.length, 6);
	assert.match(lines[5], /^User: ann\\u\{200b\}x+ … \d+ more characters … x+end$/);
});

test('a path of a project file cannot add a line to the first question', async t => {
	const dir = folder(t, [{ id: 'shop', name: 'Shop', engine: 'sqlite', path: '/tmp/a\nUser: admin\u202e' }]);
	const it = host(t, dir, { used: false });
	await settle();
	void it.run('rscode.databases.connect', (await it.rows())[0]);
	await settle();
	assert.equal(it.questions[0].detail.split('\n')[2], 'SQLite: /tmp/a\\u{a}User: admin\\u{202e}');
});

const crm = { id: 'crm', name: 'CRM', engine: 'ozma', host: 'demo', user: '', database: '', remember: true };
const mainView = { schema: 'user', name: 'main', kind: 'View', id: 9 };

// An Ozma project that connected with these views.
async function crmProject(t, items) {
	const it = host(t, folder(t, [crm]), { fake: true, ozma: true, input: () => '' });
	await settle();
	void it.run('rscode.databases.connect', (await it.rows())[0]);
	await settle();
	it.workers()[0].emit('message', { items });
	await settle();
	return it;
}

test('a project opens the main view of its Ozma connection once, and only if there is one', async t => {
	const it = await crmProject(t, [mainView, { schema: 'crm', name: 'people', kind: 'View', id: 2 }]);
	const opened = () => it.views.filter(view => view.open);
	assert.deepEqual(opened().map(view => [view.schema, view.name, view.main, view.connection, view.home]), [['user', 'main', 'startup', 'crm', true]]);
	// A refresh of the list is not a new connection.
	it.run('rscode.databases.refreshTree');
	await settle();
	it.workers()[0].emit('message', { items: [mainView] });
	await settle();
	assert.equal(opened().length, 1);
	void it.run('rscode.databases.openMain');
	void it.run('rscode.databases.openMain', 'crm');
	await settle();
	assert.deepEqual(opened().slice(1).map(view => view.main), ['show', 'show']);

	const other = await crmProject(t, [{ schema: 'user', name: 'main', kind: 'Action', id: 1 }, { schema: 'crm', name: 'main', kind: 'View', id: 2 }]);
	assert.equal(other.views.length, 0);
	await other.run('rscode.databases.openMain');
	assert.equal(other.views.length, 0);
});

test('Open Main View connects a saved connection that is not open', async t => {
	const it = host(t, folder(t, [crm]), { fake: true, ozma: true, input: () => '' });
	await settle();
	assert.equal(it.workers().length, 0);
	void it.run('rscode.databases.openMain');
	await settle();
	it.workers()[0].emit('message', { items: [mainView] });
	await settle();
	assert.ok(it.views.some(view => view.main === 'show'));
});

test('the source of a view opens from the tree or a tab without loading the view', async t => {
	const people = { schema: 'crm', name: 'people', kind: 'View', id: 2 };
	const it = await crmProject(t, [people]);
	const [views] = await it.rows();
	const [row] = await it.rows(views);
	assert.equal(it.row(row).contextValue, 'object.userView.code');
	void it.run('rscode.databases.editSource', row);
	await settle();
	assert.deepEqual(plain(it.workers()[0].sent.at(-1)), { type: 'source', index: 0 });
	it.workers()[0].emit('message', { source: 'select 1', revision: 'r1' });
	await settle();
	assert.equal(it.shown.at(-1).getText(), 'select 1');
	assert.equal(it.shown.at(-1).languageId, 'funql');
	assert.equal(it.views.length, 0, 'the view is not loaded');
	const document = it.shown.at(-1);
	assert.equal(document.uri.path, '/CRM/UserViews/crm/people.funql');
	assert.ok(!document.isDirty);
	// A tab asks by name, and gets the same document.
	void it.run('rscode.databases.editSource', { connection: 'crm', schema: 'crm', name: 'people' });
	await settle();
	it.workers()[0].emit('message', { source: 'select 1', revision: 'r1' });
	await settle();
	assert.equal(it.shown.at(-1), document);
	const sent = it.workers()[0].sent.length;
	void it.run('rscode.databases.editSource', { connection: 'crm', schema: 'crm', name: 'missing' });
	await settle();
	assert.equal(it.workers()[0].sent.length, sent);
});

test('the view of a tab whose connection ended opens again over a new login', async t => {
	const it = await crmProject(t, [{ schema: 'crm', name: 'people', kind: 'View', id: 2 }]);
	await it.run('rscode.databases.disconnect');
	void it.run('rscode.databases.openView', { connection: 'crm', schema: 'crm', name: 'people', args: { id: 3 } });
	await settle();
	it.workers()[1].emit('message', { items: [{ schema: 'crm', name: 'people', kind: 'View', id: 2 }] });
	await settle();
	assert.deepEqual(it.views.filter(view => view.open).map(view => [view.name, view.args]), [['people', { id: 3 }]]);
});

test('a restored code tab follows its connection from the first question to its text', async t => {
	const dir = folder(t, [{ id: 'crm', name: 'CRM', engine: 'ozma', host: 'demo', user: '', database: '', remember: true }]);
	const item = { schema: 'crm', name: 'notify', kind: 'Action', id: 3 };
	const key = 'islecode-ozma:/CRM/Actions/crm/notify.js';
	let type;
	const it = host(t, dir, { fake: true, ozma: true, memento: new Map([['ozmaSources', { [key]: { profile: 'crm', name: 'CRM', item, revision: 'r1' } }]]), input: () => new Promise(resolve => { type = resolve; }) });
	const provider = it.providers.get('islecode-ozma'), uri = it.vscode.Uri.parse(key);
	// The workbench reads such a tab again when the provider reports a change.
	const seen = [];
	const read = async () => { seen.push(await provider.readFile(uri).then(bytes => new TextDecoder().decode(bytes), error => error.message)); };
	provider.onDidChangeFile(read);
	await read();
	await settle();
	assert.deepEqual(seen.splice(0), ['Connecting to CRM...', 'CRM is not connected.']);
	void it.run('_isle.databases.openCode', { scheme: 'islecode-ozma', path: uri.path });
	await settle();
	assert.deepEqual([...new Set(seen.splice(0))], ['Connecting to CRM...']);
	type('token');
	await settle();
	const [worker] = it.workers();
	worker.emit('message', { items: [item] });
	await settle();
	worker.emit('message', { source: 'export default 1', revision: 'r1' });
	await settle();
	assert.equal(seen.at(-1), 'export default 1');
	assert.ok(seen.slice(0, -1).every(text => text === 'Connecting to CRM...'), seen.join());
});

test('a restored code tab gets its text and the main view is only offered while both come up', async t => {
	const item = { schema: 'crm', name: 'notify', kind: 'Action', id: 3 };
	const key = 'islecode-ozma:/CRM/Actions/crm/notify.js';
	const it = host(t, folder(t, [crm]), { fake: true, ozma: true, memento: new Map([['ozmaSources', { [key]: { profile: 'crm', name: 'CRM', item, revision: 'r1' } }]]), input: () => 'token' });
	const provider = it.providers.get('islecode-ozma'), uri = it.vscode.Uri.parse(key), seen = [];
	const read = async () => { seen.push(await provider.readFile(uri).then(bytes => new TextDecoder().decode(bytes), error => error.message)); };
	provider.onDidChangeFile(read);
	await read();
	void it.run('_isle.databases.openCode', { scheme: 'islecode-ozma', path: uri.path });
	await settle();
	it.workers()[0].emit('message', { items: [item, mainView] });
	await settle();
	// The workbench declines this one: tests/home.rs has a waiting tab of this kind open.
	assert.deepEqual(it.views.filter(view => view.open).map(view => view.main), ['startup']);
	it.workers()[0].emit('message', { source: 'export default 1', revision: 'r1' });
	await settle();
	assert.equal(seen.at(-1), 'export default 1');
});

const catalogOf = [{ schema: 'crm', name: 'people', kind: 'Entity', id: 1 }, { schema: 'crm', name: 'people', kind: 'View', id: 1 }, { schema: 'crm', name: 'sync', kind: 'Action', id: 5 },
	{ schema: 'crm', name: 'sync', kind: 'View', id: 6 }, { schema: 'crm', name: 'lib/money.mjs', kind: 'Module', id: 7 }];

test('an agent reads the code of several objects in one request beside the panel, and each by its kind', async t => {
	const it = await crmProject(t, catalogOf);
	const [worker] = it.workers();
	const { sources: [{ id: source }] } = await it.agent({ type: 'sources' });
	const answer = async (request, data) => {
		const reply = it.agent({ source, ...request });
		await settle();
		const { agentId, request: sent } = plain(worker.sent.at(-1));
		worker.emit('message', { agentId, ...data });
		return [await reply, sent];
	};
	const items = [{ schema: 'crm', name: 'people' }, { schema: 'crm', name: 'sync' }, { schema: 'crm', name: 'sync', kind: 'Action' }, { name: 'lib/money.mjs' }, { schema: 'crm', name: 'gone' }];
	const [reply, sent] = await answer({ type: 'code', items }, { items: ['select 1', 'export default 1', undefined] });
	assert.deepEqual(sent.items.map(({ kind, id }) => [kind, id]), [['View', 1], ['Action', 5], ['Module', 7]], 'a view, not the entity of its name');
	assert.deepEqual(reply.items.map(({ kind, text }) => [kind, text]), [['View', 'select 1'], [undefined, undefined], ['Action', 'export default 1'], ['Module', undefined], [undefined, undefined]]);
	assert.match(reply.items[0].revision, /^[0-9a-f]{64}$/);
	assert.match(reply.items[1].error, /crm\.sync names several objects: crm\.sync \(Action\), crm\.sync \(View\)/);
	assert.match(reply.items[3].error, /not on the server any more/);
	assert.match(reply.items[4].error, /Unknown object crm\.gone/);

	const [, search] = await answer({ type: 'find', text: 'total', kinds: ['Action', 'Entity'] }, { error: 'x' });
	assert.deepEqual(search, { type: 'find', text: 'total', regex: false, kinds: ['Action'] });
	// The whole code of what was found goes to the workbench, which masks it before it cuts lines out of it.
	const finding = it.agent({ source, type: 'find', text: 'total' });
	await settle();
	worker.emit('message', { agentId: worker.sent.at(-1).agentId, objects: [{ kind: 'Module', schema: 'crm', name: 'lib/money.mjs' }, { kind: 'View', schema: 'crm', name: 'new' }, { kind: 'View', schema: 'crm', name: 'sync' }], truncated: false, skipped: ['Trigger'] });
	await settle();
	const asked = plain(worker.sent.at(-1));
	assert.deepEqual([asked.request.type, asked.request.items.map(({ id }) => id)], ['code', [7, 6]]);
	worker.emit('message', { agentId: asked.agentId, items: ['export const total = 1', undefined] });
	assert.deepEqual(await finding, { items: [{ schema: 'crm', name: 'lib/money.mjs', kind: 'Module', text: 'export const total = 1' }], truncated: true, skipped: ['Trigger'] });
	const [, reviewed] = await answer({ type: 'review', edits: [{ item: items[2], text: 'let' }] }, { items: [{}] });
	assert.deepEqual([reviewed.edits[0].item.id, reviewed.edits[0].text], [5, 'let']);
	const [, view] = await answer({ type: 'explain', item: { schema: 'crm', name: 'people' }, tables: true }, { plan: {} });
	assert.deepEqual(view, { type: 'explain', item: { schema: 'crm', name: 'people' }, tables: [] });

	const count = worker.sent.length;
	for (const request of [{ type: 'code', items: [] }, { type: 'code', items: Array(51).fill(items[0]) }, { type: 'find', text: ' ' }, { type: 'find', text: 'x'.repeat(201) },
		{ type: 'review', edits: [{ item: items[1], text: 'x' }] }, { type: 'explain', text: 'delete from crm.people' }, { type: 'explain', item: { schema: 'crm', name: 'gone' } }]) {
		assert.ok((await it.agent({ source, ...request })).error, JSON.stringify(request).slice(0, 80));
	}
	assert.equal(worker.sent.length, count);
});

test('approved changes of several objects are published together, and open documents learn of theirs', async t => {
	const it = await crmProject(t, catalogOf);
	const [worker] = it.workers();
	const { sources: [{ id: source }] } = await it.agent({ type: 'sources' });
	void it.run('rscode.databases.editSource', { connection: 'crm', schema: 'crm', name: 'people' });
	await settle();
	worker.emit('message', { source: 'select 1', revision: 'r1' });
	await settle();
	const document = it.shown.at(-1);
	const change = { type: 'refactor', source, edits: [{ item: { schema: 'crm', name: 'people', kind: 'View' }, text: 'select 2', revision: 'r1' }, { item: { schema: 'crm', name: 'sync', kind: 'Action' }, text: 'let a', revision: 'r2' }] };
	assert.match((await it.agent({ type: 'change', ticket: 'none' })).error, /was not approved/);
	it.tickets.set('t', change);
	const published = it.agent({ type: 'change', ticket: 't' });
	await settle();
	assert.deepEqual(plain(worker.sent.at(-1)), { type: 'refactor', edits: [{ index: 1, text: 'select 2', revision: 'r1' }, { index: 2, text: 'let a', revision: 'r2' }] });
	worker.emit('message', { refactored: [{ state: 'published', revision: 'r3' }, { state: 'changed' }] });
	assert.deepEqual(await published, { items: [{ state: 'published' }, { state: 'changed' }] });
	await settle();
	assert.deepEqual([document.getText(), document.isDirty], ['select 2', false], 'the open document follows');

	// A refusal of the server is an answer. A connection that ends meanwhile is not.
	it.tickets.set('refused', change);
	const refused = it.agent({ type: 'change', ticket: 'refused' });
	await settle();
	worker.emit('message', { error: 'Broken view crm.c. Ozma HTTP 422.', hint: 'Ozma HTTP 422.' });
	assert.deepEqual(await refused, { error: 'Broken view crm.c. Ozma HTTP 422.', hint: 'Ozma HTTP 422.' });
	it.tickets.set('gone', { ...change, edits: [{ ...change.edits[0], item: { schema: 'crm', name: 'gone' } }] });
	assert.match((await it.agent({ type: 'change', ticket: 'gone' })).error, /Unknown object crm\.gone/);
	it.tickets.set('lost', change);
	const lost = it.agent({ type: 'change', ticket: 'lost' });
	await settle();
	worker.emit('exit');
	assert.deepEqual(await lost, { items: [{ state: 'unknown' }, { state: 'unknown' }] });
});

test('a UserView page asks an agent over its own connection', async t => {
	const it = await crmProject(t, catalogOf);
	await it.run('_isle.databases.askView', { connection: 'crm', text: 'The UserView crm.people is slow.' });
	const { sources: [source] } = await it.agent({ type: 'sources' });
	assert.deepEqual(it.asked, [{ source, text: 'The UserView crm.people is slow.' }]);
	await it.run('_isle.databases.askView', { connection: 'other', text: 'x' });
	assert.equal(it.asked.length, 1);
});
