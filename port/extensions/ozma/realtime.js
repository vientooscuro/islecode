'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');

// OzmaDB HTTP/Realtime.fs::stream. Cursors belong to the exact HTTP chunk, including
// the lookahead and any rows the native page did not display.
const TOPICS = 1800, CURSORS = 256, SHARDS = 16;
const MAX_RAW = 32 * 1024 * 1024;
const ATTRIBUTES = ['attributes', 'columnAttributes', 'argumentAttributes'];
const opaque = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function snapshot(value, current = false) {
	if (!object(value) || !Number.isSafeInteger(value.schema) || !object(value.topics)) return;
	const keys = Object.keys(value.topics);
	if (keys.length > (current ? TOPICS : TOPICS * SHARDS) ||
		!keys.every(key => opaque(key) && Number.isSafeInteger(value.topics[key]) && value.topics[key] >= (current ? -1 : 0))) return;
	return { schema: value.schema, topics: value.topics, cursor: opaque(value.cursor) && keys.length <= TOPICS && keys.length ? value.cursor : undefined };
}

// OzmaCRM user_views/realtime_rows.ts::applyRowUpdate. Sources are immutable: the
// same row can occur more than once, and reading a destination would corrupt swaps.
function apply(wire, message) {
	const { raw, limit } = wire, { patch } = message;
	const next = snapshot(message.realtime);
	const old = raw.result;
	if (!next?.cursor || next.cursor === message.cursor || next.schema !== raw.realtime.schema ||
		!object(patch) || !Array.isArray(patch.moves) || !Array.isArray(patch.rows) ||
		!object(patch.attributes) || !object(patch.argumentAttributes) ||
		!Array.isArray(patch.columnAttributes) || patch.columnAttributes.length !== raw.info.columns.length ||
		!Number.isSafeInteger(patch.length) || patch.length < 0 || patch.length > limit ||
		patch.length > old.rows.length + patch.rows.length + patch.moves.length || patch.moves.length > patch.length || patch.rows.length > patch.length) return;
	const targets = new Set();
	function assign(index) {
		if (!Number.isInteger(index) || index < 0 || index >= patch.length || targets.has(index)) return false;
		targets.add(index);
		return true;
	}
	const sameRows = !patch.moves.length && !patch.rows.length && patch.length === old.rows.length;
	const rows = sameRows ? old.rows : old.rows.slice(0, patch.length);
	for (const move of patch.moves) {
		if (!Array.isArray(move) || move.length !== 2 || !assign(move[0]) ||
			!Number.isInteger(move[1]) || move[1] < 0 || move[1] >= old.rows.length) return;
		rows[move[0]] = old.rows[move[1]];
	}
	// HTTP/Realtime.fs::advance emits both a move and a fresh value when a
	// sort key changes. Each phase is unique, and the value wins.
	targets.clear();
	for (const entry of patch.rows) {
		if (!object(entry) || !assign(entry.index) || !Array.isArray(entry.row?.values) ||
			entry.row.values.length !== raw.info.columns.length || !entry.row.values.every(object)) return;
		rows[entry.index] = entry.row;
	}
	if (!sameRows && (rows.length !== patch.length || rows.includes(undefined))) return;
	const result = { rows };
	let same = !raw.deferredRequestLinesNumber;
	for (const key of ATTRIBUTES) {
		if (equal(patch[key], old[key])) result[key] = old[key];
		else {
			result[key] = patch[key];
			same = false;
		}
	}
	return { ...wire, raw: { info: raw.info, realtime: next, result }, same, empty: same && sameRows };
}

// Bind each cursor to a socket that carries all its dependencies. Otherwise the
// server could miss an update when only a topic on another connection changed.
function subscriptions(pages) {
	const groups = [];
	function add(keys, cursor) {
		let group = groups.find(g => (!cursor || g.cursors.size < CURSORS) &&
			(g.topics.size + keys.length <= TOPICS || g.topics.size + keys.reduce((n, k) => n + !g.topics.has(k), 0) <= TOPICS));
		if (!group) {
			if (groups.length >= SHARDS) return false;
			groups.push(group = { topics: new Set(), cursors: new Set() });
		}
		for (const key of keys) group.topics.add(key);
		if (cursor) group.cursors.add(cursor);
		return true;
	}
	for (const { snapshot: { topics, cursor } } of pages) {
		const keys = Object.keys(topics);
		for (let i = 0; i === 0 || i < keys.length; i += TOPICS) {
			if (!add(keys.slice(i, i + TOPICS), cursor)) return;
		}
	}
	return groups;
}

