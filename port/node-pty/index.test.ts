// The node-pty API that port/node-pty gives extensions (rscode#1256): `bun test port/node-pty`.
import { expect, test } from 'bun:test';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
// Loaded by path, as swiftlang.swift-vscode loads `${vscode.env.appRoot}/node_modules/node-pty`.
const { spawn } = require(import.meta.dir) as typeof import('./index.js');

type Exit = { exitCode: number; signal: number };
function run(pty: ReturnType<typeof spawn>) {
	let output = '';
	pty.onData(data => output += data);
	const exited = new Promise<Exit>(resolve => pty.onExit(resolve));
	return { output: () => output, exited };
}

test.skipIf(process.platform === 'win32')('a shell sees the size, reads input and sees a resize', async () => {
	const pty = spawn('sh', ['-c', 'stty size; read line; echo "got:$line"; stty size; exit 3'], { name: 'xterm-256color', cols: 100, rows: 30, cwd: '/tmp', env: process.env });
	expect(pty.pid).toBeGreaterThan(0);
	const { output, exited } = run(pty);
	await Bun.sleep(200);
	pty.resize(120, 40);
	pty.write('abc\r');
	expect(await exited).toEqual({ exitCode: 3, signal: 0 });
	expect(output()).toContain('30 100');
	expect(output()).toContain('got:abc');
	expect(output()).toContain('40 120');
	expect([pty.cols, pty.rows]).toEqual([120, 40]);
});

test.skipIf(process.platform === 'win32')('the TERM name and the environment reach the process; kill reports its signal', async () => {
	const pty = spawn('sh', ['-c', 'echo "$TERM:$PTY_TEST"; sleep 30'], { name: 'xterm-test', env: { ...process.env, PTY_TEST: 'yes' } });
	const { output, exited } = run(pty);
	await Bun.sleep(200);
	pty.kill('SIGTERM');
	expect(await exited).toEqual({ exitCode: 143, signal: 15 });
	expect(output()).toContain('xterm-test:yes');
});

test('a listener can be disposed and a bad size is refused', () => {
	if (process.platform === 'win32') {
		expect(() => spawn('cmd.exe', [], {})).toThrow('no pseudo-terminal');
		return;
	}
	const pty = spawn('sh', ['-c', 'sleep 5'], {});
	const disposable = pty.onData(() => { });
	expect(pty.listenerCount('data')).toBe(1);
	disposable.dispose();
	expect(pty.listenerCount('data')).toBe(0);
	expect(() => pty.resize(0, 10)).toThrow('positive cols and rows');
	pty.kill();
});
