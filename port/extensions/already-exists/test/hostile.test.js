'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const { gitIn, changedFiles, mergeBase } = require('../lib/git');

test('the change is listed without running what the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile();
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	const git = gitIn(repo.root);
	assert.deepEqual([...await changedFiles(git, await mergeBase(git))], []);
	assert.deepEqual(repo.ran(), []);
});
