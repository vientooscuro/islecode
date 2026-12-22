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
		sockets, tickets, reads, events, secret, topic, snapshot, row,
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
		if (url.endsWith('/transaction/')) return Response.json({ results: [] });
		if (url.endsWith('/info')) {
			state.permissions++;
			if (state.denied) return new Response(null, { status: 403 });
			if (state.unavailable) return new Response(null, { status: 503 });
			return Response.json({ access: state.access ?? { select: true }, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		const body = JSON.parse(options.body);
		reads.push(body);
		const { offset, limit } = body.chunk;
		const info = { columns: [{ name: 'name', ...state.column }] };
		if (state.entity) info.mainEntity = { entity: item };
		const length = state.count == null ? limit : Math.min(limit, state.count - offset);
		const rows = Array.from({ length }, (_, i) => state.row(offset + i));
		return Response.json({ info, realtime: state.realtime, result: { ...projection, attributes: state.attrs, rows } });
	};
	const db = await connect({ host }, secret);
	t.after(() => { db.close(); Object.assign(global, original); });
	state.db = db;
	state.load = (operation = {}, session = 'one') => db.userView({
		session, item, args: {}, language: 'en',
		operation: { type: 'load', offset: 0, limit: 10, pageMode: 'pages', scope: 0, ...operation },
	});
	state.save = session => db.userView({ session, operation: {
		type: 'save', operations: [{ type: 'update', entity: item, id: 12, fields: { name: 'saved' } }],
	} });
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

for (const type of ['board', 'timeline', 'menu', 'multi_select']) {
	test('realtime passes only changed rows to a native ' + type + ' and falls back when its layout changes', async t => {
		const f = await fixture(t);
		f.attrs = { type };
		f.count = 40;
		f.entity = true;
		const { page, ws } = await subscribed(f, { pageMode: 'auto', autoPage: true, limit: 50 });
		const load = token => f.load({ pageMode: 'eager', limit: page.pageSize, realtime: token });
		const first = f.snapshot(1);
		ws.receive({ cursor: f.realtime.cursor, realtime: first, patch: {
			...projection, attributes: f.attrs, length: 40, moves: [[8, 12]], rows: [{ index: 12, row: row(8, 'New') }],
		} });
		const changed = await load(page.pageToken);
		assert.deepEqual(changed.rowPatch, { base: page.pageToken, length: 40, moves: [[8, 12]], indices: [12] });
		assert.deepEqual(changed.view.result.rows, [row(8, 'New')]);
		f.watch([changed.pageToken]);
		const second = f.snapshot(2);
		ws.receive({ cursor: first.cursor, realtime: second, patch: {
			...projection, attributes: f.attrs, length: 39, moves: [], rows: [],
		} });
		const removed = await load(changed.pageToken);
		assert.deepEqual(removed.rowPatch, { base: changed.pageToken, length: 39, indices: [], moves: [] });
		assert.deepEqual(removed.view.result.rows, []);
		f.watch([removed.pageToken]);
		ws.receive({ cursor: second.cursor, realtime: f.snapshot(3), patch: {
			...projection, attributes: { type, title: 'Updated' }, length: 39, moves: [], rows: [],
		} });
		const full = await load(removed.pageToken);
		assert.equal(full.rowPatch, undefined);
		assert.equal(full.view.result.rows.length, 39);
		assert.equal(full.view.result.attributes.title, 'Updated');
		assert.deepEqual(full.view.result.rows[8], row(12));
		assert.deepEqual(full.view.result.rows[12], row(8, 'New'));
		assert.equal(f.reads.length, 1);
		assert.equal(f.permissions, 4);
	});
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

function trackLargeWrites(t) {
	const stringify = JSON.stringify;
	let largeWrites = 0;
	JSON.stringify = (...args) => {
		const json = stringify(...args);
		if (json?.length >= 120000) largeWrites++;
		return json;
	};
	t.after(() => { JSON.stringify = stringify; });
	return () => largeWrites;
}

test('realtime counts shared rows once while two large cursors await native acceptance', async t => {
	const f = await fixture(t);
	f.entity = true;
	f.row = n => row(n, String(n).padEnd(120000, 'x'));
	const first = f.realtime;
	const { page, ws } = await subscribed(f);
	f.realtime = f.snapshot();
	const other = await f.load({}, 'two');
	f.watch([other.pageToken], 'two');
	const largeWrites = trackLargeWrites(t);
	const patch = { ...projection, length: 51, moves: [], rows: [] };
	const idle = f.snapshot(1);
	ws.receive({ cursor: first.cursor, realtime: idle, patch });
	assert.equal(f.changes().at(-1).kind, 'patch');
	const same = await f.load({ realtime: page.pageToken });
	assert.equal(same.unchanged, true);
	f.watch([same.pageToken]);
	const changed = f.snapshot(2);
	ws.receive({ cursor: idle.cursor, realtime: changed, patch: {
		...patch, moves: [[1, 0], [40, 0]], rows: [{ index: 0, row: row(0, 'edited') }],
	} });
	assert.equal(f.changes().at(-1).kind, 'patch');
	const next = await f.load({ realtime: same.pageToken });
	assert.deepEqual(next.rowPatch, { base: same.pageToken, length: 10, indices: [0], moves: [[1, 0]] });
	f.watch([next.pageToken]);
	assert.deepEqual(new Set(ws.subscription().cursors), new Set([changed.cursor, f.realtime.cursor]));
	assert.equal(largeWrites(), 0);
	assert.equal(f.reads.length, 2);
	assert.equal(f.permissions, 4);
	// Newly allocated data still counts against the 16 MiB per-page limit.
	ws.receive({ cursor: changed.cursor, realtime: f.snapshot(3), patch: {
		...patch, rows: [{ index: 20, row: row(20, 'x'.repeat(3000000)) }],
	} });
	assert.deepEqual(f.changes().at(-1), { token: next.pageToken, kind: 'reload' });
	f.watch([next.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [f.realtime.cursor]);
});

test('realtime refreshes hidden rows on a permissions retry without rebuilding the current page', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, length: 51, moves: [[11, 40]], rows: [{ index: 12, row: row(12, 'arrival') }],
	} });
	f.unavailable = true;
	await assert.rejects(f.load({ realtime: page.pageToken }), /503/);
	assert.deepEqual(ws.subscription().cursors, [f.realtime.cursor]);
	f.unavailable = false;
	const next = await f.load({ realtime: page.pageToken });
	assert.deepEqual(next, { unchanged: true, base: page.pageToken, pageToken: next.pageToken });
	f.watch([next.pageToken]);
	assert.deepEqual(ws.subscription().cursors, [realtime.cursor]);
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.deepEqual(adjacent.view.result.rows.slice(1, 3), [row(40), row(12, 'arrival')]);
	assert.equal(f.permissions, 4);
	assert.equal(f.reads.length, 1);
	f.watch([adjacent.pageToken]);
	f.realtime = f.snapshot(2);
	f.row = n => row(n, 'fresh');
	const outside = await f.load({ offset: 60, cursor: adjacent.cursor });
	assert.equal(outside.view.result.rows[0].values[0].value, 'fresh');
	assert.equal(f.reads.length, 2);
});

