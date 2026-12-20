// The real thing: builds the helper with this Mac's Xcode, compiles tiny shaders with the Metal toolchain and runs
// them on the GPU. Skipped, with the reason printed, where Xcode or the Metal toolchain is missing.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { ensureHelper } = require('../lib/helper-build');
const { HelperClient } = require('../lib/helper-client');
const { SandboxSession } = require('../lib/session');
const { run } = require('../lib/exec');

const why = (() => {
	if (process.platform !== 'darwin') return 'not macOS';
	if (spawnSync('xcodebuild', ['-version']).status !== 0) return 'Xcode is not installed or selected';
	if (spawnSync('xcrun', ['-sdk', 'macosx', '-f', 'metal']).status !== 0) return 'the Metal toolchain is not installed (xcodebuild -downloadComponent MetalToolchain)';
	return undefined;
})();
if (why) console.log(`Skipping the Metal Sandbox end-to-end tests: ${why}.`);

const COMPUTE = `#include <metal_stdlib>
using namespace metal;
struct Params { float amount; float3 tint; int flipped; };
constant bool invert [[function_constant(0)]];
kernel void tint(texture2d<float, access::read> src [[texture(0)]],
                 texture2d<float, access::write> dst [[texture(1)]],
                 constant Params &p [[buffer(0)]],
                 uint2 gid [[thread_position_in_grid]]) {
    if (gid.x >= dst.get_width() || gid.y >= dst.get_height()) return;
    uint2 at = p.flipped != 0 ? uint2(gid.x, src.get_height() - 1 - gid.y) : gid;
    float4 c = src.read(at);
    float3 rgb = mix(c.rgb, p.tint, p.amount);
    dst.write(float4(invert ? 1.0 - rgb : rgb, 1.0), gid);
}
`;
const CORE_IMAGE = `#include <CoreImage/CoreImage.h>
extern "C" { namespace coreimage {
    float4 swapRG(sample_t s, float amount) { return mix(s, s.grba, amount); }
}}
[[stitchable]] float2 shift(float dx, coreimage::destination dest) { return dest.coord() + float2(dx, 0); }
`;
const BROKEN = '#include <metal_stdlib>\nusing namespace metal;\nkernel void k(texture2d<float, access::write> o [[texture(0)]]) { flot x = 1; }\n';

let root: string;
let helperPath: string;
const clients: any[] = [];
const sandboxes: any[] = [];

