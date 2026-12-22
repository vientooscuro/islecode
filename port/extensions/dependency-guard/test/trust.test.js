'use strict';
// What a hostile repository can try: lookalike hosts, a swapped source under the same version, hidden private
// indexes, links out of the workspace and oversized files.
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { isPublic, registrySource } = require('../lib/hosts');
const { parseManifest } = require('../lib/manifests');
const { parseLock } = require('../lib/locks');
const { compareProject, arrange } = require('../lib/compare');
const { privateRules, skipReason } = require('../lib/private');
const { scanRepository } = require('../lib/repository');
const { readBounded } = require('../lib/files');

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dg-trust-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const write = (file, text) => {
	fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
	fs.writeFileSync(path.join(scratch, file), text);
};

test('a host is compared whole, and credentials or a port are not the public registry', () => {
	assert.ok(isPublic('https://registry.npmjs.org/a/-/a-1.tgz', 'npm'));
	assert.ok(isPublic('registry+https://github.com/rust-lang/crates.io-index', 'cargo'));
	for (const url of [
		'https://registry.npmjs.org.example.test/a',
		'https://example.test/registry.npmjs.org/a',
		'https://registry.npmjs.org@example.test/a',
		'https://user:pass@registry.npmjs.org/a',
		'https://registry.npmjs.org:8443/a',
		'ftp://registry.npmjs.org/a',
	]) {
		assert.ok(!isPublic(url, 'npm'), url);
	}
	assert.ok(!isPublic('registry+https://github.com/someone/index', 'cargo'));
	assert.deepStrictEqual(registrySource('npm', 'https://u:p@registry.npmjs.org/a').host, '');
});

const lockOf = (file, text) => parseLock(file, text);
const hostsOf = lock => Object.fromEntries([...lock].map(([name, entry]) => [name, entry.hosts]));

