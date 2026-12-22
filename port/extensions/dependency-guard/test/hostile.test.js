'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hostile } = require('../../agent-workspace/test/hostile');
const { scanRepository } = require('../lib/repository');

test('reading dependencies runs nothing the repository configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile({ 'package.json': '{"dependencies":{"a":"1"}}\n' });
	t.after(repo.remove);
	repo.arm(repo.root);
	repo.stale();
	await scanRepository(repo.root, { home: repo.top, env: {} });
	assert.deepEqual(repo.ran(), []);
});
