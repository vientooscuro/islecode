import { afterEach, expect, test } from 'bun:test';
const { SandboxSession } = require('../lib/session');

const SOURCE = `#include "Params.h"
kernel void tint(texture2d<float, access::read> src [[texture(0)]], texture2d<float, access::write> dst [[texture(1)]], constant Params &p [[buffer(0)]], uint2 gid [[thread_position_in_grid]]) {}
kernel void bad(device float *data [[buffer(0)]]) {}
[[stitchable]] float4 shade(coreimage::sample_t s, float amount) { return s; }
extern "C" { namespace coreimage { float4 legacy(sample_t s) { return s; } } }
`;

function harness({ files = { '/w/k.metal': SOURCE, '/w/Params.h': 'struct Params { float amount; int steps; };' } as Record<string, string>, compileFails = false } = {}) {
	const posted: any[] = [];
	const calls: string[][] = [];
	const requests: any[] = [];
	const diagnostics: any[] = [];
	let stored: any;
	let release: (() => void) | undefined;
	let hold = false;
	const helper = {
		async request(message: any, { signal }: { signal?: AbortSignal } = {}) {
			requests.push(message);
			if (message.op === 'probe') return { ok: true, x: message.x, y: message.y, values: [{ name: 'dst', role: 'output', rgba: [1, 0, 0, 1] }] };
			if (hold) {
				await new Promise<void>(resolve => {
					release = resolve;
					signal?.addEventListener('abort', () => resolve());
				});
				if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' });
			}
			return {
				ok: true,
				width: 64,
				height: 32,
				device: 'Test GPU',
				timing: { count: 3, median: 0.5, p90: 0.6, min: 0.4 },
				inputs: message.inputs.map((input: any) => ({ name: input.name, key: input.key, width: 64, height: 32, ...(message.known.includes(input.key) ? {} : { png: `png:${input.key}`, previewWidth: 64, previewHeight: 32 }) })),
				outputs: message.outputs.map((output: any) => ({ name: output.name, width: 64, height: 32, png: 'out', previewWidth: 64, previewHeight: 32 })),
			};
		},
	};
	const services = {
		readText: async (file: string) => {
			if (file in files) return files[file];
			throw new Error('ENOENT');
		},
		run: async (command: string, args: string[]) => {
			calls.push([command, ...args]);
			if (compileFails && args.includes('metal')) return { code: 1, stdout: '', stderr: "/w/k.metal:2:10: error: unknown type name 'flot'\n" };
			return { code: 0, stdout: '', stderr: '' };
		},
		helper: async () => helper,
		store: { get: () => stored, update: async (value: any) => void (stored = value) },
		post: (message: any) => posted.push(message),
		setDiagnostics: (file: string, byFile: Map<string, any[]>) => diagnostics.push([file, byFile]),
		settings: () => ({ includeDirs: [], compilerArguments: [], iterations: 7 }),
		pickImage: async () => '/w/photo.heic',
		revealLine: () => {},
	};
	const session = new SandboxSession({ file: '/w/k.metal', services, delay: 5 });
	sessions.push(session);
	return {
		session,
		posted,
		calls,
		requests,
		diagnostics,
		files,
		last: (type: string) => posted.filter(message => message.type === type).at(-1),
		hold: (on: boolean) => (hold = on),
		release: () => release?.(),
		stored: () => stored,
	};
}

const sessions: any[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) session.dispose();
	await Bun.sleep(20);
});
const settle = () => Bun.sleep(30);
const compiles = (calls: string[][]) => calls.filter(call => call.includes('metal'));

test('opening parses, compiles once, runs the first kernel and posts its model and result', async () => {
	const h = harness();
	h.session.request('source', 0);
	await settle();
	const model = h.last('model');
	expect(model.kernels.map((kernel: any) => [kernel.name, kernel.kindLabel])).toEqual([
		['tint', 'Compute'],
		['shade', 'Core Image Color'],
		['legacy', 'Core Image Color'],
	]);
	expect(model.unsupported).toEqual([expect.objectContaining({ name: 'bad', line: 2 })]);
	expect(model.controls.map((control: any) => control.key)).toEqual(['b0.amount', 'b0.steps']);
	expect(model.inputs).toEqual([{ pattern: 'gradient', width: 1024, height: 1024 }]);
	expect(model.size).toEqual({ input: 0 });
	expect(compiles(h.calls)).toHaveLength(1);
	expect(compiles(h.calls)[0]).not.toContain('-fcikernel');
	expect(h.requests[0]).toMatchObject({
		op: 'run',
		kind: 'compute',
		function: 'tint',
		inputs: [{ slot: 0, name: 'src', key: 'pattern:gradient:1024x1024', source: { pattern: 'gradient', width: 1024, height: 1024 } }],
		outputs: [{ name: 'dst', slot: 1 }],
		params: [{ slot: 0, value: { amount: 0.5, steps: 1 } }],
		size: { input: 0 },
		iterations: 7,
		known: [],
	});
	const result = h.last('result');
	expect(result).toMatchObject({ kernel: 'tint', device: 'Test GPU', timing: { median: 0.5 } });
	expect(result.inputs[0].png).toBe('png:pattern:gradient:1024x1024');
	expect(h.diagnostics).toHaveLength(1);
});

