import { expect, test } from 'bun:test';
const { analyze } = require('../lib/parse');
const { controls, resolveValues, coerce, requestValues, segments } = require('../lib/params');

async function kernelOf(text: string) {
	const result = await analyze({ text, file: '/w/k.metal', read: async () => Promise.reject(new Error('none')) });
	return { kernel: result.kernels[0], constants: result.constants };
}

const SOURCE = `
struct Light { float3 color; float intensity = 2.0; };
struct Params {
    float amount = 0.25;
    float4 tintColor;
    int mode;
    uint count = 3;
    bool enabled = true;
    bool2 flags;
    float3x3 transform;
    float weights[2];
    Light lights[2];
};
constant bool fast [[function_constant(0)]];
constant float bias [[function_constant(3)]];
kernel void k(texture2d<float, access::write> o [[texture(1)]], constant Params &p [[buffer(0)]], constant half &gain [[buffer(2)]]) {}
`;

test('one control per leaf, keyed by buffer slot and path, with defaults from initializers', async () => {
	const { kernel, constants } = await kernelOf(SOURCE);
	const list = controls(kernel, constants);
	const byKey = Object.fromEntries(list.map((control: any) => [control.key, control]));
	expect(list.map((control: any) => control.key)).toEqual([
		'b0.amount',
		'b0.tintColor',
		'b0.mode',
		'b0.count',
		'b0.enabled',
		'b0.flags',
		'b0.transform',
		'b0.weights[0]',
		'b0.weights[1]',
		'b0.lights[0].color',
		'b0.lights[0].intensity',
		'b0.lights[1].color',
		'b0.lights[1].intensity',
		'b2',
		'c0',
		'c3',
	]);
	expect(byKey['b0.amount']).toMatchObject({ kind: 'float', count: 1, default: 0.25, step: 0.01, label: 'p.amount' });
	expect(byKey['b0.tintColor']).toMatchObject({ kind: 'float', count: 4, color: true, default: [1, 1, 1, 1], components: ['x', 'y', 'z', 'w'] });
	expect(byKey['b0.mode']).toMatchObject({ kind: 'int', default: 1, min: -2147483648, step: 1 });
	expect(byKey['b0.count']).toMatchObject({ kind: 'int', default: 3, min: 0, max: 4294967295 });
	expect(byKey['b0.enabled']).toMatchObject({ kind: 'bool', default: true });
	expect(byKey['b0.flags']).toMatchObject({ kind: 'bool', count: 2, default: [false, false] });
	expect(byKey['b0.transform']).toMatchObject({ count: 9, columns: 3, rows: 3, default: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
	expect(byKey['b0.lights[1].intensity'].default).toBe(2);
	expect(byKey['b0.lights[0].color']).toMatchObject({ color: true, count: 3 });
	expect(byKey.b2).toMatchObject({ kind: 'float', base: 'half', label: 'gain' });
	expect(byKey.c0).toMatchObject({ kind: 'bool', default: false, label: 'fast (function constant 0)' });
});

test('kept values survive only when they still fit; integers are rounded and clamped', async () => {
	const { kernel, constants } = await kernelOf(SOURCE);
	const list = controls(kernel, constants);
	const values = resolveValues(list, { 'b0.amount': 0.75, 'b0.tintColor': [1, 2], 'b0.count': -5, 'b0.mode': 2.6, 'b0.enabled': 'yes', gone: 1, b2: 'NaN' });
	expect(values['b0.amount']).toBe(0.75);
	expect(values['b0.tintColor']).toEqual([1, 1, 1, 1]);
	expect(values['b0.count']).toBe(0);
	expect(values['b0.mode']).toBe(3);
	expect(values['b0.enabled']).toBe(true);
	expect(values.b2).toBe(0.5);
	expect('gone' in values).toBe(false);
	const control = list.find((item: any) => item.key === 'b0.flags');
	expect(coerce(control, [true, false])).toEqual([true, false]);
	expect(coerce(control, [true])).toBeUndefined();
});

test('values become trees per buffer slot, Core Image arguments in order and function constants', async () => {
	const { kernel, constants } = await kernelOf(SOURCE);
	const list = controls(kernel, constants);
	const values = resolveValues(list, { 'b0.lights[1].intensity': 5, c3: 0.125 });
	const request = requestValues(kernel, constants, values);
	expect(request.params.map((param: any) => param.slot)).toEqual([0, 2]);
	const tree = request.params[0].value;
	expect(tree.amount).toBe(0.25);
	expect(tree.weights).toEqual([0.5, 0.5]);
	expect(tree.lights[1]).toEqual({ color: [1, 1, 1], intensity: 5 });
	expect(request.params[1].value).toBe(0.5);
	expect(request.constants).toEqual([
		{ index: 0, type: 'bool', value: false },
		{ index: 3, type: 'float', value: 0.125 },
	]);
	expect(request.arguments).toEqual([]);
	expect(segments('b0.lights[1].color')).toEqual(['b0', 'lights', 1, 'color']);

	const ci = await kernelOf('[[stitchable]] float4 tint(coreimage::sample_t s, float amount, float2 center, coreimage::destination d) { return s; }');
	const ciControls = controls(ci.kernel, []);
	expect(ciControls.map((control: any) => control.key)).toEqual(['a1', 'a2']);
	const ciRequest = requestValues(ci.kernel, [], { ...resolveValues(ciControls, {}), a1: 0.9 });
	expect(ciRequest.arguments).toEqual([{ image: 0 }, { value: 0.9 }, { value: [0.5, 0.5] }]);
	expect(ciRequest.params).toEqual([]);
});

test('a member of a type the parser does not know is a read-only zero, and the kernel still runs', async () => {
	const { kernel } = await kernelOf('struct P { float a; Opaque b; };\nkernel void k(texture2d<float, access::write> o [[texture(0)]], constant P &p [[buffer(0)]]) {}');
	expect(kernel.note).toContain('stay zero');
	const list = controls(kernel, []);
	expect(list[1]).toMatchObject({ key: 'b0.b', kind: 'unknown', readonly: true });
	expect(Object.keys(resolveValues(list, { 'b0.b': 3 }))).toEqual(['b0.a']);
});
