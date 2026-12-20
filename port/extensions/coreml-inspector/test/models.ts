// Tiny Core ML models written field by field (Model.proto, FeatureTypes.proto, MIL.proto field numbers), so the
// tests need no third-party model and no coremltools. `bun test/models.ts <dir>` writes them as files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Part = Buffer | number[];

function varint(value: number | bigint): number[] {
	let v = BigInt.asUintN(64, BigInt(value));
	const out: number[] = [];
	do {
		let byte = Number(v & 0x7fn);
		v >>= 7n;
		if (v) byte |= 0x80;
		out.push(byte);
	} while (v);
	return out;
}

const key = (field: number, wire: number) => varint(field * 8 + wire);
export const int = (field: number, value: number | bigint) => Buffer.from([...key(field, 0), ...varint(value)]);
export const bytes = (field: number, ...parts: Part[]) => {
	const body = Buffer.concat(parts.map(part => Buffer.from(part)));
	return Buffer.concat([Buffer.from([...key(field, 2), ...varint(body.length)]), body]);
};
export const str = (field: number, value: string) => bytes(field, Buffer.from(value, 'utf8'));
export const float = (field: number, value: number) => {
	const buffer = Buffer.alloc(4);
	buffer.writeFloatLE(value);
	return Buffer.concat([Buffer.from(key(field, 5)), buffer]);
};
const packed = (field: number, values: number[]) => bytes(field, values.flatMap(value => varint(value)));

// FeatureType
export const multiArray = (shape: number[], dataType = 65568, extra: Buffer[] = []) => bytes(5, packed(1, shape), int(2, dataType), ...extra);
export const image = (width: number, height: number, colorSpace = 20, extra: Buffer[] = []) => bytes(4, int(1, width), int(2, height), int(3, colorSpace), ...extra);
export const feature = (name: string, type: Buffer, description?: string) => Buffer.concat([str(1, name), ...(description ? [str(2, description)] : []), bytes(3, type)]);

export function metadata({ shortDescription = '', version = '', author = '', license = '', userDefined = {} as Record<string, string> } = {}) {
	return bytes(100,
		...(shortDescription ? [str(1, shortDescription)] : []),
		...(version ? [str(2, version)] : []),
		...(author ? [str(3, author)] : []),
		...(license ? [str(4, license)] : []),
		...Object.entries(userDefined).map(([k, v]) => bytes(100, str(1, k), str(2, v))));
}

export function modelDescription(inputs: Buffer[], outputs: Buffer[], extra: Buffer[] = []) {
	return bytes(2, ...inputs.map(input => bytes(1, input)), ...outputs.map(output => bytes(10, output)), ...extra);
}

// NeuralNetworkLayer: name, input, output, then the layer's own field.
export const reluLayer = (name: string, input: string, output: string) => bytes(1, str(1, name), str(2, input), str(3, output), bytes(130, bytes(10)));
export const customLayer = (name: string, input: string, output: string, className: string) => bytes(1, str(1, name), str(2, input), str(3, output), bytes(500, str(10, className)));
export const innerProductLayer = (name: string, input: string, output: string, weightCount: number) => {
	// InnerProductLayerParams: inputChannels 1, outputChannels 2, hasBias 10, weights 20 (WeightParams.floatValue 1, packed floats).
	const weights = Buffer.alloc(weightCount * 4, 0);
	return bytes(1, str(1, name), str(2, input), str(3, output), bytes(140, int(1, weightCount), int(2, 1), bytes(20, bytes(1, weights))));
};

/** A neural network model: x (multiArray 1×4 Float32 by default) → relu → y. */
export function reluModel({ specificationVersion = 4, input = feature('x', multiArray([4])), output = feature('y', multiArray([4])), meta = metadata({ shortDescription: 'ReLU', author: 'Tests', license: 'MIT', version: '1.0', userDefined: { origin: 'generated' } }), layers = [reluLayer('relu', 'x', 'y')], descriptionExtra = [] as Buffer[] } = {}) {
	return Buffer.concat([int(1, specificationVersion), modelDescription([input], [output], [meta, ...descriptionExtra]), bytes(500, ...layers)]);
}

