'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hostile } = require('../../agent-workspace/test/hostile');
const { collect } = require('../lib/collect');

test('reading a change runs nothing the repository or its submodule configures', { skip: process.platform === 'win32' }, async t => {
	const repo = hostile({ 'a.js': 'one\n', 'b.js': 'two\n' });
	t.after(repo.remove);
	const { root, sh } = repo;
	const inner = path.join(root, 'inner');
	fs.renameSync(repo.create('inner', { 'c.js': 'three\n' }), inner);
	sh(root, 'update-index', '--add', '--cacheinfo', `160000,${sh(inner, 'rev-parse', 'HEAD').trim()},inner`);
	sh(root, 'commit', '-qm', 'submodule');
	fs.appendFileSync(path.join(root, 'a.js'), 'more\n');
	fs.appendFileSync(path.join(inner, 'c.js'), 'more\n');
	repo.arm(root);
	repo.arm(inner);
	repo.stale(root, inner);
	const { files } = await collect(root);
	assert.deepEqual(files.map(file => file.path).sort(), ['a.js', 'inner']);
	assert.deepEqual(repo.ran(), []);
});
