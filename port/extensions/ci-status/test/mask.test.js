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

test('a hostile log is masked in linear time', async () => {
	await quick(['a', '-', '_token', 'token"', 'password ', 'authorization: ', 'authorization: bearer ', 'bearer ', 'authorization\\', 'Basic ', 'Basic a', '"', '-----BEGIN PRIVATE KEY-----', '://', '/', ' ', 'eyJaaaaa.'].map(part => long(part)), maskText);
});
