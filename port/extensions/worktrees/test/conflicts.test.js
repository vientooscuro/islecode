'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createConflicts, BRANCHES } = require('../lib/conflicts');
const { scan } = require('../lib/worktrees');
const { repository, sh, write, commit } = require('./repo');

const lines = (first, last) => `${first}\n2\n3\n4\n5\n6\n7\n8\n${last}\n`;

async function analyze(t, repo, comparer = createConflicts({ storage: repo.top })) {
	t.after(() => comparer.dispose());
	const { repos, items } = await scan([repo.root], { processes: async () => [] });
	return comparer.analyze(repos[0], items);
}

const pairs = found => found.map(one => `${[one.a.label, one.b.label].sort().join('+')}: ${one.files.join(',')}`).sort();

/** Everything under the repository's folder that a comparison could have written. */
function snapshotOf(dir) {
	return fs.readdirSync(dir, { recursive: true }).map(file => {
		const stat = fs.lstatSync(path.join(dir, file));
		// Git touches the time of an object it finds it already has.
		return `${file} ${stat.isDirectory() ? '' : `${stat.size} ${file.startsWith('objects') ? '' : stat.mtimeMs}`}`;
	}).sort().join('\n');
}

test('uncommitted work conflicts, the same file without a textual conflict is counted apart', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, 'shared é.txt', lines(1, 9));
	commit(repo.root, 'far.txt', lines(1, 9));
	const one = repo.add('one');
	commit(one, 'far.txt', lines('one', 9));
	write(one, 'shared é.txt', lines('one', 9));
	const two = repo.add('two');
	commit(two, 'far.txt', lines(1, 'two'));
	write(two, 'shared é.txt', lines('two', 9));
	write(two, 'untracked.txt');
	const main = snapshotOf(path.join(repo.root, '.git'));
	const found = await analyze(t, repo);
	assert.deepEqual(pairs(found.conflicts), ['one+two: shared é.txt']);
	assert.deepEqual(pairs(found.same), ['one+two: far.txt']);
	assert.deepEqual(found.sides.map(side => side.uncommitted), [true, true]);
	// No object, ref or index of the repository was written.
	assert.equal(snapshotOf(path.join(repo.root, '.git')), main);
	assert.equal(sh(two, 'status', '--porcelain').split('\n').filter(Boolean).length, 2);
});

test('a branch conflicts with the default branch, and merged ones are left out', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, 'a.txt', 'base\n');
	commit(repo.add('late'), 'a.txt', 'late\n');
	repo.add('idle');
	commit(repo.root, 'a.txt', 'main moved\n');
	const comparer = createConflicts({ storage: repo.top });
	const found = await analyze(t, repo, comparer);
	assert.deepEqual(pairs(found.conflicts), ['late+main: a.txt']);
	assert.deepEqual(found.sides.map(side => side.label), ['late']);
	assert.match(await comparer.merged(found.conflicts[0], 'a.txt'), /<<<<<<< late\nlate\n=======\nmain moved\n>>>>>>> main/);
});

test('merge drivers, filters and text conversions of the repository do not run', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, '.gitattributes', '*.txt merge=trap filter=trap diff=trap\n');
	commit(repo.root, 'a.txt', 'base\n');
	const one = repo.add('one');
	commit(one, 'a.txt', 'one\n');
	const two = repo.add('two');
	commit(two, 'a.txt', 'two\n');
	write(two, 'a.txt', 'two, edited\n');
	const marker = path.join(repo.top, 'ran').replace(/\\/g, '/');
	for (const key of ['merge.trap.driver', 'diff.trap.textconv', 'diff.trap.command']) {
		sh(repo.root, 'config', key, `echo ${key} >> '${marker}'; false`);
	}
	const found = await analyze(t, repo);
	sh(repo.root, 'config', 'filter.trap.clean', `echo clean >> '${marker}'; cat`);
	fs.rmSync(marker, { force: true });
	const comparer = createConflicts({ storage: repo.top });
	t.after(() => comparer.dispose());
	const { repos, items } = await scan([repo.root], { processes: async () => [] });
	// The scan reads statuses with the repository's own filters; the comparison must add none.
	const ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
	const before = ran();
	await comparer.analyze(repos[0], items);
	assert.deepEqual(pairs(found.conflicts), ['one+two: a.txt']);
	assert.doesNotMatch(ran().slice(before.length), /merge|diff/);
});

test('a second look reuses what did not change, caps the branches and stops when cancelled', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	for (let i = 0; i <= BRANCHES; i++) {
		commit(repo.add(`w${i}`), `${i}.txt`);
	}
	const comparer = createConflicts({ storage: repo.top });
	const found = await analyze(t, repo, comparer);
	assert.equal(found.sides.length, BRANCHES);
	assert.equal(found.skipped, 1);
	assert.deepEqual(found.conflicts, []);
	const { repos, items } = await scan([repo.root], { processes: async () => [] });
	await assert.rejects(comparer.analyze(repos[0], items, { signal: AbortSignal.abort() }));
});

test('only real folders of ended processes are swept, from a storage closed to others', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.add('one'), 'a.txt');
	const storage = path.join(repo.top, 'storage');
	const at = name => path.join(storage, `worktree-conflicts-${name}`);
	fs.mkdirSync(at('999999999-dead'), { recursive: true });
	fs.mkdirSync(at(`${process.pid}-alive`));
	fs.symlinkSync(repo.root, at('999999999-link'), 'junction');
	await analyze(t, repo, createConflicts({ storage }));
	assert.deepEqual(['999999999-dead', `${process.pid}-alive`, '999999999-link'].map(name => fs.existsSync(at(name))), [false, true, true]);
	if (process.platform !== 'win32') {
		assert.equal(fs.statSync(storage).mode & 0o777, 0o700);
	}
});
