'use strict';

const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');

const { withDocuments } = require('./documents');

const settle = () => new Promise(resolve => setImmediate(resolve));

// Exercise both real ends of the catalog-to-native adapter. Only the panel, worker and host are fakes.
async function catalog(t, options = {}) {
	const registrations = new Map(), replies = new Map(), calls = [], sent = [], messages = [];
	let worker, receive, close;
	const documents = [], shown = [];
	class Worker extends EventEmitter {
		constructor() { super(); worker = this; }
		postMessage(message) { sent.push(message); }
		terminate() { this.stopped = true; }
	}
	const panel = {
		reveal() {},
		webview: {
			postMessage(message) { messages.push(message); },
			onDidReceiveMessage(callback) { receive = callback; },
		},
		onDidDispose(callback) { close = callback; },
		dispose() { close(); },
	};
	const vscode = {
		env: { language: 'en' },
		ViewColumn: { Active: 1 },
		workspace: {
			textDocuments: documents,
			isTrusted: true, getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		window: {
			async showTextDocument(document) {
				shown.push(document);
				this.activeTextEditor = { document, selection: { isEmpty: true } };
			},
			createWebviewPanel: () => panel, showInputBox: () => '', showWarningMessage: () => 'Publish', showErrorMessage() {} },
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async executeCommand(name, data) {
				if (name === '_isle.databases.workspaceTrusted') return options.trusted !== false;
				assert.equal(name, '_isle.ozma.userView');
				calls.push(data);
				if (data.checkSource) return !options.retired;
				if (data.open && options.failOpen) throw Error('Opening failed');
				if (data.open) return { type: 'load' };
				if (data.disconnect) return options.disconnect ?? false;
				if (data.realtime || data.invalidate) return { type: 'action' };
				if (!data.closed) return new Promise(resolve => replies.set(data.session, resolve));
			},
		}
	};
	withDocuments(vscode, documents, options);
	const dir = path.resolve(__dirname, '..');
	let saved = options.profile ? [options.profile] : [];
	const memento = options.memento ?? new Map();
	const workspaceState = { get: key => key === 'connections' ? saved : memento.get(key), async update(key, value) { key === 'connections' ? saved = value : memento.set(key, value); } };
	const context = { extensionPath: path.join(dir, '../ozma'), subscriptions: [], workspaceState };
	const extension = { exports: {} };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module: extension, __dirname: dir, clearTimeout, process: { env: {} },
		setTimeout: options.setTimeout ?? setTimeout,
		require(id) {
			if (id === 'vscode') return vscode;
			if (id === 'node:worker_threads') return { Worker };
			if (id.endsWith('tokens.js')) return { register: () => () => {} };
			return require(id);
		},
	});
	extension.exports.activate(context, true);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	registrations.get('rscode.ozma.open')();
	await receive({ type: 'connect', profile: { engine: 'ozma', host: 'test' } });
	worker.emit('message', { items: options.items ?? [{ kind: 'View', schema: 'crm', name: 'projects' }] });
	const open = async id => {
		await receive({ type: 'crm', index: 0, argumentsText: JSON.stringify({ id }) });
		const request = sent.at(-1);
		assert.equal(request.args.id, id);
		worker.emit('message', { session: request.session, view: {} });
		await settle();
		return request.session;
	};
	return { open, close: () => close(), saved: () => saved, vscode, receive, documents, shown, worker, calls, replies, sent, messages, registrations, currentWorker: () => worker, deliver: message => receive(message) };
}

test('two UserViews keep independent replies and the session stays after the panel and the tabs close', async t => {
	const { open, close, worker, calls, replies, sent, registrations, deliver, messages } = await catalog(t);
	const first = await open(1);
	const second = await open(2);
	assert.notEqual(first, second);
	assert.equal(calls.some(data => data.closed), false);
	close();
	replies.get(second)(null);
	await settle();
	assert.ok(!worker.stopped);
	replies.get(first)({ type: 'load', offset: 10 });
	await settle();
	assert.equal(sent.at(-1).session, first);
	assert.equal(sent.at(-1).operation.offset, 10);
	worker.emit('message', { session: first, view: {} });
	await settle();
	replies.get(first)(null);
	await settle();
	assert.ok(!worker.stopped);
	await registrations.get('rscode.ozma.open')();
	messages.length = 0;
	await deliver({ type: 'ready' });
	assert.deepEqual(messages.map(m => m.type), ['setup', 'catalog']);
});

test('a single disconnect veto keeps every UserView and the worker live', async t => {
	const { open, receive, worker, calls, replies, sent } = await catalog(t);
	const first = await open(1);
	const second = await open(2);
	await receive({ type: 'disconnect' });
	const checks = calls.filter(data => data.disconnect);
	assert.equal(checks.length, 1);
	assert.deepEqual(new Set(checks[0].sessions), new Set([first, second]));
	assert.ok(!worker.stopped);
	for (const session of [first, second]) {
		replies.get(session)({ type: 'load' });
		await settle();
		assert.equal(sent.at(-1).session, session);
	}
});

