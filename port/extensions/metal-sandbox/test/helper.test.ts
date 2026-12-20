import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { HelperClient } = require('../lib/helper-client');
const { cacheKey, buildArgs, ensureHelper, DEPLOYMENT } = require('../lib/helper-build');

const fake = path.join(import.meta.dir, 'fixtures/fake-helper.js');
const client = (env: Record<string, string> = {}) => new HelperClient({ path: fake, spawn: (_: string, __: string[], options: any) => spawn(process.execPath, [fake], { ...options, env: { ...process.env, ...env } }) });

test('requests and replies are matched by id; one process serves them all', async () => {
	const helper = client();
	expect(await helper.start()).toBe('Fake GPU');
	const pid = helper.child.pid;
	const [slow, fast] = await Promise.all([helper.request({ op: 'run', delay: 60, tag: 'slow' }), helper.request({ op: 'run', tag: 'fast' })]);
	expect(slow.echo.tag).toBe('slow');
	expect(fast.echo.tag).toBe('fast');
	expect(helper.child.pid).toBe(pid);
	helper.dispose();
	await expect(helper.request({ op: 'run' })).rejects.toThrow('closed');
});

test('an aborted request rejects at once and tells the helper to cancel it; its late reply is dropped', async () => {
	const helper = client();
	await helper.start();
	const controller = new AbortController();
	const first = helper.request({ op: 'run', delay: 200 }, { signal: controller.signal });
	await Bun.sleep(30);
	controller.abort();
	await expect(first).rejects.toMatchObject({ name: 'AbortError' });
	const next = await helper.request({ op: 'run' });
	expect(next.cancelledSoFar).toEqual([1]);
	expect(helper.pending.size).toBe(0);
	helper.dispose();
});

test('a crash rejects what is pending with the last stderr line, and the next request starts a new process', async () => {
	const helper = client();
	await helper.start();
	const pid = helper.child.pid;
	const outcome = (promise: Promise<unknown>) => promise.then(() => 'resolved', (error: Error) => error.message);
	const pending = outcome(helper.request({ op: 'run', delay: 500 }));
	expect(await outcome(helper.request({ op: 'crash' }))).toBe('The sandbox helper stopped (exit 3): fatal: out of memory');
	expect(await pending).toContain('exit 3');
	const again = await helper.request({ op: 'run', tag: 'again' });
	expect(again.echo.tag).toBe('again');
	expect(helper.child.pid).not.toBe(pid);
	helper.dispose();
});

test('a helper that cannot start reports why', async () => {
	const helper = client({ FAKE_HELPER_FAIL: '1' });
	await expect(helper.request({ op: 'run' })).rejects.toThrow('no Metal device');
	helper.dispose();
});

test('the build cache key changes with Xcode, the SDK, the architecture and every source', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metal-sandbox-key-'));
	const file = path.join(dir, 'A.swift');
	fs.writeFileSync(file, 'one');
	const base = { files: [file], xcodeBuild: 'Xcode 27.2\nBuild version 27B52', sdkVersion: '27.2', arch: 'arm64' };
	const key = await cacheKey(base);
	expect(key).toMatch(/^[0-9a-f]{16}$/);
	expect(await cacheKey(base)).toBe(key);
	expect(await cacheKey({ ...base, xcodeBuild: 'Xcode 27.3\nBuild version 27C10' })).not.toBe(key);
	expect(await cacheKey({ ...base, sdkVersion: '27.3' })).not.toBe(key);
	expect(await cacheKey({ ...base, arch: 'x86_64' })).not.toBe(key);
	fs.writeFileSync(file, 'two');
	expect(await cacheKey(base)).not.toBe(key);
	fs.rmSync(dir, { recursive: true });
	expect(buildArgs({ files: ['/h/A.swift'], out: '/o/H', arch: 'arm64' })).toEqual(['--sdk', 'macosx', 'swiftc', '-O', '-target', `arm64-apple-macos${DEPLOYMENT}`, '-module-name', 'MetalSandboxHelper', '-o', '/o/H', '/h/A.swift']);
});

test('the helper is built once per key, concurrent callers share the build, older builds go, a failure names the error', async () => {
	const sources = fs.mkdtempSync(path.join(os.tmpdir(), 'metal-sandbox-src-'));
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'metal-sandbox-store-'));
	fs.writeFileSync(path.join(sources, 'main.swift'), 'v1');
	let builds = 0;
	let onBuild = 0;
	const run = async (file: string, args: string[]) => {
		if (file === 'xcodebuild') return { code: 0, stdout: 'Xcode 27.2\nBuild version 27B52\n', stderr: '' };
		if (args.includes('--show-sdk-version')) return { code: 0, stdout: '27.2\n', stderr: '' };
		if (args.includes('swiftc')) {
			builds++;
			await Bun.sleep(20);
			fs.writeFileSync(args[args.indexOf('-o') + 1], 'binary');
			return { code: 0, stdout: '', stderr: '' };
		}
		return { code: 1, stdout: '', stderr: '' };
	};
	const options = { helperDir: sources, storageDir: storage, run, onBuild: () => onBuild++ };
	const [a, b] = await Promise.all([ensureHelper(options), ensureHelper(options)]);
	expect(a).toBe(b);
	expect(builds).toBe(1);
	expect(onBuild).toBe(1);
	expect(await ensureHelper(options)).toBe(a);
	expect(builds).toBe(1);
	fs.writeFileSync(path.join(sources, 'main.swift'), 'v2');
	const second = await ensureHelper(options);
	expect(second).not.toBe(a);
	expect(fs.readdirSync(path.join(storage, 'helper'))).toEqual([path.basename(path.dirname(second))]);
	fs.writeFileSync(path.join(sources, 'main.swift'), 'v3');
	const failing = async (file: string, args: string[]) => (args.includes('swiftc') ? { code: 1, stdout: '', stderr: 'Sandbox.swift:3:1: error: nope\n' } : run(file, args));
	await expect(ensureHelper({ ...options, run: failing })).rejects.toThrow('error: nope');
	expect(fs.readdirSync(path.join(storage, 'helper')).some(name => name.includes('.tmp-'))).toBe(false);
	const noXcode = async () => ({ code: 1, stdout: '', stderr: 'xcode-select: error' });
	await expect(ensureHelper({ ...options, run: noXcode })).rejects.toThrow('Xcode is not installed');
	fs.rmSync(sources, { recursive: true });
	fs.rmSync(storage, { recursive: true });
});
