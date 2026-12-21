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
				if (data.open) return { type: 'load' };
				if (data.disconnect) return options.disconnect ?? false;
				if (data.realtime) return { type: 'action' };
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
