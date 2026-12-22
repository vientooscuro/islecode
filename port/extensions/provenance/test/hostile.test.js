'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const { blame, repository } = require('../lib/git');

test('blame runs nothing the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	const { top } = await repository(repo.root);
	assert.equal((await blame(top, 'a.txt', 'one\ntwo\n')).length, 2);
	assert.deepEqual(repo.ran(), []);
});
