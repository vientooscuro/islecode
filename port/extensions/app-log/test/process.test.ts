import { expect, test } from 'bun:test';

const { capture, stream } = require('../lib/process');

test.skipIf(process.platform === 'win32')('capture passes stdin and keeps stdout and the start of stderr', async () => {
	expect(await capture('/bin/cat', [], { input: 'from stdin' })).toEqual({ code: 0, aborted: false, stdout: 'from stdin', stderr: '' });
	const failed = await capture('/bin/sh', ['-c', 'echo oops >&2; exit 3']);
	expect([failed.code, failed.stderr]).toEqual([3, 'oops\n']);
});

test.skipIf(process.platform === 'win32')('stream hands over whole lines of both streams, the last one without a line break, and stops on abort', async () => {
	const lines: [string, string][] = [];
	const result = await stream('/bin/sh', ['-c', 'printf "a\\nb\\r\\n"; printf "e\\n" >&2; printf "c"'], { onLine: (text: string, name: string) => lines.push([name, text]) });
	expect(result).toEqual({ code: 0, aborted: false });
	expect(lines.filter(([name]) => name === 'stdout')).toEqual([['stdout', 'a'], ['stdout', 'b'], ['stdout', 'c']]);
	expect(lines.filter(([name]) => name === 'stderr')).toEqual([['stderr', 'e']]);
	const controller = new AbortController();
	const running = stream('/bin/sleep', ['30'], { signal: controller.signal, onLine() {} });
	controller.abort();
	expect(await running).toMatchObject({ aborted: true });
});
