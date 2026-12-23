'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quick, long } = require('../../agent-workspace/test/quick');
const { maskText } = require('../lib/mask');

test('a header in escaped JSON and a scheme without its header are masked', () => {
	for (const text of [
		String.raw`{\"authorization\":[\"Basic 0123456789abcdefghij\"]}`,
		'got Basic 0123456789abcdefghij==',
		'authorization=(Digest 0123456789abcdefghij)',
	]) {
		const masked = maskText(text);
		assert.ok(!masked.includes('0123456789abcdefghij') && masked.includes('***'), masked);
	}
	for (const text of ['Basic information', 'Token validation', 'the Digest algorithm is fixed']) {
		assert.equal(maskText(text), text);
	}
});

test('a header goes with its brackets and slashes, and a scheme never takes a name for the secret', () => {
	const header = maskText(String.raw`authorization: ab\/cd)ef]0123456789`);
	assert.ok(!/ab|cd|ef|0123456789/.test(header) && header.includes('***'), header);
	const named = maskText('Token DB_PASSWORD="hunter2 and more"');
	assert.ok(!/hunter2|more/.test(named) && named.includes('***'), named);
});

test('a header does not take the name of the secret after it', () => {
	for (const [text, secrets] of [
		[String.raw`authorization: abcdefgh\r\npassword: hunter2`, /abcdefgh|hunter2/],
		['[authorization: abcdefgh][token: 0123456789]', /abcdefgh|0123456789/],
		// Shorter than the header rule asks for, or behind a scheme it does not know.
		['authorization: abc123', /abc123/],
		['"Authorization": "Custom abcdefgh1234"', /abcdefgh1234/],
	]) {
		const masked = maskText(text);
		assert.ok(!secrets.test(masked) && masked.includes('***'), masked);
	}
});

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

test('a hostile header is masked in linear time', () => quick(['authorization: ', 'authorization: bearer ', 'bearer ', 'authorization\\', 'Basic ', 'Basic a', 'authorization"'].map(part => long(part)), maskText));
