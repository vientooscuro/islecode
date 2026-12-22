'use strict';
// The online layer against a local server that speaks each registry's shape.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { createClient, onlineFindings, onlineFacts, registryPage } = require('../lib/online');
const { privateRules, skipReason } = require('../lib/private');

const NOW = Date.parse('2030-06-01T00:00:00Z');
const seen = [];
let limited = 1;
const routes = {
	'/fresh': { 'dist-tags': { latest: '1.0.0' }, time: { created: '2030-05-20T00:00:00Z', '1.0.0': '2030-05-20T00:00:00Z' }, versions: { '1.0.0': { deprecated: 'use other' } } },
	'/-/v1/search?text=fresh&size=10': { objects: [{ package: { name: 'fresh' }, downloads: { weekly: 3 } }] },
	'/api/v1/crates/old': { crate: { created_at: '2015-01-01T00:00:00Z', updated_at: '2018-01-01T00:00:00Z', recent_downloads: 90000 }, versions: [{ num: '0.1.0', yanked: true }] },
	'/pypi/lib/json': { info: {}, releases: { '1.0': [{ upload_time_iso_8601: '2020-01-01T00:00:00Z' }], '2.0': [{ upload_time_iso_8601: '2030-01-01T00:00:00Z' }] } },
	'/github.com/!acme/mod/@latest': { Version: 'v1.1.0', Time: '2030-01-01T00:00:00Z' },
	'/github.com/!acme/mod/@v/list': 'v1.10.0\nv1.0.0\n',
	'/github.com/!acme/mod/@v/v1.0.0.info': { Version: 'v1.0.0', Time: '2021-01-01T00:00:00Z' },
	'/github.com/!acme/mod/@v/v1.1.0.mod': '// Deprecated: moved.\nmodule github.com/Acme/mod\n',
	'/api/v1/versions/gem.json': [{ number: '1.0.0', created_at: '2029-01-01T00:00:00Z' }],
	'/packages/acme/thing.json': { package: { time: '2019-01-01T00:00:00Z', versions: { '1.0.0': { time: '2029-01-01T00:00:00Z' } }, downloads: { monthly: 10000 }, abandoned: 'acme/next' } },
};
const vuln = {
	id: 'GHSA-test',
	summary: 'A bad thing',
	database_specific: { severity: 'HIGH' },
	affected: [{ package: { name: 'fresh' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }],
};
const server = http.createServer((request, response) => {
	let text = '';
	request.on('data', chunk => (text += chunk));
	request.on('end', () => {
		seen.push({ url: request.url, agent: request.headers['user-agent'], body: text && JSON.parse(text), headers: request.headers });
		let answer = routes[request.url];
		if (request.url === '/v1/query') {
			const name = JSON.parse(text).package.name;
			answer = name === 'fresh' ? { vulns: [vuln] } : name === 'evil' ? { vulns: [{ id: 'MAL-1' }, vuln] } : {};
		}
		if (request.url === '/v1/querybatch') {
			answer = { results: JSON.parse(text).queries.map(query => (query.package.name === 'evil' ? { vulns: [{ id: 'MAL-1' }] } : {})) };
		}
		if (request.url === '/api/v1/crates/busy') {
			if (limited--) {
				response.writeHead(429, { 'retry-after': '0' });
				return response.end();
			}
			response.writeHead(500);
			return response.end();
		}
		if (answer === undefined) {
			response.writeHead(404);
			return response.end();
		}
		response.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
	});
});
let client;
const ready = new Promise(resolve =>
	server.listen(0, '127.0.0.1', () => {
		const base = `http://127.0.0.1:${server.address().port}`;
		client = createClient({ hosts: Object.fromEntries(['npm', 'cargo', 'python', 'go', 'ruby', 'php', 'osv'].map(name => [name, base])), spacing: {}, now: () => NOW });
		resolve();
	}),
);
after(() => server.close());

const item = (ecosystem, name, version, extra = {}) => ({ ecosystem, name, key: name, version, resolved: true, source: 'registry', ...extra });
const check = async value => {
	await ready;
	return onlineFindings(value, await client.check(value), NOW);
};
const kinds = found => found.map(entry => entry.kind).sort();

test('a new, deprecated, little used and vulnerable npm package', async () => {
	const found = await check(item('npm', 'fresh', '1.0.0'));
	assert.deepStrictEqual(kinds(found), ['deprecated', 'downloads', 'new', 'vulnerability']);
	assert.strictEqual(found.find(entry => entry.kind === 'vulnerability').detail, 'A bad thing Fixed in 1.0.1.');
	assert.ok(seen.every(request => request.agent === 'IsleCode' && !request.headers.cookie && !request.headers.authorization));
});

test('a name nobody published, and the answer is cached', async () => {
	assert.deepStrictEqual(kinds(await check(item('npm', 'invented', '1.0.0'))), ['missing']);
	const count = seen.length;
	await check(item('npm', 'invented', '1.0.0'));
	assert.strictEqual(seen.length, count);
});

test('each registry', async () => {
	assert.deepStrictEqual(kinds(await check(item('cargo', 'old', '0.1.0'))), ['stale', 'yanked']);
	assert.deepStrictEqual(kinds(await check(item('python', 'lib', '2.0'))), []);
	const go = item('go', 'github.com/Acme/mod', '1.1.0');
	assert.deepStrictEqual(kinds(await check(go)), ['deprecated']);
	assert.match(onlineFacts(await client.check(go)), /first published 2021-01-01, last release 2030-01-01/);
	assert.deepStrictEqual(kinds(await check(item('ruby', 'gem', '2.0.0', { fromLock: true }))), ['version']);
	assert.deepStrictEqual(kinds(await check(item('php', 'acme/thing', '1.0.0'))), ['deprecated']);
});

test('without an installed version only a malicious name counts', async () => {
	const found = await check(item('cargo', 'evil', '1', { resolved: false }));
	assert.deepStrictEqual(found.filter(entry => entry.kind === 'vulnerability').map(entry => [entry.id, entry.weight]), [['MAL-1', 100]]);
	assert.strictEqual(seen.findLast(request => request.url === '/v1/query').body.version, undefined);
});

test('a rate limit is retried once and a failure is said, not hidden', async () => {
	const found = await check(item('cargo', 'busy', '1.0.0'));
	assert.deepStrictEqual(found.map(entry => [entry.kind, entry.detail]), [['unchecked', 'HTTP 500']]);
});

test('many packages in one OSV request, and Go versions carry their v', async () => {
	await ready;
	assert.deepStrictEqual(await client.batch([item('npm', 'ok', '1.0.0'), item('go', 'evil', '1.0.0')]), [[], ['MAL-1']]);
	assert.deepStrictEqual(seen.findLast(request => request.url === '/v1/querybatch').body.queries[1], { package: { name: 'evil', ecosystem: 'Go' }, version: 'v1.0.0' });
});

test('a cancelled check stops', async () => {
	await ready;
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(client.check(item('npm', 'never', '1.0.0'), controller.signal));
});

test('registry pages', () => {
	assert.strictEqual(registryPage(item('npm', '@acme/x')), 'https://www.npmjs.com/package/%40acme/x');
	assert.strictEqual(registryPage(item('swift', 'a', '1', { url: 'https://example.test/a' })), 'https://example.test/a');
	assert.strictEqual(registryPage(item('npm', 'a', '1', { source: 'git', url: 'git@example.test:a' })), undefined);
});

test('private scopes, registries and sources are not named online', async () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-private-'));
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
		fs.writeFileSync(path.join(scratch, file), text);
	};
	write('repo/.npmrc', '@acme:registry=https://npm.example.test/\n//npm.example.test/:_authToken=secret\n');
	write('repo/app/requirements-ci.txt', '--extra-index-url https://pypi.example.test/simple\n');
	write('home/.cargo/config.toml', '[source.crates-io]\nreplace-with = "mirror"\n');
	const rules = await privateRules(path.join(scratch, 'repo'), ['app'], { home: path.join(scratch, 'home'), env: { GOPRIVATE: '*.example.test,github.com/acme' } });
	const skipped = value => Boolean(skipReason(rules, value));
	assert.ok(skipped(item('npm', '@acme/ui', '1')));
	assert.ok(!skipped(item('npm', '@types/node', '1')));
	assert.ok(skipped(item('python', 'anything', '1')));
	assert.ok(skipped(item('cargo', 'serde', '1')));
	assert.ok(skipped(item('go', 'git.example.test/team/x', '1')));
	assert.ok(skipped(item('go', 'github.com/acme/x', '1')));
	assert.ok(!skipped(item('go', 'github.com/other/x', '1')));
	assert.ok(skipped(item('npm', 'x', '1', { source: 'git' })));
	assert.ok(skipped(item('npm', 'x', '1', { lockSource: 'private' })));
	assert.ok(skipped(item('ruby', 'x', '1', { registry: 'https://gems.example.test' })));
	assert.ok(!skipped(item('swift', 'x', '1', { url: 'https://github.com/a/x' })));
	assert.ok(!JSON.stringify([...rules.scopes, ...rules.blocked.values()]).includes('secret'));
	fs.rmSync(scratch, { recursive: true, force: true });
});
