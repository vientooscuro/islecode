'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const { baseOf, snapshot } = require('../lib/repo');

test('the state of a change is read without running what the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	const { base } = await baseOf(repo.root, false);
	assert.equal((await snapshot(repo.root, base)).dirty, false);
	assert.deepEqual(repo.ran(), []);
});
