import { expect, test } from 'bun:test';
import { luma, psnr, ssim, texture } from './reference';

const Core = require('../webview/core');
const { validatePageMessage } = require('../lib/messages');

test('the reference metrics give the values their definitions give on synthetic arrays', () => {
	const a = texture(40, 30, 7);
	// A uniform error of d levels: MSE = d², PSNR = 10 log10(255² / d²).
	const offset = a.map((value, i) => (i % 4 === 3 ? value : Math.min(255, value + 3)));
	const clipped = a.filter((_, i) => i % 4 !== 3).some(value => value > 252);
	expect(clipped).toBe(false);
	expect(psnr(a, offset)).toBeCloseTo(10 * Math.log10(255 ** 2 / 9), 10);
	expect(psnr(a, a)).toBe(Infinity);
	// Two constant pictures: no variance, so SSIM is the luminance term (2ab + C1) / (a² + b² + C1).
	const c1 = (0.01 * 255) ** 2;
	const flat = (value: number) => new Float64Array(20 * 20).fill(value);
	expect(ssim(flat(100), flat(120), 20, 20)).toBeCloseTo((2 * 100 * 120 + c1) / (100 ** 2 + 120 ** 2 + c1), 12);
	expect(ssim(luma(a), luma(a), 40, 30)).toBeCloseTo(1, 12);
	// A picture against its negative: the structure term is negative.
	const x = luma(a), negative = x.map(value => 255 - value);
	expect(ssim(x, negative, 40, 30)).toBeLessThan(0);
});

test('thresholds come from the settings, checked; null leaves a check out', () => {
	const settings: Record<string, unknown> = { pixelThreshold: 300, minPsnr: null, minSsim: 'high', maxDifferentPixels: -1, maxFlicker: 0.5 };
	expect(Core.readThresholds((key: string) => settings[key])).toEqual({
		pixelThreshold: 255, minPsnr: null, minSsim: 0.99, maxDifferentPixels: 0.1, maxAbsDifference: null, maxMeanAbsDifference: null, maxFlicker: 0.5,
	});
	expect(Core.readThresholds(() => undefined)).toEqual({ ...Core.DEFAULT_THRESHOLDS });
	expect(Core.readThresholds((key: string) => (key === 'pixelThreshold' ? null : undefined)).pixelThreshold).toBe(2);
});

test('a pair passes when every set threshold holds, and says which ones fail', () => {
	const thresholds = { ...Core.DEFAULT_THRESHOLDS, maxAbsDifference: 10, maxFlicker: 1 };
	expect(Core.verdict(undefined, thresholds)).toEqual({ status: 'pending', reasons: [] });
	expect(Core.verdict({ identical: true, psnr: null, ssim: 1, maxAbs: 0, meanAbs: 0, overShare: 0 }, thresholds)).toEqual({ status: 'pass', reasons: [] });
	expect(Core.verdict({ psnr: 39.5, ssim: 0.98, maxAbs: 12, meanAbs: 0.3, overShare: 0.002, flicker: 1.5 }, thresholds)).toEqual({
		status: 'fail',
		reasons: ['PSNR 39.50 dB < 40', 'SSIM 0.98000 < 0.99', '0.20% of pixels differ > 0.1%', 'Max difference 12 > 10', 'Flicker 1.500 > 1'],
	});
	expect(Core.verdict({ psnr: 41, ssim: 0.995, maxAbs: 4, meanAbs: 0.01, overShare: 0.0009 }, thresholds).status).toBe('pass');
	expect(Core.verdict({ sizeMismatch: true, a: [64, 48], b: [60, 48] }, thresholds)).toEqual({ status: 'fail', reasons: ['Sizes differ: 64 × 48 and 60 × 48'] });
	expect(Core.verdict({ error: 'b.png cannot be read.' }, thresholds)).toEqual({ status: 'error', reasons: ['b.png cannot be read.'] });
	// SSIM is undefined below the 11 × 11 window: its check is left out.
	expect(Core.verdict({ psnr: 50, ssim: null, maxAbs: 1, meanAbs: 0.1, overShare: 0 }, thresholds).status).toBe('pass');
});

