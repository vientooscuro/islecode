import { beforeAll, expect, test } from 'bun:test';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns, though the child is reaped with exit
// code 0 (about 3 of 100 runs); plain Bun, which runs the extension host, always does (0 of 500). Spend that first child.
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});
const { capture, run, LineSplitter } = require('../lib/exec');

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test('arguments are data: no shell expansion', async () => {
	const result = await capture('/bin/echo', ['a b', '$HOME', ';id']);
	expect(result.stdout).toBe('a b $HOME ;id\n');
	expect(result.code).toBe(0);
});

test('captured output is bounded', async () => {
	const result = await capture('/usr/bin/head', ['-c', '100000', '/dev/zero'], { maxBytes: 1000 });
	expect(result.stdout.length).toBe(1000);
	expect(result.truncated).toBe(true);
});

test('a missing executable rejects', async () => {
	await expect(capture('/nonexistent/tool', [])).rejects.toThrow();
});

test('abort kills the whole process tree', async () => {
	const controller = new AbortController();
	let pid = 0;
	const done = run('/bin/sh', ['-c', 'sleep 60 & echo $!; wait'], {
		signal: controller.signal,
		graceMs: 200,
		onStdout: (line: string) => {
			pid = Number(line);
			controller.abort();
		},
	});
	const result = await done;
	expect(result.aborted).toBe(true);
	expect(pid).toBeGreaterThan(0);
	await Bun.sleep(50);
	expect(alive(pid)).toBe(false);
});

test('an already aborted signal never starts the process', async () => {
	const result = await run('/bin/sh', ['-c', 'exit 3'], { signal: AbortSignal.abort() });
	expect(result.aborted).toBe(true);
	expect(result.code).toBe(null);
});

test('stopSignal SIGINT lets the tool finish', async () => {
	const controller = new AbortController();
	const lines: string[] = [];
	const result = await run('/bin/sh', ['-c', 'trap "echo finished; exit 0" INT; echo ready; while true; do sleep 0.1; done'], {
		signal: controller.signal,
		stopSignal: 'SIGINT',
		graceMs: 3000,
		onStdout: (line: string) => {
			lines.push(line);
			if (line === 'ready') controller.abort();
		},
	});
	expect(lines).toContain('finished');
	expect(result.aborted).toBe(true);
});

test('line splitter joins chunks and caps a line', () => {
	const lines: string[] = [];
	const splitter = new LineSplitter((line: string) => lines.push(line), 5);
	splitter.push(Buffer.from('ab'));
	splitter.push(Buffer.from('c\nde'));
	splitter.push(Buffer.from('f\r\n0123456789\nlast'));
	splitter.flush();
	expect(lines).toEqual(['abc', 'def', '01234', 'last']);
});

test('output written after the exit is kept while it still comes', async () => {
	const result = await capture('/bin/sh', ['-c', '(sleep 0.6; echo late) & echo first']);
	expect(result.stdout).toBe('first\nlate\n');
});

test('a background process that holds the pipes does not hold the result', async () => {
	const started = performance.now();
	const result = await capture('/bin/sh', ['-c', 'sleep 6 & echo first']);
	expect(result.stdout).toBe('first\n');
	expect(performance.now() - started).toBeLessThan(4000);
});
