'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cleanup = require('../lib/cleanup');
const { sizeOf } = require('../lib/size');
const { scan } = require('../lib/worktrees');
const { repository, sh, write, commit } = require('./repo');

const HOUR_AGO = new Date(Date.now() - 2 * 60 * 60 * 1000);

/** Makes a worktree look untouched for two hours. */
function age(dir) {
	const gitDir = sh(dir, 'rev-parse', '--absolute-git-dir').trim();
	for (const file of [dir, path.join(gitDir, 'HEAD'), path.join(gitDir, 'index'), path.join(gitDir, 'logs/HEAD')]) {
		if (fs.existsSync(file)) {
			fs.utimesSync(file, HOUR_AGO, HOUR_AGO);
		}
	}
}

const item = async (repo, dir) => (await scan([repo.root])).items.find(found => found.path === dir);

test('removal lists the ignored files, removes the worktree and its merged branch', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const dir = repo.add('feature one');
	commit(dir, 'a.txt', 'a\n');
	sh(repo.root, 'merge', '-q', '--squash', 'feature-one');
	sh(repo.root, 'commit', '-q', '-m', 'squash');
	write(dir, '.env', 'KEY=1\n');
	write(dir, 'data/deep/users.sqlite');
	write(dir, 'data/note.txt');
	write(dir, 'node_modules/pkg/x.local');
	age(dir);
	const before = await item(repo, dir);
	const keep = await cleanup.keepers(dir);
	assert.deepEqual(keep.sort(), ['.env', 'data/deep/users.sqlite']);
	await assert.rejects(cleanup.remove(before, [repo.root], { known: ['.env'] }), /not listed/);
	const result = await cleanup.remove(before, [repo.root], { known: keep, deleteBranch: true });
	assert.equal(result.branch, 'feature-one');
	assert.equal(fs.existsSync(dir), false);
	assert.equal(sh(repo.root, 'branch', '--list', 'feature-one'), '');
});

test('removal refuses a worktree that changed, is locked, hides edits, or is the main one', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const dir = repo.add('work');
	age(dir);
	const ready = await item(repo, dir);
	assert.equal(ready.group, 'ready');
	write(dir, 'late.txt');
	await assert.rejects(cleanup.remove(ready, [repo.root]), /1 changed/);
	fs.rmSync(path.join(dir, 'late.txt'));
	sh(repo.root, 'worktree', 'lock', dir);
	age(dir);
	await assert.rejects(cleanup.remove(ready, [repo.root]), /locked/);
	sh(repo.root, 'worktree', 'unlock', dir);
	sh(dir, 'update-index', '--assume-unchanged', '.gitignore');
	write(dir, '.gitignore', 'edited\n');
	age(dir);
	await assert.rejects(cleanup.remove(ready, [repo.root]), /assume-unchanged/);
	await assert.rejects(cleanup.remove(await item(repo, repo.root), [repo.root]), /main worktree/);
	assert.ok(fs.existsSync(dir));
});

test('build output is only the ignored well-known folders, and another worktree inside is left alone', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, 'dist/tracked.js');
	write(repo.root, 'dist/more.js', 'x'.repeat(10_000));
	write(repo.root, 'target/debug/big', 'x'.repeat(100_000));
	write(repo.root, 'web/node_modules/pkg/index.js');
	write(repo.root, 'build/untracked-not-ignored');
	sh(repo.root, 'worktree', 'add', '-q', '-b', 'nested', path.join(repo.root, 'target/nested'));
	const nested = path.join(repo.root, 'target/nested');
	assert.deepEqual(await cleanup.buildFolders(repo.root, [nested]), [path.join(repo.root, 'web/node_modules')]);
	sh(repo.root, 'worktree', 'remove', '--force', nested);
	fs.symlinkSync(path.join(repo.root, 'dist'), path.join(repo.root, 'target/link'));
	const found = await cleanup.buildFolders(repo.root);
	assert.deepEqual(found.map(folder => path.relative(repo.root, folder)).sort(), ['target', path.join('web', 'node_modules')]);
	const size = await sizeOf(repo.root);
	assert.ok(size.build >= 100_000 && size.total > size.build);
	await cleanup.deleteBuildOutput(repo.root, found);
	assert.equal(fs.existsSync(path.join(repo.root, 'target')), false);
	assert.ok(fs.existsSync(path.join(repo.root, 'dist/more.js')));
});

test('a walk for sizes stops when cancelled', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	await assert.rejects(sizeOf(repo.root, { signal: AbortSignal.abort() }));
});

test('a missing worktree is pruned by name, and a commit only it holds is reported', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const gone = repo.add('gone', '--detach');
	commit(gone, 'a.txt');
	const other = repo.add('other');
	fs.rmSync(gone, { recursive: true });
	fs.rmSync(other, { recursive: true });
	const found = await item(repo, gone);
	assert.equal(await cleanup.orphaned(found), true);
	await cleanup.prune(found);
	const left = sh(repo.root, 'worktree', 'list');
	assert.ok(!left.includes(gone) && left.includes(other));
});

test('build output holding a repository is refused and named, package checkouts aside', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const clone = dir => sh(repo.top, 'clone', '-q', repo.root, path.join(repo.root, dir));
	clone('target/.build/checkouts/dependency');
	clone('target/deep/copy');
	sh(repo.top, 'clone', '-q', '--bare', repo.root, path.join(repo.root, 'target/mirror.git'));
	assert.deepEqual((await sizeOf(repo.root)).repositories, [path.join('target', 'deep', 'copy'), path.join('target', 'mirror.git')]);
	const found = await cleanup.buildFolders(repo.root);
	await assert.rejects(cleanup.deleteBuildOutput(repo.root, found), /holds its own Git repository: target\/deep\/copy, target\/mirror\.git$/);
	assert.ok(fs.existsSync(path.join(repo.root, 'target/deep/copy')));
	fs.rmSync(path.join(repo.root, 'target/deep'), { recursive: true });
	fs.rmSync(path.join(repo.root, 'target/mirror.git'), { recursive: true });
	assert.equal((await cleanup.deleteBuildOutput(repo.root, found)).length, 1);
});
