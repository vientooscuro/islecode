'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { remote } = require('../lib/paths');

test('network and device paths are told by their text', () => {
	assert.deepEqual(['//host/share', '\\\\host\\share', '/\\host\\share', '\\\\?\\C:\\x', '/dev/fd', '/proc/self/environ', '/net/host/x', '/tmp/tree', 'relative', '../x', '/developer'].map(remote),
		[true, true, true, true, true, true, true, false, false, false, false]);
});