test('realtime keeps more, dynamic attributes and changed permissions visible on otherwise hidden changes', async t => {
	const f = await fixture(t);
	f.entity = true;
	let { page, ws } = await subscribed(f);
	let cursor = f.realtime.cursor;
	async function refresh(revision, changes) {
		const realtime = f.snapshot(revision);
		ws.receive({ cursor, realtime, patch: { ...projection, length: 51, moves: [], rows: [], ...changes } });
		page = await f.load({ realtime: page.pageToken });
		f.watch([page.pageToken]);
		cursor = realtime.cursor;
	}
	f.access = { select: true, update: false };
	await refresh(1, { rows: [{ index: 12, row: row(12, 'changed') }] });
	assert.equal(page.view.result.rows.length, 10);
	assert.equal(page.view.permissions['crm.items'].access.update, false);
	await refresh(2, { length: 10 });
	assert.equal(page.more, false);
	assert.equal(page.unchanged, undefined);
	await refresh(3, { length: 11, rows: [{ index: 10, row: row(10) }] });
	assert.equal(page.more, true);
	await refresh(4, { length: 11, attributes: { ...attributes, caption: 'Changed' } });
	assert.equal(page.view.result.attributes.caption, 'Changed');
	assert.equal(f.reads.length, 1);
});

test('realtime filter changes pages to infinite and retains the boundary across a socket patch', async t => {
	const f = await fixture(t);
	const previous = await f.load({ limit: 50 });
	assert.equal(typeof previous.cursor, 'string');
	assert.equal(previous.boundary, undefined);
	f.attrs = { type: 'table' };
	f.realtime = f.snapshot();
	const query = { limit: 50, args: { q: 'open' } };
	const { page, ws } = await subscribed(f, query);
	assert.equal(page.cursor, undefined);
	assert.equal(typeof page.boundary, 'string');
	const changed = row(50, 'new');
	const realtime = f.snapshot(1);
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, attributes: f.attrs, length: 51, moves: [], rows: [{ index: 50, row: changed }],
	} });
	const options = { ...query, pageMode: 'infinite' };
	const patched = await f.load({ ...options, realtime: page.pageToken });
	assert.equal(patched.unchanged, true);
	f.watch([patched.pageToken]);
	f.realtime = realtime;
	f.row = n => n === 50 ? changed : row(n);
	const next = await f.load({ ...options, append: true, offset: 50, boundary: page.boundary });
	assert.equal(next.append, true);
	assert.deepEqual(next.view.result.rows[0], changed);
	assert.deepEqual(f.reads.map(read => read.chunk.limit), [51, 51, 101]);
});

