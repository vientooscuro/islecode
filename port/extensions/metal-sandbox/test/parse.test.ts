import { expect, test } from 'bun:test';
import path from 'node:path';
const { analyze, parseParameter, resolveType, literal, blank } = require('../lib/parse');

const read = (files: Record<string, string>) => async (file: string) => {
	if (file in files) return files[file];
	throw Object.assign(new Error('missing'), { code: 'ENOENT' });
};
const run = (text: string, files: Record<string, string> = {}, includeDirs: string[] = []) => analyze({ text, file: '/w/shaders/main.metal', includeDirs, read: read(files) });

test('a compute kernel: textures by access, a struct in buffer 0, built-ins skipped, lines 0-based', async () => {
	const result = await run(`#include <metal_stdlib>
using namespace metal;

struct Params {
    float amount = 0.25;
    float2 offset;
    packed_float3 tint;
    int mode, steps;
    bool enabled = true;
    float weights[4];
};

// kernel void commented(texture2d<float, access::write> o [[texture(0)]]) {}
/* kernel void alsoCommented() {} */
kernel void blend(texture2d<float, access::read> source [[texture(0)]],
                  texture2d<half> mask [[ texture(2) ]],
                  texture2d<float, access::write> destination [[texture(1)]],
                  constant Params &params [[buffer(0)]],
                  sampler linear [[sampler(3)]],
                  uint2 gid [[thread_position_in_grid]],
                  ushort2 lid [[thread_position_in_threadgroup]]) {
    if (gid.x >= destination.get_width()) { return; }
    destination.write(source.read(gid), gid);
}
`);
	expect(result.unsupported).toEqual([]);
	expect(result.kernels).toHaveLength(1);
	const kernel = result.kernels[0];
	expect(kernel).toMatchObject({ name: 'blend', kind: 'compute', line: 14, ciLegacy: false, samplers: [3] });
	expect(kernel.inputs).toEqual([{ name: 'source', slot: 0 }, { name: 'mask', slot: 2 }]);
	expect(kernel.outputs).toEqual([{ name: 'destination', slot: 1 }]);
	expect(kernel.params).toHaveLength(1);
	const type = kernel.params[0].type;
	expect(type.kind).toBe('struct');
	expect(type.fields.map((field: any) => [field.name, field.type.text, field.default])).toEqual([
		['amount', 'float', 0.25],
		['offset', 'float2', undefined],
		['tint', 'float3', undefined],
		['mode', 'int', undefined],
		['steps', 'int', undefined],
		['enabled', 'bool', true],
		['weights', 'float[4]', undefined],
	]);
});

test('kernels written as [[kernel]], with a scalar buffer and implicit indices, and read_write outputs', async () => {
	const result = await run(`
[[kernel]] void scale(texture2d<float, access::sample> a, texture2d<float, access::read_write> b,
                      constant float& gain [[buffer(1)]], device float4 &extra, uint2 gid [[thread_position_in_grid]]) {}
`);
	const kernel = result.kernels[0];
	expect(kernel.name).toBe('scale');
	expect(kernel.inputs).toEqual([{ name: 'a', slot: 0 }]);
	expect(kernel.outputs).toEqual([{ name: 'b', slot: 1 }]);
	expect(kernel.params.map((param: any) => [param.name, param.slot, param.type.text])).toEqual([
		['gain', 1, 'float'],
		['extra', 0, 'float4'],
	]);
});

test('templates: the template itself is not runnable, each [[host_name]] instantiation is', async () => {
	const result = await run(`
template <typename T>
kernel void copy(texture2d<T, access::read> src [[texture(0)]], texture2d<T, access::write> dst [[texture(1)]], uint2 gid [[thread_position_in_grid]]) {
    dst.write(src.read(gid), gid);
}
template [[host_name("copy_float")]] kernel void copy<float>(texture2d<float, access::read> src [[texture(0)]], texture2d<float, access::write> dst [[texture(1)]], uint2 gid [[thread_position_in_grid]]);
template [[host_name("copy_half")]] kernel void copy<half>(texture2d<half, access::read>, texture2d<half, access::write>, uint2);
`);
	expect(result.kernels.map((kernel: any) => kernel.name)).toEqual(['copy_float', 'copy_half']);
	expect(result.unsupported).toEqual([expect.objectContaining({ name: 'copy', reason: expect.stringContaining('host_name') })]);
});

