'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The app writes into our private folder. Read through the same descriptor we checked, even if it grows.
async function readBytes(file, limit, portion) {
	if (!(await fs.promises.lstat(path.dirname(file))).isDirectory()) {
		throw new Error('The output folder was replaced.');
	}
	const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
	const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1) {
			throw new Error('Expected a regular output file.');
		}
		if (!portion && stat.size > limit) {
			throw new Error('The view hierarchy is too large.');
		}
		const buffer = Buffer.allocUnsafe(Math.min(stat.size, limit));
		const start = portion === 'tail' ? stat.size - buffer.length : 0;
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
			if (!bytesRead) {
				break;
			}
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

async function readOutput(file, limit, portion) {
	return (await readBytes(file, limit, portion)).toString('utf8');
}

// The app can still change the dump after the JSON is read. Never give its output folder to the webview.
async function copyImages(model, raw, destination) {
	const { validImage } = require('./protocol');
	let bytes = 64 * 1024 * 1024;
	let pixels = 32_000_000;
	const copied = new Set();
	for (const node of model.nodes) {
		const name = node.image;
		if (!name || copied.has(name)) continue;
		node.image = undefined;
		if (!/^\d{1,9}\.png$/.test(name) || !bytes || !pixels || copied.size >= 1500) continue;
		const data = await readBytes(path.join(raw, name), Math.min(bytes, 16 * 1024 * 1024)).catch(() => undefined);
		if (!data || !validImage(data, true)) continue;
		const count = data.readUInt32BE(16) * data.readUInt32BE(20);
		if (count > pixels) continue;
		await fs.promises.writeFile(path.join(destination, name), data, { flag: 'wx', mode: 0o600 });
		node.image = name;
		copied.add(name);
		pixels -= count;
		bytes -= data.length;
	}
}

module.exports = { readOutput, copyImages };