test('realtime updates the infinite lookahead and keeps the boundary across a hidden patch', async t => {
	const f = await fixture(t);
	f.attrs = { type: 'table' };
	f.column = { attributeTypes: { text: { mapping: { default: 'x'.repeat(120000) } } } };
	const options = { pageMode: 'infinite', prefix: 5000 };
	const { page, ws } = await subscribed(f, options);
	const largeWrites = trackLargeWrites(t);
	const realtime = f.snapshot(1);
	const changed = row(5000, 'lookahead');
	ws.receive({ cursor: f.realtime.cursor, realtime, patch: {
		...projection, attributes: f.attrs, length: 5001, moves: [], rows: [{ index: 5000, row: changed }],
	} });
	const next = await f.load({ ...options, realtime: page.pageToken });
	assert.equal(next.unchanged, true);
	assert.equal(largeWrites(), 0);
	f.watch([next.pageToken]);
	f.realtime = realtime;
	f.row = n => n === 5000 ? changed : row(n);
	const append = await f.load({ pageMode: 'infinite', append: true, offset: 5000, boundary: page.boundary });
	assert.equal(append.append, true);
	assert.deepEqual(append.view.result.rows[0], changed);
	assert.deepEqual(f.reads.map(read => read.chunk.limit), [5001, 19]);
});

test('realtime drops an in-flight hidden patch if its session closes during the permissions check', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch: {
		...projection, length: 51, moves: [], rows: [{ index: 12, row: row(12, 'stale') }],
	} });
	const request = global.fetch;
	global.fetch = (url, options) => {
		if (url.endsWith('/info')) f.watch([]);
		return request(url, options);
	};
	const closed = await f.load({ realtime: page.pageToken });
	global.fetch = request;
	assert.equal(closed.reload, true);
	assert.equal(closed.view, undefined);
	assert.equal(closed.pageToken, undefined);
	f.realtime = f.snapshot(2);
	const fresh = await f.load({ offset: 10, cursor: page.cursor });
	assert.deepEqual(fresh.view.result.rows[2], row(12));
	assert.equal(f.reads.length, 2);
});

