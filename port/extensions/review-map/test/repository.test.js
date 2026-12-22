'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { collect, NoRepository } = require('../lib/collect');
const { Reviews, progress, progressText, nextUnreviewed } = require('../lib/review');
const { summary } = require('../lib/summary');

function scratch(t) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-map-')));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_CONFIG_GLOBAL: os.devNull } });
	const write = (name, content) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), content);
	};
	const commit = () => {
		git('add', '-A');
		git('commit', '-qm', 'c');
	};
	git('init', '-q', '-b', 'main');
	return { root, git, write, commit };
}

const byPath = change => new Map(change.files.map(file => [file.path, file]));
const memento = () => {
	const map = new Map();
	return { get: (key, fallback) => map.get(key) ?? fallback, update: async (key, value) => void map.set(key, value) };
};
const moveFile = ['export function total(items) {', '  return items.reduce((a, b) => a + b, 0);', '}', ''].join('\n');

test('working tree against HEAD: renames, untracked, binary, deletions, submodule-like folders and importers', async t => {
	const { root, git, write, commit } = scratch(t);
	write('src/total.js', moveFile);
	write('src/a.js', "require('./core');\n");
	write('src/core.js', 'module.exports = 1;\n');
	write('src/old name.js', moveFile.replace('total', 'sum'));
	write('gone.test.js', "assert(1);\n");
	write('logo.png', Buffer.from([1, 0, 2]));
	commit();
	git('mv', 'src/old name.js', 'src/new name.js');
	write('src/core.js', 'module.exports = 2;\n');
	write('src/a.js', "require('./core');\nrun();\n");
	fs.rmSync(path.join(root, 'gone.test.js'));
	write('logo.png', Buffer.from([1, 0, 3]));
	write('new file ü.js', 'fetch(url);\n');
	write('nested/x', 'x');
	execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'nested') });
	const change = await collect(root);
	const files = byPath(change);
	assert.strictEqual(files.get('src/new name.js').note, 'Renamed');
	assert.strictEqual(files.get('src/new name.js').oldPath, 'src/old name.js');
	assert.deepStrictEqual(files.get('new file ü.js').signals.map(signal => signal.id), ['network']);
	assert.deepStrictEqual(files.get('gone.test.js').signals.map(signal => signal.id), ['testsRemoved']);
	assert.ok(files.get('logo.png').binary);
	assert.ok(files.get('nested').submodule);
	assert.strictEqual(files.get('src/core.js').importedBy, 1);
	assert.match(files.get('src/core.js').newSha, /^[0-9a-f]{40}$/);
	assert.ok(change.files.findIndex(file => file.path === 'src/core.js') < change.files.findIndex(file => file.path === 'src/a.js'));
	const markdown = summary(change);
	assert.match(markdown, /### Read Closely/);
	assert.match(markdown, /- `new file ü\.js` \+1 −0: New network call \(line 1\)/);
});

test('branch against its merge base leaves the default branch out', async t => {
	const { root, git, write, commit } = scratch(t);
	write('a.js', 'a();\n');
	commit();
	git('checkout', '-qb', 'work');
	write('b.js', 'b();\n');
	commit();
	git('checkout', '-q', 'main');
	write('c.js', 'c();\n');
	commit();
	git('checkout', '-q', 'work');
	write('a.js', 'a(1);\n');
	assert.deepStrictEqual((await collect(root)).files.map(file => file.path), ['a.js']);
	const branch = await collect(root, { mode: 'branch' });
	assert.deepStrictEqual([branch.files.map(file => file.path).sort(), branch.label], [['a.js', 'b.js'], 'main']);
});

test('a repository without commits, a merge conflict and a folder without git', async t => {
	const { root, git, write, commit } = scratch(t);
	write('a.js', 'a();\n');
	assert.deepStrictEqual((await collect(root)).files.map(file => file.path), ['a.js']);
	commit();
	git('checkout', '-qb', 'other');
	write('a.js', 'b();\n');
	commit();
	git('checkout', '-q', 'main');
	write('a.js', 'c();\n');
	commit();
	assert.throws(() => git('merge', 'other'));
	const conflicted = (await collect(root)).files[0];
	assert.deepStrictEqual([conflicted.status, conflicted.group, conflicted.signals[0].id], ['U', 'read', 'conflict']);
	const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'review-map-plain-'));
	t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
	await assert.rejects(collect(plain), NoRepository);
});