beforeAll(async () => {
	if (why) return;
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'metal-sandbox-e2e-'));
	const started = Date.now();
	helperPath = await ensureHelper({ helperDir: path.join(import.meta.dir, '../helper'), storageDir: path.join(root, 'storage'), run });
	console.log(`Built the helper in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
}, 600000);

afterAll(async () => {
	for (const sandbox of sandboxes) sandbox.dispose();
	for (const client of clients) client.dispose();
	await Bun.sleep(100);
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

function session(name: string, text: string) {
	const file = path.join(root, name);
	fs.writeFileSync(file, text);
	const posted: any[] = [];
	const diagnostics: any[] = [];
	const client = new HelperClient({ path: helperPath });
	clients.push(client);
	let stored: any;
	const sandbox = new SandboxSession({
		file,
		delay: 0,
		services: {
			readText: (item: string) => fs.promises.readFile(item, 'utf8'),
			run,
			helper: async () => client,
			store: { get: () => stored, update: async (value: any) => void (stored = value) },
			post: (message: any) => posted.push(message),
			setDiagnostics: (_: string, byFile: Map<string, any[]>) => diagnostics.push(byFile),
			settings: () => ({ includeDirs: [], compilerArguments: [], iterations: 5 }),
			pickImage: async () => undefined,
			revealLine: () => {},
		},
	});
	sandboxes.push(sandbox);
	const until = async (check: () => boolean, ms = 60000) => {
		for (const start = Date.now(); !check() && Date.now() - start < ms; ) await Bun.sleep(20);
		expect(check()).toBe(true);
	};
	return { sandbox, posted, diagnostics, until, last: (type: string) => posted.filter(message => message.type === type).at(-1), count: (type: string) => posted.filter(message => message.type === type).length };
}

test.skipIf(Boolean(why))('a compute kernel runs on a generated pattern with its struct and function constant; the probe reads exact values', async () => {
	const s = session('tint.metal', COMPUTE);
	s.sandbox.request('source', 0);
	await s.until(() => s.count('result') + s.count('error') > 0);
	expect(s.last('error')).toBeUndefined();
	await s.sandbox.receive({ type: 'value', key: 'b0.amount', value: 0.5 });
	await s.sandbox.receive({ type: 'value', key: 'b0.tint', value: [1, 0, 0] });
	await s.sandbox.receive({ type: 'value', key: 'b0.flipped', value: 0 });
	await s.sandbox.receive({ type: 'size', size: { width: 512, height: 512 } });
	await s.sandbox.receive({ type: 'input', index: 0, source: { pattern: 'gradient', width: 512, height: 512 } });
	await s.until(() => s.count('result') >= 2 && s.last('result') && s.last('status')?.text === '');
	await Bun.sleep(300);
	const result = s.last('result');
	expect(result).toMatchObject({ kernel: 'tint', width: 512, height: 512 });
	expect(result.device).toBeTruthy();
	expect(result.timing.count).toBeGreaterThan(0);
	expect(result.timing.median).toBeGreaterThan(0);
	expect(result.timing.p90).toBeGreaterThanOrEqual(result.timing.median);
	expect(result.outputs[0]).toMatchObject({ name: 'dst', previewWidth: 512, previewHeight: 512 });
	expect(result.inputs[0].png.length).toBeGreaterThan(100);
	await s.sandbox.receive({ type: 'probe', x: 0, y: 0 });
	const probe = s.last('probe');
	// The gradient's top-left pixel is (0, 0, 1); half of it mixed with red.
	expect(probe.values.find((value: any) => value.role === 'input').rgba).toEqual([0, 0, 1, 1]);
	const output = probe.values.find((value: any) => value.role === 'output').rgba;
	expect(output.map((value: number) => Math.round(value * 100) / 100)).toEqual([0.5, 0, 0.5, 1]);
	await s.sandbox.receive({ type: 'value', key: 'c0', value: true });
	const before = s.count('result');
	await s.until(() => s.count('result') > before);
	await s.sandbox.receive({ type: 'probe', x: 0, y: 0 });
	expect(s.last('probe').values.find((value: any) => value.role === 'output').rgba.map((value: number) => Math.round(value * 100) / 100)).toEqual([0.5, 1, 0.5, 1]);
}, 120000);

test.skipIf(Boolean(why))('Core Image kernels: a legacy -fcikernel color kernel and a stitchable warp kernel, upright', async () => {
	const s = session('ci.metal', CORE_IMAGE);
	s.sandbox.request('source', 0);
	await s.until(() => s.count('result') + s.count('error') > 0);
	expect(s.last('error')).toBeUndefined();
	expect(s.last('model').kernels.map((kernel: any) => [kernel.name, kernel.kind])).toEqual([
		['swapRG', 'ci-color'],
		['shift', 'ci-warp'],
	]);
	await s.sandbox.receive({ type: 'value', key: 'a1', value: 1 });
	await s.sandbox.receive({ type: 'input', index: 0, source: { pattern: 'gradient', width: 512, height: 512 } });
	await s.until(() => s.last('result')?.inputs[0].width === 512 && s.last('status')?.text === '');
	await Bun.sleep(300);
	await s.sandbox.receive({ type: 'probe', x: 511, y: 0 });
	let output = s.last('probe').values.find((value: any) => value.role === 'output').rgba;
	expect(output.map((value: number) => Math.round(value * 100) / 100)).toEqual([0, 1, 0.5, 1]);

	await s.sandbox.receive({ type: 'select', name: 'shift' });
	await s.until(() => s.last('result')?.kernel === 'shift');
	await s.sandbox.receive({ type: 'value', key: 'a0', value: 64 });
	await s.sandbox.receive({ type: 'input', index: 0, source: { pattern: 'gradient', width: 512, height: 512 } });
	const before = s.count('result');
	await s.until(() => s.count('result') > before && s.last('status')?.text === '');
	await Bun.sleep(300);
	// The output's bottom-left pixel shows the input 64 pixels to its right, on the same (bottom) row.
	await s.sandbox.receive({ type: 'probe', x: 0, y: 511 });
	output = s.last('probe').values.find((value: any) => value.role === 'output').rgba;
	expect(Math.round(output[0] * 511)).toBe(64);
	expect(output[1]).toBeCloseTo(1, 2);
}, 120000);

test.skipIf(Boolean(why))('a function a header declares and another .metal file next to it defines is linked in, as Xcode links a target', async () => {
	fs.mkdirSync(path.join(root, 'common'), { recursive: true });
	fs.writeFileSync(path.join(root, 'common/Shift.h'), 'float4 shifted(float4 color);\n');
	fs.writeFileSync(path.join(root, 'common/Shift.metal'), '#include <metal_stdlib>\nusing namespace metal;\nfloat4 shifted(float4 color) { return color.gbra; }\n');
	const s = session('linked.metal', '#include <metal_stdlib>\n#include "common/Shift.h"\nusing namespace metal;\nkernel void k(texture2d<float, access::read> i [[texture(0)]], texture2d<float, access::write> o [[texture(1)]], uint2 g [[thread_position_in_grid]]) { o.write(shifted(i.read(g)), g); }\n');
	s.sandbox.request('source', 0);
	await s.until(() => s.count('result') + s.count('error') > 0);
	expect(s.last('error')).toBeUndefined();
	expect(s.last('result').linkedWith).toEqual(['Shift.metal']);
}, 60000);

test.skipIf(Boolean(why))('a compile error becomes a diagnostic at its line and column, and the panel shows it', async () => {
	const s = session('broken.metal', BROKEN);
	s.sandbox.request('source', 0);
	await s.until(() => s.count('error') > 0);
	expect(s.last('error').message).toContain("broken.metal:3:");
	const byFile = s.diagnostics.at(-1);
	const items = [...byFile.values()][0];
	expect(items[0]).toMatchObject({ line: 2, severity: 'error' });
	expect(items[0].message).toContain('flot');
}, 60000);