test('realtime cannot restore a hidden row after denial or a write in another session', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const patch = { ...projection, length: 51, moves: [], rows: [{ index: 12, row: row(12, 'obsolete') }] };
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch });
	f.denied = true;
	const denied = await f.load({ realtime: page.pageToken });
	assert.equal(denied.reload, true);
	assert.equal(denied.view, undefined);
	f.denied = false;
	f.realtime = f.snapshot(2);
	const fresh = await f.load({ realtime: page.pageToken });
	assert.equal(f.reads.length, 2);
	f.watch([fresh.pageToken]);
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(3), patch });
	const next = await f.load({ realtime: fresh.pageToken });
	assert.equal(next.unchanged, true);
	f.watch([next.pageToken]);
	await f.save('two');
	f.row = n => row(n, 'saved');
	f.realtime = f.snapshot(4);
	const adjacent = await f.load({ offset: 10, cursor: fresh.cursor });
	assert.deepEqual(adjacent.view.result.rows[2], row(12, 'saved'));
	assert.equal(f.reads.length, 3);
});

test('realtime verifies a buffered turn when a status overtakes a patch waiting for permissions', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch: {
		...projection, length: 51, moves: [], rows: [{ index: 12, row: row(12, 'pending') }],
	} });
	f.unavailable = true;
	await assert.rejects(f.load({ realtime: page.pageToken }), /503/);
	f.unavailable = false;
	f.realtime = f.snapshot(2);
	f.row = n => row(n, 'current');
	ws.receive({ schema: 1, topics: f.realtime.topics });
	const next = await f.load({ realtime: page.pageToken });
	assert.equal(next.unchanged, true);
	f.watch([next.pageToken]);
	assert.deepEqual(f.changes(), [{ token: page.pageToken, kind: 'patch' }]);
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.deepEqual(adjacent.view.result.rows[2], row(12, 'current'));
	assert.equal(f.reads.length, 2);
});

test('realtime checks only its own topics and rechecks unknown revisions during a buffered turn', async t => {
	const f = await fixture(t);
	f.entity = true;
	const { page, ws } = await subscribed(f);
	const other = id();
	f.realtime = { schema: 1, topics: { [other]: 0 }, cursor: id() };
	const sibling = await f.load({}, 'two');
	f.watch([sibling.pageToken], 'two');
	ws.receive({ schema: 1, topics: { [f.topic]: 0, [other]: 1 } });
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.equal(f.reads.length, 2);
	f.watch([adjacent.pageToken]);
	const request = global.fetch;
	global.fetch = (url, options) => {
		if (url.endsWith('/info')) {
			global.fetch = request;
			ws.receive({ schema: 1, topics: { [f.topic]: -1, [other]: 1 } });
		}
		return request(url, options);
	};
	f.realtime = f.snapshot(2);
	f.row = n => row(n, 'current');
	const following = await f.load({ offset: 20, cursor: adjacent.cursor });
	assert.deepEqual(following.view.result.rows[0], row(20, 'current'));
	assert.equal(f.reads.length, 3);
	assert.deepEqual(f.changes(), []);
});

for (const hidden of [false, true]) {
	test('realtime retains a complete short automatic window after ' + (hidden ? 'a hidden change' : 'an empty patch'), async t => {
		const f = await fixture(t);
		f.count = 40;
		f.entity = true;
		f.attrs = { type: 'table', lazy_load: { pagination: { per_page: 20 } } };
		const { page, ws } = await subscribed(f, { pageMode: 'auto', autoPage: true, limit: 50 });
		assert.equal(page.pageSize, 20);
		ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch: {
			...projection, attributes: f.attrs, length: 40, moves: [], rows: hidden ? [{ index: 21, row: row(21, 'new') }] : [],
		} });
		const next = await f.load({ limit: 20, realtime: page.pageToken });
		assert.equal(next.unchanged, true);
		f.watch([next.pageToken]);
		const adjacent = await f.load({ limit: 20, offset: 20, cursor: page.cursor });
		assert.deepEqual(f.reads.map(read => read.chunk.limit), [51]);
		assert.deepEqual(adjacent.view.result.rows[1], hidden ? row(21, 'new') : row(21));
		assert.equal(adjacent.more, false);
	});
}

