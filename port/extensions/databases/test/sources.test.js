'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const { create, pathOf } = require('../sources');
const { withDocuments } = require('./documents');

const settle = () => new Promise(resolve => setImmediate(resolve));
const profile = { id: 'one', name: 'CRM', host: 'demo' };
const action = { kind: 'Action', schema: 'crm', name: 'notify', id: 1 };
const module_ = { kind: 'Module', schema: 'base', name: 'tools/dates.mjs', id: 2 };

// The documents of one extension host over a fake server. `state` is what the workspace keeps between hosts.
function host({ state = new Map(), server = new Map([['notify', 'a'], ['tools/dates.mjs', 'm']]), answer = () => true } = {}) {
	const documents = [], questions = [], publishes = [];
	const vscode = { workspace: { textDocuments: documents } };
	const { restore } = withDocuments(vscode, documents);
	const session = { profile, catalog: [action, module_] };
	const it = { vscode, documents, questions, publishes, restore, state, server, session, online: true };
	const sources = it.sources = create({
		vscode, state: { get: key => state.get(key), async update(key, value) { state.set(key, structuredClone(value)); } },
		sameItem: (a, b) => a.kind === b.kind && a.schema === b.schema && a.name === b.name,
		allowed: () => true, plain: String,
		session: id => it.online && id === profile.id ? session : undefined,
		connection: () => it.link ?? {},
		connect: async () => { it.dials = (it.dials ?? 0) + 1; it.dial?.(); },
		async confirm(_, item) { questions.push(item.name); return answer(); },
		async once(_, { type, index, text, revision }) {
			const { name } = session.catalog[index];
			if (type === 'source') return { source: server.get(name), revision: 'r-' + server.get(name) };
			publishes.push({ name, text, revision });
			if (revision !== 'r-' + server.get(name)) return { error: 'The server version changed.' };
			server.set(name, text);
			it.sources.published(profile, session.catalog[index], revision, 'r-' + text, text);
			return { published: true, revision: 'r-' + text };
		},
	});
	it.open = (item = action, extra) => sources.open(profile, item, { text: server.get(item.name), revision: 'r-' + server.get(item.name), ...extra });
	return it;
}

test('code opens clean under the name of its object, once, and closes without a question', async () => {
	const it = host();
	const document = await it.open();
	assert.equal(document.uri.toString(), 'islecode-ozma:/CRM/Actions/crm/notify.js');
	assert.deepEqual([document.isDirty, document.languageId, document.getText()], [false, 'javascript', 'a']);
	assert.equal(await it.open(), document);
	assert.equal((await it.open(module_)).uri.path, '/CRM/Modules/base/tools/dates.mjs');
	assert.equal(it.documents.length, 2);
	assert.equal(it.sources.link(document).item.name, 'notify');
});

test('names are segments of a path and cannot leave their folder', () => {
	assert.equal(pathOf({ name: 'a/b' }, { kind: 'View', schema: '..', name: 'x?y#z' }, ''), '/a_b/UserViews/_/x_y_z.funql');
	assert.equal(pathOf({ name: 'A' }, { kind: 'Module', schema: 's', name: '../../x' }, ' (Draft)'), '/A/Modules/s/_/_/x (Draft).mjs');
});

test('a save asks once, publishes over the revision that was read and leaves the document clean', async () => {
	const it = host();
	const document = await it.open();
	document.edit('b');
	assert.equal(await document.save(), undefined);
	assert.deepEqual([it.questions, it.publishes, document.isDirty], [['notify'], [{ name: 'notify', text: 'b', revision: 'r-a' }], false]);
	document.edit('c');
	await document.save();
	assert.equal(it.publishes.at(-1).revision, 'r-b');
	// The same text again has nothing to publish.
	assert.equal(await document.save(), undefined);
	assert.equal(it.questions.length, 2);
});

test('a refused, cancelled, automatic or offline save says why and keeps the edits', async () => {
	let agree = false;
	const it = host({ answer: () => agree });
	const document = await it.open();
	document.edit('b');
	assert.match(await document.save(), /^Not published\. Your changes are kept/);
	assert.match(await document.save(2), /^Auto save does not publish code/);
	assert.equal(it.questions.length, 1);
	agree = true;
	it.server.set('notify', 'theirs');
	assert.match(await document.save(), /^The server version changed\./);
	it.session.pending = {};
	assert.match(await document.save(), /^Another request is still running/);
	it.session.pending = undefined;
	it.online = false;
	assert.match(await document.save(), /^Connect CRM to reach this code/);
	assert.deepEqual([document.isDirty, document.getText(), it.server.get('notify')], [true, 'b', 'theirs']);
	// Offline a revert has the last text of the server, online the one of now.
	await document.revert();
	assert.equal(document.getText(), 'a');
	it.online = true;
	document.edit('b');
	await document.revert();
	assert.equal(document.getText(), 'theirs');
	document.edit('merged');
	assert.equal(await document.save(), undefined);
	assert.equal(it.server.get('notify'), 'merged');
});

