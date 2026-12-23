'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { connect, preview } = require('./drivers');
const { secretsOf } = require('./vault');
const { profile, password, ozmaPath } = workerData;
const limit = 250;
let db, items, agent, generation = 0;
const originals = new Map();
const revisionOf = source => createHash('sha256').update(source).digest('hex');
// UserView tabs that have the colors of the instance.
const colored = new Set();

function display(result, max = limit) {
	let remaining = 2_000_000;
	const columns = result.columns.slice(0, 200);
	const rows = [];
	let clipped = columns.length !== result.columns.length;
	for (const row of result.rows.slice(0, max)) {
		if (remaining <= 0) break;
		rows.push(row.slice(0, columns.length).map(value => {
			if (value === null) return null;
			if (value === undefined) return '–';
			if (value instanceof Uint8Array) return '[' + value.length + ' bytes]';
			const text = value instanceof Date ? value.toISOString() : typeof value === 'object'
				? JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v) : String(value);
			const size = Math.min(remaining, 32768);
			remaining -= Math.min(size, text.length);
			if (text.length <= size) return text;
			clipped = true;
			return text.slice(0, size) + '…';
		}));
	}
	return { columns, types: result.types?.slice(0, columns.length), rows, form: result.form, affected: result.affected, clipped: clipped || result.truncated || result.rows.length > rows.length };
}

// A catalog reload or another tab reading a newer revision must not silently
// rebase a pending editor draft onto the new server text.
function keyOf(item) {
	return JSON.stringify([item.kind, item.id, item.schema, item.name]);
}

function remember(item, source) {
	const key = keyOf(item);
	let seen = originals.get(key);
	if (!seen || seen.source !== source) {
		// Of the text, so that a document can outlive the login that read it.
		seen = { source, revision: revisionOf(source) };
		originals.set(key, seen);
	}
	return seen;
}

async function loadSource(item) {
	const before = generation;
	const source = await db.source(item);
	if (generation !== before) throw Error('The connection changed. Reload the source.');
	return remember(item, source);
}

// Several objects in one transaction. It starts only while the server still has what was read of each.
async function refactor(edits) {
	const before = await db.sources(edits.map(({ item }) => item));
	const same = edits.map(({ revision }, i) => typeof before[i] === 'string' && revisionOf(before[i]) === revision);
	if (same.includes(false)) return same.map(same => ({ state: same ? 'skipped' : 'changed' }));
	const states = await db.publishAll(edits.map(({ item, text }, i) => ({ item, text, original: before[i] })));
	return states.map((state, i) => state === 'published' ? { state, revision: remember(edits[i].item, edits[i].text).revision } : { state });
}

async function handle({ type, index, text, mode, argumentsText, revision, edits }) {
	if (!db) {
		db = await connect(profile, password, ozmaPath);
		db.onInvalidate?.(invalidate => {
			generation = invalidate.generation;
			if (invalidate.reason === 'access') originals.clear();
			parentPort.postMessage({ invalidate });
		});
	}
	if (type === 'catalog') {
		items = await db.catalog();
		return { items };
	}
	if (type === 'refactor') return { refactored: await refactor(edits.map(({ index, ...edit }) => ({ ...edit, item: items[index] }))) };
	const item = items[index];
	if (type === 'source') return loadSource(item);
	if (type === 'publish') {
		let original = item && originals.get(keyOf(item));
		if (item && original?.revision !== revision) original = await loadSource(item);
		if (!original || original.revision !== revision) throw Error('The server version changed. Copy your edits, revert the document to load it, and merge them.');
		await db.publish(item, original.source, text);
		return { published: true, revision: remember(item, text).revision };
	}
	if (type === 'preview') text = db.preview ? db.preview(item) : preview(item, profile.engine);
	let args;
	if (mode === 'funql' && argumentsText) {
		args = JSON.parse(argumentsText);
		if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected JSON arguments.');
	}
	return { result: display(await db.query(text, item, limit + 1, mode, undefined, args)), text };
}

