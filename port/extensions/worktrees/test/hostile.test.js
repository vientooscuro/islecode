'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hostile } = require('../../agent-workspace/test/hostile');
const { scan } = require('../lib/worktrees');

test('looking at worktrees runs nothing the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const { root, sh } = repo;
	const side = path.join(repo.top, 'side');
	sh(root, 'worktree', 'add', '-q', '-b', 'side', side);
	fs.appendFileSync(path.join(side, 'a.txt'), 'side\n');
	sh(side, 'commit', '-qam', 'side');
	fs.appendFileSync(path.join(root, 'a.txt'), 'main\n');
	sh(root, 'commit', '-qam', 'main');
	repo.arm(root);
	repo.stale(root, side);
	const { items } = await scan([root], { processes: async () => [] });
	assert.equal(items.length, 2);
	assert.deepEqual(items.map(item => item.error), [undefined, undefined]);
	// The driver would have called the conflicting branch merged.
	assert.equal(items[1].merged, undefined);
	assert.deepEqual(repo.ran(), []);
});
