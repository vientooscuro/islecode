import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createLocator, mapLine, repositoryPath } = require('../lib/locate');

const scratch = mkdtempSync(join(tmpdir(), 'ci-locate-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const git = async (args: string[]) => {
	const run = Bun.spawnSync(['git', '-C', scratch, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
	if (!run.success) throw new Error(run.stderr.toString());
	return run.stdout.toString();
};

test('a line moves by the hunks above it, and a changed or removed one says so', () => {
	const diff = '@@ -2,0 +3,2 @@\n+a\n+b\n@@ -5 +8 @@\n-x\n+y\n@@ -9,2 +11,0 @@\n-p\n-q\n';
	expect([1, 2, 3, 5, 6, 9, 10, 12].map(line => mapLine(diff, line))).toEqual([
		{ line: 1, status: 'same' },
		{ line: 2, status: 'same' },
		{ line: 5, status: 'same' },
		{ line: 8, status: 'changed' },
		{ line: 8, status: 'same' },
		{ line: 11, status: 'deleted' },
		{ line: 11, status: 'deleted' },
		{ line: 12, status: 'same' },
	]);
});

test('a runner path becomes a repository path and never leaves the repository', () => {
	expect(repositoryPath('/home/runner/work/widgets/widgets/src/a.rs')).toBe('src/a.rs');
	expect(repositoryPath('D:\\a\\widgets\\widgets\\src\\a.rs')).toBe('src/a.rs');
	expect(repositoryPath('/__w/widgets/widgets/a.rs')).toBe('a.rs');
	expect(repositoryPath('./a/../b.ts')).toBe('b.ts');
	expect(['/etc/passwd', '../secret', 'a/../../b', 'C:\\x\\y'].map(repositoryPath)).toEqual([undefined, undefined, undefined, undefined]);
});

test('locates through the diff, a rename, a removal and a suffix', async () => {
	await git(['init', '-q']);
	mkdirSync(join(scratch, 'crate/src'), { recursive: true });
	const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
	writeFileSync(join(scratch, 'crate/src/lib.rs'), body);
	writeFileSync(join(scratch, 'old.rs'), body.replaceAll('line', 'old'));
	writeFileSync(join(scratch, 'gone.rs'), 'x\n');
	symlinkSync('/etc/hosts', join(scratch, 'hosts.txt'));
	await git(['add', '-A']);
	await git(['commit', '-qm', 'one']);
	const sha = (await git(['rev-parse', 'HEAD'])).trim();
	writeFileSync(join(scratch, 'crate/src/lib.rs'), 'new\n' + body.replace('line 7\n', ''));
	renameSync(join(scratch, 'old.rs'), join(scratch, 'new.rs'));
	await git(['add', '-A', 'old.rs', 'new.rs']);
	unlinkSync(join(scratch, 'gone.rs'));
	const { locate } = createLocator({ git, folder: scratch });
	const at = async (file: string, line: number) => {
		const found = await locate({ file, line }, sha);
		return [found.status, found.line, found.repoPath];
	};
	expect(await at('src/lib.rs', 3)).toEqual(['ok', 4, 'crate/src/lib.rs']);
	expect(await at('/home/runner/work/w/w/crate/src/lib.rs', 7)).toEqual(['gone', 7, 'crate/src/lib.rs']);
	expect(await at('old.rs', 2)).toEqual(['ok', 2, 'old.rs']);
	expect(await at('gone.rs', 1)).toEqual(['gone', undefined, 'gone.rs']);
	expect(await at('hosts.txt', 1)).toEqual(['unknown', undefined, 'hosts.txt']);
	expect(await at('nothing.rs', 1)).toEqual(['unknown', undefined, undefined]);
	expect((await locate({ file: 'src/lib.rs', line: 3 }, 'f'.repeat(40))).note).toContain('is not in this clone');
	// A workspace folder below the repository root: nothing beside it opens.
	const narrow = createLocator({ git, folder: join(scratch, 'crate') });
	expect((await narrow.locate({ file: 'new.rs', line: 1 }, sha)).status).toBe('unknown');
	expect((await narrow.locate({ file: 'src/lib.rs', line: 1 }, sha)).status).toBe('ok');
});
