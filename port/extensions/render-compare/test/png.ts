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

/**
 * PNG bytes of packed rows (`bitDepth` bits per sample, rows without a filter byte) of any color type, each row
 * filtered with filter `row % 5`, so that a decoder meets None, Sub, Up, Average and Paeth.
 */
export function encodePngRows(width: number, height: number, colorType: number, bitDepth: number, packed: Uint8Array, { palette, trns }: { palette?: Uint8Array; trns?: Uint8Array } = {}) {
	const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
	const stride = Math.ceil((width * channels * bitDepth) / 8);
	const unit = Math.max(1, (channels * bitDepth) / 8);
	const raw = new Uint8Array(height * (stride + 1));
	for (let y = 0; y < height; y++) {
		const filter = y % 5;
		raw[y * (stride + 1)] = filter;
		for (let i = 0; i < stride; i++) {
			const value = packed[y * stride + i];
			const left = i >= unit ? packed[y * stride + i - unit] : 0;
			const up = y > 0 ? packed[(y - 1) * stride + i] : 0;
			const upLeft = y > 0 && i >= unit ? packed[(y - 1) * stride + i - unit] : 0;
			const estimate = left + up - upLeft;
			const pa = Math.abs(estimate - left), pb = Math.abs(estimate - up), pc = Math.abs(estimate - upLeft);
			const paeth = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
			const predictor = [0, left, up, (left + up) >> 1, paeth][filter];
			raw[y * (stride + 1) + 1 + i] = (value - predictor) & 255;
		}
	}
	const header = new Uint8Array(13);
	const view = new DataView(header.buffer);
	view.setUint32(0, width);
	view.setUint32(4, height);
	header[8] = bitDepth;
	header[9] = colorType;
	const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header)];
	if (palette) parts.push(chunk('PLTE', palette));
	if (trns) parts.push(chunk('tRNS', trns));
	// The image data in two IDAT chunks, so that a decoder joins them.
	const data = deflateSync(raw);
	const half = data.length >> 1;
	parts.push(chunk('IDAT', data.subarray(0, half)), chunk('IDAT', data.subarray(half)), chunk('IEND', new Uint8Array()));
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