test('reopened panel restores its catalog after a pending disconnect is vetoed', async t => {
	let veto;
	const disconnect = new Promise(resolve => { veto = resolve; });
	const { open, close, receive, deliver, registrations, messages, worker, sent } = await catalog(t, { disconnect });
	await open(1);
	const answer = receive({ type: 'disconnect' });
	close();
	await registrations.get('rscode.ozma.open')();
	messages.length = 0;
	await deliver({ type: 'ready' });
	veto(false);
	await answer;
	assert.ok(messages.some(message => message.type === 'catalog' && message.items[0].name === 'projects'));
	assert.ok(!worker.stopped);
	const count = sent.length;
	await receive({ type: 'query', text: 'select 1' });
	assert.equal(sent.length, count, 'the original panel can no longer post commands');
});

test('workspace trust is rechecked even if the host keeps its previous value', async t => {
	const options = { trusted: true };
	const { registrations, worker, currentWorker, deliver } = await catalog(t, options);
	const check = registrations.get('_isle.databases.checkTrust');
	assert.equal(typeof check, 'function');
	await check(false);
	assert.ok(!worker.stopped, 'an unverified command cannot disconnect the worker');
	options.trusted = false;
	await check(true);
	assert.equal(worker.stopped, true);
	const reconnect = async () => {
		await registrations.get('rscode.ozma.open')();
		await deliver({ type: 'connect', profile: { engine: 'ozma', host: 'test' } });
	};
	await reconnect();
	assert.equal(currentWorker(), worker);
	options.trusted = true;
	await check();
	await reconnect();
	assert.notEqual(currentWorker(), worker);
});

test('realtime uses a separate routing key and an event cannot consume or dispatch the normal reply', async t => {
	const { open, registrations, worker, calls, replies, sent } = await catalog(t);
	const session = await open(1);
	const { routingKey } = calls.find(data => data.open);
	assert.ok(routingKey && routingKey !== session);
	const watch = registrations.get('_isle.ozma.watch');
	const token = require('node:crypto').randomUUID();
	const base = sent.length;
	await watch(session, [token]);
	assert.equal(sent.length, base);
	await watch(routingKey, [token]);
	assert.equal(sent.at(-1).type, 'watch');
	assert.equal(sent.at(-1).session, session);
	assert.deepEqual([...sent.at(-1).tokens], [token]);
	const pending = replies.get(session);
	worker.emit('message', { session, realtime: { online: true, pages: [{ token, kind: 'reload' }] } });
	await settle();
	assert.equal(calls.at(-1).realtime.pages[0].token, token);
	assert.equal(sent.length, base + 1);
	pending({ type: 'load', realtime: token });
	await settle();
	assert.equal(sent.at(-1).operation.realtime, token);
	worker.emit('message', { session, view: {} });
	await settle();
	replies.get(session)(null);
	await settle();
	assert.equal(sent.at(-1).type, 'watch');
	assert.equal(sent.at(-1).tokens.length, 0);
});

test('openTab from draft FunQL isolates a named child and resumes the same parent after success and failure', async t => {
	const options = {};
	const { receive, close, worker, calls, replies, sent } = await catalog(t, options);
	await receive({ type: 'crm', index: 0, mode: 'funql', text: 'select 1', argumentsText: '{"parent":1}' });
	const parent = sent.at(-1).session;
	worker.emit('message', { session: parent, view: {} });
	await settle();
	const target = { schema: 'other', name: 'entry', args: { owner: 7 }, new: true };
	const operation = { type: 'openTab', target, defaults: { title: 'Example' } };
	replies.get(parent)(operation);
	await settle();
	const child = sent.at(-1);
	assert.notEqual(child.session, parent);
	assert.equal(child.operation.type, 'load');
	assert.equal(child.item.schema, target.schema);
	assert.equal(child.item.name, target.name);
	assert.deepEqual(child.args, target.args);
	assert.equal(child.text, undefined);
	const opened = calls.find(c => c.open && c.session === child.session);
	assert.deepEqual(opened.target, target);
	assert.deepEqual(opened.defaults, operation.defaults);
	assert.ok(!opened.title.includes('Draft'));
	assert.ok(calls.some(c => c.session === parent && c.resume && !c.error));
	worker.emit('message', { session: child.session, view: {} });
	await settle();
	await receive({ type: 'disconnect' });
	assert.deepEqual(new Set(calls.find(c => c.disconnect).sessions), new Set([parent, child.session]));
	options.failOpen = true;
	replies.get(parent)(operation);
	await settle();
	assert.ok(calls.some(c => c.session === parent && c.resume && c.error));
	close();
	replies.get(parent)(null);
	await settle();
	assert.ok(!worker.stopped);
	replies.get(child.session)(null);
	await settle();
	assert.ok(!worker.stopped);
});

