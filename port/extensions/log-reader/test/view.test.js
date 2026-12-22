'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LogView } = require('../lib/view');
const { forAgent } = require('../lib/agent');
const { suggestions } = require('../lib/suggest');
const { findPaths, resolvePath, looksStructured } = require('../lib/links');
const { parseLine } = require('../lib/parse');

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'log-reader-')));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (second, fields) => JSON.stringify({ time: `2026-01-02T03:04:${String(second).padStart(2, '0')}.000Z`, level: 'info', service: 'api', env: 'test', ...fields });
const write = (name, lines) => {
	const file = path.join(dir, name);
	fs.writeFileSync(file, `${lines.join('\n')}\n`);
	return file;
};
const viewOf = async (files, options = {}) => {
	const view = new LogView({ specs: files.map(file => ({ name: path.basename(file), path: file })), name: path.basename(files[0]), relative: true, ...options });
	await view.load();
	return view;
};
const body = view => view.text.split('\n').filter(text => text && !text.startsWith('#'));

const app = () =>
	write('app.log', [
		line(1, { msg: 'started', path: '/health' }),
		line(2, { level: 'warn', msg: 'slow query 120 ms', traceId: 'abc', path: '/orders' }),
		line(3, { level: 'error', msg: 'timeout calling "billing"', traceId: 'abc', path: '/orders' }),
		'Error: timeout',
		'    at call (/app/src/billing.js:12:3)',
		line(4, { service: 'worker', msg: 'slow query 7 ms', path: '/jobs' }),
	]);

