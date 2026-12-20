import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const { HelperClient } = require('../lib/helper');

const fake = join(import.meta.dir, 'fake-helper.ts');
let client: any;

function make(options: Record<string, unknown> = {}) {
	client = new HelperClient({ command: async () => [process.execPath, fake], ...options });
	return client;
}

afterEach(() => client?.dispose());

test('requests share one process and answer by id, in any order', async () => {
	make();
	const [a, b] = await Promise.all([client.request('echo', { n: 1 }), client.request('ping')]);
	expect(a).toEqual({ n: 1 });
	expect(b.version).toBe(1);
	expect((await client.request('ping')).pid).toBe(b.pid);
	expect(client.starts).toBe(1);
});

test('an error answer rejects with its code and message', async () => {
	make();
	await expect(client.request('fail')).rejects.toMatchObject({ code: 'load-failed', message: 'Unable to load model.' });
});

test('progress reaches the caller before the result', async () => {
	make();
	const seen: number[] = [];
	const result = await client.request('slow', { total: 3 }, { onProgress: (progress: any) => seen.push(progress.done) });
	expect(seen).toEqual([1, 2, 3]);
	expect(result).toEqual({ done: 3 });
});

test('an aborted request sends cancel and rejects as cancelled; the process stays for the next request', async () => {
	make();
	const controller = new AbortController();
	const running = client.request('slow', { total: 1000 }, { signal: controller.signal, onProgress: () => controller.abort() });
	await expect(running).rejects.toMatchObject({ code: 'cancelled' });
	expect(client.starts).toBe(1);
	expect((await client.request('echo', { after: true })).after).toBe(true);
	expect(client.starts).toBe(1);
});

test('a request the helper does not finish after cancel kills it, and the next request starts a new process', async () => {
	make({ killAfterMs: 50 });
	const controller = new AbortController();
	const running = client.request('stuck', {}, { signal: controller.signal });
	setTimeout(() => controller.abort(), 20);
	await expect(running).rejects.toMatchObject({ code: 'cancelled' });
	expect(client.running).toBe(false);
	await client.request('ping');
	expect(client.starts).toBe(2);
});

test('a crash rejects what is pending with the last stderr line and restarts on demand', async () => {
	make();
	const first = client.request('slow', { total: 1000 }).catch((error: Error) => error);
	await expect(client.request('crash')).rejects.toMatchObject({ code: 'helper-exited' });
	expect((await first).message).toContain('fatal: something broke');
	expect((await client.request('ping')).version).toBe(1);
	expect(client.starts).toBe(2);
});

test('an idle helper exits, and a failed build is the request error', async () => {
	make({ idleMs: 30 });
	await client.request('ping');
	await Bun.sleep(300);
	expect(client.running).toBe(false);
	client.dispose();
	client = new HelperClient({ command: async () => { throw Object.assign(new Error('Xcode is not installed'), { code: 'no-xcode' }); } });
	await expect(client.request('ping')).rejects.toMatchObject({ code: 'no-xcode' });
});
