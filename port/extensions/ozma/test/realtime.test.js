'use strict';

const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { connect } = require('../driver');

const id = () => randomUUID().replaceAll('-', '');
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = { schema: 'crm', name: 'items' };
const row = (n, value = String(n)) => ({ mainId: n, values: [{ value }] });
const attributes = { type: 'table', lazy_load: { pagination: { per_page: 10 } } };
const projection = { attributes, columnAttributes: [{}], argumentAttributes: {} };

async function fixture(t, host = 'https://example.test/api') {
	const original = { fetch, WebSocket: global.WebSocket };
	const sockets = [], tickets = [], reads = [], events = [];
	const secret = randomUUID(), topic = id();
	const snapshot = (rev = 0, cursor = id()) => ({ schema: 1, topics: { [topic]: rev }, cursor });
	const state = {
		sockets, tickets, reads, events, secret, topic, snapshot,
		realtime: snapshot(), attrs: attributes, denied: false, permissions: 0,
	};
	global.WebSocket = class Socket {
		static OPEN = 1;
		readyState = 0;
		sent = [];
		constructor(url) { this.url = String(url); sockets.push(this); }
		open() { this.readyState = 1; this.onopen(); }
		send(message) { this.sent.push(message); }
		close() { this.readyState = 3; this.onclose?.(); }
		receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
		subscription() { return JSON.parse(this.sent.at(-1)); }
	};
	global.fetch = async (url, options) => {
		if (url.endsWith('/realtime-ticket')) {
			const ticket = id();
			tickets.push({ url, options, ticket });
			return Response.json({ ticket });
		}
		if (url.endsWith('/info')) {
			state.permissions++;
			if (state.denied) return new Response(null, { status: 403 });
			if (state.unavailable) return new Response(null, { status: 503 });
			return Response.json({ access: state.access ?? { select: true }, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		const body = JSON.parse(options.body);
		reads.push(body);
		const { offset, limit } = body.chunk;
		const info = { columns: [{ name: 'name' }] };
		if (state.entity) info.mainEntity = { entity: item };
		const rows = Array.from({ length: limit }, (_, i) => row(offset + i));
		return Response.json({ info, realtime: state.realtime, result: { ...projection, attributes: state.attrs, rows } });
	};
	const db = await connect({ host }, secret);
	t.after(() => { db.close(); Object.assign(global, original); });
	state.load = (operation = {}, session = 'one') => db.userView({
		session, item, args: {}, language: 'en',
		operation: { type: 'load', offset: 0, limit: 10, pageMode: 'pages', scope: 0, ...operation },
	});
	state.watch = (tokens, session = 'one') => db.watch(session, tokens, event => events.push({ session, ...event }));
	state.changes = () => events.flatMap(e => e.pages || []);
	return state;
}

test('realtime waits for a native commit, projects a socket delta from the unsliced window and acknowledges it once', async t => {
	const f = await fixture(t);
	const first = await f.load();
	assert.equal(f.reads[0].realtimeRows, true);
	assert.equal(first.view.realtime, undefined);
	assert.ok(first.pageToken && !JSON.stringify(first).includes(f.realtime.cursor));
	assert.equal(f.tickets.length, 0);
	f.watch([first.pageToken], 'foreign');
	await tick();
	assert.equal(f.tickets.length, 0);
	f.watch([first.pageToken]);
	await tick();
	const [ws] = f.sockets, [auth] = f.tickets;
	assert.equal(auth.url, 'https://example.test/api/views/realtime-ticket');
	assert.equal(auth.options.method, 'POST');
	assert.equal(auth.options.redirect, 'error');
	assert.ok(auth.options.headers.authorization === 'Bearer ' + f.secret);
	assert.equal(ws.url, 'wss://example.test/api/views/realtime');
	ws.open();
	assert.ok(ws.sent[0] === auth.ticket);
	assert.deepEqual(ws.subscription(), { topics: [f.topic], cursors: [f.realtime.cursor] });
	ws.receive({ schema: 1, topics: { [f.topic]: 0 } });
	const page = await f.load({ cursor: first.cursor, offset: 10 });
	assert.equal(f.reads.length, 1);
	f.watch([page.pageToken]);
	ws.receive({ schema: 1, topics: { [f.topic]: -1 } });
	assert.deepEqual(f.changes(), []);
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, length: 51, moves: [[10, 40], [11, 10]], rows: [{ index: 12, row: row(12, 'updated') }],
	} });
	await tick();
	assert.deepEqual(f.changes(), [{ token: page.pageToken, kind: 'patch' }]);
	const next = await f.load({ offset: 10, realtime: page.pageToken });
	assert.equal(f.reads.length, 1);
	assert.deepEqual(next.rowPatch, { base: page.pageToken, length: 10, indices: [0, 2], moves: [[1, 0]] });
	assert.deepEqual(next.view.result.rows, [row(40), row(12, 'updated')]);
	assert.equal(next.more, true);
	assert.notEqual(next.pageToken, page.pageToken);
	assert.deepEqual(ws.subscription().cursors, [f.realtime.cursor]);
	f.watch([next.pageToken]);
	await tick();
	assert.deepEqual(ws.subscription().cursors, [realtime.cursor]);
	ws.receive({ fallback: f.realtime.cursor });
	const empty = f.snapshot(2);
	ws.receive({ cursor: realtime.cursor, realtime: empty, patch: { ...projection, length: 51, moves: [], rows: [] } });
	await tick();
	assert.equal(f.changes().length, 1);
	assert.deepEqual(ws.subscription().cursors, [empty.cursor]);
	assert.equal(f.reads.length, 1);
	ws.receive({ fallback: empty.cursor });
	await tick();
	assert.deepEqual(f.changes().at(-1), { token: next.pageToken, kind: 'reload' });
	await f.load({ offset: 10, realtime: next.pageToken });
	assert.equal(f.reads.length, 2);
});

