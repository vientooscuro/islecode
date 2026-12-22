'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { fill } = require('../lib/template');
const { redact } = require('../lib/safe');

test('a hostile template and hostile facts are read in linear time', async () => {
	await quick([`${long('\n')}x`, `${long('\r\n')}x`], text => fill(text, new Map()));
	await quick([long('-----BEGIN '), long('-----BEGIN A')], redact);
});
