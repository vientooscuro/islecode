import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { fstatSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
const { readMemoryGraph, MAX_FILE_BYTES, MAX_NODES } = require('../lib/memory-graph');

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
	return { file, uri: { scheme: 'file', fsPath: file }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeTask(run: (child: any) => void) {
	const child: any = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
	child.kill = mock(() => { queueMicrotask(() => child.emit('close', null)); return true; });
	const spawn = mock((_: string, __: string[], options: any) => {
		expect(fstatSync(options.stdio[3]).isFile()).toBe(true);
		queueMicrotask(() => run(child));
		return child;
	});
	return { spawn, child };
}

test('the tool sees only the checked file descriptor and the page gets no file names, descriptions or diagnostics', async () => {
	const { uri, close } = fixture();
	const { spawn } = fakeTask(child => {
		child.stderr.write('Private User /Users/private/');
		child.stdout.write(tree.slice(0, 103));
		child.stdout.end(tree.slice(103));
		child.emit('close', 1);
	});
	try {
		const model = await readMemoryGraph(uri, new AbortController().signal, spawn);
		const [tool, args, options] = spawn.mock.calls[0];
		expect(tool).toBe('/usr/bin/leaks');
		expect(args).toEqual(['-noContent', '-nostacks', '-nosources', '-quiet', '-referenceTree', '/dev/fd/3']);
		expect(options.cwd).toBe('/');
		expect(options.env).toEqual({ LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin' });
		expect(model.partial).toBe(false);
		expect(model.nodes.map((n: any) => [n.parent, n.type, n.address, n.size])).toEqual([
			[-1, 'Global References', undefined, undefined], [0, 'VM Region', '0x1000', 28672],
			[1, 'Fixture.Node', '0x22', 32], [2, 'Allocation', '0x33', 32], [0, 'NSString', '0x44', 4096],
		]);
		expect(JSON.stringify(model)).not.toMatch(/private|secret|username|0x999|Users|\//i);
	} finally { close(); }
});

test('paths, remote URIs, symlinks and oversized files cannot select processes or start the reader', async () => {
	const { file, uri, close } = fixture();
	const { spawn } = fakeTask(() => {});
	try {
		symlinkSync(file, file + '.memgraph');
		for (const invalid of [{ scheme: 'ssh' }, { authority: 'other' }, { fsPath: '123' }, { fsPath: 'relative.memgraph' }, { fsPath: file + '.memgraph' }]) {
			await expect(readMemoryGraph({ ...uri, ...invalid }, new AbortController().signal, spawn)).rejects.toThrow(/local/i);
		}
		truncateSync(file, MAX_FILE_BYTES + 1);
		await expect(readMemoryGraph(uri, new AbortController().signal, spawn)).rejects.toThrow(/MiB/);
		expect(spawn).not.toHaveBeenCalled();
	} finally { close(); }
});

test('leaks counts a thread stack itself and excludes synthetic groups from its total', async () => {
	const { uri, close } = fixture();
	const { spawn } = fakeTask(child => {
		child.stdout.end('    2 (64 bytes) << TOTAL >>\n      2 (64 bytes) Stack of thread 0\n      + 1 (64 bytes) <Fixture 0x15> [64]\n');
		child.emit('close', 0);
	});
	try {
		const model = await readMemoryGraph(uri, new AbortController().signal, spawn);
		expect(model.partial).toBe(false);
		expect(model.nodes[0]).toEqual({ parent: -1, kind: 'stack', type: 'Thread Stack' });
		expect(model.nodes[1].parent).toBe(0);
	} finally { close(); }
});

test('a malformed branch cannot invent a parent or expose a path and an unknown format fails closed', async () => {
	const { uri, close } = fixture();
	try {
		const { spawn } = fakeTask(child => {
			child.stdout.end(header + '      1 (16 bytes) 0x11 [16]\n      + 4 (1K) invalid /Users/private\n      + ! 1 (32 bytes) 0x44 [32]\n      1 (16 bytes) 0x77 [16]');
			child.emit('close', 0);
		});
		const model = await readMemoryGraph(uri, new AbortController().signal, spawn);
		expect(model.partial).toBe(true);
		expect(model.nodes.map((n: any) => n.address)).toEqual(['0x11', '0x77']);
		for (const code of [0, 2]) {
			const task = fakeTask(child => {
				child.stderr.end('Secret Name in /private/path');
				child.stdout.end(code ? tree : 'arbitrary 0x123 [512]');
				child.emit('close', code);
			});
			const error = await readMemoryGraph(uri, new AbortController().signal, task.spawn).catch((e: Error) => e.message);
			expect(error).toMatch(/graph|tree/i);
			expect(error).not.toMatch(/private|secret|Users|\//i);
		}
	} finally { close(); }
});

test('large output yields a marked partial tree and cancellation kills only the current reader', async () => {
	const { uri, close } = fixture();
	try {
		const task = fakeTask(child => {
			child.stdout.write(header);
			for (let i = 0; i <= MAX_NODES; i++) child.stdout.write('      1 (32 bytes) 0x' + (i + 1).toString(16) + ' [32]\n');
		});
		const model = await readMemoryGraph(uri, new AbortController().signal, task.spawn);
		expect(model.nodes).toHaveLength(MAX_NODES);
		expect(model.partial).toBe(true);
		expect(task.child.kill).toHaveBeenCalledTimes(1);
		const cancel = new AbortController();
		const pending = fakeTask(() => cancel.abort());
		await expect(readMemoryGraph(uri, cancel.signal, pending.spawn)).rejects.toThrow();
		expect(pending.child.kill).toHaveBeenCalledTimes(1);
		const noisy = fakeTask(child => child.stderr.write('private/path'.repeat(6000)));
		await expect(readMemoryGraph(uri, new AbortController().signal, noisy.spawn)).rejects.toThrow(/diagnostics/i);
		expect(noisy.child.kill).toHaveBeenCalledTimes(1);
	} finally { close(); }
});
