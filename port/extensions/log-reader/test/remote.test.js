'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { touched } = require('../../agent-workspace/test/touched');
const { findPaths, resolvePath } = require('../lib/links');

test('a path of a log that names a network share is not looked up', async () => {
	const [{ file }] = findPaths('File "//evil.example/share/a.py", line 3');
	assert.deepEqual(await touched(() => resolvePath(file, [os.tmpdir()]), path => !path.startsWith('/evil') && !path.startsWith('//')), []);
});
