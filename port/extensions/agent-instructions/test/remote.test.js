'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { touched } = require('../../agent-workspace/test/touched');
const { scratch } = require('./fixture');
const { buildModel } = require('../lib/model');

test('an import from a network share is not looked up', async t => {
	const made = scratch({ 'CLAUDE.md': '# Rules\n\n@//evil.example/share/a.md\n\n@/dev/fd/0\n' });
	t.after(made.remove);
	const real = fs.realpathSync(made.base);
	const found = await touched(() => buildModel(made.root, { home: made.home, env: {} }), file => file.startsWith(made.base) || file.startsWith(real));
	assert.deepEqual(found.filter(file => /evil|dev/.test(file)), []);
});