test('realtime resumes topic updates after eviction between a revision and its patch', async t => {
	const f = await fixture(t);
	const large = 'x'.repeat(5 * 1024 * 1024);
	f.row = n => row(n, n === 40 ? large : 'initial');
	const first = f.realtime;
	const { page, ws } = await subscribed(f);
	const retained = [];
	for (const session of ['two', 'editing']) {
		f.realtime = f.snapshot();
		retained.push(f.realtime.cursor);
		const sibling = await f.load({}, session);
		f.watch([sibling.pageToken], session);
	}
	const sent = ws.sent.length;
	const status = { schema: 1, topics: { [f.topic]: 1 } };
	ws.receive(status);
	// The edited page cannot acknowledge its new rows yet. Keeping both snapshots
	// crosses the shared limit and drops the oldest baseline.
	const patch = { ...projection, length: 51, moves: [] };
	ws.receive({ cursor: f.realtime.cursor, realtime: f.snapshot(1), patch: {
		...patch, rows: [{ index: 0, row: row(0, 'x'.repeat(2 * 1024 * 1024)) }],
	} });
	ws.receive({ cursor: first.cursor, realtime: f.snapshot(1), patch: {
		...patch, rows: [{ index: 0, row: row(0, 'lost') }],
	} });
	await tick();
	assert.equal(ws.sent.length, sent + 1);
	assert.deepEqual(ws.subscription(), { topics: [f.topic], cursors: retained });
	// OzmaDB sends current revisions for every replacement subscription.
	ws.receive(status);
	ws.receive(status);
	assert.deepEqual(f.changes().filter(c => c.token === page.pageToken), [{ token: page.pageToken, kind: 'reload' }]);
	f.row = n => row(n, 'current');
	f.realtime = f.snapshot(1);
	const latest = await f.load({ realtime: page.pageToken });
	assert.equal(latest.view.result.rows[0].values[0].value, 'current');
	assert.equal(f.reads.length, 4);
});

test('realtime releases a staged window on eviction without dropping active sibling cursors', async t => {
	const f = await fixture(t);
	const large = 'x'.repeat(6 * 1024 * 1024);
	f.row = n => row(n, n === 40 ? large : 'buffered');
	const staged = await f.load();
	const siblings = [];
	for (const session of ['two', 'three']) {
		f.realtime = f.snapshot();
		siblings.push(f.realtime.cursor);
		const sibling = await f.load({}, session);
		f.watch([sibling.pageToken], session);
	}
	await tick();
	const [ws] = f.sockets;
	ws.open();
	ws.receive({ schema: 1, topics: { [f.topic]: 0 } });
	f.watch([staged.pageToken]);
	assert.deepEqual(ws.subscription().cursors, siblings);
	f.row = n => row(n, 'current');
	f.realtime = f.snapshot(1);
	const adjacent = await f.load({ offset: 10, cursor: staged.cursor });
	assert.deepEqual(adjacent.view.result.rows[0], row(10, 'current'));
	assert.equal(f.reads.length, 4);
	f.watch([adjacent.pageToken]);
	f.watch([]);
	assert.deepEqual(ws.subscription().cursors, siblings);
});

for (const infinite of [false, true]) {
	test('realtime discards an oversized first window and rereads the ' + (infinite ? 'entire prefix' : 'adjacent page'), async t => {
		const f = await fixture(t);
		const pageMode = infinite ? 'infinite' : 'pages';
		if (infinite) f.attrs = { type: 'table' };
		f.row = n => row(n, n === 10 ? 'x'.repeat(8 * 1024 * 1024) : 'buffered');
		const { page, ws } = await subscribed(f, { pageMode });
		assert.deepEqual(ws.subscription(), [f.topic]);
		f.row = n => row(n, 'current');
		f.realtime = f.snapshot(1);
		const next = await f.load({ pageMode, offset: 10, ...(infinite ? { append: true, boundary: page.boundary } : { cursor: page.cursor }) });
		assert.deepEqual(f.reads.map(read => read.chunk), [
			{ offset: 0, limit: infinite ? 11 : 51 },
			{ offset: 0, limit: infinite ? 21 : 51 },
		]);
		assert.deepEqual(next.view.result.rows[0], row(infinite ? 0 : 10, 'current'));
	});
}

