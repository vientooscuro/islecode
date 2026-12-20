'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { connect, preview } = require('./drivers');
const { profile, password, ozmaPath } = workerData;
const limit = 250;
let db, items;
const originals = new Map();

function display(result) {
	let remaining = 2_000_000;
	const columns = result.columns.slice(0, 200);
	const rows = [];
	let clipped = columns.length !== result.columns.length;
	for (const row of result.rows.slice(0, limit)) {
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
	return { columns, rows, form: result.form, affected: result.affected, clipped: clipped || result.truncated || result.rows.length > rows.length };
}

async function handle({ type, index, text, mode, argumentsText }) {
	if (!db) db = await connect(profile, password, ozmaPath);
	if (type === 'catalog') {
		items = await db.catalog();
		return { items };
	}
	const item = items[index];
	if (type === 'source') {
		const source = await db.source(item);
		if (item.kind === 'View') originals.set(item.id, source);
		return { source };
	}
	if (type === 'publish') {
		await db.publish(item, originals.get(item.id), text);
		originals.set(item.id, text);
		return { published: true };
	}
	if (type === 'preview') text = db.preview ? db.preview(item) : preview(item, profile.engine);
	let args;
	if (mode === 'funql' && argumentsText) {
		args = JSON.parse(argumentsText);
		if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected JSON arguments.');
	}
	return { result: display(await db.query(text, item, limit + 1, mode, undefined, args)), text };
}

parentPort.on('message', async message => {
	try {
		parentPort.postMessage(await handle(message));
	} catch (error) {
		const detail = String(error.message || 'Request failed');
		parentPort.postMessage({ error: (password ? detail.replaceAll(password, '[hidden]') : detail).slice(0, 1000) });
	}
});
