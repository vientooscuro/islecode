import { expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { vscodeSrc } from '../lib/vscode-src.ts';
import { copyFetchedBuiltin, copySharedEditorFiles, distributionBuiltins, fetchedBuiltinNames, filterBuiltinContributions, ownBuiltins, shippedBuiltins, shipsFetchedFile, treeSitterGrammars, treeSitterLanguages } from './shipped-files.ts';

test("a package ships upstream's built-in extensions and the port's", () => {
	const tmp = mkdtempSync(join(tmpdir(), 'builtins-'));
	const [upstream, port] = [join(tmp, 'upstream.json'), join(tmp, 'port.json')];
	writeFileSync(upstream, JSON.stringify({ builtInExtensions: [{ name: 'ms-vscode.js-debug' }] }));
	writeFileSync(port, JSON.stringify({ portBuiltInExtensions: [{ name: 'tombi-toml.tombi' }] }));
	expect(fetchedBuiltinNames(upstream, port, 'linux-x64')).toEqual(['ms-vscode.js-debug', 'tombi-toml.tombi']);
	expect(fetchedBuiltinNames(port, port, 'linux-x64')).toEqual(['tombi-toml.tombi']);
	rmSync(tmp, { recursive: true, force: true });
});

test('the portable built-in manifests expose only supported commands, menus and activation events', () => {
	const commands = {
		'app-log': ['clear'],
		'frame-budget': ['importFile', 'clear', 'saveBaseline', 'compare', 'clearComparison', 'exportReport'],
		'memory-graph': ['capture', 'frame', 'open'],
		'coreml-inspector': ['open', 'refreshModels', 'sortModels'],
		'xcode-coredata': ['openModel', 'newModel', 'reopenAsText', 'switchVersion', 'addVersion', 'setCurrentVersion', 'compareVersions', 'generateSubclasses'],
		'xcode-storyboard': ['reopenAsText', 'newStoryboard', 'newXib'],
	};
	for (const [name, supported] of Object.entries(commands)) {
		const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../../extensions', name, 'package.json'), 'utf8'));
		const original = structuredClone(manifest);
		expect(filterBuiltinContributions(manifest, 'darwin')).toBe(false);
		expect(manifest).toEqual(original);
		expect(filterBuiltinContributions(manifest, 'linux')).toBe(true);
		expect(filterBuiltinContributions(original, 'win32')).toBe(true);
		expect(manifest).toEqual(original);
		const ids = manifest.contributes.commands.map((item: { command: string }) => item.command);
		expect(ids.map((id: string) => id.split('.').pop())).toEqual(supported);
		for (const item of Object.values(manifest.contributes.menus).flat() as { command: string }[]) expect(ids).toContain(item.command);
		const properties = manifest.contributes.configuration?.properties ?? {};
		if (name === 'app-log') expect(properties['rscode.appLog.maxLines']).toBeDefined();
		expect(properties['rscode.frameBudget.launchArguments']).toBeUndefined();
		for (const event of manifest.activationEvents) {
			if (event.startsWith('onCommand:')) expect(ids).toContain(event.slice('onCommand:'.length));
			expect(event).not.toStartWith('workspaceContains:');
		}
	}
});

test('portable packages keep shared editor files without installing macOS tools', () => {
	const source = join(import.meta.dir, '../../extensions');
	const mac = shippedBuiltins(source, 'darwin-arm64').map(dir => basename(dir));
	const tools = ['app-state', 'ios-environment', 'metal-sandbox', 'process-metrics', 'render-compare', 'sim-camera', 'target-conditions', 'xcode', 'xcode-previews'];
	expect(mac).toEqual(expect.arrayContaining(tools));
	for (const target of ['linux-x64', 'win32-arm64']) {
		const extensions = shippedBuiltins(source, target);
		expect(extensions.map(dir => basename(dir))).toEqual(mac.filter(name => !tools.includes(name)));
		const out = mkdtempSync(join(tmpdir(), 'editors-'));
		try {
			for (const extension of extensions) copyFetchedBuiltin(extension, join(out, basename(extension)), target);
			copySharedEditorFiles(out, target);
			expect(existsSync(join(out, 'xcode/package.json'))).toBe(false);
			expect(existsSync(join(out, 'xcode/extension.js'))).toBe(false);
			expect(require(join(out, 'memory-graph/../xcode-catalogs/html')).page).toBeFunction();
			expect(require(join(out, 'xcode-catalogs/catalog-index')).indexCatalog).toBeFunction();
			expect(require(join(out, 'xcode/lib/safe')).insideWorkspace).toBeFunction();
			expect(require(join(out, 'xcode/lib/webview-page')).page).toBeFunction();
			expect(existsSync(join(out, 'schemes/webview/editor.js'))).toBe(true);
			expect(existsSync(join(out, 'xcode/webview/ui/islands.css'))).toBe(true);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}
});

test("a package ships js-debug's Windows module of its own target only", () => {
	const module = (arch: string) => `js-debug/src/win32-app-container-tokens.win32-${arch}-msvc-4ZJZ3U55.node`;
	expect([shipsFetchedFile(module('x64'), 'win32-x64'), shipsFetchedFile(module('arm64'), 'win32-x64')]).toEqual([true, false]);
	expect([shipsFetchedFile(module('x64'), 'linux-x64'), shipsFetchedFile(module('arm64'), 'darwin-arm64')]).toEqual([false, false]);
	expect([shipsFetchedFile('js-debug/src/extension.js', 'linux-x64'), shipsFetchedFile('js-debug/src/extension.js.map', 'linux-x64')]).toEqual([true, false]);
});

test('a built-in with platforms ships on those targets only', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'builtins-'));
	const [upstream, port] = [join(tmp, 'upstream.json'), join(tmp, 'port.json')];
	writeFileSync(upstream, '{}');
	writeFileSync(port, JSON.stringify({ portBuiltInExtensions: [{ name: 'a.mac', platforms: ['darwin'] }, { name: 'a.all' }] }));
	expect(fetchedBuiltinNames(upstream, port, 'darwin-x64')).toEqual(['a.mac', 'a.all']);
	expect(fetchedBuiltinNames(upstream, port, 'linux-x64')).toEqual(['a.all']);
	expect(fetchedBuiltinNames(upstream, port, 'win32-arm64')).toEqual(['a.all']);
	rmSync(tmp, { recursive: true, force: true });
});

