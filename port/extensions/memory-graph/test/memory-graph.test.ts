import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { fstatSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
const { readSnapshot, LIMITS } = require('../lib/snapshot');
const { TREE_LIMIT } = require('../lib/apple');

const header = 'A reference tree\n    4 (32K) << TOTAL >>\n';
const tree = header +
	"      4 (32K) SecretApp __DATA __data: 'userName[]'\n" +
	"      + 3 (28K) /Users/private/secret + 12 0x999 --> 16 bytes into VM: Untagged  0x1000-0x8000 [V=28K] rw-/rw- /private/path\n" +
	"      + ! 2 (64 bytes) <Fixture.Node 0x22> [32]\n" +
	"      + ! : 1 (32 bytes) 0x33 [32]\n" +
	"      + 1 (4.00K) <NSString 0x44> [4096] 'private name'\n";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), 'memory-graph-test-'));
	const file = join(dir, 'private.memgraph');
	writeFileSync(file, 'stub');
	return { file, close: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeTask(run: (child: any) => void, mode = '-referenceTree', debugExit = 0) {
	const child: any = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
	child.kill = mock(() => { queueMicrotask(() => child.emit('close', null)); return true; });
	const spawn = mock((_: string, args: string[], options: any) => {
		if (mode === '-referenceTree' && args.includes('-debug')) {
			const first = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
			queueMicrotask(() => first.emit('close', debugExit));
			return first;
		}
		expect(fstatSync(options.stdio[3]).isFile()).toBe(true);
		queueMicrotask(() => run(child));
		return child;
	});
	return { spawn, child };
}

test('the tool sees only the checked file descriptor and the page gets no file names, descriptions or diagnostics', async () => {
	const { file, close } = fixture();
	const { spawn } = fakeTask(child => {
		child.stderr.write('Private User /Users/private/');
		child.stdout.write(tree.slice(0, 103));
		child.stdout.end(tree.slice(103));
		child.emit('close', 1);
	});
	try {
		const model = await readSnapshot(file, new AbortController().signal, spawn);
		expect(spawn.mock.calls[0][1]).toEqual(['-noContent', '-nostacks', '-nosources', '-quiet', '-debug', '/dev/fd/3']);
		const [tool, args, options] = spawn.mock.calls[1];
		expect(tool).toBe('/usr/bin/leaks');
		expect(args).toEqual(['-noContent', '-nostacks', '-nosources', '-quiet', '-referenceTree', '/dev/fd/3']);
		expect(options.cwd).toBe('/');
		expect(options.env).toEqual({ LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin' });
		expect(model.partial).toBe(false);
		expect(model.edges.map((e: any) => [e.from, e.to])).toEqual([[0, 1], [1, 2], [2, 3], [0, 4]]);
		expect(model.nodes.map((n: any) => [n.parent, n.type, n.address, n.size])).toEqual([
			[-1, 'Global References', undefined, undefined], [0, 'VM Region', '0x1000', 28672],
			[1, 'Fixture.Node', '0x22', 32], [2, 'Allocation', '0x33', 32], [0, 'NSString', '0x44', 4096],
		]);
		expect(JSON.stringify(model)).not.toMatch(/private|secret|username|0x999|Users|\//i);
	} finally { close(); }
});

test('relative paths, symlinks and oversized files cannot select processes or start the reader', async () => {
	const { file, close } = fixture();
	const { spawn } = fakeTask(() => {});
	try {
		symlinkSync(file, file + '.memgraph');
		for (const invalid of ['123', 'relative.memgraph', file + '.memgraph', file + '.txt']) {
			await expect(readSnapshot(invalid, new AbortController().signal, spawn)).rejects.toThrow(/local/i);
		}
		truncateSync(file, LIMITS.get('.memgraph') * 1024 * 1024 + 1);
		await expect(readSnapshot(file, new AbortController().signal, spawn)).rejects.toThrow(/MiB/);
		expect(spawn).not.toHaveBeenCalled();
	} finally { close(); }
});

test('a reader without debug mode still opens the legacy tree and counts the thread stack', async () => {
	const { file, close } = fixture();
	const { spawn } = fakeTask(child => {
		child.stdout.end('    2 (64 bytes) << TOTAL >>\n      2 (64 bytes) Stack of thread 0\n      + 1 (64 bytes) <Fixture 0x15> [64]\n');
		child.emit('close', 0);
	}, '-referenceTree', 64);
	try {
		const model = await readSnapshot(file, new AbortController().signal, spawn);
		expect(model.source).toBe('tree');
		expect(model.partial).toBe(false);
		expect(model.nodes[0]).toEqual({ parent: -1, kind: 'stack', type: 'Thread Stack', root: true });
		expect(model.nodes[1].parent).toBe(0);
	} finally { close(); }
});

test('a malformed branch cannot invent a parent or expose a path and an unknown format fails closed', async () => {
	const { file, close } = fixture();
	try {
		const { spawn } = fakeTask(child => {
			child.stdout.end(header + '      1 (16 bytes) 0x11 [16]\n      + 4 (1K) invalid /Users/private\n      + ! 1 (32 bytes) 0x44 [32]\n      1 (16 bytes) 0x77 [16]');
			child.emit('close', 0);
		});
		const model = await readSnapshot(file, new AbortController().signal, spawn);
		expect(model.partial).toBe(true);
		expect(model.nodes.map((n: any) => n.address)).toEqual(['0x11', '0x77']);
		for (const code of [0, 2]) {
			const task = fakeTask(child => {
				child.stderr.end('Secret Name in /private/path');
				child.stdout.end(code ? tree : 'arbitrary 0x123 [512]');
				child.emit('close', code);
			});
			const error = await readSnapshot(file, new AbortController().signal, task.spawn).catch((e: Error) => e.message);
			expect(error).toMatch(/graph|tree/i);
			expect(error).not.toMatch(/private|secret|Users|\//i);
		}
	} finally { close(); }
});

test('large output yields a marked partial tree and cancellation kills only the current reader', async () => {
	const { file, close } = fixture();
	try {
		const task = fakeTask(child => {
			child.stdout.write(header);
			for (let i = 0; i <= TREE_LIMIT; i++) child.stdout.write('      1 (32 bytes) 0x' + (i + 1).toString(16) + ' [32]\n');
		});
		const model = await readSnapshot(file, new AbortController().signal, task.spawn);
		expect(model.nodes).toHaveLength(TREE_LIMIT);
		expect(model.partial).toBe(true);
		expect(task.child.kill).toHaveBeenCalledTimes(1);
		const cancel = new AbortController();
		const pending = fakeTask(() => cancel.abort());
		await expect(readSnapshot(file, cancel.signal, pending.spawn)).rejects.toThrow();
		expect(pending.child.kill).toHaveBeenCalledTimes(1);
		const noisy = fakeTask(child => child.stderr.write('private/path'.repeat(6000)));
		await expect(readSnapshot(file, new AbortController().signal, noisy.spawn)).rejects.toThrow(/diagnostics/i);
		expect(noisy.child.kill).toHaveBeenCalledTimes(1);
	} finally { close(); }
});

test('Apple sections preserve aliases, captures, weak back edges and VM roots exactly once', async () => {
	const { file, close } = fixture();
	const input = [
		'NODE COUNT: 4 REFS COUNT: 5',
		'SCANNING VM: Stack  0x1000-0x2000 [V=4K] rw-/rw- thread 5 /private/path',
		'CONTENTS:', '    +16: privateSymbol 0x123 --> <Manager 0x10> [32]', '',
		'SCANNING <Manager 0x10> [32]', 'CONTENTS:',
		'    +16: __strong alarm 0x20 --> <Alarm 0x20> [48] secret',
		'    +24: __strong alias 0x20 --> <Alarm 0x20> [48]', '',
		'SCANNING <Alarm 0x20> [48]', 'REFERENCES:',
		'    +16: __strong alarm 0x20 --> <Manager 0x10> [32]', '',
		'CONTENTS:', '    +16: __weak owner 0x10 --> <Manager 0x10> [32]', '',
		'SCANNING <Closure context 0x30> [32]', 'CONTENTS:', '    +16: __strong [capture] 0x20 --> <Alarm 0x20> [48]',
	].join('\n');
	const { spawn } = fakeTask(child => {
		child.stdout.write(input.slice(0, 92));
		child.stdout.end(input.slice(92));
		child.emit('close', 0);
	}, '-debug');
	try {
		const model = await readSnapshot(file, new AbortController().signal, spawn);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(model.partial).toBe(false);
		expect(model.nodes.map((node: any) => node.kind)).toEqual(['stack', 'object', 'object', 'closure']);
		expect(model.nodes[0].root).toBe(true);
		expect(model.edges.map((e: any) => [e.from, e.to, e.label, e.strength])).toEqual([
			[0, 1, '+16 B', 'conservative'], [1, 2, 'alarm', 'strong'], [1, 2, 'alias', 'strong'], [2, 1, 'owner', 'weak'], [3, 2, '[capture]', 'strong'],
		]);
		expect(JSON.stringify(model)).not.toMatch(/private|secret|0x123/);
	} finally { close(); }
});
