'use strict';
// The selection of each tool on small synthetic projects, with fake tool output where a tool is asked.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { project } = require('./helpers');
const js = require('../lib/js');
const python = require('../lib/python');
const cargo = require('../lib/cargo');
const go = require('../lib/go');
const { swift, gradle, maven } = require('../lib/targets');

const json = JSON.stringify;
const words = result => result.steps.map(step => step.argv.slice(1).join(' '));

test('jest relates the changed files and names why', () => {
	const p = project({
		'package.json': json({ scripts: { test: 'jest' } }),
		'src/cart.ts': 'export const total = 1;',
		'src/cart.test.ts': "import { total } from './cart';",
		'src/other.test.ts': '',
	}, ['src/cart.ts'], { installed: ['node_modules/.bin/jest'] });
	const [step] = js.select(p).steps;
	assert.strictEqual(step.argv[0], path.join(p.root, 'node_modules/.bin/jest'));
	assert.deepStrictEqual(step.argv.slice(1), ['--findRelatedTests', './src/cart.ts', './src/cart.test.ts', '--passWithNoTests']);
	assert.deepStrictEqual(step.reasons, ['cart.test.ts imports cart.ts']);
});

test('vitest relates; a lockfile or a config means the whole suite and says why', () => {
	const files = { 'package.json': json({ devDependencies: { vitest: '1' } }), 'a.ts': '', 'vitest.config.ts': '', 'package-lock.json': '' };
	const installed = ['node_modules/.bin/vitest'];
	assert.deepStrictEqual(words(js.select(project(files, ['a.ts'], { installed }))), ['related ./a.ts --run --passWithNoTests']);
	for (const changed of ['package-lock.json', 'vitest.config.ts']) {
		const [step] = js.select(project(files, [changed], { installed })).steps;
		assert.deepStrictEqual(step.argv.slice(1), ['run', '--passWithNoTests']);
		assert.deepStrictEqual([step.whole, step.reasons], [true, [`${changed} changed`]]);
	}
});

test('a runner that is not installed is reported, never installed', () => {
	const result = js.select(project({ 'package.json': json({ scripts: { test: 'jest' } }), 'a.js': '' }, ['a.js']));
	assert.deepStrictEqual(result.steps, []);
	assert.match(result.uncovered[0], /jest is not installed/);
});

test('a workspace package takes its dependents whole', () => {
	const p = project({
		'package.json': json({ private: true }),
		'core/package.json': json({ name: 'core', scripts: { test: 'jest' } }),
		'core/i.js': '',
		'ui/package.json': json({ name: 'ui', scripts: { test: 'jest' }, dependencies: { core: '*' } }),
	}, ['core/i.js'], { installed: ['node_modules/.bin/jest'] });
	const steps = js.select(p).steps;
	assert.deepStrictEqual(steps.map(step => [step.cwd, Boolean(step.whole)]), [['core', false], ['ui', true]]);
});

test('nx and turbo decide for themselves from the base commit', () => {
	const files = { 'package.json': '{}', 'a.ts': '' };
	const nx = js.select(project({ ...files, 'nx.json': '{}' }, ['a.ts'], { installed: ['node_modules/.bin/nx'] }));
	assert.deepStrictEqual(words(nx), ['affected -t test --base=abcdef0123456789']);
	const turbo = js.select(project({ ...files, 'turbo.json': '{"tasks":{"test":{}}}' }, ['a.ts'], { installed: ['node_modules/.bin/turbo'] }));
	assert.deepStrictEqual([words(turbo), turbo.steps[0].env.TURBO_SCM_BASE], [['run test --affected'], 'abcdef0123456789']);
});

test('pytest follows relative and package imports, and what a conftest reaches', () => {
	const files = {
		'pyproject.toml': '',
		'shop/__init__.py': '',
		'shop/money.py': '',
		'shop/cart.py': 'from .money import (\n    Money,\n)\n',
		'shop/db.py': '',
		'tests/test_cart.py': 'from shop.cart import Cart',
		'tests/test_other.py': 'import os',
		'tests/api/conftest.py': 'from shop import db',
		'tests/api/test_http.py': '',
	};
	const [money] = python.select(project(files, ['shop/money.py'])).steps;
	assert.deepStrictEqual(money.argv.slice(1), ['-m', 'pytest', './tests/test_cart.py']);
	assert.deepStrictEqual(money.reasons, ['test_cart.py imports cart.py, which imports money.py']);
	assert.deepStrictEqual(python.select(project(files, ['shop/db.py'])).steps[0].argv.slice(3), ['./tests/api/test_http.py']);
	const [config] = python.select(project(files, ['pyproject.toml'])).steps;
	assert.deepStrictEqual([config.whole, config.argv.slice(1)], [true, ['-m', 'pytest']]);
	assert.deepStrictEqual(python.select(project(files, ['-shop/money.py'])).steps[0].argv.slice(3), ['./tests/test_cart.py']);
});

