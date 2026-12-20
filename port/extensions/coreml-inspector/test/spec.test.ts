import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as m from './models';

const { varint, BufferSource, FileSource, Message } = require('../lib/protobuf');
const { readModel, minimumOS, featureType } = require('../lib/spec');
const { readCoreMLData, readMetadataJson } = require('../lib/compiled');
const { inspect, locate, editorFile, summary } = require('../lib/inspect');

const fixtures = join(import.meta.dir, 'fixtures');
const tmp = mkdtempSync(join(tmpdir(), 'coreml-spec-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('varints decode unsigned values past 32 bits and negative int64 values', () => {
	expect(varint(Buffer.from([0x96, 0x01]), 0).value).toBe(150);
	expect(varint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10]), 0).value).toBe(2 ** 32);
	expect(varint(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), 0).value).toBe(-1);
	expect(() => varint(Buffer.from([0x80]), 0)).toThrow('truncated');
});

test('a neural network model gives its version, minimum OS, metadata, features and layer types', async () => {
	const model = await readModel(new BufferSource(m.reluModel()));
	expect(model.specificationVersion).toBe(4);
	expect(model.type).toMatchObject({ id: 'neuralNetwork', label: 'Neural Network', field: 500 });
	expect(model.description.metadata).toEqual({ shortDescription: 'ReLU', version: '1.0', author: 'Tests', license: 'MIT', userDefined: [{ key: 'origin', value: 'generated' }] });
	expect(model.description.inputs).toEqual([{ name: 'x', description: undefined, type: { kind: 'multiArray', shape: [4], dataType: 'Float32' } }]);
	expect(model.details).toEqual({ layers: 1, layerTypes: [{ type: 'activation', count: 1 }], truncated: false });
	expect(minimumOS(4)).toMatchObject({ iOS: '13.0', macOS: '10.15' });
	expect(minimumOS(10)).toMatchObject({ iOS: '26.0' });
	expect(minimumOS(11)?.iOS).toBe('newer than 26');
});

test('image constraints give size, color space, pixel format, enumerated sizes and ranges', async () => {
	const flexible = m.image(64, 32, 30, [
		m.bytes(21, m.bytes(1, m.int(1, 64), m.int(2, 32)), m.bytes(1, m.int(1, 128), m.int(2, 64))),
		m.bytes(31, m.bytes(1, m.int(1, 16), m.int(2, -1)), m.bytes(2, m.int(1, 8), m.int(2, 256))),
	]);
	const type = featureType(new Message(flexible));
	expect(type).toEqual({
		kind: 'image', width: 64, height: 32, colorSpace: 'BGR', pixelFormat: '32BGRA',
		enumeratedSizes: [{ width: 64, height: 32 }, { width: 128, height: 64 }],
		sizeRange: { width: { lower: 16, upper: -1 }, height: { lower: 8, upper: 256 } },
	});
	const gray = featureType(new Message(m.image(8, 8, 40)));
	expect(gray).toMatchObject({ colorSpace: 'Grayscale Float16', pixelFormat: 'OneComponent16Half' });
});

test('multi-array ranges, enumerated shapes, defaults and the optional flag are read', () => {
	const array = m.multiArray([1, 3], 65552, [m.bytes(31, m.bytes(1, m.int(1, 1), m.int(2, 1)), m.bytes(1, m.int(1, 1), m.int(2, -1))), m.float(51, 0.5)]);
	const type = featureType(new Message(Buffer.concat([array, m.int(1000, 1)])));
	expect(type).toEqual({ kind: 'multiArray', optional: true, shape: [1, 3], dataType: 'Float16', shapeRange: [{ lower: 1, upper: 1 }, { lower: 1, upper: -1 }], defaultValue: 0.5 });
	const enumerated = featureType(new Message(m.multiArray([2], 131104, [m.bytes(21, m.bytes(1, m.bytes(1, [2])), m.bytes(1, m.bytes(1, [4])))])));
	expect(enumerated).toMatchObject({ dataType: 'Int32', enumeratedShapes: [[2], [4]] });
});

test('a pipeline lists its models by name with their types', async () => {
	const model = await readModel(new BufferSource(m.pipelineModel()));
	expect(model.type.label).toBe('Pipeline');
	expect(model.details.models.map((sub: any) => [sub.name, sub.type.id, sub.details.layers])).toEqual([['first', 'neuralNetwork', 1], ['second', 'neuralNetwork', 1]]);
	expect(model.description.metadata.shortDescription).toBe('Two steps');
});

test('an ML program lists its functions, opset and operation types', async () => {
	const model = await readModel(new BufferSource(m.programModel()));
	expect(model.type.id).toBe('mlProgram');
	expect(model.details).toEqual({ version: 1, truncated: false, functions: [{ name: 'main', opset: 'CoreML5', specializations: ['CoreML5'], operationTypes: [{ type: 'relu', count: 1 }], operations: 1 }] });
});

