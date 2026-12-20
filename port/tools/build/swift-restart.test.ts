import { beforeAll, expect, test } from 'bun:test';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns (port/extensions/xcode/test/exec.test.ts).
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});
const { oneAtATime, withOneRestart } = require('./swift-restart.js');

/** A restart that ends when the test says so. `log` has the order of everything. */
function server() {
	const log: string[] = [];
	const ends: ((error?: Error) => void)[] = [];
	let runs = 0;
	const restart = () => new Promise<void>((resolve, reject) => {
		const run = ++runs;
		log.push(`start ${run}`);
		ends.push(error => {
			log.push(`${error ? 'fail' : 'end'} ${run}`);
			error ? reject(error) : resolve();
		});
	});
	const call = oneAtATime(restart, { list: async () => [7], gone: async (pids: number[]) => { log.push(`gone ${pids}`); } });
	const end = async (error?: Error) => {
		await Bun.sleep(0);
		ends.shift()!(error);
		await Bun.sleep(0);
	};
	return { log, call, end };
}

test('restarts never overlap, and the calls during one share one more after it', async () => {
	const { log, call, end } = server();
	const calls = [call(), call(), call(), call()];
	await end();
	expect(log).toEqual(['start 1', 'end 1', 'start 2']);
	// A call during the shared run asks for another one: what it wants loaded may be newer than that run.
	calls.push(call());
	await end();
	await end();
	await Promise.all(calls);
	expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
	const alone = call();
	await end();
	await alone;
	expect(log.slice(6)).toEqual(['start 4', 'end 4']);
});

test('a restart whose server does not stop is done once more, after the old server is gone', async () => {
	const { log, call, end } = server();
	const restarted = call();
	await end(new Error('Stopping the server timed out'));
	expect(log).toEqual(['start 1', 'fail 1', 'gone 7', 'start 2']);
	await end();
	await restarted;
});

test('the second failure reaches its callers, and the next call starts afresh', async () => {
	const { log, call, end } = server();
	const first = call().catch((error: Error) => error.message), second = call();
	await end(new Error('one'));
	await end(new Error('two'));
	expect(await first).toBe('two');
	await end();
	await second;
	expect(log).toEqual(['start 1', 'fail 1', 'gone 7', 'start 2', 'fail 2', 'start 3', 'end 3']);
});

test('only the restart command is wrapped', async () => {
	const registered = new Map<string, unknown>();
	const commands = { registerCommand: (id: string, handler: unknown) => (registered.set(id, handler), 'disposable'), executeCommand: () => 'executed' };
	const own = withOneRestart(commands);
	const other = () => { };
	expect([own.registerCommand('swift.run', other), own.registerCommand('swift.restartLSPServer', other), own.executeCommand()]).toEqual(['disposable', 'disposable', 'executed']);
	expect([registered.get('swift.run') === other, registered.get('swift.restartLSPServer') === other]).toEqual([true, false]);
});

test.skipIf(process.platform !== 'darwin')('the old server is a child process, and the wait for it ends with it', async () => {
	// Its arguments name it, as a wrapper script's or xcrun's would.
	const child = require('node:child_process').spawn('/bin/sh', ['-c', 'sleep 0.3; exit 0', 'sourcekit-lsp']);
	const exited = new Promise(resolve => child.on('exit', resolve));
	let alive = true;
	exited.then(() => alive = false);
	const seen: boolean[] = [];
	await oneAtATime(async () => {
		seen.push(alive);
		if (seen.length === 1) {
			throw new Error('Stopping the server timed out');
		}
	})();
	expect(seen).toEqual([true, false]);
});
