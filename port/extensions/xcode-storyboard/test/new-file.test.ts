import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeNew } from '../lib/new-file.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ib-new-')));
const [work, out] = [join(root, 'work'), join(root, 'out')];
mkdirSync(join(work, 'sub'), { recursive: true });
mkdirSync(out);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a new file is written in a folder of the workspace', async () => {
	await writeNew(join(work, 'sub/Main.storyboard'), 'text', [work]);
	expect(readFileSync(join(work, 'sub/Main.storyboard'), 'utf8')).toBe('text');
});

test('a name that is taken is refused, by a symlink to nowhere too', async () => {
	writeFileSync(join(work, 'Taken.xib'), 'old');
	await expect(writeNew(join(work, 'Taken.xib'), 'new', [work])).rejects.toThrow('already exists');
	expect(readFileSync(join(work, 'Taken.xib'), 'utf8')).toBe('old');

	symlinkSync(join(out, 'planted.xib'), join(work, 'Link.xib'));
	await expect(writeNew(join(work, 'Link.xib'), 'new', [work])).rejects.toThrow('already exists');
	expect(existsSync(join(out, 'planted.xib'))).toBe(false);
});

test('a folder that leads out of the workspace is refused', async () => {
	symlinkSync(out, join(work, 'away'));
	await expect(writeNew(join(work, 'away/Main.storyboard'), 'text', [work])).rejects.toThrow('outside the workspace');
	await expect(writeNew(join(out, 'Main.storyboard'), 'text', [])).rejects.toThrow('outside the workspace');
	expect(existsSync(join(out, 'Main.storyboard'))).toBe(false);
});
