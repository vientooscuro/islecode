import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archs, machOFiles, thin } from './thin.ts';

test.skipIf(process.platform !== 'darwin' || !Bun.which('clang'))('a universal executable is cut to one arch and stays executable', async () => {
	const tmp = mkdtempSync(join(tmpdir(), 'thin-'));
	const file = join(tmp, 'tool');
	writeFileSync(`${file}.c`, 'int main(void) { return 0; }\n');
	expect(Bun.spawnSync(['clang', '-arch', 'arm64', '-arch', 'x86_64', '-o', file, `${file}.c`]).exitCode).toBe(0);
	expect((await archs(file)).sort()).toEqual(['arm64', 'x86_64']);
	symlinkSync('tool', `${file}-link`);
	expect(await machOFiles(tmp)).toEqual([file]);
	for (const _ of [1, 2]) {
		await thin(file, 'arm64');
		expect(await archs(file)).toEqual(['arm64']);
	}
	expect(statSync(file).mode & 0o111).toBe(0o111);
	// An arch the file does not have: an error, the file unchanged.
	expect(thin(file, 'x86_64')).rejects.toThrow('x86_64');
	expect(await archs(file)).toEqual(['arm64']);
	rmSync(tmp, { recursive: true, force: true });
});
