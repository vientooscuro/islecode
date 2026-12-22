'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { connect } = require('../driver');
const { open } = require('../native');
// Bun does not undo t.mock.method, and the next test files of the process would see these.
const originals = Object.fromEntries(['open', 'link', 'rename', 'unlink', 'lstat'].map(name => [name, fs[name]]));
after(() => Object.assign(fs, originals));

const item = { kind: 'View', schema: 'crm', name: 'orders' };
const csv = { type: 'export', format: 'csv', filename: 'Orders.csv', search: 'west', args: { status: 'open' } };
const report = {
	type: 'export', format: 'document', filename: 'Order 42', document_template: { schema: 'crm', name: 'invoice' },
	args: { id: 42, title: 'A & B' },
};
const endpoint = 'https://example.org/api';

function table(ids) {
	return {
		info: { columns: [{ name: 'entry' }, { name: 'name' }], mainEntity: { entity: { schema: 'crm', name: 'order' } } },
		result: {
			attributes: { export_to_csv: true }, columnAttributes: [{ entry_id: true, csv_skip: true }, { csv_column_name: 'Title' }],
			rows: ids.map(value => ({ mainId: 4, values: [{ value }, { value: 'Order ' + value }] })),
		},
	};
}

test('CSV rechecks permissions, preserves arguments and resolves selected join rows by key after a move', async t => {
	const db = await connect({ host: endpoint });
	t.after(() => db.close());
	const view = table([9, 7, 8]);
	let access = true;
	const reads = [];
	t.mock.method(global, 'fetch', async (url, options) => {
		assert.equal(options.redirect, 'error');
		if (url.endsWith('/info')) {
			assert.equal(url, endpoint + '/entities/crm/order/info');
			return Response.json({ access: { select: access }, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		reads.push([url, JSON.parse(options.body)]);
		return Response.json(view);
	});
	const operation = { ...csv, selection: { entry: 'entry', main: { schema: 'crm', name: 'order' }, rows: [[4, 8], [4, 9]] } };
	const { bytes } = await db.userView({ item, operation, text: 'select 1' });
	assert.deepEqual(reads, [[endpoint + '/views/anonymous/entries', {
		query: 'select 1', args: csv.args, chunk: { limit: 10001, search: 'west' },
	}]]);
	assert.equal(Buffer.from(bytes).toString('utf16le'), '\ufeff"Title"\n"Order 8"\n"Order 9"\n');
	assert.equal(bytes.byteLength, bytes.buffer.byteLength);
	view.result.rows.push(view.result.rows[0]);
	await assert.rejects(db.userView({ item, operation }), /selection/i);
	view.result.rows.pop();
	access = false;
	await assert.rejects(db.userView({ item, operation: csv }), /access|permission/i);
	access = true;
	view.result.attributes.export_to_csv = false;
	await assert.rejects(db.userView({ item, operation: csv }), /not enabled/);
	view.result.attributes.export_to_csv = true;
	view.info.columns[1].access = { select: false };
	await assert.rejects(db.userView({ item, operation: csv }), /access|permission/i);
});

test('CSV reads the current linked view, refuses overflow and never mutates a record', async t => {
	const db = await connect({ host: endpoint });
	t.after(() => db.close());
	let count = 10000;
	t.mock.method(global, 'fetch', async (url, options) => {
		assert.equal(url, endpoint + '/views/by_name/other/rows/entries');
		assert.equal(options.method, 'POST');
		assert.deepEqual(JSON.parse(options.body), { args: { id: 9 }, chunk: { limit: 10001 } });
		const view = table(Array(count).fill(9));
		delete view.info.mainEntity;
		return Response.json(view);
	});
	const run = () => db.userView({ item, text: 'select 0', operation: {
		type: 'export', format: 'csv', target: { schema: 'other', name: 'rows', args: { id: 9 } },
	} });
	assert.ok((await run()).bytes.length > count);
	count++;
	await assert.rejects(run(), /Too many entries/);
});

test('reports are bound to the API origin, with encoded arguments and bounded typed replies', async t => {
	const db = await connect({ host: endpoint });
	t.after(() => db.close());
	const requests = [];
	let response = () => new Response('%PDF-1.5', { headers: { 'Content-Type': 'application/pdf' } });
	t.mock.method(global, 'fetch', async (url, options) => {
		requests.push([String(url), options.method, options.redirect]);
		assert.equal(options.body, undefined);
		return response();
	});
	const run = change => db.userView({ item, operation: { ...report, ...change } });
	assert.equal(Buffer.from((await run()).bytes).toString(), '%PDF-1.5');
	assert.deepEqual(requests, [[
		'https://example.org/report-generator/api/ozma/crm/invoice/generate/Order%2042.pdf?id=42&title=A+%26+B', 'GET', 'error',
	]]);
	await assert.rejects(run({ document_template: { schema: 'crm', name: '..' } }));
	await assert.rejects(run({ filename: '../invoice.pdf' }));
	await assert.rejects(run({ filename: 'page.exe' }));
	assert.equal(requests.length, 1);
	response = () => new Response('login', { headers: { 'Content-Type': 'text/html' } });
	await assert.rejects(run(), /format/i);
	response = () => new Response('x', { headers: { 'Content-Type': 'text/plain', 'Content-Length': '33554433' } });
	await assert.rejects(run({ filename: 'orders.txt' }), /32 MiB/);
	response = () => new Response('private diagnostics', { status: 403 });
	const invalidated = [];
	db.onInvalidate(event => invalidated.push(event.reason));
	await assert.rejects(run(), error => !error.message.includes('private') && error.message.includes('403'));
	assert.deepEqual(invalidated, ['access']);
});

// A test's end restores its mocks oldest first, so a method mocked twice would stay mocked for every later test file.
function mockFs(t, name, implementation) {
	fs[name].mock?.restore();
	t.mock.method(fs, name, implementation);
}

async function session(t, dialog) {
	const worker = new EventEmitter();
	const messages = [], writes = [], commands = [];
	worker.postMessage = data => messages.push(data);
	const uri = fsPath => ({ scheme: 'file', authority: '', fsPath });
	const target = path.resolve('not-a-real-directory', 'Chosen.csv');
	let authorized = true;
	const vscode = {
		env: { language: 'en' }, workspace: { isTrusted: true }, Uri: { file: uri },
		window: { showSaveDialog: async options => dialog ? dialog(options) : uri(target) },
		commands: { async executeCommand(name, data) {
			assert.equal(name, '_isle.ozma.userView');
			commands.push(data);
			if (data.open) return csv;
			if (data.checkFile) return authorized;
			if (data.invalidate || data.closed) return;
			return new Promise(() => {});
		} },
	};
	mockFs(t, 'open', async (file, flags, mode) => {
		assert.equal(flags, 'wx');
		assert.equal(mode, 0o600);
		return { async writeFile(bytes) { writes.push(['writeFile', file, bytes]); }, async close() {} };
	});
	for (const name of ['link', 'rename', 'unlink']) {
		mockFs(t, name, async (...args) => { writes.push([name, ...args]); });
	}
	mockFs(t, 'lstat', async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
	const ready = Promise.withResolvers();
	void open({ vscode, worker, item, args: '{}', connection: 'Sample', onReady: ready.resolve });
	const handle = await ready.promise;
	t.after(() => handle.dispose());
	const tick = () => new Promise(resolve => setImmediate(resolve));
	await tick();
	return { target, messages, writes, commands, handle, vscode, block() { authorized = false; }, async receive(data) {
		worker.emit('message', { session: handle.session, ...data });
		await tick();
	} };
}

test('a chosen local CSV is saved atomically and only status reaches the native command', async t => {
	const x = await session(t);
	assert.equal(x.messages.length, 1);
	const { exportId } = x.messages[0];
	assert.ok(exportId);
	const bytes = Uint8Array.from([255, 254, 10, 0]);
	await x.receive({ exportId: 'late', bytes });
	assert.equal(x.writes.length, 0);
	await x.receive({ exportId, bytes });
	assert.deepEqual(x.writes.map(w => w[0]), ['writeFile', 'link', 'unlink']);
	assert.equal(x.writes[1][2], x.target);
	assert.deepEqual(x.writes[0][2], bytes);
	assert.equal(x.commands.at(-1).exported, true);
	for (const channel of [x.commands, x.messages]) {
		assert.ok(channel.every(message => !('bytes' in message) && !JSON.stringify(message).includes('Chosen.csv')));
	}
});

test('cancel or a nonlocal file selection leaves the UserView open without reading rows', async t => {
	for (const pick of [undefined, { scheme: 'https' }, { scheme: 'file', authority: 'share' }]) {
		const x = await session(t, () => pick);
		assert.equal(x.messages.length, 0);
		assert.equal(x.commands.at(-1).exported, false);
		assert.equal(x.writes.length, 0);
		assert.equal(!!x.commands.at(-1).error, !!pick);
		x.handle.dispose();
	}
});

test('late replies cannot write after a closed tab, an invalidation or a trust change', async t => {
	for (const reason of ['access', 'trust', 'closed', 'disposed']) {
		const x = await session(t);
		const { exportId } = x.messages[0];
		assert.ok(exportId);
		if (reason === 'access') await x.receive({ invalidate: { generation: 2, reason: 'access' } });
		if (reason === 'trust') x.vscode.workspace.isTrusted = false;
		if (reason === 'closed') x.block();
		if (reason === 'disposed') x.handle.dispose();
		await x.receive({ exportId, generation: 1, bytes: Uint8Array.of(1, 2) });
		assert.equal(x.writes.length, 0);
		assert.ok(x.commands.every(m => !('bytes' in m)));
	}
});

test('saving stops before publication when trust is lost or a chosen file changes', async t => {
	const { save } = require('../files');
	const x = await session(t);
	const previous = { dev: 1, ino: 2, ctimeMs: 123, isFile: () => true };
	const job = { dest: x.target, previous };
	const bytes = Uint8Array.of(1, 2);
	const ok = async () => true;
	mockFs(t, 'lstat', async () => ({ ...previous, ctimeMs: 124 }));
	await assert.rejects(save(job, bytes, ok), /Destination changed/);
	assert.deepEqual(x.writes.splice(0).map(w => w[0]), ['writeFile', 'unlink']);
	let checks = 0;
	assert.equal(await save(job, bytes, async () => ++checks < 2), false);
	assert.deepEqual(x.writes.splice(0).map(w => w[0]), ['writeFile', 'unlink']);
	mockFs(t, 'lstat', async () => ({ ...previous }));
	assert.equal(await save(job, bytes, ok), true);
	assert.deepEqual(x.writes.map(w => w[0]), ['writeFile', 'rename']);
	assert.equal(x.writes[1][2], x.target);
});

test('a computed CSV reference rechecks the target even without a domain binding', async t => {
	const db = await connect({ host: endpoint });
	t.after(() => db.close());
	const view = table([2]);
	delete view.info.mainEntity;
	const kind = { type: 'reference', entity: { schema: 'crm', name: 'customer' } };
	view.info.columns[1].valueType = kind;
	view.result.rows[0].values[1] = { value: 7, pun: 'Name' };
	let checks = 0;
	t.mock.method(global, 'fetch', async url => {
		if (!url.endsWith('/info')) return Response.json(view);
		assert.equal(url, endpoint + '/entities/crm/customer/info');
		checks++;
		return Response.json({ access: { select: false }, columnFields: {}, isFrozen: false, isAbstract: false });
	});
	for (const type of [kind, { type: 'array', subtype: kind }]) {
		view.info.columns[1].valueType = type;
		await assert.rejects(db.userView({ item, operation: csv }), /access|permission/i);
	}
	assert.equal(checks, 2);
});

test('no tab round trip races the final destination check', async t => {
	const { save } = require('../files');
	const x = await session(t);
	const previous = { dev: 1, ino: 2, ctimeMs: 123, isFile: () => true };
	let checked = false, changed = false;
	mockFs(t, 'lstat', async () => {
		checked = true;
		return previous;
	});
	const current = async () => {
		if (checked) changed = true;
		return true;
	};
	await save({ dest: x.target, previous }, Uint8Array.of(1, 2), current);
	assert.equal(changed, false);
	assert.deepEqual(x.writes.map(w => w[0]), ['writeFile', 'rename']);
});

test('CSV checks joined subtypes even for a plain unselectable id', async t => {
	const db = await connect({ host: endpoint });
	t.after(() => db.close());
	const entity = { schema: 'crm', name: 'person' };
	const employee = { schema: 'crm', name: 'employee' };
	const binding = { ref: { entity, name: 'id' }, idColumn: 2 };
	const row = { domainId: 0, entityIds: { 2: { id: 9, subEntity: employee } }, values: [{ value: 9 }] };
	const reads = [];
	t.mock.method(global, 'fetch', async (url, options) => {
		if (options.method === 'GET') {
			reads.push(url);
			return Response.json({ access: { select: !url.endsWith('/employee/info') }, columnFields: {}, isFrozen: false, isAbstract: false });
		}
		return Response.json({
			info: { columns: [{ name: 'owner' }], domains: { 0: { owner: binding } } },
			result: { attributes: { export_to_csv: true }, columnAttributes: [{}], rows: [row, row] },
		});
	});
	await assert.rejects(db.userView({ item, operation: csv }), /access|permission/i);
	assert.deepEqual(reads.sort(), [endpoint + '/entities/crm/employee/info', endpoint + '/entities/crm/person/info']);
});
