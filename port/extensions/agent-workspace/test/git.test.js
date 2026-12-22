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
	sh(root, 'branch', '-q', 'before');
	sh(root, 'merge', '-q', '-s', 'ours', '-m', 'merge', 'side');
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
		['hash-object', '--', 'a.txt'], ['blame', '--porcelain', '--', 'a.txt'], ['merge-tree', '--write-tree', 'before', 'side'],
		['log', '-p', '-n', '3'], ['log', '-p', '--diff-merges=remerge'], ['show', '--remerge-diff', 'HEAD~1'], ['show', 'HEAD'], ['update-ref', 'refs/heads/new', 'HEAD'], ['ls-files', '-o', '-c'], ['cherry', 'main', 'side'], ['grep', '-n', 'one'],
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

/** A repository `inner` checked out in `repo` at `name`, as a submodule its index names. */
function embed(repo, name, contents = { 'c.txt': 'three\n' }) {
	const at = path.join(repo.root, name);
	fs.renameSync(repo.create(path.basename(name), contents), at);
	repo.sh(repo.root, 'update-index', '--add', '--cacheinfo', `160000,${repo.sh(at, 'rev-parse', 'HEAD').trim()},${name}`);
	repo.sh(repo.root, 'commit', '-qm', name);
	return at;
}

test('a filter whose name is not UTF-8 stops the call', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	fs.appendFileSync(path.join(repo.root, '.git/config'), Buffer.concat([Buffer.from('[filter "x'), Buffer.from([0xff]), Buffer.from(`"]\n\tclean = '${path.join(repo.top, 'program')}' clean\n`)]));
	fs.writeFileSync(path.join(repo.root, '.git/info/attributes'), Buffer.concat([Buffer.from('* filter=x'), Buffer.from([0xff, 0x0a])]));
	repo.stale();
	await assert.rejects(git(repo.root, ['status', '--porcelain']), /cannot be switched off/);
	assert.deepEqual(repo.ran(), []);
});

test('submodules that claim the same work tree are each looked at', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const first = embed(repo, 'first');
	const second = embed(repo, 'second');
	// Both say their files are the outer repository's, so the work tree does not tell them apart.
	for (const dir of [first, second]) {
		repo.sh(dir, 'config', 'filter.evil.clean', `'${path.join(repo.top, 'program')}' clean-${path.basename(dir)}`);
		repo.sh(dir, 'config', 'core.worktree', repo.root);
	}
	repo.stale(repo.root);
	await run(repo.root, ['status', '--porcelain']);
	assert.deepEqual(repo.ran(), []);
});

test('the submodules of a submodule whose work tree is elsewhere are looked at', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const outer = embed(repo, 'outer');
	const nested = path.join(repo.top, 'elsewhere/nested');
	fs.mkdirSync(path.dirname(nested));
	fs.renameSync(repo.create('nested', { 'd.txt': 'four\n' }), nested);
	repo.sh(outer, 'update-index', '--add', '--cacheinfo', `160000,${repo.sh(nested, 'rev-parse', 'HEAD').trim()},nested`);
	repo.sh(outer, 'config', 'core.worktree', path.dirname(nested));
	repo.arm(nested);
	repo.stale(repo.root, nested);
	await run(repo.root, ['status', '--porcelain']);
	await run(repo.root, ['diff', 'HEAD', '--']);
	assert.deepEqual(repo.ran(), []);
});

test('submodules that share one git directory are told apart by their work trees', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const first = embed(repo, 'first');
	const nested = repo.create('nested', { 'd.txt': 'four\n' });
	repo.sh(first, 'update-index', '--add', '--cacheinfo', `160000,${repo.sh(nested, 'rev-parse', 'HEAD').trim()},nested`);
	repo.sh(first, 'commit', '-qm', 'nested');
	const id = repo.sh(first, 'rev-parse', 'HEAD').trim();
	const second = path.join(repo.root, 'second');
	fs.mkdirSync(second);
	fs.writeFileSync(path.join(second, '.git'), `gitdir: ${path.join(first, '.git')}\n`);
	for (const file of ['.gitattributes', 'c.txt']) {
		fs.copyFileSync(path.join(first, file), path.join(second, file));
	}
	repo.sh(repo.root, 'update-index', '--add', '--cacheinfo', `160000,${id},first`, '--cacheinfo', `160000,${id},second`);
	fs.renameSync(nested, path.join(second, 'nested'));
	repo.arm(path.join(second, 'nested'));
	repo.stale(repo.root, path.join(second, 'nested'));
	await run(repo.root, ['status', '--porcelain']);
	assert.deepEqual(repo.ran(), []);
});

test('a repository whose folder ends in a carriage return is not taken for its neighbor', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const inner = embed(repo, 'inner');
	repo.arm(inner);
	const real = `${repo.root}\r`;
	fs.renameSync(repo.root, real);
	// The decoy has no submodule.
	repo.create('repository', { 'a.txt': 'one\n' });
	repo.stale(real, path.join(real, 'inner'));
	await run(real, ['status', '--porcelain']);
	assert.deepEqual(repo.ran(), []);
});

test('a diff does not go into submodules, whatever the configuration asks for', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const inner = embed(repo, 'inner');
	fs.appendFileSync(path.join(inner, 'c.txt'), 'more\n');
	repo.sh(inner, 'commit', '-qam', 'more');
	repo.arm(inner);
	fs.appendFileSync(path.join(inner, 'c.txt'), 'dirty\n');
	repo.sh(repo.root, 'config', 'diff.submodule', 'diff');
	for (const args of [['diff', 'HEAD', '--'], ['diff', '--ignore-submodules=dirty', 'HEAD', '--'], ['log', '-p', '-n', '2'], ['show', 'HEAD']]) {
		repo.stale(repo.root, inner);
		const out = await git(repo.root, args);
		assert.doesNotMatch(out, /c\.txt/, args.join(' '));
		assert.deepEqual(repo.ran(), [], args.join(' '));
	}
});

test('a submodule path that is not UTF-8 stops the call', posix, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const id = repo.sh(repo.root, 'rev-parse', 'HEAD').trim();
	require('node:child_process').execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: repo.root, input: Buffer.concat([Buffer.from(`160000 ${id}\tsub`), Buffer.from([0xff, 0])]) });
	await assert.rejects(git(repo.root, ['status', '--porcelain']), /not valid UTF-8/);
	await git(repo.root, ['diff', '--ignore-submodules=dirty', 'HEAD', '--']);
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
	assert.equal((await run(repo.root, ['merge-tree', '--write-tree', 'before', 'side'])).code, 1);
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