test('realtime shares one feed across sessions, supports legacy topics and keeps opt-out views on schema alone', async t => {
	const f = await fixture(t, 'http://127.0.0.1:8000');
	f.realtime = undefined;
	assert.equal((await f.load()).pageToken, undefined);
	assert.equal(f.tickets.length, 0);
	f.realtime = { schema: 1, topics: { [f.topic]: 4 } };
	const one = await f.load();
	assert.ok(one.pageToken);
	f.watch([one.pageToken]);
	f.attrs = { ...attributes, realtime: false };
	f.realtime = { schema: 1, topics: { [id()]: 6 } };
	const two = await f.load({}, 'two');
	f.watch([two.pageToken], 'two');
	await tick();
	assert.equal(f.sockets.length, 1);
	const [ws] = f.sockets;
	assert.equal(ws.url, 'ws://127.0.0.1:8000/views/realtime');
	ws.open();
	assert.deepEqual(ws.subscription(), [f.topic]);
	ws.receive({ schema: 1, topics: { [f.topic]: 4 } });
	ws.receive({ schema: 1, topics: { [f.topic]: -1 } });
	await tick();
	assert.deepEqual(f.changes(), [{ token: one.pageToken, kind: 'reload' }]);
	f.watch([]);
	await tick();
	assert.deepEqual(ws.subscription(), []);
	ws.receive({ schema: 2, topics: {} });
	await tick();
	assert.deepEqual(f.changes().at(-1), { token: two.pageToken, kind: 'schema' });
	f.watch([], 'two');
	assert.equal(ws.readyState, 3);
});

test('realtime rejects a malformed move and never revives a page with revoked permissions', async t => {
	const f = await fixture(t);
	f.entity = true;
	const first = await f.load();
	assert.ok(first.pageToken);
	f.watch([first.pageToken]);
	await tick();
	const [ws] = f.sockets;
	ws.open();
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch: { ...projection, length: 51, moves: [[1, 51]], rows: [] } });
	await tick();
	assert.deepEqual(f.changes(), [{ token: first.pageToken, kind: 'reload' }]);
	f.realtime = f.snapshot(1);
	const next = await f.load({ realtime: first.pageToken });
	assert.equal(f.reads.length, 2);
	f.watch([next.pageToken]);
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(2), patch: {
		...projection, length: 51, moves: [], rows: [{ index: 0, row: row(0, 'changed') }],
	} });
	await tick();
	f.denied = true;
	const denied = await f.load({ realtime: next.pageToken });
	assert.equal(denied.reload, true);
	assert.equal(denied.view, undefined);
	assert.equal(f.reads.length, 2);
});

