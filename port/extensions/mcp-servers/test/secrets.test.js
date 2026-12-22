'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { HIDDEN, maskValue, maskUrl, maskArgs, redactor } = require('../lib/secrets');
const { maskData, referenced, preview, toTarget, readConfig } = require('../lib/formats');
const { compareText } = require('../lib/model');

const SECRETS = ['sk-live-AAAAbbbbCCCCdddd1111', 'ghp_0123456789abcdefghij0123456789', 'hunter2-password', 'Zm9vYmFyMTIzNDU2Nzg5MEFCQw'];
const [key, token, password, random] = SECRETS;
const clean = text => SECRETS.forEach(secret => assert.ok(!text.includes(secret), `${secret} in ${text}`));
const RAW = {
	command: 'npx',
	args: ['-y', 'some-server', `--api-key=${key}`, '--token', password, '--header', `Authorization: Bearer ${token}`, `postgres://app:${password}@localhost/db`, random, '--port', '8080'],
	env: { API_KEY: key, LOG: 'debug', PASSWORD: password },
	headers: { Authorization: `Bearer ${token}`, 'X-Thing': password },
	headersHelper: `echo ${key}`,
};

test('values: literals are hidden, references stay, defaults are hidden', () => {
	assert.strictEqual(maskValue('debug'), HIDDEN);
	assert.strictEqual(maskValue(`Bearer ${token}`), `Bearer ${HIDDEN}`);
	assert.strictEqual(maskValue('Bearer ${TOKEN}'), 'Bearer ${TOKEN}');
	assert.strictEqual(maskValue('${KEY}'), '${KEY}');
	clean(maskValue(`\${KEY:-${key}}`));
	clean(maskValue(`prefix-${key}-\${KEY}`));
});

test('urls and arguments', () => {
	clean(maskUrl(`https://user:${password}@example.com/s/${random}/mcp?api_key=${key}&x=1#token=${token}`));
	assert.strictEqual(maskUrl('https://example.com/mcp?region=eu&v=2'), 'https://example.com/mcp?region=eu&v=2');
	assert.strictEqual(maskUrl('${BASE_URL}/mcp'), '${BASE_URL}/mcp');
	clean(maskArgs(RAW.args).join(' '));
	assert.deepStrictEqual(maskArgs(['-y', '@scope/server-filesystem', '/tmp/project', '--port', '8080']), ['-y', '@scope/server-filesystem', '/tmp/project', '--port', '8080']);
});

test('previews, comparisons and messages hold no secret', () => {
	const source = { kind: 'json', keyPath: ['mcpServers'] };
	clean(preview(source, 'x', RAW));
	clean(preview({ kind: 'toml', keyPath: ['mcp_servers'] }, 'x', RAW));
	clean(JSON.stringify(maskData({ url: `https://example.com/?token=${key}`, http_headers: RAW.headers, env_vars: [key], extra: { deep: [password] } })));
	const entry = (agent, raw) => ({ source: { agent }, config: readConfig(agent, raw) });
	const [left, right] = compareText(entry('claude', RAW), entry('cursor', { ...RAW, env: { ...RAW.env, API_KEY: token } }));
	clean(left + right);
	assert.ok(right.includes('(another value)'));
	const redact = redactor([password, `Bearer ${random}`]);
	clean(redact(`bad ${password} and ${random} at https://a:${password}@h/?key=${key} with ${token}`));
});

test('copying swaps each literal secret for a reference in the target syntax', () => {
	const config = readConfig('claude', { command: 'npx', args: ['-y', 'srv', `--api-key=${key}`], env: { API_KEY: key, LOG: 'debug' } });
	const { config: safe, names } = referenced(config, 'my-srv');
	assert.deepStrictEqual(names, ['API_KEY', 'MY_SRV_SECRET']);
	const cursor = toTarget(safe, { agent: 'cursor', scope: 'project' });
	clean(JSON.stringify(cursor));
	assert.deepStrictEqual(cursor.env, { API_KEY: '${env:API_KEY}', LOG: 'debug' });
	assert.strictEqual(cursor.args[2], '--api-key=${env:MY_SRV_SECRET}');
	const http = referenced(readConfig('claude', { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${token}` } }), 'gh');
	assert.deepStrictEqual(toTarget(http.config, { agent: 'codex', scope: 'project' }), { url: 'https://example.com/mcp', bearer_token_env_var: 'GH_TOKEN' });
});