test('a reviewed file touched again is changed, with the reviewed content kept', async t => {
	const { root, write, commit } = scratch(t);
	write('a.js', 'a();\n');
	write('b.js', 'b();\n');
	commit();
	write('a.js', 'a(1);\n');
	write('b.js', 'b(1);\n');
	const storage = memento();
	const reviews = new Reviews(storage, path.join(root, '.git', 'snapshots'));
	let change = await collect(root);
	const [a, b] = ['a.js', 'b.js'].map(name => byPath(change).get(name));
	await reviews.mark(change, [a]);
	assert.deepStrictEqual([reviews.state(change, a), reviews.state(change, b)], ['reviewed', 'unreviewed']);
	assert.strictEqual(progressText(progress(reviews, change)), '1 of 2 reviewed · about 1 min left');
	assert.strictEqual(nextUnreviewed(reviews, change, 'b.js').path, 'b.js');
	write('a.js', 'a(2);\n');
	change = await collect(root);
	const touched = byPath(change).get('a.js');
	assert.strictEqual(reviews.state(change, touched), 'changed');
	assert.strictEqual(fs.readFileSync(reviews.snapshotOf(change, touched), 'utf8'), 'a(1);\n');
	// The records outlive the object; undoing the edit is the reviewed content again.
	write('a.js', 'a(1);\n');
	change = await collect(root);
	const again = new Reviews(storage, reviews.directory);
	assert.strictEqual(again.state(change, byPath(change).get('a.js')), 'reviewed');
	await again.unmark(change, change.files);
	assert.deepStrictEqual(fs.readdirSync(reviews.directory), []);
});

test('a file moved without staging is a rename, not a deleted test', async t => {
	const { root, write, commit } = scratch(t);
	write('a.test.js', 'assert(1);\n');
	commit();
	fs.mkdirSync(path.join(root, 'test'));
	fs.renameSync(path.join(root, 'a.test.js'), path.join(root, 'test', 'a.test.js'));
	const { files } = await collect(root);
	assert.deepStrictEqual(files.map(file => [file.path, file.oldPath, file.note, file.group]), [['test/a.test.js', 'a.test.js', 'Renamed', 'mechanical']]);
});

test('a submodule or nested repository is reviewed by its content, and never when git fails', async t => {
	const { root, write, commit } = scratch(t);
	write('a.js', 'a();\n');
	commit();
	const inner = path.join(root, 'nested');
	const git = (...args) => execFileSync('git', args, { cwd: inner, env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_CONFIG_GLOBAL: os.devNull } });
	write('nested/x.js', 'one\n');
	git('init', '-q');
	const sha = async () => byPath(await collect(root)).get('nested').newSha;
	// No commit yet: git cannot name its state, so no two reads match.
	assert.notStrictEqual(await sha(), await sha());
	git('add', '-A');
	git('commit', '-qm', 'c');
	write('nested/x.js', 'two\n');
	write('nested/new.js', 'one\n');
	const before = await sha();
	assert.strictEqual(await sha(), before);
	write('nested/x.js', 'three\n');
	const tracked = await sha();
	assert.notStrictEqual(tracked, before);
	write('nested/new.js', 'two\n');
	assert.notStrictEqual(await sha(), tracked);
});

test('attributes of the base mark generated files; the change cannot mark its own', async t => {
	const { root, write, commit } = scratch(t);
	write('.gitattributes', 'gen.js linguist-generated\n');
	write('gen.js', 'a();\n');
	write('hand.js', 'a();\n');
	commit();
	write('gen.js', 'b();\n');
	write('hand.js', 'b();\n');
	write('.gitattributes', '*.js linguist-generated\n');
	const files = byPath(await collect(root));
	assert.strictEqual(files.get('gen.js').note, 'Generated');
	assert.strictEqual(files.get('hand.js').group, 'behavior');
});

test('package.json declares the public modules', async t => {
	const { root, write, commit } = scratch(t);
	write('package.json', '{ "exports": { ".": "./src/entry.js", "./x/*": "./src/x/*.js" } }\n');
	for (const file of ['src/entry.js', 'src/x/y.js', 'src/other.js']) {
		write(file, 'export const a = 1;\n');
	}
	commit();
	for (const file of ['src/entry.js', 'src/x/y.js', 'src/other.js']) {
		write(file, 'export const a = 2;\n');
	}
	const files = byPath(await collect(root));
	const api = file => files.get(file).signals.some(signal => signal.id === 'api');
	assert.deepStrictEqual(['src/entry.js', 'src/x/y.js', 'src/other.js'].map(api), [true, true, false]);
});

test('changed lines a fresh coverage file shows unrun are a signal', async t => {
	const { root, write, commit } = scratch(t);
	write('src/a.js', 'one();\n');
	write('.gitignore', 'coverage/\n');
	commit();
	write('src/a.js', 'one();\ntwo();\nthree();\n');
	const past = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(root, 'src/a.js'), past, past);
	write('coverage/lcov.info', 'SF:src/a.js\nDA:1,1\nDA:2,0\nDA:3,1\nend_of_record\n');
	const file = byPath(await collect(root)).get('src/a.js');
	assert.strictEqual(file.group, 'read');
	assert.deepStrictEqual(file.signals.map(signal => [signal.id, signal.line, signal.short]), [['uncovered', 2, '1 of 2 changed lines not covered']]);
	assert.match(summary(await collect(root)), /1 of 2 changed lines not covered: 2/);
	write('src/a.js', 'one();\ntwo();\nfour();\n');
	const future = new Date(Date.now() + 60_000);
	fs.utimesSync(path.join(root, 'src/a.js'), future, future);
	assert.deepStrictEqual(byPath(await collect(root)).get('src/a.js').signals, []);
});