test('realtime splits subscriptions on complete cursor dependencies and reconnects from the last applied snapshot', async t => {
	const f = await fixture(t);
	const first = await f.load();
	assert.ok(first.pageToken);
	f.realtime = { schema: 1, cursor: id(), topics: Object.fromEntries(Array.from({ length: 1800 }, () => [id(), 0])) };
	const second = await f.load({ scope: 1 });
	f.watch([first.pageToken, second.pageToken]);
	await tick();
	assert.equal(f.sockets.length, 2);
	for (const ws of f.sockets) {
		ws.open();
		assert.ok(Buffer.byteLength(ws.sent[1]) <= 73728);
		const { topics, cursors } = ws.subscription();
		assert.equal(cursors.length, 1);
		assert.deepEqual(new Set(topics), new Set(cursors[0] === f.realtime.cursor ? Object.keys(f.realtime.topics) : [f.topic]));
	}
	const ws = f.sockets[0];
	const original = global.setTimeout;
	let retry;
	try {
		global.setTimeout = (callback, ms, ...args) => {
			if (ms !== 1000) return original(callback, ms, ...args);
			retry = callback;
		};
		ws.close();
	} finally {
		global.setTimeout = original;
	}
	assert.ok(retry);
	retry();
	await tick();
	const replacement = f.sockets[2];
	replacement.open();
	assert.ok(replacement.sent[0] !== ws.sent[0] && replacement.sent[0] === f.tickets[2].ticket);
	assert.deepEqual(replacement.subscription(), ws.subscription());
	ws.receive({ fallback: ws.subscription().cursors[0] });
	assert.deepEqual(f.changes(), []);
});

async function subscribed(f, options) {
	const page = await f.load(options);
	f.watch([page.pageToken]);
	await tick();
	const [ws] = f.sockets;
	ws.open();
	ws.receive({ schema: 1, topics: { [f.topic]: 0 } });
	return { page, ws };
}

test('realtime overwrites a moved row with its newly sorted value and permits repeated immutable sources', async t => {
	const f = await fixture(t);
	const { page, ws } = await subscribed(f);
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, length: 2, moves: [[0, 1], [1, 0]], rows: [{ index: 0, row: row(1, 'changed') }],
	} });
	assert.equal(f.changes().at(-1).kind, 'patch');
	const next = await f.load({ realtime: page.pageToken });
	assert.deepEqual(next.rowPatch, { base: page.pageToken, length: 2, moves: [[1, 0]], indices: [0] });
	assert.deepEqual(next.view.result.rows, [row(1, 'changed')]);
	f.watch([next.pageToken]);
	ws.receive({ cursor: realtime.cursor, realtime: f.snapshot(2), patch: { ...projection, length: 2, moves: [[1, 0]], rows: [] } });
	const repeated = await f.load({ realtime: next.pageToken });
	assert.deepEqual(repeated.rowPatch, { base: next.pageToken, length: 2, moves: [], indices: [1] });
	assert.deepEqual(repeated.view.result.rows, [row(1, 'changed')]);
	assert.equal(f.reads.length, 1);
});

test('realtime transfers an outstanding patch to the adjacent page awaiting native acceptance', async t => {
	const f = await fixture(t);
	const { page, ws } = await subscribed(f);
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, length: 51, moves: [], rows: [{ index: 12, row: row(12, 'arrival') }],
	} });
	assert.deepEqual(f.changes(), [{ token: page.pageToken, kind: 'patch' }]);
	f.watch([adjacent.pageToken]);
	await tick();
	assert.deepEqual(f.changes().at(-1), { token: adjacent.pageToken, kind: 'patch' });
	const next = await f.load({ offset: 10, realtime: adjacent.pageToken });
	assert.deepEqual(next.rowPatch, { base: adjacent.pageToken, length: 10, moves: [], indices: [2] });
	assert.deepEqual(next.view.result.rows, [row(12, 'arrival')]);
	f.watch([next.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [realtime.cursor]);
	assert.equal(f.reads.length, 1);
});

