'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The app writes into our private folder. Read through the same descriptor we checked, even if it grows.
async function readOutput(file, limit, portion) {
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
		return buffer.toString('utf8', 0, offset);
	} finally {
		await handle.close();
	}
}

module.exports = { readOutput };
