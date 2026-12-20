import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { alignFrames } = require('../lib/align');
const { matchPaths, matchFolders, listMedia } = require('../lib/pairs');
const { summaryMarkdown } = require('../lib/report');
const Core = require('../webview/core');

const times = (count: number, fps: number, start = 0) => Array.from({ length: count }, (_, i) => start + i / fps);

test('videos of the same rate pair frame by frame', () => {
	const result = alignFrames(times(5, 30), times(5, 30));
	expect(result.pairs).toEqual([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]]);
	expect(result).toMatchObject({ rateA: 30, rateB: 30, unpairedA: 0, unusedB: 0, repeatedB: 0, notes: [] });
});

test('30 fps against 25 fps pairs each frame of A with the nearest frame of B in time and says so', () => {
	const result = alignFrames(times(30, 30), times(25, 25));
	// A at 0, 1/30, 2/30, 3/30 … B at 0, 0.04, 0.08, 0.12 …: 0.0333 is nearer 0.04, 0.0667 nearer 0.08, 0.1 is a tie
	// between 0.08 and 0.12 and goes to the earlier one.
	expect(result.pairs.slice(0, 7)).toEqual([[0, 0], [1, 1], [2, 2], [3, 2], [4, 3], [5, 4], [6, 5]]);
	expect(result.pairs).toHaveLength(30);
	expect(result.pairs.at(-1)).toEqual([29, 24]);
	expect(result).toMatchObject({ rateA: 30, rateB: 25, unpairedA: 0, unusedB: 0, repeatedB: 5 });
	expect(result.notes).toEqual([
		'Frame rates differ: A 30 fps, B 25 fps. Frames are paired by presentation time.',
		'Frame counts differ: A 30, B 25.',
		'5 frames of B are paired twice or more.',
	]);
});

test('a longer A leaves its frames after the end of B out; a later first frame counts from itself', () => {
	const result = alignFrames(times(10, 10), times(6, 10, 0.5));
	expect(result.pairs).toEqual([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5]]);
	expect(result.unpairedA).toBe(4);
	expect(result.durationA).toBeCloseTo(1, 9);
	expect(result.durationB).toBeCloseTo(0.6, 9);
	expect(result.notes).toEqual([
		'The first frames are at 0 s and 0.5 s: times count from each video\'s first frame.',
		'Frame counts differ: A 10, B 6.',
		'Durations differ: A 1 s, B 0.6 s.',
		'4 frames of A after the end of B are not compared.',
	]);
	const faster = alignFrames(times(3, 10), times(9, 30));
	expect(faster.pairs).toEqual([[0, 0], [1, 3], [2, 6]]);
	expect(faster.unusedB).toBe(6);
	expect(alignFrames([], times(3, 30))).toMatchObject({ pairs: [], notes: ['A video has no frames.'] });
});

test('folders pair by relative path first, then by a file name unique on both sides; the rest is unmatched', () => {
	const result = matchPaths(
		['camera/beauty.png', 'camera/night.png', 'editor/crop.jpg', 'moved/blur.png', 'dup/x.png', 'dup2/x.png', 'clip.mov', 'only-a.png'],
		['camera/beauty.png', 'camera/night.png', 'editor/crop.jpg', 'other/blur.png', 'z/x.png', 'clip.mov', 'only-b.heic', 'clip.png'],
	);
	expect(result.pairs.map((pair: any) => [pair.a, pair.b, pair.by, pair.kind])).toEqual([
		['camera/beauty.png', 'camera/beauty.png', 'path', 'image'],
		['camera/night.png', 'camera/night.png', 'path', 'image'],
		['editor/crop.jpg', 'editor/crop.jpg', 'path', 'image'],
		['moved/blur.png', 'other/blur.png', 'name', 'image'],
		['clip.mov', 'clip.mov', 'path', 'video'],
	]);
	expect(result.pairs.map((pair: any) => pair.index)).toEqual([0, 1, 2, 3, 4]);
	expect(result.pairs[3].name).toBe('moved/blur.png ↔ other/blur.png');
	expect(result.onlyA).toEqual(['dup/x.png', 'dup2/x.png', 'only-a.png']);
	expect(result.onlyB).toEqual(['z/x.png', 'only-b.heic', 'clip.png']);
});

