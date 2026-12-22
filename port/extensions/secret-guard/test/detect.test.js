'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scan, crc32 } = require('../lib/detect');
const f = require('./fake');

const kinds = (text, path = 'src/a.js') => scan(text.split('\n').map((line, i) => ({ line: i, text: line })), path).map(found => found.id);
const { noise, b64 } = f;

const jwt = (header, payload) => `${b64(header)}.${b64(payload)}.${noise(43)}`;
const pem = body => ['-----BEGIN ' + 'PRIVATE KEY-----', body, '-----END ' + 'PRIVATE KEY-----'].join('\n');

const FORMATS = [
	['aws-access-key', f.awsKey(), 'AK' + 'IA' + 'IOSFODNN7' + 'EXAMPLE'],
	['github-token', f.githubToken(), 'gh' + 'p_' + 'x'.repeat(36)],
	['github-token', 'github_' + 'pat_' + noise(22) + '_' + noise(59), 'github_' + 'pat_' + 'x'.repeat(22) + '_' + 'x'.repeat(59)],
	['npm-token', f.npmToken(), 'npm' + '_' + 'x'.repeat(36)],
	['gitlab-token', 'glp' + 'at-' + noise(20), 'glp' + 'at-' + 'x'.repeat(20)],
	['slack-token', 'xox' + 'b-' + noise(12, '123456789') + '-' + noise(12, '123456789', 3) + '-' + noise(24), 'xox' + 'b-your-token-here'],
	['slack-webhook', 'https://hooks.slack.com/' + `services/T${noise(8)}/B${noise(8)}/${noise(24)}`, 'https://hooks.slack.com/services/T00000000/B00000000/' + 'X'.repeat(24)],
	['stripe-key', f.stripeLive(), 'sk_' + 'test_' + noise(24)],
	['telegram-token', noise(10, '123456789') + ':AA' + noise(33), noise(10, '123456789') + ':' + noise(8)],
	['discord-token', `${b64(noise(18, '123456789'))}.${noise(6)}.${noise(38)}`, `${b64('not-a-snowflake-id')}.${noise(6)}.${noise(38)}`],
	['google-api-key', 'AI' + 'za' + noise(35), 'AI' + 'za' + 'x'.repeat(35)],
	['anthropic-key', 'sk-' + 'ant-api03-' + noise(90), 'sk-' + 'ant-...'],
	['openai-key', 'sk-' + 'proj-' + noise(60), 'sk-' + 'proj-' + 'x'.repeat(60)],
	['sendgrid-key', 'SG' + '.' + noise(22) + '.' + noise(43), 'SG' + '.short.value'],
	['jwt', jwt({ alg: 'HS256', typ: 'JWT' }, { sub: noise(12), role: 'admin' }), jwt({ alg: 'HS256' }, { sub: '1234567890', name: 'John Doe' })],
	['private-key', pem(noise(64)), pem('...')],
	['connection-password', `postgres://app:${f.password()}@db.internal.io/app`, 'postgres://postgres:postgres@localhost:5432/app'],
	['connection-password', `mongodb+srv://app:${f.password()}@cluster0.abc.net/x`, 'redis://user:${REDIS_PASSWORD}@cache:6379'],
	['bearer-token', `Authorization: Bearer ${noise(40)}`, 'Authorization: Bearer <your-token>'],
];

for (const [id, positive, near] of FORMATS) {
	test(`${id} is found and its near miss is not`, () => {
		assert.deepEqual(kinds(positive), [id]);
		assert.deepEqual(kinds(near), []);
	});
}

test('a token with a wrong checksum is reported with less confidence', () => {
	assert.equal(crc32('123456789'), 0xcbf43926);
	for (const token of ['gh' + 'p_' + noise(36), 'npm' + '_' + noise(36)]) {
		const [found] = scan([{ line: 0, text: token }], 'a.txt');
		assert.equal(found.doubtful, true);
	}
	assert.equal(scan([{ line: 0, text: f.githubToken() }], 'a.txt')[0].doubtful, undefined);
});