function createRealtime(base, ticket, invalidate, advance) {
	const url = new URL(base + '/views/realtime');
	url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
	const staged = new Map(), active = new Map(), listeners = new Map();
	const heavy = new Map(), sockets = [];
	const revisions = new Map(), receivedAt = new WeakMap();
	let bytes = 0, closed = false, clearedSchema, revisionSchema, lossEpoch = 0;
	let resyncPending = false;

	// The HTTP baseline, its pending update and the staged native page can all
	// reference the same immutable objects. Only their owners keep them alive.
	const sizes = new WeakMap();
	function measure(value, sample = value) {
		let part = sizes.get(value);
		if (!part) {
			part = { bytes: JSON.stringify(sample).length * 2, refs: 0 };
			sizes.set(value, part);
		}
		return part;
	}

	function allocations(wire, next) {
		const parts = new Set();
		let first, total = 0;
		for (const { raw } of next ? [wire, next] : [wire]) {
			const { rows } = raw.result;
			const result = { ...raw.result, rows: [] };
			for (const key of ATTRIBUTES) {
				if (result[key] && typeof result[key] === 'object') {
					parts.add(measure(result[key]));
					result[key] = 0;
				}
			}
			parts.add(measure(raw.info));
			parts.add(measure(raw, { ...raw, info: 0, result }));

			// Empty patches reuse the entire array. A move can repeat a source,
			// so count each distinct row once, plus every array slot.
			let group = sizes.get(rows);
			if (!group) {
				const members = new Set();
				for (const row of rows) {
					if (!object(row)) return;
					members.add(measure(row));
				}
				group = { bytes: rows.length * 8, refs: 0, members, payload: 0 };
				for (const row of members) group.payload += row.bytes;
				sizes.set(rows, group);
			}
			parts.add(group);
			if (!first) {
				first = group;
				total += group.payload;
			} else if (first !== group) {
				for (const row of group.members) if (!first.members.has(row)) total += row.bytes;
			}
		}
		for (const part of parts) total += part.bytes;
		if (total <= MAX_RAW / 2) return parts;
	}

	function account(part, delta) {
		part.refs += delta;
		if (part.refs !== (delta > 0 ? 1 : 0)) return;
		bytes += delta * part.bytes;
		if (part.members) for (const row of part.members) account(row, delta);
	}

	function release(page, replacing = false) {
		if (heavy.delete(page.token)) {
			for (const part of page.parts) account(part, -1);
			page.parts = undefined;
			if (!replacing) invalidate(page.session, page.scope, false, page.token);
		}
		page.wire = undefined;
		page.next = undefined;
		page.snapshot.cursor = undefined;
	}

	function retain(page, wire, next) {
		const parts = wire && allocations(wire, next);
		// Claim before releasing so a reused array never drops its row owners.
		if (parts) for (const part of parts) account(part, 1);
		release(page, !!parts);
		if (!parts) return;
		while (heavy.size >= 128 || bytes > MAX_RAW) {
			const oldest = heavy.values().next().value;
			release(oldest);
			// A status may already have arrived while we still expected its patch.
			// Replace the subscription to get that status again without the cursor.
			if (active.has(oldest.token) && !resyncPending) {
				resyncPending = true;
				queueMicrotask(() => { if (resyncPending && !closed) sync(); });
			}
		}
		page.parts = parts;
		page.wire = wire;
		page.next = next;
		page.snapshot.cursor = wire.raw.realtime.cursor;
		heavy.set(page.token, page);
	}

	function stage(session, scope, value, paused, projection, wire, origin) {
		const state = snapshot(value);
		if (!state || closed) return;
		if (paused) state.topics = {};
		if (!receivedAt.has(state.topics)) receivedAt.set(state.topics, lossEpoch);
		const page = { token: randomUUID(), session, scope, snapshot: state, projection, origin };
		for (const previous of staged.values()) {
			if (previous.session === session && previous.scope === scope) {
				staged.delete(previous.token);
				release(previous);
			}
		}
		if (staged.size >= 512) {
			const oldest = staged.values().next().value;
			staged.delete(oldest.token);
			release(oldest);
		}
		staged.set(page.token, page);
		retain(page, !paused && state.cursor && Array.isArray(wire?.raw.info?.columns) ? wire : undefined);
		return page.token;
	}

	function outdated(expected, current) {
		return current === -1 || current > expected;
	}

	function connected(token) {
		const page = active.get(token);
		if (!page || !sockets.length) return false;
		// HTTP/Realtime.fs::stream can report newer revisions while the one
		// outstanding patch still waits for acceptance. Don't reveal its tail.
		const { schema, topics } = page.snapshot;
		if (!sockets.every(slot => slot.online && slot.latest.schema === schema)) return false;
		const received = receivedAt.get(topics);
		for (const key in topics) {
			const known = revisions.get(key);
			if (!known || known.latest > topics[key] || known.lostAt > received) return false;
			let covered = false;
			for (const slot of sockets) {
				const revision = slot.latest.topics[key];
				if (revision === undefined || !slot.group.topics.has(key)) continue;
				if (outdated(topics[key], revision)) return false;
				covered = true;
			}
			if (!covered) return false;
		}
		return true;
	}

	function status() {
		const online = sockets.length > 0 && sockets.every(slot => slot.online);
		for (const listener of listeners.values()) {
			if (listener.online === online || (!online && listener.online == null && sockets.length && !sockets.some(slot => slot.failed))) continue;
			listener.online = online;
			listener.emit({ online });
		}
	}

	function change(page, kind, next) {
		if (page.kind && (kind !== 'schema' || page.kind === 'schema')) return;
		if (kind === 'patch') {
			retain(page, page.wire, next);
			if (!page.next) kind = 'reload';
		}
		page.kind = kind;
		if (kind !== 'schema' && !page.next?.empty) invalidate(page.session, page.scope, false, page.token);
		listeners.get(page.session)?.emit({ pages: [{ token: page.token, kind }] });
	}

	function oversized(slot) {
		// Reconnecting with the same cursors would reproduce the oversized frame.
		let removed = false;
		for (const page of active.values()) {
			if (page.kind || !slot.group.cursors.has(page.snapshot.cursor)) continue;
			release(page);
			change(page, 'reload');
			removed = true;
		}
		if (removed) sync();
		else slot.fail();
	}

	function receive(slot, frame) {
		if (!object(frame)) return;
		if (Object.hasOwn(frame, 'patch') || Object.hasOwn(frame, 'fallback')) {
			const cursor = frame.fallback ?? frame.cursor;
			if (!opaque(cursor) || !slot.group.cursors.has(cursor)) return;
			let resubscribe = false;
			for (const page of active.values()) {
				if (page.snapshot.cursor !== cursor || page.kind || !page.wire) continue;
				const next = !frame.fallback && apply(page.wire, frame);
				if (next) receivedAt.set(next.raw.realtime.topics, lossEpoch);
				if (!next) {
					change(page, 'reload');
				} else if (next.empty && !page.projection.bound) {
					// Pages with bindings must verify current rights before acknowledging.
					page.snapshot = snapshot(next.raw.realtime);
					retain(page, next);
					advance(page);
					resubscribe = true;
				} else {
					change(page, 'patch', next);
				}
			}
			if (resubscribe) sync();
			return;
		}
		const current = snapshot(frame, true);
		if (!current) return;
		// A topic can move between sockets or be shared by several. Keep its
		// highest revision while subscribed. A lost revision (-1) invalidates
		// baselines already received, including those awaiting native acceptance.
		if (revisionSchema !== current.schema) {
			revisions.clear();
			revisionSchema = current.schema;
		}
		for (const key in current.topics) {
			// A frame in flight can still advance a topic now owned by another shard.
			if (!slot.group.topics.has(key) && !sockets.some(other => other.group.topics.has(key))) {
				delete current.topics[key];
				continue;
			}
			let known = revisions.get(key);
			if (!known) revisions.set(key, known = { latest: 0, lostAt: 0 });
			const revision = current.topics[key];
			if (revision === -1) known.lostAt = ++lossEpoch;
			else known.latest = Math.max(known.latest, revision);
		}
		slot.delay = 1000;
		slot.latest = current;
		slot.online = true;
		clearTimeout(slot.handshake);
		status();
		for (const page of active.values()) {
			const { schema, topics, cursor } = page.snapshot;
			if (schema !== current.schema) {
				if (clearedSchema !== current.schema) {
					clearedSchema = current.schema;
					invalidate(undefined, undefined, true);
				}
				change(page, 'schema');
			} else if (!cursor && Object.keys(topics).some(key => outdated(topics[key], current.topics[key]))) {
				change(page, 'reload');
			}
		}
	}

	function send(slot) {
		const { topics, cursors } = slot.group;
		const payload = JSON.stringify(cursors.size ? { topics: [...topics], cursors: [...cursors] } : [...topics]);
		if (Buffer.byteLength(payload) > (cursors.size ? 73728 : 65536)) throw Error('Invalid realtime subscription.');
		slot.ws.send(payload);
	}

	function stop(slot) {
		slot.disposed = true;
		clearTimeout(slot.retry);
		clearTimeout(slot.handshake);
		clearTimeout(slot.expiry);
		try { slot.ws?.close(); } catch {}
	}

	async function connect(slot) {
		function fail() {
			if (slot.disposed || slot.failed) return;
			slot.failed = true;
			slot.online = false;
			status();
			clearTimeout(slot.handshake);
			clearTimeout(slot.expiry);
			const ws = slot.ws;
			slot.ws = undefined;
			try { ws?.close(); } catch {}
			slot.retry = setTimeout(() => connect(slot), slot.delay);
			slot.delay = Math.min(30000, slot.delay * 2);
		}
		slot.failed = false;
		slot.fail = fail;
		try {
			const auth = await ticket();
			if (slot.disposed) return;
			if (!opaque(auth.ticket)) return fail();
			const ws = slot.ws = new WebSocket(url.href);
			const current = () => slot.ws === ws && !slot.disposed;
			slot.handshake = setTimeout(fail, 15000);
			ws.onopen = () => {
				if (!current()) return;
				if (ws.url !== url.href) return fail();
				try {
					ws.send(auth.ticket);
					send(slot);
					slot.expiry = setTimeout(fail, 15 * 60 * 1000);
				} catch { fail(); }
			};
			ws.onmessage = ({ data }) => {
				if (!current()) return;
				if (typeof data !== 'string' || data.length > MAX_RAW / 2) return oversized(slot);
				try { receive(slot, JSON.parse(data)); } catch { fail(); }
			};
			ws.onerror = ws.onclose = () => { if (current()) fail(); };
		} catch { fail(); }
	}

	function sync() {
		resyncPending = false;
		const groups = subscriptions(active.values()) || [];
		for (const key of revisions.keys()) {
			if (!groups.some(group => group.topics.has(key))) revisions.delete(key);
		}
		while (sockets.length > groups.length) stop(sockets.pop());
		groups.forEach((group, index) => {
			const slot = sockets[index];
			if (!slot) {
				const fresh = { group, online: false, delay: 1000 };
				sockets.push(fresh);
				void connect(fresh);
			} else {
				// A status from before a subscription gap cannot confirm the readded topic.
				if (slot.latest) {
					for (const key in slot.latest.topics) {
						if (!group.topics.has(key) || !slot.group.topics.has(key)) delete slot.latest.topics[key];
					}
				}
				slot.group = group;
				if (slot.ws?.readyState === WebSocket.OPEN) {
					try { send(slot); } catch { slot.fail(); }
				}
			}
		});
		status();
	}

	function watch(session, tokens, emit) {
		if (closed || !Array.isArray(tokens) || tokens.length > 4096) return;
		const pages = new Set();
		for (const token of tokens) {
			const page = active.get(token) ?? staged.get(token);
			if (!page || page.session !== session) return;
			pages.add(page);
		}
		// A cached turn can share its predecessor's cursor. Transfer the latest
		// revision and its outstanding notification before dropping that token.
		const inherited = [];
		for (const page of pages) {
			const from = active.get(page.origin);
			if (!from || from.session !== session || from.scope !== page.scope) continue;
			page.origin = undefined;
			const { kind, wire, next } = from;
			if (!kind && page.wire === wire && page.snapshot.topics === from.snapshot.topics) continue;
			page.snapshot = { ...from.snapshot };
			retain(page, wire, next);
			if (kind) {
				page.kind = kind === 'patch' && !page.next ? 'reload' : kind;
				if (!page.next?.empty) invalidate(session, page.scope, false, page.token);
				inherited.push({ token: page.token, kind: page.kind });
			} else {
				advance(page);
			}
		}
		for (const page of active.values()) {
			if (page.session === session && !pages.has(page)) {
				active.delete(page.token);
				release(page);
			}
		}
		if (pages.size) {
			listeners.set(session, { emit, online: listeners.get(session)?.online });
			for (const page of pages) {
				staged.delete(page.token);
				active.set(page.token, page);
			}
		} else {
			listeners.delete(session);
			for (const page of staged.values()) {
				if (page.session === session) {
					staged.delete(page.token);
					release(page);
				}
			}
		}
		sync();
		if (inherited.length) emit({ pages: inherited });
	}

	// A socket keeps the user and the theme of its ticket.
	function renew() {
		for (const slot of sockets) if (slot.ws) slot.fail();
	}

	function close() {
		closed = true;
		staged.clear();
		active.clear();
		listeners.clear();
		revisions.clear();
		for (const page of heavy.values()) release(page);
		while (sockets.length) stop(sockets.pop());
	}

	return { stage, watch, close, renew, connected, retained: token => heavy.has(token), find: token => active.get(token) };
}

module.exports = { createRealtime };
