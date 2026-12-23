'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quick, long } = require('../../agent-workspace/test/quick');
const { checkMask } = require('../../agent-workspace/test/secrets');
const { maskText } = require('../lib/mask');

test('secrets of a known form leave a log, whatever stands around them', () => checkMask(maskText));

test('what a compiler says of a token stays', () => {
	for (const text of ['error: unexpected token: `)`', 'error: unexpected token: identifier', "SyntaxError: Unexpected token '<'", 'tokens: 12']) {
		assert.equal(maskText(text), text);
	}
});

test('a hostile text is masked in linear time', async () => {
	await quick(['a', '-', '_token', 'token"', 'token: ', 'password ', 'password: ', 'authorization: ', 'authorization: bearer ', 'authorization\\', 'bearer ', 'Basic ', 'Basic a', '"', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '://', '/', ' ', 'eyJaaaaa.'].map(part => long(part)), maskText);
});
