'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quick, long } = require('../../agent-workspace/test/quick');
const { maskText } = require('../lib/mask');

test('an authorization header goes in any case and with any scheme, prose about one stays', () => {
	for (const text of [
		'authorization: bearer abcdefgh1234',
		'Authorization: Token abcdefgh1234',
		'"Authorization": "xabcdefgh1234"',
		"{'authorization': 'Digest abcdefgh1234'}",
		'sent bearer abcdefgh1234 to the server',
		// No header, so only the rule for a named value sees the scheme.
		'api_key: Basic abcdefgh1234',
	]) {
		const masked = maskText(text);
		assert.ok(!masked.includes('abcdefgh1234') && masked.includes('***'), masked);
	}
	for (const text of ['Basic information about the project', 'Token expiration is documented elsewhere', 'the authorization was refused']) {
		assert.equal(maskText(text), text);
	}
});

test('a hostile header is masked in linear time', () => quick(['authorization: ', 'authorization: bearer ', 'bearer ', 'authorization"'].map(part => long(part)), maskText));