test('a value change runs again without compiling and without sending the input preview again; it is kept per kernel', async () => {
	const h = harness();
	h.session.request('source', 0);
	await settle();
	await h.session.receive({ type: 'value', key: 'b0.amount', value: 0.9 });
	await h.session.receive({ type: 'value', key: 'b0.steps', value: 'lots' });
	await h.session.receive({ type: 'value', key: 'b9.nothing', value: 1 });
	await Bun.sleep(200);
	expect(compiles(h.calls)).toHaveLength(1);
	expect(h.requests).toHaveLength(2);
	expect(h.requests[1].params[0].value).toEqual({ amount: 0.9, steps: 1 });
	expect(h.requests[1].known).toEqual(['pattern:gradient:1024x1024']);
	expect(h.last('result').inputs[0].png).toBe('png:pattern:gradient:1024x1024');
	await Bun.sleep(550);
	expect(h.stored().entries['/w/k.metal::tint'].values['b0.amount']).toBe(0.9);
});

test('a Core Image kernel compiles with -fcikernel only when it is a legacy one, and sends its arguments in order', async () => {
	const h = harness();
	h.session.request('source', 0);
	await settle();
	await h.session.receive({ type: 'select', name: 'shade' });
	await settle();
	expect(compiles(h.calls)).toHaveLength(1);
	expect(h.requests.at(-1)).toMatchObject({ kind: 'ci-color', function: 'shade', arguments: [{ image: 0 }, { value: 0.5 }], params: [] });
	await h.session.receive({ type: 'select', name: 'legacy' });
	await settle();
	expect(compiles(h.calls)).toHaveLength(2);
	expect(compiles(h.calls)[1]).toContain('-fcikernel');
	expect(h.calls.at(-1)).toContain('-cikernel');
	expect(h.requests.at(-1).library).toMatch(/sandbox-2-ci\.metallib$/);
	await Bun.sleep(550);
	expect(h.stored().selected['/w/k.metal']).toBe('legacy');
});

test('a compile error posts the first error and sets diagnostics; nothing runs', async () => {
	const h = harness({ compileFails: true });
	h.session.request('source', 0);
	await settle();
	expect(h.last('error').message).toBe("k.metal:2:10: unknown type name 'flot'");
	expect(h.requests).toHaveLength(0);
	const [, byFile] = h.diagnostics[0];
	expect(byFile.get('/w/k.metal')[0]).toMatchObject({ line: 1, column: 9, severity: 'error' });
});

test('a save while a run is in flight cancels it; the newer result is the one shown', async () => {
	const h = harness();
	h.hold(true);
	h.session.request('source', 0);
	await settle();
	expect(h.requests).toHaveLength(1);
	h.files['/w/Params.h'] = 'struct Params { float amount; float gain; };';
	expect(h.session.watches('/w/Params.h')).toBe(true);
	expect(h.session.watches('/w/other.metal')).toBe(false);
	h.hold(false);
	h.session.request('source', 0);
	await settle();
	expect(h.requests).toHaveLength(2);
	expect(h.posted.filter(message => message.type === 'result')).toHaveLength(1);
	expect(h.last('model').controls.map((control: any) => control.key)).toEqual(['b0.amount', 'b0.gain']);
	expect(compiles(h.calls)).toHaveLength(2);
});

test('while hidden nothing runs; inputs, picked images and output sizes are checked before they are kept', async () => {
	const h = harness();
	h.session.setVisible(false);
	h.session.request('source', 0);
	await settle();
	expect(h.posted).toHaveLength(0);
	h.session.setVisible(true);
	await settle();
	expect(h.requests).toHaveLength(1);
	await h.session.receive({ type: 'input', index: 0, source: { file: '/etc/hosts' } });
	await h.session.receive({ type: 'input', index: 3, source: { pattern: 'face', width: 512, height: 512 } });
	await h.session.receive({ type: 'size', size: { width: 13, height: 7 } });
	await settle();
	expect(h.requests.at(-1).inputs[0].source).toEqual({ pattern: 'gradient', width: 1024, height: 1024 });
	expect(h.requests.at(-1).size).toEqual({ input: 0 });
	await h.session.receive({ type: 'input', index: 0, source: { pattern: 'face', width: 512, height: 512 } });
	await h.session.receive({ type: 'size', size: { width: 1920, height: 1080 } });
	await settle();
	expect(h.requests.at(-1).inputs[0].key).toBe('pattern:face:512x512');
	expect(h.requests.at(-1).size).toEqual({ width: 1920, height: 1080 });
	await h.session.receive({ type: 'input', index: 0, pick: true });
	await settle();
	expect(h.last('error').message).toContain('/w/photo.heic is gone');
});

test('the probe asks the helper for the exact values; a reloaded page gets the model and the last result again', async () => {
	const h = harness();
	h.session.request('source', 0);
	await settle();
	await h.session.receive({ type: 'probe', x: 3, y: 4 });
	expect(h.last('probe')).toEqual({ type: 'probe', x: 3, y: 4, values: [{ name: 'dst', role: 'output', rgba: [1, 0, 0, 1] }] });
	const before = h.posted.length;
	await h.session.receive({ type: 'ready' });
	expect(h.posted.slice(before).map(message => message.type)).toEqual(['model', 'result', 'status']);
	await h.session.receive(null);
	await h.session.receive({ type: 'probe', x: 'a', y: 1 });
	expect(h.posted.length).toBe(before + 3);
});

test('a file without a runnable kernel still compiles for its diagnostics', async () => {
	const h = harness({ files: { '/w/k.metal': 'kernel void bad(device float *data [[buffer(0)]]) {}' } });
	h.session.request('source', 0);
	await settle();
	expect(compiles(h.calls)).toHaveLength(1);
	expect(h.requests).toHaveLength(0);
	expect(h.last('status').text).toBe('No kernel here the sandbox can run.');
});
