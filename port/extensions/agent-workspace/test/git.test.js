'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hostile } = require('./hostile');
const { git, run, pipe, attempt, findGit, findProgram } = require('../lib/git');

const posix = { skip: process.platform === 'win32' };

function repository(t) {
	const repo = hostile({ 'a.txt': 'one\n', 'dir/b.txt': 'two\n' });
	t.after(repo.remove);
	const { root, sh } = repo;
	sh(root, 'checkout', '-q', '-b', 'side');
	fs.appendFileSync(path.join(root, 'a.txt'), 'side\n');
	sh(root, 'commit', '-qam', 'side');
	sh(root, 'checkout', '-q', 'main');
	fs.appendFileSync(path.join(root, 'a.txt'), 'main\n');
	sh(root, 'commit', '-qam', 'main');
	const inner = repo.create('inner', { 'c.txt': 'three\n' });
	fs.renameSync(inner, path.join(root, 'inner'));
	sh(root, 'update-index', '--add', '--cacheinfo', `160000,${sh(path.join(root, 'inner'), 'rev-parse', 'HEAD').trim()},inner`);
	sh(root, 'commit', '-qm', 'submodule');
	repo.inner = path.join(root, 'inner');
	repo.arm(root);
	repo.arm(repo.inner);
	return repo;
}

test('no subcommand runs a program the repository or a submodule names', posix, async t => {
	const repo = repository(t);
	const { root } = repo;
	const calls = [
		['status', '--porcelain'], ['status', '--porcelain', '--ignore-submodules=none'], ['diff', 'HEAD', '--'], ['diff', '--raw', 'HEAD', '--'], ['diff', 'main', 'side'],
		['hash-object', '--', 'a.txt'], ['blame', '--porcelain', '--', 'a.txt'], ['merge-tree', '--write-tree', 'main', 'side'],
		['log', '-p', '-n', '3'], ['show', 'HEAD'], ['update-ref', 'refs/heads/new', 'HEAD'], ['ls-files', '-o', '-c'], ['cherry', 'main', 'side'], ['grep', '-n', 'one'],
		['worktree', 'list'], ['-c', 'core.abbrev=9', '--literal-pathspecs', 'status', '--porcelain'],
	];
	for (const args of calls) {
		for (const locks of [false, true]) {
			repo.stale(root, repo.inner);
			await run(root, args, { locks });
			assert.deepEqual(repo.ran(), [], args.join(' '));
		}
	}
	repo.stale(root, repo.inner);
	await git(path.join(root, 'dir'), ['status', '--porcelain']);
	await pipe(root, ['diff', 'HEAD', '--'], () => {});
	await git(root, ['blame', '--porcelain', '--contents', '-', '--', 'a.txt'], { input: 'other\n' });
	assert.deepEqual(repo.ran(), []);
});

test('removing a worktree runs nothing its own configuration names', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const { root, sh } = repo;
	const linked = path.join(repo.top, 'linked');
	sh(root, 'worktree', 'add', '-q', '-b', 'linked', linked);
	sh(root, 'config', 'extensions.worktreeConfig', 'true');
	sh(linked, 'config', '--worktree', 'filter.evil.clean', `'${path.join(repo.top, 'program')}' clean-linked`);
	repo.stale(linked);
	await git(root, ['worktree', 'remove', '--', linked], { locks: true });
	assert.equal(fs.existsSync(linked), false);
	assert.deepEqual(repo.ran(), []);
});

test('a merge driver that was switched off is a conflict, never a clean merge', posix, async t => {
	const repo = repository(t);
	assert.equal((await run(repo.root, ['merge-tree', '--write-tree', 'main', 'side'])).code, 1);
});

test('a filter the person configured globally stays, one the repository redefines falls back to it', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const config = path.join(repo.top, 'global');
	fs.writeFileSync(config, '[filter "evil"]\n\tclean = tr a-z A-Z\n\trequired = true\n');
	repo.sh(repo.root, 'config', 'filter.evil.clean', 'tr a-z x');
	const env = { GIT_CONFIG_GLOBAL: config };
	const hash = await git(repo.root, ['hash-object', '--', 'a.txt'], { env });
	fs.writeFileSync(path.join(repo.top, 'upper'), 'ONE\n');
	assert.equal(hash, await git(repo.top, ['hash-object', '--no-filters', '--', path.join(repo.top, 'upper')], { env }));
});

test('a name git cannot switch off stops the call', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	repo.sh(repo.root, 'config', 'filter.a=b.clean', 'cat');
	await assert.rejects(git(repo.root, ['status', '--porcelain']), /cannot be switched off/);
	assert.equal(await attempt(repo.root, ['status', '--porcelain']), undefined);
});

test('programs are found by absolute paths only', posix, t => {
	const repo = hostile();
	t.after(repo.remove);
	const bin = path.join(repo.top, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, 'git'), '', { mode: 0o755 });
	fs.writeFileSync(path.join(bin, 'plain'), '', { mode: 0o644 });
	assert.equal(findGit(undefined, ['.', '', 'bin', bin].join(path.delimiter)), path.join(bin, 'git'));
	assert.equal(findGit('./git', '.'), undefined);
	assert.equal(findProgram('plain', bin), undefined);
});

test('output stops at its limit and a call can be cancelled', posix, async t => {
	const repo = hostile({ 'big.txt': 'line\n'.repeat(100_000) });
	t.after(repo.remove);
	let size = 0;
	assert.deepEqual(await pipe(repo.root, ['show', 'HEAD:big.txt'], text => { size += text.length; }, { maxBytes: 1000 }), { cut: true });
	assert.ok(size < 500_000);
	await assert.rejects(git(repo.root, ['status'], { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