test('the value of a key keeps its lines apart', () => {
	const body = [noise(64), noise(64, undefined, 3)];
	const lines = pem(body.join('\n')).split('\n').map((text, line) => ({ line, text }));
	assert.deepEqual(scan(lines, 'key.pem')[0].value.split('\n').slice(1, 3), body);
});

test('npmrc and Docker auth are found in their files', () => {
	assert.deepEqual(kinds('//registry.npmjs.org/:_authToken=' + noise(36), '.npmrc'), ['npm-auth']);
	assert.deepEqual(kinds('//registry.npmjs.org/:_authToken=${NPM_TOKEN}', '.npmrc'), []);
	const auth = Buffer.from(`ci:${f.password()}`).toString('base64');
	assert.deepEqual(kinds(`\t\t"auth": "${auth}"`, '.docker/config.json'), ['docker-auth']);
	assert.deepEqual(kinds('\t\t"auth": "oauth"', '.docker/config.json'), []);
});

test('a random value under a secret-like name is found, per syntax', () => {
	const value = noise(32);
	for (const [line, path] of [
		[`const apiKey = "${value}";`, 'a.ts'],
		[`const clientSecret: string = '${value}';`, 'a.ts'],
		[`API_TOKEN = "${value}"`, 'a.py'],
		[`apiKey := "${value}"`, 'a.go'],
		[`const API_KEY: &str = "${value}";`, 'a.rs'],
		[`  "client_secret": "${value}",`, 'a.json'],
		[`SECRET_KEY=${value}`, '.env.production'],
		[`      POSTGRES_PASSWORD: ${value}`, 'compose.yaml'],
		[`export AUTH_TOKEN=${value}`, 'run.sh'],
	]) {
		const [found, ...rest] = scan([{ line: 0, text: line }], path);
		assert.equal(found?.id, 'assigned-secret', line.replace(value, '…'));
		assert.equal(line.slice(found.start, found.end), value);
		assert.equal(rest.length, 0);
	}
});

test('values that only look random are left alone', () => {
	const hex = n => noise(n, '0123456789abcdef');
	for (const [line, path] of [
		['const apiKey = process.env.API_KEY;'],
		['const token = "your-api-token-here";'],
		['const password = "changeme123!";'],
		['const secret = "<insert secret>";'],
		[`const tokenHash = "${hex(64)}";`],
		[`const secretId = "${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}";`],
		[`const commit = "${hex(40)}";`],
		[`"integrity": "sha512-${noise(86)}=="`, 'package-lock.json'],
		[`const publicKey = "${noise(44)}";`],
		['const tokenType = "refresh_token";'],
		['const passwordField = "current-password";'],
		['const authorName = "Someone Else";'],
		['const apiKey = "ApiKeyHeaderName";'],
		['const keyPath = "secrets/service/account.json";'],
		[`const icon = "data:image/png;base64,${noise(200)}";`],
		['      PASSWORD: ${DB_PASSWORD}', 'compose.yaml'],
		['TOKEN=$(cat token)', 'run.sh'],
		['token = self.next_token()', 'a.py'],
		['ssh-rsa ' + noise(200) + ' someone', 'id_rsa.pub'],
		[`const secret = "${noise(32)}"; // secret-guard: allow`],
		['const password = "aaaaaaaaaaaaaaaa1";'],
	]) {
		assert.deepEqual(kinds(line, path), [], line.slice(0, 30));
	}
});

test('stand-in passwords and hosts of tests and documents are not secrets', () => {
	for (const [user, password, host] of [['me', 'secret'.repeat(2), 'host'], ['me', 'gho_' + 'secret', 'github.com'], ['ann', 'pwd', 'proxy'], ['app', f.password(), 'hostname']]) {
		assert.deepEqual(kinds(`https://${user}:${password}@${host}/a`), [], password);
	}
});

test('huge lines are cut and scanned in linear time', () => {
	const started = Date.now();
	for (const line of ['a'.repeat(1e6), 'a://'.repeat(1e5), 'eyJ'.repeat(1e5), 'password='.repeat(1e5), 'x:y@'.repeat(1e5)]) {
		scan([{ line: 0, text: line }], 'a.js');
	}
	assert.ok(Date.now() - started < 2000);
});