test("a package ships the copy of SweetPad's native module its bundle loads, not the build folder", () => {
	const ships = (path: string) => shipsFetchedFile(`builtins/sweetpad.sweetpad/${path}`, 'darwin-arm64');
	expect([ships('out/lib/index.js'), ships('out/lib/sweetpad-native.darwin-universal.node')]).toEqual([true, true]);
	expect([ships('native'), ships('native/sweetpad-native.darwin-x64.node')]).toEqual([false, false]);
});

test("a package ships SweetPad's CLI with its mode bits, its relative link and its licenses", () => {
	const tmp = mkdtempSync(join(tmpdir(), 'builtins-'));
	const [source, target] = [join(tmp, 'sweetpad.sweetpad'), join(tmp, 'app/sweetpad.sweetpad')];
	for (const folder of ['cli/licenses/lzraven', 'native']) {
		mkdirSync(join(source, folder), { recursive: true });
	}
	writeFileSync(join(source, 'cli/sweetpad'), 'binary', { mode: 0o755 });
	symlinkSync('sweetpad', join(source, 'cli/sweetpad-dap'));
	writeFileSync(join(source, 'cli/licenses/lzraven/LICENSE'), 'license');
	writeFileSync(join(source, 'native/a.node'), '');
	copyFetchedBuiltin(source, target, 'darwin-arm64');
	expect(readdirSync(target)).toEqual(['cli']);
	expect(readdirSync(join(target, 'cli')).sort()).toEqual(['licenses', 'sweetpad', 'sweetpad-dap']);
	expect(statSync(join(target, 'cli/sweetpad')).mode & 0o777).toBe(0o755);
	expect([lstatSync(join(target, 'cli/sweetpad-dap')).isSymbolicLink(), readlinkSync(join(target, 'cli/sweetpad-dap'))]).toEqual([true, 'sweetpad']);
	expect(readdirSync(join(target, 'cli/licenses/lzraven'))).toEqual(['LICENSE']);
	rmSync(tmp, { recursive: true, force: true });
});