test('a video summary is its worst frame per metric, with the worst frames first', () => {
	const frames = [
		{ frame: 0, identical: true, psnr: null, ssim: 1, maxAbs: 0, meanAbs: 0, overShare: 0, flicker: null },
		{ frame: 1, psnr: 45, ssim: 0.999, maxAbs: 3, meanAbs: 0.1, overShare: 0.0001, flicker: 0.2 },
		{ frame: 2, psnr: 30, ssim: 0.95, maxAbs: 40, meanAbs: 2, overShare: 0.1, flicker: 3 },
		{ frame: 3, psnr: 35, ssim: 0.95, maxAbs: 20, meanAbs: 1, overShare: 0.05, flicker: 1 },
	];
	const summary = Core.summarizeFrames(frames);
	expect(summary).toMatchObject({ frames: 4, identical: false, psnr: 30, ssim: 0.95, maxAbs: 40, overShare: 0.1, flicker: 3, worst: [2, 3, 1] });
	expect(summary.meanAbs).toBeCloseTo(0.775, 12);
	expect(summary.meanSsim).toBeCloseTo((1 + 0.999 + 0.95 + 0.95) / 4, 12);
	expect(Core.summarizeFrames([frames[0]])).toMatchObject({ frames: 1, identical: true, psnr: null, worst: [] });
	expect(Core.summarizeFrames([])).toEqual({ frames: 0 });
	expect(Core.verdict(Core.summarizeFrames([]), Core.DEFAULT_THRESHOLDS)).toEqual({ status: 'error', reasons: ['No frames to compare'] });
});

test('the folder table sorts by any column with the rows that have no value last', () => {
	const rows = [
		{ index: 0, name: 'b.png', result: { psnr: 30, ssim: 0.9, maxAbs: 9 }, verdict: { status: 'fail' } },
		{ index: 1, name: 'a.png', result: { identical: true, psnr: null, ssim: 1, maxAbs: 0 }, verdict: { status: 'pass' } },
		{ index: 2, name: 'c.png', result: undefined, verdict: undefined },
		{ index: 3, name: 'd.png', result: { error: 'x' }, verdict: { status: 'error' } },
	];
	const names = (key: string, descending = false) => Core.sortRows(rows, key, descending).map((row: any) => row.name);
	expect(names('name')).toEqual(['a.png', 'b.png', 'c.png', 'd.png']);
	expect(names('status')).toEqual(['b.png', 'd.png', 'a.png', 'c.png']);
	expect(names('psnr')).toEqual(['b.png', 'a.png', 'c.png', 'd.png']);
	expect(names('psnr', true)).toEqual(['a.png', 'b.png', 'c.png', 'd.png']);
	expect(names('ssim')).toEqual(['b.png', 'a.png', 'c.png', 'd.png']);
	expect(Core.worstPairs(rows, 2).map((row: any) => row.name)).toEqual(['b.png', 'd.png']);
});

test('numbers read the same in the page and the report', () => {
	expect([Core.formatLevel(3), Core.formatLevel(12.345), Core.formatLevel(0.0684), Core.formatLevel(null)]).toEqual(['3', '12.3', '0.068', '—']);
	expect([Core.formatPsnr({ identical: true }), Core.formatPsnr({ psnr: 51.8433 }), Core.formatPsnr({ psnr: null })]).toEqual(['∞', '51.84', '—']);
	expect([Core.formatShare(0), Core.formatShare(0.022786), Core.formatShare(0.000123), Core.formatShare(1)]).toEqual(['0%', '2.28%', '0.012%', '100.00%']);
	expect(Core.formatSsim(0.99985075)).toBe('0.99985');
});