test('opening an edited object again never moves its edits onto a newer revision', async () => {
	const it = host();
	const document = await it.open();
	document.edit('b');
	it.server.set('notify', 'theirs');
	assert.equal(await it.open(), document);
	assert.equal(document.getText(), 'b');
	assert.match(await document.save(), /^The server version changed/);
	// A clean one follows the server.
	await document.revert();
	it.server.set('notify', 'later');
	await it.open();
	await settle();
	assert.deepEqual([document.getText(), document.isDirty], ['later', false]);
	document.edit('mine');
	assert.equal(await document.save(), undefined);
});

test('a document restored after a restart publishes over the revision its edits started from', async () => {
	const before = host();
	const { uri } = await before.open();
	const after = host({ state: before.state });
	const document = after.restore(uri.toString(), 'b');
	assert.equal(await document.save(), undefined);
	assert.deepEqual(after.publishes, [{ name: 'notify', text: 'b', revision: 'r-a' }]);
	const stale = host({ state: before.state, server: new Map([['notify', 'theirs']]) });
	assert.match(await stale.restore(uri.toString(), 'b').save(), /^The server version changed/);
});

test('a publish from the panel or an agent reaches the open document', async () => {
	const it = host();
	const document = await it.open();
	const elsewhere = async text => {
		const from = 'r-' + it.server.get('notify');
		it.server.set('notify', text);
		it.sources.published(profile, action, from, 'r-' + text, text);
		await settle();
		await settle();
	};
	await elsewhere('b');
	assert.deepEqual([document.getText(), document.isDirty], ['b', false]);
	document.edit('c');
	await elsewhere('c');
	assert.deepEqual([document.isDirty, it.questions.length], [false, 0]);
	document.edit('mine');
	await elsewhere('d');
	assert.deepEqual([document.getText(), document.isDirty], ['mine', true]);
	assert.match(await document.save(), /^The server version changed/);
});

test('a draft of a UserView tab has a document of its own that does not hide the object', async () => {
	const it = host();
	const tab = {};
	const draft = await it.open(action, { text: 'draft', draft: true, tab });
	assert.equal(draft.uri.path, '/CRM/Actions/crm/notify (Draft).js');
	assert.equal(await it.open(action, { text: 'draft', draft: true, tab }), draft);
	assert.notEqual(await it.open(action, { text: 'draft', draft: true, tab: {} }), draft);
	assert.equal((await it.open()).getText(), 'a');
	draft.close();
	assert.equal(it.sources.link(draft), undefined);
});

test('two connections of one name keep their documents apart', async () => {
	const it = host();
	const first = await it.open();
	const second = await it.sources.open({ ...profile, id: 'two' }, action, { text: 'other', revision: 'x' });
	assert.equal(second.uri.path, '/CRM/Actions/crm/notify 2.js');
	assert.deepEqual([first.getText(), second.getText()], ['a', 'other']);
});

test('a new login publishes over the revision of an earlier one and refuses a changed server', async () => {
	const port = new EventEmitter();
	let source = 'a';
	const db = { catalog: () => [action], source: async () => source, async publish(_, original, next) { assert.equal(original, source); source = next; } };
	const login = async () => {
		port.removeAllListeners();
		runInNewContext(readFileSync(path.join(__dirname, '../worker.js'), 'utf8'), {
			require: id => id === 'node:worker_threads' ? { parentPort: port, workerData: { profile: { engine: 'ozma' } } }
				: id === './drivers' ? { connect: async () => db } : id.startsWith('./') ? require('.' + id) : require(id),
		});
		await request({ type: 'catalog' });
	};
	const request = message => new Promise(resolve => {
		port.postMessage = resolve;
		port.emit('message', message);
	});
	await login();
	const { revision } = await request({ type: 'source', index: 0 });
	await login();
	assert.equal((await request({ type: 'publish', index: 0, text: 'b', revision })).published, true);
	await login();
	assert.match((await request({ type: 'publish', index: 0, text: 'c', revision })).error, /^The server version changed/);
	assert.equal(source, 'b');
});

test('a restored tab waits for its connection, says why it failed and has its text once connected', async () => {
	const { uri } = await host().open();
	const before = host();
	await before.open();
	const it = host({ state: before.state });
	const { provider } = it.sources, changes = [];
	provider.onDidChangeFile(events => changes.push(...events.map(event => event.uri.toString())));
	const read = () => provider.readFile(it.vscode.Uri.parse(uri.toString())).then(bytes => new TextDecoder().decode(bytes), error => error.message);
	it.online = false;
	it.link = { connecting: true };
	assert.equal(await read(), 'Connecting to CRM...');
	it.link = { error: 'Ozma HTTP 401.' };
	it.sources.refresh('other');
	assert.deepEqual(changes, []);
	it.sources.refresh(profile.id);
	assert.deepEqual(changes, [uri.toString()], 'the document reads again');
	assert.equal(await read(), 'Could not connect to CRM. Ozma HTTP 401.');
	it.link = {};
	assert.equal(await read(), 'CRM is not connected.');

	it.dial = () => { it.online = true; };
	await it.sources.reconnect(uri);
	assert.deepEqual([it.dials, changes.length], [1, 2]);
	it.session.pending = {};
	assert.equal(await read(), 'Waiting for CRM...');
	it.session.pending = undefined;
	it.sources.refresh(profile.id);
	assert.equal(await read(), 'a');
	it.sources.refresh(profile.id);
	assert.equal(changes.length, 3, 'nothing waits any more');
});