test('worker invalidation reaches unmonitored tabs after an uncertain write and revoked access without consuming their replies', async t => {
	const { open, worker, calls, replies, sent } = await catalog(t);
	const first = await open(1), second = await open(2);
	const pending = replies.get(second);
	const before = sent.length;
	const request = sent.find(data => data.type === 'userView' && data.session === first);
	assert.ok(request);
	const original = global.fetch;
	const db = await require('../../ozma/driver').connect({ host: 'https://example.test/api' });
	t.after(() => { db.close(); global.fetch = original; });
	global.fetch = async url => new Response(null, { status: url.endsWith('/transaction/') ? 503 : 403 });
	db.catalog = async () => [];
	let handle;
	const results = [];
	const parentPort = {
		on(_, receive) { handle = receive; },
		postMessage(data) {
			if (data.invalidate) worker.emit('message', data);
			else results.push(data);
		},
	};
	runInNewContext(readFileSync(path.join(__dirname, '../worker.js'), 'utf8'), {
		require(id) {
			if (id === 'node:worker_threads') return { parentPort, workerData: { profile: { engine: 'ozma' } } };
			if (id === './drivers') return { connect: async () => db };
			if (id === './vault') return require('../vault');
			return require(id);
		},
	});
	await handle({ type: 'catalog' });
	const entity = { schema: 'crm', name: 'projects' };
	const save = { type: 'save', operations: [{ type: 'update', entity, id: 1, fields: { score: 9 } }] };
	await handle({ ...request, operation: save });
	await settle();
	assert.equal(results.at(-1).uncertain, true);
	const generation = (session, reason) => calls.find(c => c.session === session && c.invalidate?.reason === reason)?.invalidate.generation;
	const write = generation(first, 'write');
	assert.ok(Number.isSafeInteger(write) && write === generation(second, 'write'));
	await handle({ ...request, operation: { type: 'load', scope: 0, offset: 0, limit: 50, pageMode: 'auto', autoPage: true } });
	await settle();
	assert.equal(results.at(-1).reload, true);
	const revoked = generation(first, 'access');
	assert.ok(revoked > write && revoked === generation(second, 'access'));
	assert.equal(replies.get(second), pending);
	assert.equal(sent.length, before);
});

test('UserView source opens in the FunQL editor and reuses an unsaved document with the current arguments', async t => {
	const items = [
		{ kind: 'View', schema: 'crm', name: 'projects', id: 1 },
		{ kind: 'Action', schema: 'other', name: 'projects', id: 1 },
		{ kind: 'View', schema: 'other', name: 'projects', id: 3 },
	];
	const { open, worker, calls, replies, sent, documents, shown, registrations, messages } = await catalog(t, { items });
	const session = await open(1);
	const edit = async id => {
		replies.get(session)({ type: 'editSource', target: { schema: 'other', name: 'projects' }, args: { id } });
		await settle();
		const request = sent.at(-1);
		assert.equal(request.type, 'viewSource');
		assert.equal(request.session, session);
		assert.deepEqual(request.target, { schema: 'other', name: 'projects' });
		worker.emit('message', { session, sourceId: request.sourceId, item: items[2], source: 'select ' + id, revision: 'r' + id });
		await settle();
		assert.equal(calls.at(-1).resume, true);
	};
	await edit(2);
	assert.equal(documents[0].languageId, 'funql');
	assert.equal(documents[0].getText(), 'select 2');
	documents[0].edit('select 22');
	await edit(3);
	assert.equal(documents.length, 1);
	assert.deepEqual(shown, [documents[0], documents[0]]);
	assert.equal(documents[0].getText(), 'select 22');
	assert.equal(calls.some(data => JSON.stringify(data).includes('select ')), false);
	assert.equal(messages.some(data => JSON.stringify(data).includes('select ')), false);
	registrations.get('rscode.ozma.fromEditor')();
	const { draft } = messages.at(-1);
	assert.equal(draft.index, 2);
	assert.equal(draft.revision, 'r2');
	assert.equal(draft.text, 'select 22');
	assert.deepEqual(JSON.parse(draft.argumentsText), { id: 3 });
});