test('realtime rechecks a window evicted during an adjacent permissions request', async t => {
	const f = await fixture(t);
	f.entity = true;
	f.row = n => row(n, n === 40 ? 'x'.repeat(6 * 1024 * 1024) : 'buffered');
	const { page } = await subscribed(f);
	const request = global.fetch;
	global.fetch = async (url, options) => {
		if (url.endsWith('/info')) {
			global.fetch = request;
			for (const session of ['two', 'three']) {
				f.realtime = f.snapshot();
				await f.load({}, session);
			}
			f.row = n => row(n, 'current');
			f.realtime = f.snapshot(1);
		}
		return request(url, options);
	};
	const adjacent = await f.load({ offset: 10, cursor: page.cursor });
	assert.deepEqual(adjacent.view.result.rows[0], row(10, 'current'));
	assert.equal(f.reads.length, 4);
});

for (const returning of [false, true]) {
	test('realtime waits for status coverage of a ' + (returning ? 'resubscribed' : 'new') + ' topic on an existing socket', async t => {
		const f = await fixture(t);
		const { ws } = await subscribed(f);
		const other = id();
		f.realtime = { schema: 1, topics: { [other]: 0 }, cursor: id() };
		let page = await f.load({}, 'two');
		f.watch([page.pageToken], 'two');
		if (returning) {
			ws.receive({ schema: 1, topics: { [f.topic]: 0, [other]: 0 } });
			f.watch([], 'two');
			f.realtime.cursor = id();
			page = await f.load({}, 'two');
			f.watch([page.pageToken], 'two');
		}
		f.row = n => row(n, 'current');
		f.realtime = { schema: 1, topics: { [other]: 1 }, cursor: id() };
		const adjacent = await f.load({ offset: 10, cursor: page.cursor }, 'two');
		assert.deepEqual(adjacent.view.result.rows[2], row(12, 'current'));
		assert.equal(f.reads.length, returning ? 4 : 3);
	});
}

test('realtime accepts complete status coverage across shards without requiring unrelated topics', async t => {
	const f = await fixture(t);
	const { page } = await subscribed(f);
	const topics = Object.fromEntries(Array.from({ length: 1800 }, () => [id(), 0]));
	f.realtime = { schema: 1, topics, cursor: id() };
	const other = await f.load({}, 'two');
	f.watch([other.pageToken], 'two');
	await tick();
	const ws = f.sockets[1];
	ws.open();
	ws.receive({ schema: 1, topics });
	await f.load({ offset: 10, cursor: page.cursor });
	await f.load({ offset: 10, cursor: other.cursor }, 'two');
	assert.equal(f.reads.length, 2);
});

test('realtime cannot restore a window evicted while the turn awaits authorization', async t => {
	const f = await fixture(t);
	f.row = n => row(n, n === 40 ? 'x'.repeat(6 * 1024 * 1024) : 'buffered');
	const { page, ws } = await subscribed(f);
	const second = id(), third = id();
	const sibling = { schema: 1, topics: { [second]: 0 }, cursor: id() };
	f.realtime = sibling;
	f.watch([(await f.load({}, 'two')).pageToken], 'two');
	f.row = n => row(n, n === 40 ? 'x'.repeat(3 * 1024 * 1024) : 'buffered');
	f.realtime = { schema: 1, topics: { [third]: 0 }, cursor: id() };
	f.watch([(await f.load({}, 'three')).pageToken], 'three');
	ws.receive({ schema: 1, topics: { [f.topic]: 0, [second]: 0, [third]: 0 } });

	f.row = n => row(n, 'current');
	f.realtime = f.snapshot(1);
	const turn = f.load({ offset: 10, cursor: page.cursor });
	// The three baselines occupy 30 MiB. The pending 3 MiB update evicts the first.
	ws.receive({ cursor: sibling.cursor, realtime: { schema: 1, topics: { [second]: 1 }, cursor: id() }, patch: {
		...projection, length: 51, moves: [], rows: [{ index: 12, row: row(12, 'x'.repeat(1536 * 1024)) }],
	} });
	const adjacent = await turn;
	assert.deepEqual(adjacent.view.result.rows[2], row(12, 'current'));
	assert.equal(f.reads.length, 4);
});