const masked = text => secretsOf(profile, password).reduce((shown, secret) => shown.replaceAll(secret, '[hidden]'), text);

function exportError(error) {
	const message = error.message;
	if ([
		'The selection changed. Reload before exporting.', 'Too many entries to export', 'CSV export exceeds 32 MiB.',
		'Check permissions before exporting.', 'CSV export is not enabled.', 'The export exceeds 32 MiB.',
		'No document generator for this API endpoint.', 'Unexpected export format.',
	].includes(message)) return message;
	return 'Export failed. Check the connection, permissions and file format.';
}

parentPort.on('message', async message => {
	if (message.type === 'agent') {
		agent ??= require('./agent').create({ profile, password, ozmaPath, display });
		parentPort.postMessage(await agent.handle(message));
		return;
	}
	if (message.type === 'agentCancel') return agent?.cancel(message.agentId);
	if (message.type === 'watch') {
		const { session, tokens } = message;
		db?.watch?.(session, tokens, realtime => parentPort.postMessage({ session, realtime }));
		return;
	}
	if (message.type === 'viewSource') {
		const { session, sourceId, target } = message;
		try {
			const item = items.find(i => i.kind === 'View' && i.schema === target.schema && i.name === target.name);
			if (!item) throw Error('Missing view');
			const result = await loadSource(item);
			parentPort.postMessage({ session, sourceId, item, ...result });
		} catch {
			parentPort.postMessage({ session, sourceId, error: 'The UserView source is unavailable. Check access and refresh the catalog.' });
		}
		return;
	}
	if (message.type === 'labels') {
		const { session, labelId, source, ids } = message;
		const reply = { session, labelId, generation };
		if (profile.engine === 'ozma' && Array.isArray(ids) && ids.length && ids.length <= limit && ids.every(Number.isSafeInteger)) {
			try {
				const operation = { type: 'options', source, ids, offset: 0, limit: ids.length };
				const { options } = await db.userView({ operation });
				if (generation === reply.generation) reply.options = options;
			} catch {
				// Optional labels never replace a transaction reply or expose driver errors.
			}
		}
		parentPort.postMessage(reply);
		return;
	}
	if (message.type === 'userView') {
		const { session } = message;
		const request = { session, generation };
		const exporting = message.operation.type === 'export';
		if (exporting) request.exportId = message.exportId;
		if (typeof message.dark === 'boolean' && db.colors && !colored.has(session)) {
			colored.add(session);
			void db.colors().then(colors => {
				if (colors) parentPort.postMessage({ session, colors });
				else colored.delete(session);
			});
		}
		try {
			const result = await db.userView({ ...message, started: () => { request.generation = generation; } });
			if (request.generation !== generation && !['save', 'action'].includes(message.operation.type)) {
				parentPort.postMessage({ ...request, reload: true, error: 'Refresh the view to check for changes.' });
			} else if (exporting) {
				parentPort.postMessage({ ...request, bytes: result.bytes }, [result.bytes.buffer]);
			} else {
				parentPort.postMessage({ ...request, ...result });
			}
		} catch (error) {
			const detail = exporting ? exportError(error) : String(error.message || 'Request failed');
			parentPort.postMessage({ ...request, error: masked(detail).slice(0, 1000), ...(error.status && { status: error.status }), ...(error.offline && { offline: true }),
				...(error.parameters && { parameters: error.parameters }) });
		}
		return;
	}
	try {
		parentPort.postMessage(await handle(message));
	} catch (error) {
		const detail = String(error.message || 'Request failed');
		const { scrub, hintOf } = require('./shared');
		parentPort.postMessage({ error: masked(detail).slice(0, 1000),
			hint: hintOf(error, scrub(error, profile, password)),
			// What an agent may be told about a failed connection.
			...(/^\w+$/.test(error.code) && { code: String(error.code) }) });
	}
});
