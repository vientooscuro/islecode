'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hostile } = require('../../agent-workspace/test/hostile');
const { staged, unpushed, working } = require('../lib/changes');

test('looking for secrets runs nothing the repository configures, merges included', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	const { root, sh } = repo;
	sh(root, 'checkout', '-q', '-b', 'side');
	fs.appendFileSync(path.join(root, 'a.txt'), 'side\n');
	sh(root, 'commit', '-qam', 'side');
	sh(root, 'checkout', '-q', 'main');
	fs.appendFileSync(path.join(root, 'a.txt'), 'main\n');
	sh(root, 'commit', '-qam', 'main');
	sh(root, 'merge', '-q', '-s', 'ours', '-m', 'merge', 'side');
	repo.arm(root);
	repo.stale();
	await working(root);
	await staged(root);
	assert.equal((await unpushed(root)).commits, 4);
	assert.deepEqual(repo.ran(), []);
});