const scratch = mkdtempSync(join(tmpdir(), 'render-compare-pairs-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test('folders are listed without hidden files, build output or other files', async () => {
	for (const file of ['a/one.png', 'a/sub/two.PNG', 'a/.hidden/three.png', 'a/node_modules/four.png', 'a/notes.txt', 'a/.five.png', 'b/one.png', 'b/two.png']) {
		mkdirSync(join(scratch, file, '..'), { recursive: true });
		writeFileSync(join(scratch, file), '');
	}
	expect(await listMedia(join(scratch, 'a'))).toEqual(['one.png', 'sub/two.PNG']);
	const result = await matchFolders(join(scratch, 'a'), join(scratch, 'b'));
	expect(result.pairs.map((pair: any) => [pair.a, pair.b])).toEqual([['one.png', 'one.png']]);
	expect(result.onlyA).toEqual(['sub/two.PNG']);
	expect(result.onlyB).toEqual(['two.png']);
	await expect(listMedia(join(scratch, 'missing'))).rejects.toThrow();
});

test('the Markdown summary has the thresholds, a table of every pair, the worst pairs and the unmatched files', () => {
	const thresholds = { ...Core.DEFAULT_THRESHOLDS };
	const rows = [
		{ index: 0, name: 'same.png', kind: 'image', result: { identical: true, psnr: null, ssim: 1, maxAbs: 0, meanAbs: 0, overShare: 0 } },
		{ index: 1, name: 'pipe|name.png', kind: 'image', result: { psnr: 31.234, ssim: 0.95, maxAbs: 40, meanAbs: 2.5, overShare: 0.03 } },
		{ index: 2, name: 'clip.mov', kind: 'video', result: { frames: 30, psnr: 42, ssim: 0.991, maxAbs: 6, meanAbs: 0.2, overShare: 0.0005, flicker: 0.4, worst: [12, 3] } },
		{ index: 3, name: 'broken.png', kind: 'image', result: { error: 'broken.png cannot be read.' } },
		{ index: 4, name: 'small.png', kind: 'image', result: { sizeMismatch: true, a: [64, 48], b: [32, 24] } },
		{ index: 5, name: 'later.png', kind: 'image', result: undefined },
	].map(row => ({ ...row, verdict: Core.verdict(row.result, thresholds) }));
	const markdown = summaryMarkdown({ labelA: '/renders/production', labelB: '/renders/branch', rows, onlyA: ['gone.png'], onlyB: ['new.png'], thresholds, date: new Date('2026-12-20T10:00:00.123Z') });
	expect(markdown).toBe(`# Render Compare Summary

- A: \`/renders/production\`
- B: \`/renders/branch\`
- Date: 2026-12-20T10:00:00Z
- Thresholds: PSNR ≥ 40 dB, SSIM ≥ 0.99, different pixels ≤ 0.1% (a pixel differs when a channel is more than 2 levels apart)
- Pairs: 6, passed 2, failed 2, errors 1, not measured 1; only in A 1, only in B 1

Values are in 8-bit levels (0 to 255). PSNR is over R, G and B, SSIM over the luma; a video row shows its worst frame.

| Pair | Result | Max | Mean | PSNR (dB) | SSIM | Different | Flicker | Notes |
|---|---|--:|--:|--:|--:|--:|--:|---|
| same.png | Pass | 0 | 0 | ∞ | 1.00000 | 0% | — |  |
| pipe\\|name.png | Fail | 40 | 2.500 | 31.23 | 0.95000 | 3.00% | — | PSNR 31.23 dB < 40; SSIM 0.95000 < 0.99; 3.00% of pixels differ > 0.1% |
| clip.mov | Pass | 6 | 0.200 | 42.00 | 0.99100 | 0.050% | 0.400 |  |
| broken.png | Error | — | — | — | — | — | — | broken.png cannot be read. |
| small.png | Fail | — | — | — | — | — | — | Sizes differ: 64 × 48 and 32 × 24 |
| later.png | Not Measured | — | — | — | — | — | — |  |

## Worst Pairs

1. \`pipe|name.png\`: Fail, SSIM 0.95000, PSNR 31.23 dB, max 40, 3.00% different (PSNR 31.23 dB < 40; SSIM 0.95000 < 0.99; 3.00% of pixels differ > 0.1%)
2. \`small.png\`: Fail, Sizes differ: 64 × 48 and 32 × 24 (Sizes differ: 64 × 48 and 32 × 24)
3. \`broken.png\`: Error, broken.png cannot be read.
4. \`clip.mov\`: Pass, SSIM 0.99100, PSNR 42.00 dB, max 6, 0.050% different, worst frames 12, 3

## Unmatched

- Only in A: \`gone.png\`
- Only in B: \`new.png\`
`);
});
