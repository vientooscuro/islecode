import { expect, test } from 'bun:test';
const { encode, Decoder, parseJson, parseFrame, validateKitMessage } = require('../lib/protocol');

test('messages survive any chunking', () => {
	const bytes = Buffer.concat([encode(1, { type: 'a' }), encode(1, { type: 'b' }), encode(2, Buffer.from('xyz'))]);
	for (const size of [1, 2, 3, 5, 7, bytes.length]) {
		const decoder = new Decoder();
		const out: any[] = [];
		for (let i = 0; i < bytes.length; i += size) {
			out.push(...decoder.push(bytes.subarray(i, i + size)));
		}
		expect(out.map(m => m.kind)).toEqual([1, 1, 2]);
		expect(parseJson(out[1].payload)).toEqual({ type: 'b' });
	}
});

test('a bad or huge length ends the stream', () => {
	expect(() => new Decoder().push(Buffer.from([0, 0, 0, 0, 1]))).toThrow();
	expect(() => new Decoder(10).push(Buffer.from([0, 0, 1, 0, 1, 2]))).toThrow();
});

test('random bytes never loop or crash the decoder', () => {
	for (let round = 0; round < 300; round++) {
		const decoder = new Decoder(1024);
		const noise = Buffer.from(Array.from({ length: 64 }, () => Math.floor(Math.random() * 256)));
		try {
			decoder.push(noise);
		} catch {}
	}
});

test('json must be a plain object', () => {
	expect(parseJson(Buffer.from('[1]'))).toBeUndefined();
	expect(parseJson(Buffer.from('nope'))).toBeUndefined();
	expect(parseJson(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
});

test('a frame needs a bounded canvas and bounded encoded image dimensions', () => {
	const header = Buffer.alloc(9);
	header.writeUInt8(1, 0);
	header.writeUInt32BE(7, 1);
	header.writeUInt16BE(402, 5);
	header.writeUInt16BE(874, 7);
	const png = Buffer.concat([header, Buffer.from('89504e470d0a1a0a0000000d49484452000004b600000a3e', 'hex')]);
	expect(parseFrame(png)).toMatchObject({ format: 'png', sequence: 7, width: 402, height: 874 });
	expect(parseFrame(Buffer.concat([header, Buffer.from('nope!')]))).toBeUndefined();
	expect(parseFrame(header)).toBeUndefined();
	header.writeUInt8(0, 0);
	const jpeg = Buffer.concat([header, Buffer.from('ffd8ffe000040000ffc0000b080a3e04b601011100', 'hex')]);
	expect(parseFrame(jpeg)).toMatchObject({ format: 'jpeg' });
	const tooLarge = Buffer.from(png);
	tooLarge.writeUInt32BE(100000, 9 + 16);
	expect(parseFrame(tooLarge)).toBeUndefined();
	jpeg.writeUInt16BE(65535, 9 + 13);
	expect(parseFrame(jpeg)).toBeUndefined();
	expect(parseFrame(jpeg.subarray(0, 18))).toBeUndefined();
	for (const [width, height] of [[0, 100], [100, 0], [65535, 10], [4000, 4000]]) {
		png.writeUInt16BE(width, 5);
		png.writeUInt16BE(height, 7);
		expect(parseFrame(png)).toBeUndefined();
	}
});

test('kit messages are validated field by field', () => {
	expect(validateKitMessage({ type: 'hello' })).toBeUndefined();
	expect(validateKitMessage({ type: 'unknown' })).toBeUndefined();
	const catalog = validateKitMessage({
		type: 'catalog',
		screen: { width: 402, height: 874, scale: 3 },
		previews: [{ id: 'A/B.swift:3', name: 'X', kind: 'nope', layout: { kind: 'fixed', width: 10, height: 'x' }, orientation: 'sideways', line: -4 }, { name: 'no id' }, 7],
	});
	expect(catalog.previews).toEqual([{ id: 'A/B.swift:3', name: 'X', fileID: '', typeName: undefined, line: 0, kind: 'swiftUI', layout: { kind: 'device' }, orientation: 'portrait' }]);
	expect(validateKitMessage({ type: 'error', message: 5 })).toEqual({ type: 'error', message: '' });
});