test('npm, Cargo, uv, Gemfile and composer lockfiles name an unknown host, without its credentials', () => {
	const npm = lockOf('package-lock.json', JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0', resolved: 'https://u:secret@evil.example.test/a-1.tgz' } } }));
	assert.deepStrictEqual(hostsOf(npm), { a: [''] });
	assert.ok(!npm.get('a').url.includes('secret'));
	const cargo = lockOf('Cargo.lock', '[[package]]\nname = "a"\nversion = "1.0.0"\nsource = "registry+https://crates.io.example.test/index"\n');
	assert.deepStrictEqual(hostsOf(cargo), { a: ['crates.io.example.test'] });
	const uv = lockOf('uv.lock', '[[package]]\nname = "a"\nversion = "1"\nsource = { registry = "https://pypi.org/simple" }\nwheels = [{ url = "https://files.example.test/a.whl" }]\n');
	assert.deepStrictEqual(hostsOf(uv), { a: ['files.example.test'] });
	const gems = lockOf('Gemfile.lock', 'GEM\n  remote: https://rubygems.org.example.test/\n  specs:\n    a (1.0)\n');
	assert.deepStrictEqual(hostsOf(gems), { a: ['rubygems.org.example.test'] });
	const composer = lockOf('composer.lock', JSON.stringify({ packages: [{ name: 'a/b', version: '1', dist: { url: 'https://example.test/b.zip' } }, { name: 'a/c', version: '1', dist: { url: 'https://api.github.com/repos/a/c/zipball/x' } }] }));
	assert.deepStrictEqual(hostsOf(composer), { 'a/b': ['example.test'], 'a/c': [] });
});

const side = (dependencies, packages) => ({
	deps: parseManifest('npm', JSON.stringify({ dependencies }, null, 1)),
	lock: lockOf('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages })),
});
const at = (name, extra = {}) => [`node_modules/${name}`, { version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, ...extra }];
const compare = (base, work, hosts) => arrange(compareProject({ kind: 'npm', file: 'package.json', lockFile: 'package-lock.json', sides: { base, head: base, work }, hosts }));
const summary = items => items.map(item => [item.name, item.change, item.findings.map(found => found.kind).sort()]);

test('the same version from another place, or with a new install script, is a change', () => {
	const deps = { swapped: '1.0.0', forked: '1.0.0', scripted: '1.0.0', same: '1.0.0' };
	const base = side(deps, Object.fromEntries([at('swapped'), at('forked'), at('scripted'), at('same'), at('deep'), at('deeper'), at('still')]));
	const work = side(
		{ ...deps, forked: 'github:acme/forked' },
		Object.fromEntries([
			at('swapped', { resolved: 'https://evil.example.test/swapped-1.0.0.tgz' }),
			at('forked'),
			at('scripted', { hasInstallScript: true }),
			at('same'),
			at('deep', { resolved: 'https://evil.example.test/deep-1.0.0.tgz' }),
			at('deeper', { hasInstallScript: true }),
			at('still'),
		]),
	);
	const out = compare(base, work);
	assert.deepStrictEqual(summary(out.major).sort(), [
		['forked', 'changed', ['source', 'source-changed']],
		['scripted', 'changed', ['install-script']],
		['swapped', 'changed', ['host', 'source-changed']],
	]);
	assert.deepStrictEqual(out.transitive.map(item => [item.name, item.changed, item.findings.map(found => found.kind).sort()]).sort(), [
		['deep', true, ['host', 'source-changed']],
		['deeper', true, ['install-script']],
	]);
	assert.deepStrictEqual(out.added, []);
});

test('a host the person configured is not reported, and a version bump on it is not a change of place', () => {
	const own = (name, version) => [`node_modules/${name}`, { version, resolved: `https://npm.example.test/${name}/-/${name}-${version}.tgz` }];
	const hosts = new Set(['npm.example.test']);
	assert.deepStrictEqual(compare(side({ a: '1.0.0' }, Object.fromEntries([own('a', '1.0.0')])), side({ a: '1.0.1' }, Object.fromEntries([own('a', '1.0.1')])), hosts).major, []);
	const added = compare(side({}, {}), side({ a: '1.0.0' }, Object.fromEntries([own('a', '1.0.0')])), hosts).added;
	assert.deepStrictEqual(summary(added), [['a', 'added', []]]);
});

const item = (ecosystem, name) => ({ ecosystem, name, source: 'registry' });
const blocked = async (name, files, env = {}) => {
	const root = `private-${name}`;
	Object.entries(files).forEach(([file, text]) => write(`${root}/${file}`, text));
	fs.mkdirSync(path.join(scratch, root, 'repo'), { recursive: true });
	const rules = await privateRules(path.join(scratch, root, 'repo'), [], { home: path.join(scratch, root, 'home'), env });
	return ['npm', 'python', 'go', 'cargo'].filter(ecosystem => skipReason(rules, item(ecosystem, 'x')));
};

test('every index of a value counts, over continuation lines too', async () => {
	assert.deepStrictEqual(await blocked('env', {}, { PIP_EXTRA_INDEX_URL: 'https://pypi.org/simple https://pypi.example.test/simple' }), ['python']);
	assert.deepStrictEqual(await blocked('conf', { 'home/.pip/pip.conf': '[global]\nextra-index-url =\n    https://pypi.org/simple\n    https://pypi.example.test/simple\n' }), ['python']);
	assert.deepStrictEqual(await blocked('public', { 'home/.pip/pip.conf': '[global]\nindex-url = https://pypi.org/simple\n' }), []);
});

test('npm and Go settings from the environment and the other files', async () => {
	assert.deepStrictEqual(await blocked('lower', {}, { npm_config_registry: 'https://npm.example.test/' }), ['npm']);
	assert.deepStrictEqual(await blocked('upper', {}, { NPM_CONFIG_REGISTRY: 'https://npm.example.test/' }), ['npm']);
	const userconfig = path.join(scratch, 'private-user/custom-npmrc');
	assert.deepStrictEqual(await blocked('user', { 'custom-npmrc': 'registry=https://npm.example.test/\n' }, { NPM_CONFIG_USERCONFIG: userconfig }), ['npm']);
	assert.deepStrictEqual(await blocked('yarn1', { 'repo/.yarnrc': 'registry "https://npm.example.test/"\n' }), ['npm']);
	assert.deepStrictEqual(await blocked('berry', { 'repo/.yarnrc.yml': 'npmRegistryServer: "https://npm.example.test/"\n' }), ['npm']);
	assert.deepStrictEqual(await blocked('bun', { 'repo/bunfig.toml': '[install]\nregistry = "https://npm.example.test/"\n' }), ['npm']);
	const goEnv = path.join(scratch, 'private-go/go-env');
	assert.deepStrictEqual(await blocked('go', { 'go-env': 'GOPROXY=https://proxy.example.test,direct\n' }, { GOENV: goEnv }), ['go']);
	const rules = await privateRules(scratch, [], { home: scratch, env: { GOENV: goEnv } });
	write('private-go/go-env', 'GONOSUMDB=git.example.test/*\n');
	const named = await privateRules(scratch, [], { home: scratch, env: { GOENV: goEnv } });
	assert.ok(rules && skipReason(named, item('go', 'git.example.test/team/x')));
});

test('a config that cannot be read or parsed blocks its ecosystem', async () => {
	assert.deepStrictEqual(await blocked('cargo', { 'repo/.cargo/config.toml': '[source\n' }), ['cargo']);
	assert.deepStrictEqual(await blocked('bunbad', { 'repo/bunfig.toml': 'install = "open\n' }), ['npm']);
	assert.deepStrictEqual(await blocked('pipbad', { 'repo/pip.conf': 'not a setting\n' }), ['python']);
	assert.deepStrictEqual(await blocked('dir', { 'repo/.npmrc/x': '' }), ['npm']);
	write('outside-npmrc', 'fund=false\n');
	fs.mkdirSync(path.join(scratch, 'private-link/repo'), { recursive: true });
	fs.symlinkSync(path.join(scratch, 'outside-npmrc'), path.join(scratch, 'private-link/repo/.npmrc'));
	assert.deepStrictEqual(await blocked('link', {}), ['npm']);
});

test('credentials of a manifest URL are not kept', () => {
	const [dep] = parseManifest('cargo', '[dependencies]\na = { git = "https://u:secret@example.test/a" }\n');
	assert.ok(!JSON.stringify(dep).includes('secret'));
});

test('a read is bounded, of a regular file, inside the workspace', async () => {
	write('read/inside/file', 'text');
	write('read/outside', 'text');
	const within = path.join(scratch, 'read/inside');
	fs.symlinkSync(path.join(scratch, 'read/outside'), path.join(within, 'out'));
	fs.symlinkSync(path.join(within, 'file'), path.join(within, 'in'));
	assert.deepStrictEqual(await readBounded(path.join(within, 'in'), { within }), { text: 'text' });
	assert.deepStrictEqual(await readBounded(path.join(within, 'out'), { within }), { problem: 'link' });
	assert.deepStrictEqual(await readBounded(path.join(within, 'file'), { within, max: 2 }), { problem: 'large' });
	assert.deepStrictEqual(await readBounded(within), { problem: 'unreadable' });
	assert.strictEqual(await readBounded(path.join(within, 'none')), undefined);
});

test('a lockfile over the cap is said, and a registry added now does not vouch for itself', async () => {
	const repo = path.join(scratch, 'repo');
	const git = (...args) => childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
	const lock = JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0', resolved: 'https://npm.example.test/a/-/a-1.0.0.tgz' } } });
	write('repo/package.json', '{"dependencies":{}}');
	write('repo/big/package.json', '{"dependencies":{}}');
	git('init', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-qm', 'base');
	write('repo/package.json', '{"dependencies":{"a":"1.0.0"}}');
	write('repo/package-lock.json', lock);
	write('repo/.npmrc', 'registry=https://npm.example.test/\n');
	write('repo/big/package.json', '{"dependencies":{"b":"1.0.0"}}');
	write('repo/big/package-lock.json', '');
	fs.truncateSync(path.join(repo, 'big/package-lock.json'), 25 * 1024 * 1024);
	const options = { home: path.join(scratch, 'nobody'), env: {} };
	const out = await scanRepository(repo, options);
	assert.deepStrictEqual(out.problems, ['big/package-lock.json is larger than 24 MB and was not read.']);
	assert.deepStrictEqual(out.added.find(found => found.name === 'a').findings.map(found => found.kind), ['host']);
	const trusted = await scanRepository(repo, { ...options, env: { npm_config_registry: 'https://npm.example.test/' } });
	assert.deepStrictEqual(trusted.added.find(found => found.name === 'a').findings, []);
});
