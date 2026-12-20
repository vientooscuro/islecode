import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
const { parseDiagnostics, diagnosticsByFile, platformHint, compileArgs, linkArgs, compile } = require('../lib/compile');

const fixture = (name: string) => readFileSync(path.join(import.meta.dir, 'fixtures', name), 'utf8');

test('errors and warnings at file:line:col, 0-based, with the include chain and /private/var folded', () => {
	const diagnostics = parseDiagnostics(fixture('metal-include-error.txt'));
	expect(diagnostics).toEqual([
		{
			file: '/var/folders/xy/T/sandbox/inc/bad.h',
			line: 1,
			column: 37,
			severity: 'error',
			message: "use of undeclared identifier 'undefined_thing'",
			related: [],
			includedFrom: [{ file: '/var/folders/xy/T/sandbox/e.metal', line: 1, column: 0 }],
		},
		{ file: '/var/folders/xy/T/sandbox/e.metal', line: 4, column: 15, severity: 'error', message: "expected ';' at end of declaration", related: [], includedFrom: [] },
		{ file: '/var/folders/xy/T/sandbox/e.metal', line: 6, column: 8, severity: 'warning', message: "unused variable 'unused' [-Wunused-variable]", related: [], includedFrom: [] },
	]);
	const byFile = diagnosticsByFile(diagnostics, '/private/var/folders/xy/T/sandbox/e.metal');
	expect([...byFile.keys()]).toEqual(['/var/folders/xy/T/sandbox/inc/bad.h', '/var/folders/xy/T/sandbox/e.metal']);
	const main = byFile.get('/var/folders/xy/T/sandbox/e.metal');
	expect(main.map((item: any) => [item.line, item.severity, item.message])).toEqual([
		[1, 'error', "bad.h:2: use of undeclared identifier 'undefined_thing'"],
		[4, 'error', "expected ';' at end of declaration"],
		[6, 'warning', "unused variable 'unused' [-Wunused-variable]"],
	]);
	expect(main[0].related[0]).toMatchObject({ file: '/var/folders/xy/T/sandbox/inc/bad.h', line: 1 });
});

test('an error inside the toolchain headers moves to the user line its notes name, with a platform hint', () => {
	const diagnostics = parseDiagnostics(fixture('metal-ios-only.txt'));
	expect(diagnostics).toHaveLength(1);
	expect(diagnostics[0]).toMatchObject({ file: '/var/folders/xy/T/sandbox/i.metal', line: 5, column: 39, severity: 'error' });
	expect(diagnostics[0].message).toContain("implicit instantiation of undefined template 'metal::imageblock_layout<int>' (in metal_imageblocks:60)");
	expect(diagnostics[0].related).toHaveLength(3);
	expect(platformHint(diagnostics)).toContain('__ENVIRONMENT_IPHONE_OS_VERSION_MIN_REQUIRED__');
	expect(platformHint(parseDiagnostics("/a.metal:1:2: error: expected ';'"))).toBeUndefined();
});

test('a linker error without a location goes to the main file', () => {
	const diagnostics = parseDiagnostics('error: unknown argument: \'-bogus\'\n');
	expect(diagnostics).toEqual([{ file: undefined, line: 0, column: 0, severity: 'error', message: "unknown argument: '-bogus'", related: [], includedFrom: [] }]);
	expect([...diagnosticsByFile(diagnostics, '/w/a.metal').keys()]).toEqual(['/w/a.metal']);
});

test('compile arguments: macOS SDK, the file folder then the include paths, -fcikernel and -cikernel for Core Image', () => {
	expect(compileArgs({ file: '/w/s/a.metal', out: '/t/a.air', includeDirs: ['/w/inc'], extra: ['-DX=1'] })).toEqual(['-sdk', 'macosx', 'metal', '-c', '/w/s/a.metal', '-o', '/t/a.air', '-fdiagnostics-absolute-paths', '-fno-color-diagnostics', '-I', '/w/s', '-I', '/w/inc', '-DX=1']);
	expect(compileArgs({ file: '/a.metal', out: '/a.air', coreImage: true })).toContain('-fcikernel');
	expect(linkArgs({ airs: ['/a.air'], out: '/a.metallib', coreImage: true })).toEqual(['-sdk', 'macosx', 'metallib', '-cikernel', '/a.air', '-o', '/a.metallib']);
	expect(linkArgs({ airs: ['/a.air', '/b.air'], out: '/a.metallib' })).toEqual(['-sdk', 'macosx', 'metallib', '/a.air', '/b.air', '-o', '/a.metallib']);
});

test('compile reports the first error, and a missing Metal toolchain says how to get it', async () => {
	const calls: string[][] = [];
	const failing = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		return { code: 1, stdout: '', stderr: "/w/a.metal:3:1: error: unknown type name 'flot'\n1 error generated.\n" };
	};
	const result = await compile({ file: '/w/a.metal', scratch: '/t', run: failing, name: 'n' });
	expect(result).toMatchObject({ ok: false, message: "a.metal:3:1: unknown type name 'flot'" });
	expect(calls).toHaveLength(1);
	const missing = await compile({ file: '/w/a.metal', scratch: '/t', run: async () => ({ code: 72, stdout: '', stderr: 'xcrun: error: unable to find utility "metal", not a developer tool or in PATH\n' }) });
	expect(missing.hint).toContain('downloadComponent MetalToolchain');
	const ok = await compile({ file: '/w/a.metal', scratch: '/t', coreImage: true, name: 'n', run: async () => ({ code: 0, stdout: '', stderr: '' }) });
	expect(ok).toEqual({ ok: true, library: '/t/n-ci.metallib', diagnostics: [], linkedWith: [] });
});

test('an undefined symbol at link time links the companion files that compile, then names the fix if it still fails', async () => {
	const calls: string[][] = [];
	let linkAttempts = 0;
	const run = async (file: string, args: string[]) => {
		calls.push(args);
		if (args.includes('metallib')) {
			linkAttempts++;
			return args.includes('/t/n-0.air') ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'LLVM ERROR: Undefined symbol: _Z6rotateDv2_ff\n' };
		}
		return { code: args.includes('/w/common/Broken.metal') ? 1 : 0, stdout: '', stderr: '' };
	};
	const linked = await compile({ file: '/w/a.metal', scratch: '/t', run, name: 'n', companions: async () => ['/w/common/Rotate.metal', '/w/common/Broken.metal'] });
	expect(linked).toMatchObject({ ok: true, library: '/t/n.metallib', linkedWith: ['/w/common/Rotate.metal'] });
	expect(linkAttempts).toBe(2);
	expect(calls.at(-1)).toEqual(['-sdk', 'macosx', 'metallib', '/t/n.air', '/t/n-0.air', '-o', '/t/n.metallib']);
	const alone = await compile({ file: '/w/a.metal', scratch: '/t', run, name: 'm', companions: async () => [] });
	expect(alone).toMatchObject({ ok: false, message: 'metallib: Undefined symbol: _Z6rotateDv2_ff' });
	expect(alone.hint).toContain('rscode.metalSandbox.includePaths');
});
