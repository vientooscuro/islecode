'use strict';
const assert = require('node:assert');
const { test } = require('node:test');
const { parseManifest } = require('../lib/manifests');
const { parseLock } = require('../lib/locks');
const { compareProject, arrange, ignoreKey, majorOf } = require('../lib/compare');
const { typoOf, oneEdit } = require('../lib/typo');
const { TOP } = require('../lib/top-names');

const npmSide = (dependencies, packages) => ({
	deps: parseManifest('npm', JSON.stringify({ dependencies }, null, 1)),
	lock: packages && parseLock('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages })),
});
const compare = (base, work, head = base) => compareProject({ kind: 'npm', file: 'package.json', lockFile: 'package-lock.json', sides: { base, head, work } });
const kinds = item => item.findings.map(found => found.kind).sort();

test('one edit: insertion, deletion, substitution, swap', () => {
	for (const [a, b] of [['lodahs', 'lodash'], ['lodsh', 'lodash'], ['loodash', 'lodash'], ['lodasj', 'lodash'], ['crossenv', 'cross-env']]) {
		assert.ok(oneEdit(a, b), `${a} ${b}`);
	}
	for (const [a, b] of [['lodash', 'lodash'], ['ldoahs', 'lodash'], ['react', 'redux']]) {
		assert.ok(!oneEdit(a, b), `${a} ${b}`);
	}
});

test('likely typos are found per ecosystem', () => {
	assert.strictEqual(typoOf('npm', 'expres'), 'express');
	assert.strictEqual(typoOf('python', 'requets'), 'requests');
	assert.strictEqual(typoOf('cargo', 'serde_jsom'), 'serde_json');
	assert.strictEqual(typoOf('go', 'github.com/spf31/cobra'), 'github.com/spf13/cobra');
});

test('no bundled name is reported as a typo of another', () => {
	for (const [ecosystem, names] of Object.entries(TOP)) {
		assert.deepStrictEqual([...names].filter(name => typoOf(ecosystem, name)), [], ecosystem);
		assert.ok(names.size > 60, ecosystem);
	}
});

test('real packages that are not on the list raise no alarm', () => {
	const real = {
		npm: ['zod-to-json-schema', 'react-dnd', 'vue3', 'd3', 'ms', 'eslint-plugin-react', 'date-fns-tz', 'uuidv7', 'koa-router', '@types/node', 'vite-node', 'p-map-series'],
		python: ['psycopg3', 'requests-oauthlib', 'flask-login', 'pytest-timeout', 'boto', 'torchtext', 'Django', 'PyYAML', 'typing_extensions'],
		cargo: ['serde_urlencoded', 'tokio-rustls', 'clap_complete', 'rand_distr', 'syn-mid', 'bytesize'],
		go: ['github.com/spf13/cobra', 'github.com/go-chi/chi/v5', 'golang.org/x/net', 'github.com/acme/tool'],
		ruby: ['devise-two-factor', 'sidekiq-cron', 'pg_search'],
		php: ['symfony/clock', 'laravel/socialite'],
		swift: ['swift-markdown', 'swift-nio-http2'],
	};
	for (const [ecosystem, names] of Object.entries(real)) {
		assert.deepStrictEqual(names.filter(name => typoOf(ecosystem, name)).map(name => `${name} ~ ${typoOf(ecosystem, name)}`), [], ecosystem);
	}
});

test('added, major and transitive against the base', () => {
	const base = npmSide({ express: '^4.0.0', moment: '2.29.4' }, { 'node_modules/express': { version: '4.18.0' }, 'node_modules/moment': { version: '2.29.4' }, 'node_modules/ms': { version: '2.0.0' } });
	const work = npmSide(
		{ express: '^5.0.0', moment: '2.29.4', dayjs: '^1.0.0', expres: '1.0.0' },
		{
			'node_modules/express': { version: '5.0.1' },
			'node_modules/moment': { version: '2.29.4' },
			'node_modules/ms': { version: '2.1.3' },
			'node_modules/dayjs': { version: '1.11.0' },
			'node_modules/new-native': { version: '1.0.0', hasInstallScript: true },
		},
	);
	const head = npmSide({ express: '^4.0.0', moment: '2.29.4', dayjs: '^1.0.0' }, {});
	const { added, major, transitive } = arrange(compare(base, work, head));
	assert.deepStrictEqual(added.map(item => [item.name, item.version, item.uncommitted]), [['expres', '1.0.0', true], ['dayjs', '1.11.0', false]]);
	assert.deepStrictEqual(kinds(added[0]), ['lockfile', 'typo']);
	assert.deepStrictEqual(kinds(added[1]), ['duplicate']);
	assert.deepStrictEqual(major.map(item => [item.name, item.from, item.version]), [['express', '4.18.0', '5.0.1']]);
	assert.deepStrictEqual(transitive.map(item => [item.name, item.findings.map(found => found.kind)]), [['new-native', ['install-script']]]);
});

test('a moved section is not new, and a new lockfile is not a flood of transitives', () => {
	const base = { deps: parseManifest('npm', '{"dependencies":{"react":"18.0.0"}}') };
	const work = { deps: parseManifest('npm', '{"devDependencies":{"react":"18.0.0"}}'), lock: npmSide({}, { 'node_modules/x': { version: '1.0.0' } }).lock };
	assert.deepStrictEqual(compare(base, work), { added: [], major: [], transitive: [] });
});

test('sources outside a registry, install scripts and packages already installed', () => {
	const base = npmSide({}, { 'node_modules/ms': { version: '2.1.3' } });
	const work = npmSide(
		{ ms: '2.1.3', tool: 'git+https://example.test/tool.git', away: 'file:../../away', near: 'file:./near', native: '1.0.0' },
		{ 'node_modules/ms': { version: '2.1.3' }, 'node_modules/tool': { version: '1.0.0', resolved: 'git+https://example.test/tool.git#a' }, 'node_modules/away': { link: true }, 'node_modules/near': { link: true }, 'node_modules/native': { version: '1.0.0', hasInstallScript: true } },
	);
	const items = Object.fromEntries(compare(base, work).added.map(item => [item.name, item]));
	assert.deepStrictEqual(kinds(items.tool), ['source']);
	assert.deepStrictEqual(kinds(items.away), ['source']);
	assert.deepStrictEqual(kinds(items.near), []);
	assert.deepStrictEqual(kinds(items.native), ['install-script']);
	assert.strictEqual(items.ms.wasTransitive, true);
});

test('a range where the project pins', () => {
	const pinned = { a1: '1.0.0', b1: '1.0.0', c1: '1.0.0' };
	const [item] = compare(npmSide(pinned), npmSide({ ...pinned, fresh: '^1.0.0' })).added;
	assert.deepStrictEqual([kinds(item), item.findings[0].title], [['unpinned'], 'Not pinned']);
});

test('go indirect requirements are the transitive ones and /v3 is a major change', () => {
	const side = text => ({ deps: parseManifest('go', text) });
	const sides = { base: side('require github.com/a/b/v2 v2.1.0\n'), work: side('require github.com/a/b/v3 v3.0.0\nrequire github.com/c/d v1.0.0 // indirect\n') };
	const out = compareProject({ kind: 'go', file: 'go.mod', sides: { ...sides, head: sides.base } });
	assert.deepStrictEqual([out.added.length, out.major.map(item => item.version), out.transitive.map(item => item.name)], [0, ['3.0.0'], ['github.com/c/d']]);
});

test('below 1.0 the minor is the major', () => {
	assert.deepStrictEqual(['0.2.1', '0.3.0', 'v2.0.0', '10'].map(majorOf), ['0.2', '0.3', '2', '10']);
});

test('an ignored finding leaves, and only it', () => {
	const model = compare(npmSide({}), npmSide({ expres: 'git+https://example.test/e.git' }));
	const item = model.added[0];
	const { added } = arrange(compare(npmSide({}), npmSide({ reqest: '*' })), new Set(['npm:reqest:typo']));
	assert.deepStrictEqual(kinds(added[0]), ['unpinned']);
	assert.strictEqual(ignoreKey(item, { kind: 'source' }), 'npm:expres:source');
	assert.strictEqual(ignoreKey(item, { kind: 'vulnerability', id: 'X-1' }), 'npm:expres:vulnerability:X-1');
});