test('unsupported compute signatures say why', async () => {
	const result = await run(`
struct Unknown;
kernel void ptr(texture2d<float, access::write> o [[texture(0)]], constant float *weights [[buffer(0)]]) {}
kernel void ints(texture2d<uint, access::read> i [[texture(0)]], texture2d<float, access::write> o [[texture(1)]]) {}
kernel void arrayTex(texture2d_array<float, access::write> o [[texture(0)]]) {}
kernel void shared(texture2d<float, access::write> o [[texture(0)]], threadgroup float *cache [[threadgroup(0)]]) {}
kernel void noOutput(texture2d<float, access::read> i [[texture(0)]], device float *sum [[buffer(0)]]) {}
kernel void unknownType(texture2d<float, access::write> o [[texture(0)]], constant Missing &m [[buffer(0)]]) {}
kernel void bufferOnly(device float *data [[buffer(0)]], uint id [[thread_position_in_grid]]) {}
vertex float4 v(uint id [[vertex_id]]) { return 0; }
fragment half4 f() { return 0; }
`);
	expect(result.kernels).toEqual([]);
	const reasons = Object.fromEntries(result.unsupported.map((item: any) => [item.name, item.reason]));
	expect(Object.keys(reasons)).toEqual(['ptr', 'ints', 'arrayTex', 'shared', 'noOutput', 'unknownType', 'bufferOnly']);
	expect(reasons.ptr).toContain('pointer');
	expect(reasons.ints).toContain('float and half textures');
	expect(reasons.arrayTex).toContain('texture2d_array');
	expect(reasons.shared).toContain('threadgroup memory');
	expect(reasons.noOutput).toContain('pointer');
	expect(reasons.unknownType).toContain('Missing');
	expect(reasons.bufferOnly).toContain('pointer');
});

test('Core Image: stitchable color, general and warp kernels, legacy -fcikernel ones, helpers skipped', async () => {
	const result = await run(`#include <CoreImage/CoreImage.h>
using namespace metal;
[[stitchable]] float4 tint(coreimage::sample_t s, float4 color, float amount) { return mix(s, color, amount); }
[[ stitchable ]] float4 blur(coreimage::sampler src, float radius, coreimage::destination dest) { return src.sample(src.coord()); }
[[stitchable]] float2 wave(float amplitude, coreimage::destination dest) { return dest.coord(); }
[[stitchable]] half4 swiftUI(float2 position, half4 color) { return color; }
[[stitchable]] float4 mixed(coreimage::sample_t a, coreimage::sampler b) { return a; }

extern "C" {
    namespace coreimage {
        float lum(sampler s, float2 p) { return dot(s.sample(p).rgb, float3(0.3, 0.6, 0.1)); }
        float4 sampleAt(sampler s, float2 p) { return s.sample(p); }
        float2 rotate(float2 p, float angle) { return p; }
        float4 blend(sample_t fore, sample_t back, float amount) { return mix(back, fore, amount); }
        float4 edges(sampler src, destination dest) { return float4(lum(src, src.coord())) + sampleAt(src, src.coord()); }
        float2 shift(float2 offset, destination dest) { return dest.coord() + offset; }
    }
}
`);
	const kernels = Object.fromEntries(result.kernels.map((kernel: any) => [kernel.name, kernel]));
	expect(Object.keys(kernels)).toEqual(['tint', 'blur', 'wave', 'blend', 'edges', 'shift']);
	expect(kernels.tint).toMatchObject({ kind: 'ci-color', ciLegacy: false, inputs: [{ name: 's', slot: 0 }], arguments: [{ image: 0 }, { param: 0 }, { param: 1 }] });
	expect(kernels.tint.params.map((param: any) => [param.name, param.slot, param.type.text])).toEqual([['color', 1, 'float4'], ['amount', 2, 'float']]);
	expect(kernels.blur).toMatchObject({ kind: 'ci-general', inputs: [{ name: 'src', slot: 0 }], arguments: [{ image: 0 }, { param: 0 }] });
	expect(kernels.wave).toMatchObject({ kind: 'ci-warp', inputs: [{ name: 'Image', slot: -1 }], arguments: [{ param: 0 }] });
	expect(kernels.blend).toMatchObject({ kind: 'ci-color', ciLegacy: true, inputs: [{ name: 'fore' }, { name: 'back' }] });
	expect(kernels.edges).toMatchObject({ kind: 'ci-general', ciLegacy: true });
	expect(kernels.shift).toMatchObject({ kind: 'ci-warp', ciLegacy: true });
	expect(result.coreImageLegacy).toBe(true);
	expect(result.unsupported.map((item: any) => item.name)).toEqual(['swiftUI', 'mixed']);
	expect(result.unsupported[0].reason).toContain('SwiftUI');
});