test('realtime keeps a shared topic revision after the reporting shard drops its subscription', async t => {
	const f = await fixture(t);
	const fixed = Object.fromEntries(Array.from({ length: 1799 }, () => [id(), 0]));
	f.realtime = { schema: 1, topics: fixed, cursor: id() };
	f.watch([(await f.load()).pageToken]);
	await tick();
	const [first] = f.sockets;
	first.open();
	const extra = id();
	for (const [revision, delayed] of [[1, false], [-1, false], [1, true], [-1, true]]) {
		f.row = row;
		f.realtime = f.snapshot();
		f.watch([(await f.load({}, 'a')).pageToken], 'a');
		const topics = { [f.topic]: 0, [extra]: 0 };
		f.realtime = { schema: 1, topics, cursor: id() };
		let page = await f.load({}, 'b');
		f.watch([page.pageToken], 'b');
		await tick();
		const second = f.sockets.at(-1);
		second.open();
		second.receive({ schema: 1, topics });
		const reads = f.reads.length;
		let offset = 10;
		if (revision === -1) {
			// The last subscriber left between runs. The old high revision is gone.
			page = await f.load({ offset, cursor: page.cursor }, 'b');
			assert.equal(f.reads.length, reads);
			f.watch([page.pageToken], 'b');
			offset += 10;
		}
		if (delayed) f.watch([], 'a');
		first.receive({ schema: 1, topics: { ...fixed, [f.topic]: revision } });
		if (!delayed) f.watch([], 'a');
		first.receive({ schema: 1, topics: fixed });
		second.receive({ schema: 1, topics });

		f.row = n => row(n, 'fresh');
		f.realtime = { schema: 1, topics: { ...topics, [f.topic]: 1 }, cursor: id() };
		const adjacent = await f.load({ offset, cursor: page.cursor }, 'b');
		assert.deepEqual(adjacent.view.result.rows[2], row(offset + 2, 'fresh'));
		assert.equal(f.reads.length, reads + 1);
		f.watch([], 'b');
		// A late frame for a topic with no remaining subscribers must be forgotten.
		first.receive({ schema: 1, topics: { ...fixed, [f.topic]: 2 } });
	}
});

test('a change of the editor scheme reconnects the feed with the other theme and drops rows of the first', async t => {
	const f = await fixture(t);
	const plain = global.fetch;
	const seen = [];
	global.fetch = async (url, options) => {
		if (url.includes('/funapp/color_themes/')) {
			return Response.json({
				info: { columns: ['id', 'schema_name', 'name'].map(name => ({ name })) },
				result: { rows: [[1, 'design', 'light'], [2, 'design', 'dark']].map(values => ({ values: values.map(value => ({ value })) })) },
			});
		}
		if (url.includes('/funapp/')) return new Response(null, { status: 403 });
		seen.push([new URL(url).pathname.split('/').at(-1), options.headers['x-ozmadb-theme']]);
		return plain(url, options);
	};
	const load = (dark, operation = {}) => f.db.userView({ session: 'one', item, args: {}, language: 'en', dark,
		operation: { type: 'load', offset: 0, limit: 10, pageMode: 'pages', scope: 0, ...operation } });
	const first = await load(false);
	f.watch([first.pageToken]);
	await tick();
	f.sockets[0].open();
	const second = await load(true);
	assert.equal(f.sockets[0].readyState, 3, 'the feed of the light theme is closed');
	f.watch([second.pageToken]);
	while (f.sockets.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
	f.sockets[1].open();
	assert.equal(f.sockets[1].sent[0], f.tickets[1].ticket);
	assert.deepEqual(seen, [['entries', 'design.light'], ['realtime-ticket', 'design.light'], ['entries', 'design.dark'], ['realtime-ticket', 'design.dark']]);
	// The window of the light rows cannot answer the next page.
	const reads = f.reads.length;
	await load(true, { offset: 10, cursor: first.cursor });
	assert.equal(f.reads.length, reads + 1);
});