test('one line per event, shared fields listed once, a trace indented under its event', async () => {
	const view = await viewOf([app()]);
	assert.match(view.text, /^# app\.log · 4 events · time from the first line\n# Same in every event: env=test\n/);
	assert.deepEqual(body(view), [
		'+0.000s    INFO  api: started │ path=/health',
		'+1.000s    WARN  api: slow query 120 ms │ traceId=abc  path=/orders',
		'+2.000s    ERROR api: timeout calling "billing" │ traceId=abc  path=/orders',
		'    Error: timeout',
		'        at call (/app/src/billing.js:12:3)',
		'+3.000s    INFO  worker: slow query 7 ms │ path=/jobs',
	]);
	assert.equal(view.eventAt(view.text.split('\n').indexOf('    Error: timeout')).level, 4);
});

test('the filter joins terms and negates them', async () => {
	const file = app();
	const messages = async filter => (await viewOf([file], { filter })).window.events.map(event => event.message);
	assert.deepEqual(await messages('level>=warn service:api'), ['slow query 120 ms', 'timeout calling "billing"']);
	assert.deepEqual(await messages('"timeout" -path:/health'), ['timeout calling "billing"']);
	assert.deepEqual(await messages('billing.js'), ['timeout calling "billing"']);
	assert.deepEqual(await messages('traceId=abc -level:error'), ['slow query 120 ms']);
	assert.deepEqual(await messages('-pattern:"slow query * ms"'), ['started', 'timeout calling "billing"']);
	const view = await viewOf([file], { filter: 'path:/nothing' });
	assert.match(view.text, /^# Filter: path:\/nothing\n.*0 matching events.*\n# No event matches the filter\.\n$/);
	assert.equal(view.title(), 'app.log [path:∕nothing]');
});

test('similar messages group with counts and times', async () => {
	const { groups, total } = await (await viewOf([app()])).group();
	assert.equal(total, 4);
	assert.deepEqual([groups[0].pattern, groups[0].level], ['timeout calling "*"', 4]);
	const file = write('repeat.log', [line(1, { msg: 'retry 1' }), line(2, { msg: 'retry 2' }), line(3, { msg: 'other' })]);
	const [first] = (await (await viewOf([file])).group()).groups;
	assert.deepEqual([first.pattern, first.count, first.last - first.first], ['retry *', 2, 1000]);
});

test('several files merge by time and are labelled', async () => {
	const a = write('a.log', [line(1, { msg: 'a1' }), line(5, { msg: 'a5' })]);
	const b = write('b.log', [line(3, { msg: 'b3' }), line(7, { msg: 'b7' })]);
	const view = await viewOf([a, b]);
	assert.deepEqual(body(view).map(text => /\[(\w\.log)\] .*?(\w\d)/.exec(text).slice(1).join(' ')), ['a.log a1', 'b.log b3', 'a.log a5', 'b.log b7']);
});

test('follow adds lines, joins a half written one and a late trace, and reads again after truncation and rotation', async () => {
	const file = write('grow.log', [line(1, { msg: 'one' })]);
	const view = await viewOf([file], { follow: true });
	assert.equal(await view.extend(), false);
	const next = line(2, { level: 'error', msg: 'two' });
	fs.appendFileSync(file, next.slice(0, 20));
	await view.extend();
	fs.appendFileSync(file, `${next.slice(20)}\n`);
	assert.equal(await view.extend(), true);
	assert.deepEqual(view.window.events.map(event => event.message), ['one', 'two']);
	fs.appendFileSync(file, '    at late (a.js:1:1)\n');
	assert.equal(await view.extend(), true);
	assert.match(view.text, /two.*\n {8}at late/);

	fs.writeFileSync(file, `${line(9, { msg: 'after truncation' })}\n`);
	await view.extend();
	assert.deepEqual(view.window.events.map(event => event.message), ['after truncation']);
	assert.match(view.text, /truncated or replaced/);

	fs.renameSync(file, `${file}.1`);
	write('grow.log', [line(10, { msg: 'new file that is longer than the one before it was' }), line(11, { msg: 'second' })]);
	await view.extend();
	assert.equal(view.window.events.length, 2);

	// copytruncate, then grown past the old size before the next look.
	fs.writeFileSync(file, `${[12, 13, 14, 15].map(second => line(second, { msg: `rewritten ${second}` })).join('\n')}\n`);
	await view.extend();
	assert.equal(view.window.events.length, 4);
});

test('pasted text loses escape codes and control characters', async () => {
	const view = new LogView({ specs: [{ name: 'Clipboard', text: '\x1b[31mERROR\x1b[0m boom \u202e\x07here\n' }], name: 'Clipboard' });
	await view.load();
	assert.equal(body(view)[0], 'ERROR boom here');
	assert.equal(await view.originOf(view.window.events[0]), undefined);
});

test('the original line of an event', async () => {
	const view = await viewOf([app()]);
	assert.equal((await view.originOf(view.window.events[3])).line, 6);
});

test('a link out of the workspace is not read', async () => {
	const root = path.join(dir, 'ws');
	fs.mkdirSync(root);
	fs.symlinkSync(app(), path.join(root, 'out.log'));
	await assert.rejects(viewOf([path.join(root, 'out.log')], { roots: [root] }), /not a file inside/);
});

test('the copy for an agent collapses repeats, masks secrets, keeps errors and says what it left out', async () => {
	const lines = [line(1, { level: 'error', msg: 'login failed password=hunter2', authorization: 'Bearer abcdefghijklmnop', url: 'postgres://u:pw@db/x' })];
	for (let i = 0; i < 400; i++) {
		lines.push(line(2, { msg: `request ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))} done` }));
	}
	lines.push(line(3, { msg: 'poll 1' }), line(4, { msg: 'poll 2' }));
	const view = await viewOf([write('agent.log', lines)]);
	const { text, omitted, shown } = forAgent(view.window.events, { tokens: 500 });
	assert.ok(text.length <= 2000 + 200);
	assert.ok(!/hunter2|abcdefghij|u:pw@/.test(text), text);
	assert.match(text, /login failed password=\*\*\*/);
	assert.match(text, /poll 1.*\(× 2, last at /);
	assert.ok(omitted > 0 && shown + omitted === 403);
	assert.match(text, /events left out to fit about 500 tokens/);
});

test('the query completes field names and frequent values', async () => {
	const view = await viewOf([app()]);
	assert.ok(suggestions('tra', view.window.events).some(item => item.query === 'traceId:'));
	assert.deepEqual(suggestions('-service:', view.window.events).map(item => item.query), ['-service:api ', '-service:worker ']);
	assert.deepEqual(suggestions('x level>=', view.window.events)[0].query, 'x level>=info ');
});

test('paths of stack frames resolve inside the workspace only', async () => {
	const root = path.join(dir, 'project');
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src', 'billing.js'), '');
	assert.deepEqual(findPaths('  at call (/app/src/billing.js:12:3)').map(item => [item.file, item.line, item.column]), [['/app/src/billing.js', 12, 3]]);
	assert.deepEqual(findPaths('  File "src/x.py", line 4')[0].line, 4);
	assert.equal(await resolvePath('/app/src/billing.js', [root]), path.join(root, 'src', 'billing.js'));
	assert.equal(await resolvePath('../../etc/passwd', [root]), undefined);
});

test('a structured log is told from prose', () => {
	assert.equal(looksStructured(`${line(1, {})}\n${line(2, {})}\n`, parseLine), true);
	assert.equal(looksStructured('notes\nmore notes\n', parseLine), false);
});

test('events keep their lines across the chunks of a read, with and without a filter', async () => {
	const lines = [];
	for (let i = 0; i < 4000; i++) {
		lines.push(line(1, { level: 'error', msg: `number ${i}`, pad: 'x'.repeat(i % 97) }), `    at frame${i} (a.js:1:1)`, `    last line of ${i}`);
	}
	const file = write('chunks.log', lines);
	const all = (await viewOf([file])).window.events;
	assert.equal(all.length, 4000);
	assert.ok(all.every((event, i) => event.message === `number ${i}` && event.lines.length === 3));
	const [found] = (await viewOf([file], { filter: '"number 77"' })).window.events.slice(-1);
	const one = (await viewOf([file], { filter: '"frame123 "' })).window.events;
	assert.equal(found.lines.length, 3);
	assert.deepEqual(one.map(event => [event.message, event.lines.length]), [['number 123', 3]]);
});

test('records of one line are events of their own, filtered and followed', async () => {
	const batch = (...names) => JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] }, scopeLogs: [{ logRecords: names.map(name => ({ severityText: 'INFO', body: { stringValue: name } })) }] }] });
	const file = write('otlp.jsonl', [batch('one', 'two'), batch('three')]);
	const view = await viewOf([file], { follow: true });
	assert.deepEqual(view.window.events.map(event => [event.message, event.record]), [['one', 0], ['two', 1], ['three', 0]]);
	fs.appendFileSync(file, `${batch('four', 'five')}\n`);
	await view.extend();
	assert.deepEqual(view.window.events.map(event => event.message), ['one', 'two', 'three', 'four', 'five']);
	assert.deepEqual((await viewOf([file], { filter: '"two"' })).window.events.map(event => event.message), ['two']);
	assert.equal((await viewOf([file], { filter: '"api"' })).window.events.length, 5);
	assert.equal(looksStructured(batch('x').slice(0, 60), parseLine), true);
});

test('a pipe in place of a file is refused without blocking', { skip: process.platform === 'win32' }, async () => {
	const pipe = path.join(dir, 'pipe.log');
	require('child_process').execFileSync('mkfifo', [pipe]);
	await assert.rejects(viewOf([pipe]), /regular file/);
});
