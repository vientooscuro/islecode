'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const git = require('../lib/git');

test('changed migrations are listed without running what the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile({ '1.sql': 'select 1;\n' });
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	assert.deepEqual(await git.changed(repo.root, 'main'), []);
	assert.equal(await git.show(repo.root, 'main', '1.sql'), 'select 1;\n');
	assert.deepEqual(repo.ran(), []);
});