const metadata = root => json({
	workspace_root: root,
	packages: ['core', 'app', 'free'].map(name => ({ name, manifest_path: `${root}/${name}/Cargo.toml`, dependencies: name === 'app' ? [{ name: 'core' }] : [] })),
});
const crates = { 'Cargo.toml': '', 'core/Cargo.toml': '', 'app/Cargo.toml': '', 'free/Cargo.toml': '', 'core/src/lib.rs': '' };

test('cargo takes the changed packages and their dependents, or one test module', async () => {
	const run = async changed => words(await cargo.select(project(crates, changed, { tools: { cargo: metadata } })));
	assert.deepStrictEqual(await run(['core/src/lib.rs']), ['test --package app --package core']);
	assert.deepStrictEqual(await run(['core/tests/api.rs']), ['test --package core --test api']);
	assert.deepStrictEqual(await run(['core/src/a/tests.rs']), ['test --package core a::tests::']);
	assert.deepStrictEqual(await run(['Cargo.lock']), ['test --workspace']);
	assert.deepStrictEqual(await run(['README.md']), []);
});

test('go takes the changed package, its importers and the tests that import it', async () => {
	const list = root => [['', []], ['money', []], ['cart', ['x/money']], ['it', [], ['x/cart']], ['free', []]]
		.filter(([name]) => name)
		.map(([name, Imports, TestImports]) => JSON.stringify({ ImportPath: `x/${name}`, Dir: `${root}/${name}`, Imports, TestImports, Module: { Path: 'x' } }, null, '\t'))
		.join('\n');
	const files = { 'go.mod': 'module x', 'money/m.go': '' };
	const p = project(files, ['money/m.go'], { tools: { go: list } });
	assert.deepStrictEqual(words(await go.select(p)), ['test ./cart ./it ./money']);
	assert.strictEqual(p.calls[0].options.env.GOPROXY, 'off');
	assert.deepStrictEqual(words(await go.select(project(files, ['go.mod'], { tools: { go: list } }))), ['test ./...']);
});

test('swift runs the test targets that reach the changed target', () => {
	const manifest = `let package = Package(name: "P", targets: [
		.target(name: "Money"),
		.target(name: "Cart", dependencies: [.target(name: "Money")]),
		.testTarget(name: "CartTests", dependencies: ["Cart"]),
		.testTarget(name: "OtherTests", dependencies: []),
	])`;
	const files = { 'Package.swift': manifest, 'Sources/Money/m.swift': '' };
	assert.deepStrictEqual(words(swift(project(files, ['Sources/Money/m.swift']))), ['test --filter ^(CartTests)\\.']);
	assert.deepStrictEqual(words(swift(project(files, ['Package.swift']))), ['test']);
});

test('gradle and maven test the changed module and its dependents', () => {
	const files = { 'settings.gradle.kts': 'include(":core", ":app", ":free")', 'app/build.gradle.kts': 'implementation(project(":core"))', 'core/src/A.kt': '' };
	assert.deepStrictEqual(words(gradle(project(files, ['core/src/A.kt']))), [':app:test :core:test']);
	assert.deepStrictEqual(words(gradle(project(files, ['settings.gradle.kts']))), ['test']);
	const poms = {
		'pom.xml': '<project><modules><module>core</module><module>app</module></modules></project>',
		'core/pom.xml': '<project><parent><artifactId>p</artifactId></parent><artifactId>core</artifactId></project>',
		'app/pom.xml': '<project><artifactId>app</artifactId><dependencies><dependency><artifactId>core</artifactId></dependency></dependencies></project>',
	};
	assert.deepStrictEqual(words(maven(project(poms, ['core/src/main/A.java']))), ['-pl app,core -am test']);
});
