// The real helper, built with this machine's Xcode, on pictures and videos generated here into a scratch folder.
// Without Xcode the tests are skipped and say why.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePng, encodePngRows } from './png';
import { luma, psnr, ssim, texture } from './reference';

const { HelperClient, CancelledError } = require('../lib/helper');
const { ensureHelper } = require('../lib/helper-build');
const { alignFrames } = require('../lib/align');
const { summarizeFrames } = require('../webview/core');

const xcode = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc'], { encoding: 'utf8' }).status === 0;
if (!xcode) console.warn('render-compare e2e: skipped, the helper needs macOS with Xcode (xcrun swiftc not found).');
const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

const scratch = mkdtempSync(join(tmpdir(), 'render-compare-e2e-'));
let client: any;
let mediaTool = '';
afterAll(() => {
	client?.dispose();
	rmSync(scratch, { recursive: true, force: true });
});

const W = 64, H = 48;
const a = texture(W, H, 3);
// B: A with a small change everywhere in one block and a large one in a few pixels.
const b = a.slice();
for (let y = 10; y < 30; y++) for (let x = 20; x < 44; x++) b[(y * W + x) * 4] = Math.min(255, b[(y * W + x) * 4] + 3);
for (const [x, y] of [[5, 5], [60, 40], [33, 7]]) b[(y * W + x) * 4 + 1] = 255 - b[(y * W + x) * 4 + 1];

function expectedDifferences() {
	let maxAbs = 0, sumAbs = 0, over = 0;
	for (let i = 0; i < a.length; i += 4) {
		let pixel = 0;
		for (let c = 0; c < 4; c++) {
			const d = Math.abs(a[i + c] - b[i + c]);
			sumAbs += d;
			pixel = Math.max(pixel, d);
		}
		maxAbs = Math.max(maxAbs, pixel);
		if (pixel > 2) over++;
	}
	return { maxAbs, meanAbs: sumAbs / a.length, over };
}

beforeAll(async () => {
	if (!xcode) return;
	writeFileSync(join(scratch, 'a.png'), encodePng(W, H, a));
	writeFileSync(join(scratch, 'b.png'), encodePng(W, H, b));
	writeFileSync(join(scratch, 'small.png'), encodePng(W - 4, H, texture(W - 4, H, 3)));
	writeFileSync(join(scratch, 'broken.png'), 'not a picture');
	const binary = await ensureHelper({ sourceDir: join(import.meta.dir, '../helper'), storageDir: join(scratch, 'storage') });
	client = new HelperClient({ command: binary });
	await client.start();
	mediaTool = join(scratch, 'make-media');
	const build = spawnSync('xcrun', ['swiftc', '-O', '-swift-version', '5', '-o', mediaTool, join(import.meta.dir, 'make-media.swift')], { encoding: 'utf8' });
	if (build.status !== 0) throw new Error(build.stderr);
	const make = (...args: string[]) => {
		const result = spawnSync(mediaTool, args, { encoding: 'utf8' });
		if (result.status !== 0) throw new Error(result.stderr);
	};
	make('video', join(scratch, 'a.mov'), '320', '180', '30', '30', 'h264', '0');
	make('video', join(scratch, 'same.mov'), '320', '180', '30', '30', 'h264', '0');
	make('video', join(scratch, 'b.mov'), '320', '180', '25', '25', 'hevc', '1');
	make('video', join(scratch, 'pq.mov'), '320', '180', '6', '30', 'hevc-pq', '0');
	make('video', join(scratch, 'hlg.mov'), '320', '180', '6', '30', 'hevc-hlg', '0');
	make('video', join(scratch, 'alpha.mov'), '320', '180', '6', '30', 'hevc-alpha', '0');
	make('video', join(scratch, 'small.mov'), '160', '90', '6', '30', 'h264', '0');
}, 300000);