test('custom layers are named and the walk skips layer weights without reading them', async () => {
	const custom = await readModel(new BufferSource(m.reluModel({ layers: [m.customLayer('mine', 'x', 'y', 'MyLayer')] })));
	expect(custom.details.customLayers).toEqual(['MyLayer']);
	// 4 MB of weights in one layer: the walk reads its headers only.
	const file = join(tmp, 'big.mlmodel');
	writeFileSync(file, m.reluModel({ layers: [m.innerProductLayer('fc', 'x', 'h', 1024 * 1024), m.reluLayer('relu', 'h', 'y')] }));
	const source = await FileSource.open(file);
	try {
		const model = await readModel(source);
		expect(model.details.layerTypes).toEqual([{ type: 'activation', count: 1 }, { type: 'innerProduct', count: 1 }]);
		expect(source.bytesRead).toBeLessThan(100 * 1024);
	} finally {
		await source.close();
	}
});

test('a compiled coremldata.bin gives the specification version and the embedded description', () => {
	const image = readCoreMLData(require('node:fs').readFileSync(join(fixtures, 'Image.mlmodelc/coremldata.bin')));
	expect(image.specificationVersion).toBe(4);
	expect(image.description.inputs[0]).toMatchObject({ name: 'image', type: { kind: 'image', width: 8, height: 8, colorSpace: 'RGB' } });
	expect(image.description.metadata.author).toBe('Tests');
	// A pipeline's header names its models, which moves the version and the description.
	const pipeline = readCoreMLData(require('node:fs').readFileSync(join(fixtures, 'pipeline-coremldata.bin')));
	expect(pipeline.specificationVersion).toBe(4);
	expect(pipeline.description.metadata.shortDescription).toBe('Two steps');
	expect(readCoreMLData(Buffer.concat([Buffer.from('LMNE'), Buffer.alloc(200, 7)]))).toEqual({ encrypted: true });
	expect(readCoreMLData(Buffer.alloc(10))).toEqual({});
});

test('metadata.json gives availability, the type, histograms and custom layers', () => {
	const meta = readMetadataJson(require('node:fs').readFileSync(join(fixtures, 'Program.mlmodelc/metadata.json'), 'utf8'));
	expect(meta).toMatchObject({ specificationVersion: 6, typeId: 'mlProgram', computePrecision: 'Float32', histogram: [{ type: 'Relu', count: 1 }] });
	expect(meta.availability.iOS).toBe('15.0');
	expect(meta.description.inputs[0]).toMatchObject({ name: 'x', type: { kind: 'multiArray', shape: [1, 4], dataType: 'Float32' } });
	expect(readMetadataJson(require('node:fs').readFileSync(join(fixtures, 'custom-metadata.json'), 'utf8')).customLayers).toEqual(['MyCustomLayer']);
	expect(readMetadataJson('not json')).toBeUndefined();
	expect(readMetadataJson('{}')).toBeUndefined();
});

test('a path inside a package or a compiled model locates it, and the editor opens its representative file', () => {
	expect(locate('/a/M.mlpackage/Data/com.apple.CoreML/model.mlmodel')).toEqual({ kind: 'mlpackage', root: '/a/M.mlpackage' });
	expect(locate('/a/M.mlpackage/Manifest.json')).toEqual({ kind: 'mlpackage', root: '/a/M.mlpackage' });
	expect(locate('/a/M.mlmodelc/model0/coremldata.bin')).toEqual({ kind: 'mlmodelc', root: '/a/M.mlmodelc' });
	expect(locate('/a/M.mlmodelc/M.mlmodelc/coremldata.bin')).toEqual({ kind: 'mlmodelc', root: '/a/M.mlmodelc/M.mlmodelc' });
	expect(locate('/a/M.mlmodel')).toEqual({ kind: 'mlmodel', root: '/a/M.mlmodel' });
	expect(locate('/a/readme.txt')).toBeUndefined();
	expect(editorFile({ kind: 'mlpackage', root: '/a/M.mlpackage' })).toBe('/a/M.mlpackage/Manifest.json');
	expect(editorFile({ kind: 'mlmodelc', root: '/a/M.mlmodelc' })).toBe('/a/M.mlmodelc/coremldata.bin');
});

test('the report of a package reads its manifest, sizes its weights and maps the version to a minimum OS', async () => {
	const root = m.writePackage(tmp, 'P', m.programModel({ specificationVersion: 7, opset: 'CoreML6' }));
	const report = await inspect(join(root, 'Manifest.json'));
	expect(report).toMatchObject({ kind: 'mlpackage', name: 'P.mlpackage', compiled: false, specificationVersion: 7, availability: { iOS: '16.0', macOS: '13.0' }, type: { id: 'mlProgram' }, weightsSize: 64, loadable: true, problems: [] });
	expect(report.specFile).toBe('Data/com.apple.CoreML/model.mlmodel');
	expect(report.files.map((file: any) => file.path)).toEqual(['Data/com.apple.CoreML/model.mlmodel', 'Data/com.apple.CoreML/weights/weight.bin', 'Manifest.json']);
});