test('UserView source requests keep origin-only drafts out of the worker and reject a retired tab or target', async t => {
	const opts = { items: [{ kind: 'View', schema: 'crm', name: 'projects', id: 7 }, { id: 8, schema: 'crm', name: 'tasks', kind: 'View' }] };
	const { deliver, worker, calls, replies, sent, documents } = await catalog(t, opts);
	await deliver({ type: 'crm', index: 0, mode: 'funql', text: 'select 17', revision: 'v1', argumentsText: '{}' });
	const { session } = sent.at(-1);
	worker.emit('message', { session, view: {} });
	await settle();
	const start = sent.length;
	replies.get(session)({ type: 'editSource', args: {} });
	await settle();
	assert.equal(sent.length, start);
	assert.equal(documents[0].getText(), 'select 17');
	const operation = { type: 'editSource', target: { schema: 'crm', name: 'tasks' }, args: {} };
	for (const invalid of ['target', 'check', 'access']) {
		replies.get(session)(operation);
		await settle();
		const request = sent.at(-1);
		assert.equal(request.type, 'viewSource');
		assert.equal(request.text, undefined);
		opts.retired = invalid === 'check';
		if (invalid === 'access') worker.emit('message', { invalidate: { reason: 'access', generation: 9 } });
		const item = invalid === 'target' ? opts.items[0] : { id: 8, schema: 'crm', name: 'tasks', kind: 'View' };
		worker.emit('message', { session, sourceId: request.sourceId, item, source: 'select 18', revision: 'v2' });
		await settle();
		assert.equal(documents.length, 1);
		assert.equal(calls.at(-1).resume, true);
		assert.ok(calls.at(-1).error);
		opts.retired = false;
	}
	assert.equal(calls.some(args => JSON.stringify(args).includes('select ')), false);
});

test('UserView source keeps separate editors for the server and each preview of the same FunQL', async t => {
	const items = [{ kind: 'View', schema: 'crm', name: 'projects', id: 1 }];
	const { open, deliver, worker, shown, sent, replies } = await catalog(t, { items });
	const edit = async (session, server) => {
		replies.get(session)({ type: 'editSource', args: {} });
		await settle();
		if (server) {
			worker.emit('message', { session, sourceId: sent.at(-1).sourceId, item: items[0], source: 'select 1', revision: 'r1' });
			await settle();
		}
		return shown.at(-1);
	};
	const server = await open(3);
	const published = await edit(server, true);
	const preview = async () => {
		await deliver({ type: 'crm', index: 0, mode: 'funql', text: 'select 2', revision: 'r1', argumentsText: '{}' });
		const { session } = sent.at(-1);
		worker.emit('message', { session, view: {} });
		await settle();
		return session;
	};
	const one = await preview(), two = await preview();
	const first = await edit(one);
	assert.equal(first.getText(), 'select 2');
	const second = await edit(two);
	first.text = 'select 22';
	assert.equal(second.getText(), 'select 2');
	assert.equal(await edit(one), first);
	assert.equal(await edit(server, true), published);
	assert.equal(published.getText(), 'select 1');
});

test('an old catalog reply cannot replace the source or revision in a reopened panel', async t => {
	const items = [{ kind: 'View', schema: 'crm', name: 'reports', id: 4 }];
	const { open, close, deliver, worker, registrations, messages, sent, documents } = await catalog(t, { items });
	await open(1);
	const opened = deliver({ type: 'editor', index: 0, text: 'select 1', mode: 'funql', revision: 'v1' });
	await settle();
	worker.emit('message', { source: 'select 1', revision: 'v1' });
	await opened;
	// Edits keep the revision they started from; a clean document would follow the publish.
	documents[0].edit('select 1');
	for (const type of ['publish', 'source']) {
		await deliver({ type, index: 0, text: 'select 2', revision: 'v1' });
		assert.equal(sent.at(-1).type, type);
		close();
		messages.length = 0;
		registrations.get('rscode.ozma.fromEditor')();
		await deliver({ type: 'ready' });
		worker.emit('message', type === 'publish' ? { published: true, revision: 'v2' } : { source: 'select 3', revision: 'v3' });
		await settle();
		assert.deepEqual(messages.map(m => m.type), ['setup', 'catalog']);
		assert.equal(messages[1].draft.revision, 'v1');
		assert.equal(messages[1].draft.text, 'select 1');
	}
});

test('reconnecting after a failed pending request does not forward the previous editor draft', async t => {
	const items = [{ kind: 'View', schema: 'crm', name: 'reports', id: 4 }];
	const { open, close, deliver, worker, registrations, messages, currentWorker } = await catalog(t, { items });
	await open(1);
	const opened = deliver({ type: 'editor', index: 0, text: 'select 1', mode: 'funql', revision: 'v1', argumentsText: '{"id":1}' });
	await settle();
	worker.emit('message', { source: 'select 1', revision: 'v1' });
	await opened;
	await deliver({ type: 'source', index: 0 });
	close();
	registrations.get('rscode.ozma.fromEditor')();
	await deliver({ type: 'ready' });
	worker.emit('exit', 1);
	await deliver({ type: 'connect', profile: { name: 'new', engine: 'ozma', host: 'test' } });
	currentWorker().emit('message', { items });
	await settle();
	assert.equal(messages.at(-1).type, 'catalog');
	assert.equal(messages.at(-1).draft, undefined);
});

