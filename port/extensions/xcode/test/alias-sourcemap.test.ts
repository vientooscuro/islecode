import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dapClient } from './helpers-dap';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns; spend that first child here.
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const { aliasSourceMap } = require('../lib/paths');
const tool = (name: string) => {
	try {
		return execFileSync('/usr/bin/xcrun', ['-f', name], { encoding: 'utf8' }).trim();
	} catch {
		return undefined;
	}
};
const adapter = process.platform === 'darwin' ? tool('lldb-dap') : undefined;
const swiftc = process.platform === 'darwin' ? tool('swiftc') : undefined;

// The folder is reached as /tmp/..., which is a link to /private/tmp/...: swiftc (like xcodebuild) records the spelling
// it was given, and the editor reports the other one.
const alias = adapter && swiftc ? mkdtempSync('/tmp/rscode-alias-') : '';
afterAll(() => alias && rmSync(alias, { recursive: true, force: true }));

async function breakpointVerified(file: string, sourceMap?: unknown) {
	const dap = dapClient(adapter!);
	try {
		await dap.send('initialize', { adapterID: 'lldb-dap', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path' });
		const launched = dap.send('launch', { program: `${alias}/prog`, stopOnEntry: true, ...(sourceMap ? { sourceMap } : {}) });
		await dap.event('initialized');
		const response = await dap.send('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 3 }] });
		await dap.send('configurationDone');
		await launched;
		return response.body.breakpoints[0].verified as boolean;
	} finally {
		dap.close();
	}
}

test.skipIf(!adapter || !swiftc)('lldb-dap: a breakpoint by the real path misses debug info with the alias, and the source map fixes it', async () => {
	writeFileSync(`${alias}/main.swift`, 'func work(_ n: Int) -> Int {\n    let r = n * 2\n    return r\n}\nprint(work(21))\n');
	execFileSync('/usr/bin/xcrun', ['swiftc', '-g', '-Onone', `${alias}/main.swift`, '-o', `${alias}/prog`]);
	const real = realpathSync(alias);
	expect(real).not.toBe(alias);
	expect(await breakpointVerified(`${real}/main.swift`)).toBe(false);
	expect(await breakpointVerified(`${alias}/main.swift`)).toBe(true);
	expect(await breakpointVerified(`${real}/main.swift`, aliasSourceMap({ roots: [real] }))).toBe(true);
}, 60000);