test('realtime advances an unchanged window across pending and subsequent page turns without an HTTP read', async t => {
	const f = await fixture(t);
	const { page, ws } = await subscribed(f);
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	const realtime = f.snapshot(1);
	const patch = { ...projection, length: 51, moves: [], rows: [] };
	ws.receive({ cursor: f.realtime.cursor, realtime, patch });
	f.watch([adjacent.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [realtime.cursor]);
	const latest = f.snapshot(2);
	ws.receive({ cursor: realtime.cursor, realtime: latest, patch });
	const following = await f.load({ offset: 20, cursor: adjacent.cursor });
	f.watch([following.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [latest.cursor]);
	assert.equal(f.changes().length, 0);
	assert.equal(f.reads.length, 1);
});

test('realtime falls back once for an oversized frame instead of reconnecting with the same cursor', async t => {
	const f = await fixture(t);
	const { page, ws } = await subscribed(f);
	ws.onmessage({ data: ' '.repeat(16 * 1024 * 1024 + 1) });
	assert.deepEqual(f.changes(), [{ token: page.pageToken, kind: 'reload' }]);
	f.realtime = f.snapshot(1);
	const next = await f.load({ realtime: page.pageToken });
	assert.equal(f.reads.length, 2);
	assert.ok(next.pageToken && next.pageToken !== page.pageToken);
});

test('realtime cannot reveal buffered rows before the handshake or after disconnect', async t => {
	const f = await fixture(t);
	const first = await f.load();
	f.watch([first.pageToken]);
	await tick();
	const [ws] = f.sockets;
	f.realtime = f.snapshot(1);
	const second = await f.load({ offset: 10, cursor: first.cursor });
	assert.equal(f.reads.length, 2);
	f.watch([second.pageToken]);
	ws.open();
	ws.receive({ schema: 1, topics: { [f.topic]: 1 } });
	const third = await f.load({ offset: 20, cursor: second.cursor });
	assert.equal(f.reads.length, 2);
	f.watch([third.pageToken]);
	ws.close();
	await f.load({ offset: 30, cursor: third.cursor });
	assert.equal(f.reads.length, 3);
});

test('realtime discards buffered rows when a fallback arrives during the page permission check', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const request = global.fetch;
	let revoked = false;
	global.fetch = async (url, options) => {
		if (!revoked && url.endsWith('/info')) {
			revoked = true;
			ws.receive({ fallback: f.realtime.cursor });
			f.realtime = f.snapshot(1);
		}
		const response = await request(url, options);
		if (!revoked || !url.endsWith('/entries')) return response;
		const view = await response.json();
		view.result.rows = view.result.rows.filter(row => row.mainId !== 10);
		return Response.json(view);
	};
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.equal(revoked, true);
	assert.ok(adjacent.reload === true || adjacent.view.result.rows.every(row => row.mainId !== 10));
});

test('realtime rechecks the infinite prefix before revealing preloaded rows after disconnect', async t => {
	const f = await fixture(t);
	f.attrs = { type: 'table' };
	const options = { pageMode: 'infinite' };
	const { page, ws } = await subscribed(f, options);
	let current = page;
	for (const offset of [10, 20]) {
		f.realtime = f.snapshot();
		current = await f.load({ ...options, append: true, offset, boundary: current.boundary });
		f.watch([current.pageToken]);
		ws.receive({ schema: 1, topics: { [f.topic]: 0 } });
	}
	assert.deepEqual(f.reads.map(r => r.chunk.limit), [11, 21, 41]);
	ws.close();
	const next = await f.load({ ...options, append: true, offset: 30, boundary: current.boundary });
	assert.equal(f.reads.length, 4);
	assert.equal(next.view.result.rows.at(-1).mainId, 39);
});

test('realtime defers permission checks for empty patches and hides data on revocation without requerying entries', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const realtime = f.snapshot(1);
	const patch = { ...projection, length: 51, moves: [], rows: [] };
	ws.receive({ cursor: f.realtime.cursor, realtime, patch });
	await tick();
	assert.deepEqual(f.changes(), [{ token: page.pageToken, kind: 'patch' }]);
	assert.equal(f.permissions, 1);
	assert.deepEqual(ws.subscription().cursors, [f.realtime.cursor]);
	const next = await f.load({ realtime: page.pageToken });
	assert.equal(next.unchanged, true);
	assert.equal(next.view, undefined);
	assert.equal(f.permissions, 2);
	f.watch([next.pageToken]);
	ws.receive({ cursor: realtime.cursor, realtime: f.snapshot(2), patch });
	f.denied = true;
	const revoked = await f.load({ realtime: next.pageToken });
	assert.equal(revoked.reload, true);
	assert.equal(revoked.view, undefined);
	assert.equal(f.permissions, 3);
	assert.equal(f.reads.length, 1);
});

test('realtime keeps the old cursor on a temporary permissions failure and rebinds changed rights locally on retry', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: { ...projection, length: 51, moves: [], rows: [] } });
	f.unavailable = true;
	await assert.rejects(f.load({ realtime: page.pageToken }), /503/);
	assert.deepEqual(ws.subscription().cursors, [f.realtime.cursor]);
	f.unavailable = false;
	f.access = { select: true, update: false };
	const next = await f.load({ realtime: page.pageToken });
	assert.equal(next.view.result.rows.length, 10);
	assert.equal(next.view.permissions['crm.items'].access.update, false);
	assert.equal(next.rowPatch, undefined);
	assert.equal(f.reads.length, 1);
	f.watch([next.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [realtime.cursor]);
	f.watch([]);
	assert.equal(ws.readyState, 3);
});

test('realtime retains authorized paging after an empty patch retries a temporary permission failure', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: { ...projection, length: 51, moves: [], rows: [] } });
	f.unavailable = true;
	await assert.rejects(f.load({ realtime: page.pageToken }), /503/);
	f.unavailable = false;
	const next = await f.load({ realtime: page.pageToken });
	assert.equal(next.unchanged, true);
	f.watch([next.pageToken]);
	await tick();
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.equal(adjacent.view.result.rows[0].mainId, 10);
	assert.equal(f.reads.length, 1);
});