test('an editor model abandoned before showing is not reused on retry', async t => {
	const items = [{ kind: 'View', schema: 'crm', name: 'projects', id: 1 }];
	const opts = { items, onCreate: () => { opts.retired = true; } };
	const { open, replies, sent, worker, shown } = await catalog(t, opts);
	const session = await open(1);
	const edit = async n => {
		replies.get(session)({ type: 'editSource', args: {} });
		await settle();
		worker.emit('message', { session, sourceId: sent.at(-1).sourceId, item: items[0], source: 'select ' + n, revision: 'v' + n });
		await settle();
	};
	await edit(1);
	assert.equal(shown.length, 0);
	opts.retired = false;
	opts.onCreate = undefined;
	await edit(2);
	assert.equal(shown.length, 1);
	assert.equal(shown[0].getText(), 'select 2');
});

test('UserView source documents outlive their login and keep the revision their edits started from', async t => {
	const profile = { id: 'primary', name: 'Ozma', engine: 'ozma', host: 'test' };
	const items = [{ kind: 'View', schema: 'crm', name: 'orders', id: 12 }];
	const { deliver, currentWorker, sent, documents, messages, replies, registrations } = await catalog(t, { items, profile, disconnect: true });
	const connect = async () => {
		await deliver({ type: 'disconnect' });
		await deliver({ type: 'connect', id: profile.id });
		currentWorker().emit('message', { items });
	};
	const edit = async n => {
		await deliver({ type: 'crm', index: 0, argumentsText: '{}' });
		const { session } = sent.at(-1);
		currentWorker().emit('message', { session, view: {} });
		await settle();
		replies.get(session)({ type: 'editSource', args: {} });
		await settle();
		currentWorker().emit('message', { session, sourceId: sent.at(-1).sourceId, item: items[0], source: 'select ' + n, revision: 'r' + n });
		await settle();
	};
	await connect();
	await edit(1);
	documents[0].edit('select 11');
	const { length } = messages;
	await deliver({ type: 'disconnect' });
	registrations.get('rscode.ozma.fromEditor')();
	assert.equal(messages.slice(length).some(message => message.draft), false, 'its connection is closed');
	assert.match(await documents[0].save(), /^Connect Ozma to reach this code\. Your changes are kept/);
	assert.equal(documents[0].isDirty, true);
	await connect();
	await edit(2);
	assert.deepEqual(documents.map(d => d.text), ['select 11']);
	registrations.get('rscode.ozma.fromEditor')();
	const { draft } = messages.findLast(message => message.draft);
	assert.deepEqual([draft.text, draft.revision], ['select 11', 'r1']);
});

test('UserView source keeps the publish baseline tied to its object, editor and connection', async () => {
	const port = new EventEmitter();
	const item = { id: 3, schema: 'crm', name: 'projects', kind: 'View' };
	const action = { ...item, kind: 'Action' };
	let source = 'select 1', notified, writes = 0;
	const db = {
		onInvalidate: callback => { notified = callback; },
		catalog: () => [action, item],
		async source(selected) {
			assert.equal(selected, item);
			return source;
		},
		async publish(selected, original, next) {
			writes++;
			assert.equal(selected, item);
			assert.equal(original, source);
			source = next;
		}
	};
	runInNewContext(readFileSync(path.join(__dirname, '../worker.js'), 'utf8'), {
		require(id) {
			if (id === 'node:worker_threads') return { parentPort: port, workerData: { profile: { engine: 'ozma' } } };
			if (id === './drivers') return { connect: async () => db };
			if (id === './vault') return require('../vault');
			if (id === './shared') return require('../shared');
			return require(id);
		},
	});
	const request = message => new Promise(resolve => {
		port.postMessage = resolve;
		port.emit('message', message);
	});
	await request({ type: 'catalog' });
	const panel = await request({ type: 'source', index: 1 });
	const read = { type: 'viewSource', target: { schema: item.schema, name: item.name }, session: 'current', sourceId: 'first' };
	const editor = await request(read);
	assert.equal(editor.source, 'select 1');
	assert.equal(editor.session, 'current');
	assert.equal(editor.sourceId, 'first');
	assert.equal(typeof editor.revision, 'string');
	assert.equal(editor.revision, panel.revision);
	assert.equal((await request({ ...read, target: { schema: 'other', name: item.name } })).source, undefined);
	const publish = { type: 'publish', index: 1, text: 'select 3', revision: editor.revision };
	assert.ok((await request({ ...publish, index: 0 })).error);
	source = 'select 2';
	const refreshed = await request({ type: 'source', index: 1 });
	assert.notEqual(refreshed.revision, editor.revision);
	assert.ok((await request(publish)).error);
	assert.equal(writes, 0);
	const result = await request({ ...publish, revision: refreshed.revision });
	assert.equal(result.published, true);
	assert.notEqual(result.revision, refreshed.revision);
	assert.ok((await request({ ...publish, text: 'select 4', revision: refreshed.revision })).error);
	assert.equal(writes, 1);
	const calls = [];
	port.postMessage = data => calls.push(data);
	port.emit('message', read);
	notified({ generation: 2, reason: 'access' });
	await settle();
	const last = calls.find(data => data.sourceId === 'first');
	assert.equal(last.source, undefined);
	assert.ok(last.error);
});