test.skipIf(!xcode)('two generated pictures: the helper decodes them exactly and its metrics match the reference', async () => {
	const opened = await client.request('openPair', { a: join(scratch, 'a.png'), b: join(scratch, 'b.png') });
	expect(opened.a).toMatchObject({ width: W, height: H, format: 'PNG', bitsPerComponent: 8, alpha: true });
	expect(opened.notes).toEqual([]);
	const metrics = await client.request('metrics', { a: opened.a.doc, b: opened.b.doc, threshold: 2 });
	const { maxAbs, meanAbs, over } = expectedDifferences();
	expect(metrics.maxAbs).toBe(maxAbs);
	expect(metrics.meanAbs).toBeCloseTo(meanAbs, 9);
	expect(metrics.overCount).toBe(over);
	expect(metrics.overShare).toBeCloseTo(over / (W * H), 12);
	expect(metrics.psnr).toBeCloseTo(psnr(a, b), 6);
	const reference = ssim(luma(a), luma(b), W, H);
	expect(Math.abs(metrics.ssim - reference)).toBeLessThan(1e-5);
	expect(metrics.ssim).toBeLessThan(1);
	console.log(`render-compare e2e: PSNR ${metrics.psnr.toFixed(4)} dB (reference ${psnr(a, b).toFixed(4)}), SSIM ${metrics.ssim.toFixed(6)} (reference ${reference.toFixed(6)})`);
	const [x, y] = metrics.maxAt;
	const probe = await client.request('probe', { docs: [opened.a.doc, opened.b.doc], x, y });
	const i = (y * W + x) * 4;
	expect(probe.values).toEqual([[...a.slice(i, i + 4)], [...b.slice(i, i + 4)]]);
	const same = await client.request('metrics', { a: opened.a.doc, b: opened.a.doc, threshold: 2 });
	expect(same).toMatchObject({ identical: true, psnr: null, ssim: 1, maxAbs: 0, overCount: 0 });
	const preview = await client.request('preview', { doc: opened.a.doc, scale: 0.5 });
	expect([preview.width, preview.height, preview.png.startsWith('iVBORw0KGgo')]).toEqual([32, 24, true]);
	const region = await client.request('region', { doc: opened.b.doc, x: 60, y: 40, w: 16, h: 16, level: 1 });
	expect([region.x, region.y, region.w, region.h, region.width, region.height]).toEqual([60, 40, 4, 8, 4, 8]);
	await client.request('close', { docs: [opened.a.doc, opened.b.doc] });
	await expect(client.request('probe', { docs: [opened.a.doc], x: 0, y: 0 })).resolves.toEqual({ x: 0, y: 0, values: [null] });
}, 180000);

