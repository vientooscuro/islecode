'use strict';
// The whole search against synthetic logs and a real Git repository.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Finder } = require('../lib/find');
const { EXACT } = require('../lib/match');
const { Cancelled } = require('../lib/scan');
const { ID, fixture, claude, codex } = require('./logs');

const SOURCE = ['function price(items) {', '\tconst total = items.reduce(add, 0);', '\tconst tax = total * TAX_RATE;', '\treturn total + tax;', '}', ''].join('\n');

const ask = async (finder, file, line) => (await finder.lines({ file, text: fs.readFileSync(file, 'utf8'), lines: [line] })).results.get(line);

function claudeWrote(f, n, { cwd = f.repo, minutes = 10, text = SOURCE, file = 'price.js', request = 'Add tax to the price', project = cwd } = {}) {
	const log = claude(n, cwd);
	return f.jsonl(f.claudeFile(n, project), [
		log.ask(minutes - 2, request),
		log.say(minutes - 1, 'Adding the tax rate to the total.'),
		...log.use(minutes, 'Write', { file_path: path.join(cwd, file), content: text }),
		log.ask(minutes + 5, 'Unrelated follow up'),
	], minutes + 5);
}

test('finds the Claude turn that wrote a committed line', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	claudeWrote(f, 1);
	f.commit('Add price', 20);
	const finder = new Finder(f.homes);
	const { match, blame } = await ask(finder, file, 2);
	assert.strictEqual(match.confidence, EXACT);
	assert.strictEqual(blame.summary, 'Add price');
	const turn = await finder.turn(match);
	assert.deepStrictEqual(
		[turn.request, turn.explanation, turn.model, turn.files],
		['Add tax to the price', 'Adding the tax rate to the total.', 'claude-test-1', [file]],
	);
	assert.match(await finder.changes(match.session, turn, file), /\+\tconst tax = total \* TAX_RATE;/);
});

test('a line a person wrote, a failed edit and an edit after the commit are not claimed', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	f.commit('By hand', 1);
	const log = claude(1, f.repo);
	f.jsonl(f.claudeFile(1), [log.ask(8, 'Try'), ...log.use(9, 'Write', { file_path: file, content: SOURCE }, { failed: true })]);
	claudeWrote(f, 2, { minutes: 90 });
	const { match, blame } = await ask(new Finder(f.homes), file, 2);
	assert.strictEqual(match, undefined);
	assert.strictEqual(blame.summary, 'By hand');
});

test('the later edit wins, across agents, and an uncommitted line has no time bound', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	claudeWrote(f, 1);
	const log = codex(2, f.repo);
	f.jsonl(f.codexFile(2), [
		log.meta,
		log.context(30, 'gpt-test'),
		log.ask(31, 'Round the tax'),
		log.say(32, 'Rounding it.'),
		log.change(33, { [file]: { type: 'update', unified_diff: '@@ -2,3 +2,3 @@\n \tconst total = items.reduce(add, 0);\n-\tconst tax = total;\n+\tconst tax = total * TAX_RATE;\n \treturn total + tax;\n' } }),
	], 34);
	const finder = new Finder(f.homes);
	const { match } = await ask(finder, file, 2);
	assert.deepStrictEqual([match.session.provider, match.confidence], ['codex', EXACT]);
	const turn = await finder.turn(match);
	assert.deepStrictEqual([turn.request, turn.model, turn.explanation], ['Round the tax', 'gpt-test', 'Rounding it.']);
});

test('an old Codex log with only the apply_patch call', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	const log = codex(3, f.repo);
	f.jsonl(f.codexFile(3), [log.meta, log.ask(1, 'Add price'), log.patch(2, `*** Begin Patch\n*** Add File: price.js\n${SOURCE.trimEnd().split('\n').map(line => `+${line}`).join('\n')}\n*** End Patch`)]);
	assert.strictEqual((await ask(new Finder(f.homes), file, 1)).match.confidence, EXACT);
});

test('a moved line is followed to the file it was written in', async t => {
	const f = fixture();
	t.after(f.remove);
	const body = 'export function describeInvoiceTotals(invoice, currency) {\n\tconst formatted = formatCurrencyAmount(invoice.total, currency);\n\treturn `${invoice.number}: ${formatted} including all taxes`;\n}\n';
	f.write('old.js', body);
	claudeWrote(f, 1, { file: 'old.js', text: body });
	f.commit('Add', 20);
	f.git(['mv', 'old.js', 'renamed.js'], 30);
	f.commit('Move', 30);
	const { match } = await ask(new Finder(f.homes), path.join(f.repo, 'renamed.js'), 1);
	assert.strictEqual(match.confidence, EXACT);
});

