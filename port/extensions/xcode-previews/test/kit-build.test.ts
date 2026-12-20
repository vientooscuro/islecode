import { beforeAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { cacheKey, objectiveCArgs, linkArgs, ensureKit } = require('../lib/kit-build');

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

test('the key changes with Xcode, SDK and source', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-'));
	const file = path.join(dir, 'A.swift');
	fs.writeFileSync(file, 'one');
	const a = await cacheKey({ files: [file], xcodeBuild: '27C47', sdkVersion: '27.3' });
	expect(await cacheKey({ files: [file], xcodeBuild: '27C47', sdkVersion: '27.3' })).toBe(a);
	expect(await cacheKey({ files: [file], xcodeBuild: '27C48', sdkVersion: '27.3' })).not.toBe(a);
	fs.writeFileSync(file, 'two');
	expect(await cacheKey({ files: [file], xcodeBuild: '27C47', sdkVersion: '27.3' })).not.toBe(a);
	fs.rmSync(dir, { recursive: true });
});

test('compile arguments are arrays for the simulator only', () => {
	expect(objectiveCArgs({ sdk: '/sdk', file: '/k/T.m', out: '/o/T.o', arch: 'arm64' }).slice(0, 3)).toEqual(['clang', '-target', 'arm64-apple-ios17.0-simulator']);
	const link = linkArgs({ sdk: '/sdk', header: '/k/Bridge.h', objects: ['/o/T.o'], swiftFiles: ['/k/A.swift'], out: '/o/K.dylib' });
	expect(link).toContain('@rpath/RSPreviewKit.dylib');
	const intel = { sdk: '/sdk', header: '/k/Bridge.h', objects: [], swiftFiles: [], file: '/k/T.m', out: '/o/K.dylib', arch: 'x86_64' };
	for (const args of [objectiveCArgs(intel), linkArgs(intel)]) expect(args).toContain('x86_64-apple-ios17.0-simulator');
	expect(link.slice(-2)).toEqual(['/o/T.o', '/k/A.swift']);
});

test('the kit is built once per key and a failure names the compiler error', async () => {
	const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-'));
	const store = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
	fs.writeFileSync(path.join(kit, 'A.swift'), 'x');
	fs.writeFileSync(path.join(kit, 'Bridge.h'), '');
	const calls: string[][] = [];
	const run = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		if (file === 'xcodebuild') return { code: 0, stdout: 'Xcode 27.3\nBuild version 27C47\n', stderr: '' };
		if (args.includes('--show-sdk-path')) return { code: 0, stdout: '/sdk\n', stderr: '' };
		if (args.includes('--show-sdk-version')) return { code: 0, stdout: '27.3\n', stderr: '' };
		if (args.includes('swiftc')) {
			fs.writeFileSync(args[args.indexOf('-o') + 1], 'dylib');
			return { code: 0, stdout: '', stderr: '' };
		}
		return { code: 0, stdout: '', stderr: '' };
	};
	const first = await ensureKit({ kitDir: kit, storageDir: store, run });
	expect(fs.existsSync(first)).toBe(true);
	const count = calls.length;
	expect(await ensureKit({ kitDir: kit, storageDir: store, run })).toBe(first);
	expect(calls.slice(count).every(call => !call.includes('swiftc'))).toBe(true);
	fs.writeFileSync(path.join(kit, 'A.swift'), 'y');
	const failing = async (file: string, args: string[]) => (args.includes('swiftc') ? { code: 1, stdout: '', stderr: 'A.swift:1:1: error: nope\n' } : run(file, args));
	await expect(ensureKit({ kitDir: kit, storageDir: store, run: failing })).rejects.toThrow('error: nope');
	expect(fs.readdirSync(path.join(store, 'kit')).some(name => name.includes('.tmp-'))).toBe(false);
});
