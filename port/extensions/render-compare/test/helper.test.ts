import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { HelperClient, CancelledError } = require('../lib/helper');
const { ensureHelper, compileArgs, ARCH } = require('../lib/helper-build');

const clients: any[] = [];
afterEach(() => clients.splice(0).forEach(client => client.dispose()));

async function fake() {
	const client = new HelperClient({ command: process.execPath, args: [join(import.meta.dir, 'fake-helper.js')] });
	clients.push(client);
	await client.start();
	return client;
}

test('requests and answers match by id, also out of order, and a long line arrives whole', async () => {
	const client = await fake();
	const slow = client.request('slow', { frames: 3 });
	const [echo, big] = await Promise.all([client.request('echo', { value: 'a' }), client.request('big')]);
	expect(echo).toEqual({ echo: 'a' });
	expect(big.png.length).toBe(2 * 1024 * 1024);
	expect(await slow).toEqual({ frames: 3 });
	await expect(client.request('fail')).rejects.toThrow('b.png is not a picture ImageIO can decode.');
});

test('progress reaches its request, and an abort sends a cancel and stops the work', async () => {
	const client = await fake();
	const seen: number[] = [];
	const controller = new AbortController();
	const running = client.request('slow', { frames: 1000 }, {
		signal: controller.signal,
		onProgress: (progress: any) => {
			seen.push(progress.frame);
			if (progress.frame === 4) controller.abort();
		},
	});
	await expect(running).rejects.toBeInstanceOf(CancelledError);
	expect(seen).toEqual([0, 1, 2, 3, 4]);
	await new Promise(resolve => setTimeout(resolve, 50));
	// The helper stopped: no progress after the abort, and it still answers.
	expect(seen).toHaveLength(5);
	expect(client.busy).toBe(false);
	expect(await client.request('echo', { value: 1 })).toEqual({ echo: 1 });
	await expect(client.request('echo', {}, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(CancelledError);
});

test('a helper that stops fails its open requests with its last error line', async () => {
	let exited: Error | undefined;
	const client = new HelperClient({ command: process.execPath, args: [join(import.meta.dir, 'fake-helper.js')], onExit: (error: Error) => void (exited = error) });
	clients.push(client);
	await client.start();
	const pending = client.request('slow', { frames: 100000 }).catch((error: Error) => error);
	await expect(client.request('exit')).rejects.toThrow('The Render Compare helper stopped (exit code 3): helper: fatal error');
	expect((await pending).message).toContain('exit code 3');
	expect(exited?.message).toContain('exit code 3');
	await expect(client.request('echo')).rejects.toThrow('not running');
	const missing = new HelperClient({ command: join(tmpdir(), 'no-such-helper') });
	await expect(missing.start()).rejects.toThrow();
});

test('the helper is built once per compiler and source version into global storage, and an old build is removed', async () => {
	const root = mkdtempSync(join(tmpdir(), 'render-compare-build-'));
	try {
		const sources = join(root, 'helper');
		mkdirSync(sources);
		writeFileSync(join(sources, 'main.swift'), 'print(1)\n');
		writeFileSync(join(sources, 'notes.txt'), 'not a source\n');
		const calls: string[][] = [];
		const run = async (file: string, args: string[]) => {
			calls.push([file, ...args]);
			if (args[0] === 'swiftc' && args[1] === '--version') return { code: 0, stdout: 'Swift version 6.3\n', stderr: '' };
			const out = args[args.indexOf('-o') + 1];
			writeFileSync(out, 'binary');
			return { code: 0, stdout: '', stderr: '' };
		};
		const storageDir = join(root, 'storage');
		const first = await ensureHelper({ sourceDir: sources, storageDir, run });
		expect(first).toMatch(/storage\/helper\/[0-9a-f]{16}\/render-compare-helper$/);
		expect(existsSync(first)).toBe(true);
		expect(calls[1]).toEqual(['xcrun', ...compileArgs({ files: [join(sources, 'main.swift')], out: calls[1][calls[1].indexOf('-o') + 1] })]);
		expect(calls[1]).toContain(`${ARCH}-apple-macos13.0`);
		expect(await ensureHelper({ sourceDir: sources, storageDir, run })).toBe(first);
		expect(calls.filter(call => call[1] === 'swiftc' && call[2] === '-O')).toHaveLength(1);
		writeFileSync(join(sources, 'main.swift'), 'print(2)\n');
		const second = await ensureHelper({ sourceDir: sources, storageDir, run });
		expect(second).not.toBe(first);
		expect(readdirSync(join(storageDir, 'helper'))).toHaveLength(1);
		const failing = async (file: string, args: string[]) => (args[1] === '--version' ? { code: 0, stdout: 'Swift version 6.4', stderr: '' } : { code: 1, stdout: '', stderr: 'warning: x\nmain.swift:1:1: error: cannot find foo\n' });
		await expect(ensureHelper({ sourceDir: sources, storageDir, run: failing })).rejects.toThrow('The Render Compare helper did not compile: main.swift:1:1: error: cannot find foo');
		const noXcode = async () => ({ code: 1, stdout: '', stderr: 'xcrun: error' });
		await expect(ensureHelper({ sourceDir: sources, storageDir, run: noXcode })).rejects.toThrow('Render Compare needs Xcode');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
