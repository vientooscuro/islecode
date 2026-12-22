'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { parseManifest, manifestKind } = require('../lib/manifests');
const { parseLock } = require('../lib/locks');
const { parseToml } = require('../lib/toml');

const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const manifest = (kind, name = '') => parseManifest(kind, fixture(name));
const by = list => Object.fromEntries(list.map(dep => [dep.name, dep]));
const lock = (format, file = format) => Object.fromEntries([...parseLock(format, fixture(file))].map(([key, entry]) => [key, entry]));

test('manifest names are told by the file name', () => {
	const kinds = ['a/package.json', 'Cargo.toml', 'requirements-dev.txt', 'dev-requirements.txt', 'go.mod', 'composer.json', 'notes.txt', 'package-lock.json'].map(manifestKind);
	assert.deepStrictEqual(kinds, ['npm', 'cargo', 'requirements', 'requirements', 'go', 'php', undefined, undefined]);
});

test('package.json gives sources, aliases and lines', () => {
	const deps = by(manifest('npm', 'package.json'));
	assert.deepStrictEqual(Object.keys(deps).sort(), ['local', 'lodash', 'react', 'sibling', 'tiny-helper']);
	assert.deepStrictEqual(['react', 'tiny-helper', 'local', 'sibling', 'lodash'].map(name => deps[name].source), ['registry', 'git', 'path', 'workspace', 'registry']);
	assert.strictEqual(deps.lodash.alias, 'alias');
	assert.strictEqual(deps.react.line, 3);
	assert.strictEqual(deps.local.line, 8);
});

test('Cargo.toml covers every dependency table and renames', () => {
	const deps = by(manifest('cargo', 'Cargo.toml'));
	assert.deepStrictEqual(Object.keys(deps).sort(), ['forked', 'libc', 'real-name', 'serde', 'shared', 'tempfile']);
	assert.strictEqual(deps['real-name'].spec, '=0.3.1');
	assert.strictEqual(deps.forked.source, 'git');
	assert.strictEqual(deps.shared.source, 'inherit');
	assert.strictEqual(deps.tempfile.line, 10);
	assert.strictEqual(deps.libc.line, 14);
});

test('pyproject.toml reads PEP 621, dependency groups, Poetry and uv sources', () => {
	const deps = by(manifest('python', 'pyproject.toml'));
	assert.deepStrictEqual(Object.keys(deps).sort(), ['Flask_Cors', 'extra', 'httpx', 'mine', 'pytest', 'requests', 'sphinx', 'tool']);
	assert.strictEqual(deps.Flask_Cors.key, 'flask-cors');
	assert.strictEqual(deps.extra.spec, '~=1.0');
	assert.deepStrictEqual([deps.tool.source, deps.mine.source, deps.requests.registry], ['git', 'path', 'internal']);
	assert.strictEqual(deps.pytest.line, 13);
});

test('requirements files skip options and read URLs', () => {
	const deps = by(manifest('requirements', 'requirements.txt'));
	assert.deepStrictEqual(Object.keys(deps).sort(), ['numpy', 'pkg-1.0.tar.gz', 'requests', 'thing']);
	assert.strictEqual(deps.requests.spec, '==2.31.0');
	assert.deepStrictEqual([deps.thing.source, deps['pkg-1.0.tar.gz'].source], ['git', 'url']);
});

test('go.mod marks indirect and replaced modules', () => {
	const deps = by(manifest('go', 'go.mod'));
	assert.strictEqual(deps['golang.org/x/sys'].indirect, true);
	assert.strictEqual(deps['github.com/go-chi/chi/v5'].key, 'github.com/go-chi/chi');
	assert.strictEqual(deps['example.test/local'].source, 'path');
});

test('Package.swift names packages by identity', () => {
	const deps = by(manifest('swift', 'Package.swift'));
	assert.deepStrictEqual(Object.keys(deps).sort(), ['alamofire', 'local', 'moving', 'swift-log']);
	assert.deepStrictEqual([deps.moving.moving, deps['swift-log'].exact, deps.alamofire.spec, deps.local.source], ['branch', true, '5.9.0', 'path']);
});