test('structs and aliases come from quoted includes next to the file, then from the include paths, nested', async () => {
	const files = {
		'/w/shaders/Shared.h': '#pragma once\n#include "Inner.h"\ntypedef struct { vector_float2 center; simd_float3x3 transform; Inner inner; } Shared;\n',
		'/w/shaders/Inner.h': 'struct Inner { uint count; half level; };\nusing Level = half;\n',
		'/w/common/Common.h': 'struct Common { Level levels[2]; };\nconstant bool useFast [[function_constant(0)]];\nconstant int quality [[function_constant(1)]];\n',
	};
	const result = await run(
		`#include "Shared.h"
#include <Common.h>
#include <metal_stdlib>
kernel void k(texture2d<float, access::write> o [[texture(0)]], constant Shared &s [[buffer(0)]], constant Common &c [[buffer(1)]]) {}
`,
		files,
		['/w/common'],
	);
	expect(result.includes).toEqual(['/w/shaders/Shared.h', '/w/shaders/Inner.h', '/w/common/Common.h']);
	const [shared, common] = result.kernels[0].params;
	expect(shared.type.fields.map((field: any) => [field.name, field.type.kind, field.type.text])).toEqual([
		['center', 'vector', 'float2'],
		['transform', 'matrix', 'float3x3'],
		['inner', 'struct', 'Inner'],
	]);
	expect(shared.type.fields[2].type.fields.map((field: any) => field.type.text)).toEqual(['uint', 'half']);
	expect(common.type.fields[0].type).toMatchObject({ kind: 'array', length: 2, element: { kind: 'scalar', base: 'half' } });
	expect(result.constants.map((constant: any) => [constant.name, constant.index, constant.type.text])).toEqual([
		['useFast', 0, 'bool'],
		['quality', 1, 'int'],
	]);
});

test('an include that cannot be found is skipped, and a cycle is read once', async () => {
	const files = { '/w/shaders/A.h': '#include "B.h"\nstruct A { float a; };', '/w/shaders/B.h': '#include "A.h"\nstruct B { float b; };' };
	const result = await run('#include "A.h"\n#include "Missing.h"\nkernel void k(texture2d<float, access::write> o [[texture(0)]], constant B &b [[buffer(0)]]) {}', files);
	expect(result.includes).toEqual(['/w/shaders/A.h', '/w/shaders/B.h']);
	expect(result.kernels[0].params[0].type.fields[0].name).toBe('b');
});

test('a brace inside a string or a comment opens no scope', async () => {
	const result = await run('constant char *label = "{ not a scope";\n// }\nkernel void k(texture2d<float, access::write> o [[texture(0)]]) {}');
	expect(result.kernels.map((kernel: any) => kernel.name)).toEqual(['k']);
});

test('parameters, types and literals', () => {
	expect(parseParameter('const device metal::float4 &value [[ buffer(2) ]]')).toMatchObject({ name: 'value', space: 'device', reference: 'reference', type: 'float4', attributes: ['buffer(2)'] });
	expect(parseParameter('constant float* w [[buffer(0)]]')).toMatchObject({ reference: 'pointer', type: 'float' });
	const context = { structs: new Map(), aliases: new Map([['Real', 'float'], ['Vec', 'vec<float, 3>']]) };
	expect(resolveType('Real', context)).toMatchObject({ kind: 'scalar', base: 'float' });
	expect(resolveType('Vec', context)).toMatchObject({ kind: 'vector', base: 'float', count: 3 });
	expect(resolveType('unsigned int', context)).toMatchObject({ kind: 'scalar', base: 'uint' });
	expect(resolveType('half4x4', context)).toMatchObject({ kind: 'matrix', columns: 4, rows: 4 });
	expect(resolveType('Missing', context)).toMatchObject({ kind: 'unknown' });
	expect(literal('0.5f')).toBe(0.5);
	expect(literal('float3(1, 0.5, 0)')).toEqual([1, 0.5, 0]);
	expect(literal('{2, 3}')).toEqual([2, 3]);
	expect(literal('false')).toBe(false);
	expect(literal('kDefault')).toBeUndefined();
	expect(blank('a /* x\ny */ b').code).toBe('a     \n     b');
});

test('the corpus-shaped file: one line per kernel offset stays right after a long comment block', async () => {
	const text = `/*\n${'comment\n'.repeat(40)}*/\nkernel void late(texture2d<float, access::write> o [[texture(0)]]) {}`;
	const result = await run(text);
	expect(result.kernels[0].line).toBe(42);
	expect(path.basename('/w/shaders/main.metal')).toBe('main.metal');
});
