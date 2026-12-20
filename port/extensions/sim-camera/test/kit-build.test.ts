import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { cacheKey, compileArgs, ensureKit, sources, PRODUCT } = require('../lib/kit-build');

const kitDir = path.join(import.meta.dir, '..', 'kit');

test('the cache key changes with Xcode, the SDK and every source file', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-kit-'));
	const file = path.join(dir, 'A.m');
	fs.writeFileSync(file, 'one');
	const key = await cacheKey({ files: [file], xcodeBuild: '27B52', sdkVersion: '27.2' });
	expect(await cacheKey({ files: [file], xcodeBuild: '27B52', sdkVersion: '27.2' })).toBe(key);
	expect(await cacheKey({ files: [file], xcodeBuild: '27C10', sdkVersion: '27.2' })).not.toBe(key);
	expect(await cacheKey({ files: [file], xcodeBuild: '27B52', sdkVersion: '27.3' })).not.toBe(key);
	fs.writeFileSync(file, 'two');
	expect(await cacheKey({ files: [file], xcodeBuild: '27B52', sdkVersion: '27.2' })).not.toBe(key);
	fs.rmSync(dir, { recursive: true });
});

test('the build plan compiles every kit source for both simulator architectures and nothing else', async () => {
	const files = await sources(kitDir);
	expect(files.map((file: string) => path.basename(file))).toEqual(['Devices.m', 'Engine.m', 'Photo.m', 'Runtime.m', 'Session.m', 'SimCamera.h']);
	const args = compileArgs({ sdk: '/sdk', files, out: '/o/K.dylib' });
	expect(args.slice(0, 3)).toEqual(['--sdk', 'iphonesimulator', 'clang']);
	expect(args).toContain('-mios-simulator-version-min=15.0');
	expect(args.filter((arg: string, index: number) => args[index - 1] === '-arch')).toEqual(['arm64', 'x86_64']);
	expect(args.join(' ')).not.toMatch(/iphoneos(?!-)|-target/);
	expect(args.slice(args.indexOf('-o'), args.indexOf('-o') + 2)).toEqual(['-o', '/o/K.dylib']);
	expect(args.filter((arg: string) => arg.endsWith('.m') || arg.endsWith('.h'))).toEqual(files.filter((file: string) => file.endsWith('.m')));
});

test('the library refuses to compile for a device', () => {
	const header = fs.readFileSync(path.join(kitDir, 'SimCamera.h'), 'utf8');
	expect(header).toMatch(/#if !TARGET_OS_SIMULATOR\n#error/);
	for (const file of fs.readdirSync(kitDir).filter(name => name.endsWith('.m'))) {
		expect(fs.readFileSync(path.join(kitDir, file), 'utf8')).toContain('#import "SimCamera.h"');
	}
});

test('the library is built once per key, signed, and a failure names the compiler error', async () => {
	const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-kit-'));
	const store = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-store-'));
	fs.writeFileSync(path.join(kit, 'A.m'), 'x');
	fs.writeFileSync(path.join(kit, 'A.h'), '');
	const calls: string[][] = [];
	const run = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		if (file === 'xcodebuild') return { code: 0, stdout: 'Xcode 27.2\nBuild version 27B52\n', stderr: '' };
		if (args.includes('--show-sdk-path')) return { code: 0, stdout: '/sdk\n', stderr: '' };
		if (args.includes('--show-sdk-version')) return { code: 0, stdout: '27.2\n', stderr: '' };
		if (args.includes('clang')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'dylib');
		return { code: 0, stdout: '', stderr: '' };
	};
	const first = await ensureKit({ kitDir: kit, storageDir: store, run });
	expect(path.basename(first)).toBe(PRODUCT);
	expect(fs.existsSync(first)).toBe(true);
	expect(calls.some(call => call[0] === 'codesign' && call.includes(first.replace(path.basename(path.dirname(first)), path.basename(path.dirname(first)) + `.tmp-${process.pid}`)))).toBe(true);
	const count = calls.length;
	expect(await ensureKit({ kitDir: kit, storageDir: store, run })).toBe(first);
	expect(calls.slice(count).some(call => call.includes('clang'))).toBe(false);
	fs.writeFileSync(path.join(kit, 'A.m'), 'y');
	const failing = async (file: string, args: string[]) => (args.includes('clang') ? { code: 1, stdout: '', stderr: 'A.m:1:1: error: nope\n' } : run(file, args));
	await expect(ensureKit({ kitDir: kit, storageDir: store, run: failing })).rejects.toThrow('error: nope');
	expect(fs.readdirSync(path.join(store, 'kit')).some(name => name.includes('.tmp-'))).toBe(false);
	const noXcode = async () => ({ code: 1, stdout: '', stderr: 'xcode-select: error' });
	await expect(ensureKit({ kitDir: kit, storageDir: store, run: noXcode })).rejects.toThrow('Xcode with the iOS Simulator SDK');
	fs.rmSync(kit, { recursive: true });
	fs.rmSync(store, { recursive: true });
});
