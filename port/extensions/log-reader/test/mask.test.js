'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quick, long } = require('../../agent-workspace/test/quick');
const { checkMask } = require('../../agent-workspace/test/secrets');
const { maskText, maskEvent } = require('../lib/mask');

test('secrets of a known form leave a text, whatever stands around them', () => checkMask(maskText));

test('a private key over the lines of an event goes whole', () => {
	const lines = ['key follows', '-----BEGIN PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', '-----END PRIVATE KEY-----', 'done'];
	assert.deepEqual(maskEvent({ message: 'm', fields: new Map(), lines, stack: null }).lines, ['key follows', '***', '***', '***', 'done']);
});

test('a hostile text is masked in linear time', async () => {
	await quick(['a', '-', '_token', 'token"', 'token: ', 'password ', 'password: ', 'authorization: ', 'authorization: bearer ', 'authorization\\', 'bearer ', 'Basic ', 'Basic a', '"', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '://', '/', ' ', 'eyJaaaaa.'].map(part => long(part)), maskText);
});