// ffmpeg's psnr averages the MSE of every plane: alpha is dropped first (gbrp), as the helper's PSNR is over R, G and B.
test.skipIf(!xcode || !ffmpeg)('PSNR matches ffmpeg\'s psnr filter on the same files', () => {
	const result = spawnSync('ffmpeg', ['-hide_banner', '-i', join(scratch, 'a.png'), '-i', join(scratch, 'b.png'), '-lavfi', '[0:v]format=gbrp[a];[1:v]format=gbrp[b];[a][b]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
	const average = Number(/average:([\d.]+)/.exec(result.stderr)?.[1]);
	expect(average).toBeCloseTo(psnr(a, b), 2);
});

test.skipIf(!xcode)('the streaming PNG decoder gives ImageIO\'s pixels for every color type, depth and filter', async () => {
	const w = 37, h = 23;
	let seed = 11;
	const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24);
	const bytes = (count: number) => Uint8Array.from({ length: count }, random);
	const packed = (channels: number, depth: number) => bytes(Math.ceil((w * channels * depth) / 8) * h);
	const palette = bytes(16 * 3);
	const cases: [string, number, number, Uint8Array, { palette?: Uint8Array; trns?: Uint8Array }?][] = [
		['rgb8', 2, 8, packed(3, 8)],
		['rgba8', 6, 8, packed(4, 8)],
		['gray8', 0, 8, packed(1, 8)],
		['gray-alpha8', 4, 8, packed(2, 8)],
		['gray1', 0, 1, packed(1, 1)],
		['gray2', 0, 2, packed(1, 2)],
		['gray4', 0, 4, packed(1, 4)],
		['palette4', 3, 4, packed(1, 4), { palette, trns: Uint8Array.from([0, 128, 255, 7]) }],
		['palette8', 3, 8, Uint8Array.from(packed(1, 8), value => value % 16), { palette }],
		['rgb16', 2, 16, packed(3, 16)],
		['rgba16', 6, 16, packed(4, 16)],
		['gray-alpha16', 4, 16, packed(2, 16)],
		['rgb8-key', 2, 8, packed(3, 8).fill(9, 0, 30), { trns: Uint8Array.from([0, 9, 0, 9, 0, 9]) }],
	];
	const decoders: string[] = [];
	for (const [name, colorType, depth, data, extra] of cases) {
		const file = join(scratch, `${name}.png`);
		writeFileSync(file, encodePngRows(w, h, colorType, depth, data, extra));
		const stream = await client.request('openPair', { a: file, b: file });
		const imageio = await client.request('openPair', { a: file, b: file, decoder: 'imageio' });
		decoders.push(`${name}: ${stream.a.decoder} / ${imageio.a.decoder}`);
		const metrics = await client.request('metrics', { a: stream.a.doc, b: imageio.a.doc, threshold: 0 });
		expect({ name, maxAbs: metrics.maxAbs, at: metrics.maxAt }).toEqual({ name, maxAbs: 0, at: [0, 0] });
		await client.request('close', { docs: [stream.a.doc, stream.b.doc, imageio.a.doc, imageio.b.doc] });
	}
	// ImageIO gives a gray or plain indexed PNG a gray or indexed color space, which Core Graphics converts to the
	// pair's RGB one: those keep the ImageIO path, so that both sides convert alike.
	const imageIOOnly = new Set(['gray8', 'gray-alpha8', 'gray1', 'gray2', 'gray4', 'palette8', 'gray-alpha16']);
	expect(decoders).toEqual(cases.map(([name]) => `${name}: ${imageIOOnly.has(name) ? 'ImageIO' : 'PNG stream'} / ImageIO`));
}, 180000);

test.skipIf(!xcode)('a size difference is reported, an unreadable file is an error, and a cancelled request stops', async () => {
	expect(await client.request('compareFiles', { a: join(scratch, 'a.png'), b: join(scratch, 'small.png'), threshold: 2 })).toMatchObject({ sizeMismatch: true, a: [W, H], b: [W - 4, H] });
	await expect(client.request('compareFiles', { a: join(scratch, 'a.png'), b: join(scratch, 'broken.png'), threshold: 2 })).rejects.toThrow('broken.png is not a picture ImageIO can decode.');
	await expect(client.request('compareFiles', { a: join(scratch, 'a.png'), b: join(scratch, 'b.png'), threshold: 2 }, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(CancelledError);
	expect((await client.request('compareFiles', { a: join(scratch, 'a.png'), b: join(scratch, 'b.png'), threshold: 2 })).maxAbs).toBe(expectedDifferences().maxAbs);
}, 180000);

test.skipIf(!xcode)('H.264 and HEVC, HEVC with alpha, PQ and HLG open; frames decode for display; 30 and 25 fps align by time', async () => {
	const infos: Record<string, any> = {};
	for (const name of ['a', 'b', 'pq', 'hlg', 'alpha']) infos[name] = await client.request('videoInfo', { path: join(scratch, `${name}.mov`) });
	expect(infos.a).toMatchObject({ width: 320, height: 180, frames: 30, codec: 'avc1', transfer: 'SDR', alpha: false });
	expect(infos.b).toMatchObject({ frames: 25, codec: 'hvc1' });
	expect(infos.pq).toMatchObject({ transfer: 'PQ', bitDepth: 10, primaries: 'ITU_R_2020' });
	expect(infos.hlg).toMatchObject({ transfer: 'HLG' });
	expect(infos.alpha).toMatchObject({ alpha: true });
	for (const name of ['pq', 'hlg', 'alpha']) {
		const frame = await client.request('frame', { path: join(scratch, `${name}.mov`), index: 2, scale: 1 });
		expect([frame.width, frame.height, frame.fullWidth, frame.index]).toEqual([320, 180, 320, 2]);
		expect(frame.time).toBeCloseTo(2 / 30, 6);
		await client.request('close', { docs: [frame.doc] });
	}
	const alignment = alignFrames(infos.a.times, infos.b.times);
	expect(alignment.pairs).toHaveLength(30);
	expect(alignment.notes[0]).toBe('Frame rates differ: A 30 fps, B 25 fps. Frames are paired by presentation time.');
	const frames: any[] = [];
	const result = await client.request('videoMetrics', { a: join(scratch, 'a.mov'), b: join(scratch, 'b.mov'), pairs: alignment.pairs, start: 0, threshold: 2 }, { onProgress: (frame: any) => frames.push(frame) });
	expect(result.frames).toBe(30);
	expect(frames.map(frame => frame.frame)).toEqual([...Array(30).keys()]);
	expect(frames[0].flicker).toBeNull();
	const summary = summarizeFrames(frames);
	expect(summary.ssim).toBeLessThan(0.999);
	expect(summary.flicker).toBeGreaterThan(0);
	// The flash on every tenth frame of B from the fifth: the frames paired with B's 5th, 15th and so on flicker most.
	const flashed = new Set(alignment.pairs.filter(([, ib]: number[]) => ib % 10 === 5).map(([ia]: number[]) => ia));
	const byFlicker = frames.filter(frame => frame.flicker !== null).sort((x, y) => y.flicker - x.flicker).slice(0, 2).map(frame => frame.frame);
	for (const frame of byFlicker) expect(flashed.has(frame) || flashed.has(frame - 1)).toBe(true);
	const same: any[] = [];
	await client.request('videoMetrics', { a: join(scratch, 'a.mov'), b: join(scratch, 'same.mov'), pairs: alignFrames(infos.a.times, infos.a.times).pairs, start: 10, threshold: 2 }, { onProgress: (frame: any) => same.push(frame) });
	expect(same.map(frame => frame.frame)).toEqual([...Array(20).keys()].map(i => i + 10));
	expect(same.every(frame => frame.identical && frame.ssim === 1 && frame.flicker === 0)).toBe(true);
	const pq = await client.request('videoMetrics', { a: join(scratch, 'pq.mov'), b: join(scratch, 'hlg.mov'), pairs: [[0, 0], [1, 1]], start: 0, threshold: 2 }, { onProgress: () => {} });
	expect(pq.frames).toBe(2);
	const small = await client.request('videoInfo', { path: join(scratch, 'small.mov') });
	expect(await client.request('videoMetrics', { a: join(scratch, 'a.mov'), b: join(scratch, 'small.mov'), pairs: alignFrames(infos.a.times, small.times).pairs, start: 0, threshold: 2 })).toEqual({ sizeMismatch: true, a: [320, 180], b: [160, 90] });
}, 240000);
