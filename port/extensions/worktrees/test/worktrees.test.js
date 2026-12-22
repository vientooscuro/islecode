'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { scan, parseList } = require('../lib/worktrees');
const { repository, sh, write, commit } = require('./repo');
const { listing } = require('../lib/processes');
const { findGit, git } = require('../../agent-workspace/lib/git');

const LATER = Date.now() + 2 * 60 * 60 * 1000;

async function states(repo, options = {}) {
	const { items } = await scan([repo.root], { now: LATER, processes: async () => [], ...options });
	return Object.fromEntries(items.map(item => [path.basename(item.path), item]));
}

test('porcelain records keep paths, lock reasons and detached heads', () => {
	const records = parseList('worktree /a b\0HEAD 1\0branch refs/heads/main\0\0worktree /é\0HEAD 2\0detached\0locked in use\nnow\0\0');
	assert.deepEqual(records.map(record => [record.path, record.main, record.branch, record.lockReason]), [['/a b', true, 'main', undefined], ['/é', false, undefined, 'in use\nnow']]);
});

test('merged, rebased, squashed, pushed and unsaved worktrees land in their groups', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const merged = repo.add('merged');
	commit(merged, 'a.txt');
	sh(repo.root, 'merge', '-q', '--no-ff', '-m', 'merge', 'merged');
	const picked = repo.add('picked');
	commit(picked, 'b.txt');
	const squashed = repo.add('squashed');
	commit(squashed, 'c.txt', 'one\n');
	commit(squashed, 'd.txt', 'two\n');
	const moved = repo.add('squashed then changed');
	commit(moved, 'e.txt', 'first\n');
	commit(moved, 'f.txt', 'second\n');
	commit(repo.root, 'other.txt');
	sh(repo.root, 'cherry-pick', 'picked');
	sh(repo.root, 'merge', '-q', '--squash', 'squashed');
	sh(repo.root, 'commit', '-q', '-m', 'squash');
	sh(repo.root, 'merge', '-q', '--squash', 'squashed-then-changed');
	sh(repo.root, 'commit', '-q', '-m', 'squash 2');
	commit(repo.root, 'e.txt', 'changed later\n');
	const unsaved = repo.add('unsaved');
	commit(unsaved, 'g.txt');
	const dirty = repo.add('dirty');
	write(dirty, 'new file é.txt');
	const found = await states(repo);
	assert.equal(found.merged.group, 'ready');
	assert.equal(found.merged.merged.how, 'ancestor');
	assert.equal(found.picked.group, 'ready');
	assert.equal(found.picked.merged.how, 'patch-id');
	assert.equal(found.squashed.group, 'ready');
	assert.equal(found.squashed.merged.how, 'empty-merge');
	assert.equal(found['squashed then changed'].group, 'ready');
	assert.equal(found['squashed then changed'].merged.how, 'squash');
	assert.equal(found.unsaved.group, 'unsaved');
	assert.deepEqual(found.unsaved.reasons, ['1 not pushed']);
	assert.equal(found.dirty.group, 'unsaved');
	assert.deepEqual(found.dirty.changedPaths, ['new file é.txt']);
	assert.equal(found['my repo é'].group, 'inUse');
});

test('a pushed branch that is not merged is its own group, and the remote default branch counts', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const remote = path.join(repo.top, 'remote.git');
	sh(repo.top, 'init', '-q', '--bare', '-b', 'main', remote);
	sh(repo.root, 'remote', 'add', 'origin', remote);
	sh(repo.root, 'push', '-q', 'origin', 'main');
	const pushed = repo.add('pushed');
	commit(pushed, 'a.txt');
	sh(pushed, 'push', '-q', 'origin', 'pushed');
	const landed = repo.add('landed');
	commit(landed, 'b.txt');
	// Merged on the server only: the local main stays behind.
	sh(landed, 'push', '-q', 'origin', 'landed:main');
	const found = await states(repo);
	assert.equal(found.pushed.group, 'notMerged');
	assert.equal(found.landed.group, 'ready');
	assert.equal(found.landed.merged.base, 'origin/main');
});

test('detached, locked, recent, occupied, current and missing worktrees', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	repo.add('detached', '--detach');
	const loose = repo.add('loose', '--detach');
	commit(loose, 'a.txt');
	const locked = repo.add('locked');
	sh(repo.root, 'worktree', 'lock', '--reason', 'agent running', locked);
	const busy = repo.add('busy');
	const open = repo.add('open');
	const gone = repo.add('gone');
	fs.rmSync(gone, { recursive: true });
	const found = await states(repo, { processes: async () => [{ pid: 1, command: 'node', cwd: busy }] });
	assert.equal(found.detached.group, 'ready');
	assert.equal(found.loose.group, 'unsaved');
	assert.equal(found.locked.group, 'inUse');
	assert.equal(found.locked.lockReason, 'agent running');
	assert.deepEqual(found.busy.reasons, ['used by node']);
	assert.equal(found.gone.group, 'missing');
	const here = await scan([open], { now: LATER, processes: async () => [] });
	assert.deepEqual(here.items.find(item => item.path === open).reasons, ['open here']);
	const now = await states(repo, { now: Date.now() });
	assert.deepEqual(now.detached.reasons, ['changed within the hour']);
});

test('a dirty submodule makes a worktree unsaved, a clean one keeps it in use', { timeout: 60_000 }, async t => {
	const repo = repository();
	const library = repository();
	t.after(repo.remove);
	t.after(library.remove);
	sh(repo.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library.root, 'lib sub');
	sh(repo.root, 'commit', '-q', '-m', 'submodule');
	const clean = repo.add('clean');
	const dirty = repo.add('dirty');
	for (const dir of [clean, dirty]) {
		sh(dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
	}
	write(dirty, 'lib sub/untracked.txt');
	const found = await states(repo);
	assert.equal(found.dirty.group, 'unsaved');
	assert.deepEqual(found.clean.reasons, ['has submodules']);
});

test('a process listing that did not end normally counts as unknown', () => {
	const stdout = 'p1\ncnode\nn/a\n';
	assert.equal(listing(null, stdout).length, 1);
	assert.equal(listing({ code: 1 }, stdout).length, 1);
	assert.equal(listing({ code: 2 }, stdout), null);
	assert.equal(listing({ code: null, killed: true, signal: 'SIGTERM' }, stdout), null);
	assert.equal(listing({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, stdout), null);
});

test('git is found by an absolute path only, and runs no hook or monitor of the repository', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const name = process.platform === 'win32' ? 'git.exe' : 'git';
	write(repo.top, `bin/${name}`);
	fs.chmodSync(path.join(repo.top, 'bin', name), 0o755);
	const searchPath = ['.', 'bin', path.join(repo.top, 'bin')].join(path.delimiter);
	assert.equal(findGit(undefined, searchPath), path.join(repo.top, 'bin', name));
	assert.equal(findGit('git', 'bin'), undefined);
	assert.equal(findGit([path.join(repo.top, 'bin', name)], ''), path.join(repo.top, 'bin', name));
	sh(repo.root, 'config', 'core.fsmonitor', 'echo ran > monitored; false');
	await git(repo.root, ['status', '--porcelain']);
	assert.ok(!fs.existsSync(path.join(repo.root, 'monitored')));
});