test('Gemfile and composer.json', () => {
	const gems = by(manifest('ruby', 'Gemfile'));
	assert.deepStrictEqual(['rails', 'mine', 'forked', 'rspec', 'internal'].map(name => gems[name].source), ['registry', 'path', 'git', 'registry', 'registry']);
	assert.strictEqual(gems.rails.spec, '~> 7.1, >= 7.1.2');
	assert.strictEqual(gems.internal.registry, 'https://gems.example.test');
	const composer = by(manifest('php', 'composer.json'));
	assert.deepStrictEqual(Object.keys(composer).sort(), ['acme/edge', 'monolog/monolog', 'phpunit/phpunit']);
	assert.strictEqual(composer['acme/edge'].moving, 'branch');
});

test('npm lockfiles', () => {
	const npm = lock('package-lock.json');
	assert.deepStrictEqual(npm.react.versions, ['18.2.0', '17.0.2']);
	assert.strictEqual(npm.react.top, '18.2.0');
	assert.strictEqual(npm['native-thing'].installScript, true);
	assert.deepStrictEqual([npm['@acme/private'].source, npm.sibling.source], ['private', 'path']);
	const v1 = parseLock('package-lock.json', JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0' } } } } }));
	assert.deepStrictEqual([...v1.keys()], ['a', 'b']);
});

test('pnpm, yarn and bun lockfiles', () => {
	const pnpm = lock('pnpm-lock.yaml');
	assert.deepStrictEqual(Object.keys(pnpm).sort(), ['@scope/pkg', 'esbuild', 'from-git', 'old', 'react']);
	assert.deepStrictEqual([pnpm.esbuild.installScript, pnpm.old.versions[0], pnpm['from-git'].source], [true, '5.1.0', 'git']);
	const v1 = lock('yarn.lock', 'yarn-v1.lock');
	assert.deepStrictEqual([v1['@scope/pkg'].versions[0], v1.react.versions[0], v1.x.source], ['1.2.3', '18.2.0', 'git']);
	const berry = lock('yarn.lock', 'yarn-berry.lock');
	assert.deepStrictEqual([berry['@scope/pkg'].source, berry.sample.source], ['registry', 'path']);
	const bun = lock('bun.lock');
	assert.deepStrictEqual([bun.react.versions, bun.react.top, bun.tool.source], [['18.2.0', '17.0.2'], '18.2.0', 'git']);
	assert.strictEqual(parseLock('bun.lockb', 'x'), undefined);
});

test('the other lockfiles', () => {
	const cargo = lock('Cargo.lock');
	assert.deepStrictEqual([cargo.sample.source, cargo.serde.source, cargo.forked.source], ['path', 'registry', 'git']);
	const uv = lock('uv.lock');
	assert.deepStrictEqual([uv.requests.source, uv.sample.source, uv.tool.source], ['registry', 'path', 'git']);
	const poetry = lock('poetry.lock');
	assert.deepStrictEqual([poetry.requests.versions[0], poetry.inner.source], ['2.31.0', 'private']);
	assert.strictEqual(lock('Package.resolved').alamofire.versions[0], '5.9.1');
	assert.strictEqual(lock('Package.resolved', 'Package.v1.resolved').alamofire.versions[0], '5.9.1');
	const gems = lock('Gemfile.lock');
	assert.deepStrictEqual([gems.forked.source, gems.rails.versions[0], gems.actionpack.source], ['git', '7.1.3', 'registry']);
	assert.strictEqual(lock('composer.lock')['monolog/monolog'].versions[0], '3.5.0');
});

test('TOML that cannot be read is an error, not a guess', () => {
	assert.throws(() => parseToml('a = "open\n'));
	assert.throws(() => parseToml('[x\n'));
});
