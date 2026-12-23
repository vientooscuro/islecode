'use strict';
// What the masks of ci-status and log-reader have to take out, in one table for both: the order of their rules decides
// about most rows, so a changed order fails here.
const assert = require('node:assert/strict');

const hidden = '0123456789abcdefghij';
const body = 'MIIEowIBAAKCAQEAhiddenbody';

/** The text, then what must not be left of it. */
const SECRETS = [
	[`Authorization: Bearer ${hidden}`, hidden],
	[`git clone https://ci:${hidden}@example.com/x.git`, hidden],
	[`DB_PASSWORD=${hidden} npm test`, hidden],
	[`npm_token: ${hidden}`, hidden],
	[`{"token": "${hidden}"}`, hidden],
	[`ghp_${hidden}${hidden}`, hidden],
	[`AKIA${'A1'.repeat(8)}`, 'A1A1'],
	// A header in any case and with any scheme.
	['authorization: bearer abcdefgh1234', 'abcdefgh1234'],
	['Authorization: Token abcdefgh1234', 'abcdefgh1234'],
	['"Authorization": "xabcdefgh1234"', 'abcdefgh1234'],
	["{'authorization': 'Digest abcdefgh1234'}", 'abcdefgh1234'],
	['"Authorization": "Custom abcdefgh1234"', 'abcdefgh1234'],
	['authorization: abc123', 'abc123'],
	[`{\\"authorization\\":[\\"Basic ${hidden}\\"]}`, hidden],
	[`authorization=(Digest ${hidden})`, hidden],
	['authorization: ab\\/cd)ef]0123456789', 'ab\\', 'cd)', 'ef]', '0123456789'],
	// A scheme without a header.
	['sent bearer abcdefgh1234 to the server', 'abcdefgh1234'],
	['api_key: Basic abcdefgh1234', 'abcdefgh1234'],
	[`got Basic ${hidden}==`, hidden],
	// One rule must not take the name that another one needs.
	['Token DB_PASSWORD="hunter2 and more"', 'hunter2', 'more'],
	['authorization: abcdefgh\\r\\npassword: hunter2', 'abcdefgh', 'hunter2'],
	['[authorization: abcdefgh][token: 0123456789]', 'abcdefgh', '0123456789'],
	['token: Authorization: abcdefgh1234', 'abcdefgh1234'],
	// Private keys, whole and cut off, also behind a name.
	...['', 'SSH_PRIVATE_KEY=', 'private_key: '].flatMap(name => [
		[`${name}-----BEGIN RSA PRIVATE KEY-----\n${body}\n${hidden}\n-----END RSA PRIVATE KEY-----`, body, hidden],
		[`${name}-----BEGIN PRIVATE KEY-----\n${body}\n${hidden}`, body, hidden],
		[`${name}-----BEGIN PRIVATE KEY-----\n${body}\n-----BEGIN CERTIFICATE-----\npublic`, body],
	]),
];

const PROSE = ['Basic information about the project', 'Basic information', 'Token expiration is documented elsewhere', 'Token validation', 'the Digest algorithm is fixed', 'the authorization was refused', '12 tokens were read', 'src/token.ts:3:5 - error TS2322'];

function checkMask(maskText) {
	for (const [text, ...secrets] of SECRETS) {
		const masked = maskText(text);
		assert.ok(masked.includes('***') && secrets.every(secret => !masked.includes(secret)), `${JSON.stringify(text)} became ${JSON.stringify(masked)}`);
	}
	for (const text of PROSE) {
		assert.equal(maskText(text), text);
	}
}

module.exports = { checkMask };