test('deferred labels use one private read, independent of tab replies and the catalog', async t => {
	const options = {};
	const { open, registrations, worker, calls, replies, sent, receive, messages } = await catalog(t, options);
	const first = await open(1), second = await open(2);
	const { routingKey } = calls.find(data => data.open && data.session === first);
	const labels = registrations.get('_isle.ozma.labels');
	assert.equal(typeof labels, 'function');
	const source = { entity: { schema: 'crm', name: 'people' }, view: { schema: 'crm', name: 'team', args: { team: 1 } } };
	const request = { source, ids: [1, 2] };
	const count = sent.length, before = messages.length;
	await labels(first, request);
	await labels(routingKey, { ...request, ids: Array(251).fill(1) });
	await labels(routingKey, { ...request, ids: [1.2] });
	await labels(routingKey, { ...request, source: { entity: { schema: '../bad', name: 'x' } } });
	await labels(routingKey, { ...request, type: 'action' });
	await receive({ type: 'labels', routingKey, ...request });
	assert.equal(sent.length, count);
	const result = labels(routingKey, request);
	await settle();
	const { labelId, session } = sent.at(-1);
	assert.ok(labelId);
	assert.equal(session, first);
	assert.deepEqual(sent.at(-1).source, source);
	await labels(routingKey, request);
	assert.equal(sent.length, count + 1);
	const answer = { generation: 0, options: [{ id: 1, label: 'North' }] };
	const callsBefore = calls.length;
	worker.emit('message', { session: second, labelId, ...answer });
	worker.emit('message', { session, labelId: 'stale', ...answer });
	replies.get(first)({ type: 'save', operations: [] });
	await settle();
	assert.equal(sent.at(-1).operation.type, 'save');
	assert.equal(calls.length, callsBefore);
	worker.emit('message', { session, labelId, ...answer });
	assert.deepEqual(await result, answer);
	assert.equal(messages.length, before);
	const pending = labels(routingKey, request);
	await settle();
	const old = sent.at(-1).labelId;
	worker.emit('message', { invalidate: { reason: 'access', generation: 1 } });
	assert.equal(await pending, undefined);
	worker.emit('message', { session, labelId: old, ...answer });
	await settle();
	assert.equal(calls.at(-1).invalidate.reason, 'access');
	const active = labels(routingKey, request);
	await settle();
	options.trusted = false;
	await registrations.get('_isle.databases.checkTrust')();
	assert.equal(await active, undefined);
	assert.ok(worker.stopped);
});

test('deferred labels worker accepts only bounded Ozma options and correlates errors', async () => {
	let handle, invalidate;
	const sent = [], reads = [];
	const db = {
		onInvalidate(fn) { invalidate = fn; },
		async catalog() { return []; },
		async userView({ operation }) {
			reads.push(operation);
			if (operation.ids[0] === 2) throw Error('not returned');
			if (operation.ids[0] === 3) invalidate({ reason: 'auth', generation: 1 });
			return { options: [{ id: 1, label: 'Name' }] };
		}
	};
	const parentPort = { on(_, fn) { handle = fn; }, postMessage(data) { sent.push(data); } };
	const profile = { engine: 'ozma' };
	runInNewContext(readFileSync(path.join(__dirname, '../worker.js'), 'utf8'), {
		require(id) {
			if (id === 'node:worker_threads') return { parentPort, workerData: { profile } };
			if (id === './drivers') return { connect: async () => db };
			if (id === './vault') return require('../vault');
			return require(id);
		},
	});
	await handle({ type: 'catalog' });
	const msg = { type: 'labels', session: 'one', labelId: 'key', source: { entity: { schema: 'crm', name: 'people' } }, ids: [1], operation: { type: 'save' } };
	await handle(msg);
	assert.equal(reads.length, 1);
	assert.equal(reads[0].type, 'options');
	assert.equal(reads[0].limit, 1);
	assert.equal(reads[0].offset, 0);
	assert.equal(sent.at(-1).labelId, 'key');
	assert.equal(sent.at(-1).options[0].label, 'Name');
	await handle({ ...msg, ids: [2] });
	assert.equal(sent.at(-1).labelId, 'key');
	assert.equal(sent.at(-1).options, undefined);
	await handle({ ...msg, ids: [3] });
	assert.equal(sent.at(-1).labelId, 'key');
	assert.equal(sent.at(-1).options, undefined);
	await handle({ ...msg, ids: Array(251).fill(1) });
	profile.engine = 'other';
	await handle(msg);
	assert.equal(reads.length, 3);
});

