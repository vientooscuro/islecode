import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { cacheKey, compileArgs, ensureHelper } = require('../lib/helper-build');
const { CompileCache } = require('../lib/compile-cache');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coreml-build-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

test('the helper key changes with Xcode, the SDK, the architecture and the sources', async () => {
	const file = path.join(tmp, 'A.swift');
	fs.writeFileSync(file, 'one');
	const base = { files: [file], xcodeBuild: 'Xcode 27.2\nBuild version 27B52', sdkVersion: '27.2' };
	const a = await cacheKey(base);
	expect(await cacheKey(base)).toBe(a);
	expect(await cacheKey({ ...base, xcodeBuild: 'Xcode 27.3' })).not.toBe(a);
	expect(await cacheKey({ ...base, sdkVersion: '27.3' })).not.toBe(a);
	expect(await cacheKey({ ...base, arch: 'x86_64' })).not.toBe(a);
	fs.writeFileSync(file, 'two');
	expect(await cacheKey(base)).not.toBe(a);
	expect(compileArgs({ files: ['/h/main.swift'], out: '/o/bin', arch: 'arm64' })).toEqual(['--sdk', 'macosx', 'swiftc', '-O', '-swift-version', '5', '-target', 'arm64-apple-macos13.0', '-module-name', 'CoreMLInspectorHelper', '-o', '/o/bin', '/h/main.swift']);
});

test('the helper is built once per key, an old build is removed and a compiler error is the message', async () => {
	const helper = fs.mkdtempSync(path.join(tmp, 'helper-'));
	const store = fs.mkdtempSync(path.join(tmp, 'store-'));
	fs.writeFileSync(path.join(helper, 'main.swift'), 'x');
	fs.writeFileSync(path.join(helper, 'README.md'), 'not a source');
	const calls: string[][] = [];
	let builds = 0;
	const run = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		if (file === 'xcodebuild') return ok('Xcode 27.2\nBuild version 27B52\n');
		if (args.includes('--show-sdk-version')) return ok('27.2\n');
		if (args.includes('swiftc')) {
			builds++;
			expect(args.filter(arg => arg.endsWith('.swift'))).toEqual([path.join(helper, 'main.swift')]);
			fs.writeFileSync(args[args.indexOf('-o') + 1], 'binary');
		}
		return ok();
	};
	let announced = 0;
	const first = await ensureHelper({ helperDir: helper, storageDir: store, run, onBuild: () => announced++ });
	expect(fs.readFileSync(first, 'utf8')).toBe('binary');
	expect(await ensureHelper({ helperDir: helper, storageDir: store, run })).toBe(first);
	expect([builds, announced]).toEqual([1, 1]);
	expect(calls.some(call => call[0] === 'codesign')).toBe(true);
	fs.writeFileSync(path.join(helper, 'main.swift'), 'y');
	const second = await ensureHelper({ helperDir: helper, storageDir: store, run });
	expect(second).not.toBe(first);
	expect(fs.readdirSync(path.join(store, 'helper'))).toEqual([path.basename(path.dirname(second))]);
	fs.writeFileSync(path.join(helper, 'main.swift'), 'z');
	const failing = async (file: string, args: string[]) => (args.includes('swiftc') ? { code: 1, stdout: '', stderr: 'main.swift:1:1: error: cannot find x\n' } : run(file, args));
	await expect(ensureHelper({ helperDir: helper, storageDir: store, run: failing })).rejects.toThrow('error: cannot find x');
	expect(fs.readdirSync(path.join(store, 'helper')).some(name => name.includes('.tmp-'))).toBe(false);
	const noXcode = async () => ({ code: 1, stdout: '', stderr: 'xcode-select: error' });
	await expect(ensureHelper({ helperDir: helper, storageDir: store, run: noXcode })).rejects.toMatchObject({ code: 'no-xcode' });
});

test('a model compiles once per content hash; a compiled model is used in place; the oldest copies are pruned', async () => {
	const dir = path.join(tmp, 'compiled');
	let compiles = 0;
	const run = async (_: string, args: string[]) => {
		compiles++;
		const [, , source, out] = args;
		const name = path.basename(source).replace(/\.(mlmodel|mlpackage)$/, '.mlmodelc');
		fs.mkdirSync(path.join(out, name), { recursive: true });
		fs.writeFileSync(path.join(out, name, 'coremldata.bin'), Buffer.alloc(100));
		return ok();
	};
	const hash = async (file: string) => `hash-of-${path.basename(file)}`;
	const cache = new CompileCache({ dir, run, hash, maxEntries: 2 });
	expect(await cache.compiled({ kind: 'mlmodelc', root: '/m/A.mlmodelc' })).toBe('/m/A.mlmodelc');
	const a = await cache.compiled({ kind: 'mlmodel', root: '/m/A.mlmodel' });
	expect(a).toBe(path.join(dir, 'hash-of-A.mlmodel', 'A.mlmodelc'));
	const [again, same] = await Promise.all([cache.compiled({ kind: 'mlmodel', root: '/m/A.mlmodel' }), cache.compiled({ kind: 'mlmodel', root: '/m/A.mlmodel' })]);
	expect([again, same, compiles]).toEqual([a, a, 1]);
	await Bun.sleep(20);
	await cache.compiled({ kind: 'mlpackage', root: '/m/B.mlpackage' });
	await Bun.sleep(20);
	await cache.compiled({ kind: 'mlmodel', root: '/m/C.mlmodel' });
	expect(fs.readdirSync(dir).sort()).toEqual(['hash-of-B.mlpackage', 'hash-of-C.mlmodel']);
	expect(compiles).toBe(3);
	const failing = new CompileCache({ dir, run: async () => ({ code: 1, stdout: '', stderr: 'coremlcompiler: error: unknown layer type\n' }), hash });
	await expect(failing.compiled({ kind: 'mlmodel', root: '/m/D.mlmodel' })).rejects.toMatchObject({ code: 'compile-failed', message: 'coremlcompiler could not compile the model: coremlcompiler: error: unknown layer type' });
	expect(fs.readdirSync(dir).some(name => name.includes('.tmp-'))).toBe(false);
	const smallBudget = new CompileCache({ dir, run, hash, maxBytes: 150 });
	await smallBudget.compiled({ kind: 'mlmodel', root: '/m/E.mlmodel' });
	expect(fs.readdirSync(dir)).toEqual(['hash-of-E.mlmodel']);
	await smallBudget.clear();
	expect(fs.existsSync(dir)).toBe(false);
});
