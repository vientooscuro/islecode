// The real thing: builds the helper with this Mac's Xcode, compiles generated models with coremlcompiler and asks
// the helper for the description, the compute plan and latency. Skipped, with the reason printed, without Xcode.
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as m from './models';

const { ensureHelper } = require('../lib/helper-build');
const { HelperClient } = require('../lib/helper');
const { CompileCache } = require('../lib/compile-cache');
const { capture } = require('../lib/exec');
const { inspect } = require('../lib/inspect');
const { summarizePlan } = require('../lib/plan');
const { summarizeRuns } = require('../lib/stats');

const xcode = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'coremlcompiler'], { encoding: 'utf8' }).status === 0;
if (!xcode) {
	console.warn('e2e: skipped, no Xcode with coremlcompiler (xcrun --find coremlcompiler failed or not macOS).');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coreml-e2e-'));
let client: any;
afterAll(() => {
	client?.dispose();
	fs.rmSync(tmp, { recursive: true, force: true });
});

test.skipIf(!xcode)('the helper built with Xcode describes, plans and measures generated models, and names why one cannot load', async () => {
	const storageDir = path.join(tmp, 'storage');
	const binary = await ensureHelper({ helperDir: path.join(import.meta.dir, '../helper'), storageDir, run: capture });
	client = new HelperClient({ command: async () => [binary] });
	const ping = await client.request('ping');
	expect(ping.version).toBe(1);

	const cache = new CompileCache({ dir: path.join(storageDir, 'compiled'), run: capture, hash: (file: string, signal: AbortSignal) => client.request('hash', { path: file }, { signal }).then((result: any) => result.hash) });
	const relu = path.join(tmp, 'Relu.mlmodel');
	fs.writeFileSync(relu, m.reluModel());
	const report = await inspect(relu);
	const compiled = await cache.compiled(report);
	expect(compiled).toEndWith('Relu.mlmodelc');
	expect(await cache.compiled(report)).toBe(compiled);

	const described = await client.request('describe', { path: compiled });
	expect(described.description.inputs).toEqual([{ name: 'x', type: { kind: 'multiArray', shape: [4], dataType: 'Float32' } }]);
	expect(described.description.metadata).toMatchObject({ author: 'Tests', shortDescription: 'ReLU', userDefined: [{ key: 'origin', value: 'generated' }] });

	const program = await inspect(m.writePackage(tmp, 'Program', m.programModel()));
	const programCompiled = await cache.compiled(program);
	if (ping.computePlan) {
		const plan = summarizePlan(await client.request('computePlan', { path: programCompiled, computeUnits: 'all' }));
		expect(plan).toMatchObject({ structure: 'program', operations: 1 });
		expect(plan.devices.cpu.count + plan.devices.gpu.count + plan.devices.neuralEngine.count).toBe(1);
	} else {
		await expect(client.request('computePlan', { path: programCompiled })).rejects.toMatchObject({ code: 'unavailable' });
	}

	const seen: any[] = [];
	const measured = summarizeRuns(await client.request('measure', { path: compiled, computeUnits: ['cpuOnly', 'all'], iterations: 5, warmup: 1 }, { onProgress: (progress: any) => seen.push(progress) }));
	expect(measured.runs.map((run: any) => [run.computeUnits, run.stats.count, run.error])).toEqual([['cpuOnly', 5, undefined], ['all', 5, undefined]]);
	expect(measured.runs[0].loadMs).toBeGreaterThan(0);
	expect(measured.runs[0].stats.p90).toBeGreaterThanOrEqual(measured.runs[0].stats.median);
	expect(seen.some(progress => progress.phase === 'load')).toBe(true);

	const image = path.join(tmp, 'Image.mlmodel');
	fs.writeFileSync(image, m.reluModel({ input: m.feature('image', m.image(8, 8)), output: m.feature('y', m.multiArray([3, 8, 8])), layers: [m.reluLayer('relu', 'image', 'y')] }));
	const imageRun = summarizeRuns(await client.request('measure', { path: await cache.compiled(await inspect(image)), computeUnits: ['cpuOnly'], iterations: 2, warmup: 0 }));
	expect(imageRun.runs[0].inputs).toEqual([{ name: 'image', kind: 'image', width: 8, height: 8, pixelFormat: '32BGRA' }]);

	const custom = path.join(tmp, 'Custom.mlmodel');
	fs.writeFileSync(custom, m.reluModel({ layers: [m.customLayer('mine', 'x', 'y', 'MyCustomLayer')] }));
	const customCompiled = await cache.compiled(await inspect(custom));
	await expect(client.request('describe', { path: customCompiled })).rejects.toMatchObject({ code: 'load-failed', message: expect.stringContaining('MyCustomLayer') });

	const controller = new AbortController();
	const long = client.request('measure', { path: compiled, computeUnits: ['cpuOnly'], iterations: 10000, warmup: 0 }, { signal: controller.signal, onProgress: () => controller.abort() });
	setTimeout(() => controller.abort(), 1000);
	await expect(long).rejects.toMatchObject({ code: 'cancelled' });
}, 300000);