test('deferred labels can finish after the same tab starts opening its FunQL source', async t => {
	const items = [{ kind: 'View', schema: 'crm', name: 'projects', id: 1 }];
	const { open, worker, calls, replies, sent, documents, registrations } = await catalog(t, { items });
	const session = await open(1);
	const { routingKey } = calls.find(data => data.open && data.session === session);
	const result = registrations.get('_isle.ozma.labels')(routingKey, { source: { entity: { schema: 'crm', name: 'projects' } }, ids: [1] });
	await settle();
	const { labelId } = sent.at(-1);
	assert.ok(labelId);
	replies.get(session)({ type: 'editSource', args: { id: 1 } });
	await settle();
	const { sourceId } = sent.at(-1);
	assert.ok(sourceId);
	const answer = { generation: 0, options: [{ id: 1, label: 'First' }] };
	worker.emit('message', { session, labelId, ...answer });
	await settle();
	assert.equal(documents.length, 0);
	assert.equal(calls.some(data => data.resume || data.options), false);
	worker.emit('message', { session, sourceId, item: items[0], source: 'select 1', revision: 'r1' });
	await settle();
	assert.equal(documents[0].getText(), 'select 1');
	assert.equal(calls.at(-1).resume, true);
	assert.deepEqual(await Promise.race([result, settle().then(() => 'lookup still pending')]), answer);
});

// Holds back only the idle timer, so that a test can expire it.
function idleClock() {
	let expire;
	return {
		setTimeout: (run, delay, ...args) => delay === 30 * 60 * 1000 ? (expire = run, setTimeout(() => {}, 0)) : setTimeout(run, delay, ...args),
		expire: () => expire(),
	};
}

test('a session ends after 30 minutes without a request, unless a UserView has unsaved changes', async t => {
	const clock = idleClock();
	const options = { setTimeout: clock.setTimeout, disconnect: false };
	const { open, close, worker, calls, registrations, deliver, messages } = await catalog(t, options);
	await open(1);
	close();
	await clock.expire();
	assert.equal(calls.filter(data => data.disconnect).length, 1);
	assert.ok(!worker.stopped, 'the veto keeps the session');
	options.disconnect = true;
	await clock.expire();
	assert.equal(worker.stopped, true);
	await registrations.get('rscode.ozma.open')();
	messages.length = 0;
	await deliver({ type: 'ready' });
	assert.deepEqual(messages.map(m => m.type), ['setup', 'home']);
});

test('closing the panel keeps the session and drops the reply it was waiting for', async t => {
	const { close, worker, deliver, registrations, messages } = await catalog(t);
	await deliver({ type: 'query', text: 'select 1' });
	close();
	await registrations.get('rscode.ozma.open')();
	messages.length = 0;
	await deliver({ type: 'ready' });
	worker.emit('message', { result: { columns: ['secret'], rows: [] } });
	await settle();
	assert.ok(!worker.stopped);
	assert.deepEqual(messages.map(m => m.type), ['setup', 'catalog']);
});

test('a connection that fails after its panel closed leaves no worker behind', async t => {
	const { receive, deliver, close, currentWorker, registrations, messages, worker } = await catalog(t, { disconnect: true });
	await deliver({ type: 'disconnect' });
	await deliver({ type: 'connect', profile: { engine: 'ozma', host: 'test' } });
	close();
	await registrations.get('rscode.ozma.open')();
	messages.length = 0;
	currentWorker().emit('message', { error: 'refused' });
	await settle();
	assert.notEqual(currentWorker(), worker);
	assert.equal(currentWorker().stopped, true);
	assert.equal(messages.at(-1).type, 'home');
});

test('saved connections are renamed, marked, ordered by use and forgotten after a confirmation', async t => {
	const profile = { id: 'one', name: 'Old', engine: 'ozma', host: 'test' };
	const { deliver, vscode, saved, messages, currentWorker, registrations } = await catalog(t, { profile, disconnect: true });
	await deliver({ type: 'disconnect' });
	await deliver({ type: 'production', id: 'one' });
	assert.equal(saved()[0].production, true);
	assert.equal(messages.at(-1).profiles[0].production, true);
	vscode.window.showInputBox = async ({ value }) => value === 'Old' ? ' New ' : '';
	await deliver({ type: 'rename', id: 'one' });
	assert.equal(saved()[0].name, 'New');
	await deliver({ type: 'connect', id: 'one' });
	currentWorker().emit('message', { items: [] });
	await settle();
	assert.ok(saved()[0].used > 0);
	assert.equal(messages.at(-1).production, true);
	const { sources: [source] } = await registrations.get('_isle.databases.agent')({ type: 'sources' });
	assert.equal(source.production, true);
	await deliver({ type: 'disconnect' });
	vscode.window.showWarningMessage = async () => undefined;
	await deliver({ type: 'forget', id: 'one' });
	assert.equal(saved().length, 1);
	vscode.window.showWarningMessage = async () => 'Forget';
	await deliver({ type: 'forget', id: 'one' });
	assert.equal(saved().length, 0);
});

