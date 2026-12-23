'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quick, long } = require('../../agent-workspace/test/quick');
const { maskText } = require('../lib/mask');

const hidden = '0123456789abcdefghij';

test('secrets of a known form leave a log and the errors around them stay', () => {
	for (const text of [
		`Authorization: Bearer ${hidden}`,
		`git clone https://ci:${hidden}@example.com/x.git`,
		`DB_PASSWORD=${hidden} npm test`,
		`npm_token: ${hidden}`,
		`{"token": "${hidden}"}`,
		`ghp_${hidden}${hidden}`,
		`AKIA${'A1'.repeat(8)}`,
		`-----BEGIN RSA PRIVATE KEY-----\n${hidden}\n-----END RSA PRIVATE KEY-----`,
		`-----BEGIN PRIVATE KEY-----\n${hidden}`,
	]) {
		const masked = maskText(text);
		assert.ok(!masked.includes(hidden) && masked.includes('***') && !masked.includes('A1A1'), masked);
	}
	for (const text of ['error: unexpected token: `)`', 'SyntaxError: Unexpected token \'<\'', 'tokens: 12', 'src/token.ts:3:5 - error TS2322']) {
		assert.equal(maskText(text), text);
	}
});

test('a hostile log is masked in linear time', async () => {
	await quick(['a', '-', '_token', 'token"', 'password ', '"', '-----BEGIN PRIVATE KEY-----', '://', '/', ' ', 'eyJaaaaa.'].map(part => long(part)), maskText);
});
