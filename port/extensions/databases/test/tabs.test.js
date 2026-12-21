'use strict';

const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');

const settle = () => new Promise(resolve => setImmediate(resolve));

// Exercise both real ends of the catalog-to-native adapter. Only the panel, worker and host are fakes.
async function catalog(t, options = {}) {
	const registrations = new Map(), replies = new Map(), calls = [], sent = [], messages = [];
	let worker, receive, close;
	class Worker extends EventEmitter {
		constructor() { super(); worker = this; }
		postMessage(message) { sent.push(message); }
		terminate() { this.stopped = true; }
	}
	const panel = {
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
		workspace: { isTrusted: true, getConfiguration: () => ({ get() {} }), onDidChangeConfiguration() {} },
		window: { createWebviewPanel: () => panel, showInputBox: () => '', showErrorMessage() {} },
		commands: {
			registerCommand(name, fn) { registrations.set(name, fn); },
			async executeCommand(name, data) {
				if (name === '_isle.databases.workspaceTrusted') return options.trusted !== false;
				assert.equal(name, '_isle.ozma.userView');
				calls.push(data);
				if (data.open && options.failOpen) throw Error('Opening failed');
				if (data.open) return { type: 'load' };
				if (data.disconnect) return options.disconnect ?? false;
				if (data.realtime || data.invalidate) return { type: 'action' };
				if (!data.closed) return new Promise(resolve => replies.set(data.session, resolve));
			},
		}
	};
	const dir = path.resolve(__dirname, '..');
	const context = { extensionPath: path.join(dir, '../ozma'), subscriptions: [], workspaceState: { get: () => [] } };
	const extension = { exports: {} };
	runInNewContext(readFileSync(path.join(dir, 'extension.js'), 'utf8'), {
		module: extension, __dirname: dir, setTimeout, clearTimeout, process: { env: {} },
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
	worker.emit('message', { items: [{ kind: 'View', schema: 'crm', name: 'projects' }] });
	const open = async id => {
		await receive({ type: 'crm', index: 0, argumentsText: JSON.stringify({ id }) });
		const request = sent.at(-1);
		assert.equal(request.args.id, id);
		worker.emit('message', { session: request.session, view: {} });
		await settle();
		return request.session;
	};
	return { open, close, receive, worker, calls, replies, sent, messages, registrations, currentWorker: () => worker, deliver: message => receive(message) };
}

test('two UserViews keep independent replies after the catalog panel closes until the last tab closes', async t => {
	const { open, close, worker, calls, replies, sent } = await catalog(t);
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
	assert.equal(worker.stopped, true);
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
	assert.equal(worker.stopped, true);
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