test('a write on a production connection asks first, a read does not', async t => {
	const profile = { id: 'one', name: 'Shop', engine: 'sqlite', path: '/tmp/shop.db', production: true };
	const registrations = new Map(), sent = [], messages = [], asked = [];
	let receive, worker, answer;
	class Worker extends EventEmitter {
		constructor() { super(); worker = this; }
		postMessage(message) { sent.push(message); }
		terminate() {}
	}
	const vscode = {
		ViewColumn: { Active: 1 },
		workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		extensions: { getExtension: () => undefined },
		window: {
			createWebviewPanel: () => ({ reveal() {}, onDidDispose() {}, webview: {
				postMessage(message) { messages.push(message); }, onDidReceiveMessage(callback) { receive = callback; } } }),
			showWarningMessage: async (title, options) => { asked.push([title, options.detail]); return answer; },
			showErrorMessage() {},
		},
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async getCommands() { return ['_isle.agents.askData']; },
			async executeCommand(name, data) { if (name === '_isle.agents.askData') asked.push(data); },
		},
	};
	const dir = path.resolve(__dirname, '..');
	const context = { extensionPath: dir, subscriptions: [], workspaceState: { get: () => [profile], async update() {} } };
	const module = { exports: {} };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module, __dirname: dir, setTimeout, clearTimeout, process: { env: {} },
		require: id => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker } : require(id),
	});
	module.exports.activate(context);
	t.after(() => context.subscriptions.forEach(item => item?.dispose?.()));
	await settle();
	registrations.get('rscode.databases.open')();
	await receive({ type: 'connect', id: 'one' });
	worker.emit('message', { items: [{ name: 'orders', kind: 'Table' }] });
	await settle();
	await receive({ type: 'ready' });
	await settle();
	assert.ok(messages.some(m => m.type === 'askable'));
	const reply = async message => {
		const count = sent.length;
		await receive(message);
		if (sent.length === count) return false;
		worker.emit('message', { result: { columns: [], rows: [] }, text: message.text });
		await settle();
		return true;
	};
	assert.equal(await reply({ type: 'query', text: 'select * from orders' }), true);
	assert.equal(asked.length, 0);
	assert.equal(await reply({ type: 'query', text: 'delete from orders' }), false);
	assert.equal(messages.at(-1).type, 'cancelled');
	assert.match(asked[0][0], /Shop/);
	assert.match(asked[0][1], /delete from orders/);
	// Reads run at once, whatever words they contain. A statement the check doubts asks.
	const reads = ['select 1;', '-- pg_read_file\nselect \'delete\' as "update" from orders', 'with a as (select 1) select * from a',
		'explain query plan select replace(note, \'a\', \'b\') from orders', 'select o.id, o.total from orders o where o.id in (1.5, .5)'];
	const count = asked.length;
	for (const text of reads) assert.equal(await reply({ type: 'query', text }), true, text);
	assert.equal(asked.length, count);
	for (const text of ['select 1.0into outfile', 'select readfile(\'x\') from orders', 'select :id', 'select 1; select 2']) {
		assert.equal(await reply({ type: 'query', text }), false, text);
		assert.match(asked.at(-1)[1], /select/);
	}
	// What does not fit is counted, and neither blank lines nor a long comment push the end out of sight.
	await reply({ type: 'query', text: `-- ${'a'.repeat(2000)}\ndelete from orders` });
	assert.match(asked.at(-1)[1], /-- a+\n[^]*\d+ more rows are not shown[^]*delete from orders$/);
	// Many short lines take as much room as a long one.
	await reply({ type: 'query', text: `select 1;\n${'--\n'.repeat(100)}delete from orders` });
	assert.match(asked.at(-1)[1], /select 1;\n[^]*90 more rows are not shown[^]*delete from orders$/);
	assert.ok(asked.at(-1)[1].split('\n').length < 20);
	await reply({ type: 'query', text: 'delete from orders -- \u202e1=di erehw\u200b' });
	assert.match(asked.at(-1)[1], /\\u\{202e\}1=di erehw\\u\{200b\}$/);
	await reply({ type: 'query', text: `select 1;${'\n'.repeat(300)}delete from orders` });
	assert.match(asked.at(-1)[1], /select 1;\ndelete from orders$/);
	answer = 'Run on Production';
	assert.equal(await reply({ type: 'query', text: 'delete from orders' }), true);

	await receive({ type: 'ask', text: 'Look at /tmp/shop.db' });
	const { source, text } = asked.at(-1);
	assert.deepEqual([source.name, source.engine, source.production], ['Shop', 'sqlite', true]);
	assert.equal(text, 'Look at [hidden]');

	const agent = registrations.get('_isle.databases.agent');
	const check = async query => JSON.parse(JSON.stringify(await agent({ type: 'check', source: source.id, text: query })));
	const before = sent.length;
	assert.deepEqual(await check('select 1'), {});
	assert.match((await check('drop table orders')).error, /Only a read query/);
	assert.match((await agent({ type: 'check', source: 'gone', text: 'select 1' })).error, /no longer connected/);
	assert.equal(sent.length, before, 'a check never reaches the database');
});
