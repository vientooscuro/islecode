// A minimal PNG writer for the tests' fixtures: 8-bit RGBA or RGB, no filter, zlib from Bun.
import { deflateSync } from 'node:zlib';

const table = (() => {
	const values = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		values[n] = c >>> 0;
	}
	return values;
})();

function crc32(bytes: Uint8Array) {
	let c = 0xffffffff;
	for (const byte of bytes) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array) {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

/** PNG bytes of `pixels` (width × height × channels, row by row), channels 3 (RGB) or 4 (RGBA). */
export function encodePng(width: number, height: number, pixels: Uint8Array, channels = 4) {
	const header = new Uint8Array(13);
	const view = new DataView(header.buffer);
	view.setUint32(0, width);
	view.setUint32(4, height);
	header[8] = 8;
	header[9] = channels === 4 ? 6 : 2;
	const raw = new Uint8Array(height * (width * channels + 1));
	for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * width * channels, (y + 1) * width * channels), y * (width * channels + 1) + 1);
	const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())];
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** A solid RGBA picture. */
export function solid(width: number, height: number, [r, g, b, a = 255]: number[]) {
	const pixels = new Uint8Array(width * height * 4);
	for (let i = 0; i < pixels.length; i += 4) pixels.set([r, g, b, a], i);
	return pixels;
}

export const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