test('a package ships the grammars that color the syntax and those that find the variables, each once', () => {
	expect(treeSitterLanguages).toEqual(['css', 'typescript', 'ini', 'regex']);
	expect([...treeSitterGrammars].sort()).toEqual(['css', 'ini', 'javascript', 'python', 'regex', 'rust', 'tsx', 'typescript']);
});

test.skipIf(!existsSync(join(vscodeSrc, 'node_modules/@vscode/tree-sitter-wasm')))('every shipped grammar is in the package it comes from', () => {
	expect(treeSitterGrammars.filter(grammar => !existsSync(join(vscodeSrc, `node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-${grammar}.wasm`)))).toEqual([]);
});

test('distribution ships only reviewed local builtins offline and rejects collisions', () => {
	const root = mkdtempSync(join(tmpdir(), 'distribution-'));
	try {
		const folder = join(root, 'theme');
		mkdirSync(folder);
		writeFileSync(join(folder, 'package.json'), JSON.stringify({ publisher: 'pub', name: 'theme', mode: 'recommended' }));
		const builtin = { mode: 'builtin', folder: 'theme' };
		const rules = { test: { 'pub.theme': builtin, 'pub.other': {}, 'pub.opt': { mode: 'optional' }, 'pub.tip': { mode: 'recommended' } } };
		expect(distributionBuiltins(root, {}, [], [])).toEqual([]);
		expect(distributionBuiltins(root, rules, [], [])).toEqual([folder]);
		expect(() => distributionBuiltins(root, rules, [], ['Pub.Theme'])).toThrow();
		expect(() => distributionBuiltins(root, rules, [folder], [])).toThrow();
		mkdirSync(join(root, 'vscode-api-tests'));
		writeFileSync(join(root, 'vscode-api-tests/package.json'), JSON.stringify({ publisher: 'pub', name: 'theme' }));
		expect(() => distributionBuiltins(root, { test: { 'pub.theme': { ...builtin, folder: 'vscode-api-tests' } } }, [], [])).toThrow(/reserved/);
		expect(() => distributionBuiltins(root, { test: { 'pub.wrong': builtin } }, [], [])).toThrow();
		expect(() => distributionBuiltins(root, { ...rules, other: rules.test }, [], [])).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('the packaged product selects the offline theme even when the checkout has no distribution rules', () => {
	const root = mkdtempSync(join(tmpdir(), 'product-distribution-'));
	try {
		const product = join(root, 'product.json');
		const theme = { mode: 'builtin', folder: 'rscode-theme' };
		const extensionDistribution = { example: { 'rscode.theme': theme } };
		writeFileSync(product, JSON.stringify({ extensionDistribution }));
		expect(ownBuiltins(product, root).filter(path => path.endsWith('rscode-theme'))).toHaveLength(1);
		for (const key of ['builtInExtensions', 'portBuiltInExtensions']) {
			writeFileSync(product, JSON.stringify({ extensionDistribution, [key]: [{ name: 'rscode.theme' }] }));
			expect(() => ownBuiltins(product, root)).toThrow(/Duplicate or reserved built-in/);
		}
		writeFileSync(product, JSON.stringify({ extensionDistribution: {} }));
		expect(ownBuiltins(product, root).filter(path => path.endsWith('rscode-theme'))).toHaveLength(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
