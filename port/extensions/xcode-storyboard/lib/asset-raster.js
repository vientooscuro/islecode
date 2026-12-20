'use strict';
// The canvas decodes raster images itself. Check the actual container, dimensions and
// animation flags before sending any bytes, since compressed file size alone is not a limit.
const { extname } = require('node:path');

const MIME = new Map([['.png', 'png'], ['.jpeg', 'jpeg'], ['.jpg', 'jpeg'], ['.webp', 'webp']]);
const mimeOf = name => MIME.get(extname(name).toLowerCase());
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function png(data) {
	if (!data.subarray(0, 8).equals(PNG) || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') return;
	let pixels = false;
	for (let at = 33, count = 0; at + 12 <= data.length && count++ < 4096;) {
		const size = data.readUInt32BE(at);
		const type = data.toString('latin1', at + 4, at + 8);
		at += 12 + size;
		if (type === 'acTL' || type === 'IHDR') return;
		if (type === 'IDAT' && size) pixels = true;
		if (type === 'IEND' && !size && pixels && at === data.length) {
			return [data.readUInt32BE(16), data.readUInt32BE(20)];
		}
	}
}

function jpeg(data) {
	if (data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return;
	// Skip length-prefixed APP/EXIF and table segments up to the first frame header.
	for (let at = 2, count = 0; at + 4 <= data.length && count++ < 256;) {
		if (data[at++] !== 0xff) return;
		while (data[at] === 0xff) at++;
		if (at + 3 > data.length) return;
		const marker = data[at++];
		const size = data.readUInt16BE(at);
		if (size < 2 || at + size > data.length || marker === 0xda) return;
		if (marker >= 0xc0 && marker <= 0xc2 && size >= 8) {
			return [data.readUInt16BE(at + 5), data.readUInt16BE(at + 3)];
		}
		at += size;
	}
}

function webp(data) {
	if (data.toString('latin1', 0, 4) !== 'RIFF' || data.readUInt32LE(4) + 8 !== data.length || data.toString('latin1', 8, 12) !== 'WEBP') return;
	let canvas;
	for (let at = 12, count = 0; at + 8 <= data.length && count++ < 256;) {
		const kind = data.toString('latin1', at, at + 4);
		const size = data.readUInt32LE(at + 4);
		at += 8;
		if (at + size > data.length || kind === 'ANIM' || kind === 'ANMF') return;
		let dimensions;
		if (kind === 'VP8X') {
			if (size !== 10 || data[at] & 2) return;
			canvas = [data.readUIntLE(at + 4, 3) + 1, data.readUIntLE(at + 7, 3) + 1];
		} else if (kind === 'VP8 ' && size >= 10 && data.readUIntBE(at + 3, 3) === 0x9d012a) {
			dimensions = [data.readUInt16LE(at + 6) & 0x3fff, data.readUInt16LE(at + 8) & 0x3fff];
		} else if (kind === 'VP8L' && size >= 5 && data[at] === 0x2f) {
			const bits = data.readUInt32LE(at + 1);
			dimensions = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
		}
		if (dimensions) {
			return !canvas || canvas.every((value, i) => value === dimensions[i]) ? dimensions : undefined;
		}
		at += size + (size & 1);
	}
}

function raster(name, bytes) {
	if (!bytes || bytes.length < 24) return;
	const mime = mimeOf(name);
	if (!mime) return;
	const [width, height] = ({ png, jpeg, webp })[mime](bytes) ?? [];
	if (!width || !height || width > 8192 || height > 8192 || width * height > 8 * 1024 * 1024) return;
	return { mime, pixels: width * height };
}

module.exports = { mimeOf, raster };
