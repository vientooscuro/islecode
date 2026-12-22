'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const { repository } = require('../lib/git');

test('the facts of a brief are read without running what the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	const { numbers, uncommitted } = await repository(repo.root);
	assert.deepEqual([numbers, uncommitted], [[], 0]);
	assert.deepEqual(repo.ran(), []);
});