test('a compiled model is read from metadata.json and coremldata.bin, the exact shapes from the latter', async () => {
	const report = await inspect(join(fixtures, 'Image.mlmodelc/coremldata.bin'));
	expect(report).toMatchObject({ kind: 'mlmodelc', compiled: true, specificationVersion: 4, type: { id: 'neuralNetwork' }, source: 'compiled metadata', computePrecision: 'Float16', loadable: true });
	expect(report.description.inputs[0].type).toMatchObject({ kind: 'image', pixelFormat: '32BGRA' });
	expect(report.description.metadata).toMatchObject({ author: 'Tests', license: 'MIT', userDefined: [{ key: 'origin', value: 'generated' }] });
	expect(report.histogram).toEqual([{ type: 'ActivationReLU', count: 1 }]);
});

test('the cannot-load path: encrypted, custom layers, not a specification, an empty compiled folder', async () => {
	const encrypted = join(tmp, 'Secret.mlmodelc');
	mkdirSync(join(encrypted, 'encryptionInfo'), { recursive: true });
	writeFileSync(join(encrypted, 'coremldata.bin'), Buffer.concat([Buffer.from('LMNE'), Buffer.alloc(4092, 1)]));
	writeFileSync(join(encrypted, 'encryptionInfo/coremldata.bin'), Buffer.from('LMNE'));
	writeFileSync(join(encrypted, 'model.mil'), Buffer.from('LMNE'));
	const secret = await inspect(encrypted);
	expect(secret).toMatchObject({ encrypted: true, loadable: false, type: { id: 'mlProgram' }, size: 4104 });
	expect(secret.problems.map((problem: any) => problem.code)).toEqual(['encrypted']);
	expect(secret.description).toBeUndefined();

	const custom = join(tmp, 'Custom.mlmodel');
	writeFileSync(custom, m.reluModel({ layers: [m.customLayer('mine', 'x', 'y', 'MyLayer')] }));
	const report = await inspect(custom);
	expect(report.loadable).toBe(false);
	expect(report.problems[0]).toMatchObject({ code: 'custom-layers' });
	expect(report.problems[0].message).toContain('MyLayer');

	const junk = join(tmp, 'Junk.mlmodel');
	writeFileSync(junk, 'this is not a protobuf at all');
	const broken = await inspect(junk);
	expect(broken).toMatchObject({ loadable: false, size: 29 });
	expect(broken.problems[0].code).toBe('unreadable');

	const empty = join(tmp, 'Empty.mlmodelc');
	mkdirSync(empty);
	writeFileSync(join(empty, 'readme.txt'), 'x');
	const unknown = await inspect(empty);
	expect(unknown.problems.map((problem: any) => problem.code)).toEqual(['no-coremldata', 'unknown-format']);
	await expect(inspect(join(tmp, 'notes.txt'))).rejects.toThrow('Not a Core ML model');
});

test('a compiled folder that holds one compiled model is that model; a network without its espresso files cannot load', async () => {
	const outer = join(tmp, 'Wrapped.mlmodelc');
	require('node:fs').cpSync(join(fixtures, 'Image.mlmodelc'), join(outer, 'Wrapped.mlmodelc'), { recursive: true });
	const wrapped = await inspect(outer);
	expect(wrapped).toMatchObject({ root: join(outer, 'Wrapped.mlmodelc'), name: 'Wrapped.mlmodelc', loadable: true, problems: [] });
	expect((await summary({ kind: 'mlmodelc', root: outer })).root).toBe(join(outer, 'Wrapped.mlmodelc'));

	const stripped = join(tmp, 'Stripped.mlmodelc');
	require('node:fs').cpSync(join(fixtures, 'Image.mlmodelc'), stripped, { recursive: true });
	for (const name of ['model.espresso.net', 'model.espresso.shape', 'model.espresso.weights', 'metadata.json']) rmSync(join(stripped, name));
	writeFileSync(join(stripped, 'renamed.jpg'), 'x');
	const report = await inspect(stripped);
	expect(report).toMatchObject({ loadable: false, specificationVersion: 4, type: { id: 'neuralNetwork' }, source: 'compiled description' });
	expect(report.problems.map((problem: any) => problem.code)).toEqual(['missing-files']);
});

test('the view summary reads the version and type from headers only', async () => {
	const file = join(tmp, 'Summary.mlmodel');
	writeFileSync(file, m.reluModel({ layers: [m.innerProductLayer('fc', 'x', 'h', 256 * 1024), m.reluLayer('relu', 'h', 'y')] }));
	expect(await summary({ kind: 'mlmodel', root: file })).toEqual({ kind: 'mlmodel', root: file, name: 'Summary.mlmodel', size: expect.any(Number), specificationVersion: 4, typeLabel: 'Neural Network' });
	expect(await summary({ kind: 'mlmodelc', root: join(fixtures, 'Program.mlmodelc') })).toMatchObject({ specificationVersion: 6, typeLabel: 'ML Program', encrypted: false });
});
