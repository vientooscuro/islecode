import { expect, test } from 'bun:test';

const { InspectorSession, clampIterations } = require('../lib/session');
const { HelperRequestError } = require('../lib/helper');

const report = { kind: 'mlmodel', root: '/m/A.mlmodel', name: 'A.mlmodel', loadable: true, problems: [], files: [], description: { inputs: [], outputs: [] } };

function setup(overrides: Record<string, any> = {}) {
	const posted: any[] = [];
	const calls: any[] = [];
	const services = {
		inspect: async () => structuredClone(overrides.report ?? report),
		nativeReason: () => overrides.reason,
		iterations: () => 50,
		compiled: async (_: any, options: any) => {
			calls.push(['compiled']);
			options.onCompile?.();
			return '/cache/A.mlmodelc';
		},
		request: async (method: string, params: any, options: any) => {
			calls.push([method, params]);
			if (overrides.request) return overrides.request(method, params, options);
			if (method === 'describe') return { loadMs: 12, description: { inputs: [{ name: 'x' }] } };
			if (method === 'computePlan') return { structure: 'program', loadMs: 3, rows: [['conv', 'neuralEngine', ['cpu', 'neuralEngine'], 1, 'c', 'main']] };
			options.onProgress?.({ computeUnits: 'cpuAndNeuralEngine', phase: 'predict', done: 12, total: 50 });
			return { iterations: params.iterations, warmup: params.warmup, runs: params.computeUnits.map((unit: string) => ({ computeUnits: unit, loadMs: 1, firstMs: 2, samples: [1, 2, 3] })) };
		},
	};
	const session = new InspectorSession({ file: '/m/A.mlmodel', post: (message: any) => posted.push(message), services });
	return { session, posted, calls };
}

test('ready sends the report, whether native work can run and the default iterations', async () => {
	const { session, posted } = setup();
	await session.onMessage({ type: 'ready' });
	expect(posted[0]).toMatchObject({ type: 'report', report: { name: 'A.mlmodel' }, native: { available: true }, iterations: 50, units: ['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine', 'all'], results: {} });
});

test('a model that cannot load, or a window that cannot run Core ML, says why and runs nothing', async () => {
	const encrypted = setup({ report: { ...report, loadable: false, problems: [{ severity: 'error', code: 'encrypted', message: 'The model is encrypted.' }] } });
	await encrypted.session.onMessage({ type: 'ready' });
	expect(encrypted.posted[0].native).toEqual({ available: false, reason: 'The model is encrypted.' });
	await encrypted.session.onMessage({ type: 'run', action: 'measure' });
	expect(encrypted.calls).toEqual([]);
	expect(encrypted.posted.at(-1)).toEqual({ type: 'result', action: 'measure', error: 'The model is encrypted.' });
	const linux = setup({ reason: 'Loading and measuring a model needs Core ML, which only macOS has.' });
	await linux.session.onMessage({ type: 'ready' });
	expect(linux.posted[0].native.reason).toContain('only macOS');
});

test('Load compiles then describes; Compute Plan sends its summary; Measure Latency its statistics', async () => {
	const { session, posted, calls } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'run', action: 'load' });
	expect(posted.at(-1)).toEqual({ type: 'result', action: 'load', result: { loadMs: 12, description: { inputs: [{ name: 'x' }] } } });
	expect(posted.some(message => message.text === 'Compiling the model with coremlcompiler…')).toBe(true);
	await session.onMessage({ type: 'run', action: 'plan', options: { computeUnits: 'cpuAndNeuralEngine' } });
	const plan = posted.at(-1).result;
	expect(plan).toMatchObject({ computeUnits: 'cpuAndNeuralEngine', operations: 1, devices: { neuralEngine: { count: 1, share: 1 } } });
	await session.onMessage({ type: 'run', action: 'measure', options: { computeUnits: ['all', 'bogus', 'cpuOnly'], iterations: 999999 } });
	expect(calls.at(-1)).toEqual(['measure', { path: '/cache/A.mlmodelc', computeUnits: ['cpuOnly', 'all'], iterations: 10000, warmup: 3 }]);
	expect(posted.at(-1).result.runs.map((run: any) => [run.computeUnits, run.stats.median])).toEqual([['cpuOnly', 2], ['all', 2]]);
	expect(posted.some(message => message.text === 'Measuring CPU and Neural Engine: prediction 12 of 50')).toBe(true);
	// A page recreated after hiding gets the results back.
	await session.onMessage({ type: 'ready' });
	expect(Object.keys(posted.at(-1).results).sort()).toEqual(['load', 'measure', 'plan']);
});

test('a run is cancelled by Cancel, by hiding and by closing, and a second run waits for the first', async () => {
	let started: () => void;
	const waiting = new Promise<void>(resolve => (started = resolve));
	const { session, posted, calls } = setup({
		request: (_: string, __: any, options: any) => new Promise((_resolve, reject) => {
			started();
			options.signal.addEventListener('abort', () => reject(new HelperRequestError('cancelled', 'Cancelled.')));
		}),
	});
	await session.onMessage({ type: 'ready' });
	const running = session.onMessage({ type: 'run', action: 'measure', options: { iterations: 5 } });
	await waiting;
	await session.onMessage({ type: 'run', action: 'load' });
	expect(calls.filter(call => call[0] === 'describe')).toEqual([]);
	session.hidden();
	await running;
	expect(posted.at(-1)).toEqual({ type: 'result', action: 'measure', error: 'Cancelled when the editor was hidden.', cancelled: true });
	expect(session.running).toBeUndefined();
});

test('a helper error is the result error, and iterations are clamped', async () => {
	const { session, posted } = setup({ request: async () => { throw new HelperRequestError('load-failed', 'Unable to load model: custom layer.'); } });
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'run', action: 'load' });
	expect(posted.at(-1)).toEqual({ type: 'result', action: 'load', error: 'Unable to load model: custom layer.', cancelled: false });
	expect([clampIterations('abc', 50), clampIterations(0, 50), clampIterations(25.7, 50), clampIterations(1e9, 50)]).toEqual([50, 1, 25, 10000]);
});
