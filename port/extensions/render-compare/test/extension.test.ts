import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeConfig, reset, state, vscode } from './vscode-mock';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 15000) {
	for (const start = Date.now(); !check() && Date.now() - start < ms;) await wait(5);
	expect(check()).toBe(true);
}

/** The helper's answers, in process: what the Swift helper would say about generated fixtures. */
class FakeHelper {
	static instances: FakeHelper[] = [];
	requests: { op: string; params: any; signal?: AbortSignal; aborted: boolean }[] = [];
	disposed = false;
	constructor() {
		FakeHelper.instances.push(this);
	}
	async start() {}
	dispose() {
		this.disposed = true;
	}
	of(op: string) {
		return this.requests.filter(request => request.op === op);
	}
	request(op: string, params: any = {}, { signal, onProgress }: { signal?: AbortSignal; onProgress?: (value: any) => void } = {}) {
		const entry = { op, params, signal, aborted: false };
		this.requests.push(entry);
		return new Promise((resolve, reject) => {
			const abort = () => {
				entry.aborted = true;
				reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener('abort', abort, { once: true });
			answer(op, params, onProgress, signal).then(resolve, reject);
		});
	}
}

const image = (doc: number, width = 64, height = 48) => ({ doc, width, height, format: 'PNG', colorSpace: 'kCGColorSpaceSRGB', bitsPerComponent: 8, alpha: false });
const frameCount = 300;
let metricsDelay = 0;

async function answer(op: string, params: any, onProgress?: (value: any) => void, signal?: AbortSignal): Promise<any> {
	await wait(0);
	switch (op) {
		case 'openPair':
			return { a: image(1, 4096, 2048), b: image(2, 4096, 2048), notes: ['Formats differ (PNG and JPG).'] };
		case 'preview':
			return { width: Math.round(4096 * params.scale), height: Math.round(2048 * params.scale), png: `preview-${params.doc}` };
		case 'metrics':
			await wait(metricsDelay);
			return { maxAbs: 6, maxAt: [3, 4], meanAbs: 0.07, psnr: 51.8, ssim: 0.9998, overShare: 0.0005, identical: false };
		case 'region':
			await wait(5);
			return { ...params, width: params.w / params.level, height: params.h / params.level, png: `region-${params.doc}` };
		case 'probe':
			return { x: params.x, y: params.y, values: [[1, 2, 3, 255], [1, 2, 4, 255]] };
		case 'close':
			return {};
		case 'videoInfo':
			return { width: 320, height: 180, frames: frameCount, times: Array.from({ length: frameCount }, (_, i) => i / 30), codec: 'avc1', transfer: 'SDR', alpha: false };
		case 'frame':
			return { doc: 100 + params.index, index: params.index, width: 320, height: 180, fullWidth: 320, fullHeight: 180, time: params.index / 30, png: `frame-${params.index}` };
		case 'videoMetrics': {
			for (let k = Math.max(0, params.start - 1); k < params.pairs.length; k++) {
				if (signal?.aborted) return {};
				await wait(2);
				if (k >= params.start) onProgress?.({ frame: k, psnr: 40 + (k % 7), ssim: 0.99 + (k % 5) / 1000, maxAbs: k % 9, meanAbs: 0.1, overShare: 0.0001, flicker: k ? 0.2 : null, identical: false });
			}
			return { frames: params.pairs.length - params.start };
		}
		case 'compareFiles':
			if (params.a.endsWith('broken.png')) throw new Error('broken.png is not a picture ImageIO can decode.');
			if (params.a.endsWith('changed.png')) return { maxAbs: 40, meanAbs: 3, psnr: 30, ssim: 0.93, overShare: 0.2, identical: false, infoA: {}, infoB: {}, notes: [] };
			return { maxAbs: 0, meanAbs: 0, psnr: null, ssim: 1, overShare: 0, identical: true, infoA: {}, infoB: {}, notes: [] };
	}
	throw new Error(`Unknown request ${op}.`);
}

mock.module('vscode', () => vscode);
mock.module(join(import.meta.dir, '../lib/helper-build.js'), () => ({ ensureHelper: async () => '/fake/render-compare-helper' }));
mock.module(join(import.meta.dir, '../lib/helper.js'), () => ({ HelperClient: FakeHelper, CancelledError: Error }));
const extension = require('../extension');
const manifest = require('../package.json');

const root = mkdtempSync(join(tmpdir(), 'render-compare-extension-'));
for (const file of ['a.png', 'b.png', 'a.mov', 'b.mov', 'notes.txt', 'A/same.png', 'A/changed.png', 'A/broken.png', 'A/gone.png', 'B/same.png', 'B/changed.png', 'B/broken.png', 'B/new.png']) {
	mkdirSync(join(root, file, '..'), { recursive: true });
	writeFileSync(join(root, file), '');
}
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The helper is a stand-in, so the panel works on every system.
const platform = process.platform;
beforeAll(() => Object.defineProperty(process, 'platform', { value: 'darwin' }));
afterAll(() => Object.defineProperty(process, 'platform', { value: platform }));

let context: any;
let api: any;
beforeEach(() => {
	reset();
	FakeHelper.instances.length = 0;
	metricsDelay = 0;
	state.folders = [{ uri: { fsPath: root, scheme: 'file' } }];
	context = { subscriptions: [] as any[], extensionUri: { fsPath: '/ext' }, globalStorageUri: { fsPath: '/storage' } };
	api = extension.activate(context);
});
afterEach(() => {
	for (const subscription of context.subscriptions) subscription.dispose();
});

const command = (id: string, ...args: any[]) => state.commands.get(id)!(...args);
const file = (name: string) => ({ fsPath: join(root, name), scheme: 'file' });

test('the manifest contributes the commands it registers, the explorer entries and the threshold settings', () => {
	const contributed = manifest.contributes.commands.map((item: any) => item.command).sort();
	expect([...state.commands.keys()].sort()).toEqual(contributed);
	expect([...manifest.activationEvents].sort()).toEqual([...contributed.map((id: string) => `onCommand:${id}`), 'onUri'].sort());
	expect(manifest.contributes.menus['explorer/context'].map((item: any) => item.command)).toEqual(['rscode.renderCompare.selectForCompare', 'rscode.renderCompare.compareWithSelected', 'rscode.renderCompare.compareSelected']);
	const settings = Object.keys(manifest.contributes.configuration.properties).map(key => key.replace('rscode.renderCompare.', ''));
	expect(settings.sort()).toEqual(Object.keys(require('../webview/core').DEFAULT_THRESHOLDS).sort());
	expect(manifest.publisher).toBe('rscode');
	expect(manifest.engines.vscode).toBe('^1.148.0');
});

test('Select for Render Compare, then Render Compare with Selected opens two pictures: previews, then metrics with a verdict', async () => {
	await command('rscode.renderCompare.selectForCompare', file('a.png'));
	expect(state.executed).toEqual([['setContext', 'rscode.renderCompare.selected', true]]);
	await command('rscode.renderCompare.compareWithSelected', file('b.png'));
	const [panel] = state.panels;
	expect(panel.title).toBe('a.png ↔ b.png');
	expect(panel.options).toMatchObject({ enableScripts: true, retainContextWhenHidden: false });
	expect(panel.webview.html).toContain("script-src 'nonce-");
	expect(panel.webview.html).toContain('webview:/ext/webview/render-compare.js');
	expect(FakeHelper.instances).toHaveLength(0);
	await panel.send({ type: 'ready' });
	const [helper] = FakeHelper.instances;
	expect(helper.of('openPair')[0].params).toEqual({ a: join(root, 'a.png'), b: join(root, 'b.png') });
	// 4096 × 2048 previews at 2048 on the longer side.
	expect(helper.of('preview').map(request => request.params)).toEqual([{ doc: 1, scale: 0.5 }, { doc: 2, scale: 0.5 }]);
	const pair = panel.of('pair')[0];
	expect(pair).toMatchObject({ a: { name: 'a.png', width: 4096 }, b: { name: 'b.png' }, notes: ['Formats differ (PNG and JPG).'], preview: { scale: 0.5, a: { png: 'preview-1', width: 2048 } }, pixelThreshold: 2 });
	expect(helper.of('metrics')[0].params).toEqual({ a: 1, b: 2, threshold: 2 });
	expect(panel.of('metrics')[0]).toMatchObject({ result: { psnr: 51.8 }, verdict: { status: 'pass', reasons: [] } });
	expect(panel.posted.at(-1)).toEqual({ type: 'status', text: '', busy: false });

	// Two regions in a row: the first is cancelled, the second answers.
	const first = panel.send({ type: 'region', seq: 1, x: 0, y: 0, w: 1024, h: 512, level: 1 });
	const second = panel.send({ type: 'region', seq: 2, x: 512, y: 0, w: 1024, h: 512, level: 2 });
	await Promise.all([first, second]);
	expect(helper.of('region').map(request => [request.params.x, request.aborted])).toEqual([[0, true], [0, true], [512, false], [512, false]]);
	expect(panel.of('region')).toEqual([{ type: 'region', seq: 2, a: { doc: 1, x: 512, y: 0, w: 1024, h: 512, level: 2, width: 512, height: 256, png: 'region-1' }, b: { doc: 2, x: 512, y: 0, w: 1024, h: 512, level: 2, width: 512, height: 256, png: 'region-2' } }]);
	await panel.send({ type: 'probe', x: 3, y: 4 });
	expect(panel.of('probe')).toEqual([{ type: 'probe', x: 3, y: 4, a: [1, 2, 3, 255], b: [1, 2, 4, 255] }]);
	await panel.send({ type: 'region', seq: 3, x: -5, y: 0, w: 10, h: 10, level: 1 });
	expect(helper.of('region')).toHaveLength(4);

	// A stricter PSNR threshold changes the verdict without measuring again; a new pixel threshold measures again.
	changeConfig({ 'rscode.renderCompare.minPsnr': 60 });
	expect(panel.of('metrics').at(-1).verdict).toEqual({ status: 'fail', reasons: ['PSNR 51.80 dB < 60'] });
	expect(helper.of('metrics')).toHaveLength(1);
	changeConfig({ 'rscode.renderCompare.pixelThreshold': 8 });
	await until(() => helper.of('metrics').length === 2 && panel.of('metrics').length === 3);
	expect(helper.of('metrics')[1].params.threshold).toBe(8);
	expect(helper.of('openPair')).toHaveLength(1);

	panel.dispose();
	await until(() => helper.disposed);
	expect(helper.of('close').at(-1).params).toEqual({ docs: [1, 2] });
});

test('hiding the panel stops the work and posts nothing; showing it again resends what was computed and goes on', async () => {
	metricsDelay = 200;
	await command('rscode.renderCompare.comparePaths', 'a.png', join(root, 'b.png'));
	const [panel] = state.panels;
	const ready = panel.send({ type: 'ready' });
	const [helper] = FakeHelper.instances.length ? FakeHelper.instances : await until(() => FakeHelper.instances.length === 1).then(() => FakeHelper.instances);
	await until(() => helper.of('metrics').length === 1);
	panel.setVisible(false);
	await ready;
	expect(helper.of('metrics')[0].aborted).toBe(true);
	const before = panel.posted.length;
	await wait(250);
	expect(panel.posted.length).toBe(before);
	panel.setVisible(true);
	metricsDelay = 0;
	await panel.send({ type: 'ready' });
	// The decoded pair and its previews are kept: only the metrics run again.
	expect(helper.of('openPair')).toHaveLength(1);
	expect(helper.of('preview')).toHaveLength(2);
	expect(helper.of('metrics')).toHaveLength(2);
	expect(panel.of('metrics')).toHaveLength(1);
});

test('two videos: aligned frames on demand, per-frame metrics in batches, resumed after a hide from the first frame not measured', async () => {
	await command('rscode.renderCompare.compareSelected', file('a.mov'), [file('a.mov'), file('b.mov')]);
	const [panel] = state.panels;
	const ready = panel.send({ type: 'ready' });
	await until(() => panel.of('frameMetrics').length > 0);
	const [helper] = FakeHelper.instances;
	const video = panel.of('video')[0];
	expect(video.times).toHaveLength(frameCount);
	expect(video.a).toMatchObject({ name: 'a.mov', frames: frameCount, codec: 'avc1' });
	expect(video.a.times).toBeUndefined();
	expect(video.notes).toEqual([]);
	panel.setVisible(false);
	await ready;
	const measured = Math.max(...panel.of('frameMetrics').flatMap((message: any) => message.frames.map((frame: any) => frame.frame))) + 1;
	expect(measured).toBeLessThan(frameCount);
	panel.setVisible(true);
	const again = panel.send({ type: 'ready' });
	await panel.send({ type: 'frame', index: 5 });
	await again;
	const runs = helper.of('videoMetrics');
	expect(runs).toHaveLength(2);
	expect(runs[0].aborted).toBe(true);
	expect(runs[1].params.start).toBeGreaterThanOrEqual(measured);
	expect(panel.of('frameMetrics').some((message: any) => message.reset)).toBe(true);
	const summary = panel.of('videoSummary')[0];
	expect(summary.result.frames).toBe(frameCount);
	expect(summary.verdict.status).toBe('pass');
	expect(helper.of('frame').map(request => [request.params.path.endsWith('a.mov') ? 'a' : 'b', request.params.index, request.params.scale])).toEqual([['a', 5, 1], ['b', 5, 1]]);
	expect(panel.of('frame')[0]).toMatchObject({ index: 5, a: { png: 'frame-5', doc: 105 }, b: { png: 'frame-5' } });
	await panel.send({ type: 'frame', index: 6 });
	expect(helper.of('close').at(-1).params).toEqual({ docs: [105, 105] });
	await panel.send({ type: 'probe', x: 1, y: 1 });
	expect(helper.of('probe').at(-1).params.docs).toEqual([106, 106]);
	await panel.send({ type: 'frame', index: frameCount + 3 });
	expect(helper.of('frame')).toHaveLength(4);
});

test('two folders: pairs measured one by one with verdicts, Open Pair and Export Summary', async () => {
	await command('rscode.renderCompare.comparePaths', join(root, 'A'), 'B');
	const [panel] = state.panels;
	await panel.send({ type: 'ready' });
	const [helper] = FakeHelper.instances;
	const folder = panel.of('folder')[0];
	expect(folder.rows.map((row: any) => row.name)).toEqual(['broken.png', 'changed.png', 'same.png']);
	expect([folder.onlyA, folder.onlyB]).toEqual([['gone.png'], ['new.png']]);
	expect(helper.of('compareFiles').map(request => request.params)).toEqual(['broken.png', 'changed.png', 'same.png'].map(name => ({ a: join(root, 'A', name), b: join(root, 'B', name), threshold: 2 })));
	expect(panel.of('pairResult').map((message: any) => [message.name, message.verdict.status])).toEqual([['broken.png', 'error'], ['changed.png', 'fail'], ['same.png', 'pass']]);
	expect(panel.of('pairResult')[1].result.infoA).toBeUndefined();
	await panel.send({ type: 'openPair', index: 1 });
	expect(state.panels).toHaveLength(2);
	expect(state.panels[1].title).toBe('changed.png ↔ changed.png');
	state.saveTarget = { fsPath: join(root, 'summary.md') };
	await panel.send({ type: 'export' });
	const [[target, markdown]] = state.written;
	expect(target.fsPath).toBe(join(root, 'summary.md'));
	expect(markdown).toContain('- Pairs: 3, passed 1, failed 1, errors 1, not measured 0; only in A 1, only in B 1');
	expect(markdown).toContain('| changed.png | Fail | 40 | 3 | 30.00 | 0.93000 | 20.00% | — |');
	// Shown again: nothing is measured twice.
	panel.setVisible(false);
	panel.setVisible(true);
	await panel.send({ type: 'ready' });
	expect(helper.of('compareFiles')).toHaveLength(3);
	expect(panel.of('folder').at(-1).rows.map((row: any) => row.verdict.status)).toEqual(['error', 'fail', 'pass']);
});

test('paths that are not two pictures, two videos or two folders are refused; a link only opens absolute paths', async () => {
	await command('rscode.renderCompare.comparePaths', 'a.png', 'a.mov');
	await command('rscode.renderCompare.comparePaths', 'a.png', 'notes.txt');
	await command('rscode.renderCompare.comparePaths', 'a.png', 'missing.png');
	await command('rscode.renderCompare.comparePaths', 'a.png');
	await command('rscode.renderCompare.compareSelected', file('a.png'), [file('a.png')]);
	expect(state.panels).toHaveLength(0);
	expect(state.messages).toEqual([
		'Render Compare compares two pictures, two videos or two folders.',
		'Render Compare compares two pictures, two videos or two folders.',
		`Render Compare: ${join(root, 'missing.png')} does not exist.`,
		'Render Compare: Compare Paths takes two paths, absolute or relative to the workspace folder.',
		'Select two pictures, two videos or two folders to compare.',
	]);
	state.uriHandler.handleUri({ path: '/compare', query: 'a=a.png&b=b.png' });
	await wait(10);
	expect(state.panels).toHaveLength(0);
	state.uriHandler.handleUri({ path: '/compare', query: new URLSearchParams({ a: join(root, 'a.png'), b: join(root, 'b.png') }).toString() });
	await until(() => state.panels.length === 1);
	state.openDialog.push(join(root, 'A'), join(root, 'B'));
	await command('rscode.renderCompare.compare');
	expect(state.panels).toHaveLength(2);
	await api.compare(join(root, 'a.mov'), join(root, 'b.mov'));
	expect(state.panels).toHaveLength(3);
});
