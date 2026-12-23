'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { Worker } = require('node:worker_threads');
const path = require('node:path');

const revision = text => createHash('sha256').update(text).digest('hex');

// The real worker and Ozma driver against a server in this process that keeps the code of two views and an action.
async function ozma(t, stored) {
	const transactions = [];
	const tables = { user_views: 'View', actions: 'Action' };
	const server = createServer(async (request, response) => {
		let body = '';
		for await (const chunk of request) body += chunk;
		const { query, chunk, operations } = JSON.parse(body || '{}');
		const send = value => response.setHeader('content-type', 'application/json').end(JSON.stringify(value));
		const rows = (columns, list) => send({ info: { columns: columns.map(name => ({ name })) }, result: { rows: list.map(row => ({ values: row.map(value => ({ value })) })) } });
		if (request.url === '/transaction/') {
			transactions.push(operations);
			for (const { args } of operations) {
				const found = stored.find(object => object.name === args.object_name && object.text === args.original);
				if (found) found.text = args.replacement;
			}
			return send({ results: operations.map(() => ({ type: 'command' })) });
		}
		const kind = tables[/from public\.(\w+)/.exec(query)[1]];
		const objects = stored.filter(object => object.kind === kind);
		if (/where id in/.test(query)) return rows(['id', 'schema', 'name', 'text'], objects.map(({ id, name, text }) => [id, 'crm', name, text]));
		if (/where id = /.test(query)) return rows(['schema', 'name', 'text'], objects.filter(({ id }) => query.endsWith('id = ' + id)).map(({ name, text }) => ['crm', name, text]));
		rows(['schema', 'name', 'id'], chunk.offset ? [] : objects.map(({ id, name }) => ['crm', name, id]));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const worker = new Worker(path.join(__dirname, '..', 'worker.js'), { workerData: { password: '', ozmaPath: path.resolve(__dirname, '../../ozma/driver.js'),
		profile: { engine: 'ozma', name: 'CRM', host: 'http://127.0.0.1:' + server.address().port } } });
	t.after(async () => { await worker.terminate(); server.close(); server.closeAllConnections(); });
	const ask = message => new Promise(resolve => {
		const heard = data => { if (!data.invalidate) { worker.off('message', heard); resolve(data); } };
		worker.on('message', heard).postMessage(message);
	});
	const { items } = await ask({ type: 'catalog' });
	return { ask, transactions, index: name => items.findIndex(item => item.name === name) };
}

test('a joint change is refused as a whole when one object is not what was read, and else published at once', async t => {
	const stored = [{ kind: 'View', id: 1, name: 'a', text: 'select 1' }, { kind: 'View', id: 2, name: 'b', text: 'select 2' }, { kind: 'Action', id: 1, name: 'save', text: 'let a' }];
	const { ask, transactions, index } = await ozma(t, stored);
	const edits = () => stored.map(({ name, text }) => ({ index: index(name), text: text + ' + 1', revision: revision(text) }));
	const stale = edits();
	stale[1].revision = revision('select 0');
	assert.deepEqual(await ask({ type: 'refactor', edits: stale }), { refactored: [{ state: 'skipped' }, { state: 'changed' }, { state: 'skipped' }] });
	assert.deepEqual([transactions.length, stored[0].text], [0, 'select 1']);

	assert.deepEqual(await ask({ type: 'refactor', edits: edits() }), { refactored: ['select 1 + 1', 'select 2 + 1', 'let a + 1'].map(text => ({ state: 'published', revision: revision(text) })) });
	assert.deepEqual([transactions.length, transactions[0].length], [1, 3]);
	// The panel goes on from the new revision.
	const { revision: next } = await ask({ type: 'source', index: index('a') });
	assert.equal(next, revision('select 1 + 1'));
	assert.equal((await ask({ type: 'publish', index: index('a'), text: 'select 5', revision: next })).published, true);
});