/** A pipeline of two neural networks. */
export function pipelineModel() {
	const first = reluModel({ input: feature('x', multiArray([4])), output: feature('h', multiArray([4])), layers: [reluLayer('a', 'x', 'h')], meta: metadata() });
	const second = reluModel({ input: feature('h', multiArray([4])), output: feature('y', multiArray([4])), layers: [reluLayer('b', 'h', 'y')], meta: metadata() });
	return Buffer.concat([int(1, 4), modelDescription([feature('x', multiArray([4]))], [feature('y', multiArray([4]))], [metadata({ shortDescription: 'Two steps' })]), bytes(202, bytes(1, first), bytes(1, second), str(2, 'first'), str(2, 'second'))]);
}

// MIL: a tensor value type of Float32 with constant dimensions.
const tensor = (dims: number[], dataType = 11) => bytes(1, int(1, dataType), int(2, dims.length), ...dims.map(size => bytes(3, bytes(1, int(1, size)))));
const named = (field: number, name: string, type: Buffer) => bytes(field, str(1, name), bytes(2, type));
const binding = (name: string) => bytes(1, str(1, name));
const operation = (type: string, inputs: Record<string, string>, output: string, dims: number[]) => bytes(3,
	str(1, type),
	...Object.entries(inputs).map(([k, v]) => bytes(2, str(1, k), bytes(2, binding(v)))),
	named(3, output, tensor(dims)));

/** An ML program: x (1×4 Float32) → relu → y, opset CoreML5, specification 6. */
export function programModel({ specificationVersion = 6, opset = 'CoreML5' } = {}) {
	const block = Buffer.concat([str(2, 'y'), operation('relu', { x: 'x' }, 'y', [1, 4])]);
	const fn = Buffer.concat([named(1, 'x', tensor([1, 4])), str(2, opset), bytes(3, str(1, opset), bytes(2, block))]);
	const program = Buffer.concat([int(1, 1), bytes(2, str(1, 'main'), bytes(2, fn))]);
	return Buffer.concat([int(1, specificationVersion), modelDescription([feature('x', multiArray([1, 4]))], [feature('y', multiArray([1, 4]))], [metadata({ shortDescription: 'Program' })]), bytes(502, program)]);
}

/** The Manifest.json of an .mlpackage whose root item is Data/com.apple.CoreML/model.mlmodel. */
export function manifest() {
	return JSON.stringify({
		fileFormatVersion: '1.0.0',
		itemInfoEntries: {
			'A1B2C3D4-0000-4000-8000-000000000001': { author: 'com.apple.CoreML', description: 'CoreML Model Specification', name: 'model.mlmodel', path: 'com.apple.CoreML/model.mlmodel' },
			'A1B2C3D4-0000-4000-8000-000000000002': { author: 'com.apple.CoreML', description: 'CoreML Model Weights', name: 'weights', path: 'com.apple.CoreML/weights' },
		},
		rootModelIdentifier: 'A1B2C3D4-0000-4000-8000-000000000001',
	}, null, 2);
}

/** Writes an .mlpackage with `spec` as its model and an empty weights folder. */
export function writePackage(dir: string, name: string, spec: Buffer) {
	const root = join(dir, `${name}.mlpackage`);
	mkdirSync(join(root, 'Data/com.apple.CoreML/weights'), { recursive: true });
	writeFileSync(join(root, 'Manifest.json'), manifest());
	writeFileSync(join(root, 'Data/com.apple.CoreML/model.mlmodel'), spec);
	writeFileSync(join(root, 'Data/com.apple.CoreML/weights/weight.bin'), Buffer.alloc(64));
	return root;
}

if (import.meta.main) {
	const dir = process.argv[2] ?? '.';
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'Relu.mlmodel'), reluModel());
	writeFileSync(join(dir, 'Image.mlmodel'), reluModel({ input: feature('image', image(8, 8)), output: feature('y', multiArray([3, 8, 8])), layers: [reluLayer('relu', 'image', 'y')] }));
	writeFileSync(join(dir, 'Pipeline.mlmodel'), pipelineModel());
	writeFileSync(join(dir, 'Custom.mlmodel'), reluModel({ layers: [customLayer('mine', 'x', 'y', 'MyCustomLayer')] }));
	writePackage(dir, 'Program', programModel());
}