test('worktrees, removed worktrees and subagents belong to the repository, other projects do not', async t => {
	const f = fixture();
	t.after(f.remove);
	f.write('price.js', 'x\n');
	f.commit('Base', 1);
	const linked = path.join(f.dir, 'app-worktrees', 'live');
	f.git(['worktree', 'add', '-q', linked, '-b', 'live']);
	const gone = path.join(f.dir, 'app-worktrees', 'gone');
	const file = f.write('price.js', SOURCE);

	claudeWrote(f, 9, { cwd: path.join(f.dir, 'app-other'), request: 'Other project' });
	assert.strictEqual((await ask(new Finder(f.homes), file, 2)).match, undefined);

	for (const [n, cwd] of [[1, linked], [2, gone]]) {
		const log = claudeWrote(f, n, { cwd, request: `From ${n}` });
		const finder = new Finder(f.homes);
		assert.strictEqual(await finder.turn((await ask(finder, file, 2)).match).then(turn => turn.request), `From ${n}`);
		fs.rmSync(log);
	}

	const lead = claude(3, f.repo);
	f.jsonl(f.claudeFile(3), [lead.ask(1, 'Ship the invoice page')], 40);
	const worker = claude(3, gone);
	f.jsonl(path.join(path.dirname(f.claudeFile(3)), ID(3), 'subagents', 'agent-a.jsonl'), [
		{ ...worker.ask(2, 'You are the worker, add tax'), isSidechain: true },
		...worker.use(3, 'Write', { file_path: path.join(gone, 'price.js'), content: SOURCE }).map(row => ({ ...row, isSidechain: true })),
	]);
	const finder = new Finder(f.homes);
	const turn = await finder.turn((await ask(finder, file, 2)).match);
	assert.deepStrictEqual([turn.request, turn.brief], ['Ship the invoice page', 'You are the worker, add tax']);
});

test('a grown log is indexed from where it ended', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	const log = claude(1, f.repo);
	const session = f.jsonl(f.claudeFile(1), [log.ask(1, 'Start'), ...log.use(2, 'Write', { file_path: path.join(f.repo, 'other.js'), content: 'price.js\n' })]);
	const finder = new Finder(f.homes);
	assert.strictEqual((await ask(finder, file, 2)).match, undefined);
	fs.appendFileSync(session, [log.ask(3, 'Now price'), ...log.use(4, 'Write', { file_path: file, content: SOURCE })].map(row => `${JSON.stringify(row)}\n`).join(''));
	const { match } = await ask(finder, file, 2);
	assert.strictEqual((await finder.turn(match)).request, 'Now price');
});

test('large logs stay fast, and a search can be cancelled', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	const log = claude(1, f.repo);
	const noise = JSON.stringify({ type: 'progress', sessionId: ID(1), data: 'x'.repeat(64 * 1024) });
	const session = f.jsonl(f.claudeFile(1), [log.ask(1, 'Add price')]);
	const handle = fs.openSync(session, 'a');
	for (let i = 0; i < 2000; i++) {
		fs.writeSync(handle, `${noise}\n`);
	}
	// One record over the line bound is dropped, not held.
	fs.writeSync(handle, `{"type":"progress","data":"${'y'.repeat(17 * 1024 * 1024)}"}\n`);
	for (const row of log.use(2, 'Write', { file_path: file, content: SOURCE })) {
		fs.writeSync(handle, `${JSON.stringify(row)}\n`);
	}
	fs.closeSync(handle);
	const finder = new Finder(f.homes);
	const started = Date.now();
	const { match } = await ask(finder, file, 2);
	assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
	assert.strictEqual(match.confidence, EXACT);
	assert.strictEqual((await finder.turn(match)).request, 'Add price');
	await assert.rejects(finder.lines({ file, text: SOURCE, lines: [2], token: { isCancellationRequested: true } }), Cancelled);
});

test('nothing is written to the logs home', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	claudeWrote(f, 1);
	const before = fs.readdirSync(f.dir, { recursive: true }).filter(name => !name.includes('.git')).sort();
	await ask(new Finder(f.homes), file, 2);
	assert.deepStrictEqual(fs.readdirSync(f.dir, { recursive: true }).filter(name => !name.includes('.git')).sort(), before);
});

test('git runs no program named by the repository', async t => {
	const f = fixture();
	t.after(f.remove);
	const file = f.write('price.js', SOURCE);
	f.commit('Add price', 20);
	f.write('.gitattributes', '* filter=trap diff=trap\n');
	const ran = path.join(f.dir, 'ran');
	for (const key of ['filter.trap.clean', 'filter.trap.process', 'diff.trap.textconv', 'core.fsmonitor']) {
		f.git(['config', key, `touch '${ran}'; cat`]);
	}
	const { blame } = await ask(new Finder(f.homes), file, 2);
	assert.strictEqual(blame.summary, 'Add price');
	assert.ok(!fs.existsSync(ran));
});