test('the difference picture: black up to the threshold, the luma heat map or the channels times the gain above it', () => {
	const a = new Uint8ClampedArray([100, 100, 100, 255, 100, 100, 100, 255, 0, 0, 0, 255, 50, 60, 70, 255]);
	const b = new Uint8ClampedArray([101, 100, 100, 255, 110, 100, 100, 255, 0, 0, 0, 0, 50, 60, 70, 255]);
	const out = new Uint8ClampedArray(16);
	expect(Core.diffPixels(a, b, out, { mode: 'channels', gain: 10, threshold: 2 })).toBe(2);
	expect([...out]).toEqual([0, 0, 0, 255, 100, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
	expect(Core.diffPixels(a, b, out, { mode: 'luma', gain: 1, threshold: 0 })).toBe(3);
	// ΔR of 1 is ΔY' 0.21 but a quarter of the channel's: 0.25, rounding to 0, the bottom of the heat map.
	expect([...out.slice(0, 4)]).toEqual([0, 0, 0, 255]);
	expect([...out.slice(4, 8)]).toEqual([...Core.heat(3 / 255), 255]);
	expect([...out.slice(8, 12)]).toEqual([255, 255, 255, 255]);
	expect([...out.slice(12, 16)]).toEqual([0, 0, 0, 255]);
	expect(Core.heat(0)).toEqual([0, 0, 0]);
	expect(Core.heat(1)).toEqual([255, 255, 255]);
});

test('the view: fit, the region level for a zoom, the pixels in view and the pixel under the pointer', () => {
	expect(Core.fitZoom(1000, 600, 8000, 6000)).toBe(0.1);
	expect(Core.fitZoom(1000, 600, 64, 48)).toBe(1);
	expect([1, 0.9, 0.5, 0.26, 0.1, 4].map(Core.levelFor)).toEqual([1, 1, 2, 2, 8, 1]);
	expect(Core.visibleRect({ zoom: 2, cx: 50, cy: 40 }, 100, 60, 64, 48)).toEqual({ x: 25, y: 25, w: 39, h: 23 });
	expect(Core.pixelAt({ zoom: 4, cx: 32, cy: 24 }, 100, 80, 50, 40, 64, 48)).toEqual({ x: 32, y: 24 });
	expect(Core.pixelAt({ zoom: 4, cx: 32, cy: 24 }, 100, 80, 0, 0, 64, 48)).toEqual({ x: 19, y: 14 });
	expect(Core.pixelAt({ zoom: 1, cx: 0, cy: 0 }, 100, 80, 0, 0, 64, 48)).toBeNull();
	const zoomed = Core.zoomAt({ zoom: 1, cx: 32, cy: 24 }, 100, 80, 80, 40, 2);
	expect(Core.pixelAt(zoomed, 100, 80, 80, 40, 64, 48)).toEqual(Core.pixelAt({ zoom: 1, cx: 32, cy: 24 }, 100, 80, 80, 40, 64, 48));
});

test('the host takes only well-formed page messages', () => {
	expect(validatePageMessage({ type: 'region', seq: 3, x: 0, y: 8, w: 512, h: 256, level: 4, extra: 1 })).toEqual({ type: 'region', seq: 3, x: 0, y: 8, w: 512, h: 256, level: 4 });
	expect(validatePageMessage({ type: 'region', seq: 3, x: 0, y: 8, w: 512, h: 256, level: 3 })).toBeUndefined();
	expect(validatePageMessage({ type: 'region', seq: 3, x: -1, y: 8, w: 512, h: 256, level: 1 })).toBeUndefined();
	expect(validatePageMessage({ type: 'probe', x: 1.5, y: 2 })).toBeUndefined();
	expect(validatePageMessage({ type: 'probe', x: 1, y: 2 })).toEqual({ type: 'probe', x: 1, y: 2 });
	expect(validatePageMessage({ type: 'frame', index: '2' })).toBeUndefined();
	expect(validatePageMessage({ type: 'openPair', index: 4 })).toEqual({ type: 'openPair', index: 4 });
	expect(validatePageMessage({ type: 'run', command: 'rm' })).toBeUndefined();
	expect(validatePageMessage(null)).toBeUndefined();
});
